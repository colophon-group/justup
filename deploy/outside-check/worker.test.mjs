// The Worker and its memory object with a made-up network and mail binding, and the operator commands with a recording Wrangler.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { CHECKS } from '../frontend/health.mjs';
import { SITE } from '../frontend/site.mjs';
import { createHandler } from '../frontend/worker.mjs';
import { CONFIG, deployCheck, removeCheck, senderFor } from './outside-check.mjs';
import worker, * as entry from './worker.mjs';

const { Memory, run } = entry, now = Date.parse('2026-01-01T12:00:00Z'), email = 'operator@example.org';
const origin = 'https://site.example.test', sender = 'outside-check@alerts.example.test';

function environment({ failures = 0, mails = [], send = async mail => { mails.push(mail); return { messageId: 'synthetic' }; } } = {}) {
  const values = new Map(), memory = new Memory({ storage: { get: async key => structuredClone(values.get(key)), put: async (key, value) => { values.set(key, value); } } });
  const env = { PUBLIC_ORIGIN: origin, ALERT_SENDER: sender, ALERT_EMAIL: email, EMAIL: { send }, asked: 0,
    MEMORY: { idFromName: name => name, get: () => ({ fetch: async (url, options) => { env.asked++; if (failures-- > 0) throw new Error('reset'); return memory.fetch(new Request(url, options)); } }) } };
  return { env, values, mails };
}
const unreachable = async () => { throw new Error('unreachable'); }, wait = async () => {};

test('a run mails the operator and remembers it in the object', async () => {
  const { env, values, mails } = environment();
  for (let looks = 0; looks < 3; looks++) await run(env, { request: unreachable, now: () => now, scheduledAt: now, wait });
  assert.equal(mails.length, 1); assert.deepEqual([mails[0].from, mails[0].to], [{ email: sender, name: 'Justup outside check' }, email]);
  assert.deepEqual([Object.keys(values.get('state').open), values.get('state').waiting], [['site'], null]);
});

test('another address is mailed once, and the memory holds a hash instead of it', async () => {
  const { env, values, mails } = environment(), { request } = site({ edge: true }), look = () => run(env, { request, now: () => now, scheduledAt: now, wait });
  await look(); env.ALERT_EMAIL = 'someone.else@example.org'; await look(); await look();
  assert.deepEqual(mails.map(({ to, subject }) => [to, subject]), [['someone.else@example.org', 'Justup, seen from outside: New address for these mails']]);
  assert.match(values.get('state').address, /^[a-f0-9]{64}$/u); assert.ok(!JSON.stringify(values.get('state')).includes('example.org'));
});

test('a lasting outage is told each day, also by a Worker that was replaced in between', async () => {
  let { env, values, mails } = environment();
  for (let hour = 0; hour < 72; hour++) {
    await run(env, { request: unreachable, now: () => now + hour * 3_600_000, scheduledAt: now + hour * 3_600_000, wait });
    const next = environment({ mails }); next.values.set('state', structuredClone(values.get('state'))); ({ env, values } = next);
  }
  assert.deepEqual(mails.map(({ subject }) => subject.slice(27)), ['New: No answer from the site', ...Array(3).fill('Still wrong: No answer from the site')]);
  assert.match(mails[3].text, /First seen at 2026-01-01 12:00 UTC/u);
});

