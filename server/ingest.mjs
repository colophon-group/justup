// Scheduled job ingest: sweep the metadata of the public Jobseek search window into SQLite.
// Read docs/job-data.md before changing the source fields, paging or the run contract.
import { realpathSync } from 'node:fs';
import { isIP } from 'node:net';
import { pathToFileURL } from 'node:url';
import { openStore, largeShare, EMPLOYMENT_TYPES, SOURCE_WINDOW_MS, MAX_SWEEP_JOBS } from './store.mjs';
import { validateCompanyIdentities } from './company-identities.mjs';
import { MAX_POSTING_TAGS } from './language-tags.mjs';
import { runtimeEnv, booleanEnv, integerEnv, httpsOrigin } from './config.mjs';
import { createSourceHost, readLimited, SourceFailure } from './source-host.mjs';

export const DEFAULT_SOURCE = Object.freeze({
  keyUrl: 'https://jseek.co/api/typesense-key',
  searchOrigin: 'https://typesense.colophon-group.org',
});
// Read exactly this allowlist. New source fields cannot silently enter Justup.
export const SOURCE_FIELDS = Object.freeze([
  'id', 'company_id', 'company_name', 'company_slug', 'title', 'source_url',
  'is_active', 'has_content', 'tdm_reserved', 'first_seen_at', 'last_seen_at',
  'locales', 'location_direct_ids', 'location_names', 'location_types',
  'location_geo_types', 'employment_type', 'seniority_id', 'seniority_name',
  'salary_min', 'salary_max', 'salary_currency', 'salary_period',
  'occupation_id', 'occupation_name', 'experience_min_years', 'experience_max_years',
]);
export const PAGE_SIZE = 250;
export const DEFAULT_SEARCH_REQUESTS_PER_MINUTE = 120;
export const COMMIT_MARGIN_MS = 5 * 60_000;
// Time for one page of the largest window, lookups included. Pages are read one
// after another, and the source needs about 1.2 seconds for each.
const PAGE_ALLOWANCE_MS = 1500;
// 65 minutes. The unit stops a run at 70; the run ends itself before that.
export const DEFAULT_RUN_DEADLINE_MS = MAX_SWEEP_JOBS / PAGE_SIZE * PAGE_ALLOWANCE_MS + COMMIT_MARGIN_MS;
// Each posting that closes while a sweep runs can hide one other posting at a page border.
const SWEEP_SHORTFALL = 0.025, SWEEP_SHORTFALL_MIN = 25;
const LOOKUP_BATCH = 100;
const COMPANY_BATCH = 250;
const JSON_LIMIT = 8 * 1024 * 1024;
const KEY_MAX_AGE_MS = 5 * 60_000;
// The source's own locale string addresses a description asset; stored posting languages are canonical tags.
const LOCALE = /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})*$/u;
const IDENTIFIER = /^[A-Za-z0-9_-]{1,128}$/u;
const CONTROL = /[\u0000-\u001f\u007f]/gu;
const ATS_DOMAINS = ['greenhouse.io', 'lever.co', 'workdayjobs.com', 'myworkdayjobs.com', 'smartrecruiters.com', 'ashbyhq.com',
  'bamboohr.com', 'recruitee.com', 'personio.com', 'personio.de', 'teamtailor.com', 'icims.com', 'jobvite.com',
  'successfactors.com', 'oraclecloud.com'];

const iso = (ms) => new Date(ms).toISOString();
const SQLITE_FULL = 13;
// The class a failed run is recorded and logged under.
function failureCode(error) {
  if (error?.errcode === SQLITE_FULL) return 'storage_full';
  return error instanceof SourceFailure || /^[a-z][a-z0-9_]{0,63}$/u.test(error?.code ?? '') ? error.code : 'internal_error';
}

