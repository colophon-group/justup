// Pure Stripe billing projections. These functions grant no access,
// read no credentials and perform no network or persistence operations.
const DAY = 86_400_000;
const fail = (code = 'billing_evidence_invalid', status = 400) => {
  throw Object.assign(new Error('Billing evidence could not be verified.'), {code, status});
};
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const id = (value, prefix) => typeof value === 'string' && new RegExp(`^${prefix}_[A-Za-z0-9]{1,128}$`).test(value);
/** The ID of a charge. Stripe names charges of cards `ch_…`, and those of a bank account `py_…`. */
export const stripeChargeId = value => id(value,'ch') || id(value,'py');
const ref = value => typeof value === 'string' && /^[A-Za-z0-9_-]{32,128}$/.test(value);
const integer = value => Number.isSafeInteger(value) && value >= 0;
const objectId = value => typeof value === 'string' ? value : plain(value) ? value.id : null;
const timestamp = value => Number.isSafeInteger(value) && value > 0 && Number.isSafeInteger(value * 1000);
const livemodeOf = mode => mode === 'live' ? true : mode === 'test' ? false : fail();
const CHECKOUT_PREFIX = { test: 'cs_test_', live: 'cs_live_' };
// `identifier` has been checked by the caller.
function ownObject(value, object, identifier, mode) {
  const live = livemodeOf(mode);
  if (!plain(value) || value.object !== object || value.livemode !== live || value.id !== identifier) fail();
}
function oneItem(value) {
  if (!plain(value) || value.object !== 'list' || value.has_more !== false
      || !Array.isArray(value.data) || value.data.length !== 1) fail();
  return value.data[0];
}

// Whom an already signature-verified event is about: a customer, or for a dispute the charge, since a dispute names no
// customer. A dispute without a charge ID this file knows has neither: asking Stripe to send it again would not help.
// Null when the event is not Justup's business. Only the ID that is returned is checked; the others are not read,
// and an unexpected one must not lose the event. Event time, metadata claims and account ownership are ignored.
export function stripeEventReference(event, {accountId, mode} = {}) {
  const live = livemodeOf(mode);
  if (!plain(event) || event.object !== 'event' || event.livemode !== live
      || !id(accountId, 'acct') || event.account != null && event.account !== accountId
      || event.context != null || typeof event.type !== 'string' || event.type.length > 128) fail();
  const objects = {
    'customer.subscription.created':'subscription',
    'customer.subscription.updated':'subscription',
    'customer.subscription.deleted':'subscription',
    'invoice.paid':'invoice',
    'invoice.payment_succeeded':'invoice',
    'invoice.payment_failed':'invoice',
    'invoice.voided':'invoice',
    'invoice.marked_uncollectible':'invoice',
    'checkout.session.completed':'checkout.session',
    'checkout.session.async_payment_succeeded':'checkout.session',
    'checkout.session.async_payment_failed':'checkout.session',
    'checkout.session.expired':'checkout.session',
    'charge.refunded':'charge',
    'charge.dispute.created':'dispute',
    'charge.dispute.closed':'dispute',
  };
  if (!Object.hasOwn(objects,event.type)) return null;
  const value = event.data?.object;
  if (!plain(value) || value.object !== objects[event.type] || value.livemode !== live) fail();
  if (value.object === 'dispute') {
    const chargeId = objectId(value.charge);
    return {customerId:null, chargeId:stripeChargeId(chargeId) ? chargeId : null};
  }
  // Justup always sells to a customer; anything else in this Stripe account is not its business.
  if (value.customer == null) return null;
  const customerId = objectId(value.customer);
  if (!id(customerId,'cus')) fail();
  return {customerId, chargeId:null};
}

