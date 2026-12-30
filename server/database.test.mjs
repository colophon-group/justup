// Which file each program opens as its database: every program as a real process against
// every state of the file. Run when changing how a database is created, opened or prepared.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { createDatabase } from './create-database.mjs';
import { LIVE_MARK, PREPARING_MARK, checkDatabase, connectDatabase, setMark, deletionJournalPath } from './database.mjs';
import { openDeletionJournal, startNewDeletionJournal } from './deletion-journal.mjs';
import { createApplication, prepareRestoredDatabase } from './main.mjs';
import { SCHEMA_VERSION } from './schema.mjs';
import { FREE_WEEK_CONFIG } from './sign-in-test-helper.mjs';
import { openStore } from './store.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url)), NAME = 'live.sqlite';
function folder(t) {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'justup-database-')));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}
const sql = (path, text) => { const db = new DatabaseSync(path); try { db.exec(text); } finally { db.close(); } };
// Every name in the folder with its mode and its bytes. A file nobody may read has its size only.
const picture = path => !existsSync(path) ? null : readdirSync(path).sort().map(name => {
  const file = join(path, name), info = lstatSync(file);
  return [name, info.mode, info.isFile() && info.mode & 0o400 ? readFileSync(file).toString('base64') : info.size];
});
const header = path => { const bytes = readFileSync(path).subarray(0, 100); return { schema: bytes.readUInt32BE(60), mark: bytes.readUInt32BE(68) }; };
// A backup as the host takes it: whole, in one file, without the mark.
function backUp(from, to) { const db = new DatabaseSync(from); try { db.prepare('VACUUM INTO ?').run(to); } finally { db.close(); } sql(to, 'PRAGMA application_id = 0'); }

const configuration = join(ROOT, 'server/runner.mjs');
const PROGRAMS = {
  API: ['server/main.mjs'], runner: [configuration], ingest: ['server/ingest.mjs'], 'new journal': ['server/main.mjs', '--new-deletion-journal'],
  'billing comparison': ['server/restored-billing.mjs', '--skip'], 'weekly Wire': ['scripts/hiring-wire/enqueue.mjs'],
  'company list': ['scripts/company-requests/setup.mjs', 'pending'],
  'company update': ['scripts/company-requests/setup.mjs', 'update', '--company', 'one', '--revision', '1', '--state', 'configuring', '--reason', 'none'],
  report: ['server/product-records-cli.mjs', '--db', 'PATH', 'report'], 'cases import': ['server/product-records-cli.mjs', '--db', 'PATH', 'cases-import', '/nonexistent.json'],
  'remove find': ['server/remove-posting.mjs', '--find'], 'remove keep-out': ['server/remove-posting.mjs', '--keep-out', 'posting', 'job-1', 'job-1'],
  'delete find': ['server/delete-account.mjs', '--find'], 'delete account': ['server/delete-account.mjs', '--delete'],
  'opening mail': ['server/opening-mail.mjs', '--sent-to-nobody'],
};
async function run(args, dbPath, side) {
  const runner = join(side, 'runner.json'), preload = join(side, 'preload.mjs');
  if (!existsSync(preload)) {
    // The runner's configuration has to belong to root.
    writeFileSync(preload, `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module'; const { lstatSync } = fs;
      fs.lstatSync = (path, ...rest) => { const info = lstatSync(path, ...rest); if (path === ${JSON.stringify(runner)}) info.uid = 0; return info; }; syncBuiltinESMExports();`);
    writeFileSync(runner, JSON.stringify({ dbPath, runnerStatusPath: join(side, 'status.json') }), { mode: 0o600 });
  }
  const secret = Buffer.alloc(32, 7).toString('base64url');
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', preload, ...args.map(arg => arg === 'PATH' ? dbPath : arg)], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000,
    env: { PATH: process.env.PATH, JUSTUP_DB_PATH: dbPath, JUSTUP_ORIGIN: 'https://preview.example', JUSTUP_PORT: '1', JUSTUP_TRUSTED_INGRESS_SECRET: secret, JUSTUP_RUNNER_CONFIG: runner,
      JUSTUP_SOURCE_COMMIT: 'a'.repeat(40), JUSTUP_BUILD_ID: 'b'.repeat(64) } });
  let stdout = '', stderr = ''; child.stdout.on('data', data => { stdout += data; }); child.stderr.on('data', data => { stderr += data; });
  const [status] = await once(child, 'close');
  return { status, stdout, stderr };
}
const refused = cause => ({ status: 1, stdout: '', stderr: `${JSON.stringify({ event: 'database_refused', error: cause })}\n` });

