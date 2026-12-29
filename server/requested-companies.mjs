// Companies that accounts requested. An entry is private until monitoring is recorded for it; from then on it
// stands for the monitored source company, whose ID is its catalogue ID. Requesters share an entry without knowing
// it: until publication each account has its own random handles for the company, and no answer contains the
// entry's ID or another account's wording.
import {randomUUID} from 'node:crypto';
import {updateCatalogue} from './catalogue.mjs';

const fold=value=>value.normalize('NFKC').trim().toLocaleLowerCase('en');
const hostOf=value=>value.toLowerCase().replace(/^www\./u,'');
const addressOf=value=>{const url=new URL(value);return `${hostOf(url.hostname)}${url.pathname.replace(/\/$/u,'')}${url.search}`;};
const sameCompany=(a,b)=>fold(a.name)===fold(b.name)||addressOf(a.websiteUrl)===addressOf(b.websiteUrl);
// Entries for one company under different names can lead to one catalogue ID; the first published gives the wording.
const PUBLICATION_ORDER='ORDER BY published_at,id';
const companyIdOf="json_extract(candidate_json,'$.companyId')";
const createTables=`CREATE TABLE IF NOT EXISTS justup_requested_companies(
    id TEXT PRIMARY KEY,domain TEXT NOT NULL,data_json TEXT NOT NULL,catalogue_id TEXT,published_at INTEGER,
    CHECK((catalogue_id IS NULL)=(published_at IS NULL))
  ) STRICT;
  CREATE INDEX IF NOT EXISTS justup_requested_companies_domain ON justup_requested_companies(domain);
  CREATE INDEX IF NOT EXISTS justup_requested_companies_catalogue ON justup_requested_companies(catalogue_id);
  CREATE TABLE IF NOT EXISTS justup_requested_company_handles(handle TEXT PRIMARY KEY,company_id TEXT NOT NULL) STRICT;
  CREATE INDEX IF NOT EXISTS justup_requested_company_handles_company ON justup_requested_company_handles(company_id);`;
/** What the catalogue will show: the name and website the operator reviews, never a requester's evidence links. */
const entryOf=(id,{name,websiteUrl})=>({id,name,slug:null,logoUrl:null,websiteUrl,coverage:{state:'requested'},history:null,evidence:[]});

/** The company behind a handle or an entry's ID: its catalogue ID, or the entry's ID while it is private. Any other ID is returned as it is. For operator work only. */
export function requestedCompanyId(db,id) {
  return db.prepare(`SELECT coalesce(catalogue_id,id) AS id FROM justup_requested_companies WHERE id=?
    UNION ALL SELECT coalesce(catalogue_id,id) FROM justup_requested_company_handles JOIN justup_requested_companies ON id=company_id WHERE handle=?`).get(id,id)?.id??id;
}
export const isRequesterId=(db,id)=>Boolean(db.prepare('SELECT 1 FROM justup_requested_company_handles WHERE handle=?').get(id));
/** The entry with this ID: its name and website, and its catalogue ID or null while it is private. */
export function requestedEntry(db,id) {
  const found=db.prepare('SELECT * FROM justup_requested_companies WHERE id=?').get(id);
  if(!found)return null;
  const {name,websiteUrl}=JSON.parse(found.data_json);
  return {catalogueId:found.catalogue_id,name,websiteUrl};
}

export function initializeRequestedCompanies(db) {
  db.exec(createTables);
}

/** Puts a private entry into the catalogue for everyone, as the company `catalogueId` with the reviewed name and website. */
export function publishRequestedCompany(db,id,{catalogueId,name,websiteUrl,publishedAt}) {
  const {domain}=db.prepare('SELECT domain FROM justup_requested_companies WHERE id=? AND catalogue_id IS NULL').get(id),host=hostOf(new URL(websiteUrl).hostname);
  db.prepare('UPDATE justup_requested_companies SET catalogue_id=?,published_at=?,domain=?,data_json=? WHERE id=?')
    .run(catalogueId,publishedAt,host===domain||host.endsWith(`.${domain}`)?domain:host,JSON.stringify(entryOf(catalogueId,{name,websiteUrl})),id);
  updateCatalogue(db);
}

