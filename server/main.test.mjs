import test from 'node:test';
import assert from 'node:assert/strict';
import { SCHEMA_VERSION } from './schema.mjs';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { FREE_WEEK_CONFIG } from './sign-in-test-helper.mjs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from './store.mjs';
import { tmpdir } from 'node:os';
import { createApplication, prepareRestoredDatabase, configFromEnv } from './main.mjs';
// configFromEnv is the deployed entry and requires the trusted ingress secret.
const INGRESS = { JUSTUP_TRUSTED_INGRESS_SECRET: Buffer.alloc(32, 7).toString('base64url') };
import { createSpendLedger } from './spend-ledger.mjs';
import { readJevLimits } from './jev.mjs';
import { deletionJournalPath } from './database.mjs';
import { createDatabase } from './create-database.mjs';
import { databaseFile } from './fixtures/database-file.mjs';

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
test('the server listens on loopback only', t => {
  const dir = mkdtempSync(join(tmpdir(), 'justup-application-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = databaseFile(join(dir, 'application.sqlite'));
  for (const host of ['0.0.0.0', '192.168.0.1', '::1', 'localhost', '127.example']) {
    const env = { PATH: process.env.PATH, ...INGRESS, JUSTUP_DB_PATH: path, JUSTUP_ORIGIN: 'https://preview.example', JUSTUP_HOST: host };
    const refused = spawnSync(process.execPath, ['server/main.mjs'], { env, encoding: 'utf8', timeout: 20_000 });
    assert.match(refused.stderr, /JUSTUP_HOST must be a loopback address/, host); assert.notEqual(refused.status, 0, host);
  }
});
test('persistent application files are private and env flags are explicit', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'justup-application-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = databaseFile(join(dir, 'private', 'application.sqlite'));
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
  const health = await (await fetch(base + '/health')).json(); assert.equal(health.ready, true); assert.deepEqual([health.deletionJournal, health.storage, health.sweep], [{ ok: true }, { ok: true }, { ok: true }]); assert.equal(health.runner.ready, false);
  for (const path of ['/health', '/session', '/unknown']) assert.equal((await fetch(base + path)).headers.get('X-Justup-Release'), 'a'.repeat(40), path);
  const version = await (await fetch(base + '/version')).json(); assert.equal(version.sourceCommit, 'a'.repeat(40));
  assert.equal(version.buildIdentity, 'build-a'); assert.equal(version.schemaVersion,SCHEMA_VERSION); assert.equal(version.importGeneration, null);
});

test('health says when each program that watches the site last named itself, and when the API started', async (t) => {
  const start = Date.parse('2026-12-22T12:00:00Z'); let at = start;
  const application = await createApplication({ config: { allowedOrigin: 'https://preview.example' }, authFactory: () => ({ session: () => null }), now: () => at });
  await new Promise((r) => application.server.listen(0, '127.0.0.1', r));
  t.after(async () => { application.server.closeAllConnections(); await application.close(); });
  const watchers = async (name) => (await (await fetch(`http://127.0.0.1:${application.server.address().port}/api/v1/health`, { headers: name ? { 'X-Justup-Check': name } : {} })).json()).watchers;
  const iso = (value) => new Date(value).toISOString();
  at += 60_000; assert.deepEqual(await watchers(), { since: iso(start), outside: null, host: null });
  assert.deepEqual(await watchers('outside'), { since: iso(start), outside: iso(at), host: null });
  for (const name of ['reader', 'since', 'constructor', 'outside, host']) assert.deepEqual(await watchers(name), { since: iso(start), outside: iso(at), host: null });
  const seen = at; at += 60_000; assert.deepEqual(await watchers('host'), { since: iso(start), outside: iso(seen), host: iso(at) });
});

test('health shows and the log names a failing cleanup and a halted provider while the site stays open', async (t) => {
  let used = null;
  const events = [], application = await createApplication({ config: { allowedOrigin: 'https://preview.example', paidProviders: () => used }, authFactory: () => ({ session: () => null, cleanup() {} }),
    serviceFactories: [() => ({ name: 'searches', cleanup() { throw new Error('private words'); } })], report: (event) => events.push(event), now: () => Date.parse('2026-12-22T12:00:00Z') });
  await new Promise((r) => application.server.listen(0, '127.0.0.1', r));
  t.after(async () => { application.server.closeAllConnections(); await application.close(); });
  const health = async () => { const reply = await fetch(`http://127.0.0.1:${application.server.address().port}/api/v1/health`), text = await reply.text(); assert.doesNotMatch(text, /private words/); return { status: reply.status, ...JSON.parse(text) }; };
  const before = await health(); assert.equal(before.status, 200); assert.equal(before.ready, true);
  assert.deepEqual(before.maintenance, { ok: false }); assert.deepEqual(before.spend, { ok: true });
  assert.deepEqual(events.map(({ event, service }) => [event, service]), [['maintenance_failed', 'searches']]);
  createSpendLedger({ db: application.store.db, now: () => Date.parse('2026-12-22T11:00:00Z') }).halt('gemini', 'provider_limit');
  const after = await health(); assert.equal(after.status, 200); assert.equal(after.ready, true);
  assert.deepEqual(after.spend, { ok: false });
  used = ['typesafe']; assert.deepEqual((await health()).spend, { ok: true }, 'the runner does not use this provider'); used = ['typesafe', 'gemini']; assert.deepEqual((await health()).spend, { ok: false });
});

test('shared API/queue storage keeps DB, WAL and SHM group-private and rejects unsafe setup', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'justup-shared-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'application.sqlite'), oldMask = process.umask(0o007);
  try {
    chmodSync(dir, 0o2770);
    const config = { dbPath: databaseFile(path, { sharedState: true }), sharedState: true, allowedOrigin: 'https://preview.example' }, authFactory = () => ({});
    // Every service that shares the directory could replace a journal in it.
    for (const deletionJournalPath of [undefined, join(dir, 'other.jsonl'), 'journal/other.jsonl']) {
      await assert.rejects(createApplication({ config: { ...config, deletionJournalPath }, authFactory }), /JUSTUP_DELETION_JOURNAL_PATH/);
      assert.throws(() => createDatabase(join(dir, 'another.sqlite'), { sharedState: true, deletionJournalPath }), /JUSTUP_DELETION_JOURNAL_PATH/);
    }
    const application = await createApplication({ config: { ...config, deletionJournalPath: join(dir, 'journal/deletion-journal.jsonl') }, authFactory });
    try {
      application.store.db.exec("INSERT INTO justup_companies(id,name,newest_posting_at) VALUES('probe','probe',1);");
      for (const file of [path, path + '-wal', path + '-shm']) assert.equal(statSync(file).mode & 0o777, 0o660);
      assert.equal(statSync(dir).mode & 0o7777, 0o2770);
    } finally { await application.close(); }
    process.umask(0o077); assert.throws(() => openStore(path, { sharedState: true }), /umask/);
    process.umask(0o007); chmodSync(dir, 0o0770); assert.throws(() => openStore(path, { sharedState: true }), /02770/);
  } finally { process.umask(oldMask); }
});

