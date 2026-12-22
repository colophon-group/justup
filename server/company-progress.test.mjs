// Shared setup, acceptance-time priority and protected operator boundaries.
// Real SQLite and local files only; no provider, host or crawler execution.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,realpathSync,rmSync,chmodSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {createHash,randomUUID} from 'node:crypto';
import {openStore} from './store.mjs';
import {SCHEMA_VERSION} from './schema.mjs';
import {createFeed} from './feed.mjs';
import {createTasks} from './tasks.mjs';
import {createEntitlements,createAccessReader} from './entitlements.mjs';
import {createCompanyService} from './companies.mjs';
import {listRequestedCompany} from './company-test-fixtures.mjs';
import {createReadingPreferencesService} from './reading-preferences.mjs';
import {createCompanyProgress} from './company-progress.mjs';
import {readMonitoringApproval} from './company-monitoring.mjs';
import {companySetupCommand} from '../scripts/company-requests/setup.mjs';
import {createHandler} from './http.mjs';
import { databaseFile } from './fixtures/database-file.mjs';
import { createFreeWeekRecords } from './free-week.mjs';
import { FREE_WEEK_CONFIG, openPlus } from './sign-in-test-helper.mjs';

const AT=Date.parse('2026-11-01T12:00:00Z');
function fixture(t,{path=':memory:',at=AT,sharedState=false}={}) {
  const store=openStore(databaseFile(path,{sharedState,now:()=>at}),{sharedState});let clock=at;const db=store.db;t.after(()=>{if(db.isOpen)store.close();});
  db.exec("CREATE TABLE auth_accounts(id TEXT PRIMARY KEY) STRICT; INSERT INTO auth_accounts VALUES('alice'),('bob');");
  openPlus(db);const entitlements=createEntitlements({db,now:()=>clock,freeWeeks:createFreeWeekRecords({db,config:FREE_WEEK_CONFIG})}),access=createAccessReader({db,now:()=>clock});
  let policy=true;
  const authority=(id,{allowUnavailable=false,locale}={})=>{const current=access(id);return current&&(allowUnavailable||policy&&locale==='fr')?{account:{id},access:current}:null;};
  const feed=createFeed({db,now:()=>clock}),tasks=createTasks({db,now:()=>clock}),reading=createReadingPreferencesService({db,feed,ownerAuthority:authority,now:()=>clock});
  const companies=createCompanyService({db,feed,tasks,ownerAuthority:authority,readingPreferences:reading,now:()=>clock,recordDeletion:()=>{},model:{resolveCompany(){assert.fail('Published-company priority never invokes a model.');}}});
  const progress=createCompanyProgress({db,now:()=>clock,canonicalCompanyId:feed.canonicalCompanyId,accessForAccount:access});
  const id=listRequestedCompany({db,feed},{name:'Shared Company',domain:'shared.example.org',websiteUrl:'https://shared.example.org/',evidenceUrls:['https://shared.example.org/about']});
  const otherId=listRequestedCompany({db,feed},{name:'Other Company',domain:'other.example.org',websiteUrl:'https://other.example.org/',evidenceUrls:['https://other.example.org/about']});
  const ctx=(method,path,body,owner='alice',extra={})=>({method,path,url:new URL(`https://preview.example/api/v1${path}`),body,accountId:owner,viewer:{account:{id:owner},access:{fullAccess:false,premium:true}},interfaceLocale:'fr',...extra});
  const priority=(key='priority',owner='alice',companyId=id)=>companies.route(ctx('POST',`/account/companies/${companyId}/priority`,{requestKey:key},owner));
  function paid(owner,until=clock+60_000) {db.prepare("INSERT INTO access_subscriptions VALUES(?,?,1,'cancelled','monthly',?,0) ON CONFLICT(subscription_hash) DO UPDATE SET paid_through_at=excluded.paid_through_at").run(`subscription-${owner}`,owner,until);}
  const free=owner=>entitlements.startFreeWeek(owner,`${owner}@example.test`,clock);
  async function accept(owner='bob',{name='Shared Company',key=`ordinary-${owner}`,scope}={}) {
    const request=(await companies.route(ctx('POST','/company-requests',{input:name,requestKey:key,...(scope===undefined?{}:{scope})},owner))).body.request;
    return (await companies.route(ctx('POST',`/company-requests/${request.id}/accept`,{candidateId:request.candidate.id,previewRevision:request.previewRevision},owner,{idempotencyKey:`accept-${key}`}))).body.request;
  }
  return {store,db,feed,tasks,reading,companies,progress,id,otherId,ctx,priority,paid,free,access,accept,now:()=>clock,advance:ms=>clock+=ms,pause:()=>policy=false};
}

