// Edge contract suite, owned by frontend hosting. Read for privacy, proxy and streaming regressions.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHandler, fixedFileHeaders, headersFile, httpsOrigin, workerFirst } from './worker.mjs';
import { messages } from '../../web/src/i18n/messages.ts';
const ingressSecret = 'A'.repeat(43);
const clientAddress = '203.0.113.25';
const publicOrigin = 'https://preview.justup.test';
const release = { sourceSha: 'a'.repeat(40), treeSha: 'b'.repeat(40), assetsSha256: 'c'.repeat(64), workerSha256: 'd'.repeat(64), artifactSha256: 'e'.repeat(64), secret: 'must-not-leak' };
function environment() {
  return { DEPLOYMENT_MODE: 'preview', PUBLIC_ORIGIN: publicOrigin, API_INGRESS_SECRET: ingressSecret, API_ORIGIN: 'https://api.justup.test', RELEASE_JSON: JSON.stringify(release), RUNTIME_CONFIG_SHA256: 'f'.repeat(64), ASSETS: { fetch: async () => new Response('public policy', { headers: { 'Content-Type': 'text/html' } }) } };
}
const NOTICES = ['/privacy.html', '/usage.fr.html'];
const request = (path, options = {}) => { const headers = new Headers(options.headers); if (!headers.has('CF-Connecting-IP')) headers.set('CF-Connecting-IP', clientAddress); return new Request(`${publicOrigin}${path}`, { ...options, headers }); };
function privateHeaders(result) {
  assert.match(result.headers.get('Cache-Control'), /no-store/);
  assert.equal(result.headers.get('Cloudflare-CDN-Cache-Control'), 'no-store');
  assert.match(result.headers.get('X-Robots-Tag'), /noindex/);
}

