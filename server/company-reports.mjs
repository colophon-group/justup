// Deterministic public company reports from eligible structured listings and
// published frozen source history. This reader never opens source files or queues work.
import { setImmediate as nextTurn } from 'node:timers/promises';
import { DAY_MS, problem } from './store.mjs';
import { compileWireSnapshot, digest } from './hiring-wire-facts.mjs';
import { places } from './places.mjs';
import { occupationDomain } from './occupation-domains.mjs';

const iso = value => new Date(value).toISOString();
const WEEK = 7 * DAY_MS;
// Postings read and counted per turn of the event loop.
const CHUNK = 500;
// Reports kept in memory, a few kilobytes each.
const KEPT_REPORTS = 256;
// Without full access, a breakdown of fewer listings than this is left out: it would nearly describe the listings themselves.
const SMALLEST_BREAKDOWN = 5;
const METHODOLOGY = Object.freeze({
  version: 'company-hiring-report-v1',
  activity: 'Distinct newly observed listings on the recorded career-page scopes. Missing or interrupted coverage is unknown; listing activity does not measure hires or headcount.',
  monitoring: 'Earliest tracked-since evidence among the scopes in this historical snapshot; this does not establish uninterrupted company-wide monitoring.',
  roles: 'Jobseek occupation domains of the source occupation labels among currently eligible public sample listings; listings without a known occupation remain unknown.',
  salaries: 'Reported numeric salary bounds among currently eligible public sample listings, grouped by currency and period without conversion or annualization. Crossed aggregate bounds remain unknown. These are listing values, not employee pay.',
  experience: 'Reported experience bounds in years among currently eligible public sample listings. Missing or inconsistent bounds remain unknown.',
  workplace: 'Reported workplace labels among currently eligible public sample listings. Count a mode once per listing, and allow multiple modes per listing.',
  footprint: 'Countries of the places named by currently eligible public sample listings, from the GeoNames ID of each place. A country is counted once per listing. Listings without a place in a known country remain unknown.',
});

// Each section counts one posting at a time, so a large company is read in
// chunks and no list of its postings is held.
function footprint() {
  const counts = new Map();
  let sampleSize = 0, knownSampleSize = 0;
  return {
    add(job) {
      sampleSize++;
      const countries = new Set(job.locations.map(({ id }) => places().countryCode(id)));
      countries.delete(null);
      if (countries.size === 0) return;
      knownSampleSize++;
      for (const countryCode of countries) counts.set(countryCode, (counts.get(countryCode) ?? 0) + 1);
    },
    result: () => ({
      state: knownSampleSize > 0 ? 'observed' : 'unknown',
      source: 'geonames_place_countries_v1',
      sampleSize,
      knownSampleSize,
      unknownSampleSize: sampleSize - knownSampleSize,
      countries: [...counts.keys()].sort().map(code => ({ code, count: counts.get(code) })),
    }),
  };
}

function roles() {
  const found = new Map();
  let sampleSize = 0, labelledSampleSize = 0;
  return {
    add(job) {
      sampleSize++;
      const domain = occupationDomain(job.occupation?.id);
      if (!domain) return;
      labelledSampleSize++;
      const previous = found.get(domain.id);
      if (previous) previous.count++;
      else found.set(domain.id, { ...domain, count: 1 });
    },
    result: () => ({ sampleSize, labelledSampleSize, unknownSampleSize: sampleSize - labelledSampleSize,
      items: [...found.values()].sort((a, b) => b.count - a.count || a.id.localeCompare(b.id)) }),
  };
}

function salaries() {
  const found = new Map();
  let sampleSize = 0, reportedSampleSize = 0, groupedSampleSize = 0;
  return {
    add({ salary }) {
      sampleSize++;
      if (!salary || salary.min == null && salary.max == null) return;
      reportedSampleSize++;
      if (!salary.currency || !salary.period || salary.min != null && salary.max != null && salary.min > salary.max) return;
      groupedSampleSize++;
      const key = JSON.stringify([salary.currency, salary.period]), previous = found.get(key);
      if (!previous) found.set(key, { currency: salary.currency, period: salary.period, sampleSize: 1, min: salary.min, max: salary.max });
      else {
        previous.sampleSize++;
        if (salary.min != null) previous.min = previous.min == null ? salary.min : Math.min(previous.min, salary.min);
        if (salary.max != null) previous.max = previous.max == null ? salary.max : Math.max(previous.max, salary.max);
      }
    },
    // Bounds from separate one-sided observations cannot always form a band.
    // Keep their group/count evidence without inventing numeric endpoints.
    result: () => ({ sampleSize, reportedSampleSize, groupedSampleSize,
      incompleteSampleSize: reportedSampleSize - groupedSampleSize, unknownSampleSize: sampleSize - reportedSampleSize,
      groups: [...found.values()].map(group => group.min != null && group.max != null && group.min > group.max ? { ...group, min: null, max: null } : group)
        .sort((a, b) => a.currency.localeCompare(b.currency) || a.period.localeCompare(b.period)) }),
  };
}

