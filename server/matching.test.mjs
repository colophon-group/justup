// The AI filter over a real store, feed and task queue with synthetic postings:
// what a page shows, what gets checked and paid for, and what is kept.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFeed } from './feed.mjs';
import { createIntentService, primaryFilter } from './intent.mjs';
import { createFakeJevClient, FAKE_CLASSIFIER_VERSION } from './jev-fake.mjs';
import { CLASSIFIER_VERSION, JEV_INPUT_NANODOLLARS_PER_TOKEN, JEV_MAX_CANDIDATES, JEV_PROVIDER, planJevBatch, readJevLimits } from './jev.mjs';
import { createMatchingService, READ_WINDOW_MS, UNREAD_RETRY_MS } from './matching.mjs';
import { createDescriptionReader } from './descriptions.mjs';
import { createFakeSource, FAKE_SOURCE } from './fixtures/job-source.mjs';
import { MAX_VERDICTS } from './match-verdicts.mjs';
import { createSpendLedger } from './spend-ledger.mjs';
import { DAY_MS, openStore } from './store.mjs';
import { createTasks } from './tasks.mjs';
import { createDeletion } from './deletion.mjs';
import { ensureOwner } from './fixtures/owners.mjs';
import { generatedJobs, misleadStatistics, postingAccess, recordReads, seededRandom, sweepWindow, windowJobs, WINDOW_AT as START } from './fixtures/window-store.mjs';

const HOUR = 3_600_000, MINUTE = 60_000, CONDITION = 'A documented four day week.';
const TEXT = 'The job offers a documented four day working week, with regular office hours. '.repeat(4);
// Postings a minute apart, the newest three days old.
const posting = (i, extra = {}) => ({ id: `job-${String(i).padStart(4, '0')}`, title: `Engineer ${i}`, companyId: 'example', companyName: 'Example', companySlug: 'example',
  sourceUrl: `https://jobs.example/${i}`, active: true, reserved: false, hasContent: true, firstObserved: new Date(START - 3 * DAY_MS - i * MINUTE).toISOString(),
  locales: ['en'], locations: [], employmentTypes: [], seniority: null, occupation: null, salary: null, evidence: { source: 'jobseek_public' }, ...extra });
const id = (i) => posting(i).id, ids = (page) => page.items.map((job) => job.id);
const RECENT = { firstObserved: new Date(START - DAY_MS).toISOString() };
const FULL = JEV_MAX_CANDIDATES; // one full request
const postings = (count) => Array.from({ length: count }, (_, i) => posting(i));
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };

