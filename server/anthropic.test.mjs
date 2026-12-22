// Claude adapter contract against an injected fetch: output checks, usage and
// cost, ledger reservation and settlement, durable halts, retries, abort and
// the tool loop. No network and no key.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createSpendLedger } from './spend-ledger.mjs';
import { ANTHROPIC_PROVIDER, MODELS, createModelClient, readModelChoice, readModelLimits, typicalReservationNanodollars } from './anthropic.mjs';
import { createFakeModelClient, FAKE_MODEL, providerError } from './model-fake.mjs';
import { decoderSchema, validateModelData } from './model-output.mjs';

const KEY = 'test-key-0123456789abcdef';
const schema = { type: 'object', additionalProperties: false, required: ['kind', 'name'],
  properties: { kind: { type: 'string', enum: ['alpha', 'beta'] }, name: { type: 'string', minLength: 1, maxLength: 8 } } };
const message = (data, { stop = 'end_turn', usage = { input_tokens: 100, output_tokens: 20 }, model = 'claude-haiku-5-5' } = {}) =>
  Response.json({ type: 'message', model, content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data) }], stop_reason: stop, usage });

function setup(t, replies, { limits = readModelLimits({}) } = {}) {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  const ledger = createSpendLedger({ db, limits: { [ANTHROPIC_PROVIDER]: limits } });
  const requests = [];
  const fetch = async (url, init) => {
    requests.push({ url, ...init, json: JSON.parse(init.body) });
    const next = replies.shift();
    return typeof next === 'function' ? next(init) : next;
  };
  const client = createModelClient({ ledger, apiKey: KEY, fetch, sleep: async () => {} });
  const spend = () => ({ ...db.prepare("SELECT coalesce(sum(reserved_nano),0) AS reserved, coalesce(sum(settled_nano),0) AS settled FROM justup_model_spend WHERE scope='app'").get() });
  const halts = () => db.prepare('SELECT provider, reason FROM justup_model_spend_halts').all().map((r) => ({ ...r }));
  const call = (extra = {}) => client.call({ workload: 'search_intent', system: 'Fixed instructions.', input: { query: 'q' }, schema, ...extra });
  return { db, ledger, client, requests, spend, halts, call };
}

test('valid data returns with usage and cost, and the ledger settles to the measured cost', async (t) => {
  const s = setup(t, [message({ kind: 'ALPHA', name: 'ok' }, { usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 10, cache_creation_input_tokens: 5 } })]);
  const result = await s.call({ subject: { scope: 'account', id: 'a1' } });
  const price = MODELS['claude-haiku-5-5'];
  assert.deepEqual(result.data, { kind: 'alpha', name: 'ok' }, 'enum casing is repaired');
  assert.equal(result.model, 'claude-haiku-5-5');
  assert.equal(result.costNanodollars, 1000 * price.input + 200 * price.output + 10 * price.cacheRead + 5 * price.cacheWrite);
  assert.deepEqual(s.spend(), { reserved: 0, settled: result.costNanodollars });
  const sent = s.requests[0];
  assert.equal(sent.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(sent.headers['x-api-key'], KEY);
  assert.equal(sent.json.max_tokens, 2000);
  assert.deepEqual(sent.json.output_config.format.schema.properties.name, { type: 'string' }, 'the decoder gets a stripped schema');
  assert.equal(sent.json.system[0].cache_control, undefined, 'search does not cache its prompt');
  assert.deepEqual(JSON.parse(sent.json.messages[0].content[0].text), { query: 'q' });
});

test('schema-invalid data, a refusal and max_tokens give invalid_output', async (t) => {
  for (const reply of [message({ kind: 'alpha', name: 'far too long' }), message('not json'), message({ kind: 'alpha', name: 'x' }, { stop: 'refusal' }),
    message({ kind: 'alpha', name: 'x' }, { stop: 'max_tokens' }), Response.json({ content: [] })]) {
    const s = setup(t, [reply]);
    await assert.rejects(s.call(), { code: 'invalid_output' });
    assert.equal(s.spend().reserved, 0);
  }
});

test('rate limits and overload retry once with a new reservation; refusals are not billed', async (t) => {
  const busy = () => Response.json({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }, { status: 529 });
  const ok = setup(t, [new Response(null, { status: 429 }), message({ kind: 'beta', name: 'x' })]);
  assert.equal((await ok.call()).data.kind, 'beta');
  assert.equal(ok.requests.length, 2);
  assert.equal(ok.db.prepare("SELECT calls FROM justup_model_spend WHERE scope='app'").get().calls, 2);
  const down = setup(t, [busy(), busy()]);
  await assert.rejects(down.call(), { code: 'provider_unavailable' });
  assert.deepEqual(down.spend(), { reserved: 0, settled: 0 });
  const limited = setup(t, [new Response(null, { status: 429, headers: { 'retry-after': '60' } })]);
  await assert.rejects(limited.call(), { code: 'provider_rate_limited' }, 'a long wait is not retried inside the task');
});

