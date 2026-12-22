// Runs the cleanup of the accounts and of every service once a minute, each on
// its own. Read when changing what a failing cleanup may stop or how it is shown.
const INTERVAL_MS = 60_000;
// Another process holds the write lock, for example the ingest. The work is tried
// again soon and counts as failing only when the lock is held for this long.
const LOCK_RETRY_MS = 5_000;
const LOCK_TOLERANCE_MS = 120_000;
const locked = (error) => error?.code === 'ERR_SQLITE_ERROR' && (error.errcode & 0xff) === 5;
// The message stays out: a parser can quote private text in it.
const describe = (error) => ({ error: error?.code ?? error?.name ?? 'unknown', ...(error?.errcode === undefined ? {} : { errcode: error.errcode }),
  at: /\/([\w-]+\.mjs:\d+)/u.exec(error?.stack ?? '')?.[1] ?? null });

export function createMaintenance({ auth, services, journal, now = Date.now, report = () => {} }) {
  let accountsClean = false, failing = new Set(), lockedSince = null, timer = null;
  const tell = (event) => { try { report(event); } catch { /* Reporting cannot stop the cleanup. */ } };
  function show(errors) {
    for (const [service, error] of errors) if (!failing.has(service)) tell({ event: 'maintenance_failed', service, ...describe(error) });
    for (const service of failing) if (!errors.has(service)) tell({ event: 'maintenance_recovered', service });
    failing = new Set(errors.keys());
  }
  // One pass. Returns the time until the next one.
  function run() {
    const errors = new Map();
    const attempt = (service, work) => {
      try {
        if (typeof work()?.then === 'function') throw new TypeError('A cleanup must be synchronous.');
      } catch (error) {
        if (locked(error)) throw error;
        if (!errors.has(service)) errors.set(service, error);
      }
    };
    try {
      if (typeof auth.cleanup === 'function') {
        attempt('accounts', () => auth.cleanup());
        accountsClean = !errors.has('accounts');
        for (const service of services) attempt(service.name ?? 'unnamed', () => service.cleanup?.());
      }
      for (const service of services) attempt(service.name ?? 'unnamed', () => service.refreshAvailability?.());
    } catch (error) {
      // Everything else would wait for the same lock, and block the process meanwhile.
      lockedSince ??= now();
      if (now() - lockedSince >= LOCK_TOLERANCE_MS) show(new Map([...[...failing].map((service) => [service, null]), ['database', error]]));
      return LOCK_RETRY_MS;
    }
    lockedSince = null;
    show(errors);
    // An unusable journal is shown by /health on its own; it stops only deletions while the API runs.
    journal.maintain();
    return INTERVAL_MS;
  }
  function start() { timer = setTimeout(start, run()); timer.unref(); }
  return { run, start, stop: () => clearTimeout(timer),
    // Sign-in and private processing take in new personal data only while expired
    // sessions and accounts can be removed. No other cleanup stops them.
    accountsClean: () => accountsClean,
    state: () => ({ ok: failing.size === 0, failing: [...failing].sort() }) };
}