export function stripeHostedUrl(kind, value, mode) {
  const live = livemodeOf(mode), otherMarker = live ? 'test_' : 'live_';
  if (typeof value !== 'string' || value.length > 4096 || /[^\x21-\x7e]|\\/.test(value)) fail();
  let url;
  try {url = new URL(value);} catch {fail();}
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.href !== value) fail();
  if (kind === 'checkout') {
    if (url.hostname !== 'checkout.stripe.com'
        || !new RegExp(`^\\/[cg]\\/pay\\/${CHECKOUT_PREFIX[mode]}[A-Za-z0-9]+$`).test(url.pathname)
        || url.search) fail();
  } else if (kind === 'portal') {
    if (url.hostname !== 'billing.stripe.com' || url.hash) fail();
    let token;
    if (url.pathname === '/p/session') {
      if ([...url.searchParams.keys()].join(',') !== 'secret') fail();
      token = url.searchParams.get('secret') ?? '';
    } else if (url.pathname.startsWith('/p/session/')) {
      if (url.search) fail();
      token = url.pathname.slice('/p/session/'.length);
    } else fail();
    if (!/^[A-Za-z0-9_-]+$/.test(token) || token.startsWith(otherMarker)) fail();
  } else if (kind === 'invoice') {
    const match = /^\/i\/acct_[A-Za-z0-9]+\/([A-Za-z0-9_-]+)$/.exec(url.pathname);
    if (url.hostname !== 'invoice.stripe.com' || !match || url.hash || match[1].startsWith(otherMarker)) fail();
  } else fail();
  return value;
}

// Where Stripe sends the reader back: the membership page in their language. `billing=return` only asks the
// page to have the payment checked; it says nothing about the outcome.
const RETURN = '?billing=return#membership';
// The reader's language, in which Stripe shows its pages.
const LOCALES = ['en','de','fr','it','es'];
export function stripeReturnUrl(origin, locale) {
  return returnUrl(`${origin}/${locale === 'en' ? '' : `${locale}/`}${RETURN}`);
}
function returnUrl(value) {
  if (typeof value !== 'string') fail();
  let url;
  try {url = new URL(value);} catch {fail();}
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !/^\/(?:(?:de|fr|it|es)\/)?$/.test(url.pathname)
      || url.search + url.hash !== RETURN || url.href !== value) fail();
  return url.href;
}

export function stripeCheckoutFields({priceId, customerId, billingReference, returnTo, locale, expiresAt, now = Date.now()} = {}) {
  if (!id(priceId,'price') || !id(customerId,'cus') || !ref(billingReference) || !LOCALES.includes(locale)
      || !Number.isSafeInteger(now) || !timestamp(expiresAt)
      || expiresAt * 1000 < now + 30 * 60_000 || expiresAt * 1000 > now + 31 * 60_000) fail();
  return {
    mode:'subscription', locale, customer:customerId, client_reference_id:billingReference,
    'metadata[justup_reference]':billingReference,
    'subscription_data[metadata][justup_reference]':billingReference,
    'line_items[0][price]':priceId, 'line_items[0][quantity]':'1',
    'allowed_payment_method_types[0]':'card', allow_promotion_codes:'false',
    'managed_payments[enabled]':'false',
    // The price is charged in its own currency, never converted to the reader's.
    'adaptive_pricing[enabled]':'false',
    'automatic_tax[enabled]':'false', success_url:returnUrl(returnTo), cancel_url:returnUrl(returnTo),
    expires_at:String(expiresAt),
  };
}

export function stripePortalFields({customerId, configurationId, returnTo, locale} = {}) {
  if (!id(customerId,'cus') || !id(configurationId,'bpc') || !LOCALES.includes(locale)) fail();
  return {customer:customerId, locale, configuration:configurationId, return_url:returnUrl(returnTo)};
}

