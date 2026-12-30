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
import { validateNoticeSet,validatePolicyConfig,policyJson,policyScopes } from './policies.mjs';
import { runtimeEnv, booleanEnv, integerEnv } from './config.mjs';
import { validateTrustedIngressConfig } from './ingress.mjs';
import { readRateLimits } from './rate-limit.mjs';
import { createMaintenance } from './maintenance.mjs';
import { createSpendLedger } from './spend-ledger.mjs';
import { JEV_PROVIDER } from './jev.mjs';
import { GEMINI_PROVIDER, readModelChoice, readModelLimits } from './gemini.mjs';
import { assertRestoredBillingSettled } from './restored-billing.mjs';
import { deletionsToReplay, openDeletionJournal, startNewDeletionJournal } from './deletion-journal.mjs';
import { createDeletion } from './deletion.mjs';
import { createPersonCheck } from './person-check.mjs';
import { createSignInCodes } from './sign-in-codes.mjs';
import { createFreeWeekRecords, validateFreeWeekConfig } from './free-week.mjs';
import { checkPlusOpening, settlePlusSale, statePlusOpening, validatePlusConfig } from './plus-sales.mjs';
import { expireRestoredVisitors } from './visitor.mjs';
import { createStripeBillingApi,stripeBillingFromEnv } from './stripe-billing.mjs';
import { createTermsAcceptance } from './terms-acceptance.mjs';

// Providers billed per call, whose spend the shared ledger limits.
const PAID_PROVIDERS = [JEV_PROVIDER, GEMINI_PROVIDER];

