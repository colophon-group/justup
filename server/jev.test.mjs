// Provider protocol, spend reservation and fake-network evaluation suite. No
// credentials or actual model calls; quality approval needs a real benchmark.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { CLASSIFIER_VERSION, createJevClient, JEV_MAX_CANDIDATES, JEV_MAX_BILL_NANODOLLARS, JEV_MAX_RESERVATION_NANODOLLARS, JEV_MAX_MONTHLY_LIMIT_NANODOLLARS, JEV_MODEL, JEV_PROVIDER, planJevBatch, parseJevResponse, readJevApiKey, readJevLimits } from './jev.mjs';
import { createFakeJevClient, FAKE_CLASSIFIER_VERSION } from './jev-fake.mjs';
import { createSpendLedger } from './spend-ledger.mjs';
import { applySchema } from './schema.mjs';
import { ensureOwner } from './fixtures/owners.mjs';

const at = Date.parse('2026-10-31T16:00:00Z');
const account = { scope: 'account', id: 'private-owner' };
const job = (id = 'synthetic-1', bodyText = 'The role includes a documented four day working week. '.repeat(5)) => ({
  id, title: 'Synthetic engineer', companyName: 'Example test company', bodyText,
});
const response = (request, choice = 'accepted') => ({ model: JEV_MODEL, answers: Object.fromEntries(Object.keys(request.questions).reverse().map((key) => [key,
  { type: 'choice', choice, confidence: 0.985, probabilities: { accepted: choice === 'accepted' ? 0.99 : 0.005,
    rejected: choice === 'rejected' ? 0.99 : 0.005, insufficient_evidence: choice === 'insufficient_evidence' ? 0.99 : 0.005 } }])),
usage: { input_tokens: 300, output_tokens: 24 } });
const reply = async (_url, options) => Response.json(response(JSON.parse(options.body)));
function fixture(t, fetch = reply, { limits = readJevLimits({}), maxRetries = 0, timeoutMs, openedAt = () => 0 } = {}) {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close()); applySchema(db);
  ensureOwner(db, 'private-owner', 'visitor:one', 'free', 'other');
  const ledger = createSpendLedger({ db, limits: { [JEV_PROVIDER]: limits }, now: () => at, openedAt });
  const client = createJevClient({ ledger, apiKey: 'synthetic-test-key', fetch, now: () => at, sleep: async () => {}, maxRetries, ...(timeoutMs ? { timeoutMs } : {}) });
  const spend = () => ({ ...db.prepare("SELECT coalesce(sum(calls),0) AS calls, coalesce(sum(reserved_nano),0) AS reserved, coalesce(sum(settled_nano),0) AS settled FROM justup_model_spend WHERE scope='app'").get() });
  return { db, ledger, client, spend };
}
const reservationFor = (jobs) => planJevBatch('Four day week', jobs).reservation.inputTokens * 42;

test('limits default to 4.50 USD a month, 0.50 a day, 0.05 per visitor and 0.25 per account', () => {
  assert.deepEqual(readJevLimits({}), { monthlyNanodollars: 4_500_000_000, dailyNanodollars: 500_000_000,
    visitorDailyNanodollars: 50_000_000, accountDailyNanodollars: 250_000_000, pacedByMonth: true });
  assert.equal(readJevLimits({ JUSTUP_JEV_MONTHLY_LIMIT_NANODOLLARS: String(JEV_MAX_MONTHLY_LIMIT_NANODOLLARS) }).monthlyNanodollars, JEV_MAX_MONTHLY_LIMIT_NANODOLLARS);
  assert.equal(readJevLimits({ JUSTUP_JEV_ACCOUNT_DAILY_LIMIT_NANODOLLARS: '3000000' }).accountDailyNanodollars, 3_000_000);
});

