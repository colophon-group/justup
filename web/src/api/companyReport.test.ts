import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeCompany, decodeCompanyReport } from './decode.ts';
import { ApiClient } from './client.ts';
// @ts-expect-error Real producer/store boundary is exercised without a browser or provider.
import { openStore } from '../../../server/store.mjs';
// @ts-expect-error Real public feed supplies the actual retained sample.
import { createFeed } from '../../../server/feed.mjs';
// @ts-expect-error Real report compiler proves the projection matches current structured evidence.
import { createCompanyReports } from '../../../server/company-reports.mjs';
// @ts-expect-error The browser fixtures are untyped JavaScript shared with Playwright.
import { companyReportSample, emptySampleCompanyReport, fullCompanyReport, hiringFootprintSample, manyRolesCompanyReport, noAnnualSalaryCompanyReport, pendingCompanyReport, sourceOnlyCompanyReport, staleCompanyReport, staleCoveredCompanyReport, thinCompanyReport, shortHistoryCompanyReport, unavailableSampleCompanyReport } from '../../../tests/browser/company-report-fixture.mjs';

type Raw = Record<string, any>;
const ID = 'library';
const sourceOnly = (): Raw => sourceOnlyCompanyReport(ID);
const sampled = (): Raw => ({ ...companyReportSample(ID), sourceChecks: sourceOnly().sourceChecks });
const full = (): Raw => fullCompanyReport(ID);
const decode = (value: unknown) => decodeCompanyReport(value, ID);
const LAYOUT = ['reportState', 'fileNumber', 'listingActivity', 'roleSalaries', 'skills'];
const iso = (at: number) => new Date(at).toISOString();
const at = Date.parse(sampled().asOf);

test('approved report links retain attributable dates without unknown private report fields', () => {
  const value = decode({ ...sourceOnly(), privateScopeId: 'PRIVATE_CANARY' });
  assert.equal(value.sourceChecks.items[0]?.publicLink?.url, 'https://careers.example.com/jobs');
  assert.equal(value.sourceChecks.items[1]?.lastVerifiedAt, null);
  assert.equal(Object.hasOwn(value, 'privateScopeId'), false);
  assert.deepEqual(decode({ ...sourceOnly(), sourceChecks: { state: 'unavailable', items: [] } }).sourceChecks.items, []);
});
test('unapproved, unsafe or inconsistent report evidence cannot supply a career link', () => {
  const cases: [string, (v: Raw) => void][] = [
    ['other company', v => { v.companyId = 'another'; }],
    ['pending link', v => { v.sourceChecks.items[0].publicLink.status = 'pending'; }],
    ['inferred link', v => { v.sourceChecks.items[0].publicLink.provenance = 'inferred'; }],
    ['private address', v => { v.sourceChecks.items[0].publicLink.url = 'https://127.0.0.1/private'; }],
    ['link with a query', v => { v.sourceChecks.items[0].publicLink.url = 'https://careers.example.com/jobs?secret=x'; }],
    ['approval after the report', v => { v.sourceChecks.items[0].publicLink.approvedAt = '2026-11-02T00:00:00Z'; }],
    ['impossible check date', v => { v.sourceChecks.items[0].lastVerifiedAt = '2026-02-30T00:00:00Z'; }],
    ['state above the evidence', v => { v.sourceChecks.state = 'available'; }],
  ];
  for (const [label, change] of cases) { const raw = sourceOnly(); change(raw); assert.throws(() => decode(raw), label); }
});
test('valid producer scope counts remain supported through the 2000-scope contract limit', () => {
  const item = sourceOnly().sourceChecks.items[0];
  const withScopes = (length: number) => ({ ...sourceOnly(), sourceChecks: { state: 'available', items: Array.from({ length }, () => item) } });
  for (const size of [1001, 2000]) assert.equal(decode(withScopes(size)).sourceChecks.items.length, size);
  assert.throws(() => decode(withScopes(2001)));
});

