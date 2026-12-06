// A fake public job source for ingest tests: the key endpoint, the search
// host and the description host behind one injected fetch. Nothing here
// opens a socket.
export const FAKE_SOURCE = Object.freeze({
  keyUrl: 'https://key.source.test/api/typesense-key',
  searchOrigin: 'https://search.source.test',
  assetOrigin: 'https://assets.source.test',
});

export function sourceDocument(id, firstSeenMs, fields = {}) {
  return { id, company_id: 'company-1', company_name: 'Example', company_slug: 'example', title: `Engineer ${id}`,
    source_url: `https://employer.example/jobs/${id}`, is_active: true, has_content: true, tdm_reserved: false,
    first_seen_at: Math.floor(firstSeenMs / 1000), last_seen_at: Math.floor(firstSeenMs / 1000), locales: ['en'],
    location_direct_ids: [2657896], location_names: ['Zurich'], location_types: ['onsite'], location_geo_types: ['city'],
    employment_type: ['full_time'], ...fields };
}

function matches(filter, document) {
  const ids = /^id:=\[(.*)\]$/u.exec(filter);
  if (ids) return ids[1].split(',').map((value) => value.slice(1, -1)).includes(document.id);
  const lower = Number(/first_seen_at:>=(\d+)/u.exec(filter)[1]), upper = Number(/first_seen_at:<=(\d+)/u.exec(filter)[1]);
  return document.is_active === true && document.has_content === true && document.tdm_reserved !== true
    && document.first_seen_at >= lower && document.first_seen_at <= upper;
}

// `jobs` and `companies` are mutable. Without `companies`, the company index
// holds one row ({id, name, slug}) per company of the current jobs. `fail(kind, call)` may return a Response
// or throw to inject a failure for one request; `headers(kind, call)` adds
// response headers (such as rate-limit fields) to a successful response;
// `page(search, result)` may rewrite a search result before it is sent.
export function createFakeSource({ jobs = [], companies = null, bodies = {}, apiKey = 'public-scoped-key', key = {} } = {}) {
  const source = { jobs, companies, bodies, calls: { key: 0, search: [], body: [] }, fail: () => null, headers: () => ({}), page: (search, result) => result };
  const json = (value, headers) => new Response(JSON.stringify(value), { status: 200, headers: { 'Content-Type': 'application/json', ...headers } });
  source.fetch = async (input, init = {}) => {
    const url = new URL(input);
    if (init.redirect !== 'error' || !init.signal) throw new Error('Unsafe fake request options.');
    if (url.href === FAKE_SOURCE.keyUrl) {
      source.calls.key++;
      const injected = await source.fail('key', source.calls.key);
      if (injected) return injected;
      return json({ host: 'search.source.test', protocol: 'https', port: 443, apiKey: `${apiKey}-${source.calls.key}`, ...key }, source.headers('key', source.calls.key));
    }
    if (url.origin === FAKE_SOURCE.searchOrigin && url.pathname === '/multi_search' && init.method === 'POST') {
      const { searches: [search] } = JSON.parse(init.body);
      source.calls.search.push({ search, key: init.headers['X-TYPESENSE-API-KEY'] });
      const injected = await source.fail('search', source.calls.search.length, search);
      if (injected) return injected;
      const collection = search.collection !== 'company' ? source.jobs : source.companies ?? [...new Map(source.jobs.map((job) =>
        [job.company_id, { id: job.company_id, name: job.company_name, slug: job.company_slug }])).values()];
      const found = collection.filter((document) => matches(search.filter_by, document));
      if (search.sort_by === 'first_seen_at:desc') found.sort((a, b) => b.first_seen_at - a.first_seen_at);
      const page = search.page ?? 1, perPage = search.per_page;
      const fields = search.include_fields.split(',');
      const hits = found.slice((page - 1) * perPage, page * perPage)
        .map((document) => ({ document: Object.fromEntries(Object.entries(document).filter(([name]) => fields.includes(name))) }));
      return json({ results: [source.page(search, { found: found.length, page, hits })] }, source.headers('search', source.calls.search.length));
    }
    const body = /^\/job\/([^/]+)\/([^/]+)\/latest\.html$/u.exec(url.pathname);
    if (url.origin === FAKE_SOURCE.assetOrigin && body) {
      source.calls.body.push(decodeURIComponent(body[1]));
      const injected = await source.fail('body', source.calls.body.length, decodeURIComponent(body[1]));
      if (injected) return injected;
      const html = source.bodies[decodeURIComponent(body[1])];
      return html == null ? new Response('missing', { status: 404 }) : new Response(html, { status: 200, headers: source.headers('body', source.calls.body.length) });
    }
    throw new Error(`Unexpected fake source request ${url.href}`);
  };
  return source;
}
