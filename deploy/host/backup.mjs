// Backs up the application database together with its deletion journal, on the volume and encrypted in R2. Read before
// changing what a backup holds or how long it is kept. systemd starts it every hour as the API's user, which alone can
// read the journal. Each run copies the journal; the first run of a UTC day also copies the database.
import { spawn } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, constants, copyFileSync, createReadStream, existsSync, fsyncSync, mkdirSync, openAsBlob, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, statfsSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { DELETION_RETENTION_MS, deletionsToReplay } from '../../server/deletion-journal.mjs';
import { assertCurrentSchema } from '../../server/schema.mjs';

const VOLUME = '/srv/justup_preview', BUCKET = 'justup-backups';
export const DATABASE = 'preview.sqlite', JOURNAL = 'deletion-journal.jsonl', KEPT_SETS = 7;
const HOUR_MS = 3_600_000, SENT = 'sent', RESERVE_BYTES = 256 * 1024 ** 2;
const SET = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/u;
export const setName = at => new Date(at).toISOString().replace(/[-:]|\.\d{3}/gu, '');
const takenAt = name => Date.parse(name.replace(SET, '$1-$2-$3T$4:$5:$6Z'));
const day = name => name.slice(0, 8);
const listSets = backups => readdirSync(backups).filter(name => SET.test(name)).sort();

function sync(path) { const descriptor = openSync(path, 'r'); try { fsyncSync(descriptor); } finally { closeSync(descriptor); } }
function reading(path, work) { const db = new DatabaseSync(path, { readOnly: true }); try { return work(db); } finally { db.close(); } }

export function checkDatabase(db) {
  assertCurrentSchema(db);
  if (db.prepare('PRAGMA integrity_check(1)').get().integrity_check !== 'ok') throw new Error('The copied database is damaged.');
}
// Throws unless the database opens, is undamaged and can be restored with the journal beside it.
export function checkSet(directory) {
  reading(join(directory, DATABASE), db => { checkDatabase(db); deletionsToReplay({ db, path: join(directory, JOURNAL) }); });
}

function copyDatabase({ state, backups, name }) {
  const incoming = join(backups, '.incoming'), copy = join(incoming, DATABASE);
  rmSync(incoming, { recursive: true, force: true });
  mkdirSync(incoming, { mode: 0o700 });
  try {
    reading(join(state, DATABASE), db => db.prepare('VACUUM INTO ?').run(copy));
    reading(copy, checkDatabase);
    sync(copy);
    sync(incoming);
    renameSync(incoming, join(backups, name));
    sync(backups);
  } finally { rmSync(incoming, { recursive: true, force: true }); }
}

// Checked against the state the database had just before the copy.
function copyJournal({ state, backups }) {
  const incoming = join(backups, '.journal');
  try {
    reading(join(state, DATABASE), db => {
      db.exec('BEGIN');
      db.prepare('SELECT count(*) FROM sqlite_schema').get();
      writeFileSync(incoming, readFileSync(join(state, JOURNAL), { flag: constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK }), { mode: 0o600 });
      deletionsToReplay({ db, path: incoming });
    });
    sync(incoming);
    renameSync(incoming, join(backups, JOURNAL));
  } finally { rmSync(incoming, { force: true }); }
}

function addJournal(backups, set) {
  const target = join(set, JOURNAL);
  copyFileSync(join(backups, JOURNAL), target);
  try { checkSet(set); sync(target); } catch (error) { rmSync(target, { force: true }); throw error; }
  // The archive off the host lacks the journal.
  rmSync(join(set, SENT), { force: true });
}

