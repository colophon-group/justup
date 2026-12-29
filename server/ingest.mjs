// Scheduled job ingest: sweep the metadata of the public Jobseek search window into SQLite.
// Read docs/job-data.md before changing the source fields, paging or the run contract.
import { realpathSync } from 'node:fs';
import { isIP } from 'node:net';
import { pathToFileURL } from 'node:url';
import { reportRefusal } from './database.mjs';
import { openStore, largeShare, SOURCE_WINDOW_MS, MAX_SWEEP_JOBS } from './store.mjs';
import { validateCompanyIdentities } from './company-identities.mjs';
import { EMPLOYMENT_TYPES } from './employment-types.mjs';
import { MAX_POSTING_TAGS } from './language-tags.mjs';
import { runtimeEnv, booleanEnv, integerEnv, httpsOrigin } from './config.mjs';
import { createSourceHost, SourceFailure } from './source-host.mjs';
import { SOURCE_FIELDS, OPTIONAL_FIELDS, carries, contractProblems } from './source-contract.mjs';

export const DEFAULT_SOURCE = Object.freeze({
  keyUrl: 'https://jseek.co/api/typesense-key',
  searchOrigin: 'https://typesense.colophon-group.org',
});
export const PAGE_SIZE = 250;
export const DEFAULT_SEARCH_REQUESTS_PER_MINUTE = 120;
export const COMMIT_MARGIN_MS = 5 * 60_000;
// Requests go out for at most 50 minutes: the source is someone else's production search, read
// one page at a time. The 5 minutes after that are for the commit, which nothing here interrupts;
// the unit stops the process at 60 minutes.
export const DEFAULT_RUN_DEADLINE_MS = 50 * 60_000 + COMMIT_MARGIN_MS;
// The source answers a page in about 1.75 seconds. An answer slower than this is followed by a
// pause as long as the answer took, so a source under load works for us at most half the time.
export const SLOW_ANSWER_MS = 2500;
// Each posting that closes while a sweep runs can hide one other posting at a page border.
const SWEEP_SHORTFALL = 0.025, SWEEP_SHORTFALL_MIN = 25;
const LOOKUP_BATCH = 100;
// Postings the sweep has just returned that every lookup asks for as well, and how many of
// them must come back: one may have closed meanwhile.
const LOOKUP_CONTROLS = 3, LOOKUP_CONTROLS_REQUIRED = 2;
// From this many hits on, an optional field that no hit has is a field the source dropped.
const OPTIONAL_FIELD_HITS = 1000;
const COMPANY_BATCH = 250;
const JSON_LIMIT = 8 * 1024 * 1024;
// A key is renewed this long before it expires.
const KEY_MARGIN_MS = 30_000;
// The source's own locale string addresses a description asset; stored posting languages are canonical tags.
const LOCALE = /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})*$/u;
const IDENTIFIER = /^[A-Za-z0-9_-]{1,128}$/u;
const CONTROL = /[\u0000-\u001f\u007f]/gu;
const ATS_DOMAINS = ['greenhouse.io', 'lever.co', 'workdayjobs.com', 'myworkdayjobs.com', 'smartrecruiters.com', 'ashbyhq.com',
  'bamboohr.com', 'recruitee.com', 'personio.com', 'personio.de', 'teamtailor.com', 'icims.com', 'jobvite.com',
  'successfactors.com', 'oraclecloud.com'];

const iso = (ms) => new Date(ms).toISOString();
// A writer that found the database locked asks again after at most this long.
const LOCK_RETRY_MS = 100;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Runs the steps of a write with a pause after each, at least as long as it held the lock, for the API and the runner.
async function paced(steps, sleep) {
  for (;;) {
    const { done, value } = steps.next();
    if (done) return value;
    await sleep(Math.max(LOCK_RETRY_MS, value));
  }
}
const SQLITE_FULL = 13;
// The class a failed run is recorded and logged under.
function failureCode(error) {
  if (error?.errcode === SQLITE_FULL) return 'storage_full';
  return error instanceof SourceFailure || /^[a-z][a-z0-9_]{0,63}$/u.test(error?.code ?? '') ? error.code : 'internal_error';
}

function decodeJson(bytes) {
  try { return JSON.parse(bytes.toString('utf8')); } catch { throw new SourceFailure('source_invalid_json'); }
}
// The one result of a `/multi_search` answer. The source reports a failed search inside a 200 answer.
function decodeSearch(bytes) {
  const results = decodeJson(bytes)?.results, item = Array.isArray(results) && results.length === 1 ? results[0] : null;
  if (item?.code >= 500) throw new SourceFailure('source_unavailable');
  if (!item || typeof item !== 'object' || 'error' in item) throw new SourceFailure('search_invalid');
  return item;
}

