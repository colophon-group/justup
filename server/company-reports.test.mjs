// Public report contracts: real SQLite/ingest/publication with synthetic source
// facts and a fake editorial model; no external requests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { openStore, DAY_MS } from './store.mjs';
import { createFeed } from './feed.mjs';
import { createTasks } from './tasks.mjs';
import { createReadingPreferencesService } from './reading-preferences.mjs';
import { createHiringWireService } from './hiring-wire.mjs';
import { fakeWireEditorial } from './hiring-wire-fixtures.mjs';
import { createCompanyReports } from './company-reports.mjs';
import { createHandler } from './http.mjs';
import { listRequestedCompany } from './company-test-fixtures.mjs';
import { digest } from './hiring-wire-facts.mjs';
import { runIngest, createSourceClient } from './ingest.mjs';
import { createFakeSource, sourceDocument, FAKE_SOURCE } from './fixtures/job-source.mjs';
import { ensureOwner } from './fixtures/owners.mjs';

const AT = Date.parse('2026-11-01T12:00:00.000Z'), END = '2026-10-26T00:00:00.000Z', iso = at => new Date(at).toISOString();
function job(id, age = 3, fields = {}) {
  return { id, companyId: 'company-1', companyName: 'Example', companySlug: 'example', title: 'Engineer',
    sourceUrl: `https://employer.example/jobs/${id}`, firstObserved: iso(AT - age * DAY_MS), lastObserved: iso(AT),
    active: true, reserved: false, hasContent: true, locales: [], locations: [], employmentTypes: [], seniority: null,
    salary: null, bodyText: null, evidence: { source: 'jobseek_public', metadataFetchedAt: iso(AT), bodyFetchedAt: null,
      bodyUrl: null, bodySha256: null, textSha256: null, normalizationVersion: 1, bodyBytes: 0, truncated: false }, ...fields };
}
function snapshot() {
  return { schemaVersion: 1, sourceVersion: 'jobseek-coverage-v1', snapshotId: 'synthetic-history', asOf: END,
    generatedAt: iso(Date.parse(END) + 3_600_000), companies: [{ id: 'company-1', name: 'Example', url: 'https://employer.example/' }],
    scopes: [{ id: 'private-source-scope', companyId: 'company-1', revision: 'rev-1', trackedSince: '2026-09-01T00:00:00.000Z',
      lastVerifiedAt: END, coverage: [{ start: '2026-10-12T00:00:00.000Z', end: END, state: 'complete' }] }],
    postings: [{ id: 'closed-historical-listing', scopeId: 'private-source-scope', firstObserved: '2026-10-13T12:00:00.000Z' },
      { id: 'historical-listing-two', scopeId: 'private-source-scope', firstObserved: '2026-10-20T12:00:00.000Z' },
      { id: 'historical-listing-three', scopeId: 'private-source-scope', firstObserved: '2026-10-22T12:00:00.000Z' }] };
}
function snapshotV2() {
  const value=snapshot();value.schemaVersion=2;value.sourceVersion='jobseek-coverage-v2';
  for(const scope of value.scopes)scope.publicLink={url:'https://careers.example.com/team/jobs',status:'approved',provenance:'employer-careers',approvedAt:'2026-09-01T00:00:00.000Z'};
  return value;
}
function fixture(t, jobs = [job('visible')]) {
  const store = openStore(); t.after(() => store.close()); let at = AT;
  const now = () => at, feed = createFeed({ db: store.db, now, cursorSecret: 'x'.repeat(32) });
  const load = (rows, extra = {}) => store.importSnapshot({ schemaVersion: 1, snapshotAt: iso(at), verifiedAt: iso(at), jobs: rows, observations: [], ...extra });
  load(jobs);
  return { store, db: store.db, feed, load, now, setNow: value => { at = value; }, reports: createCompanyReports({ db: store.db, feed, now }) };
}
async function publish(f, value = snapshot()) {
  const now = () => Date.parse(END) + 2 * 3_600_000, tasks = createTasks({ db: f.db, now });
  const editorial = await fakeWireEditorial(f.db);
  const wire = createHiringWireService({ db: f.db, tasks, now, source: { authoritative: true, version: value.sourceVersion, readSnapshot: async () => value }, editorial });
  wire.enqueuePeriod(END);
  const task = tasks.claim({ workerId: 'report-test', kinds: ['hiring_wire'] });
  assert.equal((await wire.runTask(task)).committed, true);
}

