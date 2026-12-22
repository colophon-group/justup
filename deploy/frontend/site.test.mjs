// The site commands with a recording Wrangler, synthetic DNS and a synthetic Cloudflare answer; nothing leaves the machine.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { digest } from '../../scripts/frontend-prepare.mjs';
import { describeRelease, verifyRelease } from '../release/release.mjs';
import { SITE, checkSite, deploySite, missingRecords, previousVersion, rollbackSite, smokeSite } from './site.mjs';

const secret = Buffer.alloc(32, 7).toString('base64url');
const env = { PATH: process.env.PATH, HOME: '/operator', CLOUDFLARE_API_TOKEN: 'synthetic-token', CLOUDFLARE_ACCOUNT_ID: 'synthetic-account',
  JUSTUP_TRUSTED_INGRESS_SECRET: secret, TURNSTILE_SITE_KEY: 'synthetic-site-key-value', TURNSTILE_SECRET_KEY: 'synthetic-secret-key-value', UNRELATED_SECRET: 'must not leave' };
const commit = letter => letter.repeat(40);
const id = number => `00000000-0000-4000-8000-${String(number).padStart(12, '0')}`;

function dns(changes = {}) {
  const records = { a: { 'preview-origin.justup.work': ['192.0.2.1'] }, mx: { 'send.notify.justup.work': [{ exchange: 'feedback.example', priority: 10 }] },
    txt: { 'send.notify.justup.work': [['v=spf1 include:amazonses.com ~all']], 'resend._domainkey.notify.justup.work': [['p=', 'A'.repeat(200)]],
      '_dmarc.justup.work': [['v=DMARC1; p=quarantine; adkim=s; aspf=r']] }, ...changes };
  const read = kind => async name => records[kind][name] ?? Promise.reject(Object.assign(new Error('absent'), { code: 'ENOTFOUND' }));
  return { resolve4: read('a'), resolveMx: read('mx'), resolveTxt: read('txt') };
}
const cloudflare = (...domains) => async () => Response.json({ success: true, result: domains });

async function release(t) {
  const root = await mkdtemp(join(tmpdir(), 'justup-site-test-')); t.after(() => rm(root, { recursive: true, force: true }));
  const page = Buffer.from('<h1>Justup</h1>'), worker = Buffer.from('export default {};'), sourceSha = commit('a'), treeSha = commit('b');
  const assets = [{ path: 'index.html', sha256: digest(page), bytes: page.length }], assetsSha256 = digest(JSON.stringify(assets)), workerSha256 = digest(worker);
  const web = { sourceSha, treeSha, assetsSha256, workerSha256, artifactSha256: digest(JSON.stringify({ assetsSha256, workerSha256 })), assets };
  for (const [name, content] of [['web/assets/index.html', page], ['web/worker.mjs', worker], ['web/release.json', JSON.stringify(web)]]) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), content); await chmod(join(root, name), 0o644);
  }
  for (const directory of ['.', 'web', 'web/assets']) await chmod(join(root, directory), 0o755);
  return { root, buildId: (await describeRelease(root, { sourceSha, treeSha, runtimes: {} })).buildId };
}

// Answers like Wrangler and keeps what each upload would have sent, because the files are gone afterwards.
function recorder(answer = () => '') {
  const calls = [];
  return { calls, run(command, args, options) {
    const call = { args: command === 'npm' ? ['npm', ...args] : args.slice(1), options };
    const file = name => args[args.indexOf(name) + 1];
    if (call.args[0] === 'deploy') Object.assign(call, { config: JSON.parse(readFileSync(file('--config'), 'utf8')),
      secrets: JSON.parse(readFileSync(file('--secrets-file'), 'utf8')), mode: statSync(file('--secrets-file')).mode & 0o777 });
    calls.push(call);
    return answer(call.args);
  } };
}

