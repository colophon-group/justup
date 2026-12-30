// API/queue contracts for ephemeral visitor searches. All models, identities and
// postings are synthetic; only localhost HTTP is used.
import { TEST_TOKEN } from './local-providers.mjs';
import { createFakeModelClient } from './model-fake.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { syntheticPolicyProof } from './policy-test-fixtures.mjs';
import { randomBytes } from 'node:crypto';
import { createApplication,prepareRestoredDatabase } from './main.mjs';
import { skipRestoredBilling } from './restored-billing.mjs';
import { openStore } from './store.mjs';
import { deletionJournalPath } from './database.mjs';
import { createAuth } from './auth.mjs';
import { createCodeMailbox, FREE_WEEK_CONFIG,deleteAccountWithCode,endFreeWeek,SIGN_IN_CONFIG,signInWithCode } from './sign-in-test-helper.mjs';
import { createIntentService } from './intent.mjs';
import { createCompanyService } from './companies.mjs';
import { createMatchingService } from './matching.mjs';
import { fakeDescriptions } from './jev-fake.mjs';
import { CLASSIFIER_VERSION } from './jev.mjs';
import { SWEEP_TTL_MS } from './feed.mjs';
import { createVisitorIdentity,createVisitorService } from './visitor.mjs';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname,join } from 'node:path';
import { createProductRecords } from './product-records.mjs';
import { createAccessReader } from './entitlements.mjs';
import { DatabaseSync } from 'node:sqlite';
import { request as httpRequest } from 'node:http';
import { databaseFile } from './fixtures/database-file.mjs';
import { ensureAccount, ensureOwner } from './fixtures/owners.mjs';
const DESCRIPTIONS = fakeDescriptions('The role provides a documented four day working week with full compensation. '.repeat(5));

