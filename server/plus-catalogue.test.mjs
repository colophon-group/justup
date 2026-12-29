import test from 'node:test';
import assert from 'node:assert/strict';
import { PRICES, STATEMENT_TEXT, WEBHOOK_EVENTS, currentPrice, currentPrices, endpointDiffers, endpointFields, portalDiffers, portalFields, portalMark, priceDiffers, priceFields, productDiffers, productFields, recognised, sellable } from './plus-catalogue.mjs';
import { stripeEventReference } from './stripe-billing-protocol.mjs';

const origin = 'https://site.example';
const names = rows => rows.map(({ field }) => field);

test('Plus costs 3 US dollars a week and 10 a month, with one current price per plan', () => {
  assert.deepEqual(currentPrices().map(({ plan, currency, amount, interval }) => [plan, currency, amount, interval]), [['weekly', 'usd', 300, 'week'], ['monthly', 'usd', 1000, 'month']]);
  const unique = values => assert.equal(new Set(values).size, values.length);
  unique(currentPrices().map(({ plan }) => plan));
  unique(PRICES.map(({ currency, amount, interval }) => `${currency} ${amount} ${interval}`));
  unique(PRICES.map(({ lookupKey }) => lookupKey));
});

test('the product carries the statement text, within the limits of Stripe, and no other text a buyer sees', () => {
  assert.equal(productFields().statement_descriptor, STATEMENT_TEXT);
  assert.match(STATEMENT_TEXT, /^(?=.*[A-Z])[A-Z0-9 .]{1,22}$/u);
  assert.equal('description' in productFields(), false, 'null is left out, not sent as text');
});

