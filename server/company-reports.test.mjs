// Public report contracts: real SQLite and imports with synthetic listings;
// no external requests or native inference.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { openStore, DAY_MS } from './store.mjs';
import { createFeed } from './feed.mjs';
import { createReadingPreferencesService } from './reading-preferences.mjs';
import { createCompanyReports } from './company-reports.mjs';
import { createHandler } from './http.mjs';

const AT = Date.parse('2026-11-01T12:00:00.000Z'), iso = at => new Date(at).toISOString();
function job(id, age = 3, fields = {}) {
  return { id, companyId: 'company-1', companyName: 'Example', companySlug: 'example', title: 'Engineer',
    sourceUrl: `https://employer.example/jobs/${id}`, firstObserved: iso(AT - age * DAY_MS), lastObserved: null,
    active: true, reserved: false, hasContent: true, locales: [], locations: [], employmentTypes: [], seniority: null,
    salary: null, bodyText: null, evidence: { source: 'jobseek_public', metadataFetchedAt: iso(AT), bodyFetchedAt: null,
      bodyUrl: null, bodySha256: null, textSha256: null, normalizationVersion: 1, bodyBytes: 0, truncated: false }, ...fields };
}
function fixture(t, jobs = [job('visible')]) {
  const store = openStore(); t.after(() => store.close()); let at = AT;
  const now = () => at, feed = createFeed({ db: store.db, now, cursorSecret: 'x'.repeat(32) });
  const load = (rows, extra = {}) => store.importSnapshot({ schemaVersion: 1, snapshotAt: iso(at), verifiedAt: iso(at), jobs: rows, observations: [], unknownIds: [], ...extra });
  load(jobs);
  return { store, db: store.db, feed, load, now, setNow: value => { at = value; }, reports: createCompanyReports({ feed, now }) };
}
test('current snapshot supports sampled roles and separate salary units without hidden jobs', t => {
  const f = fixture(t, [job('visible-usd', 3, { occupation: { id: '23', name: 'Developer' }, salary: { min: 100, max: 200, currency: 'USD', period: 'year' } }),
    job('visible-eur', 4, { salary: { min: 10, max: null, currency: 'EUR', period: 'hour' } }),
    job('visible-month', 5, { occupation: { id: '23', name: 'Developer' }, salary: { min: 5, max: 8, currency: 'USD', period: 'month' } }),
    job('missing-unit', 6, { salary: { min: 30, max: 40, currency: null, period: 'year' } }),
    job('unlabelled', 7), job('hidden-latest', 1, { occupation: { id: 'secret-role', name: 'Restricted title' }, salary: { min: 999, max: 999, currency: 'PRIVATE', period: 'secret' } })]);
  const report = f.reports.report('company-1');
  assert.deepEqual(report.hiringRoles, { state: 'available', sampleSize: 5, labelledSampleSize: 2, unknownSampleSize: 3, items: [{ id: '23', name: 'Developer', count: 2 }] });
  assert.equal(report.reportedSalaries.reportedSampleSize, 4); assert.equal(report.reportedSalaries.incompleteSampleSize, 1);
  assert.equal(report.reportedSalaries.unknownSampleSize, 1);
  assert.deepEqual(report.reportedSalaries.groups.map(value => [value.currency, value.period, value.min, value.max]), [['EUR', 'hour', 10, null], ['USD', 'month', 5, 8], ['USD', 'year', 100, 200]]);
  assert.equal(report.scope.completeCompanyCoverage, false);
  assert.equal(report.provenance.importVerifiedAt, iso(AT));
  assert.equal(report.provenance.sampleObservedFrom, iso(AT));
  for (const forbidden of ['hidden-latest', 'Restricted title', 'secret-role', 'PRIVATE', 'bodyText', 'positionsTotal', 'headquarters']) assert.equal(JSON.stringify(report).includes(forbidden), false);
  f.setNow(AT + DAY_MS);
  assert.equal(f.reports.report('company-1').hiringRoles.state, 'unavailable');
  assert.equal(f.reports.report('company-1').provenance.sampleObservedThrough, null);
});

test('experience and workplace summaries count only structured labels on eligible public company listings', t => {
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
  const report = f.reports.report('company-1');
  assert.deepEqual(report.experienceMix, { state: 'available', sampleSize: 6, labelledSampleSize: 4, unknownSampleSize: 2,
    items: [{ min: 5, max: null, count: 2 }, { min: null, max: 2, count: 1 }, { min: 2.5, max: 4, count: 1 }] });
  assert.deepEqual(report.workplaceMix, { state: 'available', sampleSize: 6, labelledSampleSize: 3, unknownSampleSize: 3,
    items: [{ mode: 'hybrid', count: 1 }, { mode: 'onsite', count: 1 }, { mode: 'remote', count: 2 }] });
  f.setNow(AT + DAY_MS);
  const stale = f.reports.report('company-1');
  assert.deepEqual(stale.experienceMix, { state: 'unavailable' });
  assert.deepEqual(stale.workplaceMix, { state: 'unavailable' });
});