test('runtime configuration reads the session lifetime and the sign-in keys', () => {
  const defaults = configFromEnv(INGRESS);
  assert.equal(defaults.signInCodeKey, undefined);
  const config = configFromEnv({ ...INGRESS, JUSTUP_SIGN_IN_CODE_KEY: 'k'.repeat(32), JUSTUP_FREE_WEEK_KEY: 'f'.repeat(32) });
  assert.equal(config.signInCodeKey, 'k'.repeat(32)); assert.equal(config.freeWeekKey, 'f'.repeat(32));
});

test('serving with sign-in needs a free-week key, and no two of the keys may be equal', () => {
  const read = keys => configFromEnv({ ...INGRESS, ...keys }), key = letter => letter.repeat(32);
  assert.throws(() => read({ JUSTUP_SIGN_IN_CODE_KEY: key('k') }), /needs a free-week key/);
  assert.throws(() => read({ JUSTUP_FREE_WEEK_PREVIOUS_KEY: key('p') }), /needs a current one/);
  for (const invalid of ['short', 'x'.repeat(513), `${key('f')} `, `${key('f')}é`]) {
    assert.throws(() => read({ JUSTUP_FREE_WEEK_KEY: invalid }), /Invalid free-week key/);
    assert.throws(() => read({ JUSTUP_FREE_WEEK_KEY: key('f'), JUSTUP_FREE_WEEK_PREVIOUS_KEY: invalid }), /Invalid free-week key/);
  }
  for (const [code, current, previous] of [['a', 'a', 'b'], ['a', 'b', 'a'], ['a', 'b', 'b']]) {
    assert.throws(() => read({ JUSTUP_SIGN_IN_CODE_KEY: key(code), JUSTUP_FREE_WEEK_KEY: key(current), JUSTUP_FREE_WEEK_PREVIOUS_KEY: key(previous) }), /must differ/);
  }
  const config = read({ JUSTUP_SIGN_IN_CODE_KEY: key('a'), JUSTUP_FREE_WEEK_KEY: key('b'), JUSTUP_FREE_WEEK_PREVIOUS_KEY: key('c') });
  assert.deepEqual([config.freeWeekKey, config.freeWeekPreviousKey], [key('b'), key('c')]);
});

