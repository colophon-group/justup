// Public report protocol fixture shared by local HTML and browser contracts, never product assets.
export function companyReportSample(companyId) {
  return { companyId, asOf: '2026-11-01T12:00:00.000Z', sourceChecks: { state: 'unavailable', items: [] },
    provenance: { source: 'jobseek_public', importVerifiedAt: '2026-11-01T12:00:00.000Z', importGeneration: 'synthetic-report-generation',
      sampleObservedFrom: '2026-11-01T11:00:00.000Z', sampleObservedThrough: '2026-11-01T12:00:00.000Z' },
    scope: { kind: 'eligible_public_listing_sample', firstObservedFrom: '2026-10-18T12:00:00.000Z', firstObservedThrough: '2026-10-30T12:00:00.000Z', completeCompanyCoverage: false },
    freshness: { listings: 'fresh' },
    hiringRoles: { state: 'available', sampleSize: 6, labelledSampleSize: 3, unknownSampleSize: 3, items: [
      { id: 'developer', name: 'Software developers', count: 2 }, { id: 'archivist', name: 'Archivists & curators', count: 1 },
    ] },
    reportedSalaries: { state: 'available', sampleSize: 6, reportedSampleSize: 5, groupedSampleSize: 4, incompleteSampleSize: 1, unknownSampleSize: 1, groups: [
      { currency: 'EUR', period: 'hour', sampleSize: 1, min: null, max: 45 },
      { currency: 'USD', period: 'month', sampleSize: 1, min: 7000, max: null },
      { currency: 'USD', period: 'year', sampleSize: 2, min: 90000, max: 150000 },
    ] } };
}

export const hiringFootprintSample = {
  state: 'observed', source: 'jobseek_direct_country_locations_v1', sampleSize: 6,
  knownSampleSize: 3, unknownSampleSize: 3,
  countries: [{ code: 'CH', count: 3 }, { code: 'JP', count: 1 }, { code: 'TV', count: 1 }],
};

// Synthetic reports for every company report element: full, pending, stale and short history.
const REPORT_AS_OF = '2026-11-01T12:00:00.000Z';
const ACTIVITY_THROUGH = '2026-11-01T00:00:00.000Z';
const RANGES = [['7D', 7], ['4W', 28], ['3M', 90], ['1Y', 365]];
const week = days => days.length === 7 && days.every(day => day !== null) ? days.reduce((sum, day) => sum + day, 0) : null;
function listingActivity(daily) {
  const lastSevenDays = week(daily.slice(-7)), previousSevenDays = week(daily.slice(-14, -7));
  return { through: ACTIVITY_THROUGH, daily, ranges: RANGES.filter(([, days]) => daily.length >= days).map(([range]) => range),
    lastSevenDays, previousSevenDays,
    percentageChange: lastSevenDays !== null && previousSevenDays ? Math.round((lastSevenDays - previousSevenDays) / previousSevenDays * 1000) / 10 : null };
}
// A repeating pattern that shifts every week; no real company's numbers.
const syntheticDays = length => Array.from({ length }, (_, index) => (index * 5 + 3) % 7 + Math.floor(index / 7) % 4);

export function fullCompanyReport(companyId) {
  const base = companyReportSample(companyId);
  const trackedSince = '2025-10-01T00:00:00.000Z';
  return { ...base,
    provenance: { ...base.provenance, history: { source: 'jobseek_public_coverage', sourceVersion: 'jobseek-coverage-v2',
      snapshotId: 'synthetic-covered-cohort', asOf: '2026-10-26T00:00:00.000Z', generatedAt: '2026-10-26T01:00:00.000Z',
      publishedAt: '2026-10-26T02:00:00.000Z', sha256: 'e'.repeat(64) } },
    sourceChecks: { state: 'available', items: [{ publicLink: { url: 'https://careers.example.com/jobs', status: 'approved',
      provenance: 'employer-careers', approvedAt: trackedSince }, trackedSince, lastVerifiedAt: '2026-11-01T06:00:00.000Z' }] },
    monitoringSince: trackedSince,
    hiringHistory: { state: 'available', scopeCount: 1, points: [
      { start: '2026-10-12T00:00:00.000Z', end: '2026-10-19T00:00:00.000Z', state: 'complete', newListings: 4, observedListings: 4, completeScopeCount: 1, scopeCount: 1 },
      { start: '2026-10-19T00:00:00.000Z', end: '2026-10-26T00:00:00.000Z', state: 'complete', newListings: 6, observedListings: 6, completeScopeCount: 1, scopeCount: 1 },
    ] },
    hiringRoles: { state: 'available', sampleSize: 6, labelledSampleSize: 5, unknownSampleSize: 1, items: [
      { id: 'developer', name: 'Software developers', count: 3 }, { id: 'archivist', name: 'Archivists & curators', count: 2 },
    ] },
    reportedSalaries: { state: 'available', sampleSize: 6, reportedSampleSize: 5, groupedSampleSize: 5, incompleteSampleSize: 0, unknownSampleSize: 1, groups: [
      { currency: 'CHF', period: 'year', sampleSize: 2, min: 120000, max: 160000 },
      { currency: 'USD', period: 'year', sampleSize: 3, min: 90000, max: 150000 },
    ] },
    experienceMix: { state: 'available', sampleSize: 6, labelledSampleSize: 4, unknownSampleSize: 2, items: [
      { min: 2, max: 4, count: 3 }, { min: 5, max: null, count: 1 },
    ] },
    workplaceMix: { state: 'available', sampleSize: 6, labelledSampleSize: 6, unknownSampleSize: 0, items: [
      { mode: 'remote', count: 2 }, { mode: 'hybrid', count: 3 }, { mode: 'onsite', count: 1 },
    ] },
    hiringFootprint: hiringFootprintSample,
    reportState: 'current',
    fileNumber: 7,
    listingActivity: listingActivity(syntheticDays(371)),
    roleSalaries: { state: 'available', period: 'year', currencies: [
      { currency: 'USD', sampleSize: 3, roles: [{ id: 'developer', sampleSize: 2, min: 110000, max: 150000 }, { id: 'archivist', sampleSize: 1, min: 90000, max: 105000 }] },
      { currency: 'CHF', sampleSize: 2, roles: [{ id: 'developer', sampleSize: 1, min: 140000, max: 160000 }, { id: 'archivist', sampleSize: 1, min: 120000, max: 130000 }] },
    ] },
    skills: { state: 'available', sampleSize: 6, items: [
      { name: 'TypeScript', count: 3 }, { name: 'Cataloguing', count: 2 }, { name: 'SQL', count: 2 }, { name: 'Archival research', count: 1 },
    ] } };
}
export function pendingCompanyReport(companyId) {
  return { companyId, asOf: REPORT_AS_OF, sourceChecks: { state: 'unavailable', items: [] }, reportState: 'pending', fileNumber: 12 };
}
// Coverage stopped three days ago: the latest days are uncovered and the comparison pauses.
export function staleCompanyReport(companyId) {
  const daily = syntheticDays(371);
  daily.fill(null, -3);
  return { ...fullCompanyReport(companyId), reportState: 'stale', listingActivity: listingActivity(daily) };
}
// Ten days of history: only the 7-day range and no previous-week baseline.
export function shortHistoryCompanyReport(companyId) {
  return { ...fullCompanyReport(companyId), listingActivity: listingActivity(syntheticDays(10)) };
}