// A made-up Worker: each deployment adds a version, and a rollback makes an existing one active.
function worker() {
  const versions = [], deployments = [];
  const serve = (...ids) => deployments.push({ created_on: new Date(Date.UTC(2026, 0, 2, 0, deployments.length)).toISOString(), versions: ids.map(version_id => ({ version_id, percentage: 100 / ids.length })) });
  return { get active() { return deployments.at(-1).versions[0].version_id; }, serve, deploy(letter) {
    serve(id(versions.length + 1));
    versions.push({ id: id(versions.length + 1), metadata: { created_on: new Date(Date.UTC(2026, 0, 1, 0, versions.length)).toISOString() },
      annotations: letter ? { 'workers/message': `Justup ${commit(letter)}` } : {} });
  }, versions, deployments, answer(args) {
    // Wrangler lists the ten most recent ones.
    if (args[0] === 'deployments') return JSON.stringify(deployments.slice(-10));
    if (args[0] === 'versions') return JSON.stringify(versions.slice(-10));
    if (args[0] === 'rollback') serve(args[1]);
    return '';
  } };
}

test('a deployment uploads code, hostname and ingress secret as one version', async t => {
  const { root, buildId } = await release(t), { calls, run } = recorder();
  const options = { env, run, resolver: dns(), request: cloudflare() };
  assert.deepEqual(await deploySite(root, buildId, options), { worker: 'justup-preview', publicOrigin: 'https://preview.justup.work', sourceSha: commit('a'), personCheck: 'uploaded' });
  assert.equal(calls.length, 2);
  const [install, upload] = calls;
  assert.deepEqual(install.args, ['npm', 'ci', '--ignore-scripts', '--no-audit', '--no-fund']);
  assert.equal(upload.args[0], 'deploy');
  assert.equal(upload.args[upload.args.indexOf('--message') + 1], `Justup ${commit('a')}`);
  assert.equal(upload.config.name, 'justup-preview');
  assert.deepEqual(upload.config.routes, [{ pattern: 'preview.justup.work', custom_domain: true }]);
  assert.equal(upload.config.vars.API_ORIGIN, 'https://preview-origin.justup.work');
  assert.equal(upload.config.vars.DEPLOYMENT_MODE, 'preview');
  assert.deepEqual(upload.secrets, { API_INGRESS_SECRET: secret, TURNSTILE_SITE_KEY: env.TURNSTILE_SITE_KEY, TURNSTILE_SECRET_KEY: env.TURNSTILE_SECRET_KEY });
  assert.equal(upload.mode, 0o600);
  assert.equal(install.options.env.CLOUDFLARE_API_TOKEN, undefined);
  assert.equal(upload.options.env.CLOUDFLARE_API_TOKEN, 'synthetic-token');
  assert.equal(upload.options.cwd, upload.options.env.HOME);
  for (const { args, options: { env: passed } } of calls) {
    assert.ok(!JSON.stringify([args, passed]).includes(secret) && !JSON.stringify([args, passed]).includes(env.TURNSTILE_SECRET_KEY));
    assert.equal(passed.UNRELATED_SECRET, undefined);
    assert.notEqual(passed.HOME, env.HOME);
  }
  assert.throws(() => statSync(upload.options.cwd), { code: 'ENOENT' });
  assert.equal((await verifyRelease(root)).buildId, buildId, 'The release stays as it was verified');
  await deploySite(root, buildId, options);
});

