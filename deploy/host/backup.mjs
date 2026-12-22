// Backs up the application database together with its deletion journal, on the volume and encrypted in R2. Read before
// changing when a backup is taken or how long it is kept. systemd starts it every hour as its own user. Each run copies the
// journal; the first run of a UTC day also copies the database. backup-set.mjs has the format.
import { spawn } from 'node:child_process';
import { createHash, createHmac, createPrivateKey } from 'node:crypto';
import { once } from 'node:events';
import { constants, copyFileSync, createReadStream, existsSync, linkSync, mkdirSync, openAsBlob, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, statfsSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { DELETION_RETENTION_MS, deletionsToReplay } from '../../server/deletion-journal.mjs';
import { DATABASE, JOURNAL, MANIFEST, SIGNATURE, checkDatabase, checkSet, journalIdentity, reading, sync, writeManifest } from './backup-set.mjs';

const VOLUME = '/srv/justup_preview', BUCKET = 'justup-backups';
export const KEPT_SETS = 7;
// A copy leaves before it is seven days old; the next run may be an hour away.
const HOUR_MS = 3_600_000, KEPT_MS = DELETION_RETENTION_MS - 2 * HOUR_MS, SENT = 'sent', JOURNAL_DIRECTORY = 'journal', RESERVE_BYTES = 256 * 1024 ** 2, GROWTH = 1.25;
// What a new set needs: the copy, its encrypted archive, and the staging file of an import, which is smaller than the database.
const COPIES = 3;
const SET = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/u;
export const setName = at => new Date(at).toISOString().replace(/[-:]|\.\d{3}/gu, '');
const takenAt = name => Date.parse(name.replace(SET, '$1-$2-$3T$4:$5:$6Z'));
const day = name => name.slice(0, 8);
const listSets = backups => readdirSync(backups).filter(name => SET.test(name)).sort();

// Runs before anything else, also when no new copy can be made. What is neither a set nor the journal was left by a run that was killed.
export function expire({ volume, now }) {
  const backups = join(volume, 'backups'), recent = at => now - at < KEPT_MS;
  // Sets of today, and of a later day after the clock jumped, do not push earlier ones out.
  const sets = listSets(backups).filter(set => recent(takenAt(set))), earlier = sets.filter(set => day(set) < day(setName(now)));
  const keep = new Set([...sets.filter(set => !earlier.includes(set)), ...earlier.slice(1 - KEPT_SETS)]);
  if (recent(statSync(join(backups, JOURNAL_DIRECTORY), { throwIfNoEntry: false })?.mtimeMs ?? 0)) keep.add(JOURNAL_DIRECTORY);
  for (const name of readdirSync(backups)) if (!keep.has(name)) rmSync(join(backups, name), { recursive: true, force: true });
}

// Builds a directory beside its final name, so that only a complete one ever has it.
function place(backups, name, build) {
  const incoming = join(backups, '.incoming'), target = join(backups, name), replaced = join(backups, '.replaced');
  rmSync(incoming, { recursive: true, force: true });
  mkdirSync(incoming, { mode: 0o700 });
  try {
    build(incoming);
    sync(incoming);
    if (existsSync(target)) renameSync(target, replaced);
    renameSync(incoming, target);
    sync(backups);
  } finally { for (const path of [incoming, replaced]) rmSync(path, { recursive: true, force: true }); }
}

function copyDatabase({ state, backups, name, clock, privateKey }) {
  place(backups, name, directory => {
    const copy = join(directory, DATABASE), at = clock();
    reading(join(state, DATABASE), db => db.prepare('VACUUM INTO ?').run(copy));
    reading(copy, checkDatabase);
    sync(copy);
    writeManifest(directory, { set: name, copied: { [DATABASE]: at }, privateKey });
  });
}

// Checked against the state the database had just before the copy.
function copyJournal({ state, backups, clock, privateKey }) {
  place(backups, JOURNAL_DIRECTORY, directory => reading(join(state, DATABASE), db => {
    const copy = join(directory, JOURNAL);
    db.exec('BEGIN');
    db.prepare('SELECT count(*) FROM sqlite_schema').get();
    const at = clock();
    writeFileSync(copy, readFileSync(join(state, JOURNAL), { flag: constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK }), { mode: 0o600 });
    deletionsToReplay({ db, path: copy });
    sync(copy);
    writeManifest(directory, { set: null, copied: { [JOURNAL]: at }, privateKey });
  }));
}

function addJournal({ backups, name, privateKey }) {
  const set = join(backups, name), journal = join(backups, JOURNAL_DIRECTORY);
  const copiedAt = (directory, file) => Date.parse(JSON.parse(readFileSync(join(directory, MANIFEST), 'utf8')).files[file].copiedAt);
  // The new set has no mark that it was sent, so it is sent again with its journal.
  place(backups, name, directory => {
    linkSync(join(set, DATABASE), join(directory, DATABASE));
    copyFileSync(join(journal, JOURNAL), join(directory, JOURNAL));
    checkSet(directory);
    sync(join(directory, JOURNAL));
    writeManifest(directory, { set: name, copied: { [DATABASE]: copiedAt(set, DATABASE), [JOURNAL]: copiedAt(journal, JOURNAL) }, privateKey });
  });
}

const databaseBytes = state => ['', '-wal'].reduce((sum, suffix) => sum + (statSync(join(state, DATABASE + suffix), { throwIfNoEntry: false })?.size ?? 0), 0);
// Whether seven sets and the work on the next one would no longer fit once the database has grown by a quarter. It turns
// true while backups still work.
function roomRunsOut({ state, backups, free }) {
  const now = databaseBytes(state), kept = listSets(backups).reduce((sum, set) => sum + statSync(join(backups, set, DATABASE)).size, 0);
  // The live database, the kept sets, and what a new one needs.
  return now + kept + free(backups) < now * GROWTH * (1 + KEPT_SETS + COPIES) + RESERVE_BYTES;
}

const freeBytes = path => { const { bavail, bsize } = statfsSync(path); return bavail * bsize; };

// `connect()` reads the settings and returns `seal(directory, names, output)`, which writes an encrypted archive,
// `put(key, file)`, which stores it, and the key that signs. A failure carries the step it happened in, because its own
// message may name data.
export async function backUp({ volume = VOLUME, clock = Date.now, connect, free = freeBytes }) {
  const now = clock(), state = join(volume, 'state'), backups = join(volume, 'backups'), name = setName(now), sealed = join(backups, '.sealed');
  const step = async (code, work) => { try { return await work(); } catch (cause) { throw Object.assign(new Error('The backup failed.', { cause }), { code: cause.code === 'backup_no_room' ? cause.code : code }); } };
  const needRoom = bytes => { if (free(backups) < bytes + RESERVE_BYTES) throw Object.assign(new Error('The volume has too little free space.'), { code: 'backup_no_room' }); };
  // Every object has its own name, because the bucket refuses to overwrite one. The journal's identity comes first, so
  // that the copies of another database, such as the empty one of a new host, never look like newer ones of this.
  const send = async (directory, files, folder, database) => {
    try {
      await seal(directory, [...files, MANIFEST, SIGNATURE], sealed);
      await put(`${journalIdentity(database)}/${folder}/${setName(clock())}.tar.gz.age`, sealed);
    } finally { rmSync(sealed, { force: true }); }
  };

  // One failure does not stop the rest, above all not the journal. The run reports all of them in the end.
  const failures = [];
  const attempt = async (code, work) => { try { await step(code, work); return true; } catch (error) { failures.push(error); return false; } };
  await attempt('backup_expiry_failed', () => expire({ volume, now }));
  const { seal, put, privateKey } = connect();
  let newest = listSets(backups).find(set => day(set) === day(name));
  const due = !newest;
  if (due) {
    const taken = await attempt('backup_copy_failed', () => {
      // Before anything is read or written, so that the live database never loses the room it needs.
      needRoom(COPIES * databaseBytes(state));
      copyDatabase({ state, backups, name, clock, privateKey });
    });
    if (taken) newest = name;
  }

  // After the database: an earlier copy could lack a deletion that the copied database knows. A database copy is kept and
  // sent without a good journal too; a later run adds the journal.
  const copied = await attempt('journal_copy_failed', () => copyJournal({ state, backups, clock, privateKey }));
  if (newest) {
    const set = join(backups, newest);
    if (copied && !existsSync(join(set, JOURNAL))) await attempt('journal_copy_failed', () => addJournal({ backups, name: newest, privateKey }));
    if (!existsSync(join(set, SENT))) {
      await attempt('backup_upload_failed', async () => {
        needRoom(statSync(join(set, DATABASE)).size);
        await send(set, [DATABASE, JOURNAL].filter(file => existsSync(join(set, file))), 'sets', join(set, DATABASE));
        writeFileSync(join(set, SENT), '', { mode: 0o600 });
      });
    }
  }
  if (copied) await attempt('journal_upload_failed', () => send(join(backups, JOURNAL_DIRECTORY), [JOURNAL], 'journals', join(state, DATABASE)));
  // What the operator has left while backups fail: the newest set that can be restored, and when it is deleted.
  const good = listSets(backups).findLast(set => existsSync(join(backups, set, JOURNAL)));
  const lastSetExpiresAt = good ? new Date(takenAt(good) + KEPT_MS).toISOString() : null;
  const roomLow = roomRunsOut({ state, backups, free });
  if (failures.length) throw Object.assign(new Error('The backup failed.', { cause: failures[0] }), { code: failures[0].code, codes: [...new Set(failures.map(({ code }) => code))], lastSetExpiresAt, roomLow });
  return { event: 'backup', status: 'succeeded', set: newest, taken: due, lastSetExpiresAt, roomLow };
}

// Packs files and encrypts them to the owner's public key, whose private half is never on the host. Neither program gets
// this one's environment, which holds the key of the bucket.
export function createSeal({ recipient, age, tar = '/usr/bin/tar' }) {
  const env = { PATH: '/usr/bin:/bin' };
  const ended = async child => { const [code] = await once(child, 'close'); if (code !== 0) throw new Error('A program ended with an error.'); };
  return async (directory, names, output) => {
    rmSync(output, { force: true });
    const pack = spawn(tar, ['--format=ustar', '-C', directory, '-czf', '-', ...names], { env, stdio: ['ignore', 'pipe', 'ignore'] });
    const encrypt = spawn(age, ['--encrypt', '--recipient', recipient, '--output', output], { env, stdio: ['pipe', 'ignore', 'ignore'] });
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

// `signingKey` is the text of the host's private key.
export function backupSettings(env, signingKey) {
  const { JUSTUP_BACKUP_RECIPIENT: recipient, JUSTUP_BACKUP_ENDPOINT: endpoint, JUSTUP_BACKUP_ACCESS_KEY_ID: accessKeyId, JUSTUP_BACKUP_SECRET_ACCESS_KEY: secretAccessKey } = env;
  let privateKey = null;
  try { privateKey = createPrivateKey(signingKey()); } catch { /* Reported below, without the reason: it could quote the file. */ }
  if (!/^age1[a-z0-9]{58}$/u.test(recipient ?? '') || !/^https:\/\/[a-f0-9]{32}(?:\.eu)?\.r2\.cloudflarestorage\.com$/u.test(endpoint ?? '') || !accessKeyId || !secretAccessKey || privateKey?.asymmetricKeyType !== 'ed25519') {
    throw Object.assign(new Error('Set the four JUSTUP_BACKUP settings and the signing key.'), { code: 'invalid_settings' });
  }
  return { recipient, storage: { endpoint, accessKeyId, secretAccessKey }, privateKey };
}

// The host starts this through the link to the active release; the program that encrypts is beside the runtime.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const started = Date.now();
  const connect = () => {
    const { recipient, storage, privateKey } = backupSettings(process.env, () => readFileSync(join(process.env.CREDENTIALS_DIRECTORY, 'signing-key')));
    return { seal: createSeal({ recipient, age: join(dirname(process.execPath), '../../age/bin/age') }), put: createPut(storage), privateKey };
  };
  try {
    console.log(JSON.stringify({ ...await backUp({ connect }), durationMs: Date.now() - started }));
  } catch (error) {
    console.error(JSON.stringify({ event: 'backup', status: 'failed', error: error.code ?? 'internal_error', errors: error.codes, lastSetExpiresAt: error.lastSetExpiresAt, roomLow: error.roomLow, durationMs: Date.now() - started }));
    process.exitCode = 1;
  }
}
