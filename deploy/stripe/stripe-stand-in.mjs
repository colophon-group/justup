// A stand-in for the part of Stripe the catalogue uses, for tests. It follows these pages of docs.stripe.com:
//   api/pagination, api/idempotent_requests, api/errors, api/expanding_objects, api/accounts/retrieve
//   api/products/{object,create,update,list}, api/prices/{object,create,update,list}
//   api/customer_portal/configurations/{object,create,list}, api/webhook_endpoints/{object,create,list}
// Where they are silent it assumes that `browser_binding` is returned as off. A lookup key can be on one price only, archived or not, as in the sandbox.
import { STRIPE_API_VERSION } from '../../server/account-provider-clients.mjs';

const KINDS = {
  products: { object: 'product', prefix: 'prod', fields: ['name', 'active', 'description', 'statement_descriptor', 'metadata'], changes: ['name', 'active', 'metadata'] },
  prices: { object: 'price', prefix: 'price', fields: ['product', 'active', 'currency', 'unit_amount', 'billing_scheme', 'recurring', 'lookup_key', 'metadata'], changes: ['active', 'lookup_key', 'metadata'] },
  'billing_portal/configurations': { object: 'billing_portal.configuration', prefix: 'bpc', fields: ['business_profile', 'default_return_url', 'features', 'login_page', 'metadata'], changes: [] },
  webhook_endpoints: { object: 'webhook_endpoint', prefix: 'we', fields: ['url', 'api_version', 'enabled_events'], changes: [] },
};

const scalar = value => value === 'true' ? true : value === 'false' ? false : /^\d+$/u.test(value) ? Number(value) : value;
function decode(form) {
  const result = {};
  for (const [name, text] of new URLSearchParams(form)) {
    const keys = name.replaceAll(']', '').split('[');
    let place = result;
    while (keys.length > 1) {
      const key = keys.shift();
      if (keys[0] === '') { (place[key] ??= []).push(scalar(text)); keys.length = 0; } else place = place[key] ??= {};
    }
    if (keys.length) place[keys[0]] = scalar(text);
  }
  return result;
}

// What Stripe adds to the fields of a creation.
const complete = {
  products: fields => ({ active: true, description: null, statement_descriptor: null, unit_label: null, tax_code: null, images: [], ...fields, metadata: fields.metadata ?? {} }),
  prices: fields => ({ active: true, billing_scheme: 'per_unit', custom_unit_amount: null, transform_quantity: null, tax_behavior: 'unspecified',
    type: fields.recurring ? 'recurring' : 'one_time', ...fields, lookup_key: fields.lookup_key ?? null, metadata: fields.metadata ?? {},
    recurring: fields.recurring ? { interval_count: 1, usage_type: 'licensed', trial_period_days: null, meter: null, ...fields.recurring } : null,
    currency_options: { [fields.currency]: { unit_amount: fields.unit_amount }, ...fields.currency_options } }),
  'billing_portal/configurations': fields => ({ active: true, is_default: false, application: null, name: null, ...fields,
    business_profile: { headline: null, privacy_policy_url: null, terms_of_service_url: null, ...fields.business_profile },
    features: { browser_binding: { enabled: false }, subscription_pause: { enabled: false }, ...fields.features,
      subscription_cancel: { mode: 'at_period_end', proration_behavior: 'none', ...fields.features.subscription_cancel },
      subscription_update: { default_allowed_updates: [], proration_behavior: 'none', ...fields.features.subscription_update } },
    login_page: { url: null, ...fields.login_page }, metadata: fields.metadata ?? {} }),
  webhook_endpoints: fields => ({ application: null, description: null, metadata: {}, status: 'enabled', ...fields }),
};

export class StripeStandIn {
  constructor({ accountId = 'acct_standin1', key = 'rk_test_standin1', live = false } = {}) {
    Object.assign(this, { accountId, key, live, requests: [], answers: new Map(), counter: 0, fault: null });
    this.stored = Object.fromEntries(Object.keys(KINDS).map(path => [path, []]));
    this.fetch = this.fetch.bind(this);
  }

  get posts() { return this.requests.filter(({ method }) => method === 'POST'); }

