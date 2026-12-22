// What a backup consists of and how it is proven: files, and a manifest that the host signs. Read before changing either
// side of a backup. An operator checks an opened backup and unpacks its database with:
// node deploy/host/backup-set.mjs <directory> <public-key> [<directory of the journal to restore it with>]
import { createHash, createPublicKey, sign as signBytes, verify } from 'node:crypto';
import { closeSync, createReadStream, createWriteStream, existsSync, fsyncSync, lstatSync, openSync, readFileSync, readSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { createGunzip, createGzip } from 'node:zlib';
import { connectDatabase } from '../../server/database.mjs';
import { DELETION_RETENTION_MS, deletionsToReplay } from '../../server/deletion-journal.mjs';
import { SCHEMA_VERSION, assertCurrentSchema } from '../../server/schema.mjs';

// A set holds the database compressed; the manifest vouches for the compressed file.
export const DATABASE = 'preview.sqlite', PACKED = `${DATABASE}.gz`, JOURNAL = 'deletion-journal.jsonl', MANIFEST = 'manifest.json', SIGNATURE = 'manifest.sig';
const CLOCK_SKEW_MS = 5 * 60_000, SPKI_ED25519 = Buffer.from('302a300506032b6570032100', 'hex');
const refuse = (code, detail) => { throw Object.assign(new Error('The backup is refused.'), { code, detail }); };

export function sync(path) { const descriptor = openSync(path, 'r'); try { fsyncSync(descriptor); } finally { closeSync(descriptor); } }
export function reading(path, work) { const db = connectDatabase(path, { readOnly: true }); try { return work(db); } finally { db.close(); } }

function sha256(path) {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return null;
  const hash = createHash('sha256'), chunk = Buffer.alloc(1024 * 1024), descriptor = openSync(path, 'r');
  try { for (let count; (count = readSync(descriptor, chunk)) > 0;) hash.update(chunk.subarray(0, count)); } finally { closeSync(descriptor); }
  return hash.digest('hex');
}

// `copied` maps each file to the time its copy began; `set` is the set's name, or null for a journal on its own.
export function writeManifest(directory, { set, copied, privateKey }) {
  const files = Object.fromEntries(Object.entries(copied).map(([name, at]) => [name, { copiedAt: new Date(at).toISOString(), sha256: sha256(join(directory, name)) }]));
  const bytes = Buffer.from(`${JSON.stringify({ version: 1, set, files })}\n`);
  for (const [name, content] of [[MANIFEST, bytes], [SIGNATURE, signBytes(null, bytes, privateKey).toString('hex')]]) {
    writeFileSync(join(directory, name), content, { mode: 0o600 });
    sync(join(directory, name));
  }
}

// `publicKey` is the host's key as `justup-deploy install` prints it. Returns when each file was copied.
export function readManifest(directory, { publicKey, now }) {
  if (!/^[a-f0-9]{64}$/u.test(publicKey)) refuse('public_key_invalid');
  const key = createPublicKey({ key: Buffer.concat([SPKI_ED25519, Buffer.from(publicKey, 'hex')]), format: 'der', type: 'spki' });
  let bytes, signature;
  try { bytes = readFileSync(join(directory, MANIFEST)); signature = Buffer.from(readFileSync(join(directory, SIGNATURE), 'utf8'), 'hex'); } catch { refuse('manifest_missing'); }
  if (!verify(null, bytes, key, signature)) refuse('signature_invalid');
  const { version, set, files } = JSON.parse(bytes);
  if (version !== 1) refuse('manifest_version_unknown');
  for (const name of [PACKED, JOURNAL]) if (existsSync(join(directory, name)) !== Object.hasOwn(files, name)) refuse('files_differ');
  const copied = {};
  for (const [name, file] of Object.entries(files)) {
    if (sha256(join(directory, name)) !== file.sha256) refuse('files_differ');
    copied[name] = Date.parse(file.copiedAt);
    if (copied[name] > now + CLOCK_SKEW_MS || copied[name] <= now - DELETION_RETENTION_MS) refuse('too_old_or_from_the_future');
  }
  // A journal copied before the database may lack its last deletions, whether or not the database can tell.
  if (copied[JOURNAL] < copied[PACKED]) refuse('journal_older_than_database');
  return { set, copied };
}

// The journal's identity, which stays with a database for as long as its journal does.
export const journalIdentity = path => reading(path, db => db.prepare('SELECT journal_id FROM justup_deletion_journal WHERE id=1').get().journal_id);

export function checkDatabase(db) {
  const epoch = db.prepare('PRAGMA user_version').get().user_version;
  if (epoch !== SCHEMA_VERSION) refuse('schema_epoch_differs', `the database has ${epoch}, this release ${SCHEMA_VERSION}`);
  assertCurrentSchema(db);
  if (db.prepare('PRAGMA integrity_check(1)').get().integrity_check !== 'ok') throw new Error('The copied database is damaged.');
}
export async function packDatabase(directory) {
  const path = join(directory, DATABASE);
  await pipeline(createReadStream(path), createGzip(), createWriteStream(join(directory, PACKED), { flags: 'wx', mode: 0o600 }));
  rmSync(path);
}
// Puts the database beside its compressed file and checks it.
export async function unpackDatabase(directory) {
  const path = join(directory, DATABASE);
  rmSync(path, { force: true });
  try {
    await pipeline(createReadStream(join(directory, PACKED)), createGunzip(), createWriteStream(path, { flags: 'wx', mode: 0o600 }));
    reading(path, checkDatabase);
  } catch (error) { rmSync(path, { force: true }); throw error; }
}
// Throws unless the unpacked database opens, is undamaged and can be restored with the journal beside it.
export function checkSet(directory) {
  reading(join(directory, DATABASE), db => { checkDatabase(db); deletionsToReplay({ db, path: join(directory, JOURNAL) }); });
}

// A set can be restored with another journal only when that was copied after its database. In an older one, deletions made
// while the database was copied are missing, and nothing in the database shows that.
export function checkJournal(directory, copied, journal, options) {
  const { copied: other } = readManifest(journal, options);
  if (!other[JOURNAL]) refuse('journal_missing');
  if (other[JOURNAL] < copied[PACKED]) refuse('journal_older_than_database');
  try { reading(join(directory, DATABASE), db => deletionsToReplay({ db, path: join(journal, JOURNAL) })); } catch { refuse('journal_does_not_cover_database'); }
  return other[JOURNAL];
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const [directory, publicKey, journal, ...more] = process.argv.slice(2), usage = 'usage: backup-set.mjs <directory> <public-key> [<directory of the journal>]';
  try {
    if (!publicKey || more.length) throw Object.assign(new Error(), { code: usage });
    const options = { publicKey, now: Date.now() }, { set, copied } = readManifest(directory, options), time = at => new Date(at).toISOString();
    if (copied[PACKED]) await unpackDatabase(directory);
    else if (journal) refuse('database_missing');
    const other = journal && checkJournal(directory, copied, journal, options);
    console.log(JSON.stringify({ set, copiedAt: Object.fromEntries(Object.entries(copied).map(([name, at]) => [name, time(at)])), ...other && { journalCopiedAt: time(other) } }, null, 2));
  } catch (error) {
    console.error(`Refused: ${error.code ?? 'the database does not open or is damaged'}${error.detail ? ` (${error.detail})` : ''}`);
    process.exitCode = 1;
  }
}