test('hiring footprint is bound to the same public sample and rejects contradictory evidence', () => {
  const footprint = hiringFootprintSample, raw = { ...sampled(), hiringFootprint: footprint };
  const decoded = decode(raw);
  assert.deepEqual(decoded.hiringFootprint, footprint);
  assert.deepEqual(decode(decoded), decoded);
  for (const override of [
    { source: 'company_headquarters' }, { state: 'unknown' }, { sampleSize: 5 },
    { unknownSampleSize: 2 }, { countries: [] }, { countries: [{ code: 'CH', count: 1 }] },
    { countries: [{ code: 'CH', count: 4 }] }, { countries: [{ code: 'ch', count: 3 }] }, { countries: [{ code: 'ZZ', count: 3 }] },
    { countries: [{ code: 'CH', count: 2 }, { code: 'CH', count: 1 }] },
  ]) assert.throws(() => decode({ ...raw, hiringFootprint: { ...footprint, ...override } }), JSON.stringify(override));
  assert.throws(() => decode({ ...sourceOnly(), hiringFootprint: footprint }));
  assert.throws(() => decode({ ...raw, freshness: { listings: 'unavailable' },
    hiringRoles: { state: 'unavailable' }, reportedSalaries: { state: 'unavailable' } }));
});
test('listing mixes validate experience bounds, workplace overlap and the same public sample', () => {
  const experienceMix = { ...full().experienceMix, items: [{ min: 2, max: 3, count: 3 }, { min: null, max: 2.5, count: 1 }] };
  // Six mode counts over five labelled listings: one listing reports two modes.
  const workplaceMix = { ...full().workplaceMix, labelledSampleSize: 5, unknownSampleSize: 1 };
  const [remote] = workplaceMix.items;
  const raw = { ...sampled(), experienceMix, workplaceMix };
  const decoded = decode(raw);
  assert.deepEqual(decoded.experienceMix, experienceMix);
  assert.deepEqual(decoded.workplaceMix, workplaceMix);
  assert.deepEqual(decode(decoded), decoded);
  for (const override of [
    { workplaceMix: undefined }, { workplaceMix: { ...workplaceMix, state: 'unavailable' } },
    { workplaceMix: { ...workplaceMix, sampleSize: 5 } },
    { workplaceMix: { ...workplaceMix, items: [] } },
    { workplaceMix: { ...workplaceMix, items: [{ mode: 'inferred', count: 5 }] } },
    { workplaceMix: { ...workplaceMix, items: [{ mode: 'remote', count: 6 }] } },
    { workplaceMix: { ...workplaceMix, items: [remote, remote, remote] } },
    { experienceMix: { ...experienceMix, items: [{ min: 5, max: 2, count: 4 }] } },
    { experienceMix: { ...experienceMix, items: [{ min: null, max: 99, count: 4 }] } },
    { experienceMix: { ...experienceMix, items: [{ min: null, max: null, count: 4 }] } },
    { experienceMix: { ...experienceMix, items: [{ min: 1, max: 2, count: 2 }] } },
  ]) assert.throws(() => decode({ ...raw, ...override }), JSON.stringify(override));
  assert.throws(() => decode({ ...sourceOnly(), experienceMix, workplaceMix }));
});