// Accounts and feature services over one open store. The API and restore
// preparation share them, so both delete through server/deletion.mjs.
async function composeServices({ store, config, now, serviceFactories, authFactory, recordDeletion, available, report, assertAccountDeletable = true, bindScope = true }) {
  const feed = createFeed({ db: store.db, now, cursorSecret: config.cursorSecret, currentTtlMs: config.currentTtlMs, sweepTtlMs: config.sweepTtlMs });
  const tasks = createTasks({ db: store.db, now });
  let auth, deletion;
  const accessForAccount=id=>auth?.accessForAccount?.(id)??null;
  const visitorAvailability=()=>available()&&Object.values(policyScopes(config)).some(p=>p.reviewed);
  const deleteRecord=(kind,id,options)=>deletion.deleteRecord(kind,id,options);
  const services = serviceFactories.flatMap((factory) => factory({ db: store.db, feed, tasks, config, now, accessForAccount,visitorAvailability,recordDeletion,deleteRecord }));
  services.push(createSignInCodes({db:store.db,config,now,mailReady:()=>config.readiness?.().capabilities?.signInCodes===true}));
  const freeWeeks=createFreeWeekRecords({db:store.db,config,now,report});services.push(freeWeeks);
  services.push(createPersonCheck({config,now,report,browsersOf:email=>auth.browsersOf(email)}));
  const terms=createTermsAcceptance({db:store.db,config,now});
  const billing=createStripeBillingApi({db:store.db,tasks,config,now,report,terms,recordDeletion,bindScope,
    availability:()=>config.readiness?.().capabilities?.stripeBilling===true,processingAvailability:visitorAvailability});
  services.push(billing);
  if (services.some((s) => !s || typeof s.then === 'function')) throw new TypeError('Service factories must synchronously return services.');
  const byName = name => services.find(service => service.name === name);
  deletion = createDeletion({
    db: store.db, now, recordDeletion, tasks, billing, feed,
    companies: byName('companies'), visitor: byName('visitors'),
    records: byName('product_records'), readingPreferences: byName('reading_preferences'),
    visitorRetireMs: config.visitor?.ttlMs, assertBillingReady: assertAccountDeletable,
  });
  const createAuth = authFactory ?? (await import('./auth.mjs')).createAuth;
  auth = createAuth({ db: store.db, config, now, terms, freeWeeks, recordDeletion,
    deleteAccountData: ownerId => deletion.deleteRecord('account', ownerId, { journal: false }),
    deleteAccountRecord: (ownerId, options) => deletion.deleteRecord('account', ownerId, options),
    beforeAccountDelete:billing.prepareDeletion,
    onAccountClosed: ownerId => { tasks.cancelOwner(ownerId, { keepBilling: true }); billing.closeAccount(ownerId); },
    startClosingDeletion: ownerId => billing.startAccountDeletion(ownerId),
    onAccessTransition:data=>{try{byName('product_records')?.observe(data);}catch{}} });
  return { feed, tasks, services, auth, deletion };
}
export async function createApplication({ config = {}, now = Date.now, serviceFactories = [], authFactory, logger, report } = {}) {
  validateTrustedIngressConfig(config);
  validatePolicyConfig(config);
  const path = config.dbPath ?? ':memory:';
  const store = openStore(path, { sharedState: config.sharedState === true });
  try {
    assertRestoredBillingSettled(store.db);
    const journal = openDeletionJournal({ db: store.db, path: deletionJournalPath(path, { path: config.deletionJournalPath, sharedState: config.sharedState === true }), now, report });
    let maintenance = null;
    const { feed, tasks, services, auth, deletion } = await composeServices({ store, config, now, serviceFactories, authFactory,
      recordDeletion: journal.record, available: () => maintenance?.accountsClean() === true, report });
    settlePlusSale({ db: store.db, config, now, report });
    const ledger = createSpendLedger({ db: store.db, now });
    maintenance = createMaintenance({ auth, tasks, services, journal, db: store.db, halts: ledger.halts, truncateLog: store.truncateLog, now, report });
    maintenance.start();
    // A halt of a provider that the runner does not use stops nothing.
    const spendOk = () => { const used = config.paidProviders?.() ?? null; return !ledger.halts().some((halt) => used === null || used.includes(halt.provider)); };
    const handler = createHandler({ auth, feed, tasks, db: store.db, services,
      policyConfig:config,
      config: { ...config, authMaintenanceReady: maintenance.accountsClean,
        // Public, so it says only whether to look; the names are in the log. The journal also says how long a damaged one stays.
        operations: () => ({ deletionJournal: journal.state(), maintenance: { ok: maintenance.state().ok }, spend: { ok: spendOk() } }) }, now, logger });
    const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000, connectionsCheckingInterval: 5000, maxHeaderSize: 16_384 }, handler);
    server.keepAliveTimeout = 5000;
    server.maxRequestsPerSocket = 100;
    return { server, store, feed, tasks, auth, services, deletion, maintenance, close: async () => {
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
// confirms it, records when Plus opened, which the backup may not know, and clears
// short-lived private rows. `plusOpenedAt` is null when Plus has never opened. The
// first write marks the copy as being prepared and the last as live, so one that was
// cut off neither starts nor is prepared again. With `sharedState` the services share
// the file through its group, as they share the live one.
export async function prepareRestoredDatabase({ dbPath, journalPath, plusOpenedAt, sharedState = false, now = Date.now } = {}) {
  if (typeof dbPath !== 'string' || dbPath === ':memory:') throw new Error('Use an existing restored application database file.');
  const copy = connectDatabase(dbPath, { state: 'copy' });
  let deletions, lastEntryAt;
  try {
    // Before the first write, so that a backup refused for its journal or opening date can be prepared later.
    ({ deletions, lastEntryAt } = deletionsToReplay({ db: copy, path: journalPath }));
    checkPlusOpening({ db: copy, plusOpenedAt, now });
    setMark(copy, PREPARING_MARK);
  } finally { copy.close(); }
  const store = openStore(dbPath, { sharedState, state: 'preparing' });
  try {
    const plusOpening = statePlusOpening({ db: store.db, plusOpenedAt, now });
    const { createApiServices } = await import('./composition.mjs');
    // The live account's subscription was ended before its deletion was recorded.
    const { tasks, services, auth, deletion } = await composeServices({ store, config: { dbPath }, now, serviceFactories: [createApiServices],
      recordDeletion: () => {}, available: () => false, assertAccountDeletable: false, bindScope: false });
    // First, so that an interrupted preparation leaves no usable session or paid access.
    const { sessionsDeleted } = auth.invalidateAllSessions();
    expireRestoredVisitors(store.db);
    const subscriptionsPaused = services.reduce((sum, service) => sum + (service.pauseRestoredSubscriptions?.() ?? 0), 0);
    store.transaction(() => { for (const { kind, id, at, postings } of deletions) deletion.deleteRecord(kind, id, { journal: false, replay: true, at, postings }); });
    // The spend ledger is now as old as the backup. Paid providers stay off until an
    // operator has compared each provider's console with the ledger and cleared the halt.
    // A halt inside the backup must not hide that.
    const ledger = createSpendLedger({ db: store.db });
    for (const provider of PAID_PROVIDERS) ledger.halt(provider, 'restored_database', { replace: true });
    tasks.cleanup();
    for (const service of services) service.cleanup?.();
    setMark(store.db, LIVE_MARK);
    return { schemaVersion: SCHEMA_VERSION, deletionsRepeated: deletions.length, journalLastEntryAt: lastEntryAt === null ? null : new Date(lastEntryAt).toISOString(), subscriptionsPaused, sessionsInvalidated: true, remainingSessions: 0, sessionsDeleted,
      spendHalted: [...PAID_PROVIDERS], plusOpening };
  } finally { store.close(); }
}
const storageFromEnv = env => ({ dbPath: runtimeEnv(env, 'DB_PATH'), sharedState: booleanEnv(env, 'SHARED_STATE'), deletionJournalPath: runtimeEnv(env, 'DELETION_JOURNAL_PATH') });
export function configFromEnv(env = process.env) {
  const config = validateNoticeSet(validateFreeWeekConfig(validatePolicyConfig(validateTrustedIngressConfig({
    servicesEnabled: booleanEnv(env, 'SERVICES_ENABLED'), runnerStatusPath: runtimeEnv(env, 'RUNNER_STATUS_PATH'),
    ...storageFromEnv(env), allowedOrigin: runtimeEnv(env, 'ORIGIN'),
    allowInsecureLocalhost: booleanEnv(env, 'ALLOW_LOCAL_HTTP'),
    signInCodeKey: runtimeEnv(env, 'SIGN_IN_CODE_KEY'),
    freeWeekKey: runtimeEnv(env, 'FREE_WEEK_KEY'), freeWeekPreviousKey: runtimeEnv(env, 'FREE_WEEK_PREVIOUS_KEY'),
    privacyUrl: runtimeEnv(env, 'PRIVACY_URL'), usageUrl: runtimeEnv(env, 'USAGE_URL'), policyVersion: runtimeEnv(env, 'POLICY_VERSION'),
    policiesReviewed: booleanEnv(env, 'POLICIES_REVIEWED'),
    policyLocales: policyJson(runtimeEnv(env,'POLICY_LOCALES')), policyFallbacks: policyJson(runtimeEnv(env,'POLICY_FALLBACKS')),
    policyAssetProof: policyJson(runtimeEnv(env,'POLICY_ASSET_PROOF')),
    sourceCommit: runtimeEnv(env, 'SOURCE_COMMIT'), buildIdentity: runtimeEnv(env, 'BUILD_ID'),
    currentTtlMs: integerEnv(env, 'CURRENT_TTL_MS'), sweepTtlMs: integerEnv(env, 'SWEEP_TTL_MS'),
    csrfSecret: runtimeEnv(env, 'CSRF_SECRET'), cursorSecret: runtimeEnv(env, 'CURSOR_SECRET'),
    trustedIngressSecret: runtimeEnv(env, 'TRUSTED_INGRESS_SECRET'),
    stripeBilling:stripeBillingFromEnv(env), plusOnSale: booleanEnv(env, 'PLUS_ON_SALE'), plusOpenedAt: runtimeEnv(env, 'PLUS_OPENED_AT'), rateLimits: readRateLimits(env),
    // The same limits the runner enforces, so a search it would refuse fails at submission.
    modelLimits: readModelLimits(env), modelChoice: readModelChoice(env),
  }, { secretRequired: true }))));
  // Whoever can sign in for the first time gets a free week, so its record must be kept from then on.
  if (config.signInCodeKey !== undefined && config.freeWeekKey === undefined) throw new TypeError('Signing in needs a free-week key.');
  validatePlusConfig(config);
  return config;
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
  } else if (name === '--prepare-restored-db' && args.length === 4 && args[2] === '--plus-opened-at') {
    const restored = resolve(file);
    if (restored === resolve(dbPath) || sameFile(restored, dbPath)) throw new Error('Use a separate restored application database file.');
    console.log(JSON.stringify(await prepareRestoredDatabase({ dbPath: restored, journalPath: deletionJournalPath(dbPath, { path, sharedState }), sharedState,
      plusOpenedAt: args[3] === 'never' ? null : args[3] })));
  } else if (name === '--new-deletion-journal' && args.length === 1) {
    // It also runs on a backup before its preparation, and leaves the live mark as it is.
    const journalPath = deletionJournalPath(dbPath, { path, sharedState }), store = openStore(dbPath, { sharedState, state: 'any' });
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
  } else throw new Error('Usage: node server/main.mjs [--create-database | --prepare-restored-db /private/restored.sqlite --plus-opened-at 2027-01-15T08:00:00Z|never | --new-deletion-journal]');
}
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try { await command(process.argv.slice(2)); }
  catch (error) { if (!reportRefusal(error)) throw error; }
}
