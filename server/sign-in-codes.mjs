// One-time email codes for signing in and for confirming account deletion. Read
// when changing code limits, storage, browser binding or mail delivery.
// The API stores a request; the runner's own mail loop, separate from the task
// queue, draws the code, stores its keyed hash and sends it.
import { createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { createResendClient, normalizedEmail } from './account-provider-clients.mjs';
import { problem, transaction } from './store.mjs';

export const CODE_TTL_MS = 600_000;
const MAX_ATTEMPTS = 5, RETRY_DELAYS_MS = [1000, 3000], MAX_THROTTLED = 30;
// Resend accepts 10 requests a second for the whole team
// (https://resend.com/docs/api-reference/rate-limit). Half of that is used here.
const SEND_INTERVAL_MS = 200, WORKERS = 4;
// One network can use at most this part of a day's or a month's sign-in mails.
const NETWORK_PART = 5;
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
      daily INTEGER NOT NULL, monthly INTEGER NOT NULL) STRICT;`);
}

// Ends outstanding codes for one address.
export function clearSignInChallenges(db, email) {
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='justup_sign_in_challenges'").get()) db.prepare('DELETE FROM justup_sign_in_challenges WHERE email=?').run(email);
}

const periods = at => { const day = new Date(at).toISOString().slice(0, 10); return { day, month: day.slice(0, 7) }; };

// What the runner last wrote about its key and the sign-in part of the mail limits.
const delivery = db => db.prepare('SELECT * FROM justup_sign_in_delivery WHERE id=1').get();
const mailLimits = (db, at) => { const row = delivery(db), { day, month } = periods(at); return row ? [[day, row.daily], [month, row.monthly]] : []; };
const sends = (db, period) => db.prepare('SELECT sends FROM justup_sign_in_mail_usage WHERE period=?').get(period)?.sends ?? 0;

// A restored database holds old codes and an old mail count. Ends every code, and
// counts half of each total limit as used in the current day and month: the mail
// sent since the backup is unknown, and sign-in stays open.
export function prepareRestoredSignIn(db, at = Date.now()) {
  initialize(db);
  db.exec('DELETE FROM justup_sign_in_challenges');
  for (const [period, limit] of mailLimits(db, at)) {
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
  // When the sign-in part of a mail limit is used up, counting requests that wait
  // to be sent: the time it starts again, in UTC like the provider's quota. Otherwise null.
  function resumesAt() {
    const at = now(), date = new Date(at), waiting = db.prepare("SELECT count(*) n FROM justup_sign_in_challenges WHERE state='queued' AND expires_at>?").get(at).n;
    const [daily, monthly] = mailLimits(db, at).map(([period, limit]) => sends(db, period) + waiting >= limit);
    if (monthly) return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1);
    return daily ? Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1) : null;
  }
  const available = () => configured() && resumesAt() === null;
  // Nothing here looks up an account, so the answer never says whether one exists.
  // A refused request leaves the browser's previous code as it is.
  function request({ purpose, email, accountId = null, locale, acceptance = null, previousToken, network, limit }) {
    try { email = normalizedEmail(email); } catch { throw problem('email_invalid', 400); }
    if (!configured()) throw problem('dependency_unavailable', 503);
    const resumes = resumesAt();
    if (resumes !== null) throw Object.assign(problem('codes_paused', 503), { retryAfter: Math.ceil((resumes - now()) / 1000) });
    const { daily, monthly } = delivery(db), atMost = Math.max(1, Math.floor(Math.min(daily, monthly / 31) / NETWORK_PART));
    limit.check(network, 'code'); limit.check(network, 'codeDaily', { atMost });
    const subject = `${email} ${network}`, first = limit(subject, 'codeAddress') === 1;
    limit(network, 'code'); limit(network, 'codeDaily', { atMost });
    // Each network has its own allowance for an address, so other networks cannot
    // use up the owner's. Past the ceiling an additional network gets one code an hour.
    if (first) try { limit(email, 'codeAddressNetworks'); } catch { limit(subject, 'codeAddress', { all: true }); }
    const token = randomBytes(32).toString('base64url'), at = now();
    transaction(db, () => {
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
  return { signInCodes: true, available, resumesAt: () => configured() ? resumesAt() : null, request, confirm, pending,
    cleanup: () => { db.prepare('DELETE FROM justup_sign_in_challenges WHERE expires_at<=?').run(now()); } };
}

// The Resend key is required only when the runner builds its own Resend client.
// A caller that injects a mail client (the local run) omits it. maxDaily and
// maxMonthly are what the Resend plan allows; alertsDaily and alertsMonthly are
// the part kept for operator alerts, which sign-in mail never uses.
export function validateSignInMailConfig(value, { clientInjected = false } = {}) {
  if (value === undefined) return value;
  const positive = number => Number.isSafeInteger(number) && number >= 1;
  if (!exact(value, ['codeKey', 'maxDaily', 'maxMonthly', 'alertsDaily', 'alertsMonthly', ...(clientInjected ? [] : ['apiKey'])]) || !validKey(value.codeKey)
      || ![value.maxDaily, value.maxMonthly, value.alertsDaily, value.alertsMonthly].every(positive)
      || value.alertsDaily >= value.maxDaily || value.alertsMonthly >= value.maxMonthly || value.maxDaily > value.maxMonthly || value.alertsDaily > value.alertsMonthly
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
    db.prepare('INSERT OR REPLACE INTO justup_sign_in_delivery VALUES(1,?,?,?)').run(sha256(config.codeKey), config.maxDaily - config.alertsDaily, config.maxMonthly - config.alertsMonthly);
    // A runner that stopped while sending took the code with it: draw a new one.
    for (const row of db.prepare("SELECT mail_id FROM justup_sign_in_challenges WHERE state='sending'").all()) requeue.run(randomUUID(), row.mail_id);
  }
  const next = db.prepare("SELECT * FROM justup_sign_in_challenges WHERE state='queued' AND expires_at>? ORDER BY created_at,mail_id LIMIT 1");
  const log = event => { try { logger(event); } catch { /* Logging cannot stop delivery. */ } };

  // Claims the oldest queued request, or returns null. The code exists only in
  // this process and in the mail; the store gets its hash.
  function claim() {
    if (!next.get(now())) return null;
    const reached = [];
    const claimed = transaction(db, () => {
      const row = next.get(now());
      const limits = mailLimits(db, now());
      if (!row || limits.some(([period, ceiling]) => sends(db, period) >= ceiling)) return null;
      const code = String(randomInt(100_000_000)).padStart(8, '0');
      db.prepare("UPDATE justup_sign_in_challenges SET state='sending',code_hash=? WHERE mail_id=?").run(codeHash(config.codeKey, row.mail_id, code), row.mail_id);
      for (const [period, ceiling] of limits) {
        db.prepare('INSERT INTO justup_sign_in_mail_usage VALUES(?,1) ON CONFLICT(period) DO UPDATE SET sends=sends+1').run(period);
        const count = sends(db, period);
        if (count === Math.ceil(ceiling * 0.8) || count === ceiling) reached.push({ event: count === ceiling ? 'sign_in_mail_limit_reached' : 'sign_in_mail_limit_near', period, sends: count, limit: ceiling });
      }
      db.prepare('DELETE FROM justup_sign_in_mail_usage WHERE period<?').run(periods(now() - 62 * 86_400_000).month);
      return { ...row, code };
    });
    reached.forEach(log);
    return claimed;
  }
  // Starts requests one interval apart, and none while the provider asks to wait.
  let nextStart = 0;
  async function pace() {
    for (let at = clock(); at < nextStart; at = clock()) await wait(nextStart - at);
    nextStart = clock() + SEND_INTERVAL_MS;
  }
  async function deliver({ email, code, purpose, locale, mail_id: mailId, expires_at: expiresAt }) {
    let sent = false, reason = 'code_expired';
    for (let failures = 0, throttled = 0; !sent && failures <= RETRY_DELAYS_MS.length && throttled < MAX_THROTTLED && now() < expiresAt;) {
      await pace();
      // Repeats carry the same idempotency key and code, so one mail arrives.
      try { await client.sendCode({ email, code, purpose, locale, mailId }); sent = true; }
      catch (error) {
        reason = error?.code === 'provider_rate_limit' ? 'provider_rate_limit' : 'provider_unavailable';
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
    while (active.size < WORKERS) {
      const row = claim(); if (!row) return;
      const work = deliver(row).catch(() => { /* The row stays `sending` and is drawn again at the next start. */ })
        .then(() => { active.delete(work); try { fill(); } catch { /* The next call claims again. */ } });
      active.add(work);
    }
  }
  return {
    available: () => config !== undefined,
    // Starts what is queued. Settles when everything claimed so far, and what followed it, is done.
    async sendPending() { if (!config) return; try { fill(); } finally { while (active.size) await Promise.all(active); } },
  };
}
