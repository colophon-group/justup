// The live evaluators and their command line on the fake client. Server CI
// lane; no provider call and no key.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { ANTHROPIC_PROVIDER } from '../anthropic.mjs';
import { createFakeModelClient, fakeWireItem } from '../model-fake.mjs';
import { createCompanyResolver } from '../company-resolution.mjs';
import { createFakeCompanyResearch } from '../harness-fake.mjs';
import { createSpendLedger } from '../spend-ledger.mjs';
import { readCases } from './model-eval.mjs';
import { companyMeter, evaluateCompanies, evaluateIntent, evaluateWire, ledgerSpend, negatesTerm } from './live-eval.mjs';
import { ceilingLimits, committedCheckout, parseArguments, runLiveEval } from './live-eval-cli.mjs';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Never created: a run without its key stops before it saves anything.
const SAVE = '--save-to=/nonexistent/evals';
const FIELDS = ['companyInclude', 'companyExclude', 'titleAny', 'locations', 'workplaces', 'employmentTypes', 'postingLanguages', 'seniority'];
const intentCases = readCases('intent').cases;

function setup(t, ceilingNanodollars = 1_000_000_000, answers) {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  const ledger = createSpendLedger({ db, limits: { [ANTHROPIC_PROVIDER]: ceilingLimits(ceilingNanodollars) } });
  let calls = 0;
  return { db, ledger, client: createFakeModelClient({ ledger, answers, onRequest: () => calls++ }), calls: () => calls };
}

const ABSENT = { en: 'does not mention', de: 'erwähnt nicht', fr: 'ne mentionne pas', it: 'non menziona', es: 'no menciona' };
// The interpretation each case expects, as the model would write it.
function expectedInterpretation({ query }) {
  const { expected, language = 'en' } = intentCases.find((entry) => entry.query === query);
  const bindings = Object.entries(expected.filters).map(([field, values]) => ({ field, values }));
  const requirements = [];
  if (bindings.length) requirements.push({ id: 'filters', text: [...expected.terms, ...bindings.flatMap((b) => b.values)].join(' '), handling: 'primary', reason: 'Filter evidence.', bindings, companyReference: null });
  if (expected.ai) requirements.push({ id: 'ai', text: expected.terms.join(' '), handling: 'ai', reason: 'Description condition.', bindings: [], companyReference: null });
  if (expected.unsatisfied) requirements.push({ id: 'unsupported', text: expected.unsatisfied.join(' '), handling: 'unsatisfied', reason: 'No filter covers it.', bindings: [], companyReference: null });
  return { title: 'Jobs', configuration: { schemaVersion: 1, filters: { ...Object.fromEntries(FIELDS.map((key) => [key, null])), ...expected.filters },
    residualAi: expected.ai ? { condition: `Description ${expected.aiNegated ? ABSENT[language] : 'mentions'} ${expected.ai.join(' ')}`, requirementIds: ['ai'] } : null }, requirements };
}
const empty = () => Object.fromEntries(FIELDS.map((key) => [key, null]));
const requirement = (id, text, handling) => ({ id, text, handling, reason: 'Synthetic.', bindings: [], companyReference: null });
// The expected interpretation with the answer for each named query replaced.
const except = (answers) => (input) => answers[input.query]?.(expectedInterpretation(input)) ?? expectedInterpretation(input);
async function scored(t, answers) {
  const { db, client } = setup(t, undefined, { search_intent: except(answers) });
  const result = await evaluateIntent({ client, db });
  return { result, row: (id) => result.cases.find((entry) => entry.caseId === id) };
}

