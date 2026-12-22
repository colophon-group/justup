import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore, DAY_MS } from './store.mjs';
import { createFeed, CURRENT_TTL_MS, SWEEP_TTL_MS } from './feed.mjs';
import { listRequestedCompany } from './company-test-fixtures.mjs';
const AT = Date.parse('2026-10-31T12:00:00Z'), iso = (v) => new Date(v).toISOString();
const viewer = { account: { id: 'account-a' }, access: { fullAccess: true } };
function setup(t, options = {}) {
  const s = openStore(); t.after(() => s.close()); let at = AT;
  const feed = createFeed({ db: s.db, now: () => at, cursorSecret: 'x'.repeat(32), ...options });
  // One sweep observed at `observedAt` that found `found` source postings; the source last moved at `sourceAt`.
  function add(rows, observedAt = AT, { sourceAt = observedAt, found = rows.length } = {}) {
    return s.importSnapshot({ schemaVersion: 1, snapshotAt: iso(observedAt), verifiedAt: iso(observedAt), found, jobs: rows.map(([id, age]) => ({
      id, companyId: 'company', companyName: 'Example', companySlug: 'example', title: `Role ${id}`, sourceUrl: `https://example.org/${id}`,
      active: true, reserved: false, hasContent: true, firstObserved: iso(AT - age * DAY_MS), lastObserved: sourceAt == null ? null : iso(sourceAt),
      locales: ['en'], locations: [{ name: null, workplace: null }], employmentTypes: [], seniority: null, salary: null, bodyText: null,
      evidence: { source: 'jobseek_public', metadataFetchedAt: iso(observedAt), bodyFetchedAt: null, bodyUrl: null, bodySha256: null, textSha256: null, bodyBytes: 0, normalizationVersion: 1, truncated: false },
    })), observations: [] });
  }
  return { s, feed, add, advance: (ms) => { at += ms; } };
}
test('guest 48h boundary and signed-in 14d boundary are enforced before projection', (t) => {
  const { feed, add } = setup(t); add([['fresh', 1], ['boundary', 2], ['older', 14]]);
  assert.deepEqual(feed.list().items.map((j) => j.id), ['boundary', 'older']);
  assert.deepEqual(feed.list({ viewer }).items.map((j) => j.id), ['fresh', 'boundary', 'older']);
  const text = JSON.stringify(feed.list());
  for (const forbidden of ['fresh', 'bodyText', 'evidenceHash', 'bodyUrl', 'evidence']) assert.ok(!text.includes(forbidden));
  assert.equal(feed.list().items[0].locations[0].workplace, null);
});
test('independent age expiry and sweep age never invent closure', (t) => {
  const { s, feed, add, advance } = setup(t); add([['expiry', 14], ['valid', 3]]);
  advance(1); assert.deepEqual(feed.list().items.map((j) => j.id), ['valid']);
  advance(SWEEP_TTL_MS - 2); assert.equal(feed.coverage().stale, false);
  advance(1); assert.equal(feed.list().items.length, 0); assert.equal(feed.coverage().stale, true);
  assert.equal(s.db.prepare("SELECT active FROM justup_jobs WHERE id='valid'").get().active, 1);
});
test('the feed ends at 14 days although the store keeps older postings and their company', (t) => {
  const { s, feed, add, advance } = setup(t); add([['aged', 13.9], ['kept', 3]]);
  advance(DAY_MS);
  add([['kept', 3]], AT + DAY_MS);
  // A posting can pass the limit between two sweeps, while it is still listed.
  s.db.exec("UPDATE justup_jobs SET listed=1 WHERE id='aged'");
  assert.deepEqual(feed.list({ viewer }).items.map((job) => job.id), ['kept']);
  assert.deepEqual(feed.companyPositions('company', { viewer }).items.map((job) => job.id), ['kept']);
  advance(20 * DAY_MS); add([], AT + 21 * DAY_MS);
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM justup_jobs').get().n, 0);
  assert.equal(feed.company('company').name, 'Example'); assert.equal(feed.companies().items.length, 1);
});
test('missing evidence pauses the feed while a fresh eligible zero completes', (t) => {
  const { feed, add } = setup(t);
  const unavailable = feed.list();
  assert.deepEqual(unavailable.items, []);
  assert.deepEqual(unavailable.continuation, { cursor: null, state: 'paused', retryAfterMs: 5000 });
  assert.deepEqual(unavailable.coverage, { kind: 'imported_snapshot', verifiedAt: null, current: false, stale: true, changesAt: null,
    state: 'import_unavailable', description: 'Listings are out of date. Results return with the next update.' });
  assert.equal(unavailable.ai.status, 'not_required');
  add([['too-recent-for-guest', 1]]);
  const completed = feed.list();
  assert.deepEqual(completed.items, []);
  assert.equal(completed.continuation.state, 'exhausted');
  assert.equal(completed.continuation.retryAfterMs, null);
  assert.deepEqual(completed.coverage, { kind: 'imported_snapshot', verifiedAt: iso(AT), current: true, stale: false, changesAt: iso(AT + CURRENT_TTL_MS) });
});