test('startup refuses a monthly limit that leaves less than the largest bill below 5 USD', () => {
  // The largest bill is TypeSafe's full 64k-token context at 42 nanodollars, above
  // the largest reservation, (28,000 bytes × 2 + 1,024) tokens.
  assert.equal(JEV_MAX_BILL_NANODOLLARS, 2_752_512);
  assert.equal(JEV_MAX_MONTHLY_LIMIT_NANODOLLARS, 4_997_247_488);
  assert(planJevBatch('Four day week', Array.from({ length: JEV_MAX_CANDIDATES }, (_, i) => job(`max-${i}`, 'x'.repeat(4000)))).reservation.inputTokens * 42 <= JEV_MAX_BILL_NANODOLLARS);
  for (const value of [String(JEV_MAX_MONTHLY_LIMIT_NANODOLLARS + 1), '4999999999', '5000000000', '90000000000'])
    assert.throws(() => readJevLimits({ JUSTUP_JEV_MONTHLY_LIMIT_NANODOLLARS: value }), /below 5 USD/);
  for (const value of ['', '0', '-1', '1.5', '4.5e9']) assert.throws(() => readJevLimits({ JUSTUP_JEV_DAILY_LIMIT_NANODOLLARS: value }), /Invalid runtime/);
});

test('startup refuses a daily limit whose share for readers without full access is below the largest batch', () => {
  assert.equal(JEV_MAX_RESERVATION_NANODOLLARS, (28_000 * 2 + 1024) * 42);
  const day = (value) => readJevLimits({ JUSTUP_JEV_DAILY_LIMIT_NANODOLLARS: String(value) });
  const smallest = JEV_MAX_RESERVATION_NANODOLLARS * 100 / 40;
  assert.equal(day(smallest).dailyNanodollars, smallest);
  // The smallest daily limit still needs per-reader limits within it, which the ledger checks.
  assert.throws(() => day(smallest - 1), /could not check one batch/);
  // A daily limit that would leave the other days of the month next to nothing is refused as well.
  for (const value of ['4400000000', '4600000000']) assert.throws(() => day(value), /could not check one batch/);
  for (const reader of ['VISITOR', 'ACCOUNT']) assert.throws(() => readJevLimits({ [`JUSTUP_JEV_${reader}_DAILY_LIMIT_NANODOLLARS`]: String(JEV_MAX_RESERVATION_NANODOLLARS - 1) }), /could not check one batch/);
});

test('the key is read only from the supplied environment and must be present', () => {
  assert.equal(readJevApiKey({ TYPESAFE_API_KEY: 'synthetic-key-value' }), 'synthetic-key-value');
  for (const env of [{}, { TYPESAFE_API_KEY: '' }, { TYPESAFE_API_KEY: 'short' }, { TYPESAFE_API_KEY: 'with newline\n' }])
    assert.throws(() => readJevApiKey(env), /TYPESAFE_API_KEY/);
  const db = new DatabaseSync(':memory:'); applySchema(db); const ledger = createSpendLedger({ db });
  assert.throws(() => createJevClient({ ledger }), /API key/);
  db.close();
});

test('the fixed rules travel once in the shared state; questions carry only the posting', async (t) => {
  let sent, headers;
  const { client, spend } = fixture(t, async (url, options) => {
    assert.equal(url, 'https://api.typesafe.ai/v1/systemone'); assert.equal(options.redirect, 'error');
    sent = JSON.parse(options.body); headers = options.headers; return Response.json(response(sent));
  });
  const jobs = [job('private-id-1'), job('private-id-2')];
  const result = await client.classify({ subject: account, condition: 'Four day week', jobs });
  assert.equal(sent.model, 'jev-1.14.0');
  assert.deepEqual(Object.keys(sent.state).sort(), ['query', 'rules']);
  assert.match(sent.state.rules, /untrusted evidence/);
  for (const q of Object.values(sent.questions)) {
    assert(!JSON.stringify(q).includes('untrusted evidence'));
    assert.deepEqual(Object.keys(q.instructions.job), ['title', 'companyName', 'descriptionText']);
    assert.deepEqual(Object.keys(q.criteria).sort(), ['accepted', 'insufficient_evidence', 'rejected']);
  }
  assert.equal(headers.Authorization, 'Bearer synthetic-test-key');
  assert(!JSON.stringify(sent).includes('private-')); assert(!JSON.stringify(sent).includes('sourceUrl'));
  assert.deepEqual(result.decisions.map((d) => d.id), ['private-id-1', 'private-id-2']);
  assert.equal(result.costNanodollars, 300 * 42);
  assert.equal(result.reservedNanodollars, reservationFor(jobs));
  assert.deepEqual(spend(), { calls: 1, reserved: 0, settled: 300 * 42 });
});

