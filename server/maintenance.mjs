// Runs the cleanup of the accounts and of every service once a minute, each on
// its own. Read when changing what a failing cleanup may stop or how it is shown.
import { errorFacts } from './error-facts.mjs';
import { databaseBusy } from './store.mjs';

const INTERVAL_MS = 60_000;
// Another process holds the write lock, for example the ingest. The work is tried
// again soon and counts as failing only when the lock is held for this long.
const LOCK_RETRY_MS = 5_000;
const LOCK_TOLERANCE_MS = 120_000;
// Another process in the way of emptying the write-ahead log is normal for minutes.
const LOG_TOLERANCE_MS = 3_600_000;
// For a request that tidies up on its way: what a cleanup removes is refused by its
// date whether or not it is erased yet, so a failing cleanup never fails the request.
export function tidy(cleanup) { try { cleanup(); } catch { /* The next pass repeats and reports it. */ } }

export function createMaintenance({ auth, tasks = null, services, journal, db = null, halts = () => [], truncateLog = () => null, now = Date.now, report = () => {} }) {
  let accountsClean = false, failing = new Set(), lockedSince = null, timer = null, halted = new Set(), logKeptSince = null, logReported = false;
  const tell = (event) => { try { report(event); } catch { /* Reporting cannot stop the cleanup. */ } };
  function show(errors) {
    for (const [service, error] of errors) if (!failing.has(service)) tell({ event: 'maintenance_failed', service, ...errorFacts(error) });
    for (const service of failing) if (!errors.has(service)) tell({ event: 'maintenance_recovered', service });
    failing = new Set(errors.keys());
  }
  // A halted provider stays off until an operator clears it, so each halt is told once.
  function tellHalts() {
    const current = new Map(halts().map((halt) => [`${halt.provider} ${halt.since}`, halt]));
    for (const [key, halt] of current) if (!halted.has(key)) tell({ event: 'provider_halted', ...halt });
    halted = new Set(current.keys());
  }
  function cutLog() {
    const reason = truncateLog(), kept = reason !== null, at = now();
    logKeptSince = kept ? logKeptSince ?? at : null;
    if (kept ? logReported || at - logKeptSince < LOG_TOLERANCE_MS : !logReported) return;
    logReported = kept;
    tell(kept ? { event: 'database_log_not_cut', since: new Date(logKeptSince).toISOString(), reason } : { event: 'database_log_cut' });
  }
  // One pass. Returns the time until the next one. It never waits for a lock,
  // because this process answers nobody meanwhile.
  function run() {
    if (!db) return pass();
    const { timeout } = db.prepare('PRAGMA busy_timeout').get();
    db.exec('PRAGMA busy_timeout = 0');
    try { return pass(); } finally { db.exec(`PRAGMA busy_timeout = ${timeout}`); }
  }
  function pass() {
    const errors = new Map();
    const attempt = (service, work) => {
      try {
        if (typeof work()?.then === 'function') throw new TypeError('A cleanup must be synchronous.');
      } catch (error) {
        if (databaseBusy(error)) throw error;
        if (!errors.has(service)) errors.set(service, error);
      }
    };
    try {
      if (typeof auth.cleanup === 'function') {
        attempt('accounts', () => auth.cleanup());
        accountsClean = !errors.has('accounts');
        // Finished task records go after 30 days whether or not new work arrives.
        if (tasks) attempt('tasks', () => tasks.cleanup());
        for (const service of services) attempt(service.name ?? 'unnamed', () => service.cleanup?.());
      }
      for (const service of services) attempt(service.name ?? 'unnamed', () => service.refreshAvailability?.());
      attempt('spend_ledger', tellHalts);
      // An unusable journal is shown by /health on its own; it stops only deletions while the API runs.
      attempt('deletion_journal', () => journal.maintain());
      // Deletions that waited for the end of a subscription, each on its own.
      for (const service of services) attempt('account_deletions', () => {
        for (const id of service.terminatedAccounts?.() ?? []) attempt('account_deletions', () => { auth.finishDeletion(id); });
      });
      // Last, so that a deletion finished just now leaves the log too.
      cutLog();
    } catch (error) {
      // Everything else would wait for the same lock, and block the process meanwhile.
      lockedSince ??= now();
      if (now() - lockedSince >= LOCK_TOLERANCE_MS) show(new Map([...[...failing].map((service) => [service, null]), ['database', error]]));
      return LOCK_RETRY_MS;
    }
    lockedSince = null;
    show(errors);
    return INTERVAL_MS;
  }
  function start() { timer = setTimeout(start, run()); timer.unref(); }
  return { run, start, stop: () => clearTimeout(timer),
    // Sign-in and private processing take in new personal data only while expired
    // sessions can be removed. No other cleanup stops them.
    accountsClean: () => accountsClean,
    state: () => ({ ok: failing.size === 0, failing: [...failing].sort() }) };
}