test('public policies remain fetchable without a session or API configuration', async () => {
  const env = environment(); delete env.API_ORIGIN;
  const handle = createHandler(() => { throw new Error('Must not contact API'); });
  for (const path of ['/privacy.html', '/usage.html']) {
    const result = await handle(request(path), env);
    assert.equal(result.status, 200);
    assert.equal(await result.text(), 'public policy');
    assert.match(result.headers.get('X-Robots-Tag'), /noindex/);
    assert.match(result.headers.get('Content-Security-Policy'), /frame-ancestors 'none'/);
  }
  assert.match(await (await handle(request('/robots.txt'), env)).text(), /Disallow: \//);
});

test('fixed files are served without the Worker, with every header it would set and noindex in any case', () => {
  assert.deepEqual(workerFirst(['assets/a.js', 'fonts/a.woff2', 'icon.svg', 'index.html', 'privacy.de.html']), ['/', '/icon.svg', '/index.html', '/privacy.de.html']);
  const rules = Object.fromEntries(headersFile().trimEnd().split('\n\n').map(block => {
    const [pattern, ...lines] = block.split('\n');
    return [pattern, new Headers(lines.map(line => /^ {2}([\w-]+): (.+)$/u.exec(line).slice(1)))];
  }));
  assert.deepEqual(Object.keys(rules), ['/assets/*', '/fonts/*']);
  for (const [pattern, headers] of Object.entries(rules)) {
    assert.match(headers.get('Content-Security-Policy'), /default-src 'self'.*font-src 'self'.*frame-ancestors 'none'/);
    // Cloudflare's check in the sign-in dialog is the only foreign script and frame.
    const sources = Object.fromEntries(headers.get('Content-Security-Policy').split('; ').map(rule => [rule.split(' ')[0], rule.split(' ').slice(1)]));
    assert.deepEqual([sources['script-src'], sources['frame-src'], sources['connect-src']], [["'self'", 'https://challenges.cloudflare.com'], ['https://challenges.cloudflare.com'], ["'self'"]]);
    assert.equal(headers.get('X-Content-Type-Options'), 'nosniff'); assert.equal(headers.get('X-Frame-Options'), 'DENY');
    assert.equal(headers.get('Referrer-Policy'), 'no-referrer'); assert.equal(headers.get('Strict-Transport-Security'), 'max-age=86400');
    assert.match(headers.get('Permissions-Policy'), /camera=\(\)/); assert.match(headers.get('X-Robots-Tag'), /noindex/);
    assert.equal(headers.get('CDN-Cache-Control'), 'no-store'); assert.equal(headers.get('Cloudflare-CDN-Cache-Control'), 'no-store');
    assert.equal(headers.get('Cache-Control'), pattern === '/assets/*' ? 'public, max-age=31536000, immutable' : 'no-cache');
    for (const [name, value] of Object.entries(fixedFileHeaders(pattern.replace('*', 'x')))) assert.equal(headers.get(name), value);
  }
  for (const line of headersFile().split('\n')) assert.ok(line.length <= 2000, 'Cloudflare reads 2,000 characters of a line');
  for (const path of ['/', '/index.html', '/privacy.html', '/assets', '/api/v1/health']) assert.equal(fixedFileHeaders(path), null);
});

test('a missing fixed file reaches the Worker and is never stored', async () => {
  const handle = createHandler(() => { throw new Error('Must not contact API'); }), env = environment();
  env.ASSETS.fetch = async () => new Response(null, { status: 404, headers: { ETag: '"v1"' } });
  for (const path of ['/assets/index-gone.js', '/fonts/gone.woff2']) {
    const missing = await handle(request(path), env);
    assert.equal(missing.status, 404); privateHeaders(missing); assert.equal(missing.headers.get('ETag'), null);
  }
});

test('a revalidated notice of an indexed site stays indexable like its first response', async () => {
  const handle = createHandler(() => { throw new Error('Must not contact API'); });
  for (const status of [200, 304, 404]) {
    const env = { ...environment(), INDEXING: 'allowed' };
    env.ASSETS.fetch = async () => new Response(status === 200 ? 'notice' : null, { status });
    const result = await handle(request('/privacy.html'), env);
    assert.equal(result.status, status);
    assert.equal(result.headers.has('X-Robots-Tag'), status === 404);
  }
});

test('API paths never fall back to HTML and malformed origins fail closed', async () => {
  const handle = createHandler(() => { throw new Error('Must not fetch'); });
  for (const API_ORIGIN of [undefined, 'http://api.test', 'https://user:secret@api.test', 'https://api.test/path', 'https://api.test?q=x']) {
    const result = await handle(request('/api/v1/session'), { ...environment(), API_ORIGIN });
    assert.equal(result.status, 503); privateHeaders(result);
    const { code, message } = (await result.json()).error;
    assert.equal(code, 'dependency_unavailable'); assert.ok(Object.hasOwn(messages, message), message);
  }
  assert.throws(() => httpsOrigin('https://api.test/#x'));
});

test('only exact API prefix proxies and alternate public hostnames are denied', async () => {
  let calls = 0;
  const handle = createHandler(async () => { calls++; return new Response('api'); });
  await handle(request('/api/v10/session'), environment());
  assert.equal(calls, 0);
  const result = await handle(new Request('https://alternate.workers.dev/api/v1/session'), environment());
  assert.equal(result.status, 403); assert.equal(calls, 0);
  const { message } = (await result.json()).error; assert.ok(Object.hasOwn(messages, message), message);
});

test('a plain HTTP link to the public host leads to the same address over HTTPS', async () => {
  const env = { ...environment(), ASSETS: { fetch() { throw new Error('Must not serve'); } } };
  const handle = createHandler(() => { throw new Error('Must not fetch'); });
  const plain = (address, options) => handle(new Request(address, options), env);
  const host = 'http://preview.justup.test';
  for (const path of ['/', '/de/companies/caf%C3%A9%20%26%20co?q=a%2Fb+c&x=%E2%82%AC&y=1&y=2', '//evil.test/%2e%2e%2f?next=https://evil.test/', '/@evil.test', '/%0d%0aSet-Cookie:a=b', '/api/v1/jobs?cursor=a%2Fb']) {
    for (const method of ['GET', 'HEAD']) {
      const result = await plain(`${host}${path}`, { method });
      assert.equal(result.status, 308, `${method} ${path}`);
      assert.equal(result.headers.get('Location'), `${publicOrigin}${path}`);
      assert.equal(new URL(result.headers.get('Location')).origin, publicOrigin);
      assert.equal(await result.text(), ''); privateHeaders(result);
    }
  }
  for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS']) {
    assert.equal((await plain(`${host}/api/v1/searches`, { method, headers: { Origin: publicOrigin } })).status, 403, method);
  }
  for (const address of ['http://alternate.workers.dev/', 'http://evil.test/', 'http://preview.justup.test.evil.test/', 'http://www.preview.justup.test/', 'http://preview.justup.test:8080/', 'http://preview.justup.test@evil.test/']) {
    // Request refuses an address with a user name, so the handler gets it as the runtime would pass it.
    const result = await handle({ url: address, method: 'GET', headers: new Headers() }, env);
    assert.equal(result.status, 403, address); assert.equal(result.headers.get('Location'), null);
  }
});

