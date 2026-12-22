// Which file the product may open as its database. A live database says so in its
// header: createDatabase and a finished restore set the mark, and every program
// checks it before SQLite opens the file. No other file opens a database. Read when
// adding a program that needs one.
import { closeSync, constants, lstatSync, openSync, readSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { SCHEMA_VERSION, assertCurrentSchema } from './schema.mjs';

// SQLite's application_id of a live database: the letters "JUST".
export const LIVE_MARK = 0x4A555354;
const HEADER_BYTES = 100, SIGNATURE = Buffer.from('SQLite format 3\0', 'latin1');
const CAUSES = ['database_missing', 'database_empty', 'database_unreadable', 'database_other_release', 'database_not_live', 'database_has_old_wal', 'database_no_journal_note', 'database_exists'];
export const refusal = code => Object.assign(new Error(`The application database was refused: ${code}.`), { code });

export const isThere = path => { try { lstatSync(path); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; } };

function readHeader(path) {
  let info;
  try { info = lstatSync(path); }
  catch (error) { throw refusal(['ENOENT', 'ENOTDIR'].includes(error.code) ? 'database_missing' : 'database_unreadable'); }
  if (info.isFile() && info.size === 0) throw refusal('database_empty');
  const header = Buffer.alloc(HEADER_BYTES);
  let read = 0;
  if (info.isFile()) try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try { read = readSync(fd, header, 0, HEADER_BYTES, 0); } finally { closeSync(fd); }
  } catch { /* Reported below. */ }
  if (read < HEADER_BYTES || !header.subarray(0, SIGNATURE.length).equals(SIGNATURE)) throw refusal('database_unreadable');
  return { schema: header.readUInt32BE(60), mark: header.readUInt32BE(68) };
}

// Throws a refusal unless this is a live database of this release. Reads the header only, so
// the file, its -wal and its -shm stay as they are. `live: false` also takes a copy that is not live and stands alone.
export function checkDatabase(path, { live = true } = {}) {
  const { schema, mark } = readHeader(path);
  if (schema !== SCHEMA_VERSION) throw refusal('database_other_release');
  if (mark === LIVE_MARK) return;
  if (live) throw refusal('database_not_live');
  // SQLite would write a log left by another database into the copy. The log may be the last
  // way to that database's newest rows, so nothing here moves or deletes it.
  if ([`${path}-wal`, `${path}-shm`].some(isThere)) throw refusal('database_has_old_wal');
}
function open(location, options = {}) {
  const db = new DatabaseSync(location, { ...options, timeout: 5000 });
  // Overwrites deleted rows with zeros. The setting belongs to the connection, so each one needs it.
  try { db.exec('PRAGMA secure_delete = ON'); return db; } catch (error) { db.close(); throw error; }
}
// One in memory, or the empty file that createDatabase fills.
export const newDatabase = path => open(path);
export function connectDatabase(path, { live = true, readOnly = false } = {}) {
  checkDatabase(path, { live });
  // These modes never create a file, also when it disappears after the check.
  const db = open(`${pathToFileURL(resolve(path)).href}?mode=${readOnly ? 'ro' : 'rw'}`, { readOnly });
  try { assertCurrentSchema(db); return db; } catch (error) { db.close(); throw error; }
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

// The mark reaches the file after everything written before it, and is there when this returns.
export function setLiveMark(db, live) {
  const settle = () => { const reason = truncateLog(db); if (reason !== null) throw new Error(`The database file could not be completed: ${reason}.`); };
  settle();
  db.exec(`PRAGMA application_id = ${live ? LIVE_MARK : 0}`);
  settle();
}

// Ends a command whose database was refused with one line for the operator. False for any other error.
export function reportRefusal(error) {
  if (!CAUSES.includes(error?.code)) return false;
  console.error(JSON.stringify({ event: 'database_refused', error: error.code }));
  process.exitCode = 1;
  return true;
}
