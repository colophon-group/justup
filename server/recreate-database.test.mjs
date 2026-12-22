// Which site may start over with a new database, and that nothing is lost on the way. Run when adding a table or
// changing how a database is made or opened.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { deletionJournalPath } from './database.mjs';
import { createDatabase } from './create-database.mjs';
import { startNewDeletionJournal } from './deletion-journal.mjs';
import { WINDOW_AT, generatedJobs, seededRandom, sweepWindow } from './fixtures/window-store.mjs';
import { createConfiguredApplication } from './main.mjs';
import { syntheticPolicyProof } from './policy-test-fixtures.mjs';
import { deleteSetAside, recreateDatabase } from './recreate-database.mjs';
import { SCHEMA_VERSION } from './schema.mjs';
import { openStore } from './store.mjs';

const NAME = 'preview.sqlite', JOURNAL = 'deletion-journal.jsonl', ORIGIN = 'https://preview.example', AT = WINDOW_AT + 60_000;
const OPEN = { policiesReviewed: true, sourceCommit: 'a'.repeat(40), buildIdentity: 'test', policyAssetProof: syntheticPolicyProof({ origin: ORIGIN, sourceCommit: 'a'.repeat(40), version: 'one' }),
  policyLocales: { en: { privacyUrl: `${ORIGIN}/privacy.html`, usageUrl: `${ORIGIN}/usage.html`, reviewed: true, version: 'one' } } };
const start = (dbPath, config = {}) => createConfiguredApplication({ config: { dbPath, allowedOrigin: ORIGIN, servicesEnabled: true, ...config } });
const temporary = t => { const path = realpathSync(mkdtempSync(join(tmpdir(), 'justup-recreate-'))); t.after(() => rmSync(path, { recursive: true, force: true })); return path; };
const jobs = path => { const db = new DatabaseSync(path); try { return db.prepare('SELECT count(*) AS count FROM justup_jobs').get().count; } finally { db.close(); } };
const edit = (path, text) => { const db = new DatabaseSync(path); try { db.exec(`PRAGMA foreign_keys = OFF; PRAGMA ignore_check_constraints = ON; ${text}`); } finally { db.close(); } };
// As root makes it on the host.
function newFolder(volume, at) { const path = join(volume, `set-aside-${new Date(at).toISOString().replace(/[-:.]/g, '')}`); mkdirSync(path, { mode: 0o700 }); return path; }
// A volume like the host's, with everything the programs of a closed site write.
async function closedSite(t) {
  const volume = temporary(t), state = join(volume, 'state'), dbPath = join(state, NAME), openedPath = join(volume, '.was-open');
  createDatabase(dbPath);
  const app = await start(dbPath); sweepWindow(app.store, generatedJobs(20, 4, seededRandom(1)), WINDOW_AT); await app.close();
  edit(dbPath, "INSERT INTO justup_model_spend VALUES('anthropic',20000,'app','','hiring_wire',3,0,70)");
  return { volume, state, dbPath, openedPath, folder: newFolder(volume, AT), journalPath: deletionJournalPath(dbPath) };
}
const recreate = site => recreateDatabase({ ...site, now: () => AT });
const picture = folder => readdirSync(folder, { recursive: true }).sort().join(' ');
async function assertRecreated(site, journal, folders = 1) {
  const names = readdirSync(site.volume).filter(name => name.startsWith('set-aside-')); assert.equal(names.length, folders); assert.equal(existsSync(`${site.dbPath}.recreating`), false);
  const old = join(site.volume, names[0]);
  assert.equal(lstatSync(old).mode & 0o077, 0); assert.equal(jobs(join(old, NAME)), 20); assert.equal(readFileSync(join(old, JOURNAL), 'utf8'), journal);
  assert.throws(() => openStore(join(old, NAME)), /database_not_live|database_other_release/);
  assert.deepEqual(readdirSync(site.state).filter(name => name.startsWith(NAME) || name.startsWith(JOURNAL)).sort(), [JOURNAL, NAME]);
  assert.equal(jobs(site.dbPath), 0); assert.notEqual(readFileSync(site.journalPath, 'utf8'), journal);
  await (await start(site.dbPath)).close();
}

