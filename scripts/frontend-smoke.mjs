// Read-only deployed checks. Read when attaching exact-byte frontend evidence to a release report.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { digest } from './frontend-prepare.mjs';
import { fixedFileHeaders, httpsOrigin } from '../deploy/frontend/worker.mjs';

function headAssets(document) {
  // Vite and the public renderer emit a head with only these top-level elements.
  const start = /^\s*<!doctype html>\s*<html lang="[a-zA-Z-]+">\s*<head>/i.exec(document);
  assert.ok(start, 'Missing generated document head');
  const token = /\s+|<!--(?:[^-]|-(?!-))*-->|<\/head>|<title>[^<]*<\/title>|<(meta|link|script)((?:\s+[a-z][\w:-]*(?:="[^"]*")?)*)\s*\/?>/gy;
  token.lastIndex = start[0].length;
  const assets = new Map();
  for (let match; (match = token.exec(document));) {
    if (match[0] === '</head>') return assets;
    const [, element, attributes] = match;
    if (element !== 'script' && element !== 'link') continue;
    if (element === 'script') {
      assert.ok(document.startsWith('</script>', token.lastIndex), 'Unexpected generated head script');
      token.lastIndex += '</script>'.length;
    }
    const values = new Map(Array.from(attributes.matchAll(/\s+([a-z][\w:-]*)(?:="([^"]*)")?/g), ([, name, value]) => [name, value]));
    const path = /^\/(assets\/[A-Za-z0-9_./-]+\.(?:js|css))$/.exec(values.get(element === 'script' ? 'src' : 'href'))?.[1];
    if (path) assets.set(match[0], { path, module: element === 'script' && values.get('type') === 'module' });
  }
  assert.fail('Unexpected markup in generated document head');
}

// Reads one site within 60 seconds in total, 10 per answer. An answer with another status, a redirect included, is
// refused, and so is a body above the limit; reading stops there.
export function siteReader(origin, fetchRemote = globalThis.fetch, { seconds = 60, answerSeconds = 10 } = {}) {
  const base = httpsOrigin(origin), deadline = Date.now() + seconds * 1000;
  return async (path, { status = 200, limit = 25 * 1024 * 1024 } = {}) => {
    assert.ok(Date.now() < deadline, 'Smoke deadline exceeded');
    const result = await fetchRemote(`${base}${path}`, { redirect: 'manual', signal: AbortSignal.timeout(Math.min(answerSeconds * 1000, deadline - Date.now())), cache: 'no-store' });
    if (result.status !== status) await result.body?.cancel();
    assert.equal(result.status, status, `Expected ${status}: ${path}`);
    const parts = []; let size = 0;
    for await (const part of result.body ?? []) {
      size += part.length;
      assert.ok(size <= limit, `Answer above ${limit} bytes: ${path}`);
      parts.push(part);
    }
    return new Response(Buffer.concat(parts), { status, headers: result.headers });
  };
}

// `expected` is 'open' or 'closed': whether search and sign-in must be open. It says nothing about search engines: whether
// they may index the site comes from the configuration.
export async function smoke(origin, artifact, fetchRemote = globalThis.fetch, expected) {
  origin = httpsOrigin(origin);
  const release = JSON.parse(await readFile(join(artifact, 'release.json'), 'utf8'));
  const config = JSON.parse(await readFile(join(artifact, 'wrangler.json'), 'utf8'));
  assert.equal(config.vars.PUBLIC_ORIGIN, origin, 'Configured origin differs from smoke target');
  const deploymentMode = config.vars.DEPLOYMENT_MODE;
  assert.ok(['preview', 'production'].includes(deploymentMode), 'Invalid deployment mode');
  assert.ok(config.vars.API_DISABLED === undefined || config.vars.API_DISABLED === 'true', 'Invalid API-disabled setting');
  const apiDisabled = config.vars.API_DISABLED === 'true';
  assert.ok([undefined, 'allowed'].includes(config.vars.INDEXING), 'Invalid indexing setting');
  const indexing = config.vars.INDEXING === 'allowed', formerHosts = config.vars.FORMER_HOSTS?.split(' ') ?? [];
  if (apiDisabled) {
    assert.equal(deploymentMode, 'preview', 'Disabled API requires preview mode');
    assert.equal(config.vars.API_ORIGIN, undefined, 'Disabled API cannot configure an upstream');
  }
  assert.equal(config.vars.RUNTIME_CONFIG_SHA256, digest(JSON.stringify({ publicOrigin: origin, apiOrigin: apiDisabled ? null : httpsOrigin(config.vars.API_ORIGIN), apiPrefix: '/api/v1', deploymentMode, indexing, formerHosts })), 'Runtime configuration identity differs from its settings');
  const read = siteReader(origin, fetchRemote);
  const get = async (path, status = 200) => {
    const result = await read(path, { status });
    const robots = result.headers.get('X-Robots-Tag') || '';
    if (path === '/robots.txt') return result;
    if (indexing && /^\/(?:companies|(?:privacy|usage)(?:\.[a-z]{2})?\.html)?$/.test(path)) assert.doesNotMatch(robots, /noindex/, `noindex on an indexed site: ${path}`);
    else assert.match(robots, /noindex/, `Missing noindex: ${path}`);
    return result;
  };
  const version = await (await get('/__release/version')).json();
  for (const key of ['sourceSha', 'treeSha', 'assetsSha256', 'workerSha256', 'artifactSha256']) assert.equal(version[key], release[key], `Wrong deployed ${key}`);
  assert.equal(version.runtimeConfigSha256, config.vars.RUNTIME_CONFIG_SHA256, 'Wrong runtime configuration');
  assert.equal(version.deploymentMode, deploymentMode, 'Wrong deployed environment');
  assert.ok(Array.isArray(release.assets) && release.assets.length <= 200, 'Asset count exceeds bounded smoke allowance');
  const index = release.assets.find(asset => asset.path === 'index.html');
  assert.ok(index, 'Missing root index identity');
  const retainedIndex = await readFile(join(artifact, 'assets', 'index.html'));
  assert.equal(digest(retainedIndex), index.sha256, 'Wrong asset bytes: index.html');
  const entryAssets = headAssets(retainedIndex.toString('utf8'));
  assert.ok([...entryAssets.values()].some(({ path, module }) => module && path.endsWith('.js')), 'Missing retained module entry script');
  const document = await (await get('/')).text();
  assert.match(document, /<meta name="justup-public-document" content="v1">/, 'Missing shared public rendering proof');
  assert.ok(document.includes(`<meta name="justup-source" content="${release.sourceSha}">`), 'Rendered document has wrong source identity');
  assert.ok(document.includes(`<meta name="justup-runtime-config" content="${config.vars.RUNTIME_CONFIG_SHA256}">`), 'Rendered document has wrong runtime identity');
  assert.ok(document.includes(`<link rel="canonical" href="${origin}/">`), 'Wrong public canonical');
  assert.match(document, /<div id="root">[\s\S]*Beat the/, 'Landing document has no readable public content');
  assert.match(document, /<template id="public-bootstrap" data-public=/, 'Missing inert public hydration data');
  assert.doesNotMatch(document, /(?:csrfToken|proposalId|passwordHash|sessionToken|modelEvidence)/, 'Private state in public document');
  const servedReferences = headAssets(document);
  const retainedPaths = new Set(release.assets.map(asset => asset.path));
  // Lazy modules need to be available and byte-verified when requested.
  for (const [tag, { path }] of entryAssets) assert.ok(servedReferences.has(tag), `Public document does not use retained entry asset: ${path}`);
  for (const { path } of servedReferences.values()) assert.ok(retainedPaths.has(path), `Public document references an unretained asset: ${path}`);
  for (const asset of release.assets) {
    assert.ok(!asset.path.startsWith('/') && !asset.path.split('/').some(part => part === '..'), 'Unsafe asset path');
    const result = await get(`/${asset.path.split('/').map(encodeURIComponent).join('/')}`);
    assert.equal(digest(new Uint8Array(await result.arrayBuffer())), asset.sha256, `Wrong asset bytes: ${asset.path}`);
    // Cloudflare serves these without the Worker, by the rules of its own file.
    for (const [name, value] of Object.entries(fixedFileHeaders(`/${asset.path}`) ?? {})) assert.equal(result.headers.get(name), value, `Wrong ${name}: ${asset.path}`);
  }
  // The headers of a fixed file must not come with its absence, or a browser remembers that.
  assert.match((await get('/assets/not-in-this-release.js', 404)).headers.get('Cache-Control') ?? '', /no-store/, 'A missing file may be kept by browsers');
  for (const page of ['/privacy.html', '/usage.html', ...(apiDisabled ? [] : ['/companies'])]) await get(page);
  assert.equal(await (await get('/robots.txt')).text(), 'User-agent: *\nDisallow: /api/\nDisallow: /__release/\n', 'Wrong robots policy');
  // An earlier address leads to the same page here and serves nothing itself.
  for (const host of formerHosts) {
    const old = siteReader(`https://${host}`, fetchRemote), page = '/?billing=return';
    assert.equal((await old(page, { status: 301 })).headers.get('Location'), `${origin}${page}`, `Wrong redirect from ${host}`);
    await old('/api/v1/version', { status: 403 });
  }
  if (apiDisabled) {
    for (const path of ['/api/v1/health', '/api/v1/session', '/api/v1/version']) {
      const result = await get(path, 503);
      assert.match(result.headers.get('Cache-Control') || '', /no-store/, `Disabled API can be cached: ${path}`);
      assert.match(result.headers.get('Content-Type') || '', /application\/json/, `Disabled API returned HTML: ${path}`);
      assert.equal((await result.json()).error?.code, 'dependency_unavailable', `Unexpected disabled API response: ${path}`);
    }
    return { deploymentMode, indexing, apiState: 'disabled', sourceSha: release.sourceSha, artifactSha256: release.artifactSha256, runtimeConfigSha256: version.runtimeConfigSha256, checkedAssets: release.assets.length, result: 'passed', completeReleaseGate: false, scope: 'frontend-only test deployment; API intentionally unavailable; no service health, account, provider or complete release qualification' };
  }
  const health = await get('/api/v1/health');
  assert.match(health.headers.get('Cache-Control') || '', /no-store/, 'Health can be cached');
  let open;
  for (const path of ['/api/v1/session', '/api/v1/version']) {
    const result = await get(path);
    assert.match(result.headers.get('Cache-Control') || '', /no-store/, `API can be cached: ${path}`);
    assert.match(result.headers.get('Content-Type') || '', /application\/json/, `API returned HTML: ${path}`);
    const body = await result.json();
    assert.ok(body && typeof body === 'object', `Invalid API object: ${path}`);
    if (path === '/api/v1/version') {
      open = body.open;
      assert.equal(typeof open, 'boolean', 'The API does not say whether it is open');
      assert.equal(body.origin, origin, 'The host has another JUSTUP_ORIGIN than this site');
      if (expected) assert.equal(open ? 'open' : 'closed', expected, 'Search and sign-in');
    }
    if (path === '/api/v1/session') {
      assert.equal(body.user, null, 'Uncredentialed smoke must be a visitor');
      assert.ok(body.access && typeof body.access === 'object', 'Missing server-owned access');
    }
  }
  return { deploymentMode, open, indexing, formerHosts, sourceSha: release.sourceSha, artifactSha256: release.artifactSha256, runtimeConfigSha256: version.runtimeConfigSha256, checkedAssets: release.assets.length, publicDocumentProof: 'semantic public HTML, runtime identity and retained asset references; rendered source facts are not immutable artifact bytes', result: 'passed', scope: 'read-only frontend delivery; API/runner identities and authenticated journeys require separate release checks' };
}
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  if (process.argv.length !== 4) throw new Error('Usage: node scripts/frontend-smoke.mjs <approved-https-origin> <retained-artifact-directory>');
  console.log(JSON.stringify(await smoke(process.argv[2], process.argv[3]), null, 2));
}
