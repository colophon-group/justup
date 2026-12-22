// Scheduled ingest contracts against a fake source. No test reaches a real host.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStore, DAY_MS, MAX_SWEEP_JOBS } from './store.mjs';
import { createFeed } from './feed.mjs';
import { runIngest, createSourceClient, htmlText, normalizeDocument, ingestConfigFromEnv, IngestFailure, SOURCE_FIELDS, PAGE_SIZE, DEFAULT_SOURCE, COMMIT_MARGIN_MS } from './ingest.mjs';
import { advertisedLimit, retryAfterMs } from './source-rate.mjs';
import { createFakeSource, sourceDocument, FAKE_SOURCE } from './fixtures/job-source.mjs';

const AT = Date.parse('2026-11-01T12:00:00.000Z'), iso = (ms) => new Date(ms).toISOString();
const describedBody = (id) => `<html><head><title>x</title></head><body><h1>${id}</h1><p>${'A documented role with ordinary duties. '.repeat(8)}</p></body></html>`;
function setup(t, { count = 3, ...options } = {}) {
  const store = openStore(); t.after(() => store.close());
  let at = AT;
  const jobs = Array.from({ length: count }, (_, index) => sourceDocument(`job-${String(index).padStart(4, '0')}`, AT - DAY_MS - index * 60_000, { last_seen_at: AT / 1000 - 600 }));
  const source = createFakeSource({ jobs, bodies: Object.fromEntries(jobs.map((job) => [job.id, describedBody(job.id)])), ...options });
  // Sleeping advances the test clock, as a real pause would.
  const client = createSourceClient({ ...FAKE_SOURCE, fetch: source.fetch, sleep: async (ms) => { at += ms; }, now: () => at, timeoutMs: 1000 });
  const lines = [];
  const run = (extra = {}) => runIngest({ store, client, now: () => at, log: (line) => lines.push(line), ...extra });
  const feed = createFeed({ db: store.db, now: () => at, cursorSecret: 'x'.repeat(32) });
  const viewer = { account: { id: 'account' }, access: { fullAccess: true } };
  return { store, source, client, run, lines, feed, visible: () => feed.searchResults({}, { scope: {}, viewer, limit: 50 }).items.map((job) => job.id),
    advance: (ms) => { at += ms; }, now: () => at };
}

test('a full sweep pages the whole window, describes every new job and commits one run', async (t) => {
  const f = setup(t, { count: PAGE_SIZE * 2 + 7 });
  const summary = await f.run();
  assert.deepEqual({ ...summary, durationMs: undefined, hosts: undefined }, { event: 'ingest', status: 'succeeded', found: 507, seen: 507, new: 507,
    updated: 0, closed: 0, withdrawn: 0, failed: 0, deferred: 0, rebuilt: false, compacted: true, durationMs: undefined, hosts: undefined });
  assert.deepEqual(f.lines, [summary]);
  // Request counts per host are in the log line; with a frozen clock every paced start is a recorded pause.
  // Three sweep pages and one company lookup, 500 ms apart at 120/min.
  assert.deepEqual(summary.hosts.search, { requests: 4, rateLimited: 0, retries: 0, pausedMs: 3 * 500, advertised: null });
  assert.equal(summary.hosts.asset.pausedMs, 506 * 125, '480/min spaces 507 descriptions 125 ms apart');
  assert.deepEqual([summary.hosts.key.requests, summary.hosts.asset.requests], [1, 507]);
  const sweeps = f.source.calls.search.filter(({ search }) => search.sort_by);
  assert.deepEqual(sweeps.map(({ search }) => search.page), [1, 2, 3]);
  const [{ search }] = sweeps;
  assert.deepEqual(search.include_fields.split(','), SOURCE_FIELDS);
  assert.equal(search.filter_by, `is_active:=true && has_content:=true && tdm_reserved:!=true && first_seen_at:>=${(AT - 14 * DAY_MS) / 1000} && first_seen_at:<=${AT / 1000}`);
  assert.equal(search.per_page, PAGE_SIZE); assert.equal(search.collection, 'job_posting');
  assert.equal(f.source.calls.key, 1);
  assert.equal(f.source.calls.body.length, 507);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM justup_jobs WHERE body_text IS NOT NULL').get().n, 507);
  const stored = JSON.parse(f.store.db.prepare("SELECT data_json FROM justup_jobs WHERE id='job-0000'").get().data_json);
  assert.equal(stored.evidence.aiEligible, true); assert.equal(stored.evidence.bodyUrl, 'https://assets.source.test/job/job-0000/en/latest.html');
  assert.deepEqual(stored.locations, [{ id: '2657896', name: 'Zurich', workplace: 'onsite', geoType: 'city' }]);
  assert.equal(f.store.latestSweep().found, 507);
  assert.equal(f.feed.coverage().stale, false);
  assert.equal(f.visible().length, 50);
});

