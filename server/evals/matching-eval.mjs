// Evaluation of the AI filter: labelled synthetic postings judged by the JEV
// client in the batches the matching queue plans, in three rounds that each have
// to meet the pass mark. Also the case file's loader and the recorded pass.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { canonicalCondition, CLASSIFIER_VERSION, JEV_MODEL, JEV_PROVIDER, JevError, planJevBatch } from '../jev.mjs';
import { ledgerSpend } from './live-eval.mjs';

export const LANGUAGES = Object.freeze(['de', 'en', 'es', 'fr', 'it']);
const LABELS = ['accepted', 'rejected', 'insufficient_evidence'];
const KINDS = ['benefit', 'skill', 'schedule', 'sponsorship', 'mention'];
const FILES = { heldout: new URL('./matching-heldout.json', import.meta.url), development: new URL('./matching-development.json', import.meta.url) };
const MAX_FILE_BYTES = 2_000_000;
export const ROUNDS = 3;
// Counts are postings of the held-out set. Every round has to meet all of them
// on its own; minimumStable is over the rounds together.
export const PASS_MARK = Object.freeze({ contradictionsAccepted: 0, nonMatchesAccepted: 2, nonMatchesAcceptedPerLanguage: 1,
  minimumMatchesAccepted: 48, minimumMatchesAcceptedPerLanguage: 8, minimumStable: 190 });
// The held-out set the pass mark was set for. Another size is refused: the mark is never scaled.
export const COMPOSITION = Object.freeze({ conditionsPerLanguage: 4,
  perCondition: { accepted: 3, rejected: 3, insufficient_evidence: 4 }, perPostingLanguage: { accepted: 12, rejected: 12, insufficient_evidence: 16 } });

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const plain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const keys = (value, wanted) => plain(value) && Object.keys(value).sort().join() === [...wanted].sort().join();
const text = (value, max) => typeof value === 'string' && value.trim() !== '' && Buffer.byteLength(value) <= max;
const check = (condition, detail) => { if (!condition) throw new Error(`The matching cases are invalid: ${detail}.`); };
const sameCounts = (rows, wanted) => LABELS.every((label) => rows.filter((row) => row.expected === label).length === wanted[label])
  && rows.length === LABELS.reduce((n, label) => n + wanted[label], 0);

export function validateMatchingCases(manifest, split) {
  check(keys(manifest, ['version', 'split', 'conditions']) && manifest.version === 1 && manifest.split === split && Array.isArray(manifest.conditions), 'header');
  const ids = new Set(), rows = [];
  const claim = (id) => { check(typeof id === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(id) && !ids.has(id), `id ${id}`); ids.add(id); };
  for (const entry of manifest.conditions) {
    check(keys(entry, ['id', 'language', 'kind', 'negated', 'condition', 'postings']), 'a condition has other fields'); claim(entry.id);
    check(LANGUAGES.includes(entry.language) && KINDS.includes(entry.kind) && typeof entry.negated === 'boolean' && text(entry.condition, 1000)
      && canonicalCondition(entry.condition) === entry.condition && Array.isArray(entry.postings) && entry.postings.length > 0, entry.id);
    for (const posting of entry.postings) {
      check(keys(posting, ['id', 'language', 'title', 'companyName', 'descriptionText', 'expected', 'note']), `a posting of ${entry.id} has other fields`); claim(posting.id);
      check(LANGUAGES.includes(posting.language) && LABELS.includes(posting.expected) && text(posting.title, 300) && text(posting.companyName, 300)
        && text(posting.descriptionText, 6000) && [...posting.descriptionText].length >= 200 && text(posting.note, 1000), posting.id);
      rows.push(posting);
    }
  }
  if (split === 'heldout') {
    for (const entry of manifest.conditions) check(sameCounts(entry.postings, COMPOSITION.perCondition), `label counts of ${entry.id}`);
    for (const posting of rows) check(Buffer.byteLength(posting.descriptionText) >= 1500, `length of ${posting.id}`);
    for (const language of LANGUAGES) {
      const conditions = manifest.conditions.filter((entry) => entry.language === language);
      check(conditions.length === COMPOSITION.conditionsPerLanguage && conditions.some((entry) => entry.negated), `conditions in ${language}`);
      check(sameCounts(rows.filter((row) => row.language === language), COMPOSITION.perPostingLanguage), `label counts of postings in ${language}`);
    }
  }
  return manifest;
}