test('coverage is limited when a sweep shows fewer postings than the source found', (t) => {
  const { feed, add } = setup(t);
  add([['match', 3]], AT, { found: 2 });
  assert.deepEqual(feed.list().coverage, { kind: 'imported_snapshot', verifiedAt: iso(AT), current: true, stale: false,
    changesAt: iso(AT + CURRENT_TTL_MS), state: 'limited_coverage' });
  assert.deepEqual(feed.list().items.map((job) => job.id), ['match']);
  add([['match', 3]], AT, { found: null });
  assert.equal(feed.coverage().state, 'limited_coverage', 'an unknown source count is not complete');
});

test('the age counts from the newest discovery or change the last sweep read', (t) => {
  const { feed, add, advance } = setup(t), stated = () => feed.coverage().verifiedAt;
  add([['old', 3], ['new', 0.1]], AT, { sourceAt: AT - 2 * DAY_MS }); assert.equal(stated(), iso(AT - 0.1 * DAY_MS), 'a discovery');
  advance(1000); add([['old', 3]], AT + 1000, { sourceAt: AT + 500 }); assert.equal(stated(), iso(AT + 500), 'a change of an old posting');
  advance(1000); add([], AT + 2000);
  assert.deepEqual([feed.coverage().stale, stated()], [true, null], 'an empty sweep has no source evidence');
});
test('sweeps of a source that stands still count as missed: the age is shown from 3 hours and results pause at 24', (t) => {
  const { s, feed, add, advance } = setup(t), hour = 3_600_000, rows = [['valid', 3]];
  add(rows);
  for (let h = 1; h <= 25; h++) {
    advance(hour);
    // Good sweeps of the stalled source and refused sweeps alternate, and neither renews the age.
    if (h % 3 === 0) s.recordFailedRun({ startedAt: AT + h * hour - 1000, finishedAt: AT + h * hour, error: 'sweep_incomplete' });
    else add(rows, AT + h * hour, { sourceAt: AT });
    const { current, stale, verifiedAt } = feed.coverage(), { items, continuation } = feed.list();
    assert.deepEqual([h, current, stale, verifiedAt, items.length, continuation.state, feed.company('company').coverage.verifiedAt],
      [h, h < 3, h >= 24, iso(AT), h >= 24 ? 0 : 1, h >= 24 ? 'paused' : 'exhausted', iso(AT)]);
  }
  assert.equal(feed.ingestStatus().lastSuccess.finishedAt, iso(AT + 25 * hour)); assert.equal(feed.ingestStatus().lastSuccess.newestSourceAt, iso(AT));
  advance(hour); add(rows, AT + 26 * hour, { sourceAt: AT + 26 * hour - 60_000 });
  assert.deepEqual([feed.coverage().current, feed.coverage().verifiedAt, feed.list().items.length], [true, iso(AT + 26 * hour - 60_000), 1]);
});
test('listings are current for 3 hours after a sweep, served with their time until 24 hours, then paused', (t) => {
  const { feed, add, advance } = setup(t), rows = [['valid', 3]]; add(rows);
  const state = () => { const { verifiedAt, current, stale, changesAt } = feed.coverage();
    return [current, stale, verifiedAt, changesAt, feed.list().items.length, feed.list().continuation.state]; };
  const soon = [true, false, iso(AT), iso(AT + CURRENT_TTL_MS), 1, 'exhausted'], later = [false, false, iso(AT), iso(AT + SWEEP_TTL_MS), 1, 'exhausted'];
  assert.deepEqual([CURRENT_TTL_MS, SWEEP_TTL_MS], [3 * 3_600_000, 24 * 3_600_000]);
  advance(CURRENT_TTL_MS - 1); assert.deepEqual(state(), soon);
  advance(1); assert.deepEqual(state(), later);
  advance(SWEEP_TTL_MS - CURRENT_TTL_MS - 1); assert.deepEqual(state(), later);
  advance(1); assert.deepEqual(state(), [false, true, iso(AT), null, 0, 'paused']);
  add(rows, AT + SWEEP_TTL_MS);
  assert.deepEqual(state(), [true, false, iso(AT + SWEEP_TTL_MS), iso(AT + SWEEP_TTL_MS + CURRENT_TTL_MS), 1, 'exhausted']);
});
test('failed sweeps never reset the age, which began with a change before the last good sweep', (t) => {
  const { s, feed, add, advance } = setup(t), hour = 3_600_000, changed = AT - 2 * hour;
  add([['valid', 3]], AT, { sourceAt: changed });
  for (let h = 1; h <= 22; h++) {
    advance(hour); s.recordFailedRun({ startedAt: AT + h * hour - 1000, finishedAt: AT + h * hour, error: 'sweep_incomplete' });
    const { current, stale, verifiedAt } = feed.coverage(), age = h + 2;
    assert.deepEqual([age, current, stale, verifiedAt, feed.list().items.length], [age, age < 3, age === 24, iso(changed), age === 24 ? 0 : 1]);
  }
  add([['valid', 3]], AT + 22 * hour); assert.equal(feed.coverage().current, true); assert.equal(feed.list().items.length, 1);
});
test('thresholds are configuration and stay bounded', (t) => {
  const { feed, add, advance } = setup(t, { sweepTtlMs: 60_000 });
  add([['a', 3]]); advance(59_999); assert.equal(feed.coverage().stale, false);
  advance(1); assert.equal(feed.coverage().stale, true);
  const s = openStore(); t.after(() => s.close());
  for (const options of [{ currentTtlMs: 0 }, { currentTtlMs: DAY_MS + 1 }, { sweepTtlMs: 0 }, { sweepTtlMs: DAY_MS + 1 }]) {
    assert.throws(() => createFeed({ db: s.db, ...options }), TypeError);
  }
});
test('a listing missing from the latest sweep loses visibility without a closure and returns when seen again', (t) => {
  const { s, feed, add, advance } = setup(t);
  add([['omitted', 3], ['kept', 4]]);
  assert.deepEqual(feed.list().items.map(row => row.id), ['omitted', 'kept']);
  advance(60_000); add([['kept', 4]], AT + 60_000);
  assert.deepEqual(feed.list({ viewer }).items.map(row => row.id), ['kept']);
  const listing = s.db.prepare("SELECT first_seen_at,active,listed,closed_observed_at FROM justup_jobs WHERE id='omitted'").get();
  assert.deepEqual({ ...listing }, { first_seen_at: AT - 3 * DAY_MS, active: 1, listed: 0, closed_observed_at: null });
  advance(60_000); add([['omitted', 3], ['kept', 4]], AT + 120_000);
  assert.deepEqual(feed.list().items.map(row => row.id), ['omitted', 'kept']);
});
test('cursors continue across a sweep without repeating or skipping served order', (t) => {
  const { feed, add, advance } = setup(t); add([['b', 3], ['a', 3], ['c', 4], ['d', 5]]);
  const first = feed.list({ limit: 2 }); assert.deepEqual(first.items.map(j => j.id), ['a', 'b']);
  // The next sweep adds a newer job, withdraws one already served and keeps the rest.
  advance(60_000); add([['new', 2.5], ['b', 3], ['c', 4], ['d', 5]], AT + 60_000);
  const second = feed.list({ limit: 2, cursor: first.continuation.cursor });
  assert.deepEqual(second.items.map(j => j.id), ['c', 'd']);
  assert.equal(second.continuation.state, 'exhausted');
  assert.deepEqual(feed.list({ limit: 5 }).items.map(j => j.id), ['new', 'b', 'c', 'd']);
});
test('cursor preserves source ordering and rejects access, tamper and age changes', (t) => {
  const { feed, add, advance } = setup(t); add([['b', 3], ['a', 3], ['c', 4]]);
  const first = feed.list({ limit: 1 }); assert.equal(first.items[0].id, 'a');
  assert.equal(feed.list({ limit: 1, cursor: first.continuation.cursor }).items[0].id, 'b');
  assert.throws(() => feed.list({ viewer, cursor: first.continuation.cursor }), { code: 'stale_cursor' });
  assert.throws(() => feed.list({ cursor: first.continuation.cursor + 'x' }), { code: 'invalid_cursor' });
  advance(10 * 60_000); assert.throws(() => feed.list({ cursor: first.continuation.cursor }), { code: 'stale_cursor' });
});
test('stale evidence pauses after cursor validation and the next sweep resumes the same cursor', (t) => {
  const { feed, add, advance, s } = setup(t, { sweepTtlMs: 5 * 60_000 });
  const rows = [['first', 3], ['second', 4]]; add(rows);
  const cursor = feed.list({ limit: 1 }).continuation.cursor;
  advance(5 * 60_000);
  const paused = feed.list({ cursor });
  assert.deepEqual(paused.items, []);
  assert.deepEqual(paused.continuation, { cursor, state: 'paused', retryAfterMs: 5000 });
  assert.equal(paused.coverage.state, 'import_unavailable');
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM justup_jobs WHERE active=1').get().n, 2);
  assert.throws(() => feed.list({ viewer, cursor }), { code: 'stale_cursor' });
  add(rows, AT + 5 * 60_000);
  const resumed = feed.list({ cursor });
  assert.deepEqual(resumed.items.map(j => j.id), ['second']);
  assert.equal(resumed.coverage.stale, false);
});
test('health reports the last run and the last success separately', (t) => {
  const { s, feed, add, advance } = setup(t);
  assert.deepEqual(feed.ingestStatus(), { lastRun: null, lastSuccess: null });
  add([['a', 3]], AT); s.db.exec("UPDATE justup_ingest_runs SET found=7");
  advance(60_000); s.recordFailedRun({ startedAt: AT + 1000, finishedAt: AT + 2000, error: 'source_rate_limited' });
  const status = feed.ingestStatus();
  assert.deepEqual(status.lastRun, { status: 'failed', startedAt: iso(AT + 1000), finishedAt: iso(AT + 2000), error: 'source_rate_limited',
    found: null, seen: 0, new: 0, updated: 0, closed: 0, failed: 0, newestSourceAt: null });
  assert.equal(status.lastSuccess.status, 'succeeded'); assert.equal(status.lastSuccess.found, 7); assert.equal(status.lastSuccess.new, 1);
  assert.equal(feed.coverage().stale, false);
});
test('company catalogue exposes imported identity without inventing monitoring or website', (t) => {
  const { feed, add } = setup(t); add([['hidden', 1]]);
  const co = feed.company('company'); assert.equal(co.websiteUrl, null); assert.deepEqual(co.coverage, { state: 'imported_snapshot', verifiedAt: iso(AT) });
  assert.equal(co.history, null); assert.equal(co.evidence[0].url, 'https://jseek.co/en/company/example'); assert.ok(!JSON.stringify(co).includes('/hidden'));
  assert.equal(feed.companies({ q: 'EXAM' }).items.length, 1);
  assert.throws(() => feed.company('absent'), { status: 404 });
});

