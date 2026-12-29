// Frontend edge boundary. Read when changing public routing, privacy headers or API streaming.
import { checkPerson, PERSON_CHECK_HEADER } from './person-check.mjs';

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Strict-Transport-Security': 'max-age=86400',
  'Content-Security-Policy': "default-src 'self'; script-src 'self' https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'",
};
const HOP_HEADERS = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade'];
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

const PRIVATE_ROBOTS = 'noindex, nofollow, noarchive';
// Cloudflare serves these files itself, which costs no Worker request. This Worker sees such a path only when the file does
// not exist. Vite names every file under /assets/ by its content, so a browser may keep it for good; a font has a stable
// name and is revalidated on each load.
const FIXED_FILES = { '/assets/*': 'public, max-age=31536000, immutable', '/fonts/*': 'no-cache' };
const CDN_HEADERS = { 'CDN-Cache-Control': 'no-store', 'Cloudflare-CDN-Cache-Control': 'no-store' };
// The paths for which Cloudflare asks this Worker although a file is there: every file that is not a fixed one. A path without
// a file comes to the Worker anyway. The opposite, `/*` without the fixed ones, would answer a missing file with their headers,
// and a browser would keep that 404 for a year.
export const workerFirst = paths => ['/', ...paths.map(path => `/${path}`).filter(path => !fixedFileHeaders(path))];
// What a browser gets with a fixed file, or null for a path that this Worker answers.
export function fixedFileHeaders(path) {
  const pattern = Object.keys(FIXED_FILES).find(name => path.startsWith(name.slice(0, -1)));
  return pattern ? { ...SECURITY_HEADERS, 'X-Robots-Tag': PRIVATE_ROBOTS, 'Cache-Control': FIXED_FILES[pattern] } : null;
}
// The same as the `_headers` file that Cloudflare reads.
export const headersFile = () => Object.keys(FIXED_FILES).map(pattern =>
  `${pattern}\n${Object.entries({ ...fixedFileHeaders(pattern), ...CDN_HEADERS }).map(([name, value]) => `  ${name}: ${value}\n`).join('')}`).join('\n');
const NOTICE = /^\/(?:privacy|usage)(?:\.(?:de|fr|it|es))?\.html$/;
// What a page tells search engines. INDEXING=allowed is the site's own switch (site.json); without it nothing is
// indexed. `own` is the page's own rule. An outage has none: it is no reason to leave a search index.
const pageRobots = (env, status, own = null) => env.INDEXING !== 'allowed' ? PRIVATE_ROBOTS
  : status >= 500 ? null : status === 200 || status === 304 ? own : PRIVATE_ROBOTS;

export function httpsOrigin(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('Expected an HTTPS origin');
  return url.origin;
}

// Only the incoming Cloudflare address is trusted here, before a subrequest can
// replace platform headers. The API authenticates these two private headers.
export function trustedIngressHeaders(request, env) {
  const secret = env.API_INGRESS_SECRET;
  if (typeof secret !== 'string' || !/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(secret)) throw new Error('Trusted ingress unavailable');
  const address = request.headers.get('CF-Connecting-IP');
  if (typeof address !== 'string' || address.length > 45 || !validClientAddress(address)) throw new Error('Trusted ingress unavailable');
  return new Headers({ 'X-Justup-Ingress': secret, 'X-Justup-Client-IP': address });
}

function validClientAddress(value) {
  if (/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(value)) return value.split('.').every(part => Number(part) <= 255);
  if (!value.includes(':') || !/^[0-9a-f:.]+$/i.test(value)) return false;
  try { return new URL(`https://[${value}]/`).hostname.startsWith('['); } catch { return false; }
}

function response(body, status, headers = {}, privateResponse = false, robots = PRIVATE_ROBOTS) {
  const result = new Headers(headers);
  result.delete('X-Justup-Ingress');
  result.delete('X-Justup-Client-IP');
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) result.set(key, value);
  if (robots === null) result.delete('X-Robots-Tag');
  else result.set('X-Robots-Tag', robots);
  result.set('Cache-Control', privateResponse ? 'private, no-store, max-age=0' : 'no-cache');
  for (const [key, value] of Object.entries(CDN_HEADERS)) result.set(key, value);
  if (privateResponse) {
    result.delete('etag');
    result.delete('last-modified');
    result.set('Pragma', 'no-cache');
    result.set('Expires', '0');
  }
  return new Response(body, { status, headers: result });
}