test('disk restore preparation invalidates sessions while preserving durable identities and private work', async (t) => {
  const dir=mkdtempSync(join(tmpdir(),'justup-durable-restore-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,'live.sqlite'),restored=join(dir,'restored.sqlite');let clock=Date.UTC(2026,9,31);
  databaseFile(path,{now:()=>clock});
  const application=await createApplication({config:{...FREE_WEEK_CONFIG,dbPath:path,allowedOrigin:'https://preview.example'},now:()=>clock});
  const signedUp=application.auth.signIn({email:'durable@example.test'});
  const task=application.tasks.enqueue({ownerId:signedUp.account.id,kind:'search_intent',requestKey:'durable-task',payload:{query:'A synthetic query'}});
  application.store.db.prepare('VACUUM INTO ?').run(restored);await application.close();
  assert.deepEqual(await prepareRestoredDatabase({plusOpenedAt: FREE_WEEK_CONFIG.plusOpenedAt, dbPath:restored,journalPath:deletionJournalPath(path),now:()=>clock}),{schemaVersion:SCHEMA_VERSION,deletionsRepeated:0,journalLastEntryAt:null,subscriptionsPaused:0,sessionsInvalidated:true,remainingSessions:0,sessionsDeleted:1,spendHalted:['typesafe','gemini'],plusOpening:{backup:FREE_WEEK_CONFIG.plusOpenedAt,stated:FREE_WEEK_CONFIG.plusOpenedAt}});
  // The CLI prepares a restore with only the live path, without the serving configuration or its secrets.
  const cli=join(dir,'cli.sqlite');rmSync(cli,{force:true});
  const before=new DatabaseSync(restored);before.exec(`VACUUM INTO '${cli}'`);before.close();
  const entry=new URL('./main.mjs',import.meta.url).pathname,run=(env,file)=>spawnSync(process.execPath,[entry,'--prepare-restored-db',file,'--plus-opened-at',FREE_WEEK_CONFIG.plusOpenedAt],{env:{PATH:process.env.PATH,...env},encoding:'utf8',timeout:30_000});
  const prepared=run({JUSTUP_DB_PATH:path},cli);
  assert.equal(prepared.status,0,prepared.stderr);assert.deepEqual(JSON.parse(prepared.stdout),{schemaVersion:SCHEMA_VERSION,deletionsRepeated:0,journalLastEntryAt:null,subscriptionsPaused:0,sessionsInvalidated:true,remainingSessions:0,sessionsDeleted:0,spendHalted:['typesafe','gemini'],plusOpening:{backup:FREE_WEEK_CONFIG.plusOpenedAt,stated:FREE_WEEK_CONFIG.plusOpenedAt}});
  assert.match(run({},cli).stderr,/JUSTUP_DB_PATH/);
  assert.match(run({JUSTUP_DB_PATH:path},path).stderr,/separate restored/);
  clock+=365*86400000;
  await assert.rejects(createApplication({config:{dbPath:restored,allowedOrigin:'https://preview.example'},now:()=>clock}),/restored-billing\.mjs --check/);
  const billing=file=>spawnSync(process.execPath,[new URL('./restored-billing.mjs',import.meta.url).pathname,'--skip'],{env:{PATH:process.env.PATH,JUSTUP_DB_PATH:file},encoding:'utf8',timeout:30_000});
  assert.match(billing(path).stderr,/was not restored/);assert.deepEqual(JSON.parse(billing(restored).stdout),{restoredBilling:'skipped'});
  const reopened=await createApplication({config:{dbPath:restored,allowedOrigin:'https://preview.example'},now:()=>clock});t.after(()=>reopened.close());
  assert.equal(reopened.auth.session(signedUp.token),null);
  const signedIn=reopened.auth.signIn({email:'durable@example.test'});
  assert.deepEqual(signedIn.account,signedUp.account);assert.equal(signedIn.created,false);
  assert.equal(reopened.tasks.get(signedUp.account.id,task.id).payload.query,'A synthetic query');
  assert.equal(reopened.store.db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
  // The restored spend ledger is as old as the backup: the AI filter stays off until an operator clears the halt.
  assert.deepEqual({...reopened.store.db.prepare("SELECT reason FROM justup_model_spend_halts WHERE provider='typesafe'").get()},{reason:'restored_database'});
  assert.deepEqual(createSpendLedger({db:reopened.store.db,limits:{typesafe:readJevLimits({})},openedAt:()=>null}).status('typesafe'),{available:false,reason:'budget_halted',scope:'halt'});
});
test('a running application deletes finished task records 30 days after they ended, without new work', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'justup-task-age-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ended = Date.UTC(2026, 10, 1), path = databaseFile(join(dir, 'application.sqlite'), { now: () => ended });
  const open = (at) => createApplication({ now: () => at, config: { dbPath: path, allowedOrigin: 'https://preview.example' }, authFactory: () => ({ cleanup() {} }) });
  let application = await open(ended);
  const finished = application.tasks.enqueue({ ownerId: 'a', kind: 'search_intent', requestKey: 'old', payload: { query: 'Private text' } });
  const lease = application.tasks.claim({ workerId: 'worker' }); application.tasks.complete(lease.id, lease.leaseToken, { status: 'succeeded' });
  const waiting = application.tasks.enqueue({ ownerId: 'b', kind: 'search_intent', requestKey: 'waiting', payload: {} });
  await application.close();
  application = await open(ended + 30 * 86_400_000); t.after(() => application.close());
  assert.equal(application.tasks.get('a', finished.id), null);
  assert.equal(application.tasks.get('b', waiting.id).status, 'pending');
});

test('composed API shares daily search spend per mailbox across spellings and deletion, and maintenance deletes it at 00:00 UTC', async (t) => {
  const { createConfiguredApplication } = await import('./main.mjs');
  const { writeFileSync } = await import('node:fs');
  const { SIGN_IN_CONFIG } = await import('./sign-in-test-helper.mjs');
  const { syntheticPolicyProof } = await import('./policy-test-fixtures.mjs');
  const { GEMINI_PROVIDER, readModelLimits } = await import('./gemini.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'justup-mailbox-spend-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const statusPath = join(dir, 'runner-status.json'), sourceCommit = 'a'.repeat(40), buildIdentity = 'build-mailbox', origin = 'http://127.0.0.1:18787';
  let clock = Date.parse('2026-10-31T23:50:00Z');
  const writeStatus = () => writeFileSync(statusPath, JSON.stringify({ schemaVersion: 1, identity: 'runner', sourceCommit, buildIdentity, ready: true, updatedAt: new Date(clock).toISOString(), capabilities: { search: true, companyRequests: true, aiMatching: false, signInCodes: true } }), { mode: 0o640 });
  writeStatus();
  const policy = { privacyUrl: `${origin}/privacy.html`, usageUrl: `${origin}/usage.html`, version: 'v1', reviewed: true };
  const app = await createConfiguredApplication({ config: { dbPath: ':memory:', servicesEnabled: true, allowedOrigin: origin, allowInsecureLocalhost: true, ...FREE_WEEK_CONFIG, signInCodeKey: SIGN_IN_CONFIG.signInCodeKey,
    sourceCommit, buildIdentity, runnerStatusPath: statusPath, policiesReviewed: true, policyLocales: { en: policy }, policyAssetProof: syntheticPolicyProof({ origin, sourceCommit, version: 'v1' }) }, now: () => clock });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  t.after(async () => { app.server.closeAllConnections(); await app.close(); });
  const base = `http://127.0.0.1:${app.server.address().port}/api/v1`, db = app.store.db;
  const runnerLedger = createSpendLedger({ db, limits: { [GEMINI_PROVIDER]: readModelLimits({}) }, now: () => clock, openedAt: () => null, mailboxKey: SIGN_IN_CONFIG.signInCodeKey });
  const submit = async (token, requestKey) => {
    const sess = await (await fetch(`${base}/session`, { headers: { cookie: `justup_session=${token}` } })).json();
    const res = await fetch(`${base}/searches`, { method: 'POST', headers: { cookie: `justup_session=${token}`, origin, 'content-type': 'application/json', 'x-csrf-token': sess.csrfToken }, body: JSON.stringify({ query: 'Engineer', requestKey }) });
    return { status: res.status, body: await res.json() };
  };
  const first = app.auth.signIn({ email: 'alice+1@gmail.com' });
  const second = app.auth.signIn({ email: 'a.l.i.c.e@gmail.com' });
  // Before Plus opens, one account's quarter of search_intent (1.00 USD) is 0.25 USD.
  runnerLedger.settle(runnerLedger.reserve({ provider: GEMINI_PROVIDER, workload: 'search_intent', subject: { scope: 'account', id: first.account.id, tier: 'trial' }, amountNanodollars: 250_000_000 }).id, 250_000_000);
  // Second spelling on the same mailbox is refused immediately by the API with 429 search_limit.
  const variant = await submit(second.token, 'variant-req');
  assert.equal(variant.status, 429); assert.equal(variant.body.error.code, 'search_limit');
  // Deleting the first account removes its account-scoped spend rows, while the mailbox row survives until 00:00 UTC.
  await app.auth.deleteAccount(first.token);
  assert.equal(db.prepare("SELECT count(*) n FROM justup_model_spend WHERE scope='account' AND scope_key=?").get(first.account.id).n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM justup_model_spend WHERE scope='mailbox'").get().n, 1);
  const reborn = app.auth.signIn({ email: 'alice@googlemail.com' });
  const afterDelete = await submit(reborn.token, 'reborn-req');
  assert.equal(afterDelete.status, 429); assert.equal(afterDelete.body.error.code, 'search_limit');
  // After 00:00 UTC, maintenance removes the mailbox row completely and the account can submit again.
  clock = Date.parse('2026-11-01T00:00:00Z'); writeStatus();
  app.maintenance.run();
  assert.equal(db.prepare("SELECT count(*) n FROM justup_model_spend WHERE scope='mailbox'").get().n, 0);
  const nextDay = await submit(reborn.token, 'next-day-req');
  assert.equal(nextDay.status, 202);
});
