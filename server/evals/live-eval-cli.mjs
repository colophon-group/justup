// Local command line for the live evaluations. Never run in CI: CI runs the
// same evaluators on the fake clients in live-eval.test.mjs.
//   node server/evals/live-eval-cli.mjs <intent|company|wire> [--ceiling-usd=1] [--dry-run]
// A live run reads ANTHROPIC_API_KEY (and, for company, the claude binary at
// JUSTUP_CLAUDE_CODE_PATH) and spends through its own spend ledger, whose
// limits all equal the ceiling, so the run stops before crossing it.
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { ANTHROPIC_PROVIDER, createModelClient, readAnthropicApiKey, readModelChoice } from '../anthropic.mjs';
import { createFakeModelClient } from '../model-fake.mjs';
import { createCompanyResolver, fetchCompanyEvidence } from '../company-resolution.mjs';
import { createHarness } from '../harness.mjs';
import { createClaudeCodeAdapter } from '../harness-claude-code.mjs';
import { createFakeCompanyResearch } from '../harness-fake.mjs';
import { runtimeEnv } from '../config.mjs';
import { createSpendLedger } from '../spend-ledger.mjs';
import { companyMeter, evaluateCompanies, evaluateIntent, evaluateWire } from './live-eval.mjs';

const NANODOLLARS_PER_USD = 1_000_000_000;
export const DEFAULT_CEILING_USD = 1;
export const MAX_CEILING_USD = 5;
const USAGE = 'Usage: node server/evals/live-eval-cli.mjs <intent|company|wire> [--ceiling-usd=<USD above 0, at most 5>] [--dry-run]';

export function parseArguments(argv) {
  const [evaluation, ...flags] = argv;
  if (!['intent', 'company', 'wire'].includes(evaluation)) throw new Error(USAGE);
  let ceilingUsd = DEFAULT_CEILING_USD, dryRun = false;
  for (const flag of flags) {
    const ceiling = /^--ceiling-usd=(\d+(?:\.\d+)?)$/u.exec(flag);
    if (flag === '--dry-run') dryRun = true;
    else if (ceiling && Number(ceiling[1]) > 0 && Number(ceiling[1]) <= MAX_CEILING_USD) ceilingUsd = Number(ceiling[1]);
    else throw new Error(USAGE);
  }
  const ceilingNanodollars = Math.round(ceilingUsd * NANODOLLARS_PER_USD);
  if (ceilingNanodollars < 1) throw new Error('Usage: the ceiling must be at least one nanodollar (0.000000001 USD).');
  return { evaluation, ceilingNanodollars, dryRun };
}

// Every limit is the ceiling: the ledger refuses the first reservation that would cross it.
export function ceilingLimits(ceilingNanodollars) {
  return { monthlyNanodollars: ceilingNanodollars, dailyNanodollars: ceilingNanodollars, visitorDailyNanodollars: ceilingNanodollars,
    accountDailyNanodollars: ceilingNanodollars,
    workloadDailyNanodollars: { search_intent: ceilingNanodollars, hiring_wire: ceilingNanodollars, company_resolution: ceilingNanodollars } };
}

// env: the process environment; the key is read from it only for a live run.
export async function runLiveEval(argv, { env = process.env, signal } = {}) {
  const { evaluation, ceilingNanodollars, dryRun } = parseArguments(argv);
  if (!dryRun && env.CI) throw new Error('Live evaluations never run in CI.');
  const db = new DatabaseSync(':memory:');
  try {
    const ledger = createSpendLedger({ db, limits: { [ANTHROPIC_PROVIDER]: ceilingLimits(ceilingNanodollars) } });
    const startedAt = new Date().toISOString();
    let result;
    if (evaluation === 'company') {
      // The production resolution: the Claude Code harness and the trusted evidence fetcher.
      const research = dryRun ? createFakeCompanyResearch({ ledger })
        : { harness: createHarness({ ledger, adapter: createClaudeCodeAdapter({ executable: runtimeEnv(env, 'CLAUDE_CODE_PATH'), apiKey: readAnthropicApiKey(env) }) }) };
      const meter = companyMeter();
      const model = createCompanyResolver({ ...research, fetchPage: meter.watchFetch(research.fetchPage ?? fetchCompanyEvidence), onMetric: meter.onMetric });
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
    process.exitCode = result.status === 'pass' ? 0 : 1;
  } finally { process.removeListener('SIGINT', abort); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    // Argument and configuration errors are this module's own text; nothing else is printed.
    console.error(error instanceof Error && /^(Usage|Live evaluations|ANTHROPIC_API_KEY|JUSTUP_ANTHROPIC|The Claude Code executable|The configured Claude Code executable)/u.test(error.message) ? error.message : 'The evaluation stopped before a complete report.');
    process.exitCode = 1;
  });
}
