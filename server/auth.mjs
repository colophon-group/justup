// Accounts keyed by email address, and their SQLite sessions. Read when changing
// authentication or deletion. The caller proves control of the address first
// (sign-in-codes.mjs); cookies, origin checks and rate limits live in http.mjs.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { accountLocale, clearPendingAccountNotices, queueAccountNotice } from './account-notices.mjs';
import { normalizedEmail } from './account-provider-clients.mjs';
import { createEntitlements } from './entitlements.mjs';
import { createFreeWeekRecords } from './free-week.mjs';
import { clearAccountChallenges, clearBrowserAccountChallenge, clearEarlierAccountChallenges, clearSignInChallenges, prepareRestoredSignIn } from './sign-in-codes.mjs';
import { createTermsAcceptance } from './terms-acceptance.mjs';

const MAX_TIMESTAMP = 8_640_000_000_000_000;
const DAY_MS = 86_400_000;
// The privacy notice names these days, so no setting changes them.
export const SESSION_DAYS = 30;
export const ADDRESS_CHANGE_UNDO_DAYS = 14;
export const ADDRESS_CHANGE_UNDO_MS = ADDRESS_CHANGE_UNDO_DAYS * DAY_MS;
const ERROR_DETAILS = {
  invalid_input: [400, 'Invalid account input.'],
  code_expired: [410, 'The code has expired.'],
  terms_acceptance_required: [409, 'Accept the current Terms to continue.'],
  unauthenticated: [401, 'Sign in to continue.'],
  address_in_use: [409, 'There is already an account with this address. Choose another, or delete that account first.'],
  address_unchanged: [409, 'This is already your address.'],
  address_change_pending: [409, 'Your address was changed recently. Wait until the 14-day undo period ends before changing it again.'],
  address_changed: [409, 'The address of this account was changed.'],
  address_change_expired: [409, 'This address change can no longer be undone.'],
  account_closed: [409, 'This account is closed and will be deleted when the 14-day period ends.'],
  billing_termination_pending: [409, 'Your account is being deleted.'],
};

function failure(code, details) {
  const [status, message] = ERROR_DETAILS[code];
  return Object.assign(new Error(message), { code, status, ...(details ? { details } : {}) });
}

const iso = value => value == null ? null : new Date(value).toISOString();

/**
 * Single check across both `auth_accounts.email` and `auth_address_changes.old_email`.
 * Call inside the write transaction before creating an account or changing an address.
 */
