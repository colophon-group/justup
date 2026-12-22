import test from 'node:test';
import assert from 'node:assert/strict';
import { createStripeRequest, stripeForm, stripeKeyFits } from './stripe-request.mjs';

const key = 'rk_test_secret1';
const answer = (value, status = 200) => new Response(typeof value === 'string' ? value : JSON.stringify(value), { status });
const client = (respond, more = {}) => createStripeRequest({ mode: 'test', apiKey: key, accountId: 'acct_1', fetchImpl: async (...call) => respond(...call), ...more });
const product = (id, livemode = false) => ({ id, object: 'product', livemode });
const failure = async promise => { try { await promise; } catch (error) { assert.ok(!error.message.includes('secret1')); return error; } return assert.fail('must be refused'); };

test('a key fits only its own mode', () => {
  for (const [mode, value, fits] of [['test', 'rk_test_a', true], ['test', 'sk_test_a', true], ['live', 'rk_live_a', true], ['live', 'sk_live_a', true],
    ['test', 'rk_live_a', false], ['test', 'sk_live_a', false], ['live', 'rk_test_a', false], ['live', 'sk_test_a', false], ['live', 'pk_live_a', false],
    ['live', 'sk_org_live_a', false], ['test', 'sk_test_a\n', false], ['test', undefined, false], ['off', 'rk_test_a', false], ['constructor', 'rk_test_a', false]]) {
    assert.equal(stripeKeyFits(mode, value), fits, `${mode} ${value}`);
  }
  assert.throws(() => client(() => {}, { mode: 'live' }), error => error.refused && !error.message.includes(key));
});

test('fields are written in the form encoding of Stripe', () => {
  assert.equal(decodeURIComponent(stripeForm({ a: { b: true, c: { d: 1 } }, e: ['x', 'y'] })), 'a[b]=true&a[c][d]=1&e[]=x&e[]=y');
});

test('requests go to the fixed origin without redirects, and only writes carry an idempotency key', async () => {
  const calls = [], stripe = client((url, options) => { calls.push({ url, ...options }); return answer(options.method === 'GET' ? { object: 'list', data: [], has_more: false } : product('prod_1')); });
  await stripe.list('products', 'product');
  await stripe.post('products', 'product', { name: 'A' }, 'key-1');
  for (const call of calls) { assert.ok(call.url.startsWith('https://api.stripe.com/v1/products')); assert.equal(call.redirect, 'error'); }
  assert.equal(calls[0].headers['Idempotency-Key'], undefined);
  assert.equal(calls[1].headers['Idempotency-Key'], 'key-1');
});

test('a list is read to its end, and an endless one is refused', async () => {
  const pages = [['prod_3', 'prod_2'], ['prod_1']], cursors = [];
  const stripe = client(url => { cursors.push(new URL(url).searchParams.get('starting_after')); const data = pages[cursors.length - 1].map(id => product(id)); return answer({ object: 'list', data, has_more: cursors.length < 2 }); });
  assert.deepEqual((await stripe.list('products', 'product')).map(({ id }) => id), ['prod_3', 'prod_2', 'prod_1']);
  assert.deepEqual(cursors, [null, 'prod_2']);
  assert.match((await failure(client(() => answer({ object: 'list', data: [product('prod_1')], has_more: true })).list('products', 'product'))).message, /more than 5000/u);
  await failure(client(() => answer({ object: 'list', data: [], has_more: true })).list('products', 'product'));
});

test('another account, another mode and another kind of object are refused', async () => {
  await client(() => answer({ object: 'account', id: 'acct_1' })).verifyAccount();
  assert.equal((await failure(client(() => answer({ object: 'account', id: 'acct_2' })).verifyAccount())).refused, true);
  for (const value of [product('prod_1', true), { ...product('prod_1'), livemode: undefined }, { ...product('prod_1'), object: 'price' }]) {
    await failure(client(() => answer({ object: 'list', data: [value], has_more: false })).list('products', 'product'));
    await failure(client(() => answer(value)).post('products', 'product', {}, 'key-1'));
  }
});

test('an error says whether Stripe refused the request or the outcome is unknown', async () => {
  const post = respond => failure(client(respond).post('products', 'product', {}, 'key-1'));
  for (const [status, refused] of [[400, true], [401, true], [403, true], [404, true], [409, false], [424, false], [429, false], [500, false], [503, false]]) {
    const error = await post(() => answer({ error: { type: 'invalid_request_error', param: 'metadata[a]', message: `No such key: ${key}` } }, status));
    assert.equal(error.refused, refused, String(status));
    assert.match(error.message, new RegExp(`answered ${status} to POST /v1/products \\(invalid_request_error, metadata\\[a\\]\\)`, 'u'));
  }
  assert.equal((await post(() => answer('<html>', 403))).refused, true);
  for (const respond of [() => { throw new TypeError(`fetch failed ${key}`); }, () => answer('{'), () => answer('[]'), () => answer(`"${'x'.repeat(5 * 1024 * 1024)}"`)]) {
    assert.equal((await post(respond)).refused, false);
  }
});

test('a request that takes too long ends', async () => {
  const stripe = client((url, { signal }) => new Promise((resolve, reject) => { signal.addEventListener('abort', () => reject(signal.reason)); }), { timeoutMs: 5 });
  // Keeps the process alive: the timeout signal alone does not.
  const alive = setInterval(() => {}, 1000);
  try { assert.equal((await failure(stripe.verifyAccount())).refused, false); } finally { clearInterval(alive); }
});
