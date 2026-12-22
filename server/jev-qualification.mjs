// The recorded pass of the matching evaluation, which the live AI filter needs to
// start. `live-eval-cli.mjs matching --record` writes the file; nobody edits it.
import { readFileSync } from 'node:fs';
import { CLASSIFIER_VERSION } from './jev.mjs';

export const JEV_QUALIFICATION = JSON.parse(readFileSync(new URL('./jev-qualification.json', import.meta.url), 'utf8'));

// The case set and the marks are checked in server/evals/matching-eval.test.mjs; a release carries no cases.
export function assertJevQualified(qualification = JEV_QUALIFICATION) {
  if (!qualification?.pass) throw new Error('The live AI filter has no recorded evaluation pass.');
  if (qualification.pass.classifierVersion !== CLASSIFIER_VERSION) throw new Error('The recorded evaluation pass of the AI filter is for another version.');
}
