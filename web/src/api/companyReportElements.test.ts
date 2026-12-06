import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeCompanyReport } from './decode.ts';
// @ts-expect-error The browser fixtures are untyped JavaScript shared with Playwright.
import { fullCompanyReport, pendingCompanyReport, staleCompanyReport, shortHistoryCompanyReport } from '../../../tests/browser/company-report-fixture.mjs';

type Raw = Record<string, any>;
const full = (): Raw => fullCompanyReport('library');
const decode = (value: unknown) => decodeCompanyReport(value, 'library');

test('a full report carries every report element and survives hydration revalidation', () => {
  const raw = full(), value = decode(raw);
  assert.equal(value.reportState, 'current');
  assert.equal(value.fileNumber, 7);
  assert.equal(value.monitoringSince, raw.monitoringSince);
  assert.deepEqual(value.listingActivity, raw.listingActivity);
  assert.deepEqual(value.listingActivity?.ranges, ['7D', '4W', '3M', '1Y']);
  assert.equal(value.listingActivity?.daily.length, 371);
  assert.equal(value.listingActivity?.lastSevenDays, 21);
  assert.equal(value.listingActivity?.previousSevenDays, 42);
  assert.equal(value.listingActivity?.percentageChange, -50);
  assert.deepEqual(value.roleSalaries, raw.roleSalaries);
  assert.deepEqual(value.skills, raw.skills);
  for (const key of ['hiringRoles', 'reportedSalaries', 'experienceMix', 'workplaceMix', 'hiringFootprint', 'hiringHistory'])
    assert.deepEqual(value[key as keyof typeof value], raw[key], key);
  assert.deepEqual(decode(value), value);
});

test('a pending report has its variant and file number and no numeric elements', () => {
  const value = decode(pendingCompanyReport('library'));
  assert.equal(value.reportState, 'pending');
  assert.equal(value.fileNumber, 12);
  for (const key of ['listingActivity', 'roleSalaries', 'skills', 'hiringRoles'])
    assert.equal(Object.hasOwn(value, key), false, key);
  for (const section of ['listingActivity', 'roleSalaries', 'skills'])
    assert.throws(() => decode({ ...pendingCompanyReport('library'), [section]: full()[section] }), section);
});

test('a stale report leaves its latest days uncovered and pauses the comparison', () => {
  const value = decode(staleCompanyReport('library'));
  assert.equal(value.reportState, 'stale');
  assert.deepEqual(value.listingActivity?.daily.slice(-3), [null, null, null]);
  assert.equal(value.listingActivity?.lastSevenDays, null);
  assert.equal(value.listingActivity?.percentageChange, null);
  assert.notEqual(value.listingActivity?.previousSevenDays, null);
});

test('a short history offers only the 7-day range and no previous-week baseline', () => {
  const value = decode(shortHistoryCompanyReport('library'));
  assert.deepEqual(value.listingActivity?.ranges, ['7D']);
  assert.equal(value.listingActivity?.daily.length, 10);
  assert.notEqual(value.listingActivity?.lastSevenDays, null);
  assert.equal(value.listingActivity?.previousSevenDays, null);
  assert.equal(value.listingActivity?.percentageChange, null);
});

