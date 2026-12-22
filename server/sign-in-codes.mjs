// One-time email codes for signing in and for confirming account deletion. Read
// when changing code limits, storage, browser binding or mail delivery.
// The API stores a request; the runner's own mail loop, separate from the task
// queue, draws the code, stores its keyed hash and sends it.
import { createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createResendClient, normalizedEmail } from './account-provider-clients.mjs';
import { problem, transaction } from './store.mjs';

export const CODE_TTL_MS = 600_000;
const MAX_ATTEMPTS = 5, BATCH = 8, RETRY_DELAYS_MS = [1000, 3000];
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
    state TEXT NOT NULL CHECK(state IN ('queued','sending','sent','failed','withheld')),
    code_hash BLOB, attempts INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL) STRICT;
    CREATE INDEX IF NOT EXISTS justup_sign_in_challenges_state ON justup_sign_in_challenges(state,created_at);
    CREATE TABLE IF NOT EXISTS justup_sign_in_mail_usage(period TEXT PRIMARY KEY, sends INTEGER NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS justup_sign_in_key(id INTEGER PRIMARY KEY CHECK(id=1), key_sha256 TEXT NOT NULL) STRICT;`);
}

// Ends outstanding codes: those for one address, or all of them after a restore.
export function clearSignInChallenges(db, email = null) {
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='justup_sign_in_challenges'").get()) db.prepare('DELETE FROM justup_sign_in_challenges WHERE ? IS NULL OR email=?').run(email, email);
}

// API side. `mailReady` reports the runner's current ability to send.
export function createSignInCodes({ db, config = {}, now = Date.now, mailReady = () => false }) {
  initialize(db);
  const key = config.signInCodeKey;
  if (key !== undefined && !validKey(key)) throw new TypeError('Invalid sign-in code key.');
  const live = db.prepare('SELECT * FROM justup_sign_in_challenges WHERE token_hash=? AND expires_at>? AND attempts<?');
  const remove = db.prepare('DELETE FROM justup_sign_in_challenges WHERE token_hash=?');

  function available() {
    // Codes hashed under another key would never match, so both roles must hold the same one.
    return key !== undefined && mailReady() === true
      && db.prepare('SELECT key_sha256 FROM justup_sign_in_key WHERE id=1').get()?.key_sha256 === sha256(key);
  }
  // Every address gets the same answer: nothing here looks up an account, and an
  // address over its limit is stored like any other but never mailed.
  function request({ purpose, email, accountId = null, locale, acceptance = null, previousToken, network, limit }) {
    email = normalizedEmail(email);
    limit(network, 'code');
    const allowed = (subject, category) => { try { return limit(subject, category); } catch (error) { if (error.code === 'rate_limit') return 0; throw error; } };
    const fromNetwork = allowed(`${email} ${network}`, 'codeAddress'), fromAnyone = fromNetwork && allowed(email, 'codeAddressTotal');
    // A network's first request for an address is always sent, so other people's
    // requests cannot keep the owner of the address out.
    const send = fromNetwork === 1 || fromNetwork > 0 && fromAnyone > 0;
    const token = randomBytes(32).toString('base64url'), at = now();
    transaction(db, () => {
      if (previousToken) remove.run(sha256(previousToken));
      db.prepare(`INSERT INTO justup_sign_in_challenges(token_hash,mail_id,purpose,account_id,email,locale,acceptance_json,state,created_at,expires_at)
        VALUES(?,?,?,?,?,?,?,?,?,?)`).run(sha256(token), randomUUID(), purpose, accountId, email, locale, acceptance, send ? 'queued' : 'withheld', at, at + CODE_TTL_MS);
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
    limit(`${row.email} ${network}`, 'codeAttempt');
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
  return { signInCodes: true, available, request, confirm,
    cleanup: () => { db.prepare('DELETE FROM justup_sign_in_challenges WHERE expires_at<=?').run(now()); } };
}

// The Resend key is required only when the runner builds its own Resend client.
// A caller that injects a mail client (the local run) omits it.
export function validateSignInMailConfig(value, { clientInjected = false } = {}) {
  if (value === undefined) return value;
  const count = (number, max) => Number.isInteger(number) && number >= 1 && number <= max;
  if (!exact(value, ['codeKey', 'maxDaily', 'maxMonthly', ...(clientInjected ? [] : ['apiKey'])]) || !validKey(value.codeKey)
      || !count(value.maxDaily, 100_000) || !count(value.maxMonthly, 1_000_000)
      || !clientInjected && (typeof value.apiKey !== 'string' || !/^[\x21-\x7e]{8,512}$/.test(value.apiKey))) throw new Error('The sign-in mail configuration is unavailable.');
  return value;
}

// Runner side: sends queued codes. maxDaily and maxMonthly are the spending limit
// for all sign-in mail; when one is reached no new code can be requested.
export function createSignInMailer({ db, config, now = Date.now, client, wait = delay }) {
  initialize(db);
  validateSignInMailConfig(config, { clientInjected: client !== undefined });
  if (config) {
    client ??= createResendClient({ apiKey: config.apiKey });
    db.prepare('INSERT INTO justup_sign_in_key VALUES(1,?) ON CONFLICT(id) DO UPDATE SET key_sha256=excluded.key_sha256').run(sha256(config.codeKey));
  }
  const limits = () => { const day = new Date(now()).toISOString().slice(0, 10); return [[day, config.maxDaily], [day.slice(0, 7), config.maxMonthly]]; };
  const withinLimits = () => limits().every(([period, ceiling]) => (db.prepare('SELECT sends FROM justup_sign_in_mail_usage WHERE period=?').get(period)?.sends ?? 0) < ceiling);

  // Claims the oldest queued request, or returns null. The code exists only in
  // this process and in the mail; the store gets its hash.
  const claim = () => transaction(db, () => {
    const row = db.prepare("SELECT * FROM justup_sign_in_challenges WHERE state='queued' AND expires_at>? ORDER BY created_at,mail_id LIMIT 1").get(now());
    if (!row || !withinLimits()) return null;
    const code = String(randomInt(100_000_000)).padStart(8, '0');
    db.prepare("UPDATE justup_sign_in_challenges SET state='sending',code_hash=? WHERE mail_id=?").run(codeHash(config.codeKey, row.mail_id, code), row.mail_id);
    for (const [period] of limits()) db.prepare('INSERT INTO justup_sign_in_mail_usage VALUES(?,1) ON CONFLICT(period) DO UPDATE SET sends=sends+1').run(period);
    db.prepare('DELETE FROM justup_sign_in_mail_usage WHERE period<?').run(new Date(now() - 62 * 86_400_000).toISOString().slice(0, 7));
    return { ...row, code };
  });
  async function deliver({ email, code, purpose, locale, mail_id: mailId }) {
    let state = 'failed';
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length && state === 'failed'; attempt++) {
      if (attempt) await wait(RETRY_DELAYS_MS[attempt - 1]);
      // Repeats carry the same idempotency key and code, so one mail arrives.
      try { await client.sendCode({ email, code, purpose, locale, mailId }); state = 'sent'; } catch { /* The browser is never told whether an address accepts mail. */ }
    }
    db.prepare('UPDATE justup_sign_in_challenges SET state=? WHERE mail_id=?').run(state, mailId);
  }
  let sending = null;
  async function drain() {
    for (;;) {
      const batch = [];
      while (batch.length < BATCH) { const row = claim(); if (!row) break; batch.push(row); }
      if (!batch.length) return;
      await Promise.all(batch.map(deliver));
    }
  }
  return {
    available: () => config !== undefined && withinLimits(),
    sendPending() { return config ? sending ??= drain().finally(() => { sending = null; }) : Promise.resolve(); },
  };
}
