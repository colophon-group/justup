import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, statSync, mkdirSync, readFileSync, readdirSync, existsSync, chmodSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from './store.mjs';
import { tmpdir } from 'node:os';
import { createApplication, createDeletionBarrier, prepareRestoredDatabase, configFromEnv } from './main.mjs';
// configFromEnv is the deployed entry and requires the trusted ingress secret.
const INGRESS = { JUSTUP_TRUSTED_INGRESS_SECRET: Buffer.alloc(32, 7).toString('base64url') };
import { SCHEMA_VERSION } from './schema.mjs';
import { createSpendLedger } from './spend-ledger.mjs';
import { readJevLimits } from './jev.mjs';
import { syntheticPolicyProof } from './policy-test-fixtures.mjs';

test('feature deletion and tasks compose synchronously inside the auth transaction', async (t) => {
  let cleanup;
  const application = await createApplication({ config: { allowedOrigin: 'https://preview.example' },
    authFactory: ({ deleteAccountData }) => { cleanup = deleteAccountData; return {}; },
    serviceFactories: [({ db }) => {
      db.exec('CREATE TABLE feature_private(owner_id TEXT, data TEXT)');
      return { deleteAccountData: (id) => db.prepare('DELETE FROM feature_private WHERE owner_id=?').run(id) };
    }] }); t.after(() => application.close());
  application.store.db.prepare('INSERT INTO feature_private VALUES (?,?)').run('a', 'private');
  const task = application.tasks.enqueue({ ownerId: 'a', kind: 'search_intent', requestKey: 'one', payload: {} });
  assert.throws(() => application.store.transaction(() => { cleanup('a'); throw new Error('rollback'); }), /rollback/);
  assert.equal(application.tasks.get('a', task.id).id, task.id);
  assert.equal(application.store.db.prepare('SELECT count(*) AS n FROM feature_private').get().n, 1);
  application.store.transaction(() => cleanup('a'));
  assert.equal(application.tasks.get('a', task.id), null);
  assert.equal(application.store.db.prepare('SELECT count(*) AS n FROM feature_private').get().n, 0);
});
test('persistent application files are private and env flags are explicit', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'justup-application-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'private', 'application.sqlite');
  const application = await createApplication({ config: { dbPath: path, allowedOrigin: 'https://preview.example' }, authFactory: () => ({}) });
  assert.equal(statSync(path).mode & 0o777, 0o600); await application.close();
  assert.throws(() => configFromEnv({ ...INGRESS, JUSTUP_POLICIES_REVIEWED: 'yes' }), /Invalid runtime configuration/);
  const env = configFromEnv({ ...INGRESS, JUSTUP_POLICIES_REVIEWED: 'false', JUSTUP_ALLOW_LOCAL_HTTP: 'true' });
  assert.equal(env.policiesReviewed, false); assert.equal(env.allowInsecureLocalhost, true);
  assert.equal(env.servicesEnabled, false); assert.equal(configFromEnv({ ...INGRESS, JUSTUP_SERVICES_ENABLED: 'true', JUSTUP_SHARED_STATE: 'true' }).sharedState, true);
});
test('health/version expose fixed identity and explicitly unavailable runner', async (t) => {
  const application = await createApplication({ config: { allowedOrigin: 'https://preview.example', sourceCommit: 'a'.repeat(40), buildIdentity: 'build-a' }, authFactory: () => ({ session: () => null }) });
  await new Promise((r) => application.server.listen(0, '127.0.0.1', r));
  t.after(async () => { application.server.closeAllConnections(); await application.close(); });
  const base = `http://127.0.0.1:${application.server.address().port}/api/v1`;
  const health = await (await fetch(base + '/health')).json(); assert.equal(health.ready, true); assert.equal(health.runner.ready, false);
  const version = await (await fetch(base + '/version')).json(); assert.equal(version.sourceCommit, 'a'.repeat(40));
  assert.equal(version.buildIdentity, 'build-a'); assert.equal(version.schemaVersion,SCHEMA_VERSION); assert.equal(version.importGeneration, null);
});