test('proxy preserves credentials, CSRF, cursor, method and body while discarding forged forwarding headers', async () => {
  const handle = createHandler(async (url, init) => {
    assert.equal(url, 'https://api.justup.test/api/v1/searches?cursor=a%2Fb');
    assert.equal(init.method, 'POST'); assert.equal(init.redirect, 'manual');
    assert.equal(init.headers.get('cookie'), '__Host-session=test');
    assert.equal(init.headers.get('x-csrf-token'), 'csrf-test');
    assert.equal(init.headers.get('x-forwarded-host'), 'preview.justup.test');
    assert.equal(init.headers.get('forwarded'), null);
    assert.equal(init.headers.get('x-justup-ingress'), ingressSecret);
    assert.equal(init.headers.get('x-justup-client-ip'), clientAddress);
    assert.equal(init.headers.get('cf-connecting-ip'), null);
    assert.equal(init.headers.get('cf-access-jwt-assertion'), null);
    assert.equal(await new Response(init.body).text(), '{"query":"nurse"}');
    return new Response('{"id":"s1"}', { status: 201, headers: { 'Set-Cookie': '__Host-session=new; Path=/; Secure; HttpOnly; SameSite=Lax', ETag: 'private', 'Cache-Control': 'public,max-age=3600' } });
  });
  const result = await handle(request('/api/v1/searches?cursor=a%2Fb', { method: 'POST', headers: { Origin: publicOrigin, Cookie: '__Host-session=test', 'X-CSRF-Token': 'csrf-test', Forwarded: 'host=evil', 'X-Forwarded-Host': 'evil', 'CF-Access-Jwt-Assertion': 'forged', 'X-Justup-Ingress': 'forged', 'X-Justup-Client-IP': '198.51.100.2' }, body: '{"query":"nurse"}' }), environment());
  assert.equal(result.status, 201); privateHeaders(result);
  assert.equal(result.headers.get('ETag'), null);
  assert.match(result.headers.get('Set-Cookie'), /__Host-session=new/);
});

test('foreign origins and mutations missing origin cannot reach the API', async () => {
  const handle = createHandler(() => { throw new Error('Must not fetch'); });
  for (const headers of [{ Origin: 'https://evil.test' }, {}]) {
    assert.equal((await handle(request('/api/v1/searches', { method: 'POST', headers, body: '{}' }), environment())).status, 403);
  }
});

test('SSE first event is delivered before upstream closes and cancellation propagates', async () => {
  let controller; let cancelled = false;
  const stream = new ReadableStream({ start(value) { controller = value; }, cancel() { cancelled = true; } });
  const result = await createHandler(async (_, init) => { assert.equal(init.headers.get('Last-Event-ID'), 'event-17'); assert.equal(init.headers.get('X-Justup-Ingress'), ingressSecret); return new Response(stream, { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'public' } }); })(request('/api/v1/searches/s1/events?revision=2', { headers: { 'Last-Event-ID': 'event-17' } }), environment());
  privateHeaders(result);
  assert.equal(result.headers.get('Content-Type'), 'text/event-stream');
  const reader = result.body.getReader();
  controller.enqueue(new TextEncoder().encode('id: 1\ndata: ready\n\n'));
  const first = await Promise.race([reader.read(), new Promise((_, reject) => setTimeout(() => reject(new Error('Stream buffered')), 250))]);
  assert.match(new TextDecoder().decode(first.value), /data: ready/);
  await reader.cancel(); assert.equal(cancelled, true);
});

