// Gemini adapter and harness contract against an injected fetch: config checks,
// request payloads, token/thinking/cache settlement, ledger reservations and
// halts, retries, abort, grounding URL synthesis and bounded redirect
// resolution, and end-to-end company resolution through createHarness.
// No network and no key.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { applySchema } from './schema.mjs';
import { ensureOwner } from './fixtures/owners.mjs';
import { createCompanyResolver } from './company-resolution.mjs';
import { createHarness } from './harness.mjs';
import { createSpendLedger } from './spend-ledger.mjs';
import { createFakeModelClient, FAKE_MODEL, providerError } from './model-fake.mjs';
import { decoderSchema, validateModelData } from './model-output.mjs';
import {
  DEFAULT_LIMITS,
  GEMINI_ENDPOINT,
  GEMINI_PROVIDER,
  GOOGLE_SEARCH_NANODOLLARS,
  MAX_MONTHLY_LIMIT_NANODOLLARS,
  MODELS,
  WORKLOADS,
  createGeminiHarnessAdapter,
  createModelClient,
  extractGroundingResults,
  extractJsonObject,
  isDailyLimit,
  readGeminiApiKey,
  readModelChoice,
  readModelLimits,
  resolveGroundingRedirect,
  typicalReservationNanodollars,
} from './gemini.mjs';

const KEY = 'AIzaTestKey-0123456789abcdef';
const schema = {
  type: 'object',
  additionalProperties: false,
  required: ['kind', 'name'],
  properties: {
    kind: { type: 'string', enum: ['alpha', 'beta'] },
    name: { type: 'string', minLength: 1, maxLength: 8 },
  },
};
const discoverySchema = JSON.parse(readFileSync(new URL('./model-schemas/company-discovery.schema.json', import.meta.url), 'utf8'));
const companySchema = JSON.parse(readFileSync(new URL('./model-schemas/company.schema.json', import.meta.url), 'utf8'));

function geminiResponse(data, {
  finishReason = 'STOP',
  usageMetadata = { promptTokenCount: 1000, candidatesTokenCount: 100 },
  modelVersion = 'gemini-2.5-flash-lite',
  groundingMetadata,
  parts,
} = {}) {
  const candidate = {
    content: {
      role: 'model',
      parts: parts ?? [{ text: typeof data === 'string' ? data : JSON.stringify(data) }],
    },
    finishReason,
    ...(groundingMetadata ? { groundingMetadata } : {}),
  };
  return Response.json({ candidates: [candidate], usageMetadata, ...(modelVersion !== undefined ? { modelVersion } : {}) });
}

function setupClient(t, replies, { limits = readModelLimits({}), models = {}, endpoint = GEMINI_ENDPOINT } = {}) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  applySchema(db);
  const ledger = createSpendLedger({ db, limits: { [GEMINI_PROVIDER]: limits }, openedAt: () => null });
  const requests = [];
  const fetch = async (url, init) => {
    requests.push({ url, ...init, json: init?.body ? JSON.parse(init.body) : null });
    const next = replies.shift();
    return typeof next === 'function' ? next(url, init) : next;
  };
  const client = createModelClient({ ledger, apiKey: KEY, fetch, sleep: async () => {}, models, endpoint });
  const spend = () => ({ ...db.prepare("SELECT coalesce(sum(reserved_nano),0) AS reserved, coalesce(sum(settled_nano),0) AS settled FROM justup_model_spend WHERE provider=? AND scope='app'").get(GEMINI_PROVIDER) });
  const halts = () => db.prepare('SELECT provider, reason FROM justup_model_spend_halts').all().map((r) => ({ ...r }));
  const call = (extra = {}) => client.call({ workload: 'search_intent', system: 'Fixed instructions.', input: { query: 'q' }, schema, ...extra });
  return { db, ledger, client, requests, spend, halts, call };
}

