// Deletions people asked for, kept in a file beside the database so that a
// restored backup can repeat them. Read when changing deletion, backups or restore.
import { closeSync, constants, fstatSync, fsyncSync, ftruncateSync, linkSync, lstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { refusal } from './database.mjs';
import { locked } from './maintenance.mjs';
import { problem, transaction } from './store.mjs';

// Backups expire at this age, and so does an entry: every backup older than it is gone.
export const DELETION_RETENTION_MS = 7 * 86_400_000;
// The database notes every minute that it saw the journal, so an entry written much
// later than that note was not made against this copy of the database.
const SEEN_WINDOW_MS = 3 * 60_000;
// What an entry can name. Each table has a random `id` that stands for one record for good.
const TABLES = { account: 'auth_accounts', search: 'justup_searches', company_request: 'justup_company_requests', recovered_draft: 'justup_recovered_drafts' };
const ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const unavailable = () => problem('deletion_unavailable', 503, 'Deletion is temporarily unavailable.');
const exact = (value, keys) => value !== null && typeof value === 'object' && Object.keys(value).join() === keys;

// A service composed without a journal cannot delete account data.
export const noDeletionJournal = () => { throw unavailable(); };

const hasTable = (db, name) => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name));
const stored = (db, { kind, id }) => hasTable(db, TABLES[kind]) && Boolean(db.prepare(`SELECT 1 FROM ${TABLES[kind]} WHERE id=?`).get(id));

// The first line is {journal,since}: the journal's identity and the time from
// which it is complete. {opened} follows when the site was open to readers, or may have been. Then {at,kind,id} per deletion, and {kept} for a
// deletion whose transaction rolled back.
function read(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let text;
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1) throw new Error('The deletion journal is not a regular file.');
    text = readFileSync(fd, 'utf8');
  } finally { closeSync(fd); }
  // An append cut short has no newline, and its SQL transaction never committed.
  const whole = text.slice(0, text.lastIndexOf('\n') + 1), entries = [];
  let opened = null;
  try {
    const [head, ...lines] = whole.split('\n').slice(0, -1).map(line => JSON.parse(line));
    if (!exact(head, 'journal,since') || !ID.test(head.journal) || !Number.isSafeInteger(head.since)) throw new Error();
    for (const line of lines) {
      if (exact(line, 'kept')) { for (const entry of entries) if (entry.id === line.kept) entry.kept = true; }
      else if (exact(line, 'at,kind,id') && Number.isSafeInteger(line.at) && Object.hasOwn(TABLES, line.kind) && ID.test(line.id)) entries.push({ ...line, kept: false });
      else if (exact(line, 'opened') && Number.isSafeInteger(line.opened)) opened ??= line.opened;
      else throw new Error();
    }
    return { journal: head.journal, since: head.since, opened, entries, bytes: Buffer.byteLength(whole), torn: whole !== text };
  } catch { throw Object.assign(new Error('The deletion journal is damaged.'), { code: 'deletion_journal_damaged' }); }
}

export function syncDirectory(path) { const fd = openSync(path, 'r'); try { fsyncSync(fd); } finally { closeSync(fd); } }

// `put` moves the finished file to its place: a rename replaces what is there, a link fails.
function place(path, { journal, since, opened, entries }, put) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const fd = openSync(temporary, 'wx', 0o600);
    try {
      writeFileSync(fd, [{ journal, since }, ...(opened === null ? [] : [{ opened }]), ...entries.map(({ at, kind, id }) => ({ at, kind, id }))].map(line => `${JSON.stringify(line)}\n`).join(''));
      fsyncSync(fd);
    } finally { closeSync(fd); }
    put(temporary, path);
  } finally { rmSync(temporary, { force: true }); }
}

function write(path, state) { place(path, state, renameSync); syncDirectory(dirname(path)); }

