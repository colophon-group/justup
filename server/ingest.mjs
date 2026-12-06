// Scheduled job ingest: sweep the public Jobseek search window into SQLite.
// Read docs/job-data.md before changing the source fields, paging or the run contract.
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { isIP } from 'node:net';
import { pathToFileURL } from 'node:url';
import { openStore, admissibleJob, SOURCE_WINDOW_MS, MAX_BODY_BYTES, MAX_SWEEP_JOBS } from './store.mjs';
import { validateCompanyIdentities } from './company-identities.mjs';
import { runtimeEnv, booleanEnv, integerEnv } from './config.mjs';
import { createPacer, retryAfterMs, MAX_PAUSE_MS } from './source-rate.mjs';
import { admitOrigin, ORIGIN_POLICY_VERSION, ORIGIN_REASONS } from './posting-origin.mjs';

export const DEFAULT_SOURCE = Object.freeze({
  keyUrl: 'https://jseek.co/api/typesense-key',
  searchOrigin: 'https://typesense.colophon-group.org',
  assetOrigin: 'https://jobseek-assets.colophon-group.org',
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
export const DEFAULT_ASSET_REQUESTS_PER_MINUTE = 480;
export const DEFAULT_MAX_BODY_REQUESTS = 10_000;
// The unit stops a run at 45 minutes; the run ends itself before that.
export const DEFAULT_RUN_DEADLINE_MS = 40 * 60_000;
export const COMMIT_MARGIN_MS = 5 * 60_000;
const MAX_CONSECUTIVE_BODY_FAILURES = 20;
const MISSING_BODY_RETRY_MS = 24 * 3_600_000;
const SWEEP_SHORTFALL = 0.05, SWEEP_SHORTFALL_MIN = 25;
const MAX_RETRY_DELAY_MS = 30_000;
const LOOKUP_BATCH = 100;
const COMPANY_BATCH = 250;
const JSON_LIMIT = 8 * 1024 * 1024;
const KEY_MAX_AGE_MS = 5 * 60_000;
export const DEFAULT_BODY_BUDGET_BYTES = 64 * 1024 * 1024;
const EMPLOYMENT = new Set(['full_time', 'part_time', 'contract', 'temporary', 'volunteer', 'full_or_part']);
const IDENTIFIER = /^[A-Za-z0-9_-]{1,128}$/u;
const LOCALE = /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})*$/u;
const CONTROL = /[\u0000-\u001f\u007f]/gu;
const ATS_DOMAINS = ['greenhouse.io', 'lever.co', 'workdayjobs.com', 'myworkdayjobs.com', 'smartrecruiters.com', 'ashbyhq.com',
  'bamboohr.com', 'recruitee.com', 'personio.com', 'personio.de', 'teamtailor.com', 'icims.com', 'jobvite.com',
  'successfactors.com', 'oraclecloud.com'];

// A run-level failure with a short class for logs and the run table. It never
// carries request headers, keys, response bodies or source content.
export class IngestFailure extends Error {
  constructor(code) { super(code); this.code = code; }
}
const iso = (ms) => new Date(ms).toISOString();
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function readLimited(response, limit, tooLarge) {
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) { await reader.cancel().catch(() => {}); throw new IngestFailure(tooLarge); }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