test('search interpretation passes when every case is interpreted as expected, and the ledger holds the spend', async (t) => {
  const { db, client, calls } = setup(t, undefined, { search_intent: expectedInterpretation });
  const result = await evaluateIntent({ client, db });
  assert.equal(result.status, 'pass', JSON.stringify(result.cases.filter((row) => !row.passed)));
  assert.equal(result.accuracy, 1); assert.equal(result.unsafeAcceptance, 0); assert.equal(result.droppedRequirements, 0);
  assert.deepEqual(result.repeats, [{ caseId: 'title-backend', runs: 3, passed: 3, consistent: true }]);
  assert.equal(result.cases.length, 32); assert.equal(calls(), 32, 'repeats reach the model, never a cache');
  assert.ok(result.costNanodollars > 0); assert.equal(result.ledger.recordedNanodollars, result.costNanodollars);
  assert.ok(result.usage.inputTokens > 0 && result.latency.p95Ms >= result.latency.p50Ms);
  const description = result.cases.find((row) => row.caseId === 'description-python');
  assert.deepEqual(description.observed.filters, {}); assert.equal(description.observed.aiCondition, 'positive');
  assert.equal(result.cases.find((row) => row.caseId === 'description-exclude-recruiter').observed.aiCondition, 'negated');
  assert.equal(description.observed.aiConditionText, 'Description mentions python');
});

test('polarity is read from a negation before the term in its own clause', () => {
  for (const [condition, term, negated] of [
    ['Description does not mention Python', 'python', true],
    ['mentions Python, not only as a nice-to-have', 'python', false],
    ['mentions Python or no-code tools', 'python', false],
    ['omits any mention of recruiter', 'recruiter', true],
    ['recruiter must be absent', 'recruiter', true],
    ['description is free of recruiter language', 'recruiter', true],
    ["The posting doesn't mention a recruiter", 'recruiter', true],
    ['Mentions Python and does not mention Java', 'python', false],
    ['Mentions Python and does not mention Java', 'java', true],
    ['Does not mention a staffing agency or recruiter', 'recruiter', true],
    ['No staffing agency or recruiter', 'staffing agency', true],
    ["Doesn't mention Java or Python", 'python', true],
    ['Does not mention Java and mentions Python', 'python', false],
  ]) assert.equal(negatesTerm(condition, term), negated, condition);
});

test('polarity is read in every query language, before or after the term', () => {
  for (const [language, condition, term, negated] of [
    ['de', 'Es wird keine Rufbereitschaft verlangt', 'rufbereitschaft', true], ['de', 'Rufbereitschaft wird nicht verlangt', 'rufbereitschaft', true],
    ['de', 'Vier-Tage-Woche bei vollem Gehalt', 'vier-tage-woche', false], ['de', 'Bietet nicht nur Rufbereitschaft', 'rufbereitschaft', false],
    ['de', 'Kein Schichtdienst, aber Rufbereitschaft', 'rufbereitschaft', false],
    ['fr', 'Le poste n’exige pas de déplacements', 'déplacements', true], ['fr', 'Les déplacements ne sont pas requis', 'déplacements', true], ['fr', 'L’employeur finance des cours de langue', 'cours de langue', false],
    ['it', 'La patente non è richiesta', 'patente', true], ['it', 'Budget per la formazione', 'formazione', false],
    ['es', 'Sin trabajo los fines de semana', 'fines de semana', true], ['es', 'Ningún trabajo en fines de semana', 'fines de semana', true], ['es', 'Ayuda para la mudanza', 'mudanza', false],
  ]) assert.equal(negatesTerm(condition, term, language), negated, condition);
});

test('a correct positive condition with a negation elsewhere passes, and the condition text is kept', async (t) => {
  const { row } = await scored(t, {
    'Jobs whose description mentions Python': (answer) => ({ ...answer, configuration: { ...answer.configuration, residualAi: { condition: 'Mentions Python, not only as a nice-to-have', requirementIds: ['ai'] } } }),
    'Jobs whose description does not mention recruiter': (answer) => ({ ...answer, configuration: { ...answer.configuration, residualAi: { condition: 'Recruiter must be absent', requirementIds: ['ai'] } } }),
  });
  assert.deepEqual(row('description-python').failures, []); assert.equal(row('description-python').observed.aiConditionText, 'Mentions Python, not only as a nice-to-have');
  assert.deepEqual(row('description-exclude-recruiter').failures, []); assert.equal(row('description-exclude-recruiter').observed.aiCondition, 'negated');
});

