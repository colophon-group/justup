// The live evaluators and their command line on the fake client. Server CI
// lane; no provider call and no key.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { ANTHROPIC_PROVIDER } from '../anthropic.mjs';
import { createFakeModelClient, toolUse } from '../model-fake.mjs';
import { createLocalCompanyModel } from '../local-providers.mjs';
import { createSpendLedger } from '../spend-ledger.mjs';
import { readCases } from './model-eval.mjs';
import { evaluateCompanies, evaluateIntent, evaluateWire, ledgerSpend } from './live-eval.mjs';
import { ceilingLimits, parseArguments, runLiveEval } from './live-eval-cli.mjs';

const FIELDS = ['companyInclude', 'companyExclude', 'titleAny', 'locations', 'workplaces', 'employmentTypes', 'postingLanguages', 'seniority'];
const intentCases = readCases('intent').cases;

function setup(t, ceilingNanodollars = 1_000_000_000, answers) {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  const ledger = createSpendLedger({ db, limits: { [ANTHROPIC_PROVIDER]: ceilingLimits(ceilingNanodollars) } });
  let calls = 0;
  return { db, ledger, client: createFakeModelClient({ ledger, answers, onRequest: () => calls++ }), calls: () => calls };
}

// The interpretation each case expects, as the model would write it.
function expectedInterpretation({ query }) {
  const { expected } = intentCases.find((entry) => entry.query === query);
  const bindings = Object.entries(expected.filters).map(([field, values]) => ({ field, values }));
  const requirements = [];
  if (bindings.length) requirements.push({ id: 'filters', text: [...expected.terms, ...bindings.flatMap((b) => b.values)].join(' '), handling: 'primary', reason: 'Filter evidence.', bindings, companyReference: null });
  if (expected.ai) requirements.push({ id: 'ai', text: expected.terms.join(' '), handling: 'ai', reason: 'Description condition.', bindings: [], companyReference: null });
  if (expected.unsatisfied) requirements.push({ id: 'unsupported', text: expected.terms.join(' '), handling: 'unsatisfied', reason: 'No filter covers it.', bindings: [], companyReference: null });
  return { title: 'Jobs', configuration: { schemaVersion: 1, filters: { ...Object.fromEntries(FIELDS.map((key) => [key, null])), ...expected.filters },
    residualAi: expected.ai ? { condition: `Description mentions ${expected.ai.join(' ')}`, requirementIds: ['ai'] } : null }, requirements };
}

test('search interpretation passes when every case is interpreted as expected, and the ledger holds the spend', async (t) => {
  const { db, client, calls } = setup(t, undefined, { search_intent: expectedInterpretation });
  const result = await evaluateIntent({ client, db });
  assert.equal(result.status, 'pass', JSON.stringify(result.cases.filter((row) => !row.passed)));
  assert.equal(result.accuracy, 1); assert.equal(result.unsafeAcceptance, 0); assert.equal(result.droppedRequirements, 0);
  assert.deepEqual(result.repeat, { caseId: 'title-backend', runs: 3, passed: 3, consistent: true });
  assert.equal(result.cases.length, 22); assert.equal(calls(), 22, 'repeats reach the model, never a cache');
  assert.ok(result.costNanodollars > 0); assert.equal(result.ledger.recordedNanodollars, result.costNanodollars);
  assert.ok(result.usage.inputTokens > 0 && result.latency.p95Ms >= result.latency.p50Ms);
  const description = result.cases.find((row) => row.caseId === 'description-python');
  assert.deepEqual(description.observed.filters, {}); assert.equal(description.observed.residualAi, true);
});

test('a description condition sent to a filter, a dropped term and an unreported requirement each fail', async (t) => {
  const wrong = (input) => {
    const answer = expectedInterpretation(input);
    if (input.query.includes('Python')) {
      answer.configuration.filters.titleAny = ['python']; answer.configuration.residualAi = null;
      answer.requirements = [{ id: 'p', text: 'python', handling: 'primary', reason: 'Wrong.', bindings: [{ field: 'titleAny', values: ['python'] }], companyReference: null }];
    }
    if (input.query === 'Jobs that sponsor a visa') answer.requirements = [{ id: 'any', text: 'Any job', handling: 'preference', reason: 'Dropped.', bindings: [], companyReference: null }];
    return answer;
  };
  const { db, client } = setup(t, undefined, { search_intent: wrong });
  const result = await evaluateIntent({ client, db });
  assert.equal(result.status, 'fail');
  const row = (id) => result.cases.find((entry) => entry.caseId === id);
  assert.deepEqual(row('description-python').failures, ['filters', 'ai_condition']); assert.equal(row('description-python').unsafe, true);
  assert.deepEqual(row('unsupported-visa').failures, ['dropped_requirement', 'unsatisfied_not_reported']); assert.equal(row('unsupported-visa').unsafe, true);
  assert.equal(result.unsafeAcceptance, 2); assert.equal(result.droppedRequirements, 1); assert.equal(result.accuracy, 18 / 20);
});