for(const grant of ['standard','paid'])test(`requests accepted during ${grant} access retain priority after expiry while new ordinary requests remain standard`,async t=>{
  const f=fixture(t,{at:Date.parse('2027-01-31T12:00:00Z')});
  if(grant==='paid'){f.paid('alice');f.paid('bob');}else{f.free('alice');f.free('bob');}
  assert.equal(f.access('alice').fullAccess,true);assert.equal(f.access('alice').premium,grant==='paid');
  const accepted=await f.accept(),priority=(await f.priority()).body.request;
  assert.equal(accepted.setup.priority,'premium');
  assert.equal(priority.status,'accepted');assert.equal(priority.setup.priority,'premium');assert.equal(priority.taskId,null);
  assert.equal(f.progress.pending().items[0].priority,'premium');
  assert.equal(f.db.prepare('SELECT count(*) n FROM justup_company_setups').get().n,1);
  assert.equal(f.db.prepare('SELECT count(*) n FROM access_subscriptions').get().n,grant==='paid'?2:0);
  assert.equal((await f.priority()).body.request.id,priority.id);
  const running=f.progress.update({companyId:f.id,expectedRevision:1,state:'in_progress',reason:'source_validation_pending'});
  f.advance(Date.parse(f.access('alice').until)-f.now());
  assert.equal(f.access('alice').fullAccess,false);
  assert.equal((await f.priority()).body.request.setup.priority,'premium');
  assert.equal((await f.accept()).setup.priority,'premium');
  await assert.rejects(f.priority('after-expiry'),{code:'access_denied',status:403});
  const ordinary=await f.accept('alice',{name:'Other Company',key:'after-expiry'});
  assert.equal(ordinary.setup.priority,'standard');
  assert.equal(f.progress.pending().items.find(item=>item.companyId===f.id).priority,'premium');
  assert.deepEqual(f.feed.companySetup(f.id),running);
  f.companies.deleteAccountData('alice');
  assert.equal(f.progress.pending().items[0].priority,'premium');
  assert.equal((await f.companies.route(f.ctx('GET','/company-requests',undefined,'bob'))).body.items[0].id,accepted.id);
  assert.deepEqual(f.feed.companySetup(f.id),running);
});

for(const grant of ['standard','paid'])test(`ordinary accepted requests stay standard when ${grant} access begins until an explicit priority action upgrades them`,async t=>{
  const f=fixture(t),ordinary=await f.accept();
  assert.equal(ordinary.setup.priority,'standard');
  if(grant==='paid')f.paid('bob');else f.free('bob');
  assert.equal((await f.accept()).setup.priority,'standard');
  assert.equal(f.progress.pending().items[0].priority,'standard');
  f.reading.route(f.ctx('PATCH',`/follows/${f.id}`,{followed:false,expectedRevision:1},'bob'));
  const running=f.progress.update({companyId:f.id,expectedRevision:1,state:'in_progress',reason:'source_validation_pending'});
  const upgraded=(await f.priority('explicit-upgrade','bob')).body.request;
  assert.equal(upgraded.id,ordinary.id);assert.equal(upgraded.setup.priority,'premium');
  assert.equal(f.progress.pending().items[0].priority,'premium');
  assert.deepEqual(f.reading.follows('bob').items,[]);assert.deepEqual(f.feed.companySetup(f.id),running);
  assert.equal(f.db.prepare("SELECT count(*) n FROM justup_company_requests WHERE owner_id='bob'").get().n,1);
});

test('priority is captured at acceptance rather than candidate creation',async t=>{
  const f=fixture(t);f.free('alice');
  const preview=(await f.companies.route(f.ctx('POST','/company-requests',{input:'Shared Company',requestKey:'before-expiry'}))).body.request;
  f.advance(7*86_400_000);
  const accepted=(await f.companies.route(f.ctx('POST',`/company-requests/${preview.id}/accept`,{candidateId:preview.candidate.id,previewRevision:1},'alice',{idempotencyKey:'after-expiry'}))).body.request;
  assert.equal(accepted.setup.priority,'standard');assert.equal(f.progress.pending().items[0].priority,'standard');
});

