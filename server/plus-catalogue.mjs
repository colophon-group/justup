// What Justup sells, and the Stripe objects that needs. Data and pure functions only: they compare an object
// Stripe returned with its definition here. deploy/stripe/catalogue.mjs reads and creates the objects.
import { createHash } from 'node:crypto';
import { STRIPE_API_VERSION } from './account-provider-clients.mjs';

export const PRICES = Object.freeze([
  // Never delete a line that was sold: subscribers keep the price they bought. One line per plan is `current`.
  { plan: 'weekly', currency: 'usd', amount: 300, interval: 'week', lookupKey: 'justup_plus_weekly_usd_300', current: true },
  { plan: 'monthly', currency: 'usd', amount: 1000, interval: 'month', lookupKey: 'justup_plus_monthly_usd_1000', current: true },
].map(Object.freeze));
export const currentPrices = (catalogue = PRICES) => catalogue.filter(line => line.current);
export const currentPrice = (plan, catalogue = PRICES) => catalogue.find(line => line.current && line.plan === plan) ?? null;

const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const priceId = value => typeof value === 'string' && /^price_[A-Za-z0-9]{1,128}$/.test(value);
const livemodeOf = mode => mode === 'live' ? true : mode === 'test' ? false : null;

function recurringPrice(price, mode) {
  const live = livemodeOf(mode);
  return live !== null && plain(price) && price.object === 'price' && priceId(price.id) && price.livemode === live
    && price.type === 'recurring' && price.billing_scheme === 'per_unit'
    && Number.isSafeInteger(price.unit_amount) && price.unit_amount >= 1 && price.unit_amount <= 1_000_000_000
    && /^[a-z]{3}$/.test(price.currency ?? '') && price.custom_unit_amount == null
    && price.transform_quantity == null && plain(price.recurring)
    && price.recurring.interval_count === 1 && price.recurring.usage_type === 'licensed'
    && price.recurring.trial_period_days == null;
}

// A price that a new checkout may sell for `plan` in `mode`: active, with the current line's lookup key and terms.
export function sellable(price, plan, mode, catalogue = PRICES) {
  const line = currentPrice(plan, catalogue);
  return Boolean(line && recurringPrice(price, mode) && price.active === true && price.lookup_key === line.lookupKey
    && price.currency === line.currency && price.unit_amount === line.amount && price.recurring.interval === line.interval
    && (price.currency_options == null || plain(price.currency_options) && Object.keys(price.currency_options).every(currency => currency === line.currency)));
}

// Any price Justup has ever sold, for checking an existing subscription. Ignores id, `active` and lookup key.
export function recognised(price, mode, catalogue = PRICES) {
  if (!recurringPrice(price, mode)) return null;
  return catalogue.find(line => line.currency === price.currency && line.amount === price.unit_amount
    && line.interval === price.recurring.interval) ?? null;
}

// Stripe metadata that marks an object as one of this catalogue.
export const MARK = 'justup_catalogue';
// What buyers see: the name and description on the payment page, and the statement text beside the charge on their card
// statement (at most 22 characters). null means that Stripe shows none.
export const STATEMENT_TEXT = 'JUSTUP PLUS';
export const PRODUCT = Object.freeze({ name: 'Justup Plus', description: null, statementText: STATEMENT_TEXT, mark: 'plus' });

// Exactly the events `stripeEventReference` reads. Never add `invoice.created`: Stripe holds a renewal back for
// up to 72 hours while an endpoint does not answer it.
export const WEBHOOK_EVENTS = Object.freeze([
  'customer.subscription.created', 'customer.subscription.updated', 'customer.subscription.deleted',
  'invoice.paid', 'invoice.payment_succeeded', 'invoice.payment_failed', 'invoice.voided', 'invoice.marked_uncollectible',
  'checkout.session.completed', 'checkout.session.async_payment_succeeded', 'checkout.session.async_payment_failed', 'checkout.session.expired',
  'charge.refunded', 'charge.dispute.created', 'charge.dispute.closed',
]);

export const definitionHash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// The fields that create each object, in Stripe's names.
export const productFields = () => ({
  name: PRODUCT.name, active: true, statement_descriptor: PRODUCT.statementText,
  ...(PRODUCT.description === null ? {} : { description: PRODUCT.description }), metadata: { [MARK]: PRODUCT.mark },
});
export const priceFields = (line, productId) => ({
  product: productId, active: true, currency: line.currency, unit_amount: line.amount, billing_scheme: 'per_unit',
  recurring: { interval: line.interval, interval_count: 1, usage_type: 'licensed' }, lookup_key: line.lookupKey,
});
// Readers pay, correct a receipt and change their card in the portal. Plan changes are not sold, and cancelling and
// resuming happen in Justup's own dialogs.
const portalDefinition = origin => ({
  business_profile: { privacy_policy_url: `${origin}/privacy.html`, terms_of_service_url: `${origin}/usage.html` },
  default_return_url: `${origin}/`,
  features: {
    payment_method_update: { enabled: true },
    invoice_history: { enabled: true },
    customer_update: { enabled: true, allowed_updates: ['address', 'email', 'name'] },
    subscription_update: { enabled: false },
    subscription_cancel: { enabled: false },
  },
  login_page: { enabled: false },
});
// The mark is the definition's own hash, so a changed definition is a new configuration beside the old one.
export const portalMark = origin => definitionHash(portalDefinition(origin)).slice(0, 16);
export const portalFields = origin => ({ ...portalDefinition(origin), metadata: { [MARK]: portalMark(origin) } });
export const endpointFields = origin => ({
  url: `${origin}/api/v1/billing/stripe/webhook`, api_version: STRIPE_API_VERSION, enabled_events: [...WEBHOOK_EVENTS],
});