function subscriptionEvidence(subscription, binding, offer, mode) {
  const live = livemodeOf(mode);
  if (!plain(offer) || !['weekly','monthly'].includes(offer.plan) || !/^[a-z]{3}$/.test(offer.currency ?? '')
      || !Number.isSafeInteger(offer.amount) || offer.amount < 1 || offer.amount > 1_000_000_000
      || offer.interval !== (offer.plan === 'weekly' ? 'week' : 'month')) fail();
  if (!plain(binding) || !id(binding.customerId,'cus') || !id(binding.subscriptionId,'sub')
      || !ref(binding.billingReference) || typeof binding.accountId !== 'string' || !binding.accountId) fail();
  ownObject(subscription,'subscription',binding.subscriptionId,mode);
  if (objectId(subscription.customer) !== binding.customerId
      || subscription.metadata?.justup_reference !== binding.billingReference
      || subscription.collection_method !== 'charge_automatically' || subscription.on_behalf_of != null
      || subscription.application != null || subscription.transfer_data != null
      || !['active','past_due','canceled','unpaid','incomplete','incomplete_expired','paused','trialing'].includes(subscription.status)
      || typeof subscription.cancel_at_period_end !== 'boolean') fail();
  const item = oneItem(subscription.items);
  if (!plain(item) || item.object !== 'subscription_item' || !id(item.id,'si')
      || item.subscription !== binding.subscriptionId || item.quantity !== 1) fail();
  const price = item.price;
  if (!plain(price) || !id(price.id,'price') || price.object !== 'price' || price.livemode !== live
      || price.type !== 'recurring' || price.billing_scheme !== 'per_unit'
      || price.currency !== offer.currency || price.unit_amount !== offer.amount
      || price.custom_unit_amount != null || price.transform_quantity != null || !plain(price.recurring)
      || price.recurring.interval !== offer.interval || price.recurring.interval_count !== 1
      || price.recurring.usage_type !== 'licensed' || price.recurring.trial_period_days != null) fail();
  if (!timestamp(item.current_period_start) || !timestamp(item.current_period_end)
      || item.current_period_start >= item.current_period_end) fail();
  return {item,plan:offer.plan,offer};
}