test('a later sweep updates, closes and withdraws postings and describes only new ones', async (t) => {
  const f = setup(t, { count: 6 });
  await f.run();
  f.advance(3_600_000);
  const [changed, closed, reserved, deleted, missedByPaging] = f.source.jobs;
  changed.title = 'Principal Engineer';
  closed.is_active = false;
  reserved.tdm_reserved = true;
  f.source.jobs.splice(f.source.jobs.indexOf(deleted), 1);
  const fresh = sourceDocument('job-new', AT + 1_800_000); f.source.jobs.push(fresh); f.source.bodies['job-new'] = describedBody('job-new');
  // The sweep skips one open posting (a page shifted); the lookup by ID still sees it listed.
  f.source.fail = (kind, call, search) => {
    if (kind !== 'search' || !search.sort_by) return null;
    const json = { results: [{ found: 4, page: 1, hits: f.source.jobs.filter((job) => job.is_active && !job.tdm_reserved && job !== missedByPaging)
      .map((document) => ({ document })) }] };
    return new Response(JSON.stringify(json));
  };
  const bodiesBefore = f.source.calls.body.length, runStart = f.now();
  const summary = await f.run();
  assert.deepEqual({ ...summary, durationMs: undefined, hosts: undefined }, { event: 'ingest', status: 'succeeded', found: 4, seen: 4, new: 1,
    updated: 1, closed: 2, withdrawn: 1, failed: 0, deferred: 0, rebuilt: false, compacted: false, durationMs: undefined, hosts: undefined });
  assert.deepEqual(f.source.calls.body.slice(bodiesBefore), ['job-new']);
  const lookups = f.source.calls.search.filter(({ search }) => search.collection === 'job_posting' && search.filter_by.startsWith('id:='));
  assert.equal(lookups.length, 1);
  assert.deepEqual(lookups[0].search.filter_by, 'id:=[`job-0001`,`job-0002`,`job-0003`,`job-0004`]');
  const row = (id) => f.store.db.prepare('SELECT active,reserved,closed_observed_at,body_text FROM justup_jobs WHERE id=?').get(id);
  assert.equal(row(closed.id).active, 0);
  assert.ok(row(closed.id).closed_observed_at > runStart && row(closed.id).closed_observed_at < f.now(), 'closed when the lookup observed it');
  assert.equal(row(reserved.id).reserved, 1); assert.equal(row(reserved.id).closed_observed_at, null);
  assert.equal(row(deleted.id).active, 1, 'absence is not a closure');
  assert.ok(row(changed.id).body_text.includes('documented role'), 'an update keeps the stored description');
  assert.deepEqual(f.visible(), ['job-new', 'job-0000', 'job-0004', 'job-0005']);
  assert.deepEqual(f.feed.searchResults({}, { scope: {} }).items.map((job) => job.id), [], 'guests see nothing younger than 48 hours');
  const all = f.store.db.prepare("SELECT data_json FROM justup_jobs WHERE id='job-0000'").get();
  assert.equal(JSON.parse(all.data_json).title, 'Principal Engineer');
});

test('a sweep of an unchanged window writes its run and nothing else, and a changed one writes the changes', async (t) => {
  const f = setup(t, { count: PAGE_SIZE + 50 });
  Object.assign(f.source.jobs[7], { title: 'Ingénieur « données » \u{1F680} \\ "A/B"', salary_min: 1e21, salary_max: 0.1, location_names: ['Zürich'] });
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
  f.source.jobs[3].title = 'Renamed'; f.source.jobs[4].is_active = false; f.source.jobs.splice(5, 1);
  const changed = await f.run();
  assert.deepEqual([changed.new, changed.updated, changed.closed], [0, 1, 1]);
  // The closure is withdrawn, then closed; the vanished posting is withdrawn.
  assert.deepEqual(written(), ['job-0003', 'job-0004', 'job-0004', 'job-0005']);
});

