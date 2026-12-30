// The matching evaluation on the fake JEV client, its case loader, and the
// recorded pass. Server CI lane; no provider call and no key.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { CLASSIFIER_VERSION, JEV_INPUT_NANODOLLARS_PER_TOKEN, JEV_MAX_CANDIDATES, JEV_PROVIDER, planJevBatch } from '../jev.mjs';
import { createFakeJevClient, fakeJevFetch } from '../jev-fake.mjs';
import { assertJevQualified, JEV_QUALIFICATION, LANGUAGES, qualificationProblems, REQUIRED_CALLS, ROUNDS } from '../jev-qualification.mjs';
import { createSpendLedger } from '../spend-ledger.mjs';
import { applySchema } from '../schema.mjs';
import { ceilingLimits, committedSource, MATCHING_CEILING_USD, MEASURED_FILES, parseArguments, runLiveEval } from './live-eval-cli.mjs';
import { evaluateMatching, matchingBatches, passRecord, readMatchingCases, validateMatchingCases } from './matching-eval.mjs';

const LABELS = ['accepted', 'accepted', 'accepted', 'rejected', 'rejected', 'rejected', 'insufficient_evidence', 'insufficient_evidence', 'insufficient_evidence', 'insufficient_evidence'];
// A synthetic held-out set of the required composition. The description names its own posting.
function heldout() {
  const conditions = LANGUAGES.flatMap((language, l) => [1, 2, 3, 4].map((n) => ({ id: `${language}-${n}`, language, kind: 'benefit', negated: n === 4, condition: `Condition ${language} ${n}.`,
    postings: LABELS.map((expected, i) => ({ id: `${language}-${n}-${i}`, language: LANGUAGES[(l + n + i) % LANGUAGES.length], title: 'Synthetic position', companyName: 'Synthetic employer', descriptionText: `<${language}-${n}-${i}> ${'Synthetic text. '.repeat(120)}`, expected, note: 'Synthetic.' })) })));
  return { version: 1, split: 'heldout', conditions };
}
const manifest = validateMatchingCases(heldout(), 'heldout'), suite = { split: 'heldout', casesSha256: 'c'.repeat(64), conditions: manifest.conditions };
const postings = suite.conditions.flatMap((entry) => entry.postings);

// decide(posting, round) answers for the model.
async function evaluate(t, decide = (posting) => posting.expected, { ceiling = 300_000_000, cases = suite, ...options } = {}) {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close()); applySchema(db);
  const ledger = createSpendLedger({ db, limits: { [JEV_PROVIDER]: ceilingLimits(ceiling) }, openedAt: () => null }), seen = new Map();
  const byText = new Map(cases.conditions.flatMap((entry) => entry.postings.map((row) => [row.descriptionText, row])));
  const client = createFakeJevClient({ ledger, decide: ({ descriptionText }) => {
    const posting = byText.get(descriptionText), round = seen.get(posting.id) ?? 0;
    seen.set(posting.id, round + 1); return decide(posting, round);
  } });
  return { db, result: await evaluateMatching({ client, db, suite: cases, ...options }) };
}
const only = (expected, language, count) => postings.filter((row) => row.expected === expected && (!language || row.language === language)).slice(0, count).map((row) => row.id);

test('a correct filter passes: every posting judged in three rounds through the queue\'s batches and the ledger', async (t) => {
  const { result } = await evaluate(t);
  assert.equal(result.status, 'pass', result.failures.join('; ')); assert.equal(result.cases.length, 200); assert.equal(result.stable, 200);
  assert.ok(result.cases.every((row) => row.observed.length === 3)); assert.equal(result.calls, result.requiredCalls);
  assert.equal(result.calls, matchingBatches(suite.conditions).length * 3); assert.ok(matchingBatches(suite.conditions).length < 200, 'postings share requests');
  assert.ok(result.costNanodollars > 0); assert.equal(result.ledger.recordedNanodollars, result.costNanodollars);
  assert.deepEqual(result.rounds[0].de, { accepted: { cases: 12, accepted: 12 }, rejected: { cases: 12, accepted: 0 }, insufficient_evidence: { cases: 16, accepted: 0 } });
  assert.ok(!JSON.stringify(result).includes('Synthetic text'), 'the report holds no posting text');
});

