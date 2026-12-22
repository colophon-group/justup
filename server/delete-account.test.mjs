// The operator's deletion over the composed API and a real SQLite file: it takes the reader's own path and
// prints no address. Run when changing account deletion or server/delete-account.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConfiguredApplication } from './main.mjs';
import { deleteAccount, findAccount } from './delete-account.mjs';
import { deletionJournalPath } from './deletion-journal.mjs';

const AT = Date.parse('2026-12-01T12:00:00Z'), ORIGIN = 'https://preview.example', COMMAND = fileURLToPath(new URL('./delete-account.mjs', import.meta.url));

async function start(t) {
  const dir = mkdtempSync(join(tmpdir(), 'justup-delete-account-')), dbPath = join(dir, 'live.sqlite');
  const app = await createConfiguredApplication({ now: () => AT, config: { servicesEnabled: true, dbPath, allowedOrigin: ORIGIN } });
  t.after(async () => { await app.close(); rmSync(dir, { recursive: true, force: true }); });
  const db = app.store.db, person = app.auth.signIn({ email: 'person@example.test' }), other = app.auth.signIn({ email: 'other@example.test' });
  const search = db.prepare("INSERT INTO justup_searches VALUES(?,?,0,NULL,?,NULL,?,?)");
  for (const [id, owner] of [['one', person], ['two', person], ['three', other]]) search.run(id, owner.account.id, JSON.stringify({ query: 'Private words', taskId: null }), AT, AT);
  return { app, db, dbPath, person, other };
}

test('the operator sees what an account holds, without its address or content', async t => {
  const f = await start(t), found = findAccount({ db: f.db, address: ' Person@Example.test\n' });
  assert.equal(found.accountId, f.person.account.id); assert.equal(found.createdAt, new Date(AT).toISOString()); assert.deepEqual(found.subscriptions, []);
  assert.equal(found.rows.auth_accounts, 1); assert.equal(found.rows.auth_sessions, 1); assert.equal(found.rows.justup_searches, 2);
  assert.doesNotMatch(JSON.stringify(found), /example\.test|Private/u);
  assert.equal(findAccount({ db: f.db, address: 'nobody@example.test' }), null);
  for (const address of ['', 'person', 'person@example.test other@example.test']) assert.throws(() => findAccount({ db: f.db, address }), { message: 'Standard input has to hold one email address.' });
});

test('the deletion removes everything of that account, is in the journal and leaves the others', async t => {
  const f = await start(t), accountId = f.person.account.id;
  assert.deepEqual(await deleteAccount({ auth: f.app.auth, accountId }), { accountId, deletion: 'done' });
  assert.equal(findAccount({ db: f.db, address: 'person@example.test' }), null); assert.equal(f.app.auth.session(f.person.token), null);
  assert.equal(findAccount({ db: f.db, address: 'other@example.test' }).rows.justup_searches, 1);
  const journal = readFileSync(deletionJournalPath(f.dbPath), 'utf8');
  assert.deepEqual(JSON.parse(journal.trimEnd().split('\n').at(-1)), { at: AT, kind: 'account', id: accountId }); assert.doesNotMatch(journal, /example\.test/u);
  assert.deepEqual(await deleteAccount({ auth: f.app.auth, accountId }), { accountId, deletion: 'no_such_account' });
});

test('the command reads the address from standard input beside the running API, and never repeats it', async t => {
  const f = await start(t), env = { PATH: process.env.PATH, NODE_NO_WARNINGS: '1', JUSTUP_DB_PATH: f.dbPath };
  const run = (args, input) => spawnSync(process.execPath, [COMMAND, ...args], { env, input, encoding: 'utf8' });
  const found = run(['--find'], 'person@example.test\n');
  assert.equal(found.status, 0, found.stderr); assert.equal(JSON.parse(found.stdout).accountId, f.person.account.id);
  assert.deepEqual(JSON.parse(run(['--find'], 'nobody@example.test').stdout), { accountId: null });
  for (const [args, input] of [[['--find', 'person@example.test']], [['--delete', 'person@example.test']], [['--find'], 'person@example.test extra'], [[]]]) {
    const refused = run(args, input); assert.equal(refused.status, 1); assert.equal(refused.stdout, ''); assert.doesNotMatch(refused.stderr, /example\.test/u);
  }
  assert.ok(f.app.auth.session(f.person.token));
});
