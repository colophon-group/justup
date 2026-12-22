// The only way to a new database. `main.mjs --create-database`, the local seed and
// tests call it; no service does. Read when changing how a database starts.
import { linkSync, lstatSync, mkdirSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { refusal, setLiveMark } from './database.mjs';
import { createDeletionJournal, deletionJournalPath } from './deletion-journal.mjs';
import { openStore } from './store.mjs';

const isThere = path => { try { lstatSync(path); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; } };

// Makes a live database and its deletion journal, or throws database_exists when a part
// of one is there. It is built under another name and appears whole, or not at all.
export function createDatabase(path, { sharedState = false, deletionJournalPath: chosen, now = Date.now } = {}) {
  const target = resolve(path), journalPath = deletionJournalPath(target, { path: chosen, sharedState }), temporary = `${target}.${randomUUID()}.new`;
  // Shared storage needs an owner and a group that only its installer can give.
  if (!sharedState) mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  if ([target, `${target}-wal`, `${target}-shm`, journalPath].some(isThere)) throw refusal('database_exists');
  let journalPlaced = false, placed = false;
  try {
    const store = openStore(temporary, { sharedState, state: 'new' });
    try {
      createDeletionJournal({ db: store.db, path: journalPath, now });
      journalPlaced = true;
      setLiveMark(store.db, true);
    } finally { store.close(); }
    // Unlike a rename, a link never replaces what another creation has put there.
    linkSync(temporary, target);
    placed = true;
  } catch (error) { throw error.code === 'EEXIST' ? refusal('database_exists') : error; }
  finally {
    if (journalPlaced && !placed) rmSync(journalPath, { force: true });
    for (const end of ['', '-wal', '-shm']) rmSync(temporary + end, { force: true });
  }
}
