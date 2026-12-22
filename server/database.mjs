// Which file the product may open as its database. A live database says so in its
// header: createDatabase and a finished restore set the mark, and every program
// checks it before SQLite opens the file. No other file opens a database. Read when
// adding a program that needs one.
import { closeSync, constants, existsSync, lstatSync, openSync, readSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { SCHEMA_VERSION, assertCurrentSchema } from './schema.mjs';

// SQLite's application_id of a live database: the letters "JUST".
export const LIVE_MARK = 0x4A555354;
// "JUSP": a copy whose preparation has begun. It is never prepared a second time.
export const PREPARING_MARK = 0x4A555350;
const HEADER_BYTES = 100, SIGNATURE = Buffer.from('SQLite format 3\0', 'latin1');
const CAUSES = ['database_missing', 'database_empty', 'database_unreadable', 'database_other_release', 'database_not_live', 'database_half_prepared',
  'database_has_old_wal', 'database_no_journal_note', 'database_exists', 'database_journal_left'];
export const refusal = code => Object.assign(new Error(`The application database was refused: ${code}.`), { code });

export const isThere = path => { try { lstatSync(path); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; } };

// Beside the database unless `path` names another place. In shared storage it has to: every service that may write the
// database's directory could replace a journal in it.
export function deletionJournalPath(dbPath, { path, sharedState = false } = {}) {
  if (dbPath === ':memory:') return null;
  const beside = dirname(resolve(dbPath)), chosen = path ?? join(beside, 'deletion-journal.jsonl');
  if (!isAbsolute(chosen) || sharedState && dirname(resolve(chosen)) === beside) throw new Error('Set JUSTUP_DELETION_JOURNAL_PATH to a file in a directory that only the API can write.');
  return chosen;
}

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
// - copy: any database that is not half prepared, for the commands that work on a backup.
// - preparing: a copy that prepareRestoredDatabase has begun with.
export function checkDatabase(path, { state = 'live' } = {}) {
  const { schema, mark, usesLog } = readHeader(path), isLive = mark === LIVE_MARK, hasLog = isThere(`${path}-wal`);
  if (schema !== SCHEMA_VERSION) throw refusal('database_other_release');
  if (state === 'live' ? !isLive : state === 'preparing' && mark !== PREPARING_MARK) throw refusal('database_not_live');
  if (state === 'copy' && mark === PREPARING_MARK) throw refusal('database_half_prepared');
  // SQLite writes a log that lies beside a file into it, also one that another database left. A copy has none of its own,
  // and neither has a new or a prepared database before its first opening, which changes the header before it makes the log.
  // The log may be the last way to the other database's newest rows, so nothing here moves or deletes it.
  if (isLive ? hasLog && !usesLog && !readHeader(path).usesLog : hasLog || isThere(`${path}-shm`)) throw refusal('database_has_old_wal');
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
    assertCurrentSchema(db);
    // What SQLite reads, with the log, has to say the same as the file.
    if (db.prepare('PRAGMA application_id').get().application_id !== mark) throw refusal('database_not_live');
    return db;
  } catch (error) { db.close(); throw error; }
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
export function setMark(db, mark) {
  if (db.prepare('PRAGMA journal_mode = DELETE').get().journal_mode !== 'delete') throw new Error('Another program is using this database file.');
  db.exec(`PRAGMA application_id = ${mark}`);
}

// Ends a command whose database was refused with one line for the operator. False for any other error.
export function reportRefusal(error) {
  if (!CAUSES.includes(error?.code)) return false;
  console.error(JSON.stringify({ event: 'database_refused', error: error.code }));
  process.exitCode = 1;
  return true;
}
