// Who can see a company that somebody requested. One test per surface, over real SQLite and the HTTP
// boundary with stub sessions. Nothing here runs research, a crawler or a provider.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {createHash,randomUUID} from 'node:crypto';
import {openStore} from './store.mjs';
import {createFeed} from './feed.mjs';
import {createTasks} from './tasks.mjs';
import {createCompanyService} from './companies.mjs';
import {createCompanyProgress} from './company-progress.mjs';
import {createCompanyReports} from './company-reports.mjs';
import {createReadingPreferencesService} from './reading-preferences.mjs';
import {compileIntent,createIntentService} from './intent.mjs';
import {readMonitoringApproval} from './company-monitoring.mjs';
import {requestedCompanyId,requestedEntry} from './requested-companies.mjs';
import {createHandler} from './http.mjs';
import {find,remove} from './remove-posting.mjs';
import {createDeletion} from './deletion.mjs';
import {ensureOwner} from './fixtures/owners.mjs';

const AT=Date.parse('2026-11-01T12:00:00Z'),DAY=86_400_000,TOKENS={alice:'a'.repeat(43),bob:'b'.repeat(43)};
const candidate=(name='Quillmoss',extra={})=>({name,domain:'quillmoss.example.org',websiteUrl:'https://quillmoss.example.org/',evidenceUrls:['https://quillmoss.example.org/about'],...extra});
async function fixture(t) {
  const store=openStore(),db=store.db;let clock=AT;const now=()=>clock;
  ensureOwner(db,'alice','bob');
  const feed=createFeed({db,now,cursorSecret:'requested-test-secret'.repeat(2)}),tasks=createTasks({db,now});
  /** Imports a listed company and these postings, observed now, with the websites of some of their companies. */
  function sweep(postings=[],companyIdentities=[]) {
    const at=new Date(clock).toISOString();
    store.importSnapshot({schemaVersion:1,snapshotAt:at,verifiedAt:at,observations:[],companyIdentities,jobs:[{id:'listed-job',companyId:'listed',companyName:'Listed Company'},...postings].map(({id,companyId,companyName})=>({id,companyId,companyName,companySlug:null,title:'Engineer',
      sourceUrl:`https://listed.example.org/jobs/${id}`,active:true,reserved:false,hasContent:true,firstObserved:new Date(AT-3*DAY).toISOString(),lastObserved:at,locales:['en'],locations:[],employmentTypes:[],seniority:null,salary:null,bodyText:null,
      evidence:{source:'jobseek_public',metadataFetchedAt:at,bodyFetchedAt:null,bodyUrl:null,bodySha256:null,textSha256:null,bodyBytes:0,normalizationVersion:1,truncated:false}}))});
  }
  sweep();
  const authority=id=>Object.hasOwn(TOKENS,id)?{account:{id},access:{fullAccess:true,premium:true}}:null;
  const reading=createReadingPreferencesService({db,feed,ownerAuthority:authority,now});
  let researched=candidate();
  const companies=createCompanyService({db,feed,tasks,readingPreferences:reading,ownerAuthority:authority,now,recordDeletion:()=>{},
    model:{resolveCompany:async()=>({data:{status:'candidate',candidate:researched,clarification:null},evidenceVerified:true})}});
  const intent=createIntentService({db,feed,tasks,ownerAuthority:authority,readingPreferences:reading,now});
  const auth={session:token=>authority(Object.keys(TOKENS).find(id=>TOKENS[id]===token))};
  const server=createServer(createHandler({auth,feed,tasks,db,now,services:[companies,reading,createCompanyReports({db,feed,now})],
    config:{allowedOrigin:'https://preview.example',csrfSecret:'x'.repeat(32),policiesReviewed:false}}));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));store.close();});
  const get=async(path,viewer=null)=>{
    const response=await fetch(`http://127.0.0.1:${server.address().port}/api/v1${path}`,{headers:viewer?{Cookie:`__Host-justup_session=${TOKENS[viewer]}`}:{}});
    return {status:response.status,body:await response.json()};
  };
  const route=(owner,method,path,body,extra={})=>companies.route({method,path,url:new URL(`https://preview.example/api/v1${path}`),body,accountId:owner,viewer:authority(owner),interfaceLocale:'en',...extra});
  /** Looks a company up as `owner`; research answers `company`. */
  async function lookup(owner,company=candidate(),scope=null) {
    researched=company;
    const created=(await route(owner,'POST','/company-requests',{input:`${company.name} ${owner}`,requestKey:randomUUID(),...(scope?{scope}:{})})).body.request;
    const task=tasks.claim({workerId:'fixture',kinds:['company_resolution']}),outcome=await companies.runTask(task);
    assert.equal(outcome.status,'succeeded');
    return (await route(owner,'GET','/company-requests')).body.items.find(item=>item.id===created.id);
  }
  /** Looks a company up and confirms it. */
  async function request(owner,company,scope) {
    const preview=await lookup(owner,company,scope);
    return (await route(owner,'POST',`/company-requests/${preview.id}/accept`,{candidateId:preview.candidate.id,previewRevision:preview.previewRevision},{idempotencyKey:randomUUID()})).body.request;
  }
  const progress=createCompanyProgress({db,now,canonicalCompanyId:feed.canonicalCompanyId,accessForAccount:id=>authority(id)?.access??null});
  /** The approval an operator writes for the company behind `handle` after reading `pending`. Once it is published, the source is known. */
  function approvalFor(handle,{current=true,sourceCompanyId,...changes}={}) {
    const companyId=requestedCompanyId(db,handle),entry=requestedEntry(db,companyId),source=sourceCompanyId??(entry?randomUUID():companyId);
    const boardId=randomUUID(),revision=randomUUID(),at=ms=>new Date(clock+ms).toISOString();
    const raw=Buffer.from(JSON.stringify({schemaVersion:1,sourceVersion:'jobseek-monitoring-v1',companyId:source,boardId,revision,observedAt:at(0),
      state:current?'current':'unavailable',reason:current?null:'no_complete_check',verifiedAt:current?at(-1000):null,expiresAt:current?at(60_000):null})+'\n');
    return {schemaVersion:2,companyId,expectedRevision:progress.snapshot(companyId).revision,sourceCompanyId:source,company:entry?{name:entry.name,websiteUrl:entry.websiteUrl}:null,
      receipts:[{boardId,revision,sha256:createHash('sha256').update(raw).digest('hex'),receiptBase64:raw.toString('base64')}],requests:[],...changes};
  }
  function write(work) {
    db.exec('BEGIN IMMEDIATE');
    try{const result=work();db.exec('COMMIT');return result;}catch(error){db.exec('ROLLBACK');throw error;}
  }
  /** What `setup.mjs record-monitoring` does with an approval. */
  const apply=approval=>write(()=>progress.applyMonitoring(readMonitoringApproval(Buffer.from(JSON.stringify(approval)),clock)));
  /** What `setup.mjs make-private` does. */
  const makePrivate=(companyId,sourceCompanyId,expectedRevision=progress.snapshot(sourceCompanyId).revision)=>write(()=>progress.makePrivate({companyId,sourceCompanyId,expectedRevision}));
  /** Records monitoring and returns the catalogue ID. */
  const recordMonitoring=(handle,options)=>apply(approvalFor(handle,options)).companyId;
  const tables=()=>db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(row=>row.name);
  const stored=()=>JSON.stringify(tables().map(name=>[name,db.prepare(`SELECT * FROM "${name}"`).all()]));
  return {db,feed,tasks,reading,companies,intent,progress,get,route,lookup,request,sweep,approvalFor,apply,makePrivate,recordMonitoring,stored,advance:ms=>{clock+=ms;}};
}
const withoutRequestId=({status,body})=>({status,body:JSON.stringify(body).replace(/"requestId":"[^"]*"/u,'')});
const companyFilter=(f,name)=>compileIntent({title:'Search',configuration:{schemaVersion:1,
  filters:{companyInclude:[name],companyExclude:null,titleAny:null,locations:null,workplaces:null,employmentTypes:null,postingLanguages:null,seniority:null},residualAi:null},
  requirements:[{id:'company',text:name,handling:'primary',reason:'Named company.',bindings:[{field:'companyInclude',values:[name]}],companyReference:null}]},f.intent.compilerCapabilities(),{query:name});

test('catalogue and company search: a requested company is in neither, for other readers or for its requester',async t=>{
  const f=await fixture(t),before=await f.get('/companies?limit=1');
  await f.request('alice');
  for(const viewer of [null,'bob','alice'])for(const path of ['/companies','/companies?q=quillmoss'])
    assert.doesNotMatch(JSON.stringify((await f.get(path,viewer)).body),/quillmoss/iu);
  assert.deepEqual(await f.get('/companies?limit=1'),before);
});

test('catalogue order, cursors, totals and search are those of a catalogue without the requested company, and publication inserts it',async t=>{
  const [f,plain]=[await fixture(t),await fixture(t)];
  const extra=[{id:'a-job',companyId:'alder',companyName:'Alder'},{id:'z-job',companyId:'zelkova',companyName:'Zelkova'}];
  for(const each of [f,plain]){each.advance(60_000);each.sweep(extra);}
  const own=[(await f.request('alice')).companyId,(await f.request('alice',candidate('Briarwood',{domain:'briarwood.example.org',websiteUrl:'https://briarwood.example.org/',evidenceUrls:['https://briarwood.example.org/about']}))).companyId];
  for(const q of ['','quillmoss','quillmoss.example.org','briarwood.example.org','alder','l']) {
    let cursor='';
    for(;;) {
      const path=`/companies?q=${encodeURIComponent(q)}&limit=1${cursor}`,expected=await plain.get(path);
      for(const viewer of [null,'bob','alice'])assert.deepEqual(withoutRequestId(await f.get(path,viewer)),withoutRequestId(expected),`${viewer} ${path}`);
      if(!expected.body.nextCursor)break;
      cursor=`&cursor=${expected.body.nextCursor}`;
    }
  }
  const totals=async(path,viewer)=>{const {total,monitoring}=(await f.get(path,viewer)).body;return [total,monitoring];};
  for(const viewer of [null,'bob','alice'])assert.deepEqual([await totals('/companies',viewer),await totals('/companies?q=quillmoss',viewer)],[[3,0],[0,0]]);
  assert.deepEqual(await totals('/account/companies?view=requested&limit=1','alice'),[2,0]);assert.deepEqual(await totals('/account/companies?view=requested','bob'),[0,0]);
  // The requester's own list has them in the same order and finds them by address.
  const first=(await f.get('/account/companies?view=requested&limit=1','alice')).body,second=(await f.get(`/account/companies?view=requested&limit=1&cursor=${first.nextCursor}`,'alice')).body;
  assert.deepEqual([...first.items,...second.items].map(item=>item.id),[own[1],own[0]]);assert.equal(second.nextCursor,null);
  assert.deepEqual((await f.get('/account/companies?view=requested&q=https://jobs.quillmoss.example.org/eng','alice')).body.items.map(item=>item.id),[own[0]]);
  assert.deepEqual((await f.get('/account/companies?view=requested&q=quillmoss.example.org','bob')).body.items,[]);
  // From publication on a page that was already open reaches it.
  const open=(await f.get('/companies?limit=2')).body;const published=f.recordMonitoring(own[0],{sourceCompanyId:SOURCE});
  assert.deepEqual((await f.get(`/companies?cursor=${open.nextCursor}`)).body.items.map(item=>item.id),[published,'zelkova']);
  assert.deepEqual(await totals('/companies',null),[4,1]);
  assert.deepEqual((await f.get('/companies?q=https://quillmoss.example.org/careers')).body.items.map(item=>item.id),[published]);
});

test('company address, positions and report: everyone else gets the answer for a company that does not exist',async t=>{
  const f=await fixture(t),{companyId}=await f.request('alice');
  for(const viewer of [null,'bob'])for(const suffix of ['','/positions','/report']) {
    const answer=await f.get(`/companies/${companyId}${suffix}`,viewer);
    assert.equal(answer.status,404);
    assert.deepEqual(withoutRequestId(answer),withoutRequestId(await f.get(`/companies/${randomUUID()}${suffix}`,viewer)));
  }
});

// The reads of stored postings, while a company being added has postings in the import under its source's ID.
// Each answers as if nobody had asked.
const SOURCE='5d0c5c0e-5b7f-4d0e-9a5a-0d1c1f7f3a11',RIGHT='7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d',VIEWERS=[null,...Object.keys(TOKENS).map(id=>({account:{id},access:{fullAccess:true,premium:true}}))];
async function sourceOfRequest(t) {
  const [f,plain]=[await fixture(t),await fixture(t)],{companyId}=await f.request('alice');
  for(const each of [f,plain]){each.advance(60_000);each.sweep([{id:'source-job',companyId:SOURCE,companyName:'Source Name'}]);}
  return {f,plain,ids:[companyId,requestedCompanyId(f.db,companyId)]};
}

test('search results: the postings of a company being added stay with their source and name no request',async t=>{
  const {f,plain,ids}=await sourceOfRequest(t);
  for(const viewer of VIEWERS) {
    const results=(from,options)=>from.feed.searchResults({},{viewer,scope:{},...options}),first=results(f,{limit:1}),rest=results(f,{limit:1,cursor:first.continuation.cursor});
    assert.deepEqual([first,rest].flatMap(page=>page.items.map(item=>[item.id,item.company.id,item.company.name])),[['listed-job','listed','Listed Company'],['source-job',SOURCE,'Source Name']]);
    assert.deepEqual(results(f),results(plain));
    for(const id of ids)assert.equal(JSON.stringify([first,rest]).includes(id),false);
  }
});

test('company positions: a company being added has none for anyone, also when its source has postings',async t=>{
  const {f,plain,ids}=await sourceOfRequest(t);
  for(const viewer of VIEWERS) {
    for(const id of ids)assert.throws(()=>f.feed.companyPositions(id,{viewer}),{code:'not_found',status:404});
    assert.deepEqual(f.feed.companyPositions(SOURCE,{viewer}),plain.feed.companyPositions(SOURCE,{viewer}));
  }
});

test('company postings for a report: none under an ID of a company being added, and the source\'s are unchanged',async t=>{
  const {f,plain,ids}=await sourceOfRequest(t);
  const read={at:AT+60_000,limit:10};
  for(const id of ids)assert.deepEqual(f.feed.companyJobs(id,read),[]);
  assert.deepEqual(f.feed.companyJobs(SOURCE,read).map(job=>[job.id,job.companyId]),[['source-job',SOURCE]]);
  assert.deepEqual(f.feed.companyJobs(SOURCE,read),plain.feed.companyJobs(SOURCE,read));
  for(const viewer of [null,'bob','alice'])for(const id of ids)assert.equal((await f.get(`/companies/${id}/report`,viewer)).status,404);
});

test('single postings: the visible IDs are those of the import and never confirm an ID of a company being added',async t=>{
  const {f,plain,ids}=await sourceOfRequest(t),asked=['source-job','listed-job',...ids];
  for(const viewer of VIEWERS) {
    assert.deepEqual([...f.feed.visibleIds(asked,{viewer})].sort(),['listed-job','source-job']);
    assert.deepEqual([...plain.feed.visibleIds(asked,{viewer})].sort(),['listed-job','source-job']);
  }
});

test('requester: the company is being added in the own catalogue, requests and company page, and has no report or positions',async t=>{
  const f=await fixture(t),accepted=await f.request('alice');
  assert.deepEqual(accepted.candidate.coverage,{state:'being_added'});
  for(const view of ['requested','followed']) {
    const {body}=await f.get(`/account/companies?view=${view}&q=quill`,'alice');
    assert.deepEqual(body.items.map(item=>[item.id,item.name,item.coverage.state]),[[accepted.companyId,'Quillmoss','being_added']]);
    assert.deepEqual((await f.get(`/account/companies?view=${view}`,'bob')).body.items,[]);
  }
  const page=await f.get(`/companies/${accepted.companyId}`,'alice');
  assert.equal(page.status,200);assert.equal(page.body.name,'Quillmoss');assert.equal(page.body.coverage.state,'being_added');assert.equal(page.body.setup,undefined);
  for(const suffix of ['/positions','/report'])assert.equal((await f.get(`/companies/${accepted.companyId}${suffix}`,'alice')).status,404);
});

test('follow and priority: a guessed ID of a company being added is unknown to other accounts',async t=>{
  const f=await fixture(t),{companyId}=await f.request('alice');
  assert.throws(()=>f.reading.route({method:'PATCH',path:`/follows/${companyId}`,url:new URL('https://preview.example/'),body:{followed:true,expectedRevision:0},accountId:'bob',viewer:{account:{id:'bob'}},interfaceLocale:'en'}),{code:'not_found',status:404});
  await assert.rejects(f.route('bob','POST',`/account/companies/${companyId}/priority`,{requestKey:'guess'}),{code:'not_found',status:404});
  assert.equal((await f.route('alice','POST',`/account/companies/${companyId}/priority`,{requestKey:'own'})).body.request.companyId,companyId);
});

test('posting search: a requested company is no filter value and leaves the filter of a listed company with its name alone',async t=>{
  const f=await fixture(t);
  await f.request('alice');await f.request('alice',candidate('Listed Company',{domain:'other.example.org',websiteUrl:'https://other.example.org/',evidenceUrls:['https://other.example.org/']}));
  assert.doesNotMatch(JSON.stringify(f.intent.compilerCapabilities()),/quillmoss|other\.example/iu);
  assert.deepEqual(companyFilter(f,'Listed Company').value.configuration.filters.companyInclude,['listed']);
  assert(companyFilter(f,'Quillmoss').diagnostics.some(item=>item.code==='unknown_value'));
  for(const {companyId} of f.progress.pending().items)f.recordMonitoring(companyId);
  assert.deepEqual(companyFilter(f,'Listed Company').value.configuration.filters.companyInclude,['listed'],'also once both are in the catalogue');
  assert.equal(companyFilter(f,'Quillmoss').ok,true);
});

const second=candidate('Quillmoss GmbH',{websiteUrl:'https://www.quillmoss.example.org',evidenceUrls:['https://quillmoss.example.org/imprint?ref=bob']});
const requestsOf=async(f,owner)=>(await f.get('/company-requests',owner)).body.items;

test('a second requester joins the request and cannot tell that there was a first',async t=>{
  const f=await fixture(t),first=await f.request('alice',candidate(),'Secret scope of the first'),shared=requestedCompanyId(f.db,first.companyId);
  f.progress.update({companyId:shared,expectedRevision:1,state:'in_progress',reason:'source_validation_pending'});
  f.advance(60_000);
  const own=await f.request('bob',second);
  assert.equal(requestedCompanyId(f.db,own.companyId),shared);
  assert.deepEqual(f.progress.pending().items.map(item=>[item.companyId,item.state]),[[shared,'in_progress']]);
  assert.equal(new Set([shared,first.companyId,own.companyId]).size,3);
  // The same shape and times as for a company nobody asked for before.
  const alone=await f.request('bob',candidate('Nobody Else',{domain:'alone.example.org',websiteUrl:'https://alone.example.org/',evidenceUrls:['https://alone.example.org/']}));
  assert.deepEqual({...own.setup,companyId:null},{...alone.setup,companyId:null});
  const seen=JSON.stringify([own,await requestsOf(f,'bob'),f.reading.follows('bob'),(await f.get(`/companies/${own.companyId}`,'bob')).body,
    ...await Promise.all(['requested','followed'].map(async view=>(await f.get(`/account/companies?view=${view}`,'bob')).body.items))]);
  assert.match(seen,/Quillmoss GmbH/u);
  for(const trace of ['alice','Secret scope','in_progress','"Quillmoss"','/about','2026-11-01T12:00:00',shared,first.companyId])assert.equal(seen.includes(trace),false,trace);
  for(const id of [shared,first.companyId])assert.equal((await f.get(`/companies/${id}`,'bob')).status,404);
});

for(const others of [false,true])test(`deleting a request and asking again looks the same ${others?'while another account has asked for the company':'for the only requester'}`,async t=>{
  const f=await fixture(t);if(others)await f.request('alice');
  const before=await f.request('bob',second),again=await f.request('bob',second,'Another scope');
  assert.equal(again.companyId,before.companyId,'one account has one ID for the company');
  for(const {id} of [before,again])await f.route('bob','DELETE',`/company-requests/${id}`);
  assert.equal((await f.get(`/companies/${before.companyId}`,'bob')).status,404);
  const after=await f.request('bob',second);
  assert.notEqual(after.companyId,before.companyId);
  assert.equal((await f.get(`/companies/${before.companyId}`,'bob')).status,404);
  assert.deepEqual(f.reading.follows('bob').items.map(item=>item.companyId),[after.companyId]);
  assert.equal(after.setup.state,'queued');assert.equal(after.setup.revision,1);
});

// One account's two requests, with Alice's wording in the shared entry or without it.
for(const [title,again,sameId] of [
  ['the same name at another address',candidate('Quillmoss GmbH',{websiteUrl:'https://quillmoss.example.org/en'}),true],
  ['another name at another address',candidate('Quillmoss',{websiteUrl:'https://quillmoss.example.org/en'}),false],
])for(const others of [false,true])test(`two requests for ${title} ${sameId?'share an ID':'have two IDs'} ${others?'also after another account asked':'for the only requester'}`,async t=>{
  const f=await fixture(t);if(others)await f.request('alice');
  const one=await f.request('bob',candidate('Quillmoss GmbH')),two=await f.request('bob',again,'Another scope');
  assert.equal(one.companyId===two.companyId,sameId);
  const own=sameId?[one.companyId]:[one.companyId,two.companyId];
  assert.deepEqual(new Set(f.reading.follows('bob').items.map(item=>item.companyId)),new Set(own));
  assert.equal((await f.get('/account/companies?view=requested','bob')).body.items.length,own.length);
  // The operator sees one row for each company: with Alice's request, all three lead to hers.
  const queue=f.progress.pending({limit:50}).items;
  assert.equal(queue.length,others||sameId?1:2);
  assert.equal(new Set(queue.map(item=>item.companyId)).size,queue.length);
  await f.route('bob','DELETE',`/company-requests/${two.id}`);
  assert.equal((await f.get(`/companies/${one.companyId}`,'bob')).status,200);
  assert.equal((await f.get(`/companies/${two.companyId}`,'bob')).status,sameId?200:404);
});

test('recording current monitoring puts the company into the catalogue for everyone, and an unavailable receipt does not',async t=>{
  const f=await fixture(t),{id,companyId}=await f.request('alice'),before=f.stored();
  assert.throws(()=>f.recordMonitoring(companyId,{current:false}),{code:'monitoring_not_current'});
  assert.equal(f.stored(),before);
  const shared=f.recordMonitoring(companyId);
  for(const suffix of ['','/positions','/report'])assert.equal((await f.get(`/companies/${shared}${suffix}`)).status,200);
  const [listed]=(await f.get('/companies?q=quillmoss')).body.items;
  assert.equal(listed.setup.state,'monitoring');assert.deepEqual(listed.evidence,[]);
  f.advance(60_000);f.recordMonitoring(companyId,{current:false});
  assert.equal((await f.get(`/companies/${shared}`)).status,200,'a later gap in monitoring does not withdraw it');
  await f.route('alice','DELETE',`/company-requests/${id}`);
  assert.equal((await f.get(`/companies/${shared}`)).status,200);
});

test('at publication the links, follows, requests and priority of every requester continue at the catalogue ID',async t=>{
  const f=await fixture(t),first=await f.request('alice');
  f.advance(DAY);const own=await f.request('bob',second),shared=f.recordMonitoring(first.companyId);
  for(const [owner,{companyId}] of [['alice',first],['bob',own]]) {
    const {status,body}=await f.get(`/companies/${companyId}`,owner);
    assert.equal(status,200);assert.equal(body.id,shared);assert.equal(body.movedFrom,companyId);
    assert.deepEqual(f.reading.follows(owner).items.map(item=>item.companyId),[shared]);
    assert.deepEqual((await requestsOf(f,owner)).map(item=>[item.companyId,item.candidate.companyId]),[[shared,shared]]);
    for(const view of ['requested','followed'])assert.deepEqual((await f.get(`/account/companies?view=${view}`,owner)).body.items.map(item=>item.id),[shared]);
  }
  assert.equal((await f.get(`/companies/${shared}`)).body.movedFrom,undefined);
  assert.equal((await f.route('bob','POST',`/account/companies/${own.companyId}/priority`,{requestKey:'after'})).body.request.id,own.id);
  const unfollowed=f.reading.route({method:'PATCH',path:`/follows/${own.companyId}`,url:new URL('https://preview.example/'),body:{followed:false,expectedRevision:1},accountId:'bob',viewer:{account:{id:'bob'}},interfaceLocale:'en'}).body;
  assert.deepEqual(unfollowed.items,[]);
});

test('a request made after monitoring was recorded shows no progress time from before it',async t=>{
  const f=await fixture(t),{companyId}=await f.request('alice');f.recordMonitoring(companyId);
  f.advance(30_000);
  const own=await f.request('bob',second);
  assert.equal(own.setup.updatedAt,own.createdAt);
});

test('the catalogue never takes evidence links from a request, and a withdrawn request leaves the wording of one that remains',async t=>{
  const f=await fixture(t),first=await f.request('alice',candidate('Quillmoss',{websiteUrl:'https://quillmoss.example.org/alice?from=alice'})),own=await f.request('bob',{...second,websiteUrl:'https://quillmoss.example.org/',name:'Quillmoss'});
  const [reviewed]=f.progress.pending().items;
  assert.equal(reviewed.websiteUrl,'https://quillmoss.example.org/alice?from=alice');
  await f.route('alice','DELETE',`/company-requests/${first.id}`);
  const [now]=f.progress.pending().items;
  assert.equal(now.companyId,reviewed.companyId);assert.equal(now.websiteUrl,'https://quillmoss.example.org/');
  assert.equal(now.revision,reviewed.revision+1,'monitoring approved for the earlier wording is refused');
  const {body}=await f.get(`/companies/${f.recordMonitoring(own.companyId)}`);
  assert.equal(body.websiteUrl,'https://quillmoss.example.org/');assert.doesNotMatch(JSON.stringify(body),/alice|\/about|imprint/u);
});

test('deleting a request or an account leaves nothing of it, and the company goes with its last request',async t=>{
  const f=await fixture(t),first=await f.request('alice'),own=await f.request('bob',{...second,name:'Moosfeder',websiteUrl:'https://quillmoss.example.org'});
  assert.equal(requestedCompanyId(f.db,own.companyId),requestedCompanyId(f.db,first.companyId));
  await f.route('alice','DELETE',`/company-requests/${first.id}`);
  assert.equal((await f.get(`/companies/${first.companyId}`,'alice')).status,404);
  assert.deepEqual(f.reading.follows('alice').items,[]);
  assert.equal((await f.get(`/companies/${own.companyId}`,'bob')).status,200);
  // Alice's account still exists; of her request nothing is left beside Bob's.
  for(const trace of [first.id,first.companyId,'Quillmoss"','/about'])assert.equal(f.stored().includes(trace),false,trace);
  const deletion=createDeletion({db:f.db,tasks:f.tasks,feed:f.feed,companies:f.companies,readingPreferences:f.reading});
  for(const [owner,request] of [['bob',own],['alice',await f.request('alice')]]) {
    f.db.exec('BEGIN IMMEDIATE');
    deletion.deleteRecord('account',owner,{journal:false});
    f.db.exec('COMMIT');
    for(const trace of [owner,request.id,request.companyId])assert.equal(f.stored().includes(trace),false,trace);
  }
  assert.doesNotMatch(f.stored(),/quillmoss|moosfeder/iu);
  for(const table of ['justup_requested_companies','justup_requested_company_handles','justup_company_setups'])assert.equal(f.db.prepare(`SELECT count(*) n FROM ${table}`).get().n,0,table);
});

test('input that could disguise what the operator reads in a terminal is refused',async t=>{
  const f=await fixture(t);
  for(const code of [0x1b,0x85,0x9b,0x061c,0x200e,0x200f,0x2028,0x202e,0x2066,0x2069])for(const body of [{input:`Quill${String.fromCodePoint(code)}moss`},{input:'Quillmoss',scope:`a${String.fromCodePoint(code)}b`}])
    await assert.rejects(async()=>f.route('alice','POST','/company-requests',{...body,requestKey:'control'}),{code:'invalid_input'},code.toString(16));
});

test('looking up a company the catalogue has shows it as listed, and one being added for someone else as new',async t=>{
  const f=await fixture(t);
  const listed=(await f.route('bob','POST','/company-requests',{input:'Listed Company',requestKey:'listed'})).body.request;
  assert.equal(listed.companyId,'listed');assert.equal(listed.candidate.coverage.state,'imported_snapshot');assert.equal(listed.candidate.setup.state,'blocked');assert.equal(listed.candidate.setup.updatedAt,null);
  const {companyId}=await f.request('alice');
  const fresh=await f.lookup('bob');
  assert.equal(fresh.companyId,null);assert.equal(fresh.candidate.setup,undefined);assert.equal(fresh.candidate.coverage.state,'requested');
  f.recordMonitoring(companyId);
  const known=await f.lookup('bob',candidate('Quillmoss'),'after publication');
  assert.equal(known.status,'candidate');assert.equal(known.companyId,requestedCompanyId(f.db,companyId));assert.equal(known.candidate.setup.state,'monitoring');
});

for(const others of [false,true])test(`asking again after publication leads to the catalogue company ${others?'published under the wording of another account':'also for its only requester'}`,async t=>{
  const f=await fixture(t);if(others)await f.request('alice');
  const own=await f.request('bob',candidate('Quillmoss GmbH')),shared=f.recordMonitoring(own.companyId);
  assert.equal((await f.get(`/companies/${shared}`)).body.name,others?'Quillmoss':'Quillmoss GmbH');
  const elsewhere=candidate('Quillmoss GmbH',{websiteUrl:'https://quillmoss.example.org/en'});
  const found=await f.lookup('bob',elsewhere,'Another page');
  assert.equal(found.companyId,shared);assert.equal(found.candidate.setup.state,'monitoring');
  assert.equal((await f.request('bob',elsewhere,'Another scope')).companyId,shared);
  assert.equal(f.db.prepare('SELECT count(*) n FROM justup_requested_companies').get().n,1);
  assert.deepEqual(f.reading.follows('bob').items.map(item=>item.companyId),[shared]);
});

for(const imported of ['before','after'])test(`a requested company whose source is imported ${imported} the approval is one company, at the source's ID`,async t=>{
  const f=await fixture(t),{companyId}=await f.request('alice'),entry=requestedCompanyId(f.db,companyId);
  const load=()=>{f.advance(1000);f.sweep([{id:'source-job',companyId:SOURCE,companyName:'Source Name'}]);};
  // A report is kept until the next sweep: here one from before the approval, or one without postings.
  const reported=async id=>{const {body}=await f.get(`/companies/${id}/report`);return [body.companyId,body.hiringRoles.sampleSize];};
  if(imported==='before'){load();assert.deepEqual(await reported(SOURCE),[SOURCE,1]);}
  assert.equal(f.recordMonitoring(companyId,{sourceCompanyId:SOURCE}),SOURCE);
  if(imported==='after') {
    assert.equal((await f.get(`/companies/${SOURCE}`)).body.name,'Quillmoss');
    assert.deepEqual(await reported(SOURCE),[SOURCE,0]);
    load();
  }
  const {items}=(await f.get('/companies')).body;
  assert.deepEqual(items.map(item=>[item.id,item.name,item.websiteUrl]),[['listed','Listed Company',null],[SOURCE,'Source Name','https://quillmoss.example.org/']]);
  assert.equal(items[1].setup.state,'monitoring');
  for(const id of [companyId,entry,SOURCE]) {
    assert.equal((await f.get(`/companies/${id}`)).body.id,SOURCE);
    assert.deepEqual((await f.get(`/companies/${id}/positions`)).body.items.map(item=>[item.id,item.company.id]),[['source-job',SOURCE]]);
    assert.deepEqual(await reported(id),[SOURCE,1]);
  }
  assert.deepEqual(f.reading.follows('alice').items.map(item=>item.companyId),[SOURCE]);
  for(const name of ['Quillmoss','Source Name'])assert.deepEqual(companyFilter(f,name).value.configuration.filters.companyInclude,[SOURCE]);
  assert.deepEqual(f.db.prepare('SELECT company_id FROM justup_company_setups').all().map(row=>row.company_id),[SOURCE]);
});

test('the operator corrects the name and website with the approval, and a repeat has no further effect',async t=>{
  const f=await fixture(t),{companyId}=await f.request('alice',candidate('quillmos',{websiteUrl:'https://quillmoss.example.org/de/start'}));
  assert.deepEqual(f.progress.pending().items.map(item=>[item.name,item.websiteUrl,item.evidenceUrls]),[['quillmos','https://quillmoss.example.org/de/start',['https://quillmoss.example.org/about']]]);
  const company={name:'Quillmoss',websiteUrl:'https://www.quillmoss.example.org/'},approval=f.approvalFor(companyId,{company});
  const first=f.apply(approval);
  assert.equal(first.changed,true);
  const {body}=await f.get(`/companies/${first.companyId}`),stored=f.stored();
  assert.equal(body.name,company.name);assert.equal(body.websiteUrl,company.websiteUrl);
  assert.deepEqual(f.apply(approval),{...first,changed:false});
  assert.throws(()=>f.apply({...approval,company:{...company,name:'Another name'}}),{code:'revision_conflict'});
  assert.equal(f.stored(),stored);
  assert.equal((await f.lookup('bob',candidate('Quillmoss'))).companyId,first.companyId,'the corrected wording is the one that later requests match');
});

test('an approval is refused without a review, for a requester\'s ID and for a source that is itself a request',async t=>{
  const f=await fixture(t),own=await f.request('alice'),other=await f.request('bob',candidate('Moosfeder',{domain:'moosfeder.example.org',websiteUrl:'https://moosfeder.example.org/',evidenceUrls:['https://moosfeder.example.org/']}));
  const approval=f.approvalFor(own.companyId),before=f.stored(),otherId=requestedCompanyId(f.db,other.companyId);
  const refused=(value,code)=>{assert.throws(()=>f.apply(value),{code},code);assert.equal(f.stored(),before);};
  refused({...approval,company:null},'review_required');
  refused({...approval,companyId:own.companyId},'not_found');
  for(const sourceCompanyId of [own.companyId,otherId,other.companyId])refused(f.approvalFor(own.companyId,{sourceCompanyId}),'revision_conflict');
  refused({...approval,companyId:randomUUID()},'revision_conflict');
  refused({...approval,expectedRevision:approval.expectedRevision+1},'revision_conflict');
  for(const company of [{name:'Quillmoss'},{name:'Quill\u202emoss',websiteUrl:'https://quillmoss.example.org/'},{name:'Quillmoss',websiteUrl:'http://quillmoss.example.org/'},{name:'Quillmoss',websiteUrl:'https://127.0.0.1/'}])
    refused({...approval,company},'invalid_input');
  assert.equal(JSON.stringify(f.apply(approval)).includes(own.companyId),false);
});

test('two entries for one company lead to one catalogue company and share its setup',async t=>{
  const f=await fixture(t),one=await f.request('alice'),two=await f.request('bob',candidate('Moosfeder',{websiteUrl:'https://quillmoss.example.org/en'}));
  assert.notEqual(requestedCompanyId(f.db,one.companyId),requestedCompanyId(f.db,two.companyId));
  const id=f.recordMonitoring(one.companyId),{revision}=f.progress.snapshot(id);
  assert.equal((await f.get(`/companies/${two.companyId}`,'bob')).body.coverage.state,'being_added');
  assert.equal(f.recordMonitoring(two.companyId,{sourceCompanyId:id}),id);
  assert.equal(f.progress.snapshot(id).revision,revision+1);
  assert.deepEqual((await f.get('/companies')).body.items.map(item=>item.id).filter(item=>item!=='listed'),[id]);
  for(const [owner,{companyId}] of [['alice',one],['bob',two]]) {
    assert.equal((await f.get(`/companies/${companyId}`)).body.id,id);
    assert.deepEqual(f.reading.follows(owner).items.map(item=>item.companyId),[id]);
  }
  assert.equal(f.db.prepare('SELECT count(*) n FROM justup_company_setups').get().n,1);
});

test('an approval is refused when the import has another website for the source, and says whether there was one to compare',async t=>{
  const f=await fixture(t),{companyId}=await f.request('alice'),postings=[{id:'source-job',companyId:SOURCE,companyName:'Source Name'},{id:'right-job',companyId:RIGHT,companyName:'Quillmoss AG'}];
  f.advance(1000);f.sweep(postings,[{companyId:SOURCE,officialDomain:'moosfeder.example.org'},{companyId:RIGHT,officialDomain:'www.quillmoss.example.org'}]);
  const before=f.stored();
  assert.throws(()=>f.recordMonitoring(companyId,{sourceCompanyId:SOURCE}),{code:'source_website_mismatch',status:409});
  assert.equal(f.stored(),before);
  assert.equal(f.apply(f.approvalFor(companyId,{sourceCompanyId:RIGHT})).websiteChecked,true);
  const unlisted=await f.request('bob',candidate('Farnweg',{domain:'farnweg.example.org',websiteUrl:'https://farnweg.example.org/',evidenceUrls:['https://farnweg.example.org/']}));
  assert.equal(f.apply(f.approvalFor(unlisted.companyId)).websiteChecked,false);
  assert.deepEqual(f.progress.published().items.map(item=>[item.name,item.sourceHost,item.publishedAt]).sort(),[['Farnweg',null,new Date(AT+1000).toISOString()],['Quillmoss','www.quillmoss.example.org',new Date(AT+1000).toISOString()]]);
});

test('a company published under the wrong source goes back to its requesters and can then be recorded for the right one',async t=>{
  const f=await fixture(t),first=await f.request('alice'),entry=requestedCompanyId(f.db,first.companyId);
  const wrong=f.approvalFor(first.companyId,{sourceCompanyId:SOURCE,requests:[{id:first.id,scope:null}]}),{revision}=f.apply(wrong);
  assert.equal((await requestsOf(f,'alice'))[0].setup.state,'monitoring');
  f.advance(1000);
  const later=await f.request('bob',second);
  assert.equal(later.companyId,SOURCE);
  assert.deepEqual(f.progress.published().items.map(item=>[item.companyId,item.catalogueId,item.revision]),[[entry,SOURCE,revision]]);
  const before=f.stored();
  for(const [args,code] of [[[entry,SOURCE,revision+1],'revision_conflict'],[[entry,RIGHT,revision],'revision_conflict'],[[first.companyId,SOURCE,revision],'not_found'],[[randomUUID(),SOURCE,revision],'not_found']])assert.throws(()=>f.makePrivate(...args),{code});
  assert.equal(f.stored(),before);
  const reportedAt=async()=>(await f.get(`/companies/${SOURCE}/report`)).body.asOf,asOf=await reportedAt();
  f.advance(1000);assert.equal(await reportedAt(),asOf,'the report is kept');

  assert.deepEqual(f.makePrivate(entry,SOURCE,revision),{companyId:entry,revision:revision+1,changed:true});
  assert.deepEqual(f.progress.published().items,[]);
  for(const id of [SOURCE,entry,first.companyId])for(const suffix of ['','/report'])assert.equal((await f.get(`/companies/${id}${suffix}`)).status,404);
  assert.doesNotMatch(JSON.stringify((await f.get('/companies')).body),/quillmoss/iu);
  const [alice]=await requestsOf(f,'alice'),[bob]=await requestsOf(f,'bob');
  assert.equal(alice.companyId,first.companyId);
  assert.equal(new Set([alice.companyId,bob.companyId,entry,SOURCE]).size,4);
  for(const [owner,item] of [['alice',alice],['bob',bob]]) {
    assert.equal(item.setup.state,'queued');assert.equal(item.monitoringStartedAt,undefined);
    assert.equal((await f.get(`/companies/${item.companyId}`,owner)).body.coverage.state,'being_added');
    assert.deepEqual(f.reading.follows(owner).items.map(follow=>follow.companyId),[item.companyId]);
  }
  assert.equal((await f.get(`/companies/${bob.companyId}`,'alice')).status,404);
  assert.deepEqual(f.progress.pending().items.map(item=>[item.companyId,item.name,item.revision]),[[entry,'Quillmoss',revision+1]]);

  assert.deepEqual(f.makePrivate(entry,SOURCE,revision),{companyId:entry,revision:revision+1,changed:false});
  assert.throws(()=>f.apply(wrong),{code:'revision_conflict'},'the earlier approval cannot publish it again');
  assert.equal(f.recordMonitoring(first.companyId,{sourceCompanyId:RIGHT}),RIGHT);
  for(const [owner,item] of [['alice',alice],['bob',bob]]) {
    assert.equal((await f.get(`/companies/${item.companyId}`)).body.id,RIGHT);
    assert.deepEqual(f.reading.follows(owner).items.map(follow=>follow.companyId),[RIGHT]);
  }
});

test('an imported company that was the wrong source stays as the import has it, with the requests made for it',async t=>{
  const f=await fixture(t),{companyId}=await f.request('alice'),entry=requestedCompanyId(f.db,companyId);
  f.advance(1000);f.sweep([{id:'source-job',companyId:SOURCE,companyName:'Source Name'}]);
  f.recordMonitoring(companyId,{sourceCompanyId:SOURCE});
  assert.equal((await f.route('bob','POST',`/account/companies/${SOURCE}/priority`,{requestKey:'source'})).body.request.companyId,SOURCE);
  const {revision}=f.makePrivate(entry,SOURCE);
  const {status,body}=await f.get(`/companies/${SOURCE}`);
  assert.equal(status,200);assert.equal(body.name,'Source Name');assert.equal(body.websiteUrl,null);
  assert.deepEqual((await requestsOf(f,'bob')).map(item=>item.companyId),[SOURCE]);
  assert.deepEqual(f.reading.follows('bob').items.map(item=>item.companyId),[SOURCE]);
  assert.deepEqual(f.reading.follows('alice').items.map(item=>item.companyId),[companyId]);
  assert.deepEqual(new Map(f.db.prepare('SELECT company_id,revision FROM justup_company_setups').all().map(row=>[row.company_id,row.revision])),new Map([[SOURCE,revision],[entry,revision]]));
});

test('a company published under the wrong source whose requests are gone is deleted',async t=>{
  const f=await fixture(t),{id,companyId}=await f.request('alice'),entry=requestedCompanyId(f.db,companyId);
  f.recordMonitoring(companyId,{sourceCompanyId:SOURCE});
  await f.route('alice','DELETE',`/company-requests/${id}`);
  assert.deepEqual(f.makePrivate(entry,SOURCE),{companyId:entry,revision:null,changed:true});
  assert.throws(()=>f.makePrivate(entry,SOURCE,1),{code:'not_found'});
  assert.deepEqual(f.reading.follows('alice').items,[]);
  for(const table of ['justup_requested_companies','justup_requested_company_handles','justup_company_setups'])assert.equal(f.db.prepare(`SELECT count(*) n FROM ${table}`).get().n,0,table);
});

for(const lowFirst of [true,false])test(`the first publication gives the public wording when its entry has the ${lowFirst?'lower':'higher'} ID`,async t=>{
  const f=await fixture(t),requests=[await f.request('alice'),await f.request('bob',candidate('Moosfeder',{websiteUrl:'https://quillmoss.example.org/en'}))];
  const names=new Map(f.progress.pending().items.map(item=>[item.companyId,item.name]));
  const [one,two]=requests.map(({companyId})=>requestedCompanyId(f.db,companyId)).sort((a,b)=>(a<b)===lowFirst?-1:1);
  f.recordMonitoring(one,{sourceCompanyId:SOURCE});f.advance(1000);f.recordMonitoring(two,{sourceCompanyId:SOURCE});
  assert.equal((await f.get(`/companies/${SOURCE}`)).body.name,names.get(one));
  assert.deepEqual((await f.get('/companies')).body.items.filter(item=>item.id===SOURCE).map(item=>item.name),[names.get(one)]);
  assert.deepEqual(f.progress.published({catalogueId:SOURCE}).items.map(item=>item.companyId),[two,one]);
  f.makePrivate(one,SOURCE);
  assert.deepEqual(f.progress.published({catalogueId:SOURCE}).items.map(item=>item.companyId),[two]);
  assert.equal((await f.get(`/companies/${SOURCE}`)).body.name,names.get(two));
});

test('a removed company leaves the catalogue for good, and its requester reads the ordinary answer for one that cannot be added',async t=>{
  const f=await fixture(t),ordinary=candidate('Fernwick',{domain:'fernwick.example.org',websiteUrl:'https://fernwick.example.org/',evidenceUrls:['https://fernwick.example.org/about']});
  const own=await f.request('alice'),other=await f.request('alice',ordinary);
  // The control: an operator found no usable source for the other company.
  f.db.exec('BEGIN IMMEDIATE');f.progress.update({companyId:other.companyId,expectedRevision:1,state:'blocked',reason:'source_evidence_unavailable'});f.db.exec('COMMIT');
  const approval=f.approvalFor(own.companyId,{sourceCompanyId:SOURCE});f.apply(approval);
  assert.equal((await f.get(`/companies/${SOURCE}`)).status,200);
  // In the catalogue, and no posting of it has arrived yet.
  const {company}=find({db:f.db,wanted:SOURCE});assert.deepEqual([company.companyId,company.company,company.postings],[SOURCE,'Quillmoss',0]);
  assert.deepEqual(find({db:f.db,wanted:'quillmoss'}).companies.map(found=>[found.companyId,found.website]),[[SOURCE,'https://quillmoss.example.org/']]);
  const journal={record(){}},take=()=>remove({db:f.db,journal,kind:'company',id:SOURCE,postings:0,now:()=>AT});
  assert.equal(take().removal,'done');assert.equal(take().removal,'already_removed');
  assert.equal(find({db:f.db,wanted:SOURCE}).company,undefined);
  f.advance(60_000);f.sweep([{id:'source-job',companyId:SOURCE,companyName:'Quillmoss'}]);
  for(const viewer of [null,'alice','bob']) {
    assert.equal((await f.get(`/companies/${SOURCE}`,viewer)).status,404);
    assert.doesNotMatch(JSON.stringify((await f.get('/companies',viewer)).body),/quillmoss/iu);
  }
  const requests=(await f.route('alice','GET','/company-requests')).body.items,setup=id=>{const {state,reason,nextAction}=requests.find(item=>item.id===id).setup;return {state,reason,nextAction};};
  assert.deepEqual(setup(own.id),setup(other.id));assert.doesNotMatch(JSON.stringify(requests),/remov/iu);
  // Not under its old ID again, whoever asks: only the operator is told why.
  const bobs=await f.request('bob');
  for(const handle of [own.companyId,bobs.companyId])assert.throws(()=>f.apply(f.approvalFor(handle,{sourceCompanyId:SOURCE})),{code:'company_removed'});
  assert.equal((await f.get(`/companies/${SOURCE}`,'bob')).status,404);
});
