// Which file the product may open as its database. A live database says so in its
// header: createDatabase and a finished restore set the mark, and every program
// checks it before SQLite opens the file. No other file opens a database. Read when
// adding a program that needs one.
import { closeSync, constants, existsSync, lstatSync, openSync, readSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { locked } from './maintenance.mjs';
import { SCHEMA_VERSION, assertCurrentSchema } from './schema.mjs';

// SQLite's application_id of a live database: the letters "JUST".
export const LIVE_MARK = 0x4A555354;
// "JUSP": a copy whose preparation has begun. It is never prepared a second time.
export const PREPARING_MARK = 0x4A555350;
// "JUSA": the database of a site that was never open, on its way out. No program opens it any more.
export const ASIDE_MARK = 0x4A555341;
const HEADER_BYTES = 100, SIGNATURE = Buffer.from('SQLite format 3\0', 'latin1');
const CAUSES = ['database_missing', 'database_empty', 'database_unreadable', 'database_other_release', 'database_not_live', 'database_half_prepared',
  'database_has_old_wal', 'database_no_journal_note', 'database_exists', 'database_journal_left',
  // From --recreate-database and --delete-set-aside, the first also from --create-database.
  'database_recreation_begun', 'site_was_opened', 'opening_unknown', 'database_in_use', 'database_damaged', 'database_has_accounts', 'database_has_visitors',
  'database_has_billing', 'database_has_other_data', 'database_has_deletions', 'deletion_journal_unknown', 'database_has_no_import',
  'database_carry_failed', 'set_aside_unsafe'];
export const refusal = code => Object.assign(new Error(`The application database was refused: ${code}.`), { code });

export const isThere = path => { try { lstatSync(path); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; } };

// What SQLite keeps beside a database file: the write-ahead log, its index, and the journal that undoes a cut-off write.
export const SIDE_FILES = ['-wal', '-shm', '-journal'];
const hasSideFile = path => SIDE_FILES.some(end => isThere(path + end));

export const deletionJournalPath = dbPath => dbPath === ':memory:' ? null : join(dirname(resolve(dbPath)), 'deletion-journal.jsonl');

function readHeader(path) {
  let info;
  try { info = lstatSync(path); }
  catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw refusal('database_unreadable');
    // A journal without its database: this site has run, and its database is lost.
    throw refusal(existsSync(deletionJournalPath(path)) ? 'database_journal_left' : 'database_missing');
  }
  if (info.isFile() && info.size === 0) throw refusal('database_empty');
  const header = Buffer.alloc(HEADER_BYTES);
  let read = 0;
  if (info.isFile()) try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try { read = readSync(fd, header, 0, HEADER_BYTES, 0); } finally { closeSync(fd); }
  } catch { /* Reported below. */ }
  if (read < HEADER_BYTES || !header.subarray(0, SIGNATURE.length).equals(SIGNATURE)) throw refusal('database_unreadable');
  return { schema: header.readUInt32BE(60), mark: header.readUInt32BE(68), usesLog: header[18] === 2 };
}

