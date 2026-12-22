// Provider protocol, spend reservation and fake-network evaluation suite. No
// credentials or actual model calls; quality approval needs a real benchmark.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { CLASSIFIER_VERSION, createJevClient, JEV_MAX_BILL_NANODOLLARS, JEV_MAX_RESERVATION_NANODOLLARS, JEV_MAX_MONTHLY_LIMIT_NANODOLLARS, JEV_MODEL, JEV_PROVIDER, planJevBatch, parseJevResponse, readJevApiKey, readJevLimits } from './jev.mjs';
import { createFakeJevClient, FAKE_CLASSIFIER_VERSION } from './jev-fake.mjs';
import { createSpendLedger } from './spend-ledger.mjs';
import { qualifyJevHeldout } from './evals/jev-qualification.mjs';
import { assertQualificationService } from './evals/jev-qualification-cli.mjs';

const at = Date.parse('2026-10-31T16:00:00Z');
const account = { scope: 'account', id: 'private-owner' };
const job = (id = 'synthetic-1', bodyText = 'The role includes a documented four day working week. '.repeat(5)) => ({
  id, title: 'Synthetic engineer', companyName: 'Example test company', bodyText,
  evidenceHash: `evidence-${id}`, evidence: { aiEligible: true, truncated: false },
});
const response = (request, choice = 'accepted') => ({ model: JEV_MODEL, answers: Object.fromEntries(Object.keys(request.questions).reverse().map((key) => [key,
  { type: 'choice', choice, confidence: 0.985, probabilities: { accepted: choice === 'accepted' ? 0.99 : 0.005,
    rejected: choice === 'rejected' ? 0.99 : 0.005, insufficient_evidence: choice === 'insufficient_evidence' ? 0.99 : 0.005 } }])),
usage: { input_tokens: 300, output_tokens: 24 } });
const reply = async (_url, options) => Response.json(response(JSON.parse(options.body)));
function fixture(t, fetch = reply, { limits = readJevLimits({}), maxRetries = 0, timeoutMs } = {}) {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  const ledger = createSpendLedger({ db, limits: { [JEV_PROVIDER]: limits }, now: () => at });
  const client = createJevClient({ ledger, apiKey: 'synthetic-test-key', fetch, now: () => at, sleep: async () => {}, maxRetries, ...(timeoutMs ? { timeoutMs } : {}) });
  const spend = () => ({ ...db.prepare("SELECT coalesce(sum(calls),0) AS calls, coalesce(sum(reserved_nano),0) AS reserved, coalesce(sum(settled_nano),0) AS settled FROM justup_model_spend WHERE scope='app'").get() });
  return { db, ledger, client, spend };
}
const reservationFor = (jobs) => planJevBatch('Four day week', jobs).reservation.inputTokens * 42;

test('limits default to 4.50 USD a month, 0.50 a day, 0.05 per visitor and 0.25 per account', () => {
  assert.deepEqual(readJevLimits({}), { monthlyNanodollars: 4_500_000_000, dailyNanodollars: 500_000_000,
    visitorDailyNanodollars: 50_000_000, accountDailyNanodollars: 250_000_000 });
  assert.equal(readJevLimits({ JUSTUP_JEV_MONTHLY_LIMIT_NANODOLLARS: String(JEV_MAX_MONTHLY_LIMIT_NANODOLLARS) }).monthlyNanodollars, JEV_MAX_MONTHLY_LIMIT_NANODOLLARS);
  assert.equal(readJevLimits({ JUSTUP_JEV_ACCOUNT_DAILY_LIMIT_NANODOLLARS: '100' }).accountDailyNanodollars, 100);
});

