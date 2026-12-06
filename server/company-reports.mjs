// Deterministic public company reports from eligible structured listings.
// This reader never opens source files or queues work.
import { DAY_MS, problem } from './store.mjs';
import { postingCountryCode } from './geonames-country-codes.mjs';

const iso = value => new Date(value).toISOString();
const METHODOLOGY = Object.freeze({
  version: 'company-hiring-report-v1',
  roles: 'Source occupation labels among currently eligible public sample listings; unlabelled listings remain unknown.',
  salaries: 'Reported numeric salary bounds among currently eligible public sample listings, grouped by currency and period without conversion or annualization. Crossed aggregate bounds remain unknown. These are listing values, not employee pay.',
  experience: 'Reported experience bounds in years among currently eligible public sample listings. Missing or inconsistent bounds remain unknown.',
  workplace: 'Reported workplace labels among currently eligible public sample listings. Count a mode once per listing, and allow multiple modes per listing.',
  footprint: 'Direct country locations among currently eligible public sample listings, identified by GeoNames country ID. A country is counted once per listing. Listings without a mapped country remain unknown.',
});

function footprint(jobs) {
  const counts = new Map();
  let knownSampleSize = 0;
  for (const job of jobs) {
    const countries = new Set(job.locations.map(postingCountryCode));
    countries.delete(null);
    if (countries.size === 0) continue;
    knownSampleSize++;
    for (const countryCode of countries) counts.set(countryCode, (counts.get(countryCode) ?? 0) + 1);
  }
  return {
    state: knownSampleSize > 0 ? 'observed' : 'unknown',
    source: 'jobseek_direct_country_locations_v1',
    sampleSize: jobs.length,
    knownSampleSize,
    unknownSampleSize: jobs.length - knownSampleSize,
    countries: [...counts.keys()].sort().map(code => ({ code, count: counts.get(code) })),
  };
}

function roles(jobs) {
  const found = new Map();
  let labelledSampleSize = 0;
  for (const job of jobs) {
    if (!job.occupation?.id || !job.occupation.name) continue;
    labelledSampleSize++;
    const previous = found.get(job.occupation.id);
    if (previous) previous.count++;
    else found.set(job.occupation.id, { ...job.occupation, count: 1 });
  }
  return { sampleSize: jobs.length, labelledSampleSize, unknownSampleSize: jobs.length - labelledSampleSize,
    items: [...found.values()].sort((a, b) => b.count - a.count || a.id.localeCompare(b.id)) };
}

function salaries(jobs) {
  const found = new Map();
  let reportedSampleSize = 0, groupedSampleSize = 0;
  for (const { salary } of jobs) {
    if (!salary || salary.min == null && salary.max == null) continue;
    reportedSampleSize++;
    if (!salary.currency || !salary.period || salary.min != null && salary.max != null && salary.min > salary.max) continue;
    groupedSampleSize++;
    const key = JSON.stringify([salary.currency, salary.period]), previous = found.get(key);
    if (!previous) found.set(key, { currency: salary.currency, period: salary.period, sampleSize: 1, min: salary.min, max: salary.max });
    else {
      previous.sampleSize++;
      if (salary.min != null) previous.min = previous.min == null ? salary.min : Math.min(previous.min, salary.min);
      if (salary.max != null) previous.max = previous.max == null ? salary.max : Math.max(previous.max, salary.max);
    }
  }
  // Bounds from separate one-sided observations cannot always form a band.
  // Keep their group/count evidence without inventing numeric endpoints.
  for (const group of found.values()) {
    if (group.min != null && group.max != null && group.min > group.max) group.min = group.max = null;
  }
  return { sampleSize: jobs.length, reportedSampleSize, groupedSampleSize,
    incompleteSampleSize: reportedSampleSize - groupedSampleSize, unknownSampleSize: jobs.length - reportedSampleSize,
    groups: [...found.values()].sort((a, b) => a.currency.localeCompare(b.currency) || a.period.localeCompare(b.period)) };
}

