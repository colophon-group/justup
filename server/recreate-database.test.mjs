// Which site may start over with a new database, and that nothing is lost on the way. Run when adding a table or
// changing how a database is made or opened.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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
// A volume like the host's, with everything the programs of a closed site write.
async function closedSite(t) {
  const volume = temporary(t), state = join(volume, 'state'), dbPath = join(state, NAME), openedPath = join(volume, '.opened');
  createDatabase(dbPath);
  const app = await start(dbPath); sweepWindow(app.store, generatedJobs(20, 4, seededRandom(1)), WINDOW_AT); await app.close();
  edit(dbPath, "INSERT INTO justup_model_spend VALUES('anthropic',20000,'app','','hiring_wire',3,0,70)");
  return { volume, state, dbPath, openedPath, journalPath: deletionJournalPath(dbPath) };
}
const recreate = site => recreateDatabase({ ...site, now: () => AT });
const picture = folder => readdirSync(folder, { recursive: true }).sort().join(' ');
async function assertRecreated(site, journal, folders = 1) {
  const names = readdirSync(join(site.state, 'set-aside')); assert.equal(names.length, folders); assert.ok(names.every(name => /^\d{8}T\d{9}Z$/.test(name)), names.join());
  const old = join(site.state, 'set-aside', names[0]);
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
  const old = join(site.state, 'set-aside', '20261031T120100000Z'), run = (status, at) => edit(site.dbPath, `INSERT INTO justup_ingest_runs(generation,status,started_at,finished_at,error) VALUES(${status === 'failed' ? 'NULL' : `'g${at}'`},'${status}',${at},${at + 1},${status === 'failed' ? "'x'" : 'NULL'})`);
  for (const [status, at] of [[null], ['failed', AT + 1], ['succeeded', AT]]) { if (status) run(status, at); assert.throws(() => deleteSetAside(site), { code: 'database_has_no_import' }); assert.ok(existsSync(join(old, NAME))); }
  run('succeeded', AT + 1); assert.deepEqual(deleteSetAside(site), [old]); assert.equal(existsSync(old), false); assert.deepEqual(deleteSetAside(site), []);
  await (await start(site.dbPath)).close();
});

test('the database of the release before, one no service has opened and one with old side files are accepted', async t => {
  for (const prepare of [site => edit(site.dbPath, `PRAGMA user_version = ${SCHEMA_VERSION - 1}`), site => writeFileSync(`${site.dbPath}-journal`, '')]) {
    const site = await closedSite(t), journal = readFileSync(site.journalPath, 'utf8'); prepare(site); recreate(site); await assertRecreated(site, journal);
  }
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
    ['database_has_other_data', sql("ALTER TABLE justup_model_spend ADD COLUMN extra TEXT")],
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
  for (const openedPath of ['.opened', join(site.volume, 'missing', '.opened'), join(temporary(t), '.opened')]) assert.throws(() => recreate({ ...site, openedPath }), { code: 'opening_unknown' });
  recreate(site);
});

test('the opening is in the journal before the API is there, once and for good', async t => {
  const site = await closedSite(t), open = OPEN, day = 86_400_000;
  const lines = () => readFileSync(site.journalPath, 'utf8').trim().split('\n').map(line => JSON.parse(line)), app = await start(site.dbPath, open);
  assert.equal(lines().length, 2); assert.ok(Number.isSafeInteger(lines()[1].opened));
  await app.close(); await (await start(site.dbPath, open)).close(); assert.equal(lines().length, 2);
  // Entries expire, the opening does not.
  writeFileSync(site.journalPath, `${JSON.stringify({ at: Date.now() - 8 * day, kind: 'account', id: 'gone' })}\n`, { flag: 'a' });
  await (await start(site.dbPath)).close(); assert.deepEqual(lines().map(line => Object.keys(line)[0]), ['journal', 'opened']);
  // Without its journal the API does not open the site.
  const text = readFileSync(site.journalPath); rmSync(site.journalPath); await assert.rejects(start(site.dbPath, open)); writeFileSync(site.journalPath, text, { mode: 0o600 });
});

test('a program that has the database open stops the command', async t => {
  const site = await closedSite(t), before = lstatSync(site.dbPath).ino;
  // Idle, as the runner is most of the time.
  const child = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', `import { openStore } from ${JSON.stringify(new URL('store.mjs', import.meta.url).href)}; const store = openStore(${JSON.stringify(site.dbPath)}); console.log('open'); setInterval(() => store, 1000);`], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill()); await once(child.stdout, 'data');
  assert.throws(() => recreate(site), { code: 'database_in_use' }); assert.equal(lstatSync(site.dbPath).ino, before); assert.equal(existsSync(join(site.state, 'set-aside')), false);
  child.kill(); await once(child, 'close'); recreate(site);
});

