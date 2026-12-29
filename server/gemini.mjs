// Google Gemini generateContent API transport for plain model calls (search
// interpretation, Hiring Wire), the Gemini harness adapter for company
// resolution (with Google Search grounding), and the provider's prices, key
// variable and spend limits. Every request reserves its upper bound in the
// shared spend ledger first. Runs in the runner only; the API process imports
// the limits and constants, never the key.
import { integerEnv, runtimeEnv } from './config.mjs';
import { validateCompanyUrl } from './companies.mjs';
import { WEB_SEARCH_TOOL } from './harness.mjs';
import { canonicalEnums, decoderSchema, validateModelData } from './model-output.mjs';
import { MONTH_WINDOW_DAYS, readerShare, turnedAway } from './spend-ledger.mjs';

export const GEMINI_PROVIDER = 'gemini';
export const GEMINI_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/models';
const GROUNDING_REDIRECT_HOST = 'vertexaisearch.cloud.google.com';
const GROUNDING_REDIRECT_PREFIX = '/grounding-api-redirect/';

// Published Paid Tier prices in nanodollars per token, pinned with each model.
export const MODELS = Object.freeze({
  'gemini-2.5-flash-lite': Object.freeze({ input: 100, output: 400, cacheRead: 10, maxContext: 1_000_000 }),
  'gemini-2.5-flash': Object.freeze({ input: 300, output: 2500, cacheRead: 30, maxContext: 1_000_000 }),
});
// Paid Tier overage ceiling for Google Search grounding: 35 USD per 1,000
// grounded prompts, on top of tokens, so the ledger never under-reserves.
export const GOOGLE_SEARCH_NANODOLLARS = 35_000_000;

// One row per workload. The model is the cheapest viable one; the evals pin it.
export const WORKLOADS = Object.freeze({
  search_intent: Object.freeze({ model: 'gemini-2.5-flash-lite', maxTokens: 2000, timeoutMs: 30_000 }),
  hiring_wire: Object.freeze({ model: 'gemini-2.5-flash-lite', maxTokens: 4000, timeoutMs: 90_000 }),
  company_resolution: Object.freeze({ model: 'gemini-2.5-flash-lite', maxTokens: 2000, timeoutMs: 30_000 }),
});

// The app's monthly limit stays below the key's billing cap so reaching the
// provider's own cap is an alarm, not the primary brake.
export const MAX_MONTHLY_LIMIT_NANODOLLARS = 45_000_000_000;
export const DEFAULT_LIMITS = Object.freeze({
  monthlyNanodollars: 40_000_000_000,
  dailyNanodollars: 1_300_000_000,
  visitorDailyNanodollars: 50_000_000,
  accountDailyNanodollars: 250_000_000,
  heldBackDailyNanodollars: Object.freeze({ hiring_wire: 150_000_000 }),
  workloadDailyNanodollars: Object.freeze({
    search_intent: 1_000_000_000,
    hiring_wire: 500_000_000,
    company_resolution: 600_000_000,
  }),
});

// Tokens never exceed the bytes they encode; this covers request framing.
const FRAMING_TOKENS = 1024;
// Upper-bound allowance for server-side Google Search grounding snippets added
// to promptTokenCount during a grounded web_discovery call.
const GROUNDING_CONTEXT_TOKENS = 32_768;
const MAX_RESPONSE_BYTES = 262_144;
export const SEARCH_RESULTS_MAX = 20;
const MAX_GROUNDING_REDIRECTS = 3;
const MAX_GROUNDING_RESOLVES = 3;
const GROUNDING_REDIRECT_TIMEOUT_MS = 3_000;
const RETRYABLE = new Map([
  [408, 'provider_unavailable'],
  [429, 'provider_rate_limited'],
  [500, 'provider_unavailable'],
  [502, 'provider_unavailable'],
  [503, 'provider_unavailable'],
  [504, 'provider_unavailable'],
  [529, 'provider_unavailable'],
]);
// Whether a refusal ends with the UTC day: the app's or the workload's daily limit.
export const isDailyLimit = (refusal) => refusal?.scope === 'day' || refusal?.scope === 'workload';
const SPEND_CODES = new Set(['budget_exhausted', 'budget_halted', 'budget_unavailable']);
const KEY_INVALID_MESSAGE = /api key.*(?:not valid|invalid|expired|revoked)|invalid api key/iu;
const KEY_LIMIT_MESSAGE = /billing|credit balance|spend(?:ing)? limit|usage limit|account.*suspended/iu;