function experience() {
  const groups = new Map();
  let sampleSize = 0, labelledSampleSize = 0;
  return {
    add(job) {
      sampleSize++;
      const { min = null, max = null, openEnded = false } = job.experience ?? {};
      if (min === null && max === null || min !== null && min > 99 || max !== null && max >= 99
          || min !== null && max !== null && min > max || openEnded && (min === null || max !== null)) return;
      labelledSampleSize++;
      const key = JSON.stringify([min, max]), group = groups.get(key);
      if (group) group.count++;
      else groups.set(key, { min, max, count: 1 });
    },
    result: () => ({ sampleSize, labelledSampleSize, unknownSampleSize: sampleSize - labelledSampleSize,
      items: [...groups.values()].sort((a, b) => b.count - a.count || (a.min ?? -1) - (b.min ?? -1) || (a.max ?? -1) - (b.max ?? -1)) }),
  };
}

function workplaces() {
  const counts = new Map();
  let sampleSize = 0, labelledSampleSize = 0;
  return {
    add(job) {
      sampleSize++;
      const modes = new Set(job.locations.map(location => location.workplace)
        .filter(mode => mode === 'onsite' || mode === 'remote' || mode === 'hybrid'));
      if (!modes.size) return;
      labelledSampleSize++;
      for (const mode of modes) counts.set(mode, (counts.get(mode) ?? 0) + 1);
    },
    result: () => ({ sampleSize, labelledSampleSize, unknownSampleSize: sampleSize - labelledSampleSize,
      items: [...counts.keys()].sort().map(mode => ({ mode, count: counts.get(mode) })) }),
  };
}

const emptySections = () => ({ hiringRoles: roles(), reportedSalaries: salaries(), experienceMix: experience(),
  workplaceMix: workplaces(), hiringFootprint: footprint() });

function point(snapshot, scopes, start, end) {
  const reasons = new Set();
  let completeScopeCount = 0;
  for (const scope of scopes) {
    const scopeReasons = new Set();
    if (Date.parse(scope.trackedSince) > start) scopeReasons.add('new_scope');
    if (scope.lastVerifiedAt == null) scopeReasons.add('unverified_scope');
    else if (Date.parse(scope.lastVerifiedAt) < end) scopeReasons.add('stale_scope');
    let cursor = start;
    for (const interval of scope.coverage) {
      const a = Math.max(start, Date.parse(interval.start)), b = Math.min(end, Date.parse(interval.end));
      if (a >= b) continue;
      if (a !== cursor) scopeReasons.add('missing_history');
      if (interval.state !== 'complete') scopeReasons.add(interval.state === 'interrupted' ? 'interrupted_scope' : 'missing_history');
      cursor = b;
    }
    if (cursor !== end) scopeReasons.add('missing_history');
    if (!scopeReasons.size) completeScopeCount++;
    for (const reason of scopeReasons) reasons.add(reason);
  }
  const scopeIds = new Set(scopes.map(scope => scope.id)), ids = new Set();
  for (const posting of snapshot.postings) {
    const observed = Date.parse(posting.firstObserved);
    if (scopeIds.has(posting.scopeId) && observed >= start && observed < end) ids.add(posting.id);
  }
  const complete = scopes.length > 0 && completeScopeCount === scopes.length;
  return { start: iso(start), end: iso(end), state: complete ? 'complete' : ids.size || completeScopeCount ? 'partial' : 'unknown',
    newListings: complete ? ids.size : null, observedListings: ids.size,
    completeScopeCount, scopeCount: scopes.length, reasons: [...reasons].sort() };
}