test('current report keeps exact role/sample denominators and separate currency-period bounds without private history', () => {
  const raw: Raw = { ...sampled(), privateScopeId: 'PRIVATE_CANARY' };
  raw.provenance.history = { privateSourceId: 'PRIVATE_HISTORY_CANARY' }; raw.freshness.history = 'unavailable';
  const value = decode(raw);
  assert.deepEqual(value.hiringRoles, raw.hiringRoles);
  assert.deepEqual(value.reportedSalaries, raw.reportedSalaries);
  assert.equal(value.provenance?.sampleObservedFrom, raw.provenance.sampleObservedFrom);
  assert.equal(value.scope?.completeCompanyCoverage, false);
  assert.deepEqual(value.freshness, { listings: 'fresh' });
  assert.equal(Object.hasOwn(value.provenance!, 'history'), false);
  assert.doesNotMatch(JSON.stringify(value), /PRIVATE_HISTORY_CANARY|PRIVATE_CANARY/);
  assert.deepEqual(decode(value), value, 'Public hydration revalidation preserves the same projection');
});
test('an explicit empty current sample stays a sample and missing analytics do not become default zeroes', () => {
  const value = decode(emptySampleCompanyReport(ID));
  assert.ok(value.hiringRoles?.state === 'available');
  assert.equal(value.hiringRoles.sampleSize, 0);
  const bare = decode(sourceOnly());
  for (const field of ['provenance', 'scope', 'freshness', 'hiringRoles', 'reportedSalaries']) assert.equal(Object.hasOwn(bare, field), false);
});
test('unavailable current evidence discards stale numeric claims while preserving approved career links', () => {
  const raw = sampled(); raw.freshness.listings = 'unavailable'; raw.hiringRoles.state = 'unavailable'; raw.reportedSalaries.state = 'unavailable';
  const value = decode(raw);
  assert.deepEqual(value.hiringRoles, { state: 'unavailable' }); assert.deepEqual(value.reportedSalaries, { state: 'unavailable' });
  assert.equal(value.sourceChecks.items[0]?.publicLink?.url, raw.sourceChecks.items[0].publicLink.url);
  assert.deepEqual(decode(value), value);
});
test('unknown aggregate bounds retain reported group counts and units without numeric substitution', () => {
  const raw = sampled(); raw.reportedSalaries.groups[0].min = null; raw.reportedSalaries.groups[0].max = null;
  const value = decode(raw);
  assert.deepEqual(value.hiringRoles, raw.hiringRoles);
  assert.deepEqual(value.sourceChecks, decode(sourceOnly()).sourceChecks);
  assert.ok(value.reportedSalaries?.state === 'available');
  assert.deepEqual(value.reportedSalaries.groups[0], { currency: 'EUR', period: 'hour', sampleSize: 1, min: null, max: null });
  assert.equal(value.reportedSalaries.groupedSampleSize, 4); assert.equal(value.reportedSalaries.incompleteSampleSize, 1);
  assert.deepEqual(decode(value), value);
});
test('partial, inconsistent, unbounded or misleading current sample evidence is rejected', () => {
  const cases: [string, (v: Raw) => void][] = [
    ['partial analytics', v => { delete v.scope; }],
    ['missing provenance', v => { v.provenance.importGeneration = null; }],
    ['other source', v => { v.provenance.source = 'title_guess'; }],
    ['complete coverage', v => { v.scope.completeCompanyCoverage = true; }],
    ['wrong source window', v => { v.scope.firstObservedThrough = iso(at - 86_400_000); }],
    ['future import', v => { v.provenance.importVerifiedAt = iso(at + 1); }],
    ['future observation', v => { v.provenance.sampleObservedThrough = iso(at + 1); }],
    ['reversed observations', v => { v.provenance.sampleObservedThrough = iso(Date.parse(v.provenance.sampleObservedFrom) - 1); }],
    ['missing positive-sample observations', v => { v.provenance.sampleObservedFrom = null; v.provenance.sampleObservedThrough = null; }],
    ['invalid date', v => { v.scope.firstObservedFrom = '2026-02-30T00:00:00Z'; }],
    ['stale enum', v => { v.freshness.listings = 'stale'; }],
    ['contradictory freshness', v => { v.hiringRoles.state = 'unavailable'; }],
    ['unavailable numeric section', v => { v.freshness.listings = 'unavailable'; }],
    ['fractional denominator', v => { v.hiringRoles.sampleSize = 6.5; }],
    ['negative count', v => { v.hiringRoles.unknownSampleSize = -1; }],
    ['count over sweep bound', v => { v.hiringRoles.sampleSize = 200_001; }],
    ['role denominator', v => { v.hiringRoles.labelledSampleSize = 4; }],
    ['role count sum', v => { v.hiringRoles.items[0].count = 1; }],
    ['zero role group', v => { v.hiringRoles.items[0].count = 0; }],
    ['duplicate role identity', v => { v.hiringRoles.items.push({ ...v.hiringRoles.items[0] }); v.hiringRoles.labelledSampleSize = 5; v.hiringRoles.unknownSampleSize = 1; }],
    ['salary denominator differs', v => { v.reportedSalaries.sampleSize = 5; }],
    ['reported/unknown sum', v => { v.reportedSalaries.unknownSampleSize = 2; }],
    ['grouped/incomplete sum', v => { v.reportedSalaries.incompleteSampleSize = 2; }],
    ['salary group count sum', v => { v.reportedSalaries.groups[0].sampleSize = 2; }],
    ['duplicate salary units', v => { v.reportedSalaries.groups.push({ ...v.reportedSalaries.groups[0] }); v.reportedSalaries.groupedSampleSize = 5; v.reportedSalaries.incompleteSampleSize = 0; }],
    ['missing currency', v => { v.reportedSalaries.groups[0].currency = ''; }],
    ['missing period', v => { v.reportedSalaries.groups[0].period = ''; }],
    ['non-finite amount', v => { v.reportedSalaries.groups[0].min = Infinity; }],
    ['negative amount', v => { v.reportedSalaries.groups[0].min = -1; }],
    ['reversed amount', v => { v.reportedSalaries.groups[2].min = 150001; }],
    ['missing bound', v => { delete v.reportedSalaries.groups[0].max; }],
  ];
  for (const [label, change] of cases) { const raw = sampled(); change(raw); assert.throws(() => decode(raw), label); }
});