test('a closed site starts over, keeps its old files until the next import, and does not spend its money twice', async t => {
  const site = await closedSite(t), journal = readFileSync(site.journalPath, 'utf8');
  recreate(site);
  const db = new DatabaseSync(site.dbPath); assert.equal(db.prepare('SELECT settled_nano FROM justup_model_spend').get().settled_nano, 70); db.close();
  await assertRecreated(site, journal);
  const old = site.folder, run = (status, at, seen = 1) => edit(site.dbPath, `INSERT INTO justup_ingest_runs(seen,generation,status,started_at,finished_at,error) VALUES(${seen},${status === 'failed' ? 'NULL' : `'g${at}'`},'${status}',${at},${at + 1},${status === 'failed' ? "'x'" : 'NULL'})`);
  for (const [status, at, seen] of [[null], ['failed', AT + 1], ['succeeded', AT], ['succeeded', AT + 2, 0]]) { if (status) run(status, at, seen); assert.throws(() => deleteSetAside(site), { code: 'database_has_no_import' }); assert.ok(existsSync(join(old, NAME))); }
  run('succeeded', AT + 5); assert.equal(deleteSetAside(site), 2); assert.equal(existsSync(old), false); assert.throws(() => deleteSetAside(site), { code: 'set_aside_unsafe' });
  await (await start(site.dbPath)).close();
});

test('the database of the release before, one no service has opened and one with old side files are accepted', async t => {
  for (const prepare of [site => edit(site.dbPath, `PRAGMA user_version = ${SCHEMA_VERSION - 1}`), site => writeFileSync(`${site.dbPath}-journal`, '')]) {
    const site = await closedSite(t), journal = readFileSync(site.journalPath, 'utf8'); prepare(site); recreate(site); await assertRecreated(site, journal);
  }
  // Tables to carry over that this release does not know or knows otherwise, but without a row.
  const odd = await closedSite(t); edit(odd.dbPath, 'CREATE TABLE justup_removals(id TEXT); ALTER TABLE justup_model_spend_halts ADD COLUMN extra TEXT'); assert.equal(recreate(odd).removals, 0);
  const volume = temporary(t), dbPath = join(volume, NAME); createDatabase(dbPath); recreateDatabase({ dbPath }); openStore(dbPath).close();
});

