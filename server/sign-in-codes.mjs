// One-time email codes for signing in and for confirming account deletion. Read
// when changing code limits, storage, browser binding or mail delivery.
// The API stores a request; the runner's own mail loop, separate from the task
// queue, draws the code, stores its keyed hash and sends it.
import { createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { createResendClient, mailboxOf, normalizedEmail } from './account-provider-clients.mjs';
import { clientSite } from './ingress.mjs';
import { createMailServerCheck } from './mail-server.mjs';
import { problem, transaction } from './store.mjs';

export const CODE_TTL_MS = 600_000;
const DAY_MS = 86_400_000;
const MAX_ATTEMPTS = 5, RETRY_DELAYS_MS = [1000, 3000], MAX_THROTTLED = 30;
// Resend accepts 10 requests a second for the whole team
// (https://resend.com/docs/api-reference/rate-limit). Half of that is used here.
const SEND_INTERVAL_MS = 200, WORKERS = 4;
// Codes taken from the queue at a time. Up to a second each can wait for DNS, so there are more of them than are sent
// in a second: slow domains then hold up nobody.
const CLAIMED = 24;
// One day uses at most a tenth of the month. The last twentieth of the code mails
// is kept for deletion codes, and a quarter of the others for browsers known for their address: strangers can close
// sign-in for new browsers only. Known browsers and deletions together get at most half of the day without a person
// check, so nobody can use up the day with accounts of their own.
const DAY_OF_MONTH = 10, SMALL_PART = 20, KNOWN_PART = 4, UNCHECKED_PART = 2, NEAR = 0.8;
// Mail to addresses that do not exist comes back, and Resend may stop an account with 4% of it. The key of the runner can
// only send, so nobody here sees returned mail. Many codes of a day that nobody used are the sign that is left.
const UNUSED_LEAST = 10, UNUSED_SHARE = 1 / 3;
const smallPart = count => Math.max(1, Math.floor(count / SMALL_PART));
// The codes one network can request a day: a twentieth of the day's sign-in codes. On a
// small mail plan ten, so that an office or a family can sign in, but never over a quarter.
const NETWORK_FLOOR = 10, NETWORK_CEILING = 4;
const networkPart = codes => Math.max(1, Math.min(Math.floor(codes / NETWORK_CEILING), Math.max(NETWORK_FLOOR, smallPart(codes))));
// Code mails to one mailbox a day: sign-in codes after a person check, the part of them that one site can request, and the
// owner's, by purpose: for known browsers without a check, and for deleting an account with or without one. The hourly limits are in rate-limit.mjs.
const MAILBOX_DAY = 20, SITE_DAY = 10, OWNER_DAY = { sign_in: 10, delete_account: 5 }, CHANGE_ADDRESS_ACCOUNT_DAY = 5;
const sha256 = value => createHash('sha256').update(value).digest('hex');
const codeHash = (key, mailId, code) => createHmac('sha256', key).update(`sign-in-code:${mailId}:${code}`).digest();
const validKey = value => typeof value === 'string' && /^[\x21-\x7e]{32,512}$/.test(value);
const exact = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join(',') === [...keys].sort().join(',');

// Ends outstanding codes for one address: all, or those requested before a time, except the one of the browser holding `keep`.
export function clearSignInChallenges(db, email, { before = Number.MAX_SAFE_INTEGER, keep = '' } = {}) {
  db.prepare('DELETE FROM justup_sign_in_challenges WHERE email=? AND created_at<? AND token_hash<>?').run(email, before, sha256(keep));
}

// Ends all outstanding codes bound to an account or to any of the given addresses.
export function clearAccountChallenges(db, accountId, emails = []) {
  if (accountId) db.prepare('DELETE FROM justup_sign_in_challenges WHERE account_id=?').run(accountId);
  for (const email of new Set(emails.filter(Boolean))) db.prepare('DELETE FROM justup_sign_in_challenges WHERE email=?').run(email);
}

// Ends one browser's account-bound challenge (e.g. change_address or delete_account) on sign-out.
export function clearBrowserAccountChallenge(db, token, accountId) {
  if (token && accountId) db.prepare('DELETE FROM justup_sign_in_challenges WHERE token_hash=? AND account_id=?').run(sha256(token), accountId);
}

// Ends earlier account-bound challenges (change_address, delete_account) while leaving guest sign-in challenges intact.
export function clearEarlierAccountChallenges(db, accountId, { before = Number.MAX_SAFE_INTEGER, keep = '' } = {}) {
  if (accountId) db.prepare('DELETE FROM justup_sign_in_challenges WHERE account_id=? AND created_at<? AND token_hash<>?').run(accountId, before, sha256(keep));
}

const periods = at => { const day = new Date(at).toISOString().slice(0, 10); return { day, month: day.slice(0, 7) }; };

// What the runner wrote at its start: its key and the code mails a day and a month,
// deletion codes included. The API reads its limits here, so the two cannot differ.
const delivery = db => db.prepare('SELECT * FROM justup_sign_in_delivery WHERE id=1').get();
const sends = (db, period) => db.prepare('SELECT sends FROM justup_sign_in_mail_usage WHERE period=?').get(period)?.sends ?? 0;
const nextDay = at => { const date = new Date(at); return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1); };
const nextMonth = at => { const date = new Date(at); return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1); };
// `audience` is who asks: 'new' browsers, those 'known' for the address, or a reader's 'deletion'.
function mailLimits(db, at, audience) {
  const row = delivery(db); if (!row) return [];
  const { day, month } = periods(at), part = count => {
    if (audience === 'deletion') return count;
    const signIn = count - smallPart(count);
    return audience === 'known' ? signIn : signIn - Math.floor(signIn / KNOWN_PART);
  };
  return [{ period: day, limit: part(row.daily), resumes: nextDay(at) }, { period: month, limit: part(row.monthly), resumes: nextMonth(at) }];
}
// Null while codes for this audience can be sent. Otherwise when they start again:
// `at` is null if only the provider knows. `waiting` counts requests not sent yet.
function pausedMail(db, at, audience, waiting = 0) {
  const { quota, quota_until: until } = delivery(db) ?? {};
  if (quota && until > at) return { at: quota === 'day' ? until : null };
  const used = mailLimits(db, at, audience).filter(({ period, limit }) => sends(db, period) + waiting >= limit);
  return used.length ? { at: Math.max(...used.map(({ resumes }) => resumes)) } : null;
}

