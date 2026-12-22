// Durable matching integration tests with isolated SQLite and synthetic evidence.
// The core task queue owns lease mechanics; this suite proves its feature boundary.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { createMatchingService, READ_WINDOW_MS, UNREAD_RETRY_MS } from './matching.mjs';
import { createFakeJevClient, fakeDescriptions, FAKE_CLASSIFIER_VERSION } from './jev-fake.mjs';
import { CLASSIFIER_VERSION, JEV_INPUT_NANODOLLARS_PER_TOKEN, JEV_MAX_CANDIDATES, JEV_PROVIDER, planJevBatch, readJevLimits } from './jev.mjs';
import { createSpendLedger } from './spend-ledger.mjs';
import { createDescriptionReader } from './descriptions.mjs';
import { createFakeSource, FAKE_SOURCE } from './fixtures/job-source.mjs';

const START = Date.parse('2026-10-31T16:00:00Z');
const owner = 'owner-1';
const viewer = { account: { id: owner }, expiresAt: new Date(START + 86_400_000).toISOString(), access: { kind: 'free', fullAccess: true } };
const configuration = { schemaVersion: 1, filters: { titleAny: ['engineer'] }, residualAi: { condition: 'A documented four day week.', requirementIds: ['r1'] } };
const DESCRIPTION = 'The job offers a documented four day working week, with regular office hours. '.repeat(4);
function makeJob(i, extra = {}) {
  return { id: `synthetic-${String(i).padStart(4, '0')}`, title: `Synthetic engineer ${i}`, companyName: 'Example',
    firstObserved: new Date(START - i * 60_000).toISOString(), ...extra };
}
// The default provider is the fake JEV client behind a real spend ledger; it
// answers by job title, since the provider never sees job IDs.
function setup(t, { count = 10, decisions = () => 'accepted', matching = {}, provider: suppliedProvider, read = () => ({ text: DESCRIPTION }), limits = readJevLimits({}) } = {}) {
  const db = new DatabaseSync(':memory:'); db.exec('PRAGMA foreign_keys=ON;'); t.after(() => db.close());
  let time = START, generation = 'import-1', stale = false,currentAccess=viewer.access;
  const authority=id=>id.startsWith('visitor:')?{visitor:{id},access:currentAccess}:{account:{id},access:currentAccess};
  let jobs = Array.from({ length: count }, (_, i) => makeJob(i));
  let calls = 0;
  const reads = [], descriptions = { read: async (job, options) => { reads.push(job.id); return read(job, options); } };
  const tasksMap = new Map();
  const tasks = {
    enqueue(input) {
      const existing = [...tasksMap.values()].find((x) => x.requestKey === input.requestKey);
      if (existing) return structuredClone(existing);
      const value = { ...structuredClone(input), id: randomUUID(), status: 'pending', leaseToken: null, leaseUntil: null };
      tasksMap.set(value.id, value); return structuredClone(value);
    },
    get(ownerId, id) { const value = tasksMap.get(id); return value?.ownerId === ownerId ? structuredClone(value) : null; },
    claim() { const value = [...tasksMap.values()].find((x) => x.status === 'pending'); if (!value) return null;
      Object.assign(value, { status: 'running', leaseToken: randomUUID(), leaseUntil: time + 30_000 }); return structuredClone(value); },
    complete(id, token, result) { const value = tasksMap.get(id);
      if (!value || value.status !== 'running' || value.leaseToken !== token || value.leaseUntil <= time) return false;
      Object.assign(value, result); return true; },
    delete(ownerId, id) { if (tasksMap.get(id)?.ownerId === ownerId) return tasksMap.delete(id); return false; },
  };
  const feed = { generation: () => generation, coverage: () => ({ kind: 'imported_snapshot', verifiedAt: new Date(START).toISOString(), stale }),
    eligibleJobs: () => stale ? [] : jobs.filter((j) => Date.parse(j.firstObserved) >= time - 14 * 86_400_000),
    restrictedLatestJobs: () => stale ? [] : jobs.filter((j) => Date.parse(j.firstObserved) >= time - 14 * 86_400_000),
    publicJob: (j) => ({ id: j.id, title: j.title, firstObserved: j.firstObserved }) };
  const ledger = createSpendLedger({ db, limits: { [JEV_PROVIDER]: limits }, now: () => time });
  const provider = suppliedProvider ?? createFakeJevClient({ ledger, now: () => time, onRequest: () => { calls++; },
    decide: (posting) => decisions(jobs.find((j) => j.title === posting.title)) });
  const { batchSize, ...settings } = matching;
  const service = createMatchingService({ db, feed, tasks, provider, descriptions, ledger, config: { matching: settings }, ...(batchSize ? { batchSize } : {}), ownerAuthority:authority,revisionIsCurrent:()=>true, now: () => time });
  const page = (overrides = {}) => service.page({ ownerId: owner, searchId: 'search-1', revision: 1,
    configuration, jobs: feed.eligibleJobs(), viewer, coverage: feed.coverage(), generation, ...overrides });
  const run = async () => { const task = tasks.claim(); assert(task, 'expected queued work'); return service.runTask(task); };
  const hidden = () => service.hiddenCount({ ownerId: owner, searchId: 'search-1', revision: 1,
    configuration, jobs: feed.restrictedLatestJobs(), viewer, coverage: feed.coverage(), generation });
  return { db, service, page, hidden, run, tasks, tasksMap, provider, ledger, feed, calls: () => calls, reads,
    time: () => time, advance: (ms) => { time += ms; }, setJobs: (value) => { jobs = value; },
    jobs: () => jobs,authority,setAccess:value=>currentAccess=value, setGeneration: (v) => { generation = v; }, setStale: (v) => { stale = v; } };
}