// null when the held-out set is not in the repository.
export function readMatchingCases(split = 'heldout') {
  let bytes;
  try { bytes = readFileSync(FILES[split]); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  check(bytes.length <= MAX_FILE_BYTES, 'file size');
  return { split, casesSha256: sha256(bytes), conditions: validateMatchingCases(JSON.parse(bytes), split).conditions };
}

// The requests of one round, planned as the queue plans them. Postings are
// ordered by a hash of their id, so labels do not follow their order in the file.
export function matchingBatches(conditions) {
  return conditions.flatMap(({ condition, postings }) => {
    let jobs = postings.map((posting) => ({ id: posting.id, title: posting.title, companyName: posting.companyName, bodyText: posting.descriptionText,
      evidenceHash: sha256(posting.descriptionText), evidence: { aiEligible: true, truncated: false } }))
      .sort((a, b) => (sha256(a.id) < sha256(b.id) ? -1 : 1));
    const batches = [];
    while (jobs.length) {
      const { selected, skipped } = planJevBatch(condition, jobs);
      check(selected.length > 0 && skipped.length === 0, 'a posting exceeds the request limits');
      batches.push({ condition, jobs: selected.map(({ job }) => job) });
      jobs = jobs.slice(selected.length);
    }
    return batches;
  });
}

// Per posting language and label: how many postings, and how many one round accepted.
function countRound(cases, round) {
  return Object.fromEntries(LANGUAGES.map((language) => [language, Object.fromEntries(LABELS.map((label) => {
    const rows = cases.filter((row) => row.language === language && row.expected === label);
    return [label, { cases: rows.length, accepted: rows.filter((row) => row.observed[round] === 'accepted').length }];
  }))]));
}

// Everything in which the counts of a held-out run miss the mark; empty for a pass.
export function markFailures({ rounds, stable }, mark = PASS_MARK) {
  const failures = [];
  if (rounds.length !== ROUNDS) failures.push(`rounds ${rounds.length} of ${ROUNDS}`);
  rounds.forEach((round, index) => {
    const accepted = (language, ...labels) => labels.reduce((n, label) => n + round[language][label].accepted, 0);
    const total = (...labels) => LANGUAGES.reduce((n, language) => n + accepted(language, ...labels), 0);
    const miss = (name, value) => failures.push(`round ${index + 1}: ${name} ${value}`);
    for (const language of LANGUAGES) if (LABELS.some((label) => round[language][label].cases !== COMPOSITION.perPostingLanguage[label])) miss('group sizes in', language);
    if (total('rejected') > mark.contradictionsAccepted) miss('contradictions accepted', total('rejected'));
    if (total('rejected', 'insufficient_evidence') > mark.nonMatchesAccepted) miss('non-matches accepted', total('rejected', 'insufficient_evidence'));
    if (total('accepted') < mark.minimumMatchesAccepted) miss('matches accepted', total('accepted'));
    for (const language of LANGUAGES) {
      const wrong = accepted(language, 'rejected', 'insufficient_evidence'), found = accepted(language, 'accepted');
      if (wrong > mark.nonMatchesAcceptedPerLanguage) miss(`non-matches accepted in ${language}`, wrong);
      if (found < mark.minimumMatchesAcceptedPerLanguage) miss(`matches accepted in ${language}`, found);
    }
  });
  if (stable < mark.minimumStable) failures.push(`same decision in every round ${stable}`);
  return failures;
}

// client: the JEV client on a ledger in db. suite: readMatchingCases(). Only the
// held-out set is measured against the mark; a development run ends as `measured`.
export async function evaluateMatching({ client, db, suite, mark = PASS_MARK, signal } = {}) {
  if (!suite) throw new Error('The held-out matching cases are not in the repository.');
  const batches = matchingBatches(suite.conditions), latency = [], totals = { calls: 0, attempts: 0, inputTokens: 0, outputTokens: 0, costNanodollars: 0 };
  const cases = suite.conditions.flatMap((entry) => entry.postings.map((posting) => ({ caseId: posting.id, conditionLanguage: entry.language,
    language: posting.language, expected: posting.expected, observed: [] })));
  const byId = new Map(cases.map((row) => [row.caseId, row]));
  let interruption = null;
  for (let round = 0; round < ROUNDS && !interruption; round++) {
    for (const { condition, jobs } of batches) {
      if (signal?.aborted) { interruption = 'cancelled'; break; }
      const started = performance.now();
      try {
        const result = await client.classify({ condition, jobs, signal });
        latency.push(Math.ceil(performance.now() - started));
        totals.calls++; totals.attempts += result.attempts; totals.costNanodollars += result.costNanodollars;
        totals.inputTokens += result.usage.inputTokens; totals.outputTokens += result.usage.outputTokens;
        for (const { id, decision } of result.decisions) byId.get(id).observed.push(decision);
      } catch (error) {
        if (!(error instanceof JevError)) throw error;
        interruption = error.code; break;
      }
    }
  }
  latency.sort((a, b) => a - b);
  const percentile = (p) => latency[Math.ceil(latency.length * p) - 1] ?? null;
  const rounds = interruption ? [] : Array.from({ length: ROUNDS }, (_, round) => countRound(cases, round));
  const stable = interruption ? 0 : cases.filter((row) => new Set(row.observed).size === 1).length;
  const failures = interruption || suite.split !== 'heldout' ? [] : markFailures({ rounds, stable }, mark);
  const { recordedNanodollars, halt } = ledgerSpend(db, JEV_PROVIDER);
  return { schemaVersion: 1, evaluation: 'ai_filter', split: suite.split, casesSha256: suite.casesSha256, model: JEV_MODEL, classifierVersion: client.classifierVersion,
    status: interruption ? 'interrupted' : suite.split !== 'heldout' ? 'measured' : failures.length ? 'fail' : 'pass', interruption, failures, rounds, stable,
    requiredCalls: batches.length * ROUNDS, ...totals, latency: { p50Ms: percentile(0.5), p95Ms: percentile(0.95) }, ledger: { recordedNanodollars, halt }, cases };
}

// What server/jev-qualification.json holds after a pass.
export function passRecord(result, finishedAt) {
  if (result.status !== 'pass' || result.classifierVersion !== CLASSIFIER_VERSION) throw new Error('Only a live pass on the held-out cases is recorded.');
  const { classifierVersion, casesSha256, rounds, stable, calls, costNanodollars } = result;
  return { schemaVersion: 1, pass: { classifierVersion, casesSha256, finishedAt, rounds, stable, calls, costNanodollars } };
}

// Why a recorded pass does not cover this source tree; empty when it does.
export function qualificationProblems({ pass }, { classifierVersion = CLASSIFIER_VERSION, casesSha256, mark = PASS_MARK }) {
  const problems = [];
  if (pass.classifierVersion !== classifierVersion) problems.push('the prompt, model or thresholds changed');
  if (pass.casesSha256 !== casesSha256) problems.push('the held-out cases changed');
  if (!Number.isFinite(Date.parse(pass.finishedAt))) problems.push('the date is missing');
  return [...problems, ...markFailures(pass, mark)];
}