// `decide` answers by posting title, `read` with the description of a posting. `hold` keeps a request open until released.
function setup(t, { jobs = postings(FULL), decide = () => 'accepted', matching = {}, read = () => ({ text: TEXT }), provider: supplied, limits = readJevLimits({}), openedAt = () => 0 } = {}) {
  const store = openStore(), { db } = store; t.after(() => store.close());
  let time = START, version = 1;
  const now = () => time, checked = [], viewers = new Map(), hold = { until: null };
  const access = (fullAccess) => typeof fullAccess === 'object' ? fullAccess : { kind: fullAccess ? 'paid' : 'limited', fullAccess };
  const signIn = (owner, fullAccess = true) => { ensureOwner(db, owner); viewers.set(owner, { ...(owner.startsWith('visitor:') ? { visitor: { id: owner } } : { account: { id: owner } }), access: access(fullAccess) }); return owner; };
  const feed = createFeed({ db, now }), tasks = createTasks({ db, now }), ownerAuthority = (owner) => viewers.get(owner) ?? null;
  const intent = createIntentService({ db, feed, tasks, now, ownerAuthority });
  const deletion = createDeletion({ db, now, tasks });
  const ledger = createSpendLedger({ db, limits: { [JEV_PROVIDER]: limits }, now, openedAt });
  const fake = createFakeJevClient({ ledger, now, decide: (job) => decide(job.title) });
  const refused = { active: false };
  const provider = supplied ?? { ...fake, async classify(request) {
    if (refused.active) throw Object.assign(new Error('Limit reached.'), { code: 'budget_exhausted' });
    const result = await fake.classify(request);
    checked.push(request.jobs.map((job) => job.id));
    if (hold.until) { const { promise } = hold.until; await promise; }
    return result;
  } };
  const reads = [], descriptions = { read: async (job, options) => { reads.push(job.id); return read(job, options); } };
  const { batchSize, ...settings } = matching;
  const service = createMatchingService({ db, feed, tasks, provider, descriptions, ledger, config: { matching: settings }, batchSize, ownerAuthority, now });
  function sweep(next) { jobs = next; sweepWindow(store, jobs.map((job) => ({ ...job, lastObserved: new Date(time).toISOString() })), time); }
  // Store a new revision of a search, as the intent service does.
  function save({ owner = 'one', search = 'search-1', filters = {}, condition = CONDITION } = {}) {
    ensureOwner(db, owner);
    const accepted = JSON.stringify({ id: search, configuration: { schemaVersion: 1, filters, residualAi: { condition, requirementIds: ['r1'] } } });
    db.prepare('INSERT INTO justup_searches(id,owner_id,revision,accepted_json,created_at,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT DO UPDATE SET revision=excluded.revision,accepted_json=excluded.accepted_json')
      .run(search, owner, version++, accepted, time, time);
  }
  function request({ owner = 'one', search = 'search-1', ...options } = {}) {
    return { ownerId: owner, searchId: search, revision: db.prepare('SELECT revision FROM justup_searches WHERE id=?').get(search)?.revision, viewer: viewers.get(owner), ...options };
  }
  const page = (options) => service.page(request(options)), hidden = (options) => service.hiddenCount(request(options));
  const claim = () => tasks.claim({ workerId: 'test-runner', kinds: ['ai_match'], leaseMs: 30_000 });
  async function run(options) {
    const task = claim(); assert(task, 'expected queued work');
    const result = await service.runTask(task, options);
    if (!result.committed) tasks.complete(task.id, task.leaseToken, result);
    return result;
  }
  // Every page from the head, without running any check.
  function pages(options = {}) {
    const items = []; let result, position = null;
    do { result = page({ ...options, position }); items.push(...ids(result)); position = result.continuation.position; } while (result.continuation.state === 'open');
    return items;
  }
  // Read a search to its end, running the work each read queues, then once more
  // from the head: a row accepted above the reader's place is not on a later page.
  async function walk(options = {}) {
    let result, position = null;
    for (let guard = 0; guard < 2000; guard++) {
      result = page({ ...options, position }); position = result.continuation.position ?? position;
      if (result.continuation.state === 'exhausted') return pages(options);
      if (queued()) await run(); else assert.notEqual(result.continuation.state, 'paused', result.ai.status);
    }
    assert.fail('the walk did not end');
  }
  // Until `exhaust(false)`, reservations are refused as if today's budget were spent.
  const exhaust = (active = true) => { refused.active = active; };
  const total = (table, where = '1') => db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${where}`).get().n;
  const queued = () => total('justup_tasks', "status='pending'");
  signIn('one'); sweep(jobs); save();
  return { store, db, feed, tasks, intent, deletion, ledger, service, provider, descriptions, reads, fake, checked, viewers, signIn, sweep, save, request, page, pages, exhaust, hidden, claim, run, walk, total, queued, hold, now, ownerAuthority,
    jobs: () => jobs, verdicts: () => total('justup_match_decisions'), advance: (ms) => { time += ms; } };
}

test('a full walk equals the filter definition followed by the verdicts, for random filters, access and verdicts', async (t) => {
  const random = seededRandom(31), jobs = generatedJobs(260, 8, random).map((job, i) => ({ ...job, title: `${job.title} ${i}` }))
    .filter((job) => Date.parse(job.firstObserved) > START - 14 * DAY_MS);
  const decision = (title) => ['accepted', 'accepted', 'rejected', 'insufficient_evidence'][Number(/\d+$/u.exec(title)[0]) % 4];
  const short = new Set(jobs.filter(() => random() < 0.1).map((job) => job.id));
  const s = setup(t, { jobs, decide: decision, read: (job) => ({ text: short.has(job.id) ? 'Too short.' : TEXT }) });
  s.signIn('limited', false);
  const values = { companyInclude: ['company-0', 'company-1', 'company-2'], companyExclude: ['company-0', 'company-3'], titleAny: ['engineer', 'ux', 'cook'], locations: ['Germany', 'Remote'],
    workplaces: ['remote', 'onsite'], employmentTypes: ['full_time'], postingLanguages: ['en', 'de'], seniority: ['senior', 'lead'] };
  let shown = 0;
  for (let round = 0; round < 40; round++) {
    const filters = Object.fromEntries(Object.entries(values).filter(() => random() < 0.2).map(([key, list]) => [key, list.filter(() => random() < 0.7)])), owner = round % 2 ? 'one' : 'limited';
    s.save({ owner, search: `search-${owner}`, filters });
    const accepted = windowJobs(s.db, s.viewers.get('one'), START).filter(primaryFilter({ filters })).filter((job) => !short.has(job.id) && decision(job.title) === 'accepted');
    const expected = accepted.filter((job) => owner === 'one' || job.first <= START - 2 * DAY_MS).map((job) => job.id);
    assert.deepEqual(await s.walk({ owner, search: `search-${owner}`, limit: 1 + round % 9 }), expected, JSON.stringify(filters));
    assert.deepEqual(s.page({ owner, search: `search-${owner}`, snapshot: true, limit: 96 }).items.map((job) => job.id), expected.slice(0, 96));
    assert.deepEqual([...s.service.acceptedIds(CONDITION, jobs.map((job) => job.id))].sort(), jobs.filter((job) => !short.has(job.id) && decision(job.title) === 'accepted' && s.checked.flat().includes(job.id)).map((job) => job.id).sort());
    let count;
    for (count = s.hidden({ owner, search: `search-${owner}` }); s.queued(); count = s.hidden({ owner, search: `search-${owner}` })) await s.run();
    assert.equal(count.count, accepted.length - expected.length);
    shown += expected.length;
  }
  assert.ok(shown > 300); assert.equal(new Set(s.checked.flat()).size, s.checked.flat().length, 'no posting is paid for twice');
});

test('a search that only the AI filter answers works at the size of the whole window', async (t) => {
  const s = setup(t, { jobs: postings(1), decide: (title) => title.endsWith('7') ? 'accepted' : 'rejected' });
  s.db.exec(`CREATE TEMP TABLE numbers AS WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<367091) SELECT i FROM n;
    INSERT INTO justup_jobs(id,company_id,first_seen_at,active,reserved,listed,first_listed_at,data_json) SELECT printf('wide-%06d',n.i),j.company_id,j.first_seen_at-n.i*2000,1,0,1,j.first_listed_at,json_set(j.data_json,'$.id',printf('wide-%06d',n.i),'$.title','Engineer '||n.i) FROM numbers n,justup_jobs j;
    INSERT INTO justup_job_feed SELECT f.first_seen_at-n.i*2000,printf('wide-%06d',n.i),1+n.i,f.company_id,f.location_set,f.language_set,f.workplace_set,f.employment_set,f.seniority_set,'engineer '||n.i,'00' FROM numbers n,justup_job_feed f`);
  const first = s.page(); assert.equal(first.continuation.state, 'pending');
  await s.run(); s.page(); await s.run();
  assert.deepEqual(ids(s.page()), ['wide-000007', 'wide-000017']); assert.equal(s.checked.length, 2);
});

test('one read answers from 60,000 stored verdicts and takes only its own rows from the store', async (t) => {
  const s = setup(t, { jobs: postings(1) }), count = 60_000, every = 3000;
  // Rows a statement returns, and rows it passes: a term of two letters is compared with every title a walk of the feed reaches.
  const recorded = recordReads(s.db); let passed = 0;
  s.db.function('instr', { deterministic: true }, (text, part) => { passed++; return text.indexOf(part) + 1; });
  const service = createMatchingService({ db: recorded.db, feed: createFeed({ db: recorded.db, now: s.now }), tasks: s.tasks, provider: s.provider, descriptions: s.descriptions, ownerAuthority: s.ownerAuthority, now: s.now });
  s.save({ filters: { titleAny: ['en'] } }); s.page(); await s.run();
  s.db.exec(`CREATE TEMP TABLE numbers AS WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<${count}) SELECT i FROM n;
    INSERT INTO justup_jobs(id,company_id,first_seen_at,active,reserved,listed,first_listed_at,data_json) SELECT printf('wide-%06d',n.i),j.company_id,j.first_seen_at-n.i*2000,1,0,1,j.first_listed_at,json_set(j.data_json,'$.id',printf('wide-%06d',n.i)) FROM numbers n,justup_jobs j;
    INSERT INTO justup_job_feed SELECT f.first_seen_at-n.i*2000,printf('wide-%06d',n.i),1+n.i,f.company_id,f.location_set,f.language_set,f.workplace_set,f.employment_set,f.seniority_set,f.title_fold,'00' FROM numbers n,justup_job_feed f;
    INSERT INTO justup_match_decisions SELECT v.condition_id,f.first_seen_at,f.id,f.evidence_key,iif(f.seq%${every}=1,'accepted','rejected'),v.expires_at FROM justup_match_decisions v,justup_job_feed f WHERE f.id LIKE 'wide-%'`);
  const read = (options) => {
    recorded.reads(); passed = 0;
    const result = service.page(s.request(options));
    return { result, rows: recorded.reads().reduce((sum, each) => sum + each.rows, 0), passed };
  };
  const first = read({ snapshot: true, limit: 96 });
  assert.deepEqual([first.result.continuation.state, first.result.ai.status, first.result.items.length], ['exhausted', 'complete', 1 + count / every]);
  // Three rows for each posting shown, and a few for the state of the search.
  assert.ok(first.rows <= 3 * first.result.items.length + 40, `${first.rows} rows`);
  assert.ok(first.passed > count, 'the first read passes every title once');
  let position = null;
  for (const expected of [12, 9]) {
    const next = read({ position }); position = next.result.continuation.position;
    assert.equal(next.result.items.length, expected);
    assert.ok(next.rows <= 3 * expected + 40, `${next.rows} rows`); assert.ok(next.passed <= 2 * count / every, `${next.passed} titles`);
  }
  assert.equal(s.checked.length, 1);
});

test('a hundred readers with AI searches are all served', async (t) => {
  const s = setup(t);
  for (let i = 0; i < 100; i++) { s.save({ owner: s.signIn(`reader-${i}`), search: `search-of-${i}` }); assert.doesNotThrow(() => s.page({ owner: `reader-${i}`, search: `search-of-${i}` })); }
  await s.run();
  for (let i = 0; i < 100; i++) assert.equal(s.page({ owner: `reader-${i}`, search: `search-of-${i}` }).items.length, FULL);
  assert.equal(s.checked.length, 1);
});

test('pages show known matches in feed order, never an undecided one, and end only when nothing is undecided', async (t) => {
  const s = setup(t, { jobs: postings(30), matching: { batchSize: 5 } });
  const empty = s.page(); assert.deepEqual([empty.items, empty.continuation, empty.ai], [[], { position: null, state: 'pending', retryAfterMs: 3000 }, { status: 'matching', newerUnchecked: false }]);
  await s.run();
  const head = s.page(); assert.deepEqual(ids(head), [0, 1, 2, 3, 4].map(id)); assert.equal(head.continuation.state, 'pending'); assert.ok(!JSON.stringify(head).includes('evidence'));
  assert.equal(head.ai.newerUnchecked, false, 'only older postings are undecided');
  const waiting = s.page({ position: head.continuation.position }); assert.deepEqual(waiting.items, []); assert.deepEqual(waiting.continuation.position, head.continuation.position);
  const full = s.page({ limit: 4 }); assert.equal(full.continuation.state, 'open'); assert.deepEqual(full.ai, { status: 'matching', newerUnchecked: false });
  await s.run(); s.page(); await s.run();
  const rest = s.page({ position: head.continuation.position }); assert.deepEqual(ids(rest), [5, 6, 7, 8, 9, 10, 11, 12, 13, 14].map(id));
  // Undecided postings above and between known matches hide none of them.
  s.advance(MINUTE); s.sweep([posting(900, RECENT), ...postings(30).map((job, i) => i === 2 ? { ...job, title: 'Engineer 2, changed' } : job)]);
  const known = s.page({ limit: 50 }); assert.deepEqual(ids(known), [0, 1, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14].map(id)); assert.deepEqual([known.continuation.state, known.ai], ['pending', { status: 'matching', newerUnchecked: true }]);
  const below = s.page({ position: known.continuation.position }); assert.deepEqual([below.items, below.continuation.state, below.ai.newerUnchecked], [[], 'pending', true]);
  await s.walk(); assert.deepEqual(s.page({ position: known.continuation.position, limit: 50 }).ai, { status: 'complete', newerUnchecked: false });
});

// A full import: 4,000 new postings above 300 checked ones, of which every third is a match.
for (const budget of [true, false]) test(`4,000 unchecked postings above known matches, ${budget ? 'with budget left' : 'with the budget used up'}`, async (t) => {
  const older = postings(300), arrivals = Array.from({ length: 4000 }, (_, i) => posting(1000 + i, { firstObserved: new Date(START - HOUR - i * 1000).toISOString() }));
  const accept = (title) => Number(/\d+$/u.exec(title)[0]) % 3 === 0 ? 'accepted' : 'rejected', known = older.filter((job) => accept(job.title) === 'accepted').map((job) => job.id);
  const s = setup(t, { jobs: older, decide: accept }); assert.deepEqual(await s.walk(), known);
  s.save({ owner: s.signIn('guest', false), search: 'theirs' }); const calls = s.checked.length;
  s.advance(HOUR); s.sweep([...arrivals, ...older]);
  if (!budget) s.exhaust();
  const first = s.page(); assert.deepEqual(ids(first), known.slice(0, 12)); assert.deepEqual([first.continuation.state, first.ai.newerUnchecked], ['open', true]);
  if (budget) {
    for (let i = 0; i < 5; i++) { await s.run(); s.page(); }
    assert.deepEqual(s.checked.slice(calls).flat(), arrivals.slice(0, s.checked.slice(calls).flat().length).map((job) => job.id), 'the newest are checked first');
    const found = s.checked.slice(calls).flat().filter((job) => Number(job.slice(-4)) % 3 === 0);
    assert.ok(found.length > 12); assert.deepEqual(s.pages({ limit: 50 }), [...found, ...known], 'matches found meanwhile join in their place');
    // The reader further down goes on from the same place.
    assert.deepEqual(ids(s.page({ position: first.continuation.position })), known.slice(12, 24));
  } else {
    const task = await s.run(); assert.equal(task.output.pause, 'budget_exhausted'); assert.equal(s.checked.length, calls);
    assert.deepEqual(s.page().ai, { status: 'budget_exhausted', newerUnchecked: true }); assert.deepEqual(s.pages({ limit: 50 }), known);
    const end = s.page({ position: { first: START - 13 * DAY_MS, id: 'z' } }); assert.deepEqual([end.items, end.continuation.state, end.ai], [[], 'paused', { status: 'budget_exhausted', newerUnchecked: true }]);
  }
  // Without full access the arrivals are only counted, and the known matches are complete.
  const limited = s.page({ owner: 'guest', search: 'theirs' }); assert.deepEqual([ids(limited), limited.ai], [known.slice(0, 12), { status: 'complete', newerUnchecked: false }]);
  const hidden = s.hidden({ owner: 'guest', search: 'theirs' }); assert.equal(hidden.status, budget ? 'lower_bound' : 'pending');
  if (budget) assert.equal(hidden.count, s.checked.slice(calls).flat().filter((job) => Number(job.slice(-4)) % 3 === 0).length);
});

test('only postings that pass the filters are sent, each once for all readers of a condition', async (t) => {
  const cities = ['2661552', '2988507', '3169070'], place = (i) => ({ locations: [{ id: cities[i % 3], workplace: i % 2 ? 'remote' : 'onsite' }] });
  const s = setup(t, { jobs: Array.from({ length: 120 }, (_, i) => posting(i, place(i))), matching: { batchSize: 5 } });
  const searches = [['one', 'search-1', { locations: ['2661552'] }], [s.signIn('two'), 'search-2', { workplaces: ['remote'] }], [s.signIn('visitor:three'), 'search-3', { locations: ['2661552'], workplaces: ['remote'] }]];
  for (const [owner, search, filters] of searches) s.save({ owner, search, filters });
  // All three read at once, so their checks take turns.
  const places = new Map();
  for (let guard = 0; guard < 200; guard++) {
    const results = searches.map(([owner, search]) => { const result = s.page({ owner, search, limit: 50, position: places.get(search) ?? null }); places.set(search, result.continuation.position ?? places.get(search)); return result.continuation.state; });
    if (results.every((state) => state === 'exhausted')) break;
    while (s.queued()) await s.run();
  }
  const sent = s.checked.flat(), wanted = Array.from({ length: 120 }, (_, i) => i).filter((i) => i % 3 === 0 || i % 2 === 1).map(id);
  assert.deepEqual([...sent].sort(), wanted, 'everything a filter admits and nothing else, each once');
  assert.deepEqual(s.pages({ owner: 'visitor:three', search: 'search-3' }), Array.from({ length: 120 }, (_, i) => i).filter((i) => i % 6 === 3).map(id));
});

test('verdicts, postings and positions survive a sweep, and new postings are checked first', async (t) => {
  const s = setup(t, { jobs: postings(20), matching: { batchSize: 8 } });
  s.page(); await s.run();
  const first = s.page({ limit: 4 }); assert.deepEqual(ids(first), [0, 1, 2, 3].map(id));
  if (s.queued()) await s.run();
  const calls = s.checked.length;
  // Between two pages: one posting arrives, one leaves.
  s.advance(MINUTE); s.sweep([posting(900, RECENT), ...postings(20).filter((job) => job.id !== id(5))]);
  const second = s.page({ position: first.continuation.position, limit: 4 });
  assert.deepEqual(ids(second), [4, 6, 7, 8].map(id), 'the undecided arrival above does not stop paging down');
  await s.run(); assert.deepEqual(s.checked[calls][0], id(900));
  assert.equal(new Set(s.checked.flat()).size, s.checked.flat().length, 'nothing is bought again');
  assert.deepEqual(ids(s.page({ limit: 3 })), [900, 0, 1].map(id));
});

test('a sweep before the first check or during a call loses no verdict', async (t) => {
  const s = setup(t, { jobs: postings(FULL - 1) }); s.page();
  s.advance(1000); s.sweep(postings(FULL)); s.hold.until = deferred();
  const running = s.run(); await new Promise(setImmediate);
  s.advance(1000); s.sweep([posting(900, RECENT), ...postings(FULL)]); s.hold.until.resolve(); s.hold.until = null;
  assert.equal((await running).committed, true); assert.equal(s.verdicts(), FULL);
  const waiting = s.page(); assert.equal(waiting.items.length, FULL); assert.deepEqual([waiting.continuation.state, waiting.ai.newerUnchecked], ['pending', true]);
  await s.run(); assert.deepEqual(s.checked[1], [id(900)]); assert.equal((await s.walk()).length, FULL + 1);
});

test('a posting written by a sweep that ends in the middle is undecided at once', async (t) => {
  const s = setup(t); await s.walk(); assert.equal(s.page().continuation.state, 'exhausted');
  s.advance(MINUTE); const arrival = posting(900, RECENT), generation = s.feed.generation(), sweep = s.store.beginSweep(s.now());
  const observed = new Date(s.now()).toISOString();
  sweep.stage([arrival, ...postings(FULL)].map((job) => ({ ...job, lastObserved: observed, evidence: { ...job.evidence, metadataFetchedAt: observed } })));
  const steps = sweep.write({ verifiedAt: s.now(), found: FULL + 1 });
  while (!s.total('justup_job_feed', `id='${arrival.id}'`)) assert.equal(steps.next().done, false);
  sweep.discard(); assert.equal(s.feed.generation(), generation);
  assert.deepEqual([s.page().continuation.state, s.page().ai.newerUnchecked], ['pending', true]);
  await s.walk(); assert.equal(ids(s.page())[0], arrival.id);
});

test('a withdrawn posting goes with the sweep and comes back with its verdict', async (t) => {
  const s = setup(t); await s.walk(); const calls = s.checked.length;
  s.advance(MINUTE); s.sweep(postings(FULL).slice(1)); assert.equal(ids(s.page()).includes(id(0)), false);
  s.advance(MINUTE); s.sweep(postings(FULL)); assert.equal(ids(s.page())[0], id(0)); assert.equal(s.queued(), 0); assert.equal(s.checked.length, calls);
});

test('a renamed posting is undecided until checked again, and a title that leaves the filters disappears at once', async (t) => {
  const s = setup(t); s.save({ filters: { titleAny: ['engineer'] } }); await s.walk(); const calls = s.checked.length;
  s.advance(MINUTE); s.sweep(postings(FULL).map((job, i) => i === 2 ? { ...job, title: 'Engineer 2 (new)' } : i === 1 ? { ...job, title: 'Designer 1' } : job));
  const page = s.page(); assert.deepEqual(ids(page), [0, 3, 4, 5, 6, 7, 8].map(id)); assert.equal(page.continuation.state, 'pending');
  await s.run(); assert.deepEqual(s.checked.slice(calls), [[id(2)]]);
  assert.deepEqual(ids(s.page()), [0, 2, 3, 4, 5, 6, 7, 8].map(id));
});

test('a verdict is kept for the posting that was sent, not for one renamed during the call', async (t) => {
  const s = setup(t, { jobs: postings(2) }); s.page(); s.hold.until = deferred();
  const running = s.run(); await new Promise(setImmediate);
  s.advance(1000); s.sweep(postings(2).map((job, i) => i ? job : { ...job, title: 'Engineer 0 (new)' })); s.hold.until.resolve(); s.hold.until = null; await running;
  assert.deepEqual(ids(s.page()), [id(1)]); await s.run(); assert.deepEqual(s.checked[1], [id(0)]);
});

test('a posting that passes two days moves from the hidden count to a limited reader, with its verdict', async (t) => {
  const fresh = { firstObserved: new Date(START - 2 * DAY_MS + MINUTE).toISOString() }, s = setup(t, { jobs: [posting(900, fresh), posting(901, RECENT), ...postings(2)] });
  s.signIn('one', false);
  assert.deepEqual(await s.walk(), [0, 1].map(id));
  assert.deepEqual(s.hidden(), { status: 'pending', count: null }); await s.run(); assert.deepEqual(s.hidden(), { status: 'exact', count: 2 });
  assert.ok(!JSON.stringify(s.page()).includes(id(900)));
  s.advance(MINUTE); assert.deepEqual(ids(s.page()), [900, 0, 1].map(id)); assert.deepEqual(s.hidden(), { status: 'exact', count: 1 }); assert.equal(s.checked.length, 2);
  s.signIn('one', true); assert.deepEqual(ids(s.page()), [901, 900, 0, 1].map(id)); assert.deepEqual(s.hidden(), { status: 'exact', count: 0 });
});

test('the hidden count waits for the visible part and says when it is not exact', async (t) => {
  const s = setup(t, { jobs: [...Array.from({ length: 6 }, (_, i) => posting(900 + i, { firstObserved: new Date(START - DAY_MS - i * MINUTE).toISOString() })), ...postings(4)], matching: { batchSize: 3 },
    decide: (title) => title.endsWith('905') ? 'insufficient_evidence' : 'accepted' });
  s.signIn('one', false);
  assert.equal(s.hidden().status, 'pending'); assert.equal(s.queued(), 0, 'visible postings are undecided');
  await s.walk();
  s.hidden(); await s.run(); assert.deepEqual(s.hidden(), { status: 'lower_bound', count: 3 });
  await s.run(); assert.deepEqual(s.hidden(), { status: 'lower_bound', count: 5 }); assert.equal(s.queued(), 0);
});

test('no second purchase after an option change or an edit that keeps the condition', async (t) => {
  const s = setup(t); await s.walk(); const calls = s.checked.length;
  s.service.resetSearch('one', 'search-1'); s.save({ filters: { postingLanguages: ['en'] } });
  assert.equal(s.total('justup_match_work'), 0); assert.equal(s.verdicts(), FULL);
  assert.equal(s.page().items.length, FULL); s.save({ filters: { titleAny: ['engineer'] } }); assert.equal(s.page().items.length, FULL); assert.equal(s.checked.length, calls);
  // Another condition is checked on its own, and the first one's verdicts wait for its return.
  s.save({ condition: 'Another condition.' }); assert.deepEqual(s.page().items, []); await s.run(); assert.equal(s.checked.length, calls + 1);
  s.save(); assert.equal(s.page().items.length, FULL); assert.equal(s.checked.length, calls + 1);
});

test('a paid answer is kept when the search changed or the lease was lost during the call', async (t) => {
  for (const lose of [
    (s) => { s.service.resetSearch('one', 'search-1'); s.save({ filters: { titleAny: ['engineer'] } }); },
    (s) => { s.save({ condition: 'Another condition.' }); s.page(); },
    (s) => s.advance(31_000),
    (s) => s.tasks.cancelOwner('one'),
    (s, runner) => runner.abort(Object.assign(new Error('Task boundary ended.'), { code: 'revision_conflict' })),
  ]) {
    const s = setup(t), runner = new AbortController(); s.page(); s.hold.until = deferred();
    const task = s.claim(), running = s.service.runTask(task, { signal: runner.signal }); await new Promise(setImmediate);
    lose(s, runner); s.hold.until.resolve(); s.hold.until = null; await running;
    assert.equal(s.verdicts(), FULL, lose.toString()); s.save(); assert.equal(s.page().items.length, FULL);
  }
});

test('a stopping runner cancels the request, and an answer without its lease completes nothing', async (t) => {
  const s = setup(t, { provider: { classifierVersion: CLASSIFIER_VERSION, available: () => true, classify: ({ signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))) } });
  s.page(); const runner = new AbortController(), running = s.run({ signal: runner.signal }); await new Promise(setImmediate);
  runner.abort(Object.assign(new Error('Runner stopped.'), { code: 'task_timeout' }));
  assert.deepEqual(await running, { status: 'failed', errorCode: 'task_interrupted', output: null }); assert.equal(s.verdicts(), 0);
});

test('nothing is kept for a search or owner deleted during the call, or whose processing ended', async (t) => {
  for (const end of [
    (s) => s.store.transaction(() => s.deletion.deleteRecord('search', 'search-1', { ownerId: 'one', journal: false })),
    (s) => s.store.transaction(() => s.deletion.deleteRecord('account', 'one', { journal: false })),
    (s) => s.viewers.delete('one'),
  ]) {
    const s = setup(t); s.page(); s.hold.until = deferred();
    const running = s.run(); await new Promise(setImmediate); end(s); s.hold.until.resolve();
    assert.equal((await running).committed, undefined, end.toString()); assert.equal(s.verdicts(), 0, end.toString());
  }
});

test('verdicts are shared by condition and go with the last search that uses it', async (t) => {
  const s = setup(t); await s.walk(); s.signIn('two');
  s.save({ search: 'search-2' }); s.save({ owner: 'two', search: 'search-3' });
  assert.equal(s.page({ search: 'search-2' }).items.length, FULL); assert.equal(s.page({ owner: 'two', search: 'search-3' }).items.length, FULL); assert.equal(s.checked.length, 1);
  assert.equal(s.db.prepare("SELECT count(*) AS n FROM pragma_table_info('justup_match_decisions') WHERE name LIKE '%owner%' OR name LIKE '%search%'").get().n, 0);
  s.store.transaction(() => s.deletion.deleteRecord('search', 'search-1', { ownerId: 'one', journal: false })); assert.equal(s.verdicts(), FULL);
  s.store.transaction(() => s.deletion.deleteRecord('account', 'one', { journal: false })); assert.equal(s.verdicts(), FULL); assert.equal(s.total('justup_match_links', "owner_id='one'"), 0);
  s.store.transaction(() => s.deletion.deleteRecord('search', 'search-3', { ownerId: 'two', journal: false }));
  for (const table of ['justup_match_decisions', 'justup_match_links', 'justup_match_work']) assert.equal(s.total(table), 0, table);
});

test('a visitor who signs up keeps verdicts and work, without the visitor\'s tasks', async (t) => {
  const s = setup(t, { jobs: postings(40), matching: { batchSize: 5 } }), visitor = s.signIn('visitor:one');
  s.save({ owner: visitor, search: 'theirs' }); s.page({ owner: visitor, search: 'theirs' }); await s.run(); s.page({ owner: visitor, search: 'theirs' }); assert.equal(s.queued(), 1);
  s.store.transaction(() => { s.intent.transferOwner(visitor, 'one'); s.tasks.cancelOwner(visitor); s.tasks.deleteOwner(visitor); });
  assert.equal(s.queued(), 0); assert.equal(s.total('justup_match_links', "owner_id='visitor:one'"), 0); assert.equal(s.total('justup_match_work', "owner_id='visitor:one'"), 0);
  assert.equal(s.page({ search: 'theirs' }).items.length, 5); assert.equal(s.checked.length, 1); assert.equal(s.queued(), 1);
});

test('checks stay one page of accepted rows ahead of the lowest row the reader fetched', async (t) => {
  for (const [lookahead, expected] of [[undefined, 3], [24, 5]]) {
    const s = setup(t, { jobs: postings(60), matching: { batchSize: 5, ...(lookahead ? { lookahead } : {}) } });
    const ahead = async () => { for (s.page({ snapshot: true }); s.queued(); s.page({ snapshot: true })) await s.run(); };
    s.page(); await ahead(); assert.equal(s.checked.length, expected, `look-ahead ${lookahead ?? 12}`);
    s.page({ limit: 5 }); assert.equal(s.queued(), 1); await ahead(); assert.equal(s.checked.length, expected + 1);
  }
  for (const matching of [{ lookahead: 11 }, { lookahead: 49 }, { lookahead: 12.5 }, { batchSize: 0 }, { batchSize: JEV_MAX_CANDIDATES + 1 }, { workMs: 60_001 }]) assert.throws(() => setup(t, { matching }), /Invalid matching bounds/);
  const { db, feed, tasks } = setup(t);
  assert.throws(() => createMatchingService({ db, feed, tasks, config: { matching: { batchSize: 12 } } }), /Invalid matching bounds/, 'postings per request are no setting');
});

test('an open idle tab gets new postings checked after a sweep, and a closed one spends nothing after ten seconds', async (t) => {
  const s = setup(t); const snapshot = () => s.page({ snapshot: true, limit: 96 });
  await s.walk(); s.advance(HOUR); s.sweep([posting(900, RECENT), ...postings(FULL)]);
  const waiting = snapshot(); assert.deepEqual(ids(waiting), postings(FULL).map((job) => job.id)); assert.equal(waiting.ai.newerUnchecked, true); assert.equal(s.queued(), 1); const work = () => ({ ...s.db.prepare('SELECT * FROM justup_match_work').get() });
  await s.run(); assert.equal(snapshot().items.length, FULL + 1); assert.equal(work().delivered_id, id(FULL - 1), 'a snapshot is no fetched page');
  const settled = work(); snapshot(); assert.deepEqual(work(), settled, 'an unchanged snapshot writes nothing');
  // Nobody reads any more: neither a queued task nor a snapshot of the same sweep spends.
  s.advance(MINUTE); s.sweep([posting(901, RECENT), posting(900, RECENT), ...postings(FULL)]); s.page(); s.advance(READ_WINDOW_MS);
  const calls = s.checked.length, left = await s.run(); assert.equal(left.status, 'succeeded'); assert.equal(left.output.batches, 0); assert.equal(s.checked.length, calls);
  snapshot(); assert.equal(s.queued(), 0); s.page(); assert.equal(s.queued(), 1);
});

// Room for exactly one reservation of a five-posting batch.
const oneBatch = () => planJevBatch(CONDITION, postings(5).map((job) => ({ ...job, bodyText: TEXT }))).reservation.inputTokens * JEV_INPUT_NANODOLLARS_PER_TOKEN + 1000;

test('a used-up daily limit pauses that reader each minute, keeps decided rows and leaves others going', async (t) => {
  const s = setup(t, { jobs: postings(30), matching: { batchSize: 5 }, limits: { ...readJevLimits({}), accountDailyNanodollars: oneBatch() } });
  s.page(); await s.run(); const head = s.page(); assert.equal(head.items.length, 5);
  const paused = await s.run(); assert.equal(paused.status, 'warning'); assert.equal(paused.output.pause, 'own_checks_used');
  const page = s.page({ position: head.continuation.position });
  assert.deepEqual([page.items, page.ai.status, page.continuation], [[], 'own_checks_used', { position: head.continuation.position, state: 'paused', retryAfterMs: 60_000 }]);
  assert.equal(s.page().items.length, 5); assert.equal(s.queued(), 0);
  s.save({ owner: s.signIn('two'), search: 'theirs' }); assert.equal(s.page({ owner: 'two', search: 'theirs' }).items.length, 5, 'stored verdicts are free'); await s.run();
  assert.equal(s.page().items.length, 10); s.advance(MINUTE); s.page(); assert.equal(s.queued(), 1);
  // A durable halt closes the provider for everyone.
  s.db.prepare("INSERT INTO justup_model_spend_halts VALUES('typesafe','usage_overrun',0)").run();
  const halted = s.page(); assert.deepEqual([halted.items.length, halted.continuation.state, halted.ai.status], [10, 'paused', 'dependency_unavailable']);
  assert.equal(s.service.available(), false); assert.equal(s.service.readiness().reason, 'dependency_unavailable');
});

test('a used-up share pauses only readers without paid access, and the month pauses with its own status', async (t) => {
  const s = setup(t, { jobs: postings(30), matching: { batchSize: 5 }, decide: () => 'rejected' });
  s.signIn('one', { kind: 'free', fullAccess: false });
  ensureOwner(s.db, 'a', 'b');
  for (const owner of ['a', 'b']) s.ledger.reserve({ provider: JEV_PROVIDER, workload: 'ai_filter', subject: { scope: 'account', id: owner, tier: 'trial' }, amountNanodollars: 175_000_000 });
  s.page(); assert.equal((await s.run()).output.pause, 'free_checks_used'); assert.equal(s.checked.length, 0);
  const paused = s.page(); assert.deepEqual([paused.continuation.state, paused.ai.status], ['paused', 'free_checks_used']);
  s.signIn('one', { kind: 'paid', fullAccess: true }); s.advance(MINUTE);
  s.page(); assert.equal((await s.run()).output.pause, null); assert.equal(s.checked.length, 1);

  const m = setup(t, { jobs: postings(5), limits: { ...readJevLimits({}), monthlyNanodollars: 500_000_000 } });
  m.ledger.reserve({ provider: JEV_PROVIDER, workload: 'ai_filter', subject: null, amountNanodollars: 499_999_999 });
  m.page(); assert.equal((await m.run()).output.pause, 'budget_exhausted_month');

  // The 32-day part of readers without paid access is used up on earlier days; today's part is not.
  const small = { ...readJevLimits({}), monthlyNanodollars: 500_000_000 }, f = setup(t, { jobs: postings(5), limits: small });
  f.signIn('one', { kind: 'free', fullAccess: false });
  const earlier = createSpendLedger({ db: f.db, limits: { [JEV_PROVIDER]: small }, now: () => START - 2 * DAY_MS, openedAt: () => 0 });
  ensureOwner(f.db, 'a', 'b');
  for (const owner of ['a', 'b']) earlier.reserve({ provider: JEV_PROVIDER, workload: 'ai_filter', subject: { scope: 'account', id: owner, tier: 'trial' }, amountNanodollars: 175_000_000 });
  f.page(); assert.equal((await f.run()).output.pause, 'free_checks_used_month');
});

test('a reader whose part is used up keeps the matches found', async (t) => {
  const s = setup(t, { jobs: postings(30), matching: { batchSize: 5 }, decide: () => 'accepted' });
  s.signIn('one', { kind: 'free', fullAccess: false });
  s.page(); await s.run(); assert.equal(s.checked.length, 1);
  s.ledger.reserve({ provider: JEV_PROVIDER, workload: 'ai_filter', subject: { scope: 'account', id: 'one', tier: 'trial' }, amountNanodollars: 87_500_000 });
  const head = s.page(); assert.equal(head.items.length, 5);
  s.page({ position: head.continuation.position }); assert.equal((await s.run()).output.pause, 'own_checks_used');
  assert.equal(s.page().items.length, 5); assert.equal(s.checked.length, 1);
});

test('before Plus is on sale a used-up visitors’ share pauses with its own status, for the day and for the month', async (t) => {
  for (const [earlier, pause] of [[0, 'visitor_checks_used'], [2 * DAY_MS, 'visitor_checks_used_month']]) {
    const limits = { ...readJevLimits({}), ...(earlier ? { monthlyNanodollars: 500_000_000 } : {}) };
    const s = setup(t, { jobs: postings(5), limits, openedAt: () => null });
    const visitor = s.signIn('visitor:one', { kind: 'none', fullAccess: false });
    s.save({ owner: visitor, search: 'theirs' });
    const spent = createSpendLedger({ db: s.db, limits: { [JEV_PROVIDER]: limits }, now: () => START - earlier, openedAt: () => null });
    ensureOwner(s.db, 'v0', 'v1', 'v2', 'v3');
    for (let n = 0; n < 4; n++) spent.reserve({ provider: JEV_PROVIDER, workload: 'ai_filter', subject: { scope: 'visitor', id: `v${n}` }, amountNanodollars: 50_000_000 });
    s.page({ owner: visitor, search: 'theirs' }); assert.equal((await s.run()).output.pause, pause);
    assert.equal(s.page({ owner: visitor, search: 'theirs' }).ai.status, pause);
  }
});

test('a used-up month still reports the monthly pause past 00:00 UTC, for an existing search and a new one', async (t) => {
  for (const [mode, expected] of [['all', 'budget_exhausted_month'], ['free', 'free_checks_used_month']]) {
    const limits = { ...readJevLimits({}), monthlyNanodollars: 500_000_000 };
    const s = setup(t, { jobs: postings(5), limits });
    if (mode === 'all') {
      s.ledger.reserve({ provider: JEV_PROVIDER, workload: 'ai_filter', subject: null, amountNanodollars: 499_999_999 });
    } else {
      s.signIn('one', { kind: 'free', fullAccess: false });
      const earlier = createSpendLedger({ db: s.db, limits: { [JEV_PROVIDER]: limits }, now: () => START - 2 * DAY_MS, openedAt: () => 0 });
      ensureOwner(s.db, 'a', 'b');
      for (const owner of ['a', 'b']) earlier.reserve({ provider: JEV_PROVIDER, workload: 'ai_filter', subject: { scope: 'account', id: owner, tier: 'trial' }, amountNanodollars: 175_000_000 });
    }
    s.page(); assert.equal((await s.run()).output.pause, expected);
    assert.equal(s.page().ai.status, expected);
    // Advance past 00:00 UTC into the next day and refresh the sweep so listings stay fresh.
    s.advance(DAY_MS); s.sweep(postings(5));
    // Existing search keeps the monthly pause while re-checking and after the runner confirms it is still used up.
    assert.equal(s.page().ai.status, expected, `${mode}: existing search before retry`);
    assert.equal((await s.run()).output.pause, expected, `${mode}: existing search after retry`);
    assert.equal(s.page().ai.status, expected, `${mode}: existing search paused again`);
    // A brand new search started on the next day also reports the monthly pause, never a daily one.
    s.save({ owner: 'one', search: 'search-2', condition: 'Another monthly condition.' });
    s.page({ search: 'search-2' });
    assert.equal((await s.run()).output.pause, expected, `${mode}: new search`);
    assert.equal(s.page({ search: 'search-2' }).ai.status, expected, `${mode}: new search status`);
    // Even if the provider halts, pausedToday keeps the monthly pause past midnight.
    s.db.prepare("INSERT INTO justup_model_spend_halts VALUES('typesafe','usage_overrun',0)").run();
    assert.equal(s.page().ai.status, expected, `${mode}: monthly pause survives halt past midnight`);
  }
});

test('a used-up day resumes on its own after 00:00 UTC without waiting out the minute pause', async (t) => {
  const s = setup(t, { jobs: postings(10), matching: { batchSize: 5 }, limits: { ...readJevLimits({}), accountDailyNanodollars: oneBatch() } });
  // Move to 23:59:30 UTC so the 60s retry_at falls at 00:00:30 the next day.
  const nextMidnight = (Math.floor(START / DAY_MS) + 1) * DAY_MS;
  s.advance(nextMidnight - 30_000 - START);
  s.sweep(postings(10));
  s.page(); await s.run(); assert.equal(s.checked.length, 1);
  s.page(); assert.equal((await s.run()).output.pause, 'own_checks_used');
  assert.equal(s.page().ai.status, 'own_checks_used');
  // Five seconds past midnight (still 25 s before the old retry_at): checks resume immediately.
  s.advance(35_000);
  const afterMidnight = s.page();
  assert.deepEqual([afterMidnight.continuation.state, afterMidnight.ai.status], ['pending', 'matching']);
  assert.equal(s.queued(), 1);
  await s.run(); assert.equal(s.checked.length, 2);
});

test('the page says that checks go on only while one is queued, running or due', async (t) => {
  const s = setup(t, { jobs: postings(60) }), live = () => s.page({ snapshot: true, limit: 96 });
  assert.equal(s.page().ai.status, 'matching'); while (s.queued()) { await s.run(); s.page(); }
  // Enough is checked ahead of a reader at the top, who is still there.
  const rested = s.page(); assert.deepEqual([rested.ai.status, rested.items.length, s.queued()], ['waiting', 12, 0]);
  // A sweep brings newer postings. An open tab gets some of them checked, then the checks rest.
  s.advance(HOUR); s.sweep([...Array.from({ length: 200 }, (_, i) => posting(1000 + i, { id: `new-${i}`, firstObserved: new Date(START - 2 * DAY_MS - i * 1000).toISOString() })), ...s.jobs()]);
  assert.deepEqual([live().ai, s.queued()], [{ status: 'matching', newerUnchecked: true }, 1]);
  await s.run(); assert.equal(live().ai.status, 'matching'); assert.equal(s.queued(), 1);
  const during = s.service.progress('one', 'search-1'); s.advance(READ_WINDOW_MS); assert.equal(live().ai.status, 'matching', 'a queued check');
  assert.notDeepEqual(s.service.progress('one', 'search-1'), during, 'a live stream looks again when the reader has gone');
  const queued = s.service.progress('one', 'search-1'); assert.equal((await s.run()).output.batches, 0);
  assert.notDeepEqual(s.service.progress('one', 'search-1'), queued, 'and when a check ends without a verdict');
  for (const wait of [0, 20 * MINUTE]) { s.advance(wait); assert.deepEqual([live().ai, s.queued()], [{ status: 'waiting', newerUnchecked: true }, 0]); }
  // Reading again goes on with the checks.
  assert.equal(s.page().ai.status, 'matching'); assert.equal(s.queued(), 1);
});

test('a limit reached today stays the reason when the runner stops checking for everyone, until the day ends', async (t) => {
  const s = setup(t, { matching: { batchSize: 5 }, jobs: postings(12) });
  s.exhaust(); s.page(); await s.run();
  s.db.prepare("INSERT INTO justup_model_spend_halts VALUES('typesafe','usage_overrun',0)").run(); assert.equal(s.service.available(), false);
  const says = (status) => { const { continuation, ai } = s.page(); assert.deepEqual([continuation.state, ai.status], ['paused', status]); };
  says('budget_exhausted'); s.advance(2 * MINUTE); says('budget_exhausted'); s.advance(DAY_MS); s.sweep(s.jobs()); says('dependency_unavailable');
});

test('the reason of a pause stays until a check succeeds, also while the retry waits or runs', async (t) => {
  const s = setup(t, { matching: { batchSize: 5 }, jobs: postings(12) }), both = () => [s.page(), s.page({ snapshot: true, limit: 96 })];
  const says = (state, status) => { for (const read of both()) assert.deepEqual([read.continuation.state, read.ai.status, read.items.length], [state, status, 0]); };
  s.exhaust(); s.page(); await s.run(); says('paused', 'budget_exhausted');
  for (const code of ['budget_exhausted', 'free_checks_used', 'free_checks_used_month', 'budget_exhausted_month']) {
    // Whatever the limit is called, its name stays.
    s.db.prepare('UPDATE justup_match_work SET pause_code=?').run(code); s.advance(MINUTE - 1000); says('paused', code);
    s.advance(1000); says('pending', code); assert.equal(s.queued(), 1); says('pending', code);
    const task = s.claim(); says('pending', code); s.tasks.complete(task.id, task.leaseToken, await s.service.runTask(task)); says('paused', 'budget_exhausted');
  }
  // A task that checked nothing, because nobody read any more, is no success.
  s.advance(MINUTE); s.page(); s.advance(READ_WINDOW_MS); assert.equal((await s.run()).output.batches, 0); says('pending', 'budget_exhausted');
  s.exhaust(false); await s.run(); for (const read of both()) assert.deepEqual([read.ai.status, read.items.length], ['matching', 5]);
});

test('a visitor is held to the visitor limit', async (t) => {
  const s = setup(t, { jobs: postings(30), matching: { batchSize: 5 }, limits: { ...readJevLimits({}), visitorDailyNanodollars: oneBatch() } }), owner = s.signIn('visitor:one');
  s.save({ owner, search: 'theirs' }); s.page({ owner, search: 'theirs' }); await s.run(); s.page({ owner, search: 'theirs' });
  assert.equal((await s.run()).output.pause, 'own_checks_used'); assert.equal(s.total('justup_model_spend', "scope='visitor' AND owner_id='visitor:one'"), 1);
});

test('a provider failure or malformed answer pauses with every undecided row left, grows on outages, and resumes', async (t) => {
  let answer = () => { throw Object.assign(new Error('safe fake outage'), { code: 'provider_unavailable' }); };
  const s = setup(t, { jobs: postings(2), provider: { classifierVersion: CLASSIFIER_VERSION, available: () => true, classify: async (request) => answer(request) } });
  s.page(); assert.equal((await s.run()).output.pause, 'provider_unavailable');
  assert.deepEqual([s.page().items, s.page().continuation.state, s.page().ai.status, s.page().continuation.retryAfterMs], [[], 'paused', 'provider_unavailable', 10_000]);
  assert.equal(s.verdicts(), 0);
  // Malformed answers and rejections wait the first step and do not grow the outage pause.
  for (const next of [() => { throw Object.assign(new Error('bad'), { code: 'invalid_response' }); },
    () => { throw Object.assign(new Error('rejected'), { code: 'provider_rejected' }); },
    () => ({ decisions: [{ id: 'unexpected', decision: 'accepted' }] }),
    ({ jobs }) => ({ decisions: jobs.map((job) => ({ id: job.id, decision: 'maybe' })) }),
    () => ({ decisions: [] })]) {
    answer = next; s.advance(10_000); s.page(); assert.equal((await s.run()).output.pause, 'provider_unavailable');
    assert.equal(s.page().continuation.retryAfterMs, 10_000); assert.equal(s.verdicts(), 0);
  }
  // Each further outage in a row doubles the wait, up to two minutes.
  answer = () => { throw Object.assign(new Error('safe fake outage'), { code: 'provider_unavailable' }); };
  for (const wait of [20_000, 40_000, 80_000, 120_000, 120_000]) {
    s.advance(120_000); s.page(); assert.equal((await s.run()).output.pause, 'provider_unavailable');
    assert.equal(s.page().continuation.retryAfterMs, wait);
  }
  answer = ({ jobs }) => ({ decisions: jobs.map((job) => ({ id: job.id, decision: 'accepted' })) });
  s.advance(120_000); s.page(); await s.run(); assert.equal(s.page().items.length, 2);
});

test('after an outage no search asks the provider before the pause ends', async (t) => {
  let asked = 0, failing = true;
  const s = setup(t, { jobs: postings(2), provider: { classifierVersion: CLASSIFIER_VERSION, available: () => true, classify: async ({ jobs }) => {
    asked++; if (failing) throw Object.assign(new Error('safe fake outage'), { code: 'provider_unavailable' });
    return { decisions: jobs.map((job) => ({ id: job.id, decision: 'accepted' })) };
  } } });
  s.save({ search: 'search-2', condition: 'Another condition.' });
  s.page(); await s.run(); assert.equal(asked, 1);
  s.advance(4000); s.page({ search: 'search-2' }); assert.equal((await s.run()).output.pause, 'provider_unavailable'); assert.equal(asked, 1);
  assert.equal(s.page({ search: 'search-2' }).continuation.retryAfterMs, 6000, 'what is left of the one pause');
  failing = false; s.advance(6000); s.page({ search: 'search-2' }); await s.run(); assert.equal(asked, 2);
  assert.equal(s.page({ search: 'search-2' }).items.length, 2);
});

test('a clock that steps back waits for the longest outage pause at most, for outage and stored work pauses', async (t) => {
  let asked = 0;
  const s = setup(t, { jobs: postings(2), provider: { classifierVersion: CLASSIFIER_VERSION, available: () => true, classify: async () => { asked++; throw Object.assign(new Error('safe fake outage'), { code: 'provider_unavailable' }); } } });
  s.save({ search: 'search-2', condition: 'Another condition.' });
  s.advance(2 * HOUR);
  s.page(); await s.run(); assert.equal(asked, 1);
  s.advance(-HOUR); s.page({ search: 'search-2' }); await s.run(); assert.equal(asked, 1);
  assert.equal(s.page({ search: 'search-2' }).continuation.retryAfterMs, 120_000);
  s.advance(120_000); s.page({ search: 'search-2' }); await s.run(); assert.equal(asked, 2);

  let asked2 = 0, limited = true;
  const s2 = setup(t, { jobs: postings(2), provider: { classifierVersion: CLASSIFIER_VERSION, available: () => true, classify: async ({ jobs }) => {
    asked2++; if (limited) throw Object.assign(new Error('safe fake limit'), { code: 'budget_exhausted', scope: 'day' });
    return { decisions: jobs.map((job) => ({ id: job.id, decision: 'accepted' })) };
  } } });
  s2.advance(2 * HOUR);
  s2.page(); await s2.run(); assert.equal(asked2, 1); limited = false;
  s2.advance(-HOUR);
  const paused = s2.page(); assert.equal(paused.ai.status, 'budget_exhausted'); assert.equal(paused.continuation.retryAfterMs, 120_000);
  s2.advance(60_000); assert.equal(s2.page().continuation.retryAfterMs, 60_000, 'reading it again does not start the pause anew');
  s2.advance(60_000); s2.page(); await s2.run(); assert.equal(asked2, 2); assert.equal(s2.page().items.length, 2);
});

test('a posting that cannot be judged is never accepted and leaves a notice at the end', async (t) => {
  const answers = { [id(0)]: { error: 'missing' }, [id(1)]: { error: 'too_large' }, [id(2)]: { text: 'x'.repeat(20_000) }, [id(3)]: { text: 'Too short.' }, [id(4)]: { error: 'unavailable' }, [id(5)]: { error: 'invalid' } };
  const jobs = postings(9);
  // The longest title and company name the import takes can be judged.
  Object.assign(jobs[8], { title: '\u4e00'.repeat(1000), companyName: '\u4e00'.repeat(256) });
  const s = setup(t, { jobs, read: (job) => answers[job.id] ?? { text: TEXT } });
  assert.deepEqual(await s.walk(), [6, 7, 8].map(id)); assert.deepEqual(s.checked, [[6, 7, 8].map(id)]); assert.deepEqual(s.page().ai, { status: 'insufficient_evidence', newerUnchecked: false });
  // Another search with the condition reads nothing again; after an hour and a sweep only what may have changed is read.
  s.save({ search: 'search-2' }); s.page({ search: 'search-2' }); assert.equal(s.queued(), 0);
  s.advance(UNREAD_RETRY_MS); s.sweep(jobs); answers[id(0)] = answers[id(4)] = { text: TEXT }; const before = s.reads.length;
  assert.deepEqual(await s.walk(), [0, 4, 6, 7, 8].map(id)); assert.deepEqual(s.reads.slice(before), [id(0), id(4)]);
  const rejected = setup(t, { decide: () => 'rejected' }); assert.deepEqual(await rejected.walk(), []); assert.deepEqual(rejected.page().ai, { status: 'complete', newerUnchecked: false });
});

test('while the description host is down the feed moves on slowly, and it recovers without a new search', async (t) => {
  let down = true; const s = setup(t, { jobs: postings(20), read: () => down ? { error: 'unavailable' } : { text: TEXT } });
  s.page(); const task = await s.run(); assert.deepEqual([task.output.pause, task.output.insufficient, s.checked.length], ['dependency_unavailable', 6, 0]);
  const paused = s.page(); assert.deepEqual([paused.continuation.state, paused.ai, paused.items], ['paused', { status: 'dependency_unavailable', newerUnchecked: false }, []]);
  down = false; s.advance(5001); s.page(); await s.run(); assert.deepEqual(s.pages(), s.checked[0]); assert.equal(s.checked[0][0], id(6));
});

// The real description reader against a fake host. Its waits advance the test clock.
function hosted(t, options = {}) {
  const source = createFakeSource({ bodies: Object.fromEntries(postings(60).map((job) => [job.id, `<p>${TEXT}</p>`])) }); let s;
  const reader = createDescriptionReader({ origin: FAKE_SOURCE.assetOrigin, fetch: source.fetch, now: () => s.now(), sleep: async (ms) => { s.advance(ms); } });
  s = setup(t, { jobs: postings(40), read: (job, limits) => reader.read(job, limits), ...options });
  return { ...s, source };
}
test('a host that asks to wait leaves the postings undecided and the search paused until then', async (t) => {
  const s = hosted(t); s.source.fail = (kind, call) => call === 1 ? new Response('', { status: 429, headers: { 'Retry-After': '30' } }) : null;
  s.page(); const started = s.now(), task = await s.run();
  // Five requests were already on their way behind the refused one; nothing else is asked for or marked.
  assert.deepEqual([task.output.pause, task.output.insufficient, s.verdicts(), s.source.calls.body.length], ['dependency_unavailable', 0, 5, 6]);
  assert.ok(s.now() < started + 15_000, 'a check does not wait for the host longer than its limit');
  const page = s.page(); assert.deepEqual(ids(page), [1, 2, 3, 4, 5].map(id)); assert.deepEqual([page.continuation.state, page.ai.newerUnchecked], ['paused', true]);
  const retryAt = s.db.prepare('SELECT retry_at FROM justup_match_work').get().retry_at; assert.ok(retryAt >= started + 30_000 && retryAt <= started + 32_000);
  s.advance(retryAt - 1 - s.now()); s.page(); assert.equal(s.queued(), 0); s.advance(1); s.page(); await s.run(); assert.equal(ids(s.page())[0], id(0));
});
test('a cancelled check sends no further description request', async (t) => {
  const s = hosted(t), runner = new AbortController(); s.source.fail = () => { runner.abort(); return null; };
  s.page(); assert.equal((await s.run({ signal: runner.signal })).errorCode, 'task_interrupted'); assert.deepEqual([s.source.calls.body.length, s.verdicts(), s.checked.length], [1, 0, 0]);
});
test('no provider call starts without the time to finish it; the next task makes it', async (t) => {
  let slow = true, s; s = setup(t, { jobs: postings(2), read: () => { if (slow) s.advance(23_000); slow = false; return { text: TEXT }; }, matching: { workMs: 36_000 } });
  s.page(); const task = await s.run(); assert.deepEqual([task.status, task.output.evaluated, s.checked.length], ['succeeded', 0, 0]);
  s.page(); await s.run(); assert.equal(s.page().items.length, 2);
});
test('a check reads descriptions in feed order, only as many as one request holds', async (t) => {
  const s = setup(t, { jobs: postings(60), read: () => ({ text: 'A documented four day week. '.repeat(170) }) }); s.page(); await s.run();
  assert.ok(s.checked[0].length >= 4 && s.checked[0].length < JEV_MAX_CANDIDATES, `${s.checked[0].length} long postings fit one request`);
  assert.deepEqual(s.reads, postings(s.reads.length).map((job) => job.id)); assert.ok(s.reads.length <= s.checked[0].length + 6);
});

test('stale listings and an absent provider pause; they never look like an end', (t) => {
  const s = setup(t, { provider: { classifierVersion: CLASSIFIER_VERSION, available: () => false } }), result = s.page();
  assert.deepEqual([result.continuation.state, result.ai.status], ['paused', 'dependency_unavailable']); assert.equal(s.queued(), 0);
  s.signIn('one', false); assert.deepEqual(s.hidden(), { status: 'exact', count: 0 });
  s.advance(DAY_MS); const position = { first: START, id: id(1) }, stale = s.page({ position });
  assert.deepEqual([stale.items, stale.continuation, stale.ai.status], [[], { position, state: 'paused', retryAfterMs: 5000 }, 'import_unavailable']); assert.deepEqual(s.hidden(), { status: 'unavailable', count: null });
});

test('the API queues by the runner\'s heartbeat and never executes; work runs under one classifier version', async (t) => {
  let published = FAKE_CLASSIFIER_VERSION, executed = 0;
  const s = setup(t), deps = { db: s.db, feed: s.feed, tasks: s.tasks, descriptions: s.descriptions, ownerAuthority: s.ownerAuthority, now: s.now };
  const api = createMatchingService({ ...deps, readOnlyProvider: true, runnerClassifier: () => published, ledger: createSpendLedger({ db: s.db, now: s.now }),
    provider: { classifierVersion: CLASSIFIER_VERSION, available: () => true, classify: async () => { executed++; return { decisions: [] }; } } });
  assert.deepEqual([api.available(), api.readiness().executionAvailable, api.readiness().role], [true, false, 'queue']);
  api.page(s.request()); const refused = await api.runTask(s.claim()); assert.equal(refused.output.pause, 'dependency_unavailable'); assert.equal(executed, 0);
  s.advance(5001); api.page(s.request()); await s.run(); assert.equal(api.page(s.request()).items.length, FULL);
  // Without a heartbeat nothing new is queued, and decided rows stay readable.
  published = null; assert.equal(api.available(), false); assert.equal(api.page(s.request()).continuation.state, 'exhausted');
  s.save({ search: 'other', condition: 'Another condition.' }); assert.equal(api.page(s.request({ search: 'other' })).ai.status, 'dependency_unavailable'); assert.equal(s.queued(), 0);
  // A live version neither sees fake verdicts nor lets the fake worker run its work.
  published = CLASSIFIER_VERSION; const calls = s.checked.length; assert.deepEqual(api.page(s.request()).items, []);
  assert.equal((await s.run()).output.pause, 'dependency_unavailable'); assert.equal(s.checked.length, calls);
  for (const broken of [{ readOnlyProvider: true, runnerClassifier: () => { throw new Error('heartbeat unavailable'); } }, { provider: { classifierVersion: CLASSIFIER_VERSION, available: () => false }, runnerClassifier: () => CLASSIFIER_VERSION }])
    assert.equal(createMatchingService({ ...deps, ...broken }).available(), false);
  for (const broken of [{ provider: { ...s.provider, classifierVersion: '' } }, { provider: s.provider, descriptions: null }]) assert.throws(() => createMatchingService({ ...deps, ...broken }), /Invalid matching role configuration/);
});

test('a read is refused without a session, for another owner, revision or limit', (t) => {
  const s = setup(t); s.signIn('two');
  assert.doesNotThrow(() => s.page({ viewer: { ...s.viewers.get('one'), expiresAt: START + 1000 } }));
  for (const [change, code] of [[{ viewer: { ...s.viewers.get('one'), expiresAt: START } }, 'unauthenticated'], [{ viewer: null }, 'unauthenticated'], [{ viewer: s.viewers.get('two') }, 'forbidden'],
    [{ revision: 9 }, 'revision_conflict'], [{ search: 'unknown', revision: 1 }, 'revision_conflict'], [{ limit: 51 }, 'invalid_limit'], [{ limit: 97, snapshot: true }, 'invalid_limit'], [{ limit: 0 }, 'invalid_limit']])
    assert.throws(() => s.page(change), { code });
});

test('concurrent reads share one task, and a full queue pauses instead of refusing', (t) => {
  const s = setup(t); s.page(); s.page(); assert.equal(s.queued(), 1);
  for (let i = 0; i < 4; i++) { s.save({ search: `more-${i}` }); s.page({ search: `more-${i}` }); }
  const page = s.page({ search: 'more-3' }); assert.deepEqual([page.continuation.state, page.ai.status, page.continuation.retryAfterMs], ['paused', 'task_limit', 60_000]);
});

test('verdicts, links and work end fourteen days after their last use, and the oldest verdicts go above the total', async (t) => {
  const s = setup(t, { jobs: postings(3) }); await s.walk();
  s.db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<${MAX_VERDICTS}) INSERT INTO justup_match_decisions SELECT 0,${START},'job-'||i,'00','rejected',${START + 14 * DAY_MS}+i FROM n`);
  s.save({ condition: 'Another condition.' }); s.advance(1000); s.page(); await s.run();
  assert.equal(s.verdicts(), MAX_VERDICTS); assert.equal(s.total('justup_match_decisions', `expires_at=${START + 14 * DAY_MS}`), 0); assert.equal(s.total('justup_match_decisions', 'condition_id<>0'), 3);
  s.advance(13 * DAY_MS); s.service.cleanup();
  assert.equal(s.total('justup_match_decisions', 'condition_id<>0'), 3, 'verdicts are still kept on day 13');
  s.advance(DAY_MS); s.service.cleanup();
  for (const table of ['justup_match_links', 'justup_match_work']) assert.equal(s.total(table), 0, table);
  assert.equal(s.total('justup_match_decisions', 'condition_id<>0'), 0);
});

