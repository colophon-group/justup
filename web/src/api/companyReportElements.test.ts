import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeCompanyReport } from './decode.ts';
// @ts-expect-error The browser fixtures are untyped JavaScript shared with Playwright.
import { emptySampleCompanyReport, fullCompanyReport, manyRolesCompanyReport, noAnnualSalaryCompanyReport, pendingCompanyReport, staleCompanyReport, staleCoveredCompanyReport, shortHistoryCompanyReport, unavailableSampleCompanyReport } from '../../../tests/browser/company-report-fixture.mjs';

type Raw = Record<string, any>;
const full = (): Raw => fullCompanyReport('library');
const decode = (value: unknown) => decodeCompanyReport(value, 'library');
const LAYOUT = ['reportState', 'fileNumber', 'listingActivity', 'roleSalaries', 'skills'];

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
  const value = decode(pendingCompanyReport('library'));
  assert.equal(value.reportState, 'pending');
  assert.equal(value.fileNumber, 12);
  for (const section of ['hiringRoles', 'reportedSalaries', 'experienceMix', 'workplaceMix', 'hiringFootprint', 'listingActivity', 'roleSalaries', 'skills'])
    assert.throws(() => decode({ ...pendingCompanyReport('library'), [section]: full()[section] }), section);
  const sampled: Raw = { ...full(), reportState: 'pending' };
  for (const key of ['experienceMix', 'workplaceMix', 'hiringFootprint', 'listingActivity', 'roleSalaries', 'skills']) delete sampled[key];
  assert.throws(() => decode(sampled), 'current samples');
});

test('a stale report keeps whatever days it has; the state is the server\'s call', () => {
  const value = decode(staleCompanyReport('library'));
  assert.equal(value.reportState, 'stale');
  assert.deepEqual(value.listingActivity?.daily.slice(-3), [null, null, null]);
  assert.equal(decode({ ...full(), reportState: 'stale' }).reportState, 'stale');
  const raw = full(); raw.listingActivity.daily[370] = null;
  assert.equal(decode(raw).reportState, 'current');
});

test('a stale report can have every day covered', () => {
  const value = decode(staleCoveredCompanyReport('library'));
  assert.equal(value.reportState, 'stale');
  assert.ok(value.listingActivity!.daily.slice(-14).every(day => day !== null));
});

test('the stale report was last checked before its uncovered days', () => {
  const value = decode(staleCompanyReport('library'));
  const uncoveredFrom = Date.parse(value.listingActivity!.through) - 3 * 86_400_000;
  assert.ok(Date.parse(value.sourceChecks.items[0]!.lastVerifiedAt!) < uncoveredFrom);
});

test('the sample-state fixtures decode as the states the report shows', () => {
  const empty = decode(emptySampleCompanyReport('library'));
  assert.deepEqual([empty.hiringRoles?.state, empty.hiringRoles?.state === 'available' && empty.hiringRoles.sampleSize], ['available', 0]);
  assert.equal(empty.hiringFootprint?.state, 'unknown');
  assert.deepEqual(empty.roleSalaries, { state: 'available', period: 'year', currencies: [] });
  const unavailable = decode(unavailableSampleCompanyReport('library'));
  assert.equal(unavailable.reportState, 'current');
  assert.equal(unavailable.fileNumber, 7);
  assert.equal(unavailable.listingActivity?.daily.length, 371);
  for (const key of ['hiringRoles', 'reportedSalaries', 'experienceMix', 'workplaceMix', 'roleSalaries', 'skills'] as const)
    assert.deepEqual(unavailable[key], { state: 'unavailable' }, key);
  const unpaid = decode(noAnnualSalaryCompanyReport('library'));
  assert.ok(unpaid.reportedSalaries?.state === 'available' && unpaid.reportedSalaries.groups.every(group => group.period !== 'year'));
  assert.deepEqual(unpaid.roleSalaries, { state: 'available', period: 'year', currencies: [] });
  const many = decode(manyRolesCompanyReport('library'));
  assert.ok(many.roleSalaries?.state === 'available');
  assert.equal(many.roleSalaries.currencies[0]!.roles.length, 9);
  assert.equal(many.hiringFootprint?.countries.length, 7);
});

test('a short history holds only its covered days', () => {
  const value = decode(shortHistoryCompanyReport('library'));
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
    ['series longer than coverage', v => { v.listingActivity = { ...shortHistoryCompanyReport('library').listingActivity, daily: Array(11).fill(1) }; }],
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