test('config validation checks API key, spend limits, model choices, and reservations', () => {
  assert.equal(GEMINI_PROVIDER, 'gemini');
  assert.equal(GEMINI_ENDPOINT, 'https://generativelanguage.googleapis.com/v1beta/models');
  assert.equal(GOOGLE_SEARCH_NANODOLLARS, 35_000_000);
  assert.equal(MAX_MONTHLY_LIMIT_NANODOLLARS, 45_000_000_000);
  assert.equal(DEFAULT_LIMITS.monthlyNanodollars, 40_000_000_000);
  assert.deepEqual(Object.keys(MODELS).sort(), ['gemini-2.5-flash', 'gemini-2.5-flash-lite']);
  assert.deepEqual(Object.keys(WORKLOADS).sort(), ['company_resolution', 'hiring_wire', 'search_intent']);
  assert.equal(isDailyLimit({ scope: 'day' }), true);
  assert.equal(isDailyLimit({ scope: 'workload' }), true);
  assert.equal(isDailyLimit({ scope: 'month' }), false);

  assert.equal(readGeminiApiKey({ GEMINI_API_KEY: KEY }), KEY);
  for (const bad of [undefined, '', 'short-key', `${KEY} trailing`, `${KEY}\nline`, `${KEY}\u0000null`, `${KEY}\t`]) {
    assert.throws(() => readGeminiApiKey({ GEMINI_API_KEY: bad }), /GEMINI_API_KEY/u);
  }

  assert.equal(readModelLimits({}).monthlyNanodollars, 40_000_000_000);
  assert.deepEqual(readModelLimits({}).heldBackDailyNanodollars, { hiring_wire: 150_000_000 });
  assert.equal(readModelLimits({ JUSTUP_GEMINI_MONTHLY_LIMIT_NANODOLLARS: '45000000000' }).monthlyNanodollars, 45_000_000_000);
  assert.throws(() => readModelLimits({ JUSTUP_GEMINI_MONTHLY_LIMIT_NANODOLLARS: '45000000001' }), /45 USD/u);
  assert.throws(() => readModelLimits({ JUSTUP_GEMINI_SEARCH_DAILY_LIMIT_NANODOLLARS: String(typicalReservationNanodollars('search_intent') * 2) }), /could not run search_intent once/u);
  for (const reader of ['VISITOR', 'ACCOUNT']) assert.throws(() => readModelLimits({ [`JUSTUP_GEMINI_${reader}_DAILY_LIMIT_NANODOLLARS`]: String(typicalReservationNanodollars('search_intent') - 1) }), /could not run search_intent once/u);
  assert.throws(() => readModelLimits({ JUSTUP_GEMINI_WIRE_HELD_BACK_DAILY_LIMIT_NANODOLLARS: '1299000000' }), /could not run search_intent once/u);

  assert.deepEqual(readModelChoice({}), {});
  assert.deepEqual(readModelChoice({
    JUSTUP_GEMINI_SEARCH_MODEL: 'gemini-2.5-flash',
    JUSTUP_GEMINI_WIRE_MODEL: 'gemini-2.5-flash-lite',
    JUSTUP_GEMINI_COMPANY_MODEL: 'gemini-2.5-flash',
  }), { search_intent: 'gemini-2.5-flash', hiring_wire: 'gemini-2.5-flash-lite', company_resolution: 'gemini-2.5-flash' });
  assert.throws(() => readModelChoice({ JUSTUP_GEMINI_SEARCH_MODEL: 'gemini-1.5-pro' }), /unpriced/u);

  const liteRes = typicalReservationNanodollars('search_intent');
  const flashResByName = typicalReservationNanodollars('search_intent', 'gemini-2.5-flash');
  const flashResByMap = typicalReservationNanodollars('search_intent', { search_intent: 'gemini-2.5-flash' });
  assert.equal(flashResByName, flashResByMap);
  assert.ok(liteRes < 3_000_000 && flashResByName > liteRes);
  assert.throws(() => typicalReservationNanodollars('unknown_workload'), { code: 'invalid_request' });
  assert.throws(() => typicalReservationNanodollars('search_intent', 'unpriced'), { code: 'invalid_request' });
});

test('createModelClient sends expected payload and settles input, cache-read, output and thinking tokens', async (t) => {
  const s = setupClient(t, [
    geminiResponse({ kind: 'ALPHA', name: 'ok' }, {
      usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 120, thoughtsTokenCount: 80, cachedContentTokenCount: 200 },
      modelVersion: 'gemini-2.5-flash-lite-001',
    }),
  ]);
  const result = await (ensureOwner(s.db, 'acct-1'), s.call({ subject: { scope: 'account', id: 'acct-1' } }));
  const price = MODELS['gemini-2.5-flash-lite'];
  // 800 uncached input + 200 cached input + (120 + 80) output (thoughts billed at output rate).
  const expectedCost = 800 * price.input + 200 * price.cacheRead + 200 * price.output;
  assert.deepEqual(result.data, { kind: 'alpha', name: 'ok' }, 'enum casing is repaired');
  assert.equal(result.model, 'gemini-2.5-flash-lite');
  assert.deepEqual(result.usage, { inputTokens: 800, outputTokens: 200, cacheReadTokens: 200, cacheWriteTokens: 0 });
  assert.equal(result.costNanodollars, expectedCost);
  assert.deepEqual(s.spend(), { reserved: 0, settled: expectedCost });

  const sent = s.requests[0];
  assert.equal(sent.url, `${GEMINI_ENDPOINT}/gemini-2.5-flash-lite:generateContent`);
  assert.equal(sent.headers['x-goog-api-key'], KEY);
  assert.equal(sent.json.systemInstruction.parts[0].text, 'Fixed instructions.');
  assert.deepEqual(JSON.parse(sent.json.contents[0].parts[0].text), { query: 'q' });
  assert.equal(sent.json.generationConfig.responseMimeType, 'application/json');
  assert.deepEqual(sent.json.generationConfig.responseJsonSchema.properties.name, { type: 'string' }, 'schema is stripped for decoder');
  assert.equal(sent.json.generationConfig.maxOutputTokens, 2000);
  assert.equal(sent.json.generationConfig.temperature, 0);
  assert.deepEqual(sent.json.generationConfig.thinkingConfig, { thinkingBudget: 0 });
});