  // Newest first, as Stripe lists them.
  add(path, fields) {
    this.counter += 1;
    const value = { id: `${KINDS[path].prefix}_standin${this.counter}`, object: KINDS[path].object, created: this.counter, livemode: this.live, ...complete[path](fields) };
    this.stored[path].unshift(value);
    return value;
  }

  answer(status, value) { return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } }); }
  error(status, type, more = {}) { return this.answer(status, { error: { type, message: `Text with ${this.key} in it`, ...more } }); }

  async fetch(address, { method, headers, body }) {
    const url = new URL(address), path = url.pathname.replace(/^\/v1\//u, '');
    const request = { method, path, query: decode(url.search), fields: body === undefined ? null : decode(body), key: headers['Idempotency-Key'] };
    this.requests.push(request);
    if (url.origin !== 'https://api.stripe.com' || headers['Stripe-Version'] !== STRIPE_API_VERSION) return this.error(400, 'invalid_request_error');
    if (headers.Authorization !== `Bearer ${this.key}`) return this.error(401, 'invalid_request_error');
    const fault = this.fault?.(request);
    if (fault === 'unreachable') throw new TypeError('fetch failed');
    if (typeof fault === 'number') {
      // Stripe saves a server error under the idempotency key like any other answer, but not a 409 or 429.
      if (method === 'POST' && fault >= 500) this.answers.set(request.key, { same: JSON.stringify([path, request.fields]), status: fault });
      return this.error(fault, fault < 500 ? 'invalid_request_error' : 'api_error');
    }
    const answer = method === 'POST' ? this.write(request) : this.read(request);
    if (fault === 'lose the answer') throw new TypeError('terminated');
    return answer;
  }

  read({ path, query }) {
    if (path === 'account') return this.answer(200, { id: this.accountId, object: 'account' });
    if (!KINDS[path]) return this.error(404, 'invalid_request_error');
    const { limit = 10, starting_after: after, expand = [], lookup_keys: keys } = query;
    // Prices are listed active unless asked otherwise; the other lists hold both.
    const active = query.active ?? (path === 'prices' ? true : undefined);
    if (limit < 1 || limit > 100) return this.error(400, 'invalid_request_error', { param: 'limit' });
    const all = this.stored[path].filter(value => (active === undefined || value.active === active) && (!keys || keys.includes(value.lookup_key)));
    const start = after === undefined ? 0 : all.findIndex(({ id }) => id === after) + 1;
    if (after !== undefined && !start) return this.error(400, 'invalid_request_error', { param: 'starting_after', code: 'resource_missing' });
    const data = all.slice(start, start + limit).map(({ currency_options: options, ...value }) =>
      options && expand.includes('data.currency_options') ? { ...value, currency_options: options } : value);
    return this.answer(200, { object: 'list', url: `/v1/${path}`, has_more: start + limit < all.length, data });
  }

  write({ path, fields, key }) {
    const kind = KINDS[path] ?? KINDS[path.split('/')[0]], same = JSON.stringify([path, fields]);
    if (!key || key.length > 255) return this.error(400, 'invalid_request_error');
    if (this.answers.has(key)) {
      const saved = this.answers.get(key);
      if (saved.same !== same) return this.error(400, 'idempotency_error');
      return saved.status ? this.error(saved.status, 'api_error') : this.answer(200, saved.value);
    }
    const id = KINDS[path] ? null : path.split('/')[1], known = id ? kind.changes : kind.fields;
    const unknown = Object.keys(fields).find(name => !known.includes(name));
    if (unknown) return this.error(400, 'invalid_request_error', { code: 'parameter_unknown', param: unknown });
    if (fields.lookup_key && this.stored.prices.some(price => price.lookup_key === fields.lookup_key)) return this.error(400, 'invalid_request_error', { param: 'lookup_key' });
    let value;
    if (id) {
      value = this.stored[path.split('/')[0]].find(entry => entry.id === id);
      if (!value) return this.error(404, 'invalid_request_error', { code: 'resource_missing' });
      Object.assign(value, fields, { metadata: { ...value.metadata, ...fields.metadata } });
    } else {
      value = this.add(path, fields);
      if (path === 'webhook_endpoints') value = { ...value, secret: `whsec_standin${'x'.repeat(24)}${this.counter}` };
    }
    this.answers.set(key, { same, value: structuredClone(value) });
    return this.answer(200, value);
  }
}