test('a full report carries every report element and survives hydration revalidation', () => {
  const raw = full(), value = decode(raw);
  assert.equal(value.reportState, 'current');
  assert.equal(value.fileNumber, 7);
  // The server's tracking start is not part of the browser report; "On record since" is the listing coverage start.
  assert.equal(Object.hasOwn(value, 'monitoringSince'), false);
  assert.deepEqual(value.listingActivity, raw.listingActivity);
  assert.equal(value.listingActivity?.daily.length, 371);
  assert.equal(value.listingActivity?.coveredFrom, '2025-09-27T00:00:00.000Z');
  assert.deepEqual(value.roleSalaries, raw.roleSalaries);
  assert.deepEqual(value.skills, raw.skills);
  for (const key of ['hiringRoles', 'reportedSalaries', 'experienceMix', 'workplaceMix', 'hiringFootprint'])
    assert.deepEqual(value[key as keyof typeof value], raw[key], key);
  assert.deepEqual(decode(value), value);
});

test('a weekly history sent by the server is not part of the browser report', () => {
  const value = decode({ ...full(), hiringHistory: { state: 'available', scopeCount: 1, points: [] } });
  assert.equal(Object.hasOwn(value, 'hiringHistory'), false);
  assert.equal(Object.hasOwn(value.provenance!, 'history'), false);
});

test('a pending report has its variant and file number and no numeric field, old or new', () => {
  const value = decode(pendingCompanyReport(ID));
  assert.equal(value.reportState, 'pending');
  assert.equal(value.fileNumber, 12);
  for (const section of ['hiringRoles', 'reportedSalaries', 'experienceMix', 'workplaceMix', 'hiringFootprint', 'listingActivity', 'roleSalaries', 'skills'])
    assert.throws(() => decode({ ...pendingCompanyReport(ID), [section]: full()[section] }), section);
  const sampled: Raw = { ...full(), reportState: 'pending' };
  for (const key of ['experienceMix', 'workplaceMix', 'hiringFootprint', 'listingActivity', 'roleSalaries', 'skills']) delete sampled[key];
  assert.throws(() => decode(sampled), 'current samples');
});