const START=Date.parse('2026-10-31T12:00:00Z'),DAY=86_400_000,ORIGIN='https://preview.example.org';
const EMPTY_WORKSPACE={revision:0,state:{activeSearchId:null,drafts:{}},viewed:[],recoveredDrafts:[]};
async function assertEmptyBootstrap(c){const workspace=await c.request('/visitor/workspace'),searches=await c.request('/visitor/searches');assert.equal(workspace.status,200);assert.deepEqual(workspace.body,EMPTY_WORKSPACE);assert.equal(searches.status,200);assert.deepEqual(searches.body,{items:[]});}
function diskRuntime(t){const dir=mkdtempSync(join(tmpdir(),'justup-visitor-workspace-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));return {dbPath:join(dir,'state.sqlite')};}
const FILTERS=['companyInclude','companyExclude','titleAny','locations','workplaces','employmentTypes','postingLanguages','seniority'];
// A model client whose availability the test switches, as an outage would.
const availableWhen=(on,client)=>({...client,available:workload=>on()&&client.available(workload)});
function interpretation({residual=false,filters={titleAny:['engineer']}}={}) {
  const bindings=Object.entries(filters).map(([field,values])=>({field,values}));
  return {title:'Engineering',configuration:{schemaVersion:1,filters:{...Object.fromEntries(FILTERS.map(k=>[k,null])),...filters},residualAi:residual?{condition:'A documented four day working week.',requirementIds:['ai']}:null},requirements:[{id:'role',text:Object.values(filters).flat().join(' ')||'Any job',handling:'primary',reason:'Stated criteria.',bindings,companyReference:null},...(residual?[{id:'ai',text:'A documented four day working week.',handling:'ai',reason:'Needs posting evidence.',bindings:[],companyReference:null}]:[])]};
}
async function setup(t,{model,modelAvailable=true,companyModel,provider,residual=false,visitor:visitorConfig,policiesReviewed=true,realAuth=false,measurement=false,accountCleanup=()=>{},runtime={}}={}) {
  let time=START,modelCalls=0,providerCalls=0,companyCalls=0,failNextHandoff=false;
  const accounts=new Map(['one','two'].map(id=>[id,{id,email:`${id}@example.test`,access:{kind:'paid',fullAccess:true,legacy:false,premium:false,billingEnabled:false,until:null}}]));
  const sessions=new Map();let identity,intent,matching,visitor,companies,records;
  const config={dbPath:':memory:',sourceCommit:'a'.repeat(40),buildIdentity:'synthetic-build',allowedOrigin:ORIGIN,policiesReviewed,privacyUrl:`${ORIGIN}/privacy.html`,usageUrl:`${ORIGIN}/usage.html`,policyVersion:'test-reviewed',policyAssetProof:syntheticPolicyProof({origin:ORIGIN,sourceCommit:'a'.repeat(40),version:'test-reviewed'}),visitor:visitorConfig,...SIGN_IN_CONFIG,...runtime,rateLimits:{...runtime.rateLimits}};
  databaseFile(config.dbPath,{now:()=>time});
  const app=await createApplication({now:()=>time,config,
    authFactory:realAuth?undefined:({db,deleteAccountData})=>{ensureAccount(db,'one','one@example.test',START);ensureAccount(db,'two','two@example.test',START);return {cleanup:accountCleanup,acceptPolicy:()=>null,accessForAccount:id=>accounts.get(id)?.access??null,
      session:token=>{const id=sessions.get(token),a=accounts.get(id);return a?{account:{id:a.id,email:a.email},expiresAt:time+DAY,access:a.access}:null;},
      browsersOf:()=>null,
      signIn({email},{consume,afterAuthenticated}) {const a=[...accounts.values()].find(account=>account.email===email);const token=randomBytes(32).toString('base64url');db.exec('BEGIN IMMEDIATE');try{consume();sessions.set(token,a.id);const result={token,account:a,expiresAt:time+DAY};afterAuthenticated({db,accountId:a.id});if(failNextHandoff){failNextHandoff=false;throw Object.assign(new Error('safe'),{code:'dependency_unavailable',status:503});}db.exec('COMMIT');return {...result,created:false};}catch(error){db.exec('ROLLBACK');sessions.delete(token);throw error;}},
      logout:token=>sessions.delete(token),
      deleteAccount:(token,{consume})=>{const id=sessions.get(token);db.exec('BEGIN IMMEDIATE');try{consume();deleteAccountData(id);accounts.delete(id);sessions.delete(token);db.exec('COMMIT');return {deleted:true};}catch(e){db.exec('ROLLBACK');throw e;}},
    };},serviceFactories:[deps=>{
      identity=createVisitorIdentity(deps);
      if(measurement){records=createProductRecords({...deps,ownerAuthority:identity.principal});deps={...deps,records};}
      const ownership={ownerAuthority:identity.principal,visitorIdentity:identity,taskAdmission:identity.admitMatching};
      matching=createMatchingService({...deps,...ownership,descriptions:DESCRIPTIONS,provider:{classifierVersion:CLASSIFIER_VERSION,available:()=>true,classify:async args=>{providerCalls++;return provider?provider(args):{decisions:args.jobs.map(j=>({id:j.id,decision:j.id.includes('rejected')?'rejected':'accepted'}))};}}});
      intent=createIntentService({...deps,...ownership,matching,onSearchCreated:event=>visitor.searchCreated(event),onSearchDeleted:event=>visitor.searchDeleted(event),client:availableWhen(()=>modelAvailable,createFakeModelClient({db:deps.db,answers:{search_intent:args=>{modelCalls++;return model?model(args):interpretation({residual});}}}))});
      visitor=createVisitorService({...deps,identity,intent,matching});companies=createCompanyService({...deps,...ownership,model:{resolveCompany:async args=>{companyCalls++;return companyModel?companyModel(args):{status:'unresolved',candidate:null,clarification:'Synthetic unresolved company'};}}});return [intent,matching,visitor,companies,...(records?[records]:[])];
    }]});
  const rows=[['hidden-accepted',.5,'Engineer'],['hidden-rejected',1.2,'Engineer'],['hidden-primary-excluded',1.5,'Designer'],['visible-accepted',3,'Engineer'],['visible-rejected',4,'Engineer']];
  app.store.importSnapshot({schemaVersion:1,snapshotAt:new Date(time).toISOString(),verifiedAt:new Date(time).toISOString(),jobs:rows.map(([id,age,title])=>{
    return {id,companyId:'example',companyName:'Example',companySlug:'example',title,sourceUrl:`https://example.org/careers/${id}`,active:true,reserved:false,hasContent:true,firstObserved:new Date(time-age*DAY).toISOString(),lastObserved:new Date(time).toISOString(),locales:['en'],locations:[{name:'Zurich, Switzerland',workplace:'onsite'}],employmentTypes:['full_time'],seniority:null,salary:null,evidence:{source:'jobseek_public',metadataFetchedAt:new Date(time).toISOString()}};}),observations:[],});
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));t.after(()=>{app.server.closeAllConnections();return app.close();});
  const base=`http://127.0.0.1:${app.server.address().port}/api/v1`;
  const mailbox=createCodeMailbox({db:app.store.db,now:()=>time});
  function client(){const jar=new Map();let csrf;
    async function request(path,{method='GET',body,headers={}}={}){const res=await fetch(base+path,{method,headers:{Cookie:[...jar].map(([k,v])=>`${k}=${v}`).join('; '),...(method==='GET'?{}:{Origin:ORIGIN,'X-CSRF-Token':csrf,'Content-Type':'application/json'}),...headers},...(body===undefined?{}:{body:JSON.stringify(body)})});for(const item of res.headers.getSetCookie()){const pair=item.split(';')[0],i=pair.indexOf('=');jar.set(pair.slice(0,i),pair.slice(i+1));}const value=await res.json();if(value.csrfToken)csrf=value.csrfToken;return {status:res.status,body:value,res};}
    return {request,jar,snapshot:()=>({jar:[...jar],csrf}),restore:snapshot=>{jar.clear();for(const [k,v]of snapshot.jar)jar.set(k,v);csrf=snapshot.csrf;},session:()=>request('/session'),
      login:name=>signInWithCode({post:(path,body)=>request(path,{method:'POST',body}),mailbox,email:`${name}@example.test`,usageVersion:'test-reviewed'}),
      deleteAccount:()=>deleteAccountWithCode({call:(method,path,body)=>request(path,{method,body}),mailbox})};
  }
  async function work(kind){const task=app.tasks.claim({workerId:'test-runner',kinds:[kind]});assert(task,`expected ${kind}`);const handler=(kind==='search_intent'?intent:kind==='company_resolution'?companies:matching).runTask;const result=await (records?records.runTask(task,handler):handler(task));if(!result.committed)app.tasks.complete(task.id,task.leaseToken,result);records?.taskFinished(task);return result;}
  async function create(c,key='create',query='Engineer'){const reply=await c.request('/visitor/searches',{method:'POST',body:{query,requestKey:key}});assert.equal(reply.status,202,JSON.stringify(reply.body));await work('search_intent');return reply.body.search.id;}
  const results=(c,id,suffix='')=>c.request(`/visitor/searches/${id}/results?revision=1${suffix}`);
  return {app,config,client,work,create,results,time:()=>time,identity,intent,matching,visitor,records,accounts,sessions,advance:ms=>time+=ms,modelCalls:()=>modelCalls,providerCalls:()=>providerCalls,companyCalls:()=>companyCalls,failHandoff:()=>failNextHandoff=true};
}

// Two page-local CSRF snapshots share one browser cookie jar. Consume the real
// replies first, then publish their cookies in a deliberate transport order.
for(const order of [[0,1],[1,0]])test(`logout guest bootstraps converge in reply order ${order.join('-')} without replaying credentials`,async t=>{
  const s=await setup(t,{realAuth:true,runtime:{...diskRuntime(t),rateLimits:{read:200,mutation:100}}});
  for(const name of ['first-reader','second-reader'])s.app.auth.signIn({email:`${name}@example.test`});
  const browser=s.client();await browser.session();
  const codeRequest=(client,headers={})=>client.request('/auth/code',{method:'POST',body:{email:'second-reader@example.test',acceptance:{usageVersion:'test-reviewed',locale:'en',adultAndCapable:true},personCheck:TEST_TOKEN},headers});
  const first=await browser.login('first-reader');assert.equal(first.status,200);
  const signedIn=browser.snapshot();
  assert.equal((await browser.request('/workspace',{method:'PATCH',body:{expectedRevision:0,activeSearchId:null,drafts:{new:'Account A private draft'}}})).status,200);
  assert.equal((await browser.request('/session/logout',{method:'POST',body:{}})).status,200);
  const afterLogout=browser.snapshot(),pages=[s.client(),s.client()];
  for(const page of pages)page.restore(afterLogout);
  const replies=await Promise.all(pages.map(page=>page.session()));
  for(const reply of replies){assert.equal(reply.status,200);assert.equal(reply.body.user,null);assert.equal(reply.body.visitor,null);}
  assert.ok(replies[0].body.csrfToken===replies[1].body.csrfToken,'competing session JSON must agree before either reply wins the shared cookie jar');
  let sharedJar=afterLogout.jar;
  for(const index of order)sharedJar=pages[index].snapshot().jar;
  for(let i=0;i<pages.length;i++)pages[i].restore({jar:sharedJar,csrf:replies[i].body.csrfToken});
  assert.equal((await codeRequest(pages[order[0]],{'X-CSRF-Token':signedIn.csrf})).status,403);
  assert.equal((await codeRequest(pages[order[0]],{Origin:'https://other.example'})).status,403);
  const second=await pages[order[0]].login('second-reader');assert.equal(second.status,200);assert.equal(second.body.user.email,'second-reader@example.test');
  // A late guest reply can change guest cookies, never the authenticated cookie
  // or account-derived CSRF authority. Nor can an old account token read data.
  const accountB=pages[order[0]].snapshot(),sessionCookie=accountB.jar.find(([name])=>name==='__Host-justup_session');
  pages[order[0]].restore({jar:[...sharedJar.filter(([name])=>name!==sessionCookie[0]),sessionCookie],csrf:accountB.csrf});
  assert.equal((await pages[order[0]].session()).body.user.email,'second-reader@example.test');
  assert.deepEqual((await pages[order[0]].request('/workspace')).body.state.drafts,{});
  browser.restore(signedIn);assert.equal((await browser.request('/workspace')).status,401);
  assert.equal(s.app.store.db.prepare('SELECT count(*) n FROM justup_visitors').get().n,0);
  // A second sign-out establishes a distinct empty authority; subsequent reads
  // keep its pair without allocating or copying either account's workspace.
  assert.equal((await pages[order[0]].request('/session/logout',{method:'POST',body:{}})).status,200);
  const next=await pages[order[0]].session();assert.notEqual(next.body.csrfToken,replies[0].body.csrfToken);
  assert.equal((await pages[order[0]].session()).body.csrfToken,next.body.csrfToken);
  await assertEmptyBootstrap(pages[order[0]]);assert.equal(s.modelCalls(),0);
});

test('the guest token lapses after an hour, and one session read lets the same visitor go on',async t=>{
  const s=await setup(t),c=s.client(),name='__Host-justup_csrf',first=await c.session();
  assert.match(first.res.headers.getSetCookie().find(value=>value.startsWith(name)),/Max-Age=3600$/);
  const save=(revision,text)=>c.request('/visitor/workspace',{method:'PATCH',body:{expectedRevision:revision,activeSearchId:null,drafts:{new:text}}});
  assert.equal((await save(0,'Engineer')).status,200);const owner=(await c.session()).body.visitor;
  // The browser drops the cookie when its hour is over. A read before that does not extend it.
  s.advance(3_600_000);c.jar.delete(name);
  const refused=await save(1,'Engineer in Zurich');assert.equal(refused.status,403);assert.equal(refused.body.error.code,'forbidden');assert.equal(refused.res.headers.getSetCookie().length,0);
  const renewed=await c.session();assert.notEqual(renewed.body.csrfToken,first.body.csrfToken);assert.deepEqual(renewed.body.visitor,owner);
  assert.match(owner.id,/^[0-9a-f]{32}$/);assert.equal(JSON.stringify(renewed.body).includes(s.app.store.db.prepare('SELECT id FROM justup_visitors').get().id),false);
  assert.equal((await save(1,'Engineer in Zurich')).status,200);
  assert.equal((await c.request('/visitor/workspace')).body.state.drafts.new,'Engineer in Zurich');
  assert.equal(s.app.store.db.prepare('SELECT count(*) n FROM justup_visitors').get().n,1);
});

test('concurrent and repeated logout publish one guest authority after body consumption',async t=>{
  const s=await setup(t,{realAuth:true,runtime:diskRuntime(t)}),c=s.client();
  s.app.auth.signIn({email:'logout-reader@example.test'});await c.session();
  assert.equal((await c.login('logout-reader')).status,200);
  const snapshot=c.snapshot(),token=c.jar.get('__Host-justup_session'),session=s.app.auth.session;
  let count=0,reached;const bothRead=new Promise(resolve=>reached=resolve);
  s.app.auth.session=value=>{if(value===token&&++count===2)reached();return session(value);};
  function pendingLogout(){let consume;const result=new Promise(resolve=>consume=resolve);
    const req=httpRequest({hostname:'127.0.0.1',port:s.app.server.address().port,path:'/api/v1/session/logout',method:'POST',headers:{Cookie:snapshot.jar.map(([k,v])=>`${k}=${v}`).join('; '),Origin:ORIGIN,'X-CSRF-Token':snapshot.csrf,'Content-Type':'application/json','Content-Length':'2'}},res=>{
      const chunks=[];res.on('data',chunk=>chunks.push(chunk));res.on('end',()=>consume({status:res.statusCode,cookies:res.headers['set-cookie']??[],body:JSON.parse(Buffer.concat(chunks))}));
    });req.on('error',error=>{throw error;});req.write('{');return {req,result};
  }
  const pending=[pendingLogout(),pendingLogout()];t.after(()=>pending.forEach(item=>item.req.destroy()));
  await bothRead;pending[0].req.end('}');const winner=await pending[0].result;
  pending[1].req.end('}');const loser=await pending[1].result;
  assert.equal(winner.status,200);assert.equal(winner.cookies.length,4);
  assert.match(winner.cookies.find(value=>value.startsWith('__Host-justup_code=')),/Max-Age=0$/);
  assert.equal(loser.status,401);assert.equal(loser.cookies.length,0);
  const repeated=await c.request('/session/logout',{method:'POST',body:{}});assert.equal(repeated.status,401);assert.equal(repeated.res.headers.getSetCookie().length,0);
  for(const item of winner.cookies){const [name,value]=item.split(';')[0].split('=');c.jar.set(name,value);}
  const guest=await c.session();assert.equal(guest.body.user,null);assert.equal(guest.body.visitor,null);assert.equal(guest.res.headers.getSetCookie().length,0);
  assert.equal(s.app.store.db.prepare('SELECT count(*) n FROM justup_visitors').get().n,0);
});

test('logout cannot publish cookies when another SQLite connection wins revocation after its authority check',async t=>{
  const s=await setup(t,{realAuth:true,runtime:diskRuntime(t)}),c=s.client();
  s.app.auth.signIn({email:'competing-reader@example.test'});await c.session();
  assert.equal((await c.login('competing-reader')).status,200);
  const db=new DatabaseSync(s.config.dbPath);t.after(()=>db.close());
  const peer=createAuth({db,config:s.config,now:s.time}),logout=s.app.auth.logout;
  s.app.auth.logout=token=>{assert.equal(peer.logout(token),true);return logout(token);};
  const reply=await c.request('/session/logout',{method:'POST',body:{}});
  assert.equal(reply.status,401);assert.equal(reply.res.headers.getSetCookie().length,0);
  assert.equal((await c.session()).body.user,null);
});

test('session repairs a lost allocation cookie to the fixed live-visitor deadline without rewriting its CSRF seed',async t=>{
  for(const ttlMs of [DAY,7*DAY])await t.test(`${ttlMs/DAY} day lifetime`,async t=>{
    const s=await setup(t,{visitor:{ttlMs}}),c=s.client();await c.session();const unallocated=c.snapshot();
    s.advance(12*3_600_000);
    assert.equal((await c.request('/visitor/workspace',{method:'PATCH',body:{expectedRevision:0,activeSearchId:null,drafts:{new:'Retain this private draft'}}})).status,200);
    // The entire first write acknowledgement was lost, including Set-Cookie.
    c.restore(unallocated);const atCreation=s.time(),read=await c.session();
    assert.equal(read.status,200);assert.equal(Date.parse(read.body.visitor.expiresAt),atCreation+ttlMs);
    assert.equal(read.res.headers.getSetCookie().length,1);assert.ok(read.res.headers.getSetCookie()[0].startsWith('__Host-justup_visitor='));
    assert.ok(read.res.headers.getSetCookie()[0].endsWith(`Max-Age=${ttlMs/1000}`));
    s.advance(3_600_000);const again=await c.session();
    assert.equal(Date.parse(again.body.visitor.expiresAt),atCreation+ttlMs);assert.ok(again.res.headers.getSetCookie()[0].endsWith(`Max-Age=${ttlMs/1000-3600}`));
    assert.equal((await c.request('/visitor/workspace')).body.state.drafts.new,'Retain this private draft');
  });
});

test('fresh workspace and search hydration plus empty or invalid saves allocate no private state',async t=>{
  const s=await setup(t),c=s.client(),session=await c.session();assert.equal(session.body.visitor,null);assert.equal(session.body.user,null);assert.equal(session.body.capabilities.visitorSearch,true);
  await assertEmptyBootstrap(c);
  for(const drafts of [{},{new:''}]){const saved=await c.request('/visitor/workspace',{method:'PATCH',body:{expectedRevision:0,activeSearchId:null,drafts}});assert.equal(saved.status,200);assert.deepEqual(saved.body,EMPTY_WORKSPACE);}
  for(const body of [{expectedRevision:1,activeSearchId:null,drafts:{new:'Unsent'}},{expectedRevision:0,activeSearchId:'unknown',drafts:{new:'Unsent'}},{expectedRevision:0,activeSearchId:null,drafts:{unknown:'Unsent'}},{expectedRevision:0,activeSearchId:null,drafts:{new:'x'.repeat(4001)}},{expectedRevision:0,activeSearchId:null,drafts:{new:'Invalid\u0000text'}}])assert.notEqual((await c.request('/visitor/workspace',{method:'PATCH',body})).status,200);
  for(const headers of [{Origin:'https://elsewhere.example'},{'X-CSRF-Token':'x'.repeat(43)}])assert.equal((await c.request('/visitor/workspace',{method:'PATCH',body:{expectedRevision:0,activeSearchId:null,drafts:{new:'Unsent'}},headers})).status,403);
  for(const table of ['justup_visitors','justup_workspaces','justup_tasks','justup_searches'])assert.equal(s.app.store.db.prepare(`SELECT count(*) n FROM ${table}`).get().n,0,table);
  assert.equal(s.modelCalls(),0);assert.equal(s.providerCalls(),0);
  c.jar.set('__Host-justup_visitor','x'.repeat(43));assert.equal((await c.request('/visitor/workspace')).status,401);assert.equal((await c.request('/visitor/searches')).status,401);
});

test('an unsent draft saves and transfers without models; a lost first PATCH recovers one owner under ordinary CAS',async t=>{
  const s=await setup(t,{runtime:diskRuntime(t),modelAvailable:false}),c=s.client(),session=await c.session();assert.equal(session.body.capabilities.search,false);assert.equal(session.body.capabilities.visitorSearch,true);
  const before=c.snapshot(),body={expectedRevision:0,activeSearchId:null,drafts:{new:'  Unsent 界 draft  '}};
  const saved=await c.request('/visitor/workspace',{method:'PATCH',body});assert.equal(saved.status,200);assert.equal(saved.body.revision,1);
  const other=s.client();await other.session();await other.request('/visitor/workspace',{method:'PATCH',body:{expectedRevision:0,activeSearchId:null,drafts:{new:'Other draft'}}});assert.equal((await other.request('/visitor/session',{method:'DELETE',body:{}})).status,200);
  for(let i=0;i<2;i++){c.restore(before);assert.equal((await c.request('/visitor/workspace',{method:'PATCH',body})).status,409);assert.deepEqual((await c.request('/visitor/workspace')).body,saved.body);}
  assert.equal((await c.session()).body.visitor!==null,true);assert.equal(s.app.store.db.prepare('SELECT count(*) n FROM justup_visitors').get().n,1);
  assert.equal((await c.request('/visitor/searches',{method:'POST',body:{query:'Engineer',requestKey:'outage'}})).status,503);
  assert.equal((await c.request('/visitor/workspace')).body.state.drafts.new,body.drafts.new);
  assert.equal((await c.login('one')).body.visitorHandoff.status,'complete');assert.equal((await c.request('/workspace')).body.state.drafts.new,body.drafts.new);
  const accountWorkspace=(await c.request('/workspace')).body,emptyEdit=await c.request('/workspace',{method:'PATCH',body:{expectedRevision:accountWorkspace.revision,activeSearchId:null,drafts:{new:''}}});assert.equal(emptyEdit.body.revision,accountWorkspace.revision+1);assert.deepEqual(emptyEdit.body.state.drafts,{new:''});
  assert.equal(s.app.store.db.prepare('SELECT count(*) n FROM justup_tasks').get().n,0);assert.equal(s.modelCalls(),0);assert.equal(s.providerCalls(),0);
});

test('search creation associates its exact saved new draft atomically and an identical request key never moves another draft',async t=>{
  const runtime=diskRuntime(t),s=await setup(t,{runtime}),c=s.client();await c.session();await c.request('/visitor/workspace',{method:'PATCH',body:{expectedRevision:0,activeSearchId:null,drafts:{new:'Engineer'}}});
  const prior=c.snapshot(),body={query:'Engineer',requestKey:'lost-create'},reader=new DatabaseSync(runtime.dbPath,{readOnly:true});t.after(()=>reader.close());
  const associate=s.visitor.searchCreated;let observed;
  s.visitor.searchCreated=event=>{observed={tasks:reader.prepare('SELECT count(*) n FROM justup_tasks').get().n,searches:reader.prepare('SELECT count(*) n FROM justup_searches').get().n,workspace:reader.prepare('SELECT revision FROM justup_workspaces').get().revision};associate(event);};
  const created=await c.request('/visitor/searches',{method:'POST',body}),id=created.body.search.id;assert.equal(created.status,202);assert.deepEqual(observed,{tasks:0,searches:0,workspace:1});
  assert.deepEqual({tasks:reader.prepare('SELECT count(*) n FROM justup_tasks').get().n,searches:reader.prepare('SELECT count(*) n FROM justup_searches').get().n,workspace:reader.prepare('SELECT revision FROM justup_workspaces').get().revision},{tasks:1,searches:1,workspace:2});
  const workspace=(await c.request('/visitor/workspace')).body;assert.equal(workspace.revision,2);assert.deepEqual(workspace.state,{activeSearchId:id,drafts:{[id]:'Engineer'}});
  c.restore(prior);const retry=await c.request('/visitor/searches',{method:'POST',body});assert.equal(retry.body.search.id,id);assert.equal(retry.body.task.id,created.body.task.id);assert.equal((await c.request('/visitor/searches')).body.items.length,1);
  await c.request('/visitor/workspace',{method:'PATCH',body:{expectedRevision:2,activeSearchId:null,drafts:{[id]:'A refinement',new:'A different new draft'}}});
  const latest=(await c.request('/visitor/workspace')).body;await c.request('/visitor/searches',{method:'POST',body});assert.deepEqual((await c.request('/visitor/workspace')).body,latest);
  assert.equal(s.app.store.db.prepare('SELECT count(*) n FROM justup_tasks').get().n,1);assert.equal(s.modelCalls(),0);
});

test('association trims only for comparison and preserves the raw saved text and whitespace-only unsent drafts',async t=>{
  const s=await setup(t),c=s.client();await c.session();const raw='  Engineer   platform  ';
  await c.request('/visitor/workspace',{method:'PATCH',body:{expectedRevision:0,activeSearchId:null,drafts:{new:raw}}});
  const created=await c.request('/visitor/searches',{method:'POST',body:{query:raw.trim(),requestKey:'trim-only'}}),id=created.body.search.id;
  assert.equal(created.status,202);assert.equal(created.body.search.query,raw.trim());assert.deepEqual((await c.request('/visitor/workspace')).body.state,{activeSearchId:id,drafts:{[id]:raw}});
  const saved=await c.request('/visitor/workspace',{method:'PATCH',body:{expectedRevision:2,activeSearchId:null,drafts:{[id]:raw,new:'   '}}});assert.equal(saved.status,200);
  assert.equal((await c.request('/visitor/searches',{method:'POST',body:{query:'   ',requestKey:'blank'}})).status,400);
  assert.equal((await c.request('/visitor/searches',{method:'POST',body:{query:'Another query',requestKey:'keep-whitespace'}})).status,202);
  assert.deepEqual((await c.request('/visitor/workspace')).body,saved.body);
});

test('a direct search without a saved draft records raw text and its created ID once, including a lost response',async t=>{
  const s=await setup(t,{runtime:diskRuntime(t)}),c=s.client();await c.session();const prior=c.snapshot(),raw='  Direct   submitted text  ',body={query:raw,requestKey:'direct-lost'};
  const created=await c.request('/visitor/searches',{method:'POST',body}),id=created.body.search.id;assert.equal(created.status,202);
  c.restore(prior);const workspace=(await c.request('/visitor/workspace')).body;assert.equal(workspace.revision,1);assert.deepEqual(workspace.state,{activeSearchId:id,drafts:{[id]:raw}});
  const retry=await c.request('/visitor/searches',{method:'POST',body});assert.equal(retry.body.search.id,id);assert.equal(retry.body.task.id,created.body.task.id);assert.deepEqual((await c.request('/visitor/workspace')).body,workspace);
  assert.equal((await c.request('/visitor/searches')).body.items.length,1);assert.equal(s.app.store.db.prepare('SELECT count(*) n FROM justup_tasks').get().n,1);
  // An unrelated later session read does not advance or reset a workspace CAS.
  await c.session();assert.deepEqual((await c.request('/visitor/workspace')).body,workspace);
  const other=await c.request('/visitor/searches',{method:'POST',body:{query:'Other tab request',requestKey:'keep-active'}});assert.equal(other.status,202);assert.deepEqual((await c.request('/visitor/workspace')).body,workspace);
  await c.request('/visitor/workspace',{method:'PATCH',body:{expectedRevision:1,activeSearchId:id,drafts:{[id]:raw,[other.body.search.id]:'Other unsent text',new:'Keep new text'}}});
  assert.equal((await c.request(`/visitor/searches/${id}`,{method:'DELETE',body:{}})).status,200);const after=(await c.request('/visitor/workspace')).body;assert.equal(after.revision,3);assert.equal(after.state.activeSearchId,null);assert.deepEqual(after.state.drafts,{[other.body.search.id]:'Other unsent text',new:'Keep new text'});
});

test('a draft saved while a create request waits is preserved rather than associated with the older submitted query',async t=>{
  const s=await setup(t),c=s.client();await c.session();await c.request('/visitor/workspace',{method:'PATCH',body:{expectedRevision:0,activeSearchId:null,drafts:{new:'Engineer four day week'}}});
  const original=s.intent.route;let started,release;const waiting=new Promise(resolve=>started=resolve),hold=new Promise(resolve=>release=resolve);
  s.intent.route=async ctx=>{if(ctx.method==='POST'&&ctx.path==='/searches'){started();await hold;}return original(ctx);};
  const creating=c.request('/visitor/searches',{method:'POST',body:{query:'Engineer four day week',requestKey:'concurrent'}});await waiting;
  const newer=await c.request('/visitor/workspace',{method:'PATCH',body:{expectedRevision:1,activeSearchId:null,drafts:{new:'  Engineer  four day week  '}}});assert.equal(newer.status,200);release();assert.equal((await creating).status,202);
  assert.deepEqual((await c.request('/visitor/workspace')).body,newer.body);assert.equal((await c.request('/visitor/searches')).body.items[0].draft.query,'Engineer four day week');
});

test('a failed first draft write or search association rolls back every owner, task, submission and workspace effect',async t=>{
  const s=await setup(t,{runtime:diskRuntime(t)}),c=s.client();await c.session();const db=s.app.store.db,draft={expectedRevision:0,activeSearchId:null,drafts:{new:'Engineer'}};
  db.exec("CREATE TRIGGER reject_workspace BEFORE INSERT ON justup_workspaces BEGIN SELECT RAISE(ABORT,'synthetic failure'); END");
  assert.equal((await c.request('/visitor/workspace',{method:'PATCH',body:draft})).status,500);for(const table of ['justup_visitors','justup_workspaces','justup_tasks'])assert.equal(db.prepare(`SELECT count(*) n FROM ${table}`).get().n,0,table);
  db.exec('DROP TRIGGER reject_workspace');assert.equal((await c.request('/visitor/workspace',{method:'PATCH',body:draft})).status,200);
  db.exec("CREATE TRIGGER reject_association BEFORE UPDATE ON justup_workspaces BEGIN SELECT RAISE(ABORT,'synthetic failure'); END");
  assert.equal((await c.request('/visitor/searches',{method:'POST',body:{query:'Engineer',requestKey:'atomic-failure'}})).status,500);
  for(const table of ['justup_tasks','justup_searches','justup_search_submissions'])assert.equal(db.prepare(`SELECT count(*) n FROM ${table}`).get().n,0,table);
  assert.equal(db.prepare('SELECT submissions FROM justup_visitors').get().submissions,0);assert.equal((await c.request('/visitor/workspace')).body.state.drafts.new,'Engineer');
});

test('clearing the only draft reclaims visitor capacity and revokes old pairs while other private work remains protected',async t=>{
  const s=await setup(t,{visitor:{maxVisitors:2}}),c=s.client();
  for(let i=0;i<3;i++){
    await c.session();assert.equal((await c.request('/visitor/workspace',{method:'PATCH',body:{expectedRevision:0,activeSearchId:null,drafts:{new:' '}}})).status,200);const old=c.snapshot();
    const cleared=await c.request('/visitor/workspace',{method:'PATCH',body:{expectedRevision:1,activeSearchId:null,drafts:{new:''}}});assert.equal(cleared.status,200);assert.deepEqual(cleared.body,EMPTY_WORKSPACE);
    for(const table of ['justup_visitors','justup_workspaces','justup_tasks'])assert.equal(s.app.store.db.prepare(`SELECT count(*) n FROM ${table}`).get().n,0,table);
    c.restore(old);assert.equal((await c.request('/visitor/workspace',{method:'PATCH',body:{expectedRevision:0,activeSearchId:null,drafts:{new:'Must rebootstrap'}}})).status,401);
  }
  await c.session();await c.request('/visitor/workspace',{method:'PATCH',body:{expectedRevision:0,activeSearchId:null,drafts:{new:'Keep viewed ownership'}}});await c.request('/visitor/viewed',{method:'POST',body:{jobId:'visible-accepted'}});
  const cleared=await c.request('/visitor/workspace',{method:'PATCH',body:{expectedRevision:1,activeSearchId:null,drafts:{}}});assert.equal(cleared.body.revision,2);assert.equal(cleared.body.viewed.length,1);assert.equal(s.app.store.db.prepare('SELECT count(*) n FROM justup_visitors').get().n,1);
});

test('draft bootstrap and clearing require current policy even during a model outage',async t=>{
  const runtime=diskRuntime(t),s=await setup(t,{runtime,modelAvailable:false}),c=s.client();await c.session();const body={expectedRevision:0,activeSearchId:null,drafts:{new:'Private unsent draft'}};
  s.config.policiesReviewed=false;assert.equal((await c.request('/visitor/workspace',{method:'PATCH',body})).status,503);assert.equal(s.app.store.db.prepare('SELECT count(*) n FROM justup_visitors').get().n,0);
  s.config.policiesReviewed=true;s.identity.refreshAvailability();assert.equal((await c.request('/visitor/workspace',{method:'PATCH',body})).status,200);
  s.config.policiesReviewed=false;assert.equal((await c.request('/visitor/workspace',{method:'PATCH',body:{expectedRevision:1,activeSearchId:null,drafts:{}}})).status,503);
  assert.equal(JSON.parse(s.app.store.db.prepare('SELECT state_json FROM justup_workspaces').get().state_json).drafts.new,body.drafts.new);assert.equal(s.app.store.db.prepare('SELECT count(*) n FROM justup_visitors').get().n,1);assert.equal(s.modelCalls(),0);
});

test('visitor submits, edits and retries its own search with filtered exact hidden count',async t=>{
  const s=await setup(t),a=s.client(),b=s.client();const session=await a.session();await b.session();
  assert.equal(session.body.user,null);assert.equal(session.body.access.fullAccess,false);assert.equal(session.body.capabilities.visitorSearch,true);assert.equal(session.body.visitor,null);assert.match(a.jar.get('__Host-justup_visitor'),/^[A-Za-z0-9_-]{43}$/);assert.equal(s.app.store.db.prepare('SELECT count(*) n FROM justup_visitors').get().n,0);
  const id=await s.create(a),current=await a.session(),token=a.jar.get('__Host-justup_visitor');assert(token);assert(!JSON.stringify(current.body).includes(token));assert.deepEqual(Object.keys(current.body.visitor),['id','expiresAt']);
  const page=await s.results(a,id);assert.deepEqual(page.body.items.map(j=>j.id),['visible-accepted','visible-rejected']);assert.deepEqual(page.body.hiddenMatches,{status:'exact',count:2});
  assert.equal(JSON.stringify(page.body).includes('hidden-'),false);assert.equal(page.res.headers.get('x-robots-tag'),'noindex');
  const retry=await a.request('/visitor/searches',{method:'POST',body:{query:'Engineer',requestKey:'create'}});assert.equal(retry.status,202);assert.equal(s.modelCalls(),1);
  await s.create(b,'other-owner');assert.equal((await b.request(`/visitor/searches/${id}/results?revision=1`)).status,404);assert.equal((await a.request('/searches')).status,401);
  const edit=await a.request(`/visitor/searches/${id}`,{method:'PATCH',body:{query:'Engineer refined',requestKey:'edit',expectedRevision:1}});assert.equal(edit.status,202);await s.work('search_intent');assert.equal((await a.request('/visitor/searches')).body.items[0].revision,2);
});

test('visitor policy, Origin, CSRF, bounded admission and lifetime submission controls run before models',async t=>{
  const s=await setup(t,{visitor:{maxSubmissions:1},runtime:{rateLimits:{visitorSite:1}}}),a=s.client();const first=await a.session();
  const invalid=await a.request('/visitor/searches',{method:'POST',body:{query:'Engineer',requestKey:'bad'},headers:{Origin:'https://elsewhere.example'}});assert.equal(invalid.status,403);
  const csrf=await a.request('/visitor/searches',{method:'POST',body:{query:'Engineer',requestKey:'bad'},headers:{'X-CSRF-Token':'x'.repeat(43)}});assert.equal(csrf.status,403);
  await s.create(a);assert.equal((await a.request('/visitor/searches',{method:'POST',body:{query:'Engineer',requestKey:'another'}})).status,429);
  const b=s.client();assert.equal((await b.session()).status,200);assert.equal((await b.request('/visitor/searches',{method:'POST',body:{query:'Engineer',requestKey:'first'}})).status,429);assert.equal(s.modelCalls(),1);assert.equal(first.body.user,null);
  const closed=await setup(t,{policiesReviewed:false}),c=closed.client();const session=await c.session();assert.equal(session.body.capabilities.visitorSearch,false);assert.equal(session.body.visitor,null);assert.equal((await c.request('/visitor/searches',{method:'POST',body:{query:'Engineer',requestKey:'first'}})).status,503);assert.equal(closed.modelCalls(),0);
});

test('residual hidden counts wait for confirmed decisions and never include restricted DTOs',async t=>{
  const s=await setup(t,{residual:true}),c=s.client();await c.session();const id=await s.create(c);const initial=await s.results(c,id);
  assert.deepEqual(initial.body.items,[]);assert.deepEqual(initial.body.hiddenMatches,{status:'pending',count:null});assert.equal(initial.body.continuation.state,'pending');
  await s.work('ai_match');const visible=await s.results(c,id);assert.deepEqual(visible.body.items.map(j=>j.id),['visible-accepted']);assert.equal(visible.body.hiddenMatches.status,'pending');
  await s.work('ai_match');const complete=await s.results(c,id);assert.deepEqual(complete.body.hiddenMatches,{status:'exact',count:1});assert.equal(JSON.stringify(complete.body).includes('hidden-'),false);assert.equal(s.providerCalls(),2);
});

test('invalid interpretation preserves prior search and stale evidence differs from a fresh zero',async t=>{
  let broken=false;const s=await setup(t,{visitor:{ttlMs:2*DAY},model:()=>broken?{}:interpretation({filters:{titleAny:['none']}})}),c=s.client();await c.session();const id=await s.create(c);
  const zero=await s.results(c,id);assert.equal(zero.body.continuation.state,'exhausted');assert.deepEqual(zero.body.hiddenMatches,{status:'exact',count:0});broken=true;
  await c.request(`/visitor/searches/${id}`,{method:'PATCH',body:{query:'Changed query',requestKey:'broken',expectedRevision:1}});await s.work('search_intent');const list=await c.request('/visitor/searches');assert.equal(list.body.items[0].revision,1);assert.equal(list.body.items[0].draft.query,'Changed query');
  s.advance(DAY);const stale=await s.results(c,id);assert.equal(stale.body.continuation.state,'paused');assert.deepEqual(stale.body.hiddenMatches,{status:'unavailable',count:null});
});

test('verified sign-in appends searches and transfers draft and viewed state idempotently',async t=>{
  const s=await setup(t),account=s.client();await account.session();await account.login('one');
  const existing=await account.request('/searches',{method:'POST',body:{query:'Existing account search',requestKey:'account-search'}});assert.equal(existing.status,202);await s.work('search_intent');
  const c=s.client();await c.session();const id=await s.create(c);const visitorToken=c.jar.get('__Host-justup_visitor');
  await c.request('/visitor/workspace',{method:'PATCH',body:{expectedRevision:1,activeSearchId:id,drafts:{[id]:'Unsent refinement',new:'New draft'}}});await c.request('/visitor/viewed',{method:'POST',body:{jobId:'visible-accepted'}});
  const before=s.modelCalls(),login=await c.login('one');assert.equal(login.status,200);assert.equal(login.body.visitorHandoff.status,'complete');assert.equal(c.jar.get('__Host-justup_visitor'),'');assert.equal(s.modelCalls(),before);
  const list=await c.request('/searches');assert.equal(list.body.items.length,2);assert.equal(list.body.items.find(j=>j.id===id).configuration.schemaVersion,1);
  const workspace=await c.request('/workspace');assert.equal(workspace.body.state.drafts[id],'Unsent refinement');assert.equal(workspace.body.viewed[0].jobId,'visible-accepted');
  assert.deepEqual(s.app.store.transaction(()=>s.visitor.handoff(visitorToken,{db:s.app.store.db,accountId:'one'})),{status:'complete'});assert.deepEqual(s.app.store.transaction(()=>s.visitor.handoff(visitorToken,{db:s.app.store.db,accountId:'two'})),{status:'none'});
  assert.equal(s.identity.fromToken(visitorToken),null);await c.request('/session/logout',{method:'POST',body:{}});assert.equal((await c.session()).body.visitor,null);await assertEmptyBootstrap(c);
});

test('sign-in cancels pending anonymous inference and a late reply cannot recreate or change state',async t=>{
  let release;const s=await setup(t,{model:()=>new Promise(resolve=>{release=resolve;})}),c=s.client();await c.session();
  const submitted=await c.request('/visitor/searches',{method:'POST',body:{query:'Engineer',requestKey:'pending'}});const work=s.work('search_intent');await Promise.resolve();
  await c.login('one');release(interpretation());await work;
  const searches=(await c.request('/searches')).body.items;assert.equal(searches.length,1);assert.equal(searches[0].revision,0);assert.equal(searches[0].draft.query,'Engineer');assert.equal(searches[0].draft.taskId,null);
  assert.equal(s.app.store.db.prepare('SELECT count(*) n FROM justup_tasks WHERE owner_id LIKE ?').get('visitor:%').n,0);assert.equal(submitted.status,202);
});

test('temporary deletion and expiry invalidate old cookies and late queued work',async t=>{
  const s=await setup(t),c=s.client();await c.session();const id=await s.create(c),token=c.jar.get('__Host-justup_visitor');
  assert.equal((await c.request('/visitor/session',{method:'DELETE',body:{}})).status,200);assert.equal(s.identity.fromToken(token),null);assert.equal(s.app.store.db.prepare('SELECT 1 FROM justup_searches WHERE id=?').get(id),undefined);
  await c.session();await s.create(c,'second');s.advance(DAY+1);assert.equal((await c.request('/visitor/searches')).status,401);await c.session();assert.equal(s.app.store.db.prepare('SELECT count(*) n FROM justup_searches').get().n,0);
});

test('paid queued matching uses current full access and shows a downgraded reader none of the newest postings checked meanwhile',async t=>{
  let release,seen;const s=await setup(t,{residual:true,provider:args=>{seen=args.jobs.map(j=>j.id);return new Promise(resolve=>release=()=>resolve({decisions:args.jobs.map(j=>({id:j.id,decision:'accepted'}))}));}}),c=s.client();await c.session();await c.login('one');
  const created=await c.request('/searches',{method:'POST',body:{query:'Engineer four day week',requestKey:'paid'}});await s.work('search_intent');const id=created.body.search.id,path=`/searches/${id}/results?revision=1`;
  const pending=await c.request(path);const work=s.work('ai_match');await new Promise(setImmediate);assert(seen.includes('hidden-accepted'),'the live paid authority includes latest candidates');
  s.accounts.get('one').access={...s.accounts.get('one').access,kind:'expired',fullAccess:false};release();await work;assert.deepEqual(pending.body.items,[]);
  const downgraded=await c.request(path);assert.deepEqual(downgraded.body.items.map(j=>j.id),['visible-accepted','visible-rejected']);assert.equal(JSON.stringify(downgraded.body).includes('hidden-accepted'),false);
});

test('workspace CAS preserves concurrent edits and durable sign-in draft recovery survives a lost response',async t=>{
  const s=await setup(t),account=s.client();await account.session();await account.login('one');
  let accountWorkspace=(await account.request('/workspace')).body;
  await account.request('/workspace',{method:'PATCH',body:{expectedRevision:accountWorkspace.revision,activeSearchId:null,drafts:{new:'Member draft'}}});
  const c=s.client();await c.session();await s.create(c);await c.request('/visitor/workspace',{method:'PATCH',body:{expectedRevision:1,activeSearchId:null,drafts:{new:'Visitor draft'}}});
  const stale=await c.request('/visitor/workspace',{method:'PATCH',body:{expectedRevision:0,activeSearchId:null,drafts:{new:'Stale tab draft'}}});assert.equal(stale.status,409);
  const beforeResponse=c.snapshot();const login=await c.login('one');assert.equal(login.status,200);assert(login.body.visitorHandoff.recoveredDraftId);assert(!Object.hasOwn(login.body.visitorHandoff,'draft'));
  // Simulate losing the entire credential response: the browser still holds its
  // previous cookies and CSRF value when it repeats the verified login.
  c.restore(beforeResponse);const retry=await c.login('one');assert.equal(retry.status,200);assert.equal(retry.body.visitorHandoff.status,'complete');
  accountWorkspace=(await c.request('/workspace')).body;assert.equal(accountWorkspace.state.drafts.new,'Member draft');assert.deepEqual(accountWorkspace.recoveredDrafts.map(d=>d.text),['Visitor draft']);
  const saved=await c.request('/workspace',{method:'PATCH',body:{expectedRevision:accountWorkspace.revision,activeSearchId:null,drafts:{new:'Member autosave'}}});assert.equal(saved.body.recoveredDrafts.length,1);
  const recovered=saved.body.recoveredDrafts[0],used=await c.request(`/workspace/recovered-drafts/${recovered.id}`,{method:'POST',body:{expectedRevision:saved.body.revision,action:'use'}});assert.equal(used.status,200);assert.equal(used.body.state.drafts.new,'Visitor draft');assert.equal(used.body.recoveredDrafts[0].text,'Member autosave');
  const swapped=used.body.recoveredDrafts[0];assert.notEqual(swapped.id,recovered.id);assert.equal((await c.request(`/workspace/recovered-drafts/${recovered.id}`,{method:'POST',body:{expectedRevision:used.body.revision,action:'discard'}})).status,404);
  const other=s.client();await other.session();await other.login('two');const otherRevision=(await other.request('/workspace')).body.revision;assert.equal((await other.request(`/workspace/recovered-drafts/${swapped.id}`,{method:'POST',body:{expectedRevision:otherRevision,action:'discard'}})).status,404);
  const discarded=await c.request(`/workspace/recovered-drafts/${swapped.id}`,{method:'POST',body:{expectedRevision:used.body.revision,action:'discard'}});assert.equal(discarded.body.recoveredDrafts.length,0);
});

test('a handoff failure rolls back visitor movement, task cancellation, workspace and session insertion',async t=>{
  const s=await setup(t),c=s.client();await c.session();const id=await s.create(c),token=c.jar.get('__Host-justup_visitor');
  await c.request('/visitor/workspace',{method:'PATCH',body:{expectedRevision:1,activeSearchId:id,drafts:{[id]:'Unsent'}}});s.failHandoff();const failed=await c.login('one');assert.equal(failed.status,503);assert.equal(s.sessions.size,0);assert(s.identity.fromToken(token));
  assert.equal(s.app.store.db.prepare('SELECT owner_id FROM justup_searches WHERE id=?').get(id).owner_id,s.identity.fromToken(token).visitor.id);
  assert.equal((await c.request('/visitor/workspace')).body.state.drafts[id],'Unsent');assert.equal((await c.login('one')).status,200);assert.equal((await c.request('/searches')).body.items[0].id,id);
});

test('insufficient or unavailable hidden classification never claims a final count',async t=>{
  const s=await setup(t,{residual:true,provider:async({jobs})=>({decisions:jobs.map(j=>({id:j.id,decision:j.id.startsWith('hidden')?'insufficient_evidence':'accepted'}))})}),c=s.client();await c.session();const id=await s.create(c);await s.results(c,id);await s.work('ai_match');await s.results(c,id);await s.work('ai_match');const partial=await s.results(c,id);assert.deepEqual(partial.body.hiddenMatches,{status:'lower_bound',count:0});assert(!JSON.stringify(partial.body).includes('hidden-'));
  const failed=await setup(t,{residual:true,provider:async()=>{throw new Error('private synthetic failure');}}),b=failed.client();await b.session();const other=await failed.create(b);await failed.results(b,other);await failed.work('ai_match');const paused=await failed.results(b,other);assert.equal(paused.body.continuation.state,'paused');assert.equal(paused.body.hiddenMatches.status,'pending');assert.equal(JSON.stringify(paused.body).includes('private synthetic failure'),false);
});

test('a first sign-in commits the visitor search and private draft in its auth transaction',async t=>{
  const s=await setup(t,{realAuth:true}),c=s.client();await c.session();const id=await s.create(c);await c.request('/visitor/workspace',{method:'PATCH',body:{expectedRevision:1,activeSearchId:id,drafts:{[id]:'Keep this unsent draft'}}});
  const result=await c.login('visitor-handoff');assert.equal(result.status,201);assert.equal(result.body.visitorHandoff.status,'complete');assert.equal(result.body.access.fullAccess,true);
  const searches=await c.request('/searches');assert.equal(searches.body.items[0].id,id);assert.equal((await c.request('/workspace')).body.state.drafts[id],'Keep this unsent draft');
  const page=await c.request(`/searches/${id}/results?revision=1`);assert.deepEqual(page.body.items.map(j=>j.id),['hidden-accepted','hidden-rejected','visible-accepted','visible-rejected']);assert.deepEqual(page.body.hiddenMatches,{status:'exact',count:0});
  assert.equal(s.modelCalls(),1);
});

test('the independent queue reader honors persisted paid and free periods and rechecks expiry after inference',async t=>{
  for(const kind of ['paid','free'])await t.test(kind,async t=>{
    const s=await setup(t,{realAuth:true,residual:true}),c=s.client();await c.session();const registration=await c.login(`current-${kind}`);assert.equal(registration.status,201);const owner=registration.body.user.id,db=s.app.store.db;
    if(kind==='paid')db.prepare('INSERT INTO access_subscriptions (subscription_hash,account_id,state_version,status,plan,paid_through_at,reconcile_pending) VALUES(?,?,?,?,?,?,?)').run('synthetic-subscription',owner,START,'cancelled','weekly',START+1000,0);
    if(kind==='paid')endFreeWeek(db,owner);else db.prepare('UPDATE access_free_periods SET ends_at=? WHERE account_id=?').run(START+1000,owner);
    const created=await c.request('/searches',{method:'POST',body:{query:'Engineer four day week',requestKey:'persisted'}});await s.work('search_intent');const path=`/searches/${created.body.search.id}/results?revision=1`;const initial=await c.request(path);assert.equal(initial.status,200);
    await c.request('/viewed',{method:'POST',body:{jobId:'hidden-accepted'}});assert((await c.request('/workspace')).body.viewed.some(j=>j.jobId==='hidden-accepted'));
    const queueIdentity=createVisitorIdentity({db,now:s.time,config:s.config,accessForAccount:createAccessReader({db,now:s.time})});let release,selected;
    const queue=createMatchingService({db,feed:s.app.feed,tasks:s.app.tasks,now:s.time,ownerAuthority:queueIdentity.principal,taskAdmission:queueIdentity.admitMatching,descriptions:DESCRIPTIONS,provider:{classifierVersion:CLASSIFIER_VERSION,available:()=>true,classify:args=>{selected=args.jobs.map(j=>j.id);return new Promise(resolve=>release=()=>resolve({decisions:args.jobs.map(j=>({id:j.id,decision:'accepted'}))}));}}});
    const task=s.app.tasks.claim({workerId:'independent-queue',kinds:['ai_match']}),work=queue.runTask(task);await new Promise(setImmediate);assert(selected.includes('hidden-accepted'));
    s.advance(1001);release();const result=await work;assert.equal(result.committed,true);assert.deepEqual(initial.body.items,[]);const ended=await c.request(path);assert.deepEqual(ended.body.items.map(j=>j.id),['visible-accepted','visible-rejected']);assert.equal(JSON.stringify(ended.body).includes('hidden-accepted'),false);
    assert.equal((await c.request('/workspace')).body.viewed.some(j=>j.jobId==='hidden-accepted'),false);
  });
});

test('verified handoff preserves confirmed visible and hidden classifier decisions without repeating inference',async t=>{
  const s=await setup(t,{residual:true}),c=s.client();await c.session();const id=await s.create(c);await s.results(c,id);await s.work('ai_match');await s.results(c,id);await s.work('ai_match');assert.deepEqual((await s.results(c,id)).body.hiddenMatches,{status:'exact',count:1});
  const calls=s.providerCalls();assert.equal((await c.login('one')).status,200);const page=await c.request(`/searches/${id}/results?revision=1`);assert.equal(page.status,200);assert.deepEqual(page.body.items.map(j=>j.id),['hidden-accepted','visible-accepted']);assert.deepEqual(page.body.hiddenMatches,{status:'exact',count:0});assert.equal(s.providerCalls(),calls);assert.equal(s.app.tasks.claim({workerId:'no-extra-inference',kinds:['ai_match']}),null);
});

test('merged Unicode drafts round-trip through the workspace-only bounded body allowance',async t=>{
  const s=await setup(t),c=s.client();await c.session();const id=await s.create(c),draft='界'.repeat(4000);const saved=await c.request('/visitor/workspace',{method:'PATCH',body:{expectedRevision:1,activeSearchId:id,drafts:{[id]:draft,new:draft}}});assert.equal(saved.status,200);assert(Buffer.byteLength(JSON.stringify(saved.body.state))>16_384);
  assert.equal((await c.login('one')).status,200);const moved=(await c.request('/workspace')).body;const again=await c.request('/workspace',{method:'PATCH',body:{expectedRevision:moved.revision,...moved.state}});assert.equal(again.status,200);assert.equal(again.body.state.drafts[id],draft);
});

test('a full recovery stash rejects the whole handoff and preserves both owners drafts',async t=>{
  const s=await setup(t),member=s.client();await member.session();await member.login('one');const state=(await member.request('/workspace')).body;await member.request('/workspace',{method:'PATCH',body:{expectedRevision:state.revision,activeSearchId:null,drafts:{new:'Member draft'}}});
  for(let i=0;i<100;i++)s.app.store.db.prepare('INSERT INTO justup_recovered_drafts VALUES(?,?,?,?)').run(`recovered-${i}`,'one',`Retained ${i}`,START);
  const c=s.client();await c.session();await s.create(c);await c.request('/visitor/workspace',{method:'PATCH',body:{expectedRevision:1,activeSearchId:null,drafts:{new:'Visitor draft'}}});const reply=await c.login('one');assert.equal(reply.status,429);assert.equal(reply.body.error.code,'task_limit');assert.equal(s.sessions.size,1);
  assert.equal((await c.request('/visitor/workspace')).body.state.drafts.new,'Visitor draft');const still=(await member.request('/workspace')).body;assert.equal(still.state.drafts.new,'Member draft');assert.equal(still.recoveredDrafts.length,100);
});

test('a full list of viewed positions gives up its oldest mark for a new one and at sign-in',async t=>{
  const s=await setup(t),member=s.client(),db=s.app.store.db;await member.session();await member.login('one');
  for(let i=0;i<1000;i++)db.prepare('INSERT INTO justup_viewed VALUES(?,?,?)').run('one',`old-${i}`,START-2000+i);
  const marks=()=>db.prepare("SELECT job_id AS id FROM justup_viewed WHERE owner_id='one' ORDER BY first_viewed_at").all().map(row=>row.id);
  const view=(c,path,jobId)=>c.request(path,{method:'POST',body:{jobId}});
  assert.equal((await view(member,'/viewed','visible-accepted')).status,200);assert.equal(marks().length,1000);assert.equal(marks()[0],'old-1');assert.equal(marks().at(-1),'visible-accepted');
  assert.equal((await view(member,'/viewed','visible-accepted')).status,200);assert.equal(marks()[0],'old-1','a known position removes nothing');
  const c=s.client();await c.session();await s.create(c);s.advance(1);assert.equal((await view(c,'/visitor/viewed','visible-rejected')).status,200);
  assert.equal((await c.login('one')).status,200);assert.equal(marks().length,1000);assert.equal(marks()[0],'old-2');assert.equal(marks().at(-1),'visible-rejected');
});

test('a failing visitor cleanup never fails a visitor request',async t=>{
  const s=await setup(t),c=s.client();await c.session();await s.create(c);ensureOwner(s.app.store.db,'visitor:expired');s.app.store.db.prepare("INSERT INTO justup_visitors(id,token_hash,created_at,expires_at) VALUES('visitor:expired','expired',1,2)").run();
  s.app.store.db.exec("CREATE TRIGGER keep_expired BEFORE DELETE ON justup_visitors BEGIN SELECT raise(ABORT,'synthetic damage'); END");
  assert.throws(()=>s.visitor.cleanup(),/synthetic damage/);const read=await c.session();assert.equal(read.status,200);assert(read.body.visitor);
  const other=s.client();await other.session();await s.create(other);
});

test('an expired visitor that cannot be deleted keeps neither the others nor a new visitor',async t=>{
  const s=await setup(t,{visitor:{maxVisitors:3}}),db=s.app.store.db,add=(id,expires)=>{ensureOwner(db,`visitor:${id}`);db.prepare('INSERT INTO justup_visitors(id,token_hash,created_at,expires_at) VALUES(?,?,1,?)').run(`visitor:${id}`,id,expires);};
  for(const [id,expires] of [['first',2],['stuck',3],['last',4]])add(id,expires);
  db.exec("CREATE TRIGGER keep_stuck BEFORE DELETE ON justup_visitors WHEN OLD.id='visitor:stuck' BEGIN SELECT raise(ABORT,'synthetic damage'); END");
  assert.throws(()=>s.visitor.cleanup(),/synthetic damage/);const left=()=>db.prepare('SELECT id FROM justup_visitors ORDER BY created_at,id').all().map(row=>row.id);assert.deepEqual(left(),['visitor:stuck']);
  add('live',START+DAY);add('later',START+DAY);
  const c=s.client();await c.session();await s.create(c);assert.equal(left().length,3);assert(left().includes('visitor:stuck'));
});

test('discarding more than the durable visitor cap worth of session cookies allocates nothing and a protected first search still works',async t=>{
  const s=await setup(t,{runtime:{rateLimits:{read:1000}}});
  for(let i=0;i<205;i++){const read=await s.client().session();assert.equal(read.status,200);assert.equal(read.body.visitor,null);assert.equal(read.res.headers.getSetCookie().some(c=>c.startsWith('__Host-justup_visitor=')),true);}
  assert.equal(s.app.store.db.prepare('SELECT count(*) n FROM justup_visitors').get().n,0);
  const c=s.client();await c.session();
  for(const [headers,body] of [[{Origin:'https://elsewhere.example'},{query:'Engineer',requestKey:'invalid'}],[{'X-CSRF-Token':'x'.repeat(43)},{query:'Engineer',requestKey:'invalid'}],[{},{query:'',requestKey:'invalid'}]]){assert.notEqual((await c.request('/visitor/searches',{method:'POST',body,headers})).status,202);assert.equal(s.app.store.db.prepare('SELECT count(*) n FROM justup_visitors').get().n,0);}
  const created=await c.request('/visitor/searches',{method:'POST',body:{query:'Engineer',requestKey:'first'}});assert.equal(created.status,202);assert.equal(s.app.store.db.prepare('SELECT count(*) n FROM justup_visitors').get().n,1);
  const cookie=created.res.headers.getSetCookie().find(c=>c.startsWith('__Host-justup_visitor='));for(const flag of ['HttpOnly','Secure','SameSite=Lax','Path=/'])assert(cookie.includes(flag));
});

test('losing the entire first search response reuses the prior stateless ownership cookie and one owner, search, task and inference',async t=>{
  for(const storage of ['memory','file'])await t.test(storage,async t=>{
  let runtime={};
  if(storage==='file'){
    const dir=mkdtempSync(join(tmpdir(),'justup-visitor-retry-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));runtime={dbPath:join(dir,'state.sqlite')};
  }
  const s=await setup(t,{runtime}),c=s.client(),session=await c.session();assert.equal(session.body.visitor,null);
  const previous=c.snapshot(),pendingCookie=c.jar.get('__Host-justup_visitor');assert(pendingCookie);assert.equal(JSON.stringify(session.body).includes(pendingCookie),false);
  const body={query:'Engineer',requestKey:'lost-first-response'},first=await c.request('/visitor/searches',{method:'POST',body});assert.equal(first.status,202);
  // Another owner's completed deletion while this response is lost changes nothing here.
  const other=s.client();await other.session();const unrelated=await other.request('/visitor/searches',{method:'POST',body:{query:'Engineer',requestKey:'unrelated'}});assert.equal(unrelated.status,202);
  assert.equal((await other.request('/visitor/session',{method:'DELETE',body:{}})).status,200);
  // Both headers and body disappeared: only cookies/CSRF established before the
  // POST survive. Repeated retries must not require its Set-Cookie response.
  for(let i=0;i<3;i++){c.restore(previous);const retry=await c.request('/visitor/searches',{method:'POST',body});assert.equal(retry.status,202);assert.equal(retry.body.search.id,first.body.search.id);assert.equal(retry.body.task.id,first.body.task.id);assert.equal(c.jar.get('__Host-justup_visitor'),pendingCookie);}
  assert.equal(s.app.store.db.prepare('SELECT count(*) n FROM justup_visitors').get().n,1);assert.equal(s.app.store.db.prepare('SELECT count(*) n FROM justup_searches').get().n,1);assert.equal(s.app.store.db.prepare('SELECT count(*) n FROM justup_tasks').get().n,1);
  await s.work('search_intent');c.restore(previous);const done=await c.request('/visitor/searches',{method:'POST',body});assert.equal(done.body.search.id,first.body.search.id);assert.equal(done.body.task.id,first.body.task.id);assert.equal(done.body.task.status,'succeeded');assert.equal(s.modelCalls(),1);
  // Unknown supplied cookies require a fresh session bootstrap. A first POST
  // must not silently substitute another ownership token.
  await other.session();other.jar.set('__Host-justup_visitor','x'.repeat(43));const chosen={query:'Engineer',requestKey:'chosen-token'};
  assert.equal((await other.request('/visitor/searches',{method:'POST',body:chosen})).status,401);assert.equal(other.jar.get('__Host-justup_visitor'),'x'.repeat(43));
  assert.equal(s.app.store.db.prepare('SELECT count(*) n FROM justup_visitors').get().n,1);
  await other.session();assert.notEqual(other.jar.get('__Host-justup_visitor'),'x'.repeat(43));const created=await other.request('/visitor/searches',{method:'POST',body:chosen});assert.equal(created.status,202);assert.notEqual(created.body.search.id,first.body.search.id);
  // A spent sign-in receipt cannot be reused as a new owner. A fresh session
  // supplies a new stateless binding without changing the transferred data.
  await c.login('one');c.restore(previous);assert.equal((await c.request('/visitor/searches',{method:'POST',body:{query:'Engineer',requestKey:'spent'}})).status,401);
  assert.equal((await c.session()).body.visitor,null);assert.notEqual(c.jar.get('__Host-justup_visitor'),pendingCookie);assert.equal((await c.request('/visitor/searches',{method:'POST',body:{query:'Engineer',requestKey:'fresh-after-spent'}})).status,202);
  });
});

test('deleted and reclaimed ownership cookies cannot recreate or read a future private workspace, even when the deletion response is lost',async t=>{
  for(const storage of ['memory','file'])for(const removing of ['session','last-search'])await t.test(`${storage}/${removing}`,async t=>{
    let runtime={};
    if(storage==='file'){
      const dir=mkdtempSync(join(tmpdir(),'justup-visitor-epoch-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
      runtime={dbPath:join(dir,'state.sqlite')};
    }
    const s=await setup(t,{runtime}),c=s.client();await c.session();const id=await s.create(c),beforeDelete=c.snapshot(),oldToken=c.jar.get('__Host-justup_visitor'),oldOwner=s.identity.fromToken(oldToken).visitor.id;
    const old=s.client();old.restore(beforeDelete);
    const path=removing==='session'?'/visitor/session':`/visitor/searches/${id}`;
    assert.equal((await c.request(path,{method:'DELETE',body:{}})).status,200);
    // Discard all DELETE headers and body, retaining the prior seed and hint.
    c.restore(beforeDelete);const body={query:'Future private query',requestKey:'future'};
    for(let i=0;i<2;i++)assert.equal((await c.request('/visitor/searches',{method:'POST',body})).status,401);
    for(const table of ['justup_visitors','justup_searches','justup_tasks'])assert.equal(s.app.store.db.prepare(`SELECT count(*) n FROM ${table}`).get().n,0,table);
    assert.equal((await c.request('/visitor/workspace')).status,401);
    const fresh=await c.session();assert.equal(fresh.body.visitor,null);assert.notEqual(c.jar.get('__Host-justup_visitor'),oldToken);
    assert.notEqual(c.jar.get('__Host-justup_csrf'),beforeDelete.jar.find(([key])=>key==='__Host-justup_csrf')[1],'a stale ownership hint also rotates its guest CSRF seed');
    assert.equal(s.app.store.db.prepare('SELECT count(*) n FROM justup_visitors').get().n,0);
    const future=await c.request('/visitor/searches',{method:'POST',body});assert.equal(future.status,202);assert.notEqual(s.identity.fromToken(c.jar.get('__Host-justup_visitor')).visitor.id,oldOwner);
    for(const path of ['/visitor/searches','/visitor/workspace',`/visitor/searches/${future.body.search.id}/results?revision=0`])assert.equal((await old.request(path)).status,401);
    assert.equal((await old.request('/visitor/searches',{method:'POST',body})).status,401);
    // Replaying both old cookies through bootstrap must not recover the next
    // browser's hint or expose its newly created private search/workspace.
    const legitimateHint=c.jar.get('__Host-justup_visitor'),legitimateSeed=c.jar.get('__Host-justup_csrf');
    assert.equal((await old.session()).body.visitor,null);
    assert.notEqual(old.jar.get('__Host-justup_visitor'),legitimateHint);
    assert.notEqual(old.jar.get('__Host-justup_csrf'),legitimateSeed);
    await assertEmptyBootstrap(old);assert.equal((await old.request(`/visitor/searches/${future.body.search.id}/results?revision=0`)).status,401);
    const missing=s.client();missing.restore(beforeDelete);missing.jar.delete('__Host-justup_visitor');
    assert.equal((await missing.session()).body.visitor,null);
    assert.notEqual(missing.jar.get('__Host-justup_visitor'),legitimateHint);assert.notEqual(missing.jar.get('__Host-justup_csrf'),legitimateSeed);
    await assertEmptyBootstrap(missing);
    assert.equal(s.app.store.db.prepare('SELECT count(*) n FROM justup_searches').get().n,1);
  });
});

test('a valid unallocated hint is stable across session reads and a live owner stays bound to its cookie when its CSRF seed changes',async t=>{
  const s=await setup(t),c=s.client();await c.session();const initial=c.snapshot();
  for(let i=0;i<3;i++){const read=await c.session();assert.equal(read.body.visitor,null);assert.equal(read.res.headers.getSetCookie().length,0);assert.deepEqual(c.snapshot(),initial);}
  assert.equal(s.app.store.db.prepare('SELECT count(*) n FROM justup_visitors').get().n,0);
  const id=await s.create(c),liveHint=c.jar.get('__Host-justup_visitor');
  const other=s.client();await other.session();c.jar.set('__Host-justup_csrf',other.jar.get('__Host-justup_csrf'));
  const live=await c.session();assert(live.body.visitor);assert.equal(c.jar.get('__Host-justup_visitor'),liveHint);assert.equal(c.jar.get('__Host-justup_csrf'),other.jar.get('__Host-justup_csrf'));
  assert.deepEqual((await c.request('/visitor/searches')).body.items.map(search=>search.id),[id]);
  assert.equal((await c.request('/visitor/workspace',{method:'PATCH',body:{expectedRevision:1,activeSearchId:id,drafts:{new:'Still my draft'}}})).status,200);
  await assertEmptyBootstrap(other);
});

test('an unallocated hint survives an unrelated visitor deletion',async t=>{
  for(const storage of ['memory','file'])await t.test(storage,async t=>{
    const s=await setup(t,{runtime:storage==='file'?diskRuntime(t):{}}),pending=s.client(),other=s.client();await pending.session();await other.session();await s.create(other);
    assert.equal((await other.request('/visitor/session',{method:'DELETE',body:{}})).status,200);
    assert.equal((await pending.request('/visitor/searches',{method:'POST',body:{query:'Engineer',requestKey:'first'}})).status,202);
  });
});

test('a hint retired after admission cannot allocate a durable owner',async t=>{
  const s=await setup(t),c=s.client();await c.session();const original=s.visitor.openSession;
  s.visitor.openSession=(token,options)=>{const {principal}=original(token,options);assert.equal(s.identity.remove(principal.visitor.id),true);return original(token,options);};
  const body={query:'Engineer',requestKey:'changed-during-admission'};
  assert.equal((await c.request('/visitor/searches',{method:'POST',body})).status,401);
  for(const table of ['justup_visitors','justup_searches','justup_tasks'])assert.equal(s.app.store.db.prepare(`SELECT count(*) n FROM ${table}`).get().n,0,table);
  s.visitor.openSession=original;await c.session();assert.equal((await c.request('/visitor/searches',{method:'POST',body})).status,202);
});

test('a full visitor table admits newcomers and gives up spent receipts, then the visitor idle longest',async t=>{
  const s=await setup(t,{visitor:{maxVisitors:3}}),draft=(c,revision,text)=>c.request('/visitor/workspace',{method:'PATCH',body:{expectedRevision:revision,activeSearchId:null,drafts:{new:text}}});
  const [spent,active,idle,first,second]=Array.from({length:5},()=>s.client());
  for(const c of [active,idle,spent]){await c.session();assert.equal((await draft(c,0,'Engineer')).status,200);s.advance(1000);}
  assert.equal((await spent.login('one')).status,200);assert.equal((await draft(active,1,'Engineer in Zurich')).status,200);s.advance(1000);
  await first.session();assert.equal((await draft(first,0,'Designer')).status,200);
  for(const c of [active,idle])assert.equal((await c.request('/visitor/workspace')).status,200);
  await second.session();assert.equal((await draft(second,0,'Nurse')).status,200);
  assert.equal((await idle.request('/visitor/workspace')).status,401);
  for(const c of [active,first,second])assert.equal((await c.request('/visitor/workspace')).status,200);
  assert.equal(s.app.store.db.prepare('SELECT count(*) n FROM justup_visitors').get().n,3);
});

test('new visitors are limited per network; existing visitors, empty saves and other networks are not',async t=>{
  const secret=Buffer.alloc(32,7).toString('base64url'),s=await setup(t,{runtime:{trustedIngressSecret:secret,rateLimits:{visitor:2}}});
  const from=ip=>{const c=s.client(),headers={'X-Justup-Ingress':secret,'X-Justup-Client-IP':ip};return {session:()=>c.request('/session',{headers}),save:(revision,text)=>c.request('/visitor/workspace',{method:'PATCH',headers,body:{expectedRevision:revision,activeSearchId:null,drafts:text===null?{}:{new:text}}})};};
  const crowd=Array.from({length:3},(_,index)=>from(`2001:db8::${index+1}`)),other=from('2001:db8:0:1::1');
  for(const c of [...crowd,other]){assert.equal((await c.session()).status,200);assert.equal((await c.save(0,null)).status,200);}
  for(const c of crowd.slice(0,2))assert.equal((await c.save(0,'Engineer')).status,200);
  const refused=await crowd[2].save(0,'Engineer');assert.equal(refused.status,429);assert.equal(refused.body.error.code,'rate_limit');
  assert.equal((await crowd[0].save(1,'Designer')).status,200);assert.equal((await other.save(0,'Engineer')).status,200);
  assert.equal(s.app.store.db.prepare('SELECT count(*) n FROM justup_visitors').get().n,3);
});

test('visitors at one address have their own allowance, which others there cannot use up',async t=>{
  const s=await setup(t,{runtime:{rateLimits:{mutation:2,mutationGuest:3}}}),[one,two,third]=Array.from({length:3},()=>s.client());
  const save=(c,revision,text)=>c.request('/visitor/workspace',{method:'PATCH',body:{expectedRevision:revision,activeSearchId:null,drafts:{new:text}}});
  for(const c of [one,two]){await c.session();assert.equal((await save(c,0,'Engineer')).status,200);}
  // The first save made each of them a visitor; from here on they are counted by their own ID.
  assert.equal((await save(one,1,'Designer')).status,200);assert.equal((await save(one,2,'Nurse')).status,200);assert.equal((await save(one,3,'Cook')).status,429);
  assert.equal((await save(two,1,'Designer')).status,200);
  await third.session();assert.equal((await save(third,0,'Engineer')).status,200);
});

test('result pages have a limit of their own, for each visitor and for the site, beside other reads',async t=>{
  const s=await setup(t,{runtime:{rateLimits:{results:2,resultsSite:3}}}),[one,two]=[s.client(),s.client()];
  await one.session();await two.session();const first=await s.create(one),second=await s.create(two);
  const status=async(c,id)=>(await s.results(c,id)).status;
  assert.deepEqual([await status(one,first),await status(one,first),await status(one,first)],[200,200,429]);
  const refused=await s.results(one,first);assert.equal(refused.body.error.code,'rate_limit');assert.equal(refused.res.headers.get('retry-after'),'60');
  assert.equal((await one.request('/visitor/searches')).status,200);
  // The other visitor has pages left, the site has one.
  assert.deepEqual([await status(two,second),await status(two,second)],[200,429]);
  s.advance(60_000);assert.equal(await status(one,first),200);
  // Without a reader there is nothing to compute: refused, and counted with the other reads.
  assert.equal((await s.results(s.client(),first)).status,401);
});

test('a visitor who sends 32 slow bodies keeps nobody else at the address from sending',async t=>{
  const s=await setup(t,{runtime:{rateLimits:{mutation:1000}}}),[one,two]=Array.from({length:2},()=>s.client());
  const save=(c,revision)=>c.request('/visitor/workspace',{method:'PATCH',body:{expectedRevision:revision,activeSearchId:null,drafts:{new:'Engineer'}}});
  for(const c of [one,two]){await c.session();assert.equal((await save(c,0)).status,200);}
  const {jar,csrf}=one.snapshot(),held=Array.from({length:32},()=>{
    const request=httpRequest({port:s.app.server.address().port,host:'127.0.0.1',path:'/api/v1/visitor/workspace',method:'PATCH',agent:false,
      headers:{Cookie:jar.map(([k,v])=>`${k}=${v}`).join('; '),Origin:ORIGIN,'X-CSRF-Token':csrf,'Content-Type':'application/json','Content-Length':1000}});
    request.on('error',()=>{});request.write('{');return request;});
  while((await save(one,0)).status!==429);
  assert.equal((await save(two,1)).status,200);held.forEach(request=>request.destroy());
});

test('an IPv4 address can bring 200 new visitors an hour; the next reader still reads and learns how long to wait',async t=>{
  const s=await setup(t),save=c=>c.request('/visitor/workspace',{method:'PATCH',body:{expectedRevision:0,activeSearchId:null,drafts:{new:'Engineer'}}});
  for(let index=0;index<200;index++){const c=s.client();await c.session();assert.equal((await save(c)).status,200,`reader ${index+1}`);}
  s.advance(20*60_000);
  const late=s.client();await late.session();const refused=await save(late);assert.equal(refused.status,429);assert.equal(refused.res.headers.get('retry-after'),'2400');
  assert.equal((await late.session()).status,200);assert.equal((await late.request('/companies')).status,200);
  s.advance(40*60_000);await late.session();assert.equal((await save(late)).status,200);
});

test('new visitors are limited per IPv6 /48 across its networks',async t=>{
  const secret=Buffer.alloc(32,7).toString('base64url'),s=await setup(t,{runtime:{trustedIngressSecret:secret,rateLimits:{visitor:1,visitorSite:2}}});
  const save=async ip=>{const c=s.client(),headers={'X-Justup-Ingress':secret,'X-Justup-Client-IP':ip};await c.request('/session',{headers});return (await c.request('/visitor/workspace',{method:'PATCH',headers,body:{expectedRevision:0,activeSearchId:null,drafts:{new:'Engineer'}}})).status;};
  // A network over its own limit does not use up its site's allowance.
  assert.equal(await save('2001:db8:0:1::1'),200);assert.equal(await save('2001:db8:0:1::2'),429);
  assert.equal(await save('2001:db8:0:2::1'),200);assert.equal(await save('2001:db8:0:3::1'),429);
  assert.equal(await save('2001:db8:1:1::1'),200);assert.equal(await save('192.0.2.1'),200);
});

test('new drafts do not push a visitor with an older search out of a full table',async t=>{
  const s=await setup(t,{visitor:{maxVisitors:3}}),searching=s.client();await searching.session();await s.create(searching);
  for(let index=0;index<5;index++){s.advance(60_001);const c=s.client();await c.session();
    assert.equal((await c.request('/visitor/workspace',{method:'PATCH',body:{expectedRevision:0,activeSearchId:null,drafts:{new:'x'}}})).status,200);}
  assert.equal((await searching.request('/visitor/searches')).body.items.length,1);
  assert.equal(s.app.store.db.prepare('SELECT count(*) n FROM justup_visitors').get().n,3);
});

test('a recent search keeps its visitor in a full table',async t=>{
  const s=await setup(t,{visitor:{maxVisitors:2}}),[searching,drafting,newcomer]=Array.from({length:3},()=>s.client());
  const draft=c=>c.request('/visitor/workspace',{method:'PATCH',body:{expectedRevision:0,activeSearchId:null,drafts:{new:'Engineer'}}});
  await searching.session();const id=await s.create(searching);s.advance(1000);
  await drafting.session();assert.equal((await draft(drafting)).status,200);s.advance(1000);
  s.app.store.db.prepare('UPDATE justup_searches SET updated_at=? WHERE id=?').run(s.time(),id);s.advance(1000);
  await newcomer.session();assert.equal((await draft(newcomer)).status,200);
  assert.equal((await searching.request('/visitor/workspace')).status,200);assert.equal((await drafting.request('/visitor/workspace')).status,401);
});

test('evicting a visitor whose search is running discards the late answer',async t=>{
  let release;const s=await setup(t,{visitor:{maxVisitors:1},model:()=>new Promise(resolve=>{release=()=>resolve(interpretation({}));})}),[busy,newcomer]=[s.client(),s.client()];
  await busy.session();assert.equal((await busy.request('/visitor/searches',{method:'POST',body:{query:'Engineer',requestKey:'running'}})).status,202);
  const work=s.work('search_intent');await Promise.resolve();s.advance(1000);
  await newcomer.session();assert.equal((await newcomer.request('/visitor/workspace',{method:'PATCH',body:{expectedRevision:0,activeSearchId:null,drafts:{new:'Designer'}}})).status,200);
  release();assert.equal((await work).committed,undefined);
  for(const table of ['justup_searches','justup_tasks','justup_intent_cache'])assert.equal(s.app.store.db.prepare(`SELECT count(*) n FROM ${table}`).get().n,0,table);
  assert.equal((await busy.request('/visitor/workspace')).status,401);assert.equal((await newcomer.request('/visitor/workspace')).body.state.drafts.new,'Designer');
});

test('cleanup erases every expired visitor and old cookie hash without scanning a table per visitor',async t=>{
  const s=await setup(t,{measurement:true,residual:true}),db=s.app.store.db,staying=s.client();
  // More than one batch, one of them with a search, scans and shared verdicts.
  const c=s.client();await c.session();const id=await s.create(c);await s.results(c,id);await s.work('ai_match');assert(db.prepare('SELECT count(*) n FROM justup_match_decisions').get().n>0);
  for(let index=0;index<250;index++)s.identity.open(randomBytes(32).toString('base64url'));
  s.advance(60_000);await staying.session();await s.results(staying,await s.create(staying,'staying'));s.advance(DAY-60_000);
  const prepare=db.prepare,statements=new Set();db.prepare=sql=>{statements.add(sql);return prepare.call(db,sql);};
  try{s.visitor.cleanup();}finally{delete db.prepare;}
  assert.equal(db.prepare('SELECT count(*) n FROM justup_visitors').get().n,1);assert.equal(db.prepare('SELECT count(*) n FROM justup_retired_visitor_tokens').get().n,251);
  assert.equal(db.prepare('SELECT count(*) n FROM justup_searches').get().n,1);
  // The remaining visitor's search has the same condition and keeps its verdicts.
  assert(db.prepare('SELECT count(*) n FROM justup_match_decisions').get().n>0);assert.equal((await staying.request('/visitor/workspace')).status,200);
  const scans=[...statements].filter(sql=>/^\s*(SELECT|DELETE|UPDATE)/.test(sql)).flatMap(sql=>db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().filter(step=>/^SCAN /.test(step.detail)&&!step.detail.includes('sqlite_schema')).map(step=>`${step.detail}: ${sql}`));
  assert.deepEqual(scans,[]);
  s.advance(DAY);s.visitor.cleanup();
  for(const [table,left] of [['justup_visitors',0],['justup_match_decisions',0],['justup_retired_visitor_tokens',1]])assert.equal(db.prepare(`SELECT count(*) n FROM ${table}`).get().n,left,table);
});

test('a restored database reaches no visitor from its backup and the first cleanup erases them',async t=>{
  const runtime=diskRuntime(t),s=await setup(t,{runtime}),c=s.client(),restored=join(dirname(runtime.dbPath),'restored.sqlite');await c.session();await s.create(c);
  const cookies=c.snapshot();s.app.store.db.prepare('VACUUM INTO ?').run(restored);
  await prepareRestoredDatabase({plusOpenedAt: FREE_WEEK_CONFIG.plusOpenedAt, dbPath:restored,journalPath:deletionJournalPath(runtime.dbPath),now:s.time});
  const store=openStore(restored);skipRestoredBilling({db:store.db});store.close();
  const next=await setup(t,{runtime:{...runtime,dbPath:restored,csrfSecret:s.config.csrfSecret}}),count=table=>next.app.store.db.prepare(`SELECT count(*) n FROM ${table}`).get().n;
  for(const table of ['justup_visitors','justup_searches','justup_workspaces','justup_tasks'])assert.equal(count(table),0,table);
  const again=next.client();again.restore(cookies);assert.equal((await again.request('/visitor/workspace')).status,401);
});

test('removing a handoff receipt with its deleted account cannot revive the spent visitor hint in isolated storage',async t=>{
  const s=await setup(t),c=s.client();await c.session();await s.create(c);const prior=c.snapshot();await c.login('one');
  assert.equal((await c.deleteAccount()).status,200);
  assert.equal(s.app.store.db.prepare('SELECT count(*) n FROM justup_visitors').get().n,0);
  c.restore(prior);assert.equal((await c.request('/visitor/searches',{method:'POST',body:{query:'Engineer',requestKey:'spent-after-delete'}})).status,401);
  assert.equal(s.app.store.db.prepare('SELECT count(*) n FROM justup_visitors').get().n,0);
  await c.session();assert.equal((await c.request('/visitor/searches',{method:'POST',body:{query:'Engineer',requestKey:'new-after-delete'}})).status,202);
});

test('deleting the last search reclaims an empty visitor so discarded cookies cannot fill the retained-principal cap',async t=>{
  const s=await setup(t,{visitor:{maxVisitors:2}}),c=s.client();
  for(let i=0;i<2;i++){
    await c.session();const created=await c.request('/visitor/searches',{method:'POST',body:{query:'Engineer',requestKey:`cycle-${i}`}});assert.equal(created.status,202);
    if(i)await s.work('search_intent');
    assert.equal((await c.request(`/visitor/searches/${created.body.search.id}`,{method:'DELETE',body:{}})).status,200);
    for(const table of ['justup_visitors','justup_tasks','justup_searches'])assert.equal(s.app.store.db.prepare(`SELECT count(*) n FROM ${table}`).get().n,0,table);
    c.jar.delete('__Host-justup_visitor');
  }
  await c.session();assert.equal((await c.request('/visitor/searches',{method:'POST',body:{query:'Engineer',requestKey:'third-owner'}})).status,202);
  assert.equal(s.app.store.db.prepare('SELECT count(*) n FROM justup_visitors').get().n,1);
});

test('last-search deletion preserves every nonempty draft, recovered record, viewed record and other owned work',async t=>{
  for(const kind of ['draft','recovery','viewed','other-task','other-table'])await t.test(kind,async t=>{
    const s=await setup(t,{visitor:{maxVisitors:2}}),c=s.client();await c.session();const id=await s.create(c),db=s.app.store.db,owner=db.prepare('SELECT owner_id FROM justup_searches WHERE id=?').get(id).owner_id;
    if(kind==='draft')assert.equal((await c.request('/visitor/workspace',{method:'PATCH',body:{expectedRevision:1,activeSearchId:id,drafts:{new:'Keep this unsent draft'}}})).status,200);
    if(kind==='recovery')db.prepare('INSERT INTO justup_recovered_drafts VALUES(?,?,?,?)').run('retained',owner,'Keep this recovered draft',START);
    if(kind==='viewed')assert.equal((await c.request('/visitor/viewed',{method:'POST',body:{jobId:'visible-accepted'}})).status,200);
    const otherTask=kind==='other-task'?s.app.tasks.enqueue({ownerId:owner,kind:'company_resolution',requestKey:'other-work',payload:{requestId:'retained'}}):null;
    if(kind==='other-table'){db.prepare("INSERT INTO justup_preferences(owner_id,revision,interface_locale) VALUES(?,1,'de')").run(owner);}
    assert.equal((await c.request(`/visitor/searches/${id}`,{method:'DELETE',body:{}})).status,200);assert(s.identity.principal(owner));
    const workspace=(await c.request('/visitor/workspace')).body;
    if(kind==='draft')assert.equal(workspace.state.drafts.new,'Keep this unsent draft');
    if(kind==='recovery')assert.equal(workspace.recoveredDrafts[0].text,'Keep this recovered draft');
    if(kind==='viewed')assert.equal(workspace.viewed[0].jobId,'visible-accepted');
    if(otherTask)assert.equal(s.app.tasks.get(owner,otherTask.id).status,'pending');
    if(kind==='other-table')assert.equal(db.prepare('SELECT interface_locale FROM justup_preferences WHERE owner_id=?').get(owner).interface_locale,'de');
  });
});

test('a draft saved while last-search deletion awaits completion prevents empty-owner reclamation',async t=>{
  const s=await setup(t,{visitor:{maxVisitors:2}}),c=s.client();await c.session();const id=await s.create(c),owner=s.app.store.db.prepare('SELECT owner_id FROM justup_searches WHERE id=?').get(id).owner_id;
  const original=s.intent.route;let release,deleted;const afterDelete=new Promise(resolve=>deleted=resolve),hold=new Promise(resolve=>release=resolve);
  s.intent.route=async ctx=>{const result=await original(ctx);if(ctx.method==='DELETE'){deleted();await hold;}return result;};
  const removing=c.request(`/visitor/searches/${id}`,{method:'DELETE',body:{}});await afterDelete;
  const current=(await c.request('/visitor/workspace')).body;
  assert.equal((await c.request('/visitor/workspace',{method:'PATCH',body:{expectedRevision:current.revision,activeSearchId:null,drafts:{new:'A concurrent draft'}}})).status,200);release();assert.equal((await removing).status,200);
  assert(s.identity.principal(owner));assert.equal((await c.request('/visitor/workspace')).body.state.drafts.new,'A concurrent draft');
});

test('current policy closure revokes existing visitor reads, query writes and queued interpretation/classification while cleanup stays available',async t=>{
  const s=await setup(t,{residual:true}),c=s.client();await c.session();const id=await s.create(c);await s.results(c,id);
  const pending=await c.request(`/visitor/searches/${id}`,{method:'PATCH',body:{query:'Persisted pending edit',requestKey:'pending-edit',expectedRevision:1}});assert.equal(pending.status,202);
  const before=s.app.store.db.prepare('SELECT count(*) n FROM justup_tasks').get().n,modelCalls=s.modelCalls(),providerCalls=s.providerCalls();
  s.config.policiesReviewed=false;s.identity.refreshAvailability();
  const cookie=c.jar.get('__Host-justup_visitor');assert((await c.session()).body.visitor);assert.equal(c.jar.get('__Host-justup_visitor'),cookie,'policy closure must retain live ownership for explicit cleanup');
  assert.equal((await s.results(c,id)).status,503);
  assert.notEqual((await c.request(`/visitor/searches/${id}`,{method:'PATCH',body:{query:'Must not persist',requestKey:'denied',expectedRevision:1}})).status,202);
  assert.equal(s.app.store.db.prepare('SELECT count(*) n FROM justup_tasks').get().n,before);assert.equal(JSON.parse(s.app.store.db.prepare('SELECT draft_json FROM justup_searches WHERE id=?').get(id).draft_json).query,'Persisted pending edit');
  await s.work('search_intent');await s.work('ai_match');assert.equal(s.modelCalls(),modelCalls);assert.equal(s.providerCalls(),providerCalls);
  assert.equal((await c.request('/visitor/session',{method:'DELETE',body:{}})).status,200);assert.equal(s.app.store.db.prepare('SELECT count(*) n FROM justup_visitors').get().n,0);
});

for(const [reason,close] of [['policy_unavailable',{policiesReviewed:false}],['dependency_unavailable',{accountCleanup(){throw new Error('synthetic cleanup failure');}}]])
test(`a session read after a restart that closed the site (${reason}) names the live visitor, stores and renews nothing and opens no route`,async t=>{
  const runtime=diskRuntime(t),before=await setup(t,{runtime}),reader=before.client();await reader.session();const id=await before.create(reader),open=(await reader.session()).body.visitor,cookie=reader.jar.get('__Host-justup_visitor');assert(open);
  const s=await setup(t,{runtime,...close}),c=s.client();c.restore(reader.snapshot());
  const db=s.app.store.db,tables=db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name LIKE 'justup_%' ORDER BY name").all().map(row=>row.name).filter(name=>name!=='justup_processing_admission');
  const stored=()=>Object.fromEntries(tables.map(name=>[name,db.prepare(`SELECT * FROM ${name}`).all()]));
  s.advance(DAY/2);const kept=stored();
  for(let i=0;i<2;i++) {
    const read=await c.session();assert.equal(read.status,200);assert.deepEqual(read.body.visitor,open);
    assert.equal(read.body.authentication.reason,reason);assert.equal(read.body.capabilities.visitorSearch,false);assert.equal(read.body.capabilities.search,false);
    const sent=read.res.headers.getSetCookie().filter(value=>value.startsWith('__Host-justup_visitor='));
    assert.deepEqual(sent.map(value=>[value.split(';')[0].split('=')[1],Number(value.match(/Max-Age=(\d+)/)[1])]),[[cookie,Math.floor((Date.parse(open.expiresAt)-s.time())/1000)]],'the cookie ends with its visitor');
  }
  for(const [path,method,body] of [['/visitor/workspace','GET'],['/visitor/searches','GET'],['/visitor/workspace','PATCH',{expectedRevision:1,activeSearchId:id,drafts:{new:'Refused'}}],['/visitor/searches','POST',{query:'Refused',requestKey:'refused'}]]) {
    const refused=await c.request(path,{method,body});assert.equal(refused.status,503,`${method} ${path}`);assert.equal(refused.body.error.code,reason);
  }
  assert.deepEqual(stored(),kept);
  const other=s.client();assert.equal((await other.session()).body.visitor,null);
  s.advance(DAY/2);assert.equal((await c.session()).body.visitor,null,'expired');assert.notEqual(c.jar.get('__Host-justup_visitor'),cookie);
  assert.deepEqual(stored(),kept,'maintenance deletes the expired visitor, not the read');
});

test('an expired visitor that cannot be deleted is not named, and its cookie is replaced and starts no visitor',async t=>{
  const s=await setup(t),c=s.client();await c.session();await s.create(c);const old=c.snapshot(),token=c.jar.get('__Host-justup_visitor'),db=s.app.store.db;
  db.exec("CREATE TRIGGER synthetic_failure BEFORE DELETE ON justup_visitors BEGIN SELECT RAISE(ABORT,'synthetic cleanup failure'); END");
  s.advance(DAY);assert.throws(()=>s.visitor.cleanup(),/synthetic cleanup failure/);
  const stored=()=>['justup_visitors','justup_retired_visitor_tokens','justup_searches','justup_workspaces','justup_tasks'].map(name=>db.prepare(`SELECT * FROM ${name}`).all()),kept=stored();
  s.config.policiesReviewed=false;assert.equal((await c.session()).body.visitor,null);assert.notEqual(c.jar.get('__Host-justup_visitor'),token);assert.deepEqual(stored(),kept);
  s.config.policiesReviewed=true;s.identity.refreshAvailability();const fresh=c.snapshot();c.restore(old);
  assert.equal((await c.request('/visitor/searches',{method:'POST',body:{query:'Engineer',requestKey:'again'}})).status,401);assert.deepEqual(stored(),kept);
  c.restore(fresh);assert.equal((await c.request('/visitor/searches',{method:'POST',body:{query:'Engineer',requestKey:'again'}})).status,202);
});

test('a visitor deleted while the policies are not reviewed is no longer named',async t=>{
  const s=await setup(t),c=s.client();await c.session();await s.create(c);s.config.policiesReviewed=false;
  assert((await c.session()).body.visitor);const cookies=c.snapshot();
  assert.equal((await c.request('/visitor/session',{method:'DELETE',body:{}})).status,200);assert.equal((await c.session()).body.visitor,null);
  c.restore(cookies);assert.equal((await c.session()).body.visitor,null,'the old cookie names nobody');
});

test('restart with unreviewed policy revokes persisted visitor processing before the new API exposes routes',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'justup-visitor-policy-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const runtime={dbPath:join(dir,'state.sqlite')},old=await setup(t,{runtime}),c=old.client();await c.session();const submitted=await c.request('/visitor/searches',{method:'POST',body:{query:'Engineer',requestKey:'queued'}}),token=c.jar.get('__Host-justup_visitor');assert.equal(submitted.status,202);
  // A second API instance is the restart proof writer; its database is real and
  // already contains the queued visitor request and the prior enabled proof.
  const next=await setup(t,{runtime,policiesReviewed:false});assert.equal(next.identity.fromToken(token),null);
  const queueIdentity=createVisitorIdentity({db:next.app.store.db,config:next.config,now:next.time});assert.equal(queueIdentity.principal(old.app.store.db.prepare('SELECT owner_id FROM justup_searches').get().owner_id),null);
  await next.work('search_intent');assert.equal(next.modelCalls(),0);
});

test('an expired proof or a wrong build stops independent queued work',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'justup-visitor-barrier-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const s=await setup(t,{runtime:{dbPath:join(dir,'state.sqlite')},residual:true}),c=s.client();await c.session();const id=await s.create(c);await s.results(c,id);
  const owner=s.app.store.db.prepare('SELECT owner_id FROM justup_searches WHERE id=?').get(id).owner_id,queue=createVisitorIdentity({db:s.app.store.db,config:s.config,now:s.time});assert(queue.principal(owner));
  assert.equal(createVisitorIdentity({db:s.app.store.db,config:{...s.config,buildIdentity:'other-build'},now:s.time}).principal(owner),null);
  const previous=s.app.store.db.prepare('SELECT checked_at FROM justup_processing_admission').get().checked_at;
  await c.session();await c.session();assert.equal(s.app.store.db.prepare('SELECT checked_at FROM justup_processing_admission').get().checked_at,previous);
  s.advance(90_001);assert.equal(queue.principal(owner),null);s.identity.refreshAvailability();assert(queue.principal(owner));
  s.config.policiesReviewed=false;s.identity.refreshAvailability();assert.equal((await c.request('/visitor/session',{method:'DELETE',body:{}})).status,200);
});

test('English review without exact asset proof cannot sign in or accept a private search',async t=>{
  const s=await setup(t,{realAuth:true,runtime:{policyAssetProof:undefined}}),c=s.client();await c.session();
  const submitted=await c.request('/visitor/searches',{method:'POST',body:{query:'Private English query',requestKey:'no-english-proof'}});
  const registered=await c.login('unproved-english');
  assert.deepEqual({registration:registered.status,submission:submitted.status},{registration:503,submission:503});
  for(const table of ['auth_accounts','justup_visitors','justup_searches','justup_tasks'])assert.equal(s.app.store.db.prepare(`SELECT count(*) n FROM ${table}`).get().n,0,table);
  assert.equal(s.modelCalls(),0);assert.equal(s.providerCalls(),0);assert.equal(s.companyCalls(),0);
});

test('removing English asset proof revokes existing account work while owned reads and deletion remain available',async t=>{
  const policyAssetProof=syntheticPolicyProof({origin:ORIGIN,sourceCommit:'a'.repeat(40),version:'test-reviewed'});
  const s=await setup(t,{realAuth:true,runtime:{policyAssetProof}}),c=s.client();await c.session();
  assert.equal((await c.login('english-proof-owner')).status,201);
  assert.equal((await c.request('/searches',{method:'POST',body:{query:'Engineer',requestKey:'before-proof-removal'}})).status,202);
  assert.equal((await c.request('/company-requests',{method:'POST',body:{input:'Private synthetic company',scope:null,requestKey:'company-before-proof-removal'}})).status,202);
  delete s.config.policyAssetProof;
  const current=await c.session();assert.equal(current.body.policies.reviewed,false);assert(current.body.user);
  const count=s.app.store.db.prepare('SELECT count(*) n FROM justup_tasks').get().n;
  for(const [path,body]of [['/searches',{query:'Must not persist',requestKey:'denied'}],['/company-requests',{input:'Must not persist',scope:null,requestKey:'denied-company'}]])assert.equal((await c.request(path,{method:'POST',body})).status,503);
  assert.equal(s.app.store.db.prepare('SELECT count(*) n FROM justup_tasks').get().n,count);
  await s.work('search_intent');await s.work('company_resolution');assert.equal(s.modelCalls(),0);assert.equal(s.companyCalls(),0);
  for(const path of ['/searches','/company-requests','/workspace','/account/billing'])assert.equal((await c.request(path)).status,200,path);
  assert.equal((await c.deleteAccount()).status,200);
  assert.equal(s.app.store.db.prepare('SELECT count(*) n FROM auth_accounts').get().n,0);
});

test('current policy closure stops an existing signed-in account submission and queued interpretation',async t=>{
  const s=await setup(t),c=s.client();await c.session();await c.login('one');
  const queued=await c.request('/searches',{method:'POST',body:{query:'Engineer',requestKey:'before-close'}});assert.equal(queued.status,202);
  s.config.policiesReviewed=false;
  const before=s.app.store.db.prepare('SELECT count(*) n FROM justup_tasks').get().n;
  const denied=await c.request('/searches',{method:'POST',body:{query:'Private blocked query',requestKey:'after-close'}});
  assert.equal(denied.status,503);assert.equal(denied.body.error.code,'policy_unavailable');
  assert.equal(s.app.store.db.prepare('SELECT count(*) n FROM justup_tasks').get().n,before);
  const blocked=await s.work('search_intent');assert.equal(blocked.committed,undefined);assert.equal(blocked.errorCode,'processing_unavailable');assert.equal(s.modelCalls(),0);
  const paused=s.app.tasks.publicView(s.app.tasks.get('one',queued.body.task.id));assert.equal(paused.error.code,'processing_unavailable');assert.equal(paused.error.retryable,false);
  assert.equal((await c.request('/session/logout',{method:'POST',body:{}})).status,200);
});

test('policy-paused stored workspace reads retain current paid viewed access without admitting processing',async t=>{
  const s=await setup(t),c=s.client();await c.session();await c.login('one');
  assert.equal((await c.request('/viewed',{method:'POST',body:{jobId:'hidden-accepted'}})).status,200);
  assert.deepEqual((await c.request('/workspace')).body.viewed.map(item=>item.jobId),['hidden-accepted']);
  s.config.policiesReviewed=false;s.identity.refreshAvailability();assert.equal(s.identity.principal('one'),null);
  const workspace=await c.request('/workspace');assert.equal(workspace.status,200);
  assert.deepEqual(workspace.body.viewed.map(item=>item.jobId),['hidden-accepted']);
  const count=s.app.store.db.prepare('SELECT count(*) n FROM justup_tasks').get().n;
  assert.equal((await c.request('/searches',{method:'POST',body:{query:'Must stay blocked',requestKey:'policy-paused'}})).status,503);
  assert.equal(s.app.store.db.prepare('SELECT count(*) n FROM justup_tasks').get().n,count);assert.equal(s.modelCalls(),0);
  s.accounts.get('one').access={...s.accounts.get('one').access,fullAccess:false};
  assert.deepEqual((await c.request('/workspace')).body.viewed,[]);
  assert.equal(s.app.store.db.prepare("SELECT count(*) n FROM justup_viewed WHERE owner_id='one'").get().n,1);
});

test('viewed marks are returned while listings are out of date, within current access, and none is added',async t=>{
  const s=await setup(t),c=s.client();await c.session();await c.login('one');const viewed=async()=>(await c.request('/workspace')).body.viewed.map(item=>item.jobId).sort();
  for(const jobId of ['hidden-accepted','visible-accepted'])assert.equal((await c.request('/viewed',{method:'POST',body:{jobId}})).status,200);
  s.advance(SWEEP_TTL_MS);
  assert.deepEqual(await viewed(),['hidden-accepted','visible-accepted']);
  assert.equal((await c.request('/viewed',{method:'POST',body:{jobId:'visible-rejected'}})).status,404);
  s.accounts.get('one').access={...s.accounts.get('one').access,fullAccess:false};
  assert.deepEqual(await viewed(),['visible-accepted']);
});

test('persisted account session survives a policy-closed restart while query and company processing stop',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'justup-account-policy-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const runtime={dbPath:join(dir,'state.sqlite')},old=await setup(t,{runtime,realAuth:true}),c=old.client();await c.session();
  const registered=await c.login('policy-account');assert.equal(registered.status,201);
  assert.equal((await c.request('/searches',{method:'POST',body:{query:'Engineer',requestKey:'before-restart'}})).status,202);
  assert.equal((await c.request('/company-requests',{method:'POST',body:{input:'Synthetic Unlisted Company',scope:null,requestKey:'company-before-restart'}})).status,202);
  const next=await setup(t,{runtime,realAuth:true,policiesReviewed:false}),persisted=next.client();persisted.restore(c.snapshot());const current=await persisted.session();assert.equal(current.body.user.id,registered.body.user.id);
  const count=next.app.store.db.prepare('SELECT count(*) n FROM justup_tasks').get().n;
  for(const [path,body] of [['/searches',{query:'Must not persist',requestKey:'denied'}],['/company-requests',{input:'Must not persist',scope:null,requestKey:'denied-company'}]])assert.equal((await persisted.request(path,{method:'POST',body})).status,503);
  assert.equal(next.app.store.db.prepare('SELECT count(*) n FROM justup_tasks').get().n,count);await next.work('search_intent');await next.work('company_resolution');assert.equal(next.modelCalls(),0);assert.equal(next.companyCalls(),0);
  assert.equal((await persisted.request('/searches')).status,200);assert.equal((await persisted.request('/company-requests')).status,200);assert.equal((await persisted.request('/workspace')).status,200);
  assert.equal((await persisted.deleteAccount()).status,200);assert.equal(next.app.store.db.prepare('SELECT count(*) n FROM justup_searches').get().n,0);
});

test('policy revocation during interpretation or classification discards account and visitor private effects',async t=>{
  for(const account of [false,true]){
    let release;const s=await setup(t,{residual:true,model:()=>new Promise(resolve=>release=()=>resolve(interpretation({residual:true})))}),c=s.client();await c.session();if(account)await c.login('one');const prefix=account?'':'/visitor';
    const created=await c.request(prefix+'/searches',{method:'POST',body:{query:'Engineer four day week',requestKey:'waiting'}});assert.equal(created.status,202);const work=s.work('search_intent');await Promise.resolve();s.config.policiesReviewed=false;s.identity.refreshAvailability();release();assert.equal((await work).committed,undefined);
    assert.equal(s.app.store.db.prepare('SELECT accepted_json FROM justup_searches WHERE id=?').get(created.body.search.id).accepted_json,null);
    let finish;const m=await setup(t,{residual:true,provider:({jobs})=>new Promise(resolve=>finish=()=>resolve({decisions:jobs.map(j=>({id:j.id,decision:'accepted'}))}))}),d=m.client();await d.session();if(account)await d.login('one');const id=account?(await d.request('/searches',{method:'POST',body:{query:'Engineer four day week',requestKey:'matching'}})).body.search.id:await m.create(d);if(account)await m.work('search_intent');await d.request(`${prefix}/searches/${id}/results?revision=1`);
    const matching=m.work('ai_match');await new Promise(setImmediate);m.config.policiesReviewed=false;m.identity.refreshAvailability();finish();assert.equal((await matching).committed,undefined);assert.equal(m.app.store.db.prepare('SELECT count(*) n FROM justup_match_decisions').get().n,0);
  }
});

test('guest device locale controls exact policy metadata and queued title context without translating the query',async t=>{
  const denied=await setup(t),guest=denied.client();guest.jar.set('justup_interface_locale','de');const unreviewed=await guest.session();assert.equal(unreviewed.body.policies.locale,'de');assert.equal(unreviewed.body.policies.reviewed,false);assert.equal(unreviewed.body.policies.version,'product-draft-5');assert.equal(unreviewed.body.policies.privacyUrl,ORIGIN+'/privacy.de.html');assert.equal(denied.app.store.db.prepare('SELECT count(*) n FROM justup_visitors').get().n,0);
  assert.equal((await guest.request('/visitor/searches',{method:'POST',body:{query:'Original English query',presentationLocale:'de',requestKey:'unreviewed'}})).status,503);assert.equal(denied.modelCalls(),0);assert.equal(denied.app.store.db.prepare('SELECT count(*) n FROM justup_visitors').get().n,0);
  const de={privacyUrl:ORIGIN+'/privacy.de.html',usageUrl:ORIGIN+'/usage.de.html',version:'synthetic-reviewed-de',reviewed:true};let input;
  const policyAssetProof={origin:ORIGIN,sourceCommit:'a'.repeat(40),assetsSha256:'b'.repeat(64),plus:false,locales:{de:{version:de.version,privacySha256:'c'.repeat(64),usageSha256:'d'.repeat(64)}}};
  const s=await setup(t,{runtime:{policyLocales:{de},policyAssetProof},model:args=>{input=args;return interpretation();}}),c=s.client();c.jar.set('justup_interface_locale','de');const current=await c.session();assert.equal(current.body.policies.reviewedLocale,'de');assert.equal(current.body.policies.fallback,false);assert.equal(current.body.capabilities.visitorSearch,true);
  const mismatched=await c.request('/visitor/searches',{method:'POST',body:{query:'Original English query',presentationLocale:'en',requestKey:'mismatched'}});assert.equal(mismatched.status,400);assert.equal(s.app.store.db.prepare('SELECT count(*) n FROM justup_visitors').get().n,0);
  const created=await c.request('/visitor/searches',{method:'POST',body:{query:'Original English query',presentationLocale:'de',requestKey:'reviewed'}});assert.equal(created.status,202);await s.work('search_intent');assert.equal(input.query,'Original English query');assert.equal(input.presentationLocale,'de');
  assert.equal((await c.request('/visitor/searches',{method:'POST',body:{query:'Queued before exact review changes',requestKey:'scope-bound'}})).status,202);de.version='synthetic-new-version';s.identity.refreshAvailability();const calls=s.modelCalls();await s.work('search_intent');assert.equal(s.modelCalls(),calls);
});

test('company policy revocation during provider wait discards clarification and private evidence',async t=>{
  let release,seen;const s=await setup(t,{companyModel:args=>{seen=args;return new Promise(resolve=>release=()=>resolve({status:'unresolved',candidate:null,clarification:'Must not commit'}));}}),c=s.client();await c.session();await c.login('one');
  const created=await c.request('/company-requests',{method:'POST',body:{input:'Synthetic Private Company',scope:null,requestKey:'waiting-company'}});assert.equal(created.status,202);
  const work=s.work('company_resolution');await Promise.resolve();assert.equal(seen.presentationLocale,'en');assert.equal(seen.input,'Synthetic Private Company');s.config.policiesReviewed=false;s.identity.refreshAvailability();release();assert.equal((await work).committed,undefined);
  // The failed task stops the request waiting, with no model answer kept.
  const row=s.app.store.db.prepare('SELECT status,clarification,reason FROM justup_company_requests WHERE id=?').get(created.body.request.id);assert.equal(row.status,'unresolved');assert.equal(row.reason,'research_unavailable');assert.equal(row.clarification,null);assert.equal(s.app.store.db.prepare('SELECT count(*) n FROM justup_company_evidence').get().n,0);
});


test('measurement does not consume the visitor cap after repeated last-search deletion and discarded cookies',async t=>{
  const s=await setup(t,{measurement:true,visitor:{maxVisitors:2}}),db=s.app.store.db;
  for(let i=0;i<6;i++){
    const c=s.client();await c.session();const id=await s.create(c,`bounded-${i}`);await s.results(c,id);
    assert(db.prepare('SELECT count(*) n FROM justup_journey_events').get().n>=3);
    assert.equal((await c.request(`/visitor/searches/${id}`,{method:'DELETE',body:{}})).status,200);
    for(const table of ['justup_visitors','justup_journey_events','justup_model_executions','justup_evaluation_candidates'])assert.equal(db.prepare(`SELECT count(*) n FROM ${table}`).get().n,0,table);
  }
});

test('a viewed mark answers a withheld posting exactly like an unknown one',async t=>{
  const s=await setup(t),c=s.client();await c.session();await s.create(c);const mark=jobId=>c.request('/visitor/viewed',{method:'POST',body:{jobId}});
  const withheld=await mark('hidden-accepted'),unknown=await mark('no-such-job');
  assert.equal(withheld.status,404);assert.equal(unknown.status,404);assert.deepEqual(withheld.body.error?.code,unknown.body.error?.code);assert.equal(withheld.body.error?.message,unknown.body.error?.message);
  assert.equal((await mark('visible-accepted')).status,200);
  assert.equal(s.app.store.db.prepare('SELECT count(*) n FROM justup_viewed').get().n,1);
});

test('measurement handoff preserves event scope once and account deletion blocks late evidence resurrection',async t=>{
  const s=await setup(t,{measurement:true}),db=s.app.store.db,c=s.client();await c.session();const id=await s.create(c);await s.results(c,id);
  const source=await c.request('/visitor/viewed',{method:'POST',body:{jobId:'visible-accepted'}});assert.equal(source.status,200);
  assert.equal((await c.request('/visitor/viewed',{method:'POST',body:{jobId:'visible-accepted'}})).status,200);
  const owner=db.prepare('SELECT id FROM justup_visitors').get().id,before=db.prepare('SELECT count(*) n FROM justup_journey_events').get().n;
  s.records.evaluations.stage({ownerId:owner,referenceId:id,revision:1,task:'search_intent',reason:'edit_requires_review'});
  const login=await c.login('one');assert.equal(login.status,200);
  assert.equal(db.prepare('SELECT count(*) n FROM justup_journey_events WHERE owner_id=?').get(owner).n,0);
  assert.equal(db.prepare('SELECT count(*) n FROM justup_journey_events WHERE owner_id=?').get('one').n,before);
  assert.equal(db.prepare("SELECT count(*) n FROM justup_journey_events WHERE event='source_open_reported'").get().n,1);
  assert.equal(db.prepare('SELECT count(*) n FROM justup_evaluation_candidates WHERE owner_id=?').get('one').n,1);
  assert.equal((await c.deleteAccount()).status,200);
  for(const table of ['justup_journey_events','justup_model_executions','justup_evaluation_candidates'])assert.equal(db.prepare(`SELECT count(*) n FROM ${table}`).get().n,0);
  assert.equal(s.records.observe({ownerId:owner,event:'search_completed',key:'late',outcome:'succeeded'}),false);
  assert.equal(s.records.observe({ownerId:'one',event:'search_completed',key:'late',outcome:'succeeded'}),false);
});

test('visitor expiry removes linked measurement and review candidates',async t=>{
  const s=await setup(t,{measurement:true,visitor:{ttlMs:60000}}),db=s.app.store.db,c=s.client();await c.session();
  const id=await s.create(c),owner=db.prepare('SELECT id FROM justup_visitors').get().id;
  s.records.evaluations.stage({ownerId:owner,referenceId:id,revision:1,task:'search_intent',reason:'edit_requires_review'});
  assert(db.prepare('SELECT count(*) n FROM justup_journey_events').get().n>0);s.advance(60001);s.visitor.cleanup();
  for(const table of ['justup_journey_events','justup_model_executions','justup_evaluation_candidates'])assert.equal(db.prepare(`SELECT count(*) n FROM ${table} WHERE owner_id=?`).get(owner).n,0,table);
  assert.equal(s.records.observe({ownerId:owner,event:'search_completed',key:'late',outcome:'succeeded'}),false);
});


test('optional measurement callback failure cannot prevent an admitted journey',async t=>{
  const s=await setup(t,{measurement:true}),c=s.client();await c.session();
  s.records.observe=()=>{throw new Error('private diagnostic detail');};
  const id=await s.create(c,'metrics-unavailable');assert.equal((await s.results(c,id)).status,200);
  assert.equal((await c.request('/visitor/viewed',{method:'POST',body:{jobId:'visible-accepted'}})).status,200);
  assert.equal(s.modelCalls(),1);
});