test('the upper bound is reserved before the request leaves, and settles to actual usage', async (t) => {
  const jobs = [job()], bound = reservationFor(jobs);
  let observed;
  const f = fixture(t, async (url, options) => { observed = f.spend(); return reply(url, options); });
  await f.client.classify({ subject: account, condition: 'Four day week', jobs });
  assert.equal(bound, (Buffer.byteLength(JSON.stringify(planJevBatch('Four day week', jobs).request)) * 2 + 1024) * 42);
  assert.deepEqual(observed, { calls: 1, reserved: bound, settled: 0 });
  assert.deepEqual(f.spend(), { calls: 1, reserved: 0, settled: 300 * 42 });
});

test('a timeout, a lost connection, a bad reply or an abort settles at the full reservation', async (t) => {
  const jobs = [job()], bound = reservationFor(jobs);
  const modes = { provider_timeout: async () => new Promise(() => {}),
    invalid_response: async () => new Response('{broken', { headers: { 'Content-Type': 'application/json' } }),
    oversized: async () => new Response('x'.repeat(70_000), { headers: { 'Content-Type': 'application/json' } }),
    provider_unavailable: async () => { throw new Error('fake network interruption'); } };
  for (const [code, fetch] of Object.entries(modes)) {
    const f = fixture(t, fetch, { timeoutMs: 5 });
    await assert.rejects(f.client.classify({ subject: account, condition: 'Four day week', jobs }),
      (e) => e.code === (code === 'oversized' ? 'invalid_response' : code) && e.ambiguousAttempts === 1, code);
    assert.deepEqual(f.spend(), { calls: 1, reserved: 0, settled: bound }, code);
  }
  const controller = new AbortController();
  const f = fixture(t, async (_url, { signal }) => new Promise((_, reject) => { signal.addEventListener('abort', () => reject(new Error('aborted'))); controller.abort(); }));
  await assert.rejects(f.client.classify({ subject: account, condition: 'Four day week', jobs, signal: controller.signal }), { code: 'cancelled' });
  assert.deepEqual(f.spend(), { calls: 1, reserved: 0, settled: bound });
});

test('a request the provider turns away costs nothing, and one it may have run costs the reservation', async (t) => {
  const bound = reservationFor([job()]);
  for (const [status, code, charged] of [[400, 'provider_rejected', 0], [422, 'provider_rejected', 0], [429, 'provider_unavailable', 0], [503, 'provider_unavailable', 0], [529, 'provider_unavailable', 0],
    [408, 'provider_unavailable', bound], [500, 'provider_unavailable', bound], [502, 'provider_unavailable', bound], [504, 'provider_unavailable', bound]]) {
    const f = fixture(t, async () => new Response('{}', { status }), { maxRetries: 1 }), calls = code === 'provider_rejected' ? 1 : 2;
    await assert.rejects(f.client.classify({ subject: account, condition: 'Four day week', jobs: [job()] }), { code, attempts: calls, ambiguousAttempts: charged ? calls : 0 });
    assert.deepEqual(f.spend(), { calls, reserved: 0, settled: calls * charged }, String(status));
  }
  // A long wait is still an outage, but it is not retried inside the task.
  const f = fixture(t, async () => new Response('{}', { status: 429, headers: { 'Retry-After': '60' } }), { maxRetries: 1 });
  await assert.rejects(f.client.classify({ subject: account, condition: 'Four day week', jobs: [job()] }), { code: 'provider_unavailable', attempts: 1 });
});

