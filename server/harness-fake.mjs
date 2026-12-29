// Development and CI stand-in for the Gemini harness adapter. It answers
// harness tasks behind the ordinary harness and spend ledger (harness.mjs), with
// no network, so reservations, settlement, the tool allowance and the output
// checks all run as live. The local run and the tests use it.
import { createHash } from 'node:crypto';
import { GEMINI_PROVIDER, GOOGLE_SEARCH_NANODOLLARS, MODELS, ModelError, readModelLimits, WORKLOADS } from './gemini.mjs';
import { createHarness, WEB_SEARCH_TOOL } from './harness.mjs';
import { createSpendLedger } from './spend-ledger.mjs';

// Fake answers are recorded under their own model, never a live one.
export const FAKE_HARNESS_MODEL = 'fake-model';
const PRICES = Object.freeze({ models: Object.freeze({ [FAKE_HARNESS_MODEL]: MODELS[WORKLOADS.company_resolution.model] }), webSearchNanodollars: GOOGLE_SEARCH_NANODOLLARS });

// An answer that also reports the agent's tool calls by name and the searches it made: {data, toolCalls, searches}.
const TOOLS = Symbol('tools');
export const withToolCalls = (data, toolCalls, searches = []) => ({ [TOOLS]: { data, toolCalls, searches } });

// answers: {[stage](input, {request, signal})} returning the output data,
// withToolCalls(...), or throwing a ModelError. A stage with a WebSearch
// allowance reports one call and one search unless the answer says otherwise.
// Usage is a quarter of the bytes in and out.
export function fakeHarnessAdapter({ answers = {}, onRequest = () => {} } = {}) {
  function reservation({ system, input, schema, maxWebSearchCalls, maxOutputTokens }) {
    const price = PRICES.models[FAKE_HARNESS_MODEL];
    return (Buffer.byteLength(system) + Buffer.byteLength(input) + Buffer.byteLength(JSON.stringify(schema))) * price.input
      + maxOutputTokens * price.output + maxWebSearchCalls * GOOGLE_SEARCH_NANODOLLARS;
  }
  async function execute(request) {
    if (request.signal?.aborted) throw new ModelError('task_timeout');
    onRequest(request);
    const answer = answers[request.stage];
    if (typeof answer !== 'function') throw new ModelError('provider_unavailable');
    const reply = await answer(JSON.parse(request.input), { request, signal: request.signal });
    const { data, toolCalls, searches: found } = reply?.[TOOLS] ?? { data: reply, toolCalls: request.maxWebSearchCalls > 0 ? { [WEB_SEARCH_TOOL]: 1 } : {}, searches: [] };
    const searches = toolCalls[WEB_SEARCH_TOOL] ?? 0;
    const usage = { inputTokens: Math.ceil((Buffer.byteLength(request.system) + Buffer.byteLength(request.input)) / 4),
      outputTokens: Math.ceil(Buffer.byteLength(JSON.stringify(data) ?? '') / 4), cacheReadTokens: 0, cacheWriteTokens: 0, webSearches: searches };
    return { data, usage: { [FAKE_HARNESS_MODEL]: usage }, toolCalls, searches: found };
  }
  return { version: 'fake-harness', provider: GEMINI_PROVIDER, prices: PRICES, modelFor: () => FAKE_HARNESS_MODEL, reservation, execute };
}

// ledger: the spend ledger, or a db to keep one with the default limits.
export function createFakeHarness({ ledger, db, answers, onRequest, now } = {}) {
  ledger ??= createSpendLedger({ db, limits: { [GEMINI_PROVIDER]: readModelLimits({}) }, openedAt: () => null });
  return createHarness({ ledger, adapter: fakeHarnessAdapter({ answers, onRequest }), now });
}

const slug = (value) => value.normalize('NFKD').replace(/[̀-ͯ]/gu, '').toLowerCase()
  .replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 40).replace(/-+$/u, '') || 'company';
const escape = (value) => value.replace(/[&<>"']/gu, (c) => `&#${c.charCodeAt(0)};`);

// Company research for the local run: a fake harness whose discovery finds the
// typed name on an example.com host, and an evidence fetcher that serves that
// host an official page naming the company. Every request resolves to the typed
// name through the real resolution checks; nothing leaves the machine.
export function createFakeCompanyResearch({ ledger, db, now } = {}) {
  const names = new Map();
  const answers = {
    web_discovery: (task) => {
      const host = `${slug(task.input)}.example.com`;
      names.set(host, task.input);
      return withToolCalls({ status: 'discovered_domain', domain: host, sourceUrls: [`https://${host}/`], clarification: null }, { [WEB_SEARCH_TOOL]: 1 },
        [{ query: `${task.input} official website`, results: [{ title: task.input, url: `https://${host}/` }] }]);
    },
    grounded_decision: (payload) => {
      const host = payload.officialDomain;
      return { status: 'candidate', clarification: null, candidate: { name: payload.websiteOnlyInput ? names.get(host) ?? host.split('.')[0] : payload.task.input,
        domain: host, websiteUrl: payload.allowedUrls[0], evidenceUrls: [payload.allowedUrls[0]] } };
    },
  };
  async function fetchPage(url) {
    const page = new URL(url), host = page.hostname.replace(/^www\./u, ''), name = escape(names.get(host) ?? host.split('.')[0]);
    const text = `<!doctype html><html><head><title>${name}</title></head><body><h1>${name}</h1><p>${name} is hiring. This is a synthetic official page.</p></body></html>`;
    return { url, finalUrl: url, status: 200, contentType: 'text/html', text, bytes: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex') };
  }
  return { harness: createFakeHarness({ ledger, db, answers, now }), fetchPage };
}