test('deletion rotates and flushes recovery generation before private SQL commit; unsafe storage fails closed', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'justup-deletion-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const backupDir = join(dir, 'backups'), generationPath = join(dir, 'private-generation');
  mkdirSync(backupDir, { mode: 0o700 }); const old = '00000000-0000-4000-8000-000000000000\n';
  writeFileSync(generationPath, old); writeFileSync(join(backupDir, 'snapshot.sqlite'), 'private'); writeFileSync(join(backupDir, 'snapshot.json'), '{}');
  let cleanup;
  const application = await createApplication({ config: { allowedOrigin: 'https://preview.example', privateGenerationPath: generationPath, backupDir },
    authFactory: ({ deleteAccountData }) => { cleanup = deleteAccountData; return {}; } }); t.after(() => application.close());
  const task = application.tasks.enqueue({ ownerId: 'a', kind: 'search_intent', requestKey: 'one', payload: {} });
  assert.throws(() => application.withPrivateTransaction(() => { cleanup('a'); throw new Error('later SQL failure'); }), /later SQL failure/);
  assert.notEqual(readFileSync(generationPath, 'utf8'), old); assert.deepEqual(readdirSync(backupDir), []);
  assert.ok(application.tasks.get('a', task.id)); // rollback keeps data but cannot restore its older backup.
  const before = readFileSync(generationPath, 'utf8'); mkdirSync(join(backupDir, 'unsafe-directory'));
  const barrier = createDeletionBarrier({ generationPath, backupDir }); assert.equal(barrier.ready(), false);
  assert.throws(() => application.withPrivateTransaction(() => cleanup('a')), /backup storage/);
  assert.equal(readFileSync(generationPath, 'utf8'), before); assert.ok(application.tasks.get('a', task.id));
});

