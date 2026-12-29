// Accounts keyed by email address, and their SQLite sessions. Read when changing
// authentication or deletion. The caller proves control of the address first
// (sign-in-codes.mjs); cookies, origin checks and rate limits live in http.mjs.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { normalizedEmail } from './account-provider-clients.mjs';
import { createEntitlements } from './entitlements.mjs';
import { createFreeWeekRecords } from './free-week.mjs';
import { POLICY_LOCALES, policyScopes } from './policies.mjs';
import { clearSignInChallenges, prepareRestoredSignIn } from './sign-in-codes.mjs';

const MAX_TIMESTAMP = 8_640_000_000_000_000;
// The privacy notice names these days, so no setting changes them.
export const SESSION_DAYS = 30;
const ERROR_DETAILS = {
  invalid_input: [400, 'Invalid account input.'],
  code_expired: [410, 'The code has expired.'],
  unauthenticated: [401, 'Sign in to continue.'],
  policy_unavailable: [503, 'This is unavailable right now. Try again later.'],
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

export function createAuth({ db, config = {}, now = Date.now, freeWeeks = createFreeWeekRecords({ db, config, now }), deleteAccountData = () => {}, recordDeletion = () => {},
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
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS auth_sessions (
      token_hash BLOB PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES auth_accounts(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS auth_sessions_account ON auth_sessions(account_id);
    CREATE INDEX IF NOT EXISTS auth_sessions_expiry ON auth_sessions(expires_at);
    CREATE TABLE IF NOT EXISTS auth_registration_acceptance (
      account_id TEXT PRIMARY KEY REFERENCES auth_accounts(id) ON DELETE CASCADE,
      accepted_at INTEGER NOT NULL,
      usage_version TEXT NOT NULL CHECK(length(usage_version) BETWEEN 1 AND 100),
      locale TEXT NOT NULL CHECK(locale IN ('en','de','fr','it','es')),
      reviewed_locale TEXT NOT NULL CHECK(reviewed_locale IN ('en','de','fr','it','es')),
      adult_and_capable INTEGER NOT NULL CHECK(adult_and_capable = 1),
      policy_scope_json TEXT NOT NULL CHECK(length(policy_scope_json) <= 4096)
    ) STRICT;
  `);

  const entitlements = createEntitlements({ db, now, freeWeeks, billingEventVerifier, onAccessTransition });
  const byEmail = db.prepare('SELECT * FROM auth_accounts WHERE email = ?');
  const accountEmail = db.prepare('SELECT email FROM auth_accounts WHERE id = ?');
  const sessionRow = db.prepare(`
    SELECT a.id, a.email, s.expires_at
    FROM auth_sessions s JOIN auth_accounts a ON a.id = s.account_id
    WHERE s.token_hash = ? AND s.expires_at > ?
  `);
  const insertSession = db.prepare(`
    INSERT INTO auth_sessions (token_hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)
  `);
  const removeSession = db.prepare('DELETE FROM auth_sessions WHERE token_hash = ?');
  const removeExpired = db.prepare('DELETE FROM auth_sessions WHERE expires_at <= ?');
  const removeAllSessions = db.prepare('DELETE FROM auth_sessions');
  const removeAccountSessions = db.prepare('DELETE FROM auth_sessions WHERE account_id = ?');
  const removeAccount = db.prepare('DELETE FROM auth_accounts WHERE id = ?');
  const insertAccount = db.prepare('INSERT INTO auth_accounts (id, email, created_at) VALUES (?, ?, ?)');

  const insertAcceptance = db.prepare(`
    INSERT INTO auth_registration_acceptance
      (account_id, accepted_at, usage_version, locale, reviewed_locale, adult_and_capable, policy_scope_json)
    VALUES (?, ?, ?, ?, ?, 1, ?)
  `);
  const removeAcceptance = db.prepare('DELETE FROM auth_registration_acceptance WHERE account_id = ?');

  // Checks the declaration made with a request for a sign-in code and returns the
  // exact notices it refers to, for signIn to record with a new account.
  function acceptPolicy(declaration) {
    if (!declaration || typeof declaration !== 'object' || Array.isArray(declaration)
        || Object.keys(declaration).sort().join(',') !== 'adultAndCapable,locale,usageVersion'
        || declaration.adultAndCapable !== true || !POLICY_LOCALES.includes(declaration.locale)
        || typeof declaration.usageVersion !== 'string') throw failure('invalid_input');
    // policyScopes returns only allowlisted notice metadata and exact asset
    // identities. Never copy runtime configuration or browser-provided hashes.
    const scope = policyScopes(config)[declaration.locale];
    if (!scope.reviewed) throw failure('policy_unavailable');
    if (declaration.usageVersion !== scope.version) throw failure('invalid_input');
    return JSON.stringify(scope);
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
    insertSession.run(digest(token), account.id, timestamp, expiresAt);
    return { account: publicAccount(account), token, expiresAt };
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
        // Only trusted local callers, the seed and tests, omit the acceptance.
        if (acceptance !== null) {
          const scope = JSON.parse(acceptance);
          // The notices changed after the code was requested: ask again.
          if (JSON.stringify(policyScopes(config)[scope.locale]) !== acceptance) throw failure('code_expired');
          insertAcceptance.run(account.id, timestamp, scope.version, scope.locale, scope.reviewedLocale, acceptance);
        }
        entitlements.startFreeWeek(account.id, email, timestamp);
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

  // Feature deletion runs in this hook and may throw to abort the whole SQL transaction.
  function deleteStoredAccount(accountId) {
    removeAccountSessions.run(accountId);
    const result = deleteAccountData(accountId);
    if (result && typeof result.then === 'function') {
      throw new TypeError('Account deletion callback must be synchronous.');
    }
    entitlements.deleteAccount(accountId);
    const stored = accountEmail.get(accountId); if (stored) clearSignInChallenges(db, stored.email);
    removeAcceptance.run(accountId);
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
    if(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='justup_billing_accounts'").get())db.prepare('UPDATE justup_billing_accounts SET termination_verified_at=NULL,termination_revision=NULL').run();
    if(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='justup_billing_operations'").get())db.prepare('UPDATE justup_billing_operations SET url=NULL').run();
    return { sessionsDeleted: removeAllSessions.run().changes };
  }

  return { acceptPolicy, signIn, session, logout, deleteAccount, deleteAccountById, finishDeletion, replayDeletion: { account: deleteStoredAccount }, cleanup, invalidateAllSessions,
    accessForAccount: entitlements.accessForAccount,
    applyBillingEvent: entitlements.applyBillingEvent };
}