test('only supplied primary candidates are evaluated and public pages preserve newest-first order', async (t) => {
  const s = setup(t, { count: 8 });
  const selected = [s.jobs()[5], s.jobs()[1], s.jobs()[3]];
  const first = s.page({ jobs: selected }); assert.equal(first.continuation.state, 'pending'); assert.deepEqual(first.items, []);
  const task = await s.run(); assert.equal(task.committed, true); assert.equal(task.output.evaluated, 3);
  const second = s.page({ jobs: selected, cursor: first.continuation.cursor });
  assert.deepEqual(second.items.map((j) => j.id), [1, 3, 5].map((i) => makeJob(i).id));
  assert.equal(second.continuation.state, 'exhausted'); assert(!JSON.stringify(second).includes('bodyText'));
});

test('an older accepted row waits for the newest unresolved row', async (t) => {
  const s = setup(t, { count: 3 }); const first = s.page();
  const scan = s.db.prepare('SELECT id FROM justup_match_scans').get();
  s.db.prepare("UPDATE justup_match_jobs SET decision='accepted' WHERE scan_id=? AND position=2").run(scan.id);
  const waiting = s.page({ cursor: first.continuation.cursor }); assert.deepEqual(waiting.items, []); assert.equal(waiting.continuation.state, 'pending');
  await s.run();
  assert.deepEqual(s.page({ cursor: waiting.continuation.cursor }).items.map((j) => j.id), s.jobs().map((j) => j.id));
});

test('zero-yield work resumes one batch per task until the scan ends, then drains its accepted buffer', async (t) => {
  const s = setup(t, { count: 80, matching: { batchSize: 8 },
    decisions: (j) => Number(j.id.slice(-4)) >= 72 ? 'accepted' : 'rejected' });
  let result = s.page(); let zeroPages = 0;
  for (let i = 0; i < 10 && result.continuation.state !== 'exhausted'; i++) {
    await s.run(); result = s.page({ cursor: result.continuation.cursor, limit: 3 });
    if (!result.items.length) { zeroPages++; assert.notEqual(result.continuation.state, 'exhausted'); }
    if (!s.tasksMap.size || ![...s.tasksMap.values()].some((x) => x.status === 'pending')) break;
  }
  assert.equal(zeroPages, 9); assert.equal(s.calls(), 10); assert.equal(result.items[0].id, makeJob(72).id); assert.equal(result.continuation.state, 'open');
  const next = s.page({ cursor: result.continuation.cursor, limit: 50 });
  assert.equal(next.items.length, 5); assert.equal(next.continuation.state, 'exhausted');
});

test('a scan over more than 1,000 primary matches adds candidates in windows and checks every one in order', async (t) => {
  const s = setup(t, { count: 1203,
    decisions: (j) => ['synthetic-0005', 'synthetic-1100'].includes(j.id) ? 'accepted' : 'rejected' });
  const stored = () => s.db.prepare('SELECT count(*) AS n FROM justup_match_jobs').get().n;
  let result = s.page({ limit: 50 }); const items = [...result.items];
  assert.equal(stored(), 1000, 'the first window only');
  for (let guard = 0; result.continuation.state !== 'exhausted' && guard < 400; guard++) {
    if ([...s.tasksMap.values()].some((x) => x.status === 'pending')) await s.run();
    result = s.page({ limit: 50, cursor: result.continuation.cursor }); items.push(...result.items);
  }
  assert.equal(result.continuation.state, 'exhausted');
  assert.equal(stored(), 1203);
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM justup_match_jobs WHERE decision IS NULL').get().n, 0);
  assert.deepEqual(items.map((j) => j.id), ['synthetic-0005', 'synthetic-1100']);
  assert.equal(result.ai.status, 'complete');
});

test('stored verdicts for a whole window never make a partial scan look complete', async (t) => {
  const s = setup(t, { count: 2300, matching: { batchSize: 9 }, decisions: (j) => ['synthetic-0005', 'synthetic-1100', 'synthetic-2299'].includes(j.id) ? 'accepted' : 'rejected' });
  let result = s.page({ limit: 50 });
  for (let guard = 0; result.continuation.state !== 'exhausted' && guard < 400; guard++) {
    if ([...s.tasksMap.values()].some((x) => x.status === 'pending')) await s.run();
    result = s.page({ limit: 50, cursor: result.continuation.cursor });
  }
  // Another search with the same condition finds every verdict stored.
  const second = { ownerId: owner, searchId: 'search-2', revision: 1, configuration, jobs: s.feed.eligibleJobs(), viewer, coverage: s.feed.coverage(), generation: 'import-1' };
  const candidates = (searchId) => s.db.prepare('SELECT count(*) AS n FROM justup_match_jobs j JOIN justup_match_scans s ON s.id=j.scan_id WHERE s.search_id=?').get(searchId).n;
  // Each read adds one window, says that more is to come and changes what a live stream watches.
  const reads = [1000, 2000, 2300].map((stored) => {
    const before = JSON.stringify(s.service.progress(owner, 'search-2')), snapshot = s.service.snapshot(second);
    assert.equal(candidates('search-2'), stored); assert.notEqual(JSON.stringify(s.service.progress(owner, 'search-2')), before);
    return snapshot;
  });
  assert.deepEqual(reads.map((read) => [read.continuation.state, read.ai.status]), [['pending', 'matching'], ['pending', 'matching'], ['exhausted', 'complete']]);
  assert.deepEqual(reads.map((read) => read.items.map((j) => j.id)), [['synthetic-0005'], ['synthetic-0005', 'synthetic-1100'], ['synthetic-0005', 'synthetic-1100', 'synthetic-2299']]);
  // A reader pages through the windows too, and nothing is checked again.
  const calls = s.calls(), third = { ...second, searchId: 'search-3', limit: 50 }, items = [];
  let page = s.service.page(third), pages = 1;
  for (items.push(...page.items); page.continuation.state !== 'exhausted' && pages < 10; pages++) items.push(...(page = s.service.page({ ...third, cursor: page.continuation.cursor })).items);
  assert.deepEqual([pages, items.length, s.calls()], [3, 3, calls]);
  // One posting without a verdict keeps the end open.
  s.db.prepare("DELETE FROM justup_match_verdicts WHERE cache_key=(SELECT cache_key FROM justup_match_jobs WHERE job_id='synthetic-1500' LIMIT 1)").run();
  let last; for (let i = 0; i < 5; i++) last = s.service.snapshot({ ...second, searchId: 'search-4' });
  assert.equal(last.continuation.state, 'pending');
  assert.deepEqual(last.items.map((j) => j.id), ['synthetic-0005', 'synthetic-1100']);
});

