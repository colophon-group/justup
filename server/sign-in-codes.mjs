// One-time email codes for signing in and for confirming account deletion. Read
// when changing code limits, storage, browser binding or mail delivery.
// The API stores a request; the runner's own mail loop, separate from the task
// queue, draws the code, stores its keyed hash and sends it.
import { createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { createResendClient, normalizedEmail } from './account-provider-clients.mjs';
import { clientSite } from './ingress.mjs';
import { problem, transaction } from './store.mjs';

export const CODE_TTL_MS = 600_000;
const MAX_ATTEMPTS = 5, RETRY_DELAYS_MS = [1000, 3000], MAX_THROTTLED = 30;
// Resend accepts 10 requests a second for the whole team
// (https://resend.com/docs/api-reference/rate-limit). Half of that is used here.
const SEND_INTERVAL_MS = 200, WORKERS = 4;
// One day uses at most a tenth of the month. The last twentieth of the code mails
// is kept for deletion codes.
const DAY_OF_MONTH = 10, SMALL_PART = 20, NEAR = 0.8;
const smallPart = count => Math.max(1, Math.floor(count / SMALL_PART));
// The codes one network can request a day: a twentieth of the day's sign-in codes. On a
// small mail plan ten, so that an office or a family can sign in, but never over a quarter.
const NETWORK_FLOOR = 10, NETWORK_CEILING = 4;
const networkPart = codes => Math.max(1, Math.min(Math.floor(codes / NETWORK_CEILING), Math.max(NETWORK_FLOOR, smallPart(codes))));
const sha256 = value => createHash('sha256').update(value).digest('hex');
const codeHash = (key, mailId, code) => createHmac('sha256', key).update(`sign-in-code:${mailId}:${code}`).digest();
const validKey = value => typeof value === 'string' && /^[\x21-\x7e]{32,512}$/.test(value);
const exact = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join(',') === [...keys].sort().join(',');

function initialize(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS justup_sign_in_challenges(
    token_hash TEXT PRIMARY KEY, mail_id TEXT NOT NULL UNIQUE,
    purpose TEXT NOT NULL CHECK(purpose IN ('sign_in','delete_account')), account_id TEXT,
    email TEXT NOT NULL, locale TEXT NOT NULL, acceptance_json TEXT,
    state TEXT NOT NULL CHECK(state IN ('queued','sending','sent','failed')),
    code_hash BLOB, attempts INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL) STRICT;
    CREATE INDEX IF NOT EXISTS justup_sign_in_challenges_state ON justup_sign_in_challenges(state,created_at);
    CREATE TABLE IF NOT EXISTS justup_sign_in_mail_usage(period TEXT PRIMARY KEY, sends INTEGER NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS justup_sign_in_delivery(id INTEGER PRIMARY KEY CHECK(id=1), key_sha256 TEXT NOT NULL,
      daily INTEGER NOT NULL, monthly INTEGER NOT NULL, quota TEXT, quota_until INTEGER NOT NULL DEFAULT 0) STRICT;
    CREATE TABLE IF NOT EXISTS justup_sign_in_network_usage(day TEXT NOT NULL, network_hash BLOB NOT NULL, requests INTEGER NOT NULL,
      PRIMARY KEY(day,network_hash)) STRICT;`);
}

// Ends outstanding codes for one address.
export function clearSignInChallenges(db, email) {
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='justup_sign_in_challenges'").get()) db.prepare('DELETE FROM justup_sign_in_challenges WHERE email=?').run(email);
}

const periods = at => { const day = new Date(at).toISOString().slice(0, 10); return { day, month: day.slice(0, 7) }; };

// What the runner wrote at its start: its key and the code mails a day and a month,
// deletion codes included. The API reads its limits here, so the two cannot differ.
const delivery = db => db.prepare('SELECT * FROM justup_sign_in_delivery WHERE id=1').get();
const sends = (db, period) => db.prepare('SELECT sends FROM justup_sign_in_mail_usage WHERE period=?').get(period)?.sends ?? 0;
const nextDay = at => { const date = new Date(at); return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1); };
const nextMonth = at => { const date = new Date(at); return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1); };
function mailLimits(db, at, purpose = 'sign_in') {
  const row = delivery(db); if (!row) return [];
  const { day, month } = periods(at), part = count => purpose === 'delete_account' ? count : count - smallPart(count);
  return [{ period: day, limit: part(row.daily), resumes: nextDay(at) }, { period: month, limit: part(row.monthly), resumes: nextMonth(at) }];
}
// Null while codes for this purpose can be sent. Otherwise when they start again:
// `at` is null if only the provider knows. `waiting` counts requests not sent yet.
function pausedMail(db, at, purpose, waiting = 0) {
  const { quota, quota_until: until } = delivery(db) ?? {};
  if (quota && until > at) return { at: quota === 'day' ? until : null };
  const used = mailLimits(db, at, purpose).filter(({ period, limit }) => sends(db, period) + waiting >= limit);
  return used.length ? { at: Math.max(...used.map(({ resumes }) => resumes)) } : null;
}

// A restored database holds old codes and an old mail count. Ends every code, and
// counts half of each total limit as used in the current day and month: the mail
// sent since the backup is unknown, and sign-in stays open.
export function prepareRestoredSignIn(db, at = Date.now()) {
  initialize(db);
  db.exec('DELETE FROM justup_sign_in_challenges');
  for (const { period, limit } of mailLimits(db, at, 'delete_account')) {
    db.prepare('INSERT INTO justup_sign_in_mail_usage VALUES(?,?) ON CONFLICT(period) DO UPDATE SET sends=max(sends,excluded.sends)').run(period, Math.ceil(limit / 2));
  }
}

// API side. `mailReady` reports the runner's current ability to send.
export function createSignInCodes({ db, config = {}, now = Date.now, mailReady = () => false }) {
  initialize(db);
  const key = config.signInCodeKey;
  if (key !== undefined && !validKey(key)) throw new TypeError('Invalid sign-in code key.');
  const live = db.prepare('SELECT * FROM justup_sign_in_challenges WHERE token_hash=? AND expires_at>? AND attempts<?');
  const remove = db.prepare('DELETE FROM justup_sign_in_challenges WHERE token_hash=?');

  function configured() {
    // Codes hashed under another key would never match, so both roles must hold the same one.
    return key !== undefined && mailReady() === true
      && delivery(db)?.key_sha256 === sha256(key);
  }
  const paused = purpose => pausedMail(db, now(), purpose, db.prepare("SELECT count(*) n FROM justup_sign_in_challenges WHERE state='queued' AND expires_at>?").get(now()).n);
  const available = () => configured() && paused('sign_in') === null;
  // The daily count of a network is stored, so a restart does not renew it. The keyed
  // hash holds the day too, so it cannot be followed from one day to the next.
  function networkDay(network) {
    const { day } = periods(now()), hash = createHmac('sha256', key).update(`sign-in-network:${day}:${clientSite(network)}`).digest();
    const [{ limit }] = mailLimits(db, now());
    return { check() {
      if ((db.prepare('SELECT requests FROM justup_sign_in_network_usage WHERE day=? AND network_hash=?').get(day, hash)?.requests ?? 0) >= networkPart(limit))
        throw Object.assign(problem('rate_limit', 429), { retryAfter: Math.ceil((nextDay(now()) - now()) / 1000) });
    }, count: () => db.prepare('INSERT INTO justup_sign_in_network_usage VALUES(?,?,1) ON CONFLICT DO UPDATE SET requests=requests+1').run(day, hash) };
  }
  // Nothing here looks up an account, so the answer never says whether one exists.
  // A refused request leaves the browser's previous code as it is.
  function request({ purpose, email, accountId = null, locale, acceptance = null, previousToken, network, limit }) {
    try { email = normalizedEmail(email); } catch { throw problem('email_invalid', 400); }
    if (!configured()) throw problem('dependency_unavailable', 503);
    const pause = paused(purpose), today = networkDay(network);
    if (pause) throw Object.assign(problem('codes_paused', 503), { retryAfter: pause.at === null ? null : Math.ceil((pause.at - now()) / 1000) });
    limit.check(network, 'code'); today.check();
    const subject = `${email} ${network}`, first = limit(subject, 'codeAddress') === 1;
    limit(network, 'code');
    // Each network has its own allowance for an address, so other networks cannot
    // use up the owner's. Past the ceiling an additional network gets one code an hour.
    if (first) try { limit(email, 'codeAddressNetworks'); } catch { limit(subject, 'codeAddress', { all: true }); }
    const token = randomBytes(32).toString('base64url'), at = now();
    transaction(db, () => {
      today.count();
      if (previousToken) remove.run(sha256(previousToken));
      db.prepare(`INSERT INTO justup_sign_in_challenges(token_hash,mail_id,purpose,account_id,email,locale,acceptance_json,state,created_at,expires_at)
        VALUES(?,?,?,?,?,?,?,'queued',?,?)`).run(sha256(token), randomUUID(), purpose, accountId, email, locale, acceptance, at, at + CODE_TTL_MS);
    });
    return { token, expiresAt: at + CODE_TTL_MS };
  }
  // Confirms a code for the browser holding `token`. The attempt is stored before
  // the comparison. The returned `consume` must run in the transaction that acts
  // on the code; it succeeds once.
  function confirm({ token, code, purpose, accountId = null, network, limit }) {
    const hash = token ? sha256(token) : '', row = live.get(hash, now(), MAX_ATTEMPTS);
    if (!row || row.purpose !== purpose || row.account_id !== accountId) throw problem('code_expired', 410);
    if (typeof code !== 'string' || !/^\d{8}$/.test(code)) throw problem('code_invalid', 400);
    if (key === undefined) throw problem('dependency_unavailable', 503);
    // Entries before a code was drawn cannot be guesses, so they do not count here.
    if (row.code_hash) limit(`${row.email} ${network}`, 'codeAttempt');
    if (db.prepare('UPDATE justup_sign_in_challenges SET attempts=attempts+1 WHERE token_hash=? AND attempts<?').run(hash, MAX_ATTEMPTS).changes !== 1) throw problem('code_expired', 410);
    const matches = timingSafeEqual(codeHash(key, row.mail_id, code), row.code_hash ?? randomBytes(32));
    if (!matches || !row.code_hash) throw problem('code_invalid', 400);
    // A correct code that could not be used, because billing must stop first or a
    // later step failed, stays usable until it expires.
    db.prepare('UPDATE justup_sign_in_challenges SET attempts=attempts-1 WHERE token_hash=?').run(hash);
    return { email: row.email, acceptance: row.acceptance_json,
      consume() {
        if (!db.isTransaction) throw new TypeError('A code is consumed in the transaction that uses it.');
        if (!live.get(hash, now(), MAX_ATTEMPTS) || remove.run(hash).changes !== 1) throw problem('code_expired', 410);
      } };
  }
  // The outstanding request of the browser holding `token`, for the person looking
  // at that browser: the address is shortened to its first character and domain.
  function pending({ token, accountId = null }) {
    const row = token ? live.get(sha256(token), now(), MAX_ATTEMPTS) : undefined;
    if (!row || row.account_id !== accountId) return null;
    return { purpose: row.purpose, email: `${row.email[0]}…${row.email.slice(row.email.indexOf('@'))}`, expiresAt: new Date(row.expires_at).toISOString() };
  }
  return { name: 'sign_in_codes', signInCodes: true, available, resumesAt: () => configured() ? paused('sign_in')?.at ?? null : null, request, confirm, pending,
    cleanup() {
      db.prepare('DELETE FROM justup_sign_in_challenges WHERE expires_at<=?').run(now());
      db.prepare('DELETE FROM justup_sign_in_network_usage WHERE day<>?').run(periods(now()).day);
    } };
}

// The code mails a day and a month that the plan leaves after the alerts.
function codeMails({ maxDaily, maxMonthly, alertReserveDaily, alertReserveMonthly }) {
  const monthly = maxMonthly - alertReserveMonthly;
  return { daily: Math.min(maxDaily - alertReserveDaily, Math.floor(monthly / DAY_OF_MONTH)), monthly };
}

// The Resend key is required only when the runner builds its own Resend client.
// A caller that injects a mail client (the local run) omits it. maxDaily and
// maxMonthly are what the Resend plan allows; alertReserveDaily and alertReserveMonthly
// are the parts kept for operator alerts, which code mail never uses.
export function validateSignInMailConfig(value, { clientInjected = false } = {}) {
  if (value === undefined) return value;
  const positive = number => Number.isSafeInteger(number) && number >= 1;
  if (!exact(value, ['codeKey', 'maxDaily', 'maxMonthly', 'alertReserveDaily', 'alertReserveMonthly', ...(clientInjected ? [] : ['apiKey'])]) || !validKey(value.codeKey)
      || ![value.maxDaily, value.maxMonthly, value.alertReserveDaily, value.alertReserveMonthly].every(positive)
      || value.maxDaily > value.maxMonthly || value.alertReserveDaily > value.alertReserveMonthly || Object.values(codeMails(value)).some(count => count < 2)
      || !clientInjected && (typeof value.apiKey !== 'string' || !/^[\x21-\x7e]{8,512}$/.test(value.apiKey))) throw new Error('The sign-in mail configuration is unavailable.');
  return value;
}

// Runner side: sends queued codes, up to the sign-in part of the mail limits. `logger`
// gets events without addresses. `wait` and `clock` are replaced only by tests.
export function createSignInMailer({ db, config, now = Date.now, client, logger = () => {}, wait = delay, clock = () => performance.now() }) {
  initialize(db);
  validateSignInMailConfig(config, { clientInjected: client !== undefined });
  const requeue = db.prepare("UPDATE justup_sign_in_challenges SET state='queued',mail_id=?,code_hash=NULL WHERE mail_id=?");
  if (config) {
    client ??= createResendClient({ apiKey: config.apiKey });
    // This also forgets an exhausted provider quota: the next mail tries again.
    const { daily, monthly } = codeMails(config);
    db.prepare('INSERT OR REPLACE INTO justup_sign_in_delivery(id,key_sha256,daily,monthly) VALUES(1,?,?,?)').run(sha256(config.codeKey), daily, monthly);
    // A runner that stopped while sending took the code with it: draw a new one.
    for (const row of db.prepare("SELECT mail_id FROM justup_sign_in_challenges WHERE state='sending'").all()) requeue.run(randomUUID(), row.mail_id);
  }
  const next = db.prepare("SELECT * FROM justup_sign_in_challenges WHERE state='queued' AND expires_at>? AND (? OR purpose='delete_account') ORDER BY created_at,mail_id LIMIT 1");
  const log = event => { try { logger(event); } catch { /* Logging cannot stop delivery. */ } };

  // Logs a limit when it comes near or is used up. It looks at the state, so a
  // lowered limit or a restart reports it too.
  const reported = new Map();
  function report() {
    for (const { period, limit } of mailLimits(db, now())) {
      const count = sends(db, period), level = count >= limit ? 2 : count >= limit * NEAR ? 1 : 0;
      if (level > (reported.get(period) ?? 0)) log({ event: level === 2 ? 'sign_in_mail_limit_reached' : 'sign_in_mail_limit_near', period, sends: count, limit });
      reported.set(period, level);
    }
  }
  function countMail() {
    const { day, month } = periods(now());
    for (const period of [day, month]) db.prepare('INSERT INTO justup_sign_in_mail_usage VALUES(?,1) ON CONFLICT(period) DO UPDATE SET sends=sends+1').run(period);
    db.prepare('DELETE FROM justup_sign_in_mail_usage WHERE period<?').run(periods(now() - 62 * 86_400_000).month);
  }
  // Claims the oldest queued request that may be sent, or returns null. The code
  // exists only in this process and in the mail; the store gets its hash.
  const candidate = () => pausedMail(db, now(), 'delete_account') ? undefined : next.get(now(), pausedMail(db, now(), 'sign_in') ? 0 : 1);
  const claim = () => candidate() ? transaction(db, () => {
    const row = candidate(); if (!row) return null;
    const code = String(randomInt(100_000_000)).padStart(8, '0');
    db.prepare("UPDATE justup_sign_in_challenges SET state='sending',code_hash=? WHERE mail_id=?").run(codeHash(config.codeKey, row.mail_id, code), row.mail_id);
    countMail();
    return { ...row, code };
  }) : null;
  // Starts requests one interval apart, and none while the provider asks to wait.
  let nextStart = 0;
  async function pace() {
    for (let at = clock(); at < nextStart; at = clock()) await wait(nextStart - at);
    nextStart = clock() + SEND_INTERVAL_MS;
  }
  // The provider account can be used up by mail this counter does not see. Waiting
  // does not help, so requests close. A day's quota returns at midnight UTC; for a
  // month's only the provider knows, and the next day tries again.
  function closeQuota(period) {
    if (delivery(db).quota_until > now()) return;
    db.prepare('UPDATE justup_sign_in_delivery SET quota=?,quota_until=? WHERE id=1').run(period, nextDay(now()));
    log({ event: 'sign_in_mail_quota_exhausted', period });
  }
  async function deliver({ email, code, purpose, locale, mail_id: mailId, expires_at: expiresAt }) {
    let sent = false, reason = 'code_expired';
    for (let failures = 0, throttled = 0; !sent && failures <= RETRY_DELAYS_MS.length && throttled < MAX_THROTTLED && now() < expiresAt;) {
      await pace();
      // Repeats carry the same idempotency key and code, so one mail arrives.
      try { await client.sendCode({ email, code, purpose, locale, mailId }); sent = true; }
      catch (error) {
        reason = ['provider_rate_limit', 'provider_quota'].includes(error?.code) ? error.code : 'provider_unavailable';
        if (reason === 'provider_quota') { closeQuota(error.period); break; }
        if (reason === 'provider_rate_limit') { throttled++; nextStart = Math.max(nextStart, clock() + (error.retryAfterMs ?? 1000)); }
        else if (failures++ < RETRY_DELAYS_MS.length) await wait(RETRY_DELAYS_MS[failures - 1]);
      }
    }
    // The browser is never told whether an address accepts mail.
    if (!sent) log({ event: 'sign_in_mail_failed', reason });
    db.prepare('UPDATE justup_sign_in_challenges SET state=? WHERE mail_id=?').run(sent ? 'sent' : 'failed', mailId);
  }
  // Each claimed row is delivered at once on its own worker, so neither a slow
  // address nor a failing claim holds back or loses another code.
  const active = new Set();
  function fill() {
    report();
    while (active.size < WORKERS) {
      const row = claim(); if (!row) return;
      report();
      const work = deliver(row).catch(() => { /* The row stays `sending` and is drawn again at the next start. */ })
        .then(() => { active.delete(work); try { fill(); } catch { /* The next call claims again. */ } });
      active.add(work);
    }
  }
  // Sends one mail that is no code, while no code waits and up to `share` of each limit. `claim` runs in a transaction and
  // returns the mail or null; `first` is false for one that was counted before. Null means that nothing was tried.
  async function sendOther({ share, claim: claimOther, compose }) {
    if (!config || active.size || candidate() || pausedMail(db, now(), 'sign_in')
        || mailLimits(db, now(), 'delete_account').some(({ period, limit }) => sends(db, period) >= Math.floor(limit * share))) return null;
    const { day, month } = periods(now()), mail = transaction(db, () => { const claimed = claimOther(); if (claimed?.first) countMail(); return claimed; });
    if (!mail) return null;
    await pace();
    try { await client.sendNotice(compose(mail)); return { mail, sent: true, unsent: false, refused: false }; }
    catch (error) {
      if (error?.code === 'provider_quota') closeQuota(error.period);
      if (error?.code === 'provider_rate_limit') nextStart = Math.max(nextStart, clock() + (error.retryAfterMs ?? 1000));
      // Resend answered that it did not take the mail, so it does not count.
      const unsent = error?.refused === true || ['provider_quota', 'provider_rate_limit'].includes(error?.code);
      if (unsent && mail.first) db.prepare('UPDATE justup_sign_in_mail_usage SET sends=sends-1 WHERE period IN (?,?) AND sends>0').run(day, month);
      return { mail, sent: false, unsent, refused: error?.refused === true };
    }
  }
  // How many such mails can still be counted until then, at most. A month that begins before it brings a new limit.
  function roomForOther({ share, until }) {
    if (!config) return 0;
    const at = now(), [today, month] = mailLimits(db, at, 'delete_account').map(({ period, limit }) => ({ all: Math.floor(limit * share), left: Math.max(0, Math.floor(limit * share) - sends(db, period)) }));
    if (!today || until <= at) return 0;
    const days = today.left + today.all * Math.ceil((until - nextDay(at)) / 86_400_000);
    return nextMonth(at) < until ? days : Math.min(days, month.left);
  }
  return {
    available: () => config !== undefined,
    sendOther, roomForOther,
    // Starts what is queued. Settles when everything claimed so far, and what followed it, is done.
    async sendPending() { if (!config) return; try { fill(); } finally { while (active.size) await Promise.all(active); } },
  };
}