test('every program refuses a database that is not live with one line, and leaves its folder as it is', async t => {
  const files = folder(t), live = join(files, 'live'), backup = join(files, 'backup');
  createDatabase(live); backUp(live, backup);
  const copy = (from, text) => path => { copyFileSync(from, path); if (text) sql(path, text); };
  const states = {
    'no file': ['database_missing', () => {}],
    'only its journal': ['database_journal_left', path => writeFileSync(deletionJournalPath(path), 'journal')],
    'no folder': ['database_missing', path => rmSync(join(path, '..'), { recursive: true })],
    'an empty file': ['database_empty', path => writeFileSync(path, '')],
    'another kind of file': ['database_unreadable', path => writeFileSync(path, 'text '.repeat(100))],
    'a folder': ['database_unreadable', path => mkdirSync(path)],
    'a link to a live database': ['database_unreadable', path => symlinkSync(live, path)],
    'a database without tables': ['database_other_release', path => sql(path, 'PRAGMA user_version = 1; PRAGMA user_version = 0')],
    'an older release': ['database_other_release', copy(live, `PRAGMA user_version = ${SCHEMA_VERSION - 1}`)],
    'a newer release': ['database_other_release', copy(live, `PRAGMA user_version = ${SCHEMA_VERSION + 1}`)],
    'a modified schema': ['database_wrong_schema', path => { createDatabase(path); sql(path, 'DROP TABLE justup_companies'); }],
    'a backup': ['database_not_live', copy(backup)],
    'half a backup beside an old log': ['database_not_live', path => { copyFileSync(backup, path); truncateSync(path, 40_960); writeFileSync(`${path}-wal`, 'old log'); }],
  };
  for (const [state, [cause, build]] of Object.entries(states)) await t.test(state, async t => {
    for (const [program, args] of Object.entries(PROGRAMS)) {
      // The one command that also takes a backup, before its preparation.
      if (program === 'new journal' && cause === 'database_not_live') continue;
      // --delete requires the API service environment before opening SQLite.
      if (program === 'delete account' && cause === 'database_wrong_schema') continue;
      const side = folder(t), home = join(side, 'state'), path = join(home, NAME); mkdirSync(home, { mode: 0o700 });
      build(path);
      const before = picture(home);
      assert.deepEqual(await run(args, path, side), refused(cause), program);
      assert.deepEqual(picture(home), before, program);
    }
  });
});

test('every connection overwrites what it deletes', t => {
  const path = join(folder(t), NAME); createDatabase(path);
  const first = connectDatabase(path); first.exec("INSERT INTO justup_companies(id,name,newest_posting_at) VALUES('probe','deleted by a command',1)"); first.close();
  assert.ok(readFileSync(path).includes('deleted by a command'));
  const second = connectDatabase(path); second.exec("DELETE FROM justup_companies WHERE id='probe'"); second.close();
  assert.equal(readFileSync(path).includes('deleted by a command'), false);
  const reader = connectDatabase(path, { readOnly: true });
  assert.throws(() => reader.exec("INSERT INTO justup_companies(id,name,newest_posting_at) VALUES('x','x',1)"), /readonly/); reader.close();
});

test('no other file uses SQLite', () => {
  const tracked = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], { cwd: ROOT, encoding: 'utf8' }).split('\n').filter(file => file && existsSync(join(ROOT, file)));
  const text = file => readFileSync(join(ROOT, file), 'utf8');
  // The evaluation command keeps its database in memory.
  assert.deepEqual(tracked.filter(file => /\.[cm]?[jt]sx?$/u.test(file) && !/\.test\.[cm]?[jt]sx?$/u.test(file) && text(file).includes('node:sqlite')), ['server/database.mjs', 'server/evals/live-eval-cli.mjs']);
  assert.deepEqual(tracked.filter(file => /^(deploy|scripts)\//u.test(file) && !/\.md$|\/test_[^/]*\.py$/u.test(file) && /\bsqlite3\b/u.test(text(file))), []);
});

test('a database in a file nobody may read is refused', { skip: process.getuid() === 0 }, t => {
  const path = join(folder(t), NAME); createDatabase(path); chmodSync(path, 0);
  assert.throws(() => checkDatabase(path), { code: 'database_unreadable' });
});