test('a hidden count waits for every candidate even when all verdicts are stored', async (t) => {
  const s = setup(t, { count: 1500, matching: { batchSize: 9 } });
  let result = s.page({ limit: 50 });
  for (let guard = 0; result.continuation.state !== 'exhausted' && guard < 400; guard++) {
    if ([...s.tasksMap.values()].some((x) => x.status === 'pending')) await s.run();
    result = s.page({ limit: 50, cursor: result.continuation.cursor });
  }
  s.setAccess({ kind: 'guest', fullAccess: false });
  assert.deepEqual([s.hidden(), s.hidden()], [{ status: 'lower_bound', count: 1000 }, { status: 'exact', count: 1500 }]);
});

test('a hidden count over more than 1,000 candidates advances only while it is read, and reaches the exact count', async (t) => {
  const s = setup(t, { count: 1203,
    decisions: (j) => ['synthetic-0005', 'synthetic-1100'].includes(j.id) ? 'accepted' : 'rejected' });
  s.setAccess({ kind: 'visitor', fullAccess: false });
  const pending = () => [...s.tasksMap.values()].filter((x) => x.status === 'pending');
  assert.equal(s.hidden().status, 'pending');
  assert.equal(pending().length, 1);
  await s.run();
  assert.equal(s.calls(), 1, 'one batch per task');
  // Nobody reads: the scan stops.
  s.advance(READ_WINDOW_MS);
  assert.equal(s.service.snapshotHiddenCount({ ownerId: owner, searchId: 'search-1', revision: 1, configuration,
    jobs: s.feed.restrictedLatestJobs(), viewer, coverage: s.feed.coverage(), generation: 'import-1' }).status, 'lower_bound');
  assert.equal(pending().length, 0, 'a snapshot is not a read');
  // A task leased before the reader left makes no call either.
  s.hidden(); s.advance(READ_WINDOW_MS); await s.run();
  assert.equal(s.calls(), 1);
  // While it is read, it continues to the exact count.
  let result;
  for (let guard = 0; guard < 200; guard++) {
    result = s.hidden();
    if (result.status === 'exact') break;
    await s.run(); s.advance(1000);
  }
  assert.deepEqual(result, { status: 'exact', count: 2 });
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM justup_match_jobs WHERE decision IS NULL').get().n, 0);
  assert.equal(s.calls(), Math.ceil(1203 / JEV_MAX_CANDIDATES), "every candidate is checked once");
});

test('a posting whose description cannot be judged stays unchecked and the rest are checked', async (t) => {
  const answers = { 'synthetic-0000': { error: 'missing' }, 'synthetic-0001': { error: 'too_large' }, 'synthetic-0002': { text: 'x'.repeat(20_000) },
    'synthetic-0003': { text: 'Too short to judge.' }, 'synthetic-0004': { error: 'unavailable' }, 'synthetic-0005': { error: 'invalid' } };
  const s = setup(t, { count: 9, read: (job) => answers[job.id] ?? { text: DESCRIPTION } });
  const result = s.page(); await s.run();
  const end = s.page({ cursor: result.continuation.cursor });
  assert.deepEqual(end.items.map((j) => j.id), [6, 7, 8].map((i) => makeJob(i).id)); assert.equal(end.continuation.state, 'exhausted');
  assert.deepEqual(end.ai, { status: 'insufficient_evidence' });
  // Another search with the condition reads nothing again; after an hour only what may have changed is read.
  s.page({ searchId: 'search-2' }); assert.equal(s.reads.length, 9);
  s.advance(UNREAD_RETRY_MS); answers['synthetic-0000'] = answers['synthetic-0004'] = { text: DESCRIPTION };
  const later = s.page({ searchId: 'search-3' }); await s.run();
  assert.deepEqual(s.reads.slice(9), ['synthetic-0000', 'synthetic-0004']);
  assert.equal(s.page({ searchId: 'search-3', cursor: later.continuation.cursor }).items.length, 5);
});

test('while the description host is down the feed moves on slowly, and it recovers without a new search', async (t) => {
  let down = true;
  const s = setup(t, { count: 20, read: () => down ? { error: 'unavailable' } : { text: DESCRIPTION } });
  const first = s.page(), task = await s.run();
  assert.deepEqual([task.output.pause, task.output.insufficient, s.calls()], ['dependency_unavailable', 6, 0]);
  const paused = s.page({ cursor: first.continuation.cursor });
  assert.deepEqual([paused.continuation.state, paused.ai.status, paused.items], ['paused', 'dependency_unavailable', []]);
  down = false; s.advance(5001);
  s.page({ cursor: paused.continuation.cursor }); await s.run();
  assert.deepEqual(s.page({ cursor: paused.continuation.cursor }).items.map((j) => j.id), s.jobs().slice(6, 6 + JEV_MAX_CANDIDATES).map((j) => j.id));
});

// The real description reader against a fake host. Its waits advance the test clock.
function hosted(t, options = {}) {
  const source = createFakeSource({ bodies: Object.fromEntries(Array.from({ length: 60 }, (_, i) => [makeJob(i).id, `<p>${DESCRIPTION}</p>`])) });
  let s;
  const reader = createDescriptionReader({ origin: FAKE_SOURCE.assetOrigin, fetch: source.fetch, now: () => s.time(), sleep: async (ms) => { s.advance(ms); } });
  s = setup(t, { read: (job, limits) => reader.read(job, limits), ...options });
  const decided = () => s.db.prepare('SELECT count(*) AS n FROM justup_match_jobs WHERE decision IS NOT NULL').get().n;
  return { ...s, source, decided };
}