test('a stale report keeps whatever days it has; the state is the server\'s call', () => {
  const value = decode(staleCompanyReport(ID));
  assert.equal(value.reportState, 'stale');
  assert.deepEqual(value.listingActivity?.daily.slice(-3), [null, null, null]);
  assert.equal(decode({ ...full(), reportState: 'stale' }).reportState, 'stale');
  const raw = full(); raw.listingActivity.daily[370] = null;
  assert.equal(decode(raw).reportState, 'current');
});

test('a stale report can have every day covered', () => {
  const value = decode(staleCoveredCompanyReport(ID));
  assert.equal(value.reportState, 'stale');
  assert.ok(value.listingActivity!.daily.slice(-14).every(day => day !== null));
});

test('the stale report was last checked before its uncovered days', () => {
  const value = decode(staleCompanyReport(ID));
  const uncoveredFrom = Date.parse(value.listingActivity!.through) - 3 * 86_400_000;
  assert.ok(Date.parse(value.sourceChecks.items[0]!.lastVerifiedAt!) < uncoveredFrom);
});

test('the sample-state fixtures decode as the states the report shows', () => {
  const empty = decode(emptySampleCompanyReport(ID));
  assert.deepEqual([empty.hiringRoles?.state, empty.hiringRoles?.state === 'available' && empty.hiringRoles.sampleSize], ['available', 0]);
  assert.equal(empty.hiringFootprint?.state, 'unknown');
  assert.deepEqual(empty.roleSalaries, { state: 'available', period: 'year', currencies: [] });
  const unavailable = decode(unavailableSampleCompanyReport(ID));
  assert.equal(unavailable.reportState, 'current');
  assert.equal(unavailable.fileNumber, 7);
  assert.equal(unavailable.listingActivity?.daily.length, 371);
  for (const key of ['hiringRoles', 'reportedSalaries', 'experienceMix', 'workplaceMix', 'roleSalaries', 'skills'] as const)
    assert.deepEqual(unavailable[key], { state: 'unavailable' }, key);
  const unpaid = decode(noAnnualSalaryCompanyReport(ID));
  assert.ok(unpaid.reportedSalaries?.state === 'available' && unpaid.reportedSalaries.groups.every(group => group.period !== 'year'));
  assert.deepEqual(unpaid.roleSalaries, { state: 'available', period: 'year', currencies: [] });
  const many = decode(manyRolesCompanyReport(ID));
  assert.ok(many.roleSalaries?.state === 'available');
  assert.equal(many.roleSalaries.currencies[0]!.roles.length, 9);
  assert.ok(many.hiringFootprint?.state === 'observed' && many.hiringFootprint.countries.length === 7);
});

