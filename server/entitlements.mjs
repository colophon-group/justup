// Persist free periods and reconciled subscription access.
// Read when changing access or adding a signed-event/current-state billing adapter.
import { createHash } from 'node:crypto';
import { createFreeWeekRecords } from './free-week.mjs';
import { createOpeningReader, freeAccessEnd } from './plus-sales.mjs';

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
const MAX_TIMESTAMP = 8_640_000_000_000_000;
// A renewal is billed about an hour after the period ends. Access goes on meanwhile, at most this long.
const RENEWAL_ALLOWANCE_MS = 3 * 3_600_000;
const BILLING_WINDOW_MS = 62 * DAY_MS;

function failure(code, status, message) {
  return Object.assign(new Error(message), { code, status });
}

function validTime(value) {
  return Number.isSafeInteger(value) && value > 0 && value <= MAX_TIMESTAMP;
}

function opaqueHash(kind, value) {
  if (typeof value !== 'string' || value.length < 8 || value.length > 512 || /[\x00-\x1f\x7f]/.test(value)) {
    throw failure('invalid_input', 400, 'Invalid verified event.');
  }
  return createHash('sha256').update(`${kind}:`).update(value).digest('hex');
}

function limited(kind, description) {
  return { kind, fullAccess: false, legacy: false, premium: false, billingEnabled: false,
    until: null, description };
}

// When a subscription row stops giving access. A check in progress (`reconcile_pending`) changes nothing: the last
// settled state holds. Only a subscription that renews has the allowance; Stripe reports a failed attempt as past due.
function grantEnd(row) {
  if (row.paid_through_at == null || !['active', 'cancelled', 'past_due'].includes(row.status)) return 0;
  return row.paid_through_at + (row.status === 'active' ? RENEWAL_ALLOWANCE_MS : 0);
}

function tableExists(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name));
}

// How a reader's access counts for shared limits: 'paid', 'trial' (a free week)
// or 'open' (everyone else, and any access that cannot be read).
export function accessTier(access) {
  if (access?.fullAccess !== true) return 'open';
  return access.kind === 'free' ? 'trial' : 'paid';
}