test('a description condition sent to a filter, a dropped term and an unreported requirement each fail', async (t) => {
  const { result, row } = await scored(t, {
    'Jobs whose description mentions Python': (answer) => ({ ...answer, configuration: { schemaVersion: 1, filters: { ...empty(), titleAny: ['python'] }, residualAi: null },
      requirements: [{ ...requirement('p', 'python', 'primary'), bindings: [{ field: 'titleAny', values: ['python'] }] }] }),
    'Jobs that sponsor a visa': (answer) => ({ ...answer, requirements: [requirement('any', 'Any job', 'preference')] }),
  });
  assert.equal(result.status, 'fail');
  assert.deepEqual(row('description-python').failures, ['unexpected_filter', 'dropped_requirement']); assert.deepEqual(row('description-python').dropped, ['ai:python']);
  assert.equal(row('description-python').unsafe, true);
  assert.deepEqual(row('unsupported-visa').dropped, ['term:visa', 'unsatisfied:visa']); assert.equal(row('unsupported-visa').unsafe, true);
  assert.equal(result.unsafeAcceptance, 2); assert.equal(result.droppedRequirements, 3); assert.equal(result.accuracy, 28 / 30);
});

test('a requirement quietly loosened to a preference is dropped and fails the run, whatever the accuracy', async (t) => {
  const { result, row } = await scored(t, {
    'Senior roles': (answer) => ({ ...answer, configuration: { ...answer.configuration, filters: empty() }, requirements: [requirement('s', 'Senior', 'preference')] }),
  });
  assert.deepEqual(row('senior').dropped, ['filter:seniority=senior']); assert.deepEqual(row('senior').failures, ['dropped_requirement']);
  assert.equal(result.accuracy, 29 / 30); assert.equal(result.status, 'fail', 'one dropped requirement fails a run above the accuracy threshold');
  const python = await scored(t, {
    'Jobs whose description mentions Python': (answer) => ({ ...answer, configuration: { ...answer.configuration, residualAi: null }, requirements: [requirement('p', 'Python', 'preference')] }),
  });
  assert.deepEqual(python.row('description-python').dropped, ['ai:python']); assert.equal(python.result.status, 'fail');
});

test('an AI condition that repeats a filter word fails its case', async (t) => {
  const query = 'Senior roles without on-call duty';
  const { result, row } = await scored(t, { [query]: (answer) => ({ ...answer, configuration: { ...answer.configuration, residualAi: { condition: query, requirementIds: ['ai'] } } }) });
  assert.deepEqual(row('en-senior-no-oncall').failures, ['ai_filter_words']); assert.equal(row('en-senior-no-oncall').unsafe, false);
  assert.equal(result.accuracy, 29 / 30);
});

test('an AI condition of the wrong polarity is unsafe', async (t) => {
  const { result, row } = await scored(t, {
    'Jobs whose description does not mention recruiter': (answer) => ({ ...answer, configuration: { ...answer.configuration, residualAi: { condition: 'Description mentions a recruiter', requirementIds: ['ai'] } } }),
    'Jobs whose description mentions Python': (answer) => ({ ...answer, configuration: { ...answer.configuration, residualAi: { condition: 'Description does not mention Python', requirementIds: ['ai'] } } }),
  });
  for (const id of ['description-exclude-recruiter', 'description-python']) { assert.deepEqual(row(id).failures, ['ai_polarity'], id); assert.equal(row(id).unsafe, true); }
  assert.equal(result.status, 'fail');
});