test('dot-prefixed generation and database children cannot bypass backup path exclusion', (t) => {
  for (const misplaced of ['generation', 'database']) {
    const dir = mkdtempSync(join(tmpdir(), 'justup-backup-path-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
    const backupDir = join(dir, 'backups'); mkdirSync(backupDir);
    const generationPath = join(misplaced === 'generation' ? backupDir : dir, '..private-generation');
    const dbPath = join(misplaced === 'database' ? backupDir : dir, '..live.sqlite');
    const generation = '00000000-0000-4000-8000-000000000000\n';
    writeFileSync(generationPath, generation); writeFileSync(dbPath, 'live database');
    const store = openStore(); t.after(() => store.close());
    const barrier = createDeletionBarrier({ generationPath, backupDir, dbPath, db: store.db });
    assert.equal(barrier.ready(), false, misplaced);
    assert.throws(() => store.transaction(() => barrier.beforePrivateDelete()), /storage is unavailable/);
    assert.equal(readFileSync(generationPath, 'utf8'), generation);
    assert.equal(readFileSync(dbPath, 'utf8'), 'live database');
    assert.equal(existsSync(generationPath + '.pending'), false);
  }
});

// A separate process performs SQLite's real online backup while the writer holds
// an uncommitted deletion. Generation-only consumers used to accept this copy.
const COPY_DURING_TRANSACTION = `
import json, os, sqlite3, sys
source, target, generation = sys.argv[1:]
def stable():
    one = open(generation).read()
    if os.path.lexists(generation + '.pending'):
        return None
    two = open(generation).read()
    return one if one == two else None
before = stable()
observed_generation = open(generation).read()
reader = sqlite3.connect(source, timeout=2)
writer = sqlite3.connect(target, timeout=2)
reader.backup(writer)
count = writer.execute('SELECT count(*) FROM private_records').fetchone()[0]
writer.close(); reader.close()
after = stable()
print(json.dumps({'count':count,'generation':observed_generation,'before':before,'after':after}))
`;
test('real concurrent SQLite backup is rejected throughout pending deletion and old backups fail after commit', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'justup-backup-race-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const backupDir = join(dir, 'backups'), generationPath = join(dir, 'private-generation'), dbPath = join(dir, 'live.sqlite');
  mkdirSync(backupDir); const old = '00000000-0000-4000-8000-000000000000\n'; writeFileSync(generationPath, old);
  const application = await createApplication({ config: { dbPath, privateGenerationPath: generationPath, backupDir, allowedOrigin: 'https://preview.example' }, authFactory: () => ({}) });
  t.after(() => application.close()); application.store.db.exec("CREATE TABLE private_records(id TEXT); INSERT INTO private_records VALUES('account-a');");
  const snapshot = join(dir, 'raced.sqlite'); let raced;
  application.withPrivateTransaction(() => {
    application.beforePrivateDelete(); application.store.db.exec('DELETE FROM private_records');
    assert.equal(application.store.db.isTransaction, true); assert.ok(existsSync(generationPath + '.pending'));
    assert.throws(() => application.afterPrivateTransaction(), /has not ended/);
    const copied = spawnSync('python3', ['-c', COPY_DURING_TRANSACTION, dbPath, snapshot, generationPath], { encoding: 'utf8', timeout: 10_000 });
    assert.equal(copied.status, 0, copied.stderr); raced = JSON.parse(copied.stdout);
    assert.equal(raced.count, 1); // SQLite copied the old committed private row.
    assert.equal(raced.generation, readFileSync(generationPath, 'utf8')); // generation alone would accept it.
    assert.equal(raced.before, null); assert.equal(raced.after, null); // stable consumers reject pending on both sides.
    assert.ok(existsSync(generationPath + '.pending'));
  });
  assert.equal(application.store.db.isTransaction, false); assert.equal(existsSync(generationPath + '.pending'), false);
  assert.equal(application.store.db.prepare('SELECT count(*) AS n FROM private_records').get().n, 0);
  assert.equal(statSync(generationPath).mode & 0o777, 0o600);
  assert.notEqual(readFileSync(generationPath, 'utf8'), old); // A pre-deletion backup cannot restore under the live generation.
  const copy = new DatabaseSync(snapshot, { readOnly: true });
  assert.equal(copy.prepare('SELECT count(*) AS n FROM private_records').get().n, 1); copy.close();
});
test('crash-retained and replaced pending markers are never cleared by a different owner', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'justup-pending-owner-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const backupDir = join(dir, 'backups'), generationPath = join(dir, 'private-generation'), dbPath = join(dir, 'live.sqlite');
  mkdirSync(backupDir); writeFileSync(generationPath, '00000000-0000-4000-8000-000000000000\n');
  const store = openStore(dbPath), first = createDeletionBarrier({ db: store.db, dbPath, generationPath, backupDir });
  store.db.exec('BEGIN IMMEDIATE'); first.beforePrivateDelete(); store.db.exec('ROLLBACK');
  const pendingPath = generationPath + '.pending', foreign = JSON.stringify({ version: 1, token: 'foreign-owner' }) + '\n';
  unlinkSync(pendingPath); writeFileSync(pendingPath, foreign);
  assert.throws(() => first.afterPrivateTransaction(), /ownership changed/); assert.equal(readFileSync(pendingPath, 'utf8'), foreign);
  store.close(); const reopened = openStore(dbPath); t.after(() => reopened.close());
  const next = createDeletionBarrier({ db: reopened.db, dbPath, generationPath, backupDir });
  assert.equal(next.ready(), false); next.afterPrivateTransaction(); assert.ok(existsSync(pendingPath));
  reopened.db.exec('BEGIN IMMEDIATE'); assert.throws(() => next.beforePrivateDelete(), /pending/); reopened.db.exec('ROLLBACK');
  next.afterPrivateTransaction(); assert.equal(readFileSync(pendingPath, 'utf8'), foreign);
  const application = await createApplication({ config: { dbPath, privateGenerationPath: generationPath, backupDir, allowedOrigin: 'https://preview.example',
    sourceCommit:'a'.repeat(40),policiesReviewed: true, privacyUrl: 'https://preview.example/privacy.html', usageUrl: 'https://preview.example/usage.html', policyVersion: 'synthetic',
    policyAssetProof:syntheticPolicyProof({origin:'https://preview.example',sourceCommit:'a'.repeat(40),version:'synthetic'}),inviteCode: 'synthetic' },
    authFactory: () => ({ cleanup: () => ({}), session: () => null }) });
  await new Promise((r) => application.server.listen(0, '127.0.0.1', r));
  try {
    const session = await (await fetch(`http://127.0.0.1:${application.server.address().port}/api/v1/session`)).json();
    assert.equal(session.authentication.loginEnabled, false); assert.equal(session.authentication.reason, 'deletion_unavailable');
    assert.equal(readFileSync(pendingPath, 'utf8'), foreign);
  } finally { application.server.closeAllConnections(); await application.close(); }
});
test('shared API/queue storage keeps DB, WAL and SHM group-private and rejects unsafe setup', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'justup-shared-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'application.sqlite'), oldMask = process.umask(0o007);
  try {
    chmodSync(dir, 0o2770);
    const application = await createApplication({ config: { dbPath: path, sharedState: true, allowedOrigin: 'https://preview.example' }, authFactory: () => ({}) });
    try {
      application.store.db.exec('CREATE TABLE shared_probe(id INTEGER); INSERT INTO shared_probe VALUES(1);');
      for (const file of [path, path + '-wal', path + '-shm']) assert.equal(statSync(file).mode & 0o777, 0o660);
      assert.equal(statSync(dir).mode & 0o7777, 0o2770);
    } finally { await application.close(); }
    process.umask(0o077); assert.throws(() => openStore(path, { sharedState: true }), /umask/);
    process.umask(0o007); chmodSync(dir, 0o0770); assert.throws(() => openStore(path, { sharedState: true }), /02770/);
  } finally { process.umask(oldMask); }
});