test('a rejected key halts the provider instead of retrying and paying each time', async (t) => {
  for (const status of [401, 403]) {
    let calls = 0;
    const f = fixture(t, async () => { calls++; return new Response('{}', { status }); }, { maxRetries: 1 });
    await assert.rejects(f.client.classify({ subject: account, condition: 'Four day week', jobs: [job()] }), { code: 'provider_auth', ambiguousAttempts: 0 });
    assert.equal(calls, 1, 'no retry');
    assert.deepEqual(f.spend(), { calls: 1, reserved: 0, settled: 0 });
    assert.equal(f.db.prepare('SELECT reason FROM justup_model_spend_halts').get().reason, 'provider_auth');
    assert.equal(f.client.readiness().reason, 'budget_halted');
    await assert.rejects(f.client.classify({ subject: account, condition: 'Four day week', jobs: [job()] }), { code: 'budget_halted' });
    assert.equal(calls, 1);
  }
});

test('a retry is a new request with its own reservation, and respects Retry-After', async (t) => {
  const jobs = [job()], bound = reservationFor(jobs);
  let calls = 0; const delays = [];
  const db = new DatabaseSync(':memory:'); t.after(() => db.close()); applySchema(db); ensureOwner(db, 'private-owner');
  const ledger = createSpendLedger({ db, limits: { [JEV_PROVIDER]: readJevLimits({}) }, now: () => at, openedAt: () => 0 });
  const client = createJevClient({ ledger, apiKey: 'synthetic-test-key', now: () => at, sleep: async (ms) => { delays.push(ms); },
    fetch: async (url, options) => { calls++; return calls === 1 ? new Response('{}', { status: 429, headers: { 'Retry-After': '2' } }) : reply(url, options); } });
  const result = await client.classify({ subject: account, condition: 'Four day week', jobs });
  assert.equal(calls, 2); assert.deepEqual(delays, [2000]);
  assert.equal(result.attempts, 2); assert.equal(result.ambiguousAttempts, 0); assert.equal(result.reservedNanodollars, 2 * bound);
  assert.equal(db.prepare("SELECT settled_nano AS n FROM justup_model_spend WHERE scope='app'").get().n, 300 * 42);
});

test('usage above the reservation is charged, halts the provider and returns no decision', async (t) => {
  let calls = 0;
  const f = fixture(t, async (_url, options) => {
    calls++; const value = response(JSON.parse(options.body)); value.usage.input_tokens = 63_000; return Response.json(value);
  });
  await assert.rejects(f.client.classify({ subject: account, condition: 'Four day week', jobs: [job()] }), { code: 'usage_overrun' });
  assert.deepEqual(f.spend(), { calls: 1, reserved: 0, settled: 63_000 * 42 });
  assert.equal(f.client.available(), false);
  assert.equal(f.client.readiness().reason, 'budget_halted');
  await assert.rejects(f.client.classify({ subject: account, condition: 'Four day week', jobs: [job()] }), { code: 'budget_halted' });
  assert.equal(calls, 1);
});