export class ModelError extends Error {
  constructor(code, details = {}) {
    super(`Model provider: ${code}`);
    this.name = 'ModelError';
    this.code = code;
    Object.assign(this, details);
  }
}

const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const count = (v) => Number.isSafeInteger(v) && v >= 0;
const bytes = (v) => Buffer.byteLength(JSON.stringify(v));
const validApiKey = (key) => typeof key === 'string' && key.length >= 20 && !/[\s\u0000-\u001f\u007f]/u.test(key);
const validEndpoint = (endpoint) => typeof endpoint === 'string' && /^https:\/\/[^\s]+$/u.test(endpoint);

// Read by the runner and by the API, which refuses a search at submission when
// the runner would refuse it. The monthly limit stays under 45 USD.
export function readModelLimits(env = process.env) {
  const read = (name, fallback) => integerEnv(env, `GEMINI_${name}_LIMIT_NANODOLLARS`) ?? fallback;
  const limits = {
    monthlyNanodollars: read('MONTHLY', DEFAULT_LIMITS.monthlyNanodollars),
    dailyNanodollars: read('DAILY', DEFAULT_LIMITS.dailyNanodollars),
    visitorDailyNanodollars: read('VISITOR_DAILY', DEFAULT_LIMITS.visitorDailyNanodollars),
    accountDailyNanodollars: read('ACCOUNT_DAILY', DEFAULT_LIMITS.accountDailyNanodollars),
    heldBackDailyNanodollars: { hiring_wire: read('WIRE_HELD_BACK_DAILY', DEFAULT_LIMITS.heldBackDailyNanodollars.hiring_wire) },
    workloadDailyNanodollars: {
      search_intent: read('SEARCH_DAILY', DEFAULT_LIMITS.workloadDailyNanodollars.search_intent),
      hiring_wire: read('WIRE_DAILY', DEFAULT_LIMITS.workloadDailyNanodollars.hiring_wire),
      company_resolution: read('COMPANY_DAILY', DEFAULT_LIMITS.workloadDailyNanodollars.company_resolution),
    },
  };
  if (limits.monthlyNanodollars > MAX_MONTHLY_LIMIT_NANODOLLARS) {
    throw new Error('The model monthly limit must stay at or below 45 USD.');
  }
  assertReaderRoom(limits, 'search_intent', typicalReservationNanodollars('search_intent', readModelChoice(env)), { visitors: true });
  return limits;
}

// Refuses limits under which some readers could never run this workload once: the
// share of readers without full access of the month and of the day the Wire spends
// its whole limit, and the limits per account and, for work visitors may ask for, per visitor.
export function assertReaderRoom(limits, workload, reservationNanodollars, { visitors = false } = {}) {
  const day = limits.dailyNanodollars - Math.max(limits.heldBackDailyNanodollars.hiring_wire, limits.workloadDailyNanodollars.hiring_wire);
  const month = limits.monthlyNanodollars - MONTH_WINDOW_DAYS * limits.heldBackDailyNanodollars.hiring_wire;
  const room = Math.min(readerShare(Math.min(limits.workloadDailyNanodollars[workload], day, month), 'open'), limits.accountDailyNanodollars,
    ...(visitors ? [limits.visitorDailyNanodollars] : []));
  if (room < reservationNanodollars) throw new Error(`The daily model limits are too small: some readers could not run ${workload} once.`);
}

// Optional per-workload model choice, from the priced models only.
export function readModelChoice(env = process.env) {
  const choice = {};
  for (const [workload, name] of [['search_intent', 'SEARCH_MODEL'], ['hiring_wire', 'WIRE_MODEL'], ['company_resolution', 'COMPANY_MODEL']]) {
    const value = runtimeEnv(env, `GEMINI_${name}`);
    if (value === undefined) continue;
    if (!Object.hasOwn(MODELS, value)) throw new Error(`JUSTUP_GEMINI_${name} names an unpriced model.`);
    choice[workload] = value;
  }
  return choice;
}

