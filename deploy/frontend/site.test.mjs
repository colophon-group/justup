// The site commands with a recording Wrangler, synthetic DNS and a synthetic Cloudflare answer; nothing leaves the machine.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { digest } from '../../scripts/frontend-prepare.mjs';
import { describeNotices } from '../../server/policy-proof.mjs';
import { describeRelease, verifyRelease } from '../release/release.mjs';
import { SITE, addressProblem, checkSite, deploySite, mailRecords, missingRecords, previousVersion, rollbackSite, smokeSite } from './site.mjs';

const secret = Buffer.alloc(32, 7).toString('base64url');
const env = { PATH: process.env.PATH, HOME: '/operator', CLOUDFLARE_API_TOKEN: 'synthetic-token', CLOUDFLARE_ACCOUNT_ID: 'synthetic-account',
  JUSTUP_TRUSTED_INGRESS_SECRET: secret, TURNSTILE_SITE_KEY: 'synthetic-site-key-value', TURNSTILE_SECRET_KEY: 'synthetic-secret-key-value', UNRELATED_SECRET: 'must not leave' };
const commit = letter => letter.repeat(40);
const id = number => `00000000-0000-4000-8000-${String(number).padStart(12, '0')}`;

const publicHost = new URL(SITE.publicOrigin).hostname, apiHost = new URL(SITE.apiOrigin).hostname, mail = mailRecords(SITE);
function dns(changes = {}) {
  const records = { aaaa: {}, a: { [apiHost]: ['192.0.2.1'] }, mx: { [mail.bounceDomain]: [{ exchange: 'feedback.example', priority: 10 }] },
    txt: { [mail.bounceDomain]: [['v=spf1 include:amazonses.com ~all']], [mail.dkim]: [['p=', 'A'.repeat(200)]],
      [mail.dmarc]: [['v=DMARC1; p=quarantine; adkim=s; aspf=r']] }, ...changes };
  const read = kind => async name => records[kind][name] ?? Promise.reject(Object.assign(new Error('absent'), { code: 'ENOTFOUND' }));
  return { resolve4: read('a'), resolve6: read('aaaa'), resolveMx: read('mx'), resolveTxt: read('txt') };
}
const cloudflare = (...domains) => async () => Response.json({ success: true, result: domains });

const notice = (path, text = 'text') => `${path} ${text}<meta name="justup-policy-version" content="1"><meta name="justup-policy-plus" content="false"><meta name="justup-policy-reviewed" content="true">`;

async function release(t) {
  const root = await mkdtemp(join(tmpdir(), 'justup-site-test-')); t.after(() => rm(root, { recursive: true, force: true }));
  const proof = await describeNotices(notice), page = Buffer.from('<h1>Justup</h1>'), worker = Buffer.from('export default {};'), sourceSha = commit('a'), treeSha = commit('b');
  const assets = [{ path: 'index.html', sha256: digest(page), bytes: page.length }], assetsSha256 = digest(JSON.stringify(assets)), workerSha256 = digest(worker);
  const web = { sourceSha, treeSha, assetsSha256, workerSha256, artifactSha256: digest(JSON.stringify({ assetsSha256, workerSha256 })), assets };
  for (const [name, content] of [['web/assets/index.html', page], ['web/worker.mjs', worker], ['web/release.json', JSON.stringify(web)], ['policy-proof.json', JSON.stringify(proof)]]) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), content); await chmod(join(root, name), 0o644);
  }
  for (const directory of ['.', 'web', 'web/assets']) await chmod(join(root, directory), 0o755);
  return { root, buildId: (await describeRelease(root, { sourceSha, treeSha, runtimes: {}, schemaVersion: 1 })).buildId };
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
  // The notices are the same in every release unless `texts` names another text for a version.
  const request = ({ texts = {}, api = () => assert.fail('With the same notices sign-in may be open') } = {}) => async url => {
    const { pathname } = new URL(url), active = versions.find(version => version.id === deployments.at(-1).versions[0].version_id);
    if (pathname === '/api/v1/version') return api();
    if (pathname === '/__release/version') return Response.json({ sourceSha: active.annotations['workers/message']?.slice(7, 47) });
    return new Response(notice(pathname.slice(1), texts[active.id]));
  };
  return { request, get active() { return deployments.at(-1).versions[0].version_id; }, serve, deploy(letter, origin = SITE.publicOrigin) {
    serve(id(versions.length + 1));
    versions.push({ id: id(versions.length + 1), metadata: { created_on: new Date(Date.UTC(2026, 0, 1, 0, versions.length)).toISOString() },
      annotations: letter ? { 'workers/message': `Justup ${commit(letter)} at ${origin}` } : {} });
  }, versions, deployments, answer(args) {
    // Wrangler lists the ten most recent ones.
    if (args[0] === 'deployments') return JSON.stringify(deployments.slice(-10));
    if (args[1] === 'view') return JSON.stringify(versions.find(version => version.id === args[2]));
    if (args[0] === 'versions') return JSON.stringify(versions.slice(-10));
    if (args[0] === 'rollback') serve(args[1]);
    return '';
  } };
}