test('a failure mid-sweep commits nothing, records the failure class and logs it', async (t) => {
  const f = setup(t, { count: PAGE_SIZE + 3 });
  await f.run();
  const before = f.store.db.prepare('SELECT * FROM justup_jobs ORDER BY id').all();
  f.advance(3_600_000);
  f.source.jobs[0].title = 'Changed while failing';
  f.source.fail = (kind, call, search) => kind === 'search' && search.page === 2 ? new Response('busy', { status: 503 }) : null;
  await assert.rejects(f.run(), (error) => error instanceof IngestFailure && error.code === 'source_unavailable');
  assert.deepEqual(f.store.db.prepare('SELECT * FROM justup_jobs ORDER BY id').all(), before);
  assert.deepEqual({ ...f.lines.at(-1), durationMs: undefined, hosts: undefined }, { event: 'ingest', status: 'failed', error: 'source_unavailable', found: PAGE_SIZE + 3, durationMs: undefined, hosts: undefined });
  assert.equal(f.lines.at(-1).hosts.search.retries, 2);
  assert.equal(f.store.latestRun().status, 'failed'); assert.equal(f.store.latestRun().error, 'source_unavailable');
  assert.equal(f.store.latestSweep().started_at, AT);
  assert.equal(f.source.calls.search.filter(({ search }) => search.page === 2).length, 1 + 3, 'three bounded attempts this run');
});

test('a failure inside the SQLite transaction rolls the whole run back', async (t) => {
  const f = setup(t, { count: 4 });
  const prepare = f.store.db.prepare.bind(f.store.db);
  t.mock.method(f.store.db, 'prepare', (sql) => {
    if (sql.includes("VALUES (?,'succeeded'")) throw Object.assign(new Error('disk full'), { code: 'ERR_SQLITE_ERROR' });
    return prepare(sql);
  });
  await assert.rejects(f.run(), { code: 'internal_error' });
  t.mock.restoreAll();
  for (const table of ['justup_jobs', 'justup_companies']) assert.equal(f.store.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0);
  assert.equal(f.store.latestRun().error, 'internal_error');
  assert.equal(f.feed.coverage().stale, true);
});

test('a failed title index merge is logged and leaves the run and its postings in place', async (t) => {
  const f = setup(t, { count: 4 });
  t.mock.method(f.store, 'compactSearch', () => { throw Object.assign(new Error('disk full'), { code: 'ERR_SQLITE_ERROR' }); });
  const summary = await f.run();
  assert.equal(summary.status, 'succeeded'); assert.equal(summary.new, 4); assert.equal(summary.compacted, 'failed'); assert.deepEqual(f.lines, [summary]);
  assert.equal(f.store.latestRun().status, 'succeeded'); assert.equal(f.feed.coverage().stale, false); assert.equal(f.visible().length, 4);
});

test('a run that finds rows of other search rules writes them anew and leaves descriptions to the next run', async (t) => {
  const f = setup(t, { count: 4 }); await f.run(); f.advance(3_600_000);
  f.store.db.exec("UPDATE justup_job_feed SET title_fold='other'; UPDATE justup_search_rules SET version='0'");
  f.store.db.exec("UPDATE justup_jobs SET data_json=json_remove(data_json,'$.evidence.bodyFetchedAt') WHERE id='job-0001'");
  const summary = await f.run();
  assert.deepEqual([summary.status, summary.rebuilt, summary.compacted, summary.deferred], ['succeeded', true, true, 1]);
  assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM justup_job_feed WHERE title_fold<>'other'").get().n, 4); assert.equal(f.visible().length, 4);
  f.advance(3_600_000); const next = await f.run();
  assert.deepEqual([next.rebuilt, next.compacted, next.deferred], [false, false, 0]);
});

test('rate limits and timeouts retry within a bound; a renewed key replaces a rejected one', async (t) => {
  const f = setup(t, { count: 2 });
  f.source.fail = (kind, call) => kind === 'search' && call === 1 ? new Response('slow down', { status: 429, headers: { 'Retry-After': '2' } })
    : kind === 'search' && call === 2 ? new Response('expired', { status: 401 })
      : kind === 'body' && call === 1 ? new Promise(() => {}) : null;
  // The first description request hangs; the request timeout aborts it and the retry succeeds.
  const fetch = (url, init) => Promise.race([f.source.fetch(url, init),
    new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)))]);
  const client = createSourceClient({ ...FAKE_SOURCE, fetch, sleep: async () => {}, now: f.now, timeoutMs: 50, retryDelayMs: 10 });
  const summary = await runIngest({ store: f.store, client, now: f.now });
  assert.equal(summary.status, 'succeeded'); assert.equal(summary.failed, 0);
  assert.deepEqual([summary.hosts.search.rateLimited, summary.hosts.search.retries, summary.hosts.asset.retries], [1, 1, 1]);
  assert.ok(summary.hosts.search.pausedMs >= 2000, 'the search host waited for Retry-After');
  assert.equal(f.source.calls.key, 2);
  assert.notEqual(f.source.calls.search[1].key, f.source.calls.search[2].key);
});

