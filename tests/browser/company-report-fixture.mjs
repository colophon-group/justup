// Public report protocol fixture shared by local HTML and browser contracts, never product assets.
export function companyReportSample(companyId) {
  return { companyId, asOf: '2026-11-01T12:00:00.000Z', sourceChecks: { state: 'unavailable', items: [] },
    provenance: { source: 'jobseek_public', importVerifiedAt: '2026-11-01T12:00:00.000Z', importGeneration: 'synthetic-report-generation',
      sampleObservedFrom: '2026-11-01T11:00:00.000Z', sampleObservedThrough: '2026-11-01T12:00:00.000Z' },
    scope: { kind: 'eligible_public_listing_sample', firstObservedFrom: '2026-10-18T12:00:00.000Z', firstObservedThrough: '2026-10-30T12:00:00.000Z', completeCompanyCoverage: false },
    freshness: { listings: 'fresh' },
    hiringRoles: { state: 'available', sampleSize: 6, labelledSampleSize: 3, unknownSampleSize: 3, items: [
      { id: 'software-engineering', name: 'Software Engineering', count: 2 }, { id: 'data-ai', name: 'Data & AI', count: 1 },
    ] },
    reportedSalaries: { state: 'available', sampleSize: 6, reportedSampleSize: 5, groupedSampleSize: 4, incompleteSampleSize: 1, unknownSampleSize: 1, groups: [
      { currency: 'EUR', period: 'hour', sampleSize: 1, min: null, max: 45 },
      { currency: 'USD', period: 'month', sampleSize: 1, min: 7000, max: null },
      { currency: 'USD', period: 'year', sampleSize: 2, min: 90000, max: 150000 },
    ] } };
}

// No sample: one approved career page, checked, and one tracked page without an approved link or a check.
export function sourceOnlyCompanyReport(companyId) {
  const trackedSince = '2026-10-01T00:00:00Z';
  return { companyId, asOf: '2026-11-01T12:00:00.000Z', sourceChecks: { state: 'partial', items: [
    { publicLink: { url: 'https://careers.example.com/jobs', status: 'approved', provenance: 'employer-careers', approvedAt: trackedSince }, trackedSince, lastVerifiedAt: '2026-10-26T00:00:00Z' },
    { publicLink: null, trackedSince, lastVerifiedAt: null },
  ] } };
}

export const hiringFootprintSample = {
  state: 'observed', source: 'geonames_place_countries_v1', sampleSize: 6,
  knownSampleSize: 3, unknownSampleSize: 3,
  countries: [{ code: 'CH', count: 3 }, { code: 'JP', count: 1 }, { code: 'TV', count: 1 }],
};