test('a deployment uploads code, hostname and ingress secret as one version', async t => {
  const { root, buildId } = await release(t), { calls, run } = recorder();
  const options = { env, run, resolver: dns(), request: cloudflare() };
  assert.deepEqual(await deploySite(root, buildId, options), { worker: SITE.worker, publicOrigin: SITE.publicOrigin, sourceSha: commit('a'),
    host: 'The addresses of the host and the site were not compared: the API does not answer through the site, or does not name its address.', personCheck: 'uploaded' });
  assert.equal(calls.length, 2);
  const [install, upload] = calls;
  assert.deepEqual(install.args, ['npm', 'ci', '--ignore-scripts', '--no-audit', '--no-fund']);
  assert.equal(upload.args[0], 'deploy');
  assert.equal(upload.args[upload.args.indexOf('--message') + 1], `Justup ${commit('a')} at ${SITE.publicOrigin}`);
  assert.equal(upload.config.name, SITE.worker);
  assert.deepEqual(upload.config.routes, [publicHost, ...(SITE.formerOrigins ?? []).map(origin => new URL(origin).hostname)].map(pattern => ({ pattern, custom_domain: true })));
  assert.equal(upload.config.vars.API_ORIGIN, SITE.apiOrigin);
  assert.deepEqual([upload.config.vars.DEPLOYMENT_MODE, upload.config.vars.INDEXING], [SITE.deploymentMode, SITE.indexing ? 'allowed' : undefined]);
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
      if (!url.startsWith(`${SITE.apiOrigin}/`)) return cloudflare()();
      asked.push([url, options.headers['X-Justup-Ingress']]); if (loginEnabled === undefined) throw new Error('offline');
      return Response.json({ authentication: { loginEnabled } });
    };
    return { result: await deploySite(root, buildId, { env: { ...env, ...change }, run, resolver: dns(), request }), calls };
  };
  const none = { TURNSTILE_SITE_KEY: undefined, TURNSTILE_SECRET_KEY: '' };
  const { result, calls } = await deploy(none, false);
  assert.equal(result.personCheck, 'unchanged'); assert.deepEqual(calls.at(-1).secrets, { API_INGRESS_SECRET: secret }); assert.deepEqual(asked, [[`${SITE.apiOrigin}/api/v1/session`, secret]]);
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
  await assert.rejects(smokeSite(root, buildId, 'closed', { request: () => assert.fail('No request') }), /differ from the manifest/u);
  assert.deepEqual(calls, []);
});

test('nothing runs when a DNS record is missing, and the message names it', async t => {
  const { root, buildId } = await release(t), { calls, run } = recorder();
  await assert.rejects(deploySite(root, buildId, { env, run, resolver: dns({ a: {} }), request: cloudflare() }),
    error => error.message.includes(`${apiHost}: no address. Add it as the public hostname of the tunnel`));
  assert.deepEqual(calls, []);
  assert.deepEqual((await missingRecords(SITE, dns({ mx: {}, txt: {} }))).map(line => line.split(':')[0]),
    [mail.bounceDomain, mail.bounceDomain, mail.dkim, mail.dmarc]);
  assert.match((await missingRecords(SITE, dns({ txt: { [mail.dmarc]: [['v=DMARC1; p=none']] } }))).at(-1), /no DMARC record/u);
  const broken = { ...dns(), resolve4: async () => { throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }); } };
  await assert.rejects(missingRecords(SITE, broken), { code: 'ECONNREFUSED' });
});

