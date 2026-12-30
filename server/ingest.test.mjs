// Scheduled ingest contracts against a fake source. No test reaches a real host.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStore, DAY_MS, MAX_SWEEP_JOBS, sweepOk } from './store.mjs';
import { createFeed } from './feed.mjs';
import { runIngest, createSourceClient, normalizeDocument, ingestConfigFromEnv, PAGE_SIZE, SLOW_ANSWER_MS, DEFAULT_SOURCE, COMMIT_MARGIN_MS } from './ingest.mjs';
import { SOURCE_FIELDS } from './source-contract.mjs';
import { intentCapabilities, primaryFilter } from './intent.mjs';
import { SourceFailure } from './source-host.mjs';
import { advertisedLimit, retryAfterMs } from './source-rate.mjs';
import { createFakeSource, sourceDocument, SOURCE_DOCUMENTS, FAKE_SOURCE } from './fixtures/job-source.mjs';
import { databaseFile } from './fixtures/database-file.mjs';

const AT = Date.parse('2026-11-01T12:00:00.000Z'), iso = (ms) => new Date(ms).toISOString();
function setup(t, { count = 3, ...options } = {}) {
  const store = openStore(); t.after(() => store.close());
  let at = AT;
  const jobs = Array.from({ length: count }, (_, index) => sourceDocument(`job-${String(index).padStart(4, '0')}`, AT - DAY_MS - index * 60_000, { last_seen_at: AT / 1000 - 600 }));
  const source = createFakeSource({ jobs, ...options });
  // Sleeping advances the test clock, as a real pause would.
  const client = createSourceClient({ ...FAKE_SOURCE, fetch: source.fetch, sleep: async (ms) => { at += ms; }, now: () => at, timeoutMs: 1000 });
  const lines = [];
  const run = (extra = {}) => runIngest({ store, client, now: () => at, log: (line) => lines.push(line), sleep: async () => {}, ...extra });
  const feed = createFeed({ db: store.db, now: () => at, cursorSecret: 'x'.repeat(32) });
  const viewer = { account: { id: 'account' }, access: { fullAccess: true } };
  return { store, source, client, run, lines, feed, visible: () => feed.searchResults({}, { scope: {}, viewer, limit: 50 }).items.map((job) => job.id),
    advance: (ms) => { at += ms; }, now: () => at };
}

test('a full sweep pages the whole window, reads no description and commits one run', async (t) => {
  const f = setup(t, { count: PAGE_SIZE * 2 + 7 });
  const summary = await f.run();
  assert.deepEqual({ ...summary, durationMs: undefined, hosts: undefined }, { event: 'ingest', status: 'succeeded', found: 507, seen: 507, new: 507,
    updated: 0, closed: 0, withdrawn: 0, failed: 0, unknownPlaces: { count: 0, ids: [] }, companiesUnread: 0, companyLookupError: null, rebuilt: false, compacted: true, answerMs: { median: 0, max: 0 }, durationMs: undefined, hosts: undefined });
  assert.deepEqual(f.lines, [summary]);
  // Three sweep pages and one company lookup.
  assert.deepEqual({ ...summary.hosts.search, pausedMs: undefined }, { requests: 4, rateLimited: 0, retries: 0, pausedMs: undefined, advertised: null });
  assert.deepEqual([Object.keys(summary.hosts), summary.hosts.key.requests], [['key', 'search'], 1]);
  const sweeps = f.source.calls.search.filter(({ search }) => search.sort_by);
  assert.deepEqual(sweeps.map(({ search }) => search.page), [1, 2, 3]);
  const [{ search }] = sweeps;
  assert.deepEqual(search.include_fields.split(','), SOURCE_FIELDS);
  assert.equal(search.filter_by, `is_active:=true && has_content:=true && tdm_reserved:!=true && first_seen_at:>=${(AT - 14 * DAY_MS) / 1000} && first_seen_at:<=${AT / 1000}`);
  assert.equal(search.per_page, PAGE_SIZE); assert.equal(search.collection, 'job_posting');
  assert.equal(f.source.calls.key, 1);
  assert.equal(f.source.calls.body.length, 0);
  const stored = JSON.parse(f.store.db.prepare("SELECT data_json FROM justup_jobs WHERE id='job-0000'").get().data_json);
  assert.deepEqual(stored.locations, [{ id: '2657896', workplace: 'hybrid' }, { id: '2921044', workplace: 'remote' }]);
  assert.equal(f.store.latestSweep().found, 507);
  assert.equal(f.feed.coverage().stale, false);
  assert.equal(f.visible().length, 50);
});

test('a later sweep adds, updates, closes and withdraws postings', async (t) => {
  const f = setup(t, { count: 6 });
  await f.run();
  f.advance(3_600_000);
  const [changed, closed, reserved, emptied, missedByPaging] = f.source.jobs;
  changed.title = 'Principal Engineer';
  f.source.close(closed.id);
  reserved.tdm_reserved = true;
  emptied.has_content = false;
  const fresh = sourceDocument('job-new', AT + 1_800_000); f.source.jobs.push(fresh);
  // The sweep skips one open posting (a page shifted); the lookup by ID still sees it listed.
  f.source.fail = (kind, call, search) => {
    if (kind !== 'search' || !search.sort_by) return null;
    const json = { results: [{ ...SOURCE_DOCUMENTS.lookupOfDeletedPosting, found: 4, hits: f.source.jobs.filter((job) => job.has_content && !job.tdm_reserved && job !== missedByPaging)
      .map((document) => ({ document })) }] };
    return new Response(JSON.stringify(json));
  };
  const runStart = f.now();
  const summary = await f.run();
  assert.deepEqual({ ...summary, durationMs: undefined, hosts: undefined }, { event: 'ingest', status: 'succeeded', found: 4, seen: 4, new: 1,
    updated: 1, closed: 2, withdrawn: 1, failed: 0, unknownPlaces: { count: 0, ids: [] }, companiesUnread: 0, companyLookupError: null, rebuilt: false, compacted: false, answerMs: { median: 0, max: 0 }, durationMs: undefined, hosts: undefined });
  const lookups = f.source.calls.search.filter(({ search }) => search.collection === 'job_posting' && search.filter_by.startsWith('id:='));
  assert.equal(lookups.length, 1);
  assert.deepEqual(lookups[0].search.filter_by, 'id:=[`job-0001`,`job-0002`,`job-0003`,`job-0004`,`job-0005`,`job-0000`,`job-new`]');
  const row = (id) => f.store.db.prepare('SELECT active,reserved,closed_observed_at FROM justup_jobs WHERE id=?').get(id);
  assert.equal(row(closed.id).active, 0);
  assert.ok(row(closed.id).closed_observed_at > runStart && row(closed.id).closed_observed_at <= f.now(), 'closed when the lookup observed it');
  assert.equal(row(reserved.id).reserved, 1); assert.ok(row(reserved.id).closed_observed_at > runStart);
  assert.equal(row(emptied.id).active, 1, 'a posting without content stays open');
  assert.deepEqual(f.visible(), ['job-new', 'job-0000', 'job-0004', 'job-0005']);
  assert.deepEqual(f.feed.searchResults({}, { scope: {} }).items.map((job) => job.id), [], 'guests see nothing younger than 48 hours');
  const all = f.store.db.prepare("SELECT data_json FROM justup_jobs WHERE id='job-0000'").get();
  assert.equal(JSON.parse(all.data_json).title, 'Principal Engineer');
});