// HTTPS client for the three source hosts: bounded time, size and retries, no redirects.
export function createSourceClient({ keyUrl = DEFAULT_SOURCE.keyUrl, searchOrigin = DEFAULT_SOURCE.searchOrigin,
  assetOrigin = DEFAULT_SOURCE.assetOrigin, fetch = globalThis.fetch, timeoutMs = 20_000, attempts = 3,
  rateLimitAttempts = 6, retryDelayMs = 1000, searchRequestsPerMinute = DEFAULT_SEARCH_REQUESTS_PER_MINUTE,
  assetRequestsPerMinute = DEFAULT_ASSET_REQUESTS_PER_MINUTE, sleep = delay, now = Date.now,
  userAgent = 'Mozilla/5.0 (compatible; Justup job ingest)' } = {}) {
  const search = new URL(searchOrigin), assets = new URL(assetOrigin);
  const searchPort = search.port || (search.protocol === 'https:' ? '443' : '80');
  const pacers = {
    key: createPacer({ requestsPerMinute: searchRequestsPerMinute, sleep, now }),
    search: createPacer({ requestsPerMinute: searchRequestsPerMinute, sleep, now }),
    asset: createPacer({ requestsPerMinute: assetRequestsPerMinute, sleep, now }),
  };
  let key = null;
  // One request through the host's pacer. A 429 is retried after Retry-After
  // (failing if that exceeds MAX_PAUSE_MS) or an exponential delay, and slows
  // the host for the rest of the run; 5xx and network errors are retried too.
  // `until` is the run's cutoff: a request that cannot start before it fails with `timeout`.
  async function request(host, url, { method = 'GET', headers = {}, body, until = Infinity } = {}) {
    const pacer = pacers[host];
    for (let attempt = 1; ; attempt++) {
      try { await pacer.start(until); } catch (error) { throw new IngestFailure(error.code); }
      let response, failure;
      try {
        response = await fetch(url, { method, body, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
          headers: { 'User-Agent': userAgent, ...headers } });
        pacer.observe(response.headers);
        if (response.status === 429) failure = 'source_rate_limited';
        else if (response.status >= 500) failure = 'source_unavailable';
      } catch { failure = 'source_unreachable'; }
      if (!failure) return response;
      await response?.body?.cancel().catch(() => {});
      if (attempt >= (failure === 'source_rate_limited' ? rateLimitAttempts : attempts)) throw new IngestFailure(failure);
      const asked = retryAfterMs(response?.headers.get('retry-after') ?? null, now());
      if (asked != null && asked > MAX_PAUSE_MS) throw new IngestFailure(failure);
      const wait = asked ?? Math.min(retryDelayMs * 2 ** (attempt - 1), MAX_RETRY_DELAY_MS);
      pacer.retried();
      if (failure === 'source_rate_limited') pacer.throttled(wait); else pacer.hold(wait);
    }
  }
  // Request counts and the last advertised limit per host, for the run's log line.
  const stats = () => Object.fromEntries(Object.entries(pacers).map(([host, { stats: value }]) => [host, { ...value }]));
  async function json(url, options, failure) {
    const response = await request('key', url, options);
    if (!response.ok) { await response.body?.cancel().catch(() => {}); throw new IngestFailure(failure); }
    try { return JSON.parse((await readLimited(response, JSON_LIMIT, 'source_response_too_large')).toString('utf8')); }
    catch (error) { if (error instanceof IngestFailure) throw error; throw new IngestFailure('source_invalid_json'); }
  }
  // The public endpoint mints a short-lived search-only key for the host it names.
  async function mint(until) {
    const bootstrap = await json(keyUrl, { until }, 'key_unavailable');
    if (!bootstrap || typeof bootstrap.host !== 'string' || bootstrap.host.toLowerCase().replace(/\.$/u, '') !== search.hostname
        || `${bootstrap.protocol}:` !== search.protocol || String(bootstrap.port) !== searchPort) throw new IngestFailure('key_host_mismatch');
    if (typeof bootstrap.apiKey !== 'string' || bootstrap.apiKey.length < 1 || bootstrap.apiKey.length > 4096) throw new IngestFailure('key_unavailable');
    key = { value: bootstrap.apiKey, at: now() };
  }
  async function query(parameters, { until = Infinity } = {}) {
    for (let renewed = false; ; renewed = true) {
      if (!key || now() - key.at >= KEY_MAX_AGE_MS) await mint(until);
      const response = await request('search', new URL('/multi_search', search), { method: 'POST', until,
        headers: { 'Content-Type': 'application/json', 'X-TYPESENSE-API-KEY': key.value },
        body: JSON.stringify({ searches: [parameters] }) });
      if ((response.status === 401 || response.status === 403) && !renewed) {
        await response.body?.cancel().catch(() => {}); key = null; continue;
      }
      if (!response.ok) { await response.body?.cancel().catch(() => {}); throw new IngestFailure('search_unavailable'); }
      let result;
      try { result = JSON.parse((await readLimited(response, JSON_LIMIT, 'source_response_too_large')).toString('utf8')); }
      catch (error) { if (error instanceof IngestFailure) throw error; throw new IngestFailure('source_invalid_json'); }
      const item = Array.isArray(result?.results) && result.results.length === 1 ? result.results[0] : null;
      if (!item || typeof item !== 'object' || 'error' in item) throw new IngestFailure('search_invalid');
      return item;
    }
  }
  // Description bytes for one posting and locale, a body error code, or
  // `deferred` when the run's cutoff came first.
  async function body(id, locale, { until = Infinity } = {}) {
    const url = new URL(`/job/${encodeURIComponent(id)}/${encodeURIComponent(locale)}/latest.html`, assets);
    let response;
    try { response = await request('asset', url, { until }); }
    catch (error) { return error.code === 'timeout' ? { deferred: true } : { error: 'body_unavailable', url: url.href }; }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return { error: response.status === 404 || response.status === 410 ? 'body_missing' : 'body_unavailable', url: url.href };
    }
    try { return { bytes: await readLimited(response, MAX_BODY_BYTES, 'body_too_large'), url: url.href }; }
    catch (error) { return { error: error.code === 'body_too_large' ? 'body_too_large' : 'body_unavailable', url: url.href }; }
  }
  return { query, body, stats };
}

