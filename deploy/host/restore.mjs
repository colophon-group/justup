// Puts a backup in place of the live database. Read with "Operate backups" in server/README.md. justup-deploy starts it as
// the API's user while the API, the runner and the ingest are stopped.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { deletionsToReplay } from '../../server/deletion-journal.mjs';
import { prepareRestoredDatabase } from '../../server/main.mjs';
import { DATABASE, JOURNAL, REPLACED, RESTORING, UPLOAD, checkDatabase, clearRestore, needRoom, setName } from './backup.mjs';

const refuse = code => { throw Object.assign(new Error('The backup cannot be restored.'), { code }); };
const regular = path => { const info = lstatSync(path, { throwIfNoEntry: false }); return Boolean(info?.isFile() && info.nlink === 1); };

// The identity in a journal's first line, or null when there is no journal.
function identity(path) {
  if (!existsSync(path)) return null;
  if (!regular(path)) refuse('journal_damaged');
  try { return JSON.parse(readFileSync(path, { encoding: 'utf8', flag: constants.O_RDONLY | constants.O_NOFOLLOW }).split('\n')[0]).journal; } catch { return refuse('journal_damaged'); }
}
function reading(path, code, work) {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return work(db); } catch { return refuse(code); } finally { db.close(); }
}

// Only the two files of a set, whatever else the archive holds.
export async function unpackSet(input, directory, tar = '/usr/bin/tar') {
  const child = spawn(tar, ['-xzf', '-', '-C', directory, '--no-same-permissions', DATABASE, JOURNAL], { stdio: [input, 'ignore', 'ignore'] });
  const [code] = await once(child, 'close');
  if (code !== 0) refuse('archive_invalid');
}

// `source` names a set on the volume, or is 'upload' for an archive that `unpack(directory)` places.
export async function restore({ volume, source, now = Date.now(), unpack, free }) {
  const state = join(volume, 'state'), backups = join(volume, 'backups'), upload = join(backups, UPLOAD), uploaded = source === 'upload';
  const live = join(state, DATABASE), liveJournal = join(state, JOURNAL), prepared = join(state, RESTORING);
  clearRestore(volume);
  try {
    if (uploaded) { mkdirSync(upload, { mode: 0o700 }); await unpack(upload); }
    const set = uploaded ? upload : join(backups, source);
    if (!regular(join(set, DATABASE))) refuse('set_not_found');
    needRoom(backups, 2 * statSync(join(set, DATABASE)).size, free);
    copyFileSync(join(set, DATABASE), prepared);

    // The live journal knows every deletion. Another copy counts only when there is none, or, for an upload, when the live
    // one belongs to the empty database of a new host.
    const wanted = reading(prepared, 'set_damaged', db => { checkDatabase(db); return db.prepare('SELECT journal_id FROM justup_deletion_journal WHERE id=1').get().journal_id; }), current = identity(liveJournal);
    let journal = liveJournal;
    if (current !== wanted) {
      if (current !== null && !uploaded) refuse('journal_of_another_database');
      journal = [...(uploaded ? [] : [join(backups, JOURNAL)]), join(set, JOURNAL)].find(path => identity(path) === wanted) ?? refuse('journal_missing');
    }
    reading(prepared, 'journal_does_not_cover_set', db => deletionsToReplay({ db, path: journal }));
    const result = await prepareRestoredDatabase({ dbPath: prepared, journalPath: journal, now: () => now });
    // The runner and the ingest open this file through the shared group.
    chmodSync(prepared, 0o660);
    swap({ state, replaced: join(state, REPLACED + setName(now)), prepared, live, liveJournal, journal });
    return { event: 'restore', status: 'succeeded', set: source, journal: journal === liveJournal ? 'live' : 'copy', ...result };
  } finally { clearRestore(volume); }
}

// Without a pause in between, so that a signal cannot stop it halfway; an error moves everything back.
function swap({ state, replaced, prepared, live, liveJournal, journal }) {
  const moved = [], move = (from, to) => { renameSync(from, to); moved.push([from, to]); };
  mkdirSync(replaced, { mode: 0o700 });
  try {
    for (const name of [DATABASE, `${DATABASE}-wal`, `${DATABASE}-shm`]) if (existsSync(join(state, name))) move(join(state, name), join(replaced, name));
    if (journal === liveJournal) copyFileSync(liveJournal, join(replaced, JOURNAL));
    else {
      if (existsSync(liveJournal)) move(liveJournal, join(replaced, JOURNAL));
      const incoming = join(replaced, 'incoming');
      copyFileSync(journal, incoming); chmodSync(incoming, 0o600);
      move(incoming, liveJournal);
    }
    move(prepared, live);
  } catch (error) {
    for (const [from, to] of moved.reverse()) renameSync(to, from);
    rmSync(replaced, { recursive: true, force: true });
    throw error;
  }
}