// Read only by the runner when it is configured for the live provider.
export function readGeminiApiKey(env = process.env) {
  const key = env.GEMINI_API_KEY;
  if (!validApiKey(key)) throw new Error('GEMINI_API_KEY is missing or invalid.');
  return key;
}

// The ledger amount an ordinary request of this workload reserves: a 12 KB
// request at the input price plus the full output allowance. Accepts either a
// model name string or a {workload: model} map.
export function typicalReservationNanodollars(workload, modelOrModels = {}) {
  const row = WORKLOADS[workload];
  const chosen = typeof modelOrModels === 'string' ? modelOrModels : modelOrModels?.[workload] ?? row?.model;
  const price = MODELS[chosen];
  if (!row || !price) throw new ModelError('invalid_request');
  return (12_288 + FRAMING_TOKENS) * price.input + row.maxTokens * price.output;
}

function costOf(usage, price, webSearches = 0) {
  return usage.inputTokens * price.input + usage.outputTokens * price.output
    + usage.cacheReadTokens * price.cacheRead + webSearches * GOOGLE_SEARCH_NANODOLLARS;
}

function usageOf(value) {
  const u = value?.usageMetadata;
  if (!plain(u) || !count(u.promptTokenCount) || !count(u.candidatesTokenCount)) return null;
  const thoughts = u.thoughtsTokenCount ?? 0;
  const cacheRead = u.cachedContentTokenCount ?? 0;
  const toolUse = u.toolUsePromptTokenCount ?? 0;
  if (!count(thoughts) || !count(cacheRead) || !count(toolUse) || cacheRead > u.promptTokenCount) return null;
  const inputTokens = (u.promptTokenCount - cacheRead) + toolUse;
  const outputTokens = u.candidatesTokenCount + thoughts;
  if (!count(inputTokens) || !count(outputTokens)) return null;
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: 0,
  };
}

// Gemini may return a dated snapshot of the requested model (e.g.
// gemini-2.5-flash-lite-001), which is accepted as long as it does not name a
// different model in the price catalogue.
function matchesModel(returned, requested, catalogue) {
  if (returned === undefined) return true;
  if (typeof returned !== 'string' || !returned) return false;
  if (returned === requested) return true;
  if (Object.hasOwn(catalogue, returned)) return false;
  return returned.startsWith(`${requested}-`)
    && !Object.keys(catalogue).some((m) => m.length > requested.length && (returned === m || returned.startsWith(`${m}-`)));
}

function classifyError(status, error) {
  const message = String(error?.error?.message ?? '');
  const details = Array.isArray(error?.error?.details) ? error.error.details : [];
  const invalidKey = details.some((item) => item?.reason === 'API_KEY_INVALID') || KEY_INVALID_MESSAGE.test(message);
  if (status === 401 || status === 403 || (status === 400 && invalidKey)) return 'provider_auth';
  if (status === 400 && KEY_LIMIT_MESSAGE.test(message)) return 'provider_limit';
  return RETRYABLE.get(status) ?? 'invalid_request';
}

function candidateText(candidate) {
  const parts = candidate?.content?.parts;
  if (!Array.isArray(parts)) return null;
  return parts.filter((part) => plain(part) && part.thought !== true && typeof part.text === 'string').map((part) => part.text).join('');
}

async function readJson(response) {
  if (!response.body || !/application\/json/iu.test(response.headers.get('content-type') ?? '')) return null;
  const reader = response.body.getReader(), chunks = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_RESPONSE_BYTES) throw new Error('too large');
      chunks.push(value);
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    await reader.cancel().catch(() => {});
    return null;
  }
}

const defaultSleep = (ms, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(done, ms);
  function done() { signal?.removeEventListener('abort', abort); resolve(); }
  function abort() { clearTimeout(timer); reject(new ModelError('task_timeout')); }
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
});