// The two source hosts of a run. `options` go to each host (server/source-host.mjs).
export function createSourceClient({ keyUrl = DEFAULT_SOURCE.keyUrl, searchOrigin = DEFAULT_SOURCE.searchOrigin,
  searchRequestsPerMinute = DEFAULT_SEARCH_REQUESTS_PER_MINUTE, now = Date.now, ...options } = {}) {
  const search = new URL(searchOrigin);
  const searchPort = search.port || (search.protocol === 'https:' ? '443' : '80');
  const host = () => createSourceHost({ requestsPerMinute: searchRequestsPerMinute, now, slowMs: SLOW_ANSWER_MS, ...options });
  const hosts = { key: host(), search: host() };
  const answerTimes = [];
  let key = null;
  // A 403 refuses us: the run stops. So does a 429, without another attempt.
  const refused = (status) => { if (status === 403) throw new SourceFailure('source_refused'); };
  // The public endpoint mints a short-lived search-only key for the host it names.
  async function mint(until) {
    const { status, value: bootstrap } = await hosts.key.request(keyUrl, { until, maxBytes: JSON_LIMIT, decode: decodeJson });
    refused(status);
    if (!bootstrap) throw new SourceFailure('key_unavailable');
    if (typeof bootstrap.host !== 'string' || bootstrap.host.toLowerCase().replace(/\.$/u, '') !== search.hostname
        || `${bootstrap.protocol}:` !== search.protocol || String(bootstrap.port) !== searchPort) throw new SourceFailure('key_host_mismatch');
    if (typeof bootstrap.apiKey !== 'string' || bootstrap.apiKey.length < 1 || bootstrap.apiKey.length > 4096
        || !Number.isSafeInteger(bootstrap.expiresAt)) throw new SourceFailure('key_unavailable');
    key = { value: bootstrap.apiKey, renewAt: bootstrap.expiresAt - KEY_MARGIN_MS };
  }
  async function query(parameters, { until = Infinity } = {}) {
    for (let renewed = false; ; renewed = true) {
      if (!key || now() >= key.renewAt) await mint(until);
      const { status, value, ms } = await hosts.search.request(new URL('/multi_search', search), { method: 'POST', until,
        headers: { 'Content-Type': 'application/json', 'X-TYPESENSE-API-KEY': key.value },
        body: JSON.stringify({ searches: [parameters] }), maxBytes: JSON_LIMIT, decode: decodeSearch });
      if (value) { answerTimes.push(ms); return value; }
      refused(status);
      if (status !== 401 || renewed) throw new SourceFailure('search_unavailable');
      key = null;
    }
  }
  // How long the search host took to answer, or null before its first answer.
  function answerMs() {
    if (!answerTimes.length) return null;
    const sorted = answerTimes.toSorted((a, b) => a - b);
    return { median: sorted[Math.floor(sorted.length / 2)], max: sorted.at(-1) };
  }
  return { query, answerMs, stats: () => Object.fromEntries(Object.entries(hosts).map(([name, value]) => [name, value.stats()])) };
}

