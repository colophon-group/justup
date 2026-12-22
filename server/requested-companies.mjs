// Companies known only from account requests. An entry is private to the accounts that
// requested it until monitoring is recorded for it; from then on it is in the catalogue.
import {randomUUID} from 'node:crypto';

const fold=value=>value.normalize('NFKC').trim().toLocaleLowerCase('en');
const hostOf=value=>value.toLowerCase().replace(/^www\./u,'');
const addressOf=value=>{const url=new URL(value);return `${hostOf(url.hostname)}${url.pathname.replace(/\/$/u,'')}${url.search}`;};
const requestedBy="SELECT candidate_json FROM justup_company_requests WHERE status='accepted' AND json_extract(candidate_json,'$.companyId')=?";
const createTable=`CREATE TABLE IF NOT EXISTS justup_requested_companies(
    id TEXT PRIMARY KEY,domain TEXT NOT NULL,data_json TEXT NOT NULL,published_at INTEGER
  ) STRICT;
  CREATE INDEX IF NOT EXISTS justup_requested_companies_domain ON justup_requested_companies(domain);`;

// Needs justup_company_monitoring: a store from before entries were private keeps public only what is monitored.
export function initializeRequestedCompanies(db) {
  const columns=()=>db.prepare('PRAGMA table_info(justup_requested_companies)').all().map(column=>column.name);
  if(!columns().length||columns().includes('published_at')){db.exec(createTable);return;}
  db.exec('BEGIN IMMEDIATE');
  try {
    if(!columns().includes('published_at'))db.exec(`ALTER TABLE justup_requested_companies RENAME TO justup_requested_companies_public;
      ${createTable}
      INSERT INTO justup_requested_companies SELECT id,domain,data_json,
        (SELECT min(verified_at) FROM justup_company_monitoring WHERE company_id=justup_requested_companies_public.id)
        FROM justup_requested_companies_public;
      DROP TABLE justup_requested_companies_public;`);
    db.exec('COMMIT');
  } catch(error) {db.exec('ROLLBACK');throw error;}
}

/** Puts a requested company into the catalogue for everyone; without effect for any other company. */
export function publishRequestedCompany(db,id,at) {
  db.prepare('UPDATE justup_requested_companies SET published_at=? WHERE id=? AND published_at IS NULL').run(at,id);
}

export function createRequestedCompanies({db}) {
  const entry=id=>db.prepare('SELECT * FROM justup_requested_companies WHERE id=?').get(id);
  const published=id=>{const found=entry(id);return found&&found.published_at!==null?JSON.parse(found.data_json):null;};
  const unpublished=id=>entry(id)?.published_at===null;
  const allPublished=()=>db.prepare('SELECT data_json FROM justup_requested_companies WHERE published_at IS NOT NULL ORDER BY id').all().map(row=>JSON.parse(row.data_json));
  // Requests for one company share an entry, whoever made them: the same official domain, and the same name or website address.
  const matching=candidate=>db.prepare('SELECT * FROM justup_requested_companies WHERE domain=? ORDER BY published_at IS NULL,id').all(hostOf(candidate.domain)).find(row=>{
    const company=JSON.parse(row.data_json);
    return fold(company.name)===fold(candidate.name)||addressOf(company.websiteUrl)===addressOf(candidate.websiteUrl);
  });
  // The catalogue entry a researched candidate stands for. A match that is still private is not mentioned.
  function publishedMatch(candidate) {const known=matching(candidate);return known&&known.published_at!==null?known.id:null;}
  function join(candidate) {
    const known=matching(candidate);
    if(known)return known.id;
    const id=randomUUID(),company={id,name:candidate.name,slug:null,logoUrl:null,websiteUrl:candidate.websiteUrl,
      coverage:{state:'requested'},history:null,evidence:candidate.evidenceUrls.map(url=>({source:'company_request',url}))};
    db.prepare('INSERT INTO justup_requested_companies VALUES(?,?,?,NULL)').run(id,hostOf(candidate.domain),JSON.stringify(company));
    return id;
  }
  // An unpublished company as one requester confirmed it. Nothing in it comes from another request.
  function privateTo(ownerId,id) {
    if(!ownerId||!unpublished(id))return null;
    const own=db.prepare(`${requestedBy} AND owner_id=? ORDER BY created_at,id LIMIT 1`).get(id,ownerId);
    if(!own)return null;
    const candidate=JSON.parse(own.candidate_json);
    return {id,name:candidate.name,slug:null,logoUrl:null,websiteUrl:candidate.websiteUrl,coverage:{state:'being_added'},
      history:null,evidence:candidate.evidenceUrls.map(url=>({source:'company_request',url}))};
  }
  // An unpublished company goes with its last request.
  function dropUnrequested(id) {
    if(!unpublished(id)||db.prepare(`${requestedBy} LIMIT 1`).get(id))return;
    db.prepare('DELETE FROM justup_company_setups WHERE company_id=?').run(id);
    db.prepare('DELETE FROM justup_company_monitoring WHERE company_id=?').run(id);
    db.prepare('DELETE FROM justup_requested_companies WHERE id=?').run(id);
  }
  return {published,unpublished,allPublished,publishedMatch,join,privateTo,dropUnrequested};
}
