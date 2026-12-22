// Compares a restored database with Stripe before the API opens. Read when changing
// the restore steps or how a Stripe customer is linked to an account. It only reads
// from Stripe: cancelling and refunding stay with the operator.
import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createStripeTestClient } from './account-provider-clients.mjs';
import { booleanEnv, runtimeEnv } from './config.mjs';
import { openStore, transaction } from './store.mjs';

const idOf = value => typeof value === 'string' ? value : value?.id;
const hash = value => createHash('sha256').update(value).digest('hex');

// {state,updated_at} of a restored database, undefined for one that never was.
function restoreState(db) {
  return db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='justup_billing_restore'").get()
    ? db.prepare('SELECT state,updated_at FROM justup_billing_restore WHERE id=1').get() : undefined;
}
function settle(db, state, now) {
  if (!restoreState(db)) throw new Error('This database was not restored from a backup.');
  db.prepare('UPDATE justup_billing_restore SET state=?,updated_at=? WHERE id=1').run(state, now());
}
export function assertRestoredBillingSettled(db) {
  if (restoreState(db)?.state === 'pending') throw new Error('Compare the restored database with Stripe before starting the API: node server/restored-billing.mjs --check');
}
export function skipRestoredBilling({ db, now = Date.now }) { transaction(db, () => settle(db, 'skipped', now)); }

// Links customers and live subscriptions that the backup does not know to the account
// that holds their reference. Paid access follows from the ordinary restored check.
// Returns the rest by Stripe ID. A failed read changes nothing.
export async function checkRestoredBilling({ db, client, now = Date.now }) {
  const before = restoreState(db);
  if (!before) throw new Error('This database was not restored from a backup.');
  const customers = await client.everyCustomer(), subscriptions = await client.everyLiveSubscription();
  return transaction(db, () => {
    const byReference = db.prepare(`SELECT * FROM justup_billing_accounts WHERE billing_reference=?
      AND account_id IN (SELECT id FROM auth_accounts WHERE account_expires_at IS NULL OR account_expires_at>?)`);
    const referenceOf = value => typeof value.metadata?.justup_reference === 'string' ? value.metadata.justup_reference : null;
    const count = values => { const counts = new Map(); for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1); return counts; };
    const perCustomer = count(subscriptions.map(value => idOf(value.customer))), owners = new Map();
    // The one customer of a reference, or among several the only one with a live subscription.
    const holderOf = reference => {
      const all = customers.filter(customer => referenceOf(customer) === reference), paying = all.filter(customer => perCustomer.has(customer.id));
      return all.length === 1 ? all[0] : paying.length === 1 ? paying[0] : null;
    };
    // Once the API has been open, Stripe's lists may be older than what it has recorded since.
    const settled = db.prepare("SELECT 1 FROM access_subscriptions WHERE subscription_hash=? AND reconcile_pending=0 AND status<>'ended'");
    const checkingOut = db.prepare(`SELECT 1 FROM justup_billing_operations WHERE id=? AND (status IN ('pending','running','ambiguous') OR status='ready' AND expires_at>?)`);
    let customersLinked = 0, subscriptionsLinked = 0;
    for (const customer of customers) {
      const reference = referenceOf(customer), account = reference === null ? null : byReference.get(reference, now());
      if (!account || account.customer_id !== customer.id && (account.customer_id !== null || holderOf(reference) !== customer)) continue;
      if (account.customer_id === null) {
        db.prepare('UPDATE justup_billing_accounts SET customer_id=?,termination_revision=NULL,termination_verified_at=NULL WHERE account_id=?').run(customer.id, account.account_id);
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
        db.prepare(`UPDATE justup_billing_accounts SET subscription_id=?,settled_invoice_id=NULL,settled_charge_id=NULL,
          current_checkout_operation_id=NULL WHERE account_id=?`).run(subscription.id, account.account_id);
        subscriptionsLinked++;
      }
      // A repeated comparison leaves settled access alone.
      else if (settled.get(hash(`subscription:${subscription.id}`))) continue;
      // Paused until the check has read its state, so that the reader cannot buy a second one.
      db.prepare(`INSERT INTO access_subscriptions(subscription_hash,account_id,state_version,status,plan,paid_through_at,reconcile_pending) VALUES(?,?,1,'unknown',NULL,NULL,1)
        ON CONFLICT(subscription_hash) DO UPDATE SET state_version=state_version+1,reconcile_pending=1`).run(hash(`subscription:${subscription.id}`), account.account_id);
      db.prepare(`INSERT INTO justup_billing_restored(account_id) VALUES(?)
        ON CONFLICT(account_id) DO UPDATE SET failures=0,failure=NULL,retry_at=0`).run(account.account_id);
    }
    const unmatchedCustomers = customers.map(customer => customer.id).filter(id => !owners.has(id) && !perCustomer.has(id));
    // Charged and listed here, so their next event need not be reported again. A customer without a
    // subscription may still pay an open checkout, and that has to be reported.
    const known = db.prepare('INSERT OR REPLACE INTO justup_billing_unknown_customers VALUES(?,?)');
    for (const id of new Set(unmatchedSubscriptions.map(value => value.customer).filter(id => !owners.has(id)))) known.run(id, now());
    settle(db, 'checked', now);
    return { customersLinked, subscriptionsLinked, unmatchedSubscriptions, unmatchedCustomers };
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const [mode, ...rest] = process.argv.slice(2);
  if (rest.length || !['--check', '--skip'].includes(mode)) throw new Error('Usage: node server/restored-billing.mjs --check | --skip');
  let config;
  if (mode === '--check') {
    // The queue runner's configuration holds the only Stripe key.
    config = (await import('./runner-adapter.mjs')).readRunnerConfig();
    if (config.stripeBilling?.enabled !== true) throw new Error('The runner configuration has no Stripe key.');
  } else config = { dbPath: runtimeEnv(process.env, 'DB_PATH'), sharedState: booleanEnv(process.env, 'SHARED_STATE') };
  if (!config.dbPath || !lstatSync(config.dbPath).isFile()) throw new Error('Name the restored application database at its live path.');
  process.umask(config.sharedState ? 0o007 : 0o077);
  const store = openStore(config.dbPath, { sharedState: config.sharedState === true });
  try {
    if (mode === '--skip') { skipRestoredBilling({ db: store.db }); console.log(JSON.stringify({ restoredBilling: 'skipped' })); }
    else console.log(JSON.stringify({ restoredBilling: 'checked', ...await checkRestoredBilling({ db: store.db, client: createStripeTestClient(config.stripeBilling) }) }, null, 2));
  } finally { store.close(); }
}