// The two source hosts of a run. `options` go to each host (server/source-host.mjs).
export function createSourceClient({ keyUrl = DEFAULT_SOURCE.keyUrl, searchOrigin = DEFAULT_SOURCE.searchOrigin,
  searchRequestsPerMinute = DEFAULT_SEARCH_REQUESTS_PER_MINUTE, now = Date.now, ...options } = {}) {
  const search = new URL(searchOrigin);
  const searchPort = search.port || (search.protocol === 'https:' ? '443' : '80');
  const host = () => createSourceHost({ requestsPerMinute: searchRequestsPerMinute, now, ...options });
  const hosts = { key: host(), search: host() };
  let key = null;
  async function json(url, options, failure) {
    const response = await hosts.key.request(url, options);
    if (!response.ok) { await response.body?.cancel().catch(() => {}); throw new SourceFailure(failure); }
    try { return JSON.parse((await readLimited(response, JSON_LIMIT, 'source_response_too_large')).toString('utf8')); }
    catch (error) { if (error instanceof SourceFailure) throw error; throw new SourceFailure('source_invalid_json'); }
  }
  // The public endpoint mints a short-lived search-only key for the host it names.
  async function mint(until) {
    const bootstrap = await json(keyUrl, { until }, 'key_unavailable');
    if (!bootstrap || typeof bootstrap.host !== 'string' || bootstrap.host.toLowerCase().replace(/\.$/u, '') !== search.hostname
        || `${bootstrap.protocol}:` !== search.protocol || String(bootstrap.port) !== searchPort) throw new SourceFailure('key_host_mismatch');
    if (typeof bootstrap.apiKey !== 'string' || bootstrap.apiKey.length < 1 || bootstrap.apiKey.length > 4096) throw new SourceFailure('key_unavailable');
    key = { value: bootstrap.apiKey, at: now() };
  }
  async function query(parameters, { until = Infinity } = {}) {
    for (let renewed = false; ; renewed = true) {
      if (!key || now() - key.at >= KEY_MAX_AGE_MS) await mint(until);
      const response = await hosts.search.request(new URL('/multi_search', search), { method: 'POST', until,
        headers: { 'Content-Type': 'application/json', 'X-TYPESENSE-API-KEY': key.value },
        body: JSON.stringify({ searches: [parameters] }) });
      if ((response.status === 401 || response.status === 403) && !renewed) {
        await response.body?.cancel().catch(() => {}); key = null; continue;
      }
      if (!response.ok) { await response.body?.cancel().catch(() => {}); throw new SourceFailure('search_unavailable'); }
      let result;
      try { result = JSON.parse((await readLimited(response, JSON_LIMIT, 'source_response_too_large')).toString('utf8')); }
      catch (error) { if (error instanceof SourceFailure) throw error; throw new SourceFailure('source_invalid_json'); }
      const item = Array.isArray(result?.results) && result.results.length === 1 ? result.results[0] : null;
      if (!item || typeof item !== 'object' || 'error' in item) throw new SourceFailure('search_invalid');
      return item;
    }
  }
  return { query, stats: () => Object.fromEntries(Object.entries(hosts).map(([name, value]) => [name, value.stats()])) };
}

// The well-formed documents of a result page and the page's raw hit count.
function documents(result, limit) {
  const hits = result.hits;
  if (!Array.isArray(hits) || hits.length > limit) throw new SourceFailure('search_invalid');
  const docs = hits.filter((hit) => hit && typeof hit === 'object' && hit.document && typeof hit.document === 'object').map((hit) => hit.document);
  return Object.assign(docs, { received: hits.length });
}
const text = (value, limit) => typeof value === 'string' ? value.replace(CONTROL, ' ').trim().slice(0, limit).trim() : '';
const sourceTime = (value) => typeof value === 'number' && Number.isFinite(value) && value > 0 && value < 1e11 ? Math.round(value * 1000) : null;
const amount = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value < 1e12 ? value : null;
function locationId(value) {
  // Public location_direct_ids are positive int32 GeoNames IDs. Keep older
  // opaque string IDs, but never stringify a malformed number.
  if (typeof value === 'string') {
    value = value.trim();
    if (!value || value.length > 128) return null;
    if (/^[+-]?\d+$/u.test(value)) value = Number(value);
    else return /^[+-]?\d/u.test(value) ? null : value;
  }
  return Number.isInteger(value) && value > 0 && value <= 2147483647 ? String(value) : null;
}
function safeUrl(value) {
  if (typeof value !== 'string' || value.length > 2048 || /[\u0000- ]/u.test(value)) return null;
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && url.hostname && !url.username && !url.password ? value : null;
  } catch { return null; }
}