function exists(path) {
  try { lstatSync(path); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

// What the database noted about its journal: the identity, when it last saw it, and
// the newest deletion in it. A backup carries the note as of the time it was taken.
const createNote = db => db.exec(`CREATE TABLE IF NOT EXISTS justup_deletion_journal(id INTEGER PRIMARY KEY CHECK(id=1),
  journal_id TEXT NOT NULL,seen_at INTEGER NOT NULL,last_at INTEGER,last_id TEXT,opened_at INTEGER) STRICT`);
const readNote = db => db.prepare('SELECT * FROM justup_deletion_journal WHERE id=1').get();
const writeNote = (db, { journal, at, last, opened }) => db.prepare('INSERT OR REPLACE INTO justup_deletion_journal VALUES(1,?,?,?,?,?)').run(journal, at, last?.at ?? null, last?.id ?? null, opened);
const newest = entries => entries.findLast(entry => !entry.kept);
// Why this journal cannot be the noted one, or null. The noted deletion must be in
// it unless it has expired; otherwise the file is an old or shortened copy.
function mismatch(note, { journal, since, opened, entries }) {
  if (note.journal_id !== journal) return 'The deletion journal belongs to another database.';
  if (note.last_id !== null && note.last_at >= since && !entries.some(entry => entry.at === note.last_at && entry.id === note.last_id))
    return 'The deletion journal lacks deletions that the database knows. Put its latest copy back.';
  if (opened === null && (note.opened_at ?? null) !== null) return 'The deletion journal is from before the site opened. Put its latest copy back.';
  return null;
}

// Opens the live database's journal. Every write holds the SQLite write
// reservation, so API processes sharing the database never interleave.
// `report` receives {event} objects for the operator.
export function openDeletionJournal({ db, path, now = Date.now, report = () => {} }) {
  if (path === null) return { ok: () => true, noteOpening() {}, record() {}, settle() {}, maintain() {} };
  // The latest recorded deletion, until its transaction is known to have committed.
  let unsettled = null, working = true, clockReported = false;
  // The file and its length after the last append, which spare the next one a full read.
  let end = null;
  const tell = event => { try { report(event); } catch { /* Reporting cannot stop a deletion. */ } };
  function setWorking(value, error) {
    if (working !== value) tell(value ? { event: 'deletion_journal_recovered' } : { event: 'deletion_journal_failed', reason: error.message });
    working = value;
  }
  // Times never run backwards. A note from the future means that the clock had
  // jumped forward, which can drop entries too early; their backups are then refused.
  function currentTime() {
    const at = now(), seenAt = readNote(db)?.seen_at ?? at;
    if (seenAt - at > SEEN_WINDOW_MS && !clockReported) { clockReported = true; tell({ event: 'deletion_journal_clock_behind', aheadMs: seenAt - at }); }
    return Math.max(at, seenAt);
  }
  function current() {
    const state = read(path), problem = mismatch(readNote(db), state);
    if (problem) throw new Error(problem);
    return state;
  }
  function append(line) {
    const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK), text = `${JSON.stringify(line)}\n`;
    try {
      const { ino, size } = fstatSync(fd);
      if (end?.ino !== ino || end.size !== size) {
        const state = current();
        if (state.torn) ftruncateSync(fd, state.bytes);
        end = { ino, size: state.bytes };
      }
      const written = { ino, size: end.size + Buffer.byteLength(text) };
      end = null;
      writeFileSync(fd, text);
      fsyncSync(fd);
      end = written;
    } finally { closeSync(fd); }
  }

  // A rolled-back deletion leaves its record stored; a replay must not remove it.
  function settle() {
    if (!unsettled) return;
    if (stored(db, unsettled)) {
      const keep = () => append({ kept: unsettled.id });
      if (db.isTransaction) keep(); else transaction(db, keep);
    }
    unsettled = null;
  }

  // Call once per SQL transaction, inside it and before deleting the record.
  function record(kind, id) {
    if (!db.isTransaction) throw new TypeError('A deletion is recorded inside its SQL transaction.');
    if (!Object.hasOwn(TABLES, kind) || !ID.test(id)) throw new TypeError('Unknown deletion.');
    try {
      settle();
      unsettled = { kind, id };
      const entry = { at: currentTime(), kind, id };
      append(entry);
      // Commits or rolls back with the deletion itself.
      const { journal_id: journal, opened_at: opened } = readNote(db);
      writeNote(db, { journal, at: entry.at, last: entry, opened });
      setWorking(true);
    } catch (error) { setWorking(false, error); throw unavailable(); }
    // Transactions are synchronous: this one has ended when the callback runs.
    setImmediate(() => { try { settle(); } catch (error) { setWorking(false, error); /* The next deletion, maintenance or startup settles it. */ } });
  }

  // Passes a held write lock on to the caller: it says nothing about the journal.
  function maintain() {
    try {
      settle();
      transaction(db, () => {
        const state = current(), at = currentTime(), cutoff = now() - DELETION_RETENTION_MS;
        writeNote(db, { journal: state.journal, at, last: newest(state.entries), opened: state.opened });
        if (state.entries.some(entry => entry.at <= cutoff)) write(path, { journal: state.journal, since: Math.max(state.since, cutoff + 1), opened: state.opened,
          entries: state.entries.filter(entry => entry.at > cutoff && !entry.kept) });
        end = null;
      });
      setWorking(true);
    } catch (error) {
      if (locked(error)) throw error;
      setWorking(false, error);
    }
  }

  transaction(db, () => {
    const note = hasTable(db, 'justup_deletion_journal') ? readNote(db) : null;
    if (!note) throw refusal('database_no_journal_note');
    if (!exists(path)) throw new Error('The deletion journal of this database is missing. Put its latest copy back.');
    const state = read(path), last = state.entries.at(-1), problem = mismatch(note, state);
    if (problem) throw new Error(problem);
    const kept = state.entries.filter(entry => !entry.kept && stored(db, entry));
    // A crash before the SQL commit can leave only the last deletion undone, moments
    // after the database last saw the journal. Anything else is an older copy.
    if (kept.some(entry => entry !== last || entry.at > note.seen_at + SEEN_WINDOW_MS)) throw new Error('The database holds records deleted since it was copied. Prepare it with --prepare-restored-db.');
    if (kept.length) { append({ kept: last.id }); last.kept = true; }
    writeNote(db, { journal: state.journal, at: currentTime(), last: newest(state.entries), opened: state.opened });
  });
  // Before the first reader is let in. It stays in the journal for good, also when a restored database is older.
  function noteOpening() {
    transaction(db, () => {
      if (current().opened !== null) return;
      const { journal_id: journal, seen_at: at, last_at, last_id } = readNote(db), opened = now();
      append({ opened });
      writeNote(db, { journal, at, last: last_id === null ? null : { at: last_at, id: last_id }, opened });
    });
  }
  return { ok: () => working, noteOpening, record, settle, maintain };
}

// The journal of a new database: its note first, then its file, which fails with EEXIST when a journal is there.
export function noteNewDeletionJournal({ db, now = Date.now }) {
  const journal = randomUUID(), at = now();
  createNote(db);
  writeNote(db, { journal, at, last: null, opened: null });
  return { journal, since: at, opened: null, entries: [] };
}
export const placeNewDeletionJournal = (path, state) => place(path, state, linkSync);

// Starts a journal for a database whose own is lost or damaged, keeping the old
// file aside. No earlier backup is covered by the new one.
export function startNewDeletionJournal({ db, path, now = Date.now }) {
  transaction(db, () => {
    createNote(db);
    const note = readNote(db);
    if (exists(path)) {
      // Only a damaged journal is lost. One that cannot be read for another reason ends the command.
      let state = null;
      try { state = read(path); } catch (error) { if (error.code !== 'deletion_journal_damaged') throw error; }
      if (state) throw new Error(note && mismatch(note, state) === null ? 'The deletion journal is intact and stays in use.'
        : 'A readable deletion journal that does not fit this database is there and stays. It may hold deletions that a restore must repeat.');
      renameSync(path, `${path}.${randomUUID()}.old`);
    }
    const journal = randomUUID(), at = Math.max(now(), note?.seen_at ?? 0);
    // Only the old one knew whether the site was ever open.
    write(path, { journal, since: at, opened: at, entries: [] });
    writeNote(db, { journal, at, last: null, opened: at });
  });
}

// The deletions a restored database must repeat, oldest first, and the time of the
// newest one in the journal. Refuses a backup the journal cannot vouch for.
export function deletionsToReplay({ db, path }) {
  const state = read(path), note = hasTable(db, 'justup_deletion_journal') ? readNote(db) : null;
  if (!note || note.journal_id !== state.journal || note.seen_at < state.since) throw new Error('The deletion journal does not cover this backup.');
  const problem = mismatch(note, state);
  if (problem) throw new Error(problem);
  return { deletions: state.entries.filter(entry => !entry.kept && stored(db, entry)), lastEntryAt: newest(state.entries)?.at ?? null };
}

// What the journal and the note of it know of readers: whether the site was open, and whether somebody deleted something. Throws when the
// journal is not whole or is not the one the database noted.
export function readerTraces({ db, path }) {
  const note = readNote(db);
  // Also when the journal is an older copy. The release before may have had no such column.
  if ((note?.opened_at ?? null) !== null) return { opened: true, deletions: false };
  const state = read(path), problem = note ? mismatch(note, state) : 'The database has no note of its deletion journal.';
  if (problem || state.torn) throw new Error(problem ?? 'The deletion journal ends in the middle of a line.');
  return { opened: state.opened !== null, deletions: state.entries.some(entry => Object.hasOwn(TABLES, entry.kind)) };
}