test('startup refuses a monthly limit that leaves less than the largest bill below 5 USD', () => {
  // The largest bill is TypeSafe's full 64k-token context at 42 nanodollars, above
  // the largest reservation, (28,000 bytes × 2 + 1,024) tokens.
  assert.equal(JEV_MAX_BILL_NANODOLLARS, 2_752_512);
  assert.equal(JEV_MAX_MONTHLY_LIMIT_NANODOLLARS, 4_997_247_488);
  assert(planJevBatch('Four day week', Array.from({ length: 24 }, (_, i) => job(`max-${i}`, 'x'.repeat(4000)))).reservation.inputTokens * 42 <= JEV_MAX_BILL_NANODOLLARS);
  for (const value of [String(JEV_MAX_MONTHLY_LIMIT_NANODOLLARS + 1), '4999999999', '5000000000', '90000000000'])
    assert.throws(() => readJevLimits({ JUSTUP_JEV_MONTHLY_LIMIT_NANODOLLARS: value }), /below 5 USD/);
  for (const value of ['', '0', '-1', '1.5', '4.5e9']) assert.throws(() => readJevLimits({ JUSTUP_JEV_DAILY_LIMIT_NANODOLLARS: value }), /Invalid runtime/);
  const db = new DatabaseSync(':memory:');
  assert.throws(() => createSpendLedger({ db, limits: { [JEV_PROVIDER]: readJevLimits({ JUSTUP_JEV_DAILY_LIMIT_NANODOLLARS: '4600000000' }) } }), /Invalid spend limits/);
  db.close();
});

test('startup refuses a daily limit whose share for readers without full access is below the largest batch', () => {
  assert.equal(JEV_MAX_RESERVATION_NANODOLLARS, (28_000 * 2 + 1024) * 42);
  const day = (value) => readJevLimits({ JUSTUP_JEV_DAILY_LIMIT_NANODOLLARS: String(value) });
  const smallest = JEV_MAX_RESERVATION_NANODOLLARS * 100 / 40;
  assert.equal(day(smallest).dailyNanodollars, smallest);
  assert.throws(() => day(smallest - 1), /could not check one batch/);
});