test('reports without the new elements still decode, and the elements stay absent', () => {
  const raw = full();
  for (const key of ['reportState', 'fileNumber', 'listingActivity', 'roleSalaries', 'skills']) delete raw[key];
  const value = decode(raw);
  for (const key of ['reportState', 'fileNumber', 'listingActivity', 'roleSalaries', 'skills'])
    assert.equal(Object.hasOwn(value, key), false, key);
  const current = full();
  for (const key of ['listingActivity', 'roleSalaries', 'skills']) delete current[key];
  assert.deepEqual(Object.keys(decode(current)).filter(key => ['listingActivity', 'roleSalaries', 'skills'].includes(key)), []);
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
    ['zero file number', v => { v.fileNumber = 0; }],
    ['fractional file number', v => { v.fileNumber = 1.5; }],
    ['string file number', v => { v.fileNumber = '007'; }],
    ['through not midnight', v => { v.listingActivity.through = '2026-11-01T01:00:00.000Z'; }],
    ['through a day early', v => { v.listingActivity.through = '2026-10-31T00:00:00.000Z'; }],
    ['through after the report', v => { v.listingActivity.through = '2026-11-02T00:00:00.000Z'; }],
    ['fewer than 7 days', v => { v.listingActivity = { ...v.listingActivity, daily: v.listingActivity.daily.slice(-6) }; }],
    ['more than 371 days', v => { v.listingActivity.daily.unshift(1); }],
    ['negative day', v => { v.listingActivity.daily[5] = -1; }],
    ['fractional day', v => { v.listingActivity.daily[5] = 0.5; }],
    ['series starts uncovered', v => { v.listingActivity.daily[0] = null; }],
    ['current with an uncovered latest day', v => { v.listingActivity.daily[370] = null; }],
    ['stale with a covered latest day', v => { v.reportState = 'stale'; }],
    ['range without history', v => { v.listingActivity = { ...shortHistoryCompanyReport('library').listingActivity, ranges: ['7D', '4W'] }; }],
    ['missing range', v => { v.listingActivity.ranges = ['7D', '4W', '3M']; }],
    ['unordered ranges', v => { v.listingActivity.ranges = ['1Y', '3M', '4W', '7D']; }],
    ['wrong weekly total', v => { v.listingActivity.lastSevenDays += 1; }],
    ['wrong previous total', v => { v.listingActivity.previousSevenDays = null; }],
    ['wrong change', v => { v.listingActivity.percentageChange = 0; }],
    ['role salaries without a sample', v => { for (const key of ['provenance', 'scope', 'freshness', 'hiringRoles', 'reportedSalaries', 'experienceMix', 'workplaceMix', 'hiringFootprint', 'hiringHistory', 'monitoringSince', 'skills']) delete v[key]; }],
    ['monthly role salaries', v => { v.roleSalaries.period = 'month'; }],
    ['lower-case currency', v => { v.roleSalaries.currencies[0].currency = 'usd'; }],
    ['currency without annual group', v => { v.roleSalaries.currencies[0].currency = 'EUR'; }],
    ['duplicate currency', v => { v.roleSalaries.currencies[1].currency = 'USD'; }],
    ['currency over its annual group', v => { v.roleSalaries.currencies[0].sampleSize = 4; }],
    ['roles over the currency sample', v => { v.roleSalaries.currencies[1].sampleSize = 1; }],
    ['unknown role', v => { v.roleSalaries.currencies[0].roles[0].id = 'guessed'; }],
    ['duplicate role', v => { v.roleSalaries.currencies[0].roles[1].id = 'developer'; }],
    ['role over its count', v => { v.roleSalaries.currencies[1].roles[1].id = 'developer'; v.roleSalaries.currencies[1].roles.splice(0, 1); v.roleSalaries.currencies[1].roles[0].sampleSize = 2; }],
    ['missing bound', v => { v.roleSalaries.currencies[0].roles[0].max = null; }],
    ['reversed bounds', v => { v.roleSalaries.currencies[0].roles[0].min = 200000; }],
    ['negative pay', v => { v.roleSalaries.currencies[0].roles[0].min = -1; }],
    ['zero role sample', v => { v.roleSalaries.currencies[0].roles[0].sampleSize = 0; }],
    ['role salaries state differs', v => { v.roleSalaries = { state: 'unavailable' }; }],
    ['skills state differs', v => { v.skills = { state: 'unavailable' }; }],
    ['skills sample differs', v => { v.skills.sampleSize = 5; }],
    ['duplicate skill', v => { v.skills.items[1].name = 'TypeScript'; }],
    ['skill over the sample', v => { v.skills.items[0].count = 7; }],
    ['zero skill', v => { v.skills.items[0].count = 0; }],
    ['blank skill', v => { v.skills.items[0].name = ' '; }],
    ['too many skills', v => { v.skills.items = Array.from({ length: 21 }, (_, index) => ({ name: `Skill ${index}`, count: 1 })); }],
  ];
  for (const [label, change] of cases) {
    const raw = full();
    change(raw);
    assert.throws(() => decode(raw), label);
  }
});