test('a sweep of an unchanged window writes its run and nothing else, and a changed one writes the changes', async (t) => {
  const f = setup(t, { count: PAGE_SIZE + 50 });
  Object.assign(f.source.jobs[7], { title: 'Ingénieur « données » \u{1F680} \\ "A/B"', salary_min: 1051, salary_period: 'hourly', location_names: ['Zürich', '東京'] });
  await f.run();
  // Writes to the application database, as SQLite's update hook would see them: a changed row has a new image.
  const rows = () => new Map(['justup_jobs', 'justup_companies'].flatMap((table) => f.store.db.prepare(`SELECT * FROM ${table}`).all().map((row) => [`${table}:${row.id}`, JSON.stringify(row)])));
  f.store.db.exec(`CREATE TEMP TABLE written(id TEXT);${['INSERT', 'UPDATE', 'DELETE'].flatMap((event) => ['justup_jobs', 'justup_companies']
    .map((table) => `CREATE TEMP TRIGGER ${table}_${event} AFTER ${event} ON main.${table} BEGIN INSERT INTO written VALUES(${event === 'DELETE' ? 'OLD' : 'NEW'}.id); END;`)).join('')}`);
  const written = () => { const ids = f.store.db.prepare('SELECT id FROM written ORDER BY id').all().map((row) => row.id); f.store.db.exec('DELETE FROM written'); return ids; };
  const before = rows();
  f.advance(3_600_000);
  for (const job of f.source.jobs) job.last_seen_at = f.now() / 1000;
  const unchanged = await f.run();
  assert.deepEqual([unchanged.seen, unchanged.new, unchanged.updated, unchanged.closed], [PAGE_SIZE + 50, 0, 0, 0]);
  assert.deepEqual(written(), []); assert.deepEqual(rows(), before);
  assert.equal(f.store.latestSweep().newest_source_at, f.now() - unchanged.durationMs, 'the source still moved');
  f.advance(3_600_000);
  f.source.jobs[3].title = 'Renamed'; f.source.close('job-0004'); f.source.jobs.find((job) => job.id === 'job-0005').has_content = false;
  const changed = await f.run();
  assert.deepEqual([changed.new, changed.updated, changed.closed], [0, 1, 1]);
  // The closure is withdrawn, then closed; the emptied posting is withdrawn.
  assert.deepEqual(written(), ['job-0003', 'job-0004', 'job-0004', 'job-0005']);
});

test('a failure mid-sweep commits nothing, records the failure class and logs it', async (t) => {
  const f = setup(t, { count: PAGE_SIZE + 3 });
  await f.run();
  const before = f.store.db.prepare('SELECT * FROM justup_jobs ORDER BY id').all();
  f.advance(3_600_000);
  f.source.jobs[0].title = 'Changed while failing';
  f.source.fail = (kind, call, search) => kind === 'search' && search.page === 2 ? new Response('busy', { status: 503 }) : null;
  await assert.rejects(f.run(), (error) => error instanceof SourceFailure && error.code === 'source_unavailable');
  assert.deepEqual(f.store.db.prepare('SELECT * FROM justup_jobs ORDER BY id').all(), before);
  assert.deepEqual({ ...f.lines.at(-1), durationMs: undefined, hosts: undefined }, { event: 'ingest', status: 'failed', error: 'source_unavailable', found: PAGE_SIZE + 3, answerMs: { median: 0, max: 0 }, durationMs: undefined, hosts: undefined });
  assert.equal(f.lines.at(-1).hosts.search.retries, 2);
  assert.equal(f.store.latestRun().status, 'failed'); assert.equal(f.store.latestRun().error, 'source_unavailable');
  assert.equal(f.store.latestSweep().started_at, AT);
  assert.equal(f.source.calls.search.filter(({ search }) => search.page === 2).length, 1 + 3, 'three bounded attempts this run');
});

test('a run that fails at its last write serves nothing, and the next one completes it', async (t) => {
  const f = setup(t, { count: 4 });
  const prepare = f.store.db.prepare.bind(f.store.db);
  t.mock.method(f.store.db, 'prepare', (sql) => {
    if (sql.includes("VALUES (?,'succeeded'")) throw Object.assign(new Error('disk full'), { code: 'ERR_SQLITE_ERROR' });
    return prepare(sql);
  });
  await assert.rejects(f.run(), { code: 'internal_error' });
  t.mock.restoreAll();
  assert.equal(f.store.latestRun().error, 'internal_error');
  assert.equal(f.feed.coverage().stale, true); assert.deepEqual(f.visible(), []);
  f.advance(60_000); assert.deepEqual([(await f.run()).seen, f.visible().length], [4, 4]);
});

test('a failed title index merge is logged and leaves the run and its postings in place', async (t) => {
  const f = setup(t, { count: 4 });
  t.mock.method(f.store, 'compactSearch', () => { throw Object.assign(new Error('disk full'), { code: 'ERR_SQLITE_ERROR' }); });
  const summary = await f.run();
  assert.equal(summary.status, 'succeeded'); assert.equal(summary.new, 4); assert.equal(summary.compacted, 'failed'); assert.deepEqual(f.lines, [summary]);
  assert.equal(f.store.latestRun().status, 'succeeded'); assert.equal(f.feed.coverage().stale, false); assert.equal(f.visible().length, 4);
});

test('a run that finds rows of other search rules writes them anew', async (t) => {
  const f = setup(t, { count: 4 }); await f.run(); f.advance(3_600_000);
  f.store.db.exec("UPDATE justup_job_feed SET title_fold='other'; UPDATE justup_search_rules SET version='0'");
  const summary = await f.run();
  assert.deepEqual([summary.status, summary.rebuilt, summary.compacted], ['succeeded', true, true]);
  assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM justup_job_feed WHERE title_fold<>'other'").get().n, 4);
  assert.equal(f.visible().length, 4);
  f.advance(3_600_000); const next = await f.run();
  assert.deepEqual([next.rebuilt, next.compacted], [false, false]);
});

test('a timeout is retried within a bound, and a renewed key replaces a rejected one', async (t) => {
  const f = setup(t, { count: 2 });
  f.source.fail = (kind, call) => kind === 'search' && call === 1 ? new Response('expired', { status: 401 })
    : kind === 'search' && call === 3 ? new Promise(() => {}) : null;
  // The company lookup hangs; the request timeout aborts it and the retry succeeds.
  const fetch = (url, init) => Promise.race([f.source.fetch(url, init),
    new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)))]);
  const client = createSourceClient({ ...FAKE_SOURCE, fetch, sleep: async () => {}, now: f.now, timeoutMs: 50, retryDelayMs: 10 });
  const summary = await runIngest({ store: f.store, client, now: f.now });
  assert.deepEqual([summary.status, summary.failed, summary.companyLookupError], ['succeeded', 0, null]);
  assert.deepEqual([summary.hosts.search.rateLimited, summary.hosts.search.retries], [0, 1]);
  assert.equal(f.source.calls.key, 2);
  assert.notEqual(f.source.calls.search[0].key, f.source.calls.search[1].key);
});

// A clock that only moves when the client sleeps, so request times are exact.
function pacedClient(source, options = {}) {
  let clock = AT;
  const times = { search: [] };
  const fetch = (url, init) => {
    if (new URL(url).pathname === '/multi_search') times.search.push(clock - AT);
    return source.fetch(url, init);
  };
  const client = createSourceClient({ ...FAKE_SOURCE, fetch, now: () => clock, sleep: async (ms) => { clock += ms; }, ...options });
  return { client, times };
}
const QUERY = { collection: 'job_posting', q: '*', query_by: 'title', include_fields: 'id', filter_by: 'id:=[`job-0000`]', per_page: 1 };

test('a host that may be asked again after a 429 waits for Retry-After, then halves its request rate', async () => {
  const source = createFakeSource({ jobs: [sourceDocument('job-0000', AT)] });
  source.fail = (kind, call) => kind === 'search' && call === 1 ? new Response('slow down', { status: 429, headers: { 'Retry-After': '3' } }) : null;
  const { client, times } = pacedClient(source, { searchRequestsPerMinute: 120, rateLimitAttempts: 2 });
  for (let index = 0; index < 3; index++) await client.query(QUERY);
  // 120/min is one start per 500 ms; after the 429 it is one per 1000 ms.
  assert.deepEqual(times.search, [0, 3000, 4000, 5000]);
  assert.deepEqual({ ...client.stats().search, pausedMs: undefined }, { requests: 4, rateLimited: 1, retries: 1, pausedMs: undefined, advertised: null });
});