test('provider redirects pass through without edge follow, while API-host redirects fail closed', async () => {
  for (const location of ['/api/v1/session/callback', 'https://accounts.google.com/o/oauth2/v2/auth?state=test']) {
    const result = await createHandler(async (_, init) => {
      assert.equal(init.redirect, 'manual'); assert.equal(init.headers.get('X-Justup-Ingress'), ingressSecret);
      return new Response(null, { status: 302, headers: { Location: location, 'X-Justup-Ingress': ingressSecret, 'X-Justup-Client-IP': clientAddress } });
    })(request('/api/v1/auth/google'), environment());
    assert.equal(result.status, 302); assert.equal(result.headers.get('Location'), location); privateHeaders(result);
    assert.equal(result.headers.get('X-Justup-Ingress'), null); assert.equal(result.headers.get('X-Justup-Client-IP'), null);
  }
  const invalid = await createHandler(async () => new Response(null, { status: 302, headers: { Location: 'https://api.justup.test/callback' } }))(request('/api/v1/auth/google'), environment());
  assert.equal(invalid.status, 503);
});

test('upstream failures stay private, preserve HTTP errors and do not leak diagnostics', async () => {
  const result = await createHandler(async () => { throw new Error(ingressSecret + clientAddress); })(request('/api/v1/session'), environment());
  assert.equal(result.status, 503); assert.doesNotMatch(await result.text(), new RegExp(ingressSecret + '|203\\.0\\.113')); privateHeaders(result);
  const denied = await createHandler(async () => new Response('{"code":"limited"}', { status: 429, headers: { 'Retry-After': '60' } }))(request('/api/v1/session'), environment());
  assert.equal(denied.status, 429); assert.equal(denied.headers.get('Retry-After'), '60'); privateHeaders(denied);
});

test('release identity is whitelisted, noncached and unavailable until valid', async () => {
  const handle = createHandler();
  const result = await handle(request('/__release/version'), environment());
  const body = await result.json(); privateHeaders(result);
  assert.equal(body.sourceSha, release.sourceSha); assert.equal(body.apiPrefix, '/api/v1');
  assert.equal(body.secret, undefined); assert.equal(body.API_ORIGIN, undefined);
  assert.doesNotMatch(JSON.stringify(body), new RegExp(ingressSecret + '|' + clientAddress));
  assert.equal((await handle(request('/__release/version'), { ...environment(), RELEASE_JSON: '{}' })).status, 503);
});


test('source boundary fails closed without the compiled renderer while retained index bytes stay fetchable', async () => {
  const env = environment();
  env.ASSETS.fetch = async value => new URL(value.url).pathname === '/index.html' ? new Response('index') : new Response('missing', { status: 404 });
  const handle = createHandler();
  const index = await handle(request('/'), env);
  assert.equal(index.status, 503); privateHeaders(index);
  assert.equal((await index.json()).error.code, 'public_renderer_unavailable');
  const retained = await handle(request('/index.html'), env); assert.equal(retained.status, 200); assert.equal(await retained.text(), 'index');
  assert.equal((await handle(request('/missing.html'), env)).status, 404);
});


