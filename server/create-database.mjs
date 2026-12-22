// The only way to a new database. `main.mjs --create-database`, the local seed and
// tests call it; no service does. Read when changing how a database starts.
import { linkSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { LIVE_MARK, SIDE_FILES, isThere, refusal, setMark, deletionJournalPath } from './database.mjs';
import { noteNewDeletionJournal, placeNewDeletionJournal, syncDirectory } from './deletion-journal.mjs';
import { openStore } from './store.mjs';

// recreateDatabase leaves this note beside the database until it has finished: the folder it moves the old files into.
export const begunNote = path => `${resolve(path)}.recreating`;
export const begunRecreation = path => isThere(begunNote(path)) ? readFileSync(begunNote(path), 'utf8').trim() : null;

// A live database with its deletion journal, whole but not in place yet. `fill` writes into it first. `place` never
// replaces a file; without it, `discard` leaves nothing behind.
export function buildDatabase(path, { sharedState = false, now = Date.now, fill = () => {} } = {}) {
  const target = resolve(path), journalPath = deletionJournalPath(target), temporary = `${target}.${randomUUID()}.new`;
  const discard = () => { for (const end of ['', ...SIDE_FILES]) rmSync(temporary + end, { force: true }); };
  let journal;
  try {
    const store = openStore(temporary, { sharedState, state: 'new' });
    try { fill(store.db); journal = noteNewDeletionJournal({ db: store.db, now }); setMark(store.db, LIVE_MARK); } finally { store.close(); }
  } catch (error) { discard(); throw error; }
  function place() {
    let journalPlaced = false, placed = false;
    try {
      // Unlike a rename, a link never replaces what another creation has put there.
      placeNewDeletionJournal(journalPath, journal);
      journalPlaced = true;
      linkSync(temporary, target);
      placed = true;
    } catch (error) { throw error.code === 'EEXIST' ? refusal('database_exists') : error; }
    finally { if (journalPlaced && !placed) rmSync(journalPath, { force: true }); }
    syncDirectory(dirname(target));
  }
  return { place, discard };
}

// Makes a live database and its deletion journal, or refuses when a part of one is there.
// It is built under another name and appears whole, or not at all.
export function createDatabase(path, { sharedState = false, now = Date.now } = {}) {
  const target = resolve(path);
  // Shared storage needs an owner and a group that only its installer can give.
  if (!sharedState) mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  if (begunRecreation(target) !== null) throw refusal('database_recreation_begun');
  // The journal is looked for first: another creation places the database right after it.
  const journalLeft = isThere(deletionJournalPath(target));
  if (['', ...SIDE_FILES].some(end => isThere(target + end))) throw refusal('database_exists');
  if (journalLeft) throw refusal('database_journal_left');
  const built = buildDatabase(target, { sharedState, now });
  try { built.place(); } finally { built.discard(); }
}