test('a rejected key or the key spend limit halts every Claude workload durably', async (t) => {
  const auth = setup(t, [new Response(null, { status: 401 })]);
  await assert.rejects(auth.call(), { code: 'provider_auth' });
  assert.deepEqual(auth.halts(), [{ provider: 'anthropic', reason: 'provider_auth' }]);
  assert.equal(auth.client.available('hiring_wire'), false);
  await assert.rejects(auth.call(), { code: 'budget_halted' });
  assert.equal(auth.requests.length, 1, 'no request after the halt');
  const limit = setup(t, [Response.json({ type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the API.' } }, { status: 400 })]);
  await assert.rejects(limit.call(), { code: 'provider_limit' });
  assert.deepEqual(limit.halts(), [{ provider: 'anthropic', reason: 'provider_limit' }]);
  const bad = setup(t, [Response.json({ type: 'error', error: { type: 'invalid_request_error', message: 'max_tokens: too large' } }, { status: 400 })]);
  await assert.rejects(bad.call(), { code: 'invalid_request' });
  assert.deepEqual(bad.halts(), []);
});

test('the ledger refusing makes no request, and names the limit that refused', async (t) => {
  const s = setup(t, [], { limits: { ...readModelLimits({}), accountDailyNanodollars: 1000 } });
  await assert.rejects(s.call({ subject: { scope: 'account', id: 'a1' } }), (e) => e.code === 'budget_exhausted' && e.scope === 'account');
  assert.equal(s.requests.length, 0);
  const tiny = setup(t, [], { limits: { ...readModelLimits({}), workloadDailyNanodollars: { search_intent: 1000, hiring_wire: 1000 } } });
  assert.equal(tiny.client.available('search_intent'), true);
  await assert.rejects(tiny.call(), (e) => e.code === 'budget_exhausted' && e.scope === 'workload');
  assert.equal(tiny.requests.length, 0);
});

test('abort mid-call gives task_timeout and settles at the full reservation', async (t) => {
  const controller = new AbortController();
  const s = setup(t, [(init) => new Promise((_, reject) => { init.signal.addEventListener('abort', () => reject(init.signal.reason)); controller.abort(); })]);
  await assert.rejects(s.call({ signal: controller.signal }), { code: 'task_timeout' });
  const { reserved, settled } = s.spend();
  assert.equal(reserved, 0);
  assert.ok(settled > 0, 'an unanswered request is paid in full');
});

test('usage above the reservation is recorded and halts the provider', async (t) => {
  const s = setup(t, [message({ kind: 'alpha', name: 'x' }, { usage: { input_tokens: 10_000_000, output_tokens: 1 } })]);
  await assert.rejects(s.call(), { code: 'usage_overrun' });
  assert.deepEqual(s.halts(), [{ provider: 'anthropic', reason: 'usage_overrun' }]);
});

test('a request beyond the priced input size is refused before any reservation', async (t) => {
  const s = setup(t, []);
  await assert.rejects(s.call({ input: { query: 'x'.repeat(120_000) } }), { code: 'invalid_request' });
  assert.deepEqual([s.requests.length, s.spend().reserved], [0, 0]);
});

test('the tool loop runs in-process tools, caches the moving prefix and returns the final answer', async (t) => {
  const s = setup(t, [
    Response.json({ model: 'claude-haiku-5-5', content: [{ type: 'tool_use', id: 'call-1', name: 'read', input: { n: 2 } }], stop_reason: 'tool_use', usage: { input_tokens: 50, output_tokens: 5 } }),
    message({ kind: 'beta', name: 'done' }),
  ]);
  const ran = [];
  const result = await s.client.call({ workload: 'hiring_wire', system: 'Wire.', input: { facts: [] }, schema,
    tools: [{ name: 'read', description: 'Read.', inputSchema: { type: 'object' }, run: (args) => { ran.push(args); return { value: args.n * 2 }; } }] });
  assert.deepEqual(ran, [{ n: 2 }]);
  assert.equal(result.turns, 2);
  assert.equal(result.usage.inputTokens, 150);
  const second = s.requests[1].json;
  assert.deepEqual(second.system[0].cache_control, { type: 'ephemeral' });
  assert.equal(second.messages.length, 3);
  assert.deepEqual(second.messages[2].content[0], { type: 'tool_result', tool_use_id: 'call-1', content: '{"value":4}', cache_control: { type: 'ephemeral' } });
  assert.equal(second.messages[0].content[0].cache_control, undefined, 'only the newest block carries the breakpoint');
  const unknown = setup(t, [Response.json({ model: 'claude-haiku-5-5', content: [{ type: 'tool_use', id: 'x', name: 'shell', input: {} }], stop_reason: 'tool_use', usage: { input_tokens: 1, output_tokens: 1 } })]);
  await assert.rejects(unknown.client.call({ workload: 'hiring_wire', system: 'Wire.', input: {}, schema, tools: [{ name: 'read', inputSchema: { type: 'object' }, run: () => ({}) }] }), { code: 'invalid_output' });
});

test('the intent schema is stripped for the decoder and validated in full locally', () => {
  const intent = JSON.parse(readFileSync(new URL('./model-schemas/intent.schema.json', import.meta.url)));
  const sent = JSON.stringify(decoderSchema(intent));
  for (const keyword of ['minLength', 'maxLength', 'maxItems', 'uniqueItems', 'minimum', 'maximum', 'pattern']) assert.equal(sent.includes(`"${keyword}"`), false, keyword);
  assert.equal(/"minItems":(?![01][,}])/u.test(sent), false);
  assert.ok(validateModelData({ title: 'x'.repeat(61) }, intent).length, 'the full schema still applies');
});

test('limits stay under the key, models come from the price table, and typical reservations are small', () => {
  assert.equal(readModelLimits({}).monthlyNanodollars, 40_000_000_000);
  assert.throws(() => readModelLimits({ JUSTUP_ANTHROPIC_MONTHLY_LIMIT_NANODOLLARS: '45000000001' }), /45 USD/u);
  assert.deepEqual(readModelLimits({}).heldBackDailyNanodollars, { hiring_wire: 150_000_000 });
  assert.throws(() => readModelLimits({ JUSTUP_ANTHROPIC_SEARCH_DAILY_LIMIT_NANODOLLARS: String(typicalReservationNanodollars('search_intent') * 2) }), /could not run search_intent once/u);
  for (const reader of ['VISITOR', 'ACCOUNT']) assert.throws(() => readModelLimits({ [`JUSTUP_ANTHROPIC_${reader}_DAILY_LIMIT_NANODOLLARS`]: String(typicalReservationNanodollars('search_intent') - 1) }), /could not run search_intent once/u);
  assert.throws(() => readModelLimits({ JUSTUP_ANTHROPIC_WIRE_HELD_BACK_DAILY_LIMIT_NANODOLLARS: '1299000000' }), /could not run search_intent once/u);
  assert.deepEqual(readModelChoice({ JUSTUP_ANTHROPIC_SEARCH_MODEL: 'claude-sonnet-5-5' }), { search_intent: 'claude-sonnet-5-5' });
  assert.throws(() => readModelChoice({ JUSTUP_ANTHROPIC_WIRE_MODEL: 'claude-haiku-4-5' }), /unpriced/u);
  assert.ok(typicalReservationNanodollars('search_intent') < 5_000_000);
});

test('the fake client answers through the same adapter and ledger under its own model', async (t) => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  const ledger = createSpendLedger({ db, limits: { anthropic: readModelLimits({}) } });
  const client = createFakeModelClient({ ledger, answers: { search_intent: (input) => ({ kind: input.query === 'b' ? 'beta' : 'alpha', name: 'f' }) } });
  const result = await client.call({ workload: 'search_intent', system: 'S.', input: { query: 'b' }, schema });
  assert.deepEqual([result.data.kind, result.model], ['beta', FAKE_MODEL]);
  assert.ok(db.prepare("SELECT settled_nano FROM justup_model_spend WHERE scope='app'").get().settled_nano > 0);
  const failing = createFakeModelClient({ ledger, answers: { search_intent: () => { throw providerError(529, 'overloaded_error'); } } });
  await assert.rejects(failing.call({ workload: 'search_intent', system: 'S.', input: {}, schema }), { code: 'provider_unavailable' });
});

test('a reply from another model is billed as reported, never used, and reported on the error', async (t) => {
  const s = setup(t, [message({ kind: 'alpha', name: 'ok' }, { model: 'claude-sonnet-5-5', usage: { input_tokens: 100, output_tokens: 20 } })]);
  const price = MODELS['claude-haiku-5-5'], cost = 100 * price.input + 20 * price.output;
  await assert.rejects(s.call(), (error) => error.code === 'invalid_output' && error.spent.costNanodollars === cost && error.spent.model === 'claude-sonnet-5-5');
  assert.equal(s.requests.length, 1, 'no retry');
  assert.deepEqual(s.spend(), { reserved: 0, settled: cost });
});

test('an answer the schema rejects still reports its spend', async (t) => {
  const s = setup(t, [message({ kind: 'gamma', name: 'ok' })]);
  const price = MODELS['claude-haiku-5-5'];
  await assert.rejects(s.call(), (error) => error.code === 'invalid_output' && error.spent.costNanodollars === 100 * price.input + 20 * price.output
    && error.spent.usage.inputTokens === 100 && Array.isArray(error.issues));
});