// Read-only callers, including background workers, must re-read this projection
// at use time. A deleted account never has access.
export function createAccessReader({ db, now = Date.now } = {}) {
  if (!db || typeof now !== 'function') throw new TypeError('Access reader needs a database and clock.');
  const openedAt = createOpeningReader(db);
  const hasAccounts = tableExists(db, 'auth_accounts');
  const account = hasAccounts ? db.prepare('SELECT id FROM auth_accounts WHERE id=?') : null;
  const freePeriod = tableExists(db, 'access_free_periods') ? db.prepare('SELECT kind, ends_at FROM access_free_periods WHERE account_id=?') : null;
  const subscriptions = tableExists(db, 'access_subscriptions')
    ? db.prepare('SELECT status, plan, paid_through_at FROM access_subscriptions WHERE account_id=? ORDER BY paid_through_at DESC') : null;
  const hasRenewal=tableExists(db,'justup_billing_accounts')&&db.prepare('PRAGMA table_info(justup_billing_accounts)').all().some(column=>column.name==='cancel_requested');
  const billingAccount=tableExists(db,'justup_billing_accounts')?db.prepare(`SELECT closing_revision${hasRenewal?',period_ends_at,renewal_stopped,cancel_requested':''} FROM justup_billing_accounts WHERE account_id=?`):null;

  return function accessForAccount(accountId) {
    if (typeof accountId !== 'string' || !accountId || !account) return null;
    const at = now();
    if (!account.get(accountId) || !validTime(at)) return null;
    const billing=billingAccount?.get(accountId);
    if(billing?.closing_revision>0)return limited('pending','Your account is being deleted.');
    // The reader has cancelled, and no check has seen that at Stripe yet.
    const cancelling = billing?.cancel_requested === 1;
    const trial = freePeriod?.get(accountId) ?? null, freeEnd = freeAccessEnd(trial?.ends_at, openedAt());
    const paymentRows = subscriptions?.all(accountId) ?? [];
    // Deleting the account would end such a subscription, also while its payment is late or being checked.
    // A cancelled one stays recorded, but has nothing left to end once its paid time is over.
    const subscribed = paymentRows.some((row) => row.status !== 'ended'
      && !(row.status === 'cancelled' && (row.paid_through_at ?? 0) <= at)) ? { subscribed: true } : {};
    const renewal = !subscribed.subscribed ? {} : billing?.renewal_stopped === 1 ? { renewalStopped: true } : cancelling ? { cancelling } : {};
    const paid = paymentRows.find((row) => grantEnd(row) > at);
    if (paid) {
      const until = new Date(paid.paid_through_at > at ? paid.paid_through_at : grantEnd(paid)).toISOString();
      const cancelled = paid.status === 'cancelled', pastDue = paid.status === 'past_due';
      // The next period is being billed. Its end is known once a check has seen that period at Stripe.
      const beingBilled = paid.status === 'active' && paid.paid_through_at <= at;
      return { kind: cancelled ? 'cancelled' : pastDue ? 'past_due' : 'paid', fullAccess: true,
        legacy: false, premium: true, billingEnabled: false, plan: paid.plan, until, ...subscribed,
        // Also while the next period is still being billed, which keeps the status `active`.
        renewalStopped: cancelled || billing?.renewal_stopped === 1,
        ...(cancelling && !cancelled && billing.renewal_stopped !== 1 ? { cancelling } : {}),
        ...(beingBilled ? { billedUntil: billing?.period_ends_at > at ? new Date(billing.period_ends_at).toISOString() : null } : {}),
        description: cancelled ? 'Paid access remains active until the paid period ends.'
          : pastDue ? 'Payment needs attention; access remains active until the paid period ends.' : 'Paid access is active.' };
    }
    if (freeEnd === null || freeEnd > at) return { kind: 'free', fullAccess: true, legacy: trial?.kind === 'legacy',
      premium: false, billingEnabled: false, until: freeEnd === null ? null : new Date(freeEnd).toISOString(),
      ...(paymentRows.some((row) => row.status === 'past_due') ? { paymentDue: true, ...(cancelling ? { cancelling } : {}) } : renewal),
      ...subscribed, description: 'Free access is active.' };
    // The subscription still exists at Stripe: the reader pays its open invoice instead of buying another one.
    if (paymentRows.some((row) => row.status === 'past_due'))
      return { ...limited('past_due', 'Your last payment failed. Update your payment method to get full access back.'), ...subscribed, ...(cancelling ? { cancelling } : {}) };
    if (paymentRows.some((row) => ['unknown', 'active'].includes(row.status))) return { ...limited('pending', 'Payment status is being checked.'), ...subscribed, ...renewal };
    // A subscription without a paid-through time was never paid, so it granted nothing that could end.
    const paidEnds = paymentRows.filter((row) => row.paid_through_at != null).map((row) => row.paid_through_at);
    // `ended` names the grant that ended last. Every account has had free access.
    const ended = Math.max(...paidEnds) >= freeEnd ? 'paid' : 'free_period';
    return { ...limited('expired', ended === 'paid' ? 'Paid access has ended.' : 'Your free period has ended.'), ended, ...subscribed };
  };
}