// The well-formed documents of a result page and the page's raw hit count.
function documents(result, limit) {
  const hits = result.hits;
  if (!Array.isArray(hits) || hits.length > limit) throw new IngestFailure('search_invalid');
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

// One search document as a store record without a description, or null when
// it is not an active, unreserved posting with content inside the window.
export function normalizeDocument(input, fetchedAt, windowStart, windowEnd) {
  if (!input || typeof input !== 'object') return null;
  const raw = Object.fromEntries(SOURCE_FIELDS.filter((key) => Object.hasOwn(input, key)).map((key) => [key, input[key]]));
  const first = sourceTime(raw.first_seen_at), title = text(raw.title, 500), companyName = text(raw.company_name, 256);
  const sourceUrl = safeUrl(raw.source_url);
  if (typeof raw.id !== 'string' || !IDENTIFIER.test(raw.id) || typeof raw.company_id !== 'string' || !IDENTIFIER.test(raw.company_id)
      || first == null || first < windowStart || first > windowEnd || !title || !companyName || !sourceUrl
      || raw.is_active !== true || raw.has_content !== true || raw.tdm_reserved !== false) return null;
  const locales = [...new Set(Array.isArray(raw.locales) ? raw.locales.filter((value) => typeof value === 'string' && LOCALE.test(value)) : [])].slice(0, 20);
  const arrays = Object.fromEntries(['location_direct_ids', 'location_names', 'location_types', 'location_geo_types']
    .map((name) => [name, Array.isArray(raw[name]) ? raw[name] : []]));
  const locations = [];
  for (let position = 0; position < Math.min(64, Math.max(0, ...Object.values(arrays).map((value) => value.length))); position++) {
    const name = text(arrays.location_names[position], 200) || null, id = locationId(arrays.location_direct_ids[position]);
    const workplace = ['onsite', 'remote', 'hybrid'].includes(arrays.location_types[position]) ? arrays.location_types[position] : 'unknown';
    if (name || id) locations.push({ id, name, workplace, geoType: text(arrays.location_geo_types[position], 40) || null });
  }
  const employmentRaw = typeof raw.employment_type === 'string' ? [raw.employment_type] : Array.isArray(raw.employment_type) ? raw.employment_type : [];
  const employmentTypes = [...new Set(employmentRaw.filter((value) => EMPLOYMENT.has(value)))];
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
    locales, locations, employmentTypes,
    seniority: seniorityId || seniorityName ? { id: seniorityId || null, name: seniorityName || null } : null,
    salary: salaryMin != null || salaryMax != null ? { min: salaryMin, max: salaryMax, currency: currency || null, period: period || null } : null,
    occupation,
    experience: { min: experienceMin != null && experienceMin <= 99 ? experienceMin : null,
      max: openEnded || experienceMax == null || experienceMax > 99 ? null : experienceMax, openEnded },
    bodyText: null,
    evidence: { source: 'jobseek_public', metadataFetchedAt: fetchedAt, bodyFetchedAt: null, bodyUrl: null, bodySha256: null,
      textSha256: null, normalizationVersion: 1, bodyBytes: 0, truncated: false, aiEligible: false, bodyError: null },
  };
}