// A string "null" where the schema allows null is repaired before validation.
function canonicalNulls(value, schema, root = schema, depth = 0) {
  const resolved = schema?.$ref?.startsWith('#/') ? schema.$ref.slice(2).split('/').reduce((a, k) => a?.[k], root) : schema;
  if (!plain(resolved) || depth > 32) return value;
  if (value === 'null' && (resolved.anyOf ?? []).some((branch) => branch?.type === 'null')) return null;
  if (resolved.anyOf) {
    const branch = resolved.anyOf.find((b) => (b?.type === 'object' && plain(value)) || (b?.type === 'array' && Array.isArray(value)));
    return branch ? canonicalNulls(value, branch, root, depth + 1) : value;
  }
  if (Array.isArray(value) && resolved.items) return value.map((item) => canonicalNulls(item, resolved.items, root, depth + 1));
  if (plain(value) && resolved.properties) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolved.properties[k] ? canonicalNulls(v, resolved.properties[k], root, depth + 1) : v]));
  }
  return value;
}

// Extract a single JSON object from candidate text when google_search grounding
// precludes native responseJsonSchema (raw JSON, markdown fences, or JSON with
// brief surrounding text). Linear scan; returns undefined if no valid object.
export function extractJsonObject(text) {
  if (typeof text !== 'string') return undefined;
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = JSON.parse(trimmed);
    if (plain(parsed)) return parsed;
  } catch { /* try fenced or embedded object */ }
  const fenced = /```(?:json)?\s*([\s\S]*?)\s*```/iu.exec(trimmed);
  if (fenced) {
    try {
      const parsed = JSON.parse(fenced[1]);
      if (plain(parsed)) return parsed;
    } catch { /* fall through to balanced brace scan */ }
  }
  const start = trimmed.indexOf('{');
  if (start < 0) return undefined;
  let depth = 0, inString = false, escaped = false;
  for (let i = start; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        try {
          const parsed = JSON.parse(trimmed.slice(start, i + 1));
          return plain(parsed) ? parsed : undefined;
        } catch {
          return undefined;
        }
      }
    }
  }
  return undefined;
}

function isGroundingRedirectUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && parsed.hostname.toLowerCase() === GROUNDING_REDIRECT_HOST
      && parsed.pathname.startsWith(GROUNDING_REDIRECT_PREFIX) && !parsed.port && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