// Throws a refusal unless the file is a database of this release in the given state, and returns its mark.
// Reads the header only, so the file, its -wal and its -shm stay as they are. The states:
// - live: what every program works with.
// - copy: a database to prepare, with the live mark or without. It stands alone.
// - any: a live database or a copy, for the command that starts a new deletion journal for either.
// - preparing: a copy that prepareRestoredDatabase has begun with.
// - aside: a live database of this or an earlier release, or one that recreateDatabase has begun with.
export function checkDatabase(path, { state = 'live' } = {}) {
  const { schema, mark, usesLog } = readHeader(path), isLive = mark === LIVE_MARK || state === 'aside' && mark === ASIDE_MARK;
  if (state === 'aside' ? !schema || schema > SCHEMA_VERSION : schema !== SCHEMA_VERSION) throw refusal('database_other_release');
  if (['live', 'aside'].includes(state) ? !isLive : state === 'preparing' && mark !== PREPARING_MARK) throw refusal('database_not_live');
  if (['copy', 'any'].includes(state) && mark === PREPARING_MARK) throw refusal('database_half_prepared');
  // SQLite writes a log or a journal that lies beside a file into it, also one that another database left. A copy has none of
  // its own. A new or a prepared database has no log before its first opening, which changes the header before it makes one;
  // a -journal can be its own, from a write that was cut off, and SQLite needs it then.
  // These files may be the last way to the other database's newest rows, so nothing here moves or deletes them.
  if (isLive && state !== 'copy' ? isThere(`${path}-wal`) && !usesLog && !readHeader(path).usesLog : hasSideFile(path)) throw refusal('database_has_old_wal');
  return mark;
}
function open(location, options = {}) {
  const db = new DatabaseSync(location, { ...options, timeout: 5000 });
  // Overwrites deleted rows with zeros. The setting belongs to the connection, so each one needs it.
  try { db.exec('PRAGMA secure_delete = ON'); return db; } catch (error) { db.close(); throw error; }
}
// One in memory, or the empty file that createDatabase fills.
export const newDatabase = path => open(path);
export function connectDatabase(path, { state = 'live', readOnly = false } = {}) {
  const mark = checkDatabase(path, { state });
  // These modes never create a file, also when it disappears after the check.
  const db = open(`${pathToFileURL(resolve(path)).href}?mode=${readOnly ? 'ro' : 'rw'}`, { readOnly });
  try {
    if (state !== 'aside') assertCurrentSchema(db);
    // What SQLite reads, with the log, has to say the same as the file.
    if (db.prepare('PRAGMA application_id').get().application_id !== mark) throw refusal('database_not_live');
    return db;
  } catch (error) { db.close(); throw error; }
}

// Every service calls it, and several can be the first at once. SQLite does not wait for the others here by itself.
export function startLog(db) {
  for (const until = performance.now() + 5000; ;) {
    try { db.exec('PRAGMA journal_mode = WAL'); return; }
    catch (error) { if (!locked(error) || performance.now() >= until) throw error; }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
}

// Writes the write-ahead log into the database file and empties it, so that no older copy of a deleted row stays
// there. It waits for no other process. Null when done, or what stopped it: `busy` for another
// reader or writer, otherwise SQLite's result code, for example `sqlite_13` for a full disk.
export function truncateLog(db) {
  const { timeout } = db.prepare('PRAGMA busy_timeout').get();
  try {
    db.exec('PRAGMA busy_timeout = 0');
    return db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy === 0 ? null : 'busy';
  } catch (error) { return `sqlite_${error.errcode ?? 'unknown'}`; } finally { db.exec(`PRAGMA busy_timeout = ${timeout}`); }
}

// Leaves the log first: everything written before is then in the file itself, the mark follows it there,
// and no log stays beside the file. The next opening by a service starts a new log.
// `check` runs when no other program has the file open, and the mark is not set when it throws.
export function setMark(db, mark, check = () => {}) {
  const inUse = () => Object.assign(new Error('Another program is using this database file.'), { code: 'database_in_use' });
  if (db.prepare('PRAGMA journal_mode = DELETE').get().journal_mode !== 'delete') throw inUse();
  db.exec('BEGIN EXCLUSIVE');
  try {
    // Another program may have started a log in between.
    if (db.prepare('PRAGMA journal_mode').get().journal_mode !== 'delete') throw inUse();
    check();
    db.exec(`PRAGMA application_id = ${mark}`);
    db.exec('COMMIT');
  } catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }
}

// Ends a command whose database was refused with one line for the operator. False for any other error.
export function reportRefusal(error) {
  if (!CAUSES.includes(error?.code)) return false;
  console.error(JSON.stringify({ event: 'database_refused', error: error.code }));
  process.exitCode = 1;
  return true;
}