test('each section is withheld by itself, keeps the listing count and carries no figure', () => {
  const thin = (): Raw => thinCompanyReport(ID), value = decode({ ...thin(), hiringRoles: { ...thin().hiringRoles, items: [{ id: 'x', name: 'PRIVATE_CANARY', count: 1 }] } });
  const tooFew = { state: 'too_few', sampleSize: 4, minimum: 5 };
  for (const key of ['hiringRoles', 'experienceMix', 'workplaceMix', 'hiringFootprint'] as const) assert.deepEqual(value[key], tooFew, key);
  assert.deepEqual(value.reportedSalaries, { ...tooFew, reportedSampleSize: 2 });
  // Sections that know nothing stay as they are, whether or not the roles are withheld.
  const nothing = { state: 'available', sampleSize: 4, labelledSampleSize: 0, unknownSampleSize: 4, items: [] };
  const nowhere = { state: 'unknown', source: 'geonames_place_countries_v1', sampleSize: 4, knownSampleSize: 0, unknownSampleSize: 4, countries: [] };
  const roles = decode({ ...thin(), experienceMix: nothing, hiringFootprint: nowhere });
  assert.deepEqual([roles.hiringRoles, roles.experienceMix, roles.workplaceMix, roles.hiringFootprint], [tooFew, nothing, tooFew, nowhere]);
  assert.deepEqual(decode({ ...thin(), hiringRoles: nothing }).workplaceMix, tooFew);
  const cases: [string, (v: Raw) => void][] = [
    ['a sample of the minimum', v => { for (const key of ['hiringRoles', 'experienceMix', 'workplaceMix', 'hiringFootprint', 'reportedSalaries']) v[key] = { ...v[key], sampleSize: 5 }; }],
    ['no listing', v => { v.hiringRoles.sampleSize = 0; }],
    ['no minimum', v => { v.hiringRoles = { state: 'too_few', sampleSize: 4 }; }],
    ['another mix sample', v => { v.workplaceMix = { ...v.workplaceMix, sampleSize: 3 }; }],
    ['another country sample', v => { v.hiringFootprint = { ...v.hiringFootprint, sampleSize: 3 }; }],
    ['another salary sample', v => { v.reportedSalaries = { ...v.reportedSalaries, sampleSize: 3 }; }],
    ['more pay than listings', v => { v.reportedSalaries = { ...v.reportedSalaries, reportedSampleSize: 5 }; }],
    ['an unavailable mix', v => { v.workplaceMix = { state: 'unavailable' }; }],
    ['pay per role', v => { v.reportState = 'current'; v.roleSalaries = tooFew; }],
    ['skills', v => { v.reportState = 'current'; v.skills = tooFew; }],
  ];
  for (const [name, change] of cases) { const report = thin(); change(report); assert.throws(() => decode(report), /returned an invalid/, name); }
});

test('a short history holds only its covered days', () => {
  const value = decode(shortHistoryCompanyReport(ID));
  assert.equal(value.listingActivity?.daily.length, 10);
  assert.equal(value.listingActivity?.coveredFrom, '2026-10-22T00:00:00.000Z');
});

test('a long history may start with an uncovered day', () => {
  const raw = full(); raw.listingActivity.daily[0] = null; raw.listingActivity.daily[1] = null;
  assert.deepEqual(decode(raw).listingActivity?.daily.slice(0, 3), [null, null, raw.listingActivity.daily[2]]);
});

test('reports without the new elements still decode, and the elements stay absent', () => {
  const raw = full();
  for (const key of LAYOUT) delete raw[key];
  const value = decode(raw);
  for (const key of LAYOUT) assert.equal(Object.hasOwn(value, key), false, key);
});

test('unavailable samples make pay per role and skills unavailable too', () => {
  const raw = full();
  raw.freshness = { listings: 'unavailable' };
  for (const key of ['hiringRoles', 'reportedSalaries', 'roleSalaries', 'skills']) raw[key] = { state: 'unavailable' };
  for (const key of ['experienceMix', 'workplaceMix', 'hiringFootprint']) delete raw[key];
  const value = decode(raw);
  assert.deepEqual(value.roleSalaries, { state: 'unavailable' });
  assert.deepEqual(value.skills, { state: 'unavailable' });
});