test('a host that asks to wait leaves the postings undecided and the scan paused until then', async (t) => {
  const s = hosted(t, { count: 40 });
  s.source.fail = (kind, call) => call === 1 ? new Response('', { status: 429, headers: { 'Retry-After': '30' } }) : null;
  const first = s.page(), started = s.time(), task = await s.run();
  // Five requests were already on their way behind the refused one; nothing else is asked for or marked.
  assert.deepEqual([task.output.pause, task.output.insufficient, s.decided(), s.source.calls.body.length], ['dependency_unavailable', 0, 5, 6]);
  assert.equal(s.db.prepare('SELECT decision FROM justup_match_jobs WHERE position=0').get().decision, null);
  assert.ok(s.time() < started + 15_000, 'a check does not wait for the host longer than its limit');
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM justup_match_verdicts WHERE decision=?').get('insufficient_evidence').n, 0);
  const { retry_at: retryAt } = s.db.prepare('SELECT retry_at FROM justup_match_scans').get();
  assert.ok(retryAt >= started + 30_000 && retryAt <= started + 32_000, `resumes after ${retryAt - started} ms`);
  const asked = s.source.calls.body.length;
  s.advance(retryAt - 1 - s.time()); s.page({ cursor: first.continuation.cursor }); assert.equal(s.tasks.claim(), null);
  assert.equal(s.source.calls.body.length, asked);
  s.advance(1); s.page({ cursor: first.continuation.cursor }); await s.run();
  assert.deepEqual(s.page({ cursor: first.continuation.cursor }).items.map((j) => j.id), s.jobs().slice(0, 12).map((j) => j.id));
});

test('a cancelled check sends no further description request', async (t) => {
  const s = hosted(t, { count: 40 }), controller = new AbortController();
  s.source.fail = () => { controller.abort(); return null; };
  s.page(); const task = s.tasks.claim();
  assert.equal((await s.service.runTask(task, { signal: controller.signal })).errorCode, 'task_interrupted');
  assert.deepEqual([s.source.calls.body.length, s.decided(), s.calls()], [1, 0, 0]);
});

test('no provider call starts without the time to finish it; the next task makes it', async (t) => {
  let slow = true, s;
  s = setup(t, { count: 2, read: () => { if (slow) s.advance(23_000); slow = false; return { text: DESCRIPTION }; }, matching: { workMs: 36_000 } });
  const first = s.page(), task = await s.run();
  assert.deepEqual([task.status, task.output.evaluated, task.output.attempts, s.calls()], ['succeeded', 0, 0, 0]);
  s.page({ cursor: first.continuation.cursor }); await s.run();
  assert.equal(s.page({ cursor: first.continuation.cursor }).items.length, 2);
});

test('a check reads descriptions in feed order, only as many as one request holds', async (t) => {
  const s = setup(t, { count: 60, read: () => ({ text: 'A documented four day week. '.repeat(170) }) });
  s.page(); await s.run();
  const [scan] = s.db.prepare("SELECT count(*) AS n FROM justup_match_jobs WHERE decision='accepted'").all();
  assert.ok(scan.n >= 4 && scan.n < 12, `${scan.n} long postings fit one request`);
  assert.deepEqual(s.reads, s.jobs().slice(0, s.reads.length).map((j) => j.id));
  assert.ok(s.reads.length <= scan.n + 6);
});

test('only complete visible evidence checks distinguish confirmed zero from uncertainty', async (t) => {
  for (const decision of ['rejected', 'insufficient_evidence']) {
    const s = setup(t, { count: 2, decisions: () => decision });
    const first = s.page();
    assert.deepEqual(first.ai, { status: 'matching' });
    await s.run();
    const result = s.page({ cursor: first.continuation.cursor });
    assert.deepEqual(result.items, []);
    assert.equal(result.continuation.state, 'exhausted');
    const status = decision === 'rejected' ? 'complete' : 'insufficient_evidence';
    assert.deepEqual(result.ai, { status });
    const snapshot = s.service.snapshot({ ownerId: owner, searchId: 'search-1', revision: 1,
      configuration, jobs: s.jobs(), viewer });
    assert.deepEqual(snapshot.ai, { status });
  }
});

test('a request holds at most the postings the classifier version covers', async (t) => {
  const s = setup(t, { count: 25 }); s.page();
  assert.equal((await s.run()).output.evaluated, JEV_MAX_CANDIDATES); assert.equal(s.calls(), 1);
  assert.throws(() => setup(t, { matching: { batchSize: JEV_MAX_CANDIDATES + 1 } }), /Invalid matching bounds/);
});

test('provider failure pauses and retains the condition, cursor, scan position and unresolved rows', async (t) => {
  let failing = true;
  const provider = { classifierVersion: CLASSIFIER_VERSION, available: () => true, classify: async ({ jobs }) => {
    if (failing) throw Object.assign(new Error('safe fake outage'), { code: 'provider_unavailable' });
    return { decisions: jobs.map((j) => ({ id: j.id, decision: 'accepted' })) };
  } };
  const s = setup(t, { count: 2, provider }); const first = s.page(); const task = await s.run();
  assert.equal(task.status, 'warning'); assert.equal(task.output.pause, 'provider_unavailable');
  const paused = s.page({ cursor: first.continuation.cursor }); assert.equal(paused.continuation.state, 'paused'); assert.deepEqual(paused.items, []);
  assert.deepEqual(paused.ai, { status: 'provider_unavailable' });
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM justup_match_jobs WHERE decision IS NULL').get().n, 2);
  assert.equal(s.db.prepare('SELECT condition FROM justup_match_scans').get().condition, configuration.residualAi.condition);
  failing = false; s.advance(5001); s.page({ cursor: paused.continuation.cursor }); await s.run();
  assert.equal(s.page({ cursor: paused.continuation.cursor }).items.length, 2);
});