function listingLabels(jobs, stale) {
  if (stale) return { experienceMix: { state: 'unavailable' }, workplaceMix: { state: 'unavailable' } };
  const experienceGroups = new Map(), workplaceCounts = new Map();
  let experienceLabelled = 0, workplaceLabelled = 0;
  for (const job of jobs) {
    const { min = null, max = null, openEnded = false } = job.experience ?? {};
    if ((min !== null || max !== null) && (min === null || min <= 99) && (max === null || max < 99)
        && (min === null || max === null || min <= max) && (!openEnded || min !== null && max === null)) {
      experienceLabelled++;
      const key = JSON.stringify([min, max]);
      const group = experienceGroups.get(key);
      if (group) group.count++;
      else experienceGroups.set(key, { min, max, count: 1 });
    }
    const modes = new Set(job.locations.map(location => location.workplace)
      .filter(mode => mode === 'onsite' || mode === 'remote' || mode === 'hybrid'));
    if (!modes.size) continue;
    workplaceLabelled++;
    for (const mode of modes) workplaceCounts.set(mode, (workplaceCounts.get(mode) ?? 0) + 1);
  }
  return {
    experienceMix: { state: 'available', sampleSize: jobs.length, labelledSampleSize: experienceLabelled,
      unknownSampleSize: jobs.length - experienceLabelled, items: [...experienceGroups.values()].sort((a, b) =>
        b.count - a.count || (a.min ?? -1) - (b.min ?? -1) || (a.max ?? -1) - (b.max ?? -1)) },
    workplaceMix: { state: 'available', sampleSize: jobs.length, labelledSampleSize: workplaceLabelled,
      unknownSampleSize: jobs.length - workplaceLabelled, items: [...workplaceCounts.keys()].sort()
        .map(mode => ({ mode, count: workplaceCounts.get(mode) })) },
  };
}

export function createCompanyReports({ feed, now = Date.now } = {}) {
  if (!feed?.eligibleJobs || !feed?.company || typeof now !== 'function') throw new TypeError('Invalid company report configuration.');
  function report(id) {
    const company = feed.company(id), at = now();
    const coverage = feed.coverage(), jobs = feed.eligibleJobs().filter(job => job.companyId === company.id);
    const observations = jobs.map(job => Date.parse(job.verifiedAt));
    return { companyId: company.id, asOf: iso(at),
      provenance: { source: 'jobseek_public', importVerifiedAt: coverage.verifiedAt, importGeneration: feed.generation(),
        sampleObservedFrom: observations.length ? iso(Math.min(...observations)) : null,
        sampleObservedThrough: observations.length ? iso(Math.max(...observations)) : null },
      scope: { kind: 'eligible_public_listing_sample', firstObservedFrom: iso(at - 14 * DAY_MS), firstObservedThrough: iso(at - 2 * DAY_MS), completeCompanyCoverage: false },
      freshness: { listings: coverage.stale ? 'unavailable' : 'fresh' },
      hiringRoles: { state: coverage.stale ? 'unavailable' : 'available', ...roles(jobs) },
      reportedSalaries: { state: coverage.stale ? 'unavailable' : 'available', ...salaries(jobs) },
      ...listingLabels(jobs, coverage.stale),
      hiringFootprint: footprint(jobs), methodology: METHODOLOGY };
  }
  function publicRoute(ctx) {
    const match = /^\/companies\/([^/]+)\/report$/u.exec(ctx.path);
    if (ctx.method !== 'GET' || !match) return null;
    if ([...ctx.url.searchParams].length) throw problem('invalid_query');
    let id; try { id = decodeURIComponent(match[1]); } catch { throw problem('invalid_input'); }
    return { status: 200, body: report(id) };
  }
  return Object.freeze({ report, publicRoute });
}