test('a database that disappears after the check is not made again', t => {
  const path = join(folder(t), NAME); createDatabase(path);
  const close = fs.closeSync;
  fs.closeSync = fd => { close(fd); rmSync(path, { force: true }); }; syncBuiltinESMExports();
  try { assert.throws(() => connectDatabase(path)); } finally { fs.closeSync = close; syncBuiltinESMExports(); }
  assert.equal(existsSync(path), false);
});

test('two creations at once give one live database with its own journal, and a second one is refused', async t => {
  const side = folder(t), home = join(side, 'state'), path = join(home, NAME), create = ['server/main.mjs', '--create-database'];
  const results = await Promise.all([run(create, path, side), run(create, path, side)]);
  assert.deepEqual(results.map(result => result.status).sort(), [0, 1]);
  assert.deepEqual(JSON.parse(results.find(result => result.status === 0).stdout), { database: 'created', schemaVersion: SCHEMA_VERSION });
  // Between its two steps the first creation has placed only the journal.
  assert.ok(['database_exists', 'database_journal_left'].some(cause => results.some(result => isDeepStrictEqual(result, refused(cause)))));
  assert.deepEqual(readdirSync(home).sort(), ['deletion-journal.jsonl', NAME]);
  assert.deepEqual(header(path), { schema: SCHEMA_VERSION, mark: LIVE_MARK });
  assert.equal(lstatSync(path).mode & 0o777, 0o600);
  const store = openStore(path); openDeletionJournal({ db: store.db, path: deletionJournalPath(path) }); store.close();
  const before = picture(home);
  assert.deepEqual(await run(create, path, side), refused('database_exists')); assert.deepEqual(picture(home), before);
  for (const part of ['', '-wal', '-shm', '-journal', 'journal']) {
    const other = join(folder(t), NAME), file = part === 'journal' ? deletionJournalPath(other) : other + part;
    writeFileSync(file, '');
    assert.throws(() => createDatabase(other), { code: part === 'journal' ? 'database_journal_left' : 'database_exists' }, part);
    assert.equal(readdirSync(join(other, '..')).length, 1);
  }
});

test('a creation that fails before its last step leaves nothing behind', t => {
  const home = folder(t), path = join(home, NAME), link = fs.linkSync;
  fs.linkSync = (from, to) => { if (to === path) throw Object.assign(new Error('No space'), { code: 'ENOSPC' }); link(from, to); }; syncBuiltinESMExports();
  try { assert.throws(() => createDatabase(path), { code: 'ENOSPC' }); } finally { fs.linkSync = link; syncBuiltinESMExports(); }
  assert.deepEqual(readdirSync(home), []);
});

test('a copy is live only when its preparation has finished', async t => {
  const home = folder(t), path = join(home, NAME), config = dbPath => ({ ...FREE_WEEK_CONFIG, dbPath, allowedOrigin: 'https://preview.example' }); createDatabase(path);
  const app = await createApplication({ config: config(path) }); app.auth.signIn({ email: 'reader@example.test' });
  // A copy of the live file still has the mark; the preparation takes it away first.
  const marked = join(home, 'marked.sqlite'), backup = join(home, 'backup.sqlite');
  app.store.db.prepare('VACUUM INTO ?').run(marked); await app.close();
  copyFileSync(marked, backup); sql(backup, 'PRAGMA application_id = 0');
  const kept = Object.fromEntries([marked, backup].map(copy => [copy, `${copy}.kept`]));
  for (const copy of [marked, backup]) {
    copyFileSync(copy, kept[copy]);
    const { exec } = DatabaseSync.prototype;
    // The last write of all fails.
    DatabaseSync.prototype.exec = function (text) { if (text === `PRAGMA application_id = ${LIVE_MARK}`) throw new Error('cut off'); return exec.call(this, text); };
    try { await assert.rejects(prepareRestoredDatabase({ dbPath: copy, journalPath: deletionJournalPath(path), plusOpenedAt: FREE_WEEK_CONFIG.plusOpenedAt }), /cut off/); } finally { DatabaseSync.prototype.exec = exec; }
    assert.equal(header(copy).mark, PREPARING_MARK);
    assert.throws(() => openStore(copy), { code: 'database_not_live' });
    await assert.rejects(createApplication({ config: config(copy) }), { code: 'database_not_live' });
    // It is never continued: the preparation starts again from the backup.
    await assert.rejects(prepareRestoredDatabase({ dbPath: copy, journalPath: deletionJournalPath(path), plusOpenedAt: FREE_WEEK_CONFIG.plusOpenedAt }), { code: 'database_half_prepared' });
    for (const state of ['copy', 'any']) assert.throws(() => openStore(copy, { state }), { code: 'database_half_prepared' });
    rmSync(copy); copyFileSync(kept[copy], copy);
    await prepareRestoredDatabase({ dbPath: copy, journalPath: deletionJournalPath(path), plusOpenedAt: FREE_WEEK_CONFIG.plusOpenedAt });
    assert.deepEqual(header(copy), { schema: SCHEMA_VERSION, mark: LIVE_MARK });
    await assert.rejects(createApplication({ config: config(copy) }), /Compare the restored database with Stripe/);
  }
});

