// Local command line for the live evaluations. Never run in CI: CI runs the
// same evaluators on the fake clients in live-eval.test.mjs.
//   node server/evals/live-eval-cli.mjs <intent|company|wire> [--ceiling-usd=1] [--dry-run]
//   node server/evals/live-eval-cli.mjs matching [--ceiling-usd=0.3] [--development] [--record] [--dry-run]
// A live run reads ANTHROPIC_API_KEY (and, for company, the claude binary at
// JUSTUP_CLAUDE_CODE_PATH), or TYPESAFE_API_KEY for matching, and spends through its own spend ledger, whose
// limits all equal the ceiling, so the run stops before crossing it.
import { writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { ANTHROPIC_PROVIDER, createModelClient, readAnthropicApiKey, readModelChoice } from '../anthropic.mjs';
import { createFakeModelClient } from '../model-fake.mjs';
import { createCompanyResolver } from '../company-resolution.mjs';
import { createHarness } from '../harness.mjs';
import { createClaudeCodeAdapter } from '../harness-claude-code.mjs';
import { createFakeCompanyResearch } from '../harness-fake.mjs';
import { runtimeEnv } from '../config.mjs';
import { createJevClient, JEV_PROVIDER, readJevApiKey } from '../jev.mjs';
import { createFakeJevClient } from '../jev-fake.mjs';
import { createSpendLedger } from '../spend-ledger.mjs';
import { companyMeter, evaluateCompanies, evaluateIntent, evaluateWire } from './live-eval.mjs';
import { evaluateMatching, passRecord, readMatchingCases } from './matching-eval.mjs';

const NANODOLLARS_PER_USD = 1_000_000_000;
export const DEFAULT_CEILING_USD = 1;
export const MAX_CEILING_USD = 5;
// Default and highest ceiling of a matching run, well inside the provider's free monthly amount.
export const MATCHING_CEILING_USD = 0.3;
const QUALIFICATION_FILE = new URL('../jev-qualification.json', import.meta.url);
const USAGE = 'Usage: node server/evals/live-eval-cli.mjs <intent|company|wire> [--ceiling-usd=<USD above 0, at most 5>] [--dry-run]\n'
  + '       node server/evals/live-eval-cli.mjs matching [--ceiling-usd=<USD above 0, at most 0.3>] [--development] [--record] [--dry-run]';

export function parseArguments(argv) {
  const [evaluation, ...flags] = argv;
  if (!['intent', 'company', 'wire', 'matching'].includes(evaluation)) throw new Error(USAGE);
  const matching = evaluation === 'matching', maximumUsd = matching ? MATCHING_CEILING_USD : MAX_CEILING_USD;
  let ceilingUsd = matching ? MATCHING_CEILING_USD : DEFAULT_CEILING_USD, dryRun = false, split = 'heldout', record = false;
  for (const flag of flags) {
    const ceiling = /^--ceiling-usd=(\d+(?:\.\d+)?)$/u.exec(flag);
    if (flag === '--dry-run') dryRun = true;
    else if (matching && flag === '--development') split = 'development';
    else if (matching && flag === '--record') record = true;
    else if (ceiling && Number(ceiling[1]) > 0 && Number(ceiling[1]) <= maximumUsd) ceilingUsd = Number(ceiling[1]);
    else throw new Error(USAGE);
  }
  // Only a live run on the held-out cases can be a recorded pass.
  if (record && (dryRun || split !== 'heldout')) throw new Error(USAGE);
  const ceilingNanodollars = Math.round(ceilingUsd * NANODOLLARS_PER_USD);
  if (ceilingNanodollars < 1) throw new Error('Usage: the ceiling must be at least one nanodollar (0.000000001 USD).');
  return { evaluation, ceilingNanodollars, dryRun, ...(matching ? { split, record } : {}) };
}

// Every limit is the ceiling: the ledger refuses the first reservation that would cross it.
export function ceilingLimits(ceilingNanodollars) {
  return { monthlyNanodollars: ceilingNanodollars, dailyNanodollars: ceilingNanodollars, visitorDailyNanodollars: ceilingNanodollars,
    accountDailyNanodollars: ceilingNanodollars,
    workloadDailyNanodollars: { search_intent: ceilingNanodollars, hiring_wire: ceilingNanodollars, company_resolution: ceilingNanodollars } };
}

// env: the process environment; the key is read from it only for a live run.
export async function runLiveEval(argv, { env = process.env, signal } = {}) {
  const { evaluation, ceilingNanodollars, dryRun, split } = parseArguments(argv);
  if (!dryRun && env.CI) throw new Error('Live evaluations never run in CI.');
  const db = new DatabaseSync(':memory:');
  try {
    const ledger = createSpendLedger({ db, limits: { [evaluation === 'matching' ? JEV_PROVIDER : ANTHROPIC_PROVIDER]: ceilingLimits(ceilingNanodollars) } });
    const startedAt = new Date().toISOString();
    let result;
    if (evaluation === 'matching') {
      const suite = readMatchingCases(split);
      if (!suite) throw new Error('The held-out matching cases are not in the repository.');
      const client = dryRun ? createFakeJevClient({ ledger }) : createJevClient({ ledger, apiKey: readJevApiKey(env) });
      result = await evaluateMatching({ client, db, suite, signal });
    } else if (evaluation === 'company') {
      // The production resolution: the Claude Code harness and the trusted evidence fetcher.
      const research = dryRun ? createFakeCompanyResearch({ ledger })
        : { harness: createHarness({ ledger, adapter: createClaudeCodeAdapter({ executable: runtimeEnv(env, 'CLAUDE_CODE_PATH'), apiKey: readAnthropicApiKey(env) }) }) };
      const meter = companyMeter();
      const model = createCompanyResolver({ ...research, onMetric: meter.onMetric });
      result = await evaluateCompanies({ model, db, meter, modelName: research.harness.modelFor('company_resolution'), toolVersion: research.harness.toolVersion, signal });
    } else {
      const client = dryRun ? createFakeModelClient({ ledger })
        : createModelClient({ ledger, apiKey: readAnthropicApiKey(env), models: readModelChoice(env) });
      result = evaluation === 'intent' ? await evaluateIntent({ client, db, signal }) : await evaluateWire({ client, db, signal });
    }
    return { dryRun, ceilingNanodollars, startedAt, finishedAt: new Date().toISOString(), ...result };
  } finally { db.close(); }
}

async function main() {
  const controller = new AbortController(), abort = () => controller.abort();
  process.once('SIGINT', abort);
  try {
    const result = await runLiveEval(process.argv.slice(2), { signal: controller.signal });
    console.log(JSON.stringify(result, null, 2));
    if (result.status === 'pass' && parseArguments(process.argv.slice(2)).record) {
      writeFileSync(QUALIFICATION_FILE, `${JSON.stringify(passRecord(result, result.finishedAt), null, 2)}\n`);
    }
    process.exitCode = ['pass', 'measured'].includes(result.status) ? 0 : 1;
  } finally { process.removeListener('SIGINT', abort); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    // Argument and configuration errors are this module's own text; nothing else is printed.
    console.error(error instanceof Error && /^(Usage|Live evaluations|ANTHROPIC_API_KEY|TYPESAFE_API_KEY|The held-out matching cases|The matching cases|JUSTUP_ANTHROPIC|The Claude Code executable|The configured Claude Code executable)/u.test(error.message) ? error.message : 'The evaluation stopped before a complete report.');
    process.exitCode = 1;
  });
}