const SKIP = new Set(['script', 'style', 'noscript', 'template', 'svg', 'head', 'iframe']);
const RAW_TEXT_END = { script: /<\/script\s*>/giu, style: /<\/style\s*>/giu };
const BLOCK = new Set(['p', 'div', 'section', 'article', 'header', 'footer', 'li', 'ul', 'ol', 'br', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'table', 'tr', 'td']);
const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—',
  hellip: '…', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', bull: '•', middot: '·',
  copy: '©', reg: '®', trade: '™', euro: '€', pound: '£', shy: '­', laquo: '«', raquo: '»',
  auml: 'ä', ouml: 'ö', uuml: 'ü', Auml: 'Ä', Ouml: 'Ö', Uuml: 'Ü', szlig: 'ß',
  eacute: 'é', egrave: 'è', ecirc: 'ê', agrave: 'à', aacute: 'á', ccedil: 'ç', iacute: 'í',
  oacute: 'ó', uacute: 'ú', ntilde: 'ñ', Eacute: 'É' };
function decodeEntities(value) {
  return value.replace(/&(#\d{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z]{2,8});/gu, (match, name) => {
    if (name[0] !== '#') return Object.hasOwn(ENTITIES, name) ? ENTITIES[name] : match;
    const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '�';
  });
}
function attributes(source) {
  const result = new Map();
  for (const [, name, , double, single, bare] of source.matchAll(/([^\s"'>/=]+)(\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/gu)) {
    result.set(name.toLowerCase(), decodeEntities(double ?? single ?? bare ?? ''));
  }
  return result;
}
// End of a tag's attribute text: the index of its closing `>`, skipping
// quoted runs, or -1 when the input ends first.
function tagEnd(html, index) {
  for (let at = index; at < html.length; at++) {
    const char = html[at];
    if (char === '>') return at;
    if (char === '"' || char === "'") {
      at = html.indexOf(char, at + 1);
      if (at < 0) return -1;
    }
  }
  return -1;
}
const NAME_END = /[\s/>]/u;
// Visible text of a description: hidden elements, scripts and styles removed,
// block elements on their own lines, whitespace collapsed. One forward pass, so
// the time is linear in the input. An unterminated tag ends the markup: the
// rest is kept as text.
export function htmlText(html) {
  const parts = [], stack = [], open = new Map();
  const hiddenNow = () => stack.length > 0 && stack.at(-1).hidden;
  const text = (from, to) => { if (to > from && !hiddenNow()) parts.push(decodeEntities(html.slice(from, to))); };
  const pop = (length) => { for (const entry of stack.splice(length)) open.set(entry.name, open.get(entry.name) - 1); };
  let index = 0;
  while (index < html.length) {
    const lt = html.indexOf('<', index);
    if (lt < 0) break;
    text(index, lt);
    const next = html[lt + 1] ?? '';
    if (html.startsWith('<!--', lt)) {
      const close = html.indexOf('-->', lt + 4);
      index = close < 0 ? html.length : close + 3;
      continue;
    }
    if (next === '!' || next === '?') {
      const close = html.indexOf('>', lt + 2);
      index = close < 0 ? html.length : close + 1;
      continue;
    }
    const closing = next === '/', nameAt = lt + (closing ? 2 : 1);
    if (!/[A-Za-z]/u.test(html[nameAt] ?? '')) { text(lt, lt + 1); index = lt + 1; continue; }
    let nameEnd = nameAt + 1;
    while (nameEnd < html.length && !NAME_END.test(html[nameEnd])) nameEnd++;
    const end = tagEnd(html, nameEnd);
    if (end < 0) { index = lt; break; }
    const name = html.slice(nameAt, nameEnd).toLowerCase(), attributeText = html.slice(nameEnd, end);
    index = end + 1;
    if (closing) {
      const hidden = hiddenNow();
      if (open.get(name) > 0) pop(stack.findLastIndex((entry) => entry.name === name));
      if (!hidden && BLOCK.has(name)) parts.push('\n');
      continue;
    }
    if (stack.length >= 1024) throw new IngestFailure('body_invalid_html');
    const attrs = attributes(attributeText), style = (attrs.get('style') ?? '').replace(/\s+/gu, '').toLowerCase();
    const hidden = hiddenNow() || SKIP.has(name) || attrs.has('hidden') || (attrs.get('aria-hidden') ?? '').toLowerCase() === 'true'
      || style.includes('display:none') || style.includes('visibility:hidden');
    if (!hidden && BLOCK.has(name)) parts.push('\n');
    const push = () => { stack.push({ name, hidden }); open.set(name, (open.get(name) ?? 0) + 1); };
    if (Object.hasOwn(RAW_TEXT_END, name)) {
      // Script and style content is never markup: skip to the matching end tag.
      const close = RAW_TEXT_END[name];
      close.lastIndex = index;
      index = close.exec(html)?.index ?? html.length;
      push();
    } else if (!VOID.has(name) && !attributeText.trimEnd().endsWith('/')) push();
  }
  text(index, html.length);
  return parts.join('').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/gu, '').split('\n')
    .map((line) => line.replace(/\s+/gu, ' ').trim()).filter(Boolean).join('\n');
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
async function eachLimited(items, limit, work) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await work(items[next++]);
  }));
}