// Comparisons return one `{field, wanted, found}` per difference. Stripe leaves out or nulls what is not set.
const orNull = value => value ?? null;
const sorted = value => Array.isArray(value) ? [...new Set(value)].sort() : orNull(value);
const differences = rows => rows.filter(([, wanted, found]) => JSON.stringify(wanted) !== JSON.stringify(found))
  .map(([field, wanted, found]) => ({ field, wanted, found }));

export const productDiffers = product => differences([
  ['name', PRODUCT.name, orNull(product.name)],
  ['active', true, orNull(product.active)],
  ['description', PRODUCT.description, orNull(product.description)],
  ['statement_descriptor', PRODUCT.statementText, orNull(product.statement_descriptor)],
  ['unit_label', null, orNull(product.unit_label)],
  ['images', [], product.images ?? []],
  [`metadata.${MARK}`, PRODUCT.mark, orNull(product.metadata?.[MARK])],
]);

// `price` was read with its `currency_options`: a second currency there would be charged instead of the line's own.
export const priceDiffers = (price, line, productId) => differences([
  ['product', productId, orNull(price.product)],
  ['active', true, orNull(price.active)],
  ['currency', line.currency, orNull(price.currency)],
  ['currency_options', [], Object.keys(price.currency_options ?? {}).filter(currency => currency !== line.currency).sort()],
  ['unit_amount', line.amount, orNull(price.unit_amount)],
  ['type', 'recurring', orNull(price.type)],
  ['billing_scheme', 'per_unit', orNull(price.billing_scheme)],
  ['recurring.interval', line.interval, orNull(price.recurring?.interval)],
  ['recurring.interval_count', 1, orNull(price.recurring?.interval_count)],
  ['recurring.usage_type', 'licensed', orNull(price.recurring?.usage_type)],
  ['recurring.trial_period_days', null, orNull(price.recurring?.trial_period_days)],
  ['custom_unit_amount', null, orNull(price.custom_unit_amount)],
  ['transform_quantity', null, orNull(price.transform_quantity)],
  ['lookup_key', line.lookupKey, orNull(price.lookup_key)],
]);

// Tax fields have no wanted value while automatic tax is off. The command shows them for a person to judge.
export const productTax = product => ({ tax_code: orNull(product.tax_code) });
export const priceTax = price => ({ tax_behavior: orNull(price.tax_behavior) });

export function portalDiffers(configuration, origin) {
  const wanted = portalDefinition(origin), features = configuration.features ?? {};
  // `browser_binding` protects a session and lets a reader do nothing, so either value is right. Any other function
  // that is not named above must be off.
  const unnamed = Object.keys(features).filter(name => !Object.hasOwn(wanted.features, name) && name !== 'browser_binding').sort();
  return differences([
    ['active', true, orNull(configuration.active)],
    ['business_profile.headline', null, orNull(configuration.business_profile?.headline)],
    ['business_profile.privacy_policy_url', wanted.business_profile.privacy_policy_url, orNull(configuration.business_profile?.privacy_policy_url)],
    ['business_profile.terms_of_service_url', wanted.business_profile.terms_of_service_url, orNull(configuration.business_profile?.terms_of_service_url)],
    ['default_return_url', wanted.default_return_url, orNull(configuration.default_return_url)],
    ...Object.entries(wanted.features).map(([name, { enabled }]) => [`features.${name}.enabled`, enabled, orNull(features[name]?.enabled)]),
    ['features.customer_update.allowed_updates', wanted.features.customer_update.allowed_updates, sorted(features.customer_update?.allowed_updates)],
    ['features.payment_method_update.payment_method_configuration', null, orNull(features.payment_method_update?.payment_method_configuration)],
    ...unnamed.map(name => [`features.${name}.enabled`, false, features[name] === null ? false : orNull(features[name].enabled)]),
    ['login_page.enabled', false, orNull(configuration.login_page?.enabled)],
    [`metadata.${MARK}`, portalMark(origin), orNull(configuration.metadata?.[MARK])],
  ]);
}

export function endpointDiffers(endpoint, origin) {
  const wanted = endpointFields(origin);
  return differences([
    ['url', wanted.url, orNull(endpoint.url)],
    ['api_version', wanted.api_version, orNull(endpoint.api_version)],
    ['enabled_events', sorted(wanted.enabled_events), sorted(endpoint.enabled_events)],
    ['status', 'enabled', orNull(endpoint.status)],
  ]);
}
