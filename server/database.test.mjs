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
import { createDatabase } from './create-database.mjs';
import { LIVE_MARK, checkDatabase, connectDatabase, setLiveMark } from './database.mjs';
import { deletionJournalPath, openDeletionJournal, startNewDeletionJournal } from './deletion-journal.mjs';
import { createApplication, prepareRestoredDatabase } from './main.mjs';
import { SCHEMA_VERSION } from './schema.mjs';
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
    'no folder': ['database_missing', path => rmSync(join(path, '..'), { recursive: true })],
    'an empty file': ['database_empty', path => writeFileSync(path, '')],
    'another kind of file': ['database_unreadable', path => writeFileSync(path, 'text '.repeat(100))],
    'a folder': ['database_unreadable', path => mkdirSync(path)],
    'a link to a live database': ['database_unreadable', path => symlinkSync(live, path)],
    'a database without tables': ['database_other_release', path => sql(path, 'PRAGMA user_version = 1; PRAGMA user_version = 0')],
    'an older release': ['database_other_release', copy(live, `PRAGMA user_version = ${SCHEMA_VERSION - 1}`)],
    'a newer release': ['database_other_release', copy(live, `PRAGMA user_version = ${SCHEMA_VERSION + 1}`)],
    'a backup': ['database_not_live', copy(backup)],
    'half a backup beside an old log': ['database_not_live', path => { copyFileSync(backup, path); truncateSync(path, 40_960); writeFileSync(`${path}-wal`, 'old log'); }],
  };
  for (const [state, [cause, build]] of Object.entries(states)) await t.test(state, async t => {
    for (const [program, args] of Object.entries(PROGRAMS)) {
      // The one command that also takes a backup, before its preparation.
      if (program === 'new journal' && cause === 'database_not_live') continue;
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
  const first = connectDatabase(path); first.exec("CREATE TABLE probe(text TEXT); INSERT INTO probe VALUES('deleted by a command')"); first.close();
  assert.ok(readFileSync(path).includes('deleted by a command'));
  const second = connectDatabase(path); second.exec('DELETE FROM probe'); second.close();
  assert.equal(readFileSync(path).includes('deleted by a command'), false);
  const reader = connectDatabase(path, { readOnly: true });
  assert.throws(() => reader.exec("INSERT INTO probe VALUES('x')"), /readonly/); reader.close();
});

test('no other file opens a database file', () => {
  const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', 'server', 'scripts', 'deploy'], { cwd: ROOT, encoding: 'utf8' }).split('\n')
    .filter(file => /\.(mjs|js|ts)$/u.test(file) && !/\.test\.mjs$/u.test(file));
  // A database in memory holds nothing that has to leave a file. The two host files delete nothing: they read backups and a
  // database that is to be replaced, which can be damaged or of another schema.
  assert.deepEqual(files.filter(file => /new DatabaseSync\((?!':memory:'\))/u.test(readFileSync(join(ROOT, file), 'utf8'))), ['deploy/host/backup-set.mjs', 'deploy/host/restore.mjs', 'server/database.mjs']);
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
  assert.deepEqual(results.find(result => result.status === 1), refused('database_exists'));
  assert.deepEqual(readdirSync(home).sort(), ['deletion-journal.jsonl', NAME]);
  assert.deepEqual(header(path), { schema: SCHEMA_VERSION, mark: LIVE_MARK });
  assert.equal(lstatSync(path).mode & 0o777, 0o600);
  const store = openStore(path); openDeletionJournal({ db: store.db, path: deletionJournalPath(path) }); store.close();
  const before = picture(home);
  assert.deepEqual(await run(create, path, side), refused('database_exists')); assert.deepEqual(picture(home), before);
  for (const part of ['', '-wal', '-shm', 'journal']) {
    const other = join(folder(t), NAME), file = part === 'journal' ? deletionJournalPath(other) : other + part;
    writeFileSync(file, '');
    assert.throws(() => createDatabase(other), { code: 'database_exists' }, part);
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
  const home = folder(t), path = join(home, NAME), config = dbPath => ({ dbPath, allowedOrigin: 'https://preview.example' }); createDatabase(path);
  const app = await createApplication({ config: config(path) }); app.auth.signIn({ email: 'reader@example.test' });
  // A copy of the live file still has the mark; the preparation takes it away first.
  const marked = join(home, 'marked.sqlite'), backup = join(home, 'backup.sqlite');
  app.store.db.prepare('VACUUM INTO ?').run(marked); await app.close();
  copyFileSync(marked, backup); sql(backup, 'PRAGMA application_id = 0');
  for (const copy of [marked, backup]) {
    const { exec } = DatabaseSync.prototype;
    // The last write of all fails.
    DatabaseSync.prototype.exec = function (text) { if (text === `PRAGMA application_id = ${LIVE_MARK}`) throw new Error('cut off'); return exec.call(this, text); };
    try { await assert.rejects(prepareRestoredDatabase({ dbPath: copy, journalPath: deletionJournalPath(path) }), /cut off/); } finally { DatabaseSync.prototype.exec = exec; }
    assert.throws(() => openStore(copy), { code: 'database_not_live' });
    await assert.rejects(createApplication({ config: config(copy) }), { code: 'database_not_live' });
    await prepareRestoredDatabase({ dbPath: copy, journalPath: deletionJournalPath(path) });
    assert.deepEqual(header(copy), { schema: SCHEMA_VERSION, mark: LIVE_MARK });
    await assert.rejects(createApplication({ config: config(copy) }), /Compare the restored database with Stripe/);
  }
});

test('a log of another database beside a copy is refused and kept', async t => {
  const side = folder(t), live = join(side, NAME), home = join(side, 'copies'), copy = join(home, 'restored.sqlite'); createDatabase(live); mkdirSync(home, { mode: 0o700 });
  for (const end of ['-wal', '-shm']) {
    backUp(live, copy); writeFileSync(copy + end, 'old log', { mode: 0o600 }); writeFileSync(deletionJournalPath(copy), 'journal');
    const before = picture(home);
    assert.deepEqual(await run(['server/main.mjs', '--prepare-restored-db', copy], live, side), refused('database_has_old_wal'));
    assert.deepEqual(await run(PROGRAMS['new journal'], copy, side), refused('database_has_old_wal'));
    assert.deepEqual(picture(home), before);
    rmSync(home, { recursive: true }); mkdirSync(home, { mode: 0o700 });
  }
});

test('the mark is not set while another connection keeps it out of the file', t => {
  const path = join(folder(t), NAME); createDatabase(path);
  const store = openStore(path), reader = openStore(path); t.after(() => { reader.close(); store.close(); });
  store.db.exec('CREATE TABLE probe(id INTEGER)'); reader.db.exec('BEGIN'); reader.db.prepare('SELECT count(*) FROM justup_jobs').get();
  store.db.exec('INSERT INTO probe VALUES(1)');
  assert.throws(() => setLiveMark(store.db, false), /could not be completed: busy/);
  assert.equal(header(path).mark, LIVE_MARK);
});

test('a live database without a note of its journal does not adopt one, and a new journal leaves the mark as it is', async t => {
  const home = folder(t), path = join(home, NAME), journal = deletionJournalPath(path); createDatabase(path);
  const start = () => createApplication({ config: { dbPath: path, allowedOrigin: 'https://preview.example' } });
  sql(path, 'DELETE FROM justup_deletion_journal');
  const before = readFileSync(journal, 'utf8');
  await assert.rejects(start(), { code: 'database_no_journal_note' }); assert.equal(readFileSync(journal, 'utf8'), before);
  const picked = picture(home); assert.deepEqual(await run(PROGRAMS.API, path, folder(t)), refused('database_no_journal_note')); assert.deepEqual(picture(home), picked);
  renameSync(journal, join(home, 'aside')); await assert.rejects(start(), { code: 'database_no_journal_note' }); assert.equal(existsSync(journal), false);
  renameSync(join(home, 'aside'), journal);
  const renew = () => { const store = openStore(path, { state: 'copy' }); try { startNewDeletionJournal({ db: store.db, path: journal }); } finally { store.close(); } };
  renew(); assert.equal(header(path).mark, LIVE_MARK); await (await start()).close();
  sql(path, 'PRAGMA application_id = 0'); rmSync(journal);
  renew(); assert.equal(header(path).mark, 0); await assert.rejects(start(), { code: 'database_not_live' });
});