export function addressInUse(db, email) {
  const normalized = normalizedEmail(email);
  return Boolean(
    db.prepare('SELECT 1 FROM auth_accounts WHERE email = ?').get(normalized)
    || db.prepare('SELECT 1 FROM auth_address_changes WHERE old_email = ?').get(normalized),
  );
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

export function createAuth({ db, config = {}, now = Date.now, terms = createTermsAcceptance({ db, config, now }), freeWeeks = createFreeWeekRecords({ db, config, now }), deleteAccountData = () => {}, deleteAccountRecord = null, recordDeletion = () => {},
  billingEventVerifier = null, onAccessTransition, beforeAccountDelete = () => true, onAccountClosed = () => {}, startClosingDeletion = () => true }) {
  const sessionTtlMs = config.sessionTtlMs ?? SESSION_DAYS * 86_400_000;
  if (!Number.isSafeInteger(sessionTtlMs) || sessionTtlMs < 1 || sessionTtlMs > MAX_TIMESTAMP
      || typeof now !== 'function' || typeof deleteAccountData !== 'function' || (deleteAccountRecord !== null && typeof deleteAccountRecord !== 'function') || typeof recordDeletion !== 'function' || typeof beforeAccountDelete !== 'function' || typeof onAccountClosed !== 'function' || typeof startClosingDeletion !== 'function') {
    throw new TypeError('Invalid authentication configuration.');
  }

  const entitlements = createEntitlements({ db, now, freeWeeks, billingEventVerifier, onAccessTransition });
  const byEmail = db.prepare('SELECT * FROM auth_accounts WHERE email = ?');
  const byId = db.prepare('SELECT * FROM auth_accounts WHERE id = ?');
  const accountEmail = db.prepare('SELECT email FROM auth_accounts WHERE id = ?');
  const changeByAccount = db.prepare('SELECT * FROM auth_address_changes WHERE account_id = ?');
  const changeByOldEmail = db.prepare('SELECT * FROM auth_address_changes WHERE old_email = ?');
  const pruneExpiredUnclosed = db.prepare('DELETE FROM auth_address_changes WHERE closed_at IS NULL AND undo_until <= ?');
  const expiredClosedAccounts = db.prepare(`
    SELECT c.account_id
    FROM auth_address_changes c
    LEFT JOIN justup_billing_accounts b ON b.account_id = c.account_id
    WHERE c.closed_at IS NOT NULL AND c.undo_until <= ? AND coalesce(b.closing_revision, 0) = 0
    ORDER BY c.undo_until, c.account_id
    LIMIT 32
  `);
  const billingClosing = db.prepare('SELECT 1 FROM justup_billing_accounts WHERE account_id = ? AND closing_revision > 0');
  const knownBrowsers = db.prepare('SELECT browser_secret AS secret, browsers_known_from AS knownFrom FROM auth_accounts WHERE email = ?');
  const knownBrowsersByOldEmail = db.prepare(`
    SELECT a.browser_secret AS secret, a.browsers_known_from AS knownFrom
    FROM auth_address_changes c JOIN auth_accounts a ON a.id = c.account_id
    WHERE c.old_email = ? AND c.undo_until > ?
  `);
  const forgetEarlierBrowsers = db.prepare('UPDATE auth_accounts SET browsers_known_from = max(browsers_known_from, ?) WHERE id = ?');
  const renewAllBrowserSecrets = db.prepare('UPDATE auth_accounts SET browser_secret = randomblob(16)');
  const sessionRow = db.prepare(`
    SELECT a.id, a.email, s.created_at, s.expires_at, c.changed_at, c.undo_until, c.closed_at
    FROM auth_sessions s
    JOIN auth_accounts a ON a.id = s.account_id
    LEFT JOIN auth_address_changes c ON c.account_id = a.id
    WHERE s.token_hash = ? AND s.expires_at > ?
  `);
  const insertSession = db.prepare(`
    INSERT INTO auth_sessions (token_hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)
  `);
  const earliestStart = db.prepare(`SELECT max(browsers_known_from,
    coalesce((SELECT max(created_at) + 1 FROM auth_sessions WHERE account_id = auth_accounts.id), 0)) AS at FROM auth_accounts WHERE id = ?`);
  const sessionAccount = db.prepare('SELECT account_id FROM auth_sessions WHERE token_hash = ?');
  const removeSession = db.prepare('DELETE FROM auth_sessions WHERE token_hash = ?');
  const removeOtherSessions = db.prepare('DELETE FROM auth_sessions WHERE account_id = ? AND token_hash <> ?');
  const removeAccountSessions = db.prepare('DELETE FROM auth_sessions WHERE account_id = ?');
  const removeExpired = db.prepare('DELETE FROM auth_sessions WHERE expires_at <= ?');
  const removeAllSessions = db.prepare('DELETE FROM auth_sessions');
  const removeEarlierSessions = db.prepare('DELETE FROM auth_sessions WHERE account_id = ? AND created_at < ?');
  const otherSession = db.prepare('SELECT 1 FROM auth_sessions WHERE account_id = ? AND token_hash <> ? AND expires_at > ? LIMIT 1');
  const insertOwner = db.prepare('INSERT INTO justup_owners (id) VALUES (?)');
  const removeOwner = db.prepare('DELETE FROM justup_owners WHERE id = ?');
  const insertAccount = db.prepare('INSERT INTO auth_accounts (id, email, created_at) VALUES (?, ?, ?)');
  const updateAccountEmail = db.prepare('UPDATE auth_accounts SET email = ? WHERE id = ?');
  const insertAddressChange = db.prepare('INSERT INTO auth_address_changes (id, account_id, old_email, changed_at, undo_until, closed_at) VALUES (?, ?, ?, ?, ?, NULL)');
  const deleteAddressChange = db.prepare('DELETE FROM auth_address_changes WHERE id = ?');
  const markAddressChangeClosed = db.prepare('UPDATE auth_address_changes SET closed_at = ? WHERE id = ?');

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
      const timestamp = now();
      pruneExpiredUnclosed.run(timestamp);
      const reserved = changeByOldEmail.get(email);
      if (reserved) {
        if (billingClosing.get(reserved.account_id)) throw failure('billing_termination_pending');
        if (reserved.undo_until > timestamp) {
          throw failure('address_changed', {
            changedAt: iso(reserved.changed_at),
            undoUntil: iso(reserved.undo_until),
            closedAt: iso(reserved.closed_at),
          });
        }
        throw failure('account_closed', { closedAt: iso(reserved.closed_at), deleteAt: iso(reserved.undo_until) });
      }
      let account = byEmail.get(email);
      if (account) {
        const change = changeByAccount.get(account.id);
        if (change?.closed_at != null) {
          throw failure('account_closed', { closedAt: iso(change.closed_at), deleteAt: iso(change.undo_until) });
        }
      }
      consume?.();
      const created = !account;
      if (created) {
        if (addressInUse(db, email)) throw failure('address_in_use');
        beforeCreate?.();
        account = { id: randomUUID(), email };
        insertOwner.run(account.id);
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
    if (!row || row.closed_at != null) return null;
    return {
      account: publicAccount(row),
      expiresAt: row.expires_at,
      access: entitlements.accessForAccount(row.id),
      addressChange: row.changed_at != null && row.undo_until > timestamp
        ? { changedAt: iso(row.changed_at), undoUntil: iso(row.undo_until) }
        : null,
    };
  }

  function logout(token, codeToken = null) {
    const hash = tokenHash(token);
    if (!hash) return false;
    return transaction(() => {
      const row = sessionAccount.get(hash);
      if (!row || removeSession.run(hash).changes !== 1) return false;
      if (codeToken) clearBrowserAccountChallenge(db, codeToken, row.account_id);
      return true;
    });
  }

  // What the known-browser cookies of the account with this address depend on (known-browser.mjs).
  // During the 14-day undo window, a browser already known for the previous address stays recognised.
  const browsersOf = email => knownBrowsers.get(email) ?? knownBrowsersByOldEmail.get(email, now()) ?? null;

  // Internal lookup of an active address change for an account (never serialize `oldEmail` to HTTP).
  function addressChangeFor(accountId) {
    const row = changeByAccount.get(accountId);
    if (!row) return null;
    const timestamp = now();
    if (row.closed_at == null && row.undo_until <= timestamp) return null;
    return { oldEmail: row.old_email, changedAt: row.changed_at, undoUntil: row.undo_until, closedAt: row.closed_at };
  }

  // Atomically moves a signed-in account to a proven new email address, reserving the old address
  // for 14 days, signing out all other sessions, clearing open codes, copying the free-week mark
  // and queueing a notice to the old address.
  function changeAddress(token, { email, locale = 'en', consume } = {}) {
    const newEmail = normalizedEmail(email);
    const hash = tokenHash(token);
    if (!hash) throw failure('unauthenticated');
    return transaction(() => {
      const timestamp = now();
      const current = sessionRow.get(hash, timestamp);
      if (!current || current.closed_at != null) throw failure('unauthenticated');
      pruneExpiredUnclosed.run(timestamp);
      if (billingClosing.get(current.id)) throw failure('billing_termination_pending');
      if (changeByAccount.get(current.id)) throw failure('address_change_pending');
      if (newEmail === current.email) throw failure('address_unchanged');
      if (addressInUse(db, newEmail)) throw failure('address_in_use');
      consume?.();
      const oldEmail = current.email;
      const undoUntil = timestamp + ADDRESS_CHANGE_UNDO_MS;
      insertAddressChange.run(randomUUID(), current.id, oldEmail, timestamp, undoUntil);
      updateAccountEmail.run(newEmail, current.id);
      removeOtherSessions.run(current.id, hash);
      clearAccountChallenges(db, current.id, [oldEmail, newEmail]);
      freeWeeks.copyUse?.(oldEmail, newEmail, timestamp);
      queueAccountNotice(db, {
        accountId: current.id,
        email: oldEmail,
        kind: 'address_changed',
        locale: accountLocale(db, current.id, locale),
        createdAt: timestamp,
        aboutAt: timestamp,
      });
      return {
        account: { id: current.id, email: newEmail },
        createdAt: current.created_at,
        expiresAt: current.expires_at,
        addressChange: { changedAt: iso(timestamp), undoUntil: iso(undoUntil) },
      };
    });
  }

  // Reverses an address change within its 14-day window using a proven sign-in code for the old address.
  // Reopens a closed account (without clearing any recorded renewal cancellation), ends all sessions,
  // signs this browser in, records the journal entry and queues a notice to the removed address.
  function undoAddressChange({ email, acceptance = null }, { consume, previousToken, afterAuthenticated, locale = 'en' } = {}) {
    const oldEmail = normalizedEmail(email);
    return transaction(() => {
      const timestamp = now();
      pruneExpiredUnclosed.run(timestamp);
      const change = changeByOldEmail.get(oldEmail);
      if (!change) throw failure('address_change_expired');
      if (change.undo_until <= timestamp) {
        if (change.closed_at != null) throw failure('account_closed', { closedAt: iso(change.closed_at), deleteAt: iso(change.undo_until) });
        throw failure('address_change_expired');
      }
      const account = byId.get(change.account_id);
      if (!account) throw failure('address_change_expired');
      if (billingClosing.get(account.id)) throw failure('billing_termination_pending');
      if (acceptance !== null) {
        if (!terms.current(acceptance)) throw failure('code_expired');
        terms.record(account.id, acceptance);
      }
      consume?.();
      const wasClosed = change.closed_at != null;
      recordDeletion('address_change', change.id, wasClosed ? { keepClosing: account.id } : undefined);
      const otherEmail = account.email;
      updateAccountEmail.run(oldEmail, account.id);
      deleteAddressChange.run(change.id);
      removeAccountSessions.run(account.id);
      const previous = tokenHash(previousToken);
      if (previous) removeSession.run(previous);
      clearAccountChallenges(db, account.id, [oldEmail, otherEmail]);
      clearPendingAccountNotices(db, account.id);
      if (otherEmail !== oldEmail) {
        queueAccountNotice(db, {
          accountId: account.id,
          email: otherEmail,
          kind: 'address_change_undone',
          locale: accountLocale(db, account.id, locale),
          createdAt: timestamp,
          aboutAt: timestamp,
        });
      }
      const issued = issueSession({ id: account.id, email: oldEmail }, timestamp);
      forgetEarlierBrowsers.run(issued.createdAt, account.id);
      authenticatedCallback(afterAuthenticated, account.id);
      return { ...issued, wasClosed };
    });
  }

  // Closes an account whose present address asked for deletion during the 14-day undo window.
  // Returns null if the 14-day window already ended so the caller can proceed with immediate deletion.
  function closeAccount(token, { consume, locale = 'en' } = {}) {
    const hash = tokenHash(token);
    if (!hash) throw failure('unauthenticated');
    return transaction(() => {
      const timestamp = now();
      const current = sessionRow.get(hash, timestamp);
      if (!current || current.closed_at != null) throw failure('unauthenticated');
      pruneExpiredUnclosed.run(timestamp);
      const change = changeByAccount.get(current.id);
      if (!change) return null;
      if (change.closed_at != null) throw failure('unauthenticated');
      if (billingClosing.get(current.id)) throw failure('billing_termination_pending');
      consume?.();
      recordDeletion('address_closing', current.id);
      markAddressChangeClosed.run(timestamp, change.id);
      removeAccountSessions.run(current.id);
      clearAccountChallenges(db, current.id, [current.email, change.old_email]);
      const hookResult = onAccountClosed(current.id);
      if (hookResult && typeof hookResult.then === 'function') throw new TypeError('Account closing callback must be synchronous.');
      const noticeLocale = accountLocale(db, current.id, locale);
      queueAccountNotice(db, {
        accountId: current.id,
        email: change.old_email,
        kind: 'account_closed_old',
        locale: noticeLocale,
        createdAt: timestamp,
        aboutAt: change.undo_until,
      });
      queueAccountNotice(db, {
        accountId: current.id,
        email: null,
        kind: 'account_closed_present',
        locale: noticeLocale,
        createdAt: timestamp,
        aboutAt: change.undo_until,
      });
      return { deleted: false, closed: true, closedAt: iso(timestamp), deleteAt: iso(change.undo_until) };
    });
  }

  // Ends the sessions of the account that began before this one, and the codes requested before it. A later
  // sign-in proved the address again, so an older session, which may be stolen, cannot end it or its code.
  // For the same reason it makes only the browsers unknown that signed in before it. `codeToken` is this browser's own
  // code request, which stays: after the clock was set back it can look older. Returns whether no other session is left.
  function logoutOthers(token, codeToken) {
    return transaction(() => {
      const hash = tokenHash(token), current = hash && sessionRow.get(hash, now());
      if (!current || current.closed_at != null) throw failure('unauthenticated');
      removeEarlierSessions.run(current.id, current.created_at);
      clearSignInChallenges(db, current.email, { before: current.created_at, keep: codeToken });
      clearEarlierAccountChallenges(db, current.id, { before: current.created_at, keep: codeToken });
      forgetEarlierBrowsers.run(current.created_at, current.id);
      return !otherSession.get(current.id, hash, now());
    });
  }

  // Feature deletion runs in this hook and may throw to abort the whole SQL transaction.
  function deleteStoredAccount(accountId) {
    if (deleteAccountRecord) {
      deleteAccountRecord(accountId);
      return;
    }
    recordDeletion('account', accountId);
    const result = deleteAccountData(accountId);
    if (result && typeof result.then === 'function') {
      throw new TypeError('Account deletion callback must be synchronous.');
    }
    const stored = accountEmail.get(accountId), change = changeByAccount.get(accountId);
    if (stored) clearSignInChallenges(db, stored.email);
    if (change) clearSignInChallenges(db, change.old_email);
    removeOwner.run(accountId);
  }

  // consume spends the deletion code in the transaction that deletes or closes the account.
  // During the 14-day address-change window, a code sent to the old address deletes at once,
  // while a code sent to the present address closes the account until the 14 days end.
  async function deleteAccount(token, { email, consume, locale = 'en' } = {}) {
    const current = session(token);
    if (!current) throw failure('unauthenticated');
    const activeChange = addressChangeFor(current.account.id);
    if (activeChange && email !== undefined && normalizedEmail(email) !== activeChange.oldEmail) {
      const closed = closeAccount(token, { consume, locale });
      if (closed !== null) return closed;
    }
    // Provider termination is outside SQL and may need another attempt later.
    // Until it succeeds the account and the code stay valid.
    if (await beforeAccountDelete({ accountId: current.account.id, token }) !== true) throw new Error('Account deletion precondition failed.');
    return transaction(() => {
      const live = session(token);
      if (!live) throw failure('unauthenticated');
      pruneExpiredUnclosed.run(now());
      const change = changeByAccount.get(live.account.id);
      if (change && email !== undefined && normalizedEmail(email) !== change.old_email) throw failure('code_expired');
      consume?.();
      deleteStoredAccount(live.account.id);
      return { deleted: true };
    });
  }

  // Completes a deletion its reader confirmed earlier, once nothing outside this database stands in its way.
  function finishDeletion(accountId) {
    return transaction(() => {
      if (!accountEmail.get(accountId)) return false;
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
    const timestamp = now();
    const sessionsDeleted = removeExpired.run(timestamp).changes;
    pruneExpiredUnclosed.run(timestamp);
    for (const { account_id: accountId } of expiredClosedAccounts.all(timestamp)) {
      try {
        if (startClosingDeletion(accountId) === true) finishDeletion(accountId);
      } catch (error) {
        if (!['billing_termination_pending', 'billing_termination_unavailable', 'not_found'].includes(error?.code)) throw error;
      }
    }
    return { sessionsDeleted };
  }

  function invalidateAllSessions() {
    prepareRestoredSignIn(db);
    // A browser shut out since the backup would be known again.
    renewAllBrowserSecrets.run();
    db.prepare('UPDATE justup_billing_accounts SET termination_verified_at=NULL,termination_revision=NULL').run();
    db.prepare('UPDATE justup_billing_operations SET url=NULL').run();
    return { sessionsDeleted: removeAllSessions.run().changes };
  }

  return { acceptPolicy, signIn, session, logout, logoutOthers, changeAddress, undoAddressChange, addressChangeFor, deleteAccount, deleteAccountById, finishDeletion, cleanup, invalidateAllSessions,
    browsersOf,
    accessForAccount: entitlements.accessForAccount,
    applyBillingEvent: entitlements.applyBillingEvent };
}
