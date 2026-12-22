// The site commands with a recording Wrangler and synthetic DNS; nothing reaches Cloudflare.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { digest } from '../../scripts/frontend-prepare.mjs';
import { SITE, checkSite, deploySite, missingRecords, rollbackSite } from './site.mjs';

const secret = Buffer.alloc(32, 7).toString('base64url');
const env = { PATH: process.env.PATH, HOME: '/operator', CLOUDFLARE_API_TOKEN: 'synthetic-token', CLOUDFLARE_ACCOUNT_ID: 'synthetic-account',
  JUSTUP_TRUSTED_INGRESS_SECRET: secret, UNRELATED_SECRET: 'must not leave' };
function dns(changes = {}) {
  const records = { a: { 'preview-origin.justup.work': ['192.0.2.1'] }, mx: { 'send.notify.justup.work': [{ exchange: 'feedback.example', priority: 10 }] },
    txt: { 'send.notify.justup.work': [['v=spf1 include:amazonses.com ~all']], 'resend._domainkey.notify.justup.work': [['p=', 'A'.repeat(200)]],
      '_dmarc.justup.work': [['v=DMARC1; p=quarantine; adkim=s; aspf=r']] }, ...changes };
  const read = kind => async name => records[kind][name] ?? Promise.reject(Object.assign(new Error('absent'), { code: 'ENOTFOUND' }));
  return { resolve4: read('a'), resolveMx: read('mx'), resolveTxt: read('txt') };
}
async function webBuild(t) {
  const directory = await mkdtemp(join(tmpdir(), 'justup-site-test-')); t.after(() => rm(directory, { recursive: true, force: true }));
  const page = Buffer.from('<h1>Justup</h1>'), worker = Buffer.from('export default {};');
  await mkdir(join(directory, 'assets')); await writeFile(join(directory, 'assets/index.html'), page); await writeFile(join(directory, 'worker.mjs'), worker);
  const assets = [{ path: 'index.html', sha256: digest(page), bytes: page.length }], assetsSha256 = digest(JSON.stringify(assets)), workerSha256 = digest(worker);
  await writeFile(join(directory, 'release.json'), JSON.stringify({ sourceSha: 'a'.repeat(40), treeSha: 'b'.repeat(40), assetsSha256, workerSha256,
    artifactSha256: digest(JSON.stringify({ assetsSha256, workerSha256 })), assets }));
  return directory;
}
function recorder() { const calls = []; return { calls, run: (command, args, options) => { calls.push({ command, args, options }); } }; }

test('a deployment uploads one Worker with its hostname, then sets the ingress secret', async t => {
  const web = await webBuild(t), { calls, run } = recorder();
  assert.deepEqual(await deploySite(web, { env, run, resolver: dns() }), { worker: 'justup-preview', publicOrigin: 'https://preview.justup.work', sourceSha: 'a'.repeat(40) });
  const config = JSON.parse(await readFile(join(web, 'wrangler.json'), 'utf8'));
  assert.equal(config.name, 'justup-preview');
  assert.deepEqual(config.routes, [{ pattern: 'preview.justup.work', custom_domain: true }]);
  assert.equal(config.vars.API_ORIGIN, 'https://preview-origin.justup.work');
  assert.deepEqual(calls.map(({ args }) => args.slice(calls[0].args === args ? 0 : 1, 4)), [['ci', '--ignore-scripts', '--no-audit', '--no-fund'],
    ['deploy', '--config', join(web, 'wrangler.json')], ['secret', 'put', 'API_INGRESS_SECRET']]);
  assert.equal(calls[2].options.input, secret);
  for (const { args, options } of calls) {
    assert.ok(!JSON.stringify([args, options.env]).includes(secret));
    assert.equal(options.env.UNRELATED_SECRET, undefined);
    assert.notEqual(options.env.HOME, env.HOME);
  }
  assert.equal(calls[0].options.env.CLOUDFLARE_API_TOKEN, undefined);
  assert.equal(calls[1].options.env.CLOUDFLARE_API_TOKEN, 'synthetic-token');
  await deploySite(web, { env, run, resolver: dns() });
  assert.equal(calls.length, 6, 'The same directory can be deployed again');
});

test('nothing runs when a DNS record is missing, and the message names it', async t => {
  const web = await webBuild(t), { calls, run } = recorder();
  await assert.rejects(deploySite(web, { env, run, resolver: dns({ a: {} }) }), /preview-origin\.justup\.work: no address\. Add it as the public hostname of the tunnel/u);
  assert.deepEqual(calls, []);
  assert.deepEqual((await missingRecords(SITE, dns({ mx: {}, txt: {} }))).map(line => line.split(':')[0]),
    ['send.notify.justup.work', 'send.notify.justup.work', 'resend._domainkey.notify.justup.work', '_dmarc.justup.work']);
  assert.match((await missingRecords(SITE, dns({ txt: { ...{}, '_dmarc.justup.work': [['v=DMARC1; p=none']] } }))).at(-1), /no DMARC record/u);
  const broken = { ...dns(), resolve4: async () => { throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }); } };
  await assert.rejects(missingRecords(SITE, broken), { code: 'ECONNREFUSED' });
});

test('credentials, the ingress secret and the web build are checked before anything runs', async t => {
  const web = await webBuild(t), { calls, run } = recorder();
  for (const name of ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID', 'JUSTUP_TRUSTED_INGRESS_SECRET']) {
    await assert.rejects(deploySite(web, { env: { ...env, [name]: undefined }, run, resolver: dns() }), new RegExp(`Set ${name}`, 'u'));
  }
  await writeFile(join(web, 'worker.mjs'), 'changed');
  await assert.rejects(deploySite(web, { env, run, resolver: dns() }), /worker bytes differ/u);
  assert.deepEqual(calls, []);
});

test('names of other products are refused', async () => {
  const { calls, run } = recorder();
  for (const change of [{ publicOrigin: 'https://jseek.co' }, { apiOrigin: 'https://justup.work.example.test' }, { worker: 'murmur' }, { mail: { ...SITE.mail, dmarc: '_dmarc.colophon-group.org' } }]) {
    assert.throws(() => checkSite({ ...SITE, ...change }), /Not a /u);
    await assert.rejects(rollbackSite({ site: { ...SITE, ...change }, env, run }), /Not a /u);
  }
  assert.deepEqual(calls, []);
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

test('a rollback names only the Justup Worker', async () => {
  const { calls, run } = recorder();
  await rollbackSite({ env, run });
  assert.deepEqual(calls[1].args.slice(1, 5), ['rollback', '--name', 'justup-preview', '--yes']);
});