test('createModelClient supports prompt alias, rejects mismatched models, and reports spend on schema failures', async (t) => {
  const ok = setupClient(t, [geminiResponse({ kind: 'beta', name: 'ok' })]);
  const res = await ok.client.complete({ workload: 'search_intent', system: 'Sys', prompt: 'hello', schema });
  assert.equal(res.data.kind, 'beta');
  assert.equal(ok.requests[0].json.contents[0].parts[0].text, 'hello');

  // Requesting flash but receiving flash-lite (another catalogue model) must bill and reject.
  const wrongModel = setupClient(t, [geminiResponse({ kind: 'alpha', name: 'ok' }, { modelVersion: 'gemini-2.5-flash-lite' })], {
    models: { search_intent: 'gemini-2.5-flash' },
  });
  await assert.rejects(wrongModel.call(), (e) => e.code === 'invalid_output' && e.spent.costNanodollars > 0);
  assert.equal(wrongModel.requests.length, 1);

  const schemaFail = setupClient(t, [geminiResponse({ kind: 'alpha', name: 'too long string' })]);
  await assert.rejects(schemaFail.call(), (e) => e.code === 'invalid_output' && e.spent.costNanodollars > 0 && Array.isArray(e.issues));
  assert.equal(schemaFail.spend().reserved, 0);
  assert.ok(schemaFail.spend().settled > 0);
});

test('createModelClient maps HTTP 429/500/400/401/403 errors cleanly without leaking provider bodies', async (t) => {
  const secretBody = 'INTERNAL_PROVIDER_SECRET_DIAGNOSTIC_TEXT';
  // 429 retries once and succeeds.
  const retried = setupClient(t, [
    Response.json({ error: { message: secretBody } }, { status: 429 }),
    geminiResponse({ kind: 'beta', name: 'ok' }),
  ]);
  assert.equal((await retried.call()).data.kind, 'beta');
  assert.equal(retried.requests.length, 2);

  // 503/529 (turned away) settle at 0 without leaking body; 408/500/502/504 keep the full reservation.
  for (const status of [503, 529]) {
    const busy = setupClient(t, [
      Response.json({ error: { message: secretBody } }, { status }),
      Response.json({ error: { message: secretBody } }, { status }),
    ]);
    await assert.rejects(busy.call(), (e) => e.code === 'provider_unavailable' && !e.message.includes(secretBody));
    assert.deepEqual(busy.spend(), { reserved: 0, settled: 0 }, `${status}: turned away settles 0`);
  }
  for (const status of [408, 500, 502, 504]) {
    const gateway = setupClient(t, [new Response(null, { status }), new Response(null, { status })]);
    await assert.rejects(gateway.call(), { code: 'provider_unavailable' });
    assert.equal(gateway.spend().reserved, 0);
    assert.ok(gateway.spend().settled > 0, `${status}: the model may have worked, so the reservation counts`);
  }

  // Long Retry-After skips retry.
  const longWait = setupClient(t, [new Response(secretBody, { status: 429, headers: { 'retry-after': '60' } })]);
  await assert.rejects(longWait.call(), { code: 'provider_rate_limited' });
  assert.equal(longWait.requests.length, 1);

  // 400 invalid argument (not key/billing) -> invalid_request, no halt, no leak.
  const badReq = setupClient(t, [Response.json({ error: { status: 'INVALID_ARGUMENT', message: secretBody } }, { status: 400 })]);
  await assert.rejects(badReq.call(), (e) => e.code === 'invalid_request' && !e.message.includes(secretBody));
  assert.deepEqual(badReq.halts(), []);
  assert.deepEqual(badReq.spend(), { reserved: 0, settled: 0 });

  // 400 with API_KEY_INVALID halts provider durably.
  const badKey400 = setupClient(t, [Response.json({ error: { status: 'INVALID_ARGUMENT', message: 'API key not valid.', details: [{ reason: 'API_KEY_INVALID' }] } }, { status: 400 })]);
  await assert.rejects(badKey400.call(), { code: 'provider_auth' });
  assert.deepEqual(badKey400.halts(), [{ provider: GEMINI_PROVIDER, reason: 'provider_auth' }]);
  assert.equal(badKey400.client.available('hiring_wire'), false);
  await assert.rejects(badKey400.call(), { code: 'budget_halted' });
  assert.equal(badKey400.requests.length, 1);

  // 401/403 halts provider.
  const auth403 = setupClient(t, [new Response(secretBody, { status: 403 })]);
  await assert.rejects(auth403.call(), { code: 'provider_auth' });
  assert.deepEqual(auth403.halts(), [{ provider: GEMINI_PROVIDER, reason: 'provider_auth' }]);

  // 400 billing limit halts provider with provider_limit.
  const billingLimit = setupClient(t, [Response.json({ error: { message: 'Project billing limit reached.' } }, { status: 400 })]);
  await assert.rejects(billingLimit.call(), { code: 'provider_limit' });
  assert.deepEqual(billingLimit.halts(), [{ provider: GEMINI_PROVIDER, reason: 'provider_limit' }]);
});

