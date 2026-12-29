// Exercise the actual retained SSR Worker; fake records exist only in this test boundary.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createPublicHandler } from '../../web/worker-dist/worker.mjs';
import { companyReportSample } from '../../tests/browser/company-report-fixture.mjs';
const ingressSecret = 'A'.repeat(43);
const clientAddress = '203.0.113.25';
const origin = 'https://public.justup.test';
const template = await readFile(new URL('../../web/dist/index.html', import.meta.url), 'utf8');
const company = { id: 'public-corp', name: 'Public & Co', description: 'Public company description.', coverage: { state: 'imported_snapshot' }, sources: [{ url: 'https://careers.example.test/jobs' }], privateAccount: 'PRIVATE_CANARY', modelEvidence: 'MODEL_CANARY', evidenceUrls: ['https://example.test/INTERNAL_EVIDENCE'] };
// An indexed site, or one that search engines have to stay out of.
function environment(indexing = false) {
  return { ...(indexing ? { INDEXING: 'allowed' } : {}), PUBLIC_ORIGIN: origin, API_ORIGIN: 'https://fixed-api.test', API_INGRESS_SECRET: ingressSecret, DEPLOYMENT_MODE: 'preview', RELEASE_JSON: JSON.stringify({ sourceSha: 'a'.repeat(40) }), RUNTIME_CONFIG_SHA256: 'f'.repeat(64), ASSETS: { fetch: async request => new Response(new URL(request.url).pathname === '/index.html' ? template : 'Static notice', { headers: { 'Content-Type': 'text/html' } }) } };
}
const request = path => new Request(origin + path, { headers: { 'CF-Connecting-IP': clientAddress, 'X-Justup-Ingress': 'FORGED_INGRESS', 'X-Justup-Client-IP': '198.51.100.2', Cookie: 'PRIVATE_COOKIE', Authorization: 'PRIVATE_AUTH', 'X-Forwarded-Host': 'evil.test', 'Accept-Language': 'fr', 'X-Private': 'PRIVATE_HEADER', 'X-Justup-Locale': 'es' } });
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
test('public documents have real shared HTML, canonical localized URLs, no private state or browser credential forwarding', async () => {
  let calls = 0;
  const handle = createPublicHandler(async (target, options) => {
    calls++;
    const url = new URL(target);
    assert.equal(url.origin, 'https://fixed-api.test');
    assert.equal(options.credentials, 'omit');
    assert.deepEqual([...options.headers], [['accept', 'application/json'], ['x-justup-client-ip', clientAddress], ['x-justup-ingress', ingressSecret]]);
    assert.equal(options.redirect, 'manual');
    assert.equal(options.cache, 'no-store');
    return json(url.pathname.endsWith('/companies') ? { items: [company], nextCursor: null, total: 1, monitoring: 0, account: 'PRIVATE_CANARY' } : company);
  });
  const root = await handle(request('/'), environment());
  const rootHTML = await root.text();
  assert.equal(root.status, 200); assert.equal(calls, 0);
  // The landing page asks the API nothing, so it cannot know of an edition and holds no place for one.
  assert.doesNotMatch(rootHTML, /wire-band|hiring-wire/);
  assert.match(rootHTML, /Beat the/); assert.match(rootHTML, /No sponsored listings/);
  assert.match(rootHTML, /<link rel="canonical" href="https:\/\/public.justup.test\/">/);
  assert.equal((rootHTML.match(/name="description"/g) || []).length, 1);
  for (const path of ['/companies', '/companies/public-corp', '/de/companies/public-corp']) {
    const result = await handle(request(path), environment()); const html = await result.text();
    assert.equal(result.status, 200); assert.match(result.headers.get('Cache-Control'), /no-store/);
    assert.match(result.headers.get('X-Robots-Tag'), /noindex/);
    assert.ok(!result.headers.get('Content-Security-Policy').includes("script-src 'self' 'unsafe-inline'"));
    assert.match(html, /Public &amp; Co/); assert.match(html, /Public company description/);
    assert.match(html, /<template id="public-bootstrap" data-public=/);
    assert.doesNotMatch(html, /PRIVATE_CANARY|MODEL_CANARY|INTERNAL_EVIDENCE|PRIVATE_COOKIE|PRIVATE_AUTH|PRIVATE_HEADER|FORGED_INGRESS|203\.0\.113\.25|AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA|csrfToken|savedSearches/);
    assert.ok(html.includes(`rel="canonical" href="${origin}${path}"`));
    if (path.startsWith('/de')) { assert.match(html, /<html lang="de">/); assert.match(html, /Stellenbericht/); }
  }
  assert.equal(calls, 5);
});
test('status codes distinguish missing companies from dependency failures and malformed/oversized responses', async () => {
  for (const [upstream, status] of [[() => json({}, 404), 404], [() => json({}, 503), 503], [() => json({ id: 'wrong', name: 'Wrong' }), 503], [() => new Response('<script>private</script>', { headers: { 'content-type': 'text/html' } }), 503], [() => json({ ...company, description: 'x'.repeat(400 * 1024) }), 503]]) {
    const response = await createPublicHandler(upstream)(request('/companies/public-corp'), environment());
    assert.equal(response.status, status); assert.match(response.headers.get('X-Robots-Tag'), /noindex/);
    const html = await response.text(); assert.match(html, status === 404 ? /Page not found/ : /Coverage temporarily unavailable/);
    assert.doesNotMatch(html, /No companies found|That’s the directory so far/);
  }
  const unknown = await createPublicHandler(() => { throw new Error('Must not fetch'); })(request('/not-a-page'), environment());
  assert.equal(unknown.status, 404);
});
test('a page whose API read is refused by a rate limit is sent for the browser to load itself', async () => {
  const handle = createPublicHandler(() => new Response('{}', { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '40' } }));
  for (const path of ['/companies', '/companies/public-corp', '/de/companies/public-corp']) {
    const response = await handle(request(path), environment('production')), html = await response.text();
    assert.equal(response.status, 429); assert.equal(response.headers.get('Retry-After'), '40'); assert.match(response.headers.get('X-Robots-Tag'), /noindex/);
    assert.match(html, /<div id="root"><\/div>/); assert.doesNotMatch(html, /public-bootstrap|Coverage temporarily unavailable/);
  }
});
test('a company the API shows only to its requester is a missing page in server HTML, whatever cookie the reader sends', async () => {
  const handle = createPublicHandler((target, options) => new Headers(options.headers).has('cookie') ? json({ ...company, coverage: { state: 'being_added' } })
    : json({ error: { code: 'not_found', message: 'Not found.', requestId: 'r' } }, 404));
  const response = await handle(request('/companies/public-corp'), environment(true)), html = await response.text();
  assert.equal(response.status, 404); assert.match(html, /Page not found/); assert.doesNotMatch(html, /Public &amp; Co|Being added/);
  assert.match(response.headers.get('X-Robots-Tag'), /noindex/);
});
test('an earlier ID of a company redirects to its current address and another ID in the answer is refused', async () => {
  const handle = createPublicHandler(() => json({ ...company, movedFrom: 'earlier' }));
  const moved = await handle(request('/de/companies/earlier'), environment(true));
  assert.equal(moved.status, 308); assert.equal(moved.headers.get('Location'), `${origin}/de/companies/public-corp`);
  assert.equal((await handle(request('/companies/other'), environment(true))).status, 503);
});
test('public redirects discard private query strings and English aliases; policies work without API', async () => {
  const handle = createPublicHandler(() => { throw new Error('Must not fetch'); });
  for (const [path, target] of [['/en/companies', '/companies'], ['/companies/?private=PRIVATE_QUERY', '/companies'], ['/fr', '/fr/']]) {
    const result = await handle(request(path), environment()); assert.equal(result.status, 308); assert.equal(result.headers.get('Location'), origin + target);
  }
  const env = environment(); delete env.API_ORIGIN;
  for (const path of ['/', '/privacy.html', '/usage.html']) assert.equal((await handle(request(path), env)).status, 200);
  assert.equal((await handle(request('/companies'), env)).status, 503);
  assert.equal((await handle(request('/companies/public-corp'), environment(true))).status, 503);
  const production = await handle(request('/'), environment(true));
  assert.equal(production.headers.get('X-Robots-Tag'), null);
});
test('public serialized markup cannot break out of its inert template or metadata', async () => {
  const payload = { ...company, name: '\"/><script>alert(1)</script>', description: '</template><script>alert(2)</script>' };
  const result = await createPublicHandler(() => json(payload))(request('/companies/public-corp'), environment());
  const html = await result.text(); assert.equal(result.status, 200);
  assert.doesNotMatch(html, /<script>alert/); assert.equal((html.match(/id="public-bootstrap"/g) || []).length, 1);
  assert.match(html, /&lt;script&gt;/);
});
test('replacement patterns in a query or a company name reach the page as plain text', async () => {
  const text = "US$& $' $` $$ more", payload = { ...company, name: text };
  const bootstrap = html => JSON.parse(html.match(/<template id="public-bootstrap" data-public="([^"]*)"><\/template>/)[1].replace(/&quot;|&#39;|&lt;|&gt;|&amp;/g, entity => ({ '&quot;': '"', '&#39;': "'", '&lt;': '<', '&gt;': '>', '&amp;': '&' })[entity]));
  const list = await createPublicHandler(() => json({ items: [payload], nextCursor: null, total: 1, monitoring: 0, coverage: { state: 'imported_snapshot' } }))(request(`/companies?${new URLSearchParams({ q: text })}`), environment());
  assert.equal(list.status, 200);
  const catalogue = bootstrap(await list.text());
  assert.equal(catalogue.catalogue.query, text); assert.equal(catalogue.companies[0].name, text);
  const page = await createPublicHandler(() => json(payload))(request('/companies/public-corp'), environment());
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.equal(bootstrap(html).company.name, text);
  assert.equal(html.match(/<title>/g).length, 1); assert.equal(html.match(/<div id="root">/g).length, 1); assert.equal(html.match(/<\/head>/g).length, 1);
});
test('stalled public body is stopped by the total request deadline', async () => {
  const start = Date.now();
  const result = await createPublicHandler(() => new Response(new ReadableStream({ start() {} }), { headers: { 'Content-Type': 'application/json' } }))(request('/companies/public-corp'), environment());
  assert.equal(result.status, 503); assert.ok(Date.now() - start < 4000);
});
test('public catalogue pages preserve only catalogue criteria and expose real continuation without a fake complete list', async () => {
  const handle = createPublicHandler(async target => {
    const url = new URL(target);
    assert.equal(url.searchParams.get('limit'), '20');
    assert.equal(url.searchParams.get('q'), 'public');
    return json({ items: [company], nextCursor: url.searchParams.has('cursor') ? null : 'signed-public-next', total: 1, monitoring: 0, coverage: { state: 'imported_snapshot' } });
  });
  const first = await handle(request('/companies?q=public'), environment(true));
  assert.equal(first.status, 200); assert.match(first.headers.get('X-Robots-Tag'), /noindex/);
  const html = await first.text(); assert.match(html, /More companies/); assert.doesNotMatch(html, /That’s the directory so far/);
  assert.match(html, /href="\/companies\?q=public&amp;cursor=signed-public-next"/);
  assert.match(html, /rel="canonical" href="https:\/\/public.justup.test\/companies"/);
  const next = await handle(request('/companies?q=public&cursor=signed-public-next'), environment(true));
  assert.equal(next.status, 200); assert.doesNotMatch(await next.text(), /More companies/);
  const unbounded = await createPublicHandler(() => json({ items: Array.from({ length: 21 }, (_, i) => ({ ...company, id: String(i) })), nextCursor: null, total: 21, monitoring: 0 }))(request('/companies'), environment());
  assert.equal(unbounded.status, 503);
});
test('indexable company HTML excludes unapproved legacy links and browser-local company URLs', async () => {
  const unsafe = { ...company, logoUrl: 'https://127.0.0.1/private-logo.svg', websiteUrl: 'https://internal.lan/admin', domain: 'internal.lan',
    sources: [{ url: 'http://127.0.0.1:5432/internal' }, { url: 'https://boards.greenhouse.io/public/jobs?location=remote' }],
    evidenceUrls: ['https://192.168.0.1/evidence'] };
  const result = await createPublicHandler(() => json(unsafe))(request('/companies/public-corp'), environment(true));
  assert.equal(result.status, 200); assert.equal(result.headers.get('X-Robots-Tag'), null);
  const html = await result.text();
  assert.doesNotMatch(html, /127\.0\.0\.1|internal\.lan|192\.168\.0\.1|boards\.greenhouse\.io/);
  assert.doesNotMatch(html, /Verified career-page links are unavailable|No successful check reported/);
});
test('a filtered catalogue of an indexed site stays noindex and follow, and the API stays private', async () => {
  const handle = createPublicHandler(() => json({ items: [company], nextCursor: null, total: 1, monitoring: 0 }));
  const production = await handle(request('/companies?q=Public'), environment(true));
  assert.equal(production.status, 200); assert.equal(production.headers.get('X-Robots-Tag'), 'noindex, follow');
  const preview = await handle(request('/companies?q=Public'), environment());
  assert.match(preview.headers.get('X-Robots-Tag'), /noindex, nofollow/);
  const api = await createPublicHandler(() => new Response('{}', { headers: { 'Content-Type': 'application/json', 'X-Robots-Tag': 'noindex, follow' } }))(request('/api/v1/companies'), environment(true));
  assert.match(api.headers.get('X-Robots-Tag'), /noindex, nofollow/);
});

