// Shared SQLite spend ledger for paid model providers. Every call reserves its
// upper bound before any network access and settles after it. Read before
// changing limits, reader shares, settlement or owner deletion.
import { randomUUID } from 'node:crypto';
import { accessTier } from './entitlements.mjs';

const DAY = 86_400_000;
const RETAINED_DAYS = 40; // longer than MONTH_WINDOW_DAYS, so pruning never drops a counted row
const SUBJECT_SCOPES = ['visitor', 'account'];
const LIMIT_KEYS = ['monthlyNanodollars', 'dailyNanodollars', 'visitorDailyNanodollars', 'accountDailyNanodollars'];
// Optional: per-workload daily limits, and the part of the day kept for one workload.
const OPTIONAL_KEYS = ['workloadDailyNanodollars', 'heldBackDailyNanodollars'];
// The most of the month and of each daily limit, in percent, that readers of a tier
// may use together with every tier before it. Paid readers may use all of it.
const TIERS = ['open', 'trial', 'paid'];
const SHARE_PERCENT = Object.freeze({ open: 40, trial: 70 });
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

export const readerShare = (limitNanodollars, tier) => Math.floor(limitNanodollars * SHARE_PERCENT[tier] / 100);
// The subject a reader's spend counts against, from the reader's current access.
// live: whether the task that spends still runs. reserve asks it inside its own
// transaction, so a reader deleted meanwhile gets no new rows.
export const spendSubject = (id, viewer, live) => ({ scope: viewer?.visitor ? 'visitor' : 'account', id, tier: accessTier(viewer?.access), ...(live ? { live } : {}) });
// A visitor, or an account whose tier is missing, counts as 'open'.
const tierOf = (subject) => subject.scope === 'visitor' ? 'open' : subject.tier ?? 'open';

const total = (amounts) => Object.values(amounts).reduce((sum, n) => sum + n, 0);
const validAmounts = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.entries(value).every(([name, n]) => WORKLOAD.test(name) && amount(n));
function checkedLimits(provider, limits) {
  const workloads = limits?.workloadDailyNanodollars ?? {}, heldBack = limits?.heldBackDailyNanodollars ?? {};
  if (!/^[a-z][a-z0-9_]{0,31}$/u.test(provider) || !limits || typeof limits !== 'object'
      || Object.keys(limits).some((k) => !LIMIT_KEYS.includes(k) && !OPTIONAL_KEYS.includes(k)) || !LIMIT_KEYS.every((k) => amount(limits[k]))
      || limits.dailyNanodollars > limits.monthlyNanodollars
      || limits.visitorDailyNanodollars > limits.dailyNanodollars || limits.accountDailyNanodollars > limits.dailyNanodollars
      || !validAmounts(workloads) || Object.values(workloads).some((value) => value > limits.dailyNanodollars)
      || !validAmounts(heldBack) || total(heldBack) >= limits.dailyNanodollars) {
    throw new TypeError(`Invalid spend limits for ${provider}.`);
  }
  return { ...limits, workloadDailyNanodollars: { ...workloads }, heldBackDailyNanodollars: { ...heldBack } };
}

