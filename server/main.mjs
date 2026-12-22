// Compose the Justup API. Direct execution requires explicit isolated storage
// and build configuration; import createApplication to add reviewed feature services.
import { createServer } from 'node:http';
import { realpathSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openStore } from './store.mjs';
import { SCHEMA_VERSION } from './schema.mjs';
import { LIVE_MARK, PREPARING_MARK, connectDatabase, reportRefusal, setMark, deletionJournalPath } from './database.mjs';
import { createDatabase } from './create-database.mjs';
import { deleteSetAside, recreateDatabase } from './recreate-database.mjs';
import { createFeed } from './feed.mjs';
import { createTasks } from './tasks.mjs';
import { createHandler } from './http.mjs';
import { admitsReaders,validatePolicyConfig,policyJson } from './policies.mjs';
import { runtimeEnv, booleanEnv, integerEnv } from './config.mjs';
import { validateTrustedIngressConfig } from './ingress.mjs';
import { createMaintenance } from './maintenance.mjs';
import { createSpendLedger } from './spend-ledger.mjs';
import { JEV_PROVIDER } from './jev.mjs';
import { ANTHROPIC_PROVIDER, readModelChoice, readModelLimits } from './anthropic.mjs';
import { assertRestoredBillingSettled } from './restored-billing.mjs';
import { deletionsToReplay, openDeletionJournal, startNewDeletionJournal } from './deletion-journal.mjs';
import { createSignInCodes } from './sign-in-codes.mjs';
import { expireRestoredVisitors } from './visitor.mjs';
import { createStripeBillingApi,stripeBillingFromEnv } from './stripe-billing.mjs';

// Providers billed per call, whose spend the shared ledger limits.
const PAID_PROVIDERS = [JEV_PROVIDER, ANTHROPIC_PROVIDER];