test('company documents hydrate only approved report links and preserve identity when report evidence fails', async () => {
  const report = { companyId: company.id, asOf: '2026-11-01T12:00:00Z', sourceChecks: { state: 'available', items: [{
    publicLink: { url: 'https://careers.example.com/jobs', status: 'approved', provenance: 'employer-careers', approvedAt: '2026-10-01T00:00:00Z' },
    trackedSince: '2026-10-01T00:00:00Z', lastVerifiedAt: '2026-10-26T00:00:00Z', privateScopeId: 'PRIVATE_SCOPE_CANARY',
  }] } };
  for (const good of [true, false]) {
    const handle = createPublicHandler(target => json(new URL(target).pathname.endsWith('/report') ? good ? report : { ...report, companyId: 'wrong' } : company));
    const response = await handle(request('/companies/public-corp'), environment());
    assert.equal(response.status, 200); const html = await response.text();
    assert.match(html, /Public &amp; Co/); assert.doesNotMatch(html, /PRIVATE_SCOPE_CANARY/);
    if (good) { assert.match(html, /href="https:\/\/careers.example.com\/jobs"/); assert.match(html, /Last checked/); }
    else assert.doesNotMatch(html, /careers.example.com/);
  }
});

test('public reports share bounded role and salary samples and omit unsupported numerical sections', async () => {
  for (const state of ['fresh', 'unknown-bounds', 'unavailable', 'empty', 'source-only']) {
    const report = companyReportSample(company.id);
    if (state === 'unavailable') report.freshness.listings = 'unavailable';
    if (state === 'unknown-bounds') { report.reportedSalaries.groups[2].min = null; report.reportedSalaries.groups[2].max = null; }
    if (state === 'empty') {
      report.provenance.sampleObservedFrom = null; report.provenance.sampleObservedThrough = null;
      report.hiringRoles = { state: 'available', sampleSize: 0, labelledSampleSize: 0, unknownSampleSize: 0, items: [] };
      report.reportedSalaries = { state: 'available', sampleSize: 0, reportedSampleSize: 0, groupedSampleSize: 0, incompleteSampleSize: 0, unknownSampleSize: 0, groups: [] };
    }
    if (state === 'source-only') for (const key of ['provenance', 'scope', 'freshness', 'hiringRoles', 'reportedSalaries']) delete report[key];
    let reportReads = 0;
    const handle = createPublicHandler(target => {
      if (new URL(target).pathname.endsWith('/report')) { reportReads++; return json(report); }
      return json({ ...company, hiringRoles: [{ name: 'LEGACY_ROLE' }], reportedSalaries: [{ text: 'LEGACY_PAY' }] });
    });
    const response = await handle(request('/companies/public-corp'), environment());
    assert.equal(response.status, 200); const html = await response.text();
    assert.equal(reportReads, 1); assert.match(html, /Public &amp; Co/);
    assert.doesNotMatch(html, /LEGACY_ROLE|LEGACY_PAY|Historical hiring data is not available/);
    if (state === 'fresh' || state === 'unknown-bounds') {
      assert.match(html, /Where the demand is\./); assert.match(html, /3 labelled · 3 unlabelled/);
      assert.match(html, /Software Engineering/); assert.match(html, /Data &amp; AI/);
      assert.match(html, /5 \/ 6 listings report pay/);
      assert.match(html, /companyReport/); assert.doesNotMatch(html, /companySourceReport/);
    } else assert.doesNotMatch(html, /Software Engineering|listings report pay/);
    // Pay per role comes only from the report's annual ranges per role, which these reports do not carry.
    assert.doesNotMatch(html, /The pay on paper\.|USD 90,000|USD 90k/);
    if (state === 'empty') assert.match(html, /No recent data/);
    if (state === 'source-only') assert.doesNotMatch(html, /Where the demand is\.|No recent data/);
  }
});