test('current snapshot supports sampled roles and separate salary units without inventing history or hidden jobs', async t => {
  const f = fixture(t, [job('visible-usd', 3, { occupation: { id: '1', name: 'Software Engineer' }, salary: { min: 100, max: 200, currency: 'USD', period: 'year' } }),
    job('visible-eur', 4, { salary: { min: 10, max: null, currency: 'EUR', period: 'hour' } }),
    job('visible-month', 5, { occupation: { id: '1', name: 'Software Engineer' }, salary: { min: 5, max: 8, currency: 'USD', period: 'month' } }),
    job('missing-unit', 6, { salary: { min: 30, max: 40, currency: null, period: 'year' } }),
    job('unlabelled', 7), job('hidden-latest', 1, { occupation: { id: 'secret-role', name: 'Restricted title' }, salary: { min: 999, max: 999, currency: 'PRIVATE', period: 'secret' } })]);
  const report = await f.reports.report('company-1');
  assert.equal(report.monitoringSince, null); assert.equal(report.hiringHistory.state, 'unavailable');
  assert.deepEqual(report.sourceChecks,{state:'unavailable',items:[]});
  assert.deepEqual(report.hiringRoles, { state: 'available', sampleSize: 5, labelledSampleSize: 2, unknownSampleSize: 3, items: [{ id: 'software-engineering', name: 'Software Engineering', count: 2 }] });
  assert.equal(report.reportedSalaries.reportedSampleSize, 4); assert.equal(report.reportedSalaries.incompleteSampleSize, 1);
  assert.equal(report.reportedSalaries.unknownSampleSize, 1);
  assert.deepEqual(report.reportedSalaries.groups.map(value => [value.currency, value.period, value.min, value.max]), [['EUR', 'hour', 10, null], ['USD', 'month', 5, 8], ['USD', 'year', 100, 200]]);
  assert.equal(report.scope.completeCompanyCoverage, false);
  assert.equal(report.provenance.importVerifiedAt, iso(AT));
  assert.equal(report.provenance.sampleObservedFrom, iso(AT));
  for (const forbidden of ['hidden-latest', 'Restricted title', 'secret-role', 'PRIVATE', 'bodyText', 'positionsTotal', 'headquarters']) assert.equal(JSON.stringify(report).includes(forbidden), false);
  f.setNow(AT + DAY_MS);
  assert.equal((await f.reports.report('company-1')).hiringRoles.state, 'unavailable');
  assert.equal((await f.reports.report('company-1')).provenance.sampleObservedThrough, null);
});

