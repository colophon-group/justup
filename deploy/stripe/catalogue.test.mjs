// The catalogue command against a stand-in for Stripe: what it reports, creates, refuses and never prints.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MARK, STATEMENT_TEXT, currentPrices, endpointFields, portalFields, priceFields, productFields } from '../../server/plus-catalogue.mjs';
import { main } from './catalogue.mjs';
import { StripeStandIn } from './stripe-stand-in.mjs';

const origin = 'https://site.example', PORTALS = 'billing_portal/configurations';
const [weekly, monthly] = currentPrices();

async function setup(t, options) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'justup-catalogue-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const stripe = new StripeStandIn(options), secretFile = join(directory, 'secret');
  const mode = stripe.live ? 'live' : 'test';
  const run = async (command, extra = [], { typed = stripe.accountId, terminal = true, ...more } = {}) => {
    const lines = [], questions = [], before = stripe.posts.length;
    const code = await main({ argv: [command, '--mode', mode, '--account', stripe.accountId, '--origin', origin, ...extra],
      env: { STRIPE_CATALOGUE_KEY: stripe.key }, fetchImpl: stripe.fetch, terminal, print: line => lines.push(line),
      ask: async question => { questions.push({ question, printed: lines.length }); return typed; }, ...more });
    const text = lines.join('\n');
    assert.ok(!text.includes(stripe.key), 'the key is never printed');
    assert.doesNotMatch(text, /whsec_/u);
    return { code, text, lines, questions, posts: stripe.posts.slice(before) };
  };
  return { stripe, run, secretFile, directory, apply: (extra = [], more) => run('apply', ['--secret-file', secretFile, ...extra], more) };
}

// Every object as the definitions want it.
function fill(stripe) {
  const product = stripe.add('products', productFields());
  return { product, prices: currentPrices().map(line => stripe.add('prices', priceFields(line, product.id))),
    portal: stripe.add(PORTALS, portalFields(origin)), endpoint: stripe.add('webhook_endpoints', endpointFields(origin)) };
}
const states = ({ lines }) => lines.filter(line => /^(?:same|missing|differs) /u.test(line)).map(line => line.split(/ +/u).slice(0, 2).join(' '));
const exists = path => stat(path).then(() => true, () => false);

test('an empty account: check reports everything missing, apply creates it in order, a second apply creates nothing', async t => {
  const { stripe, run, apply, secretFile } = await setup(t);
  const first = await run('check');
  assert.equal(first.code, 1);
  assert.deepEqual(states(first), ['missing product', 'missing price', 'missing price', 'missing portal', 'missing webhook']);
  assert.equal(stripe.posts.length, 0);

  const made = await apply();
  assert.equal(made.code, 0, made.text);
  assert.deepEqual(made.posts.map(({ path }) => path), ['products', 'prices', 'prices', PORTALS, 'webhook_endpoints']);
  assert.equal(new Set(made.posts.map(({ key }) => key)).size, 5);
  assert.deepEqual(states(made).slice(-5), ['same product', 'same price', 'same price', 'same portal', 'same webhook']);
  assert.ok(made.text.includes(`portal configuration: ${stripe.stored[PORTALS][0].id}`));
  assert.match(made.text, /Do not store the portal configuration/u);
  for (const { id } of stripe.stored.prices) assert.match(made.text, new RegExp(`  price (?:weekly|monthly): ${id}`, 'u'));
  assert.equal((await stat(secretFile)).mode & 0o777, 0o600);
  assert.match(await readFile(secretFile, 'utf8'), /^whsec_standin[x0-9]+\n$/u);
  // Everything it creates is listed before the first creation.
  const at = text => made.lines.findIndex(line => line.startsWith(text));
  for (const what of ['product Justup Plus', 'price weekly', 'price monthly', 'portal configuration', 'webhook endpoint']) assert.ok(at(`create  ${what}`) >= 0 && at(`create  ${what}`) < at('created '), what);
  assert.ok(made.text.includes('unit_amount = "300"'));

  for (const again of [await run('apply'), await run('check')]) { assert.equal(again.code, 0); assert.equal(again.posts.length, 0); }
});

