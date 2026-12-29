// Compares a restored database with Stripe before the API opens. Read when changing
// the restore steps or how a Stripe customer is linked to an account. The one thing it
// changes at Stripe is to expire open checkouts; cancelling and refunding stay with the operator.
import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createStripeClient } from './account-provider-clients.mjs';
import { bindStripeScope } from './stripe-billing.mjs';
import { booleanEnv, runtimeEnv } from './config.mjs';
import { openStore, transaction } from './store.mjs';
import { reportRefusal } from './database.mjs';

// `code` tells the operator's tools why, because a message may name a customer.
const failure = (code, message, cause) => Object.assign(new Error(message, { cause }), { code });
const notRestored = () => failure('not_restored', 'This database was not restored from a backup.');
const idOf = value => typeof value === 'string' ? value : value?.id;
const hash = value => createHash('sha256').update(value).digest('hex');

// {state,updated_at} of a restored database, undefined for one that never was.
function restoreState(db) {
  return db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='justup_billing_restore'").get()
    ? db.prepare('SELECT state,updated_at FROM justup_billing_restore WHERE id=1').get() : undefined;
}
function settle(db, state, now) {
  if (!restoreState(db)) throw notRestored();
  db.prepare('UPDATE justup_billing_restore SET state=?,updated_at=? WHERE id=1').run(state, now());
}
export function assertRestoredBillingSettled(db) {
  if (restoreState(db)?.state === 'pending') throw new Error('Compare the restored database with Stripe before starting the API or the runner: node server/restored-billing.mjs --check');
}
export function skipRestoredBilling({ db, now = Date.now }) { transaction(db, () => settle(db, 'skipped', now)); }

const referenceOf = value => typeof value.metadata?.justup_reference === 'string' ? value.metadata.justup_reference : null;
// A checkout opened before the restore could be paid after the comparison, for a customer
// or subscription this database does not know. One that is open no more is either expired
// or completed, and then its subscription is in the list that is read next.
async function expireOpenCheckouts(client) {
  const open = async () => (await client.everyOpenCheckout()).filter(session => referenceOf(session) !== null);
  // A refused session may just have been completed; the second list decides. The key is new
  // for each run, because Stripe repeats a stored failure for the same one.
  const run = randomUUID();
  for (const session of await open()) try { await client.expireCheckout(session.id, { idempotencyKey: `justup/restore/${run}/${session.id}` }); } catch { /* See above. */ }
  const left = (await open()).length;
  if (left) throw failure('checkouts_open', `${left} open checkouts could not be expired.`);
}

