// Public projections and time/access filtering for the swept job feed.
// Search implementations must use eligibleJobs, then project with publicJob.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { DAY_MS, problem } from './store.mjs';
import { initializeCompanyIdentities,canonicalCompanyId } from './company-identities.mjs';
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
export const SWEEP_TTL_MS = 3 * HOUR_MS;
export const SOURCE_TTL_MS = 12 * HOUR_MS;
// Results are current while the last successful sweep is recent and the source
// itself still moves: a sweep of a stalled source "succeeds" with old data.
export function sweepCoverage(run, at, { sweepTtlMs = SWEEP_TTL_MS, sourceTtlMs = SOURCE_TTL_MS } = {}) {
  const verifiedAt = run?.finished_at ?? null;
  const stale = verifiedAt == null || verifiedAt > at || at - verifiedAt >= sweepTtlMs
    || run.newest_source_at == null || at - run.newest_source_at >= sourceTtlMs;
  const coverage = { kind: 'imported_snapshot', verifiedAt: verifiedAt == null ? null : new Date(verifiedAt).toISOString(), stale };
  if (stale) return { ...coverage, state: 'import_unavailable', description: 'Imported listings need verification.' };
  // Coverage is complete when the sweep shows every posting the source found in the window.
  return run.found != null && run.seen >= run.found ? coverage : { ...coverage, state: 'limited_coverage' };
}
export function createFeed({ db, now = Date.now, cursorSecret = randomBytes(32), sweepTtlMs = SWEEP_TTL_MS, sourceTtlMs = SOURCE_TTL_MS, cursorTtlMs = 10 * 60_000 }) {
  const window = (value, max) => Number.isSafeInteger(value) && value >= 1 && value <= max;
  if (!db || !window(sweepTtlMs, DAY_MS) || !window(sourceTtlMs, 7 * DAY_MS) || !window(cursorTtlMs, DAY_MS)
      || Buffer.byteLength(cursorSecret) < 32) throw new TypeError('Invalid feed configuration.');
  initializeCompanyIdentities(db);
  const canonicalId=id=>canonicalCompanyId(db,id);
  initializeCompanyProgress(db);
  initializeRequestedCompanies(db);
  const requests=createRequestedCompanies({db});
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
  // A job is eligible while it was seen by the latest successful sweep. Jobs
  // missing from that sweep lose visibility without an invented closure date.
  function eligibleAt(viewer, at, restrictedLatest=false) {
    const run = latest();
    if (coverageAt(at, run).stale) return [];
    const upper = restrictedLatest?at:at - (access(viewer) === 'guest' ? 2 * DAY_MS : 0);
    const lower=at-(restrictedLatest?2:14)*DAY_MS;
    return db.prepare(`SELECT * FROM justup_jobs WHERE active=1 AND reserved=0 AND first_seen_at${restrictedLatest?'>':'>='}? AND first_seen_at<=?
      AND verified_at>=? AND verified_at<=? ORDER BY first_seen_at DESC, id ASC`).all(lower, upper, run.started_at, at)
      .map((r) => ({ ...JSON.parse(r.data_json), companyId:canonicalId(r.company_id),bodyText: r.body_text, evidenceHash: r.evidence_hash,
        verifiedAt: new Date(r.verified_at).toISOString() }));
  }
  const eligibleJobs = ({ viewer = null } = {}) => eligibleAt(viewer, now());
  function sign(value) { return createHmac('sha256', cursorSecret).update(value).digest('base64url'); }
  function encode(value) {
    const data = Buffer.from(JSON.stringify(value)).toString('base64url');
    return `${data}.${sign(data)}`;
  }
  // Keyset cursors on (first observed, id) survive sweeps: a page continues
  // after the last row served, whatever the sweep added or withdrew since.
  function decode(cursor, viewer, companyId, companyScope) {
    if (typeof cursor !== 'string' || cursor.length > 2048) throw problem('invalid_cursor');
    const [data, signature, extra] = cursor.split('.');
    if (!data || !signature || extra) throw problem('invalid_cursor');
    const expected = Buffer.from(sign(data)), actual = Buffer.from(signature);
    if (actual.length !== expected.length || !timingSafeEqual(expected, actual)) throw problem('invalid_cursor');
    let parsed;
    try { parsed = JSON.parse(Buffer.from(data, 'base64url').toString('utf8')); } catch { throw problem('invalid_cursor'); }
    if (parsed.v !== 2 || typeof parsed.id !== 'string' || !Number.isSafeInteger(parsed.first)
        || !Number.isSafeInteger(parsed.createdAt)) throw problem('invalid_cursor');
    if ((parsed.companyId ?? null) !== companyId || (parsed.companyScope ?? null) !== companyScope
        || parsed.access !== access(viewer) || now() - parsed.createdAt >= cursorTtlMs || parsed.createdAt > now()) {
      throw problem('stale_cursor', 409, 'This feed changed. Reload it and try again.');
    }
    return parsed;
  }
  function list({ viewer = null, cursor = null, limit = 12 } = {}, company = null) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw problem('invalid_limit');
    const at = now(), currentCoverage = coverageAt(at);
    const companyId = company?.id ?? null;
    const sourceIds = company ? setup.positionSources(companyId, at) : [];
    const companyScope = company ? createHash('sha256').update(JSON.stringify(sourceIds)).digest('hex') : null;
    const position = cursor == null ? null : decode(cursor, viewer, companyId, companyScope);
    const allowedIds = company ? new Set([companyId,...sourceIds]) : null;
    if (currentCoverage.stale) return { asOf: new Date(at).toISOString(), items: [],
      continuation: { cursor, state: 'paused', retryAfterMs: 5000 }, ai: { status: 'not_required' }, coverage: currentCoverage };
    const matches = eligibleAt(viewer, at).filter(j => (!allowedIds || allowedIds.has(j.companyId)) && (!position
      || Date.parse(j.firstObserved) < position.first || (Date.parse(j.firstObserved) === position.first && j.id > position.id)));
    const page = matches.slice(0, limit), last = page.at(-1), more = matches.length > limit;
    const items = page.map(job => publicJob(company && job.companyId !== companyId
      ? {...job, companyId, companyName:company.name} : job));
    return { asOf: new Date(at).toISOString(), items, continuation: {
      cursor: more ? encode({ v: 2, access: access(viewer), ...(company ? {companyId,companyScope} : {}),
        createdAt: position?.createdAt ?? at, first: Date.parse(last.firstObserved), id: last.id }) : null,
      state: more ? 'open' : 'exhausted', retryAfterMs: null,
    }, ai: { status: 'not_required' }, coverage: currentCoverage };
  }
  function companyRows() {
    return db.prepare('SELECT company_id, data_json FROM justup_jobs ORDER BY first_seen_at DESC, id ASC').all();
  }
  function companyDto(job,readSetup=setup.publicSnapshot) {
    const id=canonicalId(job.companyId),known=requests.published(id);
    return { id, name:known?.name??job.companyName, slug: job.companySlug, logoUrl: null,
      websiteUrl:known?.websiteUrl??null, coverage: { state: 'imported_snapshot' }, setup:readSetup(id), history: null,
      evidence: [...(known?.evidence??[]),{ source: 'jobseek_public', url: typeof job.companySlug === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(job.companySlug)
        ? `https://jseek.co/en/company/${job.companySlug}` : 'https://jseek.co/' }] };
  }
  // privateCompanies: unpublished companies of the one account that reads this page.
  function catalogue(privateCompanies=[]) {
    const found = new Map(),readSetup=setup.publicReader();
    for (const row of companyRows()) {
      const j = JSON.parse(row.data_json);
      const id=canonicalId(j.companyId),dto=companyDto(j,readSetup);
      if (!found.has(id)) found.set(id,dto);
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
    const scope = privateScope ? 'account_companies' : 'public_companies';
    const owner = privateScope ? sign(`account_companies:${privateScope.ownerId}`) : null;
    const membership = privateScope ? new Set(privateScope.companyIds.map(canonicalId)) : null;
    const membershipGeneration = membership ? createHash('sha256').update(JSON.stringify([...membership].sort())).digest('hex') : null;
    let position = null;
    if (cursor != null) {
      if (typeof cursor !== 'string' || cursor.length > 2048) throw problem('invalid_cursor');
      const [data, signature, extra] = cursor.split('.');
      if (!data || !signature || extra) throw problem('invalid_cursor');
      const actual = Buffer.from(signature), expected = Buffer.from(sign(data));
      if (actual.length !== expected.length || !timingSafeEqual(expected, actual)) throw problem('invalid_cursor');
      try { position = JSON.parse(Buffer.from(data, 'base64url').toString('utf8')); } catch { throw problem('invalid_cursor'); }
      if (position?.v !== 1 || position.scope !== scope || typeof position.id !== 'string'
          || typeof position.q !== 'string' || !Number.isSafeInteger(position.createdAt)) throw problem('invalid_cursor');
      if (privateScope && (position.owner !== owner || position.view !== privateScope.view)) throw problem('invalid_cursor');
      if (position.generation !== generation || position.q !== needle || position.membershipGeneration !== (membershipGeneration ?? undefined)
          || at - position.createdAt >= cursorTtlMs || position.createdAt > at) throw problem('stale_cursor', 409);
    }
    const matching = all.filter(company => (!membership || membership.has(company.id)) && company.name.toLocaleLowerCase('en').includes(needle));
    const start = position ? matching.findIndex(company => company.id === position.id) + 1 : 0;
    if (position && !start) throw problem('invalid_cursor');
    const items = matching.slice(start, start + limit), more = matching.length > start + limit;
    return { items, coverage: coverageAt(at), nextCursor: more ? encode({ v: 1, scope,
      ...(privateScope ? {owner,view:privateScope.view,membershipGeneration} : {}),
      generation, q: needle, createdAt: position?.createdAt ?? at, id: items.at(-1).id }) : null };
  }
  const companies = ({q='',cursor=null,limit=20}={}) => companyPage({q,cursor,limit});
  function accountCompanies({ownerId,view,companyIds,...options}) {
    if(typeof ownerId!=='string'||!ownerId||!['followed','requested'].includes(view)||!Array.isArray(companyIds))throw problem('invalid_input');
    return companyPage({...options,privateScope:{ownerId,view,companyIds}});
  }
  const companyJob=id=>db.prepare('SELECT data_json FROM justup_jobs WHERE company_id=? OR company_id IN (SELECT source_company_id FROM justup_company_aliases WHERE company_id=?) ORDER BY first_seen_at DESC, id ASC LIMIT 1').get(id,id);
  function listedCompany(id) {
    id=canonicalId(id);
    const row=companyJob(id);
    if(row)return companyDto(JSON.parse(row.data_json));
    const published=requests.published(id);
    return published&&{...published,setup:setup.publicSnapshot(id)};
  }
  // A company being added answers its requesters only (ownerId). Everyone else gets the answer for a company that does not exist.
  function company(id,{ownerId=null}={}) {
    const own=listedCompany(id)??requests.privateTo(ownerId,canonicalId(id));
    if(!own)throw problem('not_found',404,'Not found.');
    return own;
  }
  const beingAdded=id=>{id=canonicalId(id);return requests.unpublished(id)&&!companyJob(id);};
  // After a request is deleted: whether its account lost sight of a company being added, which goes with its last request.
  function withdrawRequest(ownerId,id) {
    id=canonicalId(id);
    if(!beingAdded(id)||requests.privateTo(ownerId,id))return false;
    requests.dropUnrequested(id);return true;
  }
  // The company a confirmed candidate stands for. A confirmed catalogue ID establishes reuse. Names and
  // official hosts do not bind a newly researched request to any imported source identity.
  function requestCompany(candidate,ownerId) {
    if(candidate.companyId)return company(candidate.companyId,{ownerId}).id;
    if(!candidate.domain)throw problem('preview_conflict',409);
    return requests.join(candidate);
  }
  const companyPositions = (id, options) => list(options,company(id));
  return { list, companies, accountCompanies, company, listedCompany,publishedMatch:requests.publishedMatch,companyPositions, requestCompany,beingAdded,withdrawRequest,companySetup:setup.snapshot,ensureCompanySetup:setup.ensure,canonicalCompanyId:canonicalId, publishedRequests:requests.allPublished, coverage, ingestStatus, eligibleJobs, restrictedLatestJobs:()=>eligibleAt(null,now(),true), publicJob, generation };
}
