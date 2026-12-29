// The address of the site is configuration: site.json is the only file that names it, and a build for another address
// has nothing of this one. The build is the real one, from a copy of this checkout with an invented site.json.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SITE } from './site.mjs';

const CHECKOUT = fileURLToPath(new URL('../../', import.meta.url)), FILE = 'deploy/frontend/site.json';
const SECOND = { worker: 'justup-second', zone: 'second.example', publicOrigin: 'https://second.example', formerOrigins: ['https://old.second.example'], apiOrigin: 'https://api.second.example',
  mailSender: 'codes@mail.second.example', deploymentMode: 'production', indexing: true };
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd, maxBuffer: 64 * 1024 * 1024 }).toString();
const names = bytes => bytes.toString('latin1').toLowerCase().includes(SITE.zone);
let temporary, copy, web;

before(async () => {
  temporary = await realpath(await mkdtemp(join(tmpdir(), 'justup-address-'))); copy = join(temporary, 'checkout'); web = join(temporary, 'web');
  for (const path of git(CHECKOUT, 'ls-files', '-z').split('\0').filter(Boolean)) {
    await mkdir(dirname(join(copy, path)), { recursive: true });
    await copyFile(join(CHECKOUT, path), join(copy, path));
  }
  await writeFile(join(copy, FILE), JSON.stringify(SECOND));
  git(copy, 'init', '-q'); git(copy, 'add', '-A', '-f'); git(copy, 'commit', '-q', '-m', 'Another address');
  const { prepare } = await import(pathToFileURL(join(copy, 'scripts/frontend-prepare.mjs')).href);
  const installed = join(CHECKOUT, 'node_modules');
  await prepare(git(copy, 'rev-parse', 'HEAD').trim(), web, copy, existsSync(installed) ? { installed } : {});
});
after(() => rm(temporary, { recursive: true, force: true }));

test('no file but site.json names the zone of the site', async () => {
  const found = [];
  for (const path of git(CHECKOUT, 'ls-files', '-z').split('\0').filter(Boolean)) if (names(await readFile(join(CHECKOUT, path)))) found.push(path);
  assert.deepEqual(found, [FILE]);
});

// Serves the built files as the Worker of `site` does, with an API that has the same address.
async function serve(site) {
  const root = await mkdtemp(join(temporary, 'site-')); await cp(web, root, { recursive: true });
  execFileSync(process.execPath, [join(copy, 'scripts/frontend-configure.mjs'), root, site.worker, site.publicOrigin, site.apiOrigin, site.deploymentMode,
    ...(site.indexing ? ['--indexed'] : []), ...site.formerOrigins.flatMap(origin => ['--former', origin])], { stdio: 'pipe' });
  const config = JSON.parse(await readFile(join(root, 'wrangler.json'), 'utf8')), asked = new Set(), pages = new Map();
  const api = async target => {
    const { origin, pathname } = new URL(target); asked.add(origin);
    return Response.json(pathname.endsWith('/companies') ? { items: [], nextCursor: null, total: 0, monitoring: 0 } : { open: false, origin: site.publicOrigin, user: null, access: {} });
  };
  const { fixedFileHeaders } = await import(pathToFileURL(join(copy, 'deploy/frontend/worker.mjs')).href);
  const env = { ...config.vars, API_INGRESS_SECRET: 'A'.repeat(43), ASSETS: { fetch: async ({ url }) => {
    const { pathname } = new URL(url);
    try { return new Response(await readFile(join(root, 'assets', pathname)), { headers: { 'Content-Type': TYPES[extname(pathname)] ?? 'application/octet-stream' } }); } catch { return new Response('', { status: 404 }); }
  } } };
  const { createPublicHandler } = await import(pathToFileURL(join(web, 'worker.mjs')).href), handle = createPublicHandler(api);
  const visit = async url => {
    const request = new Request(url, { headers: { 'CF-Connecting-IP': '203.0.113.25' } }), fixed = fixedFileHeaders(new URL(url).pathname), file = fixed && await env.ASSETS.fetch(request);
    // Cloudflare serves a fixed file that exists by itself.
    const response = file?.ok ? new Response(file.body, { headers: { ...Object.fromEntries(file.headers), ...fixed } }) : await handle(request, env), body = Buffer.from(await response.arrayBuffer());
    pages.set(url, { body, headers: Buffer.from(JSON.stringify([...response.headers])) });
    return new Response(body, response);
  };
  const { smoke } = await import(pathToFileURL(join(copy, 'scripts/frontend-smoke.mjs')).href);
  return { config, pages, asked, visit, check: () => smoke(site.publicOrigin, root, visit, 'closed') };
}