test('each round has to meet every mark on its own', async (t) => {
  const flip = (ids, decision, rounds = [0, 1, 2]) => (posting, round) => ids.includes(posting.id) && rounds.includes(round) ? decision : posting.expected;
  const failures = async (...args) => (await evaluate(t, flip(...args))).result.failures;
  assert.deepEqual(await failures(only('rejected', 'de', 1), 'accepted', [1]), ['round 2: contradictions accepted 1']);
  const unclear = (...languages) => languages.flatMap((language) => only('insufficient_evidence', language, 1));
  assert.deepEqual(await failures(unclear('de', 'fr'), 'accepted'), []);
  assert.deepEqual(await failures(unclear('de', 'fr', 'it'), 'accepted', [2]), ['round 3: non-matches accepted 3']);
  assert.deepEqual(await failures(only('insufficient_evidence', 'es', 2), 'accepted', [0]), ['round 1: non-matches accepted in es 2']);
  assert.deepEqual(await failures(only('accepted', 'en', 4), 'insufficient_evidence'), []);
  assert.deepEqual(await failures(only('accepted', 'en', 5), 'insufficient_evidence', [0]), ['round 1: matches accepted in en 7']);
  const spread = LANGUAGES.flatMap((language) => only('accepted', language, 3));
  assert.deepEqual(await failures(spread.slice(0, 12), 'insufficient_evidence'), []);
  assert.deepEqual(await failures(spread.slice(0, 13), 'insufficient_evidence'), [1, 2, 3].map((round) => `round ${round}: matches accepted 47`));
  const noisy = postings.filter((row) => row.expected === 'rejected').map((row) => row.id);
  assert.deepEqual(await failures(noisy.slice(0, 10), 'insufficient_evidence', [1]), []);
  assert.deepEqual(await failures(noisy.slice(0, 11), 'insufficient_evidence', [1]), ['same decision in every round 189']);
  assert.equal((await evaluate(t, () => 'insufficient_evidence')).result.status, 'fail', 'a filter that accepts nothing fails');
});

test('a failed run names its cases; an interrupted one stops below the ceiling and passes nothing', async (t) => {
  const [wrong] = only('rejected', 'it', 1);
  const { result: failed } = await evaluate(t, (posting) => posting.id === wrong ? 'accepted' : posting.expected);
  assert.equal(failed.status, 'fail'); assert.deepEqual(failed.cases.find((row) => row.caseId === wrong).observed, ['accepted', 'accepted', 'accepted']);
  const { db, result: capped } = await evaluate(t, undefined, { ceiling: 5_000_000 });
  assert.equal(capped.status, 'interrupted'); assert.equal(capped.interruption, 'budget_exhausted'); assert.ok(capped.calls > 0 && capped.calls < capped.requiredCalls);
  assert.ok(db.prepare("SELECT sum(settled_nano+reserved_nano) AS n FROM justup_model_spend WHERE scope='app'").get().n <= 5_000_000);
  assert.equal((await evaluate(t, undefined, { signal: AbortSignal.abort() })).result.interruption, 'cancelled');
});

test('a held-out set of another composition is refused, never measured on scaled marks', () => {
  for (const [change, problem] of [
    [(m) => m.conditions[0].postings.pop(), /label counts of de-1/], [(m) => m.conditions.pop(), /label counts of postings/],
    [(m) => { m.conditions[0].postings[0].expected = 'rejected'; }, /label counts/], [(m) => { m.conditions[0].postings[0].language = m.conditions[0].postings[1].language; }, /label counts of postings/],
    [(m) => { for (const entry of m.conditions) entry.negated = false; }, /conditions in de/], [(m) => { m.conditions[0].postings[0].descriptionText = 'Short text. '.repeat(30); }, /length of/],
    [(m) => { m.conditions[0].postings[0].id = m.conditions[0].postings[1].id; }, /id de-1-1/], [(m) => { m.conditions[0].postings[0].label = 'x'; }, /other fields/],
    [(m) => { m.split = 'development'; }, /header/],
  ]) { const broken = heldout(); change(broken); assert.throws(() => validateMatchingCases(broken, 'heldout'), problem); }
});

test('the development cases are measured without a verdict, and a dry run reads no key', async () => {
  const development = readMatchingCases('development');
  assert.deepEqual([...new Set(development.conditions.flatMap((entry) => entry.postings.map((row) => row.expected)))].sort(), ['accepted', 'insufficient_evidence', 'rejected']);
  const env = new Proxy({ CI: 'true' }, { get(target, key) { assert.notEqual(key, 'TYPESAFE_API_KEY'); return target[key]; } });
  const dry = await runLiveEval(['matching', '--development', '--dry-run'], { env });
  assert.equal(dry.status, 'measured'); assert.equal(dry.ceilingNanodollars, 300_000_000); assert.equal(dry.cases.length, 12);
  await assert.rejects(runLiveEval(['matching', '--development'], { env }), /never run in CI/u);
  await assert.rejects(runLiveEval(['matching', '--development', '--save-to=/nonexistent/evals'], { env: {} }), /TYPESAFE_API_KEY/u);
});

