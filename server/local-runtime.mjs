// The local run: one API, one queue runner and their SQLite store under
// .justup/local, on loopback HTTP, with deterministic providers and no keys.
// scripts/seed-local.mjs fills the store; scripts/local.mjs starts the run.
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConfiguredApplication } from './main.mjs';
import { composeRunnerDependencies } from './runner-adapter.mjs';
import { createRunner } from './runner.mjs';
import { createConsoleMailClient, localDescription } from './local-providers.mjs';
import { createFakeModelClient } from './model-fake.mjs';
import { createFakeCompanyResearch } from './harness-fake.mjs';
import { readModelLimits } from './anthropic.mjs';
import { POLICY_LOCALES } from './policies.mjs';
import { DAY_MS } from './store.mjs';
import { readJevLimits } from './jev.mjs';
import { createFakeJevClient, fakeDescriptions } from './jev-fake.mjs';

export const LOCAL_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
// A second checkout can run beside the first on its own two ports.
export function localPorts(env = process.env) {
  const port = (name, fallback) => {
    const value = env[name] ?? String(fallback);
    if (!/^[1-9]\d{3,4}$/.test(value) || Number(value) > 65_535) throw new Error(`${name} must be a port from 1000 to 65535.`);
    return Number(value);
  };
  const ports = { web: port('JUSTUP_LOCAL_PORT', 5173), api: port('JUSTUP_LOCAL_API_PORT', 8787) };
  if (ports.web === ports.api) throw new Error('JUSTUP_LOCAL_PORT and JUSTUP_LOCAL_API_PORT must differ.');
  return ports;
}
export const { web: LOCAL_WEB_PORT, api: LOCAL_API_PORT } = localPorts();
export const LOCAL_ORIGIN = `http://127.0.0.1:${LOCAL_WEB_PORT}`;
const BUILD_IDENTITY = 'local';

export function localPaths(root = LOCAL_ROOT) {
  const directory = join(root, '.justup', 'local');
  return { directory, dbPath: join(directory, 'justup.sqlite'), privateGenerationPath: join(directory, 'private-generation'),
    backupDir: join(directory, 'backups'), runnerStatusPath: join(directory, 'runner-status.json'), keysPath: join(directory, 'keys.json') };
}

// Stable per-store secrets, written by the seed so cursors, CSRF tokens and
// verification codes survive a restart of the local run.
export function newLocalKeys() {
  const key = () => randomBytes(32).toString('base64url');
  return { csrfSecret: key(), cursorSecret: key(), verificationKey: key() };
}

function sourceCommit(root) {
  try { return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); }
  catch { return '0'.repeat(40); }
}

// The notices the dev server renders, bound by hash like a deployed build binds its assets.
async function localPolicies(origin, commit) {
  const { policyDocuments } = await import('../web/policies/render.ts');
  const { POLICY_VERSION } = await import('../web/policies/content.ts');
  const documents = policyDocuments(), sha = value => createHash('sha256').update(value).digest('hex');
  const suffix = locale => locale === 'en' ? '' : `.${locale}`;
  const document = (kind, locale) => documents.get(`/${kind}${suffix(locale)}.html`);
  return {
    policiesReviewed: true,
    policyLocales: Object.fromEntries(POLICY_LOCALES.map(locale => [locale, { reviewed: true, version: POLICY_VERSION,
      privacyUrl: `${origin}/privacy${suffix(locale)}.html`, usageUrl: `${origin}/usage${suffix(locale)}.html` }])),
    policyAssetProof: { origin, sourceCommit: commit, assetsSha256: sha([...documents.values()].join('\n')),
      locales: Object.fromEntries(POLICY_LOCALES.map(locale => [locale, { version: POLICY_VERSION,
        privacySha256: sha(document('privacy', locale)), usageSha256: sha(document('usage', locale)) }])) },
  };
}

