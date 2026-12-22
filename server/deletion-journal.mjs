// Deletions people asked for, kept in a file beside the database so that a
// restored backup can repeat them. Read when changing deletion, backups or restore.
import { closeSync, constants, fstatSync, fsyncSync, ftruncateSync, lstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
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
export const deletionJournalPath = dbPath => dbPath === ':memory:' ? null : join(dirname(resolve(dbPath)), 'deletion-journal.jsonl');

const hasTable = (db, name) => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name));
const stored = (db, { kind, id }) => hasTable(db, TABLES[kind]) && Boolean(db.prepare(`SELECT 1 FROM ${TABLES[kind]} WHERE id=?`).get(id));

// The first line is {journal,since}: the journal's identity and the time from
// which it is complete. Then {at,kind,id} per deletion, and {kept} for a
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
      else if (exact(line, 'at,kind,id') && Number.isSafeInteger(line.at) && Object.hasOwn(TABLES, line.kind) && ID.test(line.id)) entries.push({ ...line, kept: false });
      else throw new Error();
    }
    return { journal: head.journal, since: head.since, entries, bytes: Buffer.byteLength(whole), torn: whole !== text };
  } catch { throw new Error('The deletion journal is damaged.'); }
}

function syncDirectory(path) { const fd = openSync(path, 'r'); try { fsyncSync(fd); } finally { closeSync(fd); } }

function replace(path, { journal, since, entries }) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const fd = openSync(temporary, 'wx', 0o600);
    try {
      writeFileSync(fd, [{ journal, since }, ...entries.map(({ at, kind, id }) => ({ at, kind, id }))].map(line => `${JSON.stringify(line)}\n`).join(''));
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(temporary, path);
    syncDirectory(dirname(path));
  } finally { rmSync(temporary, { force: true }); }
}

function append(path, line) {
  const { bytes, torn } = read(path), fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW);
  try {
    if (torn) ftruncateSync(fd, bytes);
    writeFileSync(fd, `${JSON.stringify(line)}\n`);
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

function exists(path) {
  try { lstatSync(path); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

// Opens the live database's journal. Every write holds the SQLite write
// reservation, so API processes sharing the database never interleave.
export function openDeletionJournal({ db, path, now = Date.now, logger = () => {} }) {
  if (path === null) return { record() {}, settle() {}, maintain() {} };
  // The latest recorded deletion, until its transaction is known to have committed.
  let unsettled = null, clockReported = false;
  const lastSeen = () => db.prepare('SELECT journal_id,seen_at FROM justup_deletion_journal WHERE id=1').get();
  // Times never run backwards. A note from the future means that the clock had
  // jumped forward, which can drop entries too early; their backups are then refused.
  function currentTime() {
    const at = now(), seenAt = lastSeen()?.seen_at ?? at;
    if (seenAt - at > SEEN_WINDOW_MS && !clockReported) {
      clockReported = true;
      try { logger({ event: 'deletion_journal_clock_behind', aheadMs: seenAt - at }); } catch { /* Logging cannot stop a deletion. */ }
    }
    return Math.max(at, seenAt);
  }
  const markSeen = journal => db.prepare('INSERT INTO justup_deletion_journal VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET journal_id=excluded.journal_id,seen_at=excluded.seen_at').run(journal, currentTime());

  // A rolled-back deletion leaves its record stored; a replay must not remove it.
  function settle() {
    if (!unsettled) return;
    if (stored(db, unsettled)) {
      const keep = () => append(path, { kept: unsettled.id });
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
      append(path, { at: currentTime(), kind, id });
    } catch { throw unavailable(); }
    // Transactions are synchronous: this one has ended when the callback runs.
    setImmediate(() => { try { settle(); } catch { /* The next deletion, maintenance or startup settles it. */ } });
  }

  function maintain() {
    settle();
    transaction(db, () => {
      const state = read(path), cutoff = now() - DELETION_RETENTION_MS;
      if (state.entries.some(entry => entry.at <= cutoff)) replace(path, { journal: state.journal, since: Math.max(state.since, cutoff + 1),
        entries: state.entries.filter(entry => entry.at > cutoff && !entry.kept) });
      markSeen(state.journal);
    });
  }

  transaction(db, () => {
    db.exec('CREATE TABLE IF NOT EXISTS justup_deletion_journal(id INTEGER PRIMARY KEY CHECK(id=1),journal_id TEXT NOT NULL,seen_at INTEGER NOT NULL) STRICT');
    const seen = lastSeen();
    if (!exists(path)) {
      if (seen) throw new Error('The deletion journal of this database is missing. Put its latest copy back.');
      replace(path, { journal: randomUUID(), since: now(), entries: [] });
    }
    const { journal, entries } = read(path), last = entries.at(-1);
    if (seen && seen.journal_id !== journal) throw new Error('The deletion journal belongs to another database.');
    const kept = entries.filter(entry => !entry.kept && stored(db, entry));
    // A crash before the SQL commit can leave only the last deletion undone, moments
    // after the database last saw the journal. Anything else is an older copy.
    if (kept.some(entry => entry !== last || !seen || entry.at > seen.seen_at + SEEN_WINDOW_MS)) throw new Error('The database holds records deleted since it was copied. Prepare it with --prepare-restored-db.');
    if (kept.length) append(path, { kept: last.id });
    markSeen(journal);
  });
  return { record, settle, maintain };
}

// The deletions a restored database must repeat, oldest first. Refuses a backup
// the journal cannot vouch for.
export function deletionsToReplay({ db, path }) {
  const { journal, since, entries } = read(path);
  const seen = hasTable(db, 'justup_deletion_journal') ? db.prepare('SELECT journal_id,seen_at FROM justup_deletion_journal WHERE id=1').get() : null;
  if (seen?.journal_id !== journal || seen.seen_at < since) throw new Error('The deletion journal does not cover this backup.');
  return entries.filter(entry => !entry.kept && stored(db, entry));
}