test('public company reads fail closed without trusted ingress while independent landing and policies stay available', async () => {
  let calls = 0;
  const handle = createPublicHandler(() => { calls++; throw new Error('Must not fetch'); });
  for (const [binding, address] of [[undefined, clientAddress], ['A'.repeat(42) + 'B', clientAddress], [ingressSecret, undefined], [ingressSecret, '203.0.113.25, 198.51.100.2']]) {
    const headers = new Headers({ 'X-Justup-Ingress': ingressSecret, 'X-Justup-Client-IP': clientAddress });
    if (address !== undefined) headers.set('CF-Connecting-IP', address);
    const env = { ...environment(), API_INGRESS_SECRET: binding };
    for (const path of ['/companies', '/companies/public-corp']) {
      const result = await handle(new Request(origin + path, { headers }), env);
      assert.equal(result.status, 503);
      const html = await result.text(); assert.doesNotMatch(html, /AAAAAAAAAA|203\.0\.113|198\.51\.100/);
    }
    for (const path of ['/', '/privacy.html', '/usage.html']) assert.equal((await handle(new Request(origin + path), env)).status, 200);
  }
  assert.equal(calls, 0);
});
test('public source redirects are not followed with private ingress credentials', async () => {
  let calls = 0;
  const result = await createPublicHandler(async (target, options) => {
    calls++; assert.equal(new URL(target).origin, 'https://fixed-api.test');
    assert.equal(options.redirect, 'manual'); assert.equal(options.headers.get('X-Justup-Ingress'), ingressSecret);
    return new Response(null, { status: 302, headers: { Location: 'https://foreign.example/private' } });
  })(request('/companies'), environment());
  assert.equal(result.status, 503); assert.equal(calls, 1);
  assert.equal(result.headers.get('Location'), null);
});