test('a log of another database beside a copy is refused and kept', async t => {
  const side = folder(t), live = join(side, NAME), home = join(side, 'copies'), copy = join(home, 'restored.sqlite'); createDatabase(live); mkdirSync(home, { mode: 0o700 });
  for (const end of ['-wal', '-shm', '-journal']) for (const mark of [0, LIVE_MARK]) {
    backUp(live, copy); sql(copy, `PRAGMA application_id = ${mark}`); writeFileSync(copy + end, 'old log', { mode: 0o600 }); writeFileSync(deletionJournalPath(copy), 'journal');
    const before = picture(home);
    assert.deepEqual(await run(['server/main.mjs', '--prepare-restored-db', copy, '--plus-opened-at', 'never'], live, side), refused('database_has_old_wal'));
    if (!mark) assert.deepEqual(await run(PROGRAMS['new journal'], copy, side), refused('database_has_old_wal'));
    assert.deepEqual(picture(home), before);
    rmSync(home, { recursive: true }); mkdirSync(home, { mode: 0o700 });
  }
});

test('a log beside a new or prepared database that has none is refused, and its own log is not', t => {
  const path = join(folder(t), NAME); createDatabase(path);
  writeFileSync(`${path}-wal`, 'old log'); assert.throws(() => openStore(path), { code: 'database_has_old_wal' });
  assert.equal(readFileSync(`${path}-wal`, 'utf8'), 'old log'); rmSync(`${path}-wal`);
  const store = openStore(path); store.db.exec("INSERT INTO justup_companies(id,name,newest_posting_at) VALUES('probe','probe',1)");
  assert.ok(existsSync(`${path}-wal`)); openStore(path).close(); store.close();
});

test('a database whose log says that it is not live is refused', t => {
  const home = folder(t), path = join(home, NAME), copy = join(home, 'copy.sqlite'); createDatabase(path);
  const store = openStore(path); store.db.exec('PRAGMA wal_autocheckpoint = 0; PRAGMA application_id = 0');
  for (const end of ['', '-wal']) copyFileSync(path + end, copy + end);
  store.close();
  assert.equal(header(copy).mark, LIVE_MARK); assert.throws(() => openStore(copy), { code: 'database_not_live' });
});