/**
 * Takes a published entry back out of the catalogue, for one published as the wrong company. It is private to its
 * requesters again, in the wording of the oldest request, and is deleted when no request is left. Returns whether it remains.
 */
export function unpublishRequestedCompany(db,id) {
  const {catalogue_id:source}=db.prepare('SELECT catalogue_id FROM justup_requested_companies WHERE id=?').get(id);
  const entries=db.prepare(`SELECT * FROM justup_requested_companies WHERE catalogue_id=? ${PUBLICATION_ORDER}`).all(source);
  const handlesOf=entryId=>db.prepare('SELECT handle FROM justup_requested_company_handles WHERE company_id=?').all(entryId).map(row=>row.handle);
  const handles=new Set(handlesOf(id)),unused=new Set(handles),staying=new Set([source,...entries.filter(row=>row.id!==id).flatMap(row=>handlesOf(row.id))]);
  // Requests from after the publication hold the catalogue ID. Only a published entry gives them the state "requested";
  // with several entries for the company, the wording tells which one it was.
  const viaEntry=candidate=>candidate.companyId===source&&candidate.coverage?.state==='requested'&&(entries.length===1
    ||Boolean(candidate.domain&&candidate.websiteUrl)&&entries.find(row=>row.domain===hostOf(candidate.domain)&&sameCompany(JSON.parse(row.data_json),candidate))?.id===id);
  const own=new Map(),elsewhere=new Set(),moved=[];let oldest=null;
  for(const {id:requestId,owner_id:owner,status,candidate_json:json} of db.prepare("SELECT id,owner_id,status,candidate_json FROM justup_company_requests WHERE candidate_json IS NOT NULL ORDER BY created_at,id").all()) {
    const candidate=JSON.parse(json),accepted=status==='accepted',known=handles.has(candidate.companyId);
    if(!known&&!viaEntry(candidate)){if(accepted&&staying.has(candidate.companyId))elsewhere.add(owner);continue;}
    if(accepted){oldest??=candidate;if(known&&!own.has(owner))own.set(owner,candidate.companyId);}
    if(!known)moved.push({requestId,owner,accepted,candidate});
    if(accepted)db.prepare('UPDATE justup_company_requests SET monitoring_boards_json=NULL,monitoring_started_at=NULL WHERE id=?').run(requestId);
    if(accepted)unused.delete(candidate.companyId);
  }
  for(const handle of unused) {
    endFollows(db,handle);
    db.prepare('DELETE FROM justup_requested_company_handles WHERE handle=?').run(handle);
  }
  for(const {requestId,owner,accepted,candidate} of moved) {
    // A preview that is not confirmed yet has to be read again: it showed a listed company.
    if(!accepted){db.prepare('UPDATE justup_company_requests SET candidate_json=?,preview_revision=preview_revision+1 WHERE id=?').run(JSON.stringify({...candidate,companyId:null}),requestId);continue;}
    if(!own.has(owner)) {
      own.set(owner,randomUUID());
      db.prepare('INSERT INTO justup_requested_company_handles VALUES(?,?)').run(own.get(owner),id);
    }
    db.prepare('UPDATE justup_company_requests SET candidate_json=? WHERE id=?').run(JSON.stringify({...candidate,companyId:own.get(owner)}),requestId);
  }
  // A follow made at the catalogue ID goes with the requester, unless another request of that account still leads there.
  for(const [owner,handle] of own)if(!elsewhere.has(owner)) {
    db.prepare('INSERT OR REPLACE INTO justup_company_follows SELECT owner_id,?,followed,followed_at FROM justup_company_follows WHERE owner_id=? AND company_id=?').run(handle,owner,source);
    endFollow(db,owner,source);
  }
  if(!oldest) {
    db.prepare('DELETE FROM justup_requested_companies WHERE id=?').run(id);
    updateCatalogue(db);
    return false;
  }
  db.prepare('UPDATE justup_requested_companies SET catalogue_id=NULL,published_at=NULL,domain=?,data_json=? WHERE id=?')
    .run(hostOf(oldest.domain),JSON.stringify(entryOf(id,oldest)),id);
  updateCatalogue(db);
  return true;
}
/**
 * Takes a removed company out of the catalogue: its published entries, monitoring, setup and follows. Whoever requested it
 * reads what every requester of a company without a usable source reads.
 */
