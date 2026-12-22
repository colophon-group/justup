// Compose the Justup API. Direct execution requires explicit isolated storage
// and build configuration; import createApplication to add reviewed feature services.
import { createServer } from 'node:http';
import { realpathSync, statSync } from 'node:fs';
import { isIPv4 } from 'node:net';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openStore } from './store.mjs';
import { SCHEMA_VERSION } from './schema.mjs';
import { LIVE_MARK, PREPARING_MARK, connectDatabase, reportRefusal, setMark, deletionJournalPath } from './database.mjs';
import { createDatabase } from './create-database.mjs';
import { createFeed } from './feed.mjs';
import { createTasks } from './tasks.mjs';
import { createHandler } from './http.mjs';
import { validatePolicyConfig,policyJson,policyScopes } from './policies.mjs';
import { runtimeEnv, booleanEnv, integerEnv } from './config.mjs';
import { validateTrustedIngressConfig } from './ingress.mjs';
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
  const feed = createFeed({ db: store.db, now, cursorSecret: config.cursorSecret, sweepTtlMs: config.sweepTtlMs, sourceTtlMs: config.sourceTtlMs });
  const tasks = createTasks({ db: store.db, now });
  let auth;
  const accessForAccount=id=>auth?.accessForAccount?.(id)??null;
  const visitorAvailability=()=>available()&&Object.values(policyScopes(config)).some(p=>p.reviewed);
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
    const journal = openDeletionJournal({ db: store.db, path: deletionJournalPath(path, { path: config.deletionJournalPath, sharedState: config.sharedState === true }), now, report });
    let maintenanceReady=false, logKeptSince=null, logReported=false;
    const { feed, tasks, services, auth } = await composeServices({ store, config, now, serviceFactories, authFactory,
      recordDeletion: journal.record, available: () => maintenanceReady, report });
    function maintainAuth() {
      try {
        if (typeof auth.cleanup !== 'function') return;
        const result = auth.cleanup();
        if (result && typeof result.then === 'function') throw new TypeError('Authentication cleanup must be synchronous.');
        for(const service of services)service.cleanup?.();
        maintenanceReady = true;
      } catch { maintenanceReady = false; }
      finally { for(const service of services)try{service.refreshAvailability?.();}catch{maintenanceReady=false;} }
      // An unusable journal is reported and shown by /health; it stops only deletions while the API runs.
      journal.maintain();
      for (const service of services) try {
        for (const id of service.terminatedAccounts?.() ?? []) try { auth.finishDeletion(id); } catch { /* This one is tried again; the others go on. */ }
      } catch { /* The next maintenance tries again. */ }
      // Last, so that a deletion finished just now leaves the log too.
      cutLog();
    }
    // Another process in the way is normal for minutes. After an hour the operator is told, once until it works again.
    function cutLog() {
      const reason = store.truncateLog(), kept = reason !== null, at = now();
      logKeptSince = kept ? logKeptSince ?? at : null;
      if (kept ? logReported || at - logKeptSince < 3_600_000 : !logReported) return;
      logReported = kept;
      try { report?.(kept ? { event: 'database_log_not_cut', since: new Date(logKeptSince).toISOString(), reason } : { event: 'database_log_cut' }); } catch { /* Reporting cannot stop maintenance. */ }
    }
    maintainAuth();
    const maintenanceTimer = setInterval(maintainAuth, 60_000); maintenanceTimer.unref();
    const handler = createHandler({ auth, feed, tasks, db: store.db, services,
      policyConfig:config,
      config: { ...config, authMaintenanceReady: () => maintenanceReady, deletionJournalState: journal.state }, now, logger });
    const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000, maxHeaderSize: 16_384 }, handler);
    server.keepAliveTimeout = 5000;
    server.maxRequestsPerSocket = 100;
    return { server, store, feed, tasks, auth, services, close: async () => {
      clearInterval(maintenanceTimer);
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
  const { createApiServices, createApiReadiness } = await import('./composition.mjs');
  return createApplication({ ...options, config: { ...configured, readiness: createApiReadiness({ config: configured, now: options.now ?? Date.now }) },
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
    for (const service of services) service.cleanup?.();
    // The spend ledger is now as old as the backup. Paid providers stay off until an
    // operator has compared each provider's console with the ledger and cleared the halt.
    // A halt inside the backup must not hide that.
    const ledger = createSpendLedger({ db: store.db });
    for (const provider of PAID_PROVIDERS) ledger.halt(provider, 'restored_database', { replace: true });
    setMark(store.db, LIVE_MARK);
    return { schemaVersion: SCHEMA_VERSION, deletionsRepeated: deletions.length, journalLastEntryAt: lastEntryAt === null ? null : new Date(lastEntryAt).toISOString(), subscriptionsPaused, sessionsInvalidated: true, remainingSessions: 0, sessionsDeleted,
      spendHalted: [...PAID_PROVIDERS] };
  } finally { store.close(); }
}
const storageFromEnv = env => ({ dbPath: runtimeEnv(env, 'DB_PATH'), sharedState: booleanEnv(env, 'SHARED_STATE'), deletionJournalPath: runtimeEnv(env, 'DELETION_JOURNAL_PATH') });
export function configFromEnv(env = process.env) {
  return validatePolicyConfig(validateTrustedIngressConfig({
    servicesEnabled: booleanEnv(env, 'SERVICES_ENABLED'), runnerStatusPath: runtimeEnv(env, 'RUNNER_STATUS_PATH'),
    ...storageFromEnv(env), allowedOrigin: runtimeEnv(env, 'ORIGIN'),
    allowInsecureLocalhost: booleanEnv(env, 'ALLOW_LOCAL_HTTP'),
    sessionTtlMs: integerEnv(env, 'SESSION_TTL_MS'), signInCodeKey: runtimeEnv(env, 'SIGN_IN_CODE_KEY'),
    privacyUrl: runtimeEnv(env, 'PRIVACY_URL'), usageUrl: runtimeEnv(env, 'USAGE_URL'), policyVersion: runtimeEnv(env, 'POLICY_VERSION'),
    policiesReviewed: booleanEnv(env, 'POLICIES_REVIEWED'),
    policyLocales: policyJson(runtimeEnv(env,'POLICY_LOCALES')), policyFallbacks: policyJson(runtimeEnv(env,'POLICY_FALLBACKS')),
    policyAssetProof: policyJson(runtimeEnv(env,'POLICY_ASSET_PROOF')),
    sourceCommit: runtimeEnv(env, 'SOURCE_COMMIT'), buildIdentity: runtimeEnv(env, 'BUILD_ID'),
    sweepTtlMs: integerEnv(env, 'SWEEP_TTL_MS'), sourceTtlMs: integerEnv(env, 'SOURCE_TTL_MS'),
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
  const [name, file] = args, { dbPath, sharedState, deletionJournalPath: path } = storageFromEnv(process.env);
  if (args.length) process.umask(sharedState ? 0o007 : 0o077);
  // These commands read only where the storage is, never the serving configuration or its secrets.
  if (args.length && !dbPath) throw new Error('Set explicit JUSTUP_DB_PATH.');
  if (name === '--create-database' && args.length === 1) {
    createDatabase(dbPath, { sharedState, deletionJournalPath: path });
    console.log(JSON.stringify({ database: 'created', schemaVersion: SCHEMA_VERSION }));
  } else if (name === '--prepare-restored-db' && args.length === 2) {
    const restored = resolve(file);
    if (restored === resolve(dbPath) || sameFile(restored, dbPath)) throw new Error('Use a separate restored application database file.');
    console.log(JSON.stringify(await prepareRestoredDatabase({ dbPath: restored, journalPath: deletionJournalPath(dbPath, { path, sharedState }) })));
  } else if (name === '--new-deletion-journal' && args.length === 1) {
    // It also runs on a backup before its preparation, and leaves the live mark as it is.
    const journalPath = deletionJournalPath(dbPath, { path, sharedState }), store = openStore(dbPath, { sharedState, state: 'copy' });
    let result;
    try { result = startNewDeletionJournal({ db: store.db, path: journalPath }); } finally { store.close(); }
    console.log(JSON.stringify({ deletionJournal: 'new', ...result, earlierBackupsCovered: false }));
  } else if (args.length === 0) {
    const config = configFromEnv();
    process.umask(config.sharedState ? 0o007 : 0o077);
    if (!config.dbPath || !config.allowedOrigin) throw new Error('Set explicit JUSTUP_DB_PATH and JUSTUP_ORIGIN.');
    const application = await createConfiguredApplication({ config, logger: (event) => console.log(JSON.stringify(event)),
      report: (event) => console.error(JSON.stringify(event)) });
    const port = Number(runtimeEnv(process.env, 'PORT') ?? 8787);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid application port.');
    const host = runtimeEnv(process.env, 'HOST') ?? '127.0.0.1';
    if (!isIPv4(host) || !host.startsWith('127.')) throw new Error('JUSTUP_HOST must be a loopback address (127.0.0.0/8).');
    application.server.listen(port, host);
    for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => { application.close().then(() => process.exit(0)); });
  } else throw new Error('Usage: node server/main.mjs [--create-database | --prepare-restored-db /private/restored.sqlite | --new-deletion-journal]');
}
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try { await command(process.argv.slice(2)); }
  catch (error) { if (!reportRefusal(error)) throw error; }
}
