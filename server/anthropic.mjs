// Claude Messages API transport for plain model calls (search interpretation,
// Hiring Wire), and the provider's prices, key variable and spend limits, which
// the Claude Code harness adapter (harness-claude-code.mjs) prices its usage
// with too. Every request reserves its upper bound in the shared spend ledger
// first. Runs in the runner only; the API process imports the limits and
// constants, never the key.
import { integerEnv, runtimeEnv } from './config.mjs';
import { MONTH_WINDOW_DAYS, readerShare } from './spend-ledger.mjs';
import { canonicalEnums, decoderSchema, validateModelData } from './model-output.mjs';

export const ANTHROPIC_PROVIDER = 'anthropic';
export const ANTHROPIC_ENDPOINT = 'https://api.anthropic.com/v1/messages';
const API_VERSION = '2023-06-01';

// Published prices in nanodollars per token, pinned with each model. Input is
// priced as listed only up to maxInputTokens, so no request may exceed it.
export const MODELS = Object.freeze({
  'claude-haiku-5-5': Object.freeze({ input: 100, output: 500, cacheRead: 10, cacheWrite: 125, maxInputTokens: 100_000 }),
  'claude-sonnet-5-5': Object.freeze({ input: 2000, output: 10_000, cacheRead: 100, cacheWrite: 2500, maxInputTokens: 100_000 }),
});
// The web search server tool: 10 USD per 1,000 searches, on top of tokens.
export const WEB_SEARCH_NANODOLLARS = 10_000_000;

// One row per workload. The model is the cheapest current one; the evals pin it.
// maxTurns counts requests, so a Wire edition may make twelve tool calls.
export const WORKLOADS = Object.freeze({
  search_intent: Object.freeze({ model: 'claude-haiku-5-5', maxTokens: 2000, timeoutMs: 30_000, maxTurns: 1, promptCache: false }),
  hiring_wire: Object.freeze({ model: 'claude-haiku-5-5', maxTokens: 4000, timeoutMs: 90_000, maxTurns: 13, promptCache: true }),
});

// The key's own limit is 50 USD a month (D27). The app's monthly limit stays at
// least 5 USD below it, so reaching the key's limit is an alarm, not the brake.
export const MAX_MONTHLY_LIMIT_NANODOLLARS = 45_000_000_000;
const DEFAULT_LIMITS = Object.freeze({ monthlyNanodollars: 40_000_000_000, dailyNanodollars: 1_300_000_000,
  visitorDailyNanodollars: 50_000_000, accountDailyNanodollars: 250_000_000,
  heldBackDailyNanodollars: Object.freeze({ hiring_wire: 150_000_000 }),
  workloadDailyNanodollars: Object.freeze({ search_intent: 1_000_000_000, hiring_wire: 500_000_000, company_resolution: 600_000_000 }) });

// Tokens never exceed the bytes they encode; this covers message framing.
const FRAMING_TOKENS = 1024;
const MAX_RESPONSE_BYTES = 262_144;
const RETRYABLE = new Map([[429, 'provider_rate_limited'], [500, 'provider_unavailable'], [502, 'provider_unavailable'],
  [503, 'provider_unavailable'], [504, 'provider_unavailable'], [529, 'provider_unavailable']]);
const SPEND_CODES = new Set(['budget_exhausted', 'budget_halted', 'budget_unavailable']);
// The provider's spend-limit message has not been observed yet; these phrases
// are its documented wording for exhausted credit and usage limits.
const KEY_LIMIT_MESSAGE = /credit balance|usage limit|spend(?:ing)? limit|billing/iu;

export class ModelError extends Error {
  constructor(code, details = {}) {
    super(`Model provider: ${code}`); this.name = 'ModelError'; this.code = code;
    Object.assign(this, details);
  }
}

const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const count = (v) => Number.isSafeInteger(v) && v >= 0;
const bytes = (v) => Buffer.byteLength(JSON.stringify(v));

// Read by the runner and by the API, which refuses a search at submission when
// the runner would refuse it. The monthly limit must stay under the key's.
export function readModelLimits(env = process.env) {
  const read = (name, fallback) => integerEnv(env, `ANTHROPIC_${name}_LIMIT_NANODOLLARS`) ?? fallback;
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
    throw new Error('The model monthly limit must stay at or below 45 USD, under the key\'s 50 USD.');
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
  for (const [workload, name] of [['search_intent', 'SEARCH_MODEL'], ['hiring_wire', 'WIRE_MODEL']]) {
    const value = runtimeEnv(env, `ANTHROPIC_${name}`);
    if (value === undefined) continue;
    if (!Object.hasOwn(MODELS, value)) throw new Error(`JUSTUP_ANTHROPIC_${name} names an unpriced model.`);
    choice[workload] = value;
  }
  return choice;
}

// Read only by the runner when it is configured for the live provider.
export function readAnthropicApiKey(env = process.env) {
  const key = env.ANTHROPIC_API_KEY;
  if (typeof key !== 'string' || key.length < 20 || /\s/u.test(key)) throw new Error('ANTHROPIC_API_KEY is missing or invalid.');
  return key;
}