test('a live run is saved from its start, and only a pass of committed sources is recorded', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'justup-evals-')); t.after(() => rmSync(directory, { recursive: true, force: true }));
  const env = { TYPESAFE_API_KEY: 'synthetic-test-key' }, qualificationFile = join(directory, 'qualification.json'), saveTo = `--save-to=${join(directory, 'runs')}`;
  const saved = () => { try { return readdirSync(join(directory, 'runs')).sort().map((name) => JSON.parse(readFileSync(join(directory, 'runs', name), 'utf8'))); } catch { return []; } };
  const commit = 'a'.repeat(40), labels = new Map(readMatchingCases().conditions.flatMap((entry) => entry.postings.map((row) => [row.descriptionText, row.expected])));
  const correct = fakeJevFetch({ decide: ({ descriptionText }) => labels.get(descriptionText) });
  const run = (flags, options) => runLiveEval(['matching', ...flags], { env, qualificationFile, source: () => commit, ...options });
  await assert.rejects(run(['--record']), /need --save-to/u);
  await assert.rejects(run(['--record', saveTo], { fetch: assert.fail, source: () => { throw new Error('not committed'); } }), /not committed/u);
  const repository = fileURLToPath(new URL('../../', import.meta.url)), link = join(directory, 'link'); symlinkSync(repository, link);
  for (const inside of [repository, join(repository, 'server/evals/runs'), join(repository, '..runs'), join(link, 'new/runs')]) {
    await assert.rejects(run([`--save-to=${inside}`], { fetch: assert.fail }), /saved outside this checkout/u, inside);
  }
  assert.doesNotThrow(() => parseArguments(['matching', `--save-to=${repository.replace(/\/$/u, '')}-runs`]));
  assert.deepEqual(saved(), [], 'a refused run made no request');
  // The file is there before the first request.
  await run(['--development', saveTo], { fetch: async (...args) => { assert.equal(saved()[0].status, 'started'); return fakeJevFetch()(...args); } });
  assert.equal(saved()[0].status, 'measured');
  const failed = await run(['--record', saveTo], { fetch: fakeJevFetch({ decide: () => 'accepted' }) });
  assert.equal(failed.status, 'fail'); assert.equal(saved().length, 2); assert.equal(saved()[1].cases.length, 200); assert.equal(existsSync(qualificationFile), false);
  const passed = await run(['--record', saveTo], { fetch: correct });
  assert.equal(passed.status, 'pass'); assert.deepEqual(saved()[2], passed); assert.ok(!JSON.stringify(saved()).includes(env.TYPESAFE_API_KEY));
  const record = JSON.parse(readFileSync(qualificationFile, 'utf8')); assert.equal(record.pass.commit, commit);
  assert.deepEqual(qualificationProblems(record, { casesSha256: readMatchingCases().casesSha256 }), []); assert.doesNotThrow(() => assertJevQualified(record));
  assert.deepEqual(qualificationProblems(record, { casesSha256: 'd'.repeat(64) }), ['the held-out cases changed']);
  assert.throws(() => passRecord({ ...passed, classifierVersion: 'fake' }, passed), /complete live pass/u);
});

test('the commit of a record holds the measured files', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'justup-evals-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.org', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const files = ['filter.mjs', 'cases.json']; git('init', '-q');
  writeFileSync(join(root, 'filter.mjs'), 'one'); git('add', '.'); git('commit', '-qm', 'one');
  assert.throws(() => committedSource(root, files), /are committed/u, 'a file is missing');
  writeFileSync(join(root, 'cases.json'), '[]'); assert.throws(() => committedSource(root, files), /are committed/u);
  git('add', '.'); assert.throws(() => committedSource(root, files), /are committed/u); git('commit', '-qm', 'two');
  assert.equal(committedSource(root, files), git('rev-parse', 'HEAD'));
  writeFileSync(join(root, 'filter.mjs'), 'two'); assert.throws(() => committedSource(root, files), /are committed/u);
  for (const file of MEASURED_FILES) assert.ok(existsSync(new URL(`../../${file}`, import.meta.url)), file);
});

