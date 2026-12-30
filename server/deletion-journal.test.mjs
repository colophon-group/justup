// Deletion journal contracts over the composed API, real SQLite files and real
// backup copies. Run when changing deletion, backups or restore preparation.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { createConfiguredApplication, prepareRestoredDatabase } from './main.mjs';
import { DELETION_RETENTION_MS, SET_ASIDE_MS, UNREADABLE_ASIDE_MS, openDeletionJournal, recordProvenDeletion, startNewDeletionJournal, takeOverDeletions, withdrawProvenDeletion } from './deletion-journal.mjs';
import { createApiServices } from './composition.mjs';
import { connectDatabase, deletionJournalPath } from './database.mjs';
import { createMaintenance } from './maintenance.mjs';
import { openStore } from './store.mjs';
import { syntheticPolicyProof } from './policy-test-fixtures.mjs';
import { createCodeMailbox, FREE_WEEK_CONFIG, SIGN_IN_CONFIG, signInWithCode } from './sign-in-test-helper.mjs';
import { databaseFile } from './fixtures/database-file.mjs';
import { ensureOwner } from './fixtures/owners.mjs';

const AT = Date.parse('2026-12-01T12:00:00Z'), ORIGIN = 'https://preview.example';

function storage(t) {
  const dir = mkdtempSync(join(tmpdir(), 'justup-journal-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = databaseFile(join(dir, 'live.sqlite'), { now: () => AT }), journalPath = deletionJournalPath(dbPath);
  return { dir, dbPath, journalPath, lines: () => readFileSync(journalPath, 'utf8').trimEnd().split('\n').slice(1).map(line => JSON.parse(line)) };
}
async function start(t, files, { now = () => AT, report, signIn = false } = {}) {
  const sourceCommit = 'a'.repeat(40);
  const app = await createConfiguredApplication({ now, report, ...(signIn ? { serviceFactories: [createApiServices] } : {}), config: { ...(signIn ? SIGN_IN_CONFIG : { ...FREE_WEEK_CONFIG, servicesEnabled: true, personCheck: SIGN_IN_CONFIG.personCheck }), dbPath: files.dbPath, allowedOrigin: ORIGIN,
    sourceCommit, buildIdentity: 'synthetic-build', policiesReviewed: true, policyVersion: 'synthetic', privacyUrl: `${ORIGIN}/privacy.html`, usageUrl: `${ORIGIN}/usage.html`,
    policyAssetProof: syntheticPolicyProof({ origin: ORIGIN, sourceCommit, version: 'synthetic' }) } });
  let closed = false;
  const close = async () => { if (!closed) { closed = true; await app.close(); } };
  t.after(close);
  const service = method => app.services.find(candidate => typeof candidate[method] === 'function');
  const call = (owner, method, path, body) => ({ method, path, body, url: new URL(`${ORIGIN}${path}`), accountId: owner, viewer: { account: { id: owner } } });
  const backup = name => { const path = join(files.dir, name); app.store.db.prepare('VACUUM INTO ?').run(path); return path; };
  return { app, db: app.store.db, close, call, backup, intent: service('admitVisitorCreation'), companies: app.services.find(candidate => candidate.name === 'companies'), visitor: service('visitorRoute'),
    register: async name => app.auth.signIn({ email: `${name}@example.test` }) };
}
const stored = (db, table, id) => Boolean(db.prepare(`SELECT 1 FROM ${table} WHERE id=?`).get(id));

test('preparing a restored backup repeats each requested deletion and nothing else', async t => {
  const files = storage(t), f = await start(t, files), leaving = await f.register('leaving'), staying = await f.register('staying'), owner = staying.account.id;
  const search = f.db.prepare("INSERT INTO justup_searches VALUES(?,?,0,NULL,?,NULL,?,?)"), draft = f.db.prepare('INSERT INTO justup_recovered_drafts VALUES(?,?,?,?)');
  for (const id of ['search-gone', 'search-kept']) search.run(id, owner, JSON.stringify({ query: id, taskId: null }), AT, AT);
  search.run('search-leaving', leaving.account.id, JSON.stringify({ query: 'Private', taskId: null }), AT, AT);
  draft.run('draft-gone', owner, 'Discarded text', AT); draft.run('draft-used', owner, 'Used text', AT);
  f.db.prepare('INSERT INTO justup_workspaces(owner_id,state_json,updated_at,revision) VALUES(?,?,?,0)').run(owner, JSON.stringify({ activeSearchId: null, drafts: { 'search-gone': 'Private refinement' } }), AT);
  f.db.prepare(`INSERT INTO justup_company_requests(id,owner_id,input_text,fingerprint,status,preview_revision,created_at) VALUES('request-gone',?,'Private company','one','unresolved',1,?)`).run(owner, AT);
  // The backup knows a subscription whose end the live database verified later.
  f.db.prepare('INSERT INTO justup_billing_accounts(account_id,billing_reference,locale,policy_key) VALUES(?,?,?,?)').run(leaving.account.id, 'reference', 'en', 'policy');
  const backup = f.backup('restored.sqlite');
  f.db.prepare('DELETE FROM justup_billing_accounts').run();

  await f.visitor.route(f.call(owner, 'POST', '/workspace/recovered-drafts/draft-gone', { expectedRevision: 0, action: 'discard' }));
  await f.visitor.route(f.call(owner, 'POST', '/workspace/recovered-drafts/draft-used', { expectedRevision: 1, action: 'use' }));
  await f.intent.route(f.call(owner, 'DELETE', '/searches/search-gone'));
  await f.companies.route(f.call(owner, 'DELETE', '/company-requests/request-gone'));
  assert.deepEqual(await f.app.auth.deleteAccount(leaving.token), { deleted: true });
  await f.close();
  assert.deepEqual(files.lines(), [['recovered_draft', 'draft-gone'], ['search', 'search-gone'], ['company_request', 'request-gone'], ['account', leaving.account.id]].map(([kind, id]) => ({ at: AT, kind, id })));
  assert.equal(statSync(files.journalPath).mode & 0o777, 0o600);

  const result = await prepareRestoredDatabase({ plusOpenedAt: FREE_WEEK_CONFIG.plusOpenedAt, dbPath: backup, journalPath: files.journalPath, now: () => AT });
  assert.equal(result.deletionsRepeated, 4); assert.equal(result.journalLastEntryAt, new Date(AT).toISOString()); assert.equal(result.sessionsDeleted, 2);
  const db = new DatabaseSync(backup, { readOnly: true }); t.after(() => db.close());
  for (const [table, id] of [['justup_searches', 'search-gone'], ['justup_searches', 'search-leaving'], ['justup_recovered_drafts', 'draft-gone'], ['justup_company_requests', 'request-gone'], ['auth_accounts', leaving.account.id]])
    assert.equal(stored(db, table, id), false, id);
  for (const [table, id] of [['justup_searches', 'search-kept'], ['justup_recovered_drafts', 'draft-used'], ['auth_accounts', owner]]) assert.equal(stored(db, table, id), true, id);
  assert.equal(db.prepare('SELECT count(*) n FROM justup_billing_accounts').get().n, 0);
  assert.deepEqual(JSON.parse(db.prepare('SELECT state_json FROM justup_workspaces WHERE owner_id=?').get(owner).state_json).drafts, {});
});

// Another process on the same database: it records a deletion and dies before it commits.
function dieAfterEntry(files, kind, id) {
  const url = name => JSON.stringify(new URL(`./${name}`, import.meta.url).href);
  const child = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', `
    const { openStore } = await import(${url('store.mjs')}), { openDeletionJournal } = await import(${url('deletion-journal.mjs')});
    const { db } = openStore(${JSON.stringify(files.dbPath)}), journal = openDeletionJournal({ db, path: ${JSON.stringify(files.journalPath)}, now: () => ${AT} });
    db.exec('BEGIN IMMEDIATE'); journal.record(${JSON.stringify(kind)}, ${JSON.stringify(id)}); process.kill(process.pid, 'SIGKILL');`], { encoding: 'utf8' });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
}
const addSearch = (f, id, owner) => f.db.prepare("INSERT INTO justup_searches VALUES(?,?,0,NULL,?,NULL,?,?)").run(id, owner, JSON.stringify({ query: id, taskId: null }), AT, AT);

test('a deletion of another process that was killed is marked as kept by the next deletion or by maintenance, and the API starts', async t => {
  for (const next of ['deletion', 'maintenance']) {
    const files = storage(t), f = await start(t, files), owner = (await f.register('reader')).account.id;
    for (const id of ['killed', 'deleted']) addSearch(f, id, owner);
    dieAfterEntry(files, 'search', 'killed');
    assert.deepEqual(files.lines(), [{ at: AT, kind: 'search', id: 'killed' }]); assert.ok(stored(f.db, 'justup_searches', 'killed'));
    if (next === 'maintenance') { const journal = openDeletionJournal({ db: f.db, path: files.journalPath, now: () => AT }); dieAfterEntry(files, 'search', 'killed'); journal.maintain(); assert.deepEqual(files.lines().at(-1), { kept: 'killed' }); }
    await f.intent.route(f.call(owner, 'DELETE', '/searches/deleted'));
    assert.deepEqual(files.lines().slice(-3), [{ at: AT, kind: 'search', id: 'killed' }, { kept: 'killed' }, { at: AT, kind: 'search', id: 'deleted' }]);
    await f.close();
    const again = await start(t, files); assert.ok(stored(again.db, 'justup_searches', 'killed')); assert.ok(!stored(again.db, 'justup_searches', 'deleted'));
    await again.close();
  }
});

test('a deletion that rolls back does not hide the undone deletion of another process killed before the `kept` line', async t => {
  const files = storage(t), f = await start(t, files), owner = (await f.register('reader')).account.id;
  for (const id of ['back', 'killed', 'deleted']) addSearch(f, id, owner);
  const journal = openDeletionJournal({ db: f.db, path: files.journalPath, now: () => AT });
  assert.throws(() => f.app.store.transaction(() => { journal.record('search', 'back'); throw new Error('rolled back'); }), /rolled back/);
  // Still in the same turn, so the entry is not settled yet.
  dieAfterEntry(files, 'search', 'killed'); await nextTurn();
  assert.ok(files.lines().some(line => line.kept === 'killed')); assert.ok(files.lines().some(line => line.kept === 'back'));
  f.app.store.transaction(() => { journal.record('search', 'deleted'); f.db.prepare("DELETE FROM justup_searches WHERE id='deleted'").run(); });
  await nextTurn(); await f.close();
  const again = await start(t, files);
  assert.deepEqual(['back', 'killed', 'deleted'].map(id => stored(again.db, 'justup_searches', id)), [true, true, false]);
});

test('a deletion whose record an old copy of the database brings back is not marked as kept', async t => {
  const files = storage(t), f = await start(t, files), owner = (await f.register('reader')).account.id;
  addSearch(f, 'deleted', owner); addSearch(f, 'other', owner);
  let at = AT; const journal = openDeletionJournal({ db: f.db, path: files.journalPath, now: () => at });
  at += 3_600_000; journal.maintain();
  f.app.store.transaction(() => { journal.record('search', 'deleted'); f.db.prepare("DELETE FROM justup_searches WHERE id='deleted'").run(); });
  await nextTurn(); const lines = files.lines();
  // What an old copy looks like under a running process: the record is back, and the note is from before the deletion.
  addSearch(f, 'deleted', owner); f.db.prepare('UPDATE justup_deletion_journal SET seen_at=?,last_at=NULL,last_id=NULL').run(AT);
  journal.maintain(); assert.equal(journal.state().ok, false);
  assert.throws(() => openDeletionJournal({ db: f.db, path: files.journalPath, now: () => at }), /--prepare-restored-db/u);
  assert.throws(() => f.app.store.transaction(() => journal.record('search', 'other')), { code: 'deletion_unavailable' });
  assert.deepEqual(files.lines(), lines);
});

test('a deletion that rolls back is marked as kept and never repeated', async t => {
  const files = storage(t), f = await start(t, files), owner = await f.register('reader'), backup = f.backup('restored.sqlite'), original = f.companies.deleteAccountData;
  f.companies.deleteAccountData = () => { throw new Error('synthetic rollback'); };
  await assert.rejects(f.app.auth.deleteAccount(owner.token), /synthetic rollback/);
  await nextTurn();
  assert.deepEqual(files.lines(), [{ at: AT, kind: 'account', id: owner.account.id }, { kept: owner.account.id }]);
  assert.equal((await prepareRestoredDatabase({ plusOpenedAt: FREE_WEEK_CONFIG.plusOpenedAt, dbPath: backup, journalPath: files.journalPath })).deletionsRepeated, 0);
  f.companies.deleteAccountData = original;
  assert.deepEqual(await f.app.auth.deleteAccount(owner.token), { deleted: true });
});

test('startup keeps the record of a deletion that crashed before its commit, and refuses an unprepared older database', async t => {
  const files = storage(t), first = await start(t, files), one = (await first.register('one')).account.id, two = (await first.register('two')).account.id;
  await first.close();
  const entry = id => `${JSON.stringify({ at: AT, kind: 'account', id })}\n`;
  // The crash left a complete entry and the beginning of another line.
  appendFileSync(files.journalPath, `${entry(one)}{"at":17`);
  const second = await start(t, files);
  assert.deepEqual(files.lines(), [JSON.parse(entry(one)), { kept: one }]); assert.equal(stored(second.db, 'auth_accounts', one), true);
  await second.close();
  // Two deletions the database does not know: it is an older copy.
  appendFileSync(files.journalPath, entry(two) + entry('later-account'));
  await assert.rejects(start(t, files), /--prepare-restored-db/);
  assert.equal(files.lines().length, 4);
});

const accountEntry = (id, at = AT) => `${JSON.stringify({ at, kind: 'account', id })}\n`;

test('an unprepared backup with one later deletion is refused, and preparing it still repeats the deletion', async t => {
  const files = storage(t); let clock = AT; const now = () => clock;
  const f = await start(t, files, { now }), owner = await f.register('leaving'), backup = f.backup('backup.sqlite');
  clock += 3_600_000;
  assert.deepEqual(await f.app.auth.deleteAccount(owner.token), { deleted: true }); await f.close();
  // The operator puts the backup in place without preparing it.
  const original = join(files.dir, 'original.sqlite'); fs.copyFileSync(backup, original);
  for (const suffix of ['', '-wal', '-shm']) rmSync(files.dbPath + suffix, { force: true });
  fs.copyFileSync(backup, files.dbPath);
  await assert.rejects(start(t, files, { now }), /--prepare-restored-db/);
  assert.deepEqual(files.lines(), [JSON.parse(accountEntry(owner.account.id, clock))]);
  assert.equal((await prepareRestoredDatabase({ plusOpenedAt: FREE_WEEK_CONFIG.plusOpenedAt, dbPath: original, journalPath: files.journalPath, now })).deletionsRepeated, 1);
});

test('startup refuses the journal of another database and a missing one', async t => {
  const files = storage(t), other = storage(t), f = await start(t, files), g = await start(t, other);
  await f.close(); await g.close();
  fs.copyFileSync(other.journalPath, files.journalPath); await assert.rejects(start(t, files), /belongs to another database/);
  rmSync(files.journalPath); await assert.rejects(start(t, files), /is missing/);
  assert.equal(existsSync(files.journalPath), false);
});

test('entry times never run backwards and a clock that had jumped forward is reported once', async t => {
  const files = storage(t), events = []; let clock = AT + 3_600_000;
  const store = openStore(files.dbPath); t.after(() => store.close());
  const journal = openDeletionJournal({ db: store.db, path: files.journalPath, now: () => clock, report: event => events.push(event) });
  clock = AT; journal.maintain(); journal.maintain();
  store.transaction(() => journal.record('search', 'later'));
  assert.deepEqual(files.lines(), [{ at: AT + 3_600_000, kind: 'search', id: 'later' }]);
  assert.deepEqual(events, [{ event: 'deletion_journal_clock_behind', aheadMs: 3_600_000 }]);
});

test('another process holding the write lock does not make the journal unusable', async t => {
  const files = storage(t), events = [], report = event => events.push(event), store = openStore(files.dbPath); t.after(() => store.close());
  const runner = new DatabaseSync(files.dbPath); t.after(() => runner.close());
  const journal = openDeletionJournal({ db: store.db, path: files.journalPath, now: () => AT, report });
  // The other steps only read, so the journal is the one step that meets the lock.
  const maintenance = createMaintenance({ db: store.db, journal, report, now: () => AT, services: [], auth: { cleanup() { store.db.prepare('SELECT count(*) FROM sqlite_schema').get(); } } });
  assert.equal(maintenance.run(), 60_000);
  runner.exec('BEGIN IMMEDIATE'); assert.equal(maintenance.run(), 5_000, 'tried again soon');
  assert.equal(journal.state().ok, true); assert.equal(maintenance.state().ok, true); assert.equal(maintenance.accountsClean(), true);
  runner.exec('ROLLBACK'); assert.equal(maintenance.run(), 60_000);
  rmSync(files.journalPath); maintenance.run(); assert.equal(journal.state().ok, false, 'a missing journal is still shown'); assert.deepEqual(events.map(event => event.event), ['deletion_journal_failed']);
});

// Every journal line whose text matches is cut in half, as on a full disk.
function fillDisk(pattern) {
  const write = fs.writeFileSync;
  fs.writeFileSync = (target, data, ...rest) => {
    if (typeof target !== 'number' || !pattern.test(String(data))) return write(target, data, ...rest);
    write(target, String(data).slice(0, String(data).length >> 1)); throw Object.assign(new Error('synthetic full disk'), { code: 'ENOSPC' });
  };
  syncBuiltinESMExports();
  return () => { fs.writeFileSync = write; syncBuiltinESMExports(); };
}

test('a full disk refuses the deletion, keeps the record and leaves no partial entry behind', async t => {
  const files = storage(t), f = await start(t, files), owner = await f.register('reader'), id = owner.account.id, backup = f.backup('restored.sqlite');
  const free = fillDisk(/"at"|"kept"/); t.after(free);
  await assert.rejects(f.app.auth.deleteAccount(owner.token), { code: 'deletion_unavailable', status: 503 });
  await nextTurn(); assert.equal(stored(f.db, 'auth_accounts', id), true); assert.ok(f.app.auth.session(owner.token));
  assert.equal(readFileSync(files.journalPath, 'utf8').endsWith('\n'), false);
  free();
  assert.equal((await prepareRestoredDatabase({ plusOpenedAt: FREE_WEEK_CONFIG.plusOpenedAt, dbPath: backup, journalPath: files.journalPath, now: () => AT })).deletionsRepeated, 0);
  assert.deepEqual(await f.app.auth.deleteAccount(owner.token), { deleted: true });
  assert.deepEqual(files.lines().filter(line => line.kind), [JSON.parse(accountEntry(id))]);
});

test('a failed kept line is written again before the next deletion', async t => {
  const files = storage(t), f = await start(t, files), one = await f.register('one'), two = await f.register('two'), original = f.companies.deleteAccountData;
  const free = fillDisk(/"kept"/); t.after(free);
  f.companies.deleteAccountData = () => { throw new Error('synthetic rollback'); };
  await assert.rejects(f.app.auth.deleteAccount(one.token), /synthetic rollback/); await nextTurn();
  f.companies.deleteAccountData = original;
  // Without the kept line a restore would delete the first account, so nothing else is recorded.
  await assert.rejects(f.app.auth.deleteAccount(two.token), { code: 'deletion_unavailable' });
  free();
  assert.deepEqual(await f.app.auth.deleteAccount(two.token), { deleted: true });
  assert.deepEqual(files.lines(), [JSON.parse(accountEntry(one.account.id)), { kept: one.account.id }, JSON.parse(accountEntry(two.account.id))]);
});

test('discarding the text that replaced a used draft leaves the used one in a backup', async t => {
  const files = storage(t), f = await start(t, files), owner = (await f.register('reader')).account.id;
  f.db.prepare('INSERT INTO justup_recovered_drafts VALUES(?,?,?,?)').run('used', owner, 'Kept text', AT);
  f.db.prepare('INSERT INTO justup_workspaces(owner_id,state_json,updated_at,revision) VALUES(?,?,?,0)').run(owner, JSON.stringify({ activeSearchId: null, drafts: { new: 'Swapped out' } }), AT);
  const backup = f.backup('restored.sqlite'), action = (id, expectedRevision, name) => f.visitor.route(f.call(owner, 'POST', `/workspace/recovered-drafts/${id}`, { expectedRevision, action: name }));
  const { body } = await action('used', 0, 'use'); assert.equal(body.state.drafts.new, 'Kept text');
  await action(body.recoveredDrafts[0].id, 1, 'discard'); await f.close();
  assert.equal((await prepareRestoredDatabase({ plusOpenedAt: FREE_WEEK_CONFIG.plusOpenedAt, dbPath: backup, journalPath: files.journalPath, now: () => AT })).deletionsRepeated, 0);
  const db = new DatabaseSync(backup, { readOnly: true }); t.after(() => db.close());
  assert.equal(db.prepare('SELECT text FROM justup_recovered_drafts WHERE id=?').get('used').text, 'Kept text');
});

test('an old or shortened journal is refused by preparation and startup while the missing deletion can matter', async t => {
  const files = storage(t); let clock = AT; const now = () => clock;
  const f = await start(t, files, { now }), one = await f.register('one'), two = await f.register('two'), stale = join(files.dir, 'stale.jsonl');
  await f.app.auth.deleteAccount(one.token); fs.copyFileSync(files.journalPath, stale);
  await f.app.auth.deleteAccount(two.token);
  const backup = f.backup('restored.sqlite'); await f.close();
  await assert.rejects(prepareRestoredDatabase({ plusOpenedAt: FREE_WEEK_CONFIG.plusOpenedAt, dbPath: backup, journalPath: stale, now }), /lacks deletions/);
  assert.equal((await prepareRestoredDatabase({ plusOpenedAt: FREE_WEEK_CONFIG.plusOpenedAt, dbPath: backup, journalPath: files.journalPath, now })).deletionsRepeated, 0);
  fs.copyFileSync(stale, files.journalPath); await assert.rejects(start(t, files, { now }), /lacks deletions/);
});

test('an append does not read the journal again unless the file changed', t => {
  const files = storage(t), store = openStore(files.dbPath); t.after(() => store.close());
  const journal = openDeletionJournal({ db: store.db, path: files.journalPath, now: () => AT }), read = fs.readFileSync; let reads = 0;
  store.transaction(() => journal.record('search', 'first'));
  fs.readFileSync = (...args) => { reads++; return read(...args); }; syncBuiltinESMExports();
  t.after(() => { fs.readFileSync = read; syncBuiltinESMExports(); });
  store.transaction(() => journal.record('search', 'second')); assert.equal(reads, 0);
  appendFileSync(files.journalPath, '{"at":');
  // Once to look for a deletion that another process left undone, and once to cut the torn line off.
  store.transaction(() => journal.record('search', 'third')); assert.equal(reads, 2);
  fs.readFileSync = read; syncBuiltinESMExports();
  assert.deepEqual(files.lines().map(line => line.id), ['first', 'second', 'third']);
});

test('only an explicit command replaces a lost or damaged journal, and earlier backups stay refused', async t => {
  const files = storage(t), f = await start(t, files), backup = f.backup('restored.sqlite'); await f.close();
  const renew = () => { const store = openStore(files.dbPath); try { startNewDeletionJournal({ db: store.db, path: files.journalPath, now: () => AT }); } finally { store.close(); } };
  assert.throws(renew, /intact/);
  const fresh = openStore(join(files.dir, 'other.sqlite'), { state: 'new' }), broken = join(files.dir, 'broken.jsonl'); writeFileSync(broken, 'x\n');
  try { assert.deepEqual(startNewDeletionJournal({ db: fresh.db, path: broken, now: () => AT }), { deletionsKept: 0, unreadableLines: 1 }, 'Also for a database that has no note yet'); } finally { fresh.close(); }
  for (const name of fs.readdirSync(files.dir)) if (name.startsWith('broken')) rmSync(join(files.dir, name));
  appendFileSync(files.journalPath, 'not a journal line\n'); await assert.rejects(start(t, files), /damaged/);
  renew(); await (await start(t, files)).close();
  assert.equal(fs.readdirSync(files.dir).filter(name => name.endsWith('.old')).length, 1);
  rmSync(files.journalPath); await assert.rejects(start(t, files), /missing/);
  renew(); await (await start(t, files)).close();
  await assert.rejects(prepareRestoredDatabase({ plusOpenedAt: FREE_WEEK_CONFIG.plusOpenedAt, dbPath: backup, journalPath: files.journalPath, now: () => AT }), /does not cover this backup/);
});

test('a damaged journal hands its readable deletions to the new one with their dates, and is gone after three days', t => {
  const files = storage(t); let clock = AT; const now = () => clock, events = [];
  const store = openStore(files.dbPath); t.after(() => store.close());
  ensureOwner(store.db, 'owner');
  store.db.exec("INSERT INTO justup_searches(id,owner_id,created_at,updated_at) VALUES('stays','owner',1,1)");
  const open = () => openDeletionJournal({ db: store.db, path: files.journalPath, now, report: event => events.push(event) }), journal = open(), DAY = 86_400_000;
  store.transaction(() => journal.record('search', 'first')); clock += DAY;
  store.transaction(() => journal.record('search', 'stays')); journal.settle();
  store.transaction(() => journal.record('account', 'second')); journal.maintain();
  // The line that says the deletion was rolled back is lost, but the database saw the journal since and still has the record.
  writeFileSync(files.journalPath, readFileSync(files.journalPath, 'utf8').replace(/^\{"journal.*$/mu, 'x').replace(/^\{"kept.*$/mu, '{"kept'));
  const earlier = `${files.journalPath}.${clock}.0.old`; writeFileSync(earlier, 'x');
  clock += DAY; journal.maintain();
  assert.deepEqual([journal.state(), existsSync(earlier)], [{ ok: false }, false], 'The state of the journal keeps no file that was set aside');
  assert.deepEqual(events[0], { event: 'deletion_kept', kind: 'search' });
  assert.deepEqual(startNewDeletionJournal({ db: store.db, path: files.journalPath, now }), { deletionsKept: 2, unreadableLines: 2 });
  assert.deepEqual(files.lines(), [{ at: AT, kind: 'search', id: 'first' }, { at: AT + DAY, kind: 'account', id: 'second' }]);
  const aside = `${files.journalPath}.${clock}.2.old`, renewed = open();
  writeFileSync(`${files.journalPath}.cut-off.tmp`, 'left by a write that was cut off');
  clock += UNREADABLE_ASIDE_MS - 1; renewed.maintain();
  assert.deepEqual(renewed.state(), { ok: true, setAsideUntil: new Date(AT + 5 * DAY).toISOString(), unreadableLines: 2 });
  assert.deepEqual([existsSync(aside), existsSync(`${files.journalPath}.cut-off.tmp`)], [true, false]);
  clock += 1; renewed.maintain();
  assert.deepEqual([renewed.state(), existsSync(aside)], [{ ok: true }, false]);
  clock = AT + DELETION_RETENTION_MS; renewed.maintain();
  assert.deepEqual(files.lines().map(line => line.id), ['second'], 'Seven days count from the deletion');
});

test('a takeover that a power cut ends at any step loses no deletion when it runs again', t => {
  const names = ['openSync', 'writeFileSync', 'fsyncSync', 'renameSync', 'rmSync'], real = Object.fromEntries(names.map(name => [name, fs[name]]));
  const restore = () => { Object.assign(fs, real); syncBuiltinESMExports(); };
  t.after(restore);
  let steps = 0;
  for (let cut = 0; cut <= steps; cut++) {
    const files = storage(t), store = openStore(files.dbPath), run = () => startNewDeletionJournal({ db: store.db, path: files.journalPath, now: () => AT + cut });
    try {
      const journal = openDeletionJournal({ db: store.db, path: files.journalPath, now: () => AT });
      for (const id of ['first', 'second']) store.transaction(() => journal.record('search', id));
      const damaged = `${readFileSync(files.journalPath, 'utf8').replace(/^.*\n/u, 'x\n')}torn`; writeFileSync(files.journalPath, damaged);
      let left = cut || Infinity, count = 0;
      // From the cut on nothing reaches the disk, not even the clean-up. A write that is cut off leaves a part.
      const step = () => { count++; if (--left <= 0) throw Object.assign(new Error('power cut'), { code: 'EIO' }); };
      for (const name of names) fs[name] = (...args) => {
        try { step(); } catch (error) { if (name === 'writeFileSync' && left === 0) real[name](args[0], args[1].slice(0, args[1].length >> 1)); throw error; }
        return real[name](...args);
      };
      syncBuiltinESMExports();
      const exec = store.db.exec.bind(store.db); store.db.exec = sql => { if (sql === 'COMMIT') step(); return exec(sql); };
      try { if (cut) assert.throws(run, /power cut|EIO/); else { run(); steps = count; } } finally { restore(); delete store.db.exec; }
      assert.ok(existsSync(files.journalPath), `The journal keeps its name after step ${cut}`);
      if (cut) assert.deepEqual(run(), { deletionsKept: 2, unreadableLines: 2 }, `After step ${cut}`);
      assert.ok(fs.readdirSync(files.dir).some(name => name.endsWith('.2.old') && readFileSync(join(files.dir, name), 'utf8') === damaged), `The damaged file is kept after step ${cut}`);
      assert.deepEqual(files.lines().map(line => line.id), ['first', 'second']);
      const renewed = openDeletionJournal({ db: store.db, path: files.journalPath, now: () => AT + cut }); renewed.maintain(); assert.equal(renewed.state().ok, true);
    } finally { restore(); store.close(); }
  }
  assert.ok(steps > 10);
});

test('a journal that may not be read is an error, and one with a second name is taken over whole', { skip: process.getuid?.() === 0 ? 'root reads every file' : false }, t => {
  const files = storage(t); let clock = AT; const now = () => clock;
  const store = openStore(files.dbPath); t.after(() => store.close());
  const journal = openDeletionJournal({ db: store.db, path: files.journalPath, now }), renew = () => startNewDeletionJournal({ db: store.db, path: files.journalPath, now });
  store.transaction(() => journal.record('search', 'first'));
  const before = readFileSync(files.journalPath), names = () => fs.readdirSync(files.dir).sort(), all = names(), other = join(files.dir, 'other');
  fs.chmodSync(files.journalPath, 0); assert.throws(renew, /cannot be read \(EACCES\), so nothing was changed/); fs.chmodSync(files.journalPath, 0o600);
  assert.deepEqual([names(), readFileSync(files.journalPath)], [all, before]);
  fs.renameSync(files.journalPath, other); fs.symlinkSync(other, files.journalPath);
  assert.throws(renew, /cannot be read/); assert.ok(fs.lstatSync(files.journalPath).isSymbolicLink());
  rmSync(files.journalPath); mkdirSync(files.journalPath); assert.throws(renew, /cannot be read/); fs.rmdirSync(files.journalPath);
  // A restore that was cut off leaves the journal under two names.
  fs.renameSync(other, files.journalPath); fs.linkSync(files.journalPath, other);
  assert.deepEqual(renew(), { deletionsKept: 1, unreadableLines: 0 });
  assert.deepEqual(files.lines().map(line => line.id), ['first']); assert.deepEqual(readFileSync(other), before);
  const renewed = openDeletionJournal({ db: store.db, path: files.journalPath, now });
  clock += SET_ASIDE_MS - 1; renewed.maintain(); assert.equal(renewed.state().unreadableLines, 0);
  clock += 1; renewed.maintain(); assert.deepEqual(renewed.state(), { ok: true });
});

test('a backup put in place without its journal is prepared with what a damaged one still says', async t => {
  const files = storage(t); let clock = AT; const now = () => clock;
  const f = await start(t, files, { now }), leaving = await f.register('leaving'), backup = f.backup('restored.sqlite');
  clock += 3_600_000; await f.app.auth.deleteAccount(leaving.token); await f.close();
  appendFileSync(files.journalPath, 'not a journal line\n');
  for (const suffix of ['', '-wal', '-shm']) rmSync(files.dbPath + suffix, { force: true });
  fs.copyFileSync(backup, files.dbPath);
  const store = openStore(files.dbPath);
  try { assert.equal(startNewDeletionJournal({ db: store.db, path: files.journalPath, now }).deletionsKept, 1); } finally { store.close(); }
  await assert.rejects(start(t, files, { now }), /Prepare it with --prepare-restored-db/);
  fs.copyFileSync(files.dbPath, backup);
  assert.equal((await prepareRestoredDatabase({ plusOpenedAt: FREE_WEEK_CONFIG.plusOpenedAt, dbPath: backup, journalPath: files.journalPath, now })).deletionsRepeated, 1);
});

test('a proven deletion is written once with operator attribution, can be withdrawn and recorded again, and refuses invalid withdrawals', async t => {
  const files = storage(t); let clock = AT; const now = () => clock;
  const f = await start(t, files, { now }), ids = [(await f.register('one')).account.id, (await f.register('two')).account.id], leaving = await f.register('leaving'), backup = join(files.dir, 'restored.sqlite');
  clock += 3_600_000; await f.app.auth.deleteAccount(leaving.token); await f.close();
  const db = connectDatabase(files.dbPath);
  // The last entry was cut off while it was written.
  appendFileSync(files.journalPath, '{"at":');
  const record = id => recordProvenDeletion({ db, path: files.journalPath, id, now });
  const withdraw = id => withdrawProvenDeletion({ db, path: files.journalPath, id });
  for (const id of ['unknown', leaving.account.id, '']) assert.throws(() => record(id), { code: 'unknown_account' });
  assert.throws(() => withdraw(ids[0]), { code: 'not_recorded' });
  assert.throws(() => withdraw(leaving.account.id), { code: 'recorded_by_justup' });
  assert.deepEqual(record(ids[0]), { deletionsToRepeat: 1 });
  assert.equal(files.lines().at(-1).by, 'operator');
  assert.throws(() => record(ids[0]), { code: 'already_recorded' });
  assert.deepEqual(withdraw(ids[0]), { deletionsToRepeat: 0 });
  assert.throws(() => withdraw(ids[0]), { code: 'not_recorded' });
  // Recorded again after withdrawal: `kept` closes only earlier lines.
  assert.deepEqual(record(ids[0]), { deletionsToRepeat: 1 });
  assert.deepEqual(record(ids[1]), { deletionsToRepeat: 2 }); db.close();
  assert.ok(readFileSync(files.journalPath, 'utf8').endsWith('}\n'));
  fs.copyFileSync(files.dbPath, backup);
  assert.equal((await prepareRestoredDatabase({ plusOpenedAt: FREE_WEEK_CONFIG.plusOpenedAt, dbPath: backup, journalPath: files.journalPath, now })).deletionsRepeated, 2);
  const prepared = new DatabaseSync(backup, { readOnly: true }); t.after(() => prepared.close());
  assert.deepEqual(prepared.prepare('SELECT id FROM auth_accounts').all(), []);
  // Once the deletion has been repeated, the account is gone and cannot be withdrawn.
  assert.throws(() => withdrawProvenDeletion({ db: prepared, path: files.journalPath, id: ids[0] }), { code: 'unknown_account' });
});

test('operator attribution survives --new-deletion-journal and maintain', async t => {
  const files = storage(t); let clock = AT; const now = () => clock;
  const f = await start(t, files, { now }), one = (await f.register('one')).account.id, two = (await f.register('two')).account.id;
  await f.close();
  const db = connectDatabase(files.dbPath);
  recordProvenDeletion({ db, path: files.journalPath, id: one, now });
  // A damaged line triggers --new-deletion-journal, which must preserve `by: "operator"`.
  appendFileSync(files.journalPath, 'broken\n');
  assert.equal(startNewDeletionJournal({ db, path: files.journalPath, now }).deletionsKept, 1);
  assert.equal(files.lines()[0].by, 'operator');
  // Put an expired entry before it so maintain() rewrites the journal through place().
  const head = readFileSync(files.journalPath, 'utf8').split('\n')[0];
  const lines = [head, JSON.stringify({ at: AT - DELETION_RETENTION_MS - 1, kind: 'search', id: 'expired' }), JSON.stringify({ at: AT + 10_000, kind: 'account', id: two, by: 'operator' }), JSON.stringify({ at: AT + 10_001, kind: 'company', id: 'co-1', postings: ['job-1', 'job-2'] })];
  writeFileSync(files.journalPath, `${lines.join('\n')}\n`);
  db.prepare('DELETE FROM auth_accounts WHERE id=?').run(two);
  db.prepare("INSERT INTO justup_removals VALUES('company','co-1',?)").run(AT + 10_001);
  db.prepare('UPDATE justup_deletion_journal SET seen_at=?, last_at=?, last_id=? WHERE id=1').run(AT + 10_001, AT + 10_001, 'co-1');
  const journal = openDeletionJournal({ db, path: files.journalPath, now: () => AT + 10_001 });
  journal.maintain();
  db.close();
  assert.deepEqual(files.lines(), [{ at: AT + 10_000, kind: 'account', id: two, by: 'operator' }, { at: AT + 10_001, kind: 'company', id: 'co-1', postings: ['job-1', 'job-2'] }]);
});

test('takeOverDeletions replays attempts in name order, counts unreadable lines, refuses live databases, and is idempotent', async t => {
  const files = storage(t); let clock = AT; const now = () => clock;
  const f = await start(t, files, { now });
  const ids = Object.fromEntries(await Promise.all(['keep', 'withdraw', 'readd', 'justup', 'present'].map(async name => [name, (await f.register(name)).account.id])));
  const copy = f.backup('placed.sqlite');
  await f.close();
  // Live database is refused.
  const liveDb = connectDatabase(files.dbPath);
  const begun1 = join(files.dir, 'begun-20260101T000000Z.jsonl');
  const begun2 = join(files.dir, 'begun-20260101T000100Z.jsonl');
  const begun3 = join(files.dir, 'begun-20260101T000200Z.jsonl');
  writeFileSync(begun1, `${JSON.stringify({ journal: 'j1', since: AT })}\n`);
  assert.throws(() => takeOverDeletions({ db: liveDb, path: files.journalPath, from: [begun1] }), { code: 'database_is_live' });
  liveDb.close();

  // Placed set (not live, application_id = 0) with a new journal.
  const setDb = new DatabaseSync(copy); setDb.exec('PRAGMA application_id=0'); setDb.close();
  const db = connectDatabase(copy, { state: 'any' });
  const setJournal = join(files.dir, 'set-journal.jsonl');
  startNewDeletionJournal({ db, path: setJournal, now });
  recordProvenDeletion({ db, path: setJournal, id: ids.present, now });

  // Attempt 1: records keep, withdraw, readd (operator), and justup (no `by`), plus a middle unreadable line and a cut-off last line.
  writeFileSync(begun1, [
    JSON.stringify({ journal: 'j1', since: AT }),
    JSON.stringify({ at: AT + 1, kind: 'account', id: ids.keep, by: 'operator' }),
    JSON.stringify({ at: AT + 2, kind: 'account', id: ids.withdraw, by: 'operator' }),
    'not-json-in-middle',
    JSON.stringify({ at: AT + 3, kind: 'account', id: ids.readd, by: 'operator' }),
    JSON.stringify({ at: AT + 4, kind: 'account', id: ids.justup }),
    JSON.stringify({ at: AT + 5, kind: 'account', id: ids.present, by: 'operator' }),
    '{"at":6,"kind":"account","id":"cut',
  ].join('\n'));
  // Attempt 2: took over withdraw & readd, withdrew both, withdrew present too, and re-added readd.
  writeFileSync(begun2, [
    JSON.stringify({ journal: 'j2', since: AT + 10 }),
    JSON.stringify({ at: AT + 2, kind: 'account', id: ids.withdraw, by: 'operator' }),
    JSON.stringify({ kept: ids.withdraw }),
    JSON.stringify({ kept: ids.readd }),
    JSON.stringify({ kept: ids.present }),
    JSON.stringify({ at: AT + 20, kind: 'account', id: ids.readd, by: 'operator' }),
  ].join('\n') + '\n');
  // Attempt 3: duplicates keep (stays once) and has another unreadable line.
  writeFileSync(begun3, [
    JSON.stringify({ journal: 'j3', since: AT + 30 }),
    JSON.stringify({ at: AT + 1, kind: 'account', id: ids.keep, by: 'operator' }),
    '{"bad":true}',
  ].join('\n') + '\n');

  // Deliberately pass out of order to verify name sorting.
  const first = takeOverDeletions({ db, path: setJournal, from: [begun3, begun1, begun2] });
  assert.deepEqual(first, {
    added: 3,
    deletionsToRepeat: 4,
    unreadableLines: { 'begun-20260101T000000Z.jsonl': 2, 'begun-20260101T000200Z.jsonl': 1 },
  });
  // Present journal's own entry was untouched by `kept` in begun2; withdraw stayed withdrawn; readd has attempt 2's timestamp; justup kept no `by`.
  const resultLines = readFileSync(setJournal, 'utf8').trimEnd().split('\n').slice(1).map(line => JSON.parse(line));
  assert.deepEqual(resultLines.map(({ kind, id, by }) => ({ kind, id, ...(by ? { by } : {}) })), [
    { kind: 'account', id: ids.present, by: 'operator' },
    { kind: 'account', id: ids.keep, by: 'operator' },
    { kind: 'account', id: ids.justup },
    { kind: 'account', id: ids.readd, by: 'operator' },
  ]);
  assert.equal(resultLines.find(line => line.id === ids.readd).at, AT + 20);
  // Justup line still cannot be withdrawn; taken-over operator line can.
  assert.throws(() => withdrawProvenDeletion({ db, path: setJournal, id: ids.justup }), { code: 'recorded_by_justup' });
  // A second call adds nothing.
  const second = takeOverDeletions({ db, path: setJournal, from: [begun1, begun2, begun3] });
  assert.deepEqual(second, {
    added: 0,
    deletionsToRepeat: 4,
    unreadableLines: { 'begun-20260101T000000Z.jsonl': 2, 'begun-20260101T000200Z.jsonl': 1 },
  });
  db.close();
});

test('a proven deletion that was not repeated yet keeps the database closed, also right after the last opening', async t => {
  const files = storage(t), f = await start(t, files), id = (await f.register('one')).account.id; await f.close();
  const db = connectDatabase(files.dbPath); t.after(() => db.close());
  recordProvenDeletion({ db, path: files.journalPath, id, now: () => AT });
  assert.throws(() => openDeletionJournal({ db, path: files.journalPath, now: () => AT }), /Prepare it with/u);
  assert.equal(files.lines().at(-1).id, id);
});

test('entries expire with the backups they protect, and a backup the journal does not cover is refused', async t => {
  const files = storage(t); let clock = AT;
  const store = openStore(files.dbPath); t.after(() => store.close());
  const journal = openDeletionJournal({ db: store.db, path: files.journalPath, now: () => clock }), old = join(files.dir, 'old.sqlite'), recent = join(files.dir, 'recent.sqlite');
  store.db.prepare('VACUUM INTO ?').run(old);
  store.transaction(() => journal.record('search', 'first'));
  clock += DELETION_RETENTION_MS - 1; journal.maintain(); assert.deepEqual(files.lines().map(line => line.id), ['first']);
  store.transaction(() => journal.record('search', 'second'));
  clock += 1; journal.maintain(); assert.deepEqual(files.lines().map(line => line.id), ['second']);
  clock += 1; journal.maintain();
  store.db.prepare('VACUUM INTO ?').run(recent);
  const prepare = (dbPath, journalPath = files.journalPath) => prepareRestoredDatabase({ plusOpenedAt: FREE_WEEK_CONFIG.plusOpenedAt, dbPath, journalPath, now: () => clock });
  clock += DELETION_RETENTION_MS - 1; journal.maintain(); assert.deepEqual(files.lines(), []);
  await assert.rejects(prepare(old), /does not cover this backup/);
  assert.equal((await prepare(recent)).deletionsRepeated, 0);
  await assert.rejects(prepare(recent, join(files.dir, 'missing.jsonl')), { code: 'ENOENT' });
  // A journal started afresh knows nothing of the deletions before it.
  rmSync(files.journalPath); startNewDeletionJournal({ db: store.db, path: files.journalPath, now: () => clock });
  await assert.rejects(prepare(recent), /does not cover this backup/);
  appendFileSync(files.journalPath, '{"unknown":true}\n');
  await assert.rejects(prepare(recent), /damaged/);
});

test('an unusable journal refuses deletions, is reported and leaves everything else working', async t => {
  const files = storage(t), events = [], f = await start(t, files, { report: event => events.push(event) }), owner = await f.register('reader');
  await new Promise(done => f.app.server.listen(0, '127.0.0.1', done));
  const health = async () => (await (await fetch(`http://127.0.0.1:${f.app.server.address().port}/api/v1/health`)).json()).deletionJournal;
  assert.deepEqual(await health(), { ok: true });
  rmSync(files.journalPath); mkdirSync(files.journalPath);
  await assert.rejects(f.app.auth.deleteAccount(owner.token), { code: 'deletion_unavailable', status: 503 });
  assert.ok(f.app.auth.session(owner.token)); assert.equal(f.visitor.capabilities().visitorSearch, true);
  assert.ok(f.app.auth.signIn({ email: 'reader@example.test' }).token);
  await assert.rejects(f.app.auth.deleteAccount(owner.token), { code: 'deletion_unavailable' });
  assert.deepEqual(await health(), { ok: false }); assert.deepEqual(events.map(event => event.event), ['deletion_journal_failed']);
});

test('an in-memory application keeps no journal', async t => {
  const f = await start(t, { dbPath: ':memory:' }), owner = await f.register('reader');
  assert.deepEqual(await f.app.auth.deleteAccount(owner.token), { deleted: true });
  assert.equal(existsSync('deletion-journal.jsonl'), false);
});

// The names of the database files that hold `text`, deleted or not.
const holding = (files, text) => ['', '-wal'].filter(suffix => readFileSync(files.dbPath + suffix).includes(text)).map(suffix => suffix || 'database');
const timeoutOf = db => db.prepare('PRAGMA busy_timeout').get().timeout;

test('a minute after a deletion its text is in neither the database file nor the log', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const files = storage(t), f = await start(t, files), { account, token } = await f.register('synthetic-leaver');
  // A long text also fills pages of its own, which the deletion frees.
  for (const [id, text] of [['short', 'Synthetic private draft'], ['long', 'Synthetic private essay '.repeat(1000)]]) f.db.prepare('INSERT INTO justup_recovered_drafts VALUES(?,?,?,?)').run(id, account.id, text, AT);
  t.mock.timers.tick(60_000);
  for (const text of ['synthetic-leaver', 'Synthetic private draft', 'Synthetic private essay']) assert.deepEqual(holding(files, text), ['database'], text);
  await f.app.auth.deleteAccount(token);
  // Deletions that wait for billing are finished in the same maintenance; one that fails does not stop the cut.
  f.app.services.push({ terminatedAccounts() { throw new Error('synthetic failure'); } }, { terminatedAccounts: () => ['unknown-account'] });
  t.mock.timers.tick(60_000);
  for (const text of ['synthetic-leaver', 'Synthetic private draft', 'Synthetic private essay']) assert.deepEqual(holding(files, text), [], text);
});

test('a reader in the way delays the cut without a wait, and after an hour the operator is told', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let clock = AT; const files = storage(t), events = [], f = await start(t, files, { now: () => clock, report: event => events.push(event) }), { token } = await f.register('synthetic-leaver');
  const minutes = count => { for (let i = 0; i < count; i++) { clock += 60_000; t.mock.timers.tick(60_000); } };
  const other = new DatabaseSync(files.dbPath); t.after(() => other.close());
  other.exec('BEGIN'); other.prepare('SELECT count(*) FROM auth_accounts').get();
  await f.app.auth.deleteAccount(token);
  const began = performance.now(); minutes(1); assert.ok(performance.now() - began < 2500, 'half of the five seconds that a write waits');
  assert.equal(timeoutOf(f.db), 5000); assert.deepEqual(holding(files, 'synthetic-leaver').includes('-wal'), true);
  minutes(59); assert.deepEqual(events, []);
  minutes(30); assert.deepEqual(events, [{ event: 'database_log_not_cut', since: new Date(AT + 60_000).toISOString(), reason: 'busy' }]);
  other.exec('COMMIT'); minutes(2);
  assert.deepEqual(events.slice(1), [{ event: 'database_log_cut' }]); assert.deepEqual(holding(files, 'synthetic-leaver'), []);
  // An error, here an open transaction of the same connection, is named and leaves the timeout as it was too.
  f.db.exec('BEGIN IMMEDIATE'); assert.equal(f.app.store.truncateLog(), 'sqlite_6'); assert.equal(timeoutOf(f.db), 5000); f.db.exec('ROLLBACK');
});

