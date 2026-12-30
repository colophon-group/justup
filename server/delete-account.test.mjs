// The operator's deletion over the composed API and a real SQLite file: it takes the reader's own path and
// prints no address. Run when changing account deletion or server/delete-account.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deletionJournalPath } from './database.mjs';
import { databaseFile } from './fixtures/database-file.mjs';
import { createConfiguredApplication } from './main.mjs';
import { deleteAccount, findAccount } from './delete-account.mjs';
import { FREE_WEEK_CONFIG } from './sign-in-test-helper.mjs';

const AT = Date.parse('2026-12-01T12:00:00Z'), ORIGIN = 'https://preview.example', COMMAND = fileURLToPath(new URL('./delete-account.mjs', import.meta.url));

async function start(t, { now = () => AT, sharedState = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'justup-delete-account-'));
  const stateDir = sharedState ? join(dir, 'state') : dir;
  const dbPath = join(stateDir, 'live.sqlite');
  let journalPath;
  if (sharedState) {
    mkdirSync(stateDir, { recursive: true });
    chmodSync(stateDir, 0o2770);
    const umask = process.umask(0o007); t.after(() => process.umask(umask));
    databaseFile(dbPath, { now, sharedState: true });
    journalPath = join(stateDir, 'journal/deletion-journal.jsonl');
  } else {
    databaseFile(dbPath, { now });
    journalPath = deletionJournalPath(dbPath);
  }
  const app = await createConfiguredApplication({ now, config: { ...FREE_WEEK_CONFIG, servicesEnabled: true, sharedState, dbPath, ...(sharedState && { deletionJournalPath: journalPath }), allowedOrigin: ORIGIN } });
  t.after(async () => { await app.close(); rmSync(dir, { recursive: true, force: true }); });
  const db = app.store.db, person = app.auth.signIn({ email: 'person@example.test' }), other = app.auth.signIn({ email: 'other@example.test' });
  const search = db.prepare('INSERT INTO justup_searches VALUES(?,?,0,NULL,?,NULL,?,?)');
  for (const [id, owner] of [['one', person], ['two', person], ['three', other]]) search.run(id, owner.account.id, JSON.stringify({ query: 'Private words', taskId: null }), AT, AT);
  db.prepare('INSERT INTO justup_intent_cache VALUES(?,?,?,?)').run('cache-key-1', '{"query":"Private words"}', AT, person.account.id);
  return { app, db, dbPath, journalPath, person, other };
}

test('the operator sees what an account holds, without its address or content', async t => {
  const f = await start(t), found = findAccount({ db: f.db, address: ' Person@Example.test\n' });
  assert.equal(found.accountId, f.person.account.id); assert.equal(found.createdAt, new Date(AT).toISOString()); assert.deepEqual(found.subscriptions, []); assert.equal(found.closing, false);
  assert.equal(found.rows.auth_accounts, 1); assert.equal(found.rows.auth_sessions, 1); assert.equal(found.rows.justup_searches, 2); assert.equal(found.rows.justup_intent_cache, 1);
  assert.doesNotMatch(JSON.stringify(found), /example\.test|Private/u);
  assert.equal(findAccount({ db: f.db, address: 'nobody@example.test' }), null);
  for (const address of ['', 'person', 'person@example.test other@example.test']) assert.throws(() => findAccount({ db: f.db, address }), { message: 'Standard input has to hold one email address.' });
});

test('the deletion removes everything of that account, is in the journal and leaves the others', async t => {
  const f = await start(t), accountId = f.person.account.id, remove = input => deleteAccount({ db: f.db, auth: f.app.auth, input });
  assert.deepEqual(await remove(`Person@example.test\r\n${accountId}\r\n`), { accountId, deletion: 'done' });
  assert.equal(findAccount({ db: f.db, address: 'person@example.test' }), null); assert.equal(f.app.auth.session(f.person.token), null);
  assert.equal(f.db.prepare('SELECT count(*) n FROM justup_intent_cache').get().n, 0);
  assert.equal(findAccount({ db: f.db, address: 'other@example.test' }).rows.justup_searches, 1);
  const journal = readFileSync(f.journalPath, 'utf8');
  assert.deepEqual(JSON.parse(journal.trimEnd().split('\n').at(-1)), { at: AT, kind: 'account', id: accountId }); assert.doesNotMatch(journal, /example\.test/u);
  assert.deepEqual(await remove(`person@example.test\n${accountId}`), { accountId, deletion: 'no_such_account' });
});