test('disabled providers and stale imports report paused rather than fabricated rejection/exhaustion', (t) => {
  const s = setup(t, { provider: { classifierVersion: CLASSIFIER_VERSION, available: () => false } }); const result = s.page();
  assert.equal(result.continuation.state, 'paused'); assert.equal(result.ai.status, 'dependency_unavailable'); assert.equal(s.tasksMap.size, 0);
  s.setStale(true); const stale = s.page({ cursor: result.continuation.cursor });
  assert.equal(stale.continuation.state, 'paused'); assert.equal(stale.ai.status, 'import_unavailable');
});

test('API heartbeat readiness queues without credentials and cannot enable provider execution', async (t) => {
  let requests = 0, published = FAKE_CLASSIFIER_VERSION;
  t.mock.method(globalThis, 'fetch', async () => { requests++; throw new Error('HTTP forbidden in API role'); });
  const s = setup(t, { count: 2 });
  const api = createMatchingService({ db: s.db, feed: s.feed, tasks: s.tasks,ownerAuthority:s.authority,revisionIsCurrent:()=>true, now: s.time,
    readOnlyProvider: true, runnerClassifier: () => published });
  const args = { ownerId: owner, searchId: 'api-search', revision: 1, configuration, jobs: s.jobs(), viewer };
  assert.equal(api.available(), true); assert.equal(api.readiness().executionAvailable, false);
  assert.equal(api.readiness().role, 'queue');
  const initial = api.page(args); assert.equal(initial.continuation.state, 'pending');
  // The scan carries the version the runner published, so the fake worker runs it.
  assert.equal(s.db.prepare("SELECT classifier FROM justup_match_scans WHERE search_id='api-search'").get().classifier, FAKE_CLASSIFIER_VERSION);
  const task = s.tasks.claim(); assert.equal(task.kind, 'ai_match');
  const result = await api.runTask(task);
  assert.equal(result.output.pause, 'dependency_unavailable'); assert.equal(requests, 0);
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM justup_match_jobs WHERE decision IS NULL').get().n, 2);
  // The actual worker instance can consume the API's queued scan and the
  // keyless API can subsequently deliver its exact committed decisions.
  s.advance(5001); api.page({ ...args, cursor: initial.continuation.cursor });
  const completed = await s.run(); assert.equal(completed.committed, true);
  // Without a published version AI matching is unavailable, and the API keeps
  // the last version seen, so the scan and its decisions stay readable.
  published = null;
  const confirmed = api.page({ ...args, cursor: initial.continuation.cursor });
  assert.equal(confirmed.items.length, 2); assert.equal(confirmed.continuation.state, 'exhausted');
  const paused = api.page({ ...args, searchId: 'unprocessed-search',
    configuration: { ...configuration, residualAi: { condition: 'A different unresolved condition.' } } });
  assert.equal(paused.continuation.state, 'paused'); assert.equal(paused.ai.status, 'dependency_unavailable');
  assert.equal(api.available(), false);
  const brokenHeartbeat = createMatchingService({ db: s.db, feed: s.feed, tasks: s.tasks,ownerAuthority:s.authority,revisionIsCurrent:()=>true,
    readOnlyProvider: true, runnerClassifier: () => { throw new Error('heartbeat unavailable'); } });
  assert.equal(brokenHeartbeat.available(), false);
  const workerCannotBorrowHeartbeat = createMatchingService({ db: s.db, feed: s.feed, tasks: s.tasks,ownerAuthority:s.authority,revisionIsCurrent:()=>true,
    provider: { classifierVersion: CLASSIFIER_VERSION, available: () => false }, descriptions: fakeDescriptions(DESCRIPTION), runnerClassifier: () => CLASSIFIER_VERSION });
  assert.equal(workerCannotBorrowHeartbeat.available(), false);
});

test('API role prohibits execution even if a provider is accidentally injected and deletes owner spend rows', async (t) => {
  let executed = 0;
  const s = setup(t, { count: 1 });
  // The keyless API ledger has no limits; it deletes owner rows and keeps app rows.
  const api = createMatchingService({ db: s.db, feed: s.feed, tasks: s.tasks,ownerAuthority:s.authority,revisionIsCurrent:()=>true, now: s.time,
    readOnlyProvider: true, runnerClassifier: () => CLASSIFIER_VERSION, ledger: createSpendLedger({ db: s.db, now: s.time }) });
  s.ledger.settle(s.ledger.reserve({ provider: JEV_PROVIDER, workload: 'ai_filter', subject: { scope: 'account', id: owner }, amountNanodollars: 4200 }).id, 100);
  const inFlight = s.ledger.reserve({ provider: JEV_PROVIDER, workload: 'ai_filter', subject: { scope: 'account', id: owner }, amountNanodollars: 4200 });
  const guarded = createMatchingService({ db: s.db, feed: s.feed, tasks: s.tasks,ownerAuthority:s.authority,revisionIsCurrent:()=>true, now: s.time,
    readOnlyProvider: true, runnerClassifier: () => CLASSIFIER_VERSION,
    provider: { classifierVersion: CLASSIFIER_VERSION, available: () => true, classify: async () => { executed++; return { decisions: [] }; } } });
  guarded.page({ ownerId: owner, searchId: 'guarded', revision: 1, configuration, jobs: s.jobs(), viewer });
  const task = s.tasks.claim(), result = await guarded.runTask(task);
  assert.equal(result.output.pause, 'dependency_unavailable'); assert.equal(executed, 0);
  s.db.exec('BEGIN IMMEDIATE'); api.deleteAccountData(owner); s.db.exec('COMMIT');
  s.ledger.settle(inFlight.id, 200);
  assert.equal(s.db.prepare("SELECT count(*) AS n FROM justup_model_spend WHERE scope<>'app'").get().n, 0);
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM justup_model_spend_reservations WHERE scope_key IS NOT NULL').get().n, 0);
  assert.deepEqual({ ...s.db.prepare("SELECT calls, settled_nano FROM justup_model_spend WHERE scope='app'").get() }, { calls: 2, settled_nano: 300 });
});

