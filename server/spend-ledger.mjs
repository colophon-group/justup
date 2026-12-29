// Shared SQLite spend ledger for paid model providers. Every call reserves its
// upper bound before any network access and settles after it. Read before
// changing limits, reader shares, settlement or owner deletion.
import { createHmac, randomUUID } from 'node:crypto';
import { mailboxOf } from './account-provider-clients.mjs';
import { accessTier } from './entitlements.mjs';

const DAY = 86_400_000;
const RETAINED_DAYS = 40; // longer than MONTH_WINDOW_DAYS, so pruning never drops a counted row
const SUBJECT_SCOPES = ['visitor', 'account'];
const validKey = (value) => typeof value === 'string' && /^[\x21-\x7e]{32,512}$/.test(value);
const LIMIT_KEYS = ['monthlyNanodollars', 'dailyNanodollars', 'visitorDailyNanodollars', 'accountDailyNanodollars'];
// Optional: per-workload daily limits, the part of the day kept for one workload, and
// whether a day's limit follows the month (dayAllowance).
const OPTIONAL_KEYS = ['workloadDailyNanodollars', 'heldBackDailyNanodollars', 'pacedByMonth'];
// The most of the month and of each daily limit, in percent, that readers of a tier
// may use together with every tier before it. Paid readers may use all of it.
const TIERS = ['open', 'trial', 'paid'];
const SHARE_PERCENT = Object.freeze({ open: 40, trial: 70 });
// One reader without paid access may use a quarter of a workload's share of the day.
const READER_PART = 4;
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

// What every day may cost at least when the limits are paced by the month: what a day at the
// daily limit leaves of the month, spread over the other days of the window.
export const leastDay = ({ monthlyNanodollars, dailyNanodollars }) => Math.min(dailyNanodollars, Math.floor((monthlyNanodollars - dailyNanodollars) / (MONTH_WINDOW_DAYS - 1)));
// What today may cost under paced limits: the daily limit, or less when earlier spend would
// otherwise leave a later day of the same window less than leastDay. So quiet days raise it,
// a full window costs exactly the monthly limit, and no day is left without room.
// spentBefore(days) is the spend of that many days before today.
function dayAllowance(limits, spentBefore) {
  const least = leastDay(limits);
  let most = limits.dailyNanodollars;
  for (let days = 1; days < MONTH_WINDOW_DAYS; days++) {
    most = Math.min(most, limits.monthlyNanodollars - (MONTH_WINDOW_DAYS - 1 - days) * least - spentBefore(days));
  }
  return Math.max(most, least);
}

export const readerShare = (limitNanodollars, tier) => Math.floor(limitNanodollars * SHARE_PERCENT[tier] / 100);
// Whether an error status means the provider turned the request away before running it.
// Only then does it cost nothing; after a 408 or any other 5xx the model may have
// worked, so the whole reservation counts, as for a lost reply.
export const turnedAway = (status) => status === 503 || status === 529 || (status >= 400 && status < 500 && status !== 408);
// The subject a reader's spend counts against, from the reader's current access.
// live: whether the task that spends still runs. reserve asks it inside its own
// transaction, so a reader deleted meanwhile gets no new rows.
export const spendSubject = (id, viewer, live) => ({ scope: viewer?.visitor ? 'visitor' : 'account', id, tier: accessTier(viewer?.access),
  ...(!viewer?.visitor && typeof viewer?.account?.email === 'string' ? { email: viewer.account.email } : {}), ...(live ? { live } : {}) });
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
      || ![undefined, true].includes(limits.pacedByMonth) || (limits.pacedByMonth && (Object.keys(workloads).length || Object.keys(heldBack).length))
      || !validAmounts(workloads) || Object.values(workloads).some((value) => value > limits.dailyNanodollars)
      || !validAmounts(heldBack) || total(heldBack) >= limits.dailyNanodollars || total(heldBack) * MONTH_WINDOW_DAYS >= limits.monthlyNanodollars) {
    throw new TypeError(`Invalid spend limits for ${provider}.`);
  }
  return { ...limits, workloadDailyNanodollars: { ...workloads }, heldBackDailyNanodollars: { ...heldBack } };
}

