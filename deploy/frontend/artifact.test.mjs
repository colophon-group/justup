// Exact-source builds and smoke boundaries use a dependency-free Git fixture, never provider access.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { prepare, verifyArtifact, digest } from '../../scripts/frontend-prepare.mjs';
import { smoke } from '../../scripts/frontend-smoke.mjs';
import { createHandler, fixedFileHeaders, headersFile } from './worker.mjs';
const root = new URL('../../', import.meta.url);
let gone = 'private, no-store';
const entryScript = '<script type="module" src="/assets/app.fixture.js"></script>';
const entryStyles = '<link rel="stylesheet" href="/assets/app.fixture.css">';
const committedIndex = `<!doctype html><html lang="en"><head>${entryScript}${entryStyles}</head><body><h1>Committed</h1></body></html>`;

test('explicit API-off preview retains bytes, refuses production and verifies unavailable APIs without a health claim', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'justup-api-off-'));
  try {
    const { repository, sha } = await fixture(temporary);
    const artifact = join(temporary, 'artifact'), release = await prepare(sha, artifact, repository);
    const configure = (...args) => execFileSync(process.execPath, [new URL('scripts/frontend-configure.mjs', root).pathname, ...args], { stdio: 'pipe' });
    configure(artifact, 'justup-preview-test', 'https://justup-preview-test.account.workers.dev', 'disabled', 'preview');
    const config = JSON.parse(await readFile(join(artifact, 'wrangler.json'), 'utf8'));
    assert.equal(config.workers_dev, true); assert.equal(config.routes, undefined);
    assert.equal(config.vars.API_DISABLED, 'true'); assert.equal(config.vars.API_ORIGIN, undefined);
    assert.equal(config.vars.API_INGRESS_SECRET, undefined);
    assert.equal(config.vars.RUNTIME_CONFIG_SHA256, digest(JSON.stringify({ publicOrigin: config.vars.PUBLIC_ORIGIN, apiOrigin: null, apiPrefix: '/api/v1', deploymentMode: 'preview', indexing: false, formerHosts: [] })));
    assert.deepEqual(await verifyArtifact(artifact), release);
    assert.throws(() => configure(artifact, 'justup-preview-test', 'https://preview.justup.test', 'disabled', 'production'), error => /Disabled API.*only/.test(error.stderr.toString()));
    assert.throws(() => configure(artifact, 'justup-preview-test', config.vars.PUBLIC_ORIGIN, 'disabled', 'preview', '--indexed'), error => /never indexed/.test(error.stderr.toString()));
    assert.throws(() => configure(artifact, 'wrong-preview-name', config.vars.PUBLIC_ORIGIN, 'disabled'), error => /matching preview Worker name/.test(error.stderr.toString()));
    const handle = createHandler(() => { throw new Error('Disabled API must never call an upstream'); });
    const headers = { 'X-Robots-Tag': 'noindex', 'Cache-Control': 'no-store' };
    const remote = async url => {
      const path = new URL(url).pathname;
      if (path.startsWith('/api/') || path === '/__release/version' || path === '/robots.txt') return handle(new Request(url), config.vars);
      if (path === '/assets/not-in-this-release.js') return new Response(null, { status: 404, headers: { ...headers, 'Cache-Control': gone } });
      if (path === '/') return new Response(`<!doctype html><html lang="en"><head><meta name="justup-public-document" content="v1"><meta name="justup-source" content="${release.sourceSha}"><meta name="justup-runtime-config" content="${config.vars.RUNTIME_CONFIG_SHA256}"><link rel="canonical" href="${config.vars.PUBLIC_ORIGIN}/">${entryScript}${entryStyles}</head><body><div id="root">Beat the endless scroll.</div><template id="public-bootstrap" data-public="{}"></template></body></html>`, { headers });
      return new Response(await readFile(join(artifact, 'assets', path.slice(1))), { headers: { ...headers, ...fixedFileHeaders(path) } });
    };
    const report = await smoke(config.vars.PUBLIC_ORIGIN, artifact, remote);
    assert.equal(report.result, 'passed'); assert.equal(report.apiState, 'disabled'); assert.equal(report.completeReleaseGate, false);
    const replacingHeadTag = (tag, replacement) => async url => {
      if (new URL(url).pathname !== '/') return remote(url);
      const document = await (await remote(url)).text();
      return new Response(document.replace(tag, replacement), { headers });
    };
    for (const replacement of ['', `<!--${entryScript}-->`, '<script src="/assets/app.fixture.js"></script>', '<link rel="preload" href="/assets/app.fixture.js">']) {
      await assert.rejects(smoke(config.vars.PUBLIC_ORIGIN, artifact, replacingHeadTag(entryScript, replacement)), /Public document does not use retained entry asset: assets\/app\.fixture\.js/);
    }
    await assert.rejects(smoke(config.vars.PUBLIC_ORIGIN, artifact, replacingHeadTag(entryScript, `<template>${entryScript}</template>`)), /Unexpected markup in generated document head/);
    await assert.rejects(smoke(config.vars.PUBLIC_ORIGIN, artifact, replacingHeadTag(entryStyles, '<link rel="alternate" href="/assets/app.fixture.css">')), /Public document does not use retained entry asset: assets\/app\.fixture\.css/);
    await assert.rejects(smoke(config.vars.PUBLIC_ORIGIN, artifact, url =>
      new URL(url).pathname === '/assets/lazy.fixture.js' ? new Response('changed lazy bytes', { headers }) : remote(url),
    ), /Wrong asset bytes: assets\/lazy\.fixture\.js/);
    await assert.rejects(smoke(config.vars.PUBLIC_ORIGIN, artifact, url => new URL(url).pathname === '/api/v1/health' ? new Response('{}', { headers }) : remote(url)), /Expected 503/);
    const accidental = { ...config, vars: { ...config.vars } }; delete accidental.vars.API_DISABLED;
    await writeFile(join(artifact, 'wrangler.json'), JSON.stringify(accidental));
    await assert.rejects(smoke(config.vars.PUBLIC_ORIGIN, artifact, () => { throw new Error('Must fail before fetch'); }), /Invalid URL/);
  } finally { await rm(temporary, { recursive: true, force: true }); }
});