test('an address and an account ID that do not belong together delete nothing', async t => {
  const f = await start(t), remove = input => deleteAccount({ db: f.db, auth: f.app.auth, input }), unknown = '00000000-0000-4000-8000-000000000000';
  for (const pair of [['person@example.test', f.other.account.id], ['person@example.test', unknown], ['nobody@example.test', f.person.account.id]])
    await assert.rejects(remove(pair.join('\n')), { message: 'The address and the account ID do not belong together. Nothing was deleted.' });
  for (const input of ['', 'person@example.test', f.person.account.id, `${f.person.account.id}\nperson@example.test`, `person@example.test\n${f.person.account.id}\n${f.other.account.id}`])
    await assert.rejects(remove(input), /has to hold the address and, on the next line, the account ID/u);
  assert.equal(f.db.prepare('SELECT count(*) n FROM auth_accounts').get().n, 2);
});

test('a deletion that did not close the account is not reported as waiting', async t => {
  const f = await start(t), refuse = async () => { throw Object.assign(new Error('synthetic'), { code: 'billing_termination_pending' }); };
  await assert.rejects(deleteAccount({ db: f.db, auth: { deleteAccountById: refuse }, input: `person@example.test\n${f.person.account.id}` }), { code: 'billing_termination_pending' });
});

test('both commands read standard input beside the running API, and never repeat the address', async t => {
  // The commands use the real clock, so the API beside them does too.
  const f = await start(t, { now: Date.now }), accountId = f.person.account.id;
  const env = { PATH: process.env.PATH, NODE_NO_WARNINGS: '1', JUSTUP_DB_PATH: f.dbPath, JUSTUP_SERVICES_ENABLED: 'true', JUSTUP_ORIGIN: ORIGIN, JUSTUP_TRUSTED_INGRESS_SECRET: 'A'.repeat(43), JUSTUP_FREE_WEEK_KEY: FREE_WEEK_CONFIG.freeWeekKey };
  const run = (args, input, more = {}) => spawnSync(process.execPath, [COMMAND, ...args], { env: { ...env, ...more }, input, encoding: 'utf8' });
  const found = run(['--find'], 'person@example.test\n');
  assert.equal(found.status, 0, found.stderr); assert.equal(JSON.parse(found.stdout).accountId, accountId);
  assert.deepEqual(JSON.parse(run(['--find'], 'nobody@example.test').stdout), { accountId: null });
  const other = `other@example.test\n${accountId}`;
  for (const [args, input] of [[['--find', 'person@example.test']], [['--delete', accountId], other], [['--delete'], other], [['--find'], 'person@example.test extra'], [[]]]) {
    const refused = run(args, input); assert.equal(refused.status, 1); assert.equal(refused.stdout, ''); assert.doesNotMatch(refused.stderr, /example\.test/u);
  }
  assert.ok(f.app.auth.session(f.person.token));
  const deleted = run(['--delete'], `person@example.test\n${accountId}\n`);
  assert.equal(deleted.status, 0, deleted.stderr); assert.deepEqual(JSON.parse(deleted.stdout), { accountId, deletion: 'done' }); assert.doesNotMatch(deleted.stderr, /example\.test/u);
  // The API goes on: it knows the deletion, still serves the other reader, and deletes on its own.
  assert.equal(f.app.auth.session(f.person.token), null); assert.ok(f.app.auth.session(f.other.token));
  assert.deepEqual(await f.app.auth.deleteAccount(f.other.token), { deleted: true });
  const entries = readFileSync(f.journalPath, 'utf8').trimEnd().split('\n').slice(1).map(line => JSON.parse(line).id);
  assert.deepEqual(entries, [accountId, f.other.account.id]);
});

test('shared storage uses the separate deletion journal path', async t => {
  const f = await start(t, { now: Date.now, sharedState: true }), accountId = f.person.account.id;
  const env = { PATH: process.env.PATH, NODE_NO_WARNINGS: '1', JUSTUP_DB_PATH: f.dbPath, JUSTUP_SHARED_STATE: 'true', JUSTUP_DELETION_JOURNAL_PATH: f.journalPath, JUSTUP_SERVICES_ENABLED: 'true', JUSTUP_ORIGIN: ORIGIN, JUSTUP_TRUSTED_INGRESS_SECRET: 'A'.repeat(43), JUSTUP_FREE_WEEK_KEY: FREE_WEEK_CONFIG.freeWeekKey };
  const run = (args, input, overrides = {}) => spawnSync(process.execPath, [COMMAND, ...args], { env: { ...env, ...overrides }, input, encoding: 'utf8' });
  const missingJournalPath = run(['--find'], 'person@example.test\n', { JUSTUP_DELETION_JOURNAL_PATH: '' });
  assert.equal(missingJournalPath.status, 1); assert.match(missingJournalPath.stderr, /JUSTUP_DELETION_JOURNAL_PATH/u);
  const found = run(['--find'], 'person@example.test\n');
  assert.equal(found.status, 0, found.stderr); assert.equal(JSON.parse(found.stdout).accountId, accountId);
  const deleted = run(['--delete'], `person@example.test\n${accountId}\n`);
  assert.equal(deleted.status, 0, deleted.stderr); assert.deepEqual(JSON.parse(deleted.stdout), { accountId, deletion: 'done' });
  const entries = readFileSync(f.journalPath, 'utf8').trimEnd().split('\n').slice(1).map(line => JSON.parse(line).id);
  assert.deepEqual(entries, [accountId]);
});