function unavailable(code = 'dependency_unavailable', status = 503, robots = PRIVATE_ROBOTS) {
  return response(JSON.stringify({ error: { code, message: status === 403 ? 'This request is not allowed.' : 'The service is unavailable. Please try again.', requestId: crypto.randomUUID(), retryAfter: 30 } }), status, { 'Content-Type': 'application/json', 'Retry-After': '30' }, true, robots);
}

export function createHandler(fetchUpstream = globalThis.fetch, renderPublicDocument) {
  return async function handle(request, env) {
    const url = new URL(request.url);
    const mode = env.DEPLOYMENT_MODE;
    if (!['preview', 'production'].includes(mode)) return unavailable('deployment_mode_unavailable');
    let publicOrigin;
    try { publicOrigin = httpsOrigin(env.PUBLIC_ORIGIN); } catch { return unavailable(); }
    // An earlier address of the site sends readers on to the same page. A 301 that may not be stored, so that the site can move back.
    if ((env.FORMER_HOSTS ?? '').split(' ').includes(url.host)) {
      if (!['GET', 'HEAD'].includes(request.method) || /^\/(?:api|__release)(?:\/|$)/.test(url.pathname)) return unavailable('origin_not_allowed', 403);
      return response(null, 301, { Location: `${publicOrigin}${url.pathname}${url.search}` }, true);
    }
    // A plain http:// link to this host leads to the same address over HTTPS. The path and query stay as sent.
    if (url.protocol === 'http:' && url.host === new URL(publicOrigin).host && ['GET', 'HEAD'].includes(request.method)) {
      return response(null, 308, { Location: `${publicOrigin}${url.pathname}${url.search}` }, true);
    }
    // Do not expose the service through alternate workers.dev/version hostnames.
    if (url.origin !== publicOrigin) return unavailable('origin_not_allowed', 403);
    if (url.pathname === '/__release/version') {
      if (!['GET', 'HEAD'].includes(request.method)) return response(null, 405, { Allow: 'GET, HEAD' }, true);
      try {
        const release = JSON.parse(env.RELEASE_JSON);
        const keys = ['sourceSha', 'treeSha', 'assetsSha256', 'workerSha256', 'artifactSha256'];
        const identity = Object.fromEntries(keys.map(key => {
          if (!/^[a-f0-9]{40,64}$/.test(release[key])) throw new Error('Missing identity');
          return [key, release[key]];
        }));
        if (!/^[a-f0-9]{64}$/.test(env.RUNTIME_CONFIG_SHA256)) throw new Error('Missing config identity');
        return response(request.method === 'HEAD' ? null : JSON.stringify({ ...identity, runtimeConfigSha256: env.RUNTIME_CONFIG_SHA256, apiPrefix: '/api/v1', deploymentMode: mode }), 200, { 'Content-Type': 'application/json' }, true);
      } catch { return unavailable('release_identity_unavailable'); }
    }
    // Pages are never disallowed here: a crawler that may not read a page does not see its noindex.
    if (url.pathname === '/robots.txt') return response('User-agent: *\nDisallow: /api/\nDisallow: /__release/\n', 200, { 'Content-Type': 'text/plain' }, false, null);
    if (url.pathname === '/api/v1' || url.pathname.startsWith('/api/v1/')) {
      let apiOrigin;
      try { apiOrigin = httpsOrigin(env.API_ORIGIN); } catch { return unavailable(); }
      // Backend still validates CSRF tokens and entitlement. Reject a foreign browser origin early.
      const origin = request.headers.get('Origin');
      if (origin && origin !== publicOrigin) return unavailable('origin_not_allowed', 403);
      // Only this signed provider endpoint is server-to-server; the API verifies its raw body.
      const signedWebhook = request.method === 'POST' && url.pathname === '/api/v1/billing/stripe/webhook';
      if (!SAFE_METHODS.has(request.method) && origin !== publicOrigin && !signedWebhook) return unavailable('origin_required', 403);
      // This request-only presentation hint is accepted only on the private same-origin API boundary.
      // Repeated headers are combined by Fetch into a comma-separated value and fail this exact check.
      const explicitLocale = request.headers.get('X-Justup-Locale');
      if (explicitLocale !== null && !/^(?:en|de|fr|it|es)$/.test(explicitLocale)) return response(JSON.stringify({ error: { code: 'invalid_locale', message: 'Choose a supported interface language.', requestId: crypto.randomUUID() } }), 400, { 'Content-Type': 'application/json' }, true);
      // The API believes `X-Justup-` headers, so none from outside goes on but these two, each with a known value: the language
      // that the site asks for, checked above, and the name of a program that watches the site, by which each sees the other.
      const watcher = ['outside', 'host'].includes(request.headers.get('X-Justup-Check'));
      const headers = new Headers(request.headers);
      for (const key of [...headers.keys()]) {
        if (HOP_HEADERS.includes(key.toLowerCase()) || /^(?:forwarded|x-forwarded-|cf-|x-real-ip|host$|x-justup-(?!locale$|check$))/i.test(key) || key.toLowerCase() === 'x-justup-check' && !watcher) headers.delete(key);
      }
      headers.delete('If-None-Match');
      headers.delete('If-Modified-Since');
      headers.set('X-Forwarded-Proto', 'https');
      headers.set('X-Forwarded-Host', url.host);
      headers.set('Cache-Control', 'no-store');
      try {
        if (apiOrigin === publicOrigin) throw new Error('Invalid upstream origin');
        for (const [key, value] of trustedIngressHeaders(request, env)) headers.set(key, value);
        const person = await checkPerson(request, url.pathname, env, fetchUpstream);
        if (person.body === null) return response(JSON.stringify({ error: { code: 'invalid_json', message: 'Send a bounded JSON object.', requestId: crypto.randomUUID() } }), 400, { 'Content-Type': 'application/json' }, true);
        // The length of what was read, whatever the sender claimed.
        if (person.body) headers.set('Content-Length', String(person.body.byteLength));
        if (person.header) headers.set(PERSON_CHECK_HEADER, person.header);
        const target = new URL(apiOrigin);
        target.pathname = url.pathname;
        target.search = url.search;
        const upstream = await fetchUpstream(target.href, {
          method: request.method, headers,
          body: ['GET', 'HEAD'].includes(request.method) ? undefined : person.body ?? request.body,
          duplex: 'half', redirect: 'manual', signal: request.signal,
          cache: 'no-store',
        });
        const outgoing = new Headers(upstream.headers);
        for (const key of HOP_HEADERS) outgoing.delete(key);
        // Backend emits relative or public-origin redirects, including provider callbacks.
        const location = outgoing.get('Location');
        if (location) {
          const redirect = new URL(location, publicOrigin);
          if (redirect.origin === apiOrigin) return unavailable('invalid_upstream_redirect');
        }
        // Body passes through untouched: SSE is never collected or buffered here.
        return response(upstream.body, upstream.status, outgoing, true);
      } catch { return unavailable(); }
    }
    if (!['GET', 'HEAD'].includes(request.method)) return response(null, 405, { Allow: 'GET, HEAD' }, true);
    if (!/\.[^/]+$/.test(url.pathname) || /^\/(?:[a-z]{2}\/)?companies(?:\/|$)/.test(url.pathname)) {
      if (!renderPublicDocument) return unavailable('public_renderer_unavailable');
      const failed = code => unavailable(code, 503, pageRobots(env, 503));
      try {
        const templateUrl = new URL('/index.html', publicOrigin);
        const template = await env.ASSETS.fetch(new Request(templateUrl));
        if (template.status !== 200) return failed('document_template_unavailable');
        const rendered = await renderPublicDocument(request, env, await template.text(), fetchUpstream);
        return response(request.method === 'HEAD' ? null : rendered.body, rendered.status, rendered.headers, true, pageRobots(env, rendered.status, rendered.headers.get('X-Robots-Tag')));
      } catch { return failed('public_document_unavailable'); }
    }
    const notice = NOTICE.test(url.pathname);
    try {
      const assetUrl = new URL(request.url);
      if (assetUrl.pathname === '/') assetUrl.pathname = '/index.html';
      const asset = await env.ASSETS.fetch(new Request(assetUrl, request));
      // A 304 keeps the validator and caching of the file it confirms.
      const served = asset.ok || asset.status === 304;
      // While nothing is indexed, a notice has no validator: a 304 would keep the noindex a crawler stored.
      if (notice) return response(asset.body, asset.status, asset.headers, !served || env.INDEXING !== 'allowed', pageRobots(env, asset.status));
      return response(asset.body, asset.status, asset.headers, !served);
    } catch { return unavailable('dependency_unavailable', 503, notice ? pageRobots(env, 503) : PRIVATE_ROBOTS); }
  };
}
export default { fetch: createHandler() };
