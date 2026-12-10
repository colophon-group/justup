// Local command line for the live evaluations. Never run in CI: CI runs the
// same evaluators on the fake client in live-eval.test.mjs.
//   node server/evals/live-eval-cli.mjs <intent|company|wire> [--ceiling-usd=1] [--dry-run]
// A live run reads ANTHROPIC_API_KEY and spends through its own spend ledger,
// whose limits all equal the ceiling, so the run stops before crossing it.
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { ANTHROPIC_PROVIDER, createModelClient, readAnthropicApiKey, readModelChoice } from '../anthropic.mjs';
import { createFakeModelClient } from '../model-fake.mjs';
import { createLocalCompanyModel } from '../local-providers.mjs';
import { createSpendLedger } from '../spend-ledger.mjs';
import { evaluateCompanies, evaluateIntent, evaluateWire } from './live-eval.mjs';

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
    accountDailyNanodollars: ceilingNanodollars, workloadDailyNanodollars: { search_intent: ceilingNanodollars, hiring_wire: ceilingNanodollars } };
}

// env: the process environment; the key is read from it only for a live run.
export async function runLiveEval(argv, { env = process.env, signal } = {}) {
  const { evaluation, ceilingNanodollars, dryRun } = parseArguments(argv);
  if (!dryRun && env.CI) throw new Error('Live evaluations never run in CI.');
  if (!dryRun && evaluation === 'company') throw new Error('Company resolution runs in the model broker on the host; locally the company evaluation runs only with --dry-run.');
  const db = new DatabaseSync(':memory:');
  try {
    const ledger = createSpendLedger({ db, limits: { [ANTHROPIC_PROVIDER]: ceilingLimits(ceilingNanodollars) } });
    const client = dryRun ? createFakeModelClient({ ledger })
      : createModelClient({ ledger, apiKey: readAnthropicApiKey(env), models: readModelChoice(env) });
    const startedAt = new Date().toISOString();
    const result = evaluation === 'intent' ? await evaluateIntent({ client, db, signal })
      : evaluation === 'wire' ? await evaluateWire({ client, db, signal })
        : await evaluateCompanies({ model: createLocalCompanyModel(), db, modelName: 'local-company-resolution', signal });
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
    console.error(error instanceof Error && /^(Usage|Live evaluations|Company resolution|ANTHROPIC_API_KEY|JUSTUP_ANTHROPIC)/u.test(error.message) ? error.message : 'The evaluation stopped before a complete report.');
    process.exitCode = 1;
  });
}
