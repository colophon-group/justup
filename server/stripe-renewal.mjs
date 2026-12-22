// Cancelling and resuming the renewal of a subscription from inside Justup. This module changes the subscription at
// Stripe and says why it refuses; the check it runs in (`reconcile` in stripe-billing.mjs) records the access.
import {randomUUID} from 'node:crypto';
import {stripeRenewalStopped,stripeRequiredStop,stripeSubscriptionLive} from './stripe-billing-protocol.mjs';
import {problem} from './store.mjs';

export const RENEWAL_KINDS=['cancel_renewal','resume_renewal'];

/** The change the account is waiting for. The same request again gets it; the opposite one has to wait for it. */
export function renewalUnderWay(db,owner,kind) {
  const operation=db.prepare("SELECT * FROM justup_billing_operations WHERE account_id=? AND kind IN ('cancel_renewal','resume_renewal') AND status IN ('pending','running')").get(owner);
  if(operation&&operation.kind!==kind)throw problem('billing_pending',409);
  return operation??null;
}

/** The subscription has ended, or ends with the period that is paid or being billed. */
export const renewalCancelled=subscription=>!stripeSubscriptionLive(subscription)||subscription.status==='active'&&stripeRenewalStopped(subscription);
const renews=subscription=>stripeSubscriptionLive(subscription)&&!stripeRenewalStopped(subscription);

/**
 * Brings the subscription to what the reader asked for and returns it as it is then, with the reason if that was
 * refused. A subscription whose payment failed has no paid period to run out, so cancelling ends it at once. One that
 * a refund or dispute would stop again is not resumed.
 */
export async function changeRenewal({client,change,operationId,subscription,settledPeriods,earlierDispute,now,signal}) {
  const cancel=change==='cancel_renewal',reached=cancel?renewalCancelled:renews;
  const refusal=current=>{
    if(reached(current)||cancel)return null;
    if(!stripeSubscriptionLive(current))return 'billing_subscription_ended';
    return stripeRequiredStop({subscription:{...current,cancel_at_period_end:false,cancel_at:null},settledPeriods,earlierDispute,now})?'billing_renewal_refused':null;
  };
  const refused=refusal(subscription);
  if(refused||reached(subscription))return {subscription,refused};
  // Stripe repeats the first answer to a key. Asking for a state twice is harmless, an old answer about it is not.
  const options={signal,idempotencyKey:`justup/${operationId}/${randomUUID()}`};
  try{
    if(!cancel)subscription=subscription.cancel_at_period_end?await client.setRenewal(subscription.id,true,options):await client.clearCancellationDate(subscription.id,options);
    else subscription=subscription.status==='active'?await client.setRenewal(subscription.id,false,options):await client.cancelSubscription(subscription.id,options);
  }catch(error){
    // The answer was lost, or the subscription changed meanwhile. It says itself which.
    subscription=await client.retrieveSubscription(subscription.id,{signal});
    const late=refusal(subscription);if(late)return {subscription,refused:late};
    if(!reached(subscription))throw error;
  }
  if(!reached(subscription))throw problem('billing_evidence_invalid',503);
  return {subscription,refused:null};
}
