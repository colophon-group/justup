// The cost of public company reports: computed in chunks, once per company and
// sweep, shared, and kept in a bounded store that never outlives its sweep.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createFeed, SWEEP_TTL_MS } from './feed.mjs';
import { createCompanyReports } from './company-reports.mjs';
import { occupationDomain } from './occupation-domains.mjs';
import { DAY_MS, problem } from './store.mjs';
import { openWindowStore, READERS, recordReads, windowJobs, WINDOW_AT } from './fixtures/window-store.mjs';

const iso = (value) => new Date(value).toISOString();
function setup(t, options) {
  const store = openWindowStore(options); t.after(() => store.close());
  let at = WINDOW_AT + 60_000;
  const recorded = recordReads(store.db), now = () => at;
  const feed = { ...createFeed({ db: recorded.db, now, cursorSecret: 'x'.repeat(32) }) };
  const reports = createCompanyReports({ db: recorded.db, feed, now });
  /** Rows of every read of postings since the last call. */
  const postingReads = () => recorded.reads().filter(({ sql }) => /\bjustup_jobs\b/u.test(sql)).map(({ rows }) => rows);
  const guestJobs = (id) => windowJobs(store.db, READERS.guest, at).filter((job) => job.companyId === id);
  /** One more accepted sweep, a minute later, that finds only these postings listed. */
  const commitSweep = (jobs) => {
    at += 60_000;
    const evidence = { source: 'jobseek_public', metadataFetchedAt: iso(at), bodyFetchedAt: null, bodyUrl: null, bodySha256: null, textSha256: null, bodyBytes: 0, normalizationVersion: 1, truncated: false };
    const rows = jobs.map((job) => ({ ...job, active: true, reserved: false, hasContent: true, lastObserved: iso(at), bodyText: null, evidence }));
    const sweep = store.beginSweep(at);
    try {
      sweep.stage(rows); for (const row of rows) sweep.describe(row.id, row);
      sweep.commit({ verifiedAt: at, found: rows.length, acceptedDrop: 1e6 });
    } finally { sweep.discard(); }
  };
  return { store, feed, reports, postingReads, guestJobs, commitSweep, now, advance: (ms) => { at += ms; } };
}

test('a large company is read in chunks between which other work runs', async (t) => {
  const f = setup(t, { count: 4000, companies: 3 }), expected = f.guestJobs('company-0');
  assert.ok(expected.length > 1500);
  let turns = 0, done = false;
  const others = (async () => { while (!done) { await nextTurn(); turns++; } })();
  f.postingReads();
  const report = await f.reports.report('company-0'); done = true; await others;
  const reads = f.postingReads();
  assert.ok(reads.every((rows) => rows <= 500)); assert.equal(reads.reduce((sum, rows) => sum + rows, 0), expected.length);
  assert.ok(turns >= reads.length - 1, `${turns} turns for ${reads.length} chunks`);
  assert.equal(report.hiringRoles.sampleSize, expected.length);
  for (const role of report.hiringRoles.items) assert.equal(role.count, expected.filter((job) => occupationDomain(job.occupation?.id)?.id === role.id).length);
  assert.equal(report.reportedSalaries.reportedSampleSize, expected.filter((job) => job.salary).length);
});

test('simultaneous requests share one computation and later ones read no posting', async (t) => {
  const f = setup(t); f.postingReads();
  const reports = await Promise.all(Array.from({ length: 20 }, () => f.reports.report('company-0')));
  assert.equal(f.postingReads().length, 1); assert.ok(reports.every((report) => report === reports[0]));
  f.advance(60_000);
  assert.equal((await f.reports.report('company-0')).asOf, iso(WINDOW_AT + 60_000)); assert.deepEqual(f.postingReads(), []);
  // A merged source identity reads the same report.
  assert.equal(await f.reports.report('company-1'), reports[0]);
});

test('a kept report never gains a posting before every reader may see it', async (t) => {
  const f = setup(t), before = await f.reports.report('company-0');
  f.advance(SWEEP_TTL_MS - 2 * 60_000);
  const kept = await f.reports.report('company-0');
  assert.equal(kept, before);
  assert.equal(Date.parse(kept.asOf) - Date.parse(kept.scope.firstObservedThrough), 2 * DAY_MS);
  assert.ok(Date.parse(kept.scope.firstObservedThrough) <= f.now() - 2 * DAY_MS);
});

test('a new sweep replaces the kept report, and stale evidence closes it', async (t) => {
  const f = setup(t), before = await f.reports.report('company-0'), left = f.guestJobs('company-0').slice(0, 3);
  f.commitSweep(left);
  const after = await f.reports.report('company-0');
  assert.equal(after.hiringRoles.sampleSize, 3); assert.notEqual(after.provenance.importGeneration, before.provenance.importGeneration);
  assert.equal(after.provenance.importVerifiedAt, iso(f.now())); assert.equal(after.asOf, iso(f.now()));
  f.advance(SWEEP_TTL_MS);
  const stale = await f.reports.report('company-0');
  assert.equal(stale.freshness.listings, 'unavailable'); assert.equal(stale.hiringRoles.sampleSize, 0); assert.equal(stale.asOf, iso(f.now()));
});

test('a sweep that lands during a computation is the only one in the report', async (t) => {
  const f = setup(t, { count: 4000, companies: 3 }), left = f.guestJobs('company-0').slice(0, 700);
  const read = f.feed.companyJobs; let chunks = 0;
  f.feed.companyJobs = (...args) => { const jobs = read(...args); if (++chunks === 2) f.commitSweep(left); return jobs; };
  const report = await f.reports.report('company-0');
  assert.ok(chunks > 3); assert.equal(report.hiringRoles.sampleSize, 700);
  assert.equal(report.provenance.importGeneration, f.feed.generation()); assert.equal(report.provenance.importVerifiedAt, iso(f.now()));
});

test('a company that is no longer public has no report, even while one is kept', async (t) => {
  const f = setup(t), find = f.feed.company; await f.reports.report('company-0');
  f.feed.company = (id) => { if (id === 'company-0') throw problem('not_found', 404, 'Not found.'); return find(id); };
  await assert.rejects(f.reports.report('company-0'), { status: 404 });
  assert.equal((await f.reports.report('company-2')).companyId, 'company-2');
});

test('a failed computation reaches its requests, is not kept and does not block the next', async (t) => {
  const f = setup(t), read = f.feed.companyJobs;
  f.feed.companyJobs = () => { throw new Error('disk'); };
  const failed = await Promise.allSettled([f.reports.report('company-0'), f.reports.report('company-0'), f.reports.report('company-2')]);
  assert.ok(failed.every((result) => result.status === 'rejected' && result.reason.message === 'disk'));
  f.feed.companyJobs = read;
  assert.equal((await f.reports.report('company-0')).companyId, 'company-0');
});

test('only the 256 companies read last are kept', async (t) => {
  const f = setup(t, { count: 5000, companies: 300 });
  const ids = f.store.db.prepare("SELECT id FROM justup_companies WHERE id NOT IN (SELECT source_company_id FROM justup_company_aliases) ORDER BY id").all().map((row) => row.id);
  assert.ok(ids.length > 257);
  for (const id of ids.slice(0, 256)) await f.reports.report(id);
  await f.reports.report(ids[0]); await f.reports.report(ids[256]); f.postingReads();
  await f.reports.report(ids[0]); assert.deepEqual(f.postingReads(), []);
  await f.reports.report(ids[1]); assert.equal(f.postingReads().length, 1);
});