// One search document as a store record, or null when it is not
// an active, unreserved posting with content inside the window.
export function normalizeDocument(input, fetchedAt, windowStart, windowEnd) {
  if (!input || typeof input !== 'object') return null;
  const raw = Object.fromEntries(SOURCE_FIELDS.filter((key) => Object.hasOwn(input, key)).map((key) => [key, input[key]]));
  const first = sourceTime(raw.first_seen_at), title = text(raw.title, 500), companyName = text(raw.company_name, 256);
  const sourceUrl = safeUrl(raw.source_url);
  if (typeof raw.id !== 'string' || !IDENTIFIER.test(raw.id) || typeof raw.company_id !== 'string' || !IDENTIFIER.test(raw.company_id)
      || first == null || first < windowStart || first > windowEnd || !title || !companyName || !sourceUrl
      || raw.is_active !== true || raw.has_content !== true || raw.tdm_reserved !== false) return null;
  // The store canonicalises the tags; ingest passes only locale-shaped strings, so one odd value cannot drop the posting.
  const locales = Array.isArray(raw.locales) ? raw.locales.filter((value) => typeof value === 'string' && value.length <= 200 && LOCALE.test(value)).slice(0, MAX_POSTING_TAGS) : [];
  const arrays = Object.fromEntries(['location_direct_ids', 'location_names', 'location_types', 'location_geo_types']
    .map((name) => [name, Array.isArray(raw[name]) ? raw[name] : []]));
  const locations = [];
  for (let position = 0; position < Math.min(64, Math.max(0, ...Object.values(arrays).map((value) => value.length))); position++) {
    const name = text(arrays.location_names[position], 200) || null, id = locationId(arrays.location_direct_ids[position]);
    const workplace = ['onsite', 'remote', 'hybrid'].includes(arrays.location_types[position]) ? arrays.location_types[position] : 'unknown';
    if (name || id) locations.push({ id, name, workplace, geoType: text(arrays.location_geo_types[position], 40) || null });
  }
  const employmentRaw = typeof raw.employment_type === 'string' ? [raw.employment_type] : Array.isArray(raw.employment_type) ? raw.employment_type : [];
  const employmentTypes = [...new Set(employmentRaw.filter((value) => EMPLOYMENT_TYPES.has(value)))];
  const seniorityId = text(raw.seniority_id, 100), seniorityName = text(raw.seniority_name, 100);
  const occupationName = text(raw.occupation_name, 200);
  const occupation = Number.isInteger(raw.occupation_id) && raw.occupation_id > 0 && raw.occupation_id <= 2147483647 && occupationName
    ? { id: String(raw.occupation_id), name: occupationName } : null;
  const salaryMin = amount(raw.salary_min), salaryMax = amount(raw.salary_max);
  const currency = text(raw.salary_currency, 10), period = text(raw.salary_period, 30);
  const experienceMin = amount(raw.experience_min_years), experienceMax = amount(raw.experience_max_years);
  const openEnded = experienceMax === 99;
  const last = sourceTime(raw.last_seen_at);
  return {
    id: raw.id, companyId: raw.company_id, companyName, companySlug: text(raw.company_slug, 200) || null, title, sourceUrl,
    active: true, reserved: false, hasContent: true, firstObserved: iso(first), lastObserved: last == null ? null : iso(last),
    locales, descriptionLocale: locales[0] ?? 'en', locations, employmentTypes,
    seniority: seniorityId || seniorityName ? { id: seniorityId || null, name: seniorityName || null } : null,
    salary: salaryMin != null || salaryMax != null ? { min: salaryMin, max: salaryMax, currency: currency || null, period: period || null } : null,
    occupation,
    experience: { min: experienceMin != null && experienceMin <= 99 ? experienceMin : null,
      max: openEnded || experienceMax == null || experienceMax > 99 ? null : experienceMax, openEnded },
    evidence: { source: 'jobseek_public', metadataFetchedAt: fetchedAt },
  };
}