test('createModelClient settles upper bound on malformed JSON / missing usage and on abort, and respects budget exhaustion', async (t) => {
  // Missing usageMetadata -> settles at full reservation upper bound.
  const malformed = setupClient(t, [Response.json({ candidates: [] })]);
  await assert.rejects(malformed.call(), { code: 'invalid_output' });
  assert.equal(malformed.spend().reserved, 0);
  assert.ok(malformed.spend().settled > 0);

  // Non-JSON 200 body -> settles at full reservation upper bound.
  const html200 = setupClient(t, [new Response('<html>oops</html>', { status: 200, headers: { 'content-type': 'text/html' } })]);
  await assert.rejects(html200.call(), { code: 'invalid_output' });
  assert.equal(html200.spend().reserved, 0);
  assert.ok(html200.spend().settled > 0);

  // Non-STOP finishReason -> settles actual usage and rejects.
  for (const finishReason of ['MAX_TOKENS', 'SAFETY', 'RECITATION']) {
    const stopped = setupClient(t, [geminiResponse({ kind: 'alpha', name: 'ok' }, { finishReason })]);
    await assert.rejects(stopped.call(), { code: 'invalid_output' });
    assert.equal(stopped.spend().reserved, 0);
  }

  // Abort mid-call -> task_timeout and full reservation settled.
  const controller = new AbortController();
  const aborted = setupClient(t, [(_url, init) => new Promise((_, reject) => {
    init.signal.addEventListener('abort', () => reject(init.signal.reason));
    controller.abort();
  })]);
  await assert.rejects(aborted.call({ signal: controller.signal }), { code: 'task_timeout' });
  assert.equal(aborted.spend().reserved, 0);
  assert.ok(aborted.spend().settled > 0);

  // Budget exhaustion refuses before network call; available() stays true for search_intent and false for hiring_wire.
  const exhausted = setupClient(t, [], { limits: { ...readModelLimits({}), accountDailyNanodollars: 1000 } });
  await assert.rejects(exhausted.call({ subject: { scope: 'account', id: 'a1' } }), (e) => e.code === 'budget_exhausted' && e.scope === 'account');
  assert.equal(exhausted.requests.length, 0);
  const full = setupClient(t, []);
  full.ledger.reserve({ provider: GEMINI_PROVIDER, workload: 'hiring_wire', subject: null, amountNanodollars: 500_000_000 });
  full.ledger.reserve({ provider: GEMINI_PROVIDER, workload: 'search_intent', subject: null, amountNanodollars: 800_000_000 });
  assert.equal(full.client.available('search_intent'), true, 'used-up budget stays available so reserve returns exact scope');
  assert.equal(full.client.available('hiring_wire'), false, 'Hiring Wire keeps ledger answer to wait for tomorrow');

  // Usage overrun halts provider.
  const overrun = setupClient(t, [geminiResponse({ kind: 'alpha', name: 'ok' }, { usageMetadata: { promptTokenCount: 100_000_000, candidatesTokenCount: 1 } })]);
  await assert.rejects(overrun.call(), { code: 'usage_overrun' });
  assert.deepEqual(overrun.halts(), [{ provider: GEMINI_PROVIDER, reason: 'usage_overrun' }]);
});

test('extractJsonObject handles raw JSON, markdown-fenced JSON, surrounding prose, and rejects non-objects', () => {
  assert.deepEqual(extractJsonObject('{"a":1}'), { a: 1 });
  assert.deepEqual(extractJsonObject('```json\n{"status":"discovered_domain","domain":"stripe.com"}\n```'), { status: 'discovered_domain', domain: 'stripe.com' });
  assert.deepEqual(extractJsonObject('Here is the JSON:\n{"text":"brace } inside string","ok":true}\nThanks.'), { text: 'brace } inside string', ok: true });
  assert.equal(extractJsonObject('[1,2,3]'), undefined);
  assert.equal(extractJsonObject('not json at all'), undefined);
  assert.equal(extractJsonObject(''), undefined);
});

