// The check that a person asks for a sign-in code: what the API accepts from the Worker, what it refuses, and which
// browsers need no check. The real Worker stands in front of the real API; Cloudflare is a function. Nothing leaves the machine.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { Socket } from 'node:net';
import test from 'node:test';
import { createHandler } from '../deploy/frontend/worker.mjs';
import { createKnownBrowsers, KNOWN_BROWSER_TTL_MS } from './known-browser.mjs';
import { createApplication } from './main.mjs';
import { createPersonCheck } from './person-check.mjs';
import { syntheticPolicyProof } from './policy-test-fixtures.mjs';
import { createCodeMailbox, SIGN_IN_CONFIG } from './sign-in-test-helper.mjs';

const ORIGIN = 'https://justup.example', API = 'https://api.justup.example', SECRET = Buffer.alloc(32, 7).toString('base64url');
const START = Date.parse('2026-12-22T09:00:00Z'), CODE_KEY = SIGN_IN_CONFIG.signInCodeKey, SITE_KEY = 'synthetic-site-key-value', HOUR_MS = 3_600_000;
const refused = { code: 'person_check_required', status: 403 }, unavailable = { code: 'person_check_unavailable', status: 503 };
const digest = token => createHash('sha256').update(token).digest('base64url');
const good = { success: true, hostname: 'justup.example', action: 'sign_in_code' };

const browsersOf = () => ({ secret: Buffer.alloc(16, 1), knownFrom: 0 });
function rules() {
  let time = START; const events = [];
  const check = createPersonCheck({ now: () => time, report: event => events.push(event), browsersOf, config: { allowedOrigin: ORIGIN, signInCodeKey: CODE_KEY, trustedIngressSecret: SECRET } });
  // What the Worker passes on for this token, unless told otherwise.
  const admit = (token, result = { token: digest(String(token)), ...good }, more = {}) => check.admit({ check: check.read(JSON.stringify({ siteKey: SITE_KEY, result })), email: 'reader@example.test', token, ...more });
  return { check, events, admit, advance: ms => { time += ms; } };
}

test('only a confirmed token for this site and this action passes, and the answer has to be about that token', () => {
  const s = rules(); s.admit('good');
  for (const token of [undefined, null, '', 7, {}, ['good'], 'x'.repeat(2049), 'to ken', 'token\n', 'tök']) assert.throws(() => s.admit(token), refused, JSON.stringify(token));
  for (const change of [{ success: false }, { success: 'true' }, { action: 'other' }, { action: null }, { token: digest('another') }, { token: undefined }])
    assert.throws(() => s.admit('token', { token: digest('token'), ...good, ...change }), refused, JSON.stringify(change));
  assert.throws(() => s.admit('token', null), refused); s.admit('token');
});

test('a token works once', () => {
  const s = rules(); s.admit('token'); assert.throws(() => s.admit('token'), refused);
  s.advance(299_999); assert.throws(() => s.admit('token'), refused); s.admit('another');
});

