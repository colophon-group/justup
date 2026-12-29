// Local command line for the live evaluations. Never run in CI: CI runs the
// same evaluators on the fake clients in live-eval.test.mjs.
//   node server/evals/live-eval-cli.mjs <intent|company|wire> [--provider=<anthropic|gemini>] [--ceiling-usd=1] <--save-to=DIR | --dry-run>
//   node server/evals/live-eval-cli.mjs matching [--ceiling-usd=0.3] [--development] [--record] <--save-to=DIR | --dry-run>
// A live run is saved in DIR when it starts and again when it ends, whatever the verdict.
// A live run reads ANTHROPIC_API_KEY (and, for company, the claude binary at
// JUSTUP_CLAUDE_CODE_PATH), or GEMINI_API_KEY when --provider=gemini, or TYPESAFE_API_KEY for matching,
// and spends through its own spend ledger, whose limits all equal the ceiling, so the run stops before crossing it.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ANTHROPIC_PROVIDER, createModelClient, readAnthropicApiKey, readModelChoice } from '../anthropic.mjs';
import {
  GEMINI_PROVIDER,
  createGeminiHarnessAdapter,
  createModelClient as createGeminiModelClient,
  readGeminiApiKey,
  readModelChoice as readGeminiModelChoice,
} from '../gemini.mjs';
import { createFakeModelClient } from '../model-fake.mjs';
import { createCompanyResolver, fetchCompanyEvidence } from '../company-resolution.mjs';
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
const REPOSITORY = fileURLToPath(new URL('../../', import.meta.url));
const QUALIFICATION_FILE = fileURLToPath(new URL('../jev-qualification.json', import.meta.url));
// What a recorded pass measured: the filter, its queue batches, the cases, the evaluation and the mark.
export const MEASURED_FILES = Object.freeze(['server/jev.mjs', 'server/jev-qualification.mjs', 'server/evals/matching-eval.mjs', 'server/evals/matching-heldout.json']);
const MODEL_PROVIDERS = [ANTHROPIC_PROVIDER, GEMINI_PROVIDER];
const USAGE = 'Usage: node server/evals/live-eval-cli.mjs <intent|company|wire> [--provider=<anthropic|gemini>] [--ceiling-usd=<USD above 0, at most 5>] <--save-to=<absolute directory> | --dry-run>\n'
  + '       node server/evals/live-eval-cli.mjs matching [--ceiling-usd=<USD above 0, at most 0.3>] [--development] [--record] <--save-to=<absolute directory> | --dry-run>';

// Whether a path, which need not exist yet, lies in this checkout once links are followed.
function insideCheckout(path) {
  let existing = resolve(path);
  while (!existsSync(existing)) existing = dirname(existing);
  const target = join(realpathSync.native(existing), relative(existing, resolve(path))), way = relative(realpathSync.native(REPOSITORY), target);
  return !isAbsolute(way) && way.split(sep)[0] !== '..';
}

export function parseArguments(argv) {
  const [evaluation, ...flags] = argv;
  if (!['intent', 'company', 'wire', 'matching'].includes(evaluation)) throw new Error(USAGE);
  const matching = evaluation === 'matching', maximumUsd = matching ? MATCHING_CEILING_USD : MAX_CEILING_USD;
  let ceilingUsd = matching ? MATCHING_CEILING_USD : DEFAULT_CEILING_USD, dryRun = false, split = 'heldout', record = false, saveTo = null, provider = null;
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i];
    const ceiling = /^--ceiling-usd=(\d+(?:\.\d+)?)$/u.exec(flag);
    if (flag === '--dry-run') dryRun = true;
    else if (matching && flag === '--development') split = 'development';
    else if (matching && flag === '--record') record = true;
    else if (!matching && flag === '--provider' && i + 1 < flags.length && MODEL_PROVIDERS.includes(flags[i + 1])) provider = flags[++i];
    else if (!matching && flag.startsWith('--provider=') && MODEL_PROVIDERS.includes(flag.slice(11))) provider = flag.slice(11);
    else if (flag.startsWith('--save-to=') && isAbsolute(flag.slice(10))) saveTo = flag.slice(10);
    else if (ceiling && Number(ceiling[1]) > 0 && Number(ceiling[1]) <= maximumUsd) ceilingUsd = Number(ceiling[1]);
    else throw new Error(USAGE);
  }
  if (saveTo && insideCheckout(saveTo)) throw new Error('Live evaluations are saved outside this checkout.');
  // Only a live run on the held-out cases can be a recorded pass.
  if (record && (dryRun || split !== 'heldout')) throw new Error(USAGE);
  const ceilingNanodollars = Math.round(ceilingUsd * NANODOLLARS_PER_USD);
  if (ceilingNanodollars < 1) throw new Error('Usage: the ceiling must be at least one nanodollar (0.000000001 USD).');
  return { evaluation, ceilingNanodollars, dryRun, saveTo, ...(provider ? { provider } : {}), ...(matching ? { split, record } : {}) };
}

// Every limit is the ceiling: the ledger refuses the first reservation that would cross it.
export function ceilingLimits(ceilingNanodollars) {
  return { monthlyNanodollars: ceilingNanodollars, dailyNanodollars: ceilingNanodollars, visitorDailyNanodollars: ceilingNanodollars,
    accountDailyNanodollars: ceilingNanodollars,
    workloadDailyNanodollars: { search_intent: ceilingNanodollars, hiring_wire: ceilingNanodollars, company_resolution: ceilingNanodollars } };
}