export function removeFromCatalogue(db,catalogueId,at) {
  const revision=db.prepare('SELECT revision FROM justup_company_setups WHERE company_id=?').get(catalogueId)?.revision??0;
  for(const {id} of db.prepare('SELECT id FROM justup_requested_companies WHERE catalogue_id=?').all(catalogueId))
    if(unpublishRequestedCompany(db,id))db.prepare(`INSERT OR REPLACE INTO justup_company_setups
      VALUES(?,?,'blocked','source_evidence_unavailable','retry_later',?,?)`).run(id,revision+1,at,at);
  // Requests that chose the company from the catalogue. A preview that is not confirmed yet has to be read again.
  for(const {id,status,candidate_json:json} of db.prepare('SELECT id,status,candidate_json FROM justup_company_requests WHERE candidate_json IS NOT NULL').all()) {
    const candidate=JSON.parse(json);
    if(candidate.companyId!==catalogueId)continue;
    if(status==='accepted')db.prepare('UPDATE justup_company_requests SET monitoring_boards_json=NULL,monitoring_started_at=NULL WHERE id=?').run(id);
    else db.prepare('UPDATE justup_company_requests SET candidate_json=?,preview_revision=preview_revision+1 WHERE id=?').run(JSON.stringify({...candidate,companyId:null}),id);
  }
  db.prepare('DELETE FROM justup_company_monitoring WHERE company_id=? OR source_company_id=?').run(catalogueId,catalogueId);
  db.prepare('DELETE FROM justup_company_setups WHERE company_id=?').run(catalogueId);
  endFollows(db,catalogueId);
}
/** Ends every follow of a company that has left the catalogue. */
export function endFollows(db,companyId) {
  for(const {owner_id:owner} of db.prepare('SELECT owner_id FROM justup_company_follows WHERE company_id=?').all(companyId))endFollow(db,owner,companyId);
}
function endFollow(db,owner,companyId) {
  if(db.prepare('DELETE FROM justup_company_follows WHERE owner_id=? AND company_id=?').run(owner,companyId).changes)
    db.prepare('INSERT INTO justup_follow_revisions VALUES(?,1) ON CONFLICT(owner_id) DO UPDATE SET revision=revision+1').run(owner);
}