// An account made by code over HTTP, and the browser that owns it.
async function reader(t, f) {
  const mailbox = createCodeMailbox({ db: f.db, now: () => AT }), jar = new Map(); let csrf;
  await new Promise(done => f.app.server.listen(0, '127.0.0.1', done));
  const call = async (method, path, body) => {
    const response = await fetch(`http://127.0.0.1:${f.app.server.address().port}/api/v1${path}`, { method, headers: { Origin: ORIGIN, 'Content-Type': 'application/json',
      Cookie: [...jar].map(([name, value]) => `${name}=${value}`).join('; '), ...(csrf ? { 'X-CSRF-Token': csrf } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    for (const cookie of response.headers.getSetCookie()) { const [name, ...value] = cookie.split(';')[0].split('='); jar.set(name, value.join('=')); }
    const reply = await response.json(); csrf = reply.csrfToken ?? csrf; return { status: response.status, body: reply };
  };
  await call('GET', '/session');
  const signedIn = await signInWithCode({ post: (path, body) => call('POST', path, body), mailbox, email: 'leaving@example.test', usageVersion: 'synthetic' });
  assert.equal(signedIn.status, 201); return { call, mailbox, id: signedIn.body.user.id };
}

test('a deletion confirmed by code is recorded and repeated on a restored backup, a refused one is not', async t => {
  const files = storage(t), f = await start(t, files, { signIn: true }), { call, mailbox, id } = await reader(t, f), backup = f.backup('restored.sqlite');
  assert.equal((await call('POST', '/account/deletion-code', {})).status, 202);
  const code = await mailbox.codeFor(), wrong = String((Number(code) + 1) % 100_000_000).padStart(8, '0');
  assert.equal((await call('DELETE', '/account', { code: wrong })).body.error.code, 'code_invalid'); assert.deepEqual(files.lines(), []);
  assert.equal((await call('DELETE', '/account', { code })).status, 200); await f.close();
  assert.deepEqual(files.lines(), [JSON.parse(accountEntry(id))]);
  assert.equal((await prepareRestoredDatabase({ plusOpenedAt: FREE_WEEK_CONFIG.plusOpenedAt, dbPath: backup, journalPath: files.journalPath, now: () => AT })).deletionsRepeated, 1);
  const db = new DatabaseSync(backup, { readOnly: true }); t.after(() => db.close());
  for (const table of ['auth_accounts', 'auth_sessions', 'auth_terms_acceptances', 'justup_sign_in_challenges']) assert.equal(db.prepare(`SELECT count(*) n FROM ${table}`).get().n, 0, table);
});

test('a deletion that a broken journal refuses leaves its code usable', async t => {
  const files = storage(t), f = await start(t, files, { signIn: true }), { call, mailbox, id } = await reader(t, f);
  assert.equal((await call('POST', '/account/deletion-code', {})).status, 202); const code = await mailbox.codeFor();
  const aside = `${files.journalPath}.aside`; fs.renameSync(files.journalPath, aside); mkdirSync(files.journalPath);
  for (let i = 0; i < 6; i++) { const refused = await call('DELETE', '/account', { code }); assert.equal(refused.status, 503); assert.equal(refused.body.error.code, 'deletion_unavailable'); }
  assert.equal(stored(f.db, 'auth_accounts', id), true); assert.equal((await call('GET', '/session')).body.authentication.pendingCode.purpose, 'delete_account');
  rmSync(files.journalPath, { recursive: true }); fs.renameSync(aside, files.journalPath);
  assert.equal((await call('DELETE', '/account', { code })).status, 200);
  assert.deepEqual(files.lines(), [JSON.parse(accountEntry(id))]);
});
test('preparing a restored backup removes company host asks older than an hour and deletion counts older than a day', async t => {
  const files = storage(t), f = await start(t, files);
  ensureOwner(f.db, 'owner');
  f.db.prepare("INSERT INTO justup_company_host_asks VALUES('owner','network','slow-site.example',?)").run(AT);
  f.db.prepare("INSERT INTO justup_company_request_deletions VALUES('owner',?)").run(AT);
  const backup = f.backup('restored.sqlite'); await f.close();
  await prepareRestoredDatabase({ plusOpenedAt: FREE_WEEK_CONFIG.plusOpenedAt, dbPath: backup, journalPath: files.journalPath, now: () => AT + 86_400_001 });
  const db = new DatabaseSync(backup, { readOnly: true }); t.after(() => db.close());
  for (const table of ['justup_company_host_asks', 'justup_company_request_deletions']) assert.equal(db.prepare(`SELECT count(*) n FROM ${table}`).get().n, 0, table);
});
test('preparing a restored backup removes finished task records past their 30 days', async t => {
  const files = storage(t), f = await start(t, files), insert = f.db.prepare(`INSERT INTO justup_tasks (id,owner_id,kind,request_key,payload_json,status,created_at,updated_at,lane)
    VALUES (?,'owner','search_intent',?,'{"query":"Private text"}',?,?,?,'open')`);
  ensureOwner(f.db, 'owner');
  insert.run('old-finished', 'old', 'succeeded', AT, AT); insert.run('old-waiting', 'waiting', 'pending', AT, AT);
  const backup = f.backup('restored.sqlite'); await f.close();
  await prepareRestoredDatabase({ plusOpenedAt: FREE_WEEK_CONFIG.plusOpenedAt, dbPath: backup, journalPath: files.journalPath, now: () => AT + 30 * 86_400_000 });
  const db = new DatabaseSync(backup, { readOnly: true }); t.after(() => db.close());
  assert.deepEqual(db.prepare('SELECT id FROM justup_tasks ORDER BY id').all().map(row => row.id), ['old-waiting']);
});