test('a hostname that something else serves is refused', async t => {
  const { root, buildId } = await release(t), { calls, run } = recorder(), hostname = publicHost;
  const taken = dns({ a: { [apiHost]: ['192.0.2.1'], [hostname]: ['192.0.2.2'] } });
  const attempt = (resolver, request) => deploySite(root, buildId, { env, run, resolver, request });
  await assert.rejects(attempt(taken, cloudflare({ hostname, service: 'another-worker' })), /belongs to the Worker another-worker/u);
  await assert.rejects(attempt(taken, cloudflare()), /already has a DNS record/u);
  await assert.rejects(attempt(dns({ aaaa: { [hostname]: ['2001:db8::1'] } }), cloudflare()), /already has a DNS record/u, 'Only an IPv6 address');
  await assert.rejects(attempt(taken, async () => new Response('', { status: 403 })), /Cloudflare answered 403/u);
  assert.deepEqual(calls, []);
  const owned = cloudflare({ hostname, service: SITE.worker });
  await attempt(taken, async url => new URL(url).hostname === hostname ? new Response(notice(new URL(url).pathname.slice(1))) : owned());
  assert.equal(calls.length, 2);
});

test('other notices are not put under an open sign-in', async t => {
  const { root, buildId } = await release(t), { calls, run } = recorder(), owned = cloudflare({ hostname: publicHost, service: SITE.worker });
  let text, api;
  const request = async url => {
    const { hostname, pathname } = new URL(url);
    if (hostname === 'api.cloudflare.com') return owned();
    return pathname === '/api/v1/version' ? api() : new Response(notice(pathname.slice(1), text));
  };
  const attempt = options => deploySite(root, buildId, { env, run, resolver: dns(), request, ...options }), uploads = () => calls.filter(({ args }) => args[0] === 'deploy').length;
  text = 'other text'; api = () => Response.json({ open: true, origin: SITE.publicOrigin });
  await assert.rejects(attempt(), /Deploy the release on the host first/u);
  await assert.rejects(attempt({ hostClosed: true }), /Deploy the release on the host first/u, 'The API says otherwise');
  // The Worker while the API restarts, a wrong ingress secret, no answer, another page, an answer without the state.
  const unknown = [() => new Response('', { status: 503 }), () => new Response('', { status: 403 }), () => { throw new TypeError('fetch failed'); }, () => new Response('<h1>'), () => Response.json({}), () => Response.json({ open: 'false' })];
  for (const answer of unknown) { api = answer; await assert.rejects(attempt(), /repeat this command with --host-closed/u); }
  assert.deepEqual(calls, []);
  for (const answer of unknown) { api = answer; await attempt({ hostClosed: true }); }
  api = () => Response.json({ open: false, origin: SITE.publicOrigin });
  await attempt();
  assert.equal(uploads(), unknown.length + 1);
  text = 'text'; api = () => assert.fail('With the same notices sign-in may be open');
  await attempt();
  assert.equal(uploads(), unknown.length + 2);
});

// The two addresses of the planned move, by the zone of site.json: its preview hostname and the bare domain.
const PREVIEW = `https://preview.${SITE.zone}`, BARE = `https://${SITE.zone}`;
const at = (publicOrigin, formerOrigins, changes = {}) => ({ ...SITE, publicOrigin, formerOrigins, indexing: false, ...changes });
const MOVES = [['there', PREVIEW, BARE], ['back', BARE, PREVIEW]];