test('whatever shows that readers were there is named, and nothing is moved', async t => {
  const site = await closedSite(t), kept = [NAME, JOURNAL].map(name => [name, readFileSync(join(site.state, name))]);
  const restore = () => { rmSync(site.state, { recursive: true }); mkdirSync(site.state, { mode: 0o700 }); for (const [name, bytes] of kept) writeFileSync(join(site.state, name), bytes, { mode: 0o600 }); rmSync(site.openedPath, { force: true }); };
  const sql = text => () => edit(site.dbPath, text), line = text => () => writeFileSync(site.journalPath, text, { flag: 'a' });
  for (const [code, change] of [
    ['site_was_opened', () => writeFileSync(site.openedPath, '')],
    ['site_was_opened', async () => (await start(site.dbPath, OPEN)).close()],
    // Nobody knows what the lost journal said.
    ['site_was_opened', () => { rmSync(site.journalPath); const store = openStore(site.dbPath, { state: 'any' }); startNewDeletionJournal({ db: store.db, path: site.journalPath }); store.close(); }],
    ['database_has_accounts', async () => { const app = await start(site.dbPath); app.auth.signIn({ email: 'reader@example.test' }); await app.close(); }],
    ['database_has_visitors', sql("INSERT INTO justup_workspaces(owner_id,state_json,updated_at) VALUES('v','{}',1)")],
    ['database_has_visitors', sql("INSERT INTO justup_retired_visitor_tokens VALUES('v',1)")],
    ['database_has_billing', sql("INSERT INTO justup_billing_unknown_customers VALUES('cus_1',1)")],
    ['database_has_other_data', sql("INSERT INTO justup_viewed VALUES('v','j',1)")],
    // A table that nobody has sorted yet, and one that this release has no place for.
    ['database_has_other_data', sql('CREATE TABLE justup_new(id INTEGER); INSERT INTO justup_new VALUES(1)')],
    // Rows to carry over with a column this release does not know, without one it needs, and with a value it refuses.
    ['database_carry_failed', sql('ALTER TABLE justup_model_spend ADD COLUMN extra TEXT')], ['database_carry_failed', sql('ALTER TABLE justup_model_spend DROP COLUMN calls')],
    ['database_carry_failed', sql("DROP TABLE justup_model_spend_halts; CREATE TABLE justup_model_spend_halts(provider TEXT, reason TEXT, created_at); INSERT INTO justup_model_spend_halts VALUES('anthropic','x','yesterday')")],
    ['database_has_deletions', line('{"at":1,"kind":"account","id":"someone"}\n')],
    ['deletion_journal_unknown', line('{"at":1,"ki')], ['deletion_journal_unknown', line('damaged\n')], ['deletion_journal_unknown', () => rmSync(site.journalPath)],
    ['database_damaged', sql('DROP TABLE auth_accounts')],
    ['database_damaged', () => { const bytes = Buffer.from(kept[0][1]); bytes.fill(0x55, 100); writeFileSync(site.dbPath, bytes); }],
    ['database_other_release', sql(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`)],
    ['database_not_live', sql('PRAGMA application_id = 0')],
    ['database_missing', () => { rmSync(site.dbPath); rmSync(site.journalPath); }], ['database_journal_left', () => rmSync(site.dbPath)],
  ]) {
    restore(); await change(); const before = picture(site.volume);
    assert.throws(() => recreate(site), { code }, code); assert.equal(picture(site.volume), before, code);
  }
  // Who cannot see the volume cannot know that the site was never open.
  restore();
  for (const openedPath of ['.was-open', join(site.volume, 'missing', '.was-open'), join(temporary(t), '.was-open')]) assert.throws(() => recreate({ ...site, openedPath }), { code: 'opening_unknown' });
  assert.throws(() => recreate({ ...site, openedPath: join(site.volume, '.was-opened') }), { code: 'opening_unknown' });
  recreate(site);
});

// A release that knows removals. The table has the shape of removals.mjs.
const REMOVALS = "CREATE TABLE IF NOT EXISTS justup_removals (kind TEXT NOT NULL CHECK (kind IN ('posting','company','address')), id TEXT NOT NULL, removed_at INTEGER NOT NULL, PRIMARY KEY (kind,id)) STRICT, WITHOUT ROWID;";
function withRemovals(work) {
  const prototype = DatabaseSync.prototype, { exec } = prototype;
  prototype.exec = function (text) { return exec.call(this, text.includes('CREATE TABLE IF NOT EXISTS justup_ingest_runs') ? `${REMOVALS}${text}` : text); };
  try { return work(); } finally { prototype.exec = exec; }
}
const removals = path => { const db = new DatabaseSync(path); try { return db.prepare('SELECT kind,id,removed_at FROM justup_removals ORDER BY kind').all().map(row => ({ ...row })); } finally { db.close(); } };

test('every removal is in the new database before it is placed, or nothing is moved', async t => {
  const rows = "INSERT INTO justup_removals VALUES('posting','one',1),('company','two',2),('address','three',3);";
  const site = await closedSite(t); edit(site.dbPath, REMOVALS + rows); const before = removals(site.dbPath);
  const unchanged = work => { const names = picture(site.volume); assert.throws(work, { code: 'database_carry_failed' }); assert.equal(picture(site.volume), names); openStore(site.dbPath).close(); assert.deepEqual(removals(site.dbPath), before); };
  // A release without the table, one that does not know a kind, and a row that cannot be written.
  unchanged(() => recreate(site));
  withRemovals(() => {
    edit(site.dbPath, `CREATE TABLE kept AS SELECT * FROM justup_removals; DROP TABLE justup_removals; ${REMOVALS.replace("'address'", "'address','other'")} INSERT INTO justup_removals SELECT * FROM kept; DROP TABLE kept; INSERT INTO justup_removals VALUES('other','four',4)`);
    before.splice(2, 0, { kind: 'other', id: 'four', removed_at: 4 }); unchanged(() => recreate(site));
    edit(site.dbPath, "DELETE FROM justup_removals WHERE kind='other'"); before.splice(2, 1);
    const prototype = DatabaseSync.prototype, { prepare } = prototype;
    for (const failing of [/^INSERT INTO "justup_removals"/, /^SELECT .* FROM "justup_removals"/]) {
      prototype.prepare = function (text) { if (failing.test(text)) throw new Error('disk I/O error'); return prepare.call(this, text); };
      try { unchanged(() => recreate(site)); } finally { prototype.prepare = prepare; }
    }
    // Cut off after the old files were moved: the next call still brings them.
    const link = fs.linkSync; fs.linkSync = (from, to) => { if (to === site.dbPath) throw new Error('cut off'); link(from, to); }; syncBuiltinESMExports();
    try { assert.throws(() => recreate(site), /cut off/); } finally { fs.linkSync = link; syncBuiltinESMExports(); }
    assert.equal(existsSync(site.dbPath), false);
    assert.deepEqual(recreate(site), { folder: site.folder, removals: 3 }); assert.deepEqual(removals(site.dbPath), before);
  });
});

test('nothing goes where somebody else put a link, another folder or a file', async t => {
  const site = await closedSite(t), elsewhere = join(site.volume, 'elsewhere'), before = lstatSync(site.dbPath).ino; mkdirSync(elsewhere, { mode: 0o700 }); writeFileSync(join(elsewhere, 'file'), 'kept');
  const renew = () => { rmSync(site.folder, { recursive: true, force: true }); mkdirSync(site.folder, { mode: 0o700 }); };
  const refuses = (change, given = site.folder) => { change(); assert.throws(() => recreate({ ...site, folder: given }), { code: 'set_aside_unsafe' }); assert.equal(lstatSync(site.dbPath).ino, before); openStore(site.dbPath).close(); renew(); };
  // The folder.
  refuses(() => { rmSync(site.folder, { recursive: true }); symlinkSync(elsewhere, site.folder); });
  refuses(() => writeFileSync(join(site.folder, NAME), 'earlier')); refuses(() => chmodSync(site.folder, 0o770)); refuses(() => rmSync(site.folder, { recursive: true }));
  for (const name of ['elsewhere', 'backups', 'set-aside-20261031T120100000Z/..', 'elsewhere/../set-aside-20261031T120100000Z/']) refuses(() => {}, `${site.volume}/${name}`);
  // One above it that leads elsewhere.
  symlinkSync(site.volume, join(site.volume, 'again')); refuses(() => {}, join(site.volume, 'again', 'set-aside-20261031T120100000Z'));
  // On the host the parent has to belong to root, and nobody else may write there.
  const { lstatSync: look } = fs, owned = change => { fs.lstatSync = (path, ...rest) => { const info = look(path, ...rest); if (path === site.volume) Object.assign(info, change); return info; }; syncBuiltinESMExports(); };
  try {
    for (const [change, code] of [[{}, 'set_aside_unsafe'], [{ uid: 0, mode: 0o40775 }, 'set_aside_unsafe']]) { owned(change); assert.throws(() => recreate({ ...site, sharedState: true }), { code }); }
  } finally { fs.lstatSync = look; syncBuiltinESMExports(); }
  // The files.
  for (const end of ['-journal', '-shm']) { symlinkSync(join(elsewhere, 'file'), site.dbPath + end); try { recreate(site); assert.fail(); } catch (error) { assert.ok(['set_aside_unsafe', 'database_damaged'].includes(error.code), error.message); } rmSync(site.dbPath + end); }
  const journal = readFileSync(site.journalPath); renameSync(site.journalPath, join(elsewhere, 'journal')); symlinkSync(join(elsewhere, 'journal'), site.journalPath);
  assert.throws(() => recreate(site), { code: 'set_aside_unsafe' }); unlinkSync(site.journalPath); writeFileSync(site.journalPath, journal, { mode: 0o600 });
  renameSync(site.state, `${site.state}-real`); symlinkSync(`${site.state}-real`, site.state); assert.throws(() => recreate(site), { code: 'set_aside_unsafe' }); unlinkSync(site.state); renameSync(`${site.state}-real`, site.state);
  recreate(site);
  // Deleting follows no link, takes no other folder, and leaves what it does not know.
  edit(site.dbPath, `INSERT INTO justup_ingest_runs(generation,status,seen,started_at,finished_at) VALUES('new','succeeded',1,${AT + 1},${AT + 2})`);
  const remains = given => { assert.throws(() => deleteSetAside({ ...site, folder: given }), { code: 'set_aside_unsafe' }); assert.equal(readdirSync(site.folder).length >= 2 && readFileSync(join(elsewhere, 'file'), 'utf8'), 'kept'); };
  remains(elsewhere); remains(site.state); remains(join(site.volume, 'again', 'set-aside-20261031T120100000Z'));
  const linked = join(site.volume, 'set-aside-20261031T120200000Z'); symlinkSync(elsewhere, linked); remains(linked);
  symlinkSync(join(elsewhere, 'file'), join(site.folder, `${NAME}-wal`)); remains(site.folder); rmSync(join(site.folder, `${NAME}-wal`));
  writeFileSync(join(site.folder, 'unknown'), ''); remains(site.folder); rmSync(join(site.folder, 'unknown'));
  assert.equal(deleteSetAside(site), 2); assert.equal(existsSync(site.folder), false); assert.equal(readFileSync(join(elsewhere, 'file'), 'utf8'), 'kept');
});

test('the opening is in the journal before the API is there, once and for good', async t => {
  const site = await closedSite(t), open = OPEN, day = 86_400_000;
  const lines = () => readFileSync(site.journalPath, 'utf8').trim().split('\n').map(line => JSON.parse(line)), app = await start(site.dbPath, open);
  assert.equal(lines().length, 2); assert.ok(Number.isSafeInteger(lines()[1].opened));
  await app.close(); await (await start(site.dbPath, open)).close(); assert.equal(lines().length, 2);
  // Entries expire, the opening does not.
  writeFileSync(site.journalPath, `${JSON.stringify({ at: Date.now() - 8 * day, kind: 'account', id: 'gone' })}\n`, { flag: 'a' });
  await (await start(site.dbPath)).close(); assert.deepEqual(lines().map(line => Object.keys(line)[0]), ['journal', 'opened']);
  // An older copy of the journal does not know of the opening. The database does.
  const latest = readFileSync(site.journalPath, 'utf8'); writeFileSync(site.journalPath, latest.split('\n').filter(line => !line.includes('opened')).join('\n'));
  await assert.rejects(start(site.dbPath), /before the site opened/); assert.throws(() => recreate(site), { code: 'site_was_opened' }); writeFileSync(site.journalPath, latest);
  // Without its journal the API does not open the site.
  const text = readFileSync(site.journalPath); rmSync(site.journalPath); await assert.rejects(start(site.dbPath, open)); writeFileSync(site.journalPath, text, { mode: 0o600 });
});

test('a program that has the database open stops the command', async t => {
  const site = await closedSite(t), before = lstatSync(site.dbPath).ino;
  // Idle, as the runner is most of the time.
  const child = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', `import { openStore } from ${JSON.stringify(new URL('store.mjs', import.meta.url).href)}; const store = openStore(${JSON.stringify(site.dbPath)}); console.log('open'); setInterval(() => store, 1000);`], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill()); await once(child.stdout, 'data');
  assert.throws(() => recreate(site), { code: 'database_in_use' }); assert.equal(lstatSync(site.dbPath).ino, before); assert.deepEqual(readdirSync(site.folder), []);
  child.kill(); await once(child, 'close'); recreate(site);
});

test('a call that is cut off at any step is finished by the next one, and by nothing else', async t => {
  const names = ['renameSync', 'linkSync', 'rmSync', 'writeFileSync'];
  for (let cut = 1, done = false; !done; cut++) {
    const site = await closedSite(t), journal = readFileSync(site.journalPath, 'utf8'), real = Object.fromEntries(names.map(name => [name, fs[name]])); let steps = 0;
    // From this step on nothing is written, as after a kill.
    for (const name of names) fs[name] = (...given) => { if (++steps >= cut) throw new Error('cut off'); return real[name](...given); };
    syncBuiltinESMExports();
    try { recreate(site); done = true; } catch (error) { assert.match(error.message, /cut off/); } finally { Object.assign(fs, real); syncBuiltinESMExports(); }
    if (!done) {
      if (existsSync(`${site.dbPath}.recreating`)) assert.throws(() => createDatabase(site.dbPath), { code: 'database_recreation_begun' });
      recreateDatabase({ ...site, now: () => AT + 1000 });
    } else assert.ok(cut > 10);
    await assertRecreated(site, journal);
  }
});

test('the note about the folder is on the disk before it gets its name', async t => {
  const site = await closedSite(t), { fsyncSync, linkSync } = fs, synced = new Set(), named = [];
  Object.assign(fs, { fsyncSync: fd => { fsyncSync(fd); synced.add(fs.fstatSync(fd).ino); }, linkSync: (from, to) => { if (to.endsWith('.recreating')) named.push(synced.has(lstatSync(from).ino)); linkSync(from, to); } }); syncBuiltinESMExports();
  try { recreate(site); } finally { Object.assign(fs, { fsyncSync, linkSync }); syncBuiltinESMExports(); }
  assert.deepEqual(named, [true]);
});

test('a database that another call has made meanwhile stays', async t => {
  const site = await closedSite(t), prototype = DatabaseSync.prototype, { exec } = prototype; let fresh;
  // This call has set the mark and waits for the lock while another one does all the work.
  prototype.exec = function (text) {
    if (text === 'BEGIN EXCLUSIVE' && this.prepare('PRAGMA application_id').get().application_id === 0x4A555341 && !fresh) { prototype.exec = exec; fresh = recreate(site); }
    return exec.call(this, text);
  };
  try { assert.throws(() => recreate(site), { code: 'database_in_use' }); } finally { prototype.exec = exec; }
  assert.equal(jobs(site.dbPath), 0); assert.equal(jobs(join(fresh.folder, NAME)), 20);
});

test('a call never takes the new database of an unfinished one for the old', async t => {
  const site = await closedSite(t), journal = readFileSync(site.journalPath, 'utf8'), { renameSync, openSync, rmSync } = fs;
  const replace = functions => { Object.assign(fs, functions); syncBuiltinESMExports(); };
  // The first call has made the new database and still has to finish its folder. The second one looked before the first
  // began, and opens the file only now.
  replace({ openSync: (...given) => {
    replace({ openSync, renameSync: (from, to) => { renameSync(from, to); }, rmSync: (path, ...rest) => { if (path.endsWith('.recreating')) throw new Error('cut off'); rmSync(path, ...rest); } });
    try { assert.throws(() => recreate(site), /cut off/); } finally { replace({ renameSync, rmSync }); }
    return openSync(...given);
  } });
  try { assert.throws(() => recreate(site), { code: 'database_in_use' }); } finally { replace({ openSync, renameSync, rmSync }); }
  // The unfinished call still finds its new database, and finishes.
  recreate(site); await assertRecreated(site, journal);
});

test('the commands print what they did, or one line with the reason', async t => {
  const site = await closedSite(t), run = (args, extra = {}) => { const { status, stdout, stderr } = spawnSync(process.execPath, ['--no-warnings', fileURLToPath(new URL('main.mjs', import.meta.url)), ...args], { env: { PATH: process.env.PATH, JUSTUP_DB_PATH: site.dbPath, ...extra }, encoding: 'utf8' }); return { status, stdout, stderr }; };
  const refused = error => ({ status: 1, stdout: '', stderr: `${JSON.stringify({ event: 'database_refused', error })}\n` });
  writeFileSync(site.openedPath, ''); assert.deepEqual(run(['--recreate-database', site.openedPath, site.folder]), refused('site_was_opened')); rmSync(site.openedPath);
  // On the host the file has to be named.
  assert.match(run(['--recreate-database'], { JUSTUP_SHARED_STATE: 'true' }).stderr, /Name the file/);
  const { status, stdout } = run(['--recreate-database', site.openedPath, site.folder]), result = JSON.parse(stdout);
  assert.equal(status, 0); assert.deepEqual([result.database, result.schemaVersion, result.removals, jobs(join(result.setAside, NAME))], ['created', SCHEMA_VERSION, null, 20]);
  assert.deepEqual(run(['--delete-set-aside', site.folder]), refused('database_has_no_import'));
  edit(site.dbPath, `INSERT INTO justup_ingest_runs(generation,status,seen,started_at,finished_at) VALUES('new','succeeded',1,${Date.now() + 1000},${Date.now() + 2000})`);
  assert.deepEqual(JSON.parse(run(['--delete-set-aside', site.folder]).stdout), { setAside: 'deleted', files: 2 });
});
