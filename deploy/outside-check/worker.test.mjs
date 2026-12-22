// The Worker and its memory object with a made-up network, and the operator commands with a recording Wrangler.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createHandler } from '../frontend/worker.mjs';
import { CONFIG, deployCheck, removeCheck } from './outside-check.mjs';
import worker, * as entry from './worker.mjs';

const { Memory, run } = entry, now = Date.parse('2026-01-01T12:00:00Z'), email = 'operator@example.org', apiKey = 're_synthetic_key';

function environment({ failures = 0 } = {}) {
  const values = new Map(), memory = new Memory({ storage: { get: async key => structuredClone(values.get(key)), put: async (key, value) => { values.set(key, value); } } });
  const env = { PUBLIC_ORIGIN: 'https://preview.justup.work', ALERT_EMAIL: email, RESEND_API_KEY: apiKey, asked: 0,
    MEMORY: { idFromName: name => name, get: () => ({ fetch: async (url, options) => { env.asked++; if (failures-- > 0) throw new Error('reset'); return memory.fetch(new Request(url, options)); } }) } };
  return { env, values };
}
const network = (mails, status = 200) => async (url, options) => {
  if (url !== 'https://api.resend.com/emails') throw new Error('unreachable');
  mails.push(JSON.parse(options.body)); return Response.json({ id: 'synthetic' }, { status });
};
const wait = async () => {};

test('a run mails the operator and remembers it in the object', async () => {
  const { env, values } = environment(), mails = [];
  for (let looks = 0; looks < 3; looks++) await run(env, { request: network(mails), now: () => now, wait });
  assert.equal(mails.length, 1); assert.deepEqual(mails[0].to, [email]);
  assert.deepEqual([Object.keys(values.get('state').open), values.get('state').waiting], [['site'], null]);
});

test('a lasting outage is told each day, also by a Worker that was replaced in between', async () => {
  let { env, values } = environment(); const mails = [];
  for (let hour = 0; hour < 72; hour++) {
    await run(env, { request: network(mails), now: () => now + hour * 3_600_000, wait });
    const next = environment(); next.values.set('state', structuredClone(values.get('state'))); ({ env, values } = next);
  }
  assert.deepEqual(mails.map(({ subject }) => subject.slice(27)), ['New: No answer from the site', ...Array(3).fill('Still wrong: No answer from the site')]);
  assert.match(mails[3].text, /First seen at 2026-01-01 12:00 UTC/u);
});