test('cursors bind owner, revision, condition, access, import generation and ten-minute expiry', (t) => {
  const s = setup(t); const result = s.page(); const cursor = result.continuation.cursor;
  assert(!cursor.includes('synthetic')); assert.equal(cursor.length, 43);
  for (const changes of [{ revision: 2 }, { configuration: { ...configuration, residualAi: { condition: 'Another requirement' } } },
 { generation: 'import-2' }]) {
    assert.throws(() => s.page({ ...changes, cursor }), { code: 'stale_cursor', status: 409 });
  }
  s.setAccess({...viewer.access,fullAccess:false});assert.throws(()=>s.page({cursor}),{code:'stale_cursor'});s.setAccess(viewer.access);
  assert.throws(() => s.page({ ownerId: 'other', cursor }), { code: 'forbidden' });
  assert.throws(() => s.page({ viewer: null, cursor }), { code: 'unauthenticated' });
  s.advance(600_000); s.db.exec("CREATE TRIGGER keep_cursor BEFORE DELETE ON justup_match_cursors BEGIN SELECT raise(ABORT,'synthetic damage'); END");
  assert.throws(() => s.service.cleanup(), /synthetic damage/); assert.throws(() => s.page({ cursor }), { code: 'stale_cursor', status: 409 }); s.db.exec('DROP TRIGGER keep_cursor');
  assert.throws(() => s.page({ cursor }), { code: 'stale_cursor', status: 409 });
});

test('delivery rechecks eligible/primary membership and evidence before serializing', async (t) => {
  const s = setup(t, { count: 4 }); const result = s.page(); await s.run();
  s.setJobs([s.jobs()[1], s.jobs()[2], { ...s.jobs()[3], title: 'Changed title' }]);
  assert.throws(()=>s.page({cursor:result.continuation.cursor,jobs:[s.jobs()[0],s.jobs()[2]]}),{code:'stale_cursor'});
  const end = s.page({ jobs: [s.jobs()[0], s.jobs()[2]] });
  assert.deepEqual(end.items.map((j) => j.id), [makeJob(1).id]);
});

test('visible uncertainty stays bound to unchanged evidence during a feed update', async (t) => {
  const s = setup(t, { count: 1, decisions: () => 'insufficient_evidence' });
  const first = s.page();
  await s.run();
  const [original] = s.jobs();
  const updated = { ...original, title: 'Updated posting title' };
  let reads = 0;
  s.feed.eligibleJobs = () => ++reads === 1 ? [original] : [updated];

  const result = s.service.page({ ownerId: owner, searchId: 'search-1', revision: 1, configuration,
    jobs: [original], viewer, cursor: first.continuation.cursor });
  assert.deepEqual(result.items, []);
  assert.deepEqual(result.ai, { status: 'complete' });
});

test('exact decisions deduplicate repeated searches but invalidate changed condition/posting/version', async (t) => {
  const s = setup(t, { count: 3 }); s.page(); await s.run(); assert.equal(s.calls(), 1);
  const other = s.page({ searchId: 'search-2' }); assert.equal(other.items.length, 3); assert.equal(s.calls(), 1);
  s.page({ searchId: 'search-3', configuration: { ...configuration, residualAi: { condition: 'A different condition' } } }); await s.run(); assert.equal(s.calls(), 2);
  s.setJobs(s.jobs().map((j) => ({ ...j, title: `${j.title} (new)` })));
  s.page({ searchId: 'search-4' }); await s.run(); assert.equal(s.calls(), 3);
  const upgraded = createMatchingService({ db: s.db, feed: s.feed, tasks: s.tasks,ownerAuthority:s.authority,revisionIsCurrent:()=>true,
    provider: { ...s.provider, classifierVersion: 'test-next-classifier' }, descriptions: fakeDescriptions(DESCRIPTION), now: s.time });
  assert.equal(upgraded.page({ ownerId: owner, searchId: 'search-4', revision: 1, configuration, jobs: s.jobs(), viewer }).items.length, 0);
});

test('concurrent page requests share one pending task and a canceled lease cannot commit late results', async (t) => {
  let finish;
  const s = setup(t, { count: 2, provider: { classifierVersion: CLASSIFIER_VERSION, available: () => true, classify: ({ jobs }) => new Promise((resolve) => {
    finish = () => resolve({ decisions: jobs.map((j) => ({ id: j.id, decision: 'accepted' })) });
  }) } });
  const first = s.page(); s.page(); s.page({ cursor: first.continuation.cursor }); assert.equal(s.tasksMap.size, 1);
  const task = s.tasks.claim(), promise = s.service.runTask(task);
  await new Promise(setImmediate);
  s.service.deleteSearchData(owner, 'search-1'); finish(); const result = await promise;
  assert.equal(result.committed, undefined); assert.equal(s.db.prepare('SELECT count(*) AS n FROM justup_match_verdicts').get().n, 0);
  assert.equal(s.tasksMap.size, 0); assert.throws(() => s.page({ cursor: first.continuation.cursor }), { code: 'stale_cursor' });
});

test('search/account cleanup removes private scans, cursors, cache links, decisions and tasks', async (t) => {
  const s = setup(t, { count: 2 }); s.page(); await s.run(); s.page({ searchId: 'search-2' });
  s.service.deleteSearchData(owner, 'search-1');
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM justup_match_verdicts').get().n, 2, 'search-2 still links the verdicts');
  s.service.deleteAccountData(owner);
  for (const table of ['justup_match_scans', 'justup_match_jobs', 'justup_match_cursors', 'justup_match_verdicts', 'justup_match_verdict_links'])
    assert.equal(s.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0);
  assert.equal(s.tasksMap.size, 0);
});

