// Compare the billing catalogue (server/plus-catalogue.mjs) with a Stripe account and create what is missing.
// It never changes an object that differs; `--adopt-product` marks objects that were made by hand. See README.md.
import { existsSync } from 'node:fs';
import { open, realpath, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  MARK, PRODUCT, currentPrices, definitionHash, endpointDiffers, endpointFields, portalDiffers, portalFields, portalMark,
  priceDiffers, priceFields, priceTax, productDiffers, productFields, productTax,
} from '../../server/plus-catalogue.mjs';
import { StripeRequestError, createStripeRequest, stripeForm, stripeKeyFits, stripeModeName } from '../../server/stripe-request.mjs';

const USAGE = `Usage:
  node deploy/stripe/catalogue.mjs check --mode test|live --account acct_... --origin https://... [--adopt-product prod_...]
  node deploy/stripe/catalogue.mjs apply --mode test|live --account acct_... --origin https://...
       [--secret-file <new file>] [--adopt-product prod_...] [--create-in-live]
The key is read from STRIPE_CATALOGUE_KEY only.`;
const OPTIONS = { check: ['mode', 'account', 'origin', 'adopt-product'], apply: ['mode', 'account', 'origin', 'secret-file', 'adopt-product', 'create-in-live'] };

// Stopped on purpose: the message is ours and safe to print.
class Refused extends Error {}
const refuse = message => { throw new Refused(message); };