// limits: {[provider]: {monthlyNanodollars, dailyNanodollars, visitorDailyNanodollars,
// accountDailyNanodollars, workloadDailyNanodollars?, heldBackDailyNanodollars?, pacedByMonth?}}.
// A process that only deletes owner rows or manages halts passes none. Spend of 'open' and 'trial'
// readers is also counted in anonymous rows of those scopes, which survive owner
// deletion. heldBackDailyNanodollars names the part of the day, and
// for each day of the window the part of the month, that only that workload may
// use. What the workload spends beyond it comes off the rest before
// the reader shares are taken, and never out of the part left to paid readers.
// openedAt: required when limits are passed; returns when Plus first went on sale, or null.
// It is asked at every request, because the date can be stored after this process started.
// Until then nobody can pay, so accounts may use the whole limit and their spend is in no share;
// visitors keep theirs.
// mailboxKey: optional key for daily per-mailbox accounting of account spend.
// When present, account spend is also recorded under a day-salted keyed hash of
// mailboxOf(email) (scope 'mailbox'), which survives account deletion until
// 00:00 UTC and is removed by cleanup once the UTC day ends.
export function createSpendLedger({ db, limits = {}, now = Date.now, openedAt, mailboxKey } = {}) {
  if (!db || typeof now !== 'function' || !limits || typeof limits !== 'object') throw new TypeError('A database is required.');
  const configured = new Map(Object.entries(limits).map(([provider, value]) => [provider, checkedLimits(provider, value)]));
  if (configured.size && typeof openedAt !== 'function') throw new TypeError('An opening-date reader is required with spend limits.');
  if (openedAt !== undefined && typeof openedAt !== 'function') throw new TypeError('Invalid opening-date reader.');
  if (mailboxKey !== undefined && !validKey(mailboxKey)) throw new TypeError('Invalid mailbox key.');
  db.exec(`CREATE TABLE IF NOT EXISTS justup_model_spend (
    provider TEXT NOT NULL, day INTEGER NOT NULL, scope TEXT NOT NULL, scope_key TEXT NOT NULL, workload TEXT NOT NULL,
    calls INTEGER NOT NULL, reserved_nano INTEGER NOT NULL, settled_nano INTEGER NOT NULL,
    PRIMARY KEY(provider,day,scope,scope_key,workload)) STRICT;
    CREATE INDEX IF NOT EXISTS justup_model_spend_owner ON justup_model_spend(scope_key) WHERE scope<>'app';
    CREATE TABLE IF NOT EXISTS justup_model_spend_reservations (
    id TEXT PRIMARY KEY, provider TEXT NOT NULL, day INTEGER NOT NULL, workload TEXT NOT NULL,
    scope TEXT, scope_key TEXT, amount_nano INTEGER NOT NULL, created_at INTEGER NOT NULL,
    tier TEXT CHECK(tier IN ('open','trial')), mailbox_key TEXT) STRICT;
    CREATE INDEX IF NOT EXISTS justup_model_spend_reservations_owner ON justup_model_spend_reservations(scope_key) WHERE scope_key IS NOT NULL;
    CREATE TABLE IF NOT EXISTS justup_model_spend_halts (
    provider TEXT PRIMARY KEY, reason TEXT NOT NULL, created_at INTEGER NOT NULL) STRICT;`);
  let emailStatement = null;
  function accountEmail(id) {
    if (!emailStatement) {
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='auth_accounts'").get()) return null;
      emailStatement = db.prepare('SELECT email FROM auth_accounts WHERE id=?');
    }
    return emailStatement.get(id)?.email ?? null;
  }
  const mailboxHash = (day, email) => createHmac('sha256', mailboxKey).update(`spend-mailbox:${day}:${mailboxOf(email)}`).digest('hex');
  function mailboxKeyOf(subject, day) {
    if (mailboxKey === undefined || subject?.scope !== 'account') return null;
    const email = accountEmail(subject.id) ?? subject.email ?? null;
    return email === null ? null : mailboxHash(day, email);
  }
  // No upper bound: if the clock steps back, rows dated after "today" still count.
  const spent = (provider, scope, key, fromDay) => db.prepare(`SELECT coalesce(sum(settled_nano+reserved_nano),0) AS n
    FROM justup_model_spend WHERE provider=? AND scope=? AND scope_key=? AND day>=?`).get(provider, scope, key, fromDay).n;
  const spentOn = (provider, scope, workload, fromDay, key = '') => db.prepare(`SELECT coalesce(sum(settled_nano+reserved_nano),0) AS n
    FROM justup_model_spend WHERE provider=? AND scope=? AND scope_key=? AND workload=? AND day>=?`).get(provider, scope, key, workload, fromDay).n;
  const opened = () => { const at = openedAt(); return at !== null && now() >= at; };
  // The tier whose share a subject's spend is taken from, or null for the whole limit.
  const shareOf = (subject) => !subject || tierOf(subject) === 'paid' || (subject.scope === 'account' && !opened()) ? null : tierOf(subject);
  const monthStart = (today) => today - (MONTH_WINDOW_DAYS - 1);
  // Spend of these scopes on the given number of days before today.
  const spentBefore = (provider, scopes, today) => {
    const rows = db.prepare(`SELECT day, sum(settled_nano+reserved_nano) AS n FROM justup_model_spend
      WHERE provider=? AND scope IN (SELECT value FROM json_each(?)) AND scope_key='' AND day BETWEEN ? AND ? GROUP BY day`)
      .all(provider, JSON.stringify(scopes), monthStart(today), today - 1);
    return (days) => rows.reduce((sum, row) => row.day >= today - days ? sum + row.n : sum, 0);
  };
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
  // leaves them, and 'share_month' is their part of the rolling month. Before Plus is
  // on sale only visitors have a share, which is 'visitors' or 'visitors_month', and
  // everything else goes by 'day' and 'month'. Under paced limits a month is named only when the next UTC day has
  // no room in it either; otherwise the refusal ends with the day. Their own
  // part of the share refuses once it is used up: a lookup reserves more than the
  // whole part, so the last request may pass it.
  function refusal(provider, value, { workload, subject, amountNanodollars }) {
    if (halted(provider)) return { code: 'budget_halted', scope: 'halt' };
    const today = utcDay(now()), exceeds = (used, limit) => used + amountNanodollars > limit;
    const heldBack = value.heldBackDailyNanodollars, workloadLimit = value.workloadDailyNanodollars[workload];
    const spentBy = (tiers, fromDay) => tiers.reduce((sum, tier) => sum + spent(provider, tier, '', fromDay), 0);
    // The two windows with reader shares, and what the shares of one are taken from: its
    // limit without the held-back parts, or without what those workloads have spent (with
    // extra, for this workload) where that is more.
    const month = { limit: value.monthlyNanodollars, days: MONTH_WINDOW_DAYS, from: monthStart(today) };
    const day = { limit: value.pacedByMonth ? dayAllowance(value, spentBefore(provider, ['app'], today)) : value.dailyNanodollars, days: 1, from: today };
    const heldBackSpend = (name, { from }, extra) => spentOn(provider, 'app', name, from) + (name === workload ? extra : 0);
    const sharedBase = (window, extra = 0) => Object.entries(heldBack)
      .reduce((left, [name, part]) => left - Math.max(part * window.days, heldBackSpend(name, window, extra)), window.limit);
    // Whether a window is full: all of it, or for work nothing is held back for, what the held-back parts leave.
    const full = (window) => {
      const used = spent(provider, 'app', '', window.from);
      return exceeds(used, window.limit) || (heldBack[workload] === undefined
        && exceeds(used - Object.keys(heldBack).reduce((sum, name) => sum + spentOn(provider, 'app', name, window.from), 0), window.limit - total(heldBack) * window.days));
    };
    const limited = shareOf(subject), named = limited && opened();
    // An 'open' reader needs room in both shares: 'open' spend counts in both, 'trial' spend only in the wider one.
    const shares = [['open', ['open']], ['trial', ['open', 'trial']]].filter(([, tiers]) => tiers.includes(limited));
    // What a month's window has no room in: the whole month, a reader share of it, or nothing.
    const monthRefusal = (window) => full(window) ? 'month'
      : shares.some(([share, tiers]) => exceeds(spentBy(tiers, window.from), readerShare(sharedBase(window), share))) ? 'share' : null;
    const daily = (scope) => ({ code: 'budget_exhausted', scope: named ? 'share' : limited && scope === 'share' ? 'visitors' : scope });
    const spentMonth = monthRefusal(month);
    if (spentMonth) {
      const later = value.pacedByMonth ? monthRefusal({ ...month, from: month.from + 1 }) : spentMonth;
      if (!later) return daily(spentMonth === 'month' ? 'day' : 'share');
      return { code: 'budget_exhausted', scope: later === 'month' ? 'month' : named ? 'share_month' : 'visitors_month' };
    }
    if (full(day)) return daily('day');
    if (workloadLimit !== undefined && exceeds(spentOn(provider, 'app', workload, today), workloadLimit)) return daily('workload');
    // Beyond its part, a held-back workload takes only what readers without paid access have left of their shares.
    const takesPaidPart = (window) => heldBack[workload] !== undefined
      && heldBackSpend(workload, window, amountNanodollars) > heldBack[workload] * window.days
      && spentBy(['open', 'trial'], window.from) > readerShare(sharedBase(window, amountNanodollars), 'trial');
    if (takesPaidPart(month)) return { code: 'budget_exhausted', scope: 'month' };
    if (takesPaidPart(day)) return daily('day');
    // A share of a paced day is paced by its own part of the month, so that readers who use it up daily keep it.
    const pacedShare = (share, tiers) => value.pacedByMonth ? dayAllowance({ monthlyNanodollars: readerShare(value.monthlyNanodollars, share),
      dailyNanodollars: readerShare(value.dailyNanodollars, share) }, spentBefore(provider, tiers, today)) : Infinity;
    for (const [share, tiers] of shares) {
      if (exceeds(spentBy(tiers, today), Math.min(readerShare(sharedBase(day), share), pacedShare(share, tiers)))
          || (workloadLimit !== undefined && exceeds(tiers.reduce((sum, tier) => sum + spentOn(provider, tier, workload, today), 0), readerShare(workloadLimit, share)))) return daily('share');
    }
    const mailbox = mailboxKeyOf(subject, today);
    const partOf = workloadLimit ?? sharedBase(day);
    const subjectWorkloadSpend = subject ? Math.max(spentOn(provider, subject.scope, workload, today, subject.id),
      mailbox ? spentOn(provider, 'mailbox', workload, today, mailbox) : 0) : 0;
    if (subject && tierOf(subject) !== 'paid' && subjectWorkloadSpend * READER_PART >= (limited ? readerShare(partOf, limited) : partOf)) return { code: 'budget_exhausted', scope: subject.scope };
    // A paced day is often smaller than an account's limit, and one reader never gets more than half of it.
    const ownLimit = subject && Math.min(value[`${subject.scope}DailyNanodollars`], value.pacedByMonth ? Math.floor(day.limit / 2) : Infinity);
    const subjectDaySpend = subject ? Math.max(spent(provider, subject.scope, subject.id, today),
      mailbox ? spent(provider, 'mailbox', mailbox, today) : 0) : 0;
    if (subject && exceeds(subjectDaySpend, ownLimit)) return { code: 'budget_exhausted', scope: subject.scope };
    return null;
  }
  function checkedRequest({ provider, workload, subject = null, amountNanodollars }) {
    if (typeof workload !== 'string' || !WORKLOAD.test(workload) || !amount(amountNanodollars)
        || (subject !== null && (!SUBJECT_SCOPES.includes(subject?.scope) || typeof subject.id !== 'string' || !subject.id || subject.id.length > 128
          || (subject.tier !== undefined && !TIERS.includes(subject.tier))
          || (subject.email !== undefined && (subject.scope !== 'account' || typeof subject.email !== 'string' || subject.email.length > 254))
          || (subject.live !== undefined && typeof subject.live !== 'function')))) {
      throw new SpendError('invalid_request');
    }
    if (subject?.email !== undefined) {
      try { mailboxOf(subject.email); } catch { throw new SpendError('invalid_request'); }
    }
    return { value: limitsFor(provider), request: { workload, subject, amountNanodollars } };
  }
  // Whether any app-wide room is left this UTC day and in the rolling month, and
  // no halt; with a workload, also room under that workload's daily limit.
  function status(provider, workload) {
    const value = configured.get(provider);
    if (!value) return { available: false, reason: 'budget_unavailable' };
    const refused = refusal(provider, value, { workload, subject: null, amountNanodollars: 1 });
    return refused ? { available: false, reason: refused.code, scope: refused.scope } : { available: true, reason: null };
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
      const at = now(), today = utcDay(at), mailbox = mailboxKeyOf(subject, today);
      add(provider, today, 'app', '', workload, 1, amountNanodollars, 0);
      if (subject) add(provider, today, subject.scope, subject.id, workload, 1, amountNanodollars, 0);
      if (mailbox) add(provider, today, 'mailbox', mailbox, workload, 1, amountNanodollars, 0);
      // The reservation keeps its tier and mailbox hash, so settlement returns room to both, also after deletion.
      const tier = shareOf(subject);
      if (tier) add(provider, today, tier, '', workload, 1, amountNanodollars, 0);
      const id = randomUUID();
      db.prepare('INSERT INTO justup_model_spend_reservations(id,provider,day,workload,scope,scope_key,amount_nano,created_at,tier,mailbox_key) VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(id, provider, today, workload, subject?.scope ?? null, subject?.id ?? null, amountNanodollars, at, tier, mailbox);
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
      if (r.mailbox_key !== null) update(r.provider, r.day, 'mailbox', r.mailbox_key, r.workload, -r.amount_nano, settled);
      if (r.tier) update(r.provider, r.day, r.tier, '', r.workload, -r.amount_nano, settled);
      db.prepare('DELETE FROM justup_model_spend_reservations WHERE id=?').run(id);
      if (overrun) db.prepare('INSERT OR IGNORE INTO justup_model_spend_halts VALUES(?,?,?)').run(r.provider, 'usage_overrun', now());
      return { overrun };
    });
  }
  // Stops a provider until an operator clears it.
  // The first reason stays, except when `replace` says that the new one asks for more.
  function halt(provider, reason, { replace = false } = {}) {
    if (typeof provider !== 'string' || typeof reason !== 'string' || !/^[a-z_]{1,40}$/u.test(reason)) throw new SpendError('invalid_request');
    db.prepare(`INSERT OR ${replace ? 'REPLACE' : 'IGNORE'} INTO justup_model_spend_halts VALUES(?,?,?)`).run(provider, reason, now());
  }
  // Clears a halt whose reason the operator names. Without a match it only reports, with what the ledger holds.
  function clearHalt(provider, reason) {
    return tx(db, () => {
      const row = db.prepare('SELECT reason,created_at FROM justup_model_spend_halts WHERE provider=?').get(provider), today = utcDay(now());
      const cleared = row !== undefined && row.reason === reason;
      if (cleared) db.prepare('DELETE FROM justup_model_spend_halts WHERE provider=?').run(provider);
      return { cleared, reason: row?.reason ?? null, haltedAt: row ? new Date(row.created_at).toISOString() : null,
        todayNanodollars: spent(provider, 'app', '', today), monthNanodollars: spent(provider, 'app', '', monthStart(today)) };
    });
  }
  // What an operator has to look at. A reason is a code, never an amount or an owner.
  const halts = () => db.prepare('SELECT provider,reason,created_at FROM justup_model_spend_halts ORDER BY provider').all()
    .map((row) => ({ provider: row.provider, reason: row.reason, since: new Date(row.created_at).toISOString() }));
  // Runs inside the caller's deletion transaction. App, share and today's mailbox rows stay.
  function deleteOwner(ownerId) {
    db.prepare(`DELETE FROM justup_model_spend WHERE scope<>'app' AND scope IN ('visitor','account') AND scope_key=?`).run(ownerId);
    // The tier and mailbox hash stay, so a settling reservation still updates the share and mailbox rows.
    db.prepare('UPDATE justup_model_spend_reservations SET scope_key=NULL WHERE scope_key=?').run(ownerId);
  }
  function cleanup() {
    const today = utcDay(now()), oldest = today - RETAINED_DAYS;
    db.prepare('DELETE FROM justup_model_spend WHERE day<?').run(oldest);
    db.prepare("DELETE FROM justup_model_spend WHERE scope='mailbox' AND day<?").run(today);
    db.prepare('UPDATE justup_model_spend_reservations SET mailbox_key=NULL WHERE mailbox_key IS NOT NULL AND day<?').run(today);
    db.prepare('DELETE FROM justup_model_spend_reservations WHERE day<?').run(oldest);
  }
  return { status, check, reserve, settle, halt, halts, clearHalt, deleteOwner, cleanup };
}