// A clock that only moves when the client sleeps, so request times are exact.
function pacedClient(source, options = {}) {
  let clock = AT;
  const times = { search: [], body: [] };
  const fetch = (url, init) => {
    if (new URL(url).pathname === '/multi_search') times.search.push(clock - AT); else if (new URL(url).pathname.startsWith('/job/')) times.body.push(clock - AT);
    return source.fetch(url, init);
  };
  const client = createSourceClient({ ...FAKE_SOURCE, fetch, now: () => clock, sleep: async (ms) => { clock += ms; }, ...options });
  return { client, times };
}
const QUERY = { collection: 'job_posting', q: '*', query_by: 'title', include_fields: 'id', filter_by: 'id:=[`job-0000`]', per_page: 1 };

test('a 429 waits for Retry-After, then halves the request rate for the rest of the run', async () => {
  const source = createFakeSource({ jobs: [sourceDocument('job-0000', AT)] });
  source.fail = (kind, call) => kind === 'search' && call === 1 ? new Response('slow down', { status: 429, headers: { 'Retry-After': '3' } }) : null;
  const { client, times } = pacedClient(source, { searchRequestsPerMinute: 120 });
  for (let index = 0; index < 3; index++) await client.query(QUERY);
  // 120/min is one start per 500 ms; after the 429 it is one per 1000 ms.
  assert.deepEqual(times.search, [0, 3000, 4000, 5000]);
  assert.deepEqual({ ...client.stats().search, pausedMs: undefined }, { requests: 4, rateLimited: 1, retries: 1, pausedMs: undefined, advertised: null });
});