test('the keys of the person check come together, and may be missing only while sign-in is closed', async t => {
  const { root, buildId } = await release(t), asked = [];
  const deploy = async (change, loginEnabled) => {
    const { calls, run } = recorder(), request = async (url, options) => {
      if (!url.startsWith('https://preview-origin.justup.work/')) return cloudflare()();
      asked.push([url, options.headers['X-Justup-Ingress']]); if (loginEnabled === undefined) throw new Error('offline');
      return Response.json({ authentication: { loginEnabled } });
    };
    return { result: await deploySite(root, buildId, { env: { ...env, ...change }, run, resolver: dns(), request }), calls };
  };
  const none = { TURNSTILE_SITE_KEY: undefined, TURNSTILE_SECRET_KEY: '' };
  const { result, calls } = await deploy(none, false);
  assert.equal(result.personCheck, 'unchanged'); assert.deepEqual(calls.at(-1).secrets, { API_INGRESS_SECRET: secret }); assert.deepEqual(asked, [['https://preview-origin.justup.work/api/v1/session', secret]]);
  await assert.rejects(deploy(none, true), /says that sign-in is open/u); await assert.rejects(deploy(none), /did not say that it is closed/u);
  for (const name of Object.keys(none)) await assert.rejects(deploy({ [name]: undefined }, false), new RegExp(`Set ${name} too`, 'u'));
  for (const change of [{ TURNSTILE_SITE_KEY: '1x00000000000000000000AA' }, { TURNSTILE_SECRET_KEY: '1x0000000000000000000000000000000AA' }, { TURNSTILE_SECRET_KEY: 'short' }]) {
    await assert.rejects(deploy(change, false), error => new RegExp(`^${Object.keys(change)[0]} is not the key`, 'u').test(error.message) && !error.message.includes(Object.values(change)[0]));
  }
});

test('a changed release or another build ID is refused', async t => {
  const { root, buildId } = await release(t), { calls, run } = recorder(), options = { env, run, resolver: dns(), request: cloudflare() };
  await assert.rejects(deploySite(root, 'c'.repeat(64), options), /has the build ID/u);
  await writeFile(join(root, 'web/worker.mjs'), 'changed');
  await assert.rejects(deploySite(root, buildId, options), /differ from the manifest/u);
  await assert.rejects(smokeSite(root, buildId, { request: () => assert.fail('No request') }), /differ from the manifest/u);
  assert.deepEqual(calls, []);
});

test('nothing runs when a DNS record is missing, and the message names it', async t => {
  const { root, buildId } = await release(t), { calls, run } = recorder();
  await assert.rejects(deploySite(root, buildId, { env, run, resolver: dns({ a: {} }), request: cloudflare() }),
    /preview-origin\.justup\.work: no address\. Add it as the public hostname of the tunnel/u);
  assert.deepEqual(calls, []);
  assert.deepEqual((await missingRecords(SITE, dns({ mx: {}, txt: {} }))).map(line => line.split(':')[0]),
    ['send.notify.justup.work', 'send.notify.justup.work', 'resend._domainkey.notify.justup.work', '_dmarc.justup.work']);
  assert.match((await missingRecords(SITE, dns({ txt: { '_dmarc.justup.work': [['v=DMARC1; p=none']] } }))).at(-1), /no DMARC record/u);
  const broken = { ...dns(), resolve4: async () => { throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }); } };
  await assert.rejects(missingRecords(SITE, broken), { code: 'ECONNREFUSED' });
});

test('a hostname that something else serves is refused', async t => {
  const { root, buildId } = await release(t), { calls, run } = recorder(), hostname = 'preview.justup.work';
  const taken = dns({ a: { 'preview-origin.justup.work': ['192.0.2.1'], [hostname]: ['192.0.2.2'] } });
  const attempt = (resolver, request) => deploySite(root, buildId, { env, run, resolver, request });
  await assert.rejects(attempt(taken, cloudflare({ hostname, service: 'another-worker' })), /belongs to the Worker another-worker/u);
  await assert.rejects(attempt(taken, cloudflare()), /already has a DNS record/u);
  await assert.rejects(attempt(taken, async () => new Response('', { status: 403 })), /Cloudflare answered 403/u);
  assert.deepEqual(calls, []);
  await attempt(taken, cloudflare({ hostname, service: 'justup-preview' }));
  assert.equal(calls.length, 2);
});

test('credentials and the ingress secret are checked before anything runs', async t => {
  const { root, buildId } = await release(t), { calls, run } = recorder();
  for (const name of ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID', 'JUSTUP_TRUSTED_INGRESS_SECRET']) {
    await assert.rejects(deploySite(root, buildId, { env: { ...env, [name]: undefined }, run, resolver: dns(), request: cloudflare() }), new RegExp(`Set ${name}`, 'u'));
  }
  assert.deepEqual(calls, []);
});