test('services that open a new database for the first time at once all get it', async t => {
  const home = folder(t), path = join(home, NAME), begin = Date.now() + 1500; createDatabase(path);
  const code = `import { openStore } from ${JSON.stringify(new URL('store.mjs', import.meta.url).href)}; while (Date.now() < ${begin}); openStore(${JSON.stringify(path)}).close();`;
  const results = await Promise.all(Array.from({ length: 4 }, async () => { const child = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', code], { stdio: ['ignore', 'ignore', 'inherit'] }); return (await once(child, 'close'))[0]; }));
  assert.deepEqual(results, [0, 0, 0, 0]);
});

test('a database that another opening holds locked for a moment is still opened', async t => {
  const home = folder(t), path = join(home, NAME); createDatabase(path);
  const child = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', `import { DatabaseSync } from 'node:sqlite'; const db = new DatabaseSync(${JSON.stringify(path)}); db.exec('BEGIN IMMEDIATE'); console.log('held'); setTimeout(() => db.close(), 400);`], { stdio: ['ignore', 'pipe', 'inherit'] });
  await once(child.stdout, 'data'); openStore(path).close(); await once(child, 'close');
});

test('a live database undoes its own cut-off write', t => {
  const home = folder(t), path = join(home, NAME), kept = join(home, 'kept'); createDatabase(path);
  // The state after a kill in the middle of a write: a changed file, and the journal that undoes the change.
  const db = new DatabaseSync(path); db.exec('PRAGMA cache_size = 1; PRAGMA cache_spill = 1; BEGIN');
  for (let i = 0; i < 400; i++) db.prepare('INSERT INTO justup_companies(id,name,newest_posting_at) VALUES(?,?,1)').run(`p-${i}`, 'x'.repeat(4000));
  copyFileSync(path, kept); copyFileSync(`${path}-journal`, `${kept}-journal`); db.exec('ROLLBACK'); db.close();
  copyFileSync(kept, path); copyFileSync(`${kept}-journal`, `${path}-journal`);
  const store = openStore(path);
  assert.equal(store.db.prepare('SELECT count(*) AS count FROM justup_companies').get().count, 0);
  assert.equal(store.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok'); store.close();
});

test('a new journal never replaces a readable one', t => {
  const home = folder(t), live = join(home, NAME), copies = join(home, 'copies'), copy = join(copies, 'restored.sqlite'), journal = deletionJournalPath(copy);
  createDatabase(live); mkdirSync(copies); backUp(live, copy);
  const renew = () => { const store = openStore(copy, { state: 'any' }); try { startNewDeletionJournal({ db: store.db, path: journal }); } finally { store.close(); } };
  // Another journal than the one the backup knows, with a deletion that the backup may still hold.
  const lines = `${JSON.stringify({ journal: 'another', since: 1 })}\n${JSON.stringify({ at: 2, kind: 'account', id: 'someone' })}\n`; writeFileSync(journal, lines);
  assert.throws(renew, /readable deletion journal/);
  // Neither for a live database.
  sql(copy, `PRAGMA application_id = ${LIVE_MARK}`); assert.throws(renew, /readable deletion journal/); sql(copy, 'PRAGMA application_id = 0');
  assert.equal(readFileSync(journal, 'utf8'), lines); assert.deepEqual(readdirSync(copies).sort(), ['deletion-journal.jsonl', 'restored.sqlite']);
  writeFileSync(journal, 'damaged\n'); renew();
  assert.equal(readdirSync(copies).filter(name => name.endsWith('.old')).length, 1); assert.equal(header(copy).mark, 0);
});

test('a backup refused for its journal is unchanged and can be prepared later', async t => {
  const home = folder(t), live = join(home, NAME), copy = join(home, 'restored.sqlite'); createDatabase(live); backUp(live, copy);
  const before = readFileSync(copy);
  await assert.rejects(prepareRestoredDatabase({ dbPath: copy, journalPath: join(home, 'missing.jsonl'), plusOpenedAt: null }), { code: 'ENOENT' });
  assert.deepEqual(readFileSync(copy), before);
  await prepareRestoredDatabase({ dbPath: copy, journalPath: deletionJournalPath(live), plusOpenedAt: null });
  assert.equal(header(copy).mark, LIVE_MARK);
});

test('the mark is not set while another connection keeps it out of the file', t => {
  const path = join(folder(t), NAME); createDatabase(path);
  const store = openStore(path), reader = openStore(path); t.after(() => { reader.close(); store.close(); });
  reader.db.exec('BEGIN'); reader.db.prepare('SELECT count(*) FROM justup_jobs').get();
  store.db.exec("INSERT INTO justup_companies(id,name,newest_posting_at) VALUES('probe','probe',1)");
  assert.throws(() => setMark(store.db, 0), /locked|Another program/);
  assert.equal(header(path).mark, LIVE_MARK);
});

test('a live database without a note of its journal does not adopt one, and a new journal leaves the mark as it is', async t => {
  const home = folder(t), path = join(home, NAME), journal = deletionJournalPath(path); createDatabase(path);
  const start = () => createApplication({ config: { dbPath: path, allowedOrigin: 'https://preview.example' } });
  sql(path, 'DELETE FROM justup_deletion_journal');
  const before = readFileSync(journal, 'utf8');
  await assert.rejects(start(), { code: 'database_no_journal_note' }); assert.equal(readFileSync(journal, 'utf8'), before);
  assert.deepEqual(await run(PROGRAMS.API, path, folder(t)), refused('database_no_journal_note')); assert.equal(readFileSync(journal, 'utf8'), before);
  renameSync(journal, join(home, 'aside')); await assert.rejects(start(), { code: 'database_no_journal_note' }); assert.equal(existsSync(journal), false);
  // The journal that is there may belong to another database, so the operator moves it away.
  const renew = () => { const store = openStore(path, { state: 'any' }); try { startNewDeletionJournal({ db: store.db, path: journal }); } finally { store.close(); } };
  renew(); assert.equal(header(path).mark, LIVE_MARK); await (await start()).close();
  sql(path, 'PRAGMA application_id = 0'); rmSync(journal);
  renew(); assert.equal(header(path).mark, 0); await assert.rejects(start(), { code: 'database_not_live' });
});