test('the commands refuse a database without its journal, and a journal of another user', async t => {
  const f = await start(t), journal = f.journalPath;
  const run = mode => spawnSync(process.execPath, [COMMAND, mode], { env: { PATH: process.env.PATH, NODE_NO_WARNINGS: '1', JUSTUP_DB_PATH: f.dbPath }, input: 'person@example.test', encoding: 'utf8' });
  rmSync(journal);
  for (const mode of ['--find', '--delete']) assert.match(run(mode).stderr, /no deletion journal/u);
  // Making a file of another user takes root, so the process pretends to be another user instead.
  writeFileSync(journal, '');
  const script = `process.getuid=()=>-1;process.argv=[process.argv[0],${JSON.stringify(COMMAND)},'--find'];await import(${JSON.stringify(pathToFileURL(COMMAND).href)})`;
  const foreign = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: { PATH: process.env.PATH, NODE_NO_WARNINGS: '1', JUSTUP_DB_PATH: f.dbPath }, input: 'person@example.test', encoding: 'utf8' });
  assert.equal(foreign.status, 1); assert.match(foreign.stderr, /Run this as the user of the API/u);
});

test('--find searches reserved previous addresses and reports closing state; --delete requires the previous mailbox within 14 days', async t => {
  let at = AT;
  const f = await start(t, { now: () => at }), id = f.person.account.id;
  f.app.auth.changeAddress(f.person.token, { email: 'moved@example.test' });

  const byCurrent = findAccount({ db: f.db, address: 'moved@example.test', now: () => at });
  assert.equal(byCurrent.accountId, id);
  assert.equal(byCurrent.matched, 'current');
  assert.equal(byCurrent.closed, false);
  assert.equal(byCurrent.addressChange.requiresPreviousMailbox, true);
  assert.equal(byCurrent.addressChange.closedAt, null);
  assert.doesNotMatch(JSON.stringify(byCurrent), /example\.test/u);

  const byPrevious = findAccount({ db: f.db, address: 'person@example.test', now: () => at });
  assert.equal(byPrevious.accountId, id);
  assert.equal(byPrevious.matched, 'previous');
  assert.equal(byPrevious.addressChange.requiresPreviousMailbox, true);
  assert.doesNotMatch(JSON.stringify(byPrevious), /example\.test/u);

  // Within 14 days, --delete refuses the current address and requires the previous mailbox!
  await assert.rejects(
    deleteAccount({ db: f.db, auth: f.app.auth, input: `moved@example.test\n${id}`, now: () => at }),
    /Confirm the deletion from the previous address/u,
  );
  assert.equal(f.db.prepare('SELECT count(*) n FROM auth_accounts WHERE id=?').get(id).n, 1);

  // Mark closed and verify closed=true and closedAt are reported on both addresses without leaking emails.
  f.db.prepare('UPDATE auth_address_changes SET closed_at=? WHERE account_id=?').run(at + 1000, id);
  const closedFound = findAccount({ db: f.db, address: 'person@example.test', now: () => at + 1000 });
  assert.equal(closedFound.closed, true);
  assert.equal(closedFound.addressChange.closedAt, new Date(at + 1000).toISOString());

  // Confirming with the previous address succeeds!
  assert.deepEqual(
    await deleteAccount({ db: f.db, auth: f.app.auth, input: `person@example.test\n${id}`, now: () => at + 1000 }),
    { accountId: id, deletion: 'done' },
  );
  assert.equal(findAccount({ db: f.db, address: 'person@example.test', now: () => at + 1000 }), null);
  assert.equal(findAccount({ db: f.db, address: 'moved@example.test', now: () => at + 1000 }), null);

  // Restore-from-before-change synthetic closing row (old_email === account.email): matched is 'previous' and --delete succeeds!
  const otherId = f.other.account.id;
  f.db.prepare('INSERT INTO auth_address_changes(id,account_id,old_email,changed_at,undo_until,closed_at) VALUES(?,?,?,?,?,?)')
    .run('synthetic-close', otherId, 'other@example.test', at, at + 14 * 86_400_000, at);
  const restoredFound = findAccount({ db: f.db, address: 'other@example.test', now: () => at + 1000 });
  assert.equal(restoredFound.matched, 'previous');
  assert.equal(restoredFound.closed, true);
  assert.deepEqual(
    await deleteAccount({ db: f.db, auth: f.app.auth, input: `other@example.test\n${otherId}`, now: () => at + 1000 }),
    { accountId: otherId, deletion: 'done' },
  );
});
