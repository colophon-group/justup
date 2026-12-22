// Deletions people asked for, kept in a file beside the database so that a
// restored backup can repeat them. Read when changing deletion, backups or restore.
import { closeSync, constants, fstatSync, fsyncSync, ftruncateSync, lstatSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { locked } from './maintenance.mjs';
import { hasRemoval, REMOVAL_KINDS } from './removals.mjs';
import { problem, transaction } from './store.mjs';

// Backups expire at this age, and so does an entry: every backup older than it is gone.
export const DELETION_RETENTION_MS = 7 * 86_400_000;
// The database notes every minute that it saw the journal, so an entry written much
// later than that note was not made against this copy of the database.
const SEEN_WINDOW_MS = 3 * 60_000;
// What an entry can name. Each table has a random `id` that stands for one record for good.
const TABLES = { account: 'auth_accounts', search: 'justup_searches', company_request: 'justup_company_requests', recovered_draft: 'justup_recovered_drafts' };
const known = kind => Object.hasOwn(TABLES, kind) || REMOVAL_KINDS.includes(kind);
const ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const RESTORED = 'The database holds records deleted since it was copied. Prepare it with --prepare-restored-db.';
const unavailable = () => problem('deletion_unavailable', 503, 'Deletion is temporarily unavailable.');
const exact = (value, keys) => value !== null && typeof value === 'object' && Object.keys(value).join() === keys;

// A service composed without a journal cannot delete account data.
export const noDeletionJournal = () => { throw unavailable(); };
export const deletionJournalPath = dbPath => dbPath === ':memory:' ? null : join(dirname(resolve(dbPath)), 'deletion-journal.jsonl');

const hasTable = (db, name) => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name));
// Whether the deletion is still to be done. A removal is done when the database remembers it, whether or not it ever held the posting.
const stored = (db, { kind, id }) => REMOVAL_KINDS.includes(kind) ? !hasRemoval(db, { kind, id }) : hasTable(db, TABLES[kind]) && Boolean(db.prepare(`SELECT 1 FROM ${TABLES[kind]} WHERE id=?`).get(id));

const isEntry = line => (exact(line, 'at,kind,id') || exact(line, 'at,kind,id,postings') && Array.isArray(line.postings) && line.postings.every(id => ID.test(id)))
  && Number.isSafeInteger(line.at) && known(line.kind) && ID.test(line.id);

// The first line is {journal,since}: the journal's identity and the time from
// which it is complete. Then {at,kind,id} per deletion, with the IDs of its `postings` for a removed company or address, and {kept} for a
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
  try {
    const [head, ...lines] = whole.split('\n').slice(0, -1).map(line => JSON.parse(line));
    if (!exact(head, 'journal,since') || !ID.test(head.journal) || !Number.isSafeInteger(head.since)) throw new Error();
    for (const line of lines) {
      if (exact(line, 'kept')) { for (const entry of entries) if (entry.id === line.kept) entry.kept = true; }
      else if (isEntry(line)) entries.push({ ...line, kept: false });
      else throw new Error();
    }
    return { journal: head.journal, since: head.since, entries, bytes: Buffer.byteLength(whole), torn: whole !== text };
  } catch { throw new Error('The deletion journal is damaged.'); }
}

function syncDirectory(path) { const fd = openSync(path, 'r'); try { fsyncSync(fd); } finally { closeSync(fd); } }

function replace(path, { journal, since, entries }) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    // In shared storage, whose directory hands its group on, the group may read: the backup runs as its own user.
    const fd = openSync(temporary, 'wx', statSync(dirname(path)).mode & 0o2000 ? 0o640 : 0o600);
    try {
      writeFileSync(fd, [{ journal, since }, ...entries.map(({ at, kind, id, postings }) => ({ at, kind, id, postings }))].map(line => `${JSON.stringify(line)}\n`).join(''));
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(temporary, path);
    syncDirectory(dirname(path));
  } finally { rmSync(temporary, { force: true }); }
}

