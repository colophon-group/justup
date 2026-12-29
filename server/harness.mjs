// The harness: one model task run by a grounded agent adapter instead of a plain
// API call. Company resolution (company-resolution.mjs) is its only caller.
// createHarness wraps an adapter with the shared spend ledger and the checks
// every adapter shares: task bounds, reservation and settlement, the tool
// allowance and the output schema. The adapter is the only part that knows the
// transport: gemini.mjs runs the Gemini API with Google Search grounding,
// harness-fake.mjs answers locally for development and tests.
//
// An adapter is {version, prices:{models, webSearchNanodollars}, modelFor(workload),
// reservation(request), execute(request)}. execute resolves to {data, usage, toolCalls, searches}
// or throws a ModelError. searches holds each web search the agent made: {query, results:[{title, url}]}. usage is per model:
// {[model]:{inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, webSearches}};
// toolCalls counts the agent's tool calls by name, structured output excluded.
// A failure carries what the run cost as far as the adapter knows: usage when
// the agent reported it ({} when nothing was billed, such as a refused API
// request), otherwise boundNanodollars, the most the run can have cost from
// what the adapter saw. With neither, the whole reservation counts as spent.
import { GEMINI_PROVIDER, ModelError } from './gemini.mjs';
import { validateModelData } from './model-output.mjs';

export const HARNESS_WORKLOADS = Object.freeze(['company_resolution']);
export const HARNESS_STAGES = Object.freeze(['web_discovery', 'grounded_decision']);
// The fixed instructions and the task JSON together.
export const HARNESS_INPUT_MAX_BYTES = 24_576;
export const HARNESS_MAX_TIMEOUT_MS = 60_000;
// The only tool an agent may call; the model never fetches pages itself.
export const WEB_SEARCH_TOOL = 'WebSearch';
const MAX_WEB_SEARCH_CALLS = 2;
const MAX_OUTPUT_TOKENS = 4096;
const SPEND_CODES = new Set(['budget_exhausted', 'budget_halted', 'budget_unavailable']);
// Failures that stop the provider until an operator clears the halt, as in the plain adapter.
const HALTING_CODES = new Set(['provider_auth', 'provider_limit']);
const USAGE_KEYS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'webSearches'];

const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const count = (v) => Number.isSafeInteger(v) && v >= 0;

// task: {workload, stage, system, input, schema, webSearch:{maxUses}, maxOutputTokens,
// subject, signal, timeoutMs}. input is JSON data sent as the user message;
// maxOutputTokens bounds each model request; subject is the ledger subject or null.
export function checkedTask(task) {
  const { workload, stage, system, input, schema, webSearch, maxOutputTokens, subject = null, signal, timeoutMs } = task ?? {};
  if (!HARNESS_WORKLOADS.includes(workload) || !HARNESS_STAGES.includes(stage) || typeof system !== 'string' || !system.trim() || !plain(schema)
      || !plain(webSearch) || Object.keys(webSearch).join() !== 'maxUses' || !Number.isSafeInteger(webSearch.maxUses)
      || webSearch.maxUses < 0 || webSearch.maxUses > MAX_WEB_SEARCH_CALLS
      || !Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > MAX_OUTPUT_TOKENS
      || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > HARNESS_MAX_TIMEOUT_MS
      || (signal !== undefined && !(signal instanceof AbortSignal))) throw new ModelError('invalid_request');
  let inputText;
  try { inputText = JSON.stringify(input); } catch { throw new ModelError('invalid_request'); }
  if (typeof inputText !== 'string' || Buffer.byteLength(system) + Buffer.byteLength(inputText) > HARNESS_INPUT_MAX_BYTES) throw new ModelError('invalid_request');
  return { workload, stage, system, inputText, schema, maxWebSearchCalls: webSearch.maxUses, maxOutputTokens, subject, signal, timeoutMs };
}

// Per-model usage as reported by an adapter, checked and summed. Only a failure
// may report no model at all.
function checkedUsage(usage, prices, { empty = false } = {}) {
  if (!plain(usage) || (!empty && !Object.keys(usage).length)) throw new ModelError('invalid_output');
  const total = Object.fromEntries(USAGE_KEYS.map((key) => [key, 0]));
  let costNanodollars = 0;
  for (const [model, row] of Object.entries(usage)) {
    const price = Object.hasOwn(prices.models, model) ? prices.models[model] : null;
    if (!price || !plain(row) || !USAGE_KEYS.every((key) => count(row[key]))) throw new ModelError('invalid_output');
    for (const key of USAGE_KEYS) total[key] += row[key];
    costNanodollars += row.inputTokens * price.input + row.outputTokens * price.output + row.cacheReadTokens * price.cacheRead
      + row.cacheWriteTokens * (price.cacheWrite ?? 0) + row.webSearches * prices.webSearchNanodollars;
  }
  if (!USAGE_KEYS.every((key) => Number.isSafeInteger(total[key])) || !Number.isSafeInteger(costNanodollars)) throw new ModelError('invalid_output');
  return { total, costNanodollars };
}