// The ledger amount an ordinary request of this workload reserves: a 12 KB
// request at the cache-write price plus the full output allowance. The API uses
// it to refuse a search that the runner could not afford.
export function typicalReservationNanodollars(workload, models = {}) {
  const row = WORKLOADS[workload], price = MODELS[models[workload] ?? row?.model];
  if (!row || !price) throw new ModelError('invalid_request');
  return (12_288 + FRAMING_TOKENS) * Math.max(price.input, price.cacheWrite) + row.maxTokens * price.output;
}

function costOf(usage, price) {
  return usage.inputTokens * price.input + usage.outputTokens * price.output
    + usage.cacheReadTokens * price.cacheRead + usage.cacheWriteTokens * price.cacheWrite;
}

function usageOf(value) {
  const u = value?.usage;
  if (!plain(u) || !count(u.input_tokens) || !count(u.output_tokens)) return null;
  const cacheRead = u.cache_read_input_tokens ?? 0, cacheWrite = u.cache_creation_input_tokens ?? 0;
  if (!count(cacheRead) || !count(cacheWrite)) return null;
  return { inputTokens: u.input_tokens, outputTokens: u.output_tokens, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite };
}

async function readJson(response) {
  if (!response.body || !/application\/json/iu.test(response.headers.get('content-type') ?? '')) return null;
  const reader = response.body.getReader(), chunks = []; let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read(); if (done) break;
      length += value.byteLength;
      if (length > MAX_RESPONSE_BYTES) throw new Error('too large');
      chunks.push(value);
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch { await reader.cancel().catch(() => {}); return null; }
}

const defaultSleep = (ms, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(done, ms);
  function done() { signal?.removeEventListener('abort', abort); resolve(); }
  function abort() { clearTimeout(timer); reject(new ModelError('task_timeout')); }
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
});

