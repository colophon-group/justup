// Job descriptions, read when the AI filter checks a posting and never stored.
// Read docs/job-data.md before changing the source, the limits or the cache.
import { httpsOrigin, integerEnv } from './config.mjs';
import { createSourceHost, readLimited, SourceFailure } from './source-host.mjs';

export const DEFAULT_DESCRIPTION_ORIGIN = 'https://jobseek-assets.colophon-group.org';
export const DEFAULT_DESCRIPTION_REQUESTS_PER_MINUTE = 480;
export const MAX_DESCRIPTION_BYTES = 512 * 1024;
const CACHE_CHARACTERS = 8 * 1024 * 1024, CACHE_TTL_MS = 3_600_000;
// The queue runner lives for weeks: a slowed host returns to its configured rate after this long without a 429.
const RATE_RECOVERY_MS = 10 * 60_000;
// Failures of our pacing, the host's rate limit and the caller, not of the description.
const DEFERRED = new Set(['timeout', 'cancelled', 'source_rate_limited']);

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
    if (stack.length >= 1024) throw new SourceFailure('invalid_html');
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


// Reads the visible text of a posting's description. `read` never throws. It
// returns `{text}`, or `{error}`: `unavailable` (no usable answer in time) and
// `missing` (not there, or empty) can change soon; `too_large` and `invalid` cannot.
// `deferred` says nothing about the posting: our own pacing, the host's rate limit
// or the caller's cutoff left it unread. `retryAt` is when the host can be asked again.
// Texts are reused for an hour, the least recently used dropped first, so checks
// of the same posting for several readers share one request.
export function createDescriptionReader({ origin = DEFAULT_DESCRIPTION_ORIGIN, requestsPerMinute = DEFAULT_DESCRIPTION_REQUESTS_PER_MINUTE,
  fetch, now = Date.now, sleep, timeoutMs = 5000, cacheCharacters = CACHE_CHARACTERS } = {}) {
  const host = createSourceHost({ requestsPerMinute, fetch, now, sleep, timeoutMs, attempts: 2, rateLimitAttempts: 2, retryDelayMs: 500,
    recoverAfterMs: RATE_RECOVERY_MS });
  const cache = new Map();
  let held = 0;
  const drop = (key) => { held -= cache.get(key).text.length; cache.delete(key); };
  function cached(key) {
    const entry = cache.get(key);
    if (!entry) return null;
    if (now() - entry.at >= CACHE_TTL_MS) { drop(key); return null; }
    cache.delete(key); cache.set(key, entry);
    return entry.text;
  }
  function keep(key, text) {
    if (cache.has(key)) drop(key);
    const at = now();
    cache.set(key, { text, at }); held += text.length;
    for (const [other, entry] of cache) if (at - entry.at >= CACHE_TTL_MS) drop(other);
    for (const oldest of cache.keys()) { if (held <= cacheCharacters) break; drop(oldest); }
  }
  async function load(url, options) {
    const response = await host.request(url, options);
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new SourceFailure(response.status === 404 || response.status === 410 ? 'missing' : 'unavailable');
    }
    const bytes = await readLimited(response, MAX_DESCRIPTION_BYTES, 'too_large');
    let text;
    try { text = htmlText(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { throw new SourceFailure('invalid'); }
    if (!text) throw new SourceFailure('missing');
    return text;
  }
  // `until` is the time by which every request, retries included, must have started.
  async function read(job, { until = Infinity, signal } = {}) {
    const path = `/job/${encodeURIComponent(job.id)}/${encodeURIComponent(job.descriptionLocale ?? 'en')}/latest.html`;
    // A posting whose title or company changed is a new version.
    const key = JSON.stringify([path, job.title, job.companyName]), known = cached(key);
    if (known != null) return { text: known };
    try {
      const text = await load(new URL(path, origin), { until, signal });
      keep(key, text);
      return { text };
    } catch (error) {
      if (DEFERRED.has(error?.code)) return { error: 'deferred', retryAt: host.readyAt() };
      return { error: ['missing', 'too_large', 'invalid'].includes(error?.code) ? error.code : 'unavailable' };
    }
  }
  return { read, stats: () => ({ ...host.stats(), cached: cache.size, cachedCharacters: held }) };
}
export function descriptionConfigFromEnv(env = process.env) {
  return { origin: httpsOrigin(env, 'DESCRIPTION_ORIGIN', DEFAULT_DESCRIPTION_ORIGIN),
    requestsPerMinute: integerEnv(env, 'DESCRIPTION_REQUESTS_PER_MINUTE') ?? DEFAULT_DESCRIPTION_REQUESTS_PER_MINUTE };
}