test('a 429 without Retry-After backs off exponentially within a bound', async () => {
  const source = createFakeSource({ jobs: [] });
  source.fail = (kind) => kind === 'search' ? new Response('slow down', { status: 429 }) : null;
  const { client, times } = pacedClient(source, { retryDelayMs: 1000, rateLimitAttempts: 6 });
  await assert.rejects(client.query(QUERY), { code: 'source_rate_limited' });
  assert.deepEqual(times.search, [0, 1000, 3000, 7000, 15000, 31000]);
  // An HTTP-date Retry-After is honoured; one beyond a minute fails at once instead of hammering.
  const dated = createFakeSource({ jobs: [] });
  dated.fail = (kind, call) => kind === 'search' && call === 1 ? new Response('', { status: 429, headers: { 'Retry-After': new Date(AT + 5000).toUTCString() } }) : null;
  const second = pacedClient(dated, { rateLimitAttempts: 2 });
  await second.client.query(QUERY);
  assert.deepEqual(second.times.search, [0, 5000]);
  const long = createFakeSource({ jobs: [] });
  long.fail = (kind) => kind === 'search' ? new Response('', { status: 429, headers: { 'Retry-After': '120' } }) : null;
  const third = pacedClient(long, { rateLimitAttempts: 2 });
  await assert.rejects(third.client.query(QUERY), { code: 'source_rate_limited' });
  assert.deepEqual(third.times.search, [0]);
});