// Fetch and reduce one description into the job's evidence. Returns the text
// bytes stored, whether the read failed, or that the cutoff deferred it.
async function describe(client, job, now, until) {
  const locale = job.locales[0] ?? 'en';
  const read = await client.body(job.id, locale, { until });
  if (read.deferred) return { deferred: true };
  const evidence = job.evidence;
  if (read.error) {
    // An oversized description is final and a missing one is retried after a
    // day (both are observations); an unavailable one is retried next run.
    const observed = read.error === 'body_too_large' || read.error === 'body_missing';
    Object.assign(evidence, { bodyError: read.error, truncated: read.error === 'body_too_large',
      bodyFetchedAt: observed ? iso(now()) : null, bodyUrl: read.url });
    return { bytes: 0, failed: read.error !== 'body_too_large' };
  }
  Object.assign(evidence, { bodyFetchedAt: iso(now()), bodyUrl: read.url, bodyBytes: read.bytes.length,
    bodySha256: createHash('sha256').update(read.bytes).digest('hex') });
  let html;
  try { html = new TextDecoder('utf-8', { fatal: true }).decode(read.bytes); }
  catch { evidence.bodyError = 'body_invalid_utf8'; return { bytes: 0 }; }
  let bodyText;
  try { bodyText = htmlText(html) || null; } catch { evidence.bodyError = 'body_invalid_html'; return { bytes: 0 }; }
  if (!bodyText) return { bytes: 0 };
  job.bodyText = bodyText;
  Object.assign(evidence, { textSha256: createHash('sha256').update(bodyText).digest('hex'), aiEligible: [...bodyText].length >= 200 });
  return { bytes: Buffer.byteLength(bodyText) };
}