function officialDomain(website) {
  if (!safeUrl(website)) return null;
  let url;
  try { url = new URL(website); } catch { return null; }
  const host = url.hostname.toLowerCase().replace(/\.$/u, '');
  if (url.protocol !== 'https:' || (url.port && url.port !== '443') || url.hash || host.length > 253 || isIP(host)
      || !host.includes('.') || !/^[a-z0-9.-]+$/u.test(host)
      || host.split('.').some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))
      || /(?:^|\.)(?:localhost|local|internal|home|lan|invalid|test)$/u.test(host) || /(?:^|\.)localhost\./u.test(host)
      || ATS_DOMAINS.some((ats) => host === ats || host.endsWith(`.${ats}`))) return null;
  return host;
}
const idFilter = (ids) => `id:=[${ids.map((id) => `\`${id}\``).join(',')}]`;

// One run: stage the window page by page, look up open jobs the sweep missed
// and companies without a known host, then commit the difference in one
// transaction. Memory holds one page and the IDs and hosts of those companies. `acceptDrop`
// lets one run withdraw a large share of the listed postings. `maxJobs` is below the store's own cap only in tests.
export async function runIngest({ store, client, now = Date.now, deadlineMs = DEFAULT_RUN_DEADLINE_MS, acceptDrop = false, maxJobs = MAX_SWEEP_JOBS, log = () => {} }) {
  const startedAt = now();
  // Requests stop at the cutoff, which leaves COMMIT_MARGIN_MS of the deadline for the commit.
  const until = startedAt + deadlineMs - COMMIT_MARGIN_MS;
  let rejected = 0, found = null, sweep = null, refused = null;
  try {
    const windowStart = startedAt - SOURCE_WINDOW_MS;
    sweep = store.beginSweep(startedAt);
    // Returns how many documents were usable postings, and how many of those are new to this sweep.
    const stage = (docs, fetchedAt) => {
      const jobs = docs.map((raw) => normalizeDocument(raw, fetchedAt, windowStart, startedAt)).filter(Boolean);
      const result = sweep.stage(jobs);
      rejected += result.rejected;
      return { usable: jobs.length, added: result.added };
    };
    const base = { collection: 'job_posting', q: '*', query_by: 'title', include_fields: SOURCE_FIELDS.join(',') };
    // The upper bound is pinned to the start, so arrivals during the sweep do
    // not shift later pages. Jobs that close mid-sweep can shift a page; the
    // lookup of open jobs below finds any known job a page skipped.
    const filter = `is_active:=true && has_content:=true && tdm_reserved:!=true && first_seen_at:>=${Math.ceil(windowStart / 1000)} && first_seen_at:<=${Math.floor(startedAt / 1000)}`;
    let received = 0, distinct = 0;
    for (let page = 1; ; page++) {
      const result = await client.query({ ...base, filter_by: filter, sort_by: 'first_seen_at:desc', per_page: PAGE_SIZE, page }, { until });
      if (found == null) {
        if (!Number.isSafeInteger(result.found) || result.found < 0) throw new SourceFailure('search_invalid');
        // Recorded first, so a run that fails on the size of the window still reports it.
        found = result.found;
        if (found > maxJobs) throw new SourceFailure('sweep_too_large');
      }
      const fetchedAt = iso(now()), docs = documents(result, PAGE_SIZE);
      // The filter admits only eligible postings, so a dropped hit is malformed.
      const { usable, added } = stage(docs, fetchedAt);
      rejected += docs.received - usable;
      received += docs.received; distinct += added;
      if (received > maxJobs) throw new SourceFailure('sweep_too_large');
      if (docs.received < PAGE_SIZE) break;
    }
    // An incomplete answer would hide jobs. Postings closing mid-sweep shift
    // pages a little; far fewer distinct postings than `found` means pages were
    // lost or repeated. This comes before the lookups, which would ask for every
    // missing posting.
    const { listed, missing, redated } = sweep.absence();
    if (found - distinct - rejected > Math.max(SWEEP_SHORTFALL_MIN, found * SWEEP_SHORTFALL) || largeShare(rejected, received)
        || (!acceptDrop && largeShare(missing + redated, listed))) {
      refused = { stored: listed, received, distinct, malformed: rejected, missing, redated };
      throw new SourceFailure('sweep_incomplete');
    }
    for (let after = ''; ;) {
      const absent = sweep.absentOpen(after, LOOKUP_BATCH);
      if (!absent.length) break;
      after = absent.at(-1);
      const batch = absent.filter((id) => IDENTIFIER.test(id)), wanted = new Set(batch), closures = [], open = [];
      if (!batch.length) continue;
      const result = await client.query({ ...base, filter_by: idFilter(batch), per_page: PAGE_SIZE }, { until });
      const observedAt = iso(now());
      for (const raw of documents(result, PAGE_SIZE)) {
        if (!wanted.delete(raw.id)) continue;
        if (raw.tdm_reserved === true || raw.is_active === false) {
          closures.push({ id: raw.id, active: raw.is_active !== false, reserved: raw.tdm_reserved === true, observedAt });
        } else open.push(raw);
      }
      stage(open, observedAt);
      sweep.close(closures);
    }
    // The company index gives the website, and so the official host, of companies
    // without a recorded one. The host is optional: a failed lookup leaves the
    // rest to the next run.
    const companyIdentities = [];
    const unidentified = sweep.unidentifiedCompanies();
    let companiesUnread = unidentified.length, companyLookupError = null;
    try {
      for (let start = 0; start < unidentified.length; start += COMPANY_BATCH) {
        const batch = unidentified.slice(start, start + COMPANY_BATCH), websites = new Map();
        const rows = documents(await client.query({ collection: 'company', q: '*', query_by: 'name', filter_by: idFilter(batch),
          include_fields: 'id,website', per_page: batch.length }, { until }), batch.length);
        // A company the index returns twice has no known website.
        for (const row of rows) websites.set(row.id, websites.has(row.id) ? null : row.website);
        for (const companyId of batch) {
          const domain = officialDomain(websites.get(companyId));
          if (!domain) continue;
          try { companyIdentities.push(...validateCompanyIdentities([{ companyId, officialDomain: domain }])); } catch { /* Not an official host. */ }
        }
        companiesUnread -= batch.length;
      }
    } catch (error) {
      if (!(error instanceof SourceFailure)) throw error;
      companyLookupError = error.code;
    }
    const result = sweep.commit({ verifiedAt: now(), found, companyIdentities, companiesUnread, acceptDrop });
    // The sweep is committed: a title index left unmerged only slows searches.
    let compacted;
    try { compacted = store.compactSearch(); } catch { compacted = 'failed'; }
    const summary = { event: 'ingest', status: 'succeeded', found, seen: result.seen, new: result.new, updated: result.updated,
      closed: result.closed, withdrawn: result.withdrawn, failed: result.failed + rejected, companiesUnread, companyLookupError, compacted, durationMs: now() - startedAt,
      hosts: client.stats() };
    log(summary);
    return summary;
  } catch (error) {
    const code = failureCode(error);
    const finishedAt = Math.max(now(), startedAt);
    try { store.recordFailedRun({ startedAt, finishedAt, error: code, found }); } catch { /* The log line still reports the failure. */ }
    log({ event: 'ingest', status: 'failed', error: code, found, ...(refused && { refused }), durationMs: finishedAt - startedAt, hosts: client.stats() });
    throw error instanceof SourceFailure ? error : Object.assign(new SourceFailure(code), { cause: error });
  } finally { sweep?.discard(); }
}

function deadlineEnv(env) {
  const value = integerEnv(env, 'INGEST_DEADLINE_MS') ?? DEFAULT_RUN_DEADLINE_MS;
  if (value <= COMMIT_MARGIN_MS) throw new TypeError('Invalid runtime configuration: INGEST_DEADLINE_MS.');
  return value;
}
export function ingestConfigFromEnv(env = process.env) {
  return {
    dbPath: runtimeEnv(env, 'DB_PATH'), sharedState: booleanEnv(env, 'SHARED_STATE'),
    keyUrl: httpsOrigin(env, 'INGEST_KEY_URL', DEFAULT_SOURCE.keyUrl, { path: true }),
    searchOrigin: httpsOrigin(env, 'INGEST_SEARCH_ORIGIN', DEFAULT_SOURCE.searchOrigin),
    searchRequestsPerMinute: integerEnv(env, 'INGEST_SEARCH_REQUESTS_PER_MINUTE') ?? DEFAULT_SEARCH_REQUESTS_PER_MINUTE,
    deadlineMs: deadlineEnv(env),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const args = process.argv.slice(2), acceptDrop = args.includes('--accept-drop');
  if (args.length > (acceptDrop ? 1 : 0)) throw new Error('Usage: node server/ingest.mjs [--accept-drop]');
  const config = ingestConfigFromEnv();
  if (!config.dbPath) throw new Error('Set an explicit JUSTUP_DB_PATH.');
  process.umask(config.sharedState ? 0o007 : 0o077);
  const store = openStore(config.dbPath, { sharedState: config.sharedState });
  try {
    await runIngest({ store, client: createSourceClient(config), deadlineMs: config.deadlineMs, acceptDrop,
      log: (line) => console.log(JSON.stringify(line)) });
  } catch { process.exitCode = 1; }
  finally { store.close(); }
}