// The documents of a complete result page and the page's raw hit count. An answer
// that the source cut short, or that has no list of hits, fails with `failure`.
function documents(result, limit, failure = 'search_invalid') {
  const hits = result.hits;
  if (result.search_cutoff !== false || !Array.isArray(hits) || hits.length > limit) throw new SourceFailure(failure);
  const docs = hits.map((hit) => hit?.document).filter((document) => document && typeof document === 'object');
  return Object.assign(docs, { received: hits.length });
}
const text = (value, limit) => typeof value === 'string' ? value.replace(CONTROL, ' ').trim().slice(0, limit).trim() : '';
const sourceTime = (value) => value > 0 && value < 1e11 ? value * 1000 : null;
const amount = (value) => value >= 0 && value < 1e12 ? value : null;
// Taxonomy and GeoNames IDs are positive int32 numbers in the source and decimal strings in the store.
const taxonomyId = (value) => value > 0 && value <= 2147483647 ? String(value) : null;
function labelled(id, name, limit) {
  const label = { id: taxonomyId(id), name: text(name, limit) };
  return label.id && label.name ? label : null;
}
const PERIODS = { yearly: 'year', monthly: 'month', hourly: 'hour' }, WORKPLACES = new Set(['onsite', 'remote', 'hybrid']);
// Hourly amounts are sent in cents. One rule of the source stores dollar ranges from 15,000 on
// in whole units whatever their period, so from there an hourly amount cannot be read.
const HOURLY_UNREADABLE = 15_000;
// An amount of nothing states no pay, and a lower bound above the upper one is a misread range.
const payAmount = (value) => amount(value) || null;
function salaryOf(raw) {
  const period = Object.hasOwn(PERIODS, raw.salary_period ?? '') ? PERIODS[raw.salary_period] : null;
  let min = payAmount(raw.salary_min), max = payAmount(raw.salary_max);
  if (!period || (min == null && max == null) || (min != null && max != null && min > max)) return null;
  if (period === 'hour') {
    if (min >= HOURLY_UNREADABLE || max >= HOURLY_UNREADABLE) return null;
    if (min != null) min /= 100;
    if (max != null) max /= 100;
  }
  return { min, max, currency: text(raw.salary_currency, 10) || null, period };
}
// The fields of a document whose value the ingest cannot use. The posting is stored with that value unknown.
function unusedValues(raw, job) {
  const fields = [];
  if (raw.employment_type && !EMPLOYMENT_TYPES.has(raw.employment_type)) fields.push('employment_type');
  if (raw.location_types.some((value) => value && !WORKPLACES.has(value))) fields.push('location_types');
  if (job.locations.some(({ name }) => !name)) fields.push('location_names');
  if (raw.salary_period && !Object.hasOwn(PERIODS, raw.salary_period)) fields.push('salary_period');
  else if (raw.salary_period && !job.salary && (raw.salary_min > 0 || raw.salary_max > 0)) fields.push('salary_min');
  return fields;
}
function safeUrl(value) {
  if (typeof value !== 'string' || value.length > 2048 || /[\u0000- ]/u.test(value)) return null;
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && url.hostname && !url.username && !url.password ? value : null;
  } catch { return null; }
}