test('a verdict lasts fourteen days and stops counting the moment it expires, without a sweep in between', async (t) => {
  const s = setup(t, { jobs: postings(5) }); await s.walk();
  assert.equal(s.total('justup_match_decisions', `expires_at=${START + 14 * DAY_MS}`), 5);
  // Ten days later (past the old seven-day TTL) the verdicts still hold without re-checking.
  s.advance(10 * DAY_MS); s.sweep(postings(5)); assert.deepEqual([s.page().items.length, s.page().continuation.state], [5, 'exhausted']);
  assert.equal(s.checked.length, 1);
  // Once a verdict reaches its expiry instant it stops counting immediately without a sweep.
  s.db.prepare('UPDATE justup_match_decisions SET expires_at=?').run(s.now() + MINUTE);
  s.sweep(postings(5));
  assert.deepEqual([s.page().items.length, s.page().continuation.state], [5, 'exhausted']);
  s.advance(MINUTE); for (const read of [s.page(), s.page({ snapshot: true, limit: 96 })]) assert.deepEqual([read.items, read.continuation.state, read.ai.status], [[], 'pending', 'matching']);
  await s.run(); assert.deepEqual([s.page().items.length, s.page().continuation.state], [5, 'exhausted']); assert.equal(s.checked.length, 2);
});