test('advertised rate limits slow the host and an exhausted allowance waits for its reset', async () => {
  const source = createFakeSource({ jobs: [sourceDocument('job-0000', AT)] });
  source.headers = (kind, call) => kind !== 'search' ? {} : call === 1 ? { 'RateLimit-Policy': '"default";q=30;w=60' }
    : call === 2 ? { 'X-RateLimit-Limit': '30', 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': '7' } : {};
  const { client, times } = pacedClient(source, { searchRequestsPerMinute: 120 });
  for (let index = 0; index < 3; index++) await client.query(QUERY);
  // 30 per 60 s is one start per 2 s, slower than the configured 500 ms; the third waits 7 s for the reset.
  assert.deepEqual(times.search, [0, 2000, 9000]);
  assert.deepEqual(client.stats().search.advertised, { limit: 30, remaining: 0, resetSeconds: 7, windowSeconds: null });
  // An allowance that resets only after more than a minute fails the request rather than sending it early.
  source.headers = (kind) => kind === 'search' ? { 'RateLimit-Remaining': '0', 'RateLimit-Reset': '600' } : {};
  await client.query(QUERY);
  await assert.rejects(client.query(QUERY), { code: 'source_rate_limited' });
  assert.equal(times.search.length, 4);
});

test('rate-limit headers are read in their common forms', () => {
  const headers = (fields) => new Headers(fields);
  assert.equal(advertisedLimit(headers({}), AT), null);
  assert.deepEqual(advertisedLimit(headers({ 'RateLimit-Limit': '100', 'RateLimit-Remaining': '4', 'RateLimit-Reset': '30' }), AT),
    { limit: 100, remaining: 4, resetSeconds: 30, windowSeconds: null });
  assert.deepEqual(advertisedLimit(headers({ RateLimit: 'limit=50, remaining=0, reset=12' }), AT), { limit: 50, remaining: 0, resetSeconds: 12, windowSeconds: null });
  assert.deepEqual(advertisedLimit(headers({ RateLimit: '"default";r=9;t=20', 'RateLimit-Policy': '"default";q=60;w=60' }), AT),
    { limit: 60, remaining: 9, resetSeconds: 20, windowSeconds: 60 });
  assert.deepEqual(advertisedLimit(headers({ 'X-RateLimit-Limit': '10', 'X-RateLimit-Reset': String(AT / 1000 + 45) }), AT),
    { limit: 10, remaining: null, resetSeconds: 45, windowSeconds: null });
  assert.equal(retryAfterMs('4', AT), 4000);
  assert.equal(retryAfterMs(new Date(AT + 9000).toUTCString(), AT), 9000);
  assert.equal(retryAfterMs('soon', AT), null); assert.equal(retryAfterMs(null, AT), null);
});

test('an unreachable source fails after the bounded attempts with a classed error', async (t) => {
  const store = openStore(); t.after(() => store.close());
  let attempts = 0;
  const client = createSourceClient({ ...FAKE_SOURCE, attempts: 3, sleep: async () => {}, fetch: async () => { attempts++; throw new TypeError('fetch failed'); } });
  await assert.rejects(runIngest({ store, client }), { code: 'source_unreachable' });
  assert.equal(attempts, 3);
  assert.equal(store.latestRun().error, 'source_unreachable');
});

test('the key must name the configured search host over the configured scheme and port', async (t) => {
  for (const key of [{ host: 'elsewhere.test' }, { protocol: 'http' }, { port: 8108 }, { apiKey: '' }]) {
    const f = setup(t, { count: 1, key });
    await assert.rejects(f.run(), { code: key.apiKey === '' ? 'key_unavailable' : 'key_host_mismatch' });
    assert.equal(f.source.calls.search.length, 0);
  }
});

test('a malformed hit does not end paging early, and a sweep far short of `found` fails', async (t) => {
  const f = setup(t, { count: PAGE_SIZE * 2 + 7 });
  f.source.page = (search, result) => search.page === 2 ? { ...result, hits: result.hits.map((hit, index) => index === 10 ? { document: null } : hit) } : result;
  const summary = await f.run();
  assert.deepEqual(f.source.calls.search.filter(({ search }) => search.sort_by).map(({ search }) => search.page), [1, 2, 3]);
  assert.deepEqual([summary.seen, summary.found], [PAGE_SIZE * 2 + 6, PAGE_SIZE * 2 + 7]);
  f.advance(3_600_000);
  f.source.page = (search, result) => search.sort_by ? { ...result, found: result.found + 100 } : result;
  await assert.rejects(f.run(), { code: 'sweep_incomplete' });
  assert.equal(f.store.latestRun().error, 'sweep_incomplete');
});

test('a sweep that loses a large share of the listed postings fails before any lookup and keeps the old window', async (t) => {
  const f = setup(t, { count: 300 });
  await f.run();
  const listed = () => f.store.db.prepare('SELECT count(*) AS n FROM justup_jobs WHERE listed=1').get().n;
  const lookups = () => f.source.calls.search.filter(({ search }) => search.filter_by.startsWith('id:=')).length;
  const all = [...f.source.jobs], answer = (jobs) => { f.source.jobs.splice(0, Infinity, ...jobs); };
  const refused = async (counts, code = 'sweep_incomplete') => {
    const before = lookups(), good = f.store.latestSweep(); f.advance(60_000);
    await assert.rejects(f.run(), { code });
    assert.deepEqual([listed(), lookups(), f.store.latestRun().error], [300, before, code]);
    assert.deepEqual(f.lines.at(-1).refused, { stored: 300, expected: 300, malformed: 0, redated: 0, closedBefore: 0, ...counts });
    // The last good set stays visible, and its age is what health reports.
    assert.equal(f.visible().length, 50); assert.deepEqual(f.store.latestSweep(), good);
    assert.deepEqual([f.feed.ingestStatus().lastRun.error, f.feed.ingestStatus().lastSuccess.finishedAt], [code, iso(good.finished_at)]);
  };
  // The index answers with ten postings, with none, and with every company name missing.
  answer(all.slice(0, 10)); await refused({ received: 10, distinct: 10, missing: 290 });
  answer([]); await refused({ received: 0, distinct: 0, missing: 300 });
  answer(all.map(({ company_name, ...job }) => job)); await refused({ received: 300, distinct: 0, malformed: 300, missing: 300 }, 'source_field_missing');
  assert.deepEqual(f.lines.at(-1).fields, { company_name: { missing: 300 } });
  // The next normal answer is accepted without an operator.
  answer(all); f.advance(60_000);
  assert.equal((await f.run()).seen, 300); assert.equal(f.store.latestRun().status, 'succeeded');
  // Every discovery time moves by a second: the postings are returned, but each would be withheld.
  answer(all.map((job) => ({ ...job, first_seen_at: job.first_seen_at - 1 }))); await refused({ received: 300, distinct: 300, missing: 0, redated: 300 });
  // Missing and redated postings count together.
  answer(all.slice(0, 260).map((job, index) => index < 21 ? { ...job, first_seen_at: job.first_seen_at - 1 } : job));
  await refused({ received: 260, distinct: 260, missing: 40, redated: 21 });
  // A fifth may go missing in one run; the bound counts from more than that.
  answer(all.slice(0, 239)); await refused({ received: 239, distinct: 239, missing: 61 });
  answer(all.slice(0, 240)); f.advance(60_000);
  assert.equal((await f.run()).closed, 60); assert.equal(listed(), 240);
  // An operator accepts a genuine drop of a number of postings for one run. When the source then answers with far fewer,
  // the run is refused as before.
  for (const [count, acceptedDrop] of [[0, 250], [20, 250], [50, 100]]) {
    answer(all.slice(0, count)); f.advance(60_000);
    await assert.rejects(f.run({ acceptedDrop }), { code: 'sweep_incomplete' }); assert.equal(listed(), 240);
  }
  // A few more may close meanwhile. The next run is guarded again.
  answer(all.slice(0, 48)); f.advance(60_000);
  assert.equal((await f.run({ acceptedDrop: 250 })).seen, 48); assert.equal(listed(), 48);
  answer(all.slice(0, 10)); f.advance(60_000);
  await assert.rejects(f.run(), { code: 'sweep_incomplete' }); assert.equal(listed(), 48);
});

// Runs an hour apart, each finding `counts[n]` postings; returns how many each listed, or its error.
async function hourly(t, counts, options = () => ({})) {
  const f = setup(t, { count: counts[0] }), all = [...f.source.jobs], results = [];
  const run = async (count, extra) => {
    // New postings keep the window full when a later count is higher.
    while (all.length < count) all.push(sourceDocument(`late-${all.length}`, AT - DAY_MS));
    f.source.jobs.splice(0, Infinity, ...all.slice(0, count));
    const result = await f.run(extra).then((summary) => summary.seen, (error) => error.code);
    f.advance(3_600_000); return result;
  };
  for (const [index, count] of counts.entries()) results.push(await run(count, options(index)));
  return { ...f, run, results };
}

test('losses that each stay under a fifth are refused once they add up to a quarter within a day', async (t) => {
  const f = await hourly(t, [1000, 820, 672, 551]);
  assert.deepEqual(f.results, [1000, 820, 'sweep_incomplete', 'sweep_incomplete']);
  const { stored, expected, distinct, missing } = f.lines.at(-2).refused;
  assert.deepEqual({ stored, expected, distinct, missing }, { stored: 820, expected: 1000, distinct: 672, missing: 148 });
  // Time does not lift the refusal: the day counts back from the last accepted run.
  f.advance(3 * DAY_MS); assert.equal(await f.run(672), 'sweep_incomplete');
  // Exactly a quarter is still accepted.
  assert.equal(await f.run(750), 750);
});

test('a slow loss over 72 hours is refused within the first day unless it stays under a quarter a day', async (t) => {
  const refusedAt = async (share) => (await hourly(t, Array.from({ length: 73 }, (_, hour) => Math.round(1000 * (1 - share) ** hour)))).results.indexOf('sweep_incomplete');
  assert.equal(await refusedAt(0.05), 6);
  assert.equal(await refusedAt(0.02), 15);
  assert.equal(await refusedAt(0.013), 23);
  assert.equal(await refusedAt(0.01), -1);
});

test('postings that grow too old are no loss, however many arrived on one day', async (t) => {
  const f = setup(t, { count: 0 }), week = 7 * DAY_MS;
  // 400 postings of one hour that leave the window together, and 600 younger ones.
  f.source.jobs.push(...Array.from({ length: 1000 }, (_, index) => sourceDocument(`job-${index}`, index < 400 ? AT - 2 * week + 90 * 60_000 : AT - week)));
  assert.equal((await f.run()).seen, 1000);
  const seen = [];
  for (let hour = 0; hour < 3; hour++) { f.advance(3_600_000); seen.push((await f.run()).seen); }
  assert.deepEqual(seen, [1000, 600, 600]);
  // What the index loses beside them still counts: 26% of the 600 that are left.
  f.source.jobs.splice(0, Infinity, ...f.source.jobs.slice(400, 900)); f.advance(3_600_000);
  assert.equal((await f.run()).seen, 500);
  f.source.jobs.splice(0, 56); f.advance(3_600_000);
  await assert.rejects(f.run(), { code: 'sweep_incomplete' });
  assert.deepEqual([f.lines.at(-1).refused.expected, f.lines.at(-1).refused.distinct], [600, 444]);
});

// The number that `justup-deploy accept-drop` writes for the last refused run.
const loss = (f) => { const { expected, distinct, missing, redated, closedBefore } = f.lines.at(-1).refused; return Math.max(missing, expected - distinct) + redated + closedBefore; };

test('an operator accepts a loss once, and the next runs count from there', async (t) => {
  // A loss of 32%, and one of 22% that only the limit of a single run refuses.
  for (const [before, left] of [[[1000, 820], 672], [[1000], 780]]) {
    const f = await hourly(t, before);
    assert.equal(await f.run(left), 'sweep_incomplete');
    assert.equal(await f.run(left, { acceptedDrop: loss(f) }), left);
    assert.equal(f.store.latestSweep().drop_accepted, 1);
    const next = Math.round(left * 0.85);
    assert.deepEqual([await f.run(left - 10), await f.run(next), await f.run(Math.round(left * 0.7))], [left - 10, next, 'sweep_incomplete']);
    // One large loss needs the same decision.
    assert.equal(await f.run(100), 'sweep_incomplete');
    assert.equal(await f.run(100, { acceptedDrop: loss(f) }), 100);
    assert.equal(await f.run(99), 99);
  }
});

test('a loss beyond the accepted number is refused by the limit of a run and by that of a day', async (t) => {
  // 220 of 1,000 are above a fifth of one run; 148 of 820 are not, but 328 of 1,000 are above a quarter of the day.
  for (const [before, left, tooFew, enough] of [[[1000], 780, 20, 30], [[1000, 820], 672, 90, 110]]) {
    const f = await hourly(t, before);
    assert.equal(await f.run(left, { acceptedDrop: tooFew }), 'sweep_incomplete');
    assert.equal(await f.run(left, { acceptedDrop: enough }), left);
    assert.equal(f.store.latestSweep().drop_accepted, 1, 'marked, although the rest is within the limits');
  }
});

test('an accepted number is not added up over the two rules, whatever each of them counts', async (t) => {
  const f = setup(t, { count: 1000 }), all = [...f.source.jobs];
  const run = async (jobs, options) => { f.source.jobs.splice(0, Infinity, ...jobs); f.advance(3_600_000); return await f.run(options).then((summary) => summary.seen, (error) => error.code); };
  await run(all); const listed = all.slice(180); assert.equal(await run(listed), 820);
  assert.equal(await run(listed.slice(148)), 'sweep_incomplete');
  // 148 postings are missing, but the day has lost 328 of its 1000. That is the number, and it is twice what this run would withdraw.
  const acceptedDrop = loss(f), late = Array.from({ length: 1000 }, (_, index) => sourceDocument(`late-${index}`, AT - DAY_MS)); assert.equal(acceptedDrop, 328);
  // Of 820 listed postings one run withdraws the accepted 328 and a fifth of the other 492: 426. New postings hide a loss from the day, and never from the run.
  assert.equal(await run([...listed.slice(427), ...late], { acceptedDrop }), 'sweep_incomplete');
  // Without new ones the day stops earlier: the accepted 328 and a quarter of the other 672, so 504 stay.
  assert.equal(await run(listed.slice(317), { acceptedDrop }), 'sweep_incomplete');
  assert.equal(await run([...listed.slice(426), ...late], { acceptedDrop }), 1394);
});

test('a flag on a run that needs none is not recorded, and leaves the day in force', async (t) => {
  const f = await hourly(t, [1000, 820, 820], (index) => ({ acceptedDrop: index === 2 ? 1000 : 0 }));
  assert.equal(f.store.latestSweep().drop_accepted, 0);
  assert.equal(await f.run(672), 'sweep_incomplete');
});

test('the ordinary movement of a day is accepted, and a slower decline over several days too', async (t) => {
  const day = await hourly(t, Array.from({ length: 30 }, (_, hour) => Math.round(1000 * (1 - 0.1 * Math.sin(hour / 24 * 2 * Math.PI)))));
  assert.ok(day.results.every(Number.isInteger));
  const decline = await hourly(t, Array.from({ length: 48 }, (_, hour) => 1000 - 8 * hour));
  assert.equal(decline.results.at(-1), 1000 - 8 * 47);
});

test('a source that repeats a page fails the first sweep of an empty store', async (t) => {
  const f = setup(t, { count: PAGE_SIZE * 3 + 7 }); let first = null;
  f.source.page = (search, result) => {
    if (!search.sort_by) return result;
    first ??= result.hits;
    return result.hits.length === PAGE_SIZE ? { ...result, hits: first } : result;
  };
  await assert.rejects(f.run(), { code: 'sweep_incomplete' });
  const { received, distinct } = f.lines.at(-1).refused;
  assert.deepEqual([received, distinct, f.visible().length], [PAGE_SIZE * 3 + 7, PAGE_SIZE + 7, 0]);
  f.source.page = (search, result) => result; f.advance(60_000);
  assert.equal((await f.run()).seen, PAGE_SIZE * 3 + 7);
});

test('a full database fails the run with its own class and keeps the old window', async (t) => {
  const f = setup(t, { count: 5 }); await f.run();
  f.source.jobs.push(...Array.from({ length: 600 }, (_, index) => sourceDocument(`more-${index}`, AT - DAY_MS - index * 1000)));
  // Below the share where a sweep stops itself, and too small for its first step.
  f.store.db.exec(`PRAGMA max_page_count=${Math.ceil(f.store.db.prepare('PRAGMA page_count').get().page_count / 0.86)}`); f.advance(60_000);
  await assert.rejects(f.run(), { code: 'storage_full' });
  assert.deepEqual([f.lines.at(-1).status, f.lines.at(-1).error, f.visible().length], ['failed', 'storage_full', 5]);
});

test('malformed postings are counted as failed, and a large share of them fails even an empty store', async (t) => {
  const f = setup(t, { count: 100 });
  for (const job of f.source.jobs.slice(0, 20)) delete job.company_name;
  const summary = await f.run();
  assert.deepEqual([summary.found, summary.seen, summary.failed], [100, 80, 20]);
  const recorded = f.feed.ingestStatus().lastSuccess; assert.deepEqual([recorded.failed, sweepOk(recorded)], [20, true], 'fewer than 25');
  const lossy = setup(t, { count: 300 });
  for (const job of lossy.source.jobs.slice(0, 30)) job.title = ' ';
  await lossy.run(); assert.equal(sweepOk(lossy.feed.ingestStatus().lastSuccess), false, 'accepted, but a tenth is unusable');
  assert.deepEqual([sweepOk(null), sweepOk({ found: 1000, failed: 25 }), sweepOk({ found: 1000, failed: 26 })], [true, true, false]);
  const g = setup(t, { count: 100 });
  for (const job of g.source.jobs.slice(0, 25)) delete job.company_name;
  await assert.rejects(g.run({ acceptedDrop: 100 }), { code: 'source_field_missing' });
  assert.equal(g.store.db.prepare('SELECT count(*) AS n FROM justup_jobs').get().n, 0);
});

test('the run deadline fails a sweep that cannot finish and records it, so health shows the failure', async (t) => {
  const f = setup(t, { count: PAGE_SIZE + 3 });
  await f.run();
  f.advance(3_600_000);
  // Page 2 may be read again only after the cutoff.
  f.source.fail = (kind, call, search) => kind === 'search' && search.page === 2 ? new Response('', { status: 503, headers: { 'Retry-After': '30' } }) : null;
  await assert.rejects(f.run({ deadlineMs: COMMIT_MARGIN_MS + 10_000 }), { code: 'timeout' });
  assert.deepEqual([f.store.latestRun().status, f.store.latestRun().error], ['failed', 'timeout']);
  const status = f.feed.ingestStatus();
  assert.equal(status.lastRun.status, 'failed'); assert.notEqual(status.lastSuccess, null);
});

test('every posting the source provides is admitted, whatever its host or company', async (t) => {
  const f = setup(t, { count: 4 });
  const [, board, agency, unindexed] = f.source.jobs;
  board.source_url = 'https://www.linkedin.com/jobs/view/1';
  Object.assign(agency, { company_id: 'company-2', company_name: 'Hays', company_slug: 'hays' });
  unindexed.company_id = 'company-3';
  f.source.companies = [{ id: agency.company_id }];
  const summary = await f.run();
  assert.deepEqual([summary.found, summary.seen, summary.new, summary.failed], [4, 4, 4, 0]);
  assert.deepEqual(f.visible(), ['job-0000', 'job-0001', 'job-0002', 'job-0003']);
  assert.equal(f.feed.coverage().state, undefined, 'the sweep shows everything the source found');
});

test('an ambiguous company row records no website; a failed company lookup leaves the hosts to the next run', async (t) => {
  const f = setup(t, { count: 2 });
  f.source.jobs[0].company_id = 'company-1'; f.source.jobs[1].company_id = 'company-2';
  f.source.companies = [{ id: 'company-1', website: 'https://employer.example/' }, { id: 'company-2', website: 'https://second.example/' }];
  // The index answers with company-2 twice and without company-1.
  f.source.page = (search, result) => (search.collection === 'company' ? { ...result, hits: [result.hits[1], result.hits[1]] } : result);
  const summary = await f.run();
  assert.equal(summary.seen, 2);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM justup_company_aliases').get().n, 0);
  f.source.page = (search, result) => result;
  f.source.fail = (kind, call, search) => (kind === 'search' && search?.collection === 'company' ? new Response('{}', { status: 400 }) : null);
  f.advance(60_000);
  const failed = await f.run();
  assert.deepEqual([failed.status, failed.seen, failed.companiesUnread, failed.companyLookupError], ['succeeded', 2, 2, 'search_unavailable']);
  assert.equal(f.store.latestSweep().companies_unread, 2);
  assert.equal(f.feed.coverage().stale, false);
  f.source.fail = () => null; f.advance(60_000);
  assert.equal((await f.run()).companyLookupError, null);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM justup_company_aliases').get().n, 2);
});

test('a window larger than the sweep cap fails the run and still records the source count', async (t) => {
  const f = setup(t, { count: 3 });
  f.source.page = (search, result) => search.sort_by ? { ...result, found: MAX_SWEEP_JOBS + 1 } : result;
  await assert.rejects(f.run(), { code: 'sweep_too_large' });
  assert.deepEqual({ ...f.lines.at(-1), durationMs: undefined, hosts: undefined },
    { event: 'ingest', status: 'failed', error: 'sweep_too_large', found: MAX_SWEEP_JOBS + 1, answerMs: { median: 0, max: 0 }, durationMs: undefined, hosts: undefined });
  assert.deepEqual([f.store.latestRun().status, f.store.latestRun().found], ['failed', MAX_SWEEP_JOBS + 1]);
  assert.equal(f.feed.ingestStatus().lastRun.found, MAX_SWEEP_JOBS + 1);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM justup_jobs').get().n, 0);
});

test('the sweep cap is 600,000 postings, and a window of exactly the cap is accepted', async (t) => {
  const f = setup(t, { count: 3 });
  for (const [found, code] of [[600_000, 'sweep_incomplete'], [600_001, 'sweep_too_large']]) {
    f.source.page = (search, result) => search.sort_by ? { ...result, found } : result;
    await assert.rejects(f.run(), { code }, `${found} postings`);
  }
  const full = setup(t, { count: PAGE_SIZE * 2 });
  assert.equal((await full.run({ maxJobs: PAGE_SIZE * 2 })).seen, PAGE_SIZE * 2);
  full.source.jobs.push(sourceDocument('one-more', AT - DAY_MS)); full.advance(60_000);
  await assert.rejects(full.run({ maxJobs: PAGE_SIZE * 2 }), { code: 'sweep_too_large' });
});

test('only companies without a recorded host are looked up', async (t) => {
  const f = setup(t, { count: 2 });
  f.source.jobs[0].company_id = 'company-1'; f.source.jobs[1].company_id = 'company-2';
  f.source.companies = [{ id: 'company-1', website: 'https://employer.example/' }, { id: 'company-2', website: 'https://second.example/' }];
  await f.run();
  const companySearches = () => f.source.calls.search.filter(({ search }) => search.collection === 'company');
  assert.deepEqual(companySearches().map(({ search }) => [search.include_fields, search.filter_by]), [['id,website', 'id:=[`company-1`,`company-2`]']]);
  const domain = (id) => f.store.db.prepare('SELECT official_domain FROM justup_company_aliases WHERE source_company_id=?').get(id)?.official_domain;
  assert.deepEqual([domain('company-1'), domain('company-2')], ['employer.example', 'second.example']);
  f.source.companies[0].website = 'https://moved.example/';
  f.source.jobs.push(sourceDocument('job-new', AT, { company_id: 'company-3' })); f.source.companies.push({ id: 'company-3', website: 'https://third.example/' });
  f.advance(60_000); await f.run();
  assert.deepEqual(companySearches().slice(1).map(({ search }) => search.filter_by), ['id:=[`company-3`]']);
  assert.deepEqual([domain('company-1'), domain('company-3')], ['employer.example', 'third.example']);
});

test('documents outside the allowlist, window or eligibility are dropped and text is cleaned', () => {
  const window = [AT - 14 * DAY_MS, AT];
  const document = sourceDocument('ok', AT - DAY_MS, { title: ' Engineer\u0007 ', secret_board_password: 'never', experience_min_years: -1,
    location_direct_ids: [0, 12, 2147483648], location_types: ['remote', 'mars', 'hybrid'], location_names: ['A', '', ''] });
  const job = normalizeDocument(document, iso(AT), ...window);
  assert.equal(job.title, 'Engineer'); assert.ok(!JSON.stringify(job).includes('secret_board_password'));
  assert.deepEqual(job.experience, { min: null, max: null, openEnded: true });
  assert.deepEqual(job.locations.map((l) => [l.id, l.workplace]), [[null, 'remote'], ['12', 'unknown']]);
  for (const patch of [{ is_active: false }, { tdm_reserved: true }, { has_content: false }, { id: 'a b' },
    { first_seen_at: (AT - 15 * DAY_MS) / 1000 }, { first_seen_at: (AT + 1000) / 1000 }, { source_url: 'javascript:alert(1)' }, { title: ' ' }]) {
    assert.equal(normalizeDocument({ ...document, ...patch }, iso(AT), ...window), null, JSON.stringify(patch));
  }
});

test('posting-language tags pass to the store as strings, and the description keeps the source locale', (t) => {
  const window = [AT - 14 * DAY_MS, AT];
  const tags = locales => normalizeDocument(sourceDocument('ok', AT - DAY_MS, { locales }), iso(AT), ...window).locales;
  assert.deepEqual(tags(['de_CH', 'x'.repeat(201), 'iw']), ['de_CH', 'iw']);
  assert.equal(tags(Array.from({ length: 30 }, (_, i) => `en-r${i}`)).length, 20);
  // Values the store would reject are dropped here, so the posting itself is kept.
  const job = normalizeDocument(sourceDocument('ok', AT - DAY_MS, { locales: ['de', '', ' ', 'a\u0001b'] }), iso(AT), ...window);
  assert.deepEqual(job.locales, ['de']);
  const store = openStore(); t.after(() => store.close());
  assert.deepEqual(store.beginSweep(AT).stage([job]), { added: 1, rejected: [] });
  // The description is still addressed with the source's own locale string.
  assert.equal(normalizeDocument(sourceDocument('ok', AT - DAY_MS, { locales: ['_none', 'de_CH', 'en'] }), iso(AT), ...window).descriptionLocale, 'de_CH');
  assert.equal(normalizeDocument(sourceDocument('ok', AT - DAY_MS, { locales: ['_none'] }), iso(AT), ...window).descriptionLocale, 'en');
});

test('a search finds the Senior posting of the fixture and reads its hourly neighbour as 19.50', async (t) => {
  const f = setup(t, { count: 0 });
  f.source.jobs.push(...SOURCE_DOCUMENTS.postings.map((posting, index) => ({ ...posting, first_seen_at: AT / 1000 - 3600 * (index + 1), last_seen_at: AT / 1000 - 600 })));
  await f.run();
  const jobs = f.store.db.prepare('SELECT data_json FROM justup_jobs').all().map((row) => JSON.parse(row.data_json));
  const capabilities = intentCapabilities(jobs);
  assert.deepEqual(capabilities.values.seniority.map(({ id, name }) => [id, name]).sort(), [['1', 'Intern'], ['4', 'Senior']]);
  const senior = jobs.filter(primaryFilter({ filters: { seniority: ['4'] } }));
  assert.deepEqual(senior.map((job) => job.title), ['Senior Platform Engineer']);
  assert.deepEqual(f.feed.searchResults({}, { scope: {}, viewer: { account: { id: 'account' }, access: { fullAccess: true } } }).items.find((job) => job.title === 'Store Associate').salary,
    { min: 19.5, max: null, currency: 'USD', period: 'hour' });
});

// Postings with one place each, as the source sends them: an ID and a name in English.
const PLACED = { berlin: [2950159, 'Berlin'], munich: [2867714, 'Munich'], bavaria: [2951839, 'Bavaria'], germany: [2921044, 'Germany'], zurich: [2657896, 'Zurich'],
  dach: [5, 'DACH'], emea: [1, 'EMEA'], london: [2643743, 'London'], ontario: [6058560, 'London'], newtown: [1000000001, 'Newtown'] };
function placed(t, postings = PLACED) {
  const f = setup(t, { count: 0 }), viewer = { account: { id: 'account' }, access: { fullAccess: true } };
  f.source.jobs.push(...Object.entries(postings).map(([id, [place, name]], index) => sourceDocument(id, AT - DAY_MS - index * 60_000,
    { location_direct_ids: [place], location_names: [name], location_types: ['onsite'], last_seen_at: AT / 1000 - 600 })));
  const search = (...locations) => f.feed.searchResults({ locations }, { scope: {}, viewer, limit: 50 }).items;
  return { ...f, found: (...locations) => search(...locations).map((job) => job.id).sort(), shown: (id) => f.feed.searchResults({}, { scope: {}, viewer, limit: 50 }).items.find((job) => job.id === id).locations,
    stored: (id) => JSON.parse(f.store.db.prepare('SELECT data_json FROM justup_jobs WHERE id=?').get(id).data_json).locations };
}

test('a search for a place finds the postings in it, and not those of a wider group', async (t) => {
  const f = placed(t); await f.run();
  assert.deepEqual(f.found('2921044'), ['bavaria', 'berlin', 'germany', 'munich']);
  assert.deepEqual(f.found('2951839'), ['bavaria', 'munich']);
  assert.deepEqual(f.found('5'), ['bavaria', 'berlin', 'dach', 'germany', 'munich', 'zurich']);
  assert.deepEqual([f.found('2643743'), f.found('6058560')], [['london'], ['ontario']]);
  assert.deepEqual([f.shown('london'), f.shown('ontario')], [
    [{ id: '2643743', name: 'London', names: { fr: 'Londres', it: 'Londra', es: 'Londres' }, region: null, country: null, countryCode: 'GB', workplace: 'onsite' }],
    [{ id: '6058560', name: 'London', names: {}, region: null, country: null, countryCode: 'CA', workplace: 'onsite' }],
  ]);
});

test('an unknown place is stored with its name, shown, found by it and counted, and becomes a known one when the table has it', async (t) => {
  const f = placed(t), run = await f.run(), counted = () => f.feed.ingestStatus().lastSuccess.unknownPlaces;
  assert.deepEqual([run.status, run.unknownPlaces, counted()], ['succeeded', { count: 1, ids: ['1000000001'] }, 1]);
  assert.deepEqual([f.stored('newtown'), f.shown('newtown')], [
    [{ id: '1000000001', name: 'Newtown', workplace: 'onsite' }],
    [{ id: '1000000001', name: 'Newtown', names: {}, region: null, country: null, countryCode: null, workplace: 'onsite' }],
  ]);
  assert.deepEqual([f.found('sent:newtown'), f.found('1000000001')], [['newtown'], []]);
  // As a sweep stored it before the table had Berlin.
  f.store.db.prepare("UPDATE justup_jobs SET data_json=json_set(data_json,'$.locations',json(?)) WHERE id='berlin'").run(JSON.stringify([{ id: '2950159', name: 'Berlin', workplace: 'onsite' }]));
  f.advance(3_600_000); assert.equal((await f.run()).updated, 1); assert.deepEqual(f.stored('berlin'), [{ id: '2950159', workplace: 'onsite' }]);
  assert.ok(f.found('2921044').includes('berlin')); assert.deepEqual(f.found('sent:berlin'), ['berlin'], 'a search saved for the unknown place still finds it');
});

test('a run writes at most 20 unknown place IDs to its log', async (t) => {
  const f = placed(t, Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`job-${index}`, [1_000_000_001 + index % 25, 'Newtown']])));
  const { unknownPlaces } = await f.run();
  assert.deepEqual([unknownPlaces.count, unknownPlaces.ids.length, f.feed.ingestStatus().lastSuccess.unknownPlaces], [25, 20, 25]);
});