// One search document that meets the source contract (server/source-contract.mjs) as a store
// record, or null when it is not an active, unreserved posting with content inside the window.
export function normalizeDocument(raw, fetchedAt, windowStart, windowEnd) {
  const first = sourceTime(raw.first_seen_at), title = text(raw.title, 500), companyName = text(raw.company_name, 256);
  const sourceUrl = safeUrl(raw.source_url);
  if (!IDENTIFIER.test(raw.id) || !IDENTIFIER.test(raw.company_id)
      || first == null || first < windowStart || first > windowEnd || !title || !companyName || !sourceUrl
      || raw.is_active !== true || raw.has_content !== true || raw.tdm_reserved !== false) return null;
  // The store canonicalises the tags; ingest passes only locale-shaped strings, so one odd value cannot drop the posting.
  const locales = raw.locales.filter((value) => value.length <= 200 && LOCALE.test(value)).slice(0, MAX_POSTING_TAGS);
  const locations = raw.location_direct_ids.slice(0, 64).map((id, position) => ({ id: taxonomyId(id), name: text(raw.location_names[position], 200) || null,
    workplace: WORKPLACES.has(raw.location_types[position]) ? raw.location_types[position] : 'unknown',
    geoType: text(raw.location_geo_types[position], 40) || null })).filter(({ id, name }) => id || name);
  const experienceMin = amount(raw.experience_min_years), experienceMax = amount(raw.experience_max_years);
  const openEnded = experienceMax === 99;
  const last = sourceTime(raw.last_seen_at);
  return {
    id: raw.id, companyId: raw.company_id, companyName, companySlug: text(raw.company_slug, 200) || null, title, sourceUrl,
    active: true, reserved: false, hasContent: true, firstObserved: iso(first), lastObserved: last == null ? null : iso(last),
    locales, descriptionLocale: locales[0] ?? 'en', locations,
    employmentTypes: EMPLOYMENT_TYPES.has(raw.employment_type) ? [raw.employment_type] : [],
    seniority: labelled(raw.seniority_id, raw.seniority_name, 100), salary: salaryOf(raw),
    occupation: labelled(raw.occupation_id, raw.occupation_name, 200),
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
// transaction. Memory holds one page and the IDs and hosts of those companies. `acceptedDrop`
// is how many listed postings one run may lose beyond the usual share. `maxJobs` is below the store's own cap only in tests.
export async function runIngest({ store, client, now = Date.now, deadlineMs = DEFAULT_RUN_DEADLINE_MS, acceptedDrop = 0, maxJobs = MAX_SWEEP_JOBS, log = () => {}, sleep = delay }) {
  const startedAt = now();
  // Requests stop at the cutoff, which leaves COMMIT_MARGIN_MS of the deadline for the commit.
  const until = startedAt + deadlineMs - COMMIT_MARGIN_MS;
  // The postings the source sent and the run cannot use, each once: a stored one comes back in the lookups.
  const unusable = new Set();
  let unnamed = 0, found = null, sweep = null, refused = null;
  // Hits per contract problem of a field, and postings with an unusable value by field. Never a value.
  const fields = {}, unused = {};
  const malformed = () => unusable.size + unnamed, known = (id) => unusable.has(id);
  const leaveOut = (id) => { if (typeof id === 'string') unusable.add(id); else unnamed++; };
  const count = (field, problem, hits = 1) => { (fields[field] ??= {})[problem] = (fields[field][problem] ?? 0) + hits; };
  const findings = () => ({ ...(Object.keys(fields).length && { fields }), ...(Object.keys(unused).length && { unusedValues: unused }) });
  try {
    const windowStart = startedAt - SOURCE_WINDOW_MS;
    sweep = store.beginSweep(startedAt);
    // Stages the usable postings and counts the documents that break the contract. Returns the IDs
    // of the documents that were not eligible, and how many postings are new to this sweep.
    const stage = (docs, fetchedAt) => {
      const jobs = [], ineligible = [];
      for (const raw of docs) {
        const problems = contractProblems(raw);
        if (!known(raw.id)) for (const [field, problem] of problems) count(field, problem);
        if (problems.length) { leaveOut(raw.id); continue; }
        const job = normalizeDocument(raw, fetchedAt, windowStart, startedAt);
        if (!job) { ineligible.push(raw.id); continue; }
        jobs.push(job);
        for (const field of unusedValues(raw, job)) unused[field] = (unused[field] ?? 0) + 1;
      }
      const { added, rejected } = sweep.stage(jobs);
      for (const { id } of jobs) unusable.delete(id);
      rejected.forEach(leaveOut);
      return { ineligible, added };
    };
    const base = { collection: 'job_posting', q: '*', query_by: 'title', include_fields: SOURCE_FIELDS.join(',') };
    // The upper bound is pinned to the start, so arrivals during the sweep do
    // not shift later pages. Jobs that close mid-sweep can shift a page; the
    // lookup of open jobs below finds any known job a page skipped.
    const filter = `is_active:=true && has_content:=true && tdm_reserved:!=true && first_seen_at:>=${Math.ceil(windowStart / 1000)} && first_seen_at:<=${Math.floor(startedAt / 1000)}`;
    let received = 0, distinct = 0;
    // How many hits carried each field.
    const carriers = Object.fromEntries(SOURCE_FIELDS.map((field) => [field, 0]));
    for (let page = 1, pages = 1; page <= pages; page++) {
      const result = await client.query({ ...base, filter_by: filter, sort_by: 'first_seen_at:desc', per_page: PAGE_SIZE, page }, { until });
      if (found == null) {
        if (!Number.isSafeInteger(result.found) || result.found < 0) throw new SourceFailure('search_invalid');
        // Recorded first, so a run that fails on the size of the window still reports it.
        found = result.found;
        if (found > maxJobs) throw new SourceFailure('sweep_too_large');
        pages = Math.ceil(found / PAGE_SIZE);
      }
      const docs = documents(result, PAGE_SIZE);
      for (const raw of docs) for (const field of SOURCE_FIELDS) if (carries(raw, field)) carriers[field]++;
      // The filter admits only eligible postings, so any other hit is malformed.
      const { ineligible, added } = stage(docs, iso(now()));
      ineligible.forEach(leaveOut); unnamed += docs.received - docs.length;
      received += docs.received; distinct += added;
    }
    // An incomplete answer would hide jobs. Postings closing mid-sweep shift
    // pages a little; far fewer distinct postings than `found` means pages were
    // lost or repeated. This comes before the lookups, which would ask for every
    // missing posting.
    const { listed, missing, redated, expected, closedBefore, large } = sweep.absence(acceptedDrop);
    const refuse = (code) => {
      refused = { stored: listed, expected, received, distinct, malformed: malformed(), missing, redated, closedBefore };
      throw new SourceFailure(code);
    };
    const dropped = received >= OPTIONAL_FIELD_HITS ? OPTIONAL_FIELDS.filter((field) => !carriers[field]) : [];
    for (const field of dropped) count(field, 'missing', received);
    if (dropped.length) refuse('source_field_missing');
    // A changed source needs a changed contract, which no operator can stand in for, so it has codes of its own.
    // Most postings lack an optional field, so its changed type is measured against the hits that carry it.
    const problems = Object.entries(fields);
    if (problems.some(([, { missing = 0 }]) => largeShare(missing, received))) refuse('source_field_missing');
    if (problems.some(([field, { type = 0, length = 0 }]) => largeShare(type + length, carriers[field]))) refuse('source_field_changed');
    if (found - distinct - malformed() > Math.max(SWEEP_SHORTFALL_MIN, found * SWEEP_SHORTFALL) || largeShare(malformed(), received)
        || large) refuse('sweep_incomplete');
    // The source deletes a closed posting, so one that a complete lookup does not return has
    // closed. The control IDs tell that from an index that answers with nothing.
    const controls = sweep.oldestStaged(LOOKUP_CONTROLS);
    for (let after = ''; ;) {
      const absent = sweep.absentOpen(after, LOOKUP_BATCH);
      if (!absent.length) break;
      after = absent.at(-1);
      const batch = absent.filter((id) => IDENTIFIER.test(id)), wanted = new Set(batch), expected = new Set(controls), open = [], closures = [];
      if (!batch.length) continue;
      const result = await client.query({ ...base, filter_by: idFilter([...batch, ...controls]), per_page: PAGE_SIZE }, { until });
      const observedAt = iso(now()), docs = documents(result, PAGE_SIZE, 'lookup_incomplete');
      if (result.found !== docs.received || docs.length !== docs.received) throw new SourceFailure('lookup_incomplete');
      for (const raw of docs) {
        if (expected.delete(raw.id)) continue;
        // An ID that was not asked for, or came twice.
        if (!wanted.delete(raw.id)) throw new SourceFailure('lookup_incomplete');
        if (raw.tdm_reserved === true) closures.push({ id: raw.id, active: true, reserved: true, observedAt });
        else open.push(raw);
      }
      // A sweep without any posting leaves nothing to check the lookup against.
      const required = controls.length < LOOKUP_CONTROLS ? controls.length : LOOKUP_CONTROLS_REQUIRED;
      if (!controls.length || controls.length - expected.size < required) throw new SourceFailure('lookup_incomplete');
      stage(open, observedAt);
      sweep.close([...closures, ...[...wanted].map((id) => ({ id, active: false, reserved: false, observedAt }))]);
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
    const answerMs = client.answerMs();
    const result = await paced(sweep.write({ verifiedAt: now(), found, answerMs, companyIdentities, companiesUnread, malformed: malformed(), acceptedDrop }), sleep);
    // The sweep is stored: a title index left unmerged only slows searches.
    let compacted;
    try { compacted = await paced(store.compactSearch(), sleep); } catch { compacted = 'failed'; }
    const summary = { event: 'ingest', status: 'succeeded', found, seen: result.seen, new: result.new, updated: result.updated,
      closed: result.closed, withdrawn: result.withdrawn, ...(result.removed && { removed: result.removed }), failed: result.failed, companiesUnread, companyLookupError, compacted, ...findings(), answerMs, durationMs: now() - startedAt,
      hosts: client.stats() };
    log(summary);
    return summary;
  } catch (error) {
    const code = failureCode(error);
    const finishedAt = Math.max(now(), startedAt), answerMs = client.answerMs();
    try { store.recordFailedRun({ startedAt, finishedAt, error: code, found, answerMs }); } catch { /* The log line still reports the failure. */ }
    log({ event: 'ingest', status: 'failed', error: code, found, ...(refused && { refused }), ...findings(), answerMs, durationMs: finishedAt - startedAt, hosts: client.stats() });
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
  const args = process.argv.slice(2), acceptedDrop = Number(args[1] ?? 0);
  if (args.length && (args.length !== 2 || args[0] !== '--accept-drop' || !/^[1-9]\d{0,8}$/u.test(args[1]))) throw new Error('Usage: node server/ingest.mjs [--accept-drop <postings>]');
  const config = ingestConfigFromEnv();
  if (!config.dbPath) throw new Error('Set an explicit JUSTUP_DB_PATH.');
  process.umask(config.sharedState ? 0o007 : 0o077);
  let store;
  try {
    store = openStore(config.dbPath, { sharedState: config.sharedState });
    await runIngest({ store, client: createSourceClient(config), deadlineMs: config.deadlineMs, acceptedDrop,
      log: (line) => console.log(JSON.stringify(line)) });
  } catch (error) {
    // runIngest has logged its own failures.
    if (!store && !reportRefusal(error)) throw error;
    process.exitCode = 1;
  } finally { store?.close(); }
}
