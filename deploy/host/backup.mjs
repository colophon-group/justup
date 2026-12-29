// Backs up the application database together with its deletion journal, on the volume and encrypted in R2. Read before
// changing when a backup is taken or how long it is kept. systemd starts it every hour as its own user. Each run first copies
// and sends the journal; the first run of a UTC day then copies the database. backup-set.mjs has the format.
import { spawn } from 'node:child_process';
import { createHash, createHmac, createPrivateKey } from 'node:crypto';
import { once } from 'node:events';
import { constants, copyFileSync, createReadStream, existsSync, linkSync, mkdirSync, openAsBlob, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, statfsSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { DELETION_RETENTION_MS, deletionsToReplay } from '../../server/deletion-journal.mjs';
import { checkDatabase, connectDatabase, setMark } from '../../server/database.mjs';
import { DATABASE, JOURNAL, MANIFEST, PACKED, SIGNATURE, checkIntegrity, checkSet, journalIdentity, packDatabase, reading, sync, unpackDatabase, writeManifest } from './backup-set.mjs';

const VOLUME = '/srv/justup_preview', BUCKET = 'justup-backups';
export const KEPT_SETS = 7;
// A copy leaves before it is seven days old. The next run can start almost two hours later, when this one or that one waits
// for an ingest; after three hours without a backup the operator gets a mail.
const HOUR_MS = 3_600_000, CLOCK_SKEW_MS = 5 * 60_000, KEPT_MS = DELETION_RETENTION_MS - 3 * HOUR_MS, SENT = 'sent', CHECKED = 'checked', JOURNAL_DIRECTORY = 'journal';
// The next job sweep needs room beside the finished set for its temporary tables: about 1 GB for 600,000 postings.
const RESERVE_BYTES = 256 * 1024 ** 2, SWEEP_BYTES = 1024 ** 3;
// justup-deploy names them.
const REPLACED = 'replaced-';
const SET = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/u;
export const setName = at => new Date(at).toISOString().replace(/[-:]|\.\d{3}/gu, '');
const takenAt = name => Date.parse(name.replace(SET, '$1-$2-$3T$4:$5:$6Z'));
const day = name => name.slice(0, 8);
// A copy from the future was named while the clock was ahead. No restore accepts it, so it counts as expired.
const recent = (at, now) => at <= now + CLOCK_SKEW_MS && now - at < KEPT_MS;
const listSets = backups => readdirSync(backups).filter(name => SET.test(name)).sort();

// NaN for a copy without a readable manifest, which no restore accepts either.
function copiedAt(directory, file) {
  try { return Date.parse(JSON.parse(readFileSync(join(directory, MANIFEST), 'utf8')).files[file].copiedAt); } catch { return NaN; }
}

// Runs before anything else, also when no new copy can be made. What is neither a set nor the journal was left by a run that was killed.
export function expire({ volume, now }) {
  const backups = join(volume, 'backups');
  // Sets of today do not push earlier ones out.
  const sets = listSets(backups).filter(set => recent(takenAt(set), now)), earlier = sets.filter(set => day(set) < day(setName(now)));
  const keep = new Set([...sets.filter(set => !earlier.includes(set)), ...earlier.slice(1 - KEPT_SETS)]);
  // The databases that a restore replaced.
  for (const name of readdirSync(backups)) if (name.startsWith(REPLACED) && recent(takenAt(name.slice(REPLACED.length)), now)) keep.add(name);
  if (recent(copiedAt(join(backups, JOURNAL_DIRECTORY), JOURNAL), now)) keep.add(JOURNAL_DIRECTORY);
  for (const name of readdirSync(backups)) if (!keep.has(name)) rmSync(join(backups, name), { recursive: true, force: true });
}

// Builds a directory beside its final name, so that only a complete one ever has it.
async function place(backups, name, build) {
  const incoming = join(backups, '.incoming'), target = join(backups, name), replaced = join(backups, '.replaced');
  rmSync(incoming, { recursive: true, force: true });
  mkdirSync(incoming, { mode: 0o700 });
  try {
    await build(incoming);
    sync(incoming);
    if (existsSync(target)) renameSync(target, replaced);
    renameSync(incoming, target);
    sync(backups);
  } finally { for (const path of [incoming, replaced]) rmSync(path, { recursive: true, force: true }); }
}

function copyDatabase({ state, backups, name, clock, privateKey }) {
  return place(backups, name, async directory => {
    const copy = join(directory, DATABASE), at = clock();
    reading(join(state, DATABASE), db => db.prepare('VACUUM INTO ?').run(copy));
    // A copy is not the live database, wherever somebody puts it.
    const db = connectDatabase(copy, { state: 'copy' }); try { setMark(db, 0); } finally { db.close(); }
    reading(copy, checkIntegrity);
    await packDatabase(directory);
    sync(join(directory, PACKED));
    writeManifest(directory, { set: name, copied: { [PACKED]: at }, privateKey });
  });
}

// Checked against the state the database had just before the copy. Without a key the copy is unsigned; it stands beside the
// last signed one until the next run.
function copyJournal({ state, journals, backups, clock, privateKey }) {
  return place(backups, privateKey ? JOURNAL_DIRECTORY : 'journal-unsigned', directory => reading(join(state, DATABASE), db => {
    const copy = join(directory, JOURNAL);
    db.exec('BEGIN');
    db.prepare('SELECT count(*) FROM sqlite_schema').get();
    const at = clock();
    writeFileSync(copy, readFileSync(join(journals, JOURNAL), { flag: constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK }), { mode: 0o600 });
    deletionsToReplay({ db, path: copy });
    sync(copy);
    if (privateKey) writeManifest(directory, { set: null, copied: { [JOURNAL]: at }, privateKey });
  }));
}

function addJournal({ state, backups, name, privateKey, free }) {
  const set = join(backups, name), journal = join(backups, JOURNAL_DIRECTORY);
  // It is unpacked for the check.
  if (free(backups) < databaseBytes(state) + size(join(journal, JOURNAL)) + RESERVE_BYTES) throw noRoom();
  // The new set has no mark that it was sent, so it is sent again with its journal.
  return place(backups, name, async directory => {
    linkSync(join(set, PACKED), join(directory, PACKED));
    copyFileSync(join(journal, JOURNAL), join(directory, JOURNAL));
    await unpackDatabase(directory);
    checkSet(directory);
    rmSync(join(directory, DATABASE));
    sync(join(directory, JOURNAL));
    writeManifest(directory, { set: name, copied: { [PACKED]: copiedAt(set, PACKED), [JOURNAL]: copiedAt(journal, JOURNAL) }, privateKey });
  });
}

const size = path => statSync(path, { throwIfNoEntry: false })?.size ?? 0;
const setBytes = (backups, set) => size(join(backups, set, PACKED)) + size(join(backups, set, JOURNAL));
const newestRestorable = (backups, now) => listSets(backups).findLast(set => recent(takenAt(set), now) && existsSync(join(backups, set, JOURNAL)));
const databaseBytes = state => size(join(state, DATABASE)) + size(join(state, `${DATABASE}-wal`));
// The compressed file is at most 28 % of the copy, so half is ample. The copy is gone before a sweep can start, because the
// two take turns. So the larger is needed of: the copy with its compressed file, and that file with a sweep.
export const bytesForNewSet = database => Math.max(1.5 * database, 0.5 * database + SWEEP_BYTES) + RESERVE_BYTES;
const freeBytes = path => { const { bavail, bsize } = statfsSync(path); return bavail * bsize; };
const noRoom = () => Object.assign(new Error('The volume has too little free space.'), { code: 'backup_no_room' });

// Deletes sets until a new one fits: the oldest that were sent, then the oldest that never were. The newest set that can be
// restored stays, and all do when that would not help. Returns whether one is gone that was never sent.
function makeRoom({ state, backups, free, now }) {
  const sets = listSets(backups), kept = newestRestorable(backups, now) ?? sets.at(-1), given = [], sent = set => existsSync(join(backups, set, SENT));
  let missing = bytesForNewSet(databaseBytes(state)) - free(backups);
  for (const set of [...sets.filter(sent), ...sets.filter(set => !sent(set))]) if (missing > 0 && set !== kept) { given.push(set); missing -= setBytes(backups, set); }
  if (missing > 0) throw noRoom();
  const unsent = given.some(set => !sent(set));
  for (const set of given) rmSync(join(backups, set), { recursive: true, force: true });
  return unsent;
}

// How many sets like the newest can stay while the next one is taken.
function roomBeside({ state, backups, free }) {
  const sets = listSets(backups), room = sets.reduce((sum, set) => sum + setBytes(backups, set), free(backups) - bytesForNewSet(databaseBytes(state)));
  return Math.max(0, Math.min(KEPT_SETS - 1, Math.floor(room / (sets.length ? setBytes(backups, sets.at(-1)) : size(join(state, DATABASE)) || 1))));
}

// `connect()` reads the settings and returns `seal(directory, names, output)`, which writes an encrypted archive,
// `put(key, file)`, which stores it, and `list()`, which returns `{key, bytes, at}` of every object. `signer()` returns the key that signs. A failure carries the step it happened in,
// because its own message may name data. One failure does not stop the rest, above all not the journal.
export async function backUp({ volume = VOLUME, clock = Date.now, connect, signer, free = freeBytes }) {
  const now = clock(), state = join(volume, 'state'), journals = join(volume, 'journal'), backups = join(volume, 'backups'), name = setName(now), sealed = join(backups, '.sealed'), failures = [];
  const attempt = async (code, work) => {
    try { await work(); return true; } catch (cause) { failures.push(Object.assign(new Error('The backup failed.', { cause }), { code: cause.code === 'backup_no_room' ? cause.code : code })); return false; }
  };
  // What the operator has: the sets, when the newest one that can be restored was taken and is deleted, and how many stay from now on.
  const finish = done => {
    const good = newestRestorable(backups, now), at = later => good ? new Date(takenAt(good) + later).toISOString() : null;
    const left = { sets: listSets(backups).length, roomBeside: roomBeside({ state, backups, free }), newestSetAt: at(0), lastSetExpiresAt: at(KEPT_MS) };
    if (failures.length) throw Object.assign(new Error('The backup failed.', { cause: failures[0] }), { code: failures[0].code, codes: [...new Set(failures.map(({ code }) => code))], left });
    return { event: 'backup', status: 'succeeded', ...done, ...left };
  };
  // Copies of anything else than the live database would stand beside the good ones, and outlast them.
  let live = true;
  try { checkDatabase(join(state, DATABASE)); } catch (error) { live = false; failures.push(error); }
  await attempt('backup_expiry_failed', () => expire({ volume, now }));
  if (!live) return finish();
  let remote = null, privateKey = null;
  await attempt('invalid_settings', () => { remote = connect(); });
  await attempt('invalid_signing_key', () => { privateKey = signer(); });
  // Every object has its own name, because the bucket refuses to overwrite one. The journal's identity comes first, so
  // that the copies of another database, such as the empty one of a new host, never look like newer ones of this.
  const send = async (directory, files, folder, identity) => {
    try {
      await remote.seal(directory, [...files, MANIFEST, SIGNATURE], sealed);
      const key = `${identity}/${folder}/${setName(clock())}.tar.age`, bytes = size(sealed);
      await remote.put(key, sealed);
      return { key, bytes };
    } finally { rmSync(sealed, { force: true }); }
  };
  const identity = () => {
    const id = journalIdentity(join(state, DATABASE));
    // It becomes part of an address, and the copy that would have checked it may have failed.
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(id)) throw new Error('The journal has no usable identity.');
    return id;
  };

  // Before the database, so that a run that is killed while it copies that has already sent the journal.
  const copy = async () => await attempt('journal_copy_failed', () => copyJournal({ state, journals, backups, clock, privateKey })) && privateKey !== null;
  let copied = await copy();
  if (copied && remote) await attempt('journal_upload_failed', () => send(join(backups, JOURNAL_DIRECTORY), [JOURNAL], 'journals', identity()));

  // A set from before a restore does not hold the database of now.
  const restoredAt = Math.max(0, ...readdirSync(backups).filter(entry => entry.startsWith(REPLACED)).map(entry => takenAt(entry.slice(REPLACED.length))));
  let newest = listSets(backups).find(set => day(set) === day(name) && takenAt(set) > restoredAt), taken = false;
  if (!newest && privateKey) {
    const before = listSets(backups).findLast(set => takenAt(set) > restoredAt), packed = before && size(join(backups, before, PACKED));
    taken = await attempt('backup_copy_failed', async () => {
      // The new set is made all the same, but the operator has to know.
      if (makeRoom({ state, backups, free, now })) failures.push(Object.assign(new Error('A set was deleted that was never sent.'), { code: 'unsent_set_deleted' }));
      await copyDatabase({ state, backups, name, clock, privateKey });
    });
    if (taken) {
      newest = name;
      if (size(join(backups, name, PACKED)) < packed / 2) failures.push(Object.assign(new Error('The new set is much smaller than the one before.'), { code: 'set_much_smaller' }));
      // The first copy could lack a deletion that the copied database knows. The set carries the second one.
      copied = await copy();
    }
  }
  // A database copy is kept and sent without a good journal too; a later run adds the journal.
  if (newest) {
    const set = join(backups, newest);
    if (copied && !existsSync(join(set, JOURNAL))) await attempt('journal_copy_failed', () => addJournal({ state, backups, name: newest, privateKey, free }));
    if (remote && !existsSync(join(set, SENT))) {
      await attempt('backup_upload_failed', async () => {
        if (free(backups) < setBytes(backups, newest) + RESERVE_BYTES) throw noRoom();
        const sent = await send(set, [PACKED, JOURNAL].filter(file => existsSync(join(set, file))), 'sets', identity());
        writeFileSync(join(set, SENT), JSON.stringify(sent), { mode: 0o600 });
      });
    }
    // Once a day, and every hour while something is wrong: is the set there, and does the bucket delete what is old?
    if (remote && existsSync(join(set, SENT)) && !existsSync(join(set, CHECKED))) {
      let objects;
      const { key, bytes } = JSON.parse(readFileSync(join(set, SENT), 'utf8')), expect = (code, right) => attempt(code, () => { if (!right) throw new Error('The bucket does not hold what it should.'); });
      if (await attempt('bucket_not_listed', async () => { objects = await remote.list(); })) {
        const present = await expect('bucket_set_missing', objects.some(object => object.key === key && object.bytes === bytes));
        const expiring = await expect('bucket_keeps_too_long', objects.every(object => clock() - object.at <= DELETION_RETENTION_MS));
        if (present && expiring) writeFileSync(join(set, CHECKED), '', { mode: 0o600 });
      }
    }
  }
  return finish({ set: newest, taken });
}