test('a complete account is the same, and apply sends no write', async t => {
  const { stripe, run } = await setup(t);
  fill(stripe);
  assert.equal((await run('check')).code, 0);
  const applied = await run('apply');
  assert.equal(applied.code, 0);
  assert.equal(applied.posts.length, 0);
});

const changes = [
  ['products', 'name', product => { product.name = 'Plus'; }],
  ['products', 'description', product => { product.description = 'Jobs'; }],
  ['products', 'statement_descriptor', product => { product.statement_descriptor = 'COLOPHON'; }],
  ['products', 'unit_label', product => { product.unit_label = 'seat'; }],
  ['products', 'images', product => { product.images = ['https://other.example/a.png']; }],
  ['products', 'active', product => { product.active = false; }],
  ['prices', 'product', (price, stripe) => { price.product = stripe.add('products', { name: 'Other' }).id; }],
  ['prices', 'active', price => { price.active = false; }],
  ['prices', 'currency', price => { price.currency = 'chf'; }],
  ['prices', 'currency_options', price => { price.currency_options.eur = { unit_amount: 900 }; }],
  ['prices', 'unit_amount', price => { price.unit_amount = 900; }],
  ['prices', 'type', price => { price.type = 'one_time'; }],
  ['prices', 'billing_scheme', price => { price.billing_scheme = 'tiered'; }],
  ['prices', 'recurring.interval', price => { price.recurring.interval = 'year'; }],
  ['prices', 'recurring.interval_count', price => { price.recurring.interval_count = 2; }],
  ['prices', 'recurring.usage_type', price => { price.recurring.usage_type = 'metered'; }],
  ['prices', 'recurring.trial_period_days', price => { price.recurring.trial_period_days = 7; }],
  ['prices', 'custom_unit_amount', price => { price.custom_unit_amount = { minimum: 1 }; }],
  ['prices', 'transform_quantity', price => { price.transform_quantity = { divide_by: 2, round: 'up' }; }],
  ['prices', 'lookup_key', price => { price.lookup_key = null; }],
  [PORTALS, 'business_profile.headline', portal => { portal.business_profile.headline = 'Hello'; }],
  [PORTALS, 'business_profile.privacy_policy_url', portal => { portal.business_profile.privacy_policy_url = null; }],
  [PORTALS, 'business_profile.terms_of_service_url', portal => { portal.business_profile.terms_of_service_url = 'https://other.example/'; }],
  [PORTALS, 'default_return_url', portal => { portal.default_return_url = null; }],
  [PORTALS, 'login_page.enabled', portal => { portal.login_page.enabled = true; }],
  [PORTALS, 'features.payment_method_update.enabled', portal => { portal.features.payment_method_update.enabled = false; }],
  [PORTALS, 'features.payment_method_update.payment_method_configuration', portal => { portal.features.payment_method_update.payment_method_configuration = 'pmc_1'; }],
  [PORTALS, 'features.invoice_history.enabled', portal => { portal.features.invoice_history.enabled = false; }],
  [PORTALS, 'features.customer_update.enabled', portal => { portal.features.customer_update.enabled = false; }],
  [PORTALS, 'features.customer_update.allowed_updates', portal => { portal.features.customer_update.allowed_updates.push('phone'); }],
  [PORTALS, 'features.subscription_update.enabled', portal => { portal.features.subscription_update.enabled = true; }],
  [PORTALS, 'features.subscription_cancel.enabled', portal => { portal.features.subscription_cancel.enabled = true; }],
  [PORTALS, 'features.subscription_pause.enabled', portal => { portal.features.subscription_pause.enabled = true; }],
  [PORTALS, 'features.something_new.enabled', portal => { portal.features.something_new = { enabled: true }; }],
  ['webhook_endpoints', 'status', endpoint => { endpoint.status = 'disabled'; }],
];
for (const [path, field, change] of changes) test(`${path} with another ${field} differs and is left alone`, async t => {
  const { stripe, run, apply } = await setup(t);
  fill(stripe);
  change(stripe.stored[path][0], stripe);
  const before = structuredClone(stripe.stored), checked = await run('check');
  assert.equal(checked.code, 1);
  assert.ok(checked.lines.some(line => line.startsWith(`          ${field}: wanted `)), checked.text);
  assert.ok(checked.text.includes(stripe.stored[path].find(({ id }) => checked.text.includes(id)).id));
  const applied = await apply();
  assert.equal(applied.code, 1);
  assert.equal(applied.posts.length, 0, applied.text);
  assert.deepEqual(stripe.stored, before);
});

