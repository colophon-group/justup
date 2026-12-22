// The check that a person asks for a sign-in code: what is asked of Cloudflare, what is refused, and which browsers need
// no check. Cloudflare is a function here; nothing leaves the process.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createKnownBrowsers, KNOWN_BROWSER_TTL_MS } from './known-browser.mjs';
import { configFromEnv, createApplication } from './main.mjs';
import { createPersonCheck, TEST_PERSON_CHECK, TEST_TOKEN } from './person-check.mjs';
import { syntheticPolicyProof } from './policy-test-fixtures.mjs';
import { createCodeMailbox, SIGN_IN_CONFIG } from './sign-in-test-helper.mjs';

const ORIGIN = 'https://justup.example', START = Date.parse('2026-12-22T09:00:00Z'), CODE_KEY = SIGN_IN_CONFIG.signInCodeKey;
const good = { success: true, hostname: 'justup.example', action: 'sign_in_code', 'error-codes': [] };
const refused = { code: 'person_check_required', status: 403 }, unavailable = { code: 'person_check_unavailable', status: 503 };

function setup({ answer = () => Response.json(good), ...config } = {}) {
  let time = START; const asked = [], events = [];
  const check = createPersonCheck({ now: () => time, report: event => events.push(event), config: { allowedOrigin: ORIGIN, signInCodeKey: CODE_KEY,
    personCheck: { siteKey: 'synthetic-site-key-value', secretKey: 'synthetic-secret-key-value', fetch: async (url, options) => { asked.push({ url, options, body: JSON.parse(options.body) }); return answer(); } }, ...config } });
  return { check, asked, events, advance: ms => { time += ms; }, admit: (token, knownToken, email = 'reader@example.test') => check.admit({ token, knownToken, email }) };
}

test('Cloudflare is asked once for each token, and gets nothing about the reader', async () => {
  const s = setup(); await s.admit('token-1');
  assert.equal(s.asked.length, 1); assert.equal(s.asked[0].url, 'https://challenges.cloudflare.com/turnstile/v0/siteverify');
  assert.deepEqual(s.asked[0].body, { secret: 'synthetic-secret-key-value', response: 'token-1' });
  assert.ok(s.asked[0].options.signal instanceof AbortSignal); assert.deepEqual(s.events, []);
});

test('a missing, malformed, refused or foreign token is refused, and only a well-formed one is sent on', async () => {
  const s = setup();
  for (const token of [undefined, null, '', 7, {}, 'x'.repeat(2049)]) await assert.rejects(s.admit(token), refused);
  assert.equal(s.asked.length, 0);
  for (const answer of [{ success: false, 'error-codes': ['invalid-input-response'] }, { success: false, 'error-codes': ['timeout-or-duplicate'] }, { success: false },
    { ...good, action: 'other' }, { ...good, action: undefined }, { ...good, hostname: 'www.justup.example' }, { ...good, hostname: undefined }])
    await assert.rejects(setup({ answer: () => Response.json(answer) }).admit('token'), refused, JSON.stringify(answer));
});

test('a token works once, also for two requests at the same time', async () => {
  const s = setup(), results = await Promise.allSettled([s.admit('token'), s.admit('token')]);
  assert.deepEqual(results.map(result => result.status).sort(), ['fulfilled', 'rejected']); assert.equal(s.asked.length, 1);
  await assert.rejects(s.admit('token'), refused); await s.admit('another');
});

test('no usable answer from Cloudflare refuses the request and is reported at most once an hour', async () => {
  const answers = [() => { throw new Error('offline'); }, () => new Response('<html>', { status: 502 }), () => Response.json([]), () => Response.json({ success: false, 'error-codes': ['internal-error'] })];
  for (const answer of answers) {
    const s = setup({ answer }); await assert.rejects(s.admit('a'), unavailable); await assert.rejects(s.admit('b'), unavailable);
    assert.deepEqual(s.events.map(event => event.reason), ['internal-error']);
    s.advance(3_600_000); await assert.rejects(s.admit('c'), unavailable); assert.equal(s.events.length, 2);
  }
  const wrong = setup({ answer: () => Response.json({ success: false, 'error-codes': ['invalid-input-secret'] }) });
  await assert.rejects(wrong.admit('a'), unavailable); assert.equal(wrong.events[0].reason, 'invalid-input-secret');
  assert.ok(!JSON.stringify(wrong.events).includes('synthetic'));
});