test('malformed provider result remains pending and exposes only safe provider status', async (t) => {
  const s = setup(t, { count: 2, provider: { classifierVersion: CLASSIFIER_VERSION, available: () => true, classify: async () => ({ decisions: [{ id: 'unexpected', decision: 'accepted' }] }) } });
  const first = s.page(); await s.run(); const end = s.page({ cursor: first.continuation.cursor });
  assert.equal(end.ai.status, 'provider_unavailable'); assert.deepEqual(end.items, []);
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM justup_match_verdicts').get().n, 0);
});

test('fake 5/8 candidate matrix measures scan progress and buffer starvation without model claims', async (t) => {
  const report = [];
  for (const batchSize of [5, 8]) {
    const s = setup(t, { count: 120, matching: { batchSize }, decisions: (j) => Number(j.id.slice(-4)) >= 108 ? 'accepted' : 'rejected' });
    let page = s.page(), workCycles = 0, emptyAfterWork = 0, accepted = 0, evaluated = 0;
    while (page.continuation.state !== 'exhausted' && workCycles < 40) {
      const task = await s.run(); workCycles++; evaluated += task.output.evaluated;
      page = s.page({ cursor: page.continuation.cursor, limit: 50 });
      accepted += page.items.length; if (!page.items.length) emptyAfterWork++;
    }
    assert.equal(evaluated, 120); assert.equal(accepted, 12); assert.equal(page.continuation.state, 'exhausted');
    report.push({ batchSize, providerCalls: s.calls(), workCycles, emptyAfterWork, accepted, evaluated });
  }
  assert.deepEqual(report.map((r) => [r.providerCalls, r.workCycles, r.emptyAfterWork]), [[24, 24, 21], [15, 15, 13]]);
  t.diagnostic(`Fake deterministic scan measurements: ${JSON.stringify(report)}; no real-provider quality, latency or cost measured.`);
});

test('matching accepts the numeric session deadline returned by authentication and rejects expiry', (t) => {
  const s = setup(t);
  assert.doesNotThrow(()=>s.page({viewer:{...viewer,expiresAt:START+1000}}));
  assert.throws(()=>s.page({viewer:{...viewer,expiresAt:START}}),{code:'unauthenticated'});
});

// Room for exactly one reservation of a five-posting batch: its actual usage
// is charged after settling, so the next reservation no longer fits.
const oneBatch = () => planJevBatch(configuration.residualAi.condition, Array.from({ length: 5 }, (_, i) => makeJob(i, { bodyText: DESCRIPTION })))
  .reservation.inputTokens * JEV_INPUT_NANODOLLARS_PER_TOKEN + 1000;

test('verdicts are shared across owners for the same posting version and request, and kept while any search links them', async (t) => {
  const s = setup(t, { count: 3 });
  const other = { ...viewer, account: { id: 'owner-2' } };
  const first = s.page(); await s.run(); assert.equal(s.calls(), 1);
  assert.equal(s.page({ cursor: first.continuation.cursor }).items.length, 3);
  const shared = s.page({ ownerId: 'owner-2', viewer: other, searchId: 'their-search' });
  assert.equal(shared.items.length, 3); assert.equal(shared.continuation.state, 'exhausted'); assert.equal(s.calls(), 1);
  const keys = s.db.prepare('SELECT DISTINCT cache_key FROM justup_match_jobs').all().map((r) => r.cache_key);
  assert(keys.every((k) => !/owner/u.test(k)));
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM justup_match_verdicts').get().n, 3);
  s.page({ ownerId: 'owner-2', viewer: other, searchId: 'changed', configuration: { ...configuration, residualAi: { condition: 'A different condition.' } } });
  await s.run(); assert.equal(s.calls(), 2, 'a different request is checked again');
  s.service.deleteAccountData(owner);
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM justup_match_verdicts').get().n, 6, 'the other owner still links every verdict');
  assert.equal(s.db.prepare("SELECT count(*) AS n FROM justup_match_verdict_links WHERE owner_id=?").get(owner).n, 0);
  s.service.deleteAccountData('owner-2');
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM justup_match_verdicts').get().n, 0);
});

test('a visitor who signs up keeps the verdicts linked to their searches', async (t) => {
  const s = setup(t, { count: 2 });
  const visitor = { visitor: { id: 'visitor:one' }, expiresAt: viewer.expiresAt, access: viewer.access };
  s.page({ ownerId: 'visitor:one', viewer: visitor }); await s.run();
  s.service.transferOwner('visitor:one', owner);
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM justup_match_verdict_links WHERE owner_id=?').get(owner).n, 2);
  assert.equal(s.db.prepare("SELECT count(*) AS n FROM justup_match_verdict_links WHERE owner_id='visitor:one'").get().n, 0);
  assert.equal(s.page().items.length, 2); assert.equal(s.calls(), 1);
});

test('checks stay one page of accepted rows ahead of what the reader has fetched', async (t) => {
  for (const [lookahead, expected] of [[undefined, 3], [24, 5]]) {
    const s = setup(t, { count: 60, matching: { batchSize: 5, ...(lookahead ? { lookahead } : {}) } });
    const pending = () => [...s.tasksMap.values()].some((x) => x.status === 'pending');
    for (let guard = 0; guard < 20; guard++) { s.page({ limit: 1 }); if (!pending()) break; await s.run(); }
    assert.equal(s.calls(), expected, `look-ahead ${lookahead ?? 12}`);
    const scan = s.db.prepare('SELECT * FROM justup_match_scans').get();
    assert.equal(s.db.prepare("SELECT count(*) AS n FROM justup_match_jobs WHERE scan_id=? AND decision IS NULL").get(scan.id).n, 60 - expected * 5);
    // Fetching the next page moves the reader on, and checking resumes.
    s.page({ limit: 13 }); assert(pending()); await s.run(); assert.equal(s.calls(), expected + 1);
  }
  const { db, feed, tasks } = setup(t);
  assert.throws(() => createMatchingService({ db, feed, tasks, config: { matching: { batchSize: 12 } } }), /Invalid matching bounds/, 'postings per request are no setting');
  for (const lookahead of [11, 49, 12.5]) assert.throws(() => setup(t, { matching: { lookahead } }), /Invalid matching bounds/);
});

