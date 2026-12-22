// The security properties of email-code sign-in and account deletion, over the
// real HTTP boundary, SQLite and mail loop. No message leaves the process.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createApplication, prepareRestoredDatabase } from './main.mjs';
import { CODE_TTL_MS, createSignInCodes, validateSignInMailConfig } from './sign-in-codes.mjs';
import { syntheticPolicyProof } from './policy-test-fixtures.mjs';
import { createCodeMailbox, SIGN_IN_CONFIG } from './sign-in-test-helper.mjs';

const ORIGIN = 'https://justup.example', EMAIL = 'reader@example.test', START = Date.parse('2026-12-22T09:00:00Z'), HOUR = 3_600_000;
const INGRESS = Buffer.alloc(32, 7).toString('base64url');
const wrong = code => String((Number(code) + 1) % 100_000_000).padStart(8, '0');

async function setup(t, { config = {}, mailbox: mailboxOptions = {} } = {}) {
  let time = START; const now = () => time, logs = [];
  const app = await createApplication({ now, logger: event => logs.push(event), config: { dbPath: ':memory:', allowedOrigin: ORIGIN, sourceCommit: 'a'.repeat(40), buildIdentity: 'b'.repeat(64),
    policiesReviewed: true, policyVersion: 'v1', privacyUrl: `${ORIGIN}/privacy.html`, usageUrl: `${ORIGIN}/usage.html`, trustedIngressSecret: INGRESS,
    policyAssetProof: syntheticPolicyProof({ origin: ORIGIN, sourceCommit: 'a'.repeat(40), version: 'v1' }), ...SIGN_IN_CONFIG, ...config,
    rateLimits: { auth: 1000, mutation: 1000, read: 1000, ...config.rateLimits } } });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => { app.server.closeAllConnections(); return app.close(); });
  const { db } = app.store, mailbox = createCodeMailbox({ db, now, ...mailboxOptions }), base = `http://127.0.0.1:${app.server.address().port}/api/v1`;
  function browser(ip = '192.0.2.1') {
    const jar = new Map(); let csrf = '';
    async function call(method, path, body) {
      const response = await fetch(base + path, { method, headers: { Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '), 'X-Justup-Ingress': INGRESS, 'X-Justup-Client-IP': ip,
        ...(method === 'GET' ? {} : { Origin: ORIGIN, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' }) }, ...(body ? { body: JSON.stringify(body) } : {}) });
      const cookies = response.headers.getSetCookie();
      for (const value of cookies) { const [pair] = value.split(';'), at = pair.indexOf('='); if (/Max-Age=0$/.test(value)) jar.delete(pair.slice(0, at)); else jar.set(pair.slice(0, at), pair.slice(at + 1)); }
      const json = await response.json(); if (json.csrfToken) csrf = json.csrfToken;
      return { status: response.status, body: json, cookies, code: json.error?.code };
    }
    const self = { jar, call, session: () => call('GET', '/session'),
      request: (email = EMAIL, acceptance = { usageVersion: 'v1', locale: 'en', adultAndCapable: true }) => call('POST', '/auth/code', { email, acceptance }),
      confirm: code => call('POST', '/auth/session', { code }),
      async signIn(email = EMAIL) { await self.session(); assert.equal((await self.request(email)).status, 202); return self.confirm(await mailbox.codeFor(email)); } };
    return self;
  }
  const count = table => db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
  return { app, db, mailbox, browser, count, logs, now, advance: ms => { time += ms; } };
}

test('codes are random digits stored only as a keyed hash, and no account exists before confirmation', async t => {
  const s = await setup(t), b = s.browser(); await b.session();
  const codes = new Set();
  for (let i = 0; i < 4; i++) { assert.equal((await b.request()).status, 202); codes.add(await s.mailbox.codeFor(EMAIL)); }
  assert.equal(codes.size, 4);
  for (const code of codes) assert.match(code, /^\d{8}$/);
  assert.equal(s.count('auth_accounts'), 0); assert.equal(s.count('justup_sign_in_challenges'), 1);
  const row = s.db.prepare('SELECT * FROM justup_sign_in_challenges').get();
  assert.equal(row.code_hash.length, 32); assert.equal(row.expires_at - row.created_at, CODE_TTL_MS);
  const stored = JSON.stringify(row), last = [...codes].at(-1);
  assert.ok(!stored.includes(last)); assert.ok(!stored.includes(b.jar.get('__Host-justup_code')));
  const confirmed = await b.confirm(last);
  assert.equal(confirmed.status, 201); assert.equal(confirmed.body.user.email, EMAIL); assert.equal(confirmed.body.access.kind, 'ready');
  assert.equal(s.count('justup_sign_in_challenges'), 0);
});

test('a code works once: two simultaneous confirmations give one session', async t => {
  const s = await setup(t), b = s.browser(); await b.session(); await b.request();
  const code = await s.mailbox.codeFor(EMAIL), jar = new Map(b.jar);
  const results = await Promise.all([b.confirm(code), b.confirm(code)]);
  assert.deepEqual(results.map(r => r.status).sort(), [201, 410]);
  assert.equal(s.count('auth_sessions'), 1);
  const replay = s.browser(); await replay.session(); for (const [k, v] of jar) if (k === '__Host-justup_code') replay.jar.set(k, v);
  assert.equal((await replay.confirm(code)).code, 'code_expired'); assert.equal(s.count('auth_sessions'), 1);
  // Two processes that both compared the same code correctly: one consumes it.
  const c = s.browser(); await c.session(); await c.request('two@example.test'); const second = await s.mailbox.codeFor('two@example.test');
  const other = createSignInCodes({ db: s.db, now: s.now, config: SIGN_IN_CONFIG }), input = { token: c.jar.get('__Host-justup_code'), code: second, purpose: 'sign_in', network: 'n', limit: () => 1 };
  const proofs = [other.confirm(input), other.confirm(input)];
  assert.throws(() => proofs[0].consume(), /transaction/);
  s.app.store.transaction(() => proofs[0].consume());
  assert.throws(() => s.app.store.transaction(() => proofs[1].consume()), { code: 'code_expired' });
});

test('five wrong attempts end a code, each stored before it is compared', async t => {
  const s = await setup(t), b = s.browser(); await b.session(); await b.request(); const code = await s.mailbox.codeFor(EMAIL);
  for (let i = 1; i <= 5; i++) {
    const denied = await b.confirm(wrong(code)); assert.equal(denied.status, 400); assert.equal(denied.code, 'code_invalid');
    assert.equal(s.db.prepare('SELECT attempts FROM justup_sign_in_challenges').get().attempts, i);
  }
  assert.equal((await b.confirm(code)).code, 'code_expired'); assert.equal(s.count('auth_sessions'), 0);
  // The stored attempt survives a comparison that never finishes.
  await b.request(); const next = await s.mailbox.codeFor(EMAIL);
  s.db.prepare("UPDATE justup_sign_in_challenges SET code_hash=x'00'").run();
  assert.equal((await b.confirm(next)).status, 500);
  assert.equal(s.db.prepare('SELECT attempts FROM justup_sign_in_challenges').get().attempts, 1);
});

test('attempts are also limited per address across codes, and one network cannot use up another', async t => {
  const s = await setup(t, { config: { rateLimits: { codeAttempt: 6 } } }), b = s.browser(); await b.session();
  let limited = 0;
  for (let round = 0; round < 2; round++) { await b.request(); const code = await s.mailbox.codeFor(EMAIL); for (let i = 0; i < 4; i++) if ((await b.confirm(wrong(code))).status === 429) limited++; }
  assert.equal(limited, 2);
  assert.equal((await s.browser('198.51.100.9').signIn()).status, 201);
});

test('a new code invalidates the old one and codes expire after ten minutes', async t => {
  const s = await setup(t), b = s.browser(); await b.session(); await b.request(); const first = await s.mailbox.codeFor(EMAIL);
  const firstCookie = b.jar.get('__Host-justup_code');
  await b.request(); const second = await s.mailbox.codeFor(EMAIL);
  assert.equal((await b.confirm(first)).code, 'code_invalid');
  const old = s.browser(); await old.session(); old.jar.set('__Host-justup_code', firstCookie); assert.equal((await old.confirm(first)).code, 'code_expired');
  s.advance(CODE_TTL_MS); assert.equal((await b.confirm(second)).code, 'code_expired');
});

test('a code belongs to the requesting browser, its purpose and the stored address', async t => {
  const s = await setup(t), b = s.browser(), thief = s.browser(); await b.session(); await thief.session();
  const sent = await b.request(), code = await s.mailbox.codeFor(EMAIL);
  const cookie = sent.cookies.find(value => value.startsWith('__Host-justup_code='));
  for (const flag of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/', 'Max-Age=600']) assert.ok(cookie.includes(flag));
  assert.equal((await thief.confirm(code)).code, 'code_expired');
  await thief.request('thief@example.test'); await s.mailbox.codeFor('thief@example.test'); assert.equal((await thief.confirm(code)).code, 'code_invalid');
  for (const extra of [{ email: 'thief@example.test' }, { purpose: 'delete_account' }, { locale: 'de' }]) assert.equal((await b.call('POST', '/auth/session', { code, ...extra })).code, 'invalid_input');
  assert.equal((await b.confirm(code)).body.user.email, EMAIL);
  // A sign-in code cannot delete an account and a deletion code cannot sign in.
  await b.request(); assert.equal((await b.call('DELETE', '/account', { code: await s.mailbox.codeFor(EMAIL) })).code, 'code_expired');
  assert.equal((await b.call('POST', '/account/deletion-code', {})).status, 202); const deletion = await s.mailbox.codeFor(EMAIL);
  assert.equal(s.mailbox.mails.at(-1).purpose, 'delete_account');
  assert.equal((await b.confirm(deletion)).code, 'code_expired');
});

test('known, unknown, limited and undeliverable addresses get the same answer', async t => {
  const refused = new Set(['undeliverable@example.test']), mails = [];
  const s = await setup(t, { mailbox: { client: { async sendCode(mail) { if (refused.has(mail.email)) throw new Error('rejected'); mails.push(mail); } } }, config: { rateLimits: { code: 100 } } });
  s.app.auth.signIn({ email: 'known@example.test' });
  const b = s.browser(); await b.session();
  const shape = reply => ({ status: reply.status, body: reply.body, cookies: reply.cookies.map(value => value.replace(/=[A-Za-z0-9_-]{43};/, '=X;')) });
  const answers = [];
  for (const email of ['known@example.test', 'unknown@example.test', 'undeliverable@example.test']) { answers.push(shape(await b.request(email))); await s.mailbox.mailer.sendPending(); }
  for (let i = 0; i < 6; i++) { answers.push(shape(await b.request('limited@example.test'))); await s.mailbox.mailer.sendPending(); }
  for (const answer of answers) assert.deepEqual(answer, answers[0]);
  assert.equal(mails.filter(mail => mail.email === 'limited@example.test').length, 5);
  // A withheld or failed mail then answers like any wrong code.
  assert.equal((await b.confirm('12345678')).code, 'code_invalid');
  await b.request('undeliverable@example.test'); await s.mailbox.mailer.sendPending();
  assert.equal(s.db.prepare('SELECT state FROM justup_sign_in_challenges').get().state, 'failed'); assert.equal((await b.confirm('12345678')).code, 'code_invalid');
});

test('the answer never waits for the mail provider', async t => {
  let release; const s = await setup(t, { mailbox: { client: { sendCode: () => new Promise(resolve => { release = resolve; }) } } }), b = s.browser(); await b.session();
  await b.request(); const sending = s.mailbox.mailer.sendPending();
  assert.equal((await b.request('second@example.test')).status, 202); release(); await new Promise(resolve => setImmediate(resolve)); release(); await sending;
});

test('one network has its own request limit and cannot keep the owner of an address out', async t => {
  const s = await setup(t);
  for (let network = 1; network <= 5; network++) { const attacker = s.browser(`198.51.100.${network}`); await attacker.session(); for (let i = 0; i < 6; i++) assert.equal((await attacker.request()).status, 202); await s.mailbox.mailer.sendPending(); }
  const attacker = s.browser('198.51.100.1'); await attacker.session();
  for (let i = 0; i < 4; i++) assert.equal((await attacker.request(`other-${i}@example.test`)).status, 202);
  const refused = await attacker.request('one-more@example.test'); assert.equal(refused.status, 429); assert.equal(refused.code, 'rate_limit');
  assert.ok(s.mailbox.mails.length <= 25);
  assert.equal((await s.browser().signIn()).status, 201, 'the owner still receives a code and signs in');
});

test('sign-in mail does not use the task queue', async t => {
  const s = await setup(t), { account } = s.app.auth.signIn({ email: 'busy@example.test' });
  for (let i = 0; i < 4; i++) s.app.tasks.enqueue({ ownerId: account.id, kind: 'search_intent', requestKey: `task-${i}`, payload: {} });
  s.db.exec("UPDATE justup_tasks SET status='running'"); const before = s.count('justup_tasks');
  assert.equal((await s.browser().signIn()).status, 201); assert.equal(s.count('justup_tasks'), before);
});

test('the total mail limit stops new requests openly and the sign-up limit counts only new accounts', async t => {
  const s = await setup(t, { mailbox: { maxDaily: 2 }, config: { rateLimits: { signup: 1 } } });
  const b = s.browser(); assert.equal((await b.signIn()).status, 201);
  const other = s.browser(); const denied = await other.signIn('second@example.test');
  assert.equal(denied.status, 429); assert.equal(s.count('auth_accounts'), 1);
  assert.equal(s.mailbox.mailer.available(), false);
  s.advance(24 * HOUR); assert.equal(s.mailbox.mailer.available(), true);
  assert.equal((await b.signIn()).status, 200, 'an existing account is not a sign-up');
});

test('requests are refused while the runner cannot send, and roles must share one key', async t => {
  let ready = false; const s = await setup(t, { config: { readiness: () => ({ capabilities: { signInCodes: ready } }) } }), b = s.browser();
  assert.equal((await b.session()).body.authentication.codesEnabled, false);
  assert.equal((await b.request()).code, 'dependency_unavailable');
  ready = true; assert.equal((await b.session()).body.authentication.codesEnabled, true);
  s.db.prepare("UPDATE justup_sign_in_key SET key_sha256='another key'").run(); assert.equal((await b.request()).status, 503);
  const valid = { codeKey: 'k'.repeat(32), apiKey: 're_synthetic', maxDaily: 1, maxMonthly: 1 };
  assert.equal(validateSignInMailConfig(valid), valid); assert.equal(validateSignInMailConfig(undefined), undefined);
  for (const change of [{ codeKey: 'short' }, { apiKey: 'with space' }, { maxDaily: 0 }, { maxMonthly: 1.5 }, { extra: true }]) assert.throws(() => validateSignInMailConfig({ ...valid, ...change }));
  assert.throws(() => createSignInCodes({ db: s.db, config: { signInCodeKey: 'short' } }), /Invalid sign-in code key/);
});

test('a provider failure is retried with the same code and idempotency identity', async t => {
  const attempts = []; const s = await setup(t, { mailbox: { client: { async sendCode(mail) { attempts.push(mail); if (attempts.length < 3) throw new Error('unavailable'); } } } }), b = s.browser();
  await b.session(); await b.request(); await s.mailbox.mailer.sendPending();
  assert.equal(attempts.length, 3); assert.equal(new Set(attempts.map(mail => `${mail.mailId} ${mail.code}`)).size, 1);
  assert.equal((await b.confirm(attempts[0].code)).status, 201);
});

test('confirmation issues a fresh session, revokes the previous one and clears guest cookies', async t => {
  const s = await setup(t), b = s.browser(); const first = await b.signIn(), previous = b.jar.get('__Host-justup_session');
  assert.deepEqual(first.cookies.filter(value => /Max-Age=0$/.test(value)).map(value => value.split('=')[0]).sort(), ['__Host-justup_code', '__Host-justup_csrf', '__Host-justup_visitor']);
  assert.equal(first.cookies.find(value => value.startsWith('__Host-justup_session=')).includes('HttpOnly'), true);
  const second = await b.signIn('other@example.test'); assert.equal(second.body.user.email, 'other@example.test');
  assert.notEqual(b.jar.get('__Host-justup_session'), previous); assert.equal(s.app.auth.session(previous), null); assert.equal(s.count('auth_sessions'), 1);
});

test('deletion needs a fresh code for that purpose and revokes sessions and outstanding codes', async t => {
  const s = await setup(t), b = s.browser(), elsewhere = s.browser(), pending = s.browser('198.51.100.4');
  await b.signIn(); await elsewhere.signIn(); await pending.session(); await pending.request(); await s.mailbox.codeFor(EMAIL);
  for (const body of [{}, { code: '12345678', password: 'x' }]) assert.equal((await b.call('DELETE', '/account', body)).code, 'invalid_input');
  assert.equal((await b.call('DELETE', '/account', { code: '12345678' })).code, 'code_expired');
  assert.equal((await b.call('POST', '/account/deletion-code', { email: 'other@example.test' })).code, 'invalid_input');
  await b.call('POST', '/account/deletion-code', {}); const code = await s.mailbox.codeFor(EMAIL);
  elsewhere.jar.set('__Host-justup_code', 'x'.repeat(43)); assert.equal((await elsewhere.call('DELETE', '/account', { code })).code, 'code_expired');
  assert.equal((await b.call('DELETE', '/account', { code: wrong(code) })).code, 'code_invalid');
  assert.deepEqual((await b.call('DELETE', '/account', { code })).body, { deleted: true });
  for (const table of ['auth_accounts', 'auth_sessions', 'justup_sign_in_challenges']) assert.equal(s.count(table), 0, table);
});

test('no address, code, cookie or challenge identity reaches logs, errors or URLs', async t => {
  const s = await setup(t), b = s.browser(); await b.session(); const sent = await b.request(), code = await s.mailbox.codeFor(EMAIL), { mail_id: mailId } = s.db.prepare('SELECT mail_id FROM justup_sign_in_challenges').get();
  const denied = await b.confirm(wrong(code)), token = b.jar.get('__Host-justup_code');
  const visible = JSON.stringify([s.logs, sent.body, denied.body, s.db.prepare('SELECT * FROM justup_tasks').all()]);
  for (const secret of [EMAIL, code, wrong(code), token, mailId]) assert.ok(!visible.includes(secret));
  assert.deepEqual(sent.body, { requested: true });
});

test('restore preparation ends every outstanding code', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'justup-codes-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const s = await setup(t), b = s.browser(), restored = join(dir, 'restored.sqlite'); await b.signIn(); await b.request(); await s.mailbox.codeFor(EMAIL);
  s.db.prepare('VACUUM INTO ?').run(restored); await prepareRestoredDatabase({ dbPath: restored });
  const db = new DatabaseSync(restored); t.after(() => db.close());
  for (const [table, left] of [['justup_sign_in_challenges', 0], ['auth_sessions', 0], ['auth_accounts', 1]]) assert.equal(db.prepare(`SELECT count(*) n FROM ${table}`).get().n, left, table);
});