test('without keys the start is reported and an unknown browser is refused', async () => {
  const s = setup({ personCheck: undefined });
  assert.match(s.events[0].reason, /TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY are not set/); assert.equal(s.check.page(undefined), null);
  await assert.rejects(s.admit('token'), unavailable);
  await s.admit(undefined, s.check.known.issue('reader@example.test').token);
});

test('the environment gives both keys, or none while sign-in is closed, and test keys only to a local run', () => {
  const site = 'example-site-key-value', secret = 'example-secret-key-value', read = env => configFromEnv({ JUSTUP_TRUSTED_INGRESS_SECRET: 'A'.repeat(43), ...env }).personCheck;
  assert.equal(read({}), undefined); assert.deepEqual(read({ TURNSTILE_SITE_KEY: site, TURNSTILE_SECRET_KEY: secret }), { siteKey: site, secretKey: secret });
  for (const env of [{ TURNSTILE_SITE_KEY: site }, { TURNSTILE_SECRET_KEY: secret }, { TURNSTILE_SITE_KEY: site, TURNSTILE_SECRET_KEY: '' }]) assert.throws(() => read(env), /TURNSTILE_/);
  const open = { JUSTUP_POLICIES_REVIEWED: 'true', JUSTUP_POLICY_LOCALES: '{}' };
  assert.equal(read({ JUSTUP_POLICIES_REVIEWED: 'false' }), undefined); assert.throws(() => read(open), /TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY are required/);
  assert.deepEqual(read({ ...open, TURNSTILE_SITE_KEY: site, TURNSTILE_SECRET_KEY: secret }), { siteKey: site, secretKey: secret });
  for (const env of [{ TURNSTILE_SITE_KEY: site }, { TURNSTILE_SECRET_KEY: secret }]) assert.throws(() => read({ ...open, ...env }), /TURNSTILE_/);
  const keys = { TURNSTILE_SITE_KEY: TEST_PERSON_CHECK.siteKey, TURNSTILE_SECRET_KEY: TEST_PERSON_CHECK.secretKey };
  assert.throws(() => read(keys), /test key/); assert.throws(() => read({ ...keys, TURNSTILE_SITE_KEY: site }), error => /TURNSTILE_SECRET_KEY is a test key/.test(error.message) && !error.message.includes(keys.TURNSTILE_SECRET_KEY));
  assert.deepEqual(read({ ...keys, JUSTUP_ALLOW_LOCAL_HTTP: 'true' }), TEST_PERSON_CHECK);
});

test('a known browser is recognised for its own address until its time is over, and its cookie names nobody', () => {
  let time = START; const now = () => time, browsers = createKnownBrowsers({ key: CODE_KEY, now }), { token, expiresAt } = browsers.issue('Reader@example.test');
  assert.match(token, /^[A-Za-z0-9_-]{43}$/); assert.equal(expiresAt, START + KNOWN_BROWSER_TTL_MS);
  assert.ok(!Buffer.from(token, 'base64url').toString('latin1').includes('reader'));
  assert.equal(browsers.recognises(token, 'reader@example.test'), true);
  for (const email of ['other@example.test', 'not an address', undefined]) assert.equal(browsers.recognises(token, email), false);
  assert.equal(createKnownBrowsers({ key: 'another-key-of-thirty-two-characters', now }).recognises(token, 'reader@example.test'), false);
  const later = Buffer.from(token, 'base64url'); later.writeUInt32BE(later.readUInt32BE(0) - 1); assert.equal(browsers.recognises(later.toString('base64url'), 'reader@example.test'), false);
  for (const value of [undefined, null, '', 'x'.repeat(43), 'A'.repeat(43)]) { assert.equal(browsers.remembered(value), false); assert.equal(browsers.recognises(value, 'reader@example.test'), false); }
  time = expiresAt; assert.equal(browsers.remembered(token), false); assert.equal(browsers.recognises(token, 'reader@example.test'), false);
  const none = createKnownBrowsers({ key: undefined, now }); assert.equal(none.issue('reader@example.test'), null); assert.equal(none.recognises(token, 'reader@example.test'), false);
});