test('a visible scan stops once nobody has read it for ten seconds; live snapshots are not reads', async (t) => {
  const s = setup(t, { count: 40, matching: { batchSize: 5 }, decisions: () => 'rejected' });
  const pending = () => [...s.tasksMap.values()].filter((x) => x.status === 'pending').length;
  const snapshot = (searchId) => s.service.snapshot({ ownerId: owner, searchId, revision: 1, configuration, jobs: s.jobs(), viewer });
  const first = s.page(); assert.equal(pending(), 1);
  s.advance(READ_WINDOW_MS);
  const task = await s.run();
  assert.equal(task.status, 'succeeded'); assert.equal(task.output.batches, 0); assert.equal(s.calls(), 0, 'the reader left before the task ran');
  snapshot('search-1'); assert.equal(pending(), 0);
  const resumed = s.page({ cursor: first.continuation.cursor }); assert.equal(pending(), 1);
  assert.equal(resumed.continuation.state, 'pending'); assert.equal(resumed.ai.status, 'matching');
  await s.run(); assert.equal(s.calls(), 1, 'one batch per task');
});

test('a spent limit pauses the AI filter with the existing paused state and never claims the end of the list', async (t) => {
  const s = setup(t, { count: 30, matching: { batchSize: 5 }, decisions: () => 'rejected',
    limits: { ...readJevLimits({}), accountDailyNanodollars: oneBatch() } });
  let page = s.page(); await s.run(); assert.equal(s.calls(), 1);
  page = s.page({ cursor: page.continuation.cursor });
  const paused = await s.run();
  assert.equal(paused.status, 'warning'); assert.equal(paused.output.pause, 'budget_exhausted'); assert.equal(s.calls(), 1);
  page = s.page({ cursor: page.continuation.cursor });
  assert.equal(page.continuation.state, 'paused'); assert.equal(page.ai.status, 'budget_exhausted'); assert.deepEqual(page.items, []);
  assert.equal(page.continuation.retryAfterMs, 60_000);
  // Another account still has its own allowance.
  const other = { ...viewer, account: { id: 'owner-2' } };
  s.page({ ownerId: 'owner-2', viewer: other, searchId: 'theirs', configuration: { ...configuration, residualAi: { condition: 'Their condition.' } } });
  await s.run(); assert.equal(s.calls(), 2);
  // A durable halt closes the provider for everyone.
  s.db.prepare("INSERT INTO justup_model_spend_halts VALUES('typesafe','usage_overrun',0)").run();
  assert.equal(s.service.available(), false);
  const halted = s.page({ ownerId: 'owner-2', viewer: other, searchId: 'new', configuration: { ...configuration, residualAi: { condition: 'Halted condition.' } } });
  assert.equal(halted.continuation.state, 'paused'); assert.equal(halted.ai.status, 'dependency_unavailable');
  assert.equal(s.service.readiness().reason, 'dependency_unavailable');
});

test('a visitor is held to the visitor cap', async (t) => {
  const s = setup(t, { count: 30, matching: { batchSize: 5 }, decisions: () => 'rejected',
    limits: { ...readJevLimits({}), visitorDailyNanodollars: oneBatch() } });
  const visitor = { visitor: { id: 'visitor:one' }, expiresAt: viewer.expiresAt, access: viewer.access };
  let page = s.page({ ownerId: 'visitor:one', viewer: visitor }); await s.run();
  page = s.page({ ownerId: 'visitor:one', viewer: visitor, cursor: page.continuation.cursor });
  assert.equal((await s.run()).output.pause, 'budget_exhausted');
  assert.equal(s.db.prepare("SELECT count(*) AS n FROM justup_model_spend WHERE scope='visitor' AND scope_key='visitor:one'").get().n, 1);
});

test('a fake worker never checks or answers a live scan, and the reverse', async (t) => {
  const s = setup(t, { count: 2 });
  assert.equal(s.provider.classifierVersion, FAKE_CLASSIFIER_VERSION);
  const live = createMatchingService({ db: s.db, feed: s.feed, tasks: s.tasks, ownerAuthority: s.authority, revisionIsCurrent: () => true, now: s.time,
    readOnlyProvider: true, runnerClassifier: () => CLASSIFIER_VERSION });
  live.page({ ownerId: owner, searchId: 'live-search', revision: 1, configuration, jobs: s.jobs(), viewer });
  const result = await s.run();
  assert.equal(result.output.pause, 'dependency_unavailable'); assert.equal(s.calls(), 0);
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM justup_match_verdicts').get().n, 0);
  // Fake verdicts exist only under the fake version; a live read cannot reuse them.
  const fake = s.page(); await s.run(); assert.equal(s.calls(), 1);
  assert.equal(s.page({ cursor: fake.continuation.cursor }).items.length, 2);
  assert.equal(live.page({ ownerId: owner, searchId: 'live-search', revision: 1, configuration, jobs: s.jobs(), viewer }).items.length, 0);
  assert.throws(() => createMatchingService({ db: s.db, feed: s.feed, tasks: s.tasks, now: s.time, provider: { ...s.provider, classifierVersion: '' }, descriptions: fakeDescriptions('') }),
    /Invalid matching role configuration/);
  assert.throws(() => createMatchingService({ db: s.db, feed: s.feed, tasks: s.tasks, now: s.time, provider: s.provider }), /Invalid matching role configuration/);
});
