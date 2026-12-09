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
const DAY = 86_400_000;
const REPORT_AS_OF = '2026-11-01T12:00:00.000Z';
const ACTIVITY_THROUGH = '2026-11-01T00:00:00.000Z';
// Daily new listings in a pattern that shifts every week; no real company's numbers.
function listingActivity(days, uncoveredLatest = 0) {
  const daily = Array.from({ length: Math.min(371, days) }, (_, index) => (index * 5 + 3) % 7 + Math.floor(index / 7) % 4);
  if (uncoveredLatest) daily.fill(null, -uncoveredLatest);
  return { coveredFrom: new Date(Date.parse(ACTIVITY_THROUGH) - days * DAY).toISOString(), through: ACTIVITY_THROUGH, daily };
}

export function fullCompanyReport(companyId) {
  const base = companyReportSample(companyId);
  const trackedSince = '2025-10-01T00:00:00.000Z';
  return { ...base,
    sourceChecks: { state: 'available', items: [{ publicLink: { url: 'https://careers.example.com/jobs', status: 'approved',
      provenance: 'employer-careers', approvedAt: trackedSince }, trackedSince, lastVerifiedAt: '2026-11-01T06:00:00.000Z' }] },
    monitoringSince: trackedSince,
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
    // 400 days of coverage: the series holds the last 371.
    listingActivity: listingActivity(400),
    roleSalaries: { state: 'available', period: 'year', currencies: [
      { currency: 'USD', sampleSize: 3, roles: [{ id: 'developer', sampleSize: 2, min: 110000, max: 150000 }, { id: 'archivist', sampleSize: 1, min: 90000, max: 105000 }] },
      { currency: 'CHF', sampleSize: 2, roles: [{ id: 'developer', sampleSize: 1, min: 140000, max: 160000 }, { id: 'archivist', sampleSize: 1, min: 120000, max: 130000 }] },
    ] },
    skills: { state: 'available', sampleSize: 6, items: [
      { id: 'typescript', name: 'TypeScript', count: 3 }, { id: 'cataloguing', name: 'Cataloguing', count: 2 },
      { id: 'sql', name: 'SQL', count: 2 }, { id: 'archival-research', name: 'Archival research', count: 1 },
    ] } };
}
export function pendingCompanyReport(companyId) {
  return { companyId, asOf: REPORT_AS_OF, sourceChecks: { state: 'unavailable', items: [] }, monitoringSince: null, reportState: 'pending', fileNumber: 12 };
}
// Coverage stopped three days ago: the latest days are uncovered.
export function staleCompanyReport(companyId) {
  return { ...fullCompanyReport(companyId), reportState: 'stale', listingActivity: listingActivity(400, 3) };
}
// Ten days of history: no chart range and no previous-week baseline.
export function shortHistoryCompanyReport(companyId) {
  return { ...fullCompanyReport(companyId), listingActivity: listingActivity(10) };
}
