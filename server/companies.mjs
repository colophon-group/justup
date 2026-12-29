// Private company identity requests. Read when changing identity evidence,
// exact-preview acceptance or account/request deletion; this never configures a crawler.
import { createHash, randomUUID } from 'node:crypto';
import { spendSubject } from './spend-ledger.mjs';
import { isIP } from 'node:net';
import { noDeletionJournal } from './deletion-journal.mjs';
import { lastingLimit, transaction as writeTransaction } from './store.mjs';
import { readerAdmission } from './tasks.mjs';

const KEY = /^[A-Za-z0-9_.:-]{1,128}$/;
export const COMPANY_EVIDENCE_MAX_BYTES = 384 * 1024;
const ATS = ['greenhouse.io', 'lever.co', 'workdayjobs.com', 'myworkdayjobs.com', 'smartrecruiters.com', 'ashbyhq.com', 'bamboohr.com', 'recruitee.com', 'personio.com', 'personio.de', 'teamtailor.com', 'icims.com', 'jobvite.com', 'successfactors.com', 'oraclecloud.com'];
const problem = (code, status = 400, message = 'Invalid request.') => Object.assign(new Error(message), { code, status });
// Control, line-separator and text-direction characters: they could disguise what an operator reads in a terminal.
const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/u;
const fold = (value) => value.trim().replace(/\s+/gu, ' ').toLocaleLowerCase('en');
const plain = (value) => value != null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
// Why a request ended unresolved without a model answer.
const UNRESOLVED_REASONS = ['research_limit_own', 'research_limit_free', 'research_limit_free_month', 'research_limit_day', 'research_limit_month', 'research_unavailable'];
// The reason for each ledger scope that refused; every other scope is a daily limit.
const SPEND_REASONS = { month: 'research_limit_month', share: 'research_limit_free', share_month: 'research_limit_free_month', account: 'research_limit_own' };
// What the server itself asks about the links of a request, instead of a question worded by the model.
const QUESTION_REASONS = ['official_website_needed', 'websites_conflict'];
export const REQUEST_REASONS = Object.freeze([...UNRESOLVED_REASONS, ...QUESTION_REASONS]);
function exactKeys(value, required, optional = []) {
  if (!plain(value) || required.some((key) => !Object.hasOwn(value, key))
      || Object.keys(value).some((key) => !required.includes(key) && !optional.includes(key))) throw problem('invalid_input');
}
function text(value, max, optional = false) {
  if (optional && (value == null || value === '')) return null;
  if (typeof value !== 'string' || !value.trim() || value.length > max || UNPRINTABLE.test(value)) throw problem('invalid_input');
  return value.trim().replace(/\s+/gu, ' ');
}
function publicHost(host) {
  const bare = host.toLowerCase().replace(/\.$/u, '');
  if (!bare.includes('.') || isIP(bare) || bare.includes(':') || !/^[a-z0-9.-]+$/u.test(bare)
      || bare.split('.').some((label) => !label || label.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(label))
      || /(?:^|\.)(?:localhost|local|internal|home|lan|invalid|test)$/u.test(bare)
      || /(?:^|\.)localhost\./u.test(bare)) throw problem('invalid_input');
  return bare;
}
// Sites about companies besides their own: encyclopaedias and directories. Some are employers too, so only their home
// page counts as official, never a page about another company below it.
const DIRECTORIES = ['wikipedia.org', 'wikimedia.org', 'wikidata.org', 'linkedin.com', 'crunchbase.com', 'glassdoor.com', 'indeed.com', 'zoominfo.com', 'dnb.com', 'bloomberg.com', 'facebook.com', 'x.com', 'twitter.com'];
// Common public suffixes of two labels, which no company owns alone. Not the whole public suffix list.
const SUFFIXES = new Set(['co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'com.au', 'net.au', 'org.au', 'co.nz', 'co.jp', 'ne.jp', 'or.jp', 'co.in', 'co.za', 'com.br', 'com.cn', 'com.mx', 'com.tr', 'co.kr', 'com.sg', 'com.hk', 'co.il', 'com.ar', 'github.io', 'herokuapp.com', 'pages.dev', 'vercel.app', 'netlify.app']);
const under = (host, domains) => domains.some((domain) => host === domain || host.endsWith(`.${domain}`));
// A host no company owns: a job board or a public suffix alone.
const notOwnHost = (host) => under(host, ATS) || SUFFIXES.has(host);
// official: the address may be a company's own page. startedOn: the address a lookup started on; a directory's home
// page may redirect to a page below it only within that lookup.
export function validateCompanyUrl(value, { official = false, startedOn = null } = {}) {
  let parsed;
  try { parsed = new URL(text(value, 2048)); } catch { throw problem('invalid_input'); }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port || parsed.hash) throw problem('invalid_input');
  const host = publicHost(parsed.hostname);
  if (official && notOwnHost(host)) throw problem('invalid_input');
  if (official && under(host, DIRECTORIES) && (parsed.pathname !== '/' || parsed.search) && !startedOnHome(startedOn, host)) throw problem('invalid_input');
  parsed.hostname = host;
  if (parsed.href.length > 2048) throw problem('invalid_input');
  return parsed.href;
}
function startedOnHome(startedOn, host) {
  try { const start = new URL(startedOn); return start.pathname === '/' && !start.search && sameOfficialHost(start.hostname, host); } catch { return false; }
}
function domain(value, optional = false) {
  if (optional && (value == null || value === '')) return null;
  const valueText = text(value, 253);
  if (valueText.includes('/') || valueText.includes('@') || valueText.includes(':')) throw problem('invalid_input');
  const host = publicHost(valueText);
  if (notOwnHost(host)) throw problem('invalid_input');
  return host;
}
export function sameOfficialHost(left, right) {
  const withoutWww = host => host.startsWith('www.') ? host.slice(4) : host;
  return withoutWww(left) === withoutWww(right);
}
const withinDomain = (host, root) => sameOfficialHost(host, root) || host.endsWith(`.${root}`);
function candidateData(value) {
  exactKeys(value, ['name', 'domain', 'websiteUrl', 'evidenceUrls']);
  const root = domain(value.domain), websiteUrl = validateCompanyUrl(value.websiteUrl, { official: true });
  if (!withinDomain(new URL(websiteUrl).hostname, root) || !Array.isArray(value.evidenceUrls)
      || value.evidenceUrls.length < 1 || value.evidenceUrls.length > 8) throw problem('invalid_input');
  const evidenceUrls = [...new Set(value.evidenceUrls.map((url) => validateCompanyUrl(url)))];
  if (!evidenceUrls.some((url) => withinDomain(new URL(url).hostname, root))) throw problem('invalid_input');
  return { name: text(value.name, 200), domain: root, websiteUrl, evidenceUrls };
}
/** The name and website an operator approves for the catalogue, held to the rules for a researched company. */
export function reviewedCompany(value) {
  exactKeys(value, ['name', 'websiteUrl']);
  return { name: text(value.name, 200), websiteUrl: validateCompanyUrl(value.websiteUrl, { official: true }) };
}
function resolutionData(wrapper) {
  let encoded;
  try { encoded = JSON.stringify(wrapper); } catch { throw problem('invalid_input'); }
  if (typeof encoded !== 'string' || Buffer.byteLength(encoded) > 65_536) throw problem('invalid_input');
  exactKeys(wrapper, ['data', 'evidenceVerified'], ['evidenceProvenance']);
  const value = wrapper.data;
  exactKeys(value, ['status', 'candidate', 'clarification'], ['reason']);
  if (!['candidate', 'clarification', 'unresolved'].includes(value.status) || typeof wrapper.evidenceVerified !== 'boolean') throw problem('invalid_input');
  if (value.status === 'candidate') {
    if (wrapper.evidenceVerified !== true || value.clarification !== null || value.reason !== undefined) throw problem('invalid_input');
    const candidate={ id: randomUUID(), companyId:null, ...candidateData(value.candidate), coverage: { state: 'requested' } };
    const provenance=wrapper.evidenceProvenance??[];
    if(!Array.isArray(provenance)||provenance.length>2)throw problem('invalid_input');
    for(const proof of provenance){
      exactKeys(proof,['url','finalUrl','status','bytes','sha256']);
      const initial = new URL(validateCompanyUrl(proof.url,{official:true}));
      const final = new URL(validateCompanyUrl(proof.finalUrl,{official:true,startedOn:proof.url}));
      if(!candidate.evidenceUrls.includes(initial.href)||!sameOfficialHost(initial.hostname,final.hostname)
        ||proof.status!==200||!Number.isInteger(proof.bytes)||proof.bytes<1||proof.bytes>COMPANY_EVIDENCE_MAX_BYTES
        ||typeof proof.sha256!=='string'||!/^[a-f0-9]{64}$/.test(proof.sha256))throw problem('invalid_input');
    }
    return { status: 'candidate', candidate, clarification: null,provenance };
  }
  if (value.candidate !== null) throw problem('invalid_input');
  if (value.reason !== undefined) {
    if (value.status !== 'clarification' || value.clarification !== null || !QUESTION_REASONS.includes(value.reason)) throw problem('invalid_input');
    return { status: value.status, candidate: null, clarification: null, reason: value.reason };
  }
  return { status: value.status, candidate: null, clarification: text(value.clarification, 500) };
}
let transactionSerial = 0;
function transaction(db, fn) {
  const name = `company_write_${++transactionSerial}`;
  db.exec(`SAVEPOINT ${name}`);
  try { const result = fn(); db.exec(`RELEASE ${name}`); return result; } catch (error) {
    db.exec(`ROLLBACK TO ${name}; RELEASE ${name}`); throw error;
  }
}
// A request's text is what the reader typed first, then their answer to each question, joined like this by the request page.
const ANSWER_JOIN = ' — ';
const DAY_MS = 86_400_000, HOUR_MS = 3_600_000, HOST_ASKS_PER_READER = 4, HOST_ASKS_PER_NETWORK = 20;
/** The reader's first text, and their latest answer or null. */
export function requestParts(input) {
  const parts = input.split(ANSWER_JOIN);
  return { lead: parts[0], answer: parts.length > 1 ? parts.at(-1) : null };
}
/**
 * The website a text consists of, or null. It is a URL or a host, with or without a path; punctuation after it and a
 * `#` part are dropped. A website inside a sentence is not one, and neither are initials such as U.K. The address is
 * still to be validated. A `bare` one, without scheme and path, may also be a name such as J.Crew.
 */
function website(value) {
  const typed = value.replace(/#.*$/u, '').replace(/[.,;:!?)\]]+$/u, '');
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(typed)) return { address: typed, bare: false };
  if (!/^[^\s/:@?]+\.(?:[^\s/:@?.]{2,}|\d)(?:[/?]\S*)?$/u.test(typed)) return null;
  return { address: `https://${typed}`, bare: !/[/?]/u.test(typed) };
}
/**
 * Where a lookup starts before any search: the official root and the pages read first, taken in this order from a
 * website in the text (`site`), the domain, then an official career page; or the `question` that ends the lookup at once.
 * Without a root the lookup searches. Throws for a domain that is not an official host.
 */
export function startingPages(input) {
  const { alone } = requestWebsites(input.input), urls = [];
  let root = null, site = null;
  if (alone) { try { site = validateCompanyUrl(alone.address, { official: true }); } catch { return { question: 'official_website_needed' }; } }
  if (input.domain != null) root = new URL(validateCompanyUrl(`https://${input.domain}/`, { official: true })).hostname;
  const within = (host) => !root || sameOfficialHost(host, root) || host.endsWith(`.${root}`);
  if (site) {
    const host = new URL(site).hostname;
    if (!within(host)) return { question: 'websites_conflict' };
    root ??= host; urls.push(site);
  }
  if (input.careerUrl != null) {
    let url = null;
    try { url = validateCompanyUrl(input.careerUrl, { official: true }); } catch { if (!root) return { question: 'official_website_needed' }; }
    if (url) {
      const host = new URL(url).hostname;
      if (!within(host)) return { question: 'websites_conflict' };
      root ??= host; urls.push(url);
    }
  }
  return { root, site, urls: root ? firstPages(root, urls) : [] };
}
/** The same address on the www and the bare host: one page. */
export function samePage(url) {
  const parsed = new URL(url);
  parsed.hostname = parsed.hostname.startsWith('www.') ? parsed.hostname.slice(4) : `www.${parsed.hostname}`;
  return [url, parsed.href];
}
/** The pages read first: the given ones and the root's home page, at most two, a page on the www and the bare host once. */
export function firstPages(root, urls) {
  const pages = [], seen = new Set();
  for (const url of [...urls, `https://${root}/`]) {
    if (pages.length === 2 || samePage(url).some((page) => seen.has(page))) continue;
    pages.push(url); for (const page of samePage(url)) seen.add(page);
  }
  return pages;
}
/**
 * What the websites in a request's text are for. `alone` is the one a lookup starts from by itself: the whole text, or
 * the latest answer. `earlier` is the latest one before an answer in other words.
 */
export function requestWebsites(input) {
  const sites = input.split(ANSWER_JOIN).map(website), alone = sites.at(-1);
  return { alone, earlier: alone ? null : sites.findLast(site => site !== null) ?? null };
}
function normalizedInput(body) {
  exactKeys(body, ['input', 'requestKey'], ['domain', 'careerUrl', 'scope']);
  if (typeof body.requestKey !== 'string' || !KEY.test(body.requestKey)) throw problem('invalid_input');
  return { input: text(body.input, 300), domain: domain(body.domain, true),
    careerUrl: body.careerUrl == null || body.careerUrl === '' ? null : validateCompanyUrl(body.careerUrl),
    scope: text(body.scope, 500, true) };
}
function importedCandidate(company) {
  let websiteUrl = null, root = null;
  if (company.websiteUrl) {
    try { websiteUrl = validateCompanyUrl(company.websiteUrl, { official: true }); root = new URL(websiteUrl).hostname; } catch { /* Unknown official site remains unknown. */ }
  }
  const evidenceUrls = [];
  for (const evidence of company.evidence ?? []) {
    try { evidenceUrls.push(validateCompanyUrl(evidence.url)); } catch { /* Ignore unsupported imported links. */ }
  }
  return { id: randomUUID(), companyId:company.id, name: text(company.name, 200), domain: root, websiteUrl,
    evidenceUrls: [...new Set(evidenceUrls)].slice(0, 8), coverage: { state: company.coverage?.state??'imported_snapshot' } };
}

export function createCompanyService({ db, feed, tasks, config = {}, now = Date.now, recordDeletion = noDeletionJournal, model = null, availability, readingPreferences, ownerAuthority, records } = {}) {
  if (!db || !feed?.companies || !tasks?.enqueue || typeof recordDeletion !== 'function') throw new TypeError('Invalid company service configuration.');
  const maxPerOwner = config.maxCompanyRequestsPerOwner ?? 32;
  if (!Number.isSafeInteger(maxPerOwner) || maxPerOwner < 1 || maxPerOwner > 96) throw new TypeError('Invalid company request limit.');
  db.exec(`CREATE TABLE IF NOT EXISTS justup_company_requests (
    id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, input_text TEXT NOT NULL, domain TEXT, career_url TEXT, scope TEXT,
    fingerprint TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending','candidate','clarification','unresolved','accepted')),
    candidate_json TEXT, preview_revision INTEGER NOT NULL, clarification TEXT, task_id TEXT, created_at INTEGER NOT NULL,
    accept_key TEXT, UNIQUE(owner_id,fingerprint)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS justup_company_requests_owner ON justup_company_requests(owner_id);
  CREATE TABLE IF NOT EXISTS justup_company_request_keys (
    owner_id TEXT NOT NULL, request_key TEXT NOT NULL, input_json TEXT NOT NULL, request_id TEXT NOT NULL,
    PRIMARY KEY(owner_id,request_key)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS justup_company_evidence (
    request_id TEXT PRIMARY KEY,owner_id TEXT NOT NULL,preview_revision INTEGER NOT NULL,provenance_json TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS justup_company_request_tasks (
    owner_id TEXT NOT NULL,request_id TEXT NOT NULL,task_id TEXT NOT NULL,PRIMARY KEY(owner_id,request_id,task_id)
  ) STRICT;
  INSERT OR IGNORE INTO justup_company_request_tasks SELECT owner_id,id,task_id FROM justup_company_requests WHERE task_id IS NOT NULL;
  CREATE TABLE IF NOT EXISTS justup_company_request_deletions (owner_id TEXT NOT NULL, created_at INTEGER NOT NULL) STRICT;
  CREATE INDEX IF NOT EXISTS justup_company_request_deletions_owner ON justup_company_request_deletions(owner_id,created_at);
  CREATE TABLE IF NOT EXISTS justup_company_host_asks (owner_id TEXT NOT NULL, network_key TEXT, host TEXT NOT NULL, asked_at INTEGER NOT NULL) STRICT;
  CREATE INDEX IF NOT EXISTS justup_company_host_asks_owner ON justup_company_host_asks(owner_id,host,asked_at);
  CREATE INDEX IF NOT EXISTS justup_company_host_asks_network ON justup_company_host_asks(network_key,host,asked_at);`);
  transaction(db,()=>{
    // Earlier requests have no acceptance-time proof; never infer it from today's access.
    const columns = new Set(db.prepare('PRAGMA table_info(justup_company_requests)').all().map(column => column.name));
    if(!columns.has('acceptance_priority'))
      db.exec("ALTER TABLE justup_company_requests ADD COLUMN acceptance_priority TEXT NOT NULL DEFAULT 'standard' CHECK(acceptance_priority IN ('premium','standard'))");
    if (!columns.has('monitoring_boards_json')) db.exec('ALTER TABLE justup_company_requests ADD COLUMN monitoring_boards_json TEXT');
    if (!columns.has('monitoring_started_at')) db.exec('ALTER TABLE justup_company_requests ADD COLUMN monitoring_started_at INTEGER');
    // Why research ended unresolved without a model answer, as a code the browser words.
    if (!columns.has('reason')) db.exec(`ALTER TABLE justup_company_requests ADD COLUMN reason TEXT CHECK(reason IN (${REQUEST_REASONS.map(reason => `'${reason}'`).join(',')}))`);
  });
  // However a research task fails for good, its request stops waiting, so the same input can be requested again.
  tasks.onTerminalFailure?.('company_resolution', (task) => {
    db.prepare("UPDATE justup_company_requests SET status='unresolved',candidate_json=NULL,clarification=NULL,reason=?,preview_revision=preview_revision+1 WHERE owner_id=? AND task_id=? AND status='pending'")
      .run('research_unavailable', task.ownerId, task.id);
  });
  if(feed.ensureCompanySetup)transaction(db,()=>{
    for(const found of db.prepare("SELECT candidate_json FROM justup_company_requests WHERE status='accepted' AND candidate_json IS NOT NULL").all()) {
      const id=JSON.parse(found.candidate_json).companyId;if(typeof id==='string')feed.ensureCompanySetup(id);
    }
  });
  const row = (ownerId, id) => db.prepare('SELECT * FROM justup_company_requests WHERE owner_id=? AND id=?').get(ownerId, id);
  // A request the reader deleted within a day of creating it counts against their limits until that day is over, so
  // asking and deleting cannot repeat without end, while clearing up old requests makes room at once. Only the
  // request's creation time is kept, nothing of the request.
  function withinLimit(ownerId, used, limit) {
    const deleted = db.prepare('SELECT count(*) AS n, min(created_at) AS first FROM justup_company_request_deletions WHERE owner_id=? AND created_at>?').get(ownerId, now() - DAY_MS);
    if (used + deleted.n < limit) return;
    if (used >= limit) throw lastingLimit('The request limit has been reached.');
    throw Object.assign(problem('task_limit', 429, 'The request limit has been reached.'), { retryAfter: Math.max(1, Math.ceil((deleted.first + DAY_MS - now()) / 1000)) });
  }
  // Every host research reads before any search, from what the reader named. A lookup whose pages show nothing
  // readable ends after a search or without any model call, so the spend limit alone does not bound these fetches; a
  // lookup that ends with a question fetches nothing.
  function namedHosts(input) {
    let start;
    try { start = startingPages(input); } catch { return []; }
    return [...new Set((start.urls ?? []).map((url) => new URL(url).hostname.replace(/^www\./u, '')))];
  }
  // Research that reads a host starts at most HOST_ASKS_PER_READER times an hour per reader and HOST_ASKS_PER_NETWORK
  // times per client network. Called in the transaction that queues the research.
  function askHost(ownerId, networkKey, input) {
    const hosts = namedHosts(input), since = now() - HOUR_MS;
    const asked = (column, value, host) => db.prepare(`SELECT count(*) AS n, min(asked_at) AS first FROM justup_company_host_asks WHERE ${column}=? AND host=? AND asked_at>?`).get(value, host, since);
    for (const host of hosts)
      for (const [count, limit] of [[asked('owner_id', ownerId, host), HOST_ASKS_PER_READER], [networkKey ? asked('network_key', networkKey, host) : { n: 0 }, HOST_ASKS_PER_NETWORK]])
        if (count.n >= limit) throw Object.assign(problem('rate_limit', 429), { retryAfter: Math.max(1, Math.ceil((count.first + HOUR_MS - now()) / 1000)) });
    for (const host of hosts) db.prepare('INSERT INTO justup_company_host_asks VALUES (?,?,?,?)').run(ownerId, networkKey ?? null, host, now());
  }

  // Removes host asks after an hour and deleted-request counts after a day. Maintenance and restore call it.
  function cleanup() {
    db.prepare('DELETE FROM justup_company_host_asks WHERE asked_at<=?').run(now() - HOUR_MS);
    db.prepare('DELETE FROM justup_company_request_deletions WHERE created_at<=?').run(now() - DAY_MS);
  }
  const priorityAccess=ownerId=>ownerAuthority?.(ownerId,{allowUnavailable:true})?.access?.fullAccess===true;
  function view(found) {
    const candidate=found.candidate_json?JSON.parse(found.candidate_json):null,storedId=candidate?.companyId??null;
    const companyId=storedId?(feed.canonicalCompanyId?.(storedId)??storedId):null;
    // Shared progress of a company being added would tell its requester that someone else asked first.
    const beingAdded=found.status==='accepted'&&companyId!==null&&feed.beingAdded?.(companyId)===true;
    const setup=beingAdded?{companyId,revision:1,state:'queued',reason:'operator_handoff_pending',nextAction:'await_setup',updatedAt:new Date(found.created_at).toISOString()}
      :found.status==='accepted'&&companyId&&feed.companySetup?feed.companySetup(companyId,found):null;
    // A candidate the catalogue already has shows its public status, so the reader opens it instead of requesting it.
    const listed=found.status==='candidate'&&companyId?feed.listedCompany?.(companyId):null;
    // Shared progress from before this request would tell its requester that someone else asked first.
    if(setup?.updatedAt&&Date.parse(setup.updatedAt)<found.created_at)setup.updatedAt=new Date(found.created_at).toISOString();
    // A lookup that was interrupted can be sent again at once, unlike one that found research unavailable.
    const task = found.status === 'unresolved' && found.reason ? tasks.get(found.owner_id, found.task_id) : null;
    const interrupted = found.status === 'unresolved' && found.reason === 'research_unavailable' && task?.errorCode === 'task_interrupted';
    const { alone } = requestWebsites(found.input_text);
    return { id: found.id, input: found.input_text, ...(alone ? { inputWebsite: alone.address } : {}), scope: found.scope, status: found.status,
      companyId,setup:setup&&{...setup,priority:found.acceptance_priority},
      ...(found.monitoring_started_at == null ? {} : {monitoringStartedAt:new Date(found.monitoring_started_at).toISOString()}),
      candidate:candidate?{...candidate,companyId,...(beingAdded?{coverage:{state:'being_added'}}:listed?{coverage:listed.coverage,setup:listed.setup}:{})}:null, previewRevision: found.preview_revision,
      clarification: found.clarification, ...(found.reason ? { reason: interrupted ? 'research_interrupted' : found.reason } : {}),
      ...(found.status === 'unresolved' && found.reason ? { reasonAt: task?.updatedAt ?? new Date(found.created_at).toISOString() } : {}),
      taskId: found.task_id, createdAt: new Date(found.created_at).toISOString() };
  }
  const requireOwner = (ctx) => {
    if (!ctx.viewer || typeof ctx.accountId !== 'string' || !ctx.accountId) throw problem('unauthenticated', 401, 'Sign in to continue.');
    return ctx.accountId;
  };
  function result(found, status = 200) {
    const task = found.task_id ? tasks.get(found.owner_id, found.task_id) : null;
    return { status, body: { request: view(found), ...(status === 202 && task ? { task: tasks.publicView(task, taskResult(task, { accountId: found.owner_id })) } : {}) } };
  }
  function insertKey(ownerId, requestKey, json, id) {
    db.prepare('INSERT INTO justup_company_request_keys VALUES (?,?,?,?)').run(ownerId, requestKey, json, id);
  }
  const admitted=(owner,locale)=>typeof ownerAuthority!=='function'?true:ownerAuthority(owner,{locale});
  const taskAdmitted=task=>{const current=admitted(task.ownerId,task.payload.presentationLocale);return current&&(!current.processingPolicy||current.processingPolicy.key===task.payload.policyKey);};
  // After an update a waiting lookup has an outdated key: it ends, and the same input can be sent again at once.
  const refusal=task=>admitted(task.ownerId,task.payload.presentationLocale)?'task_interrupted':'processing_unavailable';
  function create(ownerId, body, locale, admission) {
    const current=admitted(ownerId,locale);
    if(!current)throw problem('policy_unavailable',503);
    const policyPayload={...(locale?{presentationLocale:locale}:{}),...(current.processingPolicy?{policyKey:current.processingPolicy.key}:{})};
    const input = normalizedInput(body), json = JSON.stringify(input);
    const key = db.prepare('SELECT * FROM justup_company_request_keys WHERE owner_id=? AND request_key=?').get(ownerId, body.requestKey);
    if (key) {
      if (key.input_json !== json) throw problem('idempotency_conflict', 409, 'This request key was already used.');
      const found = row(ownerId, key.request_id);
      if (!found) throw problem('not_found', 404, 'Not found.');
      return result(found, found.status === 'pending' ? 202 : 201);
    }
    withinLimit(ownerId, db.prepare('SELECT count(*) AS n FROM justup_company_request_keys WHERE owner_id=?').get(ownerId).n, maxPerOwner * 4);
    const fingerprint = createHash('sha256').update(JSON.stringify({ ...input, input: fold(input.input) })).digest('hex');
    const duplicate = db.prepare('SELECT * FROM justup_company_requests WHERE owner_id=? AND fingerprint=?').get(ownerId, fingerprint);
    if (duplicate) {
      if(duplicate.status==='unresolved'){
        // The task is queued with the request it answers and the host it counts, so the runner never sees one without the other.
        writeTransaction(db,()=>{
          askHost(ownerId,admission?.networkKey??null,input);
          const retry=tasks.enqueue({ownerId,kind:'company_resolution',requestKey:body.requestKey,admission,payload:{requestId:duplicate.id,...policyPayload}});
          db.prepare("UPDATE justup_company_requests SET status='pending',candidate_json=NULL,clarification=NULL,reason=NULL,task_id=? WHERE id=? AND owner_id=? AND status='unresolved'").run(retry.id,duplicate.id,ownerId);
          insertKey(ownerId,body.requestKey,json,duplicate.id);
          db.prepare('INSERT INTO justup_company_request_tasks VALUES(?,?,?)').run(ownerId,duplicate.id,retry.id);
        });
        return result(row(ownerId,duplicate.id),202);
      }
      insertKey(ownerId, body.requestKey, json, duplicate.id);
      return result(duplicate, duplicate.status === 'pending' ? 202 : 201);
    }
    withinLimit(ownerId, db.prepare('SELECT count(*) AS n FROM justup_company_requests WHERE owner_id=?').get(ownerId).n, maxPerOwner);
    // An answer that repeats the first text is the full name, which the catalogue may have, and so may be a bare host such as E.ON.
    const { lead, answer } = requestParts(input.input);
    const name = answer !== null && (requestWebsites(input.input).alone?.bare || ` ${fold(answer)} `.includes(` ${fold(lead)} `)) ? answer : input.input;
    const companies = feed.companies({ q: name, limit: 50 }).items;
    const exact = companies.filter((company) => fold(company.name) === fold(name)).filter((company) => {
      if (!input.domain && !input.careerUrl) return true;
      try {
        const knownHost = new URL(validateCompanyUrl(company.websiteUrl, { official: true })).hostname;
        return (!input.domain || withinDomain(knownHost, input.domain))
          && (!input.careerUrl || withinDomain(new URL(input.careerUrl).hostname, knownHost));
      } catch { return false; }
    });
    const known = exact.length === 1 ? importedCandidate(exact[0]) : null;
    if(!known&&typeof availability==='function'&&availability()!==true)throw problem('dependency_unavailable',503,'Company research is temporarily unavailable.');
    const id = randomUUID();
    writeTransaction(db, () => {
      if (!known) askHost(ownerId, admission?.networkKey ?? null, input);
      const task = known ? null : tasks.enqueue({ ownerId, kind: 'company_resolution', requestKey: body.requestKey, admission, payload: { requestId: id,...policyPayload } });
      db.prepare(`INSERT INTO justup_company_requests (id,owner_id,input_text,domain,career_url,scope,fingerprint,status,candidate_json,preview_revision,clarification,task_id,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, ownerId, input.input, input.domain, input.careerUrl, input.scope, fingerprint,
        known ? 'candidate' : 'pending', known ? JSON.stringify(known) : null, known ? 1 : 0, null, task?.id ?? null, now());
      insertKey(ownerId, body.requestKey, json, id);
      if(task)db.prepare('INSERT INTO justup_company_request_tasks VALUES(?,?,?)').run(ownerId,id,task.id);
    });
    return result(row(ownerId, id), known ? 201 : 202);
  }
  function accept(ownerId, id, body, idempotencyKey,locale) {
    exactKeys(body, ['candidateId', 'previewRevision']);
    if (typeof idempotencyKey !== 'string' || !KEY.test(idempotencyKey) || typeof body.candidateId !== 'string'
        || body.candidateId.length > 128 || !Number.isSafeInteger(body.previewRevision) || body.previewRevision < 1) throw problem('invalid_input');
    return transaction(db, () => {
      const found = row(ownerId, id);
      if (!found) throw problem('not_found', 404, 'Not found.');
      const candidate = found.candidate_json ? JSON.parse(found.candidate_json) : null;
      if (!candidate || candidate.id !== body.candidateId || found.preview_revision !== body.previewRevision
          || !['candidate', 'accepted'].includes(found.status)) throw problem('preview_conflict', 409, 'This company match changed. Reload it and try again.');
      if (found.status === 'accepted') {
        if (found.accept_key !== idempotencyKey) throw problem('idempotency_conflict', 409, 'This company was already confirmed.');
        // An exact retry of a preview accepted by an older server can establish
        // its catalogue identity once. Existing explicit follow choices win.
        if(!candidate.companyId&&feed.requestCompany){
          candidate.companyId=feed.requestCompany(candidate,ownerId);
          db.prepare('UPDATE justup_company_requests SET candidate_json=? WHERE owner_id=? AND id=?').run(JSON.stringify(candidate),ownerId,id);
          readingPreferences?.followAcceptedCompany(ownerId,candidate.companyId,locale);
          feed.ensureCompanySetup?.(candidate.companyId);
          return result(row(ownerId,id));
        }
        if(candidate.companyId)feed.ensureCompanySetup?.(candidate.companyId);
        return result(found);
      }
      const used = db.prepare('SELECT id FROM justup_company_requests WHERE owner_id=? AND accept_key=?').get(ownerId, idempotencyKey);
      if (used) throw problem('idempotency_conflict', 409, 'This request key was already used.');
      if(feed.requestCompany)candidate.companyId=feed.requestCompany(candidate,ownerId);
      if(readingPreferences&&!candidate.companyId)throw problem('dependency_unavailable',503);
      db.prepare("UPDATE justup_company_requests SET status='accepted',accept_key=?,candidate_json=?,acceptance_priority=? WHERE owner_id=? AND id=? AND status='candidate' AND preview_revision=?")
        .run(idempotencyKey,JSON.stringify(candidate),priorityAccess(ownerId)?'premium':'standard',ownerId,id,body.previewRevision);
      if(candidate.companyId)readingPreferences?.followAcceptedCompany(ownerId,candidate.companyId,locale);
      if(candidate.companyId)feed.ensureCompanySetup?.(candidate.companyId);
      try{records?.observe({ownerId,event:'company_accepted',key:id,referenceId:id,locale,outcome:'accepted'});}catch{}
      return result(row(ownerId, id));
    });
  }
  function prioritize(ownerId,companyId,body,locale) {
    exactKeys(body,['requestKey']);
    if(typeof body.requestKey!=='string'||!KEY.test(body.requestKey))throw problem('invalid_input');
    return transaction(db,()=>{
      if(!admitted(ownerId,locale))throw problem('policy_unavailable',503);
      const company=feed.company(companyId,{ownerId}),json=JSON.stringify({action:'priority',companyId:company.id});
      const key=db.prepare('SELECT * FROM justup_company_request_keys WHERE owner_id=? AND request_key=?').get(ownerId,body.requestKey);
      if(key) {
        if(key.input_json!==json)throw problem('idempotency_conflict',409);
        const found=row(ownerId,key.request_id);if(!found)throw problem('not_found',404);
        return result(found);
      }
      if(!priorityAccess(ownerId))throw problem('access_denied',403);
      withinLimit(ownerId,db.prepare('SELECT count(*) AS n FROM justup_company_request_keys WHERE owner_id=?').get(ownerId).n,maxPerOwner*4);
      const prior=db.prepare("SELECT * FROM justup_company_requests WHERE owner_id=? AND status='accepted' AND candidate_json IS NOT NULL ORDER BY created_at,id").all(ownerId)
        .find(found=>(feed.canonicalCompanyId?.(JSON.parse(found.candidate_json).companyId)??JSON.parse(found.candidate_json).companyId)===company.id);
      if(prior) {
        insertKey(ownerId,body.requestKey,json,prior.id);
        db.prepare("UPDATE justup_company_requests SET acceptance_priority='premium' WHERE owner_id=? AND id=?").run(ownerId,prior.id);
        readingPreferences?.followAcceptedCompany(ownerId,company.id,locale);
        feed.ensureCompanySetup?.(company.id);return result(row(ownerId,prior.id));
      }
      withinLimit(ownerId,db.prepare('SELECT count(*) AS n FROM justup_company_requests WHERE owner_id=?').get(ownerId).n,maxPerOwner);
      const id=randomUUID(),candidate=importedCandidate(company),fingerprint=createHash('sha256').update(`priority:${company.id}`).digest('hex');
      db.prepare(`INSERT INTO justup_company_requests(id,owner_id,input_text,domain,career_url,scope,fingerprint,status,candidate_json,preview_revision,clarification,task_id,created_at)
        VALUES(?,?,?,?,?,NULL,?,'candidate',?,1,NULL,NULL,?)`).run(id,ownerId,company.name,candidate.domain,null,fingerprint,JSON.stringify(candidate),now());
      insertKey(ownerId,body.requestKey,json,id);
      return accept(ownerId,id,{candidateId:candidate.id,previewRevision:1},`priority:${createHash('sha256').update(body.requestKey).digest('hex')}`,locale);
    });
  }
  function deleteRecord(ownerId, id) {
    const found = row(ownerId, id);
    if (!found) return false;
    for(const {task_id} of db.prepare('SELECT task_id FROM justup_company_request_tasks WHERE owner_id=? AND request_id=?').all(ownerId,id)){tasks.cancel(ownerId,task_id);tasks.delete(ownerId,task_id);}
    if(found.task_id)tasks.delete(ownerId,found.task_id);
    db.prepare('DELETE FROM justup_company_request_tasks WHERE owner_id=? AND request_id=?').run(ownerId,id);
    db.prepare('DELETE FROM justup_company_request_keys WHERE owner_id=? AND request_id=?').run(ownerId, id);
    db.prepare('DELETE FROM justup_company_evidence WHERE owner_id=? AND request_id=?').run(ownerId, id);
    db.prepare('DELETE FROM justup_company_requests WHERE owner_id=? AND id=?').run(ownerId, id);
    records?.deleteReference(ownerId,id);
    const companyId=found.status==='accepted'&&found.candidate_json?JSON.parse(found.candidate_json).companyId:null;
    if(companyId&&feed.withdrawRequest?.(ownerId,companyId))readingPreferences?.forgetCompany(ownerId,companyId);
    return true;
  }
  const replayDeletion={company_request(id){const found=db.prepare('SELECT owner_id FROM justup_company_requests WHERE id=?').get(id);if(found)deleteRecord(found.owner_id,id);}};
  function deleteAccountData(ownerId) {
    for (const found of db.prepare('SELECT id FROM justup_company_requests WHERE owner_id=?').all(ownerId)) deleteRecord(ownerId, found.id);
    db.prepare('DELETE FROM justup_company_request_keys WHERE owner_id=?').run(ownerId);
    db.prepare('DELETE FROM justup_company_request_deletions WHERE owner_id=?').run(ownerId);
    db.prepare('DELETE FROM justup_company_host_asks WHERE owner_id=?').run(ownerId);
  }
  async function route(ctx) {
    const priorityMatch=/^\/account\/companies\/([^/]+)\/priority$/u.exec(ctx.path);
    if(priorityMatch&&ctx.method==='POST') {
      const ownerId=requireOwner(ctx);
      if(ctx.viewer?.account?.id!==ownerId)throw problem('unauthenticated',401);
      let id;try{id=decodeURIComponent(priorityMatch[1]);}catch{throw problem('invalid_input');}
      if(!id||id.length>128||id.includes('/'))throw problem('invalid_input');
      return prioritize(ownerId,id,ctx.body,ctx.interfaceLocale);
    }
    if(ctx.path==='/account/companies'&&ctx.method==='GET') {
      const ownerId=requireOwner(ctx);
      if(ctx.viewer?.account?.id!==ownerId)throw problem('unauthenticated',401);
      if([...ctx.url.searchParams.keys()].some(key=>!['view','q','limit','cursor'].includes(key))
          || ['view','q','limit','cursor'].some(key=>ctx.url.searchParams.getAll(key).length>1))throw problem('invalid_query');
      const view=ctx.url.searchParams.get('view');
      if(!['followed','requested'].includes(view))throw problem('invalid_query');
      const rawLimit=ctx.url.searchParams.get('limit'),limit=rawLimit===null?20:/^[1-9]\d?$/.test(rawLimit)?Number(rawLimit):NaN;
      if(!Number.isInteger(limit)||limit<1||limit>50)throw problem('invalid_limit');
      if(typeof feed.accountCompanies!=='function'||view==='followed'&&!readingPreferences)throw problem('dependency_unavailable',503);
      const companyIds=view==='followed'?readingPreferences.followedIds(ownerId):db.prepare("SELECT candidate_json FROM justup_company_requests WHERE owner_id=? AND status='accepted' AND candidate_json IS NOT NULL").all(ownerId)
        .map(found=>JSON.parse(found.candidate_json).companyId).filter(id=>typeof id==='string');
      return {status:200,body:{accountId:ownerId,view,...feed.accountCompanies({ownerId,view,companyIds,q:ctx.url.searchParams.get('q')??'',limit,cursor:ctx.url.searchParams.get('cursor')})}};
    }
    if (ctx.path !== '/company-requests' && !/^\/company-requests\/[^/]+(?:\/accept)?$/u.test(ctx.path)) return null;
    const ownerId = requireOwner(ctx);
    if(ctx.method!=='GET'&&ctx.method!=='DELETE'&&!admitted(ownerId,ctx.interfaceLocale))throw problem('policy_unavailable',503);
    if (ctx.path === '/company-requests') {
      if (ctx.method === 'GET') {const items=db.prepare('SELECT * FROM justup_company_requests WHERE owner_id=? ORDER BY created_at DESC,id').all(ownerId).map(view);try{for(const item of items)records?.observe({ownerId,event:'company_progress',key:`${item.id}:${item.status}:${item.previewRevision}:${item.setup?.revision??0}`,referenceId:item.id,viewer:ctx.viewer,locale:ctx.interfaceLocale,outcome:item.status});}catch{}return {status:200,body:{items}};}
      if (ctx.method === 'POST') return create(ownerId, ctx.body, ctx.interfaceLocale, readerAdmission(ctx));
      return null;
    }
    let id;
    try { id = decodeURIComponent(ctx.path.split('/')[2]); } catch { throw problem('invalid_input'); }
    if (!id || id.length > 128 || id.includes('/')) throw problem('invalid_input');
    if (ctx.path.endsWith('/accept') && ctx.method === 'POST') return accept(ownerId,id,ctx.body,ctx.idempotencyKey,ctx.interfaceLocale);
    if (!ctx.path.endsWith('/accept') && ctx.method === 'DELETE') {
      writeTransaction(db,() => {
        const found = row(ownerId, id);
        if (!found) throw problem('not_found', 404, 'Not found.');
        recordDeletion('company_request', id);
        deleteRecord(ownerId, id);
        if (found.created_at > now() - DAY_MS) db.prepare('INSERT INTO justup_company_request_deletions VALUES (?,?)').run(ownerId, found.created_at);
      });
      return { status: 200, body: { deleted: true } };
    }
    return null;
  }
  function taskResult(task, ctx) {
    if (task.kind !== 'company_resolution') return undefined;
    if (ctx?.accountId !== task.ownerId || !['succeeded', 'warning'].includes(task.status)) return null;
    if (typeof task.output?.requestId !== 'string' || !Number.isSafeInteger(task.output?.previewRevision)) return null;
    const found = row(task.ownerId, task.output?.requestId);
    if (!found || found.task_id !== task.id || found.preview_revision !== task.output?.previewRevision) return null;
    return { request: view(found) };
  }
  function live(task, signal) {
    const current = tasks.get(task.ownerId, task.id);
    return !signal?.aborted && task.kind === 'company_resolution' && typeof task.leaseToken === 'string' && current?.status === 'running'
      && current.leaseToken === task.leaseToken && current.leaseUntil > now();
  }
  async function runTask(task, { signal = task.signal } = {}) {
    if (task.kind !== 'company_resolution' || typeof task.payload?.requestId !== 'string' || task.payload.requestId.length > 128) return { status: 'failed', output: null, errorCode: 'invalid_output' };
    if(!taskAdmitted(task))return {status:'failed',output:null,errorCode:refusal(task)};
    const found = row(task.ownerId, task.payload?.requestId);
    if ( !found || found.task_id !== task.id || found.status !== 'pending' || !live(task, signal)) return { status: 'failed', output: null, errorCode: 'preview_conflict' };
    let resolution, failure = null, reason = null;
    try {
      if (typeof model?.resolveCompany !== 'function' || (typeof model.available === 'function' && !model.available('company_resolution'))) throw problem('dependency_unavailable', 503);
      resolution = resolutionData(await model.resolveCompany({ input: found.input_text, domain: found.domain, careerUrl: found.career_url, scope: found.scope,...(task.payload.presentationLocale?{presentationLocale:task.payload.presentationLocale}:{}) },
        { signal, subject: spendSubject(task.ownerId, ownerAuthority?.(task.ownerId, { allowUnavailable: true }), () => live(task, signal)) }));
      reason = resolution.reason ?? null;
    } catch (error) {
      // A spend limit says when research resumes: a rolling 32-day limit or a daily one, which resets at 00:00 UTC.
      const spendLimit = error.code === 'budget_exhausted';
      failure = spendLimit ? 'company_research_limit' : error.code === 'dependency_unavailable' ? 'dependency_unavailable' : error.code === 'invalid_input' || error.code === 'invalid_output' ? 'invalid_output' : 'provider_unavailable';
      reason = spendLimit ? (SPEND_REASONS[error.scope] ?? 'research_limit_day') : failure === 'invalid_output' ? null : 'research_unavailable';
      resolution = { status: 'unresolved', candidate: null, clarification: failure === 'invalid_output' ? 'The company evidence could not be verified.' : null };
    }
    try {
      return transaction(db, () => {
        if(!taskAdmitted(task))return {status:'failed',output:null,errorCode:refusal(task)};
        if (!live(task, signal)) return { status: 'failed', output: null, errorCode: 'preview_conflict' };
        const current = row(task.ownerId, found.id);
        if (resolution.candidate) resolution.candidate.companyId = feed.publishedMatch?.(resolution.candidate, task.ownerId) ?? null;
        if (!current || current.task_id !== task.id || current.status !== 'pending') return { status: 'failed', output: null, errorCode: 'preview_conflict' };
        db.prepare('UPDATE justup_company_requests SET status=?,candidate_json=?,preview_revision=preview_revision+1,clarification=?,reason=? WHERE owner_id=? AND id=? AND task_id=? AND status=\'pending\'')
          .run(resolution.status, resolution.candidate ? JSON.stringify(resolution.candidate) : null, resolution.clarification, reason, task.ownerId, found.id, task.id);
        if(resolution.provenance?.length)db.prepare('INSERT OR REPLACE INTO justup_company_evidence VALUES(?,?,?,?)').run(found.id,task.ownerId,current.preview_revision+1,JSON.stringify(resolution.provenance));
        const outcome = { status: failure ? 'failed' : resolution.status === 'candidate' ? 'succeeded' : 'warning',
          output: failure ? null : { requestId: found.id, previewRevision: current.preview_revision + 1 }, ...(failure ? { errorCode: failure } : {}) };
        if (!tasks.complete(task.id, task.leaseToken, outcome)) throw problem('preview_conflict', 409);
        return { ...outcome, committed: true };
      });
    } catch (error) {
      if (error.code === 'preview_conflict') return { status: 'failed', output: null, errorCode: 'preview_conflict' };
      throw error;
    }
  }
  return { name: 'companies', cleanup, capabilities: ()=>({ companyRequests: typeof availability==='function'?availability()===true:true }), route, taskResult, deleteAccountData, replayDeletion, runTask };
}