// Synthetic reports for every company report element and state: full, pending, stale, short history, an empty
// sample, unavailable samples, no annual salaries and more roles than the salary rows show.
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
      { id: 'software-engineering', name: 'Software Engineering', count: 3 }, { id: 'data-ai', name: 'Data & AI', count: 2 },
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
      { currency: 'USD', sampleSize: 3, roles: [{ id: 'software-engineering', sampleSize: 2, min: 110000, max: 150000 }, { id: 'data-ai', sampleSize: 1, min: 90000, max: 105000 }] },
      { currency: 'CHF', sampleSize: 2, roles: [{ id: 'software-engineering', sampleSize: 1, min: 140000, max: 160000 }, { id: 'data-ai', sampleSize: 1, min: 120000, max: 130000 }] },
    ] },
    skills: { state: 'available', sampleSize: 6, items: [
      { id: 'typescript', name: 'TypeScript', count: 3 }, { id: 'cataloguing', name: 'Cataloguing', count: 2 },
      { id: 'sql', name: 'SQL', count: 2 }, { id: 'archival-research', name: 'Archival research', count: 1 },
    ] } };
}
export function pendingCompanyReport(companyId) {
  return { companyId, asOf: REPORT_AS_OF, sourceChecks: { state: 'unavailable', items: [] }, monitoringSince: null, reportState: 'pending', fileNumber: 12 };
}
// Coverage stopped three days ago: the latest days are uncovered and the career page was last checked before them.
export function staleCompanyReport(companyId) {
  const report = fullCompanyReport(companyId);
  report.sourceChecks.items[0].lastVerifiedAt = '2026-10-28T18:00:00.000Z';
  return { ...report, reportState: 'stale', listingActivity: listingActivity(400, 3) };
}
// The server has marked the report stale although every day so far is covered: the figures still pause.
export function staleCoveredCompanyReport(companyId) {
  return { ...fullCompanyReport(companyId), reportState: 'stale' };
}
// Ten days of history: no chart range and no previous-week baseline.
export function shortHistoryCompanyReport(companyId) {
  return { ...fullCompanyReport(companyId), listingActivity: listingActivity(10) };
}
// The sample is available but holds no listing: every figure reads "No recent data".
export function emptySampleCompanyReport(companyId) {
  const report = fullCompanyReport(companyId);
  const none = { sampleSize: 0, labelledSampleSize: 0, unknownSampleSize: 0, items: [] };
  return { ...report,
    provenance: { ...report.provenance, sampleObservedFrom: null, sampleObservedThrough: null },
    hiringRoles: { state: 'available', ...none },
    reportedSalaries: { state: 'available', sampleSize: 0, reportedSampleSize: 0, groupedSampleSize: 0, incompleteSampleSize: 0, unknownSampleSize: 0, groups: [] },
    experienceMix: { state: 'available', ...none }, workplaceMix: { state: 'available', ...none },
    hiringFootprint: { state: 'unknown', source: 'geonames_place_countries_v1', sampleSize: 0, knownSampleSize: 0, unknownSampleSize: 0, countries: [] },
    roleSalaries: { state: 'available', period: 'year', currencies: [] },
    skills: { state: 'available', sampleSize: 0, items: [] } };
}
// Four listings, as a reader without full access gets them.
export function thinCompanyReport(companyId) {
  const tooFew = { state: 'too_few', sampleSize: 4, minimum: 5 };
  return { ...companyReportSample(companyId), hiringRoles: tooFew, experienceMix: tooFew, workplaceMix: tooFew, hiringFootprint: tooFew,
    reportedSalaries: { ...tooFew, reportedSampleSize: 2 } };
}
// A named report whose listing sample is unavailable: the chart stays, the sample figures do not.
export function unavailableSampleCompanyReport(companyId) {
  const report = fullCompanyReport(companyId);
  const unavailable = { state: 'unavailable' };
  return { ...report, freshness: { listings: 'unavailable' },
    hiringRoles: unavailable, reportedSalaries: unavailable, experienceMix: unavailable, workplaceMix: unavailable,
    hiringFootprint: { state: 'unknown', source: 'geonames_place_countries_v1', sampleSize: 0, knownSampleSize: 0, unknownSampleSize: 0, countries: [] },
    roleSalaries: unavailable, skills: unavailable };
}
// Pay is reported only by the hour and the month, so no annual range exists per role.
export function noAnnualSalaryCompanyReport(companyId) {
  return { ...fullCompanyReport(companyId),
    reportedSalaries: { state: 'available', sampleSize: 6, reportedSampleSize: 5, groupedSampleSize: 3, incompleteSampleSize: 2, unknownSampleSize: 1, groups: [
      { currency: 'EUR', period: 'hour', sampleSize: 1, min: null, max: 45 },
      { currency: 'USD', period: 'month', sampleSize: 2, min: 6000, max: 8000 },
    ] },
    roleSalaries: { state: 'available', period: 'year', currencies: [] } };
}
// Nine roles with pay in two currencies and seven countries: more than the seven salary rows and five countries shown.
export function manyRolesCompanyReport(companyId) {
  const report = fullCompanyReport(companyId);
  const roles = [['software-engineering', 'Software Engineering', 4], ['data-ai', 'Data & AI', 3], ['product-design', 'Product & Design', 2],
    ['infrastructure-security', 'Infrastructure & Security', 2], ['management-consulting', 'Management & Consulting', 2],
    ['sales-customer', 'Sales & Customer', 2], ['corporate-functions', 'Corporate Functions', 1],
    ['operations-facilities', 'Operations & Facilities', 1], ['healthcare', 'Healthcare', 1]];
  const pay = [[2, 150000, 200000], [2, 70000, 90000], [1, 60000, 75000], [1, 95000, 120000], [1, 65000, 85000], [1, 70000, 80000],
    [1, 62000, 70000], [1, 60000, 66000], [1, 80000, 95000]];
  return { ...report,
    hiringRoles: { state: 'available', sampleSize: 20, labelledSampleSize: 18, unknownSampleSize: 2,
      items: roles.map(([id, name, count]) => ({ id, name, count })) },
    reportedSalaries: { state: 'available', sampleSize: 20, reportedSampleSize: 14, groupedSampleSize: 14, incompleteSampleSize: 0, unknownSampleSize: 6, groups: [
      { currency: 'EUR', period: 'year', sampleSize: 2, min: 55000, max: 70000 },
      { currency: 'USD', period: 'year', sampleSize: 12, min: 60000, max: 200000 },
    ] },
    experienceMix: { state: 'available', sampleSize: 20, labelledSampleSize: 18, unknownSampleSize: 2, items: [
      { min: 0, max: 2, count: 6 }, { min: 3, max: 5, count: 8 }, { min: 6, max: null, count: 4 },
    ] },
    workplaceMix: { state: 'available', sampleSize: 20, labelledSampleSize: 18, unknownSampleSize: 2, items: [
      { mode: 'remote', count: 7 }, { mode: 'hybrid', count: 9 }, { mode: 'onsite', count: 4 },
    ] },
    hiringFootprint: { state: 'observed', source: 'geonames_place_countries_v1', sampleSize: 20, knownSampleSize: 14, unknownSampleSize: 6,
      countries: [['US', 8], ['CA', 4], ['GB', 2], ['DE', 1], ['FR', 1], ['JP', 1], ['AU', 1]].map(([code, count]) => ({ code, count })) },
    roleSalaries: { state: 'available', period: 'year', currencies: [
      { currency: 'USD', sampleSize: 11, roles: roles.map(([id], index) => ({ id, sampleSize: pay[index][0], min: pay[index][1], max: pay[index][2] })) },
      { currency: 'EUR', sampleSize: 2, roles: [{ id: 'product-design', sampleSize: 1, min: 55000, max: 60000 }, { id: 'infrastructure-security', sampleSize: 1, min: 58000, max: 70000 }] },
    ] },
    skills: { state: 'available', sampleSize: 20, items: [
      { id: 'cataloguing', name: 'Cataloguing', count: 9 }, { id: 'typescript', name: 'TypeScript', count: 6 }, { id: 'sql', name: 'SQL', count: 5 },
      { id: 'archival-research', name: 'Archival research', count: 4 }, { id: 'metadata', name: 'Metadata', count: 3 }, { id: 'python', name: 'Python', count: 2 },
    ] } };
}