test('older accepted rows default to standard without inferring grants from current paid access',async t=>{
  const f=fixture(t),accepted=await f.accept();f.paid('bob');
  f.db.exec('ALTER TABLE justup_company_requests DROP COLUMN acceptance_priority');
  assert.equal(f.progress.pending().items[0].priority,'standard'); // Read-only handoff may precede feature initialization.
  for(let i=0;i<2;i++)createCompanyService({db:f.db,feed:f.feed,tasks:f.tasks});
  assert.equal((await f.accept()).setup.priority,'standard');
  assert.equal(f.db.prepare('SELECT acceptance_priority FROM justup_company_requests WHERE id=?').get(accepted.id).acceptance_priority,'standard');
  assert.equal(f.db.prepare('PRAGMA user_version').get().user_version,SCHEMA_VERSION);
  assert.throws(()=>f.db.prepare('UPDATE justup_company_requests SET acceptance_priority=? WHERE id=?').run('paid',accepted.id));
});

test('stored grants survive reopening storage after access expiry',async t=>{
  const directory=realpathSync(mkdtempSync(join(tmpdir(),'company-grant-')));t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const path=join(directory,'application.sqlite'),f=fixture(t,{path});f.free('bob');
  const accepted=await f.accept();f.store.close();
  const store=openStore(path);t.after(()=>store.close());const db=store.db,now=()=>AT+31*86_400_000;
  openPlus(db);const access=createAccessReader({db,now}),feed=createFeed({db,now}),tasks=createTasks({db,now});
  const companies=createCompanyService({db,feed,tasks,now}),progress=createCompanyProgress({db,now,accessForAccount:access});
  assert.equal(access('bob').fullAccess,false);
  assert.equal((await companies.route(f.ctx('GET','/company-requests',undefined,'bob'))).body.items[0].setup.priority,'premium');
  assert.equal(progress.pending().items[0].priority,'premium');
  assert.equal(db.prepare('SELECT acceptance_priority FROM justup_company_requests WHERE id=?').get(accepted.id).acceptance_priority,'premium');
});

test('limited ordinary acceptance and paid known-company priority share progress without exposing private grants publicly',async t=>{
  const f=fixture(t),free=await f.accept();
  assert.equal(free.setup.state,'queued');assert.equal(free.setup.priority,'standard');assert.equal(free.setup.revision,1);
  await assert.rejects(f.priority(),{code:'access_denied',status:403}); // Copied viewer premium does not grant access.
  f.paid('alice');const paid=(await f.priority()).body.request;
  assert.equal(paid.status,'accepted');assert.equal(paid.companyId,free.companyId);assert.equal(paid.setup.priority,'premium');
  assert.equal(f.progress.pending().items.length,1);assert.equal(f.progress.pending().items[0].priority,'premium');
  assert.equal(f.db.prepare('SELECT count(*) n FROM justup_company_setups').get().n,1);assert.equal(f.tasks.get('alice',paid.taskId),null);
  const shared=f.progress.update({companyId:f.id,expectedRevision:1,state:'in_progress',reason:'source_validation_pending'});
  assert.equal(shared.revision,2);
  for(const owner of ['alice','bob'])assert.equal((await f.companies.route(f.ctx('GET','/company-requests',undefined,owner))).body.items[0].setup.state,'in_progress');
  const publicCompany=f.feed.company(f.id);assert.deepEqual(publicCompany.setup,{state:'in_progress',reason:'source_validation_pending',nextAction:'await_validation',updatedAt:new Date(AT).toISOString()});
  for(const forbidden of ['alice','bob','premium','scope','requester'])assert.equal(JSON.stringify(publicCompany).includes(forbidden),false);
  assert.equal(publicCompany.coverage.state,'requested');
  f.advance(60_001);
  assert.equal((await f.companies.route(f.ctx('GET','/company-requests',undefined,'alice'))).body.items[0].setup.priority,'premium');
  assert.equal(f.progress.pending().items[0].priority,'premium');assert.equal((await f.priority()).body.request.id,paid.id);
  assert.equal(f.feed.company(f.otherId).setup.state,'blocked');assert.equal(f.feed.company(f.otherId).setup.updatedAt,null);
});