// A sweep that lists `count` postings, followed by one an hour later without the first `gone` of them.
async function afterClosing(t, count, gone) {
  const f = setup(t, { count }); await f.run(); f.advance(3_600_000);
  const ids = f.source.jobs.slice(0, gone).map((job) => job.id);
  f.source.close(...ids);
  const row = (id) => f.store.db.prepare('SELECT active,listed,closed_observed_at AS closedAt FROM justup_jobs WHERE id=?').get(id);
  const lookups = () => f.source.calls.search.filter(({ search }) => search.collection === 'job_posting' && search.filter_by.startsWith('id:='));
  const openCount = () => f.store.db.prepare('SELECT count(*) AS n FROM justup_jobs WHERE active=1 AND listed=1').get().n;
  // Rewrites the answer to a lookup of postings.
  const answer = (change) => { f.source.page = (search, result) => search.collection === 'job_posting' && !search.sort_by ? change(result, search) : result; };
  return { ...f, ids, row, lookups, openCount, answer };
}

test('a posting the lookup does not return is closed once, and reopens when a sweep returns it', async (t) => {
  const f = await afterClosing(t, 100, 1), [id] = f.ids, start = f.now(), document = sourceDocument(id, AT - DAY_MS);
  const summary = await f.run();
  assert.deepEqual([summary.closed, summary.withdrawn, summary.seen], [1, 0, 99]);
  assert.deepEqual([f.row(id).active, f.row(id).listed], [0, 0]);
  assert.ok(f.row(id).closedAt > start && f.row(id).closedAt <= f.now(), 'closed when the lookup observed it');
  f.advance(3_600_000);
  assert.equal((await f.run()).closed, 0); assert.equal(f.lookups().length, 1, 'a closed posting is not asked for again');
  f.source.jobs.push(document); f.advance(3_600_000);
  assert.equal((await f.run()).updated, 1);
  assert.deepEqual({ ...f.row(id) }, { active: 1, listed: 1, closedAt: null });
});