test('malformed or inconsistent report elements are rejected', () => {
  const cases: [string, (v: Raw) => void][] = [
    ['unknown state', v => { v.reportState = 'attention'; }],
    ['elements without a state', v => { delete v.reportState; }],
    ['file number without a state', v => { for (const key of LAYOUT) if (key !== 'fileNumber') delete v[key]; }],
    ['zero file number', v => { v.fileNumber = 0; }],
    ['file number too large', v => { v.fileNumber = 1_000_000; }],
    ['fractional file number', v => { v.fileNumber = 1.5; }],
    ['string file number', v => { v.fileNumber = '007'; }],
    ['through not midnight', v => { v.listingActivity.through = '2026-11-01T01:00:00.000Z'; }],
    ['through a day early', v => { v.listingActivity.through = '2026-10-31T00:00:00.000Z'; }],
    ['through after the report', v => { v.listingActivity.through = '2026-11-02T00:00:00.000Z'; }],
    ['coverage start not midnight', v => { v.listingActivity.coveredFrom = '2025-09-27T06:00:00.000Z'; }],
    ['coverage starting at the end', v => { v.listingActivity.coveredFrom = v.listingActivity.through; v.listingActivity.daily = []; }],
    ['coverage starting after the end', v => { v.listingActivity.coveredFrom = '2026-11-02T00:00:00.000Z'; }],
    ['missing coverage start', v => { delete v.listingActivity.coveredFrom; }],
    ['series shorter than coverage', v => { v.listingActivity.daily.shift(); }],
    ['series longer than 371 days', v => { v.listingActivity.daily.unshift(1); }],
    ['series longer than coverage', v => { v.listingActivity = { ...shortHistoryCompanyReport(ID).listingActivity, daily: Array(11).fill(1) }; }],
    ['negative day', v => { v.listingActivity.daily[5] = -1; }],
    ['fractional day', v => { v.listingActivity.daily[5] = 0.5; }],
    ['role salaries without a sample', v => { for (const key of ['provenance', 'scope', 'freshness', 'hiringRoles', 'reportedSalaries', 'experienceMix', 'workplaceMix', 'hiringFootprint', 'skills']) delete v[key]; }],
    ['monthly role salaries', v => { v.roleSalaries.period = 'month'; }],
    ['lower-case currency', v => { v.roleSalaries.currencies[0].currency = 'usd'; }],
    ['currency without annual group', v => { v.roleSalaries.currencies[0].currency = 'EUR'; }],
    ['duplicate currency', v => { v.roleSalaries.currencies[1].currency = 'USD'; }],
    ['currency over its annual group', v => { v.roleSalaries.currencies[0].sampleSize = 4; }],
    ['roles over the currency sample', v => { v.roleSalaries.currencies[1].sampleSize = 1; }],
    ['unknown role', v => { v.roleSalaries.currencies[0].roles[0].id = 'guessed'; }],
    ['duplicate role', v => { v.roleSalaries.currencies[0].roles[1].id = v.roleSalaries.currencies[0].roles[0].id; }],
    ['role over its count', v => { v.roleSalaries.currencies[1].roles[1].id = v.roleSalaries.currencies[1].roles[0].id; v.roleSalaries.currencies[1].roles.splice(0, 1); v.roleSalaries.currencies[1].roles[0].sampleSize = 2; }],
    ['missing bound', v => { v.roleSalaries.currencies[0].roles[0].max = null; }],
    ['reversed bounds', v => { v.roleSalaries.currencies[0].roles[0].min = 150001; }],
    ['minimum below the currency group', v => { v.roleSalaries.currencies[0].roles[1].min = 89000; }],
    ['maximum above the currency group', v => { v.roleSalaries.currencies[0].roles[0].max = 151000; }],
    ['currency group without bounds', v => { v.reportedSalaries.groups[1].min = null; v.reportedSalaries.groups[1].max = null; }],
    ['negative pay', v => { v.roleSalaries.currencies[0].roles[0].min = -1; }],
    ['zero role sample', v => { v.roleSalaries.currencies[0].roles[0].sampleSize = 0; }],
    ['role salaries state differs', v => { v.roleSalaries = { state: 'unavailable' }; }],
    ['skills state differs', v => { v.skills = { state: 'unavailable' }; }],
    ['skills sample differs', v => { v.skills.sampleSize = 5; }],
    ['skill without an id', v => { delete v.skills.items[0].id; }],
    ['duplicate skill id', v => { v.skills.items[1].id = 'typescript'; }],
    ['skill over the sample', v => { v.skills.items[0].count = 7; }],
    ['zero skill', v => { v.skills.items[0].count = 0; }],
    ['blank skill name', v => { v.skills.items[0].name = ' '; }],
    ['too many skills', v => { v.skills.items = Array.from({ length: 21 }, (_, index) => ({ id: `skill-${index}`, name: `Skill ${index}`, count: 1 })); }],
  ];
  for (const [label, change] of cases) {
    const raw = full();
    change(raw);
    assert.throws(() => decode(raw), label);
  }
});