test('names of other products are refused', async () => {
  const { calls, run } = recorder();
  for (const change of [{ publicOrigin: 'https://jseek.co' }, { apiOrigin: 'https://justup.work.example.test' }, { worker: 'murmur' }, { mail: { ...SITE.mail, dmarc: '_dmarc.colophon-group.org' } }]) {
    assert.throws(() => checkSite({ ...SITE, ...change }), /Not a /u);
    await assert.rejects(rollbackSite(undefined, { site: { ...SITE, ...change }, env, run }), /Not a /u);
  }
  assert.deepEqual(calls, []);
});

test('a rollback names its version, and a repeated one changes nothing', async () => {
  const site = worker(), { calls, run } = recorder(site.answer), back = version => rollbackSite(version, { env, run });
  for (const letter of ['a', 'b', 'c', 'c']) site.deploy(letter);
  const before = site.deployments.length;
  await assert.rejects(back(), { message: `Name the version to return to. Before the active one served ${commit('b')}: rollback ${id(2)}` });
  assert.equal(site.deployments.length, before);
  assert.deepEqual(await back(id(2)), { worker: 'justup-preview', version: id(2), changed: true });
  assert.deepEqual(calls.at(-1).args.slice(0, 5), ['rollback', id(2), '--name', 'justup-preview', '--yes']);
  assert.deepEqual(await back(id(2)), { worker: 'justup-preview', version: id(2), changed: false });
  assert.deepEqual([site.active, site.deployments.length], [id(2), before + 1]);
  site.serve(id(2), id(4));
  assert.equal((await back(id(2))).changed, true, 'Two versions shared the traffic');
  await assert.rejects(back('--name=murmur'), /version ID is a UUID/u);
});

test('the release named as the one before was never rolled back', () => {
  const site = worker(), before = () => previousVersion(site.versions, site.deployments).id;
  for (const letter of ['a', 'b', 'c']) site.deploy(letter);
  assert.equal(before(), id(2));
  site.serve(id(2)); assert.equal(before(), id(1));
  site.deploy('d'); assert.equal(before(), id(2));
  site.serve(id(1)); assert.throws(before, /no earlier release/u);
});

test('a rollback goes no further than the history is sure', () => {
  const site = worker();
  for (const letter of ['a', 'b', 'c']) site.deploy(letter);
  site.serve(id(2)); site.deploy('d');
  assert.equal(previousVersion(site.versions, site.deployments.slice(2)).id, id(2), 'The list may begin at an abandoned release');
  assert.throws(() => previousVersion(site.versions, site.deployments.slice(2, 4)), /no earlier release/u);
  site.serve(id(1), id(4));
  assert.throws(() => previousVersion(site.versions, site.deployments), /no earlier release/u, 'Two versions share the traffic');
});

test('versions without a commit are never named as the one before', () => {
  const site = worker();
  site.deploy('a'); site.deploy(); site.deploy('b');
  assert.equal(previousVersion(site.versions.toReversed(), site.deployments.toReversed()).id, id(1), 'The lists come in any order');
  assert.throws(() => previousVersion([], site.deployments), /no earlier release/u, 'The active version is not listed');
  site.serve(id(2));
  assert.throws(() => previousVersion(site.versions, site.deployments), /no earlier release/u, 'The active version names no commit');
});

test('the smoke test runs only the deployed checks, records nothing and starts no local server', () => {
  const program = "const { default: config } = await import('./playwright.config.mjs'); console.log(JSON.stringify(config));";
  const config = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', program], { cwd: new URL('../../', import.meta.url),
    env: { PATH: process.env.PATH, JUSTUP_SMOKE_URL: SITE.publicOrigin }, encoding: 'utf8' }));
  assert.equal(config.testMatch, '**/deployed.spec.mjs');
  assert.deepEqual(config.testIgnore, []);
  assert.equal(config.webServer, undefined);
  assert.deepEqual([config.use.baseURL, config.use.trace, config.use.screenshot, config.use.video], ['https://preview.justup.work', 'off', 'off', 'off']);
});