test('without full access a breakdown of fewer than five listings is left out of the answer, never of the kept report', async t => {
  const place = { id: '2657896', name: 'Zurich', workplace: 'remote' };
  const listing = (id, currency = 'CHF') => job(id, 3, { occupation: { id: '1', name: 'Software Engineer' }, experience: { min: 2, max: 4 }, locations: [place], salary: { min: 100, max: 200, currency, period: 'year' } });
  const four = ['a', 'b', 'c', 'd'].map(id => listing(id)), readers = { visitor: null, limited: { access: { fullAccess: false } }, full: { access: { fullAccess: true } } };
  const read = async (f, reader) => (await f.reports.publicRoute({ method: 'GET', path: '/companies/company-1/report', url: new URL('https://justup.example/'), viewer: readers[reader] })).body;
  const mixes = ['hiringRoles', 'experienceMix', 'workplaceMix', 'hiringFootprint'];
  for (const order of [['visitor', 'full', 'limited'], ['full', 'limited', 'visitor']]) {
    const f = fixture(t, four), complete = structuredClone(await f.reports.report('company-1'));
    for (const reader of order) {
      const report = await read(f, reader);
      if (reader === 'full') { assert.deepEqual(report, complete); continue; }
      for (const name of mixes) assert.deepEqual(report[name], { state: 'too_few', sampleSize: 4, minimum: 5 }, `${reader} ${name}`);
      assert.deepEqual(report.reportedSalaries, { state: 'too_few', sampleSize: 4, minimum: 5, reportedSampleSize: 4 });
      assert.doesNotMatch(JSON.stringify(report), /software-engineering|"CH"|"remote"|CHF/);
    }
    assert.deepEqual(await f.reports.report('company-1'), complete);
  }
  // Five listings show the mixes; a pay range still needs five of its own.
  const five = fixture(t, [...four, listing('e', 'EUR')]), complete = await read(five, 'full'), report = await read(five, 'visitor');
  for (const name of mixes) assert.deepEqual(report[name], complete[name], name);
  assert.deepEqual(report.reportedSalaries.groups.map(group => [group.currency, group.sampleSize, group.min, group.max]), [['CHF', 4, null, null], ['EUR', 1, null, null]]);
  assert.deepEqual((await read(fixture(t, [...four, listing('e')]), 'visitor')).reportedSalaries.groups, [{ currency: 'CHF', period: 'year', sampleSize: 5, min: 100, max: 200 }]);
  // Where nothing is known, nothing is withheld: full access would show no more.
  const mixed = fixture(t, [job('role', 3, { occupation: { id: '1', name: 'Software Engineer' } }), job('unit', 3, { salary: { min: 1, max: 2, currency: null, period: 'year' } })]);
  const known = await read(mixed, 'full'), limited = await read(mixed, 'visitor');
  assert.deepEqual(limited, { ...known, hiringRoles: { state: 'too_few', sampleSize: 2, minimum: 5 } });
  assert.equal(known.experienceMix.labelledSampleSize, 0); assert.equal(known.hiringFootprint.state, 'unknown');
  // No listing at all is not a thin breakdown.
  const none = fixture(t, [listing('a'), job('other', 3, { companyId: 'company-2' })]);
  none.load([job('other', 3, { companyId: 'company-2' })], { observations: [{ id: 'a', active: false, observedAt: iso(AT), reserved: false }] });
  assert.deepEqual((await read(none, 'visitor')).hiringRoles, { state: 'available', sampleSize: 0, labelledSampleSize: 0, unknownSampleSize: 0, items: [] });
  five.setNow(AT + DAY_MS); assert.equal((await read(five, 'visitor')).hiringRoles.state, 'unavailable');
});

test('roles roll up to occupation domains and an unlisted occupation counts as unlabelled', async t => {
  const occupied = (id, occupationId, name) => job(id, 3, { occupation: { id: occupationId, name } });
  const f = fixture(t, [occupied('scientist', '8', 'Data Scientist'), occupied('engineer', '7', 'Data Engineer'), occupied('designer', '13', 'Designer'),
    occupied('unlisted', '999999', 'Data Whisperer'), job('unlabelled')]);
  const { hiringRoles } = await f.reports.report('company-1');
  assert.deepEqual(hiringRoles, { state: 'available', sampleSize: 5, labelledSampleSize: 3, unknownSampleSize: 2,
    items: [{ id: 'data-ai', name: 'Data & AI', count: 2 }, { id: 'product-design', name: 'Product & Design', count: 1 }] });
});

test('experience and workplace summaries count only structured labels on eligible public company listings', async t => {
  const location = workplace => ({ name: 'Office', workplace });
  const f = fixture(t, [
    job('range', 3, { experience: { min: 2.5, max: 4 }, locations: [location('remote'), location('remote'), location('hybrid')] }),
    job('open-ended', 4, { experience: { min: 5, max: 99 }, locations: [location('remote')] }),
    job('minimum-only', 5, { experience: { min: 5 }, locations: [location('onsite')] }),
    job('maximum-only', 6, { experience: { max: 2 }, locations: [location('unknown')] }),
    job('crossed', 7, { experience: { min: 4, max: 3 } }),
    job('unlabelled', 8, { experience: { max: 99 } }),
    job('hidden-latest', 1, { experience: { min: 42 }, locations: [location('hybrid')] }),
    job('other-company', 3, { companyId: 'company-2', experience: { min: 2.5, max: 4 }, locations: [location('onsite')] }),
  ]);
  const report = await f.reports.report('company-1');
  assert.deepEqual(report.experienceMix, { state: 'available', sampleSize: 6, labelledSampleSize: 4, unknownSampleSize: 2,
    items: [{ min: 5, max: null, count: 2 }, { min: null, max: 2, count: 1 }, { min: 2.5, max: 4, count: 1 }] });
  assert.deepEqual(report.workplaceMix, { state: 'available', sampleSize: 6, labelledSampleSize: 3, unknownSampleSize: 3,
    items: [{ mode: 'hybrid', count: 1 }, { mode: 'onsite', count: 1 }, { mode: 'remote', count: 2 }] });
  f.setNow(AT + DAY_MS - 1);
  assert.equal((await f.reports.report('company-1')).experienceMix.state, 'available');
  f.setNow(AT + DAY_MS);
  const stale = await f.reports.report('company-1');
  assert.deepEqual(stale.experienceMix, { state: 'unavailable' });
  assert.deepEqual(stale.workplaceMix, { state: 'unavailable' });
});

