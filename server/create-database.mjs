// The only way to a new database. `main.mjs --create-database`, the local seed and
// tests call it; no service does. Read when changing how a database starts.
import { linkSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { LIVE_MARK, SIDE_FILES, isThere, refusal, setMark, deletionJournalPath } from './database.mjs';
import { noteNewDeletionJournal, placeNewDeletionJournal, syncDirectory } from './deletion-journal.mjs';
import { openStore } from './store.mjs';

// Where recreateDatabase puts old databases, one folder each. The ending says that its work is not finished.
export const BEGUN = '.begun';
export const asideFolder = path => join(dirname(resolve(path)), 'set-aside');
export function begunRecreation(path) {
  const parent = asideFolder(path), name = isThere(parent) ? readdirSync(parent).find(entry => entry.endsWith(BEGUN)) : undefined;
  return name === undefined ? null : join(parent, name);
}

// Makes a live database and its deletion journal, or refuses when a part of one is there.
// It is built under another name and appears whole, or not at all. `fill` writes into it before that; only
// recreateDatabase gives it, and only it goes on with what it has begun.
export function createDatabase(path, { sharedState = false, now = Date.now, fill } = {}) {
  const target = resolve(path), journalPath = deletionJournalPath(target), temporary = `${target}.${randomUUID()}.new`;
  // Shared storage needs an owner and a group that only its installer can give.
  if (!sharedState) mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  if (!fill && begunRecreation(target)) throw refusal('database_recreation_begun');
  // The journal is looked for first: another creation places the database right after it.
  const journalLeft = isThere(journalPath);
  if (['', ...SIDE_FILES].some(end => isThere(target + end))) throw refusal('database_exists');
  if (journalLeft) throw refusal('database_journal_left');
  let journalPlaced = false, placed = false;
  try {
    const store = openStore(temporary, { sharedState, state: 'new' });
    let journal;
    try { fill?.(store.db); journal = noteNewDeletionJournal({ db: store.db, now }); setMark(store.db, LIVE_MARK); } finally { store.close(); }
    // Unlike a rename, a link never replaces what another creation has put there.
    placeNewDeletionJournal(journalPath, journal);
    journalPlaced = true;
    linkSync(temporary, target);
    placed = true;
  } catch (error) { throw error.code === 'EEXIST' ? refusal('database_exists') : error; }
  finally {
    if (journalPlaced && !placed) rmSync(journalPath, { force: true });
    for (const end of ['', ...SIDE_FILES]) rmSync(temporary + end, { force: true });
  }
  syncDirectory(dirname(target));
}
