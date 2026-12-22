// Every read of the posting window returns exactly what the window defines and
// takes only the rows it returns or counts from the store.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFeed, SWEEP_TTL_MS } from './feed.mjs';
import { misleadStatistics, openWindowStore, postingAccess, READERS, recordReads, windowJobs, WINDOW_AT } from './fixtures/window-store.mjs';

const BY_ORDER = ['justup_jobs_listed'], BY_COMPANY = ['justup_jobs_company'], BY_ID = ['sqlite_autoindex_justup_jobs_1'];

function setup(t) {
  const store = openWindowStore(); t.after(() => store.close());
  let at = WINDOW_AT + 60_000;
  const recorded = recordReads(store.db), now = () => at;
  const feed = createFeed({ db: recorded.db, now, cursorSecret: 'x'.repeat(32) });
  // Runs one read, checks its cost and returns its result: each statement over
  // the postings uses exactly the given indexes and takes at most `rows` rows.
  function read(rows, indexes, work) {
    recorded.reads();
    const result = work();
    const taken = recorded.reads().filter(({ sql }) => /\bjustup_jobs\b/u.test(sql));
    for (const { sql, rows: count } of taken) {
      assert.deepEqual(postingAccess(store.db, sql), indexes, sql);
      assert.ok(count <= rows, `${count} rows read, ${rows} allowed: ${sql}`);
    }
    return { result, statements: taken.length };
  }
  return { store, db: store.db, feed, now, read, advance: (ms) => { at += ms; }, expected: (viewer) => windowJobs(store.db, viewer, at) };
}
function walk(f, list, limit, indexes) {
  const ids = [], pages = []; let cursor = null;
  do {
    const { result, statements } = f.read(limit + 1, indexes, () => list({ cursor, limit }));
    assert.equal(statements, 1);
    ids.push(...result.items.map((item) => item.id)); pages.push(result); cursor = result.continuation.cursor;
    assert.equal(result.continuation.state, cursor ? 'open' : 'exhausted');
  } while (cursor);
  return { ids, items: pages.flatMap((page) => page.items) };
}

test('pages of a search without filters cover each reader\'s window in order and read one page of rows', (t) => {
  const f = setup(t);
  for (const [name, viewer] of Object.entries(READERS)) {
    const expected = f.expected(viewer); assert.ok(expected.length > 100, name);
    for (const limit of [7, 50]) {
      const { ids, items } = walk(f, (options) => f.feed.searchResults({}, { viewer, scope: {}, ...options }), limit, BY_ID);
      assert.deepEqual(ids, expected.map((job) => job.id), name);
      assert.deepEqual(items, expected.map(f.feed.publicJob));
    }
  }
  assert.ok(f.expected(READERS.full).length > f.expected(READERS.guest).length);
});

test('company pages cover merged and separately tracked source companies', (t) => {
  const f = setup(t);
  f.db.prepare("INSERT INTO justup_company_monitoring VALUES('board','company-9','company-10','rev','sha',?1,?1,?2)")
    .run(WINDOW_AT, WINDOW_AT + 86_400_000);
  for (const [id, included] of [['company-0', ['company-0']], ['company-1', ['company-0']], ['company-7', ['company-7']], ['company-9', ['company-9', 'company-10']], ['company-39', ['company-39']]]) {
    for (const viewer of Object.values(READERS)) {
      const name = f.feed.company(id).name, companyId = f.feed.canonicalCompanyId(id);
      const expected = f.expected(viewer).filter((job) => included.includes(job.companyId));
      const { items } = walk(f, (options) => f.feed.companyPositions(id, { viewer, ...options }), 5, [...BY_COMPANY, ...BY_ID]);
      assert.deepEqual(items, expected.map((job) => f.feed.publicJob(job.companyId === companyId ? job : { ...job, companyId, companyName: name })), id);
    }
  }
});

test('a company\'s public jobs come in chunks that read only their own postings', (t) => {
  const f = setup(t), at = f.now();
  for (const id of ['company-0', 'company-2', 'company-20']) {
    const expected = f.expected(READERS.guest).filter((job) => job.companyId === id), ids = [];
    for (let jobs = [], first = true; first || jobs.length === 20; first = false) {
      const after = jobs.at(-1), { result, statements } = f.read(20, [...BY_COMPANY, ...BY_ID], () => f.feed.companyJobs(id, { at, after, limit: 20 }));
      assert.equal(statements, 1);
      jobs = result; ids.push(...jobs.map((job) => job.id)); assert.ok(jobs.every((job) => job.companyId === id));
    }
    assert.ok(expected.length); assert.deepEqual(ids, expected.map((job) => job.id));
  }
});

test('visible IDs follow the reader\'s access and never confirm a withheld posting', (t) => {
  const f = setup(t), all = f.db.prepare('SELECT id FROM justup_jobs ORDER BY id').all().map((row) => row.id);
  for (const viewer of Object.values(READERS)) {
    const expected = f.expected(viewer).map((job) => job.id).sort();
    assert.deepEqual([...f.feed.visibleIds([...all, 'unknown'], { viewer })].sort(), expected);
  }
  const { result } = f.read(1, BY_ID, () => f.feed.visibleIds([all[0]], { viewer: READERS.full }));
  assert.ok(result.size <= 1); assert.equal(f.feed.visibleIds([]).size, 0);
});

test('indexed reads close when the last sweep is stale', (t) => {
  const f = setup(t), id = f.expected(READERS.guest)[0].id;
  assert.equal(f.feed.visibleIds([id]).size, 1);
  f.advance(SWEEP_TTL_MS);
  assert.deepEqual(f.feed.companyJobs('company-0', { at: f.now(), limit: 20 }), []); assert.equal(f.feed.visibleIds([id]).size, 0);
  assert.equal(f.feed.searchResults({}, { scope: {} }).continuation.state, 'paused'); assert.equal(f.feed.companyPositions('company-0', {}).continuation.state, 'paused');
});

test('every read keeps its index with misleading statistics', (t) => {
  const f = setup(t), id = f.expected(READERS.full)[0].id; misleadStatistics(f.db);
  // Without a named index these statistics do make SQLite walk the window.
  assert.deepEqual(postingAccess(f.db, "SELECT data_json FROM justup_jobs WHERE company_id IN (SELECT value FROM json_each('[]')) AND listed=1 AND first_seen_at>=1 AND first_seen_at<=2 ORDER BY first_seen_at DESC,id"), BY_ORDER);
  for (const [indexes, work] of [[BY_ID, () => f.feed.searchResults({}, { scope: {} })], [[...BY_COMPANY, ...BY_ID], () => f.feed.companyPositions('company-0', {})],
    [[...BY_COMPANY, ...BY_ID], () => f.feed.companyJobs('company-0', { at: f.now(), limit: 20 })], [BY_ID, () => f.feed.visibleIds([id])]]) assert.equal(f.read(Infinity, indexes, work).statements, 1);
});

test('the access check tells a scan from each index', (t) => {
  const { db } = setup(t);
  for (const [sql, expected] of [['SELECT data_json FROM justup_jobs LIMIT 1', ['scan']], ['SELECT id FROM justup_jobs WHERE listed=1 AND first_seen_at>=1 ORDER BY first_seen_at DESC,id LIMIT 1', BY_ORDER],
    ['SELECT count(*) FROM justup_ingest_runs r JOIN justup_jobs j ON j.data_json=r.id', ['scan']], ["SELECT id FROM justup_jobs WHERE id='a'", BY_ID], ['SELECT 1 FROM justup_job_feed', []]]) assert.deepEqual(postingAccess(db, sql), expected, sql);
});