test('hiring footprint counts the country of every place, once per eligible public listing', async t => {
  const at = id => ({ id, name: null, workplace: 'remote' });
  const switzerland = at('2658434'), zurich = at('2657896'), geneva = at('2660646'), bavaria = at('2951839');
  const f = fixture(t, [
    job('multiple', 3, { locations: [zurich, geneva, switzerland, bavaria] }),
    job('swiss', 4, { locations: [zurich, geneva] }),
    // An unknown ID, no ID, DACH, and Kosovo, which has no code.
    job('unmapped', 5, { locales: ['fr'], locations: [at('1000000001'), { ...at(null), name: 'Zurich' }, at('5'), at('831053')] }),
    job('recent', 1, { locations: [at('6252001')] }),
    job('other-company', 3, { companyId: 'company-2', locations: [at('1861060')] }),
  ]);
  const before = await f.reports.report('company-1');
  assert.deepEqual(before.hiringFootprint, {
    state: 'observed', source: 'geonames_place_countries_v1', sampleSize: 3,
    knownSampleSize: 2, unknownSampleSize: 1, countries: [{ code: 'CH', count: 2 }, { code: 'DE', count: 1 }],
  });
  assert.equal(before.provenance.sampleObservedFrom, iso(AT));
  assert.equal(before.scope.completeCompanyCoverage, false);

  f.setNow(AT + 1);
  const remaining = ['unmapped', 'recent', 'other-company'].map(id => JSON.parse(f.db.prepare('SELECT data_json FROM justup_jobs WHERE id=?').get(id).data_json))
    .map(row => ({ ...row, lastObserved: iso(AT + 1), active: true, reserved: false, hasContent: true, evidence: { source: 'jobseek_public', metadataFetchedAt: iso(AT + 1) } }));
  f.load(remaining, { observations: ['multiple', 'swiss'].map(id => ({ id, active: false, observedAt: iso(AT + 1), reserved: false })) });
  assert.deepEqual((await f.reports.report('company-1')).hiringFootprint, {
    state: 'unknown', source: 'geonames_place_countries_v1', sampleSize: 1,
    knownSampleSize: 0, unknownSampleSize: 1, countries: [],
  });
  f.setNow(AT + DAY_MS + 1);
  assert.deepEqual((await f.reports.report('company-1')).hiringFootprint, {
    state: 'unknown', source: 'geonames_place_countries_v1', sampleSize: 0,
    knownSampleSize: 0, unknownSampleSize: 0, countries: [],
  });
});

test('crossed one-sided salary observations keep their counts without a reversed band or lost role/source evidence', async t => {
  const f = fixture(t, [
    job('lower-only', 3, { occupation: { id: '1', name: 'Software Engineer' }, salary: { min: 100, max: null, currency: 'USD', period: 'year' } }),
    job('upper-only', 4, { salary: { min: null, max: 50, currency: 'USD', period: 'year' } }),
  ]);
  await publish(f, snapshotV2());
  const report = await f.reports.report('company-1');
  const salary = report.reportedSalaries;
  assert.equal(salary.groups.some(group => group.min !== null && group.max !== null && group.min > group.max), false);
  assert.deepEqual(salary, { state: 'available', sampleSize: 2, reportedSampleSize: 2, groupedSampleSize: 2,
    incompleteSampleSize: 0, unknownSampleSize: 0,
    groups: [{ currency: 'USD', period: 'year', sampleSize: 2, min: null, max: null }] });
  assert.deepEqual(report.hiringRoles, { state: 'available', sampleSize: 2, labelledSampleSize: 1, unknownSampleSize: 1,
    items: [{ id: 'software-engineering', name: 'Software Engineering', count: 1 }] });
  assert.equal(report.sourceChecks.state, 'available');
  assert.equal(report.sourceChecks.items[0].publicLink.url, 'https://careers.example.com/team/jobs');
  assert.equal(report.hiringHistory.state, 'available');
  assert.deepEqual(report.hiringHistory.points.map(point => point.newListings), [1, 2]);
});

