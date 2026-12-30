// The local run: one API, one queue runner and their SQLite store under
// .justup/local, on loopback HTTP, with deterministic providers and no keys.
// scripts/seed-local.mjs fills the store; scripts/local.mjs starts the run.
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConfiguredApplication } from './main.mjs';
import { composeRunnerDependencies } from './runner-adapter.mjs';
import { createRunner } from './runner.mjs';
import { createConsoleMailClient, localDescription, localPersonCheck } from './local-providers.mjs';
import { createFakeModelClient } from './model-fake.mjs';
import { createFakeCompanyResearch } from './harness-fake.mjs';
import { readModelLimits } from './gemini.mjs';
import { describeNotices, noticePath } from './policy-proof.mjs';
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
  return { directory, dbPath: join(directory, 'justup.sqlite'),
    runnerStatusPath: join(directory, 'runner-status.json'), keysPath: join(directory, 'keys.json') };
}

// Stable per-store secrets, written by the seed so cursors, CSRF tokens, sign-in
// codes and used free weeks survive a restart of the local run.
export function newLocalKeys() {
  const key = () => randomBytes(32).toString('base64url');
  return { csrfSecret: key(), cursorSecret: key(), signInCodeKey: key(), freeWeekKey: key() };
}

function sourceCommit(root) {
  try { return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); }
  catch { return '0'.repeat(40); }
}

// The notices of this checkout, taken as approved also while they are drafts, and bound by hash like a release binds its web build.
async function localPolicies(origin, commit) {
  const { POLICY_DATE } = await import('../web/policies/content.ts'), { policyDocuments } = await import('../web/policies/render.ts');
  const documents = policyDocuments({ date: POLICY_DATE ?? '2000-01-01' }), { noticesSha256, plus, locales } = await describeNotices(path => documents.get(`/${path}`));
  return {
    policiesReviewed: true,
    policyLocales: Object.fromEntries(Object.entries(locales).map(([locale, { version }]) => [locale, { reviewed: true, version,
      privacyUrl: `${origin}/${noticePath('privacy', locale)}`, usageUrl: `${origin}/${noticePath('usage', locale)}` }])),
    policyAssetProof: { origin, sourceCommit: commit, assetsSha256: noticesSha256, plus, locales },
  };
}

// Built from fixed values, the two local ports and an opening date of Plus: local mode reads no provider key or
// deployment variable from the environment.
export async function localConfig({ root = LOCAL_ROOT, origin = LOCAL_ORIGIN, keys, plusOpenedAt = process.env.JUSTUP_LOCAL_PLUS_OPENED_AT } = {}) {
  const paths = localPaths(root), commit = sourceCommit(root);
  keys ??= JSON.parse(readFileSync(paths.keysPath, 'utf8'));
  // A seeded store stays current for a day; the seed is re-run after that.
  const freshness = { sweepTtlMs: DAY_MS };
  const identity = { dbPath: paths.dbPath, runnerStatusPath: paths.runnerStatusPath, sourceCommit: commit, buildIdentity: BUILD_IDENTITY };
  const api = { ...identity, plusOpenedAt, acceptPastOpening: true, ...freshness, currentTtlMs: DAY_MS, ...await localPolicies(origin, commit), servicesEnabled: true,
    allowedOrigin: origin, allowInsecureLocalhost: true,
    csrfSecret: keys.csrfSecret, cursorSecret: keys.cursorSecret, signInCodeKey: keys.signInCodeKey, freeWeekKey: keys.freeWeekKey, personCheck: localPersonCheck(),
    // Every local browser shares one loopback address; the deployed limits would block a reviewer switching accounts.
    rateLimits: { signup: 60, unchecked: 60, code: 60, codeSite: 60, codeMailbox: 60, codeOwner: 60, visitorSite: 300, mutation: 300, mutationSite: 3000, read: 1200, readSite: 12_000, results: 300, resultsSite: 1200 } };
  // The runner gets its model, company research, AI filter and mail clients from openLocalRunner, so its
  // configuration names no provider and carries no provider key.
  const runner = { ...identity, ...freshness, sharedState: false,
    signInMail: { codeKey: keys.signInCodeKey, maxDaily: 10_000, maxMonthly: 200_000, alertReserveDaily: 1, alertReserveMonthly: 1 } };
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
    jevClient: ({ ledger }) => createFakeJevClient({ ledger }), descriptions: fakeDescriptions(localDescription), mailClient: createConsoleMailClient({ write: log }) });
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
    if (!latest || Date.now() - latest.newest_source_at >= config.api.sweepTtlMs) log('The seeded postings are more than a day old and are paused. Run `npm run seed:local` to refresh them.');
    queue = await openLocalRunner(config, { log });
    await new Promise((resolveListen, reject) => { application.server.once('error', reject); application.server.listen(port, '127.0.0.1', resolveListen); });
  } catch (error) { await queue?.deps.close(); await application.close(); throw error; }
  const stop = new AbortController(), running = queue.runner.run({ signal: stop.signal });
  let closing;
  return {
    apiUrl: `http://127.0.0.1:${port}`,
    close: () => closing ??= (async () => {
      stop.abort(); queue.runner.stop();
      await running.catch(() => {});
      await queue.deps.close();
      application.server.closeAllConnections();
      await application.close();
    })(),
  };
}
