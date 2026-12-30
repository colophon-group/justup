// Local Node HTTP and real SQLite contracts for workspace live-result delivery.
// Models are deterministic fixtures; this suite makes no provider or edge calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { applySchema } from './schema.mjs';
import { ensureOwner } from './fixtures/owners.mjs';
import { createApplication } from './main.mjs';
import { FREE_WEEK_CONFIG, endFreeWeek } from './sign-in-test-helper.mjs';
import { createIntentService } from './intent.mjs';
import { createMatchingService } from './matching.mjs';
import { fakeDescriptions } from './jev-fake.mjs';
import { CLASSIFIER_VERSION, JEV_MAX_CANDIDATES } from './jev.mjs';
import { createVisitorIdentity, createVisitorService } from './visitor.mjs';
import { createLiveResultsService } from './live-results.mjs';
import { removeForGood } from './removals.mjs';
import { syntheticPolicyProof } from './policy-test-fixtures.mjs';
const DESCRIPTIONS = fakeDescriptions('The role provides a documented four day working week with full compensation. '.repeat(5));

const DAY = 86_400_000, AT = Date.parse('2026-11-01T12:00:00Z'), ORIGIN = 'https://preview.example.org', CSRF_SECRET = 'c'.repeat(64);
const FILTERS = ['companyInclude','companyExclude','titleAny','locations','workplaces','employmentTypes','postingLanguages','seniority'];
const paid = { kind: 'paid', fullAccess: true, premium: false, until: null };
function job(id, first = AT - 3 * DAY, title = 'Engineer') {
  return { id, companyId: 'example', companyName: 'Example', companySlug: 'example', title,
    sourceUrl: `https://example.org/jobs/${id}`, active: true, reserved: false, hasContent: true,
    firstObserved: new Date(first).toISOString(), lastObserved: new Date(AT).toISOString(), locales: ['en'], locations: [], employmentTypes: [], seniority: null, salary: null,
    evidence: { source: 'jobseek_public', metadataFetchedAt: new Date(AT).toISOString() } };
}
async function setup(t, options = {}) {
  const { currentTtlMs, sweepTtlMs, rateLimits, visitorLimits, policyLocales, classifyDecision = () => 'accepted',
    policyAssetProof=syntheticPolicyProof({origin:ORIGIN,sourceCommit:'a'.repeat(40),version:'fixture'}),...transportOptions } = options;
  let time = AT, intent, matching, identity, visitor, live, providerAvailable = true;
  const accounts = new Map();
  const app = await createApplication({ now: () => time, config: { ...FREE_WEEK_CONFIG, allowedOrigin: ORIGIN, policiesReviewed: true,
    privacyUrl: `${ORIGIN}/privacy.html`, usageUrl: `${ORIGIN}/usage.html`, policyVersion: 'fixture', csrfSecret: CSRF_SECRET,
    dbPath: ':memory:', sourceCommit: 'a'.repeat(40), buildIdentity: 'fixture-build',
    visitor: visitorLimits, currentTtlMs, sweepTtlMs, rateLimits, policyLocales,policyAssetProof,liveResults: { pollMs: 10, heartbeatMs: 30, ...transportOptions } },
    serviceFactories: [deps => {
      identity = createVisitorIdentity(deps);
      const ownership = { ownerAuthority: identity.principal, visitorIdentity: identity, taskAdmission: identity.admitMatching };
      matching = createMatchingService({ ...deps, ...ownership, descriptions: DESCRIPTIONS, provider: { classifierVersion: CLASSIFIER_VERSION, available: () => providerAvailable,
        classify: async ({ jobs }) => ({ decisions: jobs.map(j => ({ id: j.id, decision: classifyDecision(j) })) }) } });
      intent = createIntentService({ ...deps, ...ownership, matching });
      visitor = createVisitorService({ ...deps, identity, intent, matching });
      live = createLiveResultsService({ ...deps, intent });
      return [intent, matching, visitor, live];
    }] });
  for (const name of ['a','b']) {
    const created = app.auth.signIn({ email: `fixture-${name}@example.test` });
    accounts.set(name, created); endFreeWeek(app.store.db, created.account.id);
    app.store.db.prepare("INSERT INTO access_subscriptions VALUES(?,?,1,'active','monthly',?,0)").run(`fixture-${name}`, created.account.id, AT + DAY);
  }
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}/api/v1`;
  t.after(async () => { app.server.closeAllConnections(); await app.close(); });
  function importJobs(jobs, extra = {}) { app.store.importSnapshot({ schemaVersion: 1, snapshotAt: new Date(time).toISOString(),
    verifiedAt: new Date(time).toISOString(), jobs, observations: [], ...extra }); }
  function search(owner = 'a', id = 'search-a', residual = false) {
    const accepted = { id, revision: 1, query: 'Engineer', title: 'Engineering', description: 'Engineer', requirements: [], warnings: [],
      configuration: { schemaVersion: 1, filters: { ...Object.fromEntries(FILTERS.map(k => [k, null])), titleAny: ['engineer'] },
        residualAi: residual ? { condition: 'A documented four day working week.', requirementIds: ['ai'] } : null } };
    app.store.db.prepare('INSERT INTO justup_searches(id,owner_id,revision,accepted_json,created_at,updated_at) VALUES(?,?,1,?,?,?)').run(id, accounts.get(owner)?.account.id ?? owner, JSON.stringify(accepted), time, time);
    return accepted;
  }
  async function connect(owner = 'a', { headers = {}, visitorToken, searchId = visitorToken ? 'visitor-search' : `search-${owner}`, revision = 1, locale,extraQuery='',...requestOptions } = {}) {
    const controller = new AbortController(); t.after(() => controller.abort());
    const path = visitorToken ? '/visitor/workspace/events' : '/workspace/events';
    const res = await fetch(`${base}${path}?searchId=${encodeURIComponent(searchId)}&revision=${revision}${locale===undefined?'':'&locale='+encodeURIComponent(locale)}${extraQuery}`, {
      ...requestOptions, signal: controller.signal, headers: { Cookie: visitorToken ? `__Host-justup_visitor=${visitorToken}` : `__Host-justup_session=${accounts.get(owner)?.token}`, ...headers } });
    if (res.status !== 200) return { res, body: await res.json(), close: () => controller.abort() };
    const reader = res.body.getReader(); let buffer = '';
    async function next(type = 'snapshot') {
      let timeout;
      const read = async () => {
        while (true) {
          const boundary = buffer.indexOf('\n\n');
          if (boundary >= 0) {
            const frame = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 2);
            const lines = Object.fromEntries(frame.split('\n').map(line => { const i = line.indexOf(':'); return [line.slice(0, i), line.slice(i + 1).trim()]; }));
            if (lines.event === type) return { id: lines.id, data: JSON.parse(lines.data) };
            continue;
          }
          const chunk = await reader.read(); if (chunk.done) throw Error('Stream closed before expected event');
          buffer += new TextDecoder().decode(chunk.value);
        }
      };
      try { return await Promise.race([read(), new Promise((_, reject) => { timeout = setTimeout(() => reject(Error('Timed out waiting for event')), 3000); })]); }
      finally { clearTimeout(timeout); }
    }
    return { res, next, close: () => controller.abort() };
  }
  async function work() { const task = app.tasks.claim({ workerId: 'fixture', kinds: ['ai_match'] }); assert(task); return matching.runTask(task); }
  // What a browser sends to ask which of its rows still match.
  async function shown(ids, { owner = 'a', searchId = `search-${owner}`, revision = 1, headers = {}, body = { revision, ids }, visitorToken } = {}) {
    const token = accounts.get(owner).token, guest = 'g'.repeat(43);
    const [scope, cookie, secret] = visitorToken ? ['/visitor', `__Host-justup_visitor=${visitorToken}; __Host-justup_csrf=${guest}`, `guest:${guest}`] : ['', `__Host-justup_session=${token}`, `session:${token}`];
    const response = await fetch(`${base}${scope}/searches/${searchId}/results/shown`, { method: 'POST', body: JSON.stringify(body),
      headers: { Cookie: cookie, Origin: ORIGIN, 'Content-Type': 'application/json',
        'X-CSRF-Token': createHmac('sha256', CSRF_SECRET).update(secret).digest('base64url'), ...headers } });
    return { status: response.status, body: await response.json() };
  }
  async function results(cursor = null) {
    const query = new URLSearchParams({ revision: '1', limit: '50' });
    if (cursor) query.set('cursor', cursor);
    const response = await fetch(`${base}/searches/search-a/results?${query}`, {
      headers: { Cookie: `__Host-justup_session=${accounts.get('a').token}` },
    });
    assert.equal(response.status, 200);
    return response.json();
  }
  return { app, live, intent, matching, identity, visitor, importJobs, search, connect, work, results, shown,
    downgrade: owner => app.store.db.prepare("UPDATE access_subscriptions SET status='ended',paid_through_at=NULL WHERE account_id=?").run(accounts.get(owner).account.id),
    pauseProvider: () => { providerAvailable = false; },
    advance: ms => time += ms, logout: () => app.auth.invalidateAllSessions() };
}
const ids = event => event.data.searches[0].items.map(j => j.id);

test('local HTTP streams incremental canonical arrivals and recovers bound opaque identities on reconnect', async t => {
  const s = await setup(t); s.importJobs([job('older')]); s.search();
  const stream = await s.connect(); assert.equal(stream.res.status, 200);
  assert.match(stream.res.headers.get('content-type'), /^text\/event-stream/);
  assert.equal(stream.res.headers.get('cache-control'), 'private, no-store, no-transform');
  assert.equal(stream.res.headers.get('x-accel-buffering'), 'no');
  const first = await stream.next(); assert.deepEqual(ids(first), ['older']); assert.match(first.id, /^[\w-]{43}$/); assert.equal(first.data.reason, 'initial');
  assert.equal(first.data.scope, 'active_search'); assert.equal(first.data.searchId, 'search-a'); assert.equal(JSON.stringify(first).includes('bodyText'), false);
  s.importJobs([job('newer', AT - 2 * DAY), job('older')]);
  const changed = await stream.next(); assert.deepEqual(ids(changed), ['newer','older']); assert.notEqual(changed.id, first.id); stream.close();
  const resumed = await s.connect('a', { headers: { 'Last-Event-ID': changed.id } });
  assert.equal((await resumed.next()).data.reason, 'resumed'); resumed.close();
  const missed = await s.connect('a', { headers: { 'Last-Event-ID': 'z'.repeat(43) } }); assert.equal((await missed.next()).data.reason, 'recovery');
  const bad = await s.connect('a', { headers: { 'Last-Event-ID': 'invalid' } }); assert.equal(bad.res.status, 400);
});

test('a posting removed on request leaves an open search, with and without the AI filter', async t => {
  for (const residual of [false, true]) {
    const s = await setup(t); s.importJobs([job('newer', AT - 2 * DAY), job('older')]); s.search('a', 'search-a', residual);
    if (residual) { await s.results(); await s.work(); }
    const stream = await s.connect(); let event = await stream.next();
    assert.deepEqual(ids(event), ['newer', 'older']);
    s.app.store.transaction(() => removeForGood(s.app.store.db, 'posting', 'newer', AT));
    // The kept verdict of the other posting stays, so no provider is asked again.
    if (residual) assert.deepEqual((await s.results()).items.map(item => item.id), ['older']);
    event = await stream.next();
    assert.deepEqual(ids(event), ['older']);
    stream.close();
  }
});

test('a removal below the snapshot makes the browser ask about its rows again', async t => {
  const s = await setup(t), all = Array.from({ length: 120 }, (_, index) => `job-${index}`);
  s.importJobs(all.map((id, index) => job(id, AT - 3 * DAY - index * 60_000))); s.search();
  const stream = await s.connect(), first = await stream.next(), take = id => s.app.store.transaction(() => removeForGood(s.app.store.db, 'posting', id, AT));
  assert.deepEqual(ids(first), all.slice(0, 96));
  take('job-110'); const outside = await stream.next();
  // The same rows under another basis: that is the browser's signal to ask.
  assert.deepEqual(ids(outside), ids(first)); assert.notEqual(outside.data.basis, first.data.basis);
  assert.deepEqual((await s.shown(all)).body.matching, all.filter(id => id !== 'job-110'));
  take('job-5'); const inside = await stream.next();
  assert.deepEqual(ids(inside), all.filter(id => id !== 'job-5').slice(0, 96)); assert.notEqual(inside.data.basis, outside.data.basis);
});

test('explicit stream locale requires one supported query value and binds replay to the exact reviewed policy proof',async t=>{
  const entry=locale=>({privacyUrl:`${ORIGIN}/privacy${locale==='en'?'':'.'+locale}.html`,usageUrl:`${ORIGIN}/usage${locale==='en'?'':'.'+locale}.html`,version:'fixture',reviewed:locale==='fr'});
  const policyAssetProof={origin:ORIGIN,sourceCommit:'a'.repeat(40),assetsSha256:'b'.repeat(64),plus:false,locales:{fr:{version:'fixture',privacySha256:'c'.repeat(64),usageSha256:'d'.repeat(64)}}};
  const s=await setup(t,{policyLocales:{en:entry('en'),fr:entry('fr')},policyAssetProof});s.importJobs([job('eligible')]);s.search();
  assert.equal((await s.connect()).res.status,503);
  for(const query of [{locale:'ja'},{locale:'fr-FR'},{locale:'fr',extraQuery:'&locale=fr'},{locale:'fr',extraQuery:'&unexpected=1'},
    {locale:'fr',headers:{'X-Justup-Locale':'en'}}])assert.equal((await s.connect('a',query)).res.status,400);
  const stream=await s.connect('a',{locale:'fr'}),first=await stream.next();assert.deepEqual(ids(first),['eligible']);
  policyAssetProof.locales.fr.privacySha256='e'.repeat(64);
  assert.equal((await stream.next('unavailable')).data.reason,'dependency_unavailable');
  const resumed=await s.connect('a',{locale:'fr',headers:{'Last-Event-ID':first.id}});assert.equal((await resumed.next()).data.reason,'recovery');resumed.close();
  const headerOnly=await s.connect('a',{headers:{'X-Justup-Locale':'fr'}});assert.deepEqual(ids(await headerOnly.next()),['eligible']);headerOnly.close();
});

test('closure, fourteen-day expiry and paid downgrade remove now-ineligible identities while fresh zero differs from outage', async t => {
  const s = await setup(t); s.importJobs([job('latest', AT - DAY), job('closed'), job('expiring', AT - 14 * DAY + 1000)]); s.search();
  const stream = await s.connect(); assert.deepEqual(ids(await stream.next()), ['latest','closed','expiring']);
  s.importJobs([job('latest', AT - DAY), job('expiring', AT - 14 * DAY + 1000)], { observations: [{ id: 'closed', active: false, observedAt: new Date(AT).toISOString() }] });
  const closed = await stream.next(); assert.deepEqual(ids(closed), ['latest','expiring']); assert(!JSON.stringify(closed).includes('"closed"'));
  s.advance(2000); s.downgrade('a');
  const expired = await stream.next(); assert.deepEqual(ids(expired), []); assert.equal(expired.data.searches[0].continuation.state, 'exhausted');
  assert(!JSON.stringify(expired).includes('"latest"')); assert(!JSON.stringify(expired).includes('"expiring"'));
  s.advance(DAY); const unavailable = await stream.next('unavailable'); assert.equal(unavailable.data.reason, 'reconnect');
});

test('AI snapshots show every known match, say when newer postings are unchecked and never move ordinary delivery', async t => {
  const s = await setup(t, { classifyDecision: j => j.id === 'newest' ? 'insufficient_evidence' : 'accepted' });
  s.importJobs([job('first', AT - 3 * DAY), job('second', AT - 4 * DAY), job('excluded', AT - 5 * DAY, 'Designer')]); s.search('a', 'search-a', true);
  const stream = await s.connect(); const pending = await stream.next(); assert.deepEqual(ids(pending), []); assert.equal(pending.data.searches[0].continuation.state, 'pending');
  const delivered = () => s.app.store.db.prepare("SELECT delivered_id FROM justup_match_work WHERE cohort='visible'").get().delivered_id;
  // An older posting is decided first, for example by another search with this condition.
  s.app.store.db.prepare(`INSERT INTO justup_match_decisions SELECT w.condition_id,f.first_seen_at,f.id,f.evidence_key,'accepted',?
    FROM justup_match_work w,justup_job_feed f WHERE w.cohort='visible' AND f.id='second'`).run(AT + DAY);
  s.app.store.db.exec('UPDATE justup_match_conditions SET changes=changes+1');
  const late = await stream.next(); assert.deepEqual(ids(late), ['second']); assert.deepEqual([late.data.searches[0].continuation.state, late.data.searches[0].ai], ['pending', { status: 'matching', newerUnchecked: true }]);
  assert.equal(delivered(), null);
  assert.deepEqual((await s.shown(['first', 'second'])).body.matching, ['second']);
  await s.work(); const resolved = await stream.next(); assert.deepEqual(ids(resolved), ['first','second']);
  assert(!JSON.stringify(resolved).includes('excluded')); assert.equal(delivered(), null);
  s.importJobs([job('newest', AT - 2 * DAY), job('first', AT - 3 * DAY), job('second', AT - 4 * DAY)]);
  const refreshed = await stream.next(); assert.deepEqual(ids(refreshed), ['first', 'second']); assert.equal(refreshed.data.searches[0].ai.newerUnchecked, true); assert.ok(!JSON.stringify(refreshed).includes('"newest"'));
  assert.equal(refreshed.data.searches[0].continuation.state, 'pending');
  assert.deepEqual((await s.shown(['newest', 'first', 'second'])).body.matching, ['first', 'second']);
  await s.work();
  const uncertain = await stream.next();
  assert.equal(uncertain.data.searches[0].continuation.state, 'exhausted');
  assert.deepEqual(uncertain.data.searches[0].ai, { status: 'insufficient_evidence', newerUnchecked: false });
  assert.deepEqual(ids(uncertain), ['first', 'second']);
  assert.ok(!JSON.stringify(uncertain).includes('"newest"'));
});

test('a capped reconnect preserves settled uncertainty while leaving ordinary pagination intact', async t => {
  const s = await setup(t, { classifyDecision: j => j.id === 'uncertain' ? 'insufficient_evidence' : 'accepted' });
  const confirmed = Array.from({ length: 97 }, (_, i) => job(`confirmed-${i}`, AT - 3 * DAY - i * 1000));
  s.importJobs([...confirmed, job('uncertain', AT - 4 * DAY)]);
  s.search('a', 'search-a', true);
  const stream = await s.connect();
  const initial = await stream.next();
  assert.equal(initial.data.searches[0].continuation.state, 'pending');
  stream.close();

  const delivered = [];
  let page;
  for (let round = 0; round < Math.ceil(98 / JEV_MAX_CANDIDATES); round++) {
    await s.work();
    page = await s.results(page?.continuation.cursor);
    delivered.push(...page.items.map(item => item.id));
    if (page.continuation.state === 'exhausted') break;
    assert.deepEqual(page.ai, { status: 'matching', newerUnchecked: false });
  }
  assert.equal(page.continuation.state, 'exhausted');
  assert.deepEqual(page.ai, { status: 'insufficient_evidence', newerUnchecked: false });
  assert.deepEqual(delivered, confirmed.map(item => item.id));

  const resumed = await s.connect('a', { headers: { 'Last-Event-ID': initial.id } });
  const frame = await resumed.next();
  assert.equal(frame.data.reason, 'resumed');
  const snapshot = frame.data.searches[0];
  assert.deepEqual(ids(frame), delivered.slice(0, 96));
  assert.deepEqual((await s.shown(delivered)).body.matching, delivered);
  assert.deepEqual(snapshot.continuation, { state: 'open', cursor: null, retryAfterMs: null });
  assert.deepEqual(snapshot.ai, page.ai);
  assert.ok(!JSON.stringify(frame).includes('"uncertain"'));
});

test('search revision, cross-owner identity and logout cannot authorize stale rows', async t => {
  const s = await setup(t); s.importJobs([job('engineer')]); s.search(); s.search('b', 'search-b');
  const a = await s.connect(), first = await a.next(); a.close();
  const b = await s.connect('b', { headers: { 'Last-Event-ID': first.id } }); const foreign = await b.next(); assert.equal(foreign.data.reason, 'recovery'); assert.equal(foreign.data.searches[0].searchId, 'search-b'); b.close();
  assert.equal((await s.connect('b', { searchId: 'search-a' })).res.status, 404);
  const row = s.app.store.db.prepare('SELECT accepted_json FROM justup_searches WHERE id=?').get('search-a');
  const accepted = JSON.parse(row.accepted_json); accepted.revision = 2; accepted.configuration.filters.titleAny = ['nonexistent'];
  s.app.store.db.prepare('UPDATE justup_searches SET revision=2,accepted_json=? WHERE id=?').run(JSON.stringify(accepted), 'search-a');
  const staleRequest = await s.connect('a', { headers: { 'Last-Event-ID': first.id } }); assert.equal(staleRequest.res.status, 409);
  const stale = await s.connect('a', { revision: 2, headers: { 'Last-Event-ID': first.id } }); const revised = await stale.next(); assert.equal(revised.data.reason, 'recovery'); assert.equal(revised.data.searches[0].revision, 2); assert.deepEqual(ids(revised), []);
  s.logout(); assert.equal((await stale.next('unavailable')).data.reason, 'authority_lost');
});

test('visitor cookies, same-origin checks, connection caps and service close enforce the transport boundary', async t => {
  const s = await setup(t, { maxConnectionsPerOwner: 1 }); s.importJobs([job('hidden', AT - DAY), job('eligible')]);
  const visitor = s.identity.open(createHash('sha256').update('isolated-visitor-fixture').digest('base64url')); s.search(visitor.principal.visitor.id, 'visitor-search');
  const stream = await s.connect('a', { visitorToken: visitor.token }); const first = await stream.next(); assert.deepEqual(ids(first), ['eligible']); assert(!JSON.stringify(first).includes('"hidden"'));
  const capped = await s.connect('a', { visitorToken: visitor.token }); assert.equal(capped.res.status, 429); stream.close();
  const origin = await s.connect('a', { headers: { Origin: 'https://elsewhere.example' } }); assert.equal(origin.res.status, 403);
  const crossSite = await s.connect('a', { headers: { 'Sec-Fetch-Site': 'cross-site' } }); assert.equal(crossSite.res.status, 403);
  s.search(); const account = await s.connect(); await account.next();
  s.live.close(); await assert.rejects(() => account.next());
  assert.equal((await s.connect()).res.status, 503);
});

test('evicting a visitor ends its open stream', async t => {
  const s = await setup(t, { visitorLimits: { maxVisitors: 1 } }); s.importJobs([job('eligible')]);
  const token = seed => createHash('sha256').update(seed).digest('base64url');
  const visitor = s.identity.open(token('streaming')); s.search(visitor.principal.visitor.id, 'visitor-search');
  const stream = await s.connect('a', { visitorToken: visitor.token }); assert.deepEqual(ids(await stream.next()), ['eligible']);
  s.advance(1000); s.visitor.bootstrapWorkspace(token('newcomer'), {}, { expectedRevision: 0, activeSearchId: null, drafts: { new: 'Designer' } });
  assert.equal((await stream.next('unavailable')).data.reason, 'authority_lost');
  assert.equal((await s.connect('a', { visitorToken: visitor.token })).res.status, 401);
});

test('fresh zero and stale import remain distinct over an open connection', async t => {
  const s = await setup(t, { sweepTtlMs: 1000 }); s.importJobs([job('designer', AT - 3 * DAY, 'Designer')]); s.search();
  const stream = await s.connect(); const zero = await stream.next(); assert.deepEqual(ids(zero), []); assert.equal(zero.data.searches[0].continuation.state, 'exhausted');
  s.advance(5001); const outage = await stream.next(); assert.deepEqual(ids(outage), []); assert.equal(outage.data.searches[0].coverage.stale, true); assert.equal(outage.data.searches[0].continuation.state, 'paused');
});

test('an open stream reports when listings stop being current and when the next sweep makes them current again', async t => {
  const s = await setup(t, { currentTtlMs: 1000 }); s.importJobs([job('kept')]); s.search();
  const stream = await s.connect(), coverage = event => event.data.searches[0].coverage;
  assert.equal(coverage(await stream.next()).current, true);
  s.advance(5001); const aged = await stream.next();
  assert.deepEqual(ids(aged), ['kept']); assert.deepEqual([coverage(aged).current, coverage(aged).stale], [false, false]);
  const evidence = { source: 'jobseek_public', metadataFetchedAt: new Date(AT + 5001).toISOString() };
  s.importJobs([job('kept'), job('arrived')].map(row => ({ ...row, evidence, lastObserved: evidence.metadataFetchedAt })));
  const updated = await stream.next(); assert.equal(coverage(updated).current, true); assert(ids(updated).includes('arrived'));
});

test('an unavailable classifier produces a paused active search without inventing a real zero', async t => {
  const s = await setup(t); s.importJobs([job('eligible')]); s.search('a', 'search-a', true); s.pauseProvider();
  const stream = await s.connect(); const paused = await stream.next(); assert.deepEqual(ids(paused), []);
  assert.equal(paused.data.searches[0].continuation.state, 'paused'); assert.equal(paused.data.searches[0].ai.status, 'dependency_unavailable');
});

test('an active revision change closes the stream and cannot initialize work for inactive saved tabs', async t => {
  const s = await setup(t); s.importJobs([job('eligible')]); s.search(); s.search('a', 'inactive-ai', true);
  const stream = await s.connect(); await stream.next();
  assert.equal(s.app.store.db.prepare('SELECT count(*) AS n FROM justup_match_work').get().n, 0);
  s.app.store.db.prepare('DELETE FROM justup_searches WHERE id=?').run('search-a');
  assert.equal((await stream.next('unavailable')).data.reason, 'search_changed');
  assert.equal(s.app.store.db.prepare('SELECT count(*) AS n FROM justup_match_work').get().n, 0);
});

test('oversize canonical events close safely without publishing a partial snapshot', async t => {
  const s = await setup(t, { maxEventBytes: 1024 }); s.importJobs(Array.from({ length: 8 }, (_, i) => job(`eligible-${i}`, AT - (3 + i / 10) * DAY))); s.search();
  const stream = await s.connect(); assert.equal((await stream.next('unavailable')).data.reason, 'dependency_unavailable');
});

test('slow consumers retain one bounded frame and release their connection after the drain deadline', async t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close()); applySchema(db); ensureOwner(db, 'a');
  db.exec("INSERT INTO justup_searches(id,owner_id,revision,accepted_json,created_at,updated_at) VALUES('search-a','a',1,'{}',1,1)");
  let reads = 0;
  const live = createLiveResultsService({ db, feed: { generation: () => null, newestVisible: () => null }, intent: { snapshotKey: () => '', snapshot() { reads++; return {}; } },
    config: { liveResults: { pollMs: 10, drainMs: 20 } } }); t.after(() => live.close());
  const req = new EventEmitter(), res = new EventEmitter(); const writes = [];
  Object.assign(res, { writeHead() {}, flushHeaders() {}, write(frame) { writes.push(frame); return false; },
    end() {}, destroy() { this.destroyed = true; this.emit('destroyed'); } });
  const destroyed = new Promise(resolve => res.once('destroyed', resolve));
  live.openStream({ req, res, readAuthority: () => ({ account: { id: 'a' }, access: paid }), authorityKey: 'test', searchId: 'search-a', revision: 1 });
  let timeout;
  try { await Promise.race([destroyed, new Promise((_, reject) => { timeout = setTimeout(() => reject(Error('Drain deadline did not close the stream')), 1000); })]); }
  finally { clearTimeout(timeout); }
  assert.equal(writes.length, 1); assert.equal(reads, 0); assert.equal(res.destroyed, true);
});

const tables = db => db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'justup_job_titles%' ORDER BY name").all()
  .map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]);

test('naming shown rows tells only which are still results and changes nothing', async t => {
  const s = await setup(t); s.importJobs([job('latest', AT - DAY), job('shown'), job('closed'), job('other', AT - 3 * DAY, 'Designer')]);
  s.search(); s.search('b', 'search-b'); s.downgrade('a');
  s.importJobs([job('latest', AT - DAY), job('shown'), job('other', AT - 3 * DAY, 'Designer')], { observations: [{ id: 'closed', active: false, observedAt: new Date(AT).toISOString() }] });
  const before = tables(s.app.store.db), answer = await s.shown(['shown']);
  assert.deepEqual(answer, { status: 200, body: { searchId: 'search-a', revision: 1, matching: ['shown'] } });
  // Withheld, closed, of another search, and invented: the same answer.
  for (const id of ['latest', 'closed', 'other', 'invented']) assert.deepEqual(await s.shown([id]), { status: 200, body: { searchId: 'search-a', revision: 1, matching: [] } }, id);
  assert.deepEqual((await s.shown(['latest', 'shown'], { owner: 'b' })).body.matching, ['latest', 'shown']);
  assert.deepEqual((await s.shown(Array.from({ length: 200 }, (_, i) => i ? randomUUID() : 'shown'))).body.matching, ['shown']);
  assert.deepEqual(tables(s.app.store.db), before);
  for (const ids of [[], ['shown', 'shown'], Array.from({ length: 201 }, (_, i) => `job-${i}`), [''], ['x'.repeat(129)], [1], 'shown', undefined]) assert.equal((await s.shown(ids)).status, 400, JSON.stringify(ids)?.slice(0, 40));
  assert.equal((await s.shown(['shown'], { body: { revision: 1, ids: ['shown'], extra: true } })).status, 400);
  assert.equal((await s.shown(['shown'], { revision: 2 })).status, 409);
  assert.equal((await s.shown(['shown'], { searchId: 'search-b' })).status, 404);
  assert.equal((await s.shown(['shown'], { headers: { Origin: 'https://elsewhere.example' } })).status, 403);
  assert.equal((await s.shown(['shown'], { headers: { 'X-CSRF-Token': 'x'.repeat(43) } })).status, 403);
});

// One opening each. A reader holds two streams at most: a request for a third is refused with the usual
// 60 seconds, and counts like the others. Over the limit the refusal names what is left of the minute, so the tests
// let one second pass after the first request.
const OVER = 'over the limit';
const opening = async (s, options) => { const { res } = await s.connect('a', options); return res.status === 200 ? 'open' : res.headers.get('retry-after') === '60' ? 'no place' : OVER; };
test('opening a stream counts as a result page: after 30 of either kind the next one waits for the minute to end', async t => {
  const s = await setup(t); s.importJobs([job('shown')]); s.search();
  // The openings of the first minute on a line that always breaks, and pages for the rest.
  assert.equal(await opening(s), 'open'); s.advance(1000);
  for (let i = 1; i < 11; i++) assert.notEqual(await opening(s), OVER);
  for (let i = 0; i < 19; i++) await s.results();
  await assert.rejects(s.results(), { actual: 429 });
  const refused = await s.connect(); assert.equal(refused.res.status, 429); assert.equal(refused.body.error.code, 'rate_limit'); assert.equal(refused.res.headers.get('retry-after'), '59');
  assert.equal((await s.shown(['shown'])).status, 200);
  s.advance(59_000); assert.notEqual(await opening(s), OVER); await s.results();
});
test('thirty openings alone use up the minute as well', async t => {
  const s = await setup(t); s.importJobs([job('shown')]); s.search();
  assert.equal(await opening(s), 'open'); s.advance(1000);
  for (let i = 1; i < 30; i++) assert.notEqual(await opening(s), OVER);
  assert.equal(await opening(s), OVER); await assert.rejects(s.results(), { actual: 429 });
});
test('visitors who use up the result pages of an address leave its accounts alone', async t => {
  const s = await setup(t, { rateLimits: { results: 2, resultsSite: 3 } }); s.importJobs([job('shown')]); s.search();
  const [one, two] = [visitor(s, 'one'), visitor(s, 'two')], opened = [];
  for (const reader of [one, one, one, two, two]) { opened.push(await opening(s, reader)); s.advance(1000); }
  assert.deepEqual(opened, ['open', 'open', OVER, 'open', OVER]);
  assert.equal(await opening(s), 'open'); await s.results();
});

test('naming shown rows counts as a read, not as a change, and outdated listings never empty the page', async t => {
  const s = await setup(t, { sweepTtlMs: 1000, rateLimits: { mutation: 1, read: 5 } }); s.importJobs([job('shown')]); s.search();
  for (let i = 0; i < 4; i++) assert.equal((await s.shown(['shown'])).status, 200);
  s.advance(1001); assert.equal((await s.shown(['shown'])).status, 503); assert.equal((await s.shown(['shown'])).status, 429);
});

test('with an AI condition only rows accepted for their current text stay, and asking starts no check', async t => {
  const s = await setup(t); s.importJobs([job('first'), job('second', AT - 4 * DAY)]); s.search('a', 'search-a', true);
  const count = table => s.app.store.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
  assert.deepEqual((await s.shown(['first', 'second'])).body.matching, []); assert.equal(count('justup_match_work'), 0); assert.equal(count('justup_tasks'), 0);
  const stream = await s.connect(); await stream.next(); await s.work();
  assert.deepEqual((await s.shown(['second', 'first'])).body.matching, ['second', 'first']);
  s.importJobs([job('first'), job('second', AT - 4 * DAY, 'Senior Engineer')]);
  assert.deepEqual((await s.shown(['first', 'second'])).body.matching, ['first']);
});

test('a snapshot holds 96 rows however many match, and the hidden count of the newest two days', async t => {
  const s = await setup(t); s.importJobs([...Array.from({ length: 300 }, (_, i) => job(`old-${String(i).padStart(3, '0')}`, AT - 3 * DAY - i * 1000)), ...Array.from({ length: 7 }, (_, i) => job(`latest-${i}`, AT - DAY - i))]);
  s.search(); s.downgrade('a'); const stream = await s.connect(), event = await stream.next(), page = event.data.searches[0];
  assert.deepEqual(ids(event), Array.from({ length: 96 }, (_, i) => `old-${String(i).padStart(3, '0')}`));
  assert.deepEqual([page.continuation, page.hiddenMatches, page.ai], [{ cursor: null, state: 'open', retryAfterMs: null }, { status: 'exact', count: 7 }, { status: 'not_required' }]);
  assert.match(event.data.basis, /^[0-9a-f]{64}$/); assert(!JSON.stringify(event).includes('latest-')); assert(!JSON.stringify(event).includes('old-096'));
});

test('an unrelated write recomputes nothing; a sweep and passing time do', async t => {
  const s = await setup(t); s.importJobs([job('older'), job('nearly', AT - 2 * DAY + 30_000)]); s.search(); s.downgrade('a');
  let reads = 0; const snapshot = s.intent.snapshot; s.intent.snapshot = request => { reads++; return snapshot(request); };
  const stream = await s.connect(), first = await stream.next(); assert.deepEqual(ids(first), ['older']); assert.equal(reads, 1);
  assert.equal(first.data.newestVisible, job('older').firstObserved, 'the withheld posting is not named');
  s.app.store.db.prepare("UPDATE justup_searches SET updated_at=updated_at+1 WHERE owner_id<>'nobody'").run();
  await new Promise(resolve => setTimeout(resolve, 150)); assert.equal(reads, 1);
  // The posting becomes two days old: nothing is written, and the reader gets it within a minute.
  s.advance(60_000); const aged = await stream.next(); assert.deepEqual(ids(aged), ['nearly', 'older']); assert.equal(aged.data.newestVisible, new Date(AT - 2 * DAY + 30_000).toISOString()); assert.equal(aged.data.basis, first.data.basis);
  const at = new Date(AT + 60_000).toISOString();
  s.importJobs([job('older'), job('nearly', AT - 2 * DAY + 30_000)].map(row => ({ ...row, lastObserved: at, evidence: { ...row.evidence, metadataFetchedAt: at, bodyFetchedAt: at } }))); const swept = await stream.next();
  assert.deepEqual(ids(swept), ids(aged)); assert.notEqual(swept.data.basis, first.data.basis);
});

// A signed-out reader with one search; returns how they connect to it.
const visitor = (s, seed, ai = false) => { const { token, principal } = s.identity.open(createHash('sha256').update(seed).digest('base64url')); s.search(principal.visitor.id, `visitor-${seed}`, ai); return { visitorToken: token, searchId: `visitor-${seed}` }; };
test('streams of signed-out readers are limited together and for each network, and leave places for accounts', async t => {
  for (const limits of [{ maxConnections: 3, maxVisitorConnections: 1 }, { maxConnections: 3, maxVisitorConnectionsPerNetwork: 1 }]) {
    const s = await setup(t, limits); s.importJobs([job('eligible')]); s.search(); s.search('b', 'search-b');
    assert.equal((await s.connect('a', visitor(s, 'one'))).res.status, 200); assert.equal((await s.connect('a', visitor(s, 'two'))).res.status, 429);
    assert.equal((await s.connect('a')).res.status, 200); assert.equal((await s.connect('b')).res.status, 200); assert.equal((await s.connect('b')).res.status, 429);
  }
});

test('signed-out readers and one network of them get a share of the places for AI searches', async t => {
  for (const limits of [{ maxAiConnections: 3, maxVisitorAiConnections: 1 }, { maxAiConnections: 3, maxVisitorAiConnectionsPerNetwork: 1 }]) {
    const s = await setup(t, limits); s.importJobs([job('eligible')]); s.search('a', 'search-a', true); s.search('b', 'search-b', true);
    assert.equal((await s.connect('a', visitor(s, 'one', true))).res.status, 200); assert.equal((await s.connect('a', visitor(s, 'two', true))).res.status, 429);
    assert.equal((await s.connect('a', visitor(s, 'three'))).res.status, 200, 'a search without AI is not held to that share');
    assert.equal((await s.connect('a')).res.status, 200); assert.equal((await s.connect('b')).res.status, 200); assert.equal((await s.connect('b')).res.status, 429);
  }
});
test('by default one network of signed-out readers leaves most places for AI searches free', async t => {
  const s = await setup(t); s.importJobs([job('eligible')]);
  let open = 0; for (let i = 0; i < 8; i++) if ((await s.connect('a', visitor(s, `reader-${i}`, true))).res.status === 200) open++;
  assert.equal(open, 4); s.search('a', 'search-a', true); assert.equal((await s.connect('a')).res.status, 200);
});

test('searches with an AI condition have few places of their own', async t => {
  const s = await setup(t, { maxAiConnections: 1 }); s.importJobs([job('eligible')]); s.search('a', 'search-a', true); s.search('b', 'search-b', true); s.search('b', 'plain-b');
  assert.equal((await s.connect('a')).res.status, 200); assert.equal((await s.connect('b')).res.status, 429);
  assert.equal((await s.connect('b', { searchId: 'plain-b' })).res.status, 200);
});

test('a change while a snapshot is computed reaches the reader with the next poll', async t => {
  const s = await setup(t); s.importJobs([job('first')]); s.search('a', 'search-a', true);
  const reading = Promise.withResolvers(), go = Promise.withResolvers(), snapshot = s.intent.snapshot; let reads = 0;
  s.intent.snapshot = async request => { const page = await snapshot(request); if (++reads === 2) { reading.resolve(); await go.promise; } return page; };
  const stream = await s.connect(); assert.deepEqual(ids(await stream.next()), []);
  // The decision is stored after the second snapshot was read and before it is kept.
  await reading.promise; await s.work(); go.resolve();
  assert.deepEqual(ids(await stream.next()), ['first']);
});

test('a visitor asks about shown rows of their own searches only, and access changes show in the event', async t => {
  const s = await setup(t); s.importJobs([job('latest', AT - DAY), job('shown')]); s.search();
  const { token, principal } = s.identity.open(createHash('sha256').update('asking-visitor').digest('base64url')); s.search(principal.visitor.id, 'visitor-search');
  const ask = searchId => s.shown(['latest', 'shown'], { searchId, visitorToken: token });
  assert.deepEqual(await ask('visitor-search'), { status: 200, body: { searchId: 'visitor-search', revision: 1, matching: ['shown'] } });
  assert.equal((await ask('search-a')).status, 404);
  assert.equal((await s.shown(['shown'], { searchId: 'visitor-search', visitorToken: token, headers: { 'X-CSRF-Token': 'x'.repeat(43) } })).status, 403);
  const stream = await s.connect(), full = await stream.next(); s.downgrade('a'); const guest = await stream.next();
  assert.match(full.data.access, /^[0-9a-f]{64}$/); assert.notEqual(guest.data.access, full.data.access);
});