test('an empty lookup closes nothing, and one with only its control postings closes what it was asked for', async (t) => {
  const f = await afterClosing(t, 100, 1);
  f.answer((result) => ({ ...result, found: 0, hits: [] }));
  await assert.rejects(f.run(), { code: 'lookup_incomplete' });
  assert.deepEqual([f.openCount(), f.store.latestRun().error], [100, 'lookup_incomplete']);
  // Accepting a drop does not lift the check of a lookup.
  await assert.rejects(f.run({ acceptedDrop: 100 }), { code: 'lookup_incomplete' });
  assert.equal(f.openCount(), 100);
  f.answer((result) => result); f.advance(60_000);
  assert.equal((await f.run()).closed, 1);
  assert.equal(f.lookups().at(-1).search.filter_by.split(',').length, 1 + 3);
});

test('an empty sweep of a small window closes nothing, because its lookup has no control posting', async (t) => {
  const f = await afterClosing(t, 5, 5);
  await assert.rejects(f.run(), { code: 'lookup_incomplete' });
  assert.equal(f.openCount(), 5);
});

test('a truncated lookup closes nothing', async (t) => {
  for (const change of [(result) => ({ ...result, found: result.found + 20 }), (result) => ({ ...result, search_cutoff: true }),
    (result) => ({ ...result, found: undefined }), (result) => ({ ...result, hits: [...result.hits.slice(1), {}] })]) {
    const f = await afterClosing(t, 100, 5);
    f.answer(change);
    await assert.rejects(f.run(), { code: 'lookup_incomplete' });
    assert.equal(f.openCount(), 100);
  }
});