test('search engines stay out unless the switch says otherwise, and every page keeps a reason of its own', async () => {
  const noindex = 'noindex, nofollow, noarchive', filtered = 'noindex, follow';
  const handle = createHandler(async () => Response.json({ open: true }), async value => {
    const { pathname } = new URL(value.url), status = { '/missing': 404, '/away': 503 }[pathname] ?? 200;
    if (pathname === '/broken') throw new Error('private');
    return new Response('document', { status, headers: { 'Content-Type': 'text/html', ...(pathname === '/filtered' ? { 'X-Robots-Tag': filtered } : {}) } });
  });
  const allowed = { '/': null, '/de/': null, '/companies': null, '/privacy.html': null, '/usage.fr.html': null, '/away': null, '/broken': null, '/robots.txt': null,
    '/filtered': filtered, '/missing': noindex, '/assets/index-AbC123.js': noindex, '/api/v1/version': noindex, '/__release/version': noindex };
  // Open or closed, in either mode: only the switch counts, and only its exact value.
  for (const DEPLOYMENT_MODE of ['preview', 'production']) for (const INDEXING of [undefined, '', 'true', 'Allowed', 'allowed']) for (const [path, robots] of Object.entries(allowed)) {
    const env = { ...environment(), DEPLOYMENT_MODE, INDEXING }; env.ASSETS.fetch = async () => new Response('asset', { headers: { ETag: '"v1"' } });
    const result = await handle(request(path), env), on = INDEXING === 'allowed';
    assert.equal(result.headers.get('X-Robots-Tag'), on || path === '/robots.txt' ? robots : noindex, `${path} with ${INDEXING}`);
    if (path === '/robots.txt') assert.equal(await result.text(), 'User-agent: *\nDisallow: /api/\nDisallow: /__release/\n');
    if (NOTICES.includes(path)) assert.equal(result.headers.get('ETag'), on ? '"v1"' : null, 'A 304 must not keep a stored noindex');
  }
});

test('an earlier address leads to the same page and serves nothing itself', async () => {
  const env = { ...environment(), FORMER_HOSTS: 'old.justup.test older.justup.test' }, { origin } = new URL(request('/').url), handle = createHandler(() => assert.fail('Must not fetch'), () => assert.fail('Must not render'));
  const old = (path, options, scheme = 'https', host = 'old.justup.test') => handle(new Request(`${scheme}://${host}${path}`, options), env);
  for (const path of ['/', '/de/companies?q=a%20b&cursor=x', '/?billing=return', '/privacy.html', '/robots.txt', '//foreign.example/']) for (const method of ['GET', 'HEAD']) for (const scheme of ['https', 'http']) {
    const result = await old(path, { method }, scheme);
    assert.deepEqual([result.status, result.headers.get('Location')], [301, `${origin}${path}`]);
    assert.match(result.headers.get('Cache-Control'), /no-store/, 'The site can move back');
  }
  assert.equal((await old('/', {}, 'https', 'older.justup.test')).status, 301);
  for (const [path, method] of [['/', 'POST'], ['/api/v1/session', 'GET'], ['/api/v1/billing/stripe/webhook', 'POST'], ['/api', 'GET'], ['/__release/version', 'GET']]) {
    const result = await old(path, { method }); assert.equal(result.status, 403, path); assert.equal(result.headers.get('Location'), null);
  }
  assert.equal((await old('/', {}, 'https', 'foreign.justup.test')).status, 403);
  assert.equal((await handle(new Request('https://old.justup.test/'), environment())).status, 403, 'Only a configured one');
});

test('the deployment mode is an explicit runtime setting', async () => {
  const handle = createHandler(() => { throw new Error('Must not fetch'); });
  for (const mode of [undefined, '', 'prod', 'Preview']) {
    const result = await handle(request('/'), { ...environment(), DEPLOYMENT_MODE: mode });
    assert.equal(result.status, 503); privateHeaders(result);
    assert.equal((await result.json()).error.code, 'deployment_mode_unavailable');
  }
  const version = await handle(request('/__release/version'), { ...environment(), DEPLOYMENT_MODE: 'production' });
  assert.equal((await version.json()).deploymentMode, 'production');
});

test('redirected, missing and failed answers stay private on an indexed site', async () => {
  const env = { ...environment(), INDEXING: 'allowed' }, handle = createHandler(async () => { throw new Error('private'); });
  for (const [path, status] of [['/redirect.html', 302], ['/missing.html', 404]]) {
    const result = await handle(request(path), { ...env, ASSETS: { fetch: async () => new Response(null, { status, headers: { Location: '/' } }) } });
    assert.equal(result.status, status); privateHeaders(result);
  }
  const failure = await handle(request('/api/v1/session'), env);
  assert.equal(failure.status, 503); privateHeaders(failure);
});