async function application(t, config = {}) {
  const app = await createApplication({ config: { dbPath: ':memory:', allowedOrigin: ORIGIN, sourceCommit: 'a'.repeat(40), buildIdentity: 'b'.repeat(64), policiesReviewed: true, policyVersion: 'v1',
    privacyUrl: `${ORIGIN}/privacy.html`, usageUrl: `${ORIGIN}/usage.html`, policyAssetProof: syntheticPolicyProof({ origin: ORIGIN, sourceCommit: 'a'.repeat(40), version: 'v1' }), ...SIGN_IN_CONFIG, rateLimits: { auth: 100 }, ...config } });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => { app.server.closeAllConnections(); return app.close(); });
  const mailbox = createCodeMailbox({ db: app.store.db }), base = `http://127.0.0.1:${app.server.address().port}/api/v1`, jar = new Map(); let csrf;
  async function call(method, path, body) {
    const response = await fetch(base + path, { method, headers: { Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '), ...(method === 'GET' ? {} : { Origin: ORIGIN, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' }) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const cookies = response.headers.getSetCookie();
    for (const value of cookies) { const [pair] = value.split(';'), at = pair.indexOf('='); if (/Max-Age=0$/.test(value)) jar.delete(pair.slice(0, at)); else jar.set(pair.slice(0, at), pair.slice(at + 1)); }
    const json = await response.json(); csrf = json.csrfToken ?? csrf;
    return { status: response.status, body: json, code: json.error?.code, cookies };
  }
  const session = async () => (await call('GET', '/session')).body.authentication;
  const request = (email, personCheck) => call('POST', '/auth/code', { email, acceptance: { usageVersion: 'v1', locale: 'en', adultAndCapable: true }, ...(personCheck === undefined ? {} : { personCheck }) });
  const waiting = () => app.store.db.prepare('SELECT count(*) AS n FROM justup_sign_in_challenges').get().n;
  const signIn = async (email, token) => { assert.equal((await request(email, token)).status, 202); return call('POST', '/auth/session', { code: await mailbox.codeFor(email) }); };
  return { app, call, jar, session, request, waiting, signIn, mailbox };
}

test('no code is queued without a good token, and the refusal is the same with and without an account', async t => {
  const s = await application(t); s.app.auth.signIn({ email: 'member@example.test' });
  assert.deepEqual((await s.session()).personCheck, { siteKey: TEST_PERSON_CHECK.siteKey, action: 'sign_in_code', required: true });
  for (const token of [undefined, 'forged']) {
    const shapes = [];
    for (const email of ['member@example.test', 'stranger@example.test']) { const reply = await s.request(email, token); assert.equal(reply.status, 403); shapes.push({ ...reply.body.error, requestId: null, cookies: reply.cookies }); }
    assert.deepEqual(shapes[0], shapes[1]); assert.equal(shapes[0].code, 'person_check_required');
  }
  assert.equal(s.waiting(), 0); assert.equal((await s.request('stranger@example.test', TEST_TOKEN)).status, 202); assert.equal(s.waiting(), 1);
});

test('after a sign-in the browser needs no check for that address, also signed out; deleting the account ends it', async t => {
  const s = await application(t); await s.session();
  const signedIn = await s.signIn('reader@example.test', TEST_TOKEN);
  const cookie = signedIn.cookies.find(value => value.startsWith('__Host-justup_known='));
  for (const flag of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/']) assert.ok(cookie.includes(flag));
  assert.ok(Number(/Max-Age=(\d+)$/.exec(cookie)[1]) > 179 * 86_400);
  assert.equal(signedIn.body.authentication.personCheck.required, false);
  await s.call('POST', '/session/logout', {}); assert.equal((await s.session()).personCheck.required, false);
  // One sign-in does not open the way to other people's addresses.
  assert.equal((await s.request('stranger@example.test')).code, 'person_check_required'); assert.equal(s.waiting(), 0);
  await s.signIn('reader@example.test'); await s.session();
  // Deleting the account asks for no check, and its browser is unknown afterwards.
  assert.equal((await s.call('POST', '/account/deletion-code', {})).status, 202);
  assert.equal((await s.call('DELETE', '/account', { code: await s.mailbox.codeFor() })).status, 200);
  assert.equal(s.jar.has('__Host-justup_known'), false); assert.equal((await s.session()).personCheck.required, true);
});

test('without keys sign-in is closed for unknown browsers and open for known ones', async t => {
  const s = await application(t, { personCheck: undefined }), closed = await s.session();
  assert.equal(closed.codesEnabled, false); assert.equal(closed.personCheck, null);
  assert.equal((await s.request('reader@example.test', TEST_TOKEN)).code, 'person_check_unavailable'); assert.equal(s.waiting(), 0);
  s.jar.set('__Host-justup_known', createKnownBrowsers({ key: CODE_KEY }).issue('reader@example.test').token);
  assert.equal((await s.session()).codesEnabled, true); assert.equal((await s.request('reader@example.test')).status, 202);
});