test('priority retries reuse confirmed relationships and explicit unfollow, reject conflicts and enforce current policy locale',async t=>{
  const f=fixture(t);f.paid('alice');const first=(await f.priority()).body.request;
  assert.equal((await f.priority()).body.request.id,first.id);assert.equal((await f.priority('another-key')).body.request.id,first.id);
  assert.equal(f.db.prepare("SELECT count(*) n FROM justup_company_requests WHERE owner_id='alice'").get().n,1);
  assert.equal(f.reading.follows('alice').revision,1);
  f.reading.route(f.ctx('PATCH',`/follows/${f.id}`,{followed:false,expectedRevision:1}));
  await f.priority();await f.priority('new-key');assert.deepEqual(f.reading.follows('alice').items,[]);
  await assert.rejects(f.priority('priority','alice',f.otherId),{code:'idempotency_conflict'});
  await assert.rejects(f.priority('missing','alice','missing'),{code:'not_found'});
  await assert.rejects(f.companies.route(f.ctx('POST',`/account/companies/${f.id}/priority`,{requestKey:'bad',premium:true})),{code:'invalid_input'});
  await assert.rejects(f.companies.route({...f.ctx('POST',`/account/companies/${f.id}/priority`,{requestKey:'english'}),interfaceLocale:'en'}),{code:'policy_unavailable'});
  f.pause();await assert.rejects(f.priority('paused'),{code:'policy_unavailable'});
  assert.equal((await f.companies.route(f.ctx('GET','/company-requests'))).body.items[0].setup.priority,'premium');
});

test('progress CAS is idempotent, rejects stale changes and cannot manufacture monitoring from a boolean or weekly history',async t=>{
  const f=fixture(t);await f.accept();
  const input={companyId:f.id,expectedRevision:1,state:'blocked',reason:'source_validation_pending'},first=f.progress.update(input);
  assert.deepEqual(f.progress.update(input),first);assert.equal(first.revision,2);
  assert.throws(()=>f.progress.update({...input,state:'queued',reason:'operator_handoff_pending'}),{code:'revision_conflict'});
  for(const bad of [{state:'monitoring',reason:null},{state:'blocked',reason:'arbitrary private configuration'},{state:'active',reason:'source_validation_pending'}])assert.throws(()=>f.progress.update({...input,expectedRevision:2,...bad}),{code:'invalid_input'});
  f.db.exec('CREATE TABLE hiring_wire_editions(snapshot_json TEXT) STRICT');f.db.prepare('INSERT INTO hiring_wire_editions VALUES(?)').run(JSON.stringify({sourceVersion:'jobseek-coverage-v2',active:true,companyId:f.id}));
  assert.equal(f.feed.company(f.id).setup.state,'blocked');assert.equal(f.feed.company(f.id).coverage.state,'requested');
  f.companies.deleteAccountData('bob');assert.equal(f.progress.pending().items.length,0);assert.equal(f.feed.company(f.id).setup.state,'blocked');
  assert.throws(()=>f.progress.update({...input,expectedRevision:2,state:'queued',reason:'operator_handoff_pending'}),{code:'not_found'});
});

test('removing one requester drops its current priority while preserving shared progress and another free requester',async t=>{
  const f=fixture(t),free=await f.accept();f.paid('alice');const paid=(await f.priority()).body.request;
  f.progress.update({companyId:f.id,expectedRevision:1,state:'in_progress',reason:'source_validation_pending'});
  await f.companies.route(f.ctx('DELETE',`/company-requests/${paid.id}`,undefined,'alice'));
  assert.equal(f.progress.pending().items[0].priority,'standard');assert.equal(f.progress.pending().items[0].state,'in_progress');
  assert.equal((await f.companies.route(f.ctx('GET','/company-requests',undefined,'bob'))).body.items[0].id,free.id);
  await f.priority('new-relationship');assert.equal(f.progress.pending().items[0].priority,'premium');
  f.companies.deleteAccountData('alice');f.reading.deleteAccountData('alice');f.db.prepare("DELETE FROM auth_accounts WHERE id='alice'").run();
  assert.equal(f.feed.company(f.id).setup.state,'in_progress');assert.equal(f.progress.pending().items.length,1);
});