// Invoice aggregate dates do not define service. Exactly one non-prorated line,
// one successful on-Stripe payment and its current charge must agree. `refunded` means the whole charge was
// given back; a partial refund leaves the period paid. `disputed` stays true after the bank has decided.
// Every amount here is in the currency of our price. When Stripe has let the reader pay in another one, only
// `presentment_details` says so (`localCurrency`), and nothing is ever compared with it.
export function stripeSettledPeriod({subscription,invoice,paymentIntent,charge,binding,offer,mode,now=Date.now()} = {}) {
  const live = livemodeOf(mode);
  const {item} = subscriptionEvidence(subscription,binding,offer,mode);
  if (!Number.isSafeInteger(now) || now <= 0) fail();
  if (!id(invoice?.id,'in')) fail();
  ownObject(invoice,'invoice',invoice.id,mode);
  if (objectId(invoice.customer) !== binding.customerId || invoice.status !== 'paid'
      || invoice.collection_method !== 'charge_automatically' || invoice.currency !== offer.currency
      || invoice.parent?.type !== 'subscription_details'
      || objectId(invoice.parent.subscription_details?.subscription) !== binding.subscriptionId
      || !['subscription_create','subscription_cycle'].includes(invoice.billing_reason)
      || invoice.amount_due !== offer.amount || invoice.amount_paid !== offer.amount
      || invoice.amount_remaining !== 0 || !integer(invoice.post_payment_credit_notes_amount)
      || invoice.pre_payment_credit_notes_amount !== 0) fail();
  const line = oneItem(invoice.lines), parent = line?.parent?.subscription_item_details;
  if (!plain(line) || line.object !== 'line_item' || line.livemode !== live
      || line.parent?.type !== 'subscription_item_details' || parent?.proration !== false
      || parent.subscription_item !== item.id || objectId(parent.subscription) !== binding.subscriptionId
      || line.pricing?.type !== 'price_details' || line.pricing.price_details?.price !== item.price.id
      || line.quantity !== 1 || line.amount !== offer.amount || line.currency !== offer.currency
      || !timestamp(line.period?.start) || !timestamp(line.period?.end)
      || line.period.start >= line.period.end || line.period.start * 1000 > now
      || line.period.end > item.current_period_end
      || line.period.end * 1000 > now + 62 * DAY) fail();
  const payment = oneItem(invoice.payments);
  if (!plain(payment) || payment.object !== 'invoice_payment' || payment.livemode !== live
      || payment.status !== 'paid' || objectId(payment.invoice) !== invoice.id
      || payment.amount_paid !== offer.amount || payment.currency !== offer.currency
      || payment.payment?.type !== 'payment_intent' || !id(payment.payment.payment_intent,'pi')) fail();
  ownObject(paymentIntent,'payment_intent',payment.payment.payment_intent,mode);
  if (objectId(paymentIntent.customer) !== binding.customerId || paymentIntent.status !== 'succeeded'
      || paymentIntent.currency !== offer.currency || paymentIntent.amount_received !== offer.amount
      || paymentIntent.amount !== offer.amount || !stripeChargeId(objectId(paymentIntent.latest_charge))) fail();
  ownObject(charge,'charge',objectId(paymentIntent.latest_charge),mode);
  if (objectId(charge.customer) !== binding.customerId || objectId(charge.payment_intent) !== paymentIntent.id
      || charge.currency !== offer.currency || charge.amount !== offer.amount || charge.amount_captured !== offer.amount
      || charge.paid !== true || charge.captured !== true || typeof charge.refunded !== 'boolean'
      || !integer(charge.amount_refunded) || charge.refunded !== (charge.amount_refunded === charge.amount)
      || typeof charge.disputed !== 'boolean' || charge.status !== 'succeeded') fail();
  return {invoiceId:invoice.id,chargeId:charge.id,paidThroughAt:line.period.end * 1000,refunded:charge.refunded,disputed:charge.disputed,
    localCurrency:[paymentIntent,charge].some(({presentment_details:shown})=>shown!=null&&shown.presentment_currency!==offer.currency)};
}

const latest = periods => periods.reduce((newest, period) => !newest || period.paidThroughAt > newest.paidThroughAt ? period : newest, null);

/** The subscription goes on and does not say yet that only cards may pay its invoices. Checkout has no field for that, and
    without it the page of an unpaid invoice offers whatever the Stripe account allows. */
export const stripeNeedsCardsOnly = subscription => ['active','past_due'].includes(subscription.status)
  && !subscription.cancel_at_period_end && subscription.cancel_at == null
  && subscription.payment_settings?.payment_method_types?.join() !== 'card';

/** Stripe can still renew or collect this subscription. */
export const stripeSubscriptionLive = subscription => !['canceled','incomplete_expired'].includes(subscription.status);

/** The subscription will not renew after its current period. A later `cancel_at` lets it renew until then. */
export const stripeRenewalStopped = subscription => !stripeSubscriptionLive(subscription)
  || subscription.cancel_at_period_end === true
  || subscription.cancel_at != null && subscription.cancel_at <= subscription.items?.data?.[0]?.current_period_end;

/** A renewal that stays unpaid this long after the paid period is given up: little of its time would be left. */
export const STRIPE_GIVE_UP_MS = {weekly:3 * DAY, monthly:14 * DAY};

/**
 * What a refund or dispute asks of a live subscription. A full refund of the current period ends it at once. A
 * dispute, on this period or an earlier one, lets the paid period run out and stops the renewal; if that period is
 * over, the next one is already being charged and the subscription ends at once. So does one whose renewal failed
 * and stayed unpaid too long, or was cancelled before.
 */