test('only an exact request locale reaches the same-origin API boundary', async () => {
  let calls = 0;
  const handle = createHandler(async (_, init) => {
    calls++; assert.equal(init.headers.get('X-Justup-Locale'), 'it');
    return new Response('{}', { headers: { 'Content-Type': 'application/json' } });
  });
  const valid = await handle(request('/api/v1/session', { headers: { 'X-Justup-Locale': 'it' } }), environment());
  assert.equal(valid.status, 200); privateHeaders(valid); assert.equal(calls, 1);
  for (const locale of ['', 'IT', 'esp', 'it-IT', 'it,de', 'it, it', 'unknown']) {
    const invalid = await handle(request('/api/v1/session', { headers: { 'X-Justup-Locale': locale } }), environment());
    assert.equal(invalid.status, 400); privateHeaders(invalid); assert.equal((await invalid.json()).error.code, 'invalid_locale');
  }
  const repeated = new Headers(); repeated.append('X-Justup-Locale', 'it'); repeated.append('X-Justup-Locale', 'it');
  assert.equal((await handle(request('/api/v1/session', { headers: repeated }), environment())).status, 400);
  assert.equal(calls, 1);
});


test('missing or malformed private binding and platform address never reach upstream', async () => {
  let calls = 0;
  const handle = createHandler(() => { calls++; throw new Error('Must not fetch'); });
  for (const secret of [undefined, '', 'x'.repeat(42), 'x'.repeat(43), 'A'.repeat(43) + '=', 'A'.repeat(42) + '/']) {
    const result = await handle(request('/api/v1/health'), { ...environment(), API_INGRESS_SECRET: secret });
    assert.equal(result.status, 503); privateHeaders(result);
    assert.doesNotMatch(await result.text(), /203\.0\.113|Trusted ingress/);
  }
  for (const address of [null, '', '203.0.113.25, 198.51.100.2', '203.000.113.25', '999.0.0.1', '::ffff:192.168.00.1', '[2001:db8::1]', '2001:db8::1%eth0', '2001::db8::1']) {
    const headers = new Headers(); if (address !== null) headers.set('CF-Connecting-IP', address);
    headers.set('X-Justup-Client-IP', clientAddress); headers.set('X-Forwarded-For', clientAddress);
    const result = await handle(new Request(publicOrigin + '/api/v1/session', { headers }), environment());
    assert.equal(result.status, 503); privateHeaders(result);
  }
  assert.equal(calls, 0);
});
test('one valid IPv4 or IPv6 platform address replaces supplied internal addresses', async () => {
  for (const address of ['203.0.113.25', '2001:db8::1', '2001:0db8:0000:0000:0000:0000:0000:0001', '::ffff:192.0.2.1']) {
    const result = await createHandler(async (_, init) => {
      assert.equal(init.headers.get('X-Justup-Client-IP'), address);
      assert.equal(init.headers.get('X-Justup-Ingress'), ingressSecret);
      return new Response('{}', { headers: { 'X-Justup-Ingress': ingressSecret, 'X-Justup-Client-IP': address } });
    })(request('/api/v1/session', { headers: { 'CF-Connecting-IP': address, 'X-Justup-Client-IP': 'forged', 'X-Justup-Ingress': 'forged' } }), environment());
    assert.equal(result.status, 200);
    assert.equal(result.headers.get('X-Justup-Ingress'), null); assert.equal(result.headers.get('X-Justup-Client-IP'), null);
  }
});
test('signed webhook POST without browser Origin keeps exact bytes and signature', async () => {
  const body = new Uint8Array([123, 13, 10, 32, 34, 120, 34, 58, 34, 0, 255, 34, 125]);
  const result = await createHandler(async (url, init) => {
    assert.equal(url, 'https://api.justup.test/api/v1/billing/stripe/webhook');
    assert.equal(init.headers.get('Origin'), null); assert.equal(init.headers.get('Stripe-Signature'), 'synthetic-signature');
    assert.equal(init.headers.get('X-Justup-Ingress'), ingressSecret);
    assert.deepEqual(new Uint8Array(await new Response(init.body).arrayBuffer()), body);
    return new Response('{}');
  })(request('/api/v1/billing/stripe/webhook', { method: 'POST', headers: { 'Stripe-Signature': 'synthetic-signature' }, body }), environment());
  assert.equal(result.status, 200);
  const denied = createHandler(() => { throw new Error('Must not fetch'); });
  for (const path of ['/api/v1/billing/stripe/webhook/', '/api/v1/billing/other/webhook', '/api/v1/searches']) {
    assert.equal((await denied(request(path, { method: 'POST', body: '{}' }), environment())).status, 403);
  }
});