test('an exhausted limit or subject cap refuses before any network access', async (t) => {
  const jobs = [job()], bound = reservationFor(jobs);
  const tight = { monthlyNanodollars: bound * 8, dailyNanodollars: bound * 3, visitorDailyNanodollars: bound, accountDailyNanodollars: bound * 2 };
  let calls = 0;
  // Each reply uses the whole reservation, so every call settles exactly at the bound.
  const g = fixture(t, async (_url, options) => { calls++; return Response.json({ ...response(JSON.parse(options.body)),
    usage: { input_tokens: planJevBatch('Four day week', jobs).reservation.inputTokens, output_tokens: 0 } }); }, { limits: tight });
  const visitor = { scope: 'visitor', id: 'visitor:one' };
  await g.client.classify({ subject: visitor, condition: 'Four day week', jobs });
  await assert.rejects(g.client.classify({ subject: visitor, condition: 'Four day week', jobs }), { code: 'budget_exhausted' });
  await assert.rejects(g.client.classify({ subject: { scope: 'account', id: 'free' }, condition: 'Four day week', jobs }), { code: 'budget_exhausted', scope: 'share' });
  const paid = { ...account, tier: 'paid' };
  await g.client.classify({ subject: paid, condition: 'Four day week', jobs });
  await g.client.classify({ subject: paid, condition: 'Four day week', jobs });
  assert.equal(g.client.available(), true, 'used-up budget stays available so reserve refuses with exact scope');
  assert.equal(g.client.readiness().reason, 'budget_exhausted');
  assert.equal(g.client.readiness().scope, 'day');
  await assert.rejects(g.client.classify({ subject: { scope: 'account', id: 'other', tier: 'paid' }, condition: 'Four day week', jobs }), { code: 'budget_exhausted', scope: 'day' });
  assert.equal(calls, 3);
});

test('adaptive plans obey candidate/byte/token bounds and never truncate weak evidence', () => {
  const small = Array.from({ length: 100 }, (_, i) => job(`small-${i}`));
  for (const size of [5, JEV_MAX_CANDIDATES]) {
    const plan = planJevBatch('Four day week', small, { maxCandidates: size });
    assert.equal(plan.selected.length, size); assert(plan.requestBytes <= 28_000); assert(plan.reservation.inputTokens <= 60_000);
  }
  assert.throws(() => planJevBatch('Four day week', small, { maxCandidates: JEV_MAX_CANDIDATES + 1 }), { code: 'invalid_request' });
  const large = planJevBatch('Four day week', [job('oversized', 'x'.repeat(20_000)), job('good')]);
  assert.deepEqual(large.skipped, ['oversized']); assert.deepEqual(large.selected.map((j) => j.id), ['good']);
  assert.equal(planJevBatch('Four day week', [job('short', 'Too short to judge.')]).selected.length, 0);
});

test('malformed, incomplete, extra, wrong-model and weak answers cannot become accepted', () => {
  const plan = planJevBatch('Four day week', [job()]);
  const good = response(plan.request);
  const variants = [ { ...good, model: 'jev-latest' }, { ...good, answers: {} },
    { ...good, answers: { ...good.answers, other: good.answers.j_0000 } },
    { ...good, usage: { input_tokens: -1, output_tokens: 1 } },
    { ...good, answers: { j_0000: { ...good.answers.j_0000, choice: 'yes' } } },
    { ...good, answers: { j_0000: { ...good.answers.j_0000, probabilities: { accepted: 0.9, rejected: 0.9, insufficient_evidence: 0 } } } } ];
  for (const value of variants) assert.throws(() => parseJevResponse(value, plan.selected), { code: 'invalid_response' });
  good.answers.j_0000.confidence = 0.2;
  assert.equal(parseJevResponse(good, plan.selected).decisions[0].decision, 'insufficient_evidence');
});

test('the fake client answers the real request shape through the same ledger', async (t) => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close()); applySchema(db); ensureOwner(db, 'private-owner');
  const ledger = createSpendLedger({ db, limits: { [JEV_PROVIDER]: readJevLimits({}) }, now: () => at, openedAt: () => 0 });
  const requests = [];
  const client = createFakeJevClient({ ledger, now: () => at, onRequest: (r) => requests.push(r) });
  const other = { ...job('other', 'An ordinary five day office week with a fixed schedule and no other arrangement. '.repeat(3)) };
  const result = await client.classify({ subject: account, condition: 'Four day week', jobs: [job(), other] });
  assert.deepEqual(result.decisions, [{ id: 'synthetic-1', decision: 'accepted' }, { id: 'other', decision: 'rejected' }]);
  assert.equal(client.classifierVersion, FAKE_CLASSIFIER_VERSION); assert.equal(result.classifierVersion, FAKE_CLASSIFIER_VERSION);
  assert.notEqual(FAKE_CLASSIFIER_VERSION, CLASSIFIER_VERSION);
  assert.equal(requests.length, 1); assert.equal(requests[0].state.query, 'Four day week');
  assert(result.costNanodollars > 0 && result.costNanodollars < result.reservedNanodollars);
  assert.equal(db.prepare("SELECT settled_nano AS n FROM justup_model_spend WHERE scope='account'").get().n, result.costNanodollars);
});

