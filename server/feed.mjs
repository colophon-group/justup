// Public projections and time/access filtering for the swept job feed.
// Pages, companies and single postings are read by index; every read applies the
// source window, the reader's access and the freshness gate, then publicJob.
import { createHash, randomBytes } from 'node:crypto';
import { createCursors } from './cursors.mjs';
import { DAY_MS, SOURCE_WINDOW_MS, problem } from './store.mjs';
import { initializeCompanyIdentities,canonicalCompanyId,sourceCompanyIds } from './company-identities.mjs';
import { countMatches, searchPage } from './job-search.mjs';
import {initializeCompanyProgress,createCompanyProgress} from './company-progress.mjs';
import {initializeRequestedCompanies,createRequestedCompanies} from './requested-companies.mjs';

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
const STALE_LISTINGS = 'Listings are out of date. Results return with the next update.';
export const SWEEP_TTL_MS = 3 * HOUR_MS;
export const SOURCE_TTL_MS = 12 * HOUR_MS;
// Whether the source itself was still moving when the sweep finished. A sweep of
// a stalled source succeeds, but its listings are older than the sweep.
export const sourceWasCurrent = (run, sourceTtlMs = SOURCE_TTL_MS) =>
  run.newest_source_at != null && run.finished_at - run.newest_source_at < sourceTtlMs;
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
export function createFeed({ db, now = Date.now, cursorSecret = randomBytes(32), sweepTtlMs = SWEEP_TTL_MS, sourceTtlMs = SOURCE_TTL_MS }) {
  const window = (value, max) => Number.isSafeInteger(value) && value >= 1 && value <= max;
  if (!db || !window(sweepTtlMs, DAY_MS) || !window(sourceTtlMs, 7 * DAY_MS)) throw new TypeError('Invalid feed configuration.');
  const cursors = createCursors({ secret: cursorSecret });
  initializeCompanyIdentities(db);
  initializeCompanyProgress(db);
  initializeRequestedCompanies(db);
  const requests=createRequestedCompanies({db});
  const canonicalId=id=>canonicalCompanyId(db,requests.catalogueId(id));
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
  // One page of postings for this reader, newest first and then by ID. `read`
  // returns up to `limit` rows after `position`, the last row served, so a page
  // continues whatever a sweep added or withdrew since. The cursor is bound to
  // `scope` and the reader's access.
  function page(kind, scope, { viewer, cursor, limit }, read, project = publicJob) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw problem('invalid_limit');
    const at = now(), coverage = coverageAt(at), bound = { ...scope, access: access(viewer) };
    const position = cursor == null ? null : cursors.read(cursor, kind, bound), result = { asOf: new Date(at).toISOString(), coverage, ai: { status: 'not_required' } };
    if (coverage.stale) return { ...result, items: [], continuation: { cursor, state: 'paused', retryAfterMs: 5000 } };
    const found = read({ ...bounds(viewer, at), position, limit: limit + 1 }), shown = found.slice(0, limit), last = shown.at(-1), more = found.length > limit;
    return { ...result, items: shown.map((row) => project(storedJob(row))), continuation: {
      cursor: more ? cursors.issue(kind, bound, { first: last.first_seen_at, id: last.id }) : null, state: more ? 'open' : 'exhausted', retryAfterMs: null } };
  }
  function companyRows(sources, { lower, upper, position, limit }) {
    const first = position?.first ?? upper + 1;
    return db.prepare(`SELECT j.id,j.first_seen_at,j.company_id,j.data_json FROM json_each($sources) s CROSS JOIN justup_jobs j ${BY_ID} ON j.id IN
        (SELECT id FROM justup_jobs ${BY_COMPANY} WHERE company_id=s.value AND ${SHOWN} AND (first_seen_at<$first OR id>$id) ${ORDER} LIMIT $limit)
      ORDER BY j.first_seen_at DESC,j.id LIMIT $limit`).all({ lower, upper: Math.min(upper, first), first, id: position?.id ?? '', limit, sources: JSON.stringify(sources) });
  }
  /** One page of the postings that match a search's primary filters. `scope` names the search, its revision and owner. */
  const searchResults = (filters, { viewer = null, scope, cursor = null, limit = 12 }) => page('search', scope, { viewer, cursor, limit }, (range) => searchPage(db, filters, range));
  /** How many matches readers without full access do not see yet: those first observed in the last 48 hours. */
  function hiddenCount(filters) {
    const at = now();
    return coverageAt(at).stale ? null : countMatches(db, filters, { after: at - 2 * DAY_MS, upper: at });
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
  // When the imported listings were last brought up to date; null when the last sweep read a stalled source.
  function listingsUpdatedAt() {
    const run=latest();
    return run&&sourceWasCurrent(run,sourceTtlMs)?new Date(run.finished_at).toISOString():null;
  }
  function companyDto(source,readSetup=setup.publicSnapshot,verifiedAt=listingsUpdatedAt()) {
    const id=canonicalId(source.id),known=requests.published(id);
    // A company without a posting in the source window of that sweep has no listings to date.
    const listed=verifiedAt!==null&&Date.parse(verifiedAt)-source.newest_posting_at<=SOURCE_WINDOW_MS;
    return { id, name:known?.name??source.name, slug: source.slug, logoUrl: null,
      websiteUrl:known?.websiteUrl??null, coverage: { state: 'imported_snapshot', verifiedAt: listed?verifiedAt:null }, setup:readSetup(id), history: null,
      evidence: [{ source: 'jobseek_public', url: typeof source.slug === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(source.slug)
        ? `https://jseek.co/en/company/${source.slug}` : 'https://jseek.co/' }] };
  }
  // privateCompanies: unpublished companies of the one account that reads this page.
  function catalogue(privateCompanies=[]) {
    const found = new Map(),readSetup=setup.publicReader(),verifiedAt=listingsUpdatedAt();
    for (const source of db.prepare('SELECT * FROM justup_companies ORDER BY newest_posting_at DESC, id').all()) {
      const id=canonicalId(source.id);
      if (!found.has(id)) found.set(id,companyDto(source,readSetup,verifiedAt));
    }
    for(const company of requests.allPublished())if(!found.has(company.id))found.set(company.id,{...company,setup:readSetup(company.id)});
    for(const company of privateCompanies)if(!found.has(company.id))found.set(company.id,company);
    return [...found.values()].sort((a, b) => a.name.localeCompare(b.name, 'en') || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }
  function companyPage({ q = '', cursor = null, limit = 20, privateScope = null } = {}) {
    if (typeof q !== 'string' || q.length > 100 || /[\u0000-\u001f\u007f]/u.test(q)) throw problem('invalid_query');
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw problem('invalid_limit');
    const needle = q.trim().toLocaleLowerCase('en'), at = now();
    const all = catalogue(privateScope?.companyIds.map(id => requests.privateTo(privateScope.ownerId, canonicalId(id))).filter(Boolean));
    // Accepted public identities can change between imports. Bind the cursor to
    // both the import and the allowlisted catalogue, never to account state.
    const generation = createHash('sha256').update(JSON.stringify([latest()?.generation ?? null, all])).digest('hex');
    const kind = privateScope ? `companies:${privateScope.view}:${privateScope.ownerId}` : 'companies';
    const membership = privateScope ? new Set(privateScope.companyIds.map(canonicalId)) : null;
    const membershipGeneration = membership ? createHash('sha256').update(JSON.stringify([...membership].sort())).digest('hex') : null;
    const scope = { generation, membershipGeneration, q: needle }, position = cursor == null ? null : cursors.read(cursor, kind, scope);
    const matching = all.filter(company => (!membership || membership.has(company.id)) && company.name.toLocaleLowerCase('en').includes(needle));
    const start = position ? matching.findIndex(company => company.id === position.id) + 1 : 0;
    if (position && !start) throw problem('invalid_cursor');
    const items = matching.slice(start, start + limit), more = matching.length > start + limit;
    return { items, coverage: coverageAt(at), nextCursor: more ? cursors.issue(kind, scope, { id: items.at(-1).id }) : null };
  }
  const companies = ({q='',cursor=null,limit=20}={}) => companyPage({q,cursor,limit});
  function accountCompanies({ownerId,view,companyIds,...options}) {
    if(typeof ownerId!=='string'||!ownerId||!['followed','requested'].includes(view)||!Array.isArray(companyIds))throw problem('invalid_input');
    return companyPage({...options,privateScope:{ownerId,view,companyIds}});
  }
  function listedCompany(id) {
    id=canonicalId(id);
    const source = db.prepare('SELECT * FROM justup_companies WHERE id=? OR id IN (SELECT source_company_id FROM justup_company_aliases WHERE company_id=?) ORDER BY newest_posting_at DESC, id LIMIT 1').get(id,id);
    if(source)return companyDto(source);
    const published=requests.published(id);
    return published&&{...published,setup:setup.publicSnapshot(id)};
  }
  // A company being added answers its requesters only (ownerId). Everyone else gets the answer for a company that does not exist.
  function company(id,{ownerId=null}={}) {
    const own=listedCompany(id)??requests.privateTo(ownerId,canonicalId(id));
    if(!own)throw problem('not_found',404,'Not found.');
    return own;
  }
  // The company a confirmed candidate stands for. A confirmed catalogue ID establishes reuse. Names and
  // official hosts do not bind a newly researched request to any imported source identity.
  function requestCompany(candidate,ownerId) {
    if(candidate.companyId)return company(candidate.companyId,{ownerId}).id;
    if(!candidate.domain)throw problem('preview_conflict',409);
    return requests.join(candidate,ownerId);
  }
  /** One page of a company's postings, including those of an approved source company tracked for it. */
  function companyPositions(id, { viewer = null, cursor = null, limit = 12 }) {
    const { id: companyId, name } = company(id);
    // The position stays right when the tracked sources change, so the cursor is not bound to them.
    return page('positions', { companyId }, { viewer, cursor, limit }, (range) => companyRows(sourceCompanyIds(db, [companyId, ...setup.positionSources(companyId, now())]), range),
      (job) => publicJob(job.companyId === companyId ? job : { ...job, companyId, companyName: name }));
  }
  return { cursors, searchResults, hiddenCount, companies, accountCompanies, company, listedCompany,publishedMatch:requests.publishedMatch,companyPositions, requestCompany,beingAdded:requests.isPrivate,withdrawRequest:requests.withdraw,companySetup:setup.snapshot,ensureCompanySetup:setup.ensure,canonicalCompanyId:canonicalId, publishedRequests:requests.allPublished, coverage, ingestStatus, companyJobs, visibleIds, eligibleJobs, restrictedLatestJobs:()=>eligibleAt(null,now(),true), publicJob, generation };
}