test('a partial lookup closes nothing: two of three controls must come back, and only what was asked for', async (t) => {
  const keep = (count) => (result) => ({ ...result, found: count, hits: result.hits.slice(0, count) });
  const f = await afterClosing(t, 100, 5);
  f.answer(keep(1)); await assert.rejects(f.run(), { code: 'lookup_incomplete' });
  f.answer((result) => ({ ...result, hits: [result.hits[0], result.hits[0], result.hits[1]] }));
  await assert.rejects(f.run(), { code: 'lookup_incomplete' }, 'a posting twice');
  f.answer((result) => ({ ...result, found: result.found + 1, hits: [...result.hits, { document: sourceDocument('stranger', AT) }] }));
  await assert.rejects(f.run(), { code: 'lookup_incomplete' }, 'a posting nobody asked for');
  assert.equal(f.openCount(), 100);
  // One control posting may have closed meanwhile.
  f.answer(keep(2)); f.advance(60_000);
  assert.equal((await f.run()).closed, 5);
  // With fewer than three postings in the sweep, all of them must come back.
  const small = await afterClosing(t, 4, 2);
  small.answer(keep(1)); await assert.rejects(small.run(), { code: 'lookup_incomplete' });
  assert.equal(small.openCount(), 4);
});

test('a failed lookup closes nothing', async (t) => {
  const results = (item) => new Response(JSON.stringify({ results: [item] }));
  for (const [response, code] of [[() => new Response('busy', { status: 503 }), 'source_unavailable'],
    [() => results({ code: 503, error: 'Not Ready or Lagging' }), 'source_unavailable'],
    [() => results({ code: 400, error: 'Bad filter' }), 'search_invalid'], [() => new Response('{"results":[{"fou'), 'source_invalid_json']]) {
    const f = await afterClosing(t, 100, 5);
    f.source.fail = (kind, call, search) => kind === 'search' && search.filter_by.startsWith('id:=') ? response() : null;
    await assert.rejects(f.run(), { code });
    assert.equal(f.openCount(), 100);
  }
});

test('a failed second lookup leaves the closures of the first uncommitted', async (t) => {
  const f = await afterClosing(t, 800, 150);
  f.answer((result, search) => search.filter_by.includes('`job-0149`') ? { ...result, found: 0, hits: [] } : result);
  await assert.rejects(f.run(), { code: 'lookup_incomplete' });
  assert.deepEqual([f.lookups().length, f.openCount()], [2, 800]);
});

test('ordinary closures all commit; a large drop is refused before any lookup until it is accepted', async (t) => {
  const under = await afterClosing(t, 100, 20);
  assert.equal((await under.run()).closed, 20); assert.equal(under.openCount(), 80);
  const over = await afterClosing(t, 100, 25);
  await assert.rejects(over.run(), { code: 'sweep_incomplete' });
  assert.deepEqual([over.lookups().length, over.openCount(), over.lines.at(-1).status], [0, 100, 'failed']);
  over.advance(60_000);
  assert.equal((await over.run({ acceptedDrop: 25 })).closed, 25);
});

test('a stored posting that comes back malformed counts once, in the sweep and in its lookup', async (t) => {
  const f = await afterClosing(t, 2000, 0);
  for (const job of f.source.jobs.slice(0, 30)) job.locales = 'en';
  const summary = await f.run();
  assert.equal(f.lookups().length, 1, 'they were asked for again');
  assert.deepEqual([summary.withdrawn, summary.failed, summary.fields, sweepOk(f.store.latestSweep())], [30, 30, { locales: { type: 30 } }, true]);
});

test('a lookup keeps open what came back without content or against the contract', async (t) => {
  const f = await afterClosing(t, 100, 0), [emptied, broken] = f.source.jobs;
  emptied.has_content = false; broken.tdm_reserved = false; broken.has_content = false; broken.locales = 'en';
  const summary = await f.run();
  assert.deepEqual([summary.closed, summary.withdrawn, summary.failed, summary.fields], [0, 2, 1, { locales: { type: 1 } }]);
  for (const { id } of [emptied, broken]) assert.deepEqual({ ...f.row(id) }, { active: 1, listed: 0, closedAt: null });
  f.advance(60_000); await f.run(); assert.equal(f.lookups().length, 2, 'asked for again');
});