test('the endpoint receives exactly the events the server reads', () => {
  // A known type reaches the check of its object and fails there; an unknown type is ignored.
  const reads = type => {
    const event = { object: 'event', livemode: false, id: 'evt_1', type, data: { object: null } };
    try { return stripeEventReference(event, { accountId: 'acct_1', mode: 'test' }) !== null; } catch { return true; }
  };
  for (const type of WEBHOOK_EVENTS) assert.ok(reads(type), type);
  assert.equal(reads('invoice.created'), false);
  const known = [...stripeEventReference.toString().matchAll(/'([a-z_]+(?:\.[a-z_]+)+)':'/gu)].map(([, type]) => type);
  assert.deepEqual([...WEBHOOK_EVENTS].sort(), known.sort());
});

test('an object with the fields of its definition does not differ', () => {
  assert.deepEqual(productDiffers(productFields()), []);
  for (const line of currentPrices()) assert.deepEqual(priceDiffers({ type: 'recurring', ...priceFields(line, 'prod_1') }, line, 'prod_1'), []);
  assert.deepEqual(portalDiffers({ active: true, ...portalFields(origin) }, origin), []);
  assert.deepEqual(endpointDiffers({ status: 'enabled', ...endpointFields(origin) }, origin), []);
});

test('the portal changes cards and receipts, and neither cancels nor changes a plan', () => {
  const { features, login_page: login } = portalFields(origin);
  assert.deepEqual(Object.keys(features).filter(name => features[name].enabled).sort(), ['customer_update', 'invoice_history', 'payment_method_update']);
  assert.equal(features.subscription_cancel.enabled, false);
  assert.equal(features.subscription_update.enabled, false);
  assert.equal(login.enabled, false);
});

test('a portal function the definition does not name must be off, also one that does not exist today', () => {
  const portal = (name, value) => ({ active: true, ...portalFields(origin), features: { ...portalFields(origin).features, [name]: value } });
  for (const name of ['subscription_pause', 'something_new']) {
    assert.deepEqual(portalDiffers(portal(name, { enabled: false }), origin), []);
    assert.deepEqual(portalDiffers(portal(name, null), origin), []);
    assert.deepEqual(names(portalDiffers(portal(name, { enabled: true }), origin)), [`features.${name}.enabled`]);
    assert.deepEqual(names(portalDiffers(portal(name, {}), origin)), [`features.${name}.enabled`]);
  }
  for (const enabled of [true, false]) assert.deepEqual(portalDiffers(portal('browser_binding', { enabled }), origin), []);
});

test('the order of events and of allowed updates does not matter, and another site has another portal mark', () => {
  assert.deepEqual(endpointDiffers({ status: 'enabled', ...endpointFields(origin), enabled_events: [...WEBHOOK_EVENTS].reverse() }, origin), []);
  const portal = { active: true, ...portalFields(origin) };
  portal.features.customer_update.allowed_updates = ['name', 'email', 'address'];
  assert.deepEqual(portalDiffers(portal, origin), []);
  assert.notEqual(portalMark(origin), portalMark('https://other.example'));
  assert.match(portalMark(origin), /^[a-f0-9]{16}$/u);
});

test('sellable accepts only the active current line for the plan and mode, with its lookup key', () => {
  const weekly = currentPrice('weekly'), monthly = currentPrice('monthly');
  assert.equal(weekly.amount, 300);
  assert.equal(monthly.amount, 1000);
  assert.equal(currentPrice('yearly'), null);
  const price = (line, mode = 'test', extra = {}) => ({
    id: 'price_Current', object: 'price', livemode: mode === 'live', active: true, type: 'recurring', billing_scheme: 'per_unit',
    currency: line.currency, unit_amount: line.amount, lookup_key: line.lookupKey, custom_unit_amount: null, transform_quantity: null,
    recurring: { interval: line.interval, interval_count: 1, usage_type: 'licensed', trial_period_days: null }, ...extra,
  });
  for (const mode of ['test', 'live']) {
    assert.equal(sellable(price(weekly, mode), 'weekly', mode), true);
    assert.equal(sellable(price(monthly, mode), 'monthly', mode), true);
    assert.equal(sellable(price(weekly, mode), 'monthly', mode), false);
    assert.equal(sellable(price(weekly, mode), 'weekly', mode === 'test' ? 'live' : 'test'), false);
  }
  assert.equal(sellable(price(weekly), 'weekly', undefined), false);
  for (const mutate of [
    p => { p.active = false; }, p => { p.lookup_key = null; }, p => { p.lookup_key = 'other_key'; },
    p => { p.unit_amount = 299; }, p => { p.currency = 'eur'; }, p => { p.recurring.interval = 'month'; },
    p => { p.recurring.interval_count = 2; }, p => { p.recurring.usage_type = 'metered'; },
    p => { p.recurring.trial_period_days = 7; }, p => { p.custom_unit_amount = { minimum: 1 }; },
    p => { p.transform_quantity = { divide_by: 2, round: 'up' }; }, p => { p.currency_options = { eur: { unit_amount: 300 } }; },
    p => { p.id = 'prod_NotAPrice'; }, p => { p.type = 'one_time'; }, p => { p.billing_scheme = 'tiered'; },
  ]) {
    const mutated = price(weekly); mutate(mutated);
    assert.equal(sellable(mutated, 'weekly', 'test'), false);
  }
  // An older non-current line is never sellable for a new checkout.
  const older = { plan: 'weekly', currency: 'usd', amount: 200, interval: 'week', lookupKey: 'justup_plus_weekly_usd_200', current: false };
  const history = [...PRICES, older];
  assert.equal(sellable(price(older), 'weekly', 'test', history), false);
  assert.equal(sellable(price(weekly), 'weekly', 'test', history), true);
});

test('recognised accepts any sold line by currency, amount and interval, also archived or without lookup key', () => {
  const older = { plan: 'weekly', currency: 'usd', amount: 200, interval: 'week', lookupKey: 'justup_plus_weekly_usd_200', current: false };
  const history = [...PRICES, older];
  const base = {
    id: 'price_OldId', object: 'price', livemode: false, active: false, type: 'recurring', billing_scheme: 'per_unit',
    currency: 'usd', unit_amount: 300, lookup_key: null, custom_unit_amount: null, transform_quantity: null,
    recurring: { interval: 'week', interval_count: 1, usage_type: 'licensed', trial_period_days: null },
  };
  assert.equal(recognised(base, 'test')?.plan, 'weekly');
  assert.equal(recognised({ ...base, livemode: true }, 'live')?.plan, 'weekly');
  assert.equal(recognised(base, 'live'), null);
  assert.equal(recognised(base, undefined), null);
  assert.equal(recognised({ ...base, unit_amount: 200 }, 'test', history), older);
  assert.equal(recognised({ ...base, unit_amount: 200 }, 'test'), null);
  for (const mutate of [
    p => { p.unit_amount = 500; }, p => { p.currency = 'eur'; }, p => { p.recurring.interval = 'year'; },
    p => { p.recurring.interval_count = 2; }, p => { p.recurring.trial_period_days = 7; },
    p => { p.recurring.usage_type = 'metered'; }, p => { p.type = 'one_time'; }, p => { p.billing_scheme = 'tiered'; },
    p => { p.custom_unit_amount = { minimum: 1 }; }, p => { p.transform_quantity = { divide_by: 2, round: 'up' }; },
  ]) {
    const mutated = structuredClone(base); mutate(mutated);
    assert.equal(recognised(mutated, 'test', history), null);
  }
});
