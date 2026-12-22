// Shared SQLite spend ledger for paid model providers. Every call reserves its
// upper bound before any network access and settles after it. Read before
// changing limits, settlement or owner deletion.
import { randomUUID } from 'node:crypto';

const DAY = 86_400_000;
const RETAINED_DAYS = 40; // longer than MONTH_WINDOW_DAYS, so pruning never drops a counted row
const SUBJECT_SCOPES = ['visitor', 'account'];
const LIMIT_KEYS = ['monthlyNanodollars', 'dailyNanodollars', 'visitorDailyNanodollars', 'accountDailyNanodollars'];
// Optional: per-workload daily limits, and a daily pool shared by every subject
// without full access (visitors, and accounts without a paid plan or free week).
const OPTIONAL_KEYS = ['workloadDailyNanodollars', 'sharedPoolDailyNanodollars'];
const WORKLOAD = /^[a-z][a-z0-9_]{0,31}$/u;
const amount = (v) => Number.isSafeInteger(v) && v > 0;
const tx = (db, fn) => { db.exec('BEGIN IMMEDIATE'); try { const v = fn(); db.exec('COMMIT'); return v; } catch (e) { db.exec('ROLLBACK'); throw e; } };

export class SpendError extends Error {
  constructor(code) { super(`Spend ledger: ${code}`); this.name = 'SpendError'; this.code = code; }
}

// UTC day number. The monthly limit covers a rolling window of this many UTC
// days ending today. A 31-day provider billing cycle that does not start at
// 00:00 UTC touches 32 UTC days, so any cycle of 31 days or less, whatever its
// reset day or time zone, stays within the window.
export const utcDay = (ms) => Math.floor(ms / DAY);
export const MONTH_WINDOW_DAYS = 32;

function checkedLimits(provider, limits) {
  const workloads = limits?.workloadDailyNanodollars ?? {};
  if (!/^[a-z][a-z0-9_]{0,31}$/u.test(provider) || !limits || typeof limits !== 'object'
      || Object.keys(limits).some((k) => !LIMIT_KEYS.includes(k) && !OPTIONAL_KEYS.includes(k)) || !LIMIT_KEYS.every((k) => amount(limits[k]))
      || limits.dailyNanodollars > limits.monthlyNanodollars
      || limits.visitorDailyNanodollars > limits.dailyNanodollars || limits.accountDailyNanodollars > limits.dailyNanodollars
      || (limits.sharedPoolDailyNanodollars !== undefined && (!amount(limits.sharedPoolDailyNanodollars) || limits.sharedPoolDailyNanodollars > limits.dailyNanodollars
        || limits.visitorDailyNanodollars > limits.sharedPoolDailyNanodollars || limits.accountDailyNanodollars > limits.sharedPoolDailyNanodollars))
      || !workloads || typeof workloads !== 'object' || Array.isArray(workloads)
      || Object.entries(workloads).some(([name, value]) => !WORKLOAD.test(name) || !amount(value) || value > limits.dailyNanodollars)) {
    throw new TypeError(`Invalid spend limits for ${provider}.`);
  }
  return { ...limits, workloadDailyNanodollars: { ...workloads } };
}

// The subject a spend counts against: a visitor, or an account that shares the pool
// unless it has full access.
export const spendSubject = (id, viewer) => ({ scope: viewer?.visitor ? 'visitor' : 'account', id, shared: viewer?.access?.fullAccess !== true });