// A restored database holds old codes and an old mail count. Ends every code, and
// counts half of each total limit as used in the current day and month: the mail
// sent since the backup is unknown, and sign-in stays open.
export function prepareRestoredSignIn(db, at = Date.now()) {
  db.exec('DELETE FROM justup_sign_in_challenges');
  for (const { period, limit } of mailLimits(db, at, 'deletion')) {
    db.prepare('INSERT INTO justup_sign_in_mail_usage VALUES(?,?) ON CONFLICT(period) DO UPDATE SET sends=max(sends,excluded.sends)').run(period, Math.ceil(limit / 2));
  }
}

// API side. `mailReady` reports the runner's current ability to send.
export function createSignInCodes({ db, config = {}, now = Date.now, mailReady = () => false }) {
  const key = config.signInCodeKey;
  if (key !== undefined && !validKey(key)) throw new TypeError('Invalid sign-in code key.');
  const live = db.prepare('SELECT * FROM justup_sign_in_challenges WHERE token_hash=? AND expires_at>? AND attempts<?');
  const remove = db.prepare('DELETE FROM justup_sign_in_challenges WHERE token_hash=?');
  // Counts a sign-in or address-change code that was mailed and ended without being used, on the day it was asked for.
  const countUnused = ({ state, purpose, created_at: at }) => {
    if (state === 'sent' && (purpose === 'sign_in' || purpose === 'change_address')) db.prepare('INSERT INTO justup_sign_in_unused VALUES(?,1) ON CONFLICT(day) DO UPDATE SET codes=codes+1').run(periods(at).day);
  };

  function configured() {
    // Codes hashed under another key would never match, so both roles must hold the same one.
    return key !== undefined && mailReady() === true
      && delivery(db)?.key_sha256 === sha256(key);
  }
  const paused = audience => pausedMail(db, now(), audience, db.prepare("SELECT count(*) n FROM justup_sign_in_challenges WHERE state='queued' AND expires_at>?").get(now()).n);
  // For this browser: `known` is whether it holds the cookie of a known one.
  const audienceOf = known => known ? 'known' : 'new';
  const available = ({ known }) => configured() && paused(audienceOf(known)) === null;
  // What a request counts against, each a day and, with a category, an hour. A request without a person check comes from
  // the owner of the address and has counts of its own, so that nobody else can use them up. A deletion needs a session,
  // so it never counts with what strangers ask for the mailbox. `final` marks a count that a check does not get around.
  function allowances({ purpose, email, accountId = null, network, unchecked }) {
    const mailbox = mailboxOf(email), dayLimit = audience => mailLimits(db, now(), audience)[0].limit;
    const site = clientSite(network), siteDay = networkPart(dayLimit('known')), deletion = purpose === 'delete_account';
    if (purpose === 'change_address') {
      const checked = { category: 'code', subject: network, daySubject: site, perDay: siteDay };
      const list = [checked, { category: 'codeSite', subject: `${mailbox} ${site}`, perDay: SITE_DAY },
        { category: 'codeMailbox', subject: mailbox, perDay: MAILBOX_DAY },
        { subject: `change_address ${accountId}`, perDay: CHANGE_ADDRESS_ACCOUNT_DAY, final: true }];
      if (unchecked) list.push({ subject: `unchecked ${site}`, perDay: siteDay }, { subject: 'unchecked', perDay: Math.floor(dayLimit('deletion') / UNCHECKED_PART) });
      return list;
    }
    const owner = { category: 'codeOwner', subject: `${purpose} ${mailbox}`, perDay: OWNER_DAY[purpose], final: deletion };
    if (unchecked) return [owner, { subject: `unchecked ${site}`, perDay: siteDay }, { subject: 'unchecked', perDay: Math.floor(dayLimit('deletion') / UNCHECKED_PART) }];
    const checked = { category: 'code', subject: network, daySubject: site, perDay: siteDay };
    return deletion ? [checked, owner] : [checked, { category: 'codeSite', subject: `${mailbox} ${site}`, perDay: SITE_DAY }, { category: 'codeMailbox', subject: mailbox, perDay: MAILBOX_DAY }];
  }
  // The daily counts are stored, so a restart does not renew them. The keyed hash holds the day too, so nobody can be
  // followed from one day to the next.
  function daily({ category = 'site', subject, daySubject = subject, perDay }) {
    const { day } = periods(now()), hash = createHmac('sha256', key).update(`sign-in-day:${category}:${day}:${daySubject}`).digest();
    return { check() {
      if ((db.prepare('SELECT requests FROM justup_sign_in_day_usage WHERE day=? AND subject_hash=?').get(day, hash)?.requests ?? 0) >= perDay)
        throw Object.assign(problem('rate_limit', 429), { retryAfter: Math.ceil((nextDay(now()) - now()) / 1000) });
    }, count: () => db.prepare('INSERT INTO justup_sign_in_day_usage VALUES(?,?,1) ON CONFLICT DO UPDATE SET requests=requests+1').run(day, hash) };
  }
  // The counts of a request, and a refusal for each that is used up.
  function counted(request, limit) {
    const counts = allowances(request).map(allowance => ({ ...allowance, today: daily(allowance) })), refusals = [];
    for (const { category, subject, today, final = false } of counts) for (const check of [() => category && limit.check(subject, category), today.check])
      try { check(); } catch (error) { if (error.code !== 'rate_limit') throw error; refusals.push(Object.assign(error, { final })); }
    return { counts, refusals };
  }
  // Whether a request of the owner of this address goes on without a person check: also when a check would not help, because
  // no code can be sent or a final count is used up. `request` then says so.
  function uncheckedCodesLeft({ purpose, email, accountId = null, network }, limit) {
    if (!configured()) return true;
    const { refusals } = counted({ purpose, email: normalizedEmail(email), accountId, network, unchecked: true }, limit);
    return !refusals.length || refusals.some(({ final }) => final);
  }
  // Refuses with the longest wait of all used-up counts, so that the wait it names is the true one. A refusal counts nowhere.
  function countRequest(request, limit) {
    const { counts, refusals } = counted(request, limit);
    if (refusals.length) throw refusals.reduce((longest, error) => error.retryAfter > longest.retryAfter ? error : longest);
    for (const { category, subject, today } of counts) { if (category) limit(subject, category); today.count(); }
  }
  // Nothing here looks up an account, so the answer never says whether one exists.
  // A refused request leaves the browser's previous code as it is.
  // `known` is true for a browser that has signed in with this address before. `unchecked` is true for a request of the
  // owner, from such a browser or to delete the account, that passed without a person check, while `uncheckedCodesLeft`.
  function request({ purpose, email, accountId = null, locale, acceptance = null, previousToken, network, known = false, unchecked = false, limit }) {
    try { email = normalizedEmail(email); } catch { throw problem('email_invalid', 400); }
    if (!configured()) throw problem('dependency_unavailable', 503);
    const pause = paused(purpose === 'delete_account' ? 'deletion' : purpose === 'change_address' ? 'new' : audienceOf(known));
    if (pause) throw Object.assign(problem('codes_paused', 503), { retryAfter: pause.at === null ? null : Math.ceil((pause.at - now()) / 1000) });
    const token = randomBytes(32).toString('base64url'), at = now();
    transaction(db, () => {
      countRequest({ purpose, email, accountId, network, unchecked }, limit);
      const previous = previousToken && db.prepare('DELETE FROM justup_sign_in_challenges WHERE token_hash=? RETURNING *').get(sha256(previousToken));
      // Another code for the same address is not a sign: the reader may still use that one.
      if (previous && previous.email !== email) countUnused(previous);
      db.prepare(`INSERT INTO justup_sign_in_challenges(token_hash,mail_id,purpose,account_id,email,locale,acceptance_json,state,created_at,expires_at)
        VALUES(?,?,?,?,?,?,?,'queued',?,?)`).run(sha256(token), randomUUID(), purpose, accountId, email, locale, acceptance, at, at + CODE_TTL_MS);
    });
    return { token, expiresAt: at + CODE_TTL_MS };
  }
  // Confirms a code for the browser holding `token`. The attempt is stored before
  // the comparison. The returned `consume` must run in the transaction that acts
  // on the code; it succeeds once.
  function confirm({ token, code, purpose, accountId = null }) {
    const hash = token ? sha256(token) : '', row = live.get(hash, now(), MAX_ATTEMPTS);
    if (!row || row.purpose !== purpose || row.account_id !== accountId) throw problem('code_expired', 410);
    if (typeof code !== 'string' || !/^\d{8}$/.test(code)) throw problem('code_invalid', 400);
    if (key === undefined) throw problem('dependency_unavailable', 503);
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
  // at that browser: the address is shortened to its first character and domain,
  // except a deletion code sent to a former address, whose address is not shown.
  function pending({ token, accountId = null, currentEmail = null }) {
    const row = token ? live.get(sha256(token), now(), MAX_ATTEMPTS) : undefined;
    if (!row || row.account_id !== accountId) return null;
    if (row.purpose === 'delete_account' && currentEmail !== null && row.email !== currentEmail) {
      return { purpose: row.purpose, email: null, target: 'previous', expiresAt: new Date(row.expires_at).toISOString() };
    }
    return { purpose: row.purpose, email: `${row.email[0]}…${row.email.slice(row.email.indexOf('@'))}`, expiresAt: new Date(row.expires_at).toISOString() };
  }
  return { name: 'sign_in_codes', signInCodes: true, available, resumesAt: ({ known }) => configured() ? paused(audienceOf(known))?.at ?? null : null, uncheckedCodesLeft, request, confirm, pending,
    cleanup() {
      for (const row of db.prepare('DELETE FROM justup_sign_in_challenges WHERE expires_at<=? RETURNING *').all(now())) countUnused(row);
      db.prepare('DELETE FROM justup_sign_in_unused WHERE day<?').run(periods(now() - DAY_MS).day);
      db.prepare('DELETE FROM justup_sign_in_day_usage WHERE day<>?').run(periods(now()).day);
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
// gets events without addresses. `acceptsMail` tells whether a domain has a mail server; an injected client sends
// nothing, so it needs none. `wait` and `clock` are replaced only by tests.
export function createSignInMailer({ db, config, now = Date.now, client, acceptsMail = client ? async () => true : createMailServerCheck(), logger = () => {}, wait = delay, clock = () => performance.now() }) {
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

  // Logs the limit for new browsers when it comes near or is used up. It looks at the state, so a
  // lowered limit or a restart reports it too.
  const reported = new Map();
  function report() {
    for (const { period, limit } of mailLimits(db, now(), 'new')) {
      const count = sends(db, period), level = count >= limit ? 2 : count >= limit * NEAR ? 1 : 0;
      if (level > (reported.get(period) ?? 0)) log({ event: level === 2 ? 'sign_in_mail_limit_reached' : 'sign_in_mail_limit_near', period, sends: count, limit });
      reported.set(period, level);
    }
    // The codes of the last minutes of a day end on the next one.
    for (const { day } of [periods(now() - DAY_MS), periods(now())]) {
      const unused = db.prepare('SELECT codes FROM justup_sign_in_unused WHERE day=?').get(day)?.codes ?? 0, count = sends(db, day), name = `unused ${day}`;
      if (unused < UNUSED_LEAST || unused < count * UNUSED_SHARE || reported.has(name)) continue;
      log({ event: 'sign_in_mail_unused', period: day, unused, sends: count }); reported.set(name, 1);
    }
  }
  function countMail() {
    const { day, month } = periods(now());
    for (const period of [day, month]) db.prepare('INSERT INTO justup_sign_in_mail_usage VALUES(?,1) ON CONFLICT(period) DO UPDATE SET sends=sends+1').run(period);
    db.prepare('DELETE FROM justup_sign_in_mail_usage WHERE period<?').run(periods(now() - 62 * 86_400_000).month);
    return [day, month];
  }
  // Claims the oldest queued request that may be sent, or returns null. The code
  // exists only in this process and in the mail; the store gets its hash.
  const candidate = () => pausedMail(db, now(), 'deletion') ? undefined : next.get(now(), pausedMail(db, now(), 'known') ? 0 : 1);
  const claim = () => candidate() ? transaction(db, () => {
    const row = candidate(); if (!row) return null;
    const code = String(randomInt(100_000_000)).padStart(8, '0');
    db.prepare("UPDATE justup_sign_in_challenges SET state='sending',code_hash=? WHERE mail_id=?").run(codeHash(config.codeKey, row.mail_id, code), row.mail_id);
    const counted = countMail();
    return { ...row, code, counted };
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
  // Mail to a domain without a mail server comes back, and the provider stops accounts whose mail comes back. When DNS
  // does not answer, the mail is sent.
  async function hasMailServer(email) {
    try { return await acceptsMail(email.slice(email.indexOf('@') + 1)); }
    catch (error) { log({ event: 'sign_in_mail_server_unknown', reason: typeof error?.code === 'string' ? error.code : 'unknown' }); return true; }
  }
  // At most WORKERS mails go out at a time, in the order in which their domains were found.
  let free = WORKERS, finishing = false; const waiting = [];
  async function inTurn(work) {
    if (finishing) return false;
    if (free > 0) free--; else {
      await new Promise(resolve => waiting.push(resolve));
      if (finishing) return false;
    }
    try { await work(); return true; } finally {
      const following = !finishing && waiting.shift();
      if (following) following(); else free++;
    }
  }
  async function deliver(row) {
    const { email, counted, mail_id: mailId } = row;
    if (await hasMailServer(email)) {
      if (await inTurn(() => send(row))) return;
      // Stopping before this mail went out: give it back to the queue and its count back to the day.
      transaction(db, () => {
        for (const period of counted) db.prepare('UPDATE justup_sign_in_mail_usage SET sends=max(0,sends-1) WHERE period=?').run(period);
        requeue.run(randomUUID(), mailId);
      });
      return;
    }
    log({ event: 'sign_in_mail_failed', reason: 'no_mail_server' });
    // Nothing goes out, so the mail count gets its place back.
    for (const period of counted) db.prepare('UPDATE justup_sign_in_mail_usage SET sends=max(0,sends-1) WHERE period=?').run(period);
    db.prepare("UPDATE justup_sign_in_challenges SET state='failed' WHERE mail_id=?").run(mailId);
  }
  async function send({ email, code, purpose, locale, mail_id: mailId, expires_at: expiresAt }) {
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
  // Each claimed row is delivered on its own, so neither a slow
  // address nor a failing claim holds back or loses another code.
  const active = new Set();
  function fill() {
    if (finishing) return;
    report();
    while (active.size < CLAIMED) {
      const row = claim(); if (!row) return;
      report();
      const work = deliver(row).catch(() => { /* The row stays `sending` and is drawn again at the next start. */ })
        .then(() => { active.delete(work); try { fill(); } catch { /* The next call claims again. */ } });
      active.add(work);
    }
  }
  const otherActive = new Set();
  // Sends one mail that is no code, while no code waits and up to `share` of each limit. `claim` runs in a transaction and
  // returns the mail or null; `first` is false for one that was counted before. Null means that nothing was tried.
  async function sendOther({ share, claim: claimOther, compose }) {
    if (!config || finishing || active.size || candidate() || pausedMail(db, now(), 'known')
        || mailLimits(db, now(), 'deletion').some(({ period, limit }) => sends(db, period) >= Math.floor(limit * share))) return null;
    let counted;
    const mail = transaction(db, () => { const claimed = claimOther(); if (claimed?.first) counted = countMail(); return claimed; });
    if (!mail) return null;
    const work = (async () => {
      await pace();
      try { await client.sendNotice(compose(mail)); return { mail, sent: true, unsent: false, refused: false }; }
      catch (error) {
        if (error?.code === 'provider_quota') closeQuota(error.period);
        if (error?.code === 'provider_rate_limit') nextStart = Math.max(nextStart, clock() + (error.retryAfterMs ?? 1000));
        // Resend answered that it did not take the mail, so it does not count.
        const unsent = error?.refused === true || ['provider_quota', 'provider_rate_limit'].includes(error?.code);
        if (unsent && counted) db.prepare('UPDATE justup_sign_in_mail_usage SET sends=sends-1 WHERE period IN (?,?) AND sends>0').run(...counted);
        return { mail, sent: false, unsent, refused: error?.refused === true };
      }
    })();
    otherActive.add(work);
    try { return await work; } finally { otherActive.delete(work); }
  }
  // How many such mails can still be counted until then, at most. A month that begins before it brings a new limit.
  function roomForOther({ share, until }) {
    if (!config) return 0;
    const at = now(), [today, month] = mailLimits(db, at, 'deletion').map(({ period, limit }) => ({ all: Math.floor(limit * share), left: Math.max(0, Math.floor(limit * share) - sends(db, period)) }));
    if (!today || until <= at) return 0;
    const days = today.left + today.all * Math.ceil((until - nextDay(at)) / 86_400_000);
    return nextMonth(at) < until ? days : Math.min(days, month.left);
  }
  // Sends one account notice from the deletion-code reserve, while no code waits.
  async function sendReservedNotice({ claim: claimNotice, compose }) {
    if (!config || finishing || active.size || candidate() || pausedMail(db, now(), 'deletion')) return null;
    let counted;
    const mail = transaction(db, () => { const claimed = claimNotice(); if (claimed?.first) counted = countMail(); return claimed; });
    if (!mail) return null;
    const work = (async () => {
      await pace();
      try { await client.sendNotice(compose(mail)); return { mail, sent: true, unsent: false, refused: false }; }
      catch (error) {
        if (error?.code === 'provider_quota') closeQuota(error.period);
        if (error?.code === 'provider_rate_limit') nextStart = Math.max(nextStart, clock() + (error.retryAfterMs ?? 1000));
        const unsent = error?.refused === true || ['provider_quota', 'provider_rate_limit'].includes(error?.code);
        if (unsent && counted) db.prepare('UPDATE justup_sign_in_mail_usage SET sends=sends-1 WHERE period IN (?,?) AND sends>0').run(...counted);
        return { mail, sent: false, unsent, refused: error?.refused === true };
      }
    })();
    otherActive.add(work);
    try { return await work; } finally { otherActive.delete(work); }
  }
  return {
    available: () => config !== undefined,
    sendOther, sendReservedNotice, roomForOther,
    // Claims nothing more and waits for the mails on their way. A row left `sending` gets a new code at the
    // next start, and its reader a second mail that ends the first code.
    async finish(waitMs = 5_000) {
      finishing = true;
      for (const wake of waiting.splice(0)) wake();
      let timer; const late = new Promise(resolve => { timer = setTimeout(resolve, waitMs); });
      await Promise.race([Promise.all([...active, ...otherActive]), late]); clearTimeout(timer);
    },
    // Starts what is queued. Settles when everything claimed so far, and what followed it, is done.
    async sendPending() { if (!config) return; try { fill(); } finally { while (active.size) await Promise.all(active); } },
  };
}