export function stripeRequiredStop({subscription,settledPeriods=[],earlierDispute=false,now} = {}) {
  if (!Number.isSafeInteger(now)) fail();
  if (!stripeSubscriptionLive(subscription)) return null;
  const newest = latest(settledPeriods), item = subscription.items?.data?.[0], owed = ['past_due','unpaid'].includes(subscription.status);
  if (newest?.refunded) return 'now';
  if (owed && now >= (newest?.paidThroughAt ?? item.current_period_start * 1000) + STRIPE_GIVE_UP_MS[item.price.recurring.interval === 'week' ? 'weekly' : 'monthly']) return 'now';
  // The reader does not want this renewal, and Stripe would go on trying to charge it.
  if (owed && stripeRenewalStopped(subscription)) return 'now';
  if (!earlierDispute && !settledPeriods.some(period => period.disputed)) return null;
  if (!newest || newest.paidThroughAt <= now) return 'now';
  return stripeRenewalStopped(subscription) ? null : 'at_period_end';
}

export function stripeEntitlementSnapshot({subscription,settledPeriods=[],newestInvoice=null,binding,offer,mode,observedAt} = {}) {
  const {plan} = subscriptionEvidence(subscription,binding,offer,mode);
  if (!Number.isSafeInteger(observedAt) || observedAt <= 0 || !Array.isArray(settledPeriods)
      || settledPeriods.length > 2) fail();
  const allowed = new Set([objectId(subscription.latest_invoice),binding.settledInvoiceId].filter(Boolean));
  for (const period of settledPeriods) {
    if (!plain(period) || !allowed.has(period.invoiceId) || !id(period.invoiceId,'in')
        || !Number.isSafeInteger(period.paidThroughAt) || period.paidThroughAt <= 0
        || period.paidThroughAt > observedAt + 62 * DAY) fail();
  }
  const newest = latest(settledPeriods), paidThroughAt = newest?.paidThroughAt ?? null;
  const canKeepPaidPeriod = ['active','past_due','unpaid','canceled'].includes(subscription.status) && !newest?.refunded;
  // A first payment that is still open is owed like a failed renewal. A renewal not attempted yet is still being
  // billed, also when the reader has already cancelled the period it pays for.
  const owed = ['incomplete','past_due','unpaid'].includes(subscription.status) && !newest?.refunded;
  const beingBilled = subscription.status === 'active' && ['draft','open'].includes(newestInvoice?.status) && newestInvoice.attempt_count === 0;
  const status = owed ? 'past_due' : !canKeepPaidPeriod ? 'ended'
    : stripeRenewalStopped(subscription) && !beingBilled ? 'cancelled' : 'active';
  return {accountId:binding.accountId,subscriptionId:binding.subscriptionId,observedAt,status,plan,
    paidThroughAt:status === 'ended' ? null : paidThroughAt};
}

// Nothing can charge the customer any more: no checkout can be paid and no subscription is live.
// A caller must compare closure revision and session again in its final SQL
// transaction. This pure predicate is not an authorization or deletion receipt.
export function stripeTerminationReady({closingRevision,proof,binding,mode,now=Date.now()} = {}) {
  const live = mode === 'live' ? true : mode === 'test' ? false : null;
  const empty = value => plain(value) && value.object === 'list' && value.has_more === false
    && Array.isArray(value.data) && value.data.length === 0;
  return live !== null && integer(closingRevision) && closingRevision >= 1 && plain(proof) && plain(binding)
    && proof.closureRevision === closingRevision && proof.unresolvedOperations === 0
    && integer(now) && integer(proof.verifiedAt) && proof.verifiedAt <= now && now-proof.verifiedAt <= 30_000
    && id(binding.customerId,'cus') && ref(binding.billingReference)
    && plain(proof.customer) && proof.customer.object === 'customer' && proof.customer.livemode === live
    && proof.customer.id === binding.customerId && proof.customer.metadata?.justup_reference === binding.billingReference
    && empty(proof.openCheckouts) && empty(proof.liveSubscriptions);
}
