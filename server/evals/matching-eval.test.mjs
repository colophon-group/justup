// The matching evaluation on the fake JEV client, its case loader, and the
// recorded pass. Server CI lane; no provider call and no key.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { CLASSIFIER_VERSION, JEV_INPUT_NANODOLLARS_PER_TOKEN, JEV_PROVIDER, planJevBatch } from '../jev.mjs';
import { createFakeJevClient } from '../jev-fake.mjs';
import { JEV_QUALIFICATION } from '../jev-qualification.mjs';
import { createSpendLedger } from '../spend-ledger.mjs';
import { ceilingLimits, MATCHING_CEILING_USD, runLiveEval } from './live-eval-cli.mjs';
import { evaluateMatching, LANGUAGES, matchingBatches, passRecord, qualificationProblems, readMatchingCases, validateMatchingCases } from './matching-eval.mjs';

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
async function evaluate(t, decide = (posting) => posting.expected, { ceiling = 300_000_000, ...options } = {}) {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  const ledger = createSpendLedger({ db, limits: { [JEV_PROVIDER]: ceilingLimits(ceiling) } }), seen = new Map();
  const client = createFakeJevClient({ ledger, decide: ({ descriptionText }) => {
    const posting = postings.find((entry) => entry.id === /^<(.+?)>/u.exec(descriptionText)[1]), round = seen.get(posting.id) ?? 0;
    seen.set(posting.id, round + 1); return decide(posting, round);
  } });
  return { db, result: await evaluateMatching({ client, db, suite, ...options }) };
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
  await assert.rejects(runLiveEval(['matching', '--development'], { env: {} }), /TYPESAFE_API_KEY/u);
});

test('a recorded pass covers one classifier version and one case set, and its counts meet the mark', async (t) => {
  const { result } = await evaluate(t);
  assert.throws(() => passRecord(result, '2026-12-22T00:00:00.000Z'), /live pass/u, 'the fake client records nothing');
  const live = { ...result, classifierVersion: CLASSIFIER_VERSION }, record = passRecord(live, '2026-12-22T00:00:00.000Z'), { casesSha256 } = suite;
  assert.throws(() => passRecord({ ...live, status: 'fail' }, '2026-12-22T00:00:00.000Z'), /live pass/u);
  assert.deepEqual(qualificationProblems(record, { casesSha256 }), []);
  assert.deepEqual(qualificationProblems(record, { casesSha256, classifierVersion: 'next' }), ['the prompt, model or thresholds changed']);
  assert.deepEqual(qualificationProblems(record, { casesSha256: 'd'.repeat(64) }), ['the held-out cases changed']);
  const edited = structuredClone(record); edited.pass.rounds[2].fr.rejected.accepted = 1;
  assert.deepEqual(qualificationProblems(edited, { casesSha256 }), ['round 3: contradictions accepted 1']);
});

// The guard on main: red when the prompt, the model, a threshold or a held-out case changes without a new run.
test('server/jev-qualification.json holds a pass of this version on these cases',
  { skip: JEV_QUALIFICATION.pass === null && 'NOT QUALIFIED: no pass is recorded, so the live AI filter refuses to start' }, () => {
    assert.deepEqual(qualificationProblems(JEV_QUALIFICATION, { casesSha256: readMatchingCases().casesSha256 }), [],
      'Run `node server/evals/live-eval-cli.mjs matching --record` and commit the new record.');
  });
test('the held-out cases in the repository are valid, share no posting with the development cases, and fit one run', () => {
  const held = readMatchingCases(), texts = new Set(held.conditions.flatMap((entry) => entry.postings.map((row) => row.descriptionText)));
  assert.equal(held.conditions.length, 20); assert.equal(texts.size, 200, 'every posting has its own text');
  assert.ok(readMatchingCases('development').conditions.every((entry) => entry.postings.every((row) => !texts.has(row.descriptionText))));
  // The planner's upper bound for three rounds stays below the ceiling, whatever the provider counts.
  const reserved = matchingBatches(held.conditions).reduce((n, { condition, jobs }) => n + planJevBatch(condition, jobs).reservation.inputTokens, 0);
  assert.ok(reserved * JEV_INPUT_NANODOLLARS_PER_TOKEN * 3 < MATCHING_CEILING_USD * 1_000_000_000);
});