// The searches an adapter reported, at most one per WebSearch call; anything malformed is dropped.
function searchesOf(searches, calls) {
  if (!Array.isArray(searches)) return [];
  return searches.slice(0, calls).filter((search) => plain(search) && typeof search.query === 'string' && Array.isArray(search.results))
    .map((search) => ({ query: search.query, results: search.results.filter((link) => plain(link) && typeof link.url === 'string' && typeof link.title === 'string')
      .map(({ title, url }) => ({ title, url })) }));
}

export function createHarness({ ledger, adapter, provider = adapter?.provider ?? GEMINI_PROVIDER, now = Date.now } = {}) {
  if (typeof ledger?.reserve !== 'function' || typeof ledger.settle !== 'function' || typeof ledger.status !== 'function' || typeof ledger.halt !== 'function'
      || typeof adapter?.execute !== 'function' || typeof adapter.reservation !== 'function' || typeof adapter.modelFor !== 'function'
      || !plain(adapter.prices?.models) || !count(adapter.prices.webSearchNanodollars) || typeof adapter.version !== 'string') {
    throw new TypeError('A spend ledger and a harness adapter are required.');
  }
  // A used-up budget is not "unavailable": reserve() refuses with the exact limit scope.
  const available = (workload) => {
    if (!HARNESS_WORKLOADS.includes(workload)) return false;
    const state = ledger.status(provider, workload);
    return state.available || state.reason === 'budget_exhausted';
  };

  async function run(task) {
    const t = checkedTask(task), started = now(), model = adapter.modelFor(t.workload);
    const deadline = AbortSignal.timeout(t.timeoutMs), signal = t.signal ? AbortSignal.any([t.signal, deadline]) : deadline;
    if (signal.aborted) throw new ModelError('task_timeout');
    const request = { workload: t.workload, stage: t.stage, model, system: t.system, input: t.inputText, schema: t.schema,
      maxWebSearchCalls: t.maxWebSearchCalls, maxOutputTokens: t.maxOutputTokens, signal, timeoutMs: t.timeoutMs };
    const amountNanodollars = adapter.reservation(request);
    let reservation;
    try { reservation = ledger.reserve({ provider, workload: t.workload, subject: t.subject, amountNanodollars }); }
    catch (e) {
      throw new ModelError(SPEND_CODES.has(e?.code) ? e.code : e?.code === 'invalid_request' ? 'invalid_request' : 'budget_unavailable',
        e?.scope ? { scope: e.scope } : {});
    }
    let outcome, failure = null, priced = null, bound = null;
    try { outcome = await adapter.execute({ ...request, budgetNanodollars: amountNanodollars }); }
    catch (error) {
      const known = error instanceof ModelError || (error instanceof Error && error.name === 'ModelError' && typeof error.code === 'string');
      failure = new ModelError(signal.aborted ? 'task_timeout' : known ? error.code : 'provider_unavailable');
      if (known && error.usage !== undefined) failure.usage = error.usage;
      else if (known && count(error.boundNanodollars)) bound = Math.min(error.boundNanodollars, amountNanodollars);
    }
    const reported = failure ? failure.usage : outcome.usage;
    try { priced = reported === undefined ? null : checkedUsage(reported, adapter.prices, { empty: failure !== null }); }
    catch (error) { failure ??= error; }
    if (!failure && !priced) failure = new ModelError('invalid_output');
    // Without usage the agent may still have been billed: up to the adapter's
    // bound when it gave one, otherwise the whole reservation.
    const costNanodollars = priced ? priced.costNanodollars : bound ?? amountNanodollars;
    const { overrun } = ledger.settle(reservation.id, costNanodollars);
    if (failure && HALTING_CODES.has(failure.code)) ledger.halt(provider, failure.code);
    const { webSearches = 0, ...usage } = priced?.total ?? { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    const spent = { model, usage, webSearches, costNanodollars };
    const fail = (code, details = {}) => Object.assign(new ModelError(code, details), { spent });
    if (overrun) throw fail('usage_overrun');
    if (failure) throw Object.assign(failure, { spent });
    const calls = plain(outcome.toolCalls) ? outcome.toolCalls : null;
    if (!calls || !Object.values(calls).every(count)) throw fail('invalid_output');
    if (Object.entries(calls).some(([name, n]) => n > 0 && name !== WEB_SEARCH_TOOL)) throw fail('tool_not_allowed');
    const webSearchCalls = calls[WEB_SEARCH_TOOL] ?? 0;
    if (webSearchCalls > t.maxWebSearchCalls) throw fail('tool_limit');
    // The issues name paths and rule codes only, never output text.
    const issues = validateModelData(outcome.data, t.schema);
    if (issues.length) throw fail('invalid_output', { issues: issues.slice(0, 8) });
    return { data: outcome.data, usage, webSearches, toolCalls: webSearchCalls, searches: searchesOf(outcome.searches, webSearchCalls),
      costNanodollars: priced.costNanodollars, model, durationMs: Math.max(0, now() - started) };
  }
  return { available, run, modelFor: adapter.modelFor, toolVersion: adapter.version };
}