function publicGroundingHostUrl(title) {
  if (typeof title !== 'string') return null;
  const trimmed = title.trim();
  if (!trimmed || trimmed.length > 253 || /[\s/:@?#]/u.test(trimmed)) return null;
  try {
    const url = validateCompanyUrl(`https://${trimmed}/`, { official: true });
    if (new URL(url).hostname === GROUNDING_REDIRECT_HOST) return null;
    return url;
  } catch {
    return null;
  }
}

function validatedPublicUrl(value) {
  if (typeof value !== 'string') return null;
  const cleaned = value.trim().replace(/#.*$/su, '');
  try {
    const url = validateCompanyUrl(cleaned);
    if (new URL(url).hostname === GROUNDING_REDIRECT_HOST) return null;
    return url;
  } catch {
    return null;
  }
}

// Safely resolve a Google Search grounding redirect URL via bounded HEAD
// requests with manual redirect handling. Only vertexaisearch.cloud.google.com
// is ever contacted; the final external Location is validated without fetching it.
export async function resolveGroundingRedirect(uri, { fetch: fetchImpl = globalThis.fetch, signal,
  maxRedirects = MAX_GROUNDING_REDIRECTS, timeoutMs = GROUNDING_REDIRECT_TIMEOUT_MS } = {}) {
  if (typeof fetchImpl !== 'function' || !isGroundingRedirectUrl(uri)) return null;
  const deadline = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
  let current = uri;
  for (let hop = 0; hop < maxRedirects; hop++) {
    if (combined.aborted || !isGroundingRedirectUrl(current)) return null;
    let response;
    try {
      response = await fetchImpl(current, { method: 'HEAD', redirect: 'manual', signal: combined });
    } catch {
      return null;
    }
    try { await response.body?.cancel?.(); } catch { /* ignore */ }
    if (![301, 302, 303, 307, 308].includes(response.status)) return null;
    const location = response.headers?.get?.('location');
    if (typeof location !== 'string' || !location.trim()) return null;
    let next;
    try { next = new URL(location, current).href; } catch { return null; }
    if (isGroundingRedirectUrl(next)) {
      current = next;
      continue;
    }
    return validatedPublicUrl(next);
  }
  return null;
}

const looksLikeBareHost = (title) => {
  const trimmed = title.trim().toLowerCase();
  return Boolean(trimmed) && !/[\s/:@?#]/u.test(trimmed)
    && (trimmed === 'localhost' || /^[0-9.]+$/u.test(trimmed) || trimmed.includes('.'));
};

// Extract public {title, url} entries from Gemini groundingChunks. Never emits
// vertexaisearch.cloud.google.com URLs. Prefers zero-hop host synthesis from
// chunk.web.title, falling back to bounded redirect resolution only when needed.
export async function extractGroundingResults(chunks, { resolveRedirect = null, signal } = {}) {
  if (!Array.isArray(chunks)) return [];
  const results = [], seen = new Set();
  let resolvedCount = 0;
  for (const chunk of chunks) {
    if (results.length >= SEARCH_RESULTS_MAX) break;
    const web = chunk?.web;
    if (!plain(web)) continue;
    const title = typeof web.title === 'string' ? web.title.trim().slice(0, 300) : '';
    const uri = typeof web.uri === 'string' ? web.uri.trim() : '';
    let url = null;
    if (uri && !isGroundingRedirectUrl(uri)) {
      url = validatedPublicUrl(uri);
    }
    if (!url) {
      url = publicGroundingHostUrl(title);
    }
    // Private, local, IP or redirect-proxy host titles are skipped without spending a redirect hop.
    if (!url && looksLikeBareHost(title)) continue;
    if (!url && typeof resolveRedirect === 'function' && isGroundingRedirectUrl(uri) && resolvedCount < MAX_GROUNDING_RESOLVES) {
      resolvedCount++;
      try {
        const target = await resolveRedirect(uri, { signal });
        url = validatedPublicUrl(target);
      } catch {
        url = null;
      }
    }
    if (url && !seen.has(url)) {
      seen.add(url);
      results.push({ title, url });
    }
  }
  return results;
}

function modelUrl(endpoint, model) {
  return `${endpoint.replace(/\/+$/u, '')}/${encodeURIComponent(model)}:generateContent`;
}

// models: optional {workload: model} choice. catalogue: the price table.
export function createModelClient({ ledger, apiKey, fetch: fetchImpl = globalThis.fetch, now = Date.now, sleep = defaultSleep,
  models = {}, catalogue = MODELS, maxRetries = 1, endpoint = GEMINI_ENDPOINT } = {}) {
  if (typeof ledger?.reserve !== 'function' || typeof ledger.settle !== 'function' || typeof ledger.status !== 'function'
      || typeof ledger.halt !== 'function' || typeof fetchImpl !== 'function' || !validApiKey(apiKey) || !validEndpoint(endpoint)) {
    throw new TypeError('A spend ledger, an API key and fetch are required.');
  }
  if (!plain(models) || Object.entries(models).some(([w, m]) => !Object.hasOwn(WORKLOADS, w) || !Object.hasOwn(catalogue, m))
      || Object.keys(WORKLOADS).some((w) => !Object.hasOwn(catalogue, models[w] ?? WORKLOADS[w].model))
      || !Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 1) {
    throw new TypeError('Invalid model configuration.');
  }
  const modelFor = (workload) => {
    if (!Object.hasOwn(WORKLOADS, workload)) throw new ModelError('invalid_request');
    return models[workload] ?? WORKLOADS[workload].model;
  };
  // A used-up budget is not "unavailable" for reader workloads: reserve() refuses
  // with the exact limit scope. Hiring Wire keeps the ledger's answer to wait for tomorrow.
  const available = (workload) => {
    if (!Object.hasOwn(WORKLOADS, workload)) return false;
    const state = ledger.status(GEMINI_PROVIDER, workload);
    return state.available || (workload !== 'hiring_wire' && state.reason === 'budget_exhausted');
  };
  const dailyLimitReached = (workload) => isDailyLimit(ledger.check({ provider: GEMINI_PROVIDER, workload, amountNanodollars: 1 }));

  // One request with its own reservation, settlement and at most one retry.
  async function send(workload, model, body, { subject, signal }) {
    const price = catalogue[model], requestBytes = bytes(body);
    const inputBound = requestBytes + FRAMING_TOKENS;
    if (inputBound > price.maxContext) throw new ModelError('invalid_request');
    const reservationNanodollars = inputBound * price.input + body.generationConfig.maxOutputTokens * price.output;
    const url = modelUrl(endpoint, model);
    for (let retry = 0; retry <= maxRetries; retry++) {
      if (signal.aborted) throw new ModelError('task_timeout');
      let reservation;
      try {
        reservation = ledger.reserve({ provider: GEMINI_PROVIDER, workload, subject, amountNanodollars: reservationNanodollars });
      } catch (e) {
        throw new ModelError(SPEND_CODES.has(e?.code) ? e.code : e?.code === 'invalid_request' ? 'invalid_request' : 'budget_unavailable',
          e?.scope ? { scope: e.scope } : {});
      }
      let settled = false;
      const settle = (actual) => {
        const result = ledger.settle(reservation.id, actual);
        settled = true;
        return result.overrun;
      };
      let backoffMs = 1000 * 2 ** retry, failure;
      try {
        const response = await fetchImpl(url, {
          method: 'POST',
          redirect: 'error',
          signal,
          headers: { 'x-goog-api-key': apiKey, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        if (!response.ok) {
          const retryAfter = response.headers.get('retry-after');
          if (retryAfter && /^\d+(?:\.\d+)?$/u.test(retryAfter)) backoffMs = Math.max(backoffMs, Number(retryAfter) * 1000);
          const error = await readJson(response);
          if (turnedAway(response.status)) settle(0);
          const code = classifyError(response.status, error);
          if (code === 'provider_auth' || code === 'provider_limit') ledger.halt(GEMINI_PROVIDER, code);
          throw new ModelError(code);
        }
        const value = await readJson(response);
        const usage = usageOf(value);
        if (!usage) throw new ModelError('invalid_output');
        const costNanodollars = costOf(usage, price);
        if (!count(costNanodollars)) throw new ModelError('invalid_output');
        const reportedModel = typeof value?.modelVersion === 'string' ? value.modelVersion : model;
        const spent = { model: reportedModel, usage, costNanodollars };
        if (settle(costNanodollars)) throw new ModelError('usage_overrun', { spent });
        // A reply from another model is billed as reported but never used.
        if (!matchesModel(value?.modelVersion, model, catalogue)) throw new ModelError('invalid_output', { spent });
        return { value, usage, costNanodollars };
      } catch (error) {
        // No usable reply: the provider may have billed it, so the reservation is spent.
        if (!settled) settle(null);
        failure = signal.aborted ? new ModelError('task_timeout') : error instanceof ModelError ? error : new ModelError('provider_unavailable');
      }
      if (retry >= maxRetries || !['provider_rate_limited', 'provider_unavailable'].includes(failure.code) || backoffMs > 5000) throw failure;
      await sleep(backoffMs, signal);
    }
  }

  // One request, with at most one retry, and its checked JSON answer.
  // subject: the ledger subject (spendSubject) the spend counts against, or null.
  async function call({ workload, system, input, prompt, schema, subject = null, signal } = {}) {
    const row = WORKLOADS[workload];
    if (!row || typeof system !== 'string' || !system || !plain(schema)) throw new ModelError('invalid_request');
    const userText = input !== undefined ? JSON.stringify(input) : typeof prompt === 'string' && prompt ? prompt : null;
    if (typeof userText !== 'string') throw new ModelError('invalid_request');
    const started = now(), model = modelFor(workload);
    const deadline = AbortSignal.timeout(row.timeoutMs), combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const body = {
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts: [{ text: userText }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        responseJsonSchema: decoderSchema(schema),
        maxOutputTokens: row.maxTokens,
        temperature: 0,
        thinkingConfig: { thinkingBudget: 0 },
      },
    };
    const { value, usage, costNanodollars } = await send(workload, model, body, { subject, signal: combined });
    // A rejected answer still reports what it spent, so execution records keep the cost.
    const reject = (details = {}) => new ModelError('invalid_output', { ...details, spent: { model, usage, costNanodollars } });
    const candidate = Array.isArray(value?.candidates) ? value.candidates[0] : null;
    // Refusal, MAX_TOKENS, SAFETY and any other finishReason give no usable answer.
    if (!candidate || candidate.finishReason !== 'STOP') throw reject();
    const text = candidateText(candidate);
    if (typeof text !== 'string') throw reject();
    let data;
    try { data = canonicalEnums(canonicalNulls(JSON.parse(text), schema), schema); } catch { throw reject(); }
    // The issues name paths and rule codes only, never output text.
    const issues = validateModelData(data, schema);
    if (issues.length) throw reject({ issues: issues.slice(0, 8) });
    return { data, usage, costNanodollars, model, durationMs: Math.max(0, now() - started) };
  }

  return { available, dailyLimitReached, call, complete: call, modelFor };
}

function buildHarnessBody({ system, input, schema, maxWebSearchCalls, maxOutputTokens }) {
  const allowSearch = maxWebSearchCalls > 0;
  const stripped = decoderSchema(schema);
  const systemText = allowSearch
    ? `${system}\nRespond with a single raw JSON object matching this JSON Schema (no markdown fences, no extra text):\n${JSON.stringify(stripped)}`
    : system;
  const generationConfig = {
    maxOutputTokens,
    temperature: 0,
    thinkingConfig: { thinkingBudget: 0 },
    ...(allowSearch ? {} : { responseMimeType: 'application/json', responseJsonSchema: stripped }),
  };
  return {
    systemInstruction: { parts: [{ text: systemText }] },
    contents: [{ role: 'user', parts: [{ text: typeof input === 'string' ? input : JSON.stringify(input) }] }],
    generationConfig,
    ...(allowSearch ? { tools: [{ google_search: {} }] } : {}),
  };
}

// What one Gemini harness stage reserves in the spend ledger. Startup checks the limits with it.
export function geminiHarnessReservation(request, catalogue = MODELS) {
  const price = catalogue[request.model];
  if (!price) throw new ModelError('invalid_request');
  const body = buildHarnessBody(request);
  const allowSearch = request.maxWebSearchCalls > 0;
  const inputBound = bytes(body) + FRAMING_TOKENS + (allowSearch ? GROUNDING_CONTEXT_TOKENS : 0);
  if (inputBound > price.maxContext) throw new ModelError('invalid_request');
  return inputBound * price.input + request.maxOutputTokens * price.output + (allowSearch ? GOOGLE_SEARCH_NANODOLLARS : 0);
}

// Gemini harness adapter for company resolution (harness.mjs): replaces the
// subprocess CLI with direct generateContent calls, using native structured
// outputs for grounded_decision and Google Search grounding for web_discovery.
export function createGeminiHarnessAdapter({ apiKey, fetch: fetchImpl = globalThis.fetch, model = WORKLOADS.company_resolution.model,
  models = {}, endpoint = GEMINI_ENDPOINT, resolveRedirect, catalogue = MODELS, sleep = defaultSleep, maxRetries = 1 } = {}) {
  if (!validApiKey(apiKey) || typeof fetchImpl !== 'function' || !validEndpoint(endpoint)) {
    throw new TypeError('An API key and fetch are required.');
  }
  if (!Object.hasOwn(catalogue, model) || !plain(models)
      || Object.entries(models).some(([w, m]) => !Object.hasOwn(WORKLOADS, w) || !Object.hasOwn(catalogue, m))
      || !Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 1) {
    throw new TypeError('Invalid model configuration.');
  }
  if (resolveRedirect !== undefined && resolveRedirect !== null && typeof resolveRedirect !== 'function') {
    throw new TypeError('Invalid redirect resolver.');
  }
  const prices = Object.freeze({
    models: Object.freeze(Object.fromEntries(Object.entries(catalogue).map(([name, row]) => [name, Object.freeze({ ...row, cacheWrite: row.cacheWrite ?? 0 })]))),
    webSearchNanodollars: GOOGLE_SEARCH_NANODOLLARS,
  });
  const modelFor = (workload) => {
    if (workload !== 'company_resolution') throw new ModelError('invalid_request');
    return models[workload] ?? model;
  };
  const redirectResolver = resolveRedirect === null
    ? null
    : resolveRedirect ?? ((uri, options) => resolveGroundingRedirect(uri, { fetch: fetchImpl, ...options }));

  const reservation = (request) => geminiHarnessReservation(request, catalogue);

  async function execute(request) {
    const { model: reqModel, schema, maxWebSearchCalls, signal, budgetNanodollars } = request;
    const allowSearch = maxWebSearchCalls > 0;
    const bound = Math.min(reservation(request), Number.isSafeInteger(budgetNanodollars) ? budgetNanodollars : Infinity);
    const body = buildHarnessBody(request);
    const url = modelUrl(endpoint, reqModel);
    for (let retry = 0; retry <= maxRetries; retry++) {
      if (signal?.aborted) throw new ModelError('task_timeout', { usage: {} });
      let backoffMs = 1000 * 2 ** retry, failure;
      try {
        const response = await fetchImpl(url, {
          method: 'POST',
          redirect: 'error',
          signal,
          headers: { 'x-goog-api-key': apiKey, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        if (!response.ok) {
          const retryAfter = response.headers.get('retry-after');
          if (retryAfter && /^\d+(?:\.\d+)?$/u.test(retryAfter)) backoffMs = Math.max(backoffMs, Number(retryAfter) * 1000);
          const error = await readJson(response);
          // Only requests the provider turned away before running settle at zero; 408 and other 5xx may have worked.
          throw new ModelError(classifyError(response.status, error), turnedAway(response.status) ? { usage: {} } : { boundNanodollars: bound });
        }
        const value = await readJson(response);
        const tokenUsage = usageOf(value);
        if (!tokenUsage) throw new ModelError('invalid_output', { boundNanodollars: bound });
        const candidate = Array.isArray(value?.candidates) ? value.candidates[0] : null;
        const grounding = plain(candidate?.groundingMetadata) ? candidate.groundingMetadata : null;
        const queries = Array.isArray(grounding?.webSearchQueries)
          ? grounding.webSearchQueries.filter((q) => typeof q === 'string' && q.trim()).map((q) => q.trim())
          : [];
        const chunks = Array.isArray(grounding?.groundingChunks) ? grounding.groundingChunks : [];
        const usedSearch = queries.length > 0 || chunks.length > 0;
        const webSearches = usedSearch ? 1 : 0;
        if (!count(costOf(tokenUsage, catalogue[reqModel], webSearches))) {
          throw new ModelError('invalid_output', { boundNanodollars: bound });
        }
        const usage = { [reqModel]: { ...tokenUsage, webSearches } };
        if (!matchesModel(value?.modelVersion, reqModel, catalogue)) throw new ModelError('invalid_output', { usage });
        if (usedSearch && !allowSearch) throw new ModelError('tool_limit', { usage });
        if (!candidate || candidate.finishReason !== 'STOP') throw new ModelError('invalid_output', { usage });
        const text = candidateText(candidate);
        if (typeof text !== 'string') throw new ModelError('invalid_output', { usage });
        let parsed;
        if (allowSearch) {
          parsed = extractJsonObject(text);
        } else {
          try { parsed = JSON.parse(text); } catch { parsed = undefined; }
        }
        if (!plain(parsed)) throw new ModelError('invalid_output', { usage });
        const data = canonicalEnums(canonicalNulls(parsed, schema), schema);
        const toolCalls = usedSearch ? { [WEB_SEARCH_TOOL]: 1 } : {};
        const searches = usedSearch
          ? [{ query: queries.join(' | ').slice(0, 500), results: await extractGroundingResults(chunks, { resolveRedirect: redirectResolver, signal }) }]
          : [];
        return { data, usage, toolCalls, searches };
      } catch (error) {
        if (signal?.aborted) {
          const details = error instanceof ModelError && error.usage !== undefined
            ? { usage: error.usage }
            : { boundNanodollars: bound };
          throw new ModelError('task_timeout', details);
        }
        if (error instanceof ModelError) {
          failure = error;
        } else {
          throw new ModelError('provider_unavailable', { boundNanodollars: bound });
        }
      }
      const refusedWithoutBilling = plain(failure.usage) && Object.keys(failure.usage).length === 0;
      if (retry >= maxRetries || !refusedWithoutBilling || !['provider_rate_limited', 'provider_unavailable'].includes(failure.code) || backoffMs > 5000) {
        throw failure;
      }
      try { await sleep(backoffMs, signal); } catch { throw new ModelError('task_timeout', { usage: {} }); }
    }
  }

  return { version: 'gemini-api-v1beta', provider: GEMINI_PROVIDER, prices, modelFor, reservation, execute };
}