test('salary grouping retains ordered ranges, individual one-sided bounds and exact unit/missingness counts', async t => {
  const f = fixture(t, [
    job('range-one', 3, { salary: { min: 100, max: 200, currency: 'USD', period: 'year' } }),
    job('range-two', 3, { salary: { min: 90, max: 300, currency: 'USD', period: 'year' } }),
    job('lower-only', 3, { salary: { min: 10, max: null, currency: 'EUR', period: 'hour' } }),
    job('upper-only', 3, { salary: { min: null, max: 50, currency: 'USD', period: 'hour' } }),
    job('month', 3, { salary: { min: 5, max: 8, currency: 'USD', period: 'month' } }),
    job('missing-currency', 3, { salary: { min: 1, max: 2, currency: null, period: 'year' } }),
    job('missing-period', 3, { salary: { min: 1, max: 2, currency: 'USD', period: null } }),
    job('reversed', 3, { salary: { min: 200, max: 100, currency: 'USD', period: 'year' } }),
    job('no-bounds', 3, { salary: { min: null, max: null, currency: 'USD', period: 'year' } }),
    job('no-salary'),
  ]);
  assert.deepEqual((await f.reports.report('company-1')).reportedSalaries, {
    state: 'available', sampleSize: 10, reportedSampleSize: 8, groupedSampleSize: 5, incompleteSampleSize: 3, unknownSampleSize: 2,
    groups: [
      { currency: 'EUR', period: 'hour', sampleSize: 1, min: 10, max: null },
      { currency: 'USD', period: 'hour', sampleSize: 1, min: null, max: 50 },
      { currency: 'USD', period: 'month', sampleSize: 1, min: 5, max: 8 },
      { currency: 'USD', period: 'year', sampleSize: 2, min: 90, max: 300 },
    ],
  });
});

test('published frozen history stays attributable after 24 hours and closures do not rewrite historical activity', async t => {
  const f = fixture(t); await publish(f);
  const report = await f.reports.report('company-1');
  assert.equal(report.monitoringSince, '2026-09-01T00:00:00.000Z');
  assert.equal(report.hiringHistory.state, 'available');
  assert.deepEqual(report.hiringHistory.points.map(value => value.newListings), [1, 2]);
  assert.equal(report.provenance.history.asOf, END); assert.notEqual(report.asOf, END);
  assert.equal(report.freshness.history, 'fresh');
  f.load([], { observations: [{ id: 'visible', active: false, observedAt: iso(AT + 1), reserved: false }], verifiedAt: iso(AT + 1) });
  assert.deepEqual((await f.reports.report('company-1')).hiringHistory.points.map(value => value.newListings), [1, 2]);
  assert.equal((await f.reports.report('company-1')).hiringRoles.sampleSize, 0);
  f.setNow(Date.parse(END) + 8 * DAY_MS);
  assert.equal((await f.reports.report('company-1')).freshness.history, 'stale');
  assert.deepEqual((await f.reports.report('company-1')).hiringHistory.points.map(value => value.newListings), [1, 2]);
  for (const forbidden of ['closed-historical-listing', 'historical-listing-two', 'private-source-scope', 'rev-1', 'snapshot_json']) assert.equal(JSON.stringify(report).includes(forbidden), false);
});