// Built from fixed values and the two local ports: local mode reads no provider key or
// deployment variable from the environment.
export async function localConfig({ root = LOCAL_ROOT, origin = LOCAL_ORIGIN, keys } = {}) {
  const paths = localPaths(root), commit = sourceCommit(root);
  keys ??= JSON.parse(readFileSync(paths.keysPath, 'utf8'));
  // A seeded store stays current for a day; the seed is re-run after that.
  const freshness = { sweepTtlMs: DAY_MS, sourceTtlMs: 7 * DAY_MS };
  const identity = { dbPath: paths.dbPath, runnerStatusPath: paths.runnerStatusPath, sourceCommit: commit, buildIdentity: BUILD_IDENTITY };
  const api = { ...identity, ...freshness, currentTtlMs: DAY_MS, ...await localPolicies(origin, commit), servicesEnabled: true,
    privateGenerationPath: paths.privateGenerationPath, backupDir: paths.backupDir, allowedOrigin: origin, allowInsecureLocalhost: true,
    requiresInvitation: false, maxAccounts: null, csrfSecret: keys.csrfSecret, cursorSecret: keys.cursorSecret, emailVerificationEnabled: true,
    // Every local browser shares one loopback address; the deployed per-client limits would block a reviewer switching accounts.
    rateLimits: { auth: 60, signup: 60, visitor: 300, mutation: 300, read: 1200 } };
  // The runner gets its model, company research, AI filter and mail clients from openLocalRunner, so its
  // configuration names no provider and carries no provider key.
  const runner = { ...identity, ...freshness, sharedState: false,
    emailVerification: { enabled: true, verificationKey: keys.verificationKey, maxDaily: 10, maxMonthly: 100 } };
  return { paths, api, runner };
}

export async function openLocalApplication(config, options = {}) {
  return createConfiguredApplication({ ...options, config: config.api });
}

export async function openLocalRunner(config, { log = line => console.log(line) } = {}) {
  // The fake model client (server/model-fake.mjs) answers search and Wire, fake company
  // research (server/harness-fake.mjs) company requests, and the fake JEV client
  // (server/jev-fake.mjs) the AI filter, all under the default spend limits.
  const deps = await composeRunnerDependencies({ config: config.runner, jevLimits: readJevLimits({}), modelLimits: readModelLimits({}),
    modelClient: ({ ledger }) => createFakeModelClient({ ledger }), companyResearch: ({ ledger }) => createFakeCompanyResearch({ ledger }),
    jevClient: ({ ledger }) => createFakeJevClient({ ledger }), descriptions: fakeDescriptions(localDescription), emailClient: createConsoleMailClient({ write: log }) });
  return { deps, runner: createRunner({ ...deps, pollMs: 250 }) };
}

// Starts the API on loopback and the queue runner. Returns once both accept work.
export async function startLocalRuntime({ root = LOCAL_ROOT, port = LOCAL_API_PORT, log = line => console.log(line) } = {}) {
  const paths = localPaths(root);
  if (!existsSync(paths.dbPath) || !existsSync(paths.keysPath)) throw new Error('No local store. Run `npm run seed:local` first.');
  const config = await localConfig({ root });
  const application = await openLocalApplication(config);
  let queue;
  try {
    const latest = application.store.latestSweep();
    if (!latest || Date.now() - latest.finished_at >= config.api.sweepTtlMs) log('The seeded postings are more than a day old and are paused. Run `npm run seed:local` to refresh them.');
    queue = await openLocalRunner(config, { log });
    await new Promise((resolveListen, reject) => { application.server.once('error', reject); application.server.listen(port, '127.0.0.1', resolveListen); });
  } catch (error) { queue?.deps.close(); await application.close(); throw error; }
  const stop = new AbortController(), running = queue.runner.run({ signal: stop.signal });
  let closing;
  return {
    apiUrl: `http://127.0.0.1:${port}`,
    close: () => closing ??= (async () => {
      stop.abort(); queue.runner.stop();
      await running.catch(() => {});
      queue.deps.close();
      application.server.closeAllConnections();
      await application.close();
    })(),
  };
}