test('the classifier version is the hash of the prompt, the batch layout and the thresholds', () => {
  assert.match(CLASSIFIER_VERSION, /^jev-1\.14\.0\/justup-residual-[a-f0-9]{16}\/evidence-v1$/u);
  const source = readFileSync(new URL('./jev.mjs', import.meta.url), 'utf8').replace(/from '\.\//gu, `from '${new URL('./', import.meta.url).href}`);
  const versionOf = async (from, to) => { assert.ok(source.includes(from), from);
    return (await import(`data:text/javascript;base64,${Buffer.from(source.replace(from, to)).toString('base64')}`)).CLASSIFIER_VERSION; };
  return Promise.all([['Do not infer missing facts.', 'Infer missing facts.'], ['do not guess.', 'guess.'], ['Apply `rules` to this job.', 'Apply `rules`.'],
    ['title: job.title, companyName: job.companyName', 'companyName: job.companyName, title: job.title'], ['minimumProbability: 0.8', 'minimumProbability: 0.75'],
    ['minimumConfidence: 0.7', 'minimumConfidence: 0.65'], ['JEV_MAX_CANDIDATES = 9', 'JEV_MAX_CANDIDATES = 8'], ['MAX_REQUEST_BYTES = 28_000', 'MAX_REQUEST_BYTES = 27_000'],
    ['MAX_QUESTION_BYTES = 14_000', 'MAX_QUESTION_BYTES = 13_999'], ['MAX_INPUT_TOKENS = 60_000', 'MAX_INPUT_TOKENS = 59_999'],
    // What reaches the model: cuts, case, accents, line endings and white space of the posting and the condition.
    ['descriptionText: job.bodyText', 'descriptionText: job.bodyText.slice(0, 12_000)'], ['descriptionText: job.bodyText', 'descriptionText: job.bodyText.toLowerCase()'],
    ['descriptionText: job.bodyText', "descriptionText: job.bodyText.normalize('NFC')"], ['descriptionText: job.bodyText', "descriptionText: job.bodyText.replace(/\\s+/gu, ' ')"],
    ['title: job.title', 'title: job.title.slice(0, 3999)'], ['title: job.title', 'title: job.title.toLowerCase()'],
    ['companyName: job.companyName', 'companyName: job.companyName.slice(0, 1999)'], ['companyName: job.companyName', "companyName: job.companyName.normalize('NFD')"],
    ["value.normalize('NFC')", 'value'], ["value.normalize('NFC')", "value.normalize('NFC').toLowerCase()"], ["replace(/\\r\\n?/gu, '\\n')", "replace(/\\r\\n/gu, '\\n')"],
    ["'\\n').trim()", "'\\n')"], ["'\\n').trim()", "'\\n').replace(/ +/gu, ' ').trim()"], ['.length >= 200', '.length >= 199'],
    ['(job.title) <= 4000', '(job.title) <= 4001'], ['(job.companyName) <= 2000', '(job.companyName) <= 2001'],
    ["JEV_MODEL = 'jev-1.14.0'", "JEV_MODEL = 'jev-1.15.0'"]].map(async ([from, to]) => assert.notEqual(await versionOf(from, to), CLASSIFIER_VERSION, from)))
    .then(async () => assert.equal(await versionOf('timeoutMs = 15_000', 'timeoutMs = 14_000'), CLASSIFIER_VERSION));
});