// The site's real handler behind an edge that fills in the client address from X-Real-IP, or does not.
function site({ edge }) {
  const seen = [], state = { apiUp: true, build: 'a'.repeat(64) };
  const handle = createHandler(async (url, { headers }) => {
    if (!state.apiUp) throw new Error('unreachable');
    if (url === 'https://api.justup.test/api/v1/version') return Response.json({ buildIdentity: state.build });
    assert.equal(headers.get('X-Justup-Check'), 'outside'); seen.push(headers.get('X-Justup-Client-IP')); assert.equal(url, 'https://api.justup.test/api/v1/health');
    return Response.json({ ready: true, ...Object.fromEntries(Object.keys(CHECKS).map(part => [part, { ok: true }])), watchers: { since: new Date(now).toISOString(), outside: new Date(now).toISOString(), host: new Date(now).toISOString() }, coverage: { verifiedAt: new Date(now).toISOString(), stale: false },
      ingest: { lastRun: null, lastSuccess: { finishedAt: new Date(now).toISOString() } } });
  }, async () => new Response('<h1>Justup</h1>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } }));
  const settings = { DEPLOYMENT_MODE: 'preview', PUBLIC_ORIGIN: origin, API_ORIGIN: 'https://api.justup.test', API_INGRESS_SECRET: 'A'.repeat(43),
    ASSETS: { fetch: async () => new Response('<html></html>') } };
  return { seen, state, async request(url, options) {
    const headers = new Headers(options.headers), address = headers.get('X-Real-IP'); headers.delete('X-Real-IP');
    if (edge && address) headers.set('CF-Connecting-IP', address);
    return handle(new Request(url, { headers }), settings);
  } };
}

test('the real site answers the check as healthy, and an API that goes away and returns is told', async () => {
  const { env, mails } = environment(), { seen, state, request } = site({ edge: true });
  await run(env, { request, now: () => now, scheduledAt: now, wait });
  assert.deepEqual([seen, mails.length], [['192.0.2.1'], 0]);
  state.apiUp = false; await run(env, { request, now: () => now, scheduledAt: now, wait });
  assert.match(mails[0].text, /^The site answers, but the service behind it is not ready/u);
  state.apiUp = true; await run(env, { request, now: () => now, scheduledAt: now, wait });
  assert.equal(mails.length, 2); assert.match(mails[1].text, /^Service not ready: this is over/u);
});

test('a new build of the real site is told once, by a Worker that kept only its memory object', async () => {
  const { values, env, mails } = environment(), { state, request } = site({ edge: true });
  await run(env, { request, now: () => now, scheduledAt: now, wait });
  const restarted = environment({ mails }); restarted.values.set('state', structuredClone(values.get('state')));
  state.build = 'b'.repeat(64);
  for (let looks = 0; looks < 2; looks++) await run(restarted.env, { request, now: () => now, scheduledAt: now, wait });
  assert.deepEqual(mails.map(({ subject }) => subject), ['Justup, seen from outside: New build']);
  assert.match(mails[0].text, /from a{64} to b{64}\. This repeats what the site says of itself/u);
});

test('without a client address the real site refuses the check, which the guide names as a cause', async () => {
  const { env, mails } = environment(), { seen, request } = site({ edge: false });
  await run(env, { request, now: () => now, scheduledAt: now, wait });
  assert.deepEqual(seen, []); assert.match(mails[0].text, /^The site answers, but the service behind it is not ready/u);
});

test('one lost request to the object is repeated; more fail the run after the mail went out', async () => {
  const mails = [], once = environment({ failures: 1, mails });
  await run(once.env, { request: unreachable, now: () => now, scheduledAt: now, wait });
  assert.equal(mails.length, 1); assert.ok(once.values.get('state'));
  const broken = environment({ failures: Infinity, mails });
  await assert.rejects(run(broken.env, { request: unreachable, now: () => now, scheduledAt: now, wait }), { message: 'Outside check: memory failed' });
  assert.equal(mails.length, 2);
});

test('a refused mail fails the run with the code of Cloudflare, and without the address', async t => {
  const lines = []; for (const method of ['log', 'info', 'warn', 'error', 'debug']) t.mock.method(console, method, (...line) => lines.push(line));
  for (const [code, told] of [['E_RECIPIENT_NOT_ALLOWED', 'E_RECIPIENT_NOT_ALLOWED'], [`E_${email}`, 'no answer'], [undefined, 'no answer']]) {
    const { env, values } = environment({ send: async () => { throw Object.assign(new Error(`${email} is not allowed`), { code }); } });
    await assert.rejects(run(env, { request: unreachable, now: () => now, scheduledAt: now, wait }), error => {
      assert.ok(!`${error.stack}${error.cause}`.includes(email)); return error.message === `Outside check: mail not accepted (${told})`;
    });
    assert.deepEqual([values.get('state').waiting.tried, values.get('state').waiting.lost], [1, told.startsWith('E_') ? 0 : 1]);
  }
  assert.deepEqual(lines, []);
});

test('a mail without an answer is given up after ten seconds', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { env } = environment({ send: () => { queueMicrotask(() => t.mock.timers.tick(10_000)); return new Promise(() => {}); } });
  await assert.rejects(run(env, { request: unreachable, now: () => now, scheduledAt: now, wait }), { message: 'Outside check: mail not accepted (no answer)' });
});

test('the configuration names what the module exports, a five-minute schedule and no public address', () => {
  assert.equal(typeof worker.scheduled, 'function'); assert.equal(worker.fetch, undefined);
  for (const { class_name: name } of CONFIG.durable_objects.bindings) assert.equal(typeof entry[name], 'function');
  assert.deepEqual(CONFIG.migrations.flatMap(({ new_sqlite_classes: names }) => names), CONFIG.durable_objects.bindings.map(({ class_name: name }) => name));
  assert.deepEqual([CONFIG.triggers.crons, CONFIG.workers_dev, CONFIG.preview_urls, CONFIG.routes], [['*/5 * * * *'], false, false, undefined]);
  assert.deepEqual(CONFIG.send_email, [{ name: 'EMAIL' }]);
  // Workers refuse `redirect: 'error'` before this date.
  assert.ok(CONFIG.compatibility_date >= '2026-12-22');
});

const operator = { PATH: '/bin', HOME: '/operator', CLOUDFLARE_API_TOKEN: 'synthetic-token', CLOUDFLARE_ACCOUNT_ID: 'synthetic-account',
  JUSTUP_ALERT_EMAIL: email, JUSTUP_ALERT_RESEND_API_KEY: 're_must_not_leave', UNRELATED_SECRET: 'must not leave' };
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

test('a deployment uploads code, schedule and address together and leaves no copy of the address', async () => {
  const { calls, run: record } = recorder();
  assert.deepEqual(await deployCheck({ env: operator, run: record }), { worker: 'justup-outside-check', watches: SITE.publicOrigin, sourceSha: 'a'.repeat(40) });
  assert.equal(calls.length, 1);
  const [{ args, env, config, secrets, secretsFile, mode }] = calls;
  assert.equal(args.at(-1), `Justup ${'a'.repeat(40)}`);
  assert.deepEqual(secrets, { ALERT_EMAIL: email }); assert.equal(mode, 0o600); assert.ok(!existsSync(secretsFile));
  assert.ok(existsSync(config.main));
  assert.deepEqual(config.send_email, [{ name: 'EMAIL', allowed_sender_addresses: [senderFor(SITE)] }]);
  assert.deepEqual(config.vars, { PUBLIC_ORIGIN: SITE.publicOrigin, ALERT_SENDER: senderFor(SITE) });
  assert.ok(![email, 're_must_not_leave'].some(value => `${args}${JSON.stringify(config)}${JSON.stringify(env)}`.includes(value)));
  assert.equal(env.UNRELATED_SECRET, undefined);
});

test('a deployment without its settings or from another state than main does not start', async () => {
  for (const name of ['CLOUDFLARE_API_TOKEN', 'JUSTUP_ALERT_EMAIL']) {
    await assert.rejects(deployCheck({ env: { ...operator, [name]: '' }, run: () => assert.fail('started') }), new RegExp(name, 'u'));
  }
  for (const change of [{ JUSTUP_ALERT_EMAIL: 'canary-address' }, { JUSTUP_ALERT_EMAIL: 'a@example.org, b@example.org' }]) {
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