// Off the host there are two objects for sets, used on alternate days, and one for the journal.
const setObject = name => `set-${Math.floor(takenAt(name) / (24 * HOUR_MS)) % 2 ? 'odd' : 'even'}.tar.gz.age`;
// What a restore replaced lies in the state directory under this prefix and the time, and leaves like a set.
export const REPLACED = 'replaced-';
const freeBytes = path => { const { bavail, bsize } = statfsSync(path); return bavail * bsize; };
// The work files of a restore, which stay behind when it is cut off. No restore runs while a backup does.
export const RESTORING = 'restored.sqlite', UPLOAD = '.upload';
export function clearRestore(volume) {
  for (const suffix of ['', '-wal', '-shm']) rmSync(join(volume, 'state', RESTORING + suffix), { force: true });
  rmSync(join(volume, 'backups', UPLOAD), { recursive: true, force: true });
}
export function needRoom(directory, bytes, free = freeBytes) {
  if (free(directory) < bytes + RESERVE_BYTES) throw Object.assign(new Error('The volume has too little free space.'), { code: 'backup_no_room' });
}

// `seal(directory, names, output)` writes an encrypted archive; `put(key, file)` stores it. A failure carries the step it
// happened in, because its own message may name data.
export async function backUp({ volume = VOLUME, now = Date.now(), seal, put, free }) {
  const state = join(volume, 'state'), backups = join(volume, 'backups'), name = setName(now), sealed = join(backups, '.sealed');
  const step = async (code, work) => { try { return await work(); } catch (cause) { throw Object.assign(new Error('The backup failed.', { cause }), { code }); } };
  const send = async (directory, names, key) => {
    try { await seal(directory, names, sealed); await put(key, sealed); } finally { rmSync(sealed, { force: true }); }
  };

  const due = !listSets(backups).some(set => day(set) === day(name));
  await step('backup_expiry_failed', () => {
    // A set leaves before it is seven days old, also when no new one can be taken. The next run may be an hour away.
    const stays = set => now - takenAt(set) < DELETION_RETENTION_MS - 2 * HOUR_MS, sets = listSets(backups), recent = sets.filter(stays);
    const keep = new Set(recent.slice(due ? 1 - KEPT_SETS : -KEPT_SETS));
    for (const set of sets) if (!keep.has(set)) rmSync(join(backups, set), { recursive: true });
    for (const name of readdirSync(state)) if (name.startsWith(REPLACED) && !stays(name.slice(REPLACED.length))) rmSync(join(state, name), { recursive: true });
    clearRestore(volume);
  });
  if (due) {
    const bytes = ['', '-wal'].reduce((sum, suffix) => sum + (statSync(join(state, DATABASE + suffix), { throwIfNoEntry: false })?.size ?? 0), 0);
    // For the copy and for its encrypted archive.
    needRoom(backups, 2 * bytes, free);
    await step('backup_copy_failed', () => copyDatabase({ state, backups, name }));
  }

  // After the database: an earlier copy could lack a deletion that the copied database knows. Without a good journal the
  // database copy is still kept and sent; the run fails in the end, and a later run adds the journal.
  const newest = join(backups, listSets(backups).at(-1));
  let journalFailure = null;
  try {
    await step('journal_copy_failed', () => {
      copyJournal({ state, backups });
      if (!existsSync(join(newest, JOURNAL))) addJournal(backups, newest);
    });
  } catch (error) { journalFailure = error; }
  if (!existsSync(join(newest, SENT))) {
    needRoom(backups, statSync(join(newest, DATABASE)).size, free);
    await step('backup_upload_failed', () => send(newest, [DATABASE, JOURNAL].filter(file => existsSync(join(newest, file))), setObject(newest.slice(-name.length))));
    writeFileSync(join(newest, SENT), '', { mode: 0o600 });
  }
  if (journalFailure) throw journalFailure;
  await step('journal_upload_failed', () => send(backups, [JOURNAL], `${JOURNAL}.tar.gz.age`));
  return { event: 'backup', status: 'succeeded', set: newest.slice(-name.length), taken: due };
}