test('a company states when its listings last changed at the source, and keeps that time as it ages', (t) => {
  const { feed, add, advance } = setup(t), stated = () => [feed.company('company'), feed.companies().items[0]].map((co) => co.coverage.verifiedAt);
  const changed = AT - 13 * 3_600_000; add([['old-source', 3]], AT, { sourceAt: changed });
  assert.deepEqual(stated(), [iso(changed), iso(changed)]);
  advance(DAY_MS); assert.deepEqual(stated(), [iso(changed), iso(changed)]);
});

test('a company whose newest posting left the source window states no update time', (t) => {
  const { s, feed, add } = setup(t), stated = () => [feed.company('company'), feed.companies().items[0]].map((co) => co.coverage.verifiedAt);
  add([['oldest', 14]]); assert.deepEqual(stated(), [iso(AT), iso(AT)]);
  s.db.exec('UPDATE justup_companies SET newest_posting_at=newest_posting_at-1'); assert.deepEqual(stated(), [null, null]);
});

test('public catalogue pages cover all identities in stable name and canonical ID order', t => {
  const { s, feed } = setup(t);
  for (let i = 54; i >= 0; i--) listRequestedCompany({db:s.db,feed}, { name: `Company ${String(i).padStart(2, '0')}`, domain: `company-${i}.example`, websiteUrl: `https://company-${i}.example/`, evidenceUrls: [] });
  const first = feed.companies();
  assert.equal(first.items.length, 20);
  assert.equal(first.items[0].name, 'Company 00');
  const second = feed.companies({ cursor: first.nextCursor });
  const third = feed.companies({ cursor: second.nextCursor });
  assert.equal(third.items.length, 15);
  assert.equal(third.nextCursor, null);
  assert.equal(new Set([...first.items, ...second.items, ...third.items].map(company => company.id)).size, 55);
  const filtered = feed.companies({ q: ' COMPANY 0 ', limit: 3 });
  assert.equal(feed.companies({ q: 'company 0', limit: 3, cursor: filtered.nextCursor }).items[0].name, 'Company 03');
  const serialized = JSON.stringify(first);
  for (const key of ['accountId', 'followed', 'requester', 'scope', 'bodyText']) assert.equal(serialized.includes(key), false);
});