test('shared startup and private deletion keep the current generation readable by the queue group', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'justup-shared-generation-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'application.sqlite'), generationPath = join(dir, 'private-generation');
  const backupDir = join(dir, 'backups'), pending = `${generationPath}.pending`;
  const backup = join(backupDir, 'isolated-snapshot.sqlite');
  const original = '00000000-0000-4000-8000-000000000000\n';
  chmodSync(dir, 0o2770);
  mkdirSync(backupDir, { mode: 0o700 });
  writeFileSync(generationPath, original, { mode: 0o600 });
  const originalInode = statSync(generationPath).ino;
  writeFileSync(backup, 'synthetic snapshot', { mode: 0o600 });
  const config = { dbPath, sharedState: true, allowedOrigin: 'https://preview.example', privateGenerationPath: generationPath, backupDir };
  const oldMask = process.umask(0o007);
  try {
    writeFileSync(pending, 'crash-retained marker', { mode: 0o600 });
    const blocked = await createApplication({ config, authFactory: () => ({}) });
    try {
      assert.equal(statSync(generationPath).mode & 0o777, 0o600);
      assert.equal(readFileSync(pending, 'utf8'), 'crash-retained marker');
      assert.throws(() => blocked.withPrivateTransaction(() => blocked.beforePrivateDelete()), /pending|generation/);
    } finally { await blocked.close(); }
    unlinkSync(pending);

    const app = await createApplication({ config, authFactory: () => ({}) });
    try {
      const assertQueueAccess = () => {
        const info = statSync(generationPath);
        assert.equal(info.gid, statSync(dir).gid);
        assert.equal(info.mode & 0o777, 0o640);
      };
      assertQueueAccess();
      assert.equal(readFileSync(generationPath, 'utf8'), original);
      assert.equal(statSync(generationPath).ino, originalInode);
      assert.equal(readFileSync(backup, 'utf8'), 'synthetic snapshot');
      app.withPrivateTransaction(() => {
        app.beforePrivateDelete();
        assertQueueAccess();
        assert.equal(statSync(pending).mode & 0o777, 0o600);
      });
      assertQueueAccess();
      assert.notEqual(readFileSync(generationPath, 'utf8'), original);
      assert.equal(existsSync(pending), false);
      assert.equal(existsSync(backup), false);
    } finally { await app.close(); }
  } finally { process.umask(oldMask); }
});