test('only the two programs that watch the site can name themselves to the API', async () => {
  const seen = [], handle = createHandler(async (_url, { headers }) => { seen.push(headers.get('X-Justup-Check')); return Response.json({}); });
  for (const name of ['outside', 'host', 'reader', 'outside, host', '']) await handle(request('/api/v1/health', { headers: { 'X-Justup-Check': name } }), environment());
  await handle(request('/api/v1/health'), environment());
  assert.deepEqual(seen, ['outside', 'host', null, null, null, null]);
});

test('no other header of ours goes on from outside, whatever its spelling', async () => {
  let sent;
  const handle = createHandler(async (_url, { headers }) => { sent = Object.fromEntries([...headers].filter(([name]) => name.startsWith('x-justup'))); return Response.json({}); });
  const forged = { 'X-Justup-Anything': 'forged', 'x-justup-person-check': 'forged', 'X-JUSTUP-INGRESS': 'forged', 'X-Justup-Client-IP': 'forged', 'X-Justup-Check-Extra': 'forged', 'X-Justup-Locale-Extra': 'forged', 'X-Justup-': 'forged' };
  const ours = { 'x-justup-ingress': ingressSecret, 'x-justup-client-ip': clientAddress };
  await handle(request('/api/v1/session', { headers: forged }), environment()); assert.deepEqual(sent, ours);
  await handle(request('/api/v1/session', { headers: { ...forged, 'X-Justup-Locale': 'it', 'X-Justup-Check': 'host' } }), environment());
  assert.deepEqual(sent, { ...ours, 'x-justup-locale': 'it', 'x-justup-check': 'host' });
});

const SITEVERIFY = 'https://challenges.cloudflare.com/turnstile/v0/siteverify', turnstile = { TURNSTILE_SITE_KEY: 'synthetic-site-key-value', TURNSTILE_SECRET_KEY: 'synthetic-secret-key-value' };
// Sends one request through the Worker. Returns what the API got of the person check, and what Cloudflare was asked.
async function personCheck({ env = turnstile, body = { email: 'reader@example.test', personCheck: 'token' }, path = '/api/v1/auth/code', headers = {}, cloudflare = () => Response.json({ success: true, hostname: 'preview.justup.test', action: 'sign_in_code', cdata: 'x' }) } = {}) {
  const asked = [], text = JSON.stringify(body); let api;
  const handle = createHandler(async (url, options) => {
    if (url === SITEVERIFY) { asked.push(options); return cloudflare(options); }
    api = { headers: options.headers, body: await new Response(options.body).text() }; return Response.json({});
  });
  // A header with the value null is left out.
  const sent = Object.entries({ Origin: publicOrigin, 'Content-Type': 'application/json', 'Content-Length': String(text.length), ...headers }).filter(([, value]) => value !== null);
  const result = await handle(request(path, { method: 'POST', body: text, headers: sent }), { ...environment(), ...env });
  assert.equal(result.status, 200); assert.equal(api.body, text);
  return { header: JSON.parse(api.headers.get('X-Justup-Person-Check')), asked };
}

test('the Worker asks Cloudflare about the token of a code request and tells the API the answer', async () => {
  const { header, asked } = await personCheck();
  assert.deepEqual(header, { siteKey: 'synthetic-site-key-value', result: { token: 'PEaenWxYddN6Q_NT1PiOYfz4EsZu7jRXRlpAsNpBU-A', success: true, hostname: 'preview.justup.test', action: 'sign_in_code' } });
  assert.equal(asked.length, 1); assert.deepEqual(JSON.parse(asked[0].body), { secret: 'synthetic-secret-key-value', response: 'token' });
  // Workers refuse redirect: 'error'.
  assert.equal(asked[0].redirect, 'manual'); assert.ok(asked[0].signal instanceof AbortSignal);
  assert.equal((await personCheck({ path: '/api/v1/account/deletion-code', body: { personCheck: 'token' } })).header.result.success, true);
  assert.equal((await personCheck({ path: '/api/v1/account/address-code', body: { email: 'new@example.test', personCheck: 'token' } })).header.result.success, true);
  assert.equal((await personCheck({ cloudflare: () => Response.json({ success: true, hostname: 'h\u00f6st', action: 7 }) })).header.result.hostname, null);
});