// One run: sweep the window, look up open jobs the sweep missed, describe new
// jobs within the body budget, then commit everything in one transaction.
export async function runIngest({ store, client, now = Date.now, bodyBudgetBytes = DEFAULT_BODY_BUDGET_BYTES,
  maxBodyRequests = DEFAULT_MAX_BODY_REQUESTS, deadlineMs = DEFAULT_RUN_DEADLINE_MS, bodyConcurrency = 4, log = () => {} }) {
  const startedAt = now();
  // Requests stop at the cutoff, which leaves COMMIT_MARGIN_MS of the deadline for the commit.
  const until = startedAt + deadlineMs - COMMIT_MARGIN_MS;
  let deferred = 0, rejected = 0;
  try {
    const windowStart = startedAt - SOURCE_WINDOW_MS;
    const state = store.ingestState({ windowStart, missingBefore: startedAt - MISSING_BODY_RETRY_MS });
    const base = { collection: 'job_posting', q: '*', query_by: 'title', include_fields: SOURCE_FIELDS.join(',') };
    // The upper bound is pinned to the start, so arrivals during the sweep do
    // not shift later pages. Jobs that close mid-sweep can shift a page; the
    // lookup of open jobs below finds any known job a page skipped.
    const filter = `is_active:=true && has_content:=true && tdm_reserved:!=true && first_seen_at:>=${Math.ceil(windowStart / 1000)} && first_seen_at:<=${Math.floor(startedAt / 1000)}`;
    const jobs = new Map(), sources = new Map();
    const keep = (job, raw) => { jobs.set(job.id, job); sources.set(job.id, Object.fromEntries(SOURCE_FIELDS.filter((key) => Object.hasOwn(raw, key)).map((key) => [key, raw[key]]))); };
    let found = null, received = 0;
    for (let page = 1; ; page++) {
      const result = await client.query({ ...base, filter_by: filter, sort_by: 'first_seen_at:desc', per_page: PAGE_SIZE, page }, { until });
      if (found == null) {
        if (!Number.isSafeInteger(result.found) || result.found < 0) throw new IngestFailure('search_invalid');
        if (result.found > MAX_SWEEP_JOBS) throw new IngestFailure('sweep_too_large');
        found = result.found;
      }
      const fetchedAt = iso(now()), docs = documents(result, PAGE_SIZE);
      for (const raw of docs) {
        const job = normalizeDocument(raw, fetchedAt, windowStart, startedAt);
        if (job && !jobs.has(job.id)) keep(job, raw);
      }
      received += docs.received;
      if (docs.received < PAGE_SIZE) break;
      if (page * PAGE_SIZE >= MAX_SWEEP_JOBS) throw new IngestFailure('sweep_too_large');
    }
    // Postings closing mid-sweep shift pages a little; far fewer hits than
    // `found` means pages were lost, and an incomplete sweep would hide jobs.
    if (found - received > Math.max(SWEEP_SHORTFALL_MIN, found * SWEEP_SHORTFALL)) throw new IngestFailure('sweep_incomplete');
    const absent = [...state.openIds].filter((id) => !jobs.has(id) && IDENTIFIER.test(id));
    const observations = [];
    for (let start = 0; start < absent.length; start += LOOKUP_BATCH) {
      const batch = absent.slice(start, start + LOOKUP_BATCH), wanted = new Set(batch);
      const result = await client.query({ ...base, filter_by: idFilter(batch), per_page: PAGE_SIZE }, { until });
      const observedAt = iso(now());
      for (const raw of documents(result, PAGE_SIZE)) {
        if (!wanted.delete(raw.id)) continue;
        if (raw.tdm_reserved === true || raw.is_active === false) {
          observations.push({ id: raw.id, active: raw.is_active !== false, reserved: raw.tdm_reserved === true, observedAt });
        } else {
          const job = normalizeDocument(raw, observedAt, windowStart, startedAt);
          if (job) keep(job, raw);
        }
      }
    }
    // Every swept company is read from the source's company index: admission
    // needs its slug, and its website gives the official host. A failed lookup
    // fails the run, since unclassified postings could not be admitted.
    const companies = new Map(), ambiguous = new Set();
    const companyIds = [...new Set([...jobs.values()].map((job) => job.companyId))];
    for (let start = 0; start < companyIds.length; start += COMPANY_BATCH) {
      const batch = companyIds.slice(start, start + COMPANY_BATCH), wanted = new Set(batch);
      const rows = documents(await client.query({ collection: 'company', q: '*', query_by: 'name', filter_by: idFilter(batch),
        include_fields: 'id,slug,website', per_page: batch.length }, { until }), batch.length);
      for (const row of rows) {
        if (!wanted.has(row.id)) continue;
        if (companies.has(row.id)) ambiguous.add(row.id);
        companies.set(row.id, row);
      }
    }
    for (const id of ambiguous) companies.delete(id);
    // Origin admission comes before descriptions: a rejected posting is never fetched.
    const rejections = Object.fromEntries(ORIGIN_REASONS.map((reason) => [reason, 0]));
    for (const [id, job] of jobs) {
      const verdict = admitOrigin(sources.get(id), companies.get(job.companyId));
      if (verdict !== 'direct') { rejections[verdict]++; jobs.delete(id); }
    }
    const companyIdentities = [];
    for (const companyId of new Set([...jobs.values()].map((job) => job.companyId))) {
      const domain = state.identifiedCompanies.has(companyId) ? null : officialDomain(companies.get(companyId)?.website);
      if (!domain) continue;
      try { companyIdentities.push(...validateCompanyIdentities([{ companyId, officialDomain: domain }])); } catch { /* Not an official host. */ }
    }
    const undescribed = [...jobs.values()].filter((job) => !state.describedIds.has(job.id));
    // Descriptions are optional: the rest are deferred at the budget, the
    // cutoff, or after a run of consecutive failures (the host is struggling).
    let budget = bodyBudgetBytes, requests = maxBodyRequests, failures = 0;
    await eachLimited(undescribed, bodyConcurrency, async (job) => {
      if (budget <= 0 || requests <= 0 || failures >= MAX_CONSECUTIVE_BODY_FAILURES || now() >= until) { deferred++; return; }
      requests--;
      const outcome = await describe(client, job, now, until);
      if (outcome.deferred) { deferred++; return; }
      failures = outcome.failed ? failures + 1 : 0;
      budget -= outcome.bytes;
    });
    const verifiedAt = now();
    const admitted = [...jobs.values()].filter((job) => admissibleJob(job, startedAt, verifiedAt) || (rejected++, false));
    const result = store.importSnapshot({ schemaVersion: 1, snapshotAt: iso(startedAt), verifiedAt: iso(verifiedAt), found,
      jobs: admitted, observations, companyIdentities, origin: { policyVersion: ORIGIN_POLICY_VERSION, rejected: rejections } });
    const summary = { event: 'ingest', status: 'succeeded', found, seen: result.seen, new: result.new, updated: result.updated,
      closed: result.closed, failed: result.failed + rejected, rejected: rejections, deferred, durationMs: now() - startedAt,
      hosts: client.stats() };
    log(summary);
    return summary;
  } catch (error) {
    const code = error instanceof IngestFailure || /^[a-z][a-z0-9_]{0,63}$/u.test(error?.code ?? '') ? error.code : 'internal_error';
    const finishedAt = Math.max(now(), startedAt);
    try { store.recordFailedRun({ startedAt, finishedAt, error: code }); } catch { /* The log line still reports the failure. */ }
    log({ event: 'ingest', status: 'failed', error: code, durationMs: finishedAt - startedAt, hosts: client.stats() });
    throw error instanceof IngestFailure ? error : Object.assign(new IngestFailure(code), { cause: error });
  }
}