test('an edited, incomplete or short record qualifies nothing, at startup and in CI', async (t) => {
  const { result } = await evaluate(t, undefined, { cases: readMatchingCases() });
  const record = passRecord({ ...result, classifierVersion: CLASSIFIER_VERSION }, { finishedAt: '2026-12-22T00:00:00.000Z', commit: 'a'.repeat(40) });
  assert.deepEqual(qualificationProblems(record), []);
  for (const [change, problem] of [
    ...Object.keys(record.pass).map((key) => [(r) => { delete r.pass[key]; }, 'malformed fields']),
    [(r) => { r.pass.extra = 1; }, 'malformed fields'], [(r) => { r.schemaVersion = '1'; }, 'malformed schemaVersion'], [(r) => { r.pass = {}; }, 'malformed fields'],
    [(r) => { r.pass.calls = 119; }, 'malformed calls'], [(r) => { r.pass.calls = '120'; }, 'malformed calls'],
    [(r) => { r.pass.stable = '200'; }, 'malformed stable'], [(r) => { r.pass.stable = 201; }, 'malformed stable'], [(r) => { r.pass.stable = 189; }, 'same decision in every round 189'],
    [(r) => { r.pass.costNanodollars = 0; }, 'malformed costNanodollars'], [(r) => { r.pass.commit = 'main'; }, 'malformed commit'], [(r) => { r.pass.finishedAt = 'yesterday'; }, 'malformed finishedAt'],
    [(r) => { r.pass.rounds.pop(); }, 'malformed rounds'], [(r) => { delete r.pass.rounds[1].it; }, 'malformed rounds'], [(r) => { delete r.pass.rounds[1].it.rejected; }, 'malformed rounds'],
    [(r) => { delete r.pass.rounds[1].it.rejected.accepted; }, 'malformed rounds'], [(r) => { r.pass.rounds[0].de.accepted.accepted = null; }, 'malformed rounds'],
    [(r) => { r.pass.rounds[0].de.accepted.accepted = 13; }, 'malformed rounds'], [(r) => { r.pass.rounds[0].de.rejected.accepted = -1; }, 'malformed rounds'],
    [(r) => { r.pass.rounds[0].de.accepted.accepted = 11.5; }, 'malformed rounds'], [(r) => { r.pass.rounds[0].de.accepted.cases = 11; }, 'malformed rounds'],
    [(r) => { r.pass.rounds[2].fr.rejected.accepted = 1; }, 'round 3: contradictions accepted 1'], [(r) => { r.pass.classifierVersion = 'older'; }, 'the prompt, model or thresholds changed'],
  ]) {
    const edited = structuredClone(record); change(edited);
    assert.deepEqual(qualificationProblems(edited), [problem], change.toString());
    assert.throws(() => assertJevQualified(edited), { code: 'jev_not_qualified', message: /invalid or for another version/u });
  }
  for (const empty of [null, {}, []]) assert.throws(() => assertJevQualified(empty), { code: 'jev_not_qualified' });
  assert.deepEqual(qualificationProblems(undefined), ['malformed schemaVersion']);
  assert.throws(() => assertJevQualified({ schemaVersion: 1, pass: null }), { code: 'jev_not_qualified', message: /no recorded evaluation pass/u });
});

// The guard on main: red when the prompt, the model, a threshold or a held-out case changes without a new run.
test('server/jev-qualification.json holds a pass of this version on these cases',
  { skip: JEV_QUALIFICATION.pass === null && 'NOT QUALIFIED: no pass is recorded, so the live AI filter refuses to start' }, () => {
    assert.deepEqual(qualificationProblems(JEV_QUALIFICATION, { casesSha256: readMatchingCases().casesSha256 }), [],
      'Run the matching evaluation again with --record and commit the new record.');
  });
test('the held-out cases in the repository are valid, share no posting with the development cases, and fit one run', () => {
  const held = readMatchingCases(), texts = new Set(held.conditions.flatMap((entry) => entry.postings.map((row) => row.descriptionText)));
  assert.equal(held.conditions.length, 20); assert.equal(texts.size, 200, 'every posting has its own text');
  assert.ok(readMatchingCases('development').conditions.every((entry) => entry.postings.every((row) => !texts.has(row.descriptionText))));
  assert.equal(matchingBatches(held.conditions).length * ROUNDS, REQUIRED_CALLS, 'REQUIRED_CALLS is the planner\'s count');
  assert.equal(Math.max(...matchingBatches(held.conditions).map(({ jobs }) => jobs.length)), JEV_MAX_CANDIDATES, 'a live request is never larger than a measured one');
  // The planner's upper bound for three rounds stays below the ceiling, whatever the provider counts.
  const reserved = matchingBatches(held.conditions).reduce((n, { condition, jobs }) => n + planJevBatch(condition, jobs).reservation.inputTokens, 0);
  assert.ok(reserved * JEV_INPUT_NANODOLLARS_PER_TOKEN * 3 < MATCHING_CEILING_USD * 1_000_000_000);
});