// limits: {[provider]: {monthlyNanodollars, dailyNanodollars, visitorDailyNanodollars,
// accountDailyNanodollars, workloadDailyNanodollars?, heldBackDailyNanodollars?}}.
// A process that only deletes owner rows passes none. Spend of 'open' and 'trial'
// readers is also counted in anonymous rows of those scopes, which survive owner
// deletion. heldBackDailyNanodollars names the part of the day that only that
// workload may use. What the workload spends beyond it comes off the rest before
// the reader shares are taken, and never out of the part left to paid readers.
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
    tier TEXT CHECK(tier IN ('open','trial'))) STRICT;
    CREATE INDEX IF NOT EXISTS justup_model_spend_reservations_owner ON justup_model_spend_reservations(scope_key) WHERE scope_key IS NOT NULL;
    CREATE TABLE IF NOT EXISTS justup_model_spend_halts (
    provider TEXT PRIMARY KEY, reason TEXT NOT NULL, created_at INTEGER NOT NULL) STRICT;`);
  // Ledgers from before the reader shares counted visitors in a 'visitor_pool' row. That spend belongs to 'open'.
  const hasColumn = (name) => Boolean(db.prepare("SELECT 1 FROM pragma_table_info('justup_model_spend_reservations') WHERE name=?").get(name));
  if (!hasColumn('tier')) tx(db, () => {
    if (hasColumn('tier')) return;
    db.exec("ALTER TABLE justup_model_spend_reservations ADD COLUMN tier TEXT CHECK(tier IN ('open','trial'))");
    if (!hasColumn('pooled')) return;
    db.exec(`UPDATE justup_model_spend_reservations SET tier='open' WHERE pooled=1;
      UPDATE justup_model_spend SET scope='open' WHERE scope='visitor_pool';
      ALTER TABLE justup_model_spend_reservations DROP COLUMN pooled;`);
  });
  // No upper bound: if the clock steps back, rows dated after "today" still count.
  const spent = (provider, scope, key, fromDay) => db.prepare(`SELECT coalesce(sum(settled_nano+reserved_nano),0) AS n
    FROM justup_model_spend WHERE provider=? AND scope=? AND scope_key=? AND day>=?`).get(provider, scope, key, fromDay).n;
  const spentOn = (provider, scope, workload, fromDay) => db.prepare(`SELECT coalesce(sum(settled_nano+reserved_nano),0) AS n
    FROM justup_model_spend WHERE provider=? AND scope=? AND scope_key='' AND workload=? AND day>=?`).get(provider, scope, workload, fromDay).n;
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
  // month, day, workload, or the subject's own 'visitor' or 'account'. For an
  // 'open' or 'trial' reader every daily limit of the app is the 'share' it
  // leaves them, and 'share_month' is their part of the rolling month.
  function refusal(provider, value, { workload, subject, amountNanodollars }) {
    if (halted(provider)) return { code: 'budget_halted', scope: 'halt' };
    const today = utcDay(now()), exceeds = (used, limit) => used + amountNanodollars > limit;
    if (exceeds(spent(provider, 'app', '', monthStart(today)), value.monthlyNanodollars)) return { code: 'budget_exhausted', scope: 'month' };
    const heldBack = value.heldBackDailyNanodollars, workloadLimit = value.workloadDailyNanodollars[workload];
    const spentBy = (tiers, fromDay) => tiers.reduce((sum, tier) => sum + spent(provider, tier, '', fromDay), 0);
    // The two windows with reader shares, and what the shares of one are taken from: its
    // limit without the held-back parts, or without what those workloads have spent (with
    // extra, for this workload) where that is more.
    const month = { limit: value.monthlyNanodollars, days: MONTH_WINDOW_DAYS, from: monthStart(today) };
    const day = { limit: value.dailyNanodollars, days: 1, from: today };
    const heldBackSpend = (name, { from }, extra) => spentOn(provider, 'app', name, from) + (name === workload ? extra : 0);
    const sharedBase = (window, extra = 0) => Object.entries(heldBack)
      .reduce((left, [name, part]) => left - Math.max(part * window.days, heldBackSpend(name, window, extra)), window.limit);
    // What the day leaves for work nothing is held back for, and what that work has used of it.
    const sharedDay = value.dailyNanodollars - total(heldBack);
    const sharedDaySpent = () => spent(provider, 'app', '', today) - Object.keys(heldBack).reduce((sum, name) => sum + spentOn(provider, 'app', name, today), 0);
    const limited = subject && tierOf(subject) !== 'paid' ? tierOf(subject) : null;
    // An 'open' reader needs room in both shares: 'open' spend counts in both, 'trial' spend only in the wider one.
    const shares = [['open', ['open']], ['trial', ['open', 'trial']]].filter(([, tiers]) => tiers.includes(limited));
    if (shares.some(([share, tiers]) => exceeds(spentBy(tiers, month.from), readerShare(sharedBase(month), share)))) return { code: 'budget_exhausted', scope: 'share_month' };
    const daily = (scope) => ({ code: 'budget_exhausted', scope: limited ? 'share' : scope });
    if (exceeds(spent(provider, 'app', '', today), value.dailyNanodollars)
        || (heldBack[workload] === undefined && exceeds(sharedDaySpent(), sharedDay))) return daily('day');
    if (workloadLimit !== undefined && exceeds(spentOn(provider, 'app', workload, today), workloadLimit)) return daily('workload');
    // Beyond its part, a held-back workload takes only what readers without paid access have left of their shares.
    const takesPaidPart = (window) => heldBack[workload] !== undefined
      && heldBackSpend(workload, window, amountNanodollars) > heldBack[workload] * window.days
      && spentBy(['open', 'trial'], window.from) > readerShare(sharedBase(window, amountNanodollars), 'trial');
    if (takesPaidPart(month)) return { code: 'budget_exhausted', scope: 'month' };
    if (takesPaidPart(day)) return daily('day');
    for (const [share, tiers] of shares) {
      if (exceeds(spentBy(tiers, today), readerShare(sharedBase(day), share))
          || (workloadLimit !== undefined && exceeds(tiers.reduce((sum, tier) => sum + spentOn(provider, tier, workload, today), 0), readerShare(workloadLimit, share)))) return daily('share');
    }
    if (subject && exceeds(spent(provider, subject.scope, subject.id, today), value[`${subject.scope}DailyNanodollars`])) return { code: 'budget_exhausted', scope: subject.scope };
    return null;
  }
  function checkedRequest({ provider, workload, subject = null, amountNanodollars }) {
    if (typeof workload !== 'string' || !WORKLOAD.test(workload) || !amount(amountNanodollars)
        || (subject !== null && (!SUBJECT_SCOPES.includes(subject?.scope) || typeof subject.id !== 'string' || !subject.id || subject.id.length > 128
          || (subject.tier !== undefined && !TIERS.includes(subject.tier)) || (subject.live !== undefined && typeof subject.live !== 'function')))) {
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
  // subject: spendSubject(id, viewer), or null for work done for nobody in particular.
  function reserve(input) {
    const { value, request } = checkedRequest(input), { provider } = input, { workload, subject, amountNanodollars } = request;
    return tx(db, () => {
      if (subject?.live && !subject.live()) throw new SpendError('task_ended');
      const refused = refusal(provider, value, request);
      if (refused) throw Object.assign(new SpendError(refused.code), { scope: refused.scope });
      const at = now(), today = utcDay(at);
      add(provider, today, 'app', '', workload, 1, amountNanodollars, 0);
      if (subject) add(provider, today, subject.scope, subject.id, workload, 1, amountNanodollars, 0);
      // The reservation keeps its tier, so settlement returns room to the share it was taken from.
      const tier = subject && tierOf(subject) !== 'paid' ? tierOf(subject) : null;
      if (tier) add(provider, today, tier, '', workload, 1, amountNanodollars, 0);
      const id = randomUUID();
      db.prepare('INSERT INTO justup_model_spend_reservations(id,provider,day,workload,scope,scope_key,amount_nano,created_at,tier) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(id, provider, today, workload, subject?.scope ?? null, subject?.id ?? null, amountNanodollars, at, tier);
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
      if (r.tier) update(r.provider, r.day, r.tier, '', r.workload, -r.amount_nano, settled);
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
    db.prepare(`DELETE FROM justup_model_spend WHERE scope<>'app' AND scope IN ('visitor','account') AND scope_key=?`).run(ownerId);
    // The tier stays, so a settling reservation still updates the anonymous share row.
    db.prepare('UPDATE justup_model_spend_reservations SET scope_key=NULL WHERE scope_key=?').run(ownerId);
  }
  function cleanup() {
    const oldest = utcDay(now()) - RETAINED_DAYS;
    db.prepare('DELETE FROM justup_model_spend WHERE day<?').run(oldest);
    db.prepare('DELETE FROM justup_model_spend_reservations WHERE day<?').run(oldest);
  }
  return { status, check, reserve, settle, halt, deleteOwner, cleanup };
}
