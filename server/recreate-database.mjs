// Starts a site that was never open over with a new database, for a release with other tables. `main.mjs --recreate-database`
// moves the old files into a folder of their own, and `--delete-set-aside` deletes them after the next import. Read when
// adding a table or changing who may start over.
import { lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { ASIDE_MARK, SIDE_FILES, connectDatabase, deletionJournalPath, isThere, refusal, setMark } from './database.mjs';
import { BEGUN, asideFolder, begunRecreation, createDatabase } from './create-database.mjs';
import { readerTraces, syncDirectory } from './deletion-journal.mjs';
import { locked } from './maintenance.mjs';
import { createSpendLedger } from './spend-ledger.mjs';
import { openStore, transaction } from './store.mjs';

// What a closed site fills by itself: listings, the Hiring Wire with its tasks, and what each start notes. Preparing a
// backup fills the mail counts. A name stays here as long as a release that used it can be the one before.
const CLOSED_SITE = new Set(['justup_jobs', 'justup_job_feed', 'justup_ingest_runs', 'justup_ingest_writer', 'justup_companies', 'justup_company_aliases', 'justup_value_sets', 'justup_value_set_members',
  'hiring_wire_editions', 'hiring_wire_executions', 'hiring_wire_schedule', 'justup_tasks', 'justup_model_executions',
  'justup_processing_admission', 'justup_deletion_journal', 'justup_billing_restore', 'justup_sign_in_delivery', 'justup_sign_in_mail_usage']);
const SEARCH_INDEX = /^justup_job_titles(?:_|$)/;
// What the new database gets from the old one: removals that somebody asked for, and what the paid providers have cost,
// so that starting over neither brings a posting back nor gives the month's money a second time.
const CARRIED = ['justup_removals', 'justup_model_spend', 'justup_model_spend_reservations', 'justup_model_spend_halts'];
// A row in any other table is taken for a reader's. The first cause that fits is named.
const CAUSES = [[/^auth_/, 'database_has_accounts'], [/^justup_(?:visitors|workspaces|retired_visitor_tokens)$/, 'database_has_visitors'],
  [/^(?:access_|justup_billing_)/, 'database_has_billing'], [/^/, 'database_has_other_data']];
// The API makes them together. One without the others means that something is lost.
const READERS = ['auth_accounts', 'justup_visitors', 'justup_workspaces'];

const tablesOf = db => db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'").all().map(row => row.name);
const columnsOf = (db, table) => db.prepare('SELECT name FROM pragma_table_info(?)').all(table).map(row => row.name);
const hasRows = (db, table) => Boolean(db.prepare(`SELECT 1 FROM "${table}" LIMIT 1`).get());

function carry(from, to) {
  createSpendLedger({ db: to });
  transaction(to, () => { for (const table of CARRIED) if (tablesOf(from).includes(table)) {
    const columns = columnsOf(from, table).map(name => `"${name}"`), insert = to.prepare(`INSERT INTO "${table}"(${columns}) VALUES(${columns.map(() => '?')})`);
    for (const row of from.prepare(`SELECT ${columns} FROM "${table}"`).iterate()) insert.run(...Object.values(row));
  } });
}
// Whether this release has a place for every row that is carried over.
function canCarry(from) {
  const store = openStore();
  try { createSpendLedger({ db: store.db }); return CARRIED.every(table => !tablesOf(from).includes(table) || !hasRows(from, table) || columnsOf(from, table).every(name => columnsOf(store.db, table).includes(name))); }
  finally { store.close(); }
}

// The host writes this file before the site first opens. A folder that this process cannot see, or that is not the one
// of the database's volume, would look like a site that was never open.
function assertNeverOpened(path, dbPath) {
  if (path === undefined) return;
  let opened;
  try {
    const folder = dirname(path);
    if (!isAbsolute(path) || relative(folder, dbPath).startsWith('..') || lstatSync(folder).dev !== lstatSync(dirname(dbPath)).dev) throw new Error();
    readdirSync(folder);
    opened = isThere(path);
  } catch { throw refusal('opening_unknown'); }
  if (opened) throw refusal('site_was_opened');
}

function assertUnused(db, journalPath) {
  if (db.prepare('PRAGMA quick_check(1)').get().quick_check !== 'ok') throw refusal('database_damaged');
  const tables = tablesOf(db), present = READERS.filter(name => tables.includes(name)).length;
  if (present && present < READERS.length) throw refusal('database_damaged');
  const filled = tables.filter(name => !CLOSED_SITE.has(name) && !CARRIED.includes(name) && !SEARCH_INDEX.test(name) && hasRows(db, name));
  for (const [names, cause] of CAUSES) if (filled.some(name => names.test(name))) throw refusal(cause);
  let traces;
  try { traces = readerTraces({ db, path: journalPath }); } catch { throw refusal('deletion_journal_unknown'); }
  if (traces.opened) throw refusal('site_was_opened');
  if (traces.deletions) throw refusal('database_has_deletions');
  if (!canCarry(db)) throw refusal('database_has_other_data');
}

// What a creation that was cut off leaves under names of its own.
function clearUnfinished(target, journalPath) {
  for (const [path, end] of [[target, /^\.[a-f0-9-]{36}\.new(?:-wal|-shm|-journal)?$/], [journalPath, /^\.[a-f0-9-]{36}\.tmp$/]])
    for (const name of readdirSync(dirname(path))) if (name.startsWith(basename(path)) && end.test(name.slice(basename(path).length))) rmSync(join(dirname(path), name), { force: true });
}

// The steps, each of which a second call can find done:
// 1. The old database gets its own mark. From then on no program opens it.
// 2. A folder with the ending `.begun` is made, and the journal, SQLite's side files and last the database move into it.
// 3. The new database is made. createDatabase refuses to do that by itself while the folder has this ending.
// 4. The folder loses its ending.
// The lock on the old database, wherever it lies, keeps out programs that still have it open and a second call.
export function recreateDatabase({ dbPath, openedPath, sharedState = false, now = Date.now }) {
  const target = resolve(dbPath), journalPath = deletionJournalPath(target);
  const inFolder = folder => join(folder, basename(target));
  const begun = begunRecreation(target), moved = begun !== null && isThere(inFolder(begun)), old = moved ? inFolder(begun) : target;
  const inode = () => lstatSync(old, { throwIfNoEntry: false })?.ino, file = inode();
  // Under the lock: another call may have done some or all of the work since this one looked, and this may be its new database.
  const assertAlone = () => { if (inode() !== file || begunRecreation(target) !== begun) throw refusal('database_in_use'); };
  let db;
  try {
    db = connectDatabase(old, { state: 'aside' });
    if (!moved) {
      assertNeverOpened(openedPath, target);
      if (db.prepare('PRAGMA application_id').get().application_id !== ASIDE_MARK) {
        // Before the file is touched, and once more when no other program has it open.
        assertUnused(db, journalPath);
        setMark(db, ASIDE_MARK, () => { assertAlone(); assertUnused(db, journalPath); });
      }
    }
    db.exec('BEGIN EXCLUSIVE');
    assertAlone();
    let folder = begun;
    if (!folder) {
      folder = join(asideFolder(target), `${new Date(now()).toISOString().replace(/[-:.]/g, '')}${BEGUN}`);
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      syncDirectory(dirname(target));
    }
    if (!moved) {
      // Left by a call that was cut off before it moved the database: these are the old ones.
      for (const path of [journalPath, ...SIDE_FILES.map(end => target + end), target]) if (isThere(path)) renameSync(path, join(folder, basename(path)));
      for (const path of new Set([folder, dirname(folder), dirname(journalPath), dirname(target)])) syncDirectory(path);
    }
    clearUnfinished(target, journalPath);
    if (isThere(target)) connectDatabase(target, { readOnly: true }).close();
    else {
      // The old journal is in the folder, so this is a new one whose database was never placed.
      if (isThere(journalPath)) rmSync(journalPath);
      createDatabase(target, { sharedState, now, fill: fresh => carry(db, fresh) });
    }
    renameSync(folder, folder.slice(0, -BEGUN.length));
    syncDirectory(dirname(folder));
    return folder.slice(0, -BEGUN.length);
  } catch (error) {
    throw error.code !== 'ERR_SQLITE_ERROR' ? error : refusal(locked(error) ? 'database_in_use' : 'database_damaged');
  } finally { db?.close(); }
}

// Deletes everything that was set aside, once the live database holds a finished import that began later.
export function deleteSetAside({ dbPath }) {
  const target = resolve(dbPath), parent = asideFolder(target), folders = isThere(parent) ? readdirSync(parent) : [];
  const db = connectDatabase(target, { readOnly: true });
  try {
    const last = db.prepare("SELECT max(started_at) AS at FROM justup_ingest_runs WHERE status='succeeded'").get().at;
    if (folders.length && (begunRecreation(target) || last === null || new Date(last).toISOString().replace(/[-:.]/g, '') <= folders.sort().at(-1))) throw refusal('database_has_no_import');
  } finally { db.close(); }
  for (const name of folders) rmSync(join(parent, name), { recursive: true });
  if (folders.length) syncDirectory(parent);
  return folders.map(name => join(parent, name));
}