test('an endpoint with another version or other events stays, is listed to be disabled, and the right one is created', async t => {
  for (const change of [{ api_version: '2020-08-27' }, { api_version: null }, { enabled_events: ['*'] }, { enabled_events: endpointFields(origin).enabled_events.slice(1) }]) {
    const { stripe, run, apply } = await setup(t);
    const old = fill(stripe).endpoint;
    Object.assign(old, change);
    const checked = await run('check');
    assert.equal(checked.code, 1);
    assert.ok(checked.text.includes(`${old.id} (disable it by hand)`));
    const applied = await apply();
    assert.deepEqual(applied.posts.map(({ path }) => path), ['webhook_endpoints']);
    assert.equal(applied.code, 1);
    assert.equal(old.status, 'enabled');
    old.status = 'disabled';
    assert.equal((await run('check')).code, 0);
  }
});

test('a product that differs gets no new price, and what does not depend on it is created', async t => {
  const { stripe, apply } = await setup(t);
  stripe.add('products', { ...productFields(), name: 'Plus' });
  const applied = await apply();
  assert.equal(applied.code, 1);
  assert.deepEqual(applied.posts.map(({ path }) => path), [PORTALS, 'webhook_endpoints']);
  assert.match(applied.text, /not yet price weekly: the product differs\. Correct that by hand first\./u);
  assert.doesNotMatch(applied.text, /24 hours/u, 'the cause is the product, not a repeated answer');
});

test('check prints the same list of what to do as apply, also for an adoption', async t => {
  for (const [adopt, prepare] of [[false, () => {}], [false, stripe => { stripe.add('products', { ...productFields(), name: 'Plus' }); }], [true, handMade]]) {
    const { stripe, run, apply } = await setup(t), made = prepare(stripe), extra = adopt ? ['--adopt-product', made.product.id] : [];
    const list = ({ lines }) => { const start = lines.findIndex(line => line.startsWith('To do in ')); const end = lines.findIndex((line, index) => index > start && /^(?:marked|created) /u.test(line)); return lines.slice(start, end < 0 ? undefined : end); };
    const checked = await run('check', extra);
    assert.equal(checked.code, 1);
    assert.equal(checked.posts.length, 0);
    assert.ok(list(checked).length > 5);
    assert.deepEqual(list(checked), list(await apply(extra)));
  }
});

test('a product under another name with a fitting price is pointed out until the product is settled', async t => {
  const { stripe, run, apply } = await setup(t);
  const other = stripe.add('products', { name: 'Membership' }), { lookup_key: _, ...fields } = priceFields(weekly, other.id);
  stripe.add('prices', fields);
  const warning = new RegExp(`warning +product ${other.id}, "Membership", has an active price that fits the weekly plan`, 'u');
  assert.match((await run('check')).text, warning);
  assert.match((await apply()).text, warning);
  assert.doesNotMatch((await run('check')).text, /warning/u);
});

test('tax fields are shown and not compared', async t => {
  const { stripe, run } = await setup(t);
  const { product } = fill(stripe);
  product.tax_code = 'txcd_10000000';
  const checked = await run('check');
  assert.equal(checked.code, 0);
  assert.match(checked.text, /tax_code: "txcd_10000000" \(not compared\)/u);
  assert.equal(checked.text.match(/tax_behavior: "unspecified" \(not compared\)/gu).length, 2);
});

test('two matching objects are reported and never chosen from', async t => {
  for (const path of ['products', 'prices', PORTALS, 'webhook_endpoints']) {
    const { stripe, apply } = await setup(t);
    fill(stripe);
    const [value] = stripe.stored[path], twin = stripe.add(path, structuredClone(value));
    twin.id = `${value.id}twin`;
    const applied = await apply();
    assert.equal(applied.code, 1);
    assert.equal(applied.posts.length, 0, path);
    assert.ok(applied.text.includes(`found ${JSON.stringify([twin.id, value.id])}`), applied.text);
  }
});