export function createEntitlements({ db, now = Date.now, freeWeeks = createFreeWeekRecords({ db, now }), billingEventVerifier = null, onAccessTransition = () => {} } = {}) {
  if (!db || typeof now !== 'function' || (billingEventVerifier !== null && typeof billingEventVerifier !== 'function')) {
    throw new TypeError('Invalid entitlement dependencies.');
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS access_free_periods (
      account_id TEXT PRIMARY KEY REFERENCES auth_accounts(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK(kind IN ('standard','legacy')),
      started_at INTEGER NOT NULL,
      ends_at INTEGER NOT NULL CHECK(ends_at > started_at)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS access_subscriptions (
      subscription_hash TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES auth_accounts(id) ON DELETE CASCADE,
      state_version INTEGER NOT NULL CHECK(state_version > 0),
      status TEXT NOT NULL CHECK(status IN ('unknown','active','cancelled','past_due','ended')),
      plan TEXT CHECK(plan IN ('weekly','monthly')),
      paid_through_at INTEGER,
      reconcile_pending INTEGER NOT NULL CHECK(reconcile_pending IN (0,1))
    ) STRICT;
    CREATE INDEX IF NOT EXISTS access_subscriptions_account ON access_subscriptions(account_id);
    CREATE TABLE IF NOT EXISTS access_billing_events (
      event_hash TEXT PRIMARY KEY,
      canonical_hash TEXT NOT NULL,
      account_id TEXT NOT NULL REFERENCES auth_accounts(id) ON DELETE CASCADE,
      subscription_hash TEXT NOT NULL,
      applied_version INTEGER NOT NULL,
      received_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS access_billing_events_account ON access_billing_events(account_id);
  `);
  const accessForAccount = createAccessReader({ db, now });
  const account = db.prepare('SELECT id FROM auth_accounts WHERE id=?');
  const insertPeriod = db.prepare('INSERT INTO access_free_periods (account_id,kind,started_at,ends_at) VALUES (?,?,?,?)');
  const subscription = db.prepare('SELECT * FROM access_subscriptions WHERE subscription_hash=?');
  const insertSubscription = db.prepare('INSERT INTO access_subscriptions VALUES (?,?,?,?,?,?,?)');
  const reserveSubscription = db.prepare('UPDATE access_subscriptions SET state_version=?,reconcile_pending=1 WHERE subscription_hash=?');
  const updateSubscription = db.prepare(`UPDATE access_subscriptions SET status=?,plan=?,
    paid_through_at=CASE WHEN ? THEN paid_through_at ELSE ? END,reconcile_pending=0 WHERE subscription_hash=?`);
  const billingEvent = db.prepare('SELECT canonical_hash FROM access_billing_events WHERE event_hash=?');
  const insertBillingEvent = db.prepare('INSERT INTO access_billing_events VALUES (?,?,?,?,?,?)');
  const forgetBillingEvents = db.prepare('DELETE FROM access_billing_events WHERE account_id=? AND received_at<?');
  const deletePeriod = db.prepare('DELETE FROM access_free_periods WHERE account_id=?');
  const deleteSubscriptions = db.prepare('DELETE FROM access_subscriptions WHERE account_id=?');
  const deleteBillingEvents = db.prepare('DELETE FROM access_billing_events WHERE account_id=?');

  function transaction(work) {
    db.exec('BEGIN IMMEDIATE');
    try { const result = work(); db.exec('COMMIT'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  function liveAccount(accountId) {
    if (!account.get(accountId)) throw failure('unauthenticated', 401, 'Sign in to continue.');
  }
  // Gives a new account its free week, or what is left of the week its address has already used.
  // Runs in the transaction that creates the account.
  function startFreeWeek(accountId, email, startedAt) {
    if (!freeWeeks.available) throw failure('dependency_unavailable', 503, 'Accounts cannot be created without a free-week key.');
    const week = startedAt + WEEK_MS, used = freeWeeks.usedUntil(email, startedAt);
    // The record holds a date, so it can lie some hours after a week from now.
    const endsAt = used === null ? week : Math.min(used, week);
    if (used === null) freeWeeks.recordUse(email, endsAt);
    insertPeriod.run(accountId, 'standard', endsAt - WEEK_MS, endsAt);
    if (used === null) try{onAccessTransition({ownerId:accountId,event:'free_activated',key:'free-period',viewer:{access:accessForAccount(accountId)},outcome:'active'});}catch{}
  }
  async function applyBillingEvent(rawEvent) {
    if (!billingEventVerifier) throw failure('billing_unavailable', 503, 'Billing is unavailable.');
    const event = await billingEventVerifier(rawEvent);
    if (!event || typeof event.accountId !== 'string' || typeof event.reconcile !== 'function'
        || event.commit !== undefined && typeof event.commit !== 'function') {
      throw failure('invalid_input', 400, 'Invalid verified billing event.');
    }
    const eventHash = opaqueHash('billing-event', event.eventId);
    const subscriptionHash = opaqueHash('subscription', event.subscriptionId);
    const canonical = { accountId: event.accountId, subscriptionHash };
    const canonicalHash = createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
    // Reserve a version before any network read, so that an older snapshot cannot
    // overwrite a newer one. The last settled access holds until this one commits.
    const reservation = transaction(() => {
      liveAccount(event.accountId);
      const oldEvent = billingEvent.get(eventHash);
      if (oldEvent) {
        if (oldEvent.canonical_hash !== canonicalHash) throw failure('billing_conflict', 409, 'Billing event conflict.');
        return { duplicate: true };
      }
      const current = subscription.get(subscriptionHash);
      if (current && current.account_id !== event.accountId) throw failure('billing_conflict', 409, 'Billing event conflict.');
      const version = (current?.state_version ?? 0) + 1;
      if (current) reserveSubscription.run(version, subscriptionHash);
      else insertSubscription.run(subscriptionHash, event.accountId, version, 'unknown', null, null, 1);
      return { version };
    });
    if (reservation.duplicate) return { applied: false, access: accessForAccount(event.accountId) };
    const startedAt = now();
    // The trusted adapter must retrieve the provider's current subscription,
    // prove its account binding and settled paid-through period. A webhook's
    // event time is not a version, even when the event was signed.
    const snapshot = await event.reconcile();
    if (!snapshot || snapshot.accountId !== event.accountId || snapshot.subscriptionId !== event.subscriptionId
        || !validTime(snapshot.observedAt) || snapshot.observedAt < startedAt
        || snapshot.observedAt > now() + 5 * 60_000
        || !['active','cancelled','past_due','ended'].includes(snapshot.status)
        || (snapshot.plan != null && !['weekly','monthly'].includes(snapshot.plan))
        || (snapshot.paidThroughAt != null && (!validTime(snapshot.paidThroughAt)
          || snapshot.plan == null || snapshot.paidThroughAt > snapshot.observedAt + BILLING_WINDOW_MS))
        || (snapshot.status === 'ended' && snapshot.paidThroughAt != null)) {
      throw failure('invalid_input', 400, 'Invalid verified billing state.');
    }
    return transaction(() => {
      liveAccount(event.accountId);
      const recordedEvent = billingEvent.get(eventHash);
      if (recordedEvent) {
        if (recordedEvent.canonical_hash !== canonicalHash) throw failure('billing_conflict', 409, 'Billing event conflict.');
        return { applied: false, access: accessForAccount(event.accountId) };
      }
      const current = subscription.get(subscriptionHash);
      if (current && current.account_id !== event.accountId) throw failure('billing_conflict', 409, 'Billing event conflict.');
      // Another attempt started while this provider snapshot was read. Its
      // reservation is newer; retry this event with a fresh snapshot.
      if (!current?.reconcile_pending || current.state_version !== reservation.version) {
        throw failure('billing_reconcile_required', 409, 'Billing state changed; retry reconciliation.');
      }
      // An ended subscription keeps the time it was paid through; its status alone denies access.
      updateSubscription.run(snapshot.status, snapshot.plan ?? null, snapshot.status === 'ended' ? 1 : 0, snapshot.paidThroughAt ?? null, subscriptionHash);
      forgetBillingEvents.run(event.accountId, now() - 30 * DAY_MS);
      insertBillingEvent.run(eventHash, canonicalHash, event.accountId, subscriptionHash, reservation.version, now());
      // A trusted provider adapter may refuse, which undoes the above, and writes its own records
      // together with the entitlement. It sees the new state, and never runs for a repeated event.
      if(event.commit!==undefined&&event.commit()!==true)throw failure('billing_reconcile_required',409,'Billing state changed; retry reconciliation.');
      const updated = subscription.get(subscriptionHash);
      if (updated.status !== current.status || updated.paid_through_at !== current.paid_through_at) try{onAccessTransition({ownerId:event.accountId,event:'subscription_transition',key:eventHash,viewer:{access:accessForAccount(event.accountId)},outcome:snapshot.status});}catch{}
      return { applied: true, access: accessForAccount(event.accountId) };
    });
  }
  function deleteAccount(accountId) {
    deleteBillingEvents.run(accountId);
    deleteSubscriptions.run(accountId);
    deletePeriod.run(accountId);
  }
  return { accessForAccount, startFreeWeek, applyBillingEvent, deleteAccount };
}