test('a fault is told apart from a refusal, reported once an hour and shown by health until a check works', () => {
  const s = rules(), header = s.check.read(JSON.stringify({ siteKey: SITE_KEY })), fault = reason => s.admit('token', { token: digest('token'), success: false, fault: reason });
  assert.deepEqual(s.check.health(header, true), { ok: true, reason: null });
  // One fault is no alarm, two in a row are.
  assert.throws(() => fault('no_answer'), unavailable); assert.equal(s.check.health(header, true).ok, true); s.admit('between');
  assert.throws(() => fault('no_answer'), unavailable); assert.equal(s.check.health(header, true).ok, true); s.events.splice(0); s.advance(HOUR_MS);
  for (const reason of ['no_answer', 'invalid-input-secret']) {
    assert.throws(() => fault(reason), unavailable); assert.throws(() => fault(reason), unavailable);
    assert.deepEqual(s.events.splice(0), [{ event: 'person_check_unavailable', reason }]); assert.deepEqual(s.check.health(header, true), { ok: false, reason });
  }
  s.admit('works'); s.events.splice(0);
  // A wrong host name is our own fault. A made-up token ends another fault, but not this one. Only a fault of our keys takes its place.
  const junk = () => assert.throws(() => s.admit('junk', { token: digest('junk'), success: false, fault: null }), refused);
  assert.throws(() => fault('no_answer'), unavailable); junk(); assert.throws(() => fault('no_answer'), unavailable); assert.equal(s.check.health(header, true).ok, true); junk();
  for (const hostname of ['www.justup.example', null]) { assert.throws(() => s.admit('foreign', { token: digest('foreign'), ...good, hostname }), unavailable); junk(); }
  assert.deepEqual(s.check.health(header, true), { ok: false, reason: 'other_host' }); assert.equal(s.events.filter(({ reason }) => reason === 'other_host').length, 1);
  assert.throws(() => fault('no_answer'), unavailable); junk(); assert.equal(s.check.health(header, true).reason, 'other_host');
  for (const reason of ['invalid-input-secret', 'missing-input-secret']) {
    assert.throws(() => fault(reason), unavailable); assert.equal(s.check.health(header, true).reason, reason);
    assert.throws(() => s.admit('foreign', { token: digest('foreign'), ...good, hostname: null }), unavailable); assert.equal(s.check.health(header, true).reason, 'other_host');
  }
  s.admit('again'); assert.deepEqual(s.check.health(header, true), { ok: true, reason: null });
  s.advance(HOUR_MS); assert.throws(() => fault('no_answer'), unavailable); assert.equal(s.events.at(-1).reason, 'no_answer');
  s.advance(HOUR_MS); assert.equal(s.check.health(header, true).ok, true);
});

test('without keys at the Worker nobody new passes, and health says so while sign-in is open', () => {
  const s = rules();
  for (const header of [undefined, '', 'no json', '{}', '{"siteKey":7}', 'null']) assert.equal(s.check.read(header), null);
  assert.equal(s.check.page(null, undefined), null); assert.throws(() => s.check.admit({ check: null, email: 'reader@example.test', token: 'token' }), unavailable);
  assert.deepEqual(s.events, [{ event: 'person_check_unavailable', reason: 'not_configured' }]);
  assert.deepEqual(s.check.health(null, true), { ok: false, reason: 'not_configured' }); assert.deepEqual(s.check.health(null, false), { ok: true, reason: 'not_configured' });
  const knownToken = s.check.known.issue('reader@example.test').token, owner = more => s.check.admit({ check: null, email: 'reader@example.test', codesLeft: () => true, ...more });
  assert.deepEqual(owner({ knownToken }), { known: true, unchecked: true }); assert.deepEqual(owner({ signedIn: true }), { known: false, unchecked: true });
  for (const more of [{ knownToken }, { signedIn: true }]) assert.throws(() => owner({ ...more, codesLeft: () => false }), unavailable);
});

test('an API without an ingress secret believes no header', () => {
  const check = createPersonCheck({ config: { allowedOrigin: ORIGIN, signInCodeKey: CODE_KEY } });
  assert.equal(check.read(JSON.stringify({ siteKey: SITE_KEY, result: { token: digest('t'), ...good } })), null);
});

test('a known browser is recognised for its own address until its time is over, and its cookie names nobody', () => {
  let time = START; const now = () => time, browsers = createKnownBrowsers({ key: CODE_KEY, now, browsersOf }), { token, expiresAt } = browsers.issue('Reader@example.test');
  assert.match(token, /^[A-Za-z0-9_-]{43}$/); assert.equal(expiresAt, START + KNOWN_BROWSER_TTL_MS);
  assert.ok(!Buffer.from(token, 'base64url').toString('latin1').includes('reader'));
  assert.equal(browsers.recognises(token, 'reader@example.test'), true);
  for (const email of ['other@example.test', 'not an address', undefined]) assert.equal(browsers.recognises(token, email), false);
  assert.equal(createKnownBrowsers({ key: 'another-key-of-thirty-two-characters', now, browsersOf }).recognises(token, 'reader@example.test'), false);
  const later = Buffer.from(token, 'base64url'); later.writeUInt32BE(later.readUInt32BE(0) - 1); assert.equal(browsers.recognises(later.toString('base64url'), 'reader@example.test'), false);
  for (const value of [undefined, null, '', 'x'.repeat(42), 'A'.repeat(43)]) { assert.equal(browsers.remembered(value), false); assert.equal(browsers.recognises(value, 'reader@example.test'), false); }
  assert.equal(browsers.recognises('x'.repeat(43), 'reader@example.test'), false, 'an invented end proves nothing');
  time = START - HOUR_MS; assert.equal(browsers.recognises(token, 'reader@example.test'), true, 'also after the clock was set back');
  time = expiresAt; assert.equal(browsers.remembered(token), false); assert.equal(browsers.recognises(token, 'reader@example.test'), false);
  const none = createKnownBrowsers({ key: undefined, now, browsersOf }); assert.equal(none.issue('reader@example.test'), null); assert.equal(none.recognises(token, 'reader@example.test'), false);
});

