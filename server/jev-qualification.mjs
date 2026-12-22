// The recorded pass of the matching evaluation, which the live AI filter needs to
// start, and the pass mark. Startup and CI check a record with the same function.
// `live-eval-cli.mjs matching --record` writes the file; nobody edits it.
import { readFileSync } from 'node:fs';
import { CLASSIFIER_VERSION } from './jev.mjs';

export const JEV_QUALIFICATION = JSON.parse(readFileSync(new URL('./jev-qualification.json', import.meta.url), 'utf8'));
export const LANGUAGES = Object.freeze(['de', 'en', 'es', 'fr', 'it']);
export const LABELS = Object.freeze(['accepted', 'rejected', 'insufficient_evidence']);
export const ROUNDS = 3;
// Requests of three rounds over the held-out cases, as the client plans them.
export const REQUIRED_CALLS = 120;
// Counts are postings of the held-out set. Every round has to meet all of them
// on its own; minimumStable is over the rounds together.
export const PASS_MARK = Object.freeze({ contradictionsAccepted: 0, nonMatchesAccepted: 2, nonMatchesAcceptedPerLanguage: 1,
  minimumMatchesAccepted: 48, minimumMatchesAcceptedPerLanguage: 8, minimumStable: 190 });
// The held-out set the pass mark was set for. Another size is refused: the mark is never scaled.
export const COMPOSITION = Object.freeze({ postings: 200, conditionsPerLanguage: 4,
  perCondition: { accepted: 3, rejected: 3, insufficient_evidence: 4 }, perPostingLanguage: { accepted: 12, rejected: 12, insufficient_evidence: 16 } });

export const exactKeys = (value, wanted) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join() === [...wanted].sort().join();
const whole = (value, minimum, maximum) => Number.isSafeInteger(value) && value >= minimum && value <= maximum;

// Everything in which the counts of a held-out run miss the mark; empty for a pass.
// rounds: per round, posting language and label, how many postings and how many accepted.
export function markFailures({ rounds, stable }) {
  const failures = [];
  rounds.forEach((round, index) => {
    const accepted = (language, ...labels) => labels.reduce((n, label) => n + round[language][label].accepted, 0);
    const total = (...labels) => LANGUAGES.reduce((n, language) => n + accepted(language, ...labels), 0);
    const miss = (name, value) => failures.push(`round ${index + 1}: ${name} ${value}`);
    if (total('rejected') > PASS_MARK.contradictionsAccepted) miss('contradictions accepted', total('rejected'));
    if (total('rejected', 'insufficient_evidence') > PASS_MARK.nonMatchesAccepted) miss('non-matches accepted', total('rejected', 'insufficient_evidence'));
    if (total('accepted') < PASS_MARK.minimumMatchesAccepted) miss('matches accepted', total('accepted'));
    for (const language of LANGUAGES) {
      const wrong = accepted(language, 'rejected', 'insufficient_evidence'), found = accepted(language, 'accepted');
      if (wrong > PASS_MARK.nonMatchesAcceptedPerLanguage) miss(`non-matches accepted in ${language}`, wrong);
      if (found < PASS_MARK.minimumMatchesAcceptedPerLanguage) miss(`matches accepted in ${language}`, found);
    }
  });
  if (stable < PASS_MARK.minimumStable) failures.push(`same decision in every round ${stable}`);
  return failures;
}

function malformedField(record) {
  if (!exactKeys(record, ['schemaVersion', 'pass']) || record.schemaVersion !== 1) return 'schemaVersion';
  const { pass } = record;
  if (!exactKeys(pass, ['classifierVersion', 'casesSha256', 'commit', 'finishedAt', 'rounds', 'stable', 'calls', 'costNanodollars'])) return 'fields';
  if (typeof pass.classifierVersion !== 'string') return 'classifierVersion';
  if (typeof pass.casesSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(pass.casesSha256)) return 'casesSha256';
  if (typeof pass.commit !== 'string' || !/^[a-f0-9]{40}$/u.test(pass.commit)) return 'commit';
  if (typeof pass.finishedAt !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(pass.finishedAt) || !Number.isFinite(Date.parse(pass.finishedAt))) return 'finishedAt';
  if (!whole(pass.stable, 0, COMPOSITION.postings)) return 'stable';
  if (!whole(pass.costNanodollars, 1, Number.MAX_SAFE_INTEGER)) return 'costNanodollars';
  if (pass.calls !== REQUIRED_CALLS) return 'calls';
  if (!Array.isArray(pass.rounds) || pass.rounds.length !== ROUNDS || !pass.rounds.every((round) => exactKeys(round, LANGUAGES)
      && LANGUAGES.every((language) => exactKeys(round[language], LABELS) && LABELS.every((label) => {
        const count = round[language][label], cases = COMPOSITION.perPostingLanguage[label];
        return exactKeys(count, ['cases', 'accepted']) && count.cases === cases && whole(count.accepted, 0, cases);
      })))) return 'rounds';
  return null;
}

// Why a record does not qualify this version; empty when it does. casesSha256 is
// given where the cases are at hand: a release carries none.
export function qualificationProblems(record, { classifierVersion = CLASSIFIER_VERSION, casesSha256 } = {}) {
  const malformed = malformedField(record);
  if (malformed) return [`malformed ${malformed}`];
  const { pass } = record, problems = [];
  if (pass.classifierVersion !== classifierVersion) problems.push('the prompt, model or thresholds changed');
  if (casesSha256 !== undefined && pass.casesSha256 !== casesSha256) problems.push('the held-out cases changed');
  return [...problems, ...markFailures(pass)];
}

// The runner prints these fixed messages, and no other startup error, to its log.
export class JevNotQualifiedError extends Error {
  constructor(message) { super(message); this.name = 'JevNotQualifiedError'; this.code = 'jev_not_qualified'; }
}
export function assertJevQualified(qualification = JEV_QUALIFICATION) {
  if (qualification?.pass === null) throw new JevNotQualifiedError('The live AI filter has no recorded evaluation pass.');
  if (qualificationProblems(qualification).length) throw new JevNotQualifiedError('The recorded evaluation pass of the AI filter is invalid or for another version.');
}