test('a page whose connection breaks, or that is cut short, is read again', async (t) => {
  const f = setup(t, { count: 3 });
  const broken = () => new Response(new ReadableStream({ start(controller) { controller.enqueue(Buffer.from('{"results":')); controller.error(new Error('reset')); } }));
  f.source.fail = (kind, call) => kind !== 'search' ? null : call === 1 ? broken() : call === 2 ? new Response('{"results":[{"found"') : null;
  const summary = await f.run();
  assert.deepEqual([summary.seen, summary.hosts.search.retries], [3, 2]);
  f.advance(60_000); f.source.fail = (kind) => kind === 'search' ? broken() : null;
  await assert.rejects(f.run(), { code: 'source_unreachable' });
});

// A run whose search answers take `ms(call)` each, with the times at which the requests were sent.
async function timedRun(t, { count, ms }) {
  const store = openStore(); t.after(() => store.close());
  const source = createFakeSource({ jobs: Array.from({ length: count }, (_, index) => sourceDocument(`job-${index}`, AT - DAY_MS - index * 1000)) });
  let at = AT, open = 0;
  const sent = [], fetch = async (url, init) => {
    if (new URL(url).pathname !== '/multi_search') return source.fetch(url, init);
    assert.equal(++open, 1, 'one request at a time');
    sent.push(at - AT); at += ms(sent.length);
    await new Promise((resolve) => setImmediate(resolve));
    try { return await source.fetch(url, init); } finally { open--; }
  };
  const client = createSourceClient({ ...FAKE_SOURCE, fetch, now: () => at, sleep: async (wait) => { at += wait; } });
  const summary = await runIngest({ store, client, now: () => at });
  return { store, source, summary, sent };
}

test('pages are read one after another, and the run records how long the source took to answer', async (t) => {
  const { store, source, summary, sent } = await timedRun(t, { count: PAGE_SIZE * 4, ms: (call) => 1000 + call * 100 });
  assert.deepEqual(source.calls.search.filter(({ search }) => search.sort_by).map(({ search }) => search.page), [1, 2, 3, 4]);
  // Four pages and the company lookup, each sent when the one before it was answered.
  assert.deepEqual(sent, [0, 1100, 2300, 3600, 5000]);
  assert.deepEqual(summary.answerMs, { median: 1300, max: 1500 });
  assert.deepEqual([store.latestSweep().answer_ms_median, store.latestSweep().answer_ms_max], [1300, 1500]);
});

test('an answer slower than 2.5 seconds is followed by a pause of its own length, until answers are quick again', async (t) => {
  assert.equal(SLOW_ANSWER_MS, 2500);
  const { sent } = await timedRun(t, { count: PAGE_SIZE * 4, ms: (call) => [1200, 2500, 2600, 4000, 1200][call - 1] });
  assert.deepEqual(sent, [0, 1200, 3700, 3700 + 2 * 2600, 3700 + 2 * 2600 + 2 * 4000]);
});

test('a failed attempt over 2.5 seconds is followed by a pause of its own length, a quick one by the usual second', async () => {
  for (const [failsAfter, pause] of [[20_000, 20_000], [4000, 4000], [100, 1000]]) {
    let at = 0; const sent = [], source = createFakeSource({ jobs: [sourceDocument('job-0000', AT)] });
    const fetch = async (url, init) => {
      if (new URL(url).pathname !== '/multi_search') return source.fetch(url, init);
      sent.push(at);
      if (sent.length > 1) return source.fetch(url, init);
      at += failsAfter;
      if (failsAfter === 4000) return new Response('busy', { status: 503 });
      throw new DOMException('timeout', 'TimeoutError');
    };
    await createSourceClient({ ...FAKE_SOURCE, fetch, now: () => at, sleep: async (ms) => { at += ms; } }).query(QUERY);
    assert.deepEqual(sent, [0, failsAfter + pause]);
  }
});

test('a source that refuses with a 403 or a 429 is not asked again in that run', async (t) => {
  for (const [host, status, code] of [['search', 403, 'source_refused'], ['search', 429, 'source_rate_limited'], ['key', 403, 'source_refused'], ['key', 429, 'source_rate_limited']]) {
    const f = setup(t, { count: PAGE_SIZE + 3 });
    f.source.fail = (kind, call) => kind === host && call === (host === 'search' ? 2 : 1) ? new Response('', { status, headers: { 'Retry-After': '1' } }) : null;
    await assert.rejects(f.run(), { code });
    assert.deepEqual([f.source.calls.key, f.source.calls.search.length], host === 'search' ? [1, 2] : [1, 0]);
    assert.equal(f.store.latestRun().error, code);
  }
});

test('a key is renewed 30 seconds before it expires', async () => {
  const source = createFakeSource({ jobs: [sourceDocument('job-0000', AT)], key: { expiresAt: AT + 90_000 } });
  let at = AT;
  const client = createSourceClient({ ...FAKE_SOURCE, fetch: source.fetch, now: () => at, sleep: async () => {} });
  await client.query(QUERY); at = AT + 59_999; await client.query(QUERY); assert.equal(source.calls.key, 1);
  at = AT + 60_000; await client.query(QUERY); assert.equal(source.calls.key, 2);
});

test('hosts are configuration with HTTPS defaults', () => {
  assert.deepEqual(ingestConfigFromEnv({ JUSTUP_DB_PATH: '/state/db.sqlite' }), { dbPath: '/state/db.sqlite', sharedState: false,
    ...DEFAULT_SOURCE, searchRequestsPerMinute: 120, deadlineMs: 55 * 60_000 });
  assert.equal(ingestConfigFromEnv({ JUSTUP_INGEST_SEARCH_REQUESTS_PER_MINUTE: '30' }).searchRequestsPerMinute, 30);
  assert.equal(ingestConfigFromEnv({ JUSTUP_INGEST_SEARCH_ORIGIN: 'https://search.example/' }).searchOrigin, 'https://search.example');
  for (const [name, value] of [['INGEST_SEARCH_ORIGIN', 'http://search.example'],
    ['INGEST_KEY_URL', 'https://user:pass@key.example/'],
    ['INGEST_SEARCH_REQUESTS_PER_MINUTE', '0'], ['INGEST_DEADLINE_MS', String(5 * 60_000)]]) {
    assert.throws(() => ingestConfigFromEnv({ [`JUSTUP_${name}`]: value }), /Invalid runtime configuration/);
  }
});

test('the command exits non-zero and records the failure when the source cannot be reached', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'justup-ingest-')); t.after(() => rmSync(directory, { recursive: true, force: true }));
  const dbPath = databaseFile(join(directory, 'state.sqlite'));
  // A closed loopback port: the connection is refused locally, nothing leaves the machine.
  const env = { PATH: process.env.PATH, JUSTUP_DB_PATH: dbPath, JUSTUP_INGEST_KEY_URL: 'https://127.0.0.1:9/key',
    JUSTUP_INGEST_SEARCH_ORIGIN: 'https://127.0.0.1:9' };
  // The command of the unit that `justup-deploy accept-drop` starts, with its instance as the number.
  const [, unit] = /^ExecStart=.* \/srv\/justup_preview\/current\/runtime\/bin\/node (.+) --accept-drop %i$/mu.exec(readFileSync(new URL('../deploy/ingest/justup-ingest-accept-drop@.service', import.meta.url), 'utf8'));
  const start = (...args) => spawnSync(process.execPath, [...unit.split(' '), ...args], { env, cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', timeout: 30_000 });
  for (const args of [['--accept'], ['--accept-drop'], ['--accept-drop', ''], ['--accept-drop', '0'], ['--accept-drop', '-1'], ['--accept-drop', '1e3'], ['--accept-drop', '1234567890'], ['--accept-drop', '5', '6']]) {
    assert.match(start(...args).stderr, /Usage: node server\/ingest\.mjs \[--accept-drop <postings>\]/, args.join(' '));
  }
  const result = start('--accept-drop', '425');
  assert.equal(result.status, 1);
  const line = JSON.parse(result.stdout.trim().split('\n').at(-1));
  assert.equal(line.status, 'failed'); assert.equal(line.error, 'source_unreachable');
  const store = openStore(dbPath); t.after(() => store.close());
  assert.equal(store.latestRun().error, 'source_unreachable');
});