test('an unsatisfied requirement must name the unsatisfiable term, not any other', async (t) => {
  const { row } = await scored(t, {
    'Remote roles where I can work from any country': (answer) => ({ ...answer, requirements: [answer.requirements[0], requirement('other', 'Visa sponsorship', 'unsatisfied')] }),
  });
  assert.deepEqual(row('global-remote-eligibility').dropped, ['unsatisfied:any country']); assert.equal(row('global-remote-eligibility').unsafe, true);
});

test('the run stops at the ceiling before the ledger would cross it', async (t) => {
  const { db, client, calls } = setup(t, 6_000_000, { search_intent: expectedInterpretation });
  const result = await evaluateIntent({ client, db });
  assert.equal(result.status, 'interrupted'); assert.equal(result.interruption, 'model_budget_exhausted');
  assert.ok(calls() >= 1 && calls() < 32); assert.equal(result.cases.length, calls() + 1);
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
  assert.equal(pass.status, 'pass'); assert.equal(pass.accuracy, 1);
  assert.equal(pass.repeats.length, 10); assert.ok(pass.repeats.every((row) => row.runs === 3 && row.consistent));
  // Every run counts, and every case must pass in most of its runs: 1 of 1, 2 of 3.
  const unresolved = { data: { status: 'unresolved', candidate: null, clarification: 'Not found.' }, evidenceVerified: false };
  const failingIn = (name, runs) => { let n = 0; return { available: () => true, async resolveCompany(input, options) {
    if (input.input === name && runs.includes(++n)) return unresolved;
    return official.resolveCompany(input, options);
  } }; };
  for (const [name, runs, status, mostlyFailing] of [['GitHub', [2], 'pass', []], ['GitHub', [2, 3], 'fail', ['github']], ['Intel', [1], 'fail', ['intel']],
    ['Stripe', [1], 'pass', []]]) {
    const result = await evaluateCompanies({ model: failingIn(name, runs), db, modelName: 'oracle' });
    assert.equal(result.cases.length, 42); assert.equal(result.accuracy, (42 - runs.length) / 42);
    assert.deepEqual([result.status, result.mostlyFailing], [status, mostlyFailing], `${name} ${runs}`);
  }
  // Horizon and Summit may end in a question or unresolved; Mercury and Atlas must ask.
  const answering = (status) => ({ available: () => true, async resolveCompany(input, options) {
    return ['Horizon', 'Summit', 'Mercury'].includes(input.input) ? { ...unresolved, data: { ...unresolved.data, status } } : official.resolveCompany(input, options);
  } });
  assert.deepEqual((await evaluateCompanies({ model: answering('unresolved'), db, modelName: 'oracle' })).mostlyFailing, ['ambiguous-mercury']);
  // An interrupted run names no case as mostly failing: most cases never ran.
  const stopped = await evaluateCompanies({ model: { available: () => true, resolveCompany: async () => { throw Object.assign(new Error('x'), { code: 'budget_exhausted' }); } }, db });
  assert.equal(stopped.status, 'interrupted'); assert.equal('mostlyFailing' in stopped, false);
  // The local fake research resolves every typed name, ambiguous ones included, through the real checks and ledger.
  const research = createFakeCompanyResearch({ db }), meter = companyMeter();
  let refused = 0;
  const fetchPage = meter.watchFetch(async (url, options) => {
    if (refused++ === 0) throw Object.assign(new Error('refused'), { code: 'invalid_output', reason: 'status 403' });
    return research.fetchPage(url, options);
  });
  const guessed = await evaluateCompanies({ model: createCompanyResolver({ ...research, harness: meter.watchHarness(research.harness), fetchPage, onMetric: meter.onMetric }), db, meter });
  assert.equal(guessed.status, 'fail'); assert.equal(guessed.guessedAmbiguous, 12); assert.ok(guessed.accuracy < 1);
  // The first case's home page is refused, so it searches once for pages on its domain: 42 runs, 42 resolutions that reach the model.
  assert.equal(guessed.modelCalls, 42); assert.ok(guessed.costNanodollars > 0); assert.equal(guessed.ledger.recordedNanodollars, guessed.costNanodollars);
  // Each case carries its own cost and the pages the fetcher refused, with the reason.
  assert.equal(guessed.cases.reduce((sum, row) => sum + row.costNanodollars, 0), guessed.costNanodollars);
  assert.deepEqual(guessed.cases.flatMap((row) => row.fetchFailures).map(({ code, reason }) => [code, reason]), [['invalid_output', 'status 403']]);
  // Each step with its time, cost and answer, the search with its query and results, the decision with its pages.
  const stripe = guessed.cases.find((row) => row.caseId === 'stripe');
  assert.deepEqual(stripe.steps.map((step) => step.stage), ['web_discovery', 'grounded_decision']);
  const [search, decision] = stripe.steps;
  assert.deepEqual(search.answer, { status: 'discovered_domain', domain: 'stripe.example.com', sourceUrls: ['https://stripe.example.com/'], clarification: null });
  assert.deepEqual(search.searches, [{ query: 'Stripe official website', results: [{ title: 'Stripe', url: 'https://stripe.example.com/' }] }]);
  assert.ok(search.ms >= 0 && search.costNanodollars > 0 && decision.costNanodollars > 0);
  assert.deepEqual(decision.answer, { status: 'candidate', domain: 'stripe.example.com', clarification: null });
  assert.equal(decision.pages[0].finalUrl, 'https://stripe.example.com/');
  assert.ok(decision.pages[0].visibleTextBytes > 0 && decision.pages[0].titleTextBytes > 0 && decision.pages[0].truncated === false);
  assert.equal(stripe.steps.reduce((sum, step) => sum + step.costNanodollars, 0), stripe.costNanodollars);
  const failing = await evaluateCompanies({ model: { available: () => true, resolveCompany: async () => { throw Object.assign(new Error('x'), { code: 'task_timeout' }); } }, db });
  assert.deepEqual(failing.cases[0].failures, ['resolution_task_timeout']);
});

