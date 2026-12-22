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
import { SITE, checkSite, deploySite, missingRecords, previousVersion, rollbackSite, siteHealth, smokeSite } from './site.mjs';

const secret = Buffer.alloc(32, 7).toString('base64url');
const env = { PATH: process.env.PATH, HOME: '/operator', CLOUDFLARE_API_TOKEN: 'synthetic-token', CLOUDFLARE_ACCOUNT_ID: 'synthetic-account',
  JUSTUP_TRUSTED_INGRESS_SECRET: secret, UNRELATED_SECRET: 'must not leave' };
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
  const versions = []; let active;
  return { get active() { return active; }, deploy(letter) {
    active = id(versions.length + 1);
    versions.push({ id: active, metadata: { created_on: new Date(Date.UTC(2026, 0, 1, 0, versions.length)).toISOString() },
      annotations: letter ? { 'workers/message': `Justup ${commit(letter)}` } : {} });
  }, versions, answer(args) {
    if (args[0] === 'deployments') return JSON.stringify({ versions: [{ version_id: active, percentage: 100 }] });
    if (args[0] === 'versions') return JSON.stringify(versions);
    if (args[0] === 'rollback') active = args[1];
    return '';
  } };
}

test('a deployment uploads code, hostname and ingress secret as one version', async t => {
  const { root, buildId } = await release(t), { calls, run } = recorder();
  const options = { env, run, resolver: dns(), request: cloudflare() };
  assert.deepEqual(await deploySite(root, buildId, options), { worker: 'justup-preview', publicOrigin: 'https://preview.justup.work', sourceSha: commit('a') });
  assert.equal(calls.length, 2);
  const [install, upload] = calls;
  assert.deepEqual(install.args, ['npm', 'ci', '--ignore-scripts', '--no-audit', '--no-fund']);
  assert.equal(upload.args[0], 'deploy');
  assert.equal(upload.args[upload.args.indexOf('--message') + 1], `Justup ${commit('a')}`);
  assert.equal(upload.config.name, 'justup-preview');
  assert.deepEqual(upload.config.routes, [{ pattern: 'preview.justup.work', custom_domain: true }]);
  assert.equal(upload.config.vars.API_ORIGIN, 'https://preview-origin.justup.work');
  assert.equal(upload.config.vars.DEPLOYMENT_MODE, 'preview');
  assert.deepEqual(upload.secrets, { API_INGRESS_SECRET: secret });
  assert.equal(upload.mode, 0o600);
  assert.equal(install.options.env.CLOUDFLARE_API_TOKEN, undefined);
  assert.equal(upload.options.env.CLOUDFLARE_API_TOKEN, 'synthetic-token');
  assert.equal(upload.options.cwd, upload.options.env.HOME);
  for (const { args, options: { env: passed } } of calls) {
    assert.ok(!JSON.stringify([args, passed]).includes(secret));
    assert.equal(passed.UNRELATED_SECRET, undefined);
    assert.notEqual(passed.HOME, env.HOME);
  }
  assert.throws(() => statSync(upload.options.cwd), { code: 'ENOENT' });
  assert.equal((await verifyRelease(root)).buildId, buildId, 'The release stays as it was verified');
  await deploySite(root, buildId, options);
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

test('a rollback reaches the release before, also after a repeated deployment, and a second one goes further', async () => {
  const site = worker(), { calls, run } = recorder(site.answer);
  for (const letter of ['a', 'b', 'c', 'c']) site.deploy(letter);
  assert.deepEqual(await rollbackSite(undefined, { env, run }), { worker: 'justup-preview', version: id(2) });
  assert.deepEqual(calls.at(-1).args.slice(0, 5), ['rollback', id(2), '--name', 'justup-preview', '--yes']);
  await rollbackSite(undefined, { env, run });
  assert.equal(site.active, id(1));
  await assert.rejects(rollbackSite(undefined, { env, run }), /No earlier release/u);
  assert.equal(site.active, id(1));
  site.deploy('d'); await rollbackSite(undefined, { env, run });
  assert.equal(site.active, id(4), 'The newest release before the active one');
});

test('a rollback takes a named version and guesses nothing', async () => {
  const site = worker(), { calls, run } = recorder(site.answer);
  site.deploy('a'); site.deploy(); site.deploy('b');
  await rollbackSite(id(2), { env, run });
  assert.deepEqual(calls.map(({ args }) => args[0]), ['npm', 'rollback']);
  assert.throws(() => previousVersion(site.versions, id(2)), /No earlier release/u, 'The active version names no commit');
  assert.throws(() => previousVersion(site.versions, id(99)), /No earlier release/u, 'The active version is not listed');
  assert.equal(previousVersion(site.versions.toReversed(), id(3)), id(1), 'A version without a commit is skipped');
  await assert.rejects(rollbackSite('--name=murmur', { env, run }), /version ID is a UUID/u);
});

test('the health check reports the age of the last accepted sweep and names each problem', async () => {
  const now = () => Date.parse('2026-01-01T12:00:00Z'), accepted = { status: 'succeeded', finishedAt: '2026-01-01T11:18:00.000Z', error: null };
  const check = (body, status = 200) => siteHealth({ now, request: async url => {
    assert.equal(url, 'https://preview.justup.work/api/v1/health');
    return Response.json(body, { status });
  } });
  assert.deepEqual(await check({ ready: true, coverage: { stale: false }, ingest: { lastRun: accepted, lastSuccess: accepted } }), { healthy: true, lastSweepAgeMinutes: 42, problems: [] });
  const failed = await check({ ready: true, coverage: { stale: false }, ingest: { lastRun: { status: 'failed', error: 'sweep_incomplete' }, lastSuccess: accepted } });
  assert.deepEqual([failed.healthy, failed.problems], [false, ['The last ingest run failed: sweep_incomplete']]);
  const old = await check({ ready: true, coverage: { stale: true }, ingest: { lastRun: accepted, lastSuccess: { ...accepted, finishedAt: '2026-01-01T08:00:00.000Z' } } });
  assert.equal(old.healthy, false); assert.match(old.problems[0], /ended 240 minutes ago/u);
  const empty = await check({ ready: false, coverage: { stale: true }, ingest: { lastRun: null, lastSuccess: null } }, 503);
  assert.equal(empty.lastSweepAgeMinutes, null); assert.equal(empty.problems.length, 2);
  await assert.rejects(check({ error: {} }, 503), /not from the Justup API/u);
  await assert.rejects(check({}, 404), /answered with 404/u);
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