// A browser, the Worker and the API. `cloudflare(token)` answers like Cloudflare; `asked` holds what it was asked.
async function site(t, { keys = true, cloudflare = () => ({ ...good, 'error-codes': [] }), rateLimits = { mutation: 100, mutationGuest: 100, unchecked: 100 }, plan = {} } = {}) {
  const app = await createApplication({ config: { dbPath: ':memory:', allowedOrigin: ORIGIN, sourceCommit: 'a'.repeat(40), buildIdentity: 'b'.repeat(64), policiesReviewed: true, policyVersion: 'v1',
    privacyUrl: `${ORIGIN}/privacy.html`, usageUrl: `${ORIGIN}/usage.html`, policyAssetProof: syntheticPolicyProof({ origin: ORIGIN, sourceCommit: 'a'.repeat(40), version: 'v1' }), ...SIGN_IN_CONFIG, trustedIngressSecret: SECRET, rateLimits } });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => { app.server.closeAllConnections(); return app.close(); });
  const { port } = app.server.address(), mailbox = createCodeMailbox({ db: app.store.db, ...plan }), asked = [], jar = new Map(); let csrf;
  const upstream = async (url, { method, headers, body }) => {
    if (new URL(url).hostname === 'challenges.cloudflare.com') { const sent = JSON.parse(body); asked.push(sent); return Response.json(cloudflare(sent.response)); }
    const content = Buffer.from(await new Response(body).arrayBuffer());
    return new Promise((resolve, reject) => {
      const { pathname, search } = new URL(url), sent = httpRequest({ host: '127.0.0.1', port, path: pathname + search, method, headers: Object.fromEntries(headers) }, async reply => {
        const chunks = []; for await (const chunk of reply) chunks.push(chunk);
        const received = new Headers(); for (let at = 0; at < reply.rawHeaders.length; at += 2) received.append(reply.rawHeaders[at], reply.rawHeaders[at + 1]);
        resolve(new Response(Buffer.concat(chunks), { status: reply.statusCode, headers: received }));
      });
      sent.on('error', reject); sent.end(content);
    });
  };
  const env = { DEPLOYMENT_MODE: 'preview', PUBLIC_ORIGIN: ORIGIN, API_ORIGIN: API, API_INGRESS_SECRET: SECRET, ...(keys ? { TURNSTILE_SITE_KEY: SITE_KEY, TURNSTILE_SECRET_KEY: 'synthetic-secret-key-value' } : {}) };
  const worker = createHandler(upstream);
  async function call(method, path, body, headers = {}) {
    const text = body && JSON.stringify(body);
    // A stream would not have a length here; browsers send one for every JSON body.
    const response = await worker(new Request(`${ORIGIN}/api/v1${path}`, { method, body: text, headers: { 'CF-Connecting-IP': '192.0.2.1', Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '),
      ...(method === 'GET' ? {} : { Origin: ORIGIN, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' }), ...(text ? { 'Content-Length': String(Buffer.byteLength(text)) } : {}), ...headers } }), env);
    const cookies = response.headers.getSetCookie();
    for (const value of cookies) { const [pair] = value.split(';'), at = pair.indexOf('='); if (/Max-Age=0$/.test(value)) jar.delete(pair.slice(0, at)); else jar.set(pair.slice(0, at), pair.slice(at + 1)); }
    const json = await response.json(); csrf = json.csrfToken ?? csrf;
    return { status: response.status, body: json, code: json.error?.code, cookies };
  }
  const session = async () => (await call('GET', '/session')).body.authentication;
  const request = (email, personCheck, headers) => call('POST', '/auth/code', { email, acceptance: { usageVersion: 'v1', locale: 'en', adultAndCapable: true }, ...(personCheck === undefined ? {} : { personCheck }) }, headers);
  const waiting = () => app.store.db.prepare('SELECT count(*) AS n FROM justup_sign_in_challenges').get().n;
  const signIn = async (email, token) => { assert.equal((await request(email, token)).status, 202); return call('POST', '/auth/session', { code: await mailbox.codeFor(email) }); };
  return { app, asked, call, jar, session, request, waiting, signIn, mailbox };
}

test('no code is queued without a good token, and the refusal is the same with and without an account', async t => {
  const s = await site(t, { cloudflare: token => token === 'forged' ? { success: false, 'error-codes': ['invalid-input-response'] } : good }); s.app.auth.signIn({ email: 'member@example.test' });
  assert.deepEqual((await s.session()).personCheck, { siteKey: SITE_KEY, action: 'sign_in_code', required: true });
  for (const token of [undefined, 'forged']) {
    const shapes = [];
    for (const email of ['member@example.test', 'stranger@example.test']) { const reply = await s.request(email, token); assert.equal(reply.status, 403); shapes.push({ ...reply.body.error, requestId: null, cookies: reply.cookies }); }
    assert.deepEqual(shapes[0], shapes[1]); assert.equal(shapes[0].code, 'person_check_required');
  }
  assert.equal(s.waiting(), 0); assert.equal((await s.request('stranger@example.test', 'token-1')).status, 202); assert.equal(s.waiting(), 1);
  // Cloudflare learns the token and nothing about the reader.
  assert.deepEqual(s.asked.at(-1), { secret: 'synthetic-secret-key-value', response: 'token-1' });
  assert.equal((await s.request('another@example.test', 'token-1')).status, 403);
});

test('a browser cannot bring its own answer', async t => {
  const s = await site(t), own = { 'X-Justup-Person-Check': JSON.stringify({ siteKey: SITE_KEY, result: { token: digest('mine'), ...good } }) }; await s.session();
  assert.equal((await s.request('reader@example.test', undefined, own)).code, 'person_check_required');
  const closed = await site(t, { keys: false }); await closed.session();
  assert.equal((await closed.request('reader@example.test', 'mine', own)).code, 'person_check_unavailable'); assert.equal(closed.waiting(), 0);
});

test('after a sign-in the browser needs no check for that address, also signed out; deleting the account ends it', async t => {
  // One site gets nine codes a day without a check.
  const s = await site(t, { plan: { maxDaily: 44, maxMonthly: 620, alertReserveDaily: 4, alertReserveMonthly: 124 } }); await s.session();
  const signedIn = await s.signIn('reader@example.test', 'token-1');
  const cookie = signedIn.cookies.find(value => value.startsWith('__Host-justup_known='));
  for (const flag of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/']) assert.ok(cookie.includes(flag));
  assert.ok(Number(/Max-Age=(\d+)$/.exec(cookie)[1]) > 179 * 86_400);
  assert.equal(signedIn.body.authentication.personCheck.required, false);
  await s.call('POST', '/session/logout', {}); assert.equal((await s.session()).personCheck.required, false);
  // One sign-in does not open the way to other people's addresses.
  assert.equal((await s.request('stranger@example.test')).code, 'person_check_required'); assert.equal(s.waiting(), 0);
  await s.signIn('reader@example.test'); await s.session();
  // Deleting the account asks for no check while the site has codes without one left, and the browser is unknown afterwards.
  const deletion = async body => { const { status, code } = await s.call('POST', '/account/deletion-code', body); return code ?? status; };
  for (let i = 0; i < 4; i++) { assert.equal((await s.request('reader@example.test')).status, 202); assert.equal(await deletion({}), 202); }
  assert.equal(await deletion({}), 'person_check_required'); assert.equal(s.asked.length, 1);
  assert.equal(await deletion({ personCheck: 'token-2' }), 202); assert.equal(await deletion({ personCheck: 'token-2', email: 'other@example.test' }), 'invalid_input');
  assert.equal((await s.call('DELETE', '/account', { code: await s.mailbox.codeFor() })).status, 200);
  assert.equal(s.jar.has('__Host-justup_known'), false); assert.equal((await s.session()).personCheck.required, true);
});

test('a known-browser cookie counts from a time of its account, in whole seconds', () => {
  let knownFrom = 0, time = START + 400; const email = 'reader@example.test', browsers = createKnownBrowsers({ key: CODE_KEY, now: () => time, browsersOf: () => ({ ...browsersOf(), knownFrom }) });
  const { token } = browsers.issue(email); time += HOUR_MS;
  for (const [from, expected] of [[START - 1, true], [START + 400, true], [START + 999, true], [START + 1000, false]]) { knownFrom = from; assert.equal(browsers.recognises(token, email), expected, String(from - START)); }
  // It counts from the start of the session it came with.
  assert.equal(browsers.recognises(browsers.issue(email, START + 400).token, email), false); assert.equal(browsers.recognises(browsers.issue(email).token, email), true);
});

test('the cookies of an account count neither for another one nor after its deletion or a restore', async t => {
  const s = await site(t), { auth } = s.app; await s.session();
  const signedIn = await s.signIn('reader@example.test', 'token-1'); await s.session();
  auth.logoutOthers(auth.signIn({ email: 'other@example.test' }).token);
  await s.call('POST', '/session/logout', {}); await s.session(); assert.equal((await s.request('reader@example.test')).status, 202);
  // An old cookie counts neither for a deleted account nor for a later one with the same address, nor after a restore.
  const known = createKnownBrowsers({ key: CODE_KEY, browsersOf: auth.browsersOf }), cookie = known.issue('reader@example.test').token, email = 'reader@example.test';
  assert.equal(known.recognises(cookie, 'Reader@Example.test'), true);
  auth.finishDeletion(signedIn.body.user.id); assert.equal(known.recognises(cookie, email), false); assert.equal(known.issue(email), null);
  auth.signIn({ email }); assert.equal(known.recognises(cookie, email), false);
  const again = known.issue(email).token; auth.invalidateAllSessions(); assert.equal(known.recognises(again, email), false);
});

test('without keys sign-in is closed for unknown browsers and open for known ones', async t => {
  const s = await site(t, { keys: false }), closed = await s.session();
  assert.equal(closed.codesEnabled, false); assert.equal(closed.personCheck, null);
  assert.deepEqual((await s.call('GET', '/health')).body.personCheck, { ok: false, reason: 'not_configured' });
  assert.equal((await s.request('reader@example.test', 'token')).code, 'person_check_unavailable'); assert.equal(s.waiting(), 0);
  const { auth } = s.app; auth.signIn({ email: 'reader@example.test' });
  s.jar.set('__Host-justup_known', createKnownBrowsers({ key: CODE_KEY, browsersOf: auth.browsersOf }).issue('reader@example.test').token);
  assert.equal((await s.session()).codesEnabled, true); assert.equal((await s.request('reader@example.test')).status, 202);
});

test('a request that only lacks the check has a limit of its own', async t => {
  const s = await site(t, { rateLimits: { mutationGuest: 6 } }); await s.session();
  for (let count = 0; count < 12; count++) assert.equal((await s.request(`other-${count}@example.test`)).code, 'person_check_required');
  assert.equal((await s.request('other@example.test')).status, 429);
  // The six sign-in requests of a minute are still there, and a bad token counts as one.
  for (let count = 0; count < 5; count++) assert.equal((await s.request(`reader-${count}@example.test`, `token-${count}`)).status, 202);
  assert.equal((await s.request('reader@example.test', 'token-0')).status, 403); assert.equal((await s.request('reader@example.test', 'token-9')).status, 429);
});

test('the API opens no connection when it is asked for a code, as its unit demands', async t => {
  assert.match(readFileSync(new URL('../deploy/host/justup-preview-api.service', import.meta.url), 'utf8'), /^IPAddressDeny=any$/mu);
  const s = await site(t), { port } = s.app.server.address(), targets = [], { connect } = Socket.prototype, { fetch } = globalThis;
  Socket.prototype.connect = function (...args) { targets.push(args.flat()[0]?.port); return connect.apply(this, args); };
  globalThis.fetch = () => { targets.push('fetch'); throw new Error('The API may not call out.'); };
  try { await s.session(); await s.signIn('reader@example.test', 'token'); await s.call('GET', '/health'); } finally { Socket.prototype.connect = connect; globalThis.fetch = fetch; }
  assert.ok(targets.length); assert.deepEqual([...new Set(targets)], [port]);
});
