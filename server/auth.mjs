// Accounts keyed by email address, and their SQLite sessions. Read when changing
// authentication or deletion. The caller proves control of the address first
// (sign-in-codes.mjs); cookies, origin checks and rate limits live in http.mjs.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { normalizedEmail } from './account-provider-clients.mjs';
import { createEntitlements } from './entitlements.mjs';
import { createFreeWeekRecords } from './free-week.mjs';
import { clearSignInChallenges, prepareRestoredSignIn } from './sign-in-codes.mjs';
import { createTermsAcceptance } from './terms-acceptance.mjs';

const MAX_TIMESTAMP = 8_640_000_000_000_000;
// The privacy notice names these days, so no setting changes them.
export const SESSION_DAYS = 30;
const ERROR_DETAILS = {
  invalid_input: [400, 'Invalid account input.'],
  code_expired: [410, 'The code has expired.'],
  terms_acceptance_required: [409, 'Accept the current Terms to continue.'],
  unauthenticated: [401, 'Sign in to continue.'],
};

function failure(code) {
  const [status, message] = ERROR_DETAILS[code];
  return Object.assign(new Error(message), { code, status });
}

function digest(value) {
  return createHash('sha256').update(value).digest();
}

function tokenHash(token) {
  return typeof token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(token) ? digest(token) : null;
}

function publicAccount(row) {
  return { id: row.id, email: row.email };
}

// Identifies a session in private tables without storing its token.
export const sessionHash = token => digest(token).toString('hex');