// limits: {[provider]: {monthlyNanodollars, dailyNanodollars, visitorDailyNanodollars,
// accountDailyNanodollars, workloadDailyNanodollars?, sharedPoolDailyNanodollars?}}.
// A process that only deletes owner rows passes none. Spend of a shared subject is
// also counted in an anonymous 'shared_pool' row, which survives owner deletion.
export function createSpendLedger({ db, limits = {}, now = Date.now } = {}) {
  if (!db || typeof now !== 'function' || !limits || typeof limits !== 'object') throw new TypeError('A database is required.');
  const configured = new Map(Object.entries(limits).map(([provider, value]) => [provider, checkedLimits(provider, value)]));
  db.exec(`CREATE TABLE IF NOT EXISTS justup_model_spend (
    provider TEXT NOT NULL, day INTEGER NOT NULL, scope TEXT NOT NULL, scope_key TEXT NOT NULL, workload TEXT NOT NULL,
    calls INTEGER NOT NULL, reserved_nano INTEGER NOT NULL, settled_nano INTEGER NOT NULL,
    PRIMARY KEY(provider,day,scope,scope_key,workload)) STRICT;
    CREATE INDEX IF NOT EXISTS justup_model_spend_owner ON justup_model_spend(scope_key) WHERE scope<>'app';
    CREATE TABLE IF NOT EXISTS justup_model_spend_reservations (
    id TEXT PRIMARY KEY, provider TEXT NOT NULL, day INTEGER NOT NULL, workload TEXT NOT NULL,
    scope TEXT, scope_key TEXT, amount_nano INTEGER NOT NULL, created_at INTEGER NOT NULL,
    pooled INTEGER NOT NULL DEFAULT 0 CHECK(pooled IN (0,1))) STRICT;
    CREATE TABLE IF NOT EXISTS justup_model_spend_halts (
    provider TEXT PRIMARY KEY, reason TEXT NOT NULL, created_at INTEGER NOT NULL) STRICT;`);
  // Reservations made before the pool existed charged no pool.
  if (!db.prepare("SELECT 1 FROM pragma_table_info('justup_model_spend_reservations') WHERE name='pooled'").get()) {
    db.exec('ALTER TABLE justup_model_spend_reservations ADD COLUMN pooled INTEGER NOT NULL DEFAULT 0 CHECK(pooled IN (0,1))');
  }
  // No upper bound: if the clock steps back, rows dated after "today" still count.
  const spent = (provider, scope, key, fromDay) => db.prepare(`SELECT coalesce(sum(settled_nano+reserved_nano),0) AS n
    FROM justup_model_spend WHERE provider=? AND scope=? AND scope_key=? AND day>=?`).get(provider, scope, key, fromDay).n;
  const spentOn = (provider, workload, fromDay) => db.prepare(`SELECT coalesce(sum(settled_nano+reserved_nano),0) AS n
    FROM justup_model_spend WHERE provider=? AND scope='app' AND scope_key='' AND workload=? AND day>=?`).get(provider, workload, fromDay).n;
  const monthStart = (today) => today - (MONTH_WINDOW_DAYS - 1);
  const halted = (provider) => db.prepare('SELECT reason FROM justup_model_spend_halts WHERE provider=?').get(provider) ?? null;
  function limitsFor(provider) {
    const value = configured.get(provider);
    if (!value) throw new SpendError('budget_unavailable');
    return value;
  }
  function add(provider, day, scope, key, workload, calls, reserved, settled) {
    db.prepare(`INSERT INTO justup_model_spend VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(provider,day,scope,scope_key,workload)
      DO UPDATE SET calls=calls+excluded.calls,reserved_nano=reserved_nano+excluded.reserved_nano,settled_nano=settled_nano+excluded.settled_nano`)
      .run(provider, day, scope, key, workload, calls, reserved, settled);
  }
  function update(provider, day, scope, key, workload, reserved, settled) {
    // Owner rows are only updated, never recreated: a deleted owner stays deleted.
    db.prepare(`UPDATE justup_model_spend SET reserved_nano=reserved_nano+?,settled_nano=settled_nano+?
      WHERE provider=? AND day=? AND scope=? AND scope_key=? AND workload=?`).run(reserved, settled, provider, day, scope, key, workload);
  }
  // The first limit a new reservation would pass, or null. scope names it:
  // month, day, workload, shared_pool, or the subject's own 'visitor' or 'account'.
  function refusal(provider, value, { workload, subject, amountNanodollars }) {
    if (halted(provider)) return { code: 'budget_halted', scope: 'halt' };
    const today = utcDay(now()), exceeds = (used, limit) => used + amountNanodollars > limit;
    if (exceeds(spent(provider, 'app', '', monthStart(today)), value.monthlyNanodollars)) return { code: 'budget_exhausted', scope: 'month' };
    if (exceeds(spent(provider, 'app', '', today), value.dailyNanodollars)) return { code: 'budget_exhausted', scope: 'day' };
    const workloadLimit = value.workloadDailyNanodollars[workload];
    if (workloadLimit !== undefined && exceeds(spentOn(provider, workload, today), workloadLimit)) return { code: 'budget_exhausted', scope: 'workload' };
    if (pooled(value, subject) && exceeds(spent(provider, 'shared_pool', '', today), value.sharedPoolDailyNanodollars)) return { code: 'budget_exhausted', scope: 'shared_pool' };
    if (subject && exceeds(spent(provider, subject.scope, subject.id, today), value[`${subject.scope}DailyNanodollars`])) return { code: 'budget_exhausted', scope: subject.scope };
    return null;
  }
  // A visitor always shares the pool; an account does when it says so.
  const pooled = (value, subject) => value.sharedPoolDailyNanodollars !== undefined && (subject?.scope === 'visitor' || subject?.shared === true);
  function checkedRequest({ provider, workload, subject = null, amountNanodollars }) {
    if (typeof workload !== 'string' || !WORKLOAD.test(workload) || !amount(amountNanodollars)
        || (subject !== null && (!SUBJECT_SCOPES.includes(subject?.scope) || typeof subject.id !== 'string' || !subject.id || subject.id.length > 128
          || (subject.shared !== undefined && typeof subject.shared !== 'boolean')))) {
      throw new SpendError('invalid_request');
    }
    return { value: limitsFor(provider), request: { workload, subject, amountNanodollars } };
  }
  // Whether any app-wide room is left this UTC day and in the rolling month, and
  // no halt; with a workload, also room under that workload's daily limit.
  function status(provider, workload) {
    const value = configured.get(provider);
    if (!value) return { available: false, reason: 'budget_unavailable' };
    const refused = refusal(provider, value, { workload, subject: null, amountNanodollars: 1 });
    return refused ? { available: false, reason: refused.code } : { available: true, reason: null };
  }
  // Read-only: what reserve would refuse now, without reserving anything.
  function check(input) {
    const { value, request } = checkedRequest(input);
    return refusal(input.provider, value, request);
  }
  // subject: {scope:'visitor'|'account', id, shared?} or null for work done for nobody in particular.
  function reserve(input) {
    const { value, request } = checkedRequest(input), { provider } = input, { workload, subject, amountNanodollars } = request;
    return tx(db, () => {
      const refused = refusal(provider, value, request);
      if (refused) throw Object.assign(new SpendError(refused.code), { scope: refused.scope });
      const at = now(), today = utcDay(at);
      add(provider, today, 'app', '', workload, 1, amountNanodollars, 0);
      if (subject) add(provider, today, subject.scope, subject.id, workload, 1, amountNanodollars, 0);
      // The reservation records whether it charged the pool, so settlement undoes exactly that.
      const shared = pooled(value, subject);
      if (shared) add(provider, today, 'shared_pool', '', workload, 1, amountNanodollars, 0);
      const id = randomUUID();
      db.prepare('INSERT INTO justup_model_spend_reservations(id,provider,day,workload,scope,scope_key,amount_nano,created_at,pooled) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(id, provider, today, workload, subject?.scope ?? null, subject?.id ?? null, amountNanodollars, at, shared ? 1 : 0);
      return { id, amountNanodollars };
    });
  }
  // actualNanodollars null means no usable response: the full reservation is
  // spent. Usage above the reservation is recorded and halts the provider.
  function settle(id, actualNanodollars = null) {
    if (actualNanodollars !== null && !(Number.isSafeInteger(actualNanodollars) && actualNanodollars >= 0)) throw new SpendError('invalid_request');
    return tx(db, () => {
      const r = db.prepare('SELECT * FROM justup_model_spend_reservations WHERE id=?').get(id);
      if (!r) return { overrun: false };
      const settled = actualNanodollars ?? r.amount_nano, overrun = settled > r.amount_nano;
      update(r.provider, r.day, 'app', '', r.workload, -r.amount_nano, settled);
      if (r.scope && r.scope_key !== null) update(r.provider, r.day, r.scope, r.scope_key, r.workload, -r.amount_nano, settled);
      if (r.pooled === 1) update(r.provider, r.day, 'shared_pool', '', r.workload, -r.amount_nano, settled);
      db.prepare('DELETE FROM justup_model_spend_reservations WHERE id=?').run(id);
      if (overrun) db.prepare('INSERT OR IGNORE INTO justup_model_spend_halts VALUES(?,?,?)').run(r.provider, 'usage_overrun', now());
      return { overrun };
    });
  }
  // Stops a provider until an operator deletes the row; the first reason is kept.
  function halt(provider, reason) {
    if (typeof provider !== 'string' || typeof reason !== 'string' || !/^[a-z_]{1,40}$/u.test(reason)) throw new SpendError('invalid_request');
    db.prepare('INSERT OR IGNORE INTO justup_model_spend_halts VALUES(?,?,?)').run(provider, reason, now());
  }
  // Runs inside the caller's deletion transaction. App rows have no identity and stay.
  function deleteOwner(ownerId) {
    db.prepare(`DELETE FROM justup_model_spend WHERE scope IN ('visitor','account') AND scope_key=?`).run(ownerId);
    // The pooled flag stays, so a settling reservation still updates the anonymous pool row.
    db.prepare('UPDATE justup_model_spend_reservations SET scope_key=NULL WHERE scope_key=?').run(ownerId);
  }
  function cleanup() {
    const oldest = utcDay(now()) - RETAINED_DAYS;
    db.prepare('DELETE FROM justup_model_spend WHERE day<?').run(oldest);
    db.prepare('DELETE FROM justup_model_spend_reservations WHERE day<?').run(oldest);
  }
  return { status, check, reserve, settle, halt, deleteOwner, cleanup };
}