test('published v1 and v2 retain the same activity and their original immutable snapshot hashes',async t=>{
  const first=fixture(t),second=fixture(t),v1=snapshot(),v2=snapshotV2();
  await publish(first,v1);await publish(second,v2);
  const before=first.db.prepare('SELECT snapshot_json,snapshot_sha256 FROM hiring_wire_editions').get();
  assert.equal(before.snapshot_sha256,digest(v1));assert.deepEqual(JSON.parse(before.snapshot_json),v1);
  const older=await first.reports.report('company-1'),newer=await second.reports.report('company-1');
  assert.deepEqual(newer.hiringHistory,older.hiringHistory);assert.equal(newer.monitoringSince,older.monitoringSince);
  assert.deepEqual(older.sourceChecks,{state:'unavailable',items:[{publicLink:null,trackedSince:v1.scopes[0].trackedSince,lastVerifiedAt:END}]});
  assert.deepEqual(newer.sourceChecks,{state:'available',items:[{publicLink:v2.scopes[0].publicLink,trackedSince:v2.scopes[0].trackedSince,lastVerifiedAt:END}]});
  assert.equal(newer.provenance.history.sourceVersion,'jobseek-coverage-v2');
  assert.equal(newer.provenance.history.sha256,digest(v2));
  assert.deepEqual(first.db.prepare('SELECT snapshot_json,snapshot_sha256 FROM hiring_wire_editions').get(),before);
});

test('malformed v2 approval metadata makes published history unavailable even with a matching stored hash',async t=>{
  for(const change of [
    value=>delete value.scopes[0].publicLink,
    value=>value.scopes[0].publicLink.status='pending',
    value=>value.scopes[0].publicLink.url='https://private.internal/secret',
    value=>value.scopes[0].publicLink.provenance='inferred',
    value=>value.scopes[0].publicLink.approvedAt=iso(Date.parse(value.generatedAt)+1),
    value=>value.sourceVersion='jobseek-coverage-v3'
  ]) {
    const f=fixture(t),value=snapshotV2();await publish(f,value);change(value);
    f.db.exec('DROP TRIGGER hiring_wire_published_immutable; DROP TRIGGER hiring_wire_period_immutable; DROP TRIGGER hiring_wire_snapshot_immutable;');
    f.db.prepare('UPDATE hiring_wire_editions SET snapshot_json=?,snapshot_sha256=?').run(JSON.stringify(value),digest(value));
    const report=await f.reports.report('company-1');
    assert.equal(report.hiringHistory.state,'unavailable');assert.equal(report.provenance.history,null);
    assert.deepEqual(report.sourceChecks,{state:'unavailable',items:[]});
    assert.equal(report.monitoringSince,null);assert.equal(report.hiringRoles.sampleSize,1);
    assert.equal(JSON.stringify(report).includes('private.internal'),false);
  }
});

test('multi-board links retain a post-cutoff scope reset without losing attributable history',async t=>{
  const f=fixture(t),value=snapshotV2();
  const resetAt=iso(Date.parse(END)+30*60_000);
  value.scopes.push({...structuredClone(value.scopes[0]),id:'second-private-scope',revision:'new-private-revision',
    publicLink:null,trackedSince:resetAt,lastVerifiedAt:null,
    coverage:[{start:'2026-10-12T00:00:00.000Z',end:END,state:'unknown'}]});
  await publish(f,value);
  const report=await f.reports.report('company-1');
  assert.deepEqual(report.sourceChecks,{state:'partial',items:[
    {publicLink:value.scopes[0].publicLink,trackedSince:'2026-09-01T00:00:00.000Z',lastVerifiedAt:END},
    {publicLink:null,trackedSince:resetAt,lastVerifiedAt:null}
  ]});
  assert.equal(report.hiringHistory.state,'partial');
  assert.deepEqual(report.hiringHistory.points.map(point=>point.newListings),[null,null]);
  assert.deepEqual(report.hiringHistory.points.map(point=>[point.observedListings,point.completeScopeCount]),[[1,1],[2,1]]);
  assert.equal(report.hiringHistory.points[0].reasons.includes('new_scope'),true);
  assert.equal(report.hiringHistory.points[1].reasons.includes('new_scope'),true);
  assert.equal(JSON.stringify(report.sourceChecks).includes('employer.example'),false);
  assert.equal(JSON.stringify(report).includes('second-private-scope'),false);
  assert.equal(JSON.stringify(report).includes('new-private-revision'),false);
  // Later in-memory source edits cannot relabel or repair a published snapshot.
  value.scopes[0].publicLink.url='https://careers.example.com/reassigned/jobs';
  assert.equal((await f.reports.report('company-1')).sourceChecks.items[0].publicLink.url,'https://careers.example.com/team/jobs');
  f.setNow(Date.parse(END)+8*DAY_MS);
  assert.equal((await f.reports.report('company-1')).freshness.history,'stale');
  assert.deepEqual((await f.reports.report('company-1')).sourceChecks,report.sourceChecks);
});