// Links customers and live subscriptions that the backup does not know to the account
// that holds their reference. Paid access follows from the ordinary restored check.
// Returns the rest by Stripe ID. A failure leaves the database as it is and can be repeated.
export async function checkRestoredBilling({ db, client, now = Date.now }) {
  const before = restoreState(db);
  if (!before) throw notRestored();
  let customers, subscriptions;
  try {
    // Once the API is open, the open checkouts are its own and settle through their events.
    if (before.state === 'pending') await expireOpenCheckouts(client);
    customers = await client.everyCustomer(); subscriptions = await client.everyLiveSubscription();
  } catch (error) {
    // `refused`: Stripe answered and rejected the request, as it does for a wrong key or one that lacks a right.
    const code = ['checkouts_open', 'provider_account_mismatch', 'provider_mode_mismatch'].includes(error.code) ? error.code : error.refused ? 'stripe_refused' : 'stripe_unavailable';
    throw failure(code, `The comparison with Stripe failed: ${error.message} Nothing was changed in the database; run the command again.`, error);
  }
  return transaction(db, () => {
    const byReference = db.prepare('SELECT * FROM justup_billing_accounts WHERE billing_reference=?');
    const count = values => { const counts = new Map(); for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1); return counts; };
    const perCustomer = count(subscriptions.map(value => idOf(value.customer))), owners = new Map();
    // The one customer of a reference, or among several the only one with a live subscription.
    const holderOf = reference => {
      const all = customers.filter(customer => referenceOf(customer) === reference), paying = all.filter(customer => perCustomer.has(customer.id));
      return all.length === 1 ? all[0] : paying.length === 1 ? paying[0] : null;
    };
    // Once the API has been open, Stripe's lists may be older than what it has recorded since. A check in progress or
    // failed leaves what is settled in place, so the status alone tells.
    const settled = db.prepare("SELECT 1 FROM access_subscriptions WHERE subscription_hash=? AND status IN ('active','cancelled','past_due')");
    const checkingOut = db.prepare(`SELECT 1 FROM justup_billing_operations WHERE id=? AND (status IN ('pending','running','ambiguous') OR status='ready' AND expires_at>?)`);
    let customersLinked = 0, subscriptionsLinked = 0;
    for (const customer of customers) {
      const reference = referenceOf(customer), account = reference === null ? null : byReference.get(reference);
      if (!account || account.customer_id !== customer.id && (account.customer_id !== null || holderOf(reference) !== customer)) continue;
      if (account.customer_id === null) {
        db.prepare('UPDATE justup_billing_accounts SET customer_id=?,termination_revision=NULL,termination_verified_at=NULL,next_check_at=0,check_failures=0 WHERE account_id=?').run(customer.id, account.account_id);
        customersLinked++;
      }
      owners.set(customer.id, account);
    }
    const unmatchedSubscriptions = [];
    for (const subscription of subscriptions) {
      const customerId = idOf(subscription.customer), account = owners.get(customerId);
      if (!account || referenceOf(subscription) !== account.billing_reference || perCustomer.get(customerId) !== 1
          || account.subscription_id !== null && account.subscription_id !== subscription.id && settled.get(hash(`subscription:${account.subscription_id}`))) {
        unmatchedSubscriptions.push({ subscription: subscription.id, customer: customerId });
        continue;
      }
      // Ending the billing of a closing account cancels everything its customer has.
      if (account.closing_revision > 0) continue;
      // An open checkout of the serving API settles through its own event.
      if (before.state !== 'pending' && checkingOut.get(account.current_checkout_operation_id, now())) continue;
      if (account.subscription_id !== subscription.id) {
        // The earlier checkout and payment say nothing about this subscription.
        db.prepare(`UPDATE justup_billing_accounts SET subscription_id=?,settled_invoice_id=NULL,cancel_requested=0,cancel_subscription_id=NULL,renewal_stopped=0,period_ends_at=NULL,
          current_checkout_operation_id=NULL WHERE account_id=?`).run(subscription.id, account.account_id);
        subscriptionsLinked++;
      }
      // A repeated comparison leaves settled access alone.
      else if (settled.get(hash(`subscription:${subscription.id}`))) continue;
      // Paused until the check has read its state, so that the reader cannot buy a second one.
      db.prepare(`INSERT INTO access_subscriptions(subscription_hash,account_id,state_version,status,plan,paid_through_at,reconcile_pending) VALUES(?,?,1,'unknown',NULL,NULL,1)
        ON CONFLICT(subscription_hash) DO UPDATE SET state_version=state_version+1,status='unknown',reconcile_pending=1`).run(hash(`subscription:${subscription.id}`), account.account_id);
      db.prepare('UPDATE justup_billing_accounts SET next_check_at=0,check_failures=0 WHERE account_id=?').run(account.account_id);
    }
    const unmatchedCustomers = customers.map(customer => customer.id).filter(id => !owners.has(id) && !perCustomer.has(id));
    // Charged and listed here, so their next event need not be reported again. A customer without a
    // subscription is not charged now; should that change, it has to be reported.
    const known = db.prepare('INSERT OR REPLACE INTO justup_billing_unknown_customers VALUES(?,?)');
    for (const id of new Set(unmatchedSubscriptions.map(value => value.customer).filter(id => !owners.has(id)))) known.run(id, now());
    // Several of one customer come first and together: only one of them is to be cancelled.
    unmatchedSubscriptions.sort((a, b) => perCustomer.get(b.customer) - perCustomer.get(a.customer) || (a.customer < b.customer ? -1 : a.customer > b.customer ? 1 : 0));
    settle(db, 'checked', now);
    return { customersLinked, subscriptionsLinked, unmatchedSubscriptions, unmatchedCustomers };
  });
}

// readConfig and createClient are injected by tests; the runner's configuration holds the only Stripe key.
export async function restoredBillingCommand({ args, env = process.env, createClient = createStripeClient, now,
  readConfig = async () => (await import('./runner-adapter.mjs')).readRunnerConfig(undefined, env) }) {
  const [mode] = args;
  if (args.length !== 1 || !['--check', '--skip'].includes(mode)) throw new Error('Usage: node server/restored-billing.mjs --check | --skip');
  const config = mode === '--check' ? await readConfig() : { dbPath: runtimeEnv(env, 'DB_PATH'), sharedState: booleanEnv(env, 'SHARED_STATE') };
  if (!config.dbPath) throw new Error('Name the restored application database at its live path.');
  process.umask(config.sharedState ? 0o007 : 0o077);
  const store = openStore(config.dbPath, { sharedState: config.sharedState === true });
  try {
    if (!restoreState(store.db)) throw notRestored();
    if (mode === '--check' && !['test', 'live'].includes(config.stripeBilling?.mode)) throw failure('stripe_key_missing', 'The runner configuration has no Stripe key.');
    if (mode === '--check') {
      bindStripeScope(store.db, config.stripeBilling);
      return { restoredBilling: 'checked', ...await checkRestoredBilling({ db: store.db, client: createClient(config.stripeBilling), now }) };
    }
    skipRestoredBilling({ db: store.db, now });
    return { restoredBilling: 'skipped' };
  } finally { store.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try { console.log(JSON.stringify(await restoredBillingCommand({ args: process.argv.slice(2) }), null, 2)); } catch (error) {
    if (!reportRefusal(error)) {
      console.error(error.message);
      console.log(JSON.stringify({ restoredBilling: 'failed', error: /^[a-z_]{1,64}$/u.test(error.code) ? error.code : 'internal_error' }));
      process.exitCode = 1;
    }
  }
}