// Arguments are never echoed, because a key pasted in the wrong place would be printed.
export function readArguments(argv) {
  const [command, ...rest] = argv;
  if (!Object.hasOwn(OPTIONS, command ?? '')) refuse(USAGE);
  let values;
  try {
    ({ values } = parseArgs({ args: rest, strict: true, allowPositionals: false,
      options: Object.fromEntries(OPTIONS[command].map(name => [name, { type: name === 'create-in-live' ? 'boolean' : 'string', multiple: true }])) }));
  } catch { refuse(USAGE); }
  if (Object.values(values).some(given => given.length !== 1)) refuse(USAGE);
  const one = name => values[name]?.[0];
  const settings = { command, mode: one('mode'), account: one('account'), origin: one('origin'),
    secretFile: one('secret-file'), adopt: one('adopt-product'), createInLive: one('create-in-live') === true };
  if (!['test', 'live'].includes(settings.mode)) refuse('--mode must be test or live.');
  if (!/^acct_[A-Za-z0-9]{1,128}$/u.test(settings.account ?? '')) refuse('--account must be a Stripe account id, acct_...');
  if (!/^https:\/\/[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/u.test(settings.origin ?? '') || new URL(settings.origin).origin !== settings.origin) {
    refuse('--origin must be the address of the site: https, lower case, no port, no path.');
  }
  if (settings.adopt !== undefined && !/^prod_[A-Za-z0-9]{1,128}$/u.test(settings.adopt)) refuse('--adopt-product must be a Stripe product id, prod_...');
  if (settings.secretFile === '') refuse('--secret-file needs a path.');
  return settings;
}

const readObjects = async stripe => ({
  products: await stripe.list('products', 'product'),
  // By its documentation Stripe lists only active prices unless asked for the others. An archived price of a current plan must be found, or
  // it would count as missing and go back on sale.
  prices: [
    ...await stripe.list('prices', 'price', { active: true, expand: ['data.currency_options'] }),
    ...await stripe.list('prices', 'price', { active: false, lookup_keys: currentPrices().map(line => line.lookupKey), expand: ['data.currency_options'] }),
  ],
  portals: await stripe.list('billing_portal/configurations', 'billing_portal.configuration'),
  endpoints: await stripe.list('webhook_endpoints', 'webhook_endpoint'),
});

const row = (kind, name, object, fields, shows = {}) => ({ kind, name, id: object.id, state: fields.length ? 'differs' : 'same', fields, shows });
const missing = (kind, name) => ({ kind, name, id: null, state: 'missing', fields: [] });
// More than one match is never a choice for this command.
const several = (kind, name, objects) => ({ kind, name, id: null, state: 'differs', fields: [{ field: 'matching objects', wanted: 1, found: objects.map(({ id }) => id) }] });
const onlyKeyMissing = fields => fields.length === 1 && fields[0].field === 'lookup_key';
const fitting = (prices, line, productId) => prices.filter(price => {
  const fields = priceDiffers(price, line, productId);
  return !fields.length || onlyKeyMissing(fields);
});

// The marked product; without one, a product that was evidently made by hand for this: it has the name, or it owns a
// price with one of the lookup keys. That one is reported as different, so nothing is created beside it.
function productCandidates({ products, prices }) {
  const marked = products.filter(product => product.metadata?.[MARK] === PRODUCT.mark), active = marked.filter(product => product.active);
  if (marked.length) return active.length ? active : marked;
  const keys = new Set(currentPrices().map(line => line.lookupKey));
  const owners = new Set(prices.filter(price => keys.has(price.lookup_key)).map(price => price.product));
  return products.filter(product => product.active && product.name === PRODUCT.name || owners.has(product.id));
}

function comparePrice(prices, line, productId) {
  const keyed = prices.filter(price => price.lookup_key === line.lookupKey), active = keyed.filter(price => price.active);
  const candidates = active.length ? active : keyed.length ? keyed : fitting(prices, line, productId);
  if (!candidates.length) return missing('price', line.plan);
  if (candidates.length > 1) return several('price', line.plan, candidates);
  // Without a single product the product's own line reports the problem.
  return row('price', line.plan, candidates[0], priceDiffers(candidates[0], line, productId ?? candidates[0].product), priceTax(candidates[0]));
}

function comparePortal(portals, origin) {
  const found = portals.filter(portal => portal.active && portal.metadata?.[MARK] === portalMark(origin));
  if (!found.length) return missing('portal configuration', origin);
  return found.length > 1 ? several('portal configuration', origin, found) : row('portal configuration', origin, found[0], portalDiffers(found[0], origin));
}

// An endpoint is found by address, version and events. The server knows one secret, so another enabled endpoint at
// the same address is reported: every event it sends is refused.
function compareEndpoints(endpoints, origin) {
  const { url } = endpointFields(origin), here = endpoints.filter(endpoint => endpoint.url === url);
  const matching = here.filter(endpoint => endpointDiffers(endpoint, origin).every(({ field }) => field === 'status'));
  const enabled = matching.filter(endpoint => endpoint.status === 'enabled'), candidates = enabled.length ? enabled : matching;
  const expected = !candidates.length ? missing('webhook endpoint', url)
    : candidates.length > 1 ? several('webhook endpoint', url, candidates)
      : row('webhook endpoint', url, candidates[0], endpointDiffers(candidates[0], origin));
  const others = here.filter(endpoint => endpoint.status === 'enabled' && !matching.includes(endpoint))
    .map(endpoint => ({ ...row('other webhook endpoint', url, endpoint, endpointDiffers(endpoint, origin)), advice: 'disable it by hand' }));
  return [expected, ...others];
}

export function compareCatalogue(objects, origin) {
  const products = productCandidates(objects);
  const product = !products.length ? missing('product', PRODUCT.name)
    : products.length > 1 ? several('product', PRODUCT.name, products)
      : row('product', PRODUCT.name, products[0], productDiffers(products[0]), productTax(products[0]));
  if (product.id && product.fields.some(({ field }) => field === `metadata.${MARK}`)) product.advice = `made by hand: apply --adopt-product ${product.id} marks it`;
  return [product, ...currentPrices().map(line => comparePrice(objects.prices, line, product.id)),
    comparePortal(objects.portals, origin), ...compareEndpoints(objects.endpoints, origin)];
}

// While the product is not settled: another active product with a price that would fit, perhaps the hand-made one
// under another name.
function lookalikes(objects, product) {
  if (product.state === 'same') return [];
  const { products, prices } = objects, known = new Set(productCandidates(objects).map(({ id }) => id));
  return products.filter(product => product.active && !known.has(product.id)).flatMap(product => currentPrices()
    .filter(line => fitting(prices, line, product.id).length)
    .map(line => ({ product, plan: line.plan })));
}

// What `--adopt-product` changes: the mark on that product and the lookup key on its one price that fits each line.
function adoption(objects, id) {
  const product = objects.products.find(entry => entry.id === id);
  if (!product) refuse('The product to adopt is not in this account.');
  if (objects.products.some(entry => entry.id !== id && entry.active && entry.metadata?.[MARK] === PRODUCT.mark)) refuse('Another product already carries the mark of the catalogue.');
  const fields = productDiffers(product), mark = `metadata.${MARK}`;
  const wrong = fields.filter(({ field }) => field !== mark);
  if (wrong.length) refuse(`The product to adopt differs. Correct it in the Dashboard first:\n${wrong.map(difference).join('\n')}`);
  const updates = fields.length ? [{ kind: 'product', id, path: `products/${id}`, object: 'product', fields: { metadata: { [MARK]: PRODUCT.mark } } }] : [];
  for (const line of currentPrices()) {
    if (objects.prices.some(price => price.lookup_key === line.lookupKey)) continue;
    const fits = fitting(objects.prices, line, id);
    if (fits.length > 1) refuse(`More than one price of the product fits the ${line.plan} plan: ${fits.map(price => price.id).join(', ')}. Archive all but one.`);
    if (fits[0]?.lookup_key) refuse(`The price that fits the ${line.plan} plan, ${fits[0].id}, already has another lookup key.`);
    if (fits.length) updates.push({ kind: 'price', id: fits[0].id, path: `prices/${fits[0].id}`, object: 'price', fields: { lookup_key: line.lookupKey } });
  }
  return updates;
}
const afterAdoption = (objects, updates) => {
  const change = list => list.map(entry => {
    const update = updates.find(({ id }) => id === entry.id);
    return update ? { ...entry, ...update.fields, metadata: { ...entry.metadata, ...update.fields.metadata } } : entry;
  });
  return { ...objects, products: change(objects.products), prices: change(objects.prices) };
};

// One creation per missing row, in the order Stripe needs them. A price waits for a product that is right.
function creations(rows, origin) {
  const product = rows.find(({ kind }) => kind === 'product'), lines = new Map(currentPrices().map(line => [line.plan, line]));
  const definitions = {
    product: () => ({ path: 'products', object: 'product', fields: productFields }),
    price: name => product.state === 'differs' ? { blocked: 'the product differs' } : { path: 'prices', object: 'price', fields: productId => priceFields(lines.get(name), productId) },
    'portal configuration': () => ({ path: 'billing_portal/configurations', object: 'billing_portal.configuration', fields: () => portalFields(origin) }),
    'webhook endpoint': () => ({ path: 'webhook_endpoints', object: 'webhook_endpoint', fields: () => endpointFields(origin) }),
  };
  const wanted = rows.filter(({ state }) => state === 'missing').map(({ kind, name }) => ({ kind, name, ...definitions[kind](name) }));
  return { plan: wanted.filter(({ blocked }) => !blocked), blocked: wanted.filter(({ blocked }) => blocked) };
}
const idempotencyKey = (path, fields) => `justup-catalogue/${definitionHash([path, fields])}`;

// Text from Stripe is printed as JSON, without control or invisible characters.
const shown = value => JSON.stringify(value).replace(/[^\x20-\x7e]/gu, character => `\\u{${character.codePointAt(0).toString(16)}}`).slice(0, 2000);
const difference = ({ field, wanted, found }) => `          ${field}: wanted ${shown(wanted)}, found ${shown(found)}`;
function printRows(rows, print) {
  for (const { state, kind, name, id, fields, advice, shows = {} } of rows) {
    print(`${state.padEnd(8)}${kind} ${name}${id ? ` ${id}` : ''}${advice ? ` (${advice})` : ''}`);
    for (const field of fields) print(difference(field));
    for (const [field, found] of Object.entries(shows)) print(`          ${field}: ${shown(found)} (not compared)`);
  }
}
const printFields = (fields, print) => { for (const [name, value] of new URLSearchParams(stripeForm(fields))) print(`          ${name} = ${shown(value)}`); };

// Created before the endpoint, so the only copy of the secret always has a place to go.
async function openSecretFile(path) {
  let file;
  try {
    const directory = await realpath(dirname(resolve(path)));
    for (let above = directory; ; above = dirname(above)) {
      if (existsSync(join(above, '.git'))) refuse('--secret-file must be outside every Git checkout.');
      if (above === dirname(above)) break;
    }
    file = join(directory, basename(resolve(path)));
    return { file, handle: await open(file, 'wx', 0o600), written: false };
  } catch (error) {
    if (error instanceof Refused) throw error;
    refuse(error.code === 'EEXIST' ? '--secret-file exists already; name a new file.' : '--secret-file cannot be created there.');
  }
}

async function create(stripe, { updates, plan, productId, secret, print }) {
  const done = [], made = [];
  let current;
  try {
    for (const { kind, id, path, object, fields } of updates) {
      current = `${kind} ${id}`;
      await stripe.post(path, object, fields, idempotencyKey(path, fields));
      print(`marked  ${current}`); done.push(current);
    }
    for (const { kind, name, path, object, fields: build } of plan) {
      current = `${kind} ${name}`;
      const fields = build(productId), value = await stripe.post(path, object, fields, idempotencyKey(path, fields));
      if (kind === 'product') productId = value.id;
      print(`created ${current} ${value.id}`); done.push(current); made.push({ kind, name, id: value.id });
      if (kind !== 'webhook endpoint') continue;
      if (typeof value.secret !== 'string' || !/^whsec_[A-Za-z0-9_]{16,256}$/u.test(value.secret)) refuse('Stripe returned no usable webhook secret. Reveal it in the Dashboard.');
      try { await secret.handle.writeFile(`${value.secret}\n`); await secret.handle.sync(); } catch { refuse('The webhook secret could not be written. Reveal it in the Dashboard.'); }
      secret.written = true;
      print(`        its secret is in ${secret.file}`);
    }
  } catch (error) {
    if (!(error instanceof StripeRequestError)) throw error;
    refuse(`${error.message}\n${error.refused ? `Not done: ${current}.` : `Unknown whether this was done: ${current}. Run check before anything else.`}`
      + ` Done before it: ${done.join(', ') || 'nothing'}. Stripe repeats its first answer to the same request for at least 24 hours.`);
  }
  return made;
}

async function run({ argv, env, fetchImpl, print, terminal, ask }) {
  const settings = readArguments(argv), { command, mode, account, origin } = settings, live = mode === 'live';
  const apiKey = env.STRIPE_CATALOGUE_KEY, place = `${live ? 'LIVE MODE' : 'test mode'}, account ${account}`;
  if (!apiKey) refuse('STRIPE_CATALOGUE_KEY is not set.');
  if (!stripeKeyFits(mode, apiKey)) refuse(`The key in STRIPE_CATALOGUE_KEY is not a secret key for ${stripeModeName(mode)}.`);
  if (command === 'apply' && live && !settings.createInLive) refuse('apply in live mode needs --create-in-live.');
  if (command === 'apply' && live && !terminal) refuse('apply in live mode needs a terminal.');
  if (settings.createInLive && !live) refuse('--create-in-live belongs to --mode live.');

  print(live ? `LIVE MODE: real customers and real money. Account ${account}, site ${origin}.` : `Test mode: no real money. Account ${account}, site ${origin}.`);
  const stripe = createStripeRequest({ mode, apiKey, accountId: account, fetchImpl });
  await stripe.verifyAccount();
  const objects = await readObjects(stripe), found = compareCatalogue(objects, origin);
  printRows(found, print);
  const updates = settings.adopt ? adoption(objects, settings.adopt) : [];
  const planned = compareCatalogue(afterAdoption(objects, updates), origin), { plan, blocked } = creations(planned, origin);
  const plannedProduct = planned.find(({ kind }) => kind === 'product'), productId = plannedProduct.id;
  const needsSecret = plan.some(({ kind }) => kind === 'webhook endpoint');
  for (const { product, plan: name } of lookalikes(objects, plannedProduct)) {
    print(`warning  product ${product.id}, ${shown(product.name)}, has an active price that fits the ${name} plan. Is it ${PRODUCT.name} under another name?`);
  }
  const changes = updates.length + plan.length > 0;
  print(changes || blocked.length ? `To do in ${place}:` : `Nothing to do in ${place}.`);
  for (const { kind, id, fields } of updates) { print(`mark    ${kind} ${id}`); printFields(fields, print); }
  for (const { kind, name, fields } of plan) { print(`create  ${kind} ${name}`); printFields(fields(productId ?? '(the new product)'), print); }
  for (const { kind, name, blocked: reason } of blocked) print(`not yet ${kind} ${name}: ${reason}. Correct that by hand first.`);
  if (command === 'check') return found.every(({ state }) => state === 'same') ? 0 : 1;

  let rows = planned, made = [], secret = null;
  if (changes) {
    if (needsSecret && !settings.secretFile) refuse('The webhook endpoint is missing and Stripe shows its secret once: name a new file with --secret-file.');
    if (live && await ask(`Type the account id to do this in LIVE MODE: `) !== account) refuse('The account id was not typed. Nothing was done.');
    secret = needsSecret ? await openSecretFile(settings.secretFile) : null;
    try { made = await create(stripe, { updates, plan, productId, secret, print }); } finally {
      await secret?.handle.close();
      if (secret && !secret.written) await rm(secret.file, { force: true });
    }
    const after = await readObjects(stripe), listed = new Set(Object.values(after).flat().map(({ id }) => id));
    rows = compareCatalogue(after, origin);
    print('Read again:');
    printRows(rows, print);
    for (const { kind, name, id } of made.filter(entry => !listed.has(entry.id))) {
      print(`Not there: ${kind} ${name} ${id}. Stripe repeats its first answer to the same creation for at least 24 hours, so an object removed since then can only be created after that.`);
      if (kind === 'webhook endpoint') print(`The secret in ${secret.file} belongs to the removed endpoint and is not usable. Delete the file.`);
    }
  }
  if (settings.secretFile && !needsSecret) print('No secret was written: the endpoint was not created now. The Dashboard reveals its secret.');
  const idOf = (kind, name) => { const entry = rows.find(row => row.kind === kind && row.name === name); return entry?.state === 'same' ? entry.id : 'none yet'; };
  print('Settings to enter:');
  print(`  Stripe account: ${account}`);
  for (const { plan: name } of currentPrices()) print(`  price ${name}: ${idOf('price', name)}`);
  print(`  portal configuration: ${idOf('portal configuration', origin)}`);
  print('  Do not store the portal configuration: this version of the server opens only a portal that allows cancelling.');
  return rows.every(({ state }) => state === 'same') ? 0 : 1;
}

// 0: everything is the same. 1: something is missing or differs. 2: refused, or Stripe did not answer.
export async function main(options) {
  try { return await run(options); } catch (error) {
    options.print(error instanceof Refused || error instanceof StripeRequestError ? error.message : `The command failed unexpectedly (${error?.name}). Run check before anything else.`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(await realpath(process.argv[1])).href) {
  const ask = async question => {
    const lines = createInterface({ input: process.stdin, output: process.stdout });
    try { return (await lines.question(question)).trim(); } finally { lines.close(); }
  };
  process.exitCode = await main({ argv: process.argv.slice(2), env: process.env, fetchImpl: fetch, ask,
    print: line => process.stdout.write(`${line}\n`), terminal: process.stdin.isTTY === true && process.stdout.isTTY === true });
}