test('available approved links do not assert a successful check or complete history',async t=>{
  const f=fixture(t),value=snapshotV2();
  value.scopes.push({...structuredClone(value.scopes[0]),id:'unverified-scope',lastVerifiedAt:null,
    publicLink:{...value.scopes[0].publicLink,url:'https://ats.example.org/openings',provenance:'ats-careers',approvedAt:value.generatedAt},
    coverage:[{start:'2026-10-12T00:00:00.000Z',end:END,state:'unknown'}]});
  await publish(f,value);
  const report=await f.reports.report('company-1');
  assert.equal(report.sourceChecks.state,'available');assert.equal(report.sourceChecks.items[1].lastVerifiedAt,null);
  assert.equal(report.sourceChecks.items[1].publicLink.approvedAt,value.generatedAt);
  assert.equal(report.hiringHistory.state,'partial');
});

test('v2 with no approved links keeps attributable counts and explicit unavailable link evidence',async t=>{
  const f=fixture(t),value=snapshotV2();value.scopes[0].publicLink=null;await publish(f,value);
  const report=await f.reports.report('company-1');
  assert.equal(report.sourceChecks.state,'unavailable');assert.equal(report.sourceChecks.items[0].publicLink,null);
  assert.equal(report.hiringHistory.state,'available');assert.equal(report.provenance.history.sha256,digest(value));
});

test('zero newly observed listings is reported only for an explicitly complete historical period', async t => {
  const f = fixture(t), value = snapshot(); value.postings.shift(); await publish(f, value);
  const points = (await f.reports.report('company-1')).hiringHistory.points;
  assert.deepEqual(points.map(value => value.newListings), [0, 2]);
  assert.equal(points[0].state, 'complete');
});

test('interrupted and new scopes retain observed activity with unknown full counts instead of zero', async t => {
  const f = fixture(t), value = snapshot();
  value.scopes.push({ ...structuredClone(value.scopes[0]), id: 'new-scope', trackedSince: '2026-10-20T00:00:00.000Z', coverage: [{ start: '2026-10-20T00:00:00.000Z', end: END, state: 'interrupted' }] });
  await publish(f, value);
  const report = await f.reports.report('company-1');
  assert.equal(report.hiringHistory.state, 'partial');
  assert.deepEqual(report.hiringHistory.points.map(value => [value.newListings, value.observedListings, value.completeScopeCount, value.scopeCount]), [[null, 1, 1, 2], [null, 2, 1, 2]]);
  assert(report.hiringHistory.points[0].reasons.includes('new_scope'));
  assert(report.hiringHistory.points[1].reasons.includes('interrupted_scope'));
});

test('a kept report shows a published edition at once and drops a removed one', async t => {
  const f = fixture(t), history = async () => (await f.reports.report('company-1')).provenance.history?.sha256 ?? null;
  assert.equal(await history(), null); await publish(f); assert.equal(await history(), digest(snapshot()));
  const kept = await f.reports.report('company-1'); assert.equal(await f.reports.report('company-1'), kept, 'served from memory meanwhile');
  f.db.exec('DELETE FROM hiring_wire_editions'); assert.equal(await history(), null);
  assert.equal((await f.reports.report('company-1')).sourceChecks.state, 'unavailable');
});

test('a kept report says when its edition turns a week old', async t => {
  const f = fixture(t), end = Date.parse(END), freshness = async () => (await f.reports.report('company-1')).freshness; await publish(f);
  const last = end + 7 * DAY_MS - 1, seen = job('visible'); f.setNow(last);
  f.load([{ ...seen, lastObserved: iso(last), evidence: { ...seen.evidence, metadataFetchedAt: iso(last) } }]);
  assert.deepEqual(await freshness(), { listings: 'fresh', history: 'fresh' });
  f.setNow(end + 7 * DAY_MS); assert.deepEqual(await freshness(), { listings: 'fresh', history: 'stale' });
});