test('operator handoff bounds scopes and rows and preserves accepted premium ordering through access expiry',async t=>{
  const f=fixture(t),other=(await f.companies.route(f.ctx('POST','/company-requests',{input:'Other Company',requestKey:'other'},'bob'))).body.request;
  await f.companies.route(f.ctx('POST',`/company-requests/${other.id}/accept`,{candidateId:other.candidate.id,previewRevision:1},'bob',{idempotencyKey:'other-accept'}));
  f.advance(1);f.paid('alice');await f.priority();
  for(let i=0;i<12;i++) {
    const request=(await f.companies.route(f.ctx('POST','/company-requests',{input:'Shared Company',requestKey:`scope-${i}`,scope:`Region ${i}`},'bob'))).body.request;
    await f.companies.route(f.ctx('POST',`/company-requests/${request.id}/accept`,{candidateId:request.candidate.id,previewRevision:1},'bob',{idempotencyKey:`scope-accept-${i}`}));
  }
  const publicCursor=f.feed.companies({limit:1}).nextCursor,first=f.progress.pending({limit:1});
  assert.equal(first.truncated,true);assert.equal(first.items[0].companyId,f.id);assert.equal(first.items[0].requestedScopeCount,12);assert.equal(first.items[0].requestedScopes.length,8);
  f.progress.update({companyId:f.id,expectedRevision:1,state:'in_progress',reason:'source_validation_pending'});
  assert.throws(()=>f.feed.companies({cursor:publicCursor}),{code:'stale_cursor'});
  f.advance(60_001);assert.equal(f.progress.pending({limit:1}).items[0].companyId,f.id);
  assert.throws(()=>f.progress.pending({limit:51}),{code:'invalid_limit'});
});

test('shared website metadata keeps source-company priority separate from an earlier request',async t=>{
  const f=fixture(t);await f.accept();const iso=new Date(AT).toISOString();
  f.store.importSnapshot({schemaVersion:1,snapshotAt:iso,verifiedAt:iso,observations:[],companyIdentities:[{companyId:'source-alias',officialDomain:'shared.example.org'}],jobs:[{
    id:'source-job',companyId:'source-alias',companyName:'Shared Company',companySlug:'shared-company',title:'Engineer',sourceUrl:'https://shared.example.org/jobs/1',active:true,reserved:false,hasContent:true,
    firstObserved:new Date(AT-3*86_400_000).toISOString(),lastObserved:iso,locales:[],locations:[],employmentTypes:[],seniority:null,salary:null,bodyText:null,
    evidence:{source:'jobseek_public',metadataFetchedAt:iso,bodyFetchedAt:null,bodyUrl:null,bodySha256:null,textSha256:null,bodyBytes:0,normalizationVersion:1,truncated:false}
  }]});
  f.paid('alice');const first=(await f.priority('alias-key','alice','source-alias')).body.request;
  assert.equal(first.companyId,'source-alias');assert.notEqual((await f.priority('parent-key')).body.request.id,first.id);
  assert.equal((await f.priority('alias-key','alice','source-alias')).body.request.id,first.id);
  assert.equal((await f.priority('other-key','alice','source-alias')).body.request.id,first.id);assert.equal(f.progress.pending().items.length,2);
  assert.equal(f.db.prepare('SELECT count(*) n FROM justup_company_setups').get().n,2);
  assert.equal(f.feed.company('source-alias').setup.state,'queued');assert.equal(f.feed.company('source-alias').coverage.state,'imported_snapshot');
});

test('operator CLI reads bounded private handoff and CAS progress only from protected current-epoch storage',async t=>{
  const directory=realpathSync(mkdtempSync(join(tmpdir(),'company-setup-')));t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const path=join(directory,'application.sqlite');
  const f=fixture(t,{path});await f.accept();f.paid('alice');await f.priority();
  const env={JUSTUP_DB_PATH:path},pending=()=>companySetupCommand({env,args:['pending','--limit','1'],now:()=>AT});
  const first=pending();assert.equal(first.items.length,1);assert.equal(first.items[0].priority,'premium');assert.equal(first.truncated,false);
  assert.equal(JSON.stringify(first).includes('alice'),false);assert.equal(JSON.stringify(first).includes('bob'),false);
  const args=['update','--company',f.id,'--revision','1','--state','in_progress','--reason','source_validation_pending'];
  assert.equal(companySetupCommand({env,args,now:()=>AT}).revision,2);assert.equal(pending().items[0].state,'in_progress');
  assert.throws(()=>companySetupCommand({env,args:['pending','--limit','51']}));
  assert.throws(()=>companySetupCommand({env,args:['update','--company',f.id,'--revision','2','--state','monitoring','--reason','source_validation_pending']}));
  chmodSync(path,0o644);assert.throws(pending);chmodSync(path,0o600);
  const link=join(directory,'link.sqlite');symlinkSync(path,link);assert.throws(()=>companySetupCommand({env:{...env,JUSTUP_DB_PATH:link},args:['pending']}));
  chmodSync(directory,0o755);assert.throws(pending);chmodSync(directory,0o700);
  assert.equal(f.db.prepare('PRAGMA user_version').get().user_version,SCHEMA_VERSION);
});