test('a build for another address is served, linked and mailed from there, and passes the smoke check', async () => {
  const load = path => import(pathToFileURL(join(copy, path)).href), { SITE: second, checkSite } = await load('deploy/frontend/site.mjs');
  assert.deepEqual(checkSite(second), SECOND);
  for (const entry of await readdir(web, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) assert.ok(!names(await readFile(join(entry.parentPath, entry.name))), `${entry.name} names the first address`);
  }
  const { config, pages, asked, check } = await serve(second);
  assert.deepEqual(config.routes, ['second.example', 'old.second.example'].map(pattern => ({ pattern, custom_domain: true })));
  const { result, open, indexing } = await check();
  assert.deepEqual([result, open, indexing, ...asked], ['passed', false, true, second.apiOrigin]);
  assert.ok(!names(Buffer.from(JSON.stringify(config))));
  for (const [url, { body, headers }] of pages) {
    assert.ok(!names(body) && !names(headers), `${url} names the first address`);
    if (/\/privacy.*\.html$/.test(url)) assert.ok(body.includes(SECOND.mailSender), url);
  }
  const page = pages.get('https://second.example/').body.toString();
  assert.match(page, /<link rel="canonical" href="https:\/\/second\.example\/">/);
  assert.match(page, /hreflang="de" href="https:\/\/second\.example\/de\/"/);

  const { createResendClient } = await load('server/account-provider-clients.mjs');
  let mail;
  await createResendClient({ apiKey: 'synthetic-key', fetchImpl: async (_url, { body }) => { mail = JSON.parse(body); return Response.json({ id: 'mail-1' }); } })
    .sendCode({ email: 'reader@example.test', code: '12345678', purpose: 'sign_in', mailId: '00000000-0000-4000-8000-000000000001', locale: 'en' });
  assert.equal(mail.from, `Justup <${SECOND.mailSender}>`);
});

// One release fits every address with the same mail sender, so a move and the way back need no other build.
const PREVIEW = `https://preview.${SITE.zone}`, BARE = `https://${SITE.zone}`;
for (const [way, publicOrigin, former] of [['to the bare domain', BARE, PREVIEW], ['back to the preview hostname', PREVIEW, BARE]]) {
  test(`the site moves ${way}, and search engines are let in separately`, async () => {
    for (const indexing of [false, true]) {
      const { visit, check } = await serve({ ...SITE, publicOrigin, formerOrigins: [former], indexing }), passed = await check();
      assert.deepEqual([passed.result, passed.indexing, passed.formerHosts], ['passed', indexing, [new URL(former).hostname]]);
      const page = await visit(`${publicOrigin}/`), html = await page.text();
      assert.ok(html.includes(`<link rel="canonical" href="${publicOrigin}/">`) && !html.includes(`${former}/`));
      assert.deepEqual([/noindex/.test(page.headers.get('X-Robots-Tag')), /<meta name="robots"[^>]*noindex/.test(html)], [!indexing, !indexing]);
      const moved = await visit(`${former}/companies?q=a%20b`);
      assert.deepEqual([moved.status, moved.headers.get('Location')], [301, `${publicOrigin}/companies?q=a%20b`]);
      assert.equal((await visit(`${former}/api/v1/session`)).status, 403);
    }
  });
}