async function fixture(temporary) {
  const repository = join(temporary, 'repo'); await mkdir(repository);
  const git = (...args) => execFileSync('git', args, { cwd: repository, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  git('init', '-q'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.test');
  await mkdir(join(repository, 'web/public'), { recursive: true }); await mkdir(join(repository, 'deploy/frontend'), { recursive: true });
  await mkdir(join(repository, 'server')); await mkdir(join(repository, 'shared'));
  await writeFile(join(repository, 'shared/example.mjs'), 'export const shared = true;');
  await writeFile(join(repository, 'shared/example.d.mts'), 'export const shared: boolean;');
  await writeFile(join(repository, 'server/unrelated.mjs'), 'throw new Error("Unrelated server file");');
  await writeFile(join(repository, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0', private: true, scripts: { build: 'node web/build-fixture.mjs' } }));
  await writeFile(join(repository, 'package-lock.json'), JSON.stringify({ name: 'fixture', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': { name: 'fixture', version: '1.0.0' } } }));
  await writeFile(join(repository, 'web/index.html'), committedIndex);
  for (const name of ['privacy.html', 'usage.html']) await writeFile(join(repository, 'web/public', name), '<h1>Policy</h1>');
  await writeFile(join(repository, 'web/build-fixture.mjs'), `
    import {mkdirSync,copyFileSync,readFileSync,writeFileSync,existsSync} from 'node:fs';
    import {shared} from '../shared/example.mjs';
    if (!existsSync('shared/example.d.mts') || !existsSync('deploy/frontend/person-check.mjs') || existsSync('server/unrelated.mjs')) throw new Error('Wrong staged build inputs');
    mkdirSync('web/dist/assets',{recursive:true});
    mkdirSync('web/worker-dist',{recursive:true});
    const personCheck = readFileSync('deploy/frontend/person-check.mjs','utf8').replace(/^export /gm,'');
    const worker = readFileSync('deploy/frontend/worker.mjs','utf8').replace(/^import .* from '\\.\\/person-check\\.mjs';\\n/m, personCheck + '\\n');
    writeFileSync('web/worker-dist/worker.mjs', worker);
    copyFileSync('web/index.html','web/dist/index.html');
    for(const name of ['privacy.html','usage.html']) copyFileSync('web/public/'+name,'web/dist/'+name);
    writeFileSync('web/dist/assets/app.fixture.js',JSON.stringify({privateBuildValue:process.env.VITE_PRIVATE_CANARY??null, shared}));
    writeFileSync('web/dist/assets/app.fixture.css','body { color: black; }');
    writeFileSync('web/dist/assets/lazy.fixture.js','export const deferred = true;');
  `);
  await writeFile(join(repository, 'deploy/frontend/worker.mjs'), await readFile(new URL('deploy/frontend/worker.mjs', root)));
  await writeFile(join(repository, 'deploy/frontend/person-check.mjs'), await readFile(new URL('deploy/frontend/person-check.mjs', root)));
  git('add', '.'); git('commit', '-qm', 'Fixture');
  return { repository, git, sha: git('rev-parse', 'HEAD') };
}

test('a failing build reports what the build printed', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'justup-frontend-failure-'));
  try {
    const { repository, git } = await fixture(temporary);
    await writeFile(join(repository, 'web/build-fixture.mjs'), "console.log('Printed before failing'); throw new Error('Missing build input');");
    git('commit', '-qam', 'Break the build');
    await assert.rejects(prepare(git('rev-parse', 'HEAD'), join(temporary, 'artifact'), repository),
      ({ message }) => /^npm run build failed \(exit code \d+\)/.test(message) && message.includes('Printed before failing') && message.includes('Missing build input'));
  } finally { await rm(temporary, { recursive: true, force: true }); }
});

test('artifact builds committed source, ignores dirty input and filters operator environment before retaining exact bytes', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'justup-frontend-'));
  const previousCanary = process.env.VITE_PRIVATE_CANARY;
  try {
    const { repository, git, sha } = await fixture(temporary);
    await writeFile(join(repository, 'web/index.html'), '<h1>Dirty</h1>');
    await writeFile(join(repository, 'web/.env'), 'never-publish');
    process.env.VITE_PRIVATE_CANARY = 'operator-environment-must-not-build-into-assets';
    const first = join(temporary, 'first'), second = join(temporary, 'second');
    const release = await prepare(sha, first, repository);
    assert.deepEqual(await prepare(sha, second, repository), release);
    assert.equal(await readFile(join(first, 'assets/index.html'), 'utf8'), committedIndex);
    assert.deepEqual(JSON.parse(await readFile(join(first, 'assets/assets/app.fixture.js'), 'utf8')), { privateBuildValue: null, shared: true });
    assert.equal(release.assets.length, 6);
    await assert.rejects(prepare(sha, first, repository), /must not exist/);
    await assert.rejects(prepare('HEAD', join(temporary, 'bad'), repository), /exact/);
    await assert.rejects(prepare(sha, join(repository, 'artifact'), repository), /outside the source/);
    await assert.rejects(prepare(sha, join(repository, '..artifact'), repository), /outside the source/);
    const sourceAlias = join(temporary, 'source-link'); await symlink(repository, sourceAlias);
    await assert.rejects(prepare(sha, join(sourceAlias, 'artifact'), repository), /outside the source/);
    execFileSync(process.execPath, [new URL('scripts/frontend-configure.mjs', root).pathname, first, 'justup-preview-test', 'https://preview.justup.test', 'https://api.justup.test'], { env: { ...process.env, API_INGRESS_SECRET: 'SYNTHETIC_RUNTIME_SECRET_MUST_NOT_BE_PUBLIC' } });
    const config = JSON.parse(await readFile(join(first, 'wrangler.json'), 'utf8'));
    assert.deepEqual(config.assets.run_worker_first, ['/', ...release.assets.map(({ path }) => `/${path}`).filter(path => !path.startsWith('/assets/') && !path.startsWith('/fonts/'))]); assert.ok(config.assets.run_worker_first.includes('/index.html')); assert.equal(await readFile(join(first, 'assets/_headers'), 'utf8'), headersFile()); assert.equal(config.compatibility_date, '2026-10-30');
    assert.equal(config.no_bundle, true); assert.equal(config.find_additional_modules, false);
    assert.equal(config.workers_dev, false); assert.equal(config.preview_urls, false);
    assert.equal(config.vars.DEPLOYMENT_MODE, 'preview');
    assert.equal(config.vars.API_INGRESS_SECRET, undefined);
    assert.doesNotMatch(JSON.stringify(config), /SYNTHETIC_RUNTIME_SECRET_MUST_NOT_BE_PUBLIC/);
    const version = { ...JSON.parse(config.vars.RELEASE_JSON), runtimeConfigSha256: config.vars.RUNTIME_CONFIG_SHA256, deploymentMode: config.vars.DEPLOYMENT_MODE };
    let open = false;
    const fetchFixture = async url => {
      const path = new URL(url).pathname;
      const headers = { 'X-Robots-Tag': 'noindex', 'Cache-Control': 'no-store', 'Content-Type': 'application/json' };
      if (path === '/__release/version') return new Response(JSON.stringify(version), { headers });
      if (path === '/api/v1/version') return new Response(JSON.stringify({ open, origin: new URL(url).origin }), { headers });
      if (path.startsWith('/api/v1/')) return new Response(JSON.stringify({ user: null, access: { kind: 'guest' } }), { headers });
      if (path === '/robots.txt') return new Response('User-agent: *\nDisallow: /api/\nDisallow: /__release/\n');
      if (path === '/companies') return new Response('catalogue', { headers });
      if (path === '/assets/not-in-this-release.js') return new Response(null, { status: 404, headers: { ...headers, 'Cache-Control': gone } });
      if (path === '/') return new Response(`<!doctype html><html lang="en"><head><meta name="justup-public-document" content="v1"><meta name="justup-source" content="${release.sourceSha}"><meta name="justup-runtime-config" content="${config.vars.RUNTIME_CONFIG_SHA256}"><link rel="canonical" href="${config.vars.PUBLIC_ORIGIN}/">${entryScript}${entryStyles}</head><body><div id="root">Beat the endless scroll.</div><template id="public-bootstrap" data-public="{}"></template></body></html>`, { headers });
      return new Response(await readFile(join(first, 'assets', path.slice(1))), { headers: { ...headers, ...fixedFileHeaders(path) } });
    };
    // Open or closed, and indexed or not, are two questions.
    for (open of [false, true]) {
      const state = open ? 'open' : 'closed', passed = await smoke('https://preview.justup.test', first, fetchFixture, state);
      assert.deepEqual([passed.result, passed.open, passed.indexing], ['passed', open, false]);
      await assert.rejects(smoke('https://preview.justup.test', first, fetchFixture, open ? 'closed' : 'open'), /Search and sign-in/);
    }
    await assert.rejects(smoke('https://preview.justup.test', first, async url => { const answer = await fetchFixture(url); return new URL(url).pathname === '/companies' ? new Response('catalogue') : answer; }), /Missing noindex: \/companies/);
    await assert.rejects(smoke('https://preview.justup.test', first, async url => { const answer = await fetchFixture(url); if (new URL(url).pathname.startsWith('/assets/')) answer.headers.set('Cache-Control', 'public, max-age=0'); return answer; }), /Wrong Cache-Control: assets\/app\.fixture\./);
    gone = 'public, max-age=31536000, immutable';
    await assert.rejects(smoke('https://preview.justup.test', first, fetchFixture), /missing file may be kept/);
    gone = 'private, no-store';
    await verifyArtifact(first);
    await writeFile(join(second, 'assets/_headers'), `${headersFile()}/*\n  X-Robots-Tag: all\n`);
    await assert.rejects(verifyArtifact(second), /Refusing public asset: _headers/);
    const production = join(temporary, 'production');
    assert.deepEqual(await prepare(sha, production, repository), release);
    execFileSync(process.execPath, [new URL('scripts/frontend-configure.mjs', root).pathname, production, 'justup-product-test', 'https://justup.test', 'https://api.justup.test', 'production', '--indexed']);
    const productionConfig = JSON.parse(await readFile(join(production, 'wrangler.json'), 'utf8'));
    assert.equal(productionConfig.vars.DEPLOYMENT_MODE, 'production');
    assert.notEqual(productionConfig.vars.RUNTIME_CONFIG_SHA256, config.vars.RUNTIME_CONFIG_SHA256);
    assert.equal(productionConfig.vars.RUNTIME_CONFIG_SHA256, digest(JSON.stringify({ publicOrigin: 'https://justup.test', apiOrigin: 'https://api.justup.test', apiPrefix: '/api/v1', deploymentMode: 'production', indexing: true, formerHosts: [] })));
    assert.throws(() => execFileSync(process.execPath, [new URL('scripts/frontend-configure.mjs', root).pathname, production, 'justup-product-test', 'https://justup.test', 'https://api.justup.test', 'prod'], { stdio: 'pipe' }), /Command failed/);
    const productionFetch = async url => {
      const path = new URL(url).pathname;
      if (path === '/__release/version') return new Response(JSON.stringify({ ...JSON.parse(productionConfig.vars.RELEASE_JSON), runtimeConfigSha256: productionConfig.vars.RUNTIME_CONFIG_SHA256, deploymentMode: 'production' }), { headers: { 'X-Robots-Tag': 'noindex' } });
      const result = await fetchFixture(url), page = ['/', '/companies', '/privacy.html', '/usage.html'].includes(path);
      if (path === '/') return new Response((await result.text()).replaceAll(config.vars.RUNTIME_CONFIG_SHA256, productionConfig.vars.RUNTIME_CONFIG_SHA256).replaceAll(config.vars.PUBLIC_ORIGIN, productionConfig.vars.PUBLIC_ORIGIN));
      return page ? new Response(result.body) : result;
    };
    for (open of [false, true]) {
      const passed = await smoke('https://justup.test', production, productionFetch, open ? 'open' : 'closed');
      assert.deepEqual([passed.deploymentMode, passed.open, passed.indexing], ['production', open, true]);
    }
    await assert.rejects(smoke('https://justup.test', production, async url => new URL(url).pathname === '/companies' ? fetchFixture(url) : productionFetch(url)), /noindex on an indexed site: \/companies/);
    const noMode = { ...config, vars: { ...config.vars } }; delete noMode.vars.DEPLOYMENT_MODE;
    await writeFile(join(first, 'wrangler.json'), JSON.stringify(noMode));
    await assert.rejects(smoke('https://preview.justup.test', first, async () => { throw new Error('Must not fetch'); }), /Invalid deployment mode/);
    const changedConfig = { ...config, vars: { ...config.vars, DEPLOYMENT_MODE: 'production' } };
    await writeFile(join(first, 'wrangler.json'), JSON.stringify(changedConfig));
    await assert.rejects(smoke('https://preview.justup.test', first, async () => { throw new Error('Must not fetch'); }), /Runtime configuration identity differs/);
    await writeFile(join(first, 'wrangler.json'), JSON.stringify(config));
    await assert.rejects(smoke('https://preview.justup.test', first, async url => new URL(url).pathname === '/__release/version' ? new Response(JSON.stringify({ ...version, deploymentMode: 'production' }), { headers: { 'X-Robots-Tag': 'noindex' } }) : fetchFixture(url)), /Wrong deployed environment/);
    await writeFile(join(first, 'assets/index.html'), 'drift');
    await assert.rejects(verifyArtifact(first), /bytes differ/);
    await assert.rejects(smoke('https://preview.justup.test', first, fetchFixture), /Wrong asset bytes: index.html/);
    git('add', 'web/.env'); git('commit', '-qm', 'Unsafe fixture');
    await assert.rejects(prepare(git('rev-parse', 'HEAD'), join(temporary, 'unsafe'), repository), /Refusing build input/);
  } finally {
    if (previousCanary === undefined) delete process.env.VITE_PRIVATE_CANARY; else process.env.VITE_PRIVATE_CANARY = previousCanary;
    await rm(temporary, { recursive: true, force: true });
  }
});

test('legacy runtime and symlink build inputs cannot be packaged', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'justup-frontend-rejection-'));
  try {
    const { repository, git } = await fixture(temporary);
    await symlink('index.html', join(repository, 'web/link.html'));
    git('add', '.'); git('commit', '-qm', 'Symlink fixture');
    await assert.rejects(prepare(git('rev-parse', 'HEAD'), join(temporary, 'symlink'), repository), /regular committed/);
    git('rm', 'web/link.html'); await mkdir(join(repository, 'prototype')); await writeFile(join(repository, 'prototype/index.html'), 'legacy');
    git('add', '.'); git('commit', '-qm', 'Legacy fixture');
    await assert.rejects(prepare(git('rev-parse', 'HEAD'), join(temporary, 'legacy'), repository), /Legacy runtime remains/);
  } finally { await rm(temporary, { recursive: true, force: true }); }
});


test('build output and retained asset roots cannot be symlink directories', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'justup-frontend-root-link-'));
  try {
    const { repository, git, sha } = await fixture(temporary);
    const output = join(temporary, 'retained');
    const release = await prepare(sha, output, repository);
    const linked = join(temporary, 'linked'); await mkdir(linked);
    await symlink(join(output, 'assets'), join(linked, 'assets'));
    await writeFile(join(linked, 'release.json'), JSON.stringify(release));
    await writeFile(join(linked, 'worker.mjs'), await readFile(join(output, 'worker.mjs')));
    await assert.rejects(verifyArtifact(linked), /root must be a regular directory/);
    await writeFile(join(repository, 'web/build-fixture.mjs'), "import { symlinkSync } from 'node:fs'; symlinkSync('public', 'web/dist', 'dir');");
    git('add', '.'); git('commit', '-qm', 'Build output link fixture');
    await assert.rejects(prepare(git('rev-parse', 'HEAD'), join(temporary, 'bad-build'), repository), /root must be a regular directory/);
  } finally { await rm(temporary, { recursive: true, force: true }); }
});