// What a reader without full access gets of a report. The report itself is shared by all readers and stays as it is.
// A section that knows nothing about its listings has nothing to withhold and says so itself.
function withoutThinBreakdowns(report) {
  const { hiringRoles, reportedSalaries, experienceMix, workplaceMix, hiringFootprint } = report;
  if (hiringRoles.state !== 'available') return report;
  const { sampleSize } = hiringRoles, tooFew = size => size > 0 && size < SMALLEST_BREAKDOWN;
  if (!tooFew(sampleSize)) return { ...report, reportedSalaries: { ...reportedSalaries,
    groups: reportedSalaries.groups.map(group => tooFew(group.sampleSize) ? { ...group, min: null, max: null } : group) } };
  const withheld = { state: 'too_few', sampleSize, minimum: SMALLEST_BREAKDOWN };
  const mix = section => section.labelledSampleSize > 0 ? withheld : section;
  return { ...report, hiringRoles: mix(hiringRoles), experienceMix: mix(experienceMix), workplaceMix: mix(workplaceMix),
    hiringFootprint: hiringFootprint.knownSampleSize > 0 ? withheld : hiringFootprint,
    reportedSalaries: reportedSalaries.groupedSampleSize > 0 ? { ...withheld, reportedSampleSize: reportedSalaries.reportedSampleSize } : reportedSalaries };
}