export function createRequestedCompanies({db}) {
  // From publication on every ID of a requested company leads to the catalogue, so saved links, follows and requests continue there.
  const publishedId=db.prepare(`SELECT catalogue_id FROM justup_requested_company_handles JOIN justup_requested_companies ON id=company_id WHERE handle=? AND catalogue_id IS NOT NULL
    UNION ALL SELECT catalogue_id FROM justup_requested_companies WHERE id=? AND catalogue_id IS NOT NULL`);
  const catalogueId=id=>publishedId.get(id,id)?.catalogue_id??id;
  const publishedEntry=db.prepare(`SELECT data_json FROM justup_requested_companies WHERE catalogue_id=? ${PUBLICATION_ORDER} LIMIT 1`);
  const published=id=>{const found=publishedEntry.get(id);return found?JSON.parse(found.data_json):null;};
  const privateEntry=handle=>db.prepare('SELECT id FROM justup_requested_company_handles JOIN justup_requested_companies ON id=company_id WHERE handle=? AND catalogue_id IS NULL').get(handle)?.id??null;
  const entries=db.prepare(`SELECT data_json FROM justup_requested_companies WHERE catalogue_id IS NOT NULL ${PUBLICATION_ORDER}`);
  const allPublished=()=>entries.all().map(row=>JSON.parse(row.data_json));
  // Requests for one company share an entry, whoever made them: the same official domain, and the same name or website address.
  const matching=candidate=>db.prepare('SELECT * FROM justup_requested_companies WHERE domain=? ORDER BY catalogue_id IS NULL,id').all(hostOf(candidate.domain))
    .find(row=>sameCompany(JSON.parse(row.data_json),candidate));
  // The account's IDs for the company, from its own requests alone: were a private entry matched instead, whose
  // wording comes from the oldest request, equal or different IDs would tell the account that someone else asked.
  function ownIds(candidate,ownerId) {
    if(ownerId===null)return [];
    return db.prepare("SELECT candidate_json FROM justup_company_requests WHERE owner_id=? AND status='accepted' AND candidate_json IS NOT NULL ORDER BY created_at,id").all(ownerId)
      .map(row=>JSON.parse(row.candidate_json))
      .filter(own=>own.companyId&&(published(catalogueId(own.companyId))||privateEntry(own.companyId))
        &&hostOf(own.domain)===hostOf(candidate.domain)&&sameCompany(own,candidate))
      .map(own=>catalogueId(own.companyId));
  }
  // The catalogue entry a researched candidate stands for, also when only this account's own wording leads to it.
  // A match that is still private is not mentioned.
  function publishedMatch(candidate,ownerId=null) {
    return matching(candidate)?.catalogue_id??ownIds(candidate,ownerId).find(id=>published(id))??null;
  }
  // Returns the catalogue ID of a published entry, and otherwise a handle of this account. Several of its handles may lead to one entry.
  function join(candidate,ownerId=null) {
    const own=publishedMatch(candidate,ownerId)??ownIds(candidate,ownerId)[0];
    if(own)return own;
    const known=matching(candidate),id=known?.id??randomUUID(),handle=randomUUID();
    if(!known)db.prepare('INSERT INTO justup_requested_companies VALUES(?,?,?,NULL,NULL)').run(id,hostOf(candidate.domain),JSON.stringify(entryOf(id,candidate)));
    db.prepare('INSERT INTO justup_requested_company_handles VALUES(?,?)').run(handle,id);
    return handle;
  }
  // An unpublished company as one requester confirmed it. Nothing in it comes from another request.
  function privateTo(ownerId,handle) {
    if(!ownerId||!privateEntry(handle))return null;
    const own=db.prepare(`SELECT candidate_json FROM justup_company_requests WHERE status='accepted' AND ${companyIdOf}=? AND owner_id=? ORDER BY created_at,id LIMIT 1`).get(handle,ownerId);
    if(!own)return null;
    const candidate=JSON.parse(own.candidate_json);
    return {id:handle,name:candidate.name,slug:null,logoUrl:null,websiteUrl:candidate.websiteUrl,coverage:{state:'being_added'},
      history:null,evidence:candidate.evidenceUrls.map(url=>({source:'company_request',url}))};
  }
  // After a request is deleted. The entry takes the wording of the first request that remains, or goes with the last one.
  // Returns whether the account has no request with this handle any more; the handle is then gone.
  function withdraw(ownerId,handle) {
    const id=privateEntry(handle);
    if(!id)return false;
    const gone=!privateTo(ownerId,handle);
    if(gone)db.prepare('DELETE FROM justup_requested_company_handles WHERE handle=?').run(handle);
    const left=db.prepare(`SELECT candidate_json FROM justup_company_requests JOIN justup_requested_company_handles ON handle=${companyIdOf}
      WHERE company_id=? AND status='accepted' ORDER BY created_at,id LIMIT 1`).get(id);
    if(!left) {
      db.prepare('DELETE FROM justup_company_setups WHERE company_id=?').run(id);
      db.prepare('DELETE FROM justup_requested_companies WHERE id=?').run(id);
      return gone;
    }
    const data=JSON.stringify(entryOf(id,JSON.parse(left.candidate_json)));
    // An operator who reviewed the earlier wording has to read the company again before recording monitoring.
    if(db.prepare('UPDATE justup_requested_companies SET data_json=? WHERE id=? AND data_json<>?').run(data,id,data).changes)
      db.prepare('UPDATE justup_company_setups SET revision=revision+1 WHERE company_id=?').run(id);
    return gone;
  }
  return {catalogueId,published,allPublished,publishedMatch,join,privateTo,withdraw,isPrivate:handle=>privateEntry(handle)!==null};
}