test('archived objects: a product or price of the catalogue is not made again, an archived portal is', async t => {
  const { stripe, run, apply } = await setup(t);
  const { product, prices, portal } = fill(stripe);
  // An archived twin beside the active object does not count.
  stripe.add('products', { ...productFields(), active: false });
  assert.equal((await run('check')).code, 0);
  prices[0].active = false;
  const stopped = await apply();
  assert.equal(stopped.code, 1);
  assert.equal(stopped.posts.length, 0, 'archiving the price stops sales, and apply does not start them again');
  prices[0].active = true; stripe.stored.products.shift(); product.active = false;
  assert.equal((await apply()).posts.length, 0);
  product.active = true; portal.active = false;
  const applied = await apply();
  assert.equal(applied.code, 0, applied.text);
  assert.deepEqual(applied.posts.map(({ path }) => path), [PORTALS]);
});

test('objects on a later page of a list are found', async t => {
  const { stripe, run } = await setup(t);
  fill(stripe);
  for (let index = 0; index < 205; index += 1) {
    stripe.add('products', { name: `Other ${index}` });
    stripe.add('prices', { product: 'prod_other', currency: 'usd', unit_amount: 1 });
    stripe.add(PORTALS, { features: {} });
    stripe.add('webhook_endpoints', { url: `https://other.example/${index}`, api_version: null, enabled_events: ['*'] });
  }
  assert.equal((await run('apply')).code, 0);
  assert.equal(stripe.posts.length, 0);
  assert.equal(stripe.requests.filter(({ path }) => path === 'prices').length, 4, 'three pages of active prices and one of archived ones');
});

test('a lost answer: the command stops, and the next run creates nothing twice', async t => {
  for (const [index, path] of ['products', 'prices', PORTALS, 'webhook_endpoints'].entries()) {
    const { stripe, run, apply, secretFile } = await setup(t);
    stripe.fault = request => request.method === 'POST' && request.path === path ? 'lose the answer' : null;
    const lost = await apply();
    assert.equal(lost.code, 2);
    assert.match(lost.text, /Unknown whether this was done: /u);
    assert.equal(lost.posts.at(-1).path, path, 'nothing is sent after an unknown outcome');
    assert.equal(await exists(secretFile), false);
    stripe.fault = null;
    const next = await apply();
    assert.equal(next.code, 0, next.text);
    assert.deepEqual(['products', 'prices', PORTALS, 'webhook_endpoints'].map(name => stripe.stored[name].length), [1, 2, 1, 1]);
    assert.equal(await exists(secretFile), index < 3);
    if (index === 3) assert.match(next.text, /No secret was written: .* The Dashboard reveals its secret/u);
    assert.equal((await run('check')).code, 0);
  }
});

test('a refused creation says so, and an unreachable Stripe is not an empty account', async t => {
  const { stripe, run, apply, secretFile } = await setup(t);
  stripe.fault = ({ method, path }) => method === 'POST' && path === PORTALS ? 403 : null;
  const refused = await apply();
  assert.equal(refused.code, 2);
  assert.match(refused.text, /Stripe answered 403 to POST \/v1\/billing_portal\/configurations \(invalid_request_error\)\.\nNot done: portal configuration/u);
  assert.match(refused.text, /Done before it: product Justup Plus, price weekly, price monthly\./u);
  assert.equal(await exists(secretFile), false);
  for (const fault of ['unreachable', 401, 429, 500]) {
    stripe.fault = ({ path }) => path === 'webhook_endpoints' ? fault : null;
    for (const command of [run('check'), apply()]) { const result = await command; assert.equal(result.code, 2); assert.equal(result.posts.length, 0); }
  }
});