for (const [way, from, to] of MOVES) test(`the site moves between the preview hostname and the bare domain: ${way}`, async t => {
  const { root, buildId } = await release(t), { calls, run } = recorder(), site = at(to, [from]);
  let host = from, text = 'text', open = true;
  // The Worker that is active before the move answers only at the old address.
  const request = async url => {
    const { origin, pathname, searchParams } = new URL(url);
    if (origin === 'https://api.cloudflare.com') return Response.json({ result: origins.map(value => ({ hostname: new URL(value).hostname, service: SITE.worker })).filter(({ hostname }) => !searchParams.has('hostname') || hostname === searchParams.get('hostname')) });
    if (origin !== from) return new Response('', { status: origin === to && origins.includes(to) ? 301 : 403 });
    return pathname === '/api/v1/version' ? Response.json({ open, origin: host }) : pathname === '/__release/version' ? Response.json({}) : new Response(notice(pathname.slice(1), text));
  };
  let origins = [from];
  const attempt = () => deploySite(root, buildId, { site, env, run, resolver: dns(), request });
  await assert.rejects(attempt(), error => error.message.includes(from) && error.message.includes(to) && /Deploy the host/u.test(error.message));
  host = to;
  assert.equal(await addressProblem(site, request), undefined);
  text = 'other text'; await assert.rejects(attempt(), /Deploy the release on the host first/u, 'The notices are compared where the site still is');
  assert.deepEqual(calls, []);
  open = false; assert.equal((await attempt()).host, 'The host has the same address.');
  await assert.rejects(deploySite(root, buildId, { site: at(to, []), env, run, resolver: dns(), request }), error => error.message.includes(new URL(from).hostname) && /formerOrigins/u.test(error.message), 'The old address was forgotten');
  // Once both hostnames are the Worker's, the new one redirects to the old one until this deployment.
  text = 'text'; open = true; origins = [from, to]; await attempt();
  for (const { config } of calls.filter(({ args }) => args[0] === 'deploy')) {
    assert.deepEqual(config.routes.map(({ pattern }) => pattern), [to, from].map(origin => new URL(origin).hostname));
    assert.deepEqual([config.vars.PUBLIC_ORIGIN, config.vars.FORMER_HOSTS, config.vars.INDEXING], [to, new URL(from).hostname, undefined]);
  }
});

for (const [way, from, to] of MOVES) test(`a rollback does not cross a move: ${way}`, async () => {
  const site = worker(), { calls, run } = recorder(site.answer), named = at(to, [from]);
  const back = (version, options = {}) => rollbackSite(version, { site: named, env, run, request: site.request(), ...options });
  site.deploy('a', from); site.deploy('b', from); site.deploy('c', to);
  await assert.rejects(back(), error => /no earlier release/u.test(error.message) && !error.message.includes(id(2)));
  await assert.rejects(back(id(2)), error => error.message.includes(from) && error.message.includes(to) && /Nothing was changed.*new commit/u.test(error.message));
  await assert.rejects(back(id(2), { site: at(from, []) }), /the active version/u, 'A checkout from before the move');
  assert.ok(calls.every(({ args }) => args[0] !== 'rollback')); assert.equal(site.active, id(3));
  site.deploy('d', to);
  await assert.rejects(back(), { message: `Name the version to return to. Before the active one served ${commit('c')}: rollback ${id(3)}` });
  assert.equal((await back(id(3))).changed, true);
});

test('a rollback to a version that does not name its address changes nothing', async () => {
  const site = worker(), { calls, run } = recorder(site.answer);
  site.deploy(); site.deploy('a'); site.deploy('b');
  site.versions[1].annotations['workers/message'] = `Justup ${commit('a')}`;
  for (const version of [id(1), id(2)]) await assert.rejects(rollbackSite(version, { env, run, request: site.request() }), /does not say which address.*Nothing was changed/u);
  assert.ok(calls.every(({ args }) => args[0] !== 'rollback')); assert.equal(site.active, id(3));
});

test('the host and the site must name one address', async () => {
  const site = at(BARE, [PREVIEW]), answer = origin => async url => new URL(url).origin === BARE ? Response.json({ origin }) : new Response('', { status: 301 });
  assert.equal(await addressProblem(site, answer(BARE)), undefined);
  assert.match(await addressProblem(site, answer(PREVIEW)), new RegExp(`${RegExp.escape(PREVIEW)} .*${RegExp.escape(BARE)} `, 'u'));
  assert.equal(await addressProblem(site, async () => new Response('', { status: 503 })), null, 'Nobody to ask is no difference');
  for (const formerOrigins of [[BARE], [SITE.apiOrigin], ['https://foreign.example'], ['http://old']]) assert.throws(() => checkSite(at(BARE, formerOrigins)), undefined, String(formerOrigins));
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
  for (const change of [{ publicOrigin: 'https://jseek.co' }, { apiOrigin: `https://${SITE.zone}.example.test` }, { worker: 'murmur' }, { mailSender: 'accounts@colophon-group.org' }, { mailSender: 'Justup' }]) {
    assert.throws(() => checkSite({ ...SITE, ...change }), /[Nn]ot a /u);
    await assert.rejects(rollbackSite(undefined, { site: { ...SITE, ...change }, env, run }), /[Nn]ot a /u);
  }
  assert.deepEqual(calls, []);
  assert.throws(() => checkSite({ ...SITE, indexing: 'yes' }), /indexing is true or false/u);
  const { indexing: _, ...unset } = SITE; assert.equal(checkSite(unset), unset, 'Without the switch search engines stay out');
  assert.ok(checkSite({ ...SITE, publicOrigin: `https://${SITE.zone}` }), 'The site may live at the zone itself');
});