test('a call that is cut off at any step is finished by the next one, and by nothing else', async t => {
  const names = ['mkdirSync', 'renameSync', 'linkSync', 'rmSync'];
  for (let cut = 1, done = false; !done; cut++) {
    const site = await closedSite(t), journal = readFileSync(site.journalPath, 'utf8'), real = Object.fromEntries(names.map(name => [name, fs[name]])); let steps = 0;
    // From this step on nothing is written, as after a kill.
    for (const name of names) fs[name] = (...given) => { if (++steps >= cut) throw new Error('cut off'); return real[name](...given); };
    syncBuiltinESMExports();
    try { recreate(site); done = true; } catch (error) { assert.match(error.message, /cut off/); } finally { Object.assign(fs, real); syncBuiltinESMExports(); }
    if (!done) {
      if (!existsSync(site.dbPath)) assert.throws(() => createDatabase(site.dbPath), { code: 'database_recreation_begun' });
      recreateDatabase({ ...site, now: () => AT + 1000 });
    } else assert.ok(cut > 6);
    await assertRecreated(site, journal);
  }
});

test('a database that another call has made meanwhile stays', async t => {
  const site = await closedSite(t), prototype = DatabaseSync.prototype, { exec } = prototype; let fresh;
  // This call has set the mark and waits for the lock while another one does all the work.
  prototype.exec = function (text) {
    if (text === 'BEGIN EXCLUSIVE' && this.prepare('PRAGMA application_id').get().application_id === 0x4A555341 && !fresh) { prototype.exec = exec; fresh = recreate(site); }
    return exec.call(this, text);
  };
  try { assert.throws(() => recreate(site), { code: 'database_in_use' }); } finally { prototype.exec = exec; }
  assert.equal(jobs(site.dbPath), 0); assert.equal(jobs(join(fresh, NAME)), 20); assert.equal(readdirSync(join(site.state, 'set-aside')).length, 1);
});

test('a call never takes the new database of an unfinished one for the old', async t => {
  const site = await closedSite(t), journal = readFileSync(site.journalPath, 'utf8'), { renameSync, openSync } = fs;
  const replace = functions => { Object.assign(fs, functions); syncBuiltinESMExports(); };
  // The first call has made the new database and still has to finish its folder. The second one looked before the first
  // began, and opens the file only now.
  replace({ openSync: (...given) => {
    replace({ openSync, renameSync: (from, to) => { if (from.endsWith('.begun')) throw new Error('cut off'); renameSync(from, to); } });
    try { assert.throws(() => recreate(site), /cut off/); } finally { replace({ renameSync }); }
    return openSync(...given);
  } });
  try { assert.throws(() => recreate(site), { code: 'database_in_use' }); } finally { replace({ openSync, renameSync }); }
  // The unfinished call still finds its new database, and finishes.
  recreate(site); await assertRecreated(site, journal);
});

test('the commands print what they did, or one line with the reason', async t => {
  const site = await closedSite(t), run = (args, extra = {}) => { const { status, stdout, stderr } = spawnSync(process.execPath, ['--no-warnings', fileURLToPath(new URL('main.mjs', import.meta.url)), ...args], { env: { PATH: process.env.PATH, JUSTUP_DB_PATH: site.dbPath, ...extra }, encoding: 'utf8' }); return { status, stdout, stderr }; };
  const refused = error => ({ status: 1, stdout: '', stderr: `${JSON.stringify({ event: 'database_refused', error })}\n` });
  writeFileSync(site.openedPath, ''); assert.deepEqual(run(['--recreate-database', site.openedPath]), refused('site_was_opened')); rmSync(site.openedPath);
  // On the host the file has to be named.
  assert.match(run(['--recreate-database'], { JUSTUP_SHARED_STATE: 'true' }).stderr, /Name the file/);
  const { status, stdout } = run(['--recreate-database', site.openedPath]), result = JSON.parse(stdout);
  assert.equal(status, 0); assert.deepEqual([result.database, result.schemaVersion, jobs(join(result.setAside, NAME))], ['created', SCHEMA_VERSION, 20]);
  assert.deepEqual(run(['--delete-set-aside']), refused('database_has_no_import'));
  edit(site.dbPath, `INSERT INTO justup_ingest_runs(generation,status,started_at,finished_at) VALUES('new','succeeded',${Date.now() + 1000},${Date.now() + 2000})`);
  assert.deepEqual(JSON.parse(run(['--delete-set-aside']).stdout), { setAside: 'deleted', folders: [result.setAside] });
});