// A posting as the ingest stores it, for the tests that drive the real store, feed and report.
const storedJob = (id: string, observedAt: number) => ({ id, companyId: ID, companyName: 'Sample company', companySlug: 'sample', title: 'Sample role', sourceUrl: `https://example.org/jobs/${id}`,
  firstObserved: iso(at - 3 * 86_400_000), lastObserved: iso(observedAt), active: true, reserved: false, hasContent: true, locales: [], locations: [], employmentTypes: [], seniority: null,
  salary: null, bodyText: null, evidence: { source: 'jobseek_public', metadataFetchedAt: iso(observedAt), bodyFetchedAt: null, bodyUrl: null, bodySha256: null, textSha256: null, bodyBytes: 0, normalizationVersion: 1, truncated: false } });
test('a report dates its listings by the latest successful sweep', async () => {
  const store = openStore(), earlierAt = at - 2 * 3_600_000, sweptAt = at - 3_600_000;
  const load = (observedAt: number) => store.importSnapshot({ schemaVersion: 1, snapshotAt: iso(observedAt), verifiedAt: iso(observedAt), jobs: [storedJob('changed-record', observedAt)], observations: [] });
  try {
    load(earlierAt); load(sweptAt);
    const feed = createFeed({ db: store.db, now: () => at });
    const raw = await createCompanyReports({ db: store.db, feed, now: () => at }).report(ID);
    assert.equal(raw.provenance.importVerifiedAt, '2026-11-01T11:00:00.000Z');
    assert.equal(raw.provenance.sampleObservedThrough, '2026-11-01T11:00:00.000Z');
    const value = decode(raw);
    assert.equal(value.asOf, '2026-11-01T12:00:00.000Z');
    assert.equal(value.provenance?.importVerifiedAt, raw.provenance.importVerifiedAt);
    assert.equal(value.provenance?.sampleObservedThrough, raw.provenance.sampleObservedThrough);
    assert.equal(value.freshness?.listings, 'fresh'); assert.equal(value.hiringRoles?.state, 'available');
  } finally { store.close(); }
});
test('sample bounds follow the whole sweep rather than a fixed retention cap', async () => {
  const store = openStore();
  try {
    store.importSnapshot({ schemaVersion: 1, snapshotAt: iso(at), verifiedAt: iso(at), observations: [], jobs: Array.from({ length: 1001 }, (_, index) => storedJob(`swept-${index}`, at)) });
    const feed = createFeed({ db: store.db, now: () => at });
    const decoded = decode(await createCompanyReports({ db: store.db, feed, now: () => at }).report(ID));
    assert.ok(decoded.hiringRoles?.state === 'available' && decoded.reportedSalaries?.state === 'available');
    assert.equal(decoded.hiringRoles.sampleSize, 1001);
    assert.equal(decoded.reportedSalaries.unknownSampleSize, 1001);
  } finally { store.close(); }
});
test('report client makes one public request for approved sources and structured samples', async () => {
  const calls: string[] = [];
  const client = new ApiClient({ fetch: async url => { calls.push(String(url)); return new Response(JSON.stringify(sampled()), { headers: { 'Content-Type': 'application/json' } }); } });
  const value = await client.getCompanyReport(ID);
  assert.deepEqual(calls, ['/api/v1/companies/library/report']); assert.equal(value.hiringRoles?.state, 'available');
});
test('legacy company analytics do not bypass report evidence', () => {
  const value = decodeCompany({
    id: 'company', name: 'Sample company', hiringRoles: [{ name: 'Guessed', count: 500 }],
    reportedSalaries: [{ text: 'Guaranteed pay' }], monitoringSince: '2026-10-01T00:00:00Z',
    hiringHistory: [{ date: '2026-10-26T00:00:00Z', count: 500 }],
  });
  for (const key of ['hiringRoles', 'reportedSalaries', 'monitoringSince', 'hiringHistory'])
    assert.equal(Object.hasOwn(value, key), false);
});