test('a rollback names its version, and a repeated one changes nothing', async () => {
  const site = worker(), { calls, run } = recorder(site.answer), back = version => rollbackSite(version, { env, run, request: site.request() });
  for (const letter of ['a', 'b', 'c', 'c']) site.deploy(letter);
  const before = site.deployments.length;
  await assert.rejects(back(), { message: `Name the version to return to. Before the active one served ${commit('b')}: rollback ${id(2)}` });
  assert.equal(site.deployments.length, before);
  assert.deepEqual(await back(id(2)), { worker: SITE.worker, version: id(2), changed: true });
  assert.deepEqual(calls.at(-1).args.slice(0, 5), ['rollback', id(2), '--name', SITE.worker, '--yes']);
  assert.deepEqual(await back(id(2)), { worker: SITE.worker, version: id(2), changed: false });
  assert.deepEqual([site.active, site.deployments.length], [id(2), before + 1]);
  site.serve(id(2), id(4));
  assert.equal((await back(id(2))).changed, true, 'Two versions shared the traffic');
  await assert.rejects(back('--name=murmur'), /version ID is a UUID/u);
});

test('a rollback to other notices fails unless sign-in is closed, and is carried out all the same', async () => {
  const closed = () => Response.json({ open: false, origin: SITE.publicOrigin });
  const attempt = async (options, version = id(1)) => {
    const site = worker(), { run } = recorder(site.answer);
    site.deploy('a'); site.deploy(); site.deploy('b');
    try { return await rollbackSite(version, { env, run, request: site.request(options), limits: { seconds: 0 } }); } finally { assert.equal(site.active, version); }
  };
  const texts = { [id(3)]: 'new text' };
  assert.equal((await attempt()).changed, true);
  assert.equal((await attempt({ texts, api: closed })).changed, true);
  for (const api of [() => Response.json({ open: true, origin: SITE.publicOrigin }), () => new Response('', { status: 503 })]) {
    await assert.rejects(attempt({ texts, api }), /Roll the host back now/u);
  }
});

test('the release named as the one before was never rolled back', () => {
  const site = worker(), before = () => previousVersion(site.versions, site.deployments, SITE.publicOrigin).id;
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
  const at = SITE.publicOrigin;
  assert.equal(previousVersion(site.versions, site.deployments.slice(2), at).id, id(2), 'The list may begin at an abandoned release');
  assert.throws(() => previousVersion(site.versions, site.deployments.slice(2, 4), at), /no earlier release/u);
  site.serve(id(1), id(4));
  assert.throws(() => previousVersion(site.versions, site.deployments, SITE.publicOrigin), /no earlier release/u, 'Two versions share the traffic');
});

test('versions without a commit are never named as the one before', () => {
  const site = worker();
  site.deploy('a'); site.deploy(); site.deploy('b');
  assert.equal(previousVersion(site.versions.toReversed(), site.deployments.toReversed(), SITE.publicOrigin).id, id(1), 'The lists come in any order');
  assert.throws(() => previousVersion([], site.deployments, SITE.publicOrigin), /no earlier release/u, 'The active version is not listed');
  site.serve(id(2));
  assert.throws(() => previousVersion(site.versions, site.deployments, SITE.publicOrigin), /no earlier release/u, 'The active version names no commit');
});

test('the smoke test runs only the deployed checks, records nothing and starts no local server', () => {
  const program = "const { default: config } = await import('./playwright.config.mjs'); console.log(JSON.stringify(config));";
  const config = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', program], { cwd: new URL('../../', import.meta.url),
    env: { PATH: process.env.PATH, JUSTUP_SMOKE_URL: SITE.publicOrigin }, encoding: 'utf8' }));
  assert.equal(config.testMatch, '**/deployed.spec.mjs');
  assert.deepEqual(config.testIgnore, []);
  assert.equal(config.webServer, undefined);
  assert.deepEqual([config.use.baseURL, config.use.trace, config.use.screenshot, config.use.video], [SITE.publicOrigin, 'off', 'off', 'off']);
});
