// Account and session contracts using isolated SQLite and a fixed clock.
// Run with Node 24: npm run test:node -- server/auth.test.mjs.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createAuth } from './auth.mjs';
import { applySchema } from './schema.mjs';
import { FREE_WEEK_CONFIG } from './sign-in-test-helper.mjs';

const EMAIL = 'reader@example.test';
const START = Date.UTC(2026, 9, 31, 12);
const THIRTY_DAYS = 30 * 24 * 60 * 60 * 1000;

function fixture(t, options = {}) {
  const db = new DatabaseSync(':memory:');
  applySchema(db);
  let timestamp = START;
  const auth = createAuth({ db, now: () => timestamp, config: { ...FREE_WEEK_CONFIG, ...options.config }, beforeAccountDelete: options.beforeAccountDelete,
    deleteAccountData: options.deleteAccountData?.(db) });
  t.after(() => db.close());
  const count = table => db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
  return { db, auth, count, setTime: value => { timestamp = value; }, signIn: (email = EMAIL, options) => auth.signIn({ email }, options) };
}

test('the first sign-in creates one account per normalised address and later ones reuse it', t => {
  const { db, auth, count, signIn } = fixture(t);
  const first = signIn('Reader@Example.TEST');
  assert.equal(first.created, true);
  assert.equal(first.account.email, EMAIL);
  assert.match(first.account.id, /^[a-f0-9-]{36}$/);
  assert.match(first.token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(first.expiresAt, START + THIRTY_DAYS);
  const second = signIn();
  assert.equal(second.created, false);
  assert.deepEqual(second.account, first.account);
  assert.notEqual(second.token, first.token);
  assert.equal(signIn('reader+jobs@example.test').created, true, 'plus addresses are separate accounts');
  assert.equal(count('auth_accounts'), 2);
  assert.throws(() => db.prepare('INSERT INTO auth_accounts (id,email,created_at) VALUES (?,?,?)').run('other', EMAIL, START), /UNIQUE/);
  assert.deepEqual(auth.session(second.token).account, first.account);
  for (const value of ['', 'reader', 'reader@example', ' reader@example.test', 'a@b@example.test', null, 1]) assert.throws(() => signIn(value), { code: 'invalid_input' });
  const hashes = db.prepare('SELECT token_hash FROM auth_sessions').all().map(row => Buffer.from(row.token_hash));
  assert.ok(hashes.some(hash => hash.equals(createHash('sha256').update(second.token).digest())));
  assert.ok(hashes.every(hash => hash.toString() !== second.token));
});

test('signing in revokes this browser\'s previous session and no other', t => {
  const { auth, signIn } = fixture(t);
  const elsewhere = signIn(), previous = signIn('other@example.test');
  const next = signIn(EMAIL, { previousToken: previous.token });
  assert.equal(auth.session(previous.token), null);
  assert.ok(auth.session(elsewhere.token)); assert.ok(auth.session(next.token));
});

test('a session expires at its fixed deadline and cannot be extended by reads', async t => {
  const { auth, setTime, signIn, count } = fixture(t);
  const { token, expiresAt } = signIn();
  setTime(expiresAt - 1);
  assert.equal(auth.session(token).expiresAt, expiresAt);
  setTime(expiresAt);
  assert.equal(auth.session(token), null);
  await assert.rejects(auth.deleteAccount(token), { code: 'unauthenticated', status: 401 });
  assert.deepEqual(auth.cleanup(), { sessionsDeleted: 1 });
  assert.equal(count('auth_accounts'), 1, 'accounts have no age limit');
  assert.equal(signIn().expiresAt, expiresAt + THIRTY_DAYS);
});

test('logout revokes only its own session and repeated or invalid logout is harmless', t => {
  const { auth, signIn } = fixture(t);
  const first = signIn(), second = signIn();
  assert.equal(auth.logout(first.token), true);
  assert.equal(auth.logout(first.token), false);
  assert.equal(auth.logout(undefined), false);
  assert.ok(auth.session(second.token));
  for (const token of [first.token, undefined, null, '', 'invalid', 'x'.repeat(43), {}, 1]) assert.equal(auth.session(token), null);
});

test('a session ends only what began before it, and says whether another one is left', t => {
  const { auth, count, signIn, setTime } = fixture(t);
  const stranger = signIn('stranger@example.test'), stolen = signIn(), twin = signIn();
  setTime(START + 1000); const here = signIn();
  for (let attempt = 0; attempt < 2; attempt++) assert.equal(auth.logoutOthers(stolen.token), false);
  assert.ok(auth.session(here.token)); assert.ok(auth.session(twin.token));
  assert.equal(auth.logoutOthers(here.token), true);
  for (const { token } of [stolen, twin]) assert.equal(auth.session(token), null);
  for (const token of [stolen.token, undefined, 'invalid']) assert.throws(() => auth.logoutOthers(token), { code: 'unauthenticated', status: 401 });
  assert.equal(auth.logoutOthers(here.token), true, 'nothing left to end');
  assert.ok(auth.session(here.token)); assert.ok(auth.session(stranger.token)); assert.equal(count('auth_sessions'), 2);
  setTime(here.expiresAt);
  assert.throws(() => auth.logoutOthers(here.token), { code: 'unauthenticated' });
});

test('the latest sign-in is the latest session, in the same millisecond and after the clock was set back', t => {
  const { auth, signIn, setTime } = fixture(t), sessions = [signIn(), signIn()];
  setTime(START - 60_000); const back = signIn(); sessions.push(back, signIn());
  assert.equal(back.expiresAt, START - 60_000 + THIRTY_DAYS, 'the lifetime counts from the clock');
  const last = sessions.pop();
  for (const { token } of sessions) { assert.equal(auth.logoutOthers(token), false); assert.ok(auth.session(last.token)); }
  assert.equal(auth.logoutOthers(last.token), true);
  for (const { token } of sessions) assert.equal(auth.session(token), null);
  // Without any session left, the time from which browsers are known still counts.
  auth.logout(last.token); setTime(START - 120_000); assert.equal(signIn().createdAt, auth.browsersOf(EMAIL).knownFrom);
});

test('any failing step of a sign-in leaves no account, session, revocation or transfer behind', t => {
  const { auth, db, count, signIn } = fixture(t);
  db.exec('CREATE TABLE transfers (account_id TEXT NOT NULL) STRICT');
  const previous = signIn('previous@example.test');
  const transfer = ({ db: connection, accountId }) => { assert.equal(connection, db); assert.ok(connection.isTransaction); connection.prepare('INSERT INTO transfers VALUES (?)').run(accountId); };
  const fail = () => { throw new Error('Deliberate failure.'); };
  for (const options of [{ consume: fail }, { beforeCreate: fail }, { afterAuthenticated: context => { transfer(context); fail(); } }]) {
    assert.throws(() => signIn(EMAIL, { previousToken: previous.token, ...options }), /Deliberate failure/);
  }
  assert.throws(() => signIn(EMAIL, { afterAuthenticated: async context => transfer(context) }), /must be synchronous/);
  assert.equal(count('auth_accounts'), 1); assert.equal(count('auth_sessions'), 1); assert.equal(count('transfers'), 0);
  assert.ok(auth.session(previous.token));
  const { account } = signIn(EMAIL, { afterAuthenticated: transfer });
  assert.equal(db.prepare('SELECT account_id FROM transfers').get().account_id, account.id);
  assert.equal(signIn(EMAIL, { beforeCreate: fail }).created, false, 'an existing account passes the sign-up limit');
});

test('account deletion spends the code, removes private rows and revokes every session', async t => {
  const removed = [];
  const { auth, count, signIn, db } = fixture(t, { deleteAccountData: database => {
    database.exec('CREATE TABLE private_rows (account_id TEXT NOT NULL) STRICT');
    return id => { assert.equal(database.isTransaction, true); database.prepare('DELETE FROM private_rows WHERE account_id = ?').run(id); removed.push(id); };
  } });
  const first = signIn(), second = signIn();
  db.prepare('INSERT INTO private_rows VALUES (?)').run(first.account.id);
  await assert.rejects(auth.deleteAccount(first.token, { consume() { throw new Error('Spent code.'); } }), /Spent code/);
  assert.ok(auth.session(second.token)); assert.equal(count('private_rows'), 1);
  assert.deepEqual(await auth.deleteAccount(first.token, { consume() { assert.ok(db.isTransaction); } }), { deleted: true });
  assert.deepEqual(removed, [first.account.id]);
  for (const { token } of [first, second]) assert.equal(auth.session(token), null);
  for (const table of ['auth_accounts', 'auth_sessions', 'private_rows']) assert.equal(count(table), 0);
  assert.notEqual(signIn().account.id, first.account.id);
});

test('a failing or asynchronous deletion callback rolls the whole deletion back', async t => {
  for (const [result, message] of [[() => { throw new Error('Deliberate callback failure.'); }, /Deliberate callback failure/], [() => Promise.resolve(), /must be synchronous/]]) {
    const { auth, count, db, signIn } = fixture(t, { deleteAccountData: database => {
      database.exec('CREATE TABLE private_rows (account_id TEXT NOT NULL) STRICT');
      return id => { database.prepare('DELETE FROM private_rows WHERE account_id = ?').run(id); return result(); };
    } });
    const { account, token } = signIn();
    db.prepare('INSERT INTO private_rows VALUES (?)').run(account.id);
    await assert.rejects(auth.deleteAccount(token), message);
    assert.ok(auth.session(token)); assert.equal(count('private_rows'), 1); assert.equal(count('auth_accounts'), 1);
  }
});

test('a sign-out while billing stops prevents the deletion', async t => {
  let stop, deletions = 0;
  const { auth, count, signIn } = fixture(t, { beforeAccountDelete: () => new Promise(resolve => { stop = () => resolve(true); }), deleteAccountData: () => () => { deletions++; } });
  const { token } = signIn(), deletion = auth.deleteAccount(token);
  auth.logout(token); stop();
  await assert.rejects(deletion, { code: 'unauthenticated' });
  assert.equal(deletions, 0); assert.equal(count('auth_accounts'), 1);
});

test('restore preparation revokes every session and keeps accounts', t => {
  const { auth, count, signIn } = fixture(t);
  const sessions = [signIn(), signIn('other@example.test')];
  assert.deepEqual(auth.invalidateAllSessions(), { sessionsDeleted: 2 });
  for (const { token } of sessions) assert.equal(auth.session(token), null);
  assert.equal(count('auth_accounts'), 2);
});

test('the configured session lifetime applies and invalid settings stop startup', t => {
  assert.equal(fixture(t, { config: { sessionTtlMs: 1000 } }).signIn().expiresAt, START + 1000);
  for (const sessionTtlMs of [0, -1, 1.5, '1000', Infinity]) assert.throws(() => fixture(t, { config: { sessionTtlMs } }), /Invalid authentication configuration/);
});