// Packs files and encrypts them to the owner's public key. The private key is never on the host.
export function createSeal({ recipient, age, tar = '/usr/bin/tar' }) {
  const ended = async child => { const [code] = await once(child, 'close'); if (code !== 0) throw new Error('A program ended with an error.'); };
  return async (directory, names, output) => {
    rmSync(output, { force: true });
    const pack = spawn(tar, ['--format=ustar', '-C', directory, '-czf', '-', ...names], { stdio: ['ignore', 'pipe', 'ignore'] });
    const encrypt = spawn(age, ['--encrypt', '--recipient', recipient, '--output', output], { stdio: ['pipe', 'ignore', 'ignore'] });
    await Promise.all([pipeline(pack.stdout, encrypt.stdin), ended(pack), ended(encrypt)]);
  };
}

// AWS Signature Version 4, which R2's S3 interface uses. Returns the headers of the signed request.
export function signRequest({ method, url, headers = {}, payloadSha256, accessKeyId, secretAccessKey, region = 'auto', now }) {
  const { host, pathname } = new URL(url), stamp = setName(now), scope = `${day(stamp)}/${region}/s3/aws4_request`;
  const hash = value => createHash('sha256').update(value).digest('hex'), hmac = (key, value) => createHmac('sha256', key).update(value).digest();
  const sent = { ...headers, 'x-amz-content-sha256': payloadSha256, 'x-amz-date': stamp };
  const signed = Object.entries({ ...sent, host }).map(([key, value]) => [key.toLowerCase(), value]).sort(([a], [b]) => a < b ? -1 : 1), names = signed.map(([key]) => key).join(';');
  const request = [method, pathname, '', ...signed.map(([key, value]) => `${key}:${value}`), '', names, payloadSha256].join('\n');
  const key = [day(stamp), region, 's3', 'aws4_request'].reduce(hmac, `AWS4${secretAccessKey}`);
  const signature = hmac(key, ['AWS4-HMAC-SHA256', stamp, scope, hash(request)].join('\n')).toString('hex');
  return { ...sent, authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope},SignedHeaders=${names},Signature=${signature}` };
}

export function createPut({ endpoint, accessKeyId, secretAccessKey, request = fetch, clock = Date.now }) {
  return async (key, file) => {
    const url = `${endpoint}/${BUCKET}/${key}`, digest = createHash('sha256');
    await pipeline(createReadStream(file), digest);
    const headers = signRequest({ method: 'PUT', url, payloadSha256: digest.digest('hex'), accessKeyId, secretAccessKey, now: clock() });
    const response = await request(url, { method: 'PUT', headers, body: await openAsBlob(file), redirect: 'error', signal: AbortSignal.timeout(15 * 60_000) });
    await response.body?.cancel();
    if (!response.ok) throw new Error(`R2 answered ${response.status}.`);
  };
}

export function backupSettings(env) {
  const { JUSTUP_BACKUP_RECIPIENT: recipient, JUSTUP_BACKUP_ENDPOINT: endpoint, JUSTUP_BACKUP_ACCESS_KEY_ID: accessKeyId, JUSTUP_BACKUP_SECRET_ACCESS_KEY: secretAccessKey } = env;
  if (!/^age1[a-z0-9]{58}$/u.test(recipient ?? '') || !/^https:\/\/[a-f0-9]{32}(?:\.eu)?\.r2\.cloudflarestorage\.com$/u.test(endpoint ?? '') || !accessKeyId || !secretAccessKey) {
    throw Object.assign(new Error('Set the four JUSTUP_BACKUP settings.'), { code: 'invalid_settings' });
  }
  return { recipient, endpoint, accessKeyId, secretAccessKey };
}

// The host starts this through the link to the active release; the program that encrypts is beside the runtime.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const started = Date.now();
  try {
    const { recipient, ...storage } = backupSettings(process.env);
    const done = await backUp({ seal: createSeal({ recipient, age: join(dirname(process.execPath), '../../age/bin/age') }), put: createPut(storage) });
    console.log(JSON.stringify({ ...done, durationMs: Date.now() - started }));
  } catch (error) {
    console.error(JSON.stringify({ event: 'backup', status: 'failed', error: error.code ?? 'internal_error', durationMs: Date.now() - started }));
    process.exitCode = 1;
  }
}