test('operator CLI works on shared storage for the state group', async t => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'company-setup-shared-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'application.sqlite');
  chmodSync(directory, 0o2770);
  const priorMask = process.umask(0o007);
  try {
    const f = fixture(t, { path, sharedState: true });
    f.paid('alice'); await f.priority();
    const env = { JUSTUP_DB_PATH: path, JUSTUP_SHARED_STATE: 'true' };
    const pending = () => companySetupCommand({ env, args: ['pending'], now: () => AT });
    assert.equal(pending().items.length, 1);
    const args = ['update', '--company', f.id, '--revision', '1', '--state', 'in_progress', '--reason', 'source_validation_pending'];
    assert.equal(companySetupCommand({ env, args, now: () => AT }).revision, 2);
    assert.equal(pending().items[0].state, 'in_progress');
  } finally { process.umask(priorMask); }
});

for(const grant of ['standard','paid'])test(`known-company priority HTTP admits active ${grant} access and enforces session, Origin, CSRF and exact locale policy`,async t=>{
  const f=fixture(t),origin='https://preview.example',token='a'.repeat(43);
  const config={allowedOrigin:origin,sourceCommit:'a'.repeat(40),csrfSecret:'x'.repeat(32),policiesReviewed:true,
    policyLocales:{fr:{privacyUrl:origin+'/privacy.fr.html',usageUrl:origin+'/usage.fr.html',version:'reviewed-fr',reviewed:true}},
    policyAssetProof:{origin,sourceCommit:'a'.repeat(40),assetsSha256:'b'.repeat(64),plus:false,locales:{fr:{version:'reviewed-fr',privacySha256:'c'.repeat(64),usageSha256:'d'.repeat(64)}}}};
  const auth={cleanup:()=>{},session:value=>value===token?{account:{id:'alice'},expiresAt:AT+100_000,access:{premium:true,fullAccess:true}}:null};
  const server=createServer(createHandler({auth,db:f.db,feed:f.feed,tasks:f.tasks,services:[f.companies,f.reading],config,now:()=>AT}));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>{server.closeAllConnections();server.close(resolve);}));
  const base=`http://127.0.0.1:${server.address().port}/api/v1`,cookie=`__Host-justup_session=${token}`;
  const session=await (await fetch(base+'/session',{headers:{Cookie:cookie,'X-Justup-Locale':'fr'}})).json();
  const headers={Cookie:cookie,Origin:origin,'X-CSRF-Token':session.csrfToken,'Content-Type':'application/json','X-Justup-Locale':'fr'};
  const post=(extra,key='http-priority')=>fetch(`${base}/account/companies/${f.id}/priority`,{method:'POST',headers:{...headers,...extra},body:JSON.stringify({requestKey:key})});
  assert.equal((await post({Cookie:''})).status,401);
  assert.equal((await post({Origin:'https://other.example'})).status,403);
  assert.equal((await post({'X-CSRF-Token':'b'.repeat(43)})).status,403);
  const free=await post();assert.equal(free.status,403);assert.equal((await free.json()).error.code,'access_denied');
  if(grant==='paid')f.paid('alice');else f.free('alice');
  assert.equal((await post({'X-Justup-Locale':'en'})).status,503);
  const accepted=await post();assert.equal(accepted.status,200);const request=(await accepted.json()).request;assert.equal(request.setup.priority,'premium');
  assert.equal((await post()).status,200);assert.equal(f.db.prepare('SELECT count(*) n FROM justup_company_requests').get().n,1);
  f.advance(grant==='paid'?60_001:7*86_400_000);
  assert.equal((await post()).status,200);assert.equal((await post({},'after-expiry')).status,403);
});

function sourceReceipt(companyId, boardId, revision, at, current=true, reason='no_complete_check') {
  const raw = Buffer.from(JSON.stringify({
    schemaVersion:1, sourceVersion:'jobseek-monitoring-v1', companyId, boardId, revision,
    observedAt:new Date(at).toISOString(), state:current?'current':'unavailable',
    reason:current?null:reason,
    verifiedAt:current?new Date(at-1000).toISOString():null,
    expiresAt:current?new Date(at+60_000).toISOString():null
  })+'\n');
  return {boardId, revision, sha256:createHash('sha256').update(raw).digest('hex'), receiptBase64:raw.toString('base64')};
}