test('the key is read only from the supplied environment and must be present', () => {
  assert.equal(readJevApiKey({ TYPESAFE_API_KEY: 'synthetic-key-value' }), 'synthetic-key-value');
  for (const env of [{}, { TYPESAFE_API_KEY: '' }, { TYPESAFE_API_KEY: 'short' }, { TYPESAFE_API_KEY: 'with newline\n' }])
    assert.throws(() => readJevApiKey(env), /TYPESAFE_API_KEY/);
  const db = new DatabaseSync(':memory:'), ledger = createSpendLedger({ db });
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
    provider_unavailable: async () => { throw new Error('fake network interruption'); },
    provider_rejected: async () => new Response('{}', { status: 400 }) };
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

test('a rejected key halts the provider instead of retrying and paying each time', async (t) => {
  for (const status of [401, 403]) {
    let calls = 0;
    const f = fixture(t, async () => { calls++; return new Response('{}', { status }); }, { maxRetries: 1 });
    await assert.rejects(f.client.classify({ subject: account, condition: 'Four day week', jobs: [job()] }), { code: 'provider_auth', ambiguousAttempts: 1 });
    assert.equal(calls, 1, 'no retry');
    assert.deepEqual(f.spend(), { calls: 1, reserved: 0, settled: reservationFor([job()]) });
    assert.equal(f.db.prepare('SELECT reason FROM justup_model_spend_halts').get().reason, 'provider_auth');
    assert.equal(f.client.readiness().reason, 'budget_halted');
    await assert.rejects(f.client.classify({ subject: account, condition: 'Four day week', jobs: [job()] }), { code: 'budget_halted' });
    assert.equal(calls, 1);
  }
});

test('a retry is a new request with its own reservation, and respects Retry-After', async (t) => {
  const jobs = [job()], bound = reservationFor(jobs);
  let calls = 0; const delays = [];
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  const ledger = createSpendLedger({ db, limits: { [JEV_PROVIDER]: readJevLimits({}) }, now: () => at });
  const client = createJevClient({ ledger, apiKey: 'synthetic-test-key', now: () => at, sleep: async (ms) => { delays.push(ms); },
    fetch: async (url, options) => { calls++; return calls === 1 ? new Response('{}', { status: 429, headers: { 'Retry-After': '2' } }) : reply(url, options); } });
  const result = await client.classify({ subject: account, condition: 'Four day week', jobs });
  assert.equal(calls, 2); assert.deepEqual(delays, [2000]);
  assert.equal(result.attempts, 2); assert.equal(result.ambiguousAttempts, 1); assert.equal(result.reservedNanodollars, 2 * bound);
  assert.equal(db.prepare("SELECT settled_nano AS n FROM justup_model_spend WHERE scope='app'").get().n, bound + 300 * 42);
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
  const tight = { monthlyNanodollars: bound * 4, dailyNanodollars: bound * 3, visitorDailyNanodollars: bound, accountDailyNanodollars: bound * 2 };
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
  assert.equal(g.client.available(), false);
  await assert.rejects(g.client.classify({ subject: { scope: 'account', id: 'other', tier: 'paid' }, condition: 'Four day week', jobs }), { code: 'budget_exhausted', scope: 'day' });
  assert.equal(calls, 3);
});

test('adaptive plans obey candidate/byte/token bounds and never truncate weak evidence', () => {
  const small = Array.from({ length: 100 }, (_, i) => job(`small-${i}`));
  for (const size of [5, 12, 24]) {
    const plan = planJevBatch('Four day week', small, { maxCandidates: size });
    assert.equal(plan.selected.length, size); assert(plan.requestBytes <= 28_000); assert(plan.reservation.inputTokens <= 60_000);
  }
  const large = planJevBatch('Four day week', [job('oversized', 'x'.repeat(20_000)), job('good')]);
  assert.deepEqual(large.skipped, ['oversized']); assert.deepEqual(large.selected.map((j) => j.id), ['good']);
  assert.equal(planJevBatch('Four day week', [{ ...job(), evidence: { aiEligible: true, truncated: true } }]).selected.length, 0);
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
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  const ledger = createSpendLedger({ db, limits: { [JEV_PROVIDER]: readJevLimits({}) }, now: () => at });
  const requests = [];
  const client = createFakeJevClient({ ledger, now: () => at, onRequest: (r) => requests.push(r) });
  const other = { ...job('other', 'An ordinary five day office week with a fixed schedule and no other arrangement. '.repeat(3)), evidenceHash: 'other' };
  const result = await client.classify({ subject: account, condition: 'Four day week', jobs: [job(), other] });
  assert.deepEqual(result.decisions, [{ id: 'synthetic-1', decision: 'accepted' }, { id: 'other', decision: 'rejected' }]);
  assert.equal(client.classifierVersion, FAKE_CLASSIFIER_VERSION); assert.equal(result.classifierVersion, FAKE_CLASSIFIER_VERSION);
  assert.notEqual(FAKE_CLASSIFIER_VERSION, CLASSIFIER_VERSION);
  assert.equal(requests.length, 1); assert.equal(requests[0].state.query, 'Four day week');
  assert(result.costNanodollars > 0 && result.costNanodollars < result.reservedNanodollars);
  assert.equal(db.prepare("SELECT settled_nano AS n FROM justup_model_spend WHERE scope='account'").get().n, result.costNanodollars);
});

test('held-out qualification runs the fixed ternary batches three times over the normal guarded transport', async (t) => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  const ledger = createSpendLedger({ db, limits: { [JEV_PROVIDER]: readJevLimits({}) } });
  const cases = JSON.parse(readFileSync(new URL('./evals/matching-cases-v1.json', import.meta.url))).cases;
  const calls = [];
  const report = await qualifyJevHeldout({ ledger, apiKey: 'synthetic-test-key', fetch: async (_url, { body }) => {
    const request = JSON.parse(body);
    const heldout = cases.filter(row => row.split === 'heldout' && row.condition === request.state.query);
    assert.equal(heldout.length, 3);
    assert.equal(Object.keys(request.questions).length, 3);
    const answers = Object.fromEntries(Object.entries(request.questions).map(([key, question]) => {
      const entry = heldout.find(row => question.instructions.job.descriptionText.endsWith(row.evidence));
      assert(entry); return [key, response({ questions: { [key]: question } }, entry.expected).answers[key]];
    }));
    calls.push(request.state.query);
    assert.equal(db.prepare("SELECT sum(calls) AS n FROM justup_model_spend WHERE scope='app'").get().n, calls.length);
    return Response.json({ ...response(request), answers });
  } });
  assert.equal(new Set(calls).size, 2);
  assert.deepEqual(calls, [...calls.slice(0, 2), ...calls.slice(0, 2), ...calls.slice(0, 2)]);
  assert.equal(report.status, 'pass');
  assert.equal(report.completedCalls, 6);
  assert.equal(report.exactDecisions, 18);
  assert.equal(report.acceptedPrecision, 1);
  assert.equal(report.ambiguousFalseAccepts, 0);
  assert.equal(report.knownCostNanodollars, 6 * 300 * 42);
  assert(report.confirmedReservedNanodollars > report.knownCostNanodollars);
  assert.equal(db.prepare("SELECT count(*) AS n FROM justup_model_spend WHERE scope<>'app'").get().n, 0, 'no owner is charged');
  assert(report.repeated.every(row => row.observed.length === 3 && !row.varies));
  assert(report.p95Ms >= report.p50Ms && report.p50Ms >= 0);
  assert(!JSON.stringify(report).includes(cases.at(-1).evidence));
});