test('direct GET and HEAD public metadata remains route-specific, indexed or not, without indexing errors or private input', async () => {
  const handle = createPublicHandler(target => {
    const path = new URL(target).pathname;
    if (path.endsWith('/missing')) return json({}, 404);
    if (path.endsWith('/unavailable')) return json({}, 503);
    return json(path.endsWith('/companies') ? { items: [company], nextCursor: null, total: 1, monitoring: 0 } : path.endsWith('/report') ? {} : company);
  });
  for (const indexing of [false, true]) {
    const env = environment(indexing);
    for (const [path, title, description, status] of [
      ['/', 'Fresh jobs. Clear sources.', 'Find fresh jobs first observed', 200],
      ['/companies', 'Company catalogue', 'Browse the companies included', 200],
      ['/companies/public-corp', 'Public &amp; Co — Hiring report', 'Public &amp; Co: Public company description.', 200],
      ['/companies/missing', 'Page not found', 'Page not found', 404],
      ['/companies/unavailable', 'Coverage temporarily unavailable', 'Coverage temporarily unavailable', 503],
      ['/unknown', 'Page not found', 'Page not found', 404],
    ]) {
      const get = await handle(request(path), env); assert.equal(get.status, status);
      const html = await get.text();
      assert.ok(html.includes(`<title>${title} — Justup</title>`));
      assert.ok(html.includes(`<meta name="description" content="${description}`));
      assert.ok(html.includes(`<link rel="canonical" href="${origin}${path}">`));
      assert.doesNotMatch(html, /PRIVATE_|MODEL_CANARY|csrfToken|savedSearches/);
      // In the page as in the header; the browser leaves the rule of the whole site alone.
      assert.equal(/<meta name="robots"[^>]*>/.exec(html)?.[0], !indexing ? '<meta name="robots" data-site content="noindex,nofollow">' : status === 404 ? '<meta name="robots" content="noindex,follow">' : undefined);
      if (!indexing || status === 404) assert.match(get.headers.get('X-Robots-Tag'), /noindex/);
      else assert.equal(get.headers.get('X-Robots-Tag'), null);
      const head = await handle(new Request(origin + path, { method: 'HEAD', headers: request(path).headers }), env);
      assert.equal(head.status, status); assert.equal(await head.text(), '');
      for (const name of ['X-Robots-Tag', 'Content-Type', 'Cache-Control']) assert.equal(head.headers.get(name), get.headers.get(name));
    }
    for (const path of ['/?q=PRIVATE_QUERY', '/companies/public-corp?search=PRIVATE_SEARCH', '/companies?private=PRIVATE_ACCOUNT']) {
      const response = await handle(request(path), env);
      assert.equal(response.status, 308); assert.match(response.headers.get('X-Robots-Tag'), /noindex/);
      assert.doesNotMatch(response.headers.get('Location'), /PRIVATE_/);
    }
  }
});
