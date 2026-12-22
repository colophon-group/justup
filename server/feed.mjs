// Public projections and time/access filtering for the swept job feed.
// Pages, companies and single postings are read by index; every read applies the
// source window, the reader's access and the freshness gate, then publicJob.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createCursors } from './cursors.mjs';
import { DAY_MS, SOURCE_WINDOW_MS, problem } from './store.mjs';
import { initializeCompanyIdentities,canonicalCompanyId,sourceCompanyIds } from './company-identities.mjs';
import {initializeCompanyProgress,createCompanyProgress} from './company-progress.mjs';

export function publicJob(job) {
  return {
    id: job.id, title: job.title, company: { id: job.companyId, name: job.companyName, logoUrl: null },
    sourceUrl: job.sourceUrl, firstObserved: job.firstObserved,
    locations: job.locations.map((l) => ({ name: l.name, workplace: l.workplace })),
    employmentTypes: job.employmentTypes, postingLanguages: job.locales,
    seniority: job.seniority, salary: job.salary,
  };
}
const HOUR_MS = 3_600_000;
export const STALE_LISTINGS = 'Listings are out of date. Results return with the next update.';
export const SWEEP_TTL_MS = 3 * HOUR_MS;
export const SOURCE_TTL_MS = 12 * HOUR_MS;
// Results are current while the last successful sweep is recent and the source
// itself still moves: a sweep of a stalled source "succeeds" with old data.
export function sweepCoverage(run, at, { sweepTtlMs = SWEEP_TTL_MS, sourceTtlMs = SOURCE_TTL_MS } = {}) {
  const verifiedAt = run?.finished_at ?? null;
  const stale = verifiedAt == null || verifiedAt > at || at - verifiedAt >= sweepTtlMs
    || run.newest_source_at == null || at - run.newest_source_at >= sourceTtlMs;
  const coverage = { kind: 'imported_snapshot', verifiedAt: verifiedAt == null ? null : new Date(verifiedAt).toISOString(), stale };
  if (stale) return { ...coverage, state: 'import_unavailable', description: STALE_LISTINGS };
  // Coverage is complete when the sweep shows every posting the source found in the window.
  return run.found != null && run.seen >= run.found ? coverage : { ...coverage, state: 'limited_coverage' };
}
export function createFeed({ db, now = Date.now, cursorSecret = randomBytes(32), sweepTtlMs = SWEEP_TTL_MS, sourceTtlMs = SOURCE_TTL_MS, cursorTtlMs = 10 * 60_000 }) {
  const window = (value, max) => Number.isSafeInteger(value) && value >= 1 && value <= max;
  if (!db || !window(sweepTtlMs, DAY_MS) || !window(sourceTtlMs, 7 * DAY_MS) || !window(cursorTtlMs, DAY_MS)) throw new TypeError('Invalid feed configuration.');
  const cursors = createCursors({ secret: cursorSecret, now, ttlMs: cursorTtlMs });
  db.exec('CREATE TABLE IF NOT EXISTS justup_requested_companies(id TEXT PRIMARY KEY,domain TEXT NOT NULL UNIQUE,data_json TEXT NOT NULL) STRICT');
  initializeCompanyIdentities(db);
  const canonicalId=id=>canonicalCompanyId(db,id);
  initializeCompanyProgress(db);
  const setup=createCompanyProgress({db,canonicalCompanyId:canonicalId,now});
  const latest = () => db.prepare("SELECT * FROM justup_ingest_runs WHERE status='succeeded' ORDER BY id DESC LIMIT 1").get() ?? null;
  const generation = () => latest()?.generation ?? null;
  const access = (viewer) => viewer?.account?.id && viewer.access?.fullAccess === true ? 'account' : 'guest';
  const coverageAt = (at, run = latest()) => sweepCoverage(run, at, { sweepTtlMs, sourceTtlMs });
  const coverage = () => coverageAt(now());
  function ingestStatus() {
    const row = (status) => db.prepare(`SELECT * FROM justup_ingest_runs ${status ? 'WHERE status=?' : ''} ORDER BY id DESC LIMIT 1`).get(...(status ? [status] : [])) ?? null;
    const iso = (value) => value == null ? null : new Date(value).toISOString();
    const run = (r) => r && { status: r.status, startedAt: iso(r.started_at), finishedAt: iso(r.finished_at), error: r.error,
      found: r.found, seen: r.seen, new: r.new, updated: r.updated, closed: r.closed, failed: r.failed, newestSourceAt: iso(r.newest_source_at) };
    return { lastRun: run(row()), lastSuccess: run(row('succeeded')) };
  }
  // First-observation bounds of the postings one reader may see.
  const bounds = (viewer, at) => ({ lower: at - SOURCE_WINDOW_MS, upper: at - (access(viewer) === 'guest' ? 2 * DAY_MS : 0) });
  const SHOWN = 'listed=1 AND first_seen_at>=$lower AND first_seen_at<=$upper';
  const ORDER = 'ORDER BY first_seen_at DESC,id';
  // Each read names its index: with statistics from another store size SQLite
  // can prefer the feed-order index and walk the whole window.
  const BY_COMPANY = 'INDEXED BY justup_jobs_company', BY_ID = 'INDEXED BY sqlite_autoindex_justup_jobs_1';
  const storedJob = (row) => ({ ...JSON.parse(row.data_json), companyId: canonicalId(row.company_id) });
  // At most `limit` postings in feed order, after `position` when one is given:
  // of the whole window, or of the given source companies.
  function pageRows(viewer, at, { position, sources, limit }) {
    const visible = bounds(viewer, at), first = position?.first ?? visible.upper + 1;
    const values = { lower: visible.lower, upper: Math.min(visible.upper, first), first, id: position?.id ?? '', limit };
    const shown = `${SHOWN} AND (first_seen_at<$first OR id>$id)`;
    const rows = sources
      ? db.prepare(`SELECT j.company_id,j.data_json FROM json_each($sources) s CROSS JOIN justup_jobs j ${BY_ID} ON j.id IN
          (SELECT id FROM justup_jobs ${BY_COMPANY} WHERE company_id=s.value AND ${shown} ${ORDER} LIMIT $limit)
          ORDER BY j.first_seen_at DESC,j.id LIMIT $limit`).all({ ...values, sources: JSON.stringify(sources) })
      : db.prepare(`SELECT company_id,data_json FROM justup_jobs INDEXED BY justup_jobs_listed WHERE ${shown} ${ORDER} LIMIT $limit`).all(values);
    return rows.map(storedJob);
  }
  // Every posting of one public company this reader may see, in feed order.
  function companyJobs(companyId, { viewer = null } = {}) {
    const at = now();
    if (coverageAt(at).stale) return [];
    return db.prepare(`SELECT data_json FROM justup_jobs ${BY_COMPANY} WHERE company_id IN (SELECT value FROM json_each($sources)) AND ${SHOWN} ${ORDER}`)
      .all({ ...bounds(viewer, at), sources: JSON.stringify(sourceCompanyIds(db, [companyId])) }).map((row) => ({ ...JSON.parse(row.data_json), companyId }));
  }
  // Which of these postings this reader may see.
  function visibleIds(ids, { viewer = null } = {}) {
    const at = now();
    if (coverageAt(at).stale) return new Set();
    return new Set(db.prepare(`SELECT id FROM justup_jobs ${BY_ID} WHERE id IN (SELECT value FROM json_each($ids)) AND ${SHOWN}`)
      .all({ ...bounds(viewer, at), ids: JSON.stringify(ids) }).map((row) => row.id));
  }
  // A job is eligible while it is listed: open, and returned by the latest
  // successful sweep. A job missing from that sweep has no invented closure.
  function eligibleAt(viewer, at, restrictedLatest=false) {
    if (coverageAt(at).stale) return [];
    const upper = restrictedLatest?at:at - (access(viewer) === 'guest' ? 2 * DAY_MS : 0);
    const lower=at-(restrictedLatest?2:14)*DAY_MS;
    return db.prepare(`SELECT * FROM justup_jobs WHERE listed=1 AND first_seen_at${restrictedLatest?'>':'>='}? AND first_seen_at<=?
      ORDER BY first_seen_at DESC, id ASC`).all(lower, upper)
      .map((r) => ({ ...JSON.parse(r.data_json), companyId:canonicalId(r.company_id),bodyText: r.body_text, evidenceHash: r.evidence_hash }));
  }
  const eligibleJobs = ({ viewer = null } = {}) => eligibleAt(viewer, now());
  function list({ viewer = null, cursor = null, limit = 12 } = {}, company = null) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw problem('invalid_limit');
    const at = now(), currentCoverage = coverageAt(at);
    const companyId = company?.id ?? null;
    const sourceIds = company ? setup.positionSources(companyId, at) : [];
    const companyScope = company ? createHash('sha256').update(JSON.stringify(sourceIds)).digest('hex') : null;
    // The position is the last row served, whatever a sweep added or withdrew since.
    const scope = { access: access(viewer), companyId, companyScope }, from = cursor == null ? null : cursors.read(cursor, 'jobs', scope);
    if (currentCoverage.stale) return { asOf: new Date(at).toISOString(), items: [],
      continuation: { cursor, state: 'paused', retryAfterMs: 5000 }, ai: { status: 'not_required' }, coverage: currentCoverage };
    const matches = pageRows(viewer, at, { position: from?.position, limit: limit + 1, sources: company && sourceCompanyIds(db, [companyId, ...sourceIds]) });
    const page = matches.slice(0, limit), last = page.at(-1), more = matches.length > limit;
    const items = page.map(job => publicJob(company && job.companyId !== companyId
      ? {...job, companyId, companyName:company.name} : job));
    return { asOf: new Date(at).toISOString(), items, continuation: {
      cursor: more ? cursors.issue('jobs', scope, { first: Date.parse(last.firstObserved), id: last.id }, from?.createdAt ?? at) : null,
      state: more ? 'open' : 'exhausted', retryAfterMs: null,
    }, ai: { status: 'not_required' }, coverage: currentCoverage };
  }
  function companyDto(source,readSetup=setup.publicSnapshot) {
    const id=canonicalId(source.id),requested=db.prepare('SELECT data_json FROM justup_requested_companies WHERE id=?').get(id);
    const known=requested?JSON.parse(requested.data_json):null;
    return { id, name:known?.name??source.name, slug: source.slug, logoUrl: null,
      websiteUrl:known?.websiteUrl??null, coverage: { state: 'imported_snapshot' }, setup:readSetup(id), history: null,
      evidence: [...(known?.evidence??[]),{ source: 'jobseek_public', url: typeof source.slug === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(source.slug)
        ? `https://jseek.co/en/company/${source.slug}` : 'https://jseek.co/' }] };
  }
  function catalogue() {
    const found = new Map(),readSetup=setup.publicReader();
    for (const source of db.prepare('SELECT * FROM justup_companies ORDER BY newest_posting_at DESC, id').all()) {
      const id=canonicalId(source.id);
      if (!found.has(id)) found.set(id,companyDto(source,readSetup));
    }
    for(const row of db.prepare('SELECT data_json FROM justup_requested_companies').all()) {
      const company=JSON.parse(row.data_json);
      if(!found.has(company.id))found.set(company.id,{...company,setup:readSetup(company.id)});
    }
    return [...found.values()].sort((a, b) => a.name.localeCompare(b.name, 'en') || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }
  function companyPage({ q = '', cursor = null, limit = 20, privateScope = null } = {}) {
    if (typeof q !== 'string' || q.length > 100 || /[\u0000-\u001f\u007f]/u.test(q)) throw problem('invalid_query');
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw problem('invalid_limit');
    const needle = q.trim().toLocaleLowerCase('en'), all = catalogue(), at = now();
    // Accepted public identities can change between imports. Bind the cursor to
    // both the import and the allowlisted catalogue, never to account state.
    const generation = createHash('sha256').update(JSON.stringify([latest()?.generation ?? null, all])).digest('hex');
    const kind = privateScope ? `companies:${privateScope.view}:${privateScope.ownerId}` : 'companies';
    const membership = privateScope ? new Set(privateScope.companyIds.map(canonicalId)) : null;
    const membershipGeneration = membership ? createHash('sha256').update(JSON.stringify([...membership].sort())).digest('hex') : null;
    const scope = { generation, membershipGeneration, q: needle }, from = cursor == null ? null : cursors.read(cursor, kind, scope);
    const matching = all.filter(company => (!membership || membership.has(company.id)) && company.name.toLocaleLowerCase('en').includes(needle));
    const start = from ? matching.findIndex(company => company.id === from.position.id) + 1 : 0;
    if (from && !start) throw problem('invalid_cursor');
    const items = matching.slice(start, start + limit), more = matching.length > start + limit;
    return { items, coverage: coverageAt(at), nextCursor: more ? cursors.issue(kind, scope, { id: items.at(-1).id }, from?.createdAt ?? at) : null };
  }
  const companies = ({q='',cursor=null,limit=20}={}) => companyPage({q,cursor,limit});
  function accountCompanies({ownerId,view,companyIds,...options}) {
    if(typeof ownerId!=='string'||!ownerId||!['followed','requested'].includes(view)||!Array.isArray(companyIds))throw problem('invalid_input');
    return companyPage({...options,privateScope:{ownerId,view,companyIds}});
  }
  function company(id) {
    id=canonicalId(id);
    const source = db.prepare('SELECT * FROM justup_companies WHERE id=? OR id IN (SELECT source_company_id FROM justup_company_aliases WHERE company_id=?) ORDER BY newest_posting_at DESC, id LIMIT 1').get(id,id);
    if(source)return companyDto(source);
    const requested=db.prepare('SELECT data_json FROM justup_requested_companies WHERE id=?').get(id);
    if(!requested)throw problem('not_found',404,'Not found.');
    return {...JSON.parse(requested.data_json),setup:setup.publicSnapshot(id)};
  }
  function publishCompany(candidate) {
    if(candidate.companyId)return company(candidate.companyId).id;
    // A confirmed catalogue ID establishes reuse. Names and official hosts do
    // not bind a newly researched request to any imported source identity.
    if(!candidate.domain)throw problem('preview_conflict',409);
    const prior=db.prepare('SELECT id,data_json FROM justup_requested_companies WHERE domain=?').get(candidate.domain);
    if(prior){
      const known=JSON.parse(prior.data_json),fold=value=>value.normalize('NFKC').trim().toLocaleLowerCase('en');
      if(fold(known.name)!==fold(candidate.name)||known.websiteUrl!==candidate.websiteUrl)throw problem('preview_conflict',409);
      return prior.id;
    }
    const id=randomUUID(),value={id,name:candidate.name,slug:null,logoUrl:null,websiteUrl:candidate.websiteUrl,
      coverage:{state:'requested'},history:null,evidence:candidate.evidenceUrls.map(url=>({source:'company_request',url}))};
    db.prepare('INSERT INTO justup_requested_companies VALUES(?,?,?)').run(id,candidate.domain,JSON.stringify(value));return id;
  }
  const companyPositions = (id, options) => list(options,company(id));
  return { cursors, list, companies, accountCompanies, company, companyPositions, publishCompany,companySetup:setup.snapshot,ensureCompanySetup:setup.ensure,canonicalCompanyId:canonicalId, requestedCompanies:()=>db.prepare('SELECT data_json FROM justup_requested_companies ORDER BY id').all().map(r=>JSON.parse(r.data_json)), coverage, ingestStatus, companyJobs, visibleIds, eligibleJobs, restrictedLatestJobs:()=>eligibleAt(null,now(),true), publicJob, generation };
}
