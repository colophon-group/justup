// Bounded requests to Stripe's fixed origin for one mode and one account. Every object that comes back must
// belong to that mode. Errors name what happened and never carry a key, a request body or Stripe's own text.
import { STRIPE_API_VERSION } from './account-provider-clients.mjs';

const ORIGIN = 'https://api.stripe.com/v1/';
const KEYS = { test: /^[rs]k_test_[A-Za-z0-9_]{1,256}$/, live: /^[rs]k_live_[A-Za-z0-9_]{1,256}$/ };
// Stripe allows 100 entries a page. A longer list than 50 pages is refused, not cut.
const PAGE = 100, PAGES = 50, MAX_RESPONSE = 4 * 1024 * 1024;
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const word = value => typeof value === 'string' && /^[A-Za-z0-9_.[\]-]{1,100}$/u.test(value) ? value : null;

export const stripeModeName = mode => mode === 'live' ? 'live mode' : 'test mode';
export const stripeKeyFits = (mode, key) => Object.hasOwn(KEYS, mode) && typeof key === 'string' && KEYS[mode].test(key);

// `refused`: Stripe rejected the request, so it changed nothing. Otherwise the outcome of a write is unknown.
export class StripeRequestError extends Error {
  constructor(message, { refused = false } = {}) { super(message); this.name = 'StripeRequestError'; this.refused = refused; }
}

// Stripe's form encoding: a[b]=c for objects and a[]=c for lists.
export function stripeForm(fields) {
  const form = new URLSearchParams();
  const add = (name, value) => {
    if (Array.isArray(value)) for (const entry of value) add(`${name}[]`, entry);
    else if (plain(value)) for (const [key, entry] of Object.entries(value)) add(`${name}[${key}]`, entry);
    else form.append(name, String(value));
  };
  for (const [name, value] of Object.entries(fields)) add(name, value);
  return form.toString();
}

async function readJson(response) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body ?? []) {
    bytes += chunk.byteLength;
    if (bytes > MAX_RESPONSE) throw new Error('response too large');
    chunks.push(Buffer.from(chunk));
  }
  const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  if (!plain(value)) throw new Error('not an object');
  return value;
}

export function createStripeRequest({ mode, apiKey, accountId, fetchImpl = fetch, timeoutMs = 30_000 }) {
  if (!stripeKeyFits(mode, apiKey)) throw new StripeRequestError(`The key is not a Stripe key for ${stripeModeName(mode)}.`, { refused: true });
  const headers = { Authorization: `Bearer ${apiKey}`, 'Stripe-Version': STRIPE_API_VERSION };

  async function send(method, path, { query = '', body, idempotencyKey } = {}) {
    const what = `${method} /v1/${path}`;
    let response, value;
    try {
      response = await fetchImpl(`${ORIGIN}${path}${query && `?${query}`}`, {
        method, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
        headers: { ...headers, ...(body === undefined ? {} : { 'Content-Type': 'application/x-www-form-urlencoded', 'Idempotency-Key': idempotencyKey }) },
        ...(body === undefined ? {} : { body }),
      });
      value = await readJson(response);
    } catch {
      // An error status without a readable body is still an answer.
      if (!response || response.ok) throw new StripeRequestError(`No usable answer from Stripe to ${what}.`);
    }
    if (response.ok) return value;
    const detail = [value?.error?.type, value?.error?.code, value?.error?.param].map(word).filter(Boolean).join(', ');
    throw new StripeRequestError(`Stripe answered ${response.status} to ${what}${detail && ` (${detail})`}.`,
      { refused: response.status >= 400 && response.status < 500 && ![408, 409, 424, 429].includes(response.status) });
  }

  const own = (value, object, path) => {
    if (value?.object !== object || typeof value.id !== 'string') throw new StripeRequestError(`Stripe answered /v1/${path} with something other than a ${object}.`);
    if (value.livemode !== (mode === 'live')) throw new StripeRequestError(`/v1/${path} returned a ${object} that is not in ${stripeModeName(mode)}.`);
    return value;
  };

  return {
    // The account id does not prove the mode: an account and its own test mode share one id.
    async verifyAccount() {
      const account = await send('GET', 'account');
      if (account.object !== 'account' || account.id !== accountId) throw new StripeRequestError('The key belongs to another Stripe account.', { refused: true });
    },
    // The complete list, newest first, as Stripe orders it.
    async list(path, object, parameters = {}) {
      const found = [];
      for (let page = 0; page < PAGES; page += 1) {
        const query = stripeForm({ ...parameters, limit: PAGE, ...(found.length ? { starting_after: found.at(-1).id } : {}) });
        const answer = await send('GET', path, { query });
        if (answer.object !== 'list' || !Array.isArray(answer.data) || typeof answer.has_more !== 'boolean'
            || answer.has_more && !answer.data.length) throw new StripeRequestError(`Stripe answered /v1/${path} with something other than a list.`);
        found.push(...answer.data.map(value => own(value, object, path)));
        if (!answer.has_more) return found;
      }
      throw new StripeRequestError(`/v1/${path} has more than ${PAGE * PAGES} entries.`);
    },
    async post(path, object, fields, idempotencyKey) {
      return own(await send('POST', path, { body: stripeForm(fields), idempotencyKey }), object, path);
    },
  };
}
