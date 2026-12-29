// The security properties of email-code sign-in and account deletion, over the
// real HTTP boundary, SQLite and mail loop. No message leaves the process.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { createApplication, prepareRestoredDatabase } from './main.mjs';
import { CODE_TTL_MS, createSignInCodes, createSignInMailer, prepareRestoredSignIn, validateSignInMailConfig } from './sign-in-codes.mjs';
import { deletionJournalPath } from './database.mjs';
import { syntheticPolicyProof } from './policy-test-fixtures.mjs';
import { createCodeMailbox, FREE_WEEK_CONFIG, instantClock, personCheckHeader, SIGN_IN_CONFIG } from './sign-in-test-helper.mjs';
import { databaseFile } from './fixtures/database-file.mjs';

const ORIGIN = 'https://justup.example', EMAIL = 'reader@example.test', START = Date.parse('2026-12-22T09:00:00Z'), HOUR = 3_600_000;
const INGRESS = Buffer.alloc(32, 7).toString('base64url');
const wrong = code => String((Number(code) + 1) % 100_000_000).padStart(8, '0');

async function setup(t, { config = {}, mailbox: mailboxOptions = {} } = {}) {
  let time = START; const now = () => time, logs = [];
  const app = await createApplication({ now, logger: event => logs.push(event), config: { dbPath: ':memory:', allowedOrigin: ORIGIN, sourceCommit: 'a'.repeat(40), buildIdentity: 'b'.repeat(64),
    policiesReviewed: true, policyVersion: 'v1', privacyUrl: `${ORIGIN}/privacy.html`, usageUrl: `${ORIGIN}/usage.html`, trustedIngressSecret: INGRESS,
    policyAssetProof: syntheticPolicyProof({ origin: ORIGIN, sourceCommit: 'a'.repeat(40), version: 'v1' }), ...SIGN_IN_CONFIG, ...config,
    rateLimits: { mutation: 1000, mutationGuest: 1000, mutationGuestSite: 1000, read: 1000, ...config.rateLimits } } });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => { app.server.closeAllConnections(); return app.close(); });
  const { db } = app.store, mailbox = createCodeMailbox({ db, now, ...mailboxOptions }), base = `http://127.0.0.1:${app.server.address().port}/api/v1`;
  function browser(ip = '192.0.2.1') {
    const jar = new Map(); let csrf = '';
    async function call(method, path, body, token) {
      const response = await fetch(base + path, { method, headers: { Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '), 'X-Justup-Ingress': INGRESS, 'X-Justup-Client-IP': ip,
        ...(method === 'GET' ? {} : { Origin: ORIGIN, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' }), ...personCheckHeader(ORIGIN, token) }, ...(body ? { body: JSON.stringify(body) } : {}) });
      const cookies = response.headers.getSetCookie();
      for (const value of cookies) { const [pair] = value.split(';'), at = pair.indexOf('='); if (/Max-Age=0$/.test(value)) jar.delete(pair.slice(0, at)); else jar.set(pair.slice(0, at), pair.slice(at + 1)); }
      const json = await response.json(); if (json.csrfToken) csrf = json.csrfToken;
      return { status: response.status, body: json, cookies, code: json.error?.code, retryAfter: Number(response.headers.get('Retry-After')) };
    }
    const self = { jar, call, session: () => call('GET', '/session'),
      request: (email = EMAIL, acceptance = { usageVersion: 'v1', locale: 'en', adultAndCapable: true }) => { const token = randomUUID(); return call('POST', '/auth/code', { email, acceptance, personCheck: token }, token); },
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
  assert.equal(confirmed.status, 201); assert.equal(confirmed.body.user.email, EMAIL); assert.equal(confirmed.body.access.kind, 'free');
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

test('known, unknown and undeliverable addresses get the same answer', async t => {
  const s = await setup(t, { mailbox: { client: { async sendCode(mail) { if (mail.email.startsWith('undeliverable')) throw new Error('rejected'); } } } });
  s.app.auth.signIn({ email: 'known@example.test' });
  const b = s.browser(); await b.session();
  const shape = reply => ({ status: reply.status, body: { ...reply.body, error: undefined }, code: reply.code, cookies: reply.cookies.map(value => value.replace(/=[A-Za-z0-9_-]{43};/, '=X;')), retryAfter: reply.retryAfter });
  const answers = {};
  // Six requests each: the refusal of the sixth is the same for all of them too.
  for (const email of ['known@example.test', 'unknown@example.test', 'undeliverable@example.test']) { answers[email] = []; for (let i = 0; i < 6; i++) { answers[email].push(shape(await b.request(email))); await s.mailbox.mailer.sendPending(); } }
  const [known, ...others] = Object.values(answers);
  assert.deepEqual(known.map(answer => answer.status), [202, 202, 202, 202, 202, 429]);
  for (const other of others) assert.deepEqual(other, known);
  // A failed mail then answers like any wrong code.
  assert.equal(s.db.prepare('SELECT state FROM justup_sign_in_challenges').get().state, 'failed'); assert.equal((await b.confirm('12345678')).code, 'code_invalid');
});

test('a request over the allowance says how long to wait and keeps the working code', async t => {
  const s = await setup(t), b = s.browser(); await b.session();
  for (let i = 0; i < 5; i++) await b.request();
  const code = await s.mailbox.codeFor(EMAIL), cookie = b.jar.get('__Host-justup_code'); s.advance(60_000);
  const refused = await b.request(); assert.equal(refused.status, 429); assert.equal(refused.code, 'rate_limit'); assert.equal(refused.retryAfter, 3540);
  assert.equal(b.jar.get('__Host-justup_code'), cookie); assert.deepEqual(refused.cookies, []);
  assert.equal((await b.confirm(code)).status, 201);
  s.advance(3_540_000); assert.equal((await b.request()).status, 202, 'the stated wait is the true one');
});

test('an address that is not one is named as the problem', async t => {
  const s = await setup(t), b = s.browser(); await b.session();
  for (const email of ['anna@gmail', '', null]) { const refused = await b.request(email); assert.equal(refused.status, 400); assert.equal(refused.code, 'email_invalid'); }
  assert.equal(s.count('justup_sign_in_challenges'), 0);
});

test('the answer never waits for the mail provider', async t => {
  let release; const s = await setup(t, { mailbox: { client: { sendCode: () => new Promise(resolve => { release = resolve; }) } } }), b = s.browser(); await b.session();
  await b.request(); const sending = s.mailbox.mailer.sendPending();
  assert.equal((await b.request('second@example.test')).status, 202); release(); await new Promise(resolve => setImmediate(resolve)); release(); await sending;
});

test('requests from other networks leave the owner of an address the whole allowance', async t => {
  const s = await setup(t);
  for (let network = 1; network <= 4; network++) { const attacker = s.browser(`198.51.100.${network}`); await attacker.session(); for (let i = 0; i < 6; i++) assert.equal((await attacker.request()).status, i < 5 ? 202 : 429); }
  await s.mailbox.mailer.sendPending(); assert.equal(s.mailbox.mails.length, 4);
  const owner = s.browser(); await owner.session();
  for (let i = 0; i < 5; i++) { const before = s.mailbox.mails.length; assert.equal((await owner.request()).status, 202); await s.mailbox.mailer.sendPending(); assert.equal(s.mailbox.mails.length, before + 1, `request ${i + 1} is sent`); }
  assert.equal((await owner.confirm(await s.mailbox.codeFor(EMAIL))).status, 201);
});

test('empty sign-in requests of a neighbour do not keep a reader at the same address from signing in', async t => {
  const s = await setup(t, { config: { rateLimits: { mutation: undefined, mutationGuest: undefined, mutationGuestSite: undefined } } }), neighbour = s.browser(), reader = s.browser();
  for (let minute = 0; minute < 3; minute++) {
    for (let index = 0; index < 60; index++) assert.equal((await neighbour.call('POST', '/auth/code', {})).status, 403);
    assert.equal((await reader.signIn(`reader-${minute}@example.test`)).status, 201);
    reader.jar.clear(); s.advance(60_001);
  }
});

test('past the network ceiling of an address, an additional network still gets one working code an hour', async t => {
  const s = await setup(t, { config: { rateLimits: { codeAddressNetworks: 2 } } });
  for (let network = 1; network <= 2; network++) { const other = s.browser(`198.51.100.${network}`); await other.session(); await other.request(); await other.request(); await s.mailbox.mailer.sendPending(); }
  const owner = s.browser(); await owner.session(); assert.equal((await owner.request()).status, 202);
  const code = await s.mailbox.codeFor(EMAIL), refused = await owner.request(); assert.equal(refused.status, 429); assert.equal(refused.retryAfter, 3600);
  const admitted = s.browser('198.51.100.1'); await admitted.session(); assert.equal((await admitted.request()).status, 202, 'an admitted network keeps its allowance');
  assert.equal((await owner.confirm(code)).status, 201);
});

test('one network has an hourly limit and, across its whole /48, a twentieth of a day', async t => {
  const s = await setup(t, { config: { rateLimits: { code: 3 } } }), b = s.browser(); await b.session();
  for (let i = 0; i < 3; i++) assert.equal((await b.request(`reader-${i}@example.test`)).status, 202);
  assert.equal((await b.request('one-more@example.test')).retryAfter, 3600);
  // 950 sign-in codes a day, so 47 for one site: many /64s of a /48 share them.
  const statuses = [];
  for (let i = 0; i < 50; i++) { const other = s.browser(`2001:db8:7:${i.toString(16)}::1`); await other.session(); const reply = await other.request(`six-${i}@example.test`); statuses.push(reply.status); if (reply.status === 429) assert.equal(reply.retryAfter, 15 * 3600); }
  assert.deepEqual(statuses, [...Array(47).fill(202), ...Array(3).fill(429)]);
  assert.equal((await s.browser('2001:db8:8::1').signIn()).status, 201, 'the next /48 is not affected');
});

test('the daily count survives a restart as a keyed hash and is gone after the day', async t => {
  const s = await setup(t, { mailbox: SMALL_PLAN }), b = s.browser(); await b.session();
  for (let i = 0; i < 9; i++) assert.equal((await b.request(`reader-${i}@example.test`)).status, 202);
  const restarted = createSignInCodes({ db: s.db, now: s.now, config: SIGN_IN_CONFIG, mailReady: () => true }), limit = Object.assign(() => 1, { check() {} });
  const again = () => restarted.request({ purpose: 'sign_in', email: 'other@example.test', locale: 'en', network: '192.0.2.1', limit });
  assert.throws(again, { code: 'rate_limit', retryAfter: 15 * 3600 });
  const [row] = s.db.prepare('SELECT * FROM justup_sign_in_network_usage').all(); assert.equal(row.network_hash.length, 32); assert.ok(!Buffer.from(row.network_hash).includes('192.0.2.1'));
  s.advance(15 * HOUR); restarted.cleanup(); assert.equal(s.count('justup_sign_in_network_usage'), 0); again();
});

test('entries before a code was drawn do not use up the attempts of the address', async t => {
  const s = await setup(t, { config: { rateLimits: { codeAttempt: 1 } } }), b = s.browser(); await b.session(); await b.request();
  for (let i = 0; i < 4; i++) assert.equal((await b.confirm('12345678')).code, 'code_invalid');
  assert.equal((await b.confirm(await s.mailbox.codeFor(EMAIL))).status, 201);
});

test('the session names the outstanding code of this browser with a shortened address', async t => {
  const s = await setup(t), b = s.browser(), pending = async browser => (await browser.session()).body.authentication.pendingCode;
  assert.equal(await pending(b), null); await b.request(); const code = await s.mailbox.codeFor(EMAIL);
  assert.deepEqual(await pending(b), { purpose: 'sign_in', email: 'r…@example.test', expiresAt: new Date(START + CODE_TTL_MS).toISOString() });
  assert.equal(await pending(s.browser()), null, 'no other browser sees it');
  await b.confirm(code); assert.equal(await pending(b), null);
  await b.call('POST', '/account/deletion-code', {}); assert.equal((await pending(b)).purpose, 'delete_account');
  s.advance(CODE_TTL_MS); assert.equal(await pending(b), null);
});

test('sign-in mail does not use the task queue', async t => {
  const s = await setup(t), { account } = s.app.auth.signIn({ email: 'busy@example.test' });
  for (let i = 0; i < 4; i++) s.app.tasks.enqueue({ ownerId: account.id, kind: 'search_intent', requestKey: `task-${i}`, payload: {} });
  s.db.exec("UPDATE justup_tasks SET status='running'"); const before = s.count('justup_tasks');
  assert.equal((await s.browser().signIn()).status, 201); assert.equal(s.count('justup_tasks'), before);
});

// A small plan: 44 mails a day, 4 of them for operator alerts. Of the 40 code mails
// two are kept for deletion, and one network can request a quarter of the rest, nine.
const SMALL_PLAN = { maxDaily: 44, maxMonthly: 620, alertReserveDaily: 4, alertReserveMonthly: 124 };
const used = (s, sends, period = '2026-12-22') => s.db.prepare('INSERT OR REPLACE INTO justup_sign_in_mail_usage VALUES(?,?)').run(period, sends);

test('sign-in codes stop at their part, deletion codes go on, and neither touches the share for operator alerts', async t => {
  const events = []; const s = await setup(t, { mailbox: { ...SMALL_PLAN, logger: event => events.push(event) } });
  const member = s.browser('203.0.113.1'); await member.signIn(); used(s, 36);
  const first = s.browser('198.51.100.1'); await first.session(); assert.equal((await first.request('reader-1@example.test')).status, 202);
  const second = s.browser('198.51.100.2'); await second.session(); assert.equal((await second.request('reader-2@example.test')).status, 202, 'the last one');
  // Both are only queued: they count before they are sent.
  const late = s.browser('198.51.100.3'), { authentication } = (await late.session()).body;
  assert.equal(authentication.codesEnabled, false); assert.equal(authentication.loginEnabled, true); assert.equal(authentication.codesResumeAt, '2026-12-23T00:00:00.000Z');
  const refused = await late.request(); assert.equal(refused.status, 503); assert.equal(refused.code, 'codes_paused'); assert.equal(refused.retryAfter, 15 * 3600);
  await s.mailbox.mailer.sendPending(); await s.mailbox.mailer.sendPending();
  assert.deepEqual(events, [{ event: 'sign_in_mail_limit_near', period: '2026-12-22', sends: 36, limit: 38 }, { event: 'sign_in_mail_limit_reached', period: '2026-12-22', sends: 38, limit: 38 }]);
  s.advance(3_600_000); const deleting = s.browser('203.0.113.1'); for (const [name, value] of member.jar) deleting.jar.set(name, value); await deleting.session();
  s.db.exec('DELETE FROM justup_sign_in_network_usage');
  assert.equal((await deleting.call('POST', '/account/deletion-code', {})).status, 202); const code = await s.mailbox.codeFor(EMAIL); assert.equal(s.mailbox.mails.at(-1).purpose, 'delete_account');
  assert.equal((await deleting.call('DELETE', '/account', { code })).status, 200);
  // The runner holds both boundaries by itself, whatever the API admitted.
  const before = s.mailbox.mails.length; s.db.exec("UPDATE justup_sign_in_challenges SET state='queued',expires_at=expires_at+36000000"); await s.mailbox.mailer.sendPending(); assert.equal(s.mailbox.mails.length, before);
  used(s, 40); s.db.exec("UPDATE justup_sign_in_challenges SET purpose='delete_account'"); await s.mailbox.mailer.sendPending(); assert.equal(s.mailbox.mails.length, before, 'the last four stay for alerts');
  s.advance(14 * HOUR); assert.equal((await late.session()).body.authentication.codesEnabled, true);
});

test('one network at its maximum leaves others able to sign in', async t => {
  const s = await setup(t, { mailbox: SMALL_PLAN }), b = s.browser(); await b.session();
  for (let i = 0; i < 9; i++) assert.equal((await b.request(`reader-${i}@example.test`)).status, 202, `code ${i + 1}`);
  assert.equal((await b.request('one-more@example.test')).status, 429);
  assert.equal((await s.browser('198.51.100.9').signIn()).status, 201);
});

test('the share of one network is useful on every plan size', async t => {
  // [plan, codes one network gets a day], as described in docs/auth.md.
  for (const [plan, share] of [[{ maxDaily: 100, maxMonthly: 3000, alertReserveDaily: 10, alertReserveMonthly: 300 }, 10],
    [{ maxDaily: 50_000, maxMonthly: 50_000, alertReserveDaily: 100, alertReserveMonthly: 1000 }, 232]]) {
    const s = await setup(t, { mailbox: plan, config: { rateLimits: { code: 1000 } } }), b = s.browser(); await b.session();
    for (let i = 0; i < share; i++) assert.equal((await b.request(`reader-${i}@example.test`)).status, 202, `code ${i + 1} of ${share}`);
    assert.equal((await b.request('one-more@example.test')).status, 429);
  }
});

test('one day uses at most a tenth of the month, and a used-up month resumes on the first', async t => {
  const s = await setup(t, { mailbox: { maxDaily: 3000, maxMonthly: 3100, alertReserveDaily: 10, alertReserveMonthly: 100 } }), b = s.browser();
  used(s, 284); assert.equal((await b.session()).body.authentication.codesEnabled, true);
  used(s, 285); assert.equal((await b.session()).body.authentication.codesResumeAt, '2026-12-23T00:00:00.000Z');
  used(s, 2850, '2026-12'); assert.equal((await b.session()).body.authentication.codesResumeAt, '2027-01-01T00:00:00.000Z'); assert.equal((await b.request()).retryAfter, 9 * 86_400 + 15 * 3600);
});

test('a lowered limit raises the alert at the next start', async t => {
  const events = [], s = await setup(t); used(s, 100); await s.mailbox.mailer.sendPending();
  await createCodeMailbox({ db: s.db, now: s.now, ...SMALL_PLAN, logger: event => events.push(event) }).mailer.sendPending();
  assert.deepEqual(events, [{ event: 'sign_in_mail_limit_reached', period: '2026-12-22', sends: 100, limit: 38 }]);
  assert.equal((await s.browser().session()).body.authentication.codesEnabled, false);
});

for (const [period, resumes, wait] of [['day', '2026-12-23T00:00:00.000Z', 15 * 3600], ['month', null, 0]]) test(`a used-up provider quota for the ${period} closes requests, tells the reader and alerts once`, async t => {
  let calls = 0; const events = [], s = await setup(t, { mailbox: { logger: event => events.push(event), client: { async sendCode() { calls++; throw Object.assign(new Error('quota'), { code: 'provider_quota', period }); } } } }), b = s.browser();
  await b.session(); await b.request(); await s.mailbox.mailer.sendPending(); assert.equal(calls, 1, 'waiting would not help, so it is not retried');
  assert.deepEqual(events, [{ event: 'sign_in_mail_quota_exhausted', period }, { event: 'sign_in_mail_failed', reason: 'provider_quota' }]);
  const { authentication } = (await b.session()).body; assert.equal(authentication.codesEnabled, false); assert.equal(authentication.codesResumeAt, resumes);
  const refused = await b.request(); assert.equal(refused.code, 'codes_paused'); assert.equal(refused.retryAfter, wait);
  s.advance(15 * HOUR); assert.equal((await b.session()).body.authentication.codesEnabled, true);
});

test('the sign-up limit counts only new accounts', async t => {
  const s = await setup(t, { config: { rateLimits: { signup: 1 } } }), b = s.browser(); assert.equal((await b.signIn()).status, 201);
  assert.equal((await s.browser().signIn('second@example.test')).status, 429); assert.equal(s.count('auth_accounts'), 1);
  assert.equal((await b.signIn()).status, 200);
});

test('requests are refused while the runner cannot send, and roles must share one key', async t => {
  let ready = false; const s = await setup(t, { config: { readiness: () => ({ capabilities: { signInCodes: ready } }) } }), b = s.browser();
  assert.equal((await b.session()).body.authentication.codesEnabled, false);
  assert.equal((await b.request()).code, 'dependency_unavailable');
  ready = true; assert.equal((await b.session()).body.authentication.codesEnabled, true);
  s.db.prepare("UPDATE justup_sign_in_delivery SET key_sha256='another key'").run(); assert.equal((await b.request()).status, 503);
  const valid = { codeKey: 'k'.repeat(32), apiKey: 're_synthetic', maxDaily: 100, maxMonthly: 3000, alertReserveDaily: 10, alertReserveMonthly: 300 };
  assert.equal(validateSignInMailConfig(valid), valid); assert.equal(validateSignInMailConfig(undefined), undefined);
  for (const change of [{ codeKey: 'short' }, { apiKey: 'with space' }, { maxDaily: 0 }, { maxDaily: undefined }, { maxMonthly: 3000.5 }, { maxMonthly: 99 }, { alertReserveDaily: 0 }, { alertReserveDaily: undefined }, { alertReserveDaily: 100 }, { alertReserveDaily: 99 }, { alertReserveMonthly: 0 }, { alertReserveMonthly: 9 }, { alertReserveMonthly: 3000 }, { alertReserveMonthly: 2981 }, { maxDaily: 11 }, { extra: true }]) assert.throws(() => validateSignInMailConfig({ ...valid, ...change }));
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

// The mail loop alone, over queued rows.
function mailLoop(t, sendCode, { rows = 1, time = instantClock() } = {}) {
  const db = new DatabaseSync(':memory:'), events = []; t.after(() => db.close());
  const config = { codeKey: SIGN_IN_CONFIG.signInCodeKey, maxDaily: 1010, maxMonthly: 31_310, alertReserveDaily: 10, alertReserveMonthly: 310 };
  const start = () => createSignInMailer({ db, now: () => START, config, client: { sendCode }, logger: event => events.push(event), ...time });
  const mailer = start(), codes = createSignInCodes({ db, now: () => START, config: SIGN_IN_CONFIG, mailReady: () => true }), limit = Object.assign(() => 1, { check() {} });
  for (let i = 0; i < rows; i++) codes.request({ purpose: 'sign_in', email: `reader-${i}@example.test`, locale: 'en', network: 'n', limit });
  return { db, mailer, start, events, time, states: () => db.prepare('SELECT state FROM justup_sign_in_challenges ORDER BY email').all().map(row => row.state) };
}

test('a slow address delays no other, and requests stay under the provider rate', async t => {
  // In real time: this is about when requests start.
  let release; const starts = [], time = { clock: () => performance.now(), wait: delay }, begun = time.clock();
  const loop = mailLoop(t, async () => { starts.push(time.clock()); if (starts.length === 1) await new Promise(resolve => { release = resolve; }); }, { rows: 8, time });
  const done = loop.mailer.sendPending();
  while (loop.states().filter(state => state === 'sent').length < 7) await delay(20);
  release(); await done; assert.deepEqual(new Set(loop.states()), new Set(['sent']));
  // Counted from the beginning: a busy machine can delay one start, which shortens the gap to the next.
  starts.forEach((start, i) => assert.ok(start - begun >= i * 100, 'at most ten a second'));
});

test('throttling waits as asked and loses no code', async t => {
  let refusals = 5; const time = instantClock(), sent = [];
  const loop = mailLoop(t, async mail => { if (refusals-- > 0) throw Object.assign(new Error('slow down'), { code: 'provider_rate_limit', retryAfterMs: 7000 }); sent.push(mail); }, { rows: 6, time });
  await loop.mailer.sendPending(); assert.deepEqual(loop.states(), Array(6).fill('sent')); assert.equal(new Set(sent.map(mail => mail.mailId)).size, 6);
  assert.ok(time.clock() >= 7000); assert.deepEqual(loop.events, []);
});

test('a failing claim loses no code that was already claimed', async t => {
  const sent = []; const loop = mailLoop(t, async mail => { sent.push(mail.email); }, { rows: 3 });
  loop.db.exec("CREATE TRIGGER broken BEFORE UPDATE OF state ON justup_sign_in_challenges WHEN NEW.state='sending' AND (SELECT count(*) FROM justup_sign_in_challenges WHERE state='sending')=1 BEGIN SELECT RAISE(ABORT,'busy'); END");
  await assert.rejects(loop.mailer.sendPending(), /busy/); assert.equal(sent.length, 3);
  assert.deepEqual(loop.states(), Array(3).fill('sent'));
});

test('a stopping runner claims no more mails and waits for those on their way', async t => {
  const sent = [], releases = []; const loop = mailLoop(t, async mail => { sent.push(mail); await new Promise(resolve => releases.push(resolve)); }, { rows: 6 });
  void loop.mailer.sendPending(); while (releases.length < 4) await new Promise(resolve => setImmediate(resolve));
  let finished = false; const finishing = loop.mailer.finish().then(() => { finished = true; }); await delay(20); assert.equal(finished, false);
  for (const release of releases) release(); await finishing; await loop.mailer.sendPending();
  assert.equal(sent.length, 4); assert.deepEqual(loop.states().sort(), ['queued', 'queued', 'sent', 'sent', 'sent', 'sent']);

  const stuck = mailLoop(t, () => new Promise(() => {})); void stuck.mailer.sendPending(); while (stuck.states()[0] !== 'sending') await new Promise(resolve => setImmediate(resolve));
  await stuck.mailer.finish(20); assert.deepEqual(stuck.states(), ['sending']);
});

test('a restarted runner sends a new code for a request it was sending', async t => {
  const sent = []; let hang = true; const loop = mailLoop(t, async mail => { sent.push(mail); if (hang) await new Promise(() => {}); });
  void loop.mailer.sendPending(); while (!sent.length) await new Promise(resolve => setImmediate(resolve)); assert.deepEqual(loop.states(), ['sending']);
  hang = false; await loop.start().sendPending(); assert.deepEqual(loop.states(), ['sent']);
  assert.equal(sent.length, 2); assert.notEqual(sent[0].mailId, sent[1].mailId); assert.notEqual(sent[0].code, sent[1].code);
});

test('many codes that nobody used are logged once a day, without an address, and ordinary use is not', async t => {
  const events = [], s = await setup(t, { mailbox: { logger: event => events.push(event) } }), b = s.browser(), store = createSignInCodes({ db: s.db, now: s.now, config: SIGN_IN_CONFIG });
  const unused = () => events.filter(({ event }) => event === 'sign_in_mail_unused'), codes = () => s.db.prepare('SELECT codes FROM justup_sign_in_unused').get()?.codes ?? 0;
  const code = async (who, email) => { assert.equal((await who.request(email)).status, 202); return s.mailbox.codeFor(email); };
  await b.session();
  // A second code for one address, and a code that is used, are ordinary.
  await code(b, EMAIL); assert.equal((await b.confirm(await code(b, EMAIL))).status, 201); assert.equal(codes(), 0);
  // One browser that goes from address to address hides nothing.
  const c = s.browser('192.0.2.77'); await c.session();
  for (let i = 0; i < 9; i++) await code(c, `made-up-${i}@example.test`);
  assert.equal(codes(), 8);
  s.advance(CODE_TTL_MS); store.cleanup(); assert.equal(codes(), 9);
  await s.mailbox.mailer.sendPending(); assert.deepEqual(unused(), []);
  await code(c, 'made-up-9@example.test'); s.advance(CODE_TTL_MS); store.cleanup();
  for (let i = 0; i < 3; i++) await s.mailbox.mailer.sendPending();
  assert.deepEqual(unused(), [{ event: 'sign_in_mail_unused', period: '2026-12-22', unused: 10, sends: 12 }]);
  s.advance(48 * HOUR); store.cleanup(); assert.equal(codes(), 0);
});

test('a mail that never leaves is logged without its address', async t => {
  const loop = mailLoop(t, async () => { throw new Error('reader-0@example.test rejected'); });
  await loop.mailer.sendPending(); assert.deepEqual(loop.states(), ['failed']); assert.deepEqual(loop.events, [{ event: 'sign_in_mail_failed', reason: 'provider_unavailable' }]);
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
  const live = databaseFile(join(dir, 'live.sqlite'), { now: () => START }), s = await setup(t, { config: { dbPath: live } }), b = s.browser(), restored = join(dir, 'restored.sqlite'); await b.signIn(); await b.request(); await s.mailbox.codeFor(EMAIL);
  s.db.prepare('VACUUM INTO ?').run(restored); await prepareRestoredDatabase({ plusOpenedAt: FREE_WEEK_CONFIG.plusOpenedAt, dbPath: restored, journalPath: deletionJournalPath(live), now: s.now });
  const db = new DatabaseSync(restored); t.after(() => db.close());
  for (const [table, left] of [['justup_sign_in_challenges', 0], ['auth_sessions', 0], ['auth_accounts', 1]]) assert.equal(db.prepare(`SELECT count(*) n FROM ${table}`).get().n, left, table);
});

test('restore preparation counts half of each mail limit as used, or more if the backup says so', async t => {
  const { db, mailer } = mailLoop(t, async () => {}, { rows: 1 }); await mailer.sendPending();
  const usage = () => Object.fromEntries(db.prepare('SELECT period,sends FROM justup_sign_in_mail_usage').all().map(row => [row.period, row.sends]));
  prepareRestoredSignIn(db, START + 24 * HOUR);
  assert.deepEqual(usage(), { '2026-12-22': 1, '2026-12-23': 500, '2026-12': 15_500 });
  db.exec("UPDATE justup_sign_in_mail_usage SET sends=700 WHERE period='2026-12-23'"); prepareRestoredSignIn(db, START + 24 * HOUR);
  assert.equal(usage()['2026-12-23'], 700);
});

test('the free week ends in a living session, which ends 30 days after the sign-in however much it is used', async t => {
  const s = await setup(t), b = s.browser(), day = 86_400_000, start = s.now();
  const signedIn = await b.signIn(), session = async () => (await b.session()).body;
  assert.equal(signedIn.body.expiresAt, new Date(start + 30 * day).toISOString());
  assert.match(signedIn.cookies.find(value => value.startsWith('__Host-justup_session=')), /; Max-Age=2592000$/);
  s.advance(7 * day - 1); assert.deepEqual([(await session()).access.kind, (await session()).access.fullAccess], ['free', true]);
  s.advance(1); const ended = await session();
  assert.deepEqual(ended.user, signedIn.body.user); assert.equal(ended.expiresAt, signedIn.body.expiresAt);
  assert.deepEqual([ended.access.kind, ended.access.ended, ended.access.fullAccess, ended.access.description], ['expired', 'free_period', false, 'Your free period has ended.']);
  s.advance(23 * day - 1); assert.deepEqual((await session()).user, signedIn.body.user);
  s.advance(1); assert.equal((await session()).user, null);
  // A new sign-in after that is no new week either.
  const again = await b.signIn(); assert.equal(again.status, 200); assert.equal(again.body.access.kind, 'expired');
});