test('grounding URL extraction synthesizes public host titles with 0 hops, ignores private/non-host titles, and safely resolves allowlisted redirects', async () => {
  let redirectCalls = 0;
  const fakeFetch = async (url, init) => {
    redirectCalls++;
    assert.equal(init.method, 'HEAD');
    assert.equal(init.redirect, 'manual');
    assert.equal(init.headers, undefined, 'API key is never sent to redirect URLs');
    if (url.endsWith('/hop1')) return new Response(null, { status: 302, headers: { location: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/hop2' } });
    if (url.endsWith('/hop2')) return new Response(null, { status: 302, headers: { location: 'https://stripe.com/about#team' } });
    if (url.endsWith('/private')) return new Response(null, { status: 302, headers: { location: 'https://127.0.0.1/secret' } });
    if (url.endsWith('/loop')) return new Response(null, { status: 302, headers: { location: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/loop' } });
    return new Response(null, { status: 200 });
  };

  // Refuses non-allowlisted redirect host without calling fetch.
  assert.equal(await resolveGroundingRedirect('https://evil.example.com/grounding-api-redirect/hop1', { fetch: fakeFetch }), null);
  assert.equal(await resolveGroundingRedirect('https://vertexaisearch.cloud.google.com/other-path', { fetch: fakeFetch }), null);
  assert.equal(redirectCalls, 0);

  // Resolves bounded allowlisted redirect chain and strips fragment.
  assert.equal(
    await resolveGroundingRedirect('https://vertexaisearch.cloud.google.com/grounding-api-redirect/hop1', { fetch: fakeFetch }),
    'https://stripe.com/about',
  );
  assert.equal(redirectCalls, 2);

  // Refuses private IP redirect target and bounded loop.
  assert.equal(await resolveGroundingRedirect('https://vertexaisearch.cloud.google.com/grounding-api-redirect/private', { fetch: fakeFetch }), null);
  assert.equal(await resolveGroundingRedirect('https://vertexaisearch.cloud.google.com/grounding-api-redirect/loop', { fetch: fakeFetch }), null);

  // Primary path: host titles synthesize https://${title}/ with ZERO redirect hops!
  let resolveCount = 0;
  const hostOnly = await extractGroundingResults([
    { web: { uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/aaa', title: 'stripe.com' } },
    { web: { uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/bbb', title: 'careers.stripe.com' } },
    { web: { uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/ccc', title: 'localhost' } },
    { web: { uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/ddd', title: '127.0.0.1' } },
    { web: { uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/eee', title: 'vertexaisearch.cloud.google.com' } },
    { web: { uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/fff', title: 'Stripe | Payments' } },
  ], {
    resolveRedirect: async (uri) => {
      resolveCount++;
      if (uri.endsWith('/fff')) return 'https://stripe.com/docs';
      return null;
    },
  });
  assert.deepEqual(hostOnly, [
    { title: 'stripe.com', url: 'https://stripe.com/' },
    { title: 'careers.stripe.com', url: 'https://careers.stripe.com/' },
    { title: 'Stripe | Payments', url: 'https://stripe.com/docs' },
  ]);
  // Only the non-host page title spent a redirect resolution hop; host and private-host titles spent zero.
  assert.equal(resolveCount, 1);
  assert.ok(hostOnly.every((item) => !item.url.includes('vertexaisearch.cloud.google.com')));
});

test('createGeminiHarnessAdapter handles grounded_decision and web_discovery through createHarness', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  applySchema(db);
  const ledger = createSpendLedger({ db, limits: { [GEMINI_PROVIDER]: readModelLimits({}) }, openedAt: () => null });
  const sent = [];
  const replies = [
    // 1. web_discovery: markdown-fenced JSON + grounding chunks with redirect URI and host title.
    geminiResponse(
      '```json\n{"status":"discovered_domain","domain":"stripe.com","sourceUrls":["https://stripe.com/"],"clarification":"null"}\n```',
      {
        usageMetadata: { promptTokenCount: 1500, candidatesTokenCount: 80, thoughtsTokenCount: 20 },
        groundingMetadata: {
          webSearchQueries: ['Stripe official website'],
          groundingChunks: [
            { web: { uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc123', title: 'stripe.com' } },
            { web: { uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/def456', title: 'internal.local' } },
          ],
        },
      },
    ),
    // 2. grounded_decision: strict JSON schema, no google_search tool.
    geminiResponse(
      {
        status: 'candidate',
        candidate: { name: 'Stripe', domain: 'stripe.com', websiteUrl: 'https://stripe.com/', evidenceUrls: ['https://stripe.com/'] },
        clarification: null,
      },
      { usageMetadata: { promptTokenCount: 2000, candidatesTokenCount: 150 } },
    ),
  ];
  const fetch = async (url, init) => {
    sent.push({ url, init, json: init?.body ? JSON.parse(init.body) : null });
    return replies.shift();
  };
  const adapter = createGeminiHarnessAdapter({ apiKey: KEY, fetch, resolveRedirect: null, sleep: async () => {} });
  const harness = createHarness({ ledger, adapter });
  assert.equal(harness.available('company_resolution'), true);
  assert.equal(harness.modelFor('company_resolution'), 'gemini-2.5-flash-lite');

  // Stage 1: web_discovery
  const discovery = await harness.run({
    workload: 'company_resolution',
    stage: 'web_discovery',
    system: 'Find the official domain.',
    input: { input: 'Stripe' },
    schema: discoverySchema,
    webSearch: { maxUses: 1 },
    maxOutputTokens: 1024,
    timeoutMs: 10_000,
  });
  assert.deepEqual(discovery.data, { status: 'discovered_domain', domain: 'stripe.com', sourceUrls: ['https://stripe.com/'], clarification: null });
  assert.equal(discovery.webSearches, 1);
  assert.equal(discovery.toolCalls, 1);
  assert.deepEqual(discovery.searches, [{ query: 'Stripe official website', results: [{ title: 'stripe.com', url: 'https://stripe.com/' }] }]);
  const price = MODELS['gemini-2.5-flash-lite'];
  assert.equal(discovery.costNanodollars, 1500 * price.input + 100 * price.output + GOOGLE_SEARCH_NANODOLLARS);
  assert.deepEqual(sent[0].json.tools, [{ google_search: {} }]);
  assert.equal(sent[0].json.generationConfig.responseJsonSchema, undefined);
  assert.equal(sent[0].json.generationConfig.responseMimeType, undefined);
  assert.deepEqual(sent[0].json.generationConfig.thinkingConfig, { thinkingBudget: 0 });

  // Stage 2: grounded_decision
  const decision = await harness.run({
    workload: 'company_resolution',
    stage: 'grounded_decision',
    system: 'Verify from fetched pages.',
    input: { officialDomain: 'stripe.com' },
    schema: companySchema,
    webSearch: { maxUses: 0 },
    maxOutputTokens: 2048,
    timeoutMs: 10_000,
  });
  assert.equal(decision.data.status, 'candidate');
  assert.equal(decision.webSearches, 0);
  assert.equal(decision.toolCalls, 0);
  assert.deepEqual(decision.searches, []);
  assert.equal(decision.costNanodollars, 2000 * price.input + 150 * price.output);
  assert.equal(sent[1].json.tools, undefined);
  assert.equal(sent[1].json.generationConfig.responseMimeType, 'application/json');
  assert.deepEqual(sent[1].json.generationConfig.responseJsonSchema, decoderSchema(companySchema));

  const row = db.prepare("SELECT coalesce(sum(reserved_nano),0) AS reserved, coalesce(sum(settled_nano),0) AS settled FROM justup_model_spend WHERE provider=? AND scope='app'").get(GEMINI_PROVIDER);
  assert.deepEqual({ ...row }, { reserved: 0, settled: discovery.costNanodollars + decision.costNanodollars });
});

test('createGeminiHarnessAdapter settles boundNanodollars on network error/missing usage and halts on auth failure', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  applySchema(db);
  const ledger = createSpendLedger({ db, limits: { [GEMINI_PROVIDER]: readModelLimits({}) }, openedAt: () => null });

  // Network error -> settles at boundNanodollars (not zero).
  const dropped = createHarness({
    ledger,
    adapter: createGeminiHarnessAdapter({ apiKey: KEY, fetch: async () => { throw new Error('ECONNRESET'); }, sleep: async () => {} }),
  });
  await assert.rejects(dropped.run({
    workload: 'company_resolution', stage: 'web_discovery', system: 'Find.', input: { input: 'Acme' },
    schema: discoverySchema, webSearch: { maxUses: 1 }, maxOutputTokens: 1024, timeoutMs: 10_000,
  }), (error) => error.code === 'provider_unavailable' && error.spent.costNanodollars > GOOGLE_SEARCH_NANODOLLARS);

  // 503 (turned away) settles at 0; 408/500/502/504 settle at boundNanodollars (not zero).
  const turnedAway503 = createHarness({
    ledger,
    adapter: createGeminiHarnessAdapter({ apiKey: KEY, fetch: async () => new Response(null, { status: 503 }), sleep: async () => {} }),
  });
  await assert.rejects(turnedAway503.run({
    workload: 'company_resolution', stage: 'grounded_decision', system: 'Verify.', input: { officialDomain: 'acme.com' },
    schema: companySchema, webSearch: { maxUses: 0 }, maxOutputTokens: 1024, timeoutMs: 10_000,
  }), (error) => error.code === 'provider_unavailable' && error.spent.costNanodollars === 0);
  for (const status of [408, 500, 502, 504]) {
    const gateway = createHarness({
      ledger,
      adapter: createGeminiHarnessAdapter({ apiKey: KEY, fetch: async () => new Response(null, { status }), sleep: async () => {} }),
    });
    await assert.rejects(gateway.run({
      workload: 'company_resolution', stage: 'grounded_decision', system: 'Verify.', input: { officialDomain: 'acme.com' },
      schema: companySchema, webSearch: { maxUses: 0 }, maxOutputTokens: 1024, timeoutMs: 10_000,
    }), (error) => error.code === 'provider_unavailable' && error.spent.costNanodollars > 0, String(status));
  }

  // 401 -> 0 spend + durable halt under gemini provider.
  const authFail = createHarness({
    ledger,
    adapter: createGeminiHarnessAdapter({ apiKey: KEY, fetch: async () => new Response(null, { status: 401 }), sleep: async () => {} }),
  });
  await assert.rejects(authFail.run({
    workload: 'company_resolution', stage: 'grounded_decision', system: 'Verify.', input: { officialDomain: 'acme.com' },
    schema: companySchema, webSearch: { maxUses: 0 }, maxOutputTokens: 1024, timeoutMs: 10_000,
  }), (error) => error.code === 'provider_auth' && error.spent.costNanodollars === 0);
  assert.equal(authFail.available('company_resolution'), false);
});

test('integration smoke: createCompanyResolver + createHarness + createGeminiHarnessAdapter resolves a company end to end', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  applySchema(db);
  const ledger = createSpendLedger({ db, limits: { [GEMINI_PROVIDER]: readModelLimits({}) }, openedAt: () => null });
  const replies = [
    geminiResponse(
      { status: 'discovered_domain', domain: 'stripe.com', sourceUrls: ['https://stripe.com/'], clarification: null },
      {
        usageMetadata: { promptTokenCount: 900, candidatesTokenCount: 60 },
        groundingMetadata: {
          webSearchQueries: ['Stripe official website'],
          groundingChunks: [{ web: { uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/s1', title: 'stripe.com' } }],
        },
      },
    ),
    geminiResponse(
      {
        status: 'candidate',
        candidate: { name: 'Stripe', domain: 'stripe.com', websiteUrl: 'https://stripe.com/', evidenceUrls: ['https://stripe.com/'] },
        clarification: null,
      },
      { usageMetadata: { promptTokenCount: 1400, candidatesTokenCount: 90 } },
    ),
  ];
  const fetch = async () => replies.shift();
  const harness = createHarness({ ledger, adapter: createGeminiHarnessAdapter({ apiKey: KEY, fetch, resolveRedirect: null, sleep: async () => {} }) });
  const html = '<!doctype html><html><head><title>Stripe</title></head><body><h1>Stripe</h1><p>Financial infrastructure for the internet.</p></body></html>';
  const fetchedUrls = [];
  const fetchPage = async (url) => {
    fetchedUrls.push(url);
    return {
      url,
      finalUrl: url,
      status: 200,
      contentType: 'text/html',
      text: html,
      bytes: Buffer.byteLength(html),
      sha256: createHash('sha256').update(html).digest('hex'),
    };
  };
  const metrics = [];
  const resolver = createCompanyResolver({ harness, fetchPage, onMetric: (m) => metrics.push(m) });
  assert.equal(resolver.available('company_resolution'), true);
  const resolved = await resolver.resolveCompany({ input: 'Stripe', domain: null, careerUrl: null, scope: null });
  assert.equal(resolved.evidenceVerified, true);
  assert.equal(resolved.data.status, 'candidate');
  assert.equal(resolved.data.candidate.domain, 'stripe.com');
  assert.deepEqual(fetchedUrls, ['https://stripe.com/']);
  assert.equal(metrics.length, 1);
  assert.equal(metrics[0].model, 'gemini-2.5-flash-lite');
  assert.equal(metrics[0].toolVersion, 'gemini-api-v1beta');
  assert.equal(metrics[0].code, 'succeeded');
  assert.ok(metrics[0].costNanodollars > GOOGLE_SEARCH_NANODOLLARS);
});

test('intent schema strips cleanly for Gemini responseJsonSchema while full local validation holds', () => {
  const intent = JSON.parse(readFileSync(new URL('./model-schemas/intent.schema.json', import.meta.url)));
  const stripped = JSON.stringify(decoderSchema(intent));
  for (const keyword of ['minLength', 'maxLength', 'maxItems', 'uniqueItems', 'minimum', 'maximum', 'pattern']) {
    assert.equal(stripped.includes(`"${keyword}"`), false, keyword);
  }
  assert.ok(validateModelData({ title: 'x'.repeat(61) }, intent).length > 0);
});

test('createGeminiHarnessAdapter accepts multi-workload readModelChoice maps while restricting modelFor to company_resolution', () => {
  const choices = readModelChoice({
    JUSTUP_GEMINI_SEARCH_MODEL: 'gemini-2.5-flash',
    JUSTUP_GEMINI_WIRE_MODEL: 'gemini-2.5-flash-lite',
    JUSTUP_GEMINI_COMPANY_MODEL: 'gemini-2.5-flash',
  });
  const adapter = createGeminiHarnessAdapter({ apiKey: KEY, fetch: async () => Response.json({}), models: choices });
  assert.equal(adapter.modelFor('company_resolution'), 'gemini-2.5-flash');
  assert.throws(() => adapter.modelFor('search_intent'), { code: 'invalid_request' });
  assert.throws(() => adapter.modelFor('hiring_wire'), { code: 'invalid_request' });
  assert.throws(
    () => createGeminiHarnessAdapter({ apiKey: KEY, fetch: async () => Response.json({}), models: { unknown_workload: 'gemini-2.5-flash' } }),
    TypeError,
  );
});

test('extreme token counts causing safe-integer overflow settle fail-closed at the upper bound without leaking reservations', async (t) => {
  // Cost overflow: promptTokenCount is a safe integer, but promptTokenCount * input rate exceeds Number.MAX_SAFE_INTEGER.
  const costOverflow = setupClient(t, [
    geminiResponse({ kind: 'alpha', name: 'ok' }, {
      usageMetadata: { promptTokenCount: Number.MAX_SAFE_INTEGER, candidatesTokenCount: 1 },
    }),
  ]);
  await assert.rejects(costOverflow.call(), { code: 'invalid_output' });
  assert.equal(costOverflow.spend().reserved, 0, 'reservation must not leak on cost overflow');
  assert.ok(costOverflow.spend().settled > 0, 'upper bound is settled fail-closed');
  assert.equal(costOverflow.db.prepare('SELECT count(*) AS n FROM justup_model_spend_reservations').get().n, 0);

  // Summed token overflow: candidatesTokenCount + thoughtsTokenCount exceeds Number.MAX_SAFE_INTEGER.
  const sumOverflow = setupClient(t, [
    geminiResponse({ kind: 'alpha', name: 'ok' }, {
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: Number.MAX_SAFE_INTEGER, thoughtsTokenCount: 10 },
    }),
  ]);
  await assert.rejects(sumOverflow.call(), { code: 'invalid_output' });
  assert.equal(sumOverflow.spend().reserved, 0, 'reservation must not leak on token sum overflow');
  assert.ok(sumOverflow.spend().settled > 0);
  assert.equal(sumOverflow.db.prepare('SELECT count(*) AS n FROM justup_model_spend_reservations').get().n, 0);
});

test('toolUsePromptTokenCount is charged at the input token rate and malformed values fail closed', async (t) => {
  const s = setupClient(t, [
    geminiResponse({ kind: 'alpha', name: 'ok' }, {
      usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 100, cachedContentTokenCount: 200, toolUsePromptTokenCount: 350 },
    }),
  ]);
  const res = await s.call();
  const price = MODELS['gemini-2.5-flash-lite'];
  // (1000 - 200) + 350 = 1150 input tokens, 200 cacheRead, 100 output.
  assert.deepEqual(res.usage, { inputTokens: 1150, outputTokens: 100, cacheReadTokens: 200, cacheWriteTokens: 0 });
  assert.equal(res.costNanodollars, 1150 * price.input + 200 * price.cacheRead + 100 * price.output);
  assert.deepEqual(s.spend(), { reserved: 0, settled: res.costNanodollars });

  // Malformed toolUsePromptTokenCount (negative, string, or safe-integer overflow) fails closed at upper bound.
  for (const badToolUse of [-1, '50', 1.5, Number.MAX_SAFE_INTEGER]) {
    const bad = setupClient(t, [
      geminiResponse({ kind: 'alpha', name: 'ok' }, {
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10, toolUsePromptTokenCount: badToolUse },
      }),
    ]);
    await assert.rejects(bad.call(), { code: 'invalid_output' });
    assert.equal(bad.spend().reserved, 0);
    assert.ok(bad.spend().settled > 0);
  }
});

test('fake model client runs behind the real Gemini adapter and ledger with its own model name', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  applySchema(db);
  const ledger = createSpendLedger({ db, limits: { [GEMINI_PROVIDER]: readModelLimits({}) }, openedAt: () => null });
  const client = createFakeModelClient({
    ledger,
    answers: { search_intent: ({ query }) => ({ kind: 'beta', name: query }) },
  });
  const result = await client.call({ workload: 'search_intent', system: 'test', input: { query: 'hello' }, schema });
  assert.deepEqual([result.data.kind, result.data.name, result.model], ['beta', 'hello', FAKE_MODEL]);
  assert.ok(result.costNanodollars > 0);
  const failing = createFakeModelClient({
    ledger,
    answers: { search_intent: () => { throw providerError(503, 'UNAVAILABLE'); } },
  });
  await assert.rejects(
    failing.call({ workload: 'search_intent', system: 'test', input: { query: 'x' }, schema }),
    { code: 'provider_unavailable' },
  );
});
