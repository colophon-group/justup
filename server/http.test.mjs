import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { applySchema } from './schema.mjs';
import { createHandler } from './http.mjs';
import { localPersonCheck, TEST_SITE_KEY, TEST_TOKEN } from './local-providers.mjs';
import { createPersonCheck } from './person-check.mjs';
import { syntheticPolicyProof } from './policy-test-fixtures.mjs';
import { createTasks } from './tasks.mjs';
const ORIGIN = 'https://preview.example.org';
async function setup(t, options = {}) {
  const token = 'a'.repeat(43), account = { id: 'account-a', email: 'tester@example.test' };
  let signedIn = false, mutations = 0;
  const auth = {
    cleanup: () => ({}),
    acceptPolicy: () => null,
    session: (value) => value === token && signedIn ? { account, expiresAt: Date.now() + 60_000, access: { kind: 'account', fullAccess: true, legacy: false, billingEnabled: false, until: null } } : null,
    signIn: (proof, { consume }) => { consume(); signedIn = true; mutations++; return { account, token, expiresAt: Date.now() + 60_000, created: false }; },
    logout: () => { signedIn = false; mutations++; },
    logoutOthers: () => { mutations++; return true; },
    deleteAccount: async (_token, { consume }) => { consume(); signedIn = false; mutations++; return { deleted: true }; },
  };
  const calls = [], logs = [];
  const feed = options.feed ?? { coverage: () => ({ kind: 'imported_snapshot', verifiedAt: null, stale: true }), generation: () => null,
    list: ({ viewer }) => ({ items: [{ id: viewer ? 'preview' : 'public' }] }), companies: () => ({ items: [] }), company: () => ({ id: 'co' }) };
  const task = { id: 'task-a', status: 'succeeded', kind: 'search_intent', payload: { secret: 'private' }, output: { hiddenJob: 'never-serialize' } };
  const tasks = { get: (owner, id) => owner === account.id && id === task.id ? task : null, publicView: (row, result) => ({ id: row.id, status: row.status, result }) };
  const config = { allowedOrigin: ORIGIN, sourceCommit:'a'.repeat(40), csrfSecret: 'x'.repeat(32), policiesReviewed: true,
    privacyUrl: `${ORIGIN}/privacy.html`, usageUrl: `${ORIGIN}/usage.html`, policyVersion: 'reviewed-1',
    policyAssetProof:syntheticPolicyProof({origin:ORIGIN,sourceCommit:'a'.repeat(40),version:'reviewed-1'}),...options.config };
  const services = options.services ?? [{ capabilities: { search: true }, route: async (ctx) => { calls.push(ctx); return ctx.path === '/searches' ? { status: 202, body: { ok: true } } : null; } }];
  const codes = { signInCodes: true, available: () => true, resumesAt: () => null, pending: () => null, request: () => ({ token: 'c'.repeat(43), expiresAt: Date.now() + 600_000 }),
    confirm: ({ code }) => { if (code !== '12345678') throw Object.assign(new Error('safe'), { code: 'code_invalid', status: 400 }); return { email: account.email, acceptance: null, consume() {} }; } };
  const server = createServer(createHandler({ auth, feed, tasks, services: [...services, codes, createPersonCheck({ config: { ...config, personCheck: localPersonCheck() } })], config, logger: (v) => logs.push(v) }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => { server.closeAllConnections(); await new Promise((r) => server.close(r)); });
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  async function request(path, opts = {}) {
    const res = await fetch(base + path, opts); return { res, body: await res.json() };
  }
  const guest = await request('/session');
  const guestCookie = guest.res.headers.getSetCookie().map((v) => v.split(';')[0]).join('; ');
  async function login() {
    const result = await request('/auth/session', { method: 'POST', headers: { Origin: ORIGIN, 'X-CSRF-Token': guest.body.csrfToken, Cookie: guestCookie, 'Content-Type': 'application/json' }, body: '{"code":"12345678"}' });
    return { ...result, cookie: result.res.headers.getSetCookie().map((v) => v.split(';')[0]).join('; ') };
  }
  // Resolves at the next look at a session cookie.
  const nextSessionRead = () => new Promise(resolve => { const { session } = auth; auth.session = token => { auth.session = session; resolve(); return session(token); }; });
  return { base, nextSessionRead, request, guest, guestCookie, login, calls, logs, mutations: () => mutations };
}
test('the version tells whether sign-in is open in any language, without a rate limit', async (t) => {
  const german = { reviewed: true, version: 'reviewed-1', privacyUrl: `${ORIGIN}/privacy.de.html`, usageUrl: `${ORIGIN}/usage.de.html` };
  const onlyGerman = { privacyUrl: undefined, usageUrl: undefined, policyVersion: undefined, policyLocales: { de: german },
    policyAssetProof: syntheticPolicyProof({ origin: ORIGIN, sourceCommit: 'a'.repeat(40), version: 'reviewed-1', locales: ['de'] }) };
  for (const [config, open] of [[{}, true], [onlyGerman, true], [{ ...onlyGerman, policiesReviewed: false }, false]]) {
    const s = await setup(t, { config: { ...config, rateLimits: { read: 1, readGuest: 1 } } });
    assert.equal(s.guest.body.policies.reviewed, config !== onlyGerman && open, 'The session answers for one language');
    for (let i = 0; i < 3; i++) { const { res, body } = await s.request('/version'); assert.deepEqual([res.status, body.open, body.origin], [200, open, ORIGIN]); }
  }
});
test('session and auth set opaque host-only secure cookies and honest capabilities', async (t) => {
  const s = await setup(t); assert.equal(s.guest.body.user, null); assert.equal(s.guest.body.access.kind, 'guest');
  assert.equal(s.guest.body.capabilities.hiddenMatchCounts, false);
  assert.equal(Object.hasOwn(s.guest.body, 'coverage'), false);
  const result = await s.login(); assert.equal(result.res.status, 200);
  const cookie = result.res.headers.getSetCookie()[0];
  assert.match(cookie, /^__Host-justup_session=[A-Za-z0-9_-]{43};/);
  for (const flag of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/']) assert.ok(cookie.includes(flag));
  assert.ok(!cookie.includes('Domain=')); assert.equal(result.body.user.email, 'tester@example.test');
  assert.equal(result.res.headers.get('cache-control'), 'private, no-store');
  const session = await s.request('/session', { headers: { Cookie: result.cookie } }); assert.equal(session.body.csrfToken, result.body.csrfToken);
});

test('explicit locale headers select current request metadata and reject invalid or duplicate values before auth',async t=>{
  const s=await setup(t);
  const localized=await s.request('/session',{headers:{'X-Justup-Locale':'it','Accept-Language':'en'}});
  assert.equal(localized.body.policies.locale,'it');assert.equal(localized.body.policies.reviewed,false);
  for(const value of ['it-IT','it,fr','en,en',''])assert.equal((await s.request('/session',{headers:{'X-Justup-Locale':value}})).res.status,400);
  assert.equal((await s.request('/session',{headers:[['X-Justup-Locale','en'],['X-Justup-Locale','en']]})).res.status,400);
  const blocked=await s.request('/auth/code',{method:'POST',headers:{Origin:ORIGIN,'X-CSRF-Token':s.guest.body.csrfToken,Cookie:s.guestCookie,'Content-Type':'application/json','X-Justup-Locale':'it'},body:'{}'});
  assert.equal(blocked.res.status,503);assert.equal(blocked.body.error.code,'policy_unavailable');assert.equal(s.mutations(),0);
});

test('public catalogue passes bounded pagination without viewer state and rejects private projections', async t => {
  const calls = [], feed = { coverage: () => ({}), companies: args => { calls.push(args); return { items: [], coverage: {}, nextCursor: null }; } };
  const s = await setup(t, { feed });
  const result = await s.request('/companies?q=Example&limit=50&cursor=opaque');
  assert.equal(result.res.status, 200);
  assert.deepEqual(calls.pop(), { q: 'Example', limit: 50, cursor: 'opaque' });
  assert.equal(result.res.headers.get('set-cookie'), null);
  await s.request('/companies');
  assert.deepEqual(calls.pop(), { q: '', limit: 20, cursor: null });
  for (const query of ['scope=followed', 'ownerId=private', 'requested=true', 'q=a&q=b']) {
    const denied = await s.request(`/companies?${query}`);
    assert.equal(denied.res.status, 400);
    assert.equal(denied.body.error.code, 'invalid_query');
  }
  for (const limit of ['0', '51', '1.5', '01', '']) {
    assert.equal((await s.request(`/companies?limit=${limit}`)).res.status, 400);
  }
});
test('the policy gate closes both sign-in steps before auth code', async (t) => {
  const s = await setup(t, { config: { policiesReviewed: false } });
  for (const route of ['/auth/code', '/auth/session']) {
    const result = await s.request(route, { method: 'POST', headers: { Origin: ORIGIN, 'X-CSRF-Token': s.guest.body.csrfToken, Cookie: s.guestCookie, 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(result.res.status, 503); assert.equal(result.body.error.code, 'policy_unavailable');
  }
  assert.equal(s.mutations(), 0); assert.equal(s.guest.body.policies.reviewed, false);
});
test('origin, CSRF and body limits run before private injected services; guests cannot save searches', async (t) => {
  const s = await setup(t); const login = await s.login();
  const headers = { Origin: ORIGIN, 'X-CSRF-Token': login.body.csrfToken, Cookie: login.cookie, 'Content-Type': 'application/json' };
  for (const change of [{ Origin: 'https://evil.example' }, { 'X-CSRF-Token': 'bad' }]) {
    const r = await s.request('/searches', { method: 'POST', headers: { ...headers, ...change }, body: '{}' }); assert.equal(r.res.status, 403);
  }
  const large = await s.request('/searches', { method: 'POST', headers, body: JSON.stringify({ q: 'x'.repeat(16384) }) }); assert.equal(large.res.status, 400);
  const guest = await s.request('/searches'); assert.equal(guest.res.status, 401);
  assert.equal(s.calls.length, 0);
  const ok = await s.request('/searches', { method: 'POST', headers, body: '{}' }); assert.equal(ok.res.status, 202);
  assert.equal(s.calls[0].accountId, 'account-a'); assert.equal(s.calls[0].viewer.account.id, 'account-a');
  // Routes get the keyed client network, never the address; task admission and the company host limit count per network with it.
  const { networkKey } = s.calls[0];
  assert.match(networkKey, /^[A-Za-z0-9_-]{43}$/u); assert.equal(networkKey.includes('127.0.0.1'), false);
  await s.request('/searches', { method: 'POST', headers, body: '{}' }); assert.equal(s.calls.at(-1).networkKey, networkKey);
});
test('task status is owner-only and generic stored output never reaches HTTP', async (t) => {
  const s = await setup(t); const login = await s.login();
  const missing = await s.request('/tasks/other', { headers: { Cookie: login.cookie } }); assert.equal(missing.res.status, 404);
  const task = await s.request('/tasks/task-a', { headers: { Cookie: login.cookie } }); assert.equal(task.body.result, null);
  assert.ok(!JSON.stringify(task.body).includes('hiddenJob')); assert.ok(!JSON.stringify(task.body).includes('private'));
});
test('rate limits, sanitized errors and diagnostic metadata omit sensitive inputs', async (t) => {
  const s = await setup(t, { config: { rateLimits: { mutationGuest: 1 } } });
  assert.equal((await s.login()).res.status, 200);
  const repeated = await s.login(); assert.equal(repeated.res.status, 429); assert.ok(Number(repeated.res.headers.get('retry-after')) > 0);
  for (const log of s.logs) assert.deepEqual(Object.keys(log).sort(), ['category', 'durationMs', 'requestId', 'status']);
  const broken = await setup(t, { services: [{ route: async () => { throw new Error('password secret body'); } }] });
  const login = await broken.login(); const r = await broken.request('/searches', { headers: { Cookie: login.cookie } });
  assert.equal(r.res.status, 500); assert.equal(r.body.error.code, 'internal_error'); assert.ok(!JSON.stringify(r.body).includes('password'));
  await broken.request('/searches/private-id/results?q=private', { headers: { Cookie: login.cookie } });
  await broken.request('/searches/private-id/results/shown', { headers: { Cookie: login.cookie } });
  const failed = broken.logs.filter((log) => log.status === 500); assert.deepEqual(failed.map((log) => log.route), ['GET /searches', 'GET /searches/:id/results', 'GET /searches/:id/results/shown']);
  assert.equal(failed[0].error, 'Error'); assert.equal(failed[0].requestId, r.body.error.requestId); assert.match(failed[0].at, /^http\.test\.mjs:\d+$/u); assert.ok(!/password|private/u.test(JSON.stringify(failed)));
});
test('Retry-After states the refusal\'s own wait up to a month, a minute when none is known, and nothing when no wait helps', async (t) => {
  let retryAfter;
  const s = await setup(t, { services: [{ route: async () => { throw Object.assign(new Error('limit'), { code: 'search_limit', status: 429, retryAfter }); } }] });
  const login = await s.login();
  for (const [wait, header] of [[50_000, '50000'], [3_000_000, '2678400'], [0, '1'], [undefined, '60'], [null, null]]) {
    retryAfter = wait;
    const r = await s.request('/searches', { headers: { Cookie: login.cookie } });
    assert.equal(r.res.status, 429); assert.equal(r.res.headers.get('retry-after'), header);
  }
});
test('a spent monthly budget answers 503 without Retry-After', async (t) => {
  const s = await setup(t, { services: [{ route: async () => { throw Object.assign(new Error('month'), { code: 'model_budget_exhausted_month', status: 503, retryAfter: null }); } }] });
  const login = await s.login();
  const r = await s.request('/searches', { headers: { Cookie: login.cookie } });
  assert.equal(r.res.status, 503); assert.equal(r.body.error.code, 'model_budget_exhausted_month'); assert.equal(r.res.headers.has('retry-after'), false);
});
test('used-up free searches answer 429 with their own text, at submission and on a failed task', async (t) => {
  const s = await setup(t, { services: [{ route: async () => { throw Object.assign(new Error('share'), { code: 'free_searches_used', status: 429, retryAfter: 3600 }); } }] });
  const login = await s.login();
  const r = await s.request('/searches', { headers: { Cookie: login.cookie } });
  assert.equal(r.res.status, 429); assert.equal(r.res.headers.get('retry-after'), '3600');
  const db = new DatabaseSync(':memory:'); t.after(() => db.close()); applySchema(db);
  const failed = createTasks({ db }).publicView({ id: 'task', ownerId: 'reader', kind: 'search_intent', status: 'failed', errorCode: 'free_searches_used' }).error;
  for (const error of [r.body.error, failed]) {
    assert.equal(error.code, 'free_searches_used');
    assert.equal(error.message, 'Today’s free searches are used up. They are back at 00:00 UTC. Your saved searches and their results still work.');
  }
  assert.equal(failed.retryable, false);
  const taskError = (errorCode) => createTasks({ db }).publicView({ id: 'task', ownerId: 'reader', kind: 'search_intent', status: 'failed', errorCode }).error;
  for (const code of ['free_searches_used_month', 'visitor_searches_used_month']) {
    const month = taskError(code); assert.deepEqual([month.code, month.retryable], [code, false]); assert.doesNotMatch(month.message, /00:00/);
  }
  const visitors = taskError('visitor_searches_used');
  assert.equal(visitors.message, 'Today’s limit for new searches without an account has been reached. New searches are back at 00:00 UTC. Your saved searches and their results still work.');
  assert.equal(visitors.retryable, false);
});
test('a used-up visitors’ share answers with its own code and text at submission', async (t) => {
  for (const [code, retryAfter] of [['visitor_searches_used', 3600], ['visitor_searches_used_month', null]]) {
    const s = await setup(t, { services: [{ route: async () => { throw Object.assign(new Error('share'), { code, status: 429, retryAfter }); } }] });
    const login = await s.login(), r = await s.request('/searches', { headers: { Cookie: login.cookie } });
    assert.deepEqual([r.res.status, r.body.error.code, r.res.headers.get('retry-after')], [429, code, retryAfter && String(retryAfter)]);
    assert.match(r.body.error.message, /new searches without an account/i);
  }
});
test('logout and confirmed account deletion clear cookie and invalidate viewer', async (t) => {
  const s = await setup(t); let login = await s.login();
  const headers = () => ({ Origin: ORIGIN, 'X-CSRF-Token': login.body.csrfToken, Cookie: login.cookie, 'Content-Type': 'application/json' });
  const deleted = await s.request('/account', { method: 'DELETE', headers: headers(), body: '{"code":"12345678"}' });
  assert.equal(deleted.body.deleted, true); assert.match(deleted.res.headers.get('set-cookie'), /Max-Age=0/);
  assert.equal((await s.request('/session', { headers: { Cookie: login.cookie } })).body.user, null);
  login = await s.login(); const logout = await s.request('/session/logout', { method: 'POST', headers: headers(), body: '{}' });
  assert.equal(logout.body.loggedOut, true);
  const published=logout.res.headers.getSetCookie();assert.equal(published.length,4);
  assert.match(published.find(value=>value.startsWith('__Host-justup_session=')),/Max-Age=0$/);
  assert.match(published.find(value=>value.startsWith('__Host-justup_code=')),/Max-Age=0$/);
  assert.match(published.find(value=>value.startsWith('__Host-justup_csrf=')),/=[A-Za-z0-9_-]{43};.*Max-Age=3600$/);
  for(const value of published){for(const flag of ['HttpOnly','Secure','SameSite=Lax','Path=/'])assert.ok(value.includes(flag));assert.ok(!value.includes('Domain='));}
  const guestCookie=published.map(value=>value.split(';')[0]).join('; ');
  const guest=await s.request('/session',{headers:{Cookie:guestCookie}});assert.equal(guest.body.user,null);assert.equal(guest.res.headers.getSetCookie().length,0);
  const before=await s.request('/session',{headers:{Cookie:s.guestCookie}});assert.equal(before.res.headers.getSetCookie().length,0);
  // Both delayed seeded snapshots carry no cookie writes across future transitions.
  assert.notEqual(guest.body.csrfToken,before.body.csrfToken);
});

test('a request whose session ends while its body arrives changes nothing', async (t) => {
  const s = await setup(t), login = await s.login();
  const headers = { Origin: ORIGIN, 'X-CSRF-Token': login.body.csrfToken, Cookie: login.cookie, 'Content-Type': 'application/json' };
  const reply = Promise.withResolvers(), held = httpRequest(`${s.base}/searches`, { method: 'POST', headers: { ...headers, 'Content-Length': '2' } }, reply.resolve);
  held.on('error', reply.reject); t.after(() => held.destroy());
  // The first read is the check of the request's cookie; the rest of the body follows only after it.
  const checked = s.nextSessionRead(); held.write('{'); await checked;
  assert.equal((await s.request('/session/logout', { method: 'POST', headers, body: '{}' })).res.status, 200);
  held.end('}');
  const response = await reply.promise; response.resume();
  assert.equal(response.statusCode, 401); assert.equal(s.calls.length, 0);
});

test('signing out, here and on other devices, works while processing is closed', async (t) => {
  let ready = true;
  const s = await setup(t, { config: { authMaintenanceReady: () => ready } }), login = await s.login(); ready = false;
  const post = path => s.request(path, { method: 'POST', body: '{}', headers: { Origin: ORIGIN, 'X-CSRF-Token': login.body.csrfToken, Cookie: login.cookie, 'Content-Type': 'application/json' } });
  assert.equal((await post('/searches')).res.status, 503);
  assert.deepEqual((await post('/session/logout-others')).body, { othersLoggedOut: true });
  assert.deepEqual((await post('/session/logout')).body, { loggedOut: true });
});

test('authentication availability reflects maintenance and a wrong deletion code retains the session', async (t) => {
  const blocked = await setup(t, { config: { authMaintenanceReady: () => false } });
  assert.equal(blocked.guest.body.authentication.loginEnabled, false);
  assert.equal((await blocked.login()).body.error.code, 'dependency_unavailable');
  const s = await setup(t); const login = await s.login();
  const denied = await s.request('/account', { method: 'DELETE', headers: { Origin: ORIGIN, 'X-CSRF-Token': login.body.csrfToken, Cookie: login.cookie, 'Content-Type': 'application/json' }, body: '{"code":"00000000"}' });
  assert.equal(denied.res.status, 400); assert.equal(denied.body.error.code, 'code_invalid');
  assert.equal(denied.res.headers.get('set-cookie'), null);
  assert.equal((await s.request('/session', { headers: { Cookie: login.cookie } })).body.user.id, 'account-a');
});

test('feature idempotency comes only from the bounded HTTP header and request cleanup runs after routing', async (t) => {
  const s = await setup(t); const login = await s.login();
  const headers = { Origin: ORIGIN, 'X-CSRF-Token': login.body.csrfToken, Cookie: login.cookie, 'Content-Type': 'application/json' };
  const ok = await s.request('/searches', { method: 'POST', headers: { ...headers, 'Idempotency-Key': 'accept-identity:one' }, body: '{"requestKey":"body-value"}' });
  assert.equal(ok.res.status, 202); assert.equal(s.calls.at(-1).idempotencyKey, 'accept-identity:one');
  await s.request('/searches', { method: 'POST', headers, body: '{"requestKey":"body-value"}' });
  assert.equal(s.calls.at(-1).idempotencyKey, null);
  const bad = await s.request('/searches', { method: 'POST', headers: { ...headers, 'Idempotency-Key': 'x'.repeat(129) }, body: '{}' });
  assert.equal(bad.res.status, 400);
});

test('both sign-in steps are subject to Origin and CSRF, and closed deletion closes sign-in', async (t) => {
  const s = await setup(t);
  assert.deepEqual(s.guest.body.authentication, { loginEnabled: true, codesEnabled: true, codesResumeAt: null, method: 'email_code', reason: null, personCheck: { siteKey: TEST_SITE_KEY, action: 'sign_in_code', required: true }, pendingCode: null });
  const headers = { Origin: ORIGIN, 'X-CSRF-Token': s.guest.body.csrfToken, Cookie: s.guestCookie, 'Content-Type': 'application/json' };
  for (const path of ['/auth/code', '/auth/session']) for (const change of [{ Origin: 'https://evil.example' }, { 'X-CSRF-Token': 'bad' }]) {
    assert.equal((await s.request(path, { method: 'POST', headers: { ...headers, ...change }, body: '{}' })).res.status, 403);
  }
  assert.equal(s.mutations(), 0);
  const code = await s.request('/auth/code', { method: 'POST', headers, body: JSON.stringify({ email: 'tester@example.test', acceptance: { usageVersion: 'reviewed-1', locale: 'en', adultAndCapable: true }, personCheck: TEST_TOKEN }) });
  assert.equal(code.res.status, 202); assert.deepEqual(code.body, { requested: true });
});

test('explicit public edition reads can report capability while public writes remain denied', async (t) => {
  let reads=0;
  const s=await setup(t,{services:[{capabilities:{hiringWire:true},publicRoute:ctx=>{
    if(ctx.path!=='/hiring-wire')return null;reads++;return {body:{edition:{period:'2026-10-26'}}};
  }}]});
  assert.equal(s.guest.body.capabilities.hiringWire,true);
  assert.equal((await s.request('/hiring-wire')).body.edition.period,'2026-10-26');
  const denied=await s.request('/hiring-wire',{method:'POST',headers:{Origin:ORIGIN,'X-CSRF-Token':s.guest.body.csrfToken,Cookie:s.guestCookie,'Content-Type':'application/json'},body:'{}'});
  assert.equal(denied.res.status,401);assert.equal(reads,1);
});

test('no route starts a free week',async t=>{
  const s=await setup(t),login=await s.login(),headers={Origin:ORIGIN,'X-CSRF-Token':login.body.csrfToken,Cookie:login.cookie,'Content-Type':'application/json'};
  const result=await s.request('/access/activate',{method:'POST',headers,body:'{}'});assert.equal(result.res.status,404);assert.equal(result.body.error.code,'not_found');
});

test('the session says whether Plus is on sale, to visitors and accounts alike',async t=>{
  for(const plusOnSale of [undefined,false,true]){
    const s=await setup(t,{config:{plusOnSale}});assert.equal(s.guest.body.plusOnSale,plusOnSale===true);
    assert.equal((await s.login()).body.plusOnSale,plusOnSale===true);
  }
});