test('an edition that changes while a report is computed discards that report', async t => {
  const f = fixture(t); await publish(f); let reads = 0;
  const feed = { ...f.feed, companyJobs: (...args) => { if (++reads === 1) f.db.exec('DELETE FROM hiring_wire_editions'); return f.feed.companyJobs(...args); } };
  const report = await createCompanyReports({ db: f.db, feed, now: f.now }).report('company-1');
  assert.equal(reads, 2); assert.equal(report.provenance.history, null);
});

test('source hash, publication order, pending state and future observations fail closed without losing current facts', async t => {
  for (const column of ['hash', 'period', 'publication', 'pending', 'future']) await t.test(column, async t => {
    const f = fixture(t); await publish(f);
    f.db.exec('DROP TRIGGER hiring_wire_published_immutable; DROP TRIGGER hiring_wire_period_immutable; DROP TRIGGER hiring_wire_snapshot_immutable;');
    if (column === 'hash') f.db.prepare("UPDATE hiring_wire_editions SET snapshot_sha256=?").run('0'.repeat(64));
    if (column === 'period') f.db.exec("UPDATE hiring_wire_editions SET period_id='2026-10-19'");
    if (column === 'publication') f.db.prepare('UPDATE hiring_wire_editions SET published_at=?').run(Date.parse(END));
    if (column === 'pending') f.db.exec("UPDATE hiring_wire_editions SET status='pending'");
    if (column === 'future') f.setNow(Date.parse(END) + 30 * 60_000);
    const report = await f.reports.report('company-1');
    assert.equal(report.hiringHistory.state, 'unavailable'); assert.equal(report.monitoringSince, null);
    assert.equal(report.provenance.history, null);
    if (column !== 'future') assert.equal(report.hiringRoles.sampleSize, 1);
  });
});

test('the scheduled ingest preserves source reports separately from a request sharing its official host', async t => {
  const f = fixture(t, []), id = listRequestedCompany(f, { name: 'Example', domain: 'employer.example', websiteUrl: 'https://employer.example/', evidenceUrls: ['https://employer.example/about'] });
  ensureOwner(f.db, 'synthetic-owner');
  const reading = createReadingPreferencesService({ db: f.db, feed: f.feed, now: f.now, ownerAuthority: owner => ({ account: { id: owner }, access: { fullAccess: true } }) });
  reading.followAcceptedCompany('synthetic-owner', id);
  const source = createFakeSource({ jobs: [sourceDocument('posting-1', AT - 3 * DAY_MS, { company_id: 'company-1', last_seen_at: AT / 1000 })],
    companies: [{ id: 'company-1', name: 'Example', slug: 'example', website: 'https://employer.example/' }] });
  await runIngest({ store: f.store, now: f.now, client: createSourceClient({ ...FAKE_SOURCE, fetch: source.fetch, now: f.now, sleep: async () => {} }) });
  assert.equal(f.feed.company('company-1').id, 'company-1'); assert.equal(f.feed.companies().items.length, 2);
  assert.equal(reading.follows('synthetic-owner').items[0].companyId, id);
  assert.equal(f.db.prepare('SELECT company_id FROM justup_jobs').get().company_id, 'company-1');
  await publish(f);
  assert.equal((await f.reports.report('company-1')).companyId, 'company-1'); assert.equal((await f.reports.report('company-1')).hiringHistory.state, 'available');
  assert.equal((await f.reports.report(id)).hiringHistory.state, 'unavailable');assert.equal((await f.reports.report(id)).hiringRoles.sampleSize,0);
});

test('report HTTP reads are public and cookie-independent while private scopes and writes are denied', async t => {
  const f = fixture(t), server = createServer(createHandler({ auth: { session: () => null }, feed: f.feed, services: [f.reports], now: f.now, config: { allowedOrigin: 'https://preview.example' } }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const url = `http://127.0.0.1:${server.address().port}/api/v1/companies/company-1/report`;
  const response = await fetch(url); assert.equal(response.status, 200); assert.equal(response.headers.get('set-cookie'), null);
  assert.equal((await response.json()).companyId, 'company-1');
  assert.equal((await fetch(url + '?scope=followed')).status, 400);
  assert.equal((await fetch(url.replace('company-1', 'absent'))).status, 404);
  assert.notEqual((await fetch(url, { method: 'POST' })).status, 200);
  assert.equal(f.db.prepare('SELECT count(*) n FROM justup_requested_companies').get().n, 0);
});
