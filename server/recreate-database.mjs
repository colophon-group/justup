// Starts a site that was never open over with a new database, for a release with other tables. `main.mjs --recreate-database`
// moves the old files into a folder of their own, and `--delete-set-aside` deletes them after the next import. Read when
// adding a table or changing who may start over.
import { linkSync, lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { ASIDE_MARK, SIDE_FILES, connectDatabase, deletionJournalPath, isThere, refusal, setMark } from './database.mjs';
import { begunNote, begunRecreation, buildDatabase } from './create-database.mjs';
import { readerTraces, syncDirectory } from './deletion-journal.mjs';
import { locked } from './maintenance.mjs';
import { createSpendLedger } from './spend-ledger.mjs';
import { transaction } from './store.mjs';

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

// Every row or an error. Returns how many removals there were, or null when the old release had no table for them.
function carry(from, to) {
  try {
    createSpendLedger({ db: to });
    const old = tablesOf(from), counts = new Map();
    transaction(to, () => {
      for (const table of CARRIED) if (old.includes(table)) {
        const columns = columnsOf(from, table).map(name => `"${name}"`), rows = from.prepare(`SELECT ${columns} FROM "${table}"`).all();
        counts.set(table, rows.length);
        if (!rows.length) continue;
        const insert = to.prepare(`INSERT INTO "${table}"(${columns}) VALUES(${columns.map(() => '?')})`);
        for (const row of rows) insert.run(...Object.values(row));
      }
    });
    return counts.get('justup_removals') ?? null;
  } catch { throw refusal('database_carry_failed'); }
}

// The host writes this file before the site first opens. A folder that this process cannot see, or that is not the one
// of the database's volume, would look like a site that was never open.
function assertNeverOpened(path, dbPath) {
  if (path === undefined) return;
  // Any other name would never be there.
  if (basename(path) !== '.was-open') throw refusal('opening_unknown');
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
}

// What a creation that was cut off leaves under names of its own.
function clearUnfinished(target, journalPath) {
  for (const [path, end] of [[target, /^\.[a-f0-9-]{36}\.new(?:-wal|-shm|-journal)?$/], [journalPath, /^\.[a-f0-9-]{36}\.tmp$/]])
    for (const name of readdirSync(dirname(path))) if (name.startsWith(basename(path)) && end.test(name.slice(basename(path).length))) rmSync(join(dirname(path), name), { force: true });
}

const realpath = path => { try { return realpathSync(path); } catch { return path; } };
const NAME = /^set-aside-(\d{8}T\d{9}Z)$/, stamp = at => new Date(at).toISOString().replace(/[-:.]/g, '');

// The old files go into a folder of their own that only this user can read. On the host its parent belongs to root, who
// makes the folder and names it: no service can put another one, or a link, in its place.
function assertFolder(folder, target, sharedState) {
  try {
    const info = lstatSync(folder), parent = lstatSync(dirname(folder));
    if (NAME.test(basename(folder)) && info.isDirectory() && info.uid === process.getuid() && !(info.mode & 0o077) && realpathSync(folder) === folder
      && info.dev === lstatSync(dirname(target)).dev && (!sharedState || parent.uid === 0 && !(parent.mode & 0o022))) return;
  } catch { /* Reported below. */ }
  throw refusal('set_aside_unsafe');
}
// A link or a folder in the place of a file was put there by somebody else. A rename would not follow it, but then the
// old files would not be where the command says.
function assertFiles(paths) {
  for (const folder of new Set(paths.map(path => dirname(path)))) if (!lstatSync(folder).isDirectory()) throw refusal('set_aside_unsafe');
  if (paths.some(path => isThere(path) && !lstatSync(path).isFile())) throw refusal('set_aside_unsafe');
}

// The steps, each of which a second call can find done:
// 1. The new database is built under another name, and the old one gets a mark with which no program opens it.
// 2. A note beside the database names the folder for the old files. createDatabase does nothing while it is there.
// 3. The journal, SQLite's side files and last the database move into the folder.
// 4. The new database is placed, and the note goes.
// Until step 1 is done, a refusal leaves everything as it was. The lock on the old database, wherever it lies, keeps out
// programs that still have it open and a second call.
export function recreateDatabase({ dbPath, openedPath, folder: given, sharedState = false, now = Date.now }) {
  const target = resolve(dbPath), journalPath = deletionJournalPath(target), paths = [journalPath, ...SIDE_FILES.map(end => target + end), target];
  const begun = begunRecreation(target), folder = given ?? begun ?? join(realpath(dirname(target)), `set-aside-${stamp(now())}`);
  if (begun !== null && begun !== folder) throw refusal('database_recreation_begun');
  const moved = begun !== null && isThere(join(folder, basename(target))), old = moved ? join(folder, basename(target)) : target;
  const inode = () => lstatSync(old, { throwIfNoEntry: false })?.ino, file = inode();
  // Another call may have done some or all of the work since this one looked, and this may be its new database.
  const assertAlone = () => { if (inode() !== file || begunRecreation(target) !== begun) throw refusal('database_in_use'); };
  let db, built = null, removals;
  const build = () => {
    clearUnfinished(target, journalPath);
    return buildDatabase(target, { sharedState, now, fill: fresh => { removals = carry(db, fresh); } });
  };
  try {
    db = connectDatabase(old, { state: 'aside' });
    assertAlone();
    if (given !== undefined || moved) assertFolder(folder, target, sharedState);
    if (begun === null && isThere(folder) && readdirSync(folder).length) throw refusal('set_aside_unsafe');
    if (!moved) {
      assertNeverOpened(openedPath, target);
      assertFiles(paths);
      if (db.prepare('PRAGMA application_id').get().application_id !== ASIDE_MARK) {
        // Before the file is touched, and once more when no other program has it open.
        assertUnused(db, journalPath);
        setMark(db, ASIDE_MARK, () => { assertAlone(); assertUnused(db, journalPath); built = build(); });
      }
    }
    db.exec('BEGIN EXCLUSIVE');
    assertAlone();
    const placed = moved && isThere(target);
    if (placed) {
      connectDatabase(target, { readOnly: true }).close();
      clearUnfinished(target, journalPath);
      removals = tablesOf(db).includes('justup_removals') ? db.prepare('SELECT count(*) AS count FROM justup_removals').get().count : null;
    } else built ??= build();
    if (begun === null) {
      const temporary = `${target}.${randomUUID()}.new`;
      // On the disk before it gets its name: an empty note after a power loss would make every later call refuse.
      writeFileSync(temporary, `${folder}\n`, { flag: 'wx', mode: 0o600, flush: true });
      linkSync(temporary, begunNote(target));
      rmSync(temporary);
      syncDirectory(dirname(target));
    }
    if (!isThere(folder)) mkdirSync(folder, { mode: 0o700 });
    assertFolder(folder, target, sharedState);
    if (!moved) {
      assertFiles(paths);
      for (const path of paths) if (isThere(path)) renameSync(path, join(folder, basename(path)));
      for (const path of new Set([folder, dirname(folder), dirname(journalPath), dirname(target)])) syncDirectory(path);
    }
    if (!placed) {
      // The old journal is in the folder, so this is a new one whose database was never placed.
      if (isThere(journalPath)) rmSync(journalPath);
      built.place();
      built.discard();
      built = null;
    }
    rmSync(begunNote(target));
    syncDirectory(dirname(target));
    return { folder, removals };
  } catch (error) {
    throw error.code !== 'ERR_SQLITE_ERROR' ? error : refusal(locked(error) ? 'database_in_use' : 'database_damaged');
  } finally { try { built?.discard(); } finally { db?.close(); } }
}

// Deletes the old files in one such folder, once the live database holds a finished import that began later and brought postings. It deletes the
// files it knows by name and never a tree. The empty folder goes too where this user may remove it; on the host root does.
export function deleteSetAside({ dbPath, folder, sharedState = false }) {
  const target = resolve(dbPath), names = [deletionJournalPath(target), target, ...SIDE_FILES.map(end => target + end)].map(path => basename(path));
  if (begunRecreation(target) !== null) throw refusal('database_recreation_begun');
  const db = connectDatabase(target, { readOnly: true });
  try {
    assertFolder(folder, target, sharedState);
    const last = db.prepare("SELECT max(started_at) AS at FROM justup_ingest_runs WHERE status='succeeded' AND seen>0").get().at;
    if (last === null || stamp(last) <= NAME.exec(basename(folder))[1]) throw refusal('database_has_no_import');
  } finally { db.close(); }
  const found = readdirSync(folder);
  if (found.some(name => !names.includes(name) || !lstatSync(join(folder, name)).isFile())) throw refusal('set_aside_unsafe');
  for (const name of found) rmSync(join(folder, name));
  syncDirectory(folder);
  try { rmdirSync(folder); } catch (error) { if (!['EACCES', 'EPERM'].includes(error.code)) throw error; }
  return found.length;
}