export function createCompanyReports({ db, feed, now = Date.now } = {}) {
  if (!db || !feed?.companyJobs || !feed?.company || typeof now !== 'function') throw new TypeError('Invalid company report configuration.');
  const wireTable = () => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='hiring_wire_editions'").get());
  const EDITION = "FROM hiring_wire_editions WHERE status='published' AND period_end<=? ORDER BY period_end DESC LIMIT 1";
  const historyFreshness = (end, at) => at - end >= WEEK ? 'stale' : 'fresh';
  // Names the edition that `history` reads and its freshness. A published edition never
  // changes, so its hash, which lies behind the stored snapshot, is not read on every request.
  function editionAt(at) {
    const row = wireTable() ? db.prepare(`SELECT period_id,period_end,published_at ${EDITION}`).get(iso(at)) : null;
    return row ? `${row.period_id} ${row.published_at} ${historyFreshness(Date.parse(row.period_end), at)}` : null;
  }
  function history(companyId, at) {
    const unavailable = { monitoringSince: null, provenance: null, freshness: 'unavailable',
      sourceChecks: { state: 'unavailable', items: [] },
      hiringHistory: { state: 'unavailable', scopeCount: 0, points: [] } };
    if (!wireTable()) return unavailable;
    const row = db.prepare(`SELECT period_id,period_end,published_at,snapshot_json,snapshot_sha256 ${EDITION}`).get(iso(at));
    if (!row?.snapshot_json || Buffer.byteLength(row.snapshot_json) > 4 * 1024 * 1024) return unavailable;
    let snapshot;
    try {
      snapshot = JSON.parse(row.snapshot_json);
      const generatedAt = Date.parse(snapshot.generatedAt);
      if (!['jobseek-coverage-v1','jobseek-coverage-v2'].includes(snapshot.sourceVersion) || digest(snapshot) !== row.snapshot_sha256
          || snapshot.asOf !== row.period_end || row.period_id !== snapshot.asOf.slice(0, 10)
          || !Number.isSafeInteger(row.published_at) || generatedAt > row.published_at || row.published_at > at) return unavailable;
      // Validation uses the frozen observation time. Old attributable history
      // remains historical evidence, while freshness is reported independently.
      snapshot = compileWireSnapshot(snapshot, { periodEnd: snapshot.asOf, now: Date.parse(snapshot.generatedAt) }).snapshot;
    } catch { return unavailable; }
    const scopes = snapshot.scopes.filter(scope => feed.canonicalCompanyId(scope.companyId) === companyId);
    if (!scopes.length) return unavailable;
    const end = Date.parse(snapshot.asOf), points = [point(snapshot, scopes, end - 2 * WEEK, end - WEEK), point(snapshot, scopes, end - WEEK, end)];
    const items = scopes.map(scope => ({ publicLink: scope.publicLink ?? null,
      trackedSince: scope.trackedSince, lastVerifiedAt: scope.lastVerifiedAt }));
    const linked = items.filter(item => item.publicLink !== null).length;
    return { monitoringSince: iso(Math.min(...scopes.map(scope => Date.parse(scope.trackedSince)))),
      provenance: { source: 'jobseek_public_coverage', sourceVersion: snapshot.sourceVersion, snapshotId: snapshot.snapshotId,
        asOf: snapshot.asOf, generatedAt: snapshot.generatedAt, publishedAt: iso(row.published_at), sha256: row.snapshot_sha256 },
      freshness: historyFreshness(end, at),
      // Availability describes approved link evidence, independently of page
      // health, verification recency or complete historical coverage.
      sourceChecks: { state: linked === 0 ? 'unavailable' : linked === items.length ? 'available' : 'partial', items },
      hiringHistory: { state: points.every(value => value.state === 'complete') ? 'available' : 'partial', scopeCount: scopes.length, points } };
  }
  function compose(companyId, at, sections, stale) {
    const recorded = history(companyId, at), state = stale ? 'unavailable' : 'available';
    const { hiringRoles, reportedSalaries, experienceMix, workplaceMix, hiringFootprint } =
      Object.fromEntries(Object.entries(sections).map(([name, section]) => [name, section.result()]));
    // Every eligible job was returned by the last successful sweep.
    const sweep = hiringRoles.sampleSize ? feed.ingestStatus().lastSuccess : null;
    return { companyId, asOf: iso(at),
      provenance: { source: 'jobseek_public', importVerifiedAt: feed.coverage().verifiedAt, importGeneration: feed.generation(),
        sampleObservedFrom: sweep?.startedAt ?? null, sampleObservedThrough: sweep?.finishedAt ?? null, history: recorded.provenance },
      scope: { kind: 'eligible_public_listing_sample', firstObservedFrom: iso(at - 14 * DAY_MS), firstObservedThrough: iso(at - 2 * DAY_MS), completeCompanyCoverage: false },
      freshness: { listings: stale ? 'unavailable' : 'fresh', history: recorded.freshness },
      monitoringSince: recorded.monitoringSince, sourceChecks: recorded.sourceChecks, hiringHistory: recorded.hiringHistory,
      hiringRoles: { state, ...hiringRoles }, reportedSalaries: { state, ...reportedSalaries },
      experienceMix: stale ? { state } : { state, ...experienceMix }, workplaceMix: stale ? { state } : { state, ...workplaceMix },
      hiringFootprint, methodology: METHODOLOGY };
  }
  // The last report computed for a company describes the moment in its `asOf` and
  // is served until the next sweep, removal or Hiring Wire edition, or until its edition is a week old. Least recently read first.
  const kept = new Map(), computing = new Map();
  let queue = Promise.resolve();
  function keep(companyId, entry) {
    kept.delete(companyId); kept.set(companyId, entry);
    if (kept.size > KEPT_REPORTS) kept.delete(kept.keys().next().value);
  }
  const contents = () => `${feed.generation()} ${feed.removalCount()}`;
  async function computeNow(companyId) {
    const held = contents(), at = now(), edition = editionAt(at), sections = emptySections();
    let jobs = [];
    do {
      await nextTurn();
      jobs = feed.companyJobs(companyId, { at, after: jobs.at(-1), limit: CHUNK });
      for (const job of jobs) for (const section of Object.values(sections)) section.add(job);
    } while (jobs.length === CHUNK);
    const report = compose(companyId, at, sections, false);
    // Postings of two sweeps never make one report: a sweep, a removal or an edition that landed meanwhile discards it.
    if (contents() === held && editionAt(at) === edition && !feed.coverage().stale) keep(companyId, { held, edition, report });
  }
  // One company at a time and one chunk per turn of the event loop: other
  // requests wait for at most one chunk, however many reports are asked for.
  function compute(companyId) {
    const work = queue.then(() => computeNow(companyId)).finally(() => computing.delete(companyId));
    queue = work.catch(() => {});
    computing.set(companyId, work);
    return work;
  }
  async function report(id) {
    for (;;) {
      // Asked on every request: a company that is not public has no report, kept or not.
      const companyId = feed.company(id).id;
      if (feed.coverage().stale) return compose(companyId, now(), emptySections(), true);
      const entry = kept.get(companyId);
      if (entry?.held === contents() && entry.edition === editionAt(now())) { keep(companyId, entry); return entry.report; }
      await (computing.get(companyId) ?? compute(companyId));
    }
  }
  async function publicRoute(ctx) {
    const match = /^\/companies\/([^/]+)\/report$/u.exec(ctx.path);
    if (ctx.method !== 'GET' || !match) return null;
    if ([...ctx.url.searchParams].length) throw problem('invalid_query');
    let id; try { id = decodeURIComponent(match[1]); } catch { throw problem('invalid_input'); }
    const full = await report(id);
    return { status: 200, body: ctx.viewer?.access.fullAccess === true ? full : withoutThinBreakdowns(full) };
  }
  return Object.freeze({ report, publicRoute });
}