test('a server error is repeated by Stripe for the same creation, a 409 or 429 is not', async t => {
  for (const [status, repeats] of [[500, true], [409, false], [429, false]]) {
    const { stripe, apply, secretFile } = await setup(t);
    stripe.fault = ({ method, path }) => method === 'POST' && path === 'prices' ? status : null;
    const first = await apply();
    assert.equal(first.code, 2);
    assert.match(first.text, /Unknown whether this was done: price weekly/u);
    stripe.fault = null;
    const next = await apply();
    assert.equal(next.code, repeats ? 2 : 0, next.text);
    if (repeats) assert.match(next.text, /Stripe answered 500 .*\n.*at least 24 hours/u);
    assert.equal(stripe.stored.products.length, 1);
    assert.equal(await exists(secretFile), !repeats);
  }
});

test('the secret of an endpoint removed since then is called unusable', async t => {
  const { stripe, run, apply, directory } = await setup(t);
  await apply();
  stripe.stored.webhook_endpoints.length = 0;
  const again = await run('apply', ['--secret-file', join(directory, 'second')]);
  assert.equal(again.code, 1);
  assert.match(again.text, /Not there: webhook endpoint .* at least 24 hours/u);
  assert.match(again.text, /second belongs to the removed endpoint and is not usable\. Delete the file\./u);
});

test('an object removed after its creation is not reported as created again', async t => {
  const { stripe, run, apply } = await setup(t);
  await apply();
  stripe.stored[PORTALS].length = 0;
  const applied = await run('apply');
  assert.equal(applied.code, 1);
  assert.match(applied.text, /Not there: portal configuration .*\. Stripe repeats its first answer .* at least 24 hours/u);
  assert.match(applied.text, /portal configuration: none yet/u);
});

test('objects of the other mode, another account and a key of the other mode stop before any write', async t => {
  const other = await setup(t);
  other.stripe.add('webhook_endpoints', endpointFields(origin)).livemode = true;
  for (const command of ['check', 'apply']) {
    const result = await other.run(command);
    assert.equal(result.code, 2);
    assert.match(result.text, /not in test mode/u);
  }
  const { stripe, run } = await setup(t);
  for (const argv of [['--account', 'acct_other1'], ['--mode', 'live']]) {
    const values = { '--mode': 'test', '--account': stripe.accountId, '--origin': origin, [argv[0]]: argv[1] }, lines = [];
    const code = await main({ argv: ['check', ...Object.entries(values).flat()], env: { STRIPE_CATALOGUE_KEY: stripe.key }, fetchImpl: stripe.fetch, print: line => lines.push(line) });
    assert.equal(code, 2);
    assert.match(lines.join('\n'), argv[0] === '--mode' ? /not a secret key for live mode/u : /belongs to another Stripe account/u);
  }
  assert.deepEqual(stripe.requests.map(({ path }) => path), ['account'], 'a key that does not fit is never sent');
  for (const key of [undefined, '', 'sk_live_wrong1', 'whatever']) {
    const result = await run('check', [], { env: { STRIPE_CATALOGUE_KEY: key } });
    assert.equal(result.code, 2);
    assert.ok(!key || !result.text.includes(key));
  }
  assert.equal(stripe.posts.length + other.stripe.posts.length, 0);
});

const live = { live: true, key: 'sk_live_standin1', accountId: 'acct_live1' };
test('live mode: every output says so, and apply needs its argument, a terminal and the typed account id', async t => {
  const { stripe, run, apply, secretFile } = await setup(t, live);
  const checked = await run('check', [], { terminal: false });
  assert.equal(checked.code, 1);
  assert.match(checked.lines[0], /^LIVE MODE: real customers and real money\. Account acct_live1/u);
  const reads = stripe.requests.length;
  assert.match((await apply()).text, /needs --create-in-live/u);
  assert.match((await apply(['--create-in-live'], { terminal: false })).text, /needs a terminal/u);
  assert.equal(stripe.requests.length, reads, 'refused before any request');
  for (const typed of ['', 'yes', 'acct_live']) {
    const result = await apply(['--create-in-live'], { typed });
    assert.equal(result.code, 2);
    assert.equal(result.posts.length, 0);
    assert.equal(await exists(secretFile), false);
  }
  const made = await apply(['--create-in-live']);
  assert.equal(made.code, 0, made.text);
  assert.match(made.questions[0].question, /LIVE MODE/u);
  const printed = made.lines.slice(0, made.questions[0].printed).join('\n');
  assert.match(printed, /To do in LIVE MODE, account acct_live1:/u);
  for (const what of ['product', 'price weekly', 'price monthly', 'portal configuration', 'webhook endpoint']) assert.ok(printed.includes(`create  ${what}`), what);
  const again = await run('apply', ['--create-in-live']);
  assert.equal(again.code, 0);
  assert.equal(again.questions.length, 0, 'nothing to do, nothing to confirm');
});
test('--create-in-live is refused in test mode', async t => {
  const { stripe, apply } = await setup(t);
  assert.equal((await apply(['--create-in-live'])).code, 2);
  assert.equal(stripe.requests.length, 0);
});

