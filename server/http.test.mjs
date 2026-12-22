import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { createHandler } from './http.mjs';
import { syntheticPolicyProof } from './policy-test-fixtures.mjs';
import { createTasks } from './tasks.mjs';
const ORIGIN = 'https://preview.example.org';
async function setup(t, options = {}) {
  const token = 'a'.repeat(43), account = { id: 'account-a', username: 'tester', expiresAt: null };
  let signedIn = false, mutations = 0;
  const auth = {
    cleanup: () => ({}),
    registrationState: () => options.registrationState ?? { enabled: true, reason: null },
    session: (value) => value === token && signedIn ? { account, expiresAt: Date.now() + 60_000, access: { kind: 'account', fullAccess: true, legacy: false, billingEnabled: false, until: null } } : null,
    register: async () => { signedIn = true; mutations++; return { account, token, expiresAt: Date.now() + 60_000 }; },
    login: async () => { signedIn = true; mutations++; return { account, token, expiresAt: Date.now() + 60_000 }; },
    ...(options.activation?{activateFreePeriod:()=>{if(options.activationError)throw Object.assign(new Error('safe'),options.activationError);mutations++;}}:{}),
    logout: () => { signedIn = false; mutations++; },
    deleteAccount: async () => { if (options.deleteError) throw Object.assign(new Error('safe'), { code: 'invalid_credentials', status: 401 }); signedIn = false; mutations++; return { deleted: true }; },
  };
  const calls = [], logs = [];
  const feed = options.feed ?? { coverage: () => ({ kind: 'imported_snapshot', verifiedAt: null, stale: true }), generation: () => null,
    list: ({ viewer }) => ({ items: [{ id: viewer ? 'preview' : 'public' }] }), companies: () => ({ items: [] }), company: () => ({ id: 'co' }) };
  const task = { id: 'task-a', status: 'succeeded', kind: 'search_intent', payload: { secret: 'private' }, output: { hiddenJob: 'never-serialize' } };
  const tasks = { get: (owner, id) => owner === account.id && id === task.id ? task : null, publicView: (row, result) => ({ id: row.id, status: row.status, result }) };
  const config = { allowedOrigin: ORIGIN, sourceCommit:'a'.repeat(40), csrfSecret: 'x'.repeat(32), inviteCode: 'test-invite', policiesReviewed: true,
    privacyUrl: `${ORIGIN}/privacy.html`, usageUrl: `${ORIGIN}/usage.html`, policyVersion: 'reviewed-1',
    policyAssetProof:syntheticPolicyProof({origin:ORIGIN,sourceCommit:'a'.repeat(40),version:'reviewed-1'}),...options.config };
  const services = options.services ?? [{ capabilities: { search: true }, route: async (ctx) => { calls.push(ctx); return ctx.path === '/searches' ? { status: 202, body: { ok: true } } : null; } }];
  const server = createServer(createHandler({ auth, feed, tasks, services, config, logger: (v) => logs.push(v) }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => { server.closeAllConnections(); await new Promise((r) => server.close(r)); });
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  async function request(path, opts = {}) {
    const res = await fetch(base + path, opts); return { res, body: await res.json() };
  }
  const guest = await request('/session');
  const guestCookie = guest.res.headers.getSetCookie().map((v) => v.split(';')[0]).join('; ');
  async function login() {
    const result = await request('/auth/login', { method: 'POST', headers: { Origin: ORIGIN, 'X-CSRF-Token': guest.body.csrfToken, Cookie: guestCookie, 'Content-Type': 'application/json' }, body: '{}' });
    return { ...result, cookie: result.res.headers.getSetCookie().map((v) => v.split(';')[0]).join('; ') };
  }
  return { request, guest, guestCookie, login, calls, logs, mutations: () => mutations };
}
test('session and auth set opaque host-only secure cookies and honest capabilities', async (t) => {
  const s = await setup(t); assert.equal(s.guest.body.user, null); assert.equal(s.guest.body.access.kind, 'guest');
  assert.equal(s.guest.body.capabilities.hiddenMatchCounts, false);
  assert.equal(Object.hasOwn(s.guest.body, 'coverage'), false);
  const result = await s.login(); assert.equal(result.res.status, 200);
  const cookie = result.res.headers.getSetCookie()[0];
  assert.match(cookie, /^__Host-justup_session=[A-Za-z0-9_-]{43};/);
  for (const flag of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/']) assert.ok(cookie.includes(flag));
  assert.ok(!cookie.includes('Domain=')); assert.equal(result.body.user.username, 'tester');
  assert.equal(result.res.headers.get('cache-control'), 'private, no-store');
  const session = await s.request('/session', { headers: { Cookie: result.cookie } }); assert.equal(session.body.csrfToken, result.body.csrfToken);
});

test('explicit locale headers select current request metadata and reject invalid or duplicate values before auth',async t=>{
  const s=await setup(t);
  const localized=await s.request('/session',{headers:{'X-Justup-Locale':'it','Accept-Language':'en'}});
  assert.equal(localized.body.policies.locale,'it');assert.equal(localized.body.policies.reviewed,false);
  for(const value of ['it-IT','it,fr','en,en',''])assert.equal((await s.request('/session',{headers:{'X-Justup-Locale':value}})).res.status,400);
  assert.equal((await s.request('/session',{headers:[['X-Justup-Locale','en'],['X-Justup-Locale','en']]})).res.status,400);
  const blocked=await s.request('/auth/login',{method:'POST',headers:{Origin:ORIGIN,'X-CSRF-Token':s.guest.body.csrfToken,Cookie:s.guestCookie,'Content-Type':'application/json','X-Justup-Locale':'it'},body:'{}'});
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
test('policy and invite gates close both login and registration before auth code', async (t) => {
  const s = await setup(t, { config: { policiesReviewed: false } });
  for (const route of ['/auth/login', '/auth/register']) {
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
});
test('task status is owner-only and generic stored output never reaches HTTP', async (t) => {
  const s = await setup(t); const login = await s.login();
  const missing = await s.request('/tasks/other', { headers: { Cookie: login.cookie } }); assert.equal(missing.res.status, 404);
  const task = await s.request('/tasks/task-a', { headers: { Cookie: login.cookie } }); assert.equal(task.body.result, null);
  assert.ok(!JSON.stringify(task.body).includes('hiddenJob')); assert.ok(!JSON.stringify(task.body).includes('private'));
});
test('rate limits, sanitized errors and diagnostic metadata omit sensitive inputs', async (t) => {
  const s = await setup(t, { config: { rateLimits: { auth: 1 } } });
  assert.equal((await s.login()).res.status, 200);
  const repeated = await s.login(); assert.equal(repeated.res.status, 429); assert.ok(Number(repeated.res.headers.get('retry-after')) > 0);
  for (const log of s.logs) assert.deepEqual(Object.keys(log).sort(), ['category', 'durationMs', 'requestId', 'status']);
  const broken = await setup(t, { services: [{ route: async () => { throw new Error('password secret body'); } }] });
  const login = await broken.login(); const r = await broken.request('/searches', { headers: { Cookie: login.cookie } });
  assert.equal(r.res.status, 500); assert.equal(r.body.error.code, 'internal_error'); assert.ok(!JSON.stringify(r.body).includes('password'));
});
test('Retry-After states the refusal\'s own wait up to a day, a minute when none is known, and nothing when no wait helps', async (t) => {
  let retryAfter;
  const s = await setup(t, { services: [{ route: async () => { throw Object.assign(new Error('limit'), { code: 'search_limit', status: 429, retryAfter }); } }] });
  const login = await s.login();
  for (const [wait, header] of [[50_000, '50000'], [100_000, '86400'], [0, '1'], [undefined, '60'], [null, null]]) {
    retryAfter = wait;
    const r = await s.request('/searches', { headers: { Cookie: login.cookie } });
    assert.equal(r.res.status, 429); assert.equal(r.res.headers.get('retry-after'), header);
  }
});
test('a spent monthly budget answers 503 without Retry-After', async (t) => {
  const s = await setup(t, { services: [{ route: async () => { throw Object.assign(new Error('month'), { code: 'model_budget_exhausted', status: 503, retryAfter: null }); } }] });
  const login = await s.login();
  const r = await s.request('/searches', { headers: { Cookie: login.cookie } });
  assert.equal(r.res.status, 503); assert.equal(r.body.error.code, 'model_budget_exhausted'); assert.equal(r.res.headers.has('retry-after'), false);
});
test('used-up free searches answer 429 with their own text, at submission and on a failed task', async (t) => {
  const s = await setup(t, { services: [{ route: async () => { throw Object.assign(new Error('share'), { code: 'free_searches_used', status: 429, retryAfter: 3600 }); } }] });
  const login = await s.login();
  const r = await s.request('/searches', { headers: { Cookie: login.cookie } });
  assert.equal(r.res.status, 429); assert.equal(r.res.headers.get('retry-after'), '3600');
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  const failed = createTasks({ db }).publicView({ id: 'task', ownerId: 'reader', kind: 'search_intent', status: 'failed', errorCode: 'free_searches_used' }).error;
  for (const error of [r.body.error, failed]) {
    assert.equal(error.code, 'free_searches_used');
    assert.equal(error.message, 'Today’s free searches are used up. They are back at 00:00 UTC. Your saved searches and their results still work.');
  }
  assert.equal(failed.retryable, false);
  const month = createTasks({ db }).publicView({ id: 'task', ownerId: 'reader', kind: 'search_intent', status: 'failed', errorCode: 'free_searches_used_month' }).error;
  assert.deepEqual([month.code, month.retryable], ['free_searches_used_month', false]); assert.doesNotMatch(month.message, /00:00/);
});
test('logout and confirmed account deletion clear cookie and invalidate viewer', async (t) => {
  const s = await setup(t); let login = await s.login();
  const headers = () => ({ Origin: ORIGIN, 'X-CSRF-Token': login.body.csrfToken, Cookie: login.cookie, 'Content-Type': 'application/json' });
  const deleted = await s.request('/account', { method: 'DELETE', headers: headers(), body: '{"password":"fixture"}' });
  assert.equal(deleted.body.deleted, true); assert.match(deleted.res.headers.get('set-cookie'), /Max-Age=0/);
  assert.equal((await s.request('/session', { headers: { Cookie: login.cookie } })).body.user, null);
  login = await s.login(); const logout = await s.request('/session/logout', { method: 'POST', headers: headers(), body: '{}' });
  assert.equal(logout.body.loggedOut, true);
  const published=logout.res.headers.getSetCookie();assert.equal(published.length,3);
  assert.match(published.find(value=>value.startsWith('__Host-justup_session=')),/Max-Age=0$/);
  assert.match(published.find(value=>value.startsWith('__Host-justup_csrf=')),/=[A-Za-z0-9_-]{43};.*Max-Age=3600$/);
  for(const value of published){for(const flag of ['HttpOnly','Secure','SameSite=Lax','Path=/'])assert.ok(value.includes(flag));assert.ok(!value.includes('Domain='));}
  const guestCookie=published.map(value=>value.split(';')[0]).join('; ');
  const guest=await s.request('/session',{headers:{Cookie:guestCookie}});assert.equal(guest.body.user,null);assert.equal(guest.res.headers.getSetCookie().length,0);
  const before=await s.request('/session',{headers:{Cookie:s.guestCookie}});assert.equal(before.res.headers.getSetCookie().length,0);
  // Both delayed seeded snapshots carry no cookie writes across future transitions.
  assert.notEqual(guest.body.csrfToken,before.body.csrfToken);
});

test('authentication availability reflects maintenance and wrong deletion password retains session', async (t) => {
  const blocked = await setup(t, { config: { authMaintenanceReady: () => false } });
  assert.equal(blocked.guest.body.authentication.loginEnabled, false);
  assert.equal((await blocked.login()).body.error.code, 'dependency_unavailable');
  const s = await setup(t, { deleteError: true }); const login = await s.login();
  const denied = await s.request('/account', { method: 'DELETE', headers: { Origin: ORIGIN, 'X-CSRF-Token': login.body.csrfToken, Cookie: login.cookie, 'Content-Type': 'application/json' }, body: '{"password":"wrong"}' });
  assert.equal(denied.res.status, 401); assert.equal(denied.body.error.code, 'invalid_credentials');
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

test('registration availability comes from backend state and public mode remains subject to Origin and CSRF', async (t) => {
  const s = await setup(t, { config: { requiresInvitation: false, inviteCode: undefined } });
  assert.equal(s.guest.body.authentication.requiresInvitation, false);
  assert.equal(s.guest.body.authentication.registrationEnabled, true);
  const headers = { Origin: ORIGIN, 'X-CSRF-Token': s.guest.body.csrfToken, Cookie: s.guestCookie, 'Content-Type': 'application/json' };
  assert.equal((await s.request('/auth/register', { method:'POST', headers:{...headers, Origin:'https://evil.example'}, body:'{}' })).res.status,403);
  assert.equal((await s.request('/auth/register', { method:'POST', headers:{...headers, 'X-CSRF-Token':'bad'}, body:'{}' })).res.status,403);
  assert.equal(s.mutations(),0);
  const registered = await s.request('/auth/register', {method:'POST',headers,body:JSON.stringify({acceptance:{usageVersion:'reviewed-1',locale:'en',adultAndCapable:true}})});
  assert.equal(registered.res.status,201); assert.equal(registered.body.user.expiresAt,null);
  assert.ok(Number.isFinite(Date.parse(registered.body.expiresAt)));
  const denied = await setup(t, {config:{requiresInvitation:false}, registrationState:{enabled:false,reason:'account_limit'}});
  const refused = await denied.request('/auth/register', {method:'POST',headers:{Origin:ORIGIN,'X-CSRF-Token':denied.guest.body.csrfToken,Cookie:denied.guestCookie,'Content-Type':'application/json'},body:'{}'});
  assert.equal(refused.res.status,403); assert.equal(refused.body.error.code,'account_limit'); assert.equal(denied.mutations(),0);
  assert.equal((await setup(t)).guest.body.authentication.requiresInvitation,true);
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

test('access activation requires signed-in Origin and CSRF, an empty body and returns the refreshed session',async t=>{
  const s=await setup(t,{activation:true}),login=await s.login(),headers={Origin:ORIGIN,'X-CSRF-Token':login.body.csrfToken,Cookie:login.cookie,'Content-Type':'application/json'};
  assert.equal((await s.request('/access/activate',{method:'POST',headers:{...headers,Origin:'https://elsewhere.example'},body:'{}'})).res.status,403);
  assert.equal((await s.request('/access/activate',{method:'POST',headers,body:'{"fullAccess":true}'})).res.status,400);
  const activated=await s.request('/access/activate',{method:'POST',headers,body:'{}'});assert.equal(activated.res.status,200);assert.equal(activated.body.user.id,'account-a');assert.equal(activated.res.headers.getSetCookie().length,0);assert.equal(activated.res.headers.get('x-robots-tag'),'noindex');
  const rejected=await setup(t,{activation:true,activationError:{code:'identity_unverified',status:403}}),account=await rejected.login();const result=await rejected.request('/access/activate',{method:'POST',headers:{Origin:ORIGIN,'X-CSRF-Token':account.body.csrfToken,Cookie:account.cookie,'Content-Type':'application/json'},body:'{}'});assert.equal(result.res.status,403);assert.equal(result.body.error.code,'identity_unverified');
});