export function createAuth({ db, config = {}, now = Date.now, terms = createTermsAcceptance({ db, config, now }), freeWeeks = createFreeWeekRecords({ db, config, now }), deleteAccountData = () => {}, recordDeletion = () => {},
  billingEventVerifier = null, onAccessTransition, beforeAccountDelete = () => true }) {
  const sessionTtlMs = config.sessionTtlMs ?? SESSION_DAYS * 86_400_000;
  if (!Number.isSafeInteger(sessionTtlMs) || sessionTtlMs < 1 || sessionTtlMs > MAX_TIMESTAMP
      || typeof now !== 'function' || typeof deleteAccountData !== 'function' || typeof recordDeletion !== 'function' || typeof beforeAccountDelete !== 'function') {
    throw new TypeError('Invalid authentication configuration.');
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS auth_accounts (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL,
      browser_secret BLOB NOT NULL DEFAULT (randomblob(16)),
      browsers_known_from INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE TABLE IF NOT EXISTS auth_sessions (
      token_hash BLOB PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES auth_accounts(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS auth_sessions_account ON auth_sessions(account_id);
    CREATE INDEX IF NOT EXISTS auth_sessions_expiry ON auth_sessions(expires_at);
  `);

  const entitlements = createEntitlements({ db, now, freeWeeks, billingEventVerifier, onAccessTransition });
  const byEmail = db.prepare('SELECT * FROM auth_accounts WHERE email = ?');
  const accountEmail = db.prepare('SELECT email FROM auth_accounts WHERE id = ?');
  const knownBrowsers = db.prepare('SELECT browser_secret AS secret, browsers_known_from AS knownFrom FROM auth_accounts WHERE email = ?');
  const forgetEarlierBrowsers = db.prepare('UPDATE auth_accounts SET browsers_known_from = max(browsers_known_from, ?) WHERE id = ?');
  const renewAllBrowserSecrets = db.prepare('UPDATE auth_accounts SET browser_secret = randomblob(16)');
  const sessionRow = db.prepare(`
    SELECT a.id, a.email, s.created_at, s.expires_at
    FROM auth_sessions s JOIN auth_accounts a ON a.id = s.account_id
    WHERE s.token_hash = ? AND s.expires_at > ?
  `);
  const insertSession = db.prepare(`
    INSERT INTO auth_sessions (token_hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)
  `);
  const earliestStart = db.prepare(`SELECT max(browsers_known_from,
    coalesce((SELECT max(created_at) + 1 FROM auth_sessions WHERE account_id = auth_accounts.id), 0)) AS at FROM auth_accounts WHERE id = ?`);
  const removeSession = db.prepare('DELETE FROM auth_sessions WHERE token_hash = ?');
  const removeExpired = db.prepare('DELETE FROM auth_sessions WHERE expires_at <= ?');
  const removeAllSessions = db.prepare('DELETE FROM auth_sessions');
  const removeAccountSessions = db.prepare('DELETE FROM auth_sessions WHERE account_id = ?');
  const removeEarlierSessions = db.prepare('DELETE FROM auth_sessions WHERE account_id = ? AND created_at < ?');
  const otherSession = db.prepare('SELECT 1 FROM auth_sessions WHERE account_id = ? AND token_hash <> ? AND expires_at > ? LIMIT 1');
  const removeAccount = db.prepare('DELETE FROM auth_accounts WHERE id = ?');
  const insertAccount = db.prepare('INSERT INTO auth_accounts (id, email, created_at) VALUES (?, ?, ?)');

  // Checks the declaration made with a request for a sign-in code and returns the
  // exact notices it refers to, for signIn to record.
  function acceptPolicy(declaration) {
    const notices = terms.declared(declaration);
    if (!notices) throw failure('terms_acceptance_required');
    return notices;
  }

  function transaction(work) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const value = work();
      db.exec('COMMIT');
      return value;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function issueSession(account, timestamp) {
    const token = randomBytes(32).toString('base64url');
    const expiresAt = timestamp + sessionTtlMs;
    if (!Number.isSafeInteger(expiresAt) || expiresAt > MAX_TIMESTAMP) throw new TypeError('Invalid session deadline.');
    removeExpired.run(timestamp);
    // Later than every other session of the account, also in the same millisecond or after the clock was set back:
    // logoutOthers goes by this order. And not before the time from which its known-browser cookie counts.
    const createdAt = Math.max(timestamp, earliestStart.get(account.id).at);
    insertSession.run(digest(token), account.id, createdAt, expiresAt);
    return { account: publicAccount(account), token, createdAt, expiresAt };
  }

  function authenticatedCallback(callback, accountId) {
    if (callback == null) return;
    if (typeof callback !== 'function') throw new TypeError('Authentication handoff must be a function.');
    // The caller supplies this callback outside request JSON. It must use this
    // exact SQLite connection and finish before the account/session commit.
    const result = callback({ db, accountId });
    if (result && typeof result.then === 'function') throw new TypeError('Authentication handoff must be synchronous.');
  }

  // Signs the owner of a proven address in, creating the account on first use.
  // consume: spends the code; beforeCreate: refuses a new account by throwing;
  // previousToken: this browser's earlier session, revoked here. Everything,
  // including the visitor handoff, commits together or not at all.
  function signIn({ email, acceptance = null }, { consume, beforeCreate, previousToken, afterAuthenticated } = {}) {
    email = normalizedEmail(email);
    return transaction(() => {
      consume?.();
      const timestamp = now();
      let account = byEmail.get(email);
      const created = !account;
      if (created) {
        beforeCreate?.();
        account = { id: randomUUID(), email };
        insertAccount.run(account.id, email, timestamp);
        entitlements.startFreeWeek(account.id, email, timestamp);
      }
      // Only trusted local callers, the seed and tests, omit the acceptance.
      if (acceptance !== null) {
        // The notices changed after the code was requested: ask again.
        if (!terms.current(acceptance)) throw failure('code_expired');
        terms.record(account.id, acceptance);
      }
      const previous = tokenHash(previousToken);
      if (previous) removeSession.run(previous);
      const issued = issueSession(account, timestamp);
      authenticatedCallback(afterAuthenticated, account.id);
      return { ...issued, created };
    });
  }

  function session(token) {
    const hash = tokenHash(token);
    if (!hash) return null;
    const timestamp = now();
    const row = sessionRow.get(hash, timestamp);
    if (!row) return null;
    return {
      account: publicAccount(row),
      expiresAt: row.expires_at,
      access: entitlements.accessForAccount(row.id),
    };
  }

  function logout(token) {
    const hash = tokenHash(token);
    // SQLite chooses the one successful revocation across API processes.
    return hash ? removeSession.run(hash).changes === 1 : false;
  }

  // What the known-browser cookies of the account with this address depend on (known-browser.mjs).
  const browsersOf = email => knownBrowsers.get(email) ?? null;

  // Ends the sessions of the account that began before this one, and the codes requested before it. A later
  // sign-in proved the address again, so an older session, which may be stolen, cannot end it or its code.
  // For the same reason it makes only the browsers unknown that signed in before it. `codeToken` is this browser's own
  // code request, which stays: after the clock was set back it can look older. Returns whether no other session is left.
  function logoutOthers(token, codeToken) {
    return transaction(() => {
      const hash = tokenHash(token), current = hash && sessionRow.get(hash, now());
      if (!current) throw failure('unauthenticated');
      removeEarlierSessions.run(current.id, current.created_at);
      clearSignInChallenges(db, current.email, { before: current.created_at, keep: codeToken });
      forgetEarlierBrowsers.run(current.created_at, current.id);
      return !otherSession.get(current.id, hash, now());
    });
  }

  // Feature deletion runs in this hook and may throw to abort the whole SQL transaction.
  function deleteStoredAccount(accountId) {
    removeAccountSessions.run(accountId);
    const result = deleteAccountData(accountId);
    if (result && typeof result.then === 'function') {
      throw new TypeError('Account deletion callback must be synchronous.');
    }
    entitlements.deleteAccount(accountId);
    const stored = accountEmail.get(accountId); if (stored) clearSignInChallenges(db, stored.email);
    terms.remove(accountId);
    removeAccount.run(accountId);
  }

  // consume spends the deletion code in the transaction that deletes the account.
  async function deleteAccount(token, { consume } = {}) {
    const current = session(token);
    if (!current) throw failure('unauthenticated');
    // Provider termination is outside SQL and may need another attempt later.
    // Until it succeeds the account and the code stay valid.
    if (await beforeAccountDelete({ accountId: current.account.id, token }) !== true) throw new Error('Account deletion precondition failed.');
    return transaction(() => {
      if (!session(token)) throw failure('unauthenticated');
      consume?.();
      recordDeletion('account', current.account.id);
      deleteStoredAccount(current.account.id);
      return { deleted: true };
    });
  }

  // Completes a deletion its reader confirmed earlier, once nothing outside this database stands in its way.
  function finishDeletion(accountId) {
    return transaction(() => {
      if (!accountEmail.get(accountId)) return false;
      recordDeletion('account', accountId);
      deleteStoredAccount(accountId);
      return true;
    });
  }

  // For an operator who has checked who is asking (delete-account.mjs). False if there is no such account.
  async function deleteAccountById(accountId) {
    if (!accountEmail.get(accountId)) return false;
    if (await beforeAccountDelete({ accountId, byOperator: true }) !== true) throw new Error('Account deletion precondition failed.');
    return finishDeletion(accountId);
  }

  function cleanup() {
    return { sessionsDeleted: removeExpired.run(now()).changes };
  }

  function invalidateAllSessions() {
    prepareRestoredSignIn(db);
    // A browser shut out since the backup would be known again.
    renewAllBrowserSecrets.run();
    if(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='justup_billing_accounts'").get())db.prepare('UPDATE justup_billing_accounts SET termination_verified_at=NULL,termination_revision=NULL').run();
    if(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='justup_billing_operations'").get())db.prepare('UPDATE justup_billing_operations SET url=NULL').run();
    return { sessionsDeleted: removeAllSessions.run().changes };
  }

  return { acceptPolicy, signIn, session, logout, logoutOthers, deleteAccount, deleteAccountById, finishDeletion, replayDeletion: { account: deleteStoredAccount }, cleanup, invalidateAllSessions,
    browsersOf,
    accessForAccount: entitlements.accessForAccount,
    applyBillingEvent: entitlements.applyBillingEvent };
}