test('a posting whose description was unreadable is checked again after an hour, for the page and the hidden count', async (t) => {
  let missing = true; const jobs = [posting(0, RECENT), posting(1), posting(2)];
  const s = setup(t, { jobs, read: (job) => missing && job.id !== id(2) ? { error: 'missing' } : { text: TEXT } }); s.signIn('one', false);
  await s.walk(); s.hidden(); await s.run(); assert.deepEqual([s.page().ai.status, s.hidden()], ['insufficient_evidence', { status: 'lower_bound', count: 0 }]); assert.equal(s.queued(), 0);
  missing = false; s.advance(UNREAD_RETRY_MS); const page = s.page(); assert.deepEqual([ids(page), page.continuation.state, page.ai.newerUnchecked], [[id(2)], 'pending', true]);
  await s.run(); s.hidden(); await s.run(); assert.deepEqual([ids(s.page()), s.page().continuation.state, s.hidden()], [[id(1), id(2)], 'exhausted', { status: 'exact', count: 1 }]);
});

test('two processes on one database both notice verdicts that expire or are deleted early', async (t) => {
  const s = setup(t, { jobs: postings(5) }), start = () => createMatchingService({ db: s.db, feed: s.feed, tasks: s.tasks, provider: s.provider, descriptions: s.descriptions, ownerAuthority: s.ownerAuthority, now: s.now });
  await s.walk(); s.advance(10 * DAY_MS); s.sweep(postings(5));
  s.db.prepare('UPDATE justup_match_decisions SET expires_at=?').run(s.now() + MINUTE);
  s.page(); s.advance(MINUTE);
  // The API restarted and knows nothing; the runner remembers that all was decided.
  const api = start(); assert.equal(api.page(s.request()).continuation.state, 'pending'); assert.equal((await s.run()).output.evaluated, 5);
  for (const service of [api, s.service]) assert.equal(service.page(s.request()).continuation.state, 'exhausted');
  s.db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<${MAX_VERDICTS}) INSERT INTO justup_match_decisions SELECT 0,${START},'job-'||i,'00','rejected',${START + 30 * DAY_MS} FROM n`);
  api.cleanup(); for (const service of [api, s.service]) assert.deepEqual([service.page(s.request()).items, service.page(s.request()).continuation.state], [[], 'pending']);
  assert.equal((await s.run()).output.evaluated, 5);
});

test('every read walks the narrow table in order and takes only the postings of its page, whatever the statistics say', async (t) => {
  const s = setup(t, { jobs: postings(60), matching: { batchSize: 5 } }); await s.walk(); misleadStatistics(s.db);
  const recorded = recordReads(s.db), service = createMatchingService({ db: recorded.db, feed: s.feed, tasks: s.tasks, provider: s.provider, descriptions: s.descriptions, ownerAuthority: s.ownerAuthority, now: s.now });
  s.advance(1000); s.sweep([posting(900, RECENT), ...postings(60)]); s.signIn('one', false); recorded.reads();
  service.page(s.request({ position: { first: START - 3 * DAY_MS, id: id(0) } })); service.hiddenCount(s.request()); service.page(s.request({ snapshot: true, limit: 96 }));
  const reads = recorded.reads(), feed = reads.filter(({ sql }) => /\bf\.first_seen_at\b/u.test(sql)); assert.ok(feed.length > 6);
  const walk = [/^SEARCH f USING PRIMARY KEY \(first_seen_at>\? AND first_seen_at<\?\)$/u, /^SEARCH v USING PRIMARY KEY \(condition_id=\? AND first_seen_at=\? AND job_id=\?\)/u];
  const stored = [/^SEARCH v USING (?:COVERING )?INDEX justup_match_decisions_shown \(condition_id=\? AND decision=\? AND first_seen_at>\? AND first_seen_at<\?\)$/u, /^SEARCH f USING PRIMARY KEY \(first_seen_at=\? AND id=\?\)$/u];
  for (const { sql } of feed) {
    const plan = s.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((step) => step.detail);
    assert.ok([walk, stored].some((shape) => shape.every((step) => plan.some((detail) => step.test(detail)))), plan.join('; '));
    assert.equal(plan.some((step) => /^SCAN (?:[fvj]$|justup_)|AUTOMATIC|USE TEMP B-TREE FOR (?:LAST TERM OF )?ORDER BY/u.test(step)), false, plan.join('; '));
  }
  // Whole postings are read for the page alone, one by one.
  const whole = reads.filter(({ sql }) => sql.includes('data_json')); assert.ok(whole.length > 0 && whole.length <= 12 + 96);
  for (const { sql } of whole) assert.deepEqual(postingAccess(s.db, sql), ['sqlite_autoindex_justup_jobs_1']);
});

test('two spellings of one mailbox and a re-registered account share one daily AI filter quarter-cap until 00:00 UTC', async (t) => {
  const mailboxKey = 'matching-mailbox-key-'.repeat(3);
  const store = openStore(), { db } = store; t.after(() => store.close());
  let time = Date.parse('2026-03-10T23:50:00Z');
  const now = () => time;
  const viewers = new Map();
  const signIn = (owner, email) => { ensureOwner(db, owner); viewers.set(owner, { account: { id: owner, email }, access: { kind: 'expired', fullAccess: false } }); return owner; };
  const feed = createFeed({ db, now }), tasks = createTasks({ db, now }), ownerAuthority = (owner) => viewers.get(owner) ?? null;
  createIntentService({ db, feed, tasks, now, ownerAuthority });
  const ledger = createSpendLedger({ db, limits: { [JEV_PROVIDER]: readJevLimits({}) }, now, openedAt: () => 0, mailboxKey });
  const provider = createFakeJevClient({ ledger, now, decide: () => 'accepted' });
  const descriptions = { read: async () => ({ text: TEXT }) };
  const service = createMatchingService({ db, feed, tasks, provider, descriptions, ledger, batchSize: 5, ownerAuthority, now });
  const jobs = postings(20).map((job) => ({ ...job, firstObserved: new Date(time - 3 * DAY_MS).toISOString(), lastObserved: new Date(time).toISOString() }));
  sweepWindow(store, jobs, time);
  const save = (owner, search, condition) => db.prepare('INSERT INTO justup_searches(id,owner_id,revision,accepted_json,created_at,updated_at) VALUES(?,?,1,?,?,?)')
    .run(search, owner, JSON.stringify({ id: search, configuration: { schemaVersion: 1, filters: {}, residualAi: { condition, requirementIds: ['r1'] } } }), time, time);
  const runOne = async () => { const task = tasks.claim({ workerId: 'w', kinds: ['ai_match'], leaseMs: 30_000 }); assert(task); const r = await service.runTask(task); if (!r.committed) tasks.complete(task.id, task.leaseToken, r); return r; };

  signIn('acc-1', 'foo@proton.me'); signIn('acc-2', 'f.oo+alias@pm.me');
  // Open share on day 1 (paced 0.50 USD): 40 % = 0.20 USD, quarter = 0.05 USD. Exhaust acc-1's quarter directly.
  ledger.settle(ledger.reserve({ provider: JEV_PROVIDER, workload: 'ai_filter', subject: { scope: 'account', id: 'acc-1', tier: 'open', email: 'foo@proton.me' }, amountNanodollars: 50_000_000 }).id, 50_000_000);
  save('acc-2', 's-2', 'Condition for variant.');
  service.page({ ownerId: 'acc-2', searchId: 's-2', revision: 1, viewer: viewers.get('acc-2') });
  assert.equal((await runOne()).output.pause, 'own_checks_used', 'pm.me variant shares the proton.me quarter');

  // Deleting acc-1 removes its account spend row immediately, but a recreated account on the same mailbox still pauses with own_checks_used.
  db.prepare('DELETE FROM justup_owners WHERE id=?').run('acc-1');
  assert.equal(db.prepare("SELECT count(*) AS n FROM justup_model_spend WHERE scope='account' AND owner_id='acc-1'").get().n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM justup_model_spend WHERE scope='mailbox'").get().n, 1);
  signIn('acc-3', 'f-o_o@protonmail.ch');
  save('acc-3', 's-3', 'Condition after deletion.');
  service.page({ ownerId: 'acc-3', searchId: 's-3', revision: 1, viewer: viewers.get('acc-3') });
  assert.equal((await runOne()).output.pause, 'own_checks_used', 're-registering the same mailbox on the same UTC day keeps the cap');

  // After 00:00 UTC, matching.cleanup() deletes the mailbox row completely and checks resume.
  time = Date.parse('2026-03-11T00:00:00Z');
  service.cleanup();
  assert.equal(db.prepare("SELECT count(*) AS n FROM justup_model_spend WHERE scope='mailbox'").get().n, 0);
  service.page({ ownerId: 'acc-3', searchId: 's-3', revision: 1, viewer: viewers.get('acc-3') });
  const resumed = await runOne();
  assert.equal(resumed.output.pause, null);
  assert.equal(resumed.output.evaluated, 5);
});