function httpsOrigin(env, suffix, fallback, { path = false } = {}) {
  const value = runtimeEnv(env, suffix) ?? fallback;
  let url;
  try { url = new URL(value); } catch { throw new TypeError(`Invalid runtime configuration: ${suffix}.`); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
      || (!path && url.pathname !== '/')) throw new TypeError(`Invalid runtime configuration: ${suffix}.`);
  return path ? url.href : url.origin;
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
    assetOrigin: httpsOrigin(env, 'INGEST_ASSET_ORIGIN', DEFAULT_SOURCE.assetOrigin),
    bodyBudgetBytes: integerEnv(env, 'INGEST_BODY_BUDGET_BYTES') ?? DEFAULT_BODY_BUDGET_BYTES,
    maxBodyRequests: integerEnv(env, 'INGEST_MAX_BODY_REQUESTS') ?? DEFAULT_MAX_BODY_REQUESTS,
    searchRequestsPerMinute: integerEnv(env, 'INGEST_SEARCH_REQUESTS_PER_MINUTE') ?? DEFAULT_SEARCH_REQUESTS_PER_MINUTE,
    assetRequestsPerMinute: integerEnv(env, 'INGEST_ASSET_REQUESTS_PER_MINUTE') ?? DEFAULT_ASSET_REQUESTS_PER_MINUTE,
    deadlineMs: deadlineEnv(env),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const config = ingestConfigFromEnv();
  if (!config.dbPath) throw new Error('Set an explicit JUSTUP_DB_PATH.');
  process.umask(config.sharedState ? 0o007 : 0o077);
  const store = openStore(config.dbPath, { sharedState: config.sharedState });
  try {
    await runIngest({ store, client: createSourceClient(config), bodyBudgetBytes: config.bodyBudgetBytes, maxBodyRequests: config.maxBodyRequests,
      deadlineMs: config.deadlineMs,
      log: (line) => console.log(JSON.stringify(line)) });
  } catch { process.exitCode = 1; }
  finally { store.close(); }
}