test('held-out qualification cannot pass on empty acceptance, false accepts or an interrupted matrix', async (t) => {
  for (const scenario of ['abstain', 'false-accept', 'provider-error', 'budget', 'cancelled']) {
    const db = new DatabaseSync(':memory:'); t.after(() => db.close());
    const limits = scenario === 'budget' ? { monthlyNanodollars: 300_000, dailyNanodollars: 300_000, visitorDailyNanodollars: 1, accountDailyNanodollars: 1 } : readJevLimits({});
    const ledger = createSpendLedger({ db, limits: { [JEV_PROVIDER]: limits } });
    let calls = 0;
    const report = await qualifyJevHeldout({ ledger, apiKey: 'synthetic-test-key', ...(scenario === 'cancelled' ? { signal: AbortSignal.abort() } : {}),
      fetch: async (_url, { body }) => {
        calls++;
        if (scenario === 'provider-error' && calls === 2) return new Response(null, { status: 503 });
        return Response.json(response(JSON.parse(body), scenario === 'false-accept' ? 'accepted' : 'insufficient_evidence'));
      } });
    assert.equal(report.status, scenario === 'false-accept' ? 'fail' : 'insufficient_evidence', scenario);
    assert.equal(calls, { abstain: 6, 'false-accept': 6, 'provider-error': 2, budget: 1, cancelled: 0 }[scenario], scenario);
    assert.equal(report.interruption?.code, { 'provider-error': 'provider_unavailable', budget: 'budget_exhausted', cancelled: 'cancelled' }[scenario], scenario);
    if (scenario === 'abstain') assert.equal(report.acceptedPrecision, null);
    if (scenario === 'false-accept') assert.equal(report.ambiguousFalseAccepts, 6);
    if (scenario === 'provider-error') {
      assert.equal(report.completedCalls, 1);
      assert.deepEqual(report.interruption, { code: 'provider_unavailable', attempts: 1, ambiguousAttempts: 1 });
    }
  }
});

test('a direct qualification command cannot replace the fixed service boundary with an environment flag', () => {
  assert.throws(assertQualificationService, /required/u);
  const entrypoint = fileURLToPath(new URL('./evals/jev-qualification-cli.mjs', import.meta.url));
  const run = spawnSync(process.execPath, [entrypoint], { encoding: 'utf8',
    env: { JUSTUP_RUN_JEV_QUALIFICATION: 'true', JUSTUP_RUNNER_CONFIG: '/private-canary' } });
  assert.equal(run.status, 1);
  assert.equal(run.stdout, '');
  assert.match(run.stderr, /JEV qualification stopped before a complete report/u);
  assert.doesNotMatch(run.stderr, /private-canary/u);
});

test('reviewed synthetic train/heldout labels exercise all three protocol outcomes', () => {
  const cases = JSON.parse(readFileSync(new URL('./evals/matching-cases-v1.json', import.meta.url), 'utf8'));
  assert.equal(cases.providerMeasured, false);
  for (const split of ['development', 'heldout']) {
    const entries = cases.cases.filter((c) => c.split === split);
    assert.deepEqual([...new Set(entries.map((c) => c.expected))].sort(), ['accepted', 'insufficient_evidence', 'rejected']);
    for (const c of entries) {
      const plan = planJevBatch(c.condition, [job(c.id, c.evidence.repeat(6))]);
      assert.equal(parseJevResponse(response(plan.request, c.expected), plan.selected).decisions[0].decision, c.expected);
      assert(c.rationale.length > 20);
    }
  }
});