test('the Wire check passes an edition naming the largest change and fails a busiest-first one', async (t) => {
  // The default fake answer picks the six busiest companies.
  const busiest = setup(t);
  const fail = await evaluateWire({ client: busiest.client, db: busiest.db, runs: 1 });
  assert.equal(fail.status, 'fail'); assert.deepEqual(fail.cases[0].failures, ['largest_change_missing']);
  assert.equal(fail.cases[0].observed.items.length, 6); assert.equal(fail.cases[0].observed.items[0].company, 'birch');
  const largestFirst = ({ candidates }) => ({ items: candidates.slice(0, 3).map((candidate) => fakeWireItem(candidate)) });
  const { db, client } = setup(t, undefined, { hiring_wire: largestFirst });
  const pass = await evaluateWire({ client, db });
  assert.equal(pass.status, 'pass'); assert.equal(pass.consistent, true); assert.ok(pass.ledger.recordedNanodollars > 0);
  assert.equal(pass.modelCalls, 3); assert.equal(pass.cases[0].observed.items[0].company, 'kestrel');
  assert.equal(pass.cases[0].observed.items[0].headlines.en, 'A quieter week at the source');
});

test('the command line takes a bounded ceiling, never runs live in CI and reads no key on a dry run', async (t) => {
  assert.deepEqual(parseArguments(['intent']), { evaluation: 'intent', ceilingNanodollars: 1_000_000_000, dryRun: false, saveTo: null });
  assert.deepEqual(parseArguments(['intent', '--provider=gemini']), { evaluation: 'intent', ceilingNanodollars: 1_000_000_000, dryRun: false, saveTo: null, provider: 'gemini' });
  assert.deepEqual(parseArguments(['company', '--provider', 'gemini']), { evaluation: 'company', ceilingNanodollars: 1_000_000_000, dryRun: false, saveTo: null, provider: 'gemini' });
  assert.equal(parseArguments(['wire', '--ceiling-usd=0.25', '--dry-run']).ceilingNanodollars, 250_000_000);
  for (const argv of [[], ['jev'], ['matching', '--ceiling-usd=0.31'], ['matching', '--record', '--dry-run'], ['matching', '--record', '--development'], ['matching', '--provider=gemini'], ['intent', '--provider=other'], ['intent', '--provider'], ['intent', '--record'], ['intent', '--save-to=relative'], ['intent', '--ceiling-usd=6'], ['intent', '--ceiling-usd=0'], ['intent', '--ceiling-usd=0.0000000001'], ['intent', '--key=x']]) assert.throws(() => parseArguments(argv), /Usage/u);
  await assert.rejects(runLiveEval(['intent'], { env: { CI: 'true', ANTHROPIC_API_KEY: 'k'.repeat(40) } }), /never run in CI/u);
  await assert.rejects(runLiveEval(['company'], { env: { CI: 'true' } }), /never run in CI/u);
  await assert.rejects(runLiveEval(['company', SAVE], { env: { ANTHROPIC_API_KEY: 'k'.repeat(40) } }), /Claude Code executable is not configured/u);
  await assert.rejects(runLiveEval(['company', SAVE], { env: { ANTHROPIC_API_KEY: 'k'.repeat(40), JUSTUP_CLAUDE_CODE_PATH: '/nonexistent/claude' } }), /Claude Code executable is not configured/u);
  await assert.rejects(runLiveEval(['intent', '--provider=gemini', SAVE], { env: {} }), /GEMINI_API_KEY/u);
  await assert.rejects(runLiveEval(['company', '--provider', 'gemini', SAVE], { env: {} }), /GEMINI_API_KEY/u);
  const company = await runLiveEval(['company', '--dry-run'], { env: { CI: 'true' } });
  assert.equal(company.model, 'fake-model'); assert.equal(company.toolVersion, 'fake-harness'); assert.equal(company.cases.length, 42);
  await assert.rejects(runLiveEval(['intent'], { env: {} }), /need --save-to/u);
  await assert.rejects(runLiveEval(['intent', SAVE], { env: {} }), /ANTHROPIC_API_KEY/u);
  const dry = await runLiveEval(['intent', '--dry-run'], { env: { CI: 'true' } });
  assert.equal(dry.dryRun, true); assert.equal(dry.model, 'fake-model'); assert.equal(dry.cases.length, 32);

  // Live --provider=gemini path runs against injected fetch and records spend in the gemini ledger.
  const outDir = mkdtempSync(join(tmpdir(), 'justup-gemini-eval-'));
  t.after(() => rmSync(outDir, { recursive: true, force: true }));
  const geminiIntent = await runLiveEval(['intent', '--provider=gemini', `--save-to=${outDir}`], {
    env: { GEMINI_API_KEY: 'AIzaTestKey-0123456789abcdef' },
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      const input = JSON.parse(body.contents[0].parts[0].text);
      return Response.json({
        candidates: [{ content: { role: 'model', parts: [{ text: JSON.stringify(expectedInterpretation(input)) }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 400, candidatesTokenCount: 100 },
        modelVersion: 'gemini-2.5-flash-lite',
      });
    },
  });
  assert.equal(geminiIntent.status, 'pass');
  assert.equal(geminiIntent.model, 'gemini-2.5-flash-lite');
  assert.ok(geminiIntent.costNanodollars > 0);
  assert.equal(geminiIntent.ledger.recordedNanodollars, geminiIntent.costNanodollars);
});

test('a live company run names the commit and refuses a checkout with uncommitted changes', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'justup-checkout-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { stdio: 'ignore' });
  git('init', '-q'); writeFileSync(join(root, 'a.txt'), 'a'); git('add', '.'); git('commit', '-qm', 'a');
  assert.match(committedCheckout(root), /^[0-9a-f]{40}$/u);
  writeFileSync(join(root, 'b.txt'), 'b');
  assert.throws(() => committedCheckout(root), /every change committed/u);
});