test('catalogue cursors reject tampering, private feed scope, filter changes and every generation change', t => {
  const { s, feed, add, advance } = setup(t);
  add([['a', 3], ['b', 4]]);
  listRequestedCompany({db:s.db,feed}, { name: 'Zed', domain: 'zed.example', websiteUrl: 'https://zed.example/', evidenceUrls: [] });
  const cursor = feed.companies({ limit: 1 }).nextCursor;
  assert.throws(() => feed.companies({ cursor: cursor + 'x' }), { code: 'invalid_cursor', status: 400 });
  assert.throws(() => feed.companies({ cursor: feed.list({ viewer, limit: 1 }).continuation.cursor }), { code: 'invalid_cursor' });
  assert.throws(() => feed.list({ cursor }), { code: 'invalid_cursor' });
  assert.throws(() => feed.companies({ q: 'Zed', cursor }), { code: 'stale_cursor', status: 409 });
  listRequestedCompany({db:s.db,feed}, { name: 'Alpha', domain: 'alpha.example', websiteUrl: 'https://alpha.example/', evidenceUrls: [] });
  assert.throws(() => feed.companies({ cursor }), { code: 'stale_cursor' });
  const next = feed.companies({ limit: 1 }).nextCursor;
  add([['a', 3], ['b', 4]]);
  assert.throws(() => feed.companies({ cursor: next }), { code: 'stale_cursor' });
  const expires = feed.companies({ limit: 1 }).nextCursor;
  advance(10 * 60_000);
  assert.throws(() => feed.companies({ cursor: expires }), { code: 'stale_cursor' });
  for (const limit of [0, 51, 1.5, NaN]) assert.throws(() => feed.companies({ limit }), { code: 'invalid_limit' });
});