test('operator receipts bind complete board sets to exact requester scopes and outlive request deletion only as public evidence',async t=>{
  const directory=realpathSync(mkdtempSync(join(tmpdir(),'company-monitoring-')));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const path=join(directory,'application.sqlite');
  const f=fixture(t,{path});
  const alice=await f.accept('alice',{scope:'Zurich engineering'}),bob=await f.accept('bob',{scope:'Geneva operations'});
  const sourceCompanyId=f.id, first=randomUUID(), second=randomUUID(), revision=randomUUID();
  const env={JUSTUP_DB_PATH:path}, now=f.now;
  const operator=(args, input)=>companySetupCommand({env,now,args,stdin:()=>Buffer.from(JSON.stringify(input))});
  assert.deepEqual(operator(['monitoring-requests','--company',f.id]).items,[
    {id:alice.id,scope:'Zurich engineering'}, {id:bob.id,scope:'Geneva operations'}
  ].sort((a,b)=>a.id.localeCompare(b.id)));
  const options={schemaVersion:2,companyId:f.id,expectedRevision:1,sourceCompanyId,company:null,
    receipts:[sourceReceipt(sourceCompanyId,first,revision,AT),sourceReceipt(sourceCompanyId,second,revision,AT)],
    requests:[{id:alice.id,scope:'Zurich engineering'}]};
  const apply=(input,args=[input.companyId,input.sourceCompanyId])=>operator(['record-monitoring',...args],input);
  const recorded=(revision,changed)=>({event:'record_monitoring',companyId:f.id,catalogueId:f.id,revision,changed});
  assert.throws(()=>apply({...options,requests:[{...options.requests[0],scope:'Geneva operations'}]}),{code:'revision_conflict'});
  assert.throws(()=>apply({...options,receipts:[{...options.receipts[0],sha256:'0'.repeat(64)}]}),{code:'invalid_input'});
  assert.throws(()=>apply({...options,sourceCompanyId:randomUUID()}),{code:'invalid_input'});
  for(const args of [[f.otherId,f.id],[f.id,f.otherId]])assert.throws(()=>apply(options,args),{code:'approval_mismatch'});
  for(const args of [[],[f.id],[f.id,f.id,'more'],[f.id,'$(id)'],['../'+f.id,f.id]])assert.throws(()=>apply(options,args),{code:'dependency_unavailable'});
  assert.equal(f.feed.company(f.id).setup.state,'queued');
  assert.deepEqual(apply(options),recorded(2,true));
  assert.deepEqual(apply(options),recorded(2,false));
  const listed=operator(['published','--limit','1']);
  assert.equal(listed.items.length,1);assert.equal(listed.truncated,true);
  const [older]=operator(['published']).items.slice(-1);
  assert.notEqual(older.catalogueId,listed.items[0].catalogueId);
  assert.deepEqual(operator(['published','--company',older.catalogueId]),{items:[older],truncated:false});
  assert.deepEqual(operator(['published','--company',randomUUID()]),{items:[],truncated:false});
  for(const args of [['--company'],['--company','$(id)'],['--company',f.id,'--limit','1']])assert.throws(()=>operator(['published',...args]),{code:'dependency_unavailable'});
  assert.doesNotMatch(JSON.stringify(operator(['published'])),/alice|bob|Zurich|Geneva/u);
  for(const args of [[],[f.id,f.id],[f.id,f.id,'0'],[f.id,'$(id)','2']])assert.throws(()=>operator(['make-private',...args]),{code:'dependency_unavailable'});
  assert.throws(()=>operator(['make-private',f.id,f.id,'1']),{code:'revision_conflict'});
  const status=async owner=>(await f.companies.route(f.ctx('GET','/company-requests',undefined,owner))).body.items[0];
  assert.equal((await status('alice')).setup.state,'monitoring');
  assert.equal((await status('alice')).monitoringStartedAt,new Date(AT).toISOString());
  assert.equal((await status('bob')).setup.state,'queued');
  assert.equal((await status('bob')).monitoringStartedAt,undefined);
  assert.equal(f.feed.company(f.id).setup.state,'monitoring');
  assert.deepEqual(f.progress.pending().items[0].requestedScopes,['Geneva operations']);
  assert.ok(!JSON.stringify(f.feed.company(f.id)).includes(first));
  f.advance(500);
  assert.deepEqual(apply({...options,expectedRevision:2,receipts:[sourceReceipt(sourceCompanyId,second,revision,f.now(),false)],requests:[]}),recorded(3,true));
  assert.throws(()=>apply(options),{code:'revision_conflict'});
  assert.equal((await status('alice')).setup.state,'blocked');
  assert.equal((await status('alice')).monitoringStartedAt,new Date(AT).toISOString());
  assert.equal(f.feed.company(f.id).setup.state,'monitoring'); // The independently verified board remains available.
  f.advance(59_500);
  assert.equal(f.feed.company(f.id).setup.state,'blocked');
  f.companies.deleteAccountData('alice');
  assert.equal(f.db.prepare('SELECT 1 FROM justup_company_requests WHERE id=?').get(alice.id),undefined);
  assert.equal(f.db.prepare('SELECT count(*) count FROM justup_company_monitoring').get().count,2);
  assert.equal((await status('bob')).setup.state,'queued');
});