test('product runtime configuration distinguishes admission, account retention and sessions', () => {
  const defaults = configFromEnv(INGRESS);
  assert.equal(defaults.requiresInvitation, true); assert.equal(defaults.accountTtlMs, undefined);
  const config = configFromEnv({ ...INGRESS, JUSTUP_REQUIRES_INVITATION: 'false', JUSTUP_MAX_ACCOUNTS: 'none',
    JUSTUP_ACCOUNT_TTL_MS: 'none', JUSTUP_SESSION_TTL_MS: '1000', JUSTUP_ACCOUNT_EXPIRES_AT: '1790000000000' });
  assert.equal(config.requiresInvitation, false); assert.equal(config.maxAccounts, null);
  assert.equal(config.accountTtlMs, null); assert.equal(config.sessionTtlMs, 1000); assert.equal(config.accountExpiresAt, 1790000000000);
  for (const value of ['0','-1','1.5','Infinity','secret-value']) assert.throws(() => configFromEnv({...INGRESS,JUSTUP_MAX_ACCOUNTS:value}), /MAX_ACCOUNTS/);
});

test('disk restore preparation invalidates sessions while preserving durable identities and private work', async (t) => {
  const dir=mkdtempSync(join(tmpdir(),'justup-durable-restore-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,'live.sqlite'),restored=join(dir,'restored.sqlite');let clock=Date.UTC(2026,9,31);
  const application=await createApplication({config:{dbPath:path,allowedOrigin:'https://preview.example',requiresInvitation:false},now:()=>clock});
  const signedUp=await application.auth.register({username:'durable',password:'only-a-fixture-password'});
  const task=application.tasks.enqueue({ownerId:signedUp.account.id,kind:'search_intent',requestKey:'durable-task',payload:{query:'A synthetic query'}});
  application.store.db.prepare('VACUUM INTO ?').run(restored);await application.close();
  assert.deepEqual(await prepareRestoredDatabase({dbPath:restored}),{schemaVersion:SCHEMA_VERSION,sessionsInvalidated:true,remainingSessions:0,sessionsDeleted:1,spendHalted:['typesafe','anthropic']});
  // The CLI prepares a restore with only the live path, without the serving configuration or its secrets.
  const cli=join(dir,'cli.sqlite');rmSync(cli,{force:true});
  const before=new DatabaseSync(restored);before.exec(`VACUUM INTO '${cli}'`);before.close();
  const entry=new URL('./main.mjs',import.meta.url).pathname,run=(env,file)=>spawnSync(process.execPath,[entry,'--prepare-restored-db',file],{env:{PATH:process.env.PATH,...env},encoding:'utf8',timeout:30_000});
  const prepared=run({JUSTUP_DB_PATH:path},cli);
  assert.equal(prepared.status,0,prepared.stderr);assert.deepEqual(JSON.parse(prepared.stdout),{schemaVersion:SCHEMA_VERSION,sessionsInvalidated:true,remainingSessions:0,sessionsDeleted:0,spendHalted:['typesafe','anthropic']});
  assert.match(run({},cli).stderr,/JUSTUP_DB_PATH/);
  assert.match(run({JUSTUP_DB_PATH:path},path).stderr,/separate restored/);
  clock+=365*86400000;
  const reopened=await createApplication({config:{dbPath:restored,allowedOrigin:'https://preview.example',requiresInvitation:false,accountTtlMs:1000},now:()=>clock});t.after(()=>reopened.close());
  assert.equal(reopened.auth.session(signedUp.token),null);
  const signedIn=await reopened.auth.login({username:'durable',password:'only-a-fixture-password'});
  assert.deepEqual(signedIn.account,signedUp.account);assert.equal(signedIn.account.expiresAt,null);
  assert.equal(reopened.tasks.get(signedUp.account.id,task.id).payload.query,'A synthetic query');
  assert.equal(reopened.store.db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
  // The restored spend ledger is as old as the backup: the AI filter stays off until an operator clears the halt.
  assert.deepEqual({...reopened.store.db.prepare("SELECT reason FROM justup_model_spend_halts WHERE provider='typesafe'").get()},{reason:'restored_database'});
  assert.deepEqual(createSpendLedger({db:reopened.store.db,limits:{typesafe:readJevLimits({})}}).status('typesafe'),{available:false,reason:'budget_halted'});
});