// The commit of root, or an error when a file a record vouches for differs from it.
export function committedSource(root = REPOSITORY, files = MEASURED_FILES) {
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  if (git('status', '--porcelain', '--ignored', '--', ...files) || git('ls-files', '--', ...files).trim().split('\n').length !== files.length) {
    throw new Error('Live evaluations are recorded only when the AI filter, its cases and its evaluation are committed.');
  }
  return git('rev-parse', 'HEAD').trim();
}
// The commit of root for a company run, or an error when anything in the checkout is not committed.
export function committedCheckout(root = REPOSITORY) {
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  if (git('status', '--porcelain')) throw new Error('A live company evaluation starts only from a checkout with every change committed.');
  return git('rev-parse', 'HEAD').trim();
}

// env: the process environment; the key is read from it only for a live run.
// fetch, source, checkout and qualificationFile stand in for the provider, git and the record in tests.
export async function runLiveEval(argv, { env = process.env, signal, fetch, source = committedSource, checkout = committedCheckout, qualificationFile = QUALIFICATION_FILE } = {}) {
  const { evaluation, ceilingNanodollars, dryRun, split, record, saveTo, provider = ANTHROPIC_PROVIDER } = parseArguments(argv);
  if (!dryRun && env.CI) throw new Error('Live evaluations never run in CI.');
  if (!dryRun && !saveTo) throw new Error('Live evaluations need --save-to=<absolute directory> for their output.');
  const commit = record ? source() : null;
  let companyCommit = null;
  const db = new DatabaseSync(':memory:');
  try {
    const ledgerProvider = evaluation === 'matching' ? JEV_PROVIDER : dryRun ? ANTHROPIC_PROVIDER : provider;
    const ledger = createSpendLedger({ db, limits: { [ledgerProvider]: ceilingLimits(ceilingNanodollars) } });
    const startedAt = new Date().toISOString();
    let result, save = () => {};
    // Called once the client is ready, before its first request: a run that stops early leaves a trace too.
    const begin = () => {
      if (dryRun) return;
      mkdirSync(saveTo, { recursive: true });
      const file = join(saveTo, `${evaluation}-${startedAt.replace(/[:.]/gu, '-')}.json`);
      save = (output, flag = 'w') => writeFileSync(file, `${JSON.stringify(output, null, 2)}\n`, { flag });
      save({ evaluation, split, startedAt, commit: commit ?? companyCommit, status: 'started' }, 'wx');
    };
    if (evaluation === 'matching') {
      const suite = readMatchingCases(split);
      const client = dryRun ? createFakeJevClient({ ledger }) : createJevClient({ ledger, apiKey: readJevApiKey(env), ...(fetch ? { fetch } : {}) });
      begin();
      result = await evaluateMatching({ client, db, suite, signal });
    } else if (evaluation === 'company') {
      const research = dryRun ? createFakeCompanyResearch({ ledger })
        : provider === GEMINI_PROVIDER
          ? { harness: createHarness({ ledger, adapter: createGeminiHarnessAdapter({ apiKey: readGeminiApiKey(env), models: readGeminiModelChoice(env), ...(fetch ? { fetch } : {}) }) }) }
          : { harness: createHarness({ ledger, adapter: createClaudeCodeAdapter({ executable: runtimeEnv(env, 'CLAUDE_CODE_PATH'), apiKey: readAnthropicApiKey(env) }) }) };
      // A live run names the code it measured.
      if (!dryRun) companyCommit = checkout();
      const meter = companyMeter();
      const model = createCompanyResolver({ ...research, harness: meter.watchHarness(research.harness), fetchPage: meter.watchFetch(research.fetchPage ?? fetchCompanyEvidence),
        onMetric: meter.onMetric });
      begin();
      result = await evaluateCompanies({ model, db, meter, modelName: research.harness.modelFor('company_resolution'), toolVersion: research.harness.toolVersion, provider: ledgerProvider, signal });
    } else {
      const client = dryRun ? createFakeModelClient({ ledger })
        : provider === GEMINI_PROVIDER
          ? createGeminiModelClient({ ledger, apiKey: readGeminiApiKey(env), models: readGeminiModelChoice(env), ...(fetch ? { fetch } : {}) })
          : createModelClient({ ledger, apiKey: readAnthropicApiKey(env), models: readModelChoice(env), ...(fetch ? { fetch } : {}) });
      begin();
      result = evaluation === 'intent'
        ? await evaluateIntent({ client, db, provider: ledgerProvider, signal })
        : await evaluateWire({ client, db, provider: ledgerProvider, signal });
    }
    const output = { dryRun, ceilingNanodollars, startedAt, finishedAt: new Date().toISOString(), ...(record ? { commit } : {}),
      ...(companyCommit ? { commit: companyCommit } : {}), ...result };
    save(output);
    if (record && result.status === 'pass') writeFileSync(qualificationFile, `${JSON.stringify(passRecord(result, { finishedAt: output.finishedAt, commit }), null, 2)}\n`);
    return output;
  } finally { db.close(); }
}

async function main() {
  const controller = new AbortController(), abort = () => controller.abort();
  process.once('SIGINT', abort);
  try {
    const result = await runLiveEval(process.argv.slice(2), { signal: controller.signal });
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = ['pass', 'measured'].includes(result.status) ? 0 : 1;
  } finally { process.removeListener('SIGINT', abort); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    // Argument and configuration errors are this module's own text; nothing else is printed.
    console.error(error instanceof Error && /^(Usage|Live evaluations|ANTHROPIC_API_KEY|GEMINI_API_KEY|TYPESAFE_API_KEY|The matching cases|Only a complete live pass|JUSTUP_ANTHROPIC|JUSTUP_GEMINI|The Claude Code executable|The configured Claude Code executable)/u.test(error.message) ? error.message : 'The evaluation stopped before a complete report.');
    process.exitCode = 1;
  });
}