function exists(path) {
  try { lstatSync(path); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

// What the database noted about its journal: the identity, when it last saw it, and
// the newest deletion in it. A backup carries the note as of the time it was taken.
const createNote = db => db.exec(`CREATE TABLE IF NOT EXISTS justup_deletion_journal(id INTEGER PRIMARY KEY CHECK(id=1),
  journal_id TEXT NOT NULL,seen_at INTEGER NOT NULL,last_at INTEGER,last_id TEXT) STRICT`);
const readNote = db => db.prepare('SELECT * FROM justup_deletion_journal WHERE id=1').get();
const writeNote = (db, { journal, at, last }) => db.prepare('INSERT OR REPLACE INTO justup_deletion_journal VALUES(1,?,?,?,?)').run(journal, at, last?.at ?? null, last?.id ?? null);
const newest = entries => entries.findLast(entry => !entry.kept);
// Why this journal cannot be the noted one, or null. The noted deletion must be in
// it unless it has expired; otherwise the file is an old or shortened copy.
function mismatch(note, { journal, since, entries }) {
  if (note.journal_id !== journal) return 'The deletion journal belongs to another database.';
  if (note.last_id !== null && note.last_at >= since && !entries.some(entry => entry.at === note.last_at && entry.id === note.last_id))
    return 'The deletion journal lacks deletions that the database knows. Put its latest copy back.';
  return null;
}

// Opens the live database's journal. Every write holds the SQLite write
// reservation, so API processes sharing the database never interleave.
// `report` receives {event} objects for the operator.
export function openDeletionJournal({ db, path, now = Date.now, report = () => {} }) {
  if (path === null) return { ok: () => true, record() {}, settle() {}, maintain() {} };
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

  // A process that dies between its entry and its SQL commit, or whose commit and `kept` line both fail, leaves the last
  // deletion undone. Whoever holds the write lock next marks it as kept before writing anything, so only the last entry can
  // ever be undone. Returns the ID it marked, or null. An entry much later than the database last saw the journal was made against another copy.
  function closeUndone(state) {
    const last = state.entries.at(-1);
    if (!last || last.kept || !stored(db, last)) return null;
    const note = readNote(db);
    if (!note || last.at > note.seen_at + SEEN_WINDOW_MS) throw new Error(RESTORED);
    append({ kept: last.id });
    last.kept = true;
    return last.id;
  }
  // The same before an entry, unless the last line is the one this process wrote.
  function closeForeign() {
    const { ino, size } = lstatSync(path);
    if (end?.ino === ino && end.size === size) return null;
    const state = current();
    if (!state.torn) end = { ino, size: state.bytes };
    return closeUndone(state);
  }

  // A rolled-back deletion leaves its record stored; a replay must not remove it.
  function settle() {
    if (!unsettled) return;
    if (stored(db, unsettled)) {
      // Another process may have written since: its undone deletion goes first, and it may have deleted this record.
      const keep = () => { if (closeForeign() !== unsettled.id && stored(db, unsettled)) append({ kept: unsettled.id }); };
      if (db.isTransaction) keep(); else transaction(db, keep);
    }
    unsettled = null;
  }

  // Call once per SQL transaction, inside it and before deleting the record.
  function record(kind, id, postings) {
    if (!db.isTransaction) throw new TypeError('A deletion is recorded inside its SQL transaction.');
    if (!known(kind) || !ID.test(id) || postings?.some(posting => !ID.test(posting))) throw new TypeError('Unknown deletion.');
    try {
      settle();
      closeForeign();
      unsettled = { kind, id };
      const entry = { at: currentTime(), kind, id, postings };
      append(entry);
      // Commits or rolls back with the deletion itself.
      writeNote(db, { journal: readNote(db).journal_id, at: entry.at, last: entry });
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
        end = null;
        const state = current();
        closeUndone(state);
        const at = currentTime(), cutoff = now() - DELETION_RETENTION_MS;
        writeNote(db, { journal: state.journal, at, last: newest(state.entries) });
        if (state.entries.some(entry => entry.at <= cutoff)) replace(path, { journal: state.journal, since: Math.max(state.since, cutoff + 1),
          entries: state.entries.filter(entry => entry.at > cutoff && !entry.kept) });
      });
      setWorking(true);
    } catch (error) {
      if (locked(error)) throw error;
      setWorking(false, error);
    }
  }

  transaction(db, () => {
    createNote(db);
    const note = readNote(db);
    if (!exists(path)) {
      if (note) throw new Error('The deletion journal of this database is missing. Put its latest copy back.');
      replace(path, { journal: randomUUID(), since: now(), entries: [] });
    }
    const state = read(path), last = state.entries.at(-1), problem = note ? mismatch(note, state) : null;
    if (problem) throw new Error(problem);
    if (state.entries.some(entry => entry !== last && !entry.kept && stored(db, entry))) throw new Error(RESTORED);
    closeUndone(state);
    if (!note) writeNote(db, { journal: state.journal, at: now(), last: null });
    writeNote(db, { journal: state.journal, at: currentTime(), last: newest(state.entries) });
  });
  return { ok: () => working, record, settle, maintain };
}

// Starts a journal for a live database whose own is lost or damaged, keeping the old
// file aside. No earlier backup is covered by the new one.
export function startNewDeletionJournal({ db, path, now = Date.now }) {
  transaction(db, () => {
    createNote(db);
    const note = readNote(db);
    if (exists(path)) {
      let usable = false;
      try { usable = !note || mismatch(note, read(path)) === null; } catch { /* Damaged. */ }
      if (usable) throw new Error('The deletion journal is intact and stays in use.');
      renameSync(path, `${path}.${randomUUID()}.old`);
    }
    const journal = randomUUID(), at = Math.max(now(), note?.seen_at ?? 0);
    replace(path, { journal, since: at, entries: [] });
    writeNote(db, { journal, at, last: null });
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