test('the secret file is needed, new, private and outside every checkout, or nothing is created', async t => {
  const { stripe, run, directory } = await setup(t);
  await writeFile(join(directory, 'old'), 'kept');
  await symlink(join(directory, 'target'), join(directory, 'link'));
  await mkdir(join(directory, 'checkout/.git'), { recursive: true });
  await mkdir(join(directory, 'checkout/inside'));
  await symlink(join(directory, 'checkout/inside'), join(directory, 'alias'));
  const inThisCheckout = fileURLToPath(new URL('./secret', import.meta.url));
  for (const [path, reason] of [[null, /name a new file with --secret-file/u], ['old', /exists already/u], ['link', /exists already/u], ['nowhere/secret', /cannot be created/u],
    ['checkout/secret', /outside every Git checkout/u], ['checkout/inside/secret', /outside every Git checkout/u], ['alias/secret', /outside every Git checkout/u], [inThisCheckout, /outside every Git checkout/u]]) {
    const result = await run('apply', path === null ? [] : ['--secret-file', path === inThisCheckout ? path : join(directory, path)]);
    assert.equal(result.code, 2, String(path));
    assert.match(result.text, reason);
  }
  assert.equal(stripe.posts.length, 0);
  assert.equal(await readFile(join(directory, 'old'), 'utf8'), 'kept');
  assert.deepEqual((await readdir(directory)).sort(), ['alias', 'checkout', 'link', 'old']);
});

// A product and prices as a person makes them in the Dashboard: no mark, no lookup keys.
function handMade(stripe) {
  const product = stripe.add('products', { name: 'Justup Plus', statement_descriptor: STATEMENT_TEXT });
  const price = (line, change = {}) => { const { lookup_key: _, ...fields } = priceFields(line, product.id); return stripe.add('prices', { ...fields, ...change }); };
  return { product, price, weekly: price(weekly), monthly: price(monthly) };
}

test('objects made by hand are recognised as such and nothing is created beside them', async t => {
  const { stripe, run, apply } = await setup(t);
  const { product } = handMade(stripe);
  const checked = await run('check');
  assert.deepEqual(states(checked), ['differs product', 'differs price', 'differs price', 'missing portal', 'missing webhook']);
  assert.ok(checked.text.includes(`apply --adopt-product ${product.id} marks it`));
  assert.deepEqual((await apply()).posts.map(({ path }) => path), [PORTALS, 'webhook_endpoints']);
});

test('--adopt-product marks the product and the one price that fits each plan, and creates the rest', async t => {
  const { stripe, run, apply } = await setup(t);
  const made = handMade(stripe);
  made.price(weekly, { active: false }); made.price(monthly, { unit_amount: 900 }); made.price(monthly, { currency_options: { eur: { unit_amount: 1000 } } });
  const applied = await apply(['--adopt-product', made.product.id]);
  assert.equal(applied.code, 0, applied.text);
  assert.deepEqual(applied.posts.map(({ path, fields }) => [path, fields]).slice(0, 3), [[`products/${made.product.id}`, { metadata: { [MARK]: 'plus' } }],
    [`prices/${made.weekly.id}`, { lookup_key: weekly.lookupKey }], [`prices/${made.monthly.id}`, { lookup_key: monthly.lookupKey }]]);
  assert.deepEqual(applied.posts.slice(3).map(({ path }) => path), [PORTALS, 'webhook_endpoints']);
  assert.ok(applied.lines.indexOf(`mark    price ${made.weekly.id}`) < applied.lines.indexOf(`marked  product ${made.product.id}`));
  const again = await run('apply', ['--adopt-product', made.product.id]);
  assert.equal(again.code, 0);
  assert.equal(again.posts.length, 0);
});