// Packs files and encrypts them to the owner's public key, whose private half is never on the host. Neither program gets
// this one's environment, which holds the key of the bucket.
export function createSeal({ recipient, age, tar = '/usr/bin/tar' }) {
  const env = { PATH: '/usr/bin:/bin' };
  const ended = async child => { const [code] = await once(child, 'close'); if (code !== 0) throw new Error('A program ended with an error.'); };
  return async (directory, names, output) => {
    rmSync(output, { force: true });
    const pack = spawn(tar, ['--format=ustar', '-C', directory, '-cf', '-', ...names], { env, stdio: ['ignore', 'pipe', 'ignore'] });
    const encrypt = spawn(age, ['--encrypt', '--recipient', recipient, '--output', output], { env, stdio: ['pipe', 'ignore', 'ignore'] });
    await Promise.all([pipeline(pack.stdout, encrypt.stdin), ended(pack), ended(encrypt)]);
  };
}

// AWS Signature Version 4, which R2's S3 interface uses. Returns the headers of the signed request.
export function signRequest({ method, url, headers = {}, payloadSha256, accessKeyId, secretAccessKey, region = 'auto', now }) {
  const { host, pathname, searchParams } = new URL(url), stamp = setName(now), scope = `${day(stamp)}/${region}/s3/aws4_request`;
  const hash = value => createHash('sha256').update(value).digest('hex'), hmac = (key, value) => createHmac('sha256', key).update(value).digest();
  const sent = { ...headers, 'x-amz-content-sha256': payloadSha256, 'x-amz-date': stamp };
  const signed = Object.entries({ ...sent, host }).map(([key, value]) => [key.toLowerCase(), value]).sort(([a], [b]) => a < b ? -1 : 1), names = signed.map(([key]) => key).join(';');
  const encoded = value => encodeURIComponent(value).replace(/[!'()*]/gu, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
  const query = [...searchParams].map(pair => pair.map(encoded).join('=')).sort().join('&');
  const request = [method, pathname, query, ...signed.map(([key, value]) => `${key}:${value}`), '', names, payloadSha256].join('\n');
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

// Every object of the bucket. The keys are ours and need no decoding.
export function createList({ endpoint, accessKeyId, secretAccessKey, request = fetch, clock = Date.now }) {
  return async () => {
    const objects = [], value = (text, name) => new RegExp(`<${name}>([^<]*)</${name}>`, 'u').exec(text)?.[1];
    for (let token = null, page = 0; page < 100; page++) {
      const url = new URL(`${endpoint}/${BUCKET}`);
      url.searchParams.set('list-type', '2');
      if (token) url.searchParams.set('continuation-token', token);
      const headers = signRequest({ method: 'GET', url, payloadSha256: createHash('sha256').digest('hex'), accessKeyId, secretAccessKey, now: clock() });
      const response = await request(url, { headers, redirect: 'error', signal: AbortSignal.timeout(60_000) }), text = await response.text();
      if (!response.ok || !text.includes('<ListBucketResult')) throw new Error(`R2 answered ${response.status}.`);
      for (const [, entry] of text.matchAll(/<Contents>(.*?)<\/Contents>/gsu)) objects.push({ key: value(entry, 'Key'), bytes: Number(value(entry, 'Size')), at: Date.parse(value(entry, 'LastModified')) });
      if (value(text, 'IsTruncated') !== 'true') return objects;
      token = value(text, 'NextContinuationToken');
      if (!token) break;
    }
    throw new Error('The list of the bucket has no end.');
  };
}

export function backupSettings(env) {
  const { JUSTUP_BACKUP_RECIPIENT: recipient, JUSTUP_BACKUP_ENDPOINT: endpoint, JUSTUP_BACKUP_ACCESS_KEY_ID: accessKeyId, JUSTUP_BACKUP_SECRET_ACCESS_KEY: secretAccessKey } = env;
  if (!/^age1[a-z0-9]{58}$/u.test(recipient ?? '') || !/^https:\/\/[a-f0-9]{32}(?:\.eu)?\.r2\.cloudflarestorage\.com$/u.test(endpoint ?? '') || !accessKeyId || !secretAccessKey) throw new Error('Set the four JUSTUP_BACKUP settings.');
  return { recipient, storage: { endpoint, accessKeyId, secretAccessKey } };
}
export function readSigningKey(text) {
  const key = createPrivateKey(text);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('The signing key is of another kind.');
  return key;
}

// The host starts this through the link to the active release; the program that encrypts is beside the runtime.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const started = Date.now();
  const connect = () => {
    const { recipient, storage } = backupSettings(process.env);
    return { seal: createSeal({ recipient, age: join(dirname(process.execPath), '../../age/bin/age') }), put: createPut(storage), list: createList(storage) };
  };
  const signer = () => readSigningKey(readFileSync(join(process.env.CREDENTIALS_DIRECTORY, 'signing-key')));
  try {
    console.log(JSON.stringify({ ...await backUp({ connect, signer }), finishedAt: new Date().toISOString(), durationMs: Date.now() - started }));
  } catch (error) {
    console.error(JSON.stringify({ event: 'backup', status: 'failed', error: error.code ?? 'internal_error', errors: error.codes, ...error.left, durationMs: Date.now() - started }));
    process.exitCode = 1;
  }
}
