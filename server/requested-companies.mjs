// Companies known only from account requests. An entry is private until monitoring is recorded for it; from
// then on it is in the catalogue. Requesters share an entry without knowing it: until publication each account
// has its own random handles for the company, and no answer contains the entry's ID or another account's wording.
import {randomUUID} from 'node:crypto';

const fold=value=>value.normalize('NFKC').trim().toLocaleLowerCase('en');
const hostOf=value=>value.toLowerCase().replace(/^www\./u,'');
const addressOf=value=>{const url=new URL(value);return `${hostOf(url.hostname)}${url.pathname.replace(/\/$/u,'')}${url.search}`;};
const sameCompany=(a,b)=>fold(a.name)===fold(b.name)||addressOf(a.websiteUrl)===addressOf(b.websiteUrl);
const companyIdOf="json_extract(candidate_json,'$.companyId')";
const createTables=`CREATE TABLE IF NOT EXISTS justup_requested_companies(
    id TEXT PRIMARY KEY,domain TEXT NOT NULL,data_json TEXT NOT NULL,published_at INTEGER
  ) STRICT;
  CREATE INDEX IF NOT EXISTS justup_requested_companies_domain ON justup_requested_companies(domain);
  CREATE TABLE IF NOT EXISTS justup_requested_company_handles(handle TEXT PRIMARY KEY,company_id TEXT NOT NULL) STRICT;
  CREATE INDEX IF NOT EXISTS justup_requested_company_handles_company ON justup_requested_company_handles(company_id);`;
/** What the catalogue will show: the name and website the operator reviews, never a requester's evidence links. */
const entryOf=(id,{name,websiteUrl})=>({id,name,slug:null,logoUrl:null,websiteUrl,coverage:{state:'requested'},history:null,evidence:[]});

/** The entry a handle stands for, published or not; any other ID is returned as it is. For operator work only. */
export function requestedCompanyId(db,id) {
  return db.prepare('SELECT company_id FROM justup_requested_company_handles WHERE handle=?').get(id)?.company_id??id;
}
function addHandle(db,companyId) {
  const handle=randomUUID();
  db.prepare('INSERT INTO justup_requested_company_handles VALUES(?,?)').run(handle,companyId);
  return handle;
}

// Needs justup_company_monitoring and justup_company_aliases. In a store from before entries were private, only
// monitored companies and those with listed sources stay public; the requests and follows of others get handles.
export function initializeRequestedCompanies(db) {
  const exists=name=>Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name));
  const columns=()=>db.prepare('PRAGMA table_info(justup_requested_companies)').all().map(column=>column.name);
  if(!columns().length||columns().includes('published_at')){db.exec(createTables);return;}
  db.exec('BEGIN IMMEDIATE');
  try {
    if(!columns().includes('published_at')) {
      db.exec(`ALTER TABLE justup_requested_companies RENAME TO justup_requested_companies_public;
        ${createTables}
        INSERT INTO justup_requested_companies SELECT id,domain,json_set(data_json,'$.evidence',json('[]')),coalesce(
          (SELECT min(verified_at) FROM justup_company_monitoring WHERE company_id=justup_requested_companies_public.id),
          (SELECT min(verified_at) FROM justup_company_aliases WHERE company_id=justup_requested_companies_public.id))
          FROM justup_requested_companies_public;
        DROP TABLE justup_requested_companies_public;`);
      const handles=new Map();
      if(exists('justup_company_requests'))for(const {id,owner_id:owner,company} of db.prepare(`SELECT id,owner_id,${companyIdOf} AS company FROM justup_company_requests
          WHERE status='accepted' AND ${companyIdOf} IN (SELECT id FROM justup_requested_companies WHERE published_at IS NULL)`).all()) {
        const key=JSON.stringify([owner,company]);
        if(!handles.has(key)) {
          handles.set(key,addHandle(db,company));
          if(exists('justup_company_follows'))db.prepare('UPDATE justup_company_follows SET company_id=? WHERE owner_id=? AND company_id=?').run(handles.get(key),owner,company);
        }
        db.prepare("UPDATE justup_company_requests SET candidate_json=json_set(candidate_json,'$.companyId',?) WHERE id=?").run(handles.get(key),id);
      }
    }
    db.exec('COMMIT');
  } catch(error) {db.exec('ROLLBACK');throw error;}
}

/** Puts a requested company into the catalogue for everyone; without effect for any other company. */
export function publishRequestedCompany(db,id,at) {
  db.prepare('UPDATE justup_requested_companies SET published_at=? WHERE id=? AND published_at IS NULL').run(at,id);
}

export function createRequestedCompanies({db}) {
  const publishedHandle=db.prepare(`SELECT company_id FROM justup_requested_company_handles
    JOIN justup_requested_companies ON id=company_id WHERE handle=? AND published_at IS NOT NULL`);
  // From publication on a handle leads to the catalogue entry, so saved links, follows and requests continue there.
  const catalogueId=id=>publishedHandle.get(id)?.company_id??id;
  const entry=id=>db.prepare('SELECT * FROM justup_requested_companies WHERE id=?').get(id);
  const published=id=>{const found=entry(id);return found&&found.published_at!==null?JSON.parse(found.data_json):null;};
  const privateEntry=handle=>{const id=requestedCompanyId(db,handle);return id!==handle&&entry(id)?.published_at===null?id:null;};
  const allPublished=()=>db.prepare('SELECT data_json FROM justup_requested_companies WHERE published_at IS NOT NULL ORDER BY id').all().map(row=>JSON.parse(row.data_json));
  // An account's ID for the company follows from its own requests alone: were it matched against the entry, whose
  // wording comes from the oldest request, equal or different IDs would tell the account that someone else asked.
  function ownHandle(candidate,ownerId) {
    if(ownerId===null)return null;
    return db.prepare("SELECT candidate_json FROM justup_company_requests WHERE owner_id=? AND status='accepted' AND candidate_json IS NOT NULL ORDER BY created_at,id").all(ownerId)
      .map(row=>JSON.parse(row.candidate_json))
      .find(own=>own.companyId&&privateEntry(own.companyId)&&hostOf(own.domain)===hostOf(candidate.domain)&&sameCompany(own,candidate))?.companyId??null;
  }
  // Requests for one company share an entry, whoever made them: the same official domain, and the same name or website address.
  const matching=candidate=>db.prepare('SELECT * FROM justup_requested_companies WHERE domain=? ORDER BY published_at IS NULL,id').all(hostOf(candidate.domain))
    .find(row=>sameCompany(JSON.parse(row.data_json),candidate));
  // The catalogue entry a researched candidate stands for. A match that is still private is not mentioned.
  function publishedMatch(candidate) {const known=matching(candidate);return known&&known.published_at!==null?known.id:null;}
  // Returns the catalogue ID of a published entry, and otherwise a handle of this account. Several of its handles may lead to one entry.
  function join(candidate,ownerId=null) {
    const known=matching(candidate);
    if(known&&known.published_at!==null)return known.id;
    const own=ownHandle(candidate,ownerId);
    if(own)return own;
    const id=known?.id??randomUUID();
    if(!known)db.prepare('INSERT INTO justup_requested_companies VALUES(?,?,?,NULL)').run(id,hostOf(candidate.domain),JSON.stringify(entryOf(id,candidate)));
    return addHandle(db,id);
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
      db.prepare('DELETE FROM justup_company_monitoring WHERE company_id=?').run(id);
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