test('a refusal, a wrong key and no answer reach the API as different things', async () => {
  const result = async cloudflare => { const { success, fault } = (await personCheck({ cloudflare })).header.result; return [success, fault]; };
  for (const codes of [['invalid-input-response'], ['timeout-or-duplicate'], undefined]) assert.deepEqual(await result(() => Response.json({ success: false, 'error-codes': codes })), [false, null]);
  assert.deepEqual(await result(() => Response.json({ success: false, 'error-codes': ['invalid-input-secret'] })), [false, 'invalid-input-secret']);
  for (const answer of [() => { throw new Error('offline'); }, () => new Response('<html>', { status: 502 }), () => Response.json(null), () => new Response(null, { status: 302 })]) assert.deepEqual(await result(answer), [false, 'no_answer']);
});

test('Cloudflare is asked only about a well-formed token of a code request', async () => {
  const header = { siteKey: 'synthetic-site-key-value' };
  for (const options of [{ body: { email: 'reader@example.test' } }, ...[7, '', 'to ken', 't\n', 't\u00f6k', 'x'.repeat(2049)].map(token => ({ body: { personCheck: token } })), { body: [] }, { body: null }, { path: '/api/v1/auth/session' }])
    assert.deepEqual(await personCheck(options), { header, asked: [] }, JSON.stringify(options).slice(0, 80));
});

test('the Worker counts the bytes of a code request itself: a missing or wrong length changes nothing, and too many are refused', async () => {
  for (const length of [null, '1', '99999999', 'many']) {
    const { header, asked } = await personCheck({ headers: { 'Content-Length': length } });
    assert.equal(header.result.success, true, String(length)); assert.equal(asked.length, 1);
  }
  const send = async (size, headers = {}) => {
    let called = 0, cancelled = false, left = size;
    const body = new ReadableStream({ pull(controller) { const part = Math.min(left, 4096); left -= part; if (part) controller.enqueue(new Uint8Array(part).fill(32)); else controller.close(); }, cancel() { cancelled = true; } }, { highWaterMark: 0 });
    const result = await createHandler(async (url, options) => { called++; assert.equal(options.headers.get('Content-Length'), String(size)); assert.equal(options.body.byteLength, size); return Response.json({}); })(
      request('/api/v1/auth/code', { method: 'POST', duplex: 'half', body, headers: { Origin: publicOrigin, 'Content-Type': 'application/json', ...headers } }), { ...environment(), ...turnstile });
    return { status: result.status, code: (await result.json()).error?.code, called, cancelled, left };
  };
  assert.deepEqual(await send(16_384), { status: 200, code: undefined, called: 1, cancelled: false, left: 0 });
  // Reading stops at the limit, also when the sender claims less.
  for (const headers of [{}, { 'Content-Length': '10' }, { 'Content-Length': '1000000' }]) {
    const { left, ...refusal } = await send(1_000_000, headers);
    assert.deepEqual(refusal, { status: 400, code: 'invalid_json', called: 0, cancelled: true }); assert.ok(left > 900_000);
  }
});

test('a browser cannot send the answer itself, and a site without both keys tells the API nothing', async () => {
  const own = { 'X-Justup-Person-Check': '{"siteKey":"mine"}' };
  assert.equal((await personCheck({ headers: own, body: {} })).header.siteKey, 'synthetic-site-key-value');
  for (const env of [{}, { TURNSTILE_SITE_KEY: turnstile.TURNSTILE_SITE_KEY }, { TURNSTILE_SECRET_KEY: turnstile.TURNSTILE_SECRET_KEY }]) assert.deepEqual(await personCheck({ env, headers: own }), { header: null, asked: [] });
});