test('signed-in accounts without full access receive only the guest slice', (t) => {
  const { feed } = setup(t);
  for (const access of [undefined, {fullAccess:false}]) {
    assert.deepEqual(feed.list({viewer:{account:{id:'restricted'},access}}).items.map(j=>j.id), feed.list().items.map(j=>j.id));
  }
});

test('private latest cohort shares source gates and excludes the exact visible cutoff',t=>{
  const {s,feed,add,advance}=setup(t);add([['new',1],['boundary',2],['older',3]]);
  assert.deepEqual(feed.restrictedLatestJobs().map(j=>j.id),['new']);
  s.db.prepare("UPDATE justup_jobs SET reserved=1,listed=0 WHERE id='new'").run();assert.deepEqual(feed.restrictedLatestJobs(),[]);
  s.db.prepare("UPDATE justup_jobs SET reserved=0,listed=1 WHERE id='new'").run();advance(DAY_MS);assert.deepEqual(feed.restrictedLatestJobs(),[]);assert.equal(feed.coverage().stale,true);
});

test('company positions preserve access, continuation scope and stale feed behavior', t => {
  const {s,feed,add,advance} = setup(t);
  add([['new',1],['old',3],['older',4]]);
  const other = listRequestedCompany({db:s.db,feed}, {name:'Other',domain:'other.example.org',websiteUrl:'https://other.example.org/',evidenceUrls:[]});
  const first = feed.companyPositions('company',{limit:1});
  assert.deepEqual(first.items.map(job=>job.id), ['old']);
  assert.equal(first.continuation.state, 'open');
  assert.throws(() => feed.list({cursor:first.continuation.cursor}), {code:'stale_cursor'});
  assert.throws(() => feed.companyPositions(other,{cursor:first.continuation.cursor}), {code:'stale_cursor'});
  assert.throws(() => feed.companyPositions('company',{viewer,cursor:first.continuation.cursor}), {code:'stale_cursor'});
  assert.deepEqual(feed.companyPositions('company',{cursor:first.continuation.cursor}).items.map(job=>job.id), ['older']);
  assert.deepEqual(feed.companyPositions('company',{viewer}).items.map(job=>job.id), ['new','old','older']);
  assert.deepEqual(feed.companyPositions(other,{}).items, []);
  advance(DAY_MS);
  assert.equal(feed.companyPositions('company',{}).continuation.state, 'paused');
});