// The site's real handler behind an edge that fills in the client address from X-Real-IP, or does not.
function site({ edge }) {
  const seen = [], mails = [], state = { apiUp: true, build: 'a'.repeat(64) };
  const handle = createHandler(async (url, { headers }) => {
    if (!state.apiUp) throw new Error('unreachable');
    if (url === 'https://api.justup.test/api/v1/version') return Response.json({ buildIdentity: state.build });
    seen.push(headers.get('X-Justup-Client-IP')); assert.equal(url, 'https://api.justup.test/api/v1/health');
    return Response.json({ ready: true, deletionJournal: { ok: true }, maintenance: { ok: true }, spend: { ok: true }, coverage: { verifiedAt: new Date(now).toISOString(), stale: false },
      ingest: { lastRun: null, lastSuccess: { finishedAt: new Date(now).toISOString() } } });
  }, async () => new Response('<h1>Justup</h1>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } }));
  const settings = { DEPLOYMENT_MODE: 'preview', PUBLIC_ORIGIN: 'https://preview.justup.work', API_ORIGIN: 'https://api.justup.test', API_INGRESS_SECRET: 'A'.repeat(43),
    ASSETS: { fetch: async () => new Response('<html></html>') } };
  return { seen, mails, state, async request(url, options) {
    if (url === 'https://api.resend.com/emails') { assert.equal(new Headers(options.headers).get('X-Real-IP'), null); return network(mails)(url, options); }
    const headers = new Headers(options.headers), address = headers.get('X-Real-IP'); headers.delete('X-Real-IP');
    if (edge && address) headers.set('CF-Connecting-IP', address);
    return handle(new Request(url, { headers }), settings);
  } };
}

test('the real site answers the check as healthy, and an API that goes away and returns is told', async () => {
  const { env } = environment(), { seen, mails, state, request } = site({ edge: true });
  await run(env, { request, now: () => now, wait });
  assert.deepEqual([seen, mails.length], [['192.0.2.1'], 0]);
  state.apiUp = false; await run(env, { request, now: () => now, wait });
  assert.match(mails[0].text, /^The site answers, but the service behind it is not ready/u);
  state.apiUp = true; await run(env, { request, now: () => now, wait });
  assert.equal(mails.length, 2); assert.match(mails[1].text, /^Service not ready: this is over/u);
});

test('a new build of the real site is told once, by a Worker that kept only its memory object', async () => {
  const { values, env } = environment(), { mails, state, request } = site({ edge: true });
  await run(env, { request, now: () => now, wait });
  const restarted = environment(); restarted.values.set('state', structuredClone(values.get('state')));
  state.build = 'b'.repeat(64);
  for (let looks = 0; looks < 2; looks++) await run(restarted.env, { request, now: () => now, wait });
  assert.deepEqual(mails.map(({ subject }) => subject), ['Justup, seen from outside: New build']);
  assert.match(mails[0].text, /from a{64} to b{64}\. This repeats what the site says of itself/u);
});

test('without a client address the real site refuses the check, which the guide names as a cause', async () => {
  const { env } = environment(), { seen, mails, request } = site({ edge: false });
  await run(env, { request, now: () => now, wait });
  assert.deepEqual(seen, []); assert.match(mails[0].text, /^The site answers, but the service behind it is not ready/u);
});

test('one lost request to the object is repeated; more fail the run after the mail went out', async () => {
  const once = environment({ failures: 1 }), mails = [];
  await run(once.env, { request: network(mails), now: () => now, wait });
  assert.equal(mails.length, 1); assert.ok(once.values.get('state'));
  const broken = environment({ failures: Infinity });
  await assert.rejects(run(broken.env, { request: network(mails), now: () => now, wait }), { message: 'Outside check: memory failed' });
  assert.equal(mails.length, 2);
});

test('neither the address nor the key is in a log line or an error', async t => {
  const lines = []; for (const method of ['log', 'info', 'warn', 'error', 'debug']) t.mock.method(console, method, (...line) => lines.push(line));
  await assert.rejects(run(environment().env, { request: network([], 401), now: () => now, wait }), error => {
    assert.ok(![email, apiKey].some(secret => `${error.stack}${error.cause}`.includes(secret))); return error.message === 'Outside check: mail not accepted (401)';
  });
  assert.deepEqual(lines, []);
});

test('the configuration names what the module exports, a five-minute schedule and no public address', () => {
  assert.equal(typeof worker.scheduled, 'function'); assert.equal(worker.fetch, undefined);
  for (const { class_name: name } of CONFIG.durable_objects.bindings) assert.equal(typeof entry[name], 'function');
  assert.deepEqual(CONFIG.migrations.flatMap(({ new_sqlite_classes: names }) => names), CONFIG.durable_objects.bindings.map(({ class_name: name }) => name));
  assert.deepEqual([CONFIG.triggers.crons, CONFIG.workers_dev, CONFIG.preview_urls, CONFIG.routes], [['*/5 * * * *'], false, false, undefined]);
  // Workers refuse `redirect: 'error'` before this date.
  assert.ok(CONFIG.compatibility_date >= '2026-12-22');
});

const operator = { PATH: '/bin', HOME: '/operator', CLOUDFLARE_API_TOKEN: 'synthetic-token', CLOUDFLARE_ACCOUNT_ID: 'synthetic-account',
  JUSTUP_ALERT_RESEND_API_KEY: apiKey, JUSTUP_ALERT_EMAIL: email, UNRELATED_SECRET: 'must not leave' };
function recorder({ dirty = '', onMain = true } = {}) {
  const calls = [];
  return { calls, run(command, args, options) {
    if (command === 'git') {
      if (args[0] === 'merge-base' && !onMain) throw new Error('not an ancestor');
      return args[0] === 'status' ? dirty : args[0] === 'rev-parse' ? `${'a'.repeat(40)}\n` : '';
    }
    if (command === 'npm') return '';
    const call = { args: args.slice(1), env: options.env }, file = name => args[args.indexOf(name) + 1];
    if (call.args[0] === 'deploy') Object.assign(call, { config: JSON.parse(readFileSync(file('--config'), 'utf8')), secretsFile: file('--secrets-file'),
      secrets: JSON.parse(readFileSync(file('--secrets-file'), 'utf8')), mode: statSync(file('--secrets-file')).mode & 0o777 });
    calls.push(call); return '';
  } };
}

test('a deployment uploads code, schedule and secrets together and leaves no secret behind', async () => {
  const { calls, run: record } = recorder();
  assert.deepEqual(await deployCheck({ env: operator, run: record }), { worker: 'justup-outside-check', watches: 'https://preview.justup.work', sourceSha: 'a'.repeat(40) });
  assert.equal(calls.length, 1);
  const [{ args, env, config, secrets, secretsFile, mode }] = calls;
  assert.equal(args.at(-1), `Justup ${'a'.repeat(40)}`);
  assert.deepEqual(secrets, { RESEND_API_KEY: apiKey, ALERT_EMAIL: email }); assert.equal(mode, 0o600); assert.ok(!existsSync(secretsFile));
  assert.ok(existsSync(config.main)); assert.deepEqual(config.vars, { PUBLIC_ORIGIN: 'https://preview.justup.work' });
  assert.ok(![email, apiKey].some(secret => `${args}${JSON.stringify(config)}${JSON.stringify(env)}`.includes(secret)));
  assert.equal(env.UNRELATED_SECRET, undefined);
});

test('a deployment without its settings or from another state than main does not start', async () => {
  for (const name of ['CLOUDFLARE_API_TOKEN', 'JUSTUP_ALERT_EMAIL', 'JUSTUP_ALERT_RESEND_API_KEY']) {
    await assert.rejects(deployCheck({ env: { ...operator, [name]: '' }, run: () => assert.fail('started') }), new RegExp(name, 'u'));
  }
  for (const change of [{ JUSTUP_ALERT_EMAIL: 'canary-address' }, { JUSTUP_ALERT_EMAIL: 'a@example.org, b@example.org' }, { JUSTUP_ALERT_RESEND_API_KEY: 'canary key' }]) {
    await assert.rejects(deployCheck({ env: { ...operator, ...change }, run: () => assert.fail('started') }), error => /does not have the form/u.test(error.message) && !error.stack.includes(Object.values(change)[0]));
  }
  for (const [state, problem] of [[{ dirty: ' M deploy/outside-check/look.mjs\n' }, /Tracked files differ/u], [{ onMain: false }, /not on origin\/main/u]]) {
    const { calls, run: record } = recorder(state);
    await assert.rejects(deployCheck({ env: operator, run: record }), problem); assert.equal(calls.length, 0);
  }
});

test('removing names this Worker only', async () => {
  const { calls, run: record } = recorder();
  await removeCheck({ env: operator, run: record });
  assert.deepEqual(calls.map(({ args }) => args), [['delete', '--name', 'justup-outside-check', '--force']]);
});