test('a retired scope receipt cannot withdraw a newer verified revision', async t=>{
  const f=fixture(t), request = await f.accept();
  const sourceCompanyId=f.id, board=randomUUID(), retired=randomUUID(), active=randomUUID();
  const approval={schemaVersion:2, companyId:f.id, expectedRevision:1, sourceCompanyId, company:null,
    receipts:[sourceReceipt(sourceCompanyId,board,active,AT)],requests:[{id:request.id,scope:null}]};
  const apply=value=>{
    const input=readMonitoringApproval(Buffer.from(JSON.stringify(value)),f.now());
    f.db.exec('BEGIN IMMEDIATE');
    try {return f.progress.applyMonitoring(input);} finally {f.db.exec('COMMIT');}
  };
  assert.equal(apply(approval).changed,true);
  f.advance(500);
  assert.deepEqual(apply({...approval,expectedRevision:2,requests:[],
    receipts:[sourceReceipt(sourceCompanyId,board,retired,f.now(),false,'scope_changed')]}),
    {companyId:f.id,revision:2,changed:false});
  assert.equal(f.feed.company(f.id).setup.state,'monitoring');
});

test('a requested company lists the posts of its source, also while monitoring has a gap', async t=>{
  const f=fixture(t), request=await f.accept(), sourceCompanyId=f.id, board=randomUUID(), revision=randomUUID();
  const approval={schemaVersion:2, companyId:f.id, expectedRevision:1, sourceCompanyId, company:null,
    receipts:[sourceReceipt(sourceCompanyId,board,revision,AT)],requests:[{id:request.id,scope:null}]};
  const apply=value=>{
    const input=readMonitoringApproval(Buffer.from(JSON.stringify(value)),f.now());
    f.db.exec('BEGIN IMMEDIATE');
    try {return f.progress.applyMonitoring(input);} finally {f.db.exec('COMMIT');}
  };
  apply(approval);
  f.store.importSnapshot({schemaVersion:1,snapshotAt:new Date(AT).toISOString(),verifiedAt:new Date(AT).toISOString(),
    observations:[],jobs:['role-1','role-2'].map(id=>({
      id,companyId:sourceCompanyId,companyName:'Shared Company',companySlug:'shared',
      title:id,sourceUrl:'https://shared.example.org/jobs/'+id,active:true,reserved:false,hasContent:true,
      firstObserved:new Date(AT-3*86400000).toISOString(),lastObserved:new Date(AT).toISOString(),locales:['en'],locations:[],
      employmentTypes:[],seniority:null,salary:null,bodyText:null,evidence:{source:'jobseek_public',metadataFetchedAt:new Date(AT).toISOString(),
        bodyFetchedAt:null,bodyUrl:null,bodySha256:null,textSha256:null,bodyBytes:0,normalizationVersion:1,truncated:false},
    }))});
  const positions=f.feed.companyPositions(f.id,{limit:1});
  assert.equal(positions.items[0].company.id,f.id);
  assert.equal(positions.items[0].id,'role-1');
  assert.equal(positions.continuation.state,'open');
  assert.equal(f.feed.searchResults({}, { scope: {} }).items[0].company.id,sourceCompanyId);
  f.advance(500);
  apply({...approval,expectedRevision:2,requests:[],
    receipts:[sourceReceipt(sourceCompanyId,board,revision,f.now(),false)]});
  assert.equal(f.feed.company(f.id).setup.state,'blocked');
  assert.deepEqual(f.feed.companyPositions(f.id,{cursor:positions.continuation.cursor}).items.map(item=>item.id),['role-2']);
});