// models: optional {workload: model} choice. catalogue: the price table, which
// only the development fake replaces with its own model.
export function createModelClient({ ledger, apiKey, fetch: fetchImpl = globalThis.fetch, now = Date.now, sleep = defaultSleep,
  models = {}, catalogue = MODELS, maxRetries = 1 } = {}) {
  if (typeof ledger?.reserve !== 'function' || typeof ledger.settle !== 'function' || typeof ledger.status !== 'function'
      || typeof ledger.halt !== 'function' || typeof fetchImpl !== 'function'
      || typeof apiKey !== 'string' || apiKey.length < 20 || /\s/u.test(apiKey)) {
    throw new TypeError('A spend ledger, an API key and fetch are required.');
  }
  if (!plain(models) || Object.entries(models).some(([w, m]) => !Object.hasOwn(WORKLOADS, w) || !Object.hasOwn(catalogue, m))
      || Object.keys(WORKLOADS).some((w) => !Object.hasOwn(catalogue, models[w] ?? WORKLOADS[w].model))
      || !Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 1) throw new TypeError('Invalid model configuration.');
  const modelFor = (workload) => {
    if (!Object.hasOwn(WORKLOADS, workload)) throw new ModelError('invalid_request');
    return models[workload] ?? WORKLOADS[workload].model;
  };
  const available = (workload) => Object.hasOwn(WORKLOADS, workload) && ledger.status(ANTHROPIC_PROVIDER, workload).available;

  // One request with its own reservation, settlement and at most one retry.
  async function send(workload, body, { subject, signal }) {
    const model = body.model, price = catalogue[model], requestBytes = bytes(body);
    const inputBound = requestBytes + FRAMING_TOKENS;
    if (inputBound > price.maxInputTokens) throw new ModelError('invalid_request');
    const reservationNanodollars = inputBound * Math.max(price.input, price.cacheWrite) + body.max_tokens * price.output;
    for (let retry = 0; retry <= maxRetries; retry++) {
      if (signal.aborted) throw new ModelError('task_timeout');
      let reservation;
      try { reservation = ledger.reserve({ provider: ANTHROPIC_PROVIDER, workload, subject, amountNanodollars: reservationNanodollars }); }
      catch (e) {
        throw new ModelError(SPEND_CODES.has(e?.code) ? e.code : e?.code === 'invalid_request' ? 'invalid_request' : 'budget_unavailable',
          e?.scope ? { scope: e.scope } : {});
      }
      let settled = false;
      const settle = (actual) => { settled = true; return ledger.settle(reservation.id, actual).overrun; };
      let backoffMs = 1000 * 2 ** retry, failure;
      try {
        const response = await fetchImpl(ANTHROPIC_ENDPOINT, { method: 'POST', redirect: 'error', signal,
          headers: { 'x-api-key': apiKey, 'anthropic-version': API_VERSION, 'content-type': 'application/json' },
          body: JSON.stringify(body) });
        if (!response.ok) {
          const retryAfter = response.headers.get('retry-after');
          if (retryAfter && /^\d+(?:\.\d+)?$/u.test(retryAfter)) backoffMs = Math.max(backoffMs, Number(retryAfter) * 1000);
          const error = await readJson(response);
          // A refused request is not billed.
          settle(0);
          if ([401, 403].includes(response.status)) {
            // A rejected key stays rejected: halt instead of retrying on every task.
            ledger.halt(ANTHROPIC_PROVIDER, 'provider_auth');
            throw new ModelError('provider_auth');
          }
          if (response.status === 400 && error?.error?.type === 'invalid_request_error' && KEY_LIMIT_MESSAGE.test(String(error.error.message ?? ''))) {
            ledger.halt(ANTHROPIC_PROVIDER, 'provider_limit');
            throw new ModelError('provider_limit');
          }
          throw new ModelError(RETRYABLE.get(response.status) ?? 'invalid_request');
        }
        const value = await readJson(response);
        const usage = usageOf(value);
        if (!usage) throw new ModelError('invalid_output');
        const costNanodollars = costOf(usage, price);
        const spent = { model: typeof value?.model === 'string' ? value.model : model, usage, costNanodollars };
        if (settle(costNanodollars)) throw new ModelError('usage_overrun', { spent });
        // A reply from another model is billed as reported but never used.
        if (value?.model !== body.model) throw new ModelError('invalid_output', { spent });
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

  // tools: [{name, description, inputSchema, run(args)}], run in this process.
  // subject: the ledger subject (spendSubject) the spend counts against, or null.
  async function call({ workload, system, input, schema, tools = [], subject = null, signal } = {}) {
    const row = WORKLOADS[workload];
    if (!row || typeof system !== 'string' || !system || !plain(schema) || !Array.isArray(tools)
        || tools.some((t) => typeof t?.name !== 'string' || typeof t.run !== 'function' || !plain(t.inputSchema))) throw new ModelError('invalid_request');
    const started = now(), model = modelFor(workload);
    const deadline = AbortSignal.timeout(row.timeoutMs), combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const cache = row.promptCache ? { cache_control: { type: 'ephemeral' } } : {};
    const fixed = { model, max_tokens: row.maxTokens, system: [{ type: 'text', text: system, ...cache }],
      output_config: { format: { type: 'json_schema', schema: decoderSchema(schema) } },
      ...(tools.length ? { tools: tools.map((t) => ({ name: t.name, description: t.description ?? '', input_schema: t.inputSchema })) } : {}) };
    const messages = [{ role: 'user', content: [{ type: 'text', text: JSON.stringify(input) }] }];
    const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, webSearches: 0 };
    let costNanodollars = 0, replyModel = model;
    // A failed call still reports what it spent, so execution records keep the cost.
    const spentOn = (error) => {
      if (!(error instanceof ModelError)) return error;
      const last = error.spent;
      if (last) { for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']) usage[key] += last.usage[key]; costNanodollars += last.costNanodollars; replyModel = last.model; }
      error.spent = costNanodollars > 0 ? { model: replyModel, usage, costNanodollars } : undefined;
      return error;
    };
    try {
    for (let turn = 1; turn <= row.maxTurns; turn++) {
      if (combined.aborted) throw new ModelError('task_timeout');
      // The cache breakpoint moves to the newest block, so each turn reads the last one's prefix.
      const last = messages.at(-1), marked = row.promptCache
        ? [...messages.slice(0, -1), { ...last, content: [...last.content.slice(0, -1), { ...last.content.at(-1), ...cache }] }] : messages;
      const reply = await send(workload, { ...fixed, messages: marked }, { subject, signal: combined });
      for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']) usage[key] += reply.usage[key];
      costNanodollars += reply.costNanodollars;
      const content = Array.isArray(reply.value.content) ? reply.value.content : null;
      if (!content) throw new ModelError('invalid_output');
      if (reply.value.stop_reason === 'tool_use' && tools.length) {
        const calls = content.filter((block) => block?.type === 'tool_use');
        if (!calls.length) throw new ModelError('invalid_output');
        const results = [];
        for (const block of calls) {
          const tool = tools.find((t) => t.name === block.name);
          if (!tool || typeof block.id !== 'string' || !plain(block.input)) throw new ModelError('invalid_output');
          results.push({ type: 'tool_result', tool_use_id: block.id, content: JSON.stringify(await tool.run(block.input, { id: block.id })) });
        }
        messages.push({ role: 'assistant', content }, { role: 'user', content: results });
        continue;
      }
      // Refusal, max_tokens and any other stop give no usable answer.
      if (reply.value.stop_reason !== 'end_turn') throw new ModelError('invalid_output');
      const text = content.filter((block) => block?.type === 'text').map((block) => block.text).join('');
      let data;
      try { data = canonicalEnums(JSON.parse(text), schema); } catch { throw new ModelError('invalid_output'); }
      // The issues name paths and rule codes only, never output text.
      const issues = validateModelData(data, schema);
      if (issues.length) throw new ModelError('invalid_output', { issues: issues.slice(0, 8) });
      return { data, usage, costNanodollars, model: reply.value.model, durationMs: Math.max(0, now() - started), turns: turn };
    }
    throw new ModelError('invalid_output');
    } catch (error) { throw spentOn(error); }
  }
  return { available, call, modelFor };
}