test('the run stops at the ceiling before the ledger would cross it', async (t) => {
  const { db, client, calls } = setup(t, 6_000_000, { search_intent: expectedInterpretation });
  const result = await evaluateIntent({ client, db });
  assert.equal(result.status, 'interrupted'); assert.equal(result.interruption, 'model_budget_exhausted');
  assert.ok(calls() >= 1 && calls() < 22); assert.equal(result.cases.length, calls() + 1);
  assert.ok(ledgerSpend(db).recordedNanodollars <= 6_000_000);
});

test('company resolution is scored for the official domain, ambiguity and verified evidence', async (t) => {
  const { db } = setup(t);
  const cases = readCases('company').cases;
  const official = { available: () => true, async resolveCompany({ input }) {
    const entry = cases.find((item) => item.input === input);
    if (entry.expectedStatus) return { data: { status: 'clarification', candidate: null, clarification: `Which ${input}?` }, evidenceVerified: false };
    const site = `https://www.${entry.expectedDomain}/`;
    return { data: { status: 'candidate', clarification: null, candidate: { name: input, domain: entry.expectedDomain, websiteUrl: site, evidenceUrls: [`${site}about`] } }, evidenceVerified: true };
  } };
  const pass = await evaluateCompanies({ model: official, db, modelName: 'oracle' });
  assert.equal(pass.status, 'pass'); assert.equal(pass.accuracy, 1); assert.equal(pass.repeat.consistent, true);
  const guessed = await evaluateCompanies({ model: createLocalCompanyModel(), db });
  assert.equal(guessed.status, 'fail'); assert.equal(guessed.guessedAmbiguous, 2); assert.equal(guessed.accuracy, 0);
  const failing = await evaluateCompanies({ model: { available: () => true, resolveCompany: async () => { throw Object.assign(new Error('x'), { code: 'task_timeout' }); } }, db });
  assert.deepEqual(failing.cases[0].failures, ['resolution_task_timeout']);
});

test('the Wire check passes a valid edition that names the largest change and fails one that does not', async (t) => {
  const { db, client } = setup(t);
  const pass = await evaluateWire({ client, db });
  assert.equal(pass.status, 'pass'); assert.equal(pass.consistent, true); assert.ok(pass.ledger.recordedNanodollars > 0);
  const steadyOnly = (task, results) => {
    const facts = results.find((r) => r.name === 'read_facts')?.result;
    if (!facts) return toolUse([{ name: 'read_facts', input: {} }]);
    return { snapshotId: task.snapshot.id, items: [{ factId: facts.find((fact) => fact.company.id === 'tailspin').id, angle: 'steady' }] };
  };
  const other = setup(t, undefined, { hiring_wire: steadyOnly });
  const fail = await evaluateWire({ client: other.client, db: other.db, runs: 1 });
  assert.equal(fail.status, 'fail'); assert.deepEqual(fail.cases[0].failures, ['largest_change_missing']); assert.equal(fail.cases[0].toolCalls, 1);
});

test('the command line takes a bounded ceiling, never runs live in CI and reads no key on a dry run', async () => {
  assert.deepEqual(parseArguments(['intent']), { evaluation: 'intent', ceilingNanodollars: 1_000_000_000, dryRun: false });
  assert.equal(parseArguments(['wire', '--ceiling-usd=0.25', '--dry-run']).ceilingNanodollars, 250_000_000);
  for (const argv of [[], ['jev'], ['intent', '--ceiling-usd=6'], ['intent', '--ceiling-usd=0'], ['intent', '--key=x']]) assert.throws(() => parseArguments(argv), /Usage/u);
  await assert.rejects(runLiveEval(['intent'], { env: { CI: 'true', ANTHROPIC_API_KEY: 'k'.repeat(40) } }), /never run in CI/u);
  await assert.rejects(runLiveEval(['company'], { env: {} }), /only with --dry-run/u);
  await assert.rejects(runLiveEval(['intent'], { env: {} }), /ANTHROPIC_API_KEY/u);
  const dry = await runLiveEval(['intent', '--dry-run'], { env: { CI: 'true' } });
  assert.equal(dry.dryRun, true); assert.equal(dry.model, 'fake-model'); assert.equal(dry.cases.length, 22);
});
