// The address of the site is configuration: site.json is the only file that names it, and a build for another address
// has nothing of this one. The build is the real one, from a copy of this checkout with an invented site.json.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SITE } from './site.mjs';

const CHECKOUT = fileURLToPath(new URL('../../', import.meta.url)), FILE = 'deploy/frontend/site.json';
const SECOND = { worker: 'justup-second', zone: 'second.example', publicOrigin: 'https://second.example', apiOrigin: 'https://api.second.example',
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
});
after(() => rm(temporary, { recursive: true, force: true }));

test('no file but site.json names the zone of the site', async () => {
  const found = [];
  for (const path of git(CHECKOUT, 'ls-files', '-z').split('\0').filter(Boolean)) if (names(await readFile(join(CHECKOUT, path)))) found.push(path);
  assert.deepEqual(found, [FILE]);
});

test('a build for another address is served, linked and mailed from there, and passes the smoke check', async () => {
  const load = path => import(pathToFileURL(join(copy, path)).href);
  const { prepare } = await load('scripts/frontend-prepare.mjs'), { smoke } = await load('scripts/frontend-smoke.mjs'), { SITE: second, checkSite } = await load('deploy/frontend/site.mjs');
  assert.deepEqual(checkSite(second), SECOND);
  await prepare(git(copy, 'rev-parse', 'HEAD').trim(), web, copy);
  execFileSync(process.execPath, [join(copy, 'scripts/frontend-configure.mjs'), web, second.worker, second.publicOrigin, second.apiOrigin, second.deploymentMode, 'indexed'], { stdio: 'pipe' });
  for (const entry of await readdir(web, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) assert.ok(!names(await readFile(join(entry.parentPath, entry.name))), `${entry.name} names the first address`);
  }

  const config = JSON.parse(await readFile(join(web, 'wrangler.json'), 'utf8')), asked = new Set();
  assert.deepEqual(config.routes, [{ pattern: 'second.example', custom_domain: true }]);
  const api = async target => {
    const { origin, pathname } = new URL(target); asked.add(origin);
    return Response.json(pathname.endsWith('/companies') ? { items: [], nextCursor: null } : { open: false, user: null, access: {} });
  };
  const env = { ...config.vars, API_INGRESS_SECRET: 'A'.repeat(43), ASSETS: { fetch: async ({ url }) => {
    const { pathname } = new URL(url);
    try { return new Response(await readFile(join(web, 'assets', pathname)), { headers: { 'Content-Type': TYPES[extname(pathname)] ?? 'application/octet-stream' } }); } catch { return new Response('', { status: 404 }); }
  } } };
  const { createPublicHandler } = await import(pathToFileURL(join(web, 'worker.mjs')).href), handle = createPublicHandler(api), pages = new Map();
  const visit = async url => {
    const response = await handle(new Request(url, { headers: { 'CF-Connecting-IP': '203.0.113.25' } }), env), body = Buffer.from(await response.arrayBuffer());
    assert.ok(!names(body) && !names(Buffer.from(JSON.stringify([...response.headers]))), `${url} names the first address`);
    pages.set(new URL(url).pathname, body.toString());
    return new Response(body, response);
  };
  const { result, open, indexing } = await smoke(second.publicOrigin, web, visit, 'closed');
  assert.deepEqual([result, open, indexing, ...asked], ['passed', false, true, second.apiOrigin]);
  assert.match(pages.get('/'), /<link rel="canonical" href="https:\/\/second\.example\/">/);
  assert.match(pages.get('/'), /hreflang="de" href="https:\/\/second\.example\/de\/"/);
  for (const [path, page] of pages) if (/^\/privacy.*\.html$/.test(path)) assert.ok(page.includes(SECOND.mailSender), path);

  const { createResendClient } = await load('server/account-provider-clients.mjs');
  let mail;
  await createResendClient({ apiKey: 'synthetic-key', fetchImpl: async (_url, { body }) => { mail = JSON.parse(body); return Response.json({ id: 'mail-1' }); } })
    .sendCode({ email: 'reader@example.test', code: '12345678', purpose: 'sign_in', mailId: '00000000-0000-4000-8000-000000000001', locale: 'en' });
  assert.equal(mail.from, `Justup <${SECOND.mailSender}>`);
});