test('hiring footprint counts direct country IDs only in eligible public company listings', t => {
  const country = id => ({ id, name: null, workplace: 'remote', geoType: 'country' });
  const switzerland = country('2658434'), germany = country('2921044');
  const f = fixture(t, [
    job('multiple', 3, { locations: [switzerland, switzerland, germany] }),
    job('swiss', 4, { locations: [switzerland] }),
    job('unmapped', 5, { locales: ['fr'], locations: [country('1'), { ...switzerland, geoType: 'city' }, { id: '2658434', geoType: 'macro' }] }),
    job('recent', 1, { locations: [country('6252001')] }),
    job('other-company', 3, { companyId: 'company-2', locations: [country('1861060')] }),
  ]);
  const before = f.reports.report('company-1');
  assert.deepEqual(before.hiringFootprint, {
    state: 'observed', source: 'jobseek_direct_country_locations_v1', sampleSize: 3,
    knownSampleSize: 2, unknownSampleSize: 1, countries: [{ code: 'CH', count: 2 }, { code: 'DE', count: 1 }],
  });
  assert.equal(before.provenance.sampleObservedFrom, iso(AT));
  assert.equal(before.scope.completeCompanyCoverage, false);

  f.setNow(AT + 1);
  f.load([], { observations: ['multiple', 'swiss'].map(id => ({ id, active: false, observedAt: iso(AT + 1), reserved: false })) });
  assert.deepEqual(f.reports.report('company-1').hiringFootprint, {
    state: 'unknown', source: 'jobseek_direct_country_locations_v1', sampleSize: 1,
    knownSampleSize: 0, unknownSampleSize: 1, countries: [],
  });
  f.setNow(AT + DAY_MS + 1);
  assert.deepEqual(f.reports.report('company-1').hiringFootprint, {
    state: 'unknown', source: 'jobseek_direct_country_locations_v1', sampleSize: 0,
    knownSampleSize: 0, unknownSampleSize: 0, countries: [],
  });
});

test('crossed one-sided salary observations keep their counts without a reversed band or lost role evidence', t => {
  const f = fixture(t, [
    job('lower-only', 3, { occupation: { id: '23', name: 'Developer' }, salary: { min: 100, max: null, currency: 'USD', period: 'year' } }),
    job('upper-only', 4, { salary: { min: null, max: 50, currency: 'USD', period: 'year' } }),
  ]);
  const report = f.reports.report('company-1');
  const salary = report.reportedSalaries;
  assert.equal(salary.groups.some(group => group.min !== null && group.max !== null && group.min > group.max), false);
  assert.deepEqual(salary, { state: 'available', sampleSize: 2, reportedSampleSize: 2, groupedSampleSize: 2,
    incompleteSampleSize: 0, unknownSampleSize: 0,
    groups: [{ currency: 'USD', period: 'year', sampleSize: 2, min: null, max: null }] });
  assert.deepEqual(report.hiringRoles, { state: 'available', sampleSize: 2, labelledSampleSize: 1, unknownSampleSize: 1,
    items: [{ id: '23', name: 'Developer', count: 1 }] });
});

test('salary grouping retains ordered ranges, individual one-sided bounds and exact unit/missingness counts', t => {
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
  assert.deepEqual(f.reports.report('company-1').reportedSalaries, {
    state: 'available', sampleSize: 10, reportedSampleSize: 8, groupedSampleSize: 5, incompleteSampleSize: 3, unknownSampleSize: 2,
    groups: [
      { currency: 'EUR', period: 'hour', sampleSize: 1, min: 10, max: null },
      { currency: 'USD', period: 'hour', sampleSize: 1, min: null, max: 50 },
      { currency: 'USD', period: 'month', sampleSize: 1, min: 5, max: 8 },
      { currency: 'USD', period: 'year', sampleSize: 2, min: 90, max: 300 },
    ],
  });
});

test('actual offline importer preserves source reports separately from a request sharing its official host', t => {
  const f = fixture(t, []), id = f.feed.publishCompany({ name: 'Example', domain: 'employer.example', websiteUrl: 'https://employer.example/', evidenceUrls: ['https://employer.example/about'] });
  const reading = createReadingPreferencesService({ db: f.db, feed: f.feed, now: f.now, ownerAuthority: owner => ({ account: { id: owner }, access: { fullAccess: true } }) });
  reading.followAcceptedCompany('synthetic-owner', id);
  const process = spawnSync('python3', ['-c', `import importlib.util,json
spec=importlib.util.spec_from_file_location('fixture','scripts/test_import_jobs.py')
module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
source=module.FakeSource([module.posting()],companies=[{'id':'company-1','website':'https://employer.example/'}])
print(json.dumps(module.IMPORT.import_snapshot(source,'2026-11-01T12:00:00.000Z',max_jobs=1,now=module.NOW+module.timedelta(hours=20))))`], { encoding: 'utf8', maxBuffer: 65_536 });
  assert.equal(process.status, 0); f.store.importSnapshot(JSON.parse(process.stdout));
  assert.equal(f.feed.company('company-1').id, 'company-1'); assert.equal(f.feed.companies().items.length, 2);
  assert.equal(reading.follows('synthetic-owner').items[0].companyId, id);
  assert.equal(f.db.prepare('SELECT company_id FROM job_source_identities').get().company_id, 'company-1');
  assert.equal(f.reports.report('company-1').companyId, 'company-1');
  assert.equal(f.reports.report('company-1').hiringRoles.sampleSize, 1);
  assert.equal(f.reports.report(id).hiringRoles.sampleSize,0);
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
