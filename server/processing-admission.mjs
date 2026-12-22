// One API-published proof for account and visitor processing. Queue readers bind
// source/build, exact locale policy identity and age.
import { createHash } from 'node:crypto';
import { policyScopes } from './policies.mjs';
export function createProcessingAdmission({db,now=Date.now,config={},availability}={}) {
  // The API rewrites the proof at startup, so a table with other columns is replaced.
  const columns=['id','enabled','source_commit','build_identity','policy_version','checked_at','policy_scope'];
  const present=db.prepare("SELECT name FROM pragma_table_info('justup_processing_admission')").all().map(c=>c.name);
  if(present.length&&present.join()!==columns.join())db.exec('DROP TABLE justup_processing_admission');
  db.exec('CREATE TABLE IF NOT EXISTS justup_processing_admission(id INTEGER PRIMARY KEY CHECK(id=1),enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),source_commit TEXT,build_identity TEXT,policy_version TEXT,checked_at INTEGER NOT NULL,policy_scope TEXT) STRICT');
  const bindingValid=()=>/^[a-f0-9]{40}$/.test(config.sourceCommit??'')&&typeof config.buildIdentity==='string'&&config.buildIdentity.length>0&&config.buildIdentity.length<=200;
  const write=(enabled,scope)=>db.prepare('INSERT INTO justup_processing_admission VALUES(1,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled,source_commit=excluded.source_commit,build_identity=excluded.build_identity,policy_version=excluded.policy_version,checked_at=excluded.checked_at,policy_scope=excluded.policy_scope').run(Number(enabled),config.sourceCommit??null,config.buildIdentity??null,config.policyVersion??null,now(),scope);
  function refreshAvailability(){
    if(!availability)return;
    const scope=JSON.stringify(policyScopes(config));let enabled=false;
    try{enabled=availability()===true&&bindingValid();}catch{}
    const prior=db.prepare('SELECT * FROM justup_processing_admission WHERE id=1').get();
    if(!prior||prior.enabled!==Number(enabled)||prior.source_commit!==config.sourceCommit||prior.build_identity!==config.buildIdentity||prior.policy_scope!==scope||now()-prior.checked_at>=30_000)write(enabled,scope);
  }
  function processingPolicy(locale='en'){
    refreshAvailability();const proof=db.prepare('SELECT * FROM justup_processing_admission WHERE id=1').get();
    if(!bindingValid()||proof?.enabled!==1||proof.source_commit!==config.sourceCommit||proof.build_identity!==config.buildIdentity||proof.checked_at>now()||now()-proof.checked_at>=90_000)return false;
    try{const policy=JSON.parse(proof.policy_scope)?.[locale];if(policy?.locale!==locale||policy.reviewed!==true||typeof policy.version!=='string'||config.policyVersion!=null&&proof.policy_version!==config.policyVersion)return null;return {locale,key:createHash('sha256').update(JSON.stringify(policy)).digest('hex')};}catch{return null;}
  }
  if(availability)write(false,null);
  return {processingPolicy,processingAvailable:locale=>Boolean(processingPolicy(locale)),refreshAvailability};
}