// Accounts and feature services over one open store. The API and restore
// preparation share them, so both delete through the same hooks.
async function composeServices({ store, config, now, serviceFactories, authFactory, recordDeletion, available, report, assertAccountDeletable = true }) {
  const feed = createFeed({ db: store.db, now, cursorSecret: config.cursorSecret, currentTtlMs: config.currentTtlMs, sweepTtlMs: config.sweepTtlMs });
  const tasks = createTasks({ db: store.db, now });
  let auth;
  const accessForAccount=id=>auth?.accessForAccount?.(id)??null;
  const visitorAvailability=()=>available()&&admitsReaders(config);
  const services = serviceFactories.flatMap((factory) => factory({ db: store.db, feed, tasks, config, now, accessForAccount,visitorAvailability,recordDeletion }));
  services.push(createSignInCodes({db:store.db,config,now,mailReady:()=>config.readiness?.().capabilities?.signInCodes===true}));
  const billing=createStripeBillingApi({db:store.db,tasks,config,now,report,
    availability:()=>config.readiness?.().capabilities?.stripeBilling===true,processingAvailability:visitorAvailability});
  services.push(billing);
  if (services.some((s) => !s || typeof s.then === 'function')) throw new TypeError('Service factories must synchronously return services.');
  const deleteAccountData = (ownerId) => {
    if (assertAccountDeletable) billing.assertDeletionReady(ownerId);
    for (const service of services) {
      const result = service.deleteAccountData?.(ownerId);
      if (result && typeof result.then === 'function') throw new TypeError('Deletion hooks must be synchronous.');
    }
    tasks.deleteOwner(ownerId);
  };
  const createAuth = authFactory ?? (await import('./auth.mjs')).createAuth;
  auth = createAuth({ db: store.db, config, now, deleteAccountData,recordDeletion,
    beforeAccountDelete:billing.prepareDeletion,
    onAccessTransition:data=>{try{services.find(s=>typeof s.observe==='function'&&typeof s.onModelMetric==='function')?.observe(data);}catch{}} });
  return { feed, tasks, services, auth };
}
export async function createApplication({ config = {}, now = Date.now, serviceFactories = [], authFactory, logger, report } = {}) {
  validateTrustedIngressConfig(config);
  validatePolicyConfig(config);
  const path = config.dbPath ?? ':memory:';
  const store = openStore(path, { sharedState: config.sharedState === true });
  try {
    assertRestoredBillingSettled(store.db);
    const journal = openDeletionJournal({ db: store.db, path: deletionJournalPath(path), now, report });
    if (admitsReaders(config)) journal.noteOpening();
    let maintenance = null;
    const { feed, tasks, services, auth } = await composeServices({ store, config, now, serviceFactories, authFactory,
      recordDeletion: journal.record, available: () => maintenance?.accountsClean() === true, report });
    const ledger = createSpendLedger({ db: store.db, now });
    maintenance = createMaintenance({ auth, services, journal, db: store.db, halts: ledger.halts, truncateLog: store.truncateLog, now, report });
    maintenance.start();
    // A halt of a provider that the runner does not use stops nothing.
    const spendOk = () => { const used = config.paidProviders?.() ?? null; return !ledger.halts().some((halt) => used === null || used.includes(halt.provider)); };
    const handler = createHandler({ auth, feed, tasks, db: store.db, services,
      policyConfig:config,
      config: { ...config, authMaintenanceReady: maintenance.accountsClean,
        // Public, so it says only whether to look; the names are in the log.
        operations: () => ({ deletionJournal: { ok: journal.ok() }, maintenance: { ok: maintenance.state().ok }, spend: { ok: spendOk() } }) }, now, logger });
    const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000, maxHeaderSize: 16_384 }, handler);
    server.keepAliveTimeout = 5000;
    server.maxRequestsPerSocket = 100;
    return { server, store, feed, tasks, auth, services, close: async () => {
      maintenance.stop();
      for (const service of services) await service.close?.();
      if (server.listening) await new Promise((resolveClose, reject) => server.close((error) => error ? reject(error) : resolveClose()));
      try { journal.settle(); } catch { /* The next startup settles it. */ }
      store.close();
    } };
  } catch (error) { store.close(); throw error; }
}
// The executable has one reviewed adapter, never an environment-selected module.
export async function createConfiguredApplication({ config = {}, ...options } = {}) {
  if (!config.servicesEnabled) return createApplication({ ...options, config });
  const configured = { ...config, runnerStatusPath: config.runnerStatusPath ?? resolve(dirname(config.dbPath), 'runner-status.json') };
  const { createApiServices, createApiReadiness, readRunnerStatus } = await import('./composition.mjs');
  return createApplication({ ...options, config: { ...configured, readiness: createApiReadiness({ config: configured, now: options.now ?? Date.now }),
    paidProviders: () => readRunnerStatus({ config: configured, now: options.now ?? Date.now }).paidProviders },
    serviceFactories: [createApiServices] });
}
// Makes a restored backup safe to serve: repeats the deletions made since it was
// taken, revokes sessions and visitors, pauses paid access until the provider
// confirms it, and clears short-lived private rows. The first write marks the copy as
// being prepared and the last as live, so one that was cut off neither starts nor is prepared again.
export async function prepareRestoredDatabase({ dbPath, journalPath, now = Date.now } = {}) {
  if (typeof dbPath !== 'string' || dbPath === ':memory:') throw new Error('Use an existing restored application database file.');
  const copy = connectDatabase(dbPath, { state: 'copy' });
  let deletions, lastEntryAt;
  try {
    // Before the first write, so that a backup refused for its journal can be prepared later.
    ({ deletions, lastEntryAt } = deletionsToReplay({ db: copy, path: journalPath }));
    setMark(copy, PREPARING_MARK);
  } finally { copy.close(); }
  const store = openStore(dbPath, { state: 'preparing' });
  try {
    const { createApiServices } = await import('./composition.mjs');
    // The live account's subscription was ended before its deletion was recorded.
    const { services, auth } = await composeServices({ store, config: { dbPath }, now, serviceFactories: [createApiServices],
      recordDeletion: () => {}, available: () => false, assertAccountDeletable: false });
    const replay = Object.assign({}, auth.replayDeletion, ...services.map(service => service.replayDeletion));
    // First, so that an interrupted preparation leaves no usable session or paid access.
    const { sessionsDeleted } = auth.invalidateAllSessions();
    expireRestoredVisitors(store.db);
    const subscriptionsPaused = services.reduce((sum, service) => sum + (service.pauseRestoredSubscriptions?.() ?? 0), 0);
    store.transaction(() => { for (const { kind, id } of deletions) replay[kind](id); });
    // The spend ledger is now as old as the backup. Paid providers stay off until an
    // operator has compared each provider's console with the ledger and cleared the halt.
    const ledger = createSpendLedger({ db: store.db });
    for (const provider of PAID_PROVIDERS) ledger.halt(provider, 'restored_database');
    for (const service of services) service.cleanup?.();
    setMark(store.db, LIVE_MARK);
    return { schemaVersion: SCHEMA_VERSION, deletionsRepeated: deletions.length, journalLastEntryAt: lastEntryAt === null ? null : new Date(lastEntryAt).toISOString(), subscriptionsPaused, sessionsInvalidated: true, remainingSessions: 0, sessionsDeleted,
      spendHalted: [...PAID_PROVIDERS] };
  } finally { store.close(); }
}
export function configFromEnv(env = process.env) {
  return validatePolicyConfig(validateTrustedIngressConfig({
    servicesEnabled: booleanEnv(env, 'SERVICES_ENABLED'), runnerStatusPath: runtimeEnv(env, 'RUNNER_STATUS_PATH'),
    dbPath: runtimeEnv(env, 'DB_PATH'), sharedState: booleanEnv(env, 'SHARED_STATE'), allowedOrigin: runtimeEnv(env, 'ORIGIN'),
    allowInsecureLocalhost: booleanEnv(env, 'ALLOW_LOCAL_HTTP'),
    sessionTtlMs: integerEnv(env, 'SESSION_TTL_MS'), signInCodeKey: runtimeEnv(env, 'SIGN_IN_CODE_KEY'),
    privacyUrl: runtimeEnv(env, 'PRIVACY_URL'), usageUrl: runtimeEnv(env, 'USAGE_URL'), policyVersion: runtimeEnv(env, 'POLICY_VERSION'),
    policiesReviewed: booleanEnv(env, 'POLICIES_REVIEWED'),
    policyLocales: policyJson(runtimeEnv(env,'POLICY_LOCALES')), policyFallbacks: policyJson(runtimeEnv(env,'POLICY_FALLBACKS')),
    policyAssetProof: policyJson(runtimeEnv(env,'POLICY_ASSET_PROOF')),
    sourceCommit: runtimeEnv(env, 'SOURCE_COMMIT'), buildIdentity: runtimeEnv(env, 'BUILD_ID'),
    currentTtlMs: integerEnv(env, 'CURRENT_TTL_MS'), sweepTtlMs: integerEnv(env, 'SWEEP_TTL_MS'),
    csrfSecret: runtimeEnv(env, 'CSRF_SECRET'), cursorSecret: runtimeEnv(env, 'CURSOR_SECRET'),
    trustedIngressSecret: runtimeEnv(env, 'TRUSTED_INGRESS_SECRET'),
    stripeBilling:stripeBillingFromEnv(env),
    // The same limits the runner enforces, so a search it would refuse fails at submission.
    modelLimits: readModelLimits(env), modelChoice: readModelChoice(env),
  }, { secretRequired: true }));
}
const sameFile = (one, other) => {
  const [a, b] = [one, other].map(path => statSync(path, { throwIfNoEntry: false }));
  return Boolean(a && b) && a.dev === b.dev && a.ino === b.ino;
};
async function command(args) {
  if (args[0] === '--create-database' && args.length === 1) {
    const dbPath = runtimeEnv(process.env, 'DB_PATH'), sharedState = booleanEnv(process.env, 'SHARED_STATE') === true;
    process.umask(sharedState ? 0o007 : 0o077);
    if (!dbPath) throw new Error('Set explicit JUSTUP_DB_PATH.');
    createDatabase(dbPath, { sharedState });
    console.log(JSON.stringify({ database: 'created', schemaVersion: SCHEMA_VERSION }));
  } else if (args[0] === '--recreate-database' && [1, 3].includes(args.length) || args[0] === '--delete-set-aside' && args.length === 2) {
    const dbPath = runtimeEnv(process.env, 'DB_PATH'), sharedState = booleanEnv(process.env, 'SHARED_STATE') === true;
    process.umask(sharedState ? 0o007 : 0o077);
    if (!dbPath) throw new Error('Set explicit JUSTUP_DB_PATH.');
    if (args[0] === '--delete-set-aside') console.log(JSON.stringify({ setAside: 'deleted', files: deleteSetAside({ dbPath, folder: args[1], sharedState }) }));
    else {
      if (sharedState && args.length === 1) throw new Error('Name the file that the host writes when the site opens, and the folder for the old files.');
      const { folder, removals } = recreateDatabase({ dbPath, openedPath: args[1], folder: args[2], sharedState });
      // The count of removals, or null when the old release had no table for them.
      console.log(JSON.stringify({ database: 'created', schemaVersion: SCHEMA_VERSION, setAside: folder, removals }));
    }
  } else if (args[0] === '--prepare-restored-db' && args.length === 2) {
    // Preparation reads only the live path (to refuse it and to find the deletion journal
    // beside it) and the state mode, never the serving configuration or its secrets.
    const livePath = runtimeEnv(process.env, 'DB_PATH');
    process.umask(booleanEnv(process.env, 'SHARED_STATE') ? 0o007 : 0o077);
    if (!livePath) throw new Error('Set explicit JUSTUP_DB_PATH.');
    const restored = resolve(args[1]);
    if (restored === resolve(livePath) || sameFile(restored, livePath)) throw new Error('Use a separate restored application database file.');
    console.log(JSON.stringify(await prepareRestoredDatabase({ dbPath: restored, journalPath: deletionJournalPath(livePath) })));
  } else if (args[0] === '--new-deletion-journal' && args.length === 1) {
    const dbPath = runtimeEnv(process.env, 'DB_PATH'), sharedState = booleanEnv(process.env, 'SHARED_STATE') === true;
    process.umask(sharedState ? 0o007 : 0o077);
    if (!dbPath) throw new Error('Set explicit JUSTUP_DB_PATH.');
    // It also runs on a backup before its preparation, and leaves the live mark as it is.
    const store = openStore(dbPath, { sharedState, state: 'any' });
    try { startNewDeletionJournal({ db: store.db, path: deletionJournalPath(dbPath) }); } finally { store.close(); }
    console.log(JSON.stringify({ deletionJournal: 'new', earlierBackupsCovered: false }));
  } else if (args.length === 0) {
    const config = configFromEnv();
    process.umask(config.sharedState ? 0o007 : 0o077);
    if (!config.dbPath || !config.allowedOrigin) throw new Error('Set explicit JUSTUP_DB_PATH and JUSTUP_ORIGIN.');
    const application = await createConfiguredApplication({ config, logger: (event) => console.log(JSON.stringify(event)),
      report: (event) => console.error(JSON.stringify(event)) });
    const port = Number(runtimeEnv(process.env, 'PORT') ?? 8787);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid application port.');
    application.server.listen(port, '127.0.0.1');
    for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => { application.close().then(() => process.exit(0)); });
  } else throw new Error('Usage: node server/main.mjs [--create-database | --recreate-database [/volume/<file that says the site was open> /volume/set-aside-<time>] | --delete-set-aside /volume/set-aside-<time> | --prepare-restored-db /private/restored.sqlite | --new-deletion-journal]');
}
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try { await command(process.argv.slice(2)); }
  catch (error) { if (!reportRefusal(error)) throw error; }
}