test('an adoption cut short is completed by the next run', async t => {
  const { stripe, apply } = await setup(t);
  const { product, weekly: kept } = handMade(stripe);
  stripe.fault = ({ path }) => path === `prices/${kept.id}` ? 'lose the answer' : null;
  assert.equal((await apply(['--adopt-product', product.id])).code, 2);
  stripe.fault = null;
  const next = await apply(['--adopt-product', product.id]);
  assert.equal(next.code, 0, next.text);
  assert.deepEqual([stripe.stored.products.length, stripe.stored.prices.length], [1, 2]);
});

test('an adoption that is not clear changes nothing', async t => {
  const cases = [
    [/not in this account/u, () => 'prod_unknown1'],
    [/differs.*\n +active: wanted true, found false/u, ({ product }) => { product.active = false; }],
    [/differs.*\n +name: wanted "Justup Plus", found "Plus"/u, ({ product }) => { product.name = 'Plus'; }],
    [/differs.*\n +statement_descriptor: wanted "JUSTUP PLUS", found null/u, ({ product }) => { product.statement_descriptor = null; }],
    [/differs.*\n +description: wanted null, found "Jobs"/u, ({ product }) => { product.description = 'Jobs'; }],
    [/Another product already carries/u, (_, stripe) => { stripe.add('products', productFields()); }],
    [/More than one price of the product fits the weekly plan/u, ({ price }) => { price(weekly); }],
    [/already has another lookup key/u, ({ weekly: price }) => { price.lookup_key = 'other'; }],
  ];
  for (const [reason, change] of cases) {
    const { stripe, apply } = await setup(t), made = handMade(stripe), id = change(made, stripe) ?? made.product.id;
    const result = await apply(['--adopt-product', id]);
    assert.equal(result.code, 2);
    assert.match(result.text, reason);
    assert.equal(result.posts.length, 0);
  }
});

test('arguments are strict and never echoed', async t => {
  const { stripe } = await setup(t);
  const good = ['--mode', 'test', '--account', stripe.accountId, '--origin', origin];
  for (const argv of [[], ['delete', ...good], ['check'], ['check', ...good, 'sk_live_pasted1'], ['check', ...good, '--key', 'sk_live_pasted1'], ['check', ...good, '--mode', 'live'],
    ['check', ...good, '--secret-file', 'sk_live_pasted1'], ['check', '--mode', 'sk_live_pasted1', ...good.slice(2)], ['check', ...good.slice(0, 2), '--account', 'sk_live_pasted1', ...good.slice(4)],
    ...['http://site.example', 'https://site.example/', 'https://site.example:8443', 'https://Site.example', 'https://a@site.example', 'https://site..example?sk_live_pasted1'].map(address => ['check', ...good.slice(0, 4), '--origin', address])]) {
    const lines = [], code = await main({ argv, env: { STRIPE_CATALOGUE_KEY: stripe.key }, fetchImpl: stripe.fetch, print: line => lines.push(line) });
    assert.equal(code, 2, argv.join(' '));
    assert.doesNotMatch(lines.join('\n'), /pasted1/u);
  }
  assert.equal(stripe.requests.length, 0);
});

test('text from Stripe is printed without control characters', async t => {
  const { stripe, run } = await setup(t);
  fill(stripe).product.name = 'Plus\u001b[2J\u202e\nsame product';
  assert.doesNotMatch((await run('check')).text.replaceAll('\n', ''), /[^\x20-\x7e]/u);
});

test('the command starts from any directory and refuses without a key', async t => {
  const { directory } = await setup(t);
  await chmod(directory, 0o700);
  const command = fileURLToPath(new URL('./catalogue.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [command, 'check', '--mode', 'test', '--account', 'acct_1', '--origin', origin], { cwd: directory, env: {}, encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.equal(result.stdout, 'STRIPE_CATALOGUE_KEY is not set.\n');
});