test('a 429 without Retry-After backs off exponentially within a bound and then fails the run', async () => {
  const source = createFakeSource({ jobs: [] });
  source.fail = (kind) => kind === 'search' ? new Response('slow down', { status: 429 }) : null;
  const { client, times } = pacedClient(source, { retryDelayMs: 1000, rateLimitAttempts: 6 });
  await assert.rejects(client.query(QUERY), { code: 'source_rate_limited' });
  assert.deepEqual(times.search, [0, 1000, 3000, 7000, 15000, 31000]);
  // An HTTP-date Retry-After is honoured; one beyond a minute fails at once instead of hammering.
  const dated = createFakeSource({ jobs: [] });
  dated.fail = (kind, call) => kind === 'search' && call === 1 ? new Response('', { status: 429, headers: { 'Retry-After': new Date(AT + 5000).toUTCString() } }) : null;
  const second = pacedClient(dated);
  await second.client.query(QUERY);
  assert.deepEqual(second.times.search, [0, 5000]);
  const long = createFakeSource({ jobs: [] });
  long.fail = (kind) => kind === 'search' ? new Response('', { status: 429, headers: { 'Retry-After': '120' } }) : null;
  const third = pacedClient(long);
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

test('a description budget defers the rest to the next run and failed descriptions are retried', async (t) => {
  const f = setup(t, { count: 5 });
  delete f.source.bodies['job-0004'];
  const first = await f.run({ bodyBudgetBytes: 1, bodyConcurrency: 1 });
  assert.equal(first.deferred, 4); assert.equal(first.new, 5);
  assert.equal(f.source.calls.body.length, 1);
  f.advance(60_000);
  const second = await f.run({ bodyConcurrency: 1 });
  assert.equal(second.deferred, 0); assert.equal(second.failed, 1);
  assert.deepEqual(f.source.calls.body.slice(1), ['job-0001', 'job-0002', 'job-0003', 'job-0004']);
  assert.equal(JSON.parse(f.store.db.prepare("SELECT data_json FROM justup_jobs WHERE id='job-0004'").get().data_json).evidence.bodyError, 'body_missing');
  // A missing description (404) is not refetched for a day.
  f.advance(60_000); f.source.bodies['job-0004'] = describedBody('job-0004');
  assert.equal((await f.run()).failed, 0);
  assert.equal(f.source.calls.body.length, 5);
  f.advance(DAY_MS);
  const third = await f.run();
  assert.equal(third.failed, 0);
  assert.deepEqual(f.source.calls.body.slice(5), ['job-0004']);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM justup_jobs WHERE body_text IS NULL').get().n, 0);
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
  await f.run({ maxBodyRequests: 1 });
  const listed = () => f.store.db.prepare('SELECT count(*) AS n FROM justup_jobs WHERE listed=1').get().n;
  const lookups = () => f.source.calls.search.filter(({ search }) => search.filter_by.startsWith('id:=')).length;
  const all = [...f.source.jobs], answer = (jobs) => { f.source.jobs.splice(0, Infinity, ...jobs); };
  const refused = async (counts) => {
    const before = lookups(), good = f.store.latestSweep(); f.advance(60_000);
    await assert.rejects(f.run(), { code: 'sweep_incomplete' });
    assert.deepEqual([listed(), lookups(), f.store.latestRun().error], [300, before, 'sweep_incomplete']);
    assert.deepEqual(f.lines.at(-1).refused, { stored: 300, malformed: 0, redated: 0, ...counts });
    // The last good set stays visible, and its age is what health reports.
    assert.equal(f.visible().length, 50); assert.deepEqual(f.store.latestSweep(), good);
    assert.deepEqual([f.feed.ingestStatus().lastRun.error, f.feed.ingestStatus().lastSuccess.finishedAt], ['sweep_incomplete', iso(good.finished_at)]);
  };
  // The index answers with ten postings, with none, and with every company name missing.
  answer(all.slice(0, 10)); await refused({ received: 10, missing: 290 });
  answer([]); await refused({ received: 0, missing: 300 });
  answer(all.map(({ company_name, ...job }) => job)); await refused({ received: 300, malformed: 300, missing: 300 });
  // The next normal answer is accepted without an operator.
  answer(all); f.advance(60_000);
  assert.equal((await f.run({ maxBodyRequests: 1 })).seen, 300); assert.equal(f.store.latestRun().status, 'succeeded');
  // Every discovery time moves by a second: the postings are returned, but each would be withheld.
  answer(all.map((job) => ({ ...job, first_seen_at: job.first_seen_at - 1 }))); await refused({ received: 300, missing: 0, redated: 300 });
  // Missing and redated postings count together.
  answer(all.slice(0, 260).map((job, index) => index < 21 ? { ...job, first_seen_at: job.first_seen_at - 1 } : job));
  await refused({ received: 260, missing: 40, redated: 21 });
  // A fifth may go missing in one run; the bound counts from more than that.
  answer(all.slice(0, 239)); await refused({ received: 239, missing: 61 });
  answer(all.slice(0, 240)); f.advance(60_000);
  assert.equal((await f.run({ maxBodyRequests: 1 })).withdrawn, 60); assert.equal(listed(), 240);
  // An operator accepts a genuine drop for one run; the next run is guarded again.
  answer(all.slice(0, 50)); f.advance(60_000);
  assert.equal((await f.run({ maxBodyRequests: 1, acceptDrop: true })).seen, 50); assert.equal(listed(), 50);
  answer(all.slice(0, 10)); f.advance(60_000);
  await assert.rejects(f.run(), { code: 'sweep_incomplete' }); assert.equal(listed(), 50);
});

test('malformed postings are counted as failed, and a large share of them fails even an empty store', async (t) => {
  const f = setup(t, { count: 100 });
  for (const job of f.source.jobs.slice(0, 20)) delete job.company_name;
  const summary = await f.run({ maxBodyRequests: 1 });
  assert.deepEqual([summary.found, summary.seen, summary.failed], [100, 80, 20]);
  const g = setup(t, { count: 100 });
  for (const job of g.source.jobs.slice(0, 25)) delete job.company_name;
  await assert.rejects(g.run({ acceptDrop: true }), { code: 'sweep_incomplete' });
  assert.equal(g.store.db.prepare('SELECT count(*) AS n FROM justup_jobs').get().n, 0);
});

test('the run deadline fails a sweep that cannot finish and records it, so health shows the failure', async (t) => {
  const f = setup(t, { count: PAGE_SIZE + 3 });
  await f.run();
  f.advance(3_600_000);
  // Page 2 is rate limited for longer than the time left before the cutoff.
  f.source.fail = (kind, call, search) => kind === 'search' && search.page === 2 ? new Response('', { status: 429, headers: { 'Retry-After': '30' } }) : null;
  await assert.rejects(f.run({ deadlineMs: COMMIT_MARGIN_MS + 10_000 }), { code: 'timeout' });
  assert.deepEqual([f.store.latestRun().status, f.store.latestRun().error], ['failed', 'timeout']);
  const status = f.feed.ingestStatus();
  assert.equal(status.lastRun.status, 'failed'); assert.notEqual(status.lastSuccess, null);
});

test('at the cutoff the remaining descriptions are deferred and the sweep still commits', async (t) => {
  const f = setup(t, { count: 10 });
  // The company lookup starts 500 ms after the sweep page; 480/min then spaces
  // descriptions 125 ms apart, and the cutoff 1 s in leaves room for four.
  const summary = await f.run({ deadlineMs: COMMIT_MARGIN_MS + 1000, bodyConcurrency: 1 });
  assert.deepEqual([summary.status, summary.seen, summary.deferred, f.source.calls.body.length], ['succeeded', 10, 6, 4]);
});

test('descriptions stop after a run of consecutive failures', async (t) => {
  const f = setup(t, { count: 30 });
  f.source.bodies = {};
  const summary = await f.run({ bodyConcurrency: 1 });
  assert.deepEqual([summary.status, f.source.calls.body.length, summary.failed, summary.deferred], ['succeeded', 20, 20, 10]);
});

test('every posting the source provides is admitted, whatever its host or company', async (t) => {
  const f = setup(t, { count: 4 });
  const [, board, agency, unindexed] = f.source.jobs;
  board.source_url = 'https://www.linkedin.com/jobs/view/1';
  Object.assign(agency, { company_id: 'company-2', company_name: 'Hays', company_slug: 'hays' });
  unindexed.company_id = 'company-3';
  f.source.companies = [{ id: 'company-1', slug: 'example' }, { id: 'company-2', slug: 'hays' }];
  const summary = await f.run();
  assert.deepEqual([summary.found, summary.seen, summary.new, summary.failed], [4, 4, 4, 0]);
  assert.deepEqual(f.source.calls.body.toSorted(), ['job-0000', 'job-0001', 'job-0002', 'job-0003']);
  assert.deepEqual(f.visible(), ['job-0000', 'job-0001', 'job-0002', 'job-0003']);
  assert.equal(f.feed.coverage().state, undefined, 'the sweep shows everything the source found');
});

test('an ambiguous company row records no website; a failed company lookup fails the run', async (t) => {
  const f = setup(t, { count: 2 });
  f.source.jobs[1].company_id = 'company-2';
  f.source.companies = [{ id: 'company-1', website: 'https://employer.example/' }, { id: 'company-2', website: 'https://second.example/' }];
  // The index answers with company-2 twice and without company-1.
  f.source.page = (search, result) => (search.collection === 'company' ? { ...result, hits: [result.hits[1], result.hits[1]] } : result);
  const summary = await f.run();
  assert.equal(summary.seen, 2);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM justup_company_aliases').get().n, 0);
  f.source.page = (search, result) => result;
  f.source.fail = (kind, call, search) => (kind === 'search' && search?.collection === 'company' ? new Response('{}', { status: 400 }) : null);
  f.advance(60_000);
  await assert.rejects(f.run(), { code: 'search_unavailable' });
  assert.equal(f.store.db.prepare("SELECT error FROM justup_ingest_runs ORDER BY rowid DESC LIMIT 1").get().error, 'search_unavailable');
});

test('a window larger than the sweep cap fails the run and still records the source count', async (t) => {
  const f = setup(t, { count: 3 });
  f.source.page = (search, result) => search.sort_by ? { ...result, found: MAX_SWEEP_JOBS + 1 } : result;
  await assert.rejects(f.run(), { code: 'sweep_too_large' });
  assert.deepEqual({ ...f.lines.at(-1), durationMs: undefined, hosts: undefined },
    { event: 'ingest', status: 'failed', error: 'sweep_too_large', found: MAX_SWEEP_JOBS + 1, durationMs: undefined, hosts: undefined });
  assert.deepEqual([f.store.latestRun().status, f.store.latestRun().found], ['failed', MAX_SWEEP_JOBS + 1]);
  assert.equal(f.feed.ingestStatus().lastRun.found, MAX_SWEEP_JOBS + 1);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM justup_jobs').get().n, 0);
});

test('a run makes at most the configured number of description requests', async (t) => {
  const f = setup(t, { count: 5 });
  const summary = await f.run({ maxBodyRequests: 2 });
  assert.deepEqual([summary.new, summary.deferred, f.source.calls.body.length, summary.hosts.asset.requests], [5, 3, 2, 2]);
});

test('every swept company is looked up each run, and a website is recorded only for a company without a host', async (t) => {
  const f = setup(t, { count: 2 });
  Object.assign(f.source.jobs[1], { company_id: 'company-2', company_slug: 'second' });
  f.source.companies = [{ id: 'company-1', website: 'https://employer.example/' }, { id: 'company-2', website: 'https://second.example/' }];
  await f.run();
  const companySearches = () => f.source.calls.search.filter(({ search }) => search.collection === 'company');
  assert.deepEqual(companySearches().map(({ search }) => [search.include_fields, search.filter_by]), [['id,website', 'id:=[`company-1`,`company-2`]']]);
  const domain = (id) => f.store.db.prepare('SELECT official_domain FROM justup_company_aliases WHERE source_company_id=?').get(id)?.official_domain;
  assert.deepEqual([domain('company-1'), domain('company-2')], ['employer.example', 'second.example']);
  f.source.companies[0].website = 'https://moved.example/';
  f.advance(60_000); await f.run();
  assert.equal(companySearches().length, 2);
  assert.equal(domain('company-1'), 'employer.example');
});

test('documents outside the allowlist, window or eligibility are dropped and text is cleaned', () => {
  const window = [AT - 14 * DAY_MS, AT];
  const document = sourceDocument('ok', AT - DAY_MS, { title: ' Engineer\u0007 ', secret_board_password: 'never', experience_max_years: 99,
    location_direct_ids: ['0', '+12', 'opaque'], location_types: ['remote', 'mars', 'hybrid'], location_names: ['A', 'B', 'C'], location_geo_types: [] });
  const job = normalizeDocument(document, iso(AT), ...window);
  assert.equal(job.title, 'Engineer'); assert.ok(!JSON.stringify(job).includes('secret_board_password'));
  assert.deepEqual(job.experience, { min: null, max: null, openEnded: true });
  assert.deepEqual(job.locations.map((l) => [l.id, l.workplace]), [[null, 'remote'], ['12', 'unknown'], ['opaque', 'hybrid']]);
  for (const patch of [{ is_active: false }, { tdm_reserved: true }, { tdm_reserved: undefined }, { has_content: false }, { id: 'a b' },
    { first_seen_at: (AT - 15 * DAY_MS) / 1000 }, { first_seen_at: (AT + 1000) / 1000 }, { source_url: 'javascript:alert(1)' }, { title: ' ' }]) {
    assert.equal(normalizeDocument({ ...document, ...patch }, iso(AT), ...window), null, JSON.stringify(patch));
  }
});

test('posting-language tags pass to the store as strings, and the asset keeps the source locale', (t) => {
  const window = [AT - 14 * DAY_MS, AT];
  const tags = locales => normalizeDocument(sourceDocument('ok', AT - DAY_MS, { locales }), iso(AT), ...window).locales;
  assert.deepEqual(tags(['de_CH', 42, null, 'x'.repeat(201), 'iw']), ['de_CH', 'iw']);
  assert.equal(tags(Array.from({ length: 30 }, (_, i) => `en-r${i}`)).length, 20);
  // Values the store would reject are dropped here, so the posting itself is kept.
  const job = normalizeDocument(sourceDocument('ok', AT - DAY_MS, { locales: ['de', '', ' ', 'a\u0001b'] }), iso(AT), ...window);
  assert.deepEqual(job.locales, ['de']);
  const store = openStore(); t.after(() => store.close());
  assert.deepEqual(store.beginSweep(AT).stage([job]), { added: 1, rejected: 0 });
  // The description asset is still addressed with the source's own locale string.
  assert.equal(normalizeDocument(sourceDocument('ok', AT - DAY_MS, { locales: ['_none', 'de_CH', 'en'] }), iso(AT), ...window).assetLocale, 'de_CH');
  assert.equal(normalizeDocument(sourceDocument('ok', AT - DAY_MS, { locales: ['_none'] }), iso(AT), ...window).assetLocale, 'en');
});

test('description text keeps visible content only', () => {
  assert.equal(htmlText('<div>Hello &amp; <b>world</b>&#33;<script>if (a<b) "</div>"</script><style>p{}</style>'
    + '<p hidden>no</p><p style="display: none">no</p><p aria-hidden="true">no</p><ul><li>One</li><li>Two&nbsp;&#x2713;</li></ul>'
    + '<br><img src=x>after<!-- comment --> end</div>'), 'Hello & world!\nOne\nTwo ✓\nafter end');
  assert.throws(() => htmlText('<div>'.repeat(1025)), { code: 'body_invalid_html' });
  assert.equal(htmlText('x < y and a<b c'), 'x < y and a<b c');
  assert.equal(htmlText('<p>kept</p><a href="unterminated'), 'kept\n<a href="unterminated');
});

test('description text is linear in the input: pathological 512 KiB bodies parse quickly', () => {
  const size = 512 * 1024, fill = (unit) => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
  for (const body of [fill('<a '), fill('<a "'), fill('<script></script>'), fill('<!--'), fill('a<b '),
    '<div>'.repeat(1000) + fill('</x>').slice(5000), '<span>' + fill('<div></div>')]) {
    // The best of three runs, so a busy machine does not fail a linear parser.
    const elapsed = Math.min(...[0, 1, 2].map(() => { const started = performance.now(); htmlText(body); return performance.now() - started; }));
    assert.ok(elapsed < 200, `${body.slice(0, 16)}… took ${Math.round(elapsed)} ms`);
  }
});

test('hosts are configuration with HTTPS defaults', () => {
  assert.deepEqual(ingestConfigFromEnv({ JUSTUP_DB_PATH: '/state/db.sqlite' }), { dbPath: '/state/db.sqlite', sharedState: false,
    ...DEFAULT_SOURCE, bodyBudgetBytes: 64 * 1024 * 1024, maxBodyRequests: 10_000, searchRequestsPerMinute: 120, assetRequestsPerMinute: 480,
    deadlineMs: 40 * 60_000 });
  assert.deepEqual(Object.fromEntries(Object.entries(ingestConfigFromEnv({ JUSTUP_INGEST_SEARCH_REQUESTS_PER_MINUTE: '30',
    JUSTUP_INGEST_ASSET_REQUESTS_PER_MINUTE: '60', JUSTUP_INGEST_MAX_BODY_REQUESTS: '5' })).filter(([name]) => /Requests/u.test(name))),
  { maxBodyRequests: 5, searchRequestsPerMinute: 30, assetRequestsPerMinute: 60 });
  assert.equal(ingestConfigFromEnv({ JUSTUP_INGEST_SEARCH_ORIGIN: 'https://search.example/' }).searchOrigin, 'https://search.example');
  for (const [name, value] of [['INGEST_SEARCH_ORIGIN', 'http://search.example'], ['INGEST_ASSET_ORIGIN', 'https://assets.example/path'],
    ['INGEST_KEY_URL', 'https://user:pass@key.example/'], ['INGEST_BODY_BUDGET_BYTES', '-1'],
    ['INGEST_SEARCH_REQUESTS_PER_MINUTE', '0'], ['INGEST_ASSET_REQUESTS_PER_MINUTE', '1.5'], ['INGEST_DEADLINE_MS', String(5 * 60_000)]]) {
    assert.throws(() => ingestConfigFromEnv({ [`JUSTUP_${name}`]: value }), /Invalid runtime configuration/);
  }
});

test('the command exits non-zero and records the failure when the source cannot be reached', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'justup-ingest-')); t.after(() => rmSync(directory, { recursive: true, force: true }));
  const dbPath = join(directory, 'state.sqlite');
  // A closed loopback port: the connection is refused locally, nothing leaves the machine.
  const env = { PATH: process.env.PATH, JUSTUP_DB_PATH: dbPath, JUSTUP_INGEST_KEY_URL: 'https://127.0.0.1:9/key',
    JUSTUP_INGEST_SEARCH_ORIGIN: 'https://127.0.0.1:9', JUSTUP_INGEST_ASSET_ORIGIN: 'https://127.0.0.1:9' };
  const command = fileURLToPath(new URL('./ingest.mjs', import.meta.url));
  assert.match(spawnSync(process.execPath, [command, '--accept'], { env, encoding: 'utf8' }).stderr, /Usage: node server\/ingest\.mjs \[--accept-drop\]/);
  const result = spawnSync(process.execPath, [command, '--accept-drop'], { env, encoding: 'utf8', timeout: 30_000 });
  assert.equal(result.status, 1);
  const line = JSON.parse(result.stdout.trim().split('\n').at(-1));
  assert.equal(line.status, 'failed'); assert.equal(line.error, 'source_unreachable');
  const store = openStore(dbPath); t.after(() => store.close());
  assert.equal(store.latestRun().error, 'source_unreachable');
});
