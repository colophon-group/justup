// SQLite integration contracts for account follows, language preferences and
// pre-inference search options. No native model, provider or external requests.
import { createFakeModelClient } from './model-fake.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync,readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openStore,DAY_MS } from './store.mjs';
import { deletionJournalPath } from './deletion-journal.mjs';
import { createFeed } from './feed.mjs';
import { createTasks } from './tasks.mjs';
import { createIntentService,intentModelInput,primaryFilter } from './intent.mjs';
import { createMatchingService } from './matching.mjs';
import { fakeDescriptions } from './jev-fake.mjs';
import { CLASSIFIER_VERSION } from './jev.mjs';
import { createCompanyService } from './companies.mjs';
import { publishRequest } from './company-test-fixtures.mjs';
import { requestedCompanyId } from './requested-companies.mjs';
import { createApplication,prepareRestoredDatabase } from './main.mjs';
import { createReadingPreferencesService,resolveInterfaceLocale,applySearchOptions } from './reading-preferences.mjs';
import { MAX_POSTING_LANGUAGES } from './language-tags.mjs';
import { createVisitorIdentity,createVisitorService } from './visitor.mjs';
const DESCRIPTIONS = fakeDescriptions('The role provides a documented four day working week with full compensation. '.repeat(5));

const AT=Date.parse('2026-11-01T12:00:00Z'),iso=n=>new Date(n).toISOString();
const FIELDS=['companyInclude','companyExclude','titleAny','locations','workplaces','employmentTypes','postingLanguages','seniority'];
function modelOutput({filters={},ai=false}={}) {
  const bindings=Object.entries(filters).map(([field,values])=>({field,values}));
  return {title:'Chosen work',configuration:{schemaVersion:1,filters:{...Object.fromEntries(FIELDS.map(k=>[k,null])),...filters},residualAi:ai?{condition:'A documented four day week.',requirementIds:['ai']}:null},requirements:[...(bindings.length?[{id:'primary',text:Object.values(filters).flat().join(' '),handling:'primary',reason:'Applied.',bindings,companyReference:null}]:[]),...(ai?[{id:'ai',text:'Four day week',handling:'ai',reason:'Needs evidence.',bindings:[],companyReference:null}]:[]),...(!bindings.length&&!ai?[{id:'any',text:'Any work',handling:'preference',reason:'No required restriction.',bindings:[],companyReference:null}]:[])]};
}
function snapshot(rows) {
  return {schemaVersion:1,snapshotAt:iso(AT),verifiedAt:iso(AT),observations:[],jobs:rows.map(([id,companyId,locales],i)=>{
    return {id,companyId,companyName:companyId==='alpha'?'Alpha':'Beta',companySlug:companyId,title:'Engineer',sourceUrl:`https://example.org/jobs/${id}`,active:true,reserved:false,hasContent:true,firstObserved:iso(AT-3*DAY_MS-i*60_000),lastObserved:iso(AT),locales,locations:[],employmentTypes:[],seniority:null,salary:null,evidence:{source:'jobseek_public',metadataFetchedAt:iso(AT)}};
  })};
}
function fixture(t,{rows=[['a-en','alpha',['en']],['a-fr','alpha',['fr']],['a-unknown','alpha',[]],['b-en','beta',['en']]],model,provider,path=':memory:'}={}) {
  const store=openStore(path);t.after(()=>store.close());store.importSnapshot(snapshot(rows));
  const db=store.db,feed=createFeed({db,now:()=>AT}),tasks=createTasks({db,now:()=>AT}),owners=new Set(['alice','bob']);
  const ownerAuthority=id=>owners.has(id)?{account:{id},access:{fullAccess:true,kind:'account'}}:null;
  const reading=createReadingPreferencesService({db,feed,ownerAuthority,now:()=>AT});
  const matching=createMatchingService({db,feed,tasks,ownerAuthority,readingPreferences:reading,now:()=>AT,descriptions:DESCRIPTIONS,provider:provider??{classifierVersion:CLASSIFIER_VERSION,available:()=>true,classify:async({jobs})=>({decisions:jobs.map(j=>({id:j.id,decision:'accepted'}))})}});
  let interpretations=0;
  const intent=createIntentService({db,feed,tasks,ownerAuthority,readingPreferences:reading,matching,now:()=>AT,client:createFakeModelClient({db,answers:{search_intent:input=>{interpretations++;return model?model(input):modelOutput();}}}),recordDeletion:()=>{}});
  const companies=createCompanyService({db,feed,tasks,readingPreferences:reading,now:()=>AT,model:{resolveCompany:async()=>({data:{status:'candidate',candidate:{name:'New Company',domain:'newcompany.com',websiteUrl:'https://newcompany.com/',evidenceUrls:['https://newcompany.com/about']},clarification:null},evidenceVerified:true})}});
  const ctx=(method,path,body,owner='alice')=>({method,path:path.split('?')[0],url:new URL(`https://preview.example/api/v1${path}`),body,accountId:owner,viewer:ownerAuthority(owner)});
  const route=(method,path,body,owner)=>intent.route(ctx(method,path,body,owner));
  const follow=(companyId,followed,expectedRevision,owner)=>reading.route(ctx('PATCH',`/follows/${companyId}`,{followed,expectedRevision},owner)).body;
  async function run(kind='search_intent') {const task=tasks.claim({workerId:'test-runner',kinds:[kind]});assert(task);const result=await (kind==='search_intent'?intent:kind==='ai_match'?matching:companies).runTask(task);if(!result.committed)tasks.complete(task.id,task.leaseToken,result);return {task,result};}
  async function create(options) {const response=await route('POST','/searches',{query:'Engineer work',requestKey:`create-${interpretations}-${db.prepare('SELECT count(*) n FROM justup_searches').get().n}`,...(options?{options}:{})});await run();return (await route('GET','/searches')).body.items.find(s=>s.id===response.body.search.id);}
  return {store,db,feed,tasks,reading,matching,intent,companies,ctx,route,follow,run,create,owners,interpretations:()=>interpretations};
}

test('follows use canonical IDs, isolate owners and preserve explicit unfollow under retries and stale CAS',t=>{
  const f=fixture(t);
  assert.throws(()=>f.follow('missing',true,0),{status:404});
  assert.throws(()=>f.reading.route({...f.ctx('GET','/follows'),accountId:'bob'}),{status:401});
  assert.equal(f.follow('alpha',true,0).revision,1);
  assert.equal(f.follow('alpha',true,0).revision,1); // exact retry has one effect.
  assert.deepEqual(f.reading.follows('bob').items,[]);
  assert.equal(f.follow('alpha',false,1).revision,2);
  assert.throws(()=>f.follow('alpha',true,1),{status:409});
  assert.deepEqual(f.reading.followAcceptedCompany('alice','alpha').items,[]);
  f.owners.delete('alice');assert.throws(()=>f.follow('beta',true,2),{status:401});
  assert.deepEqual(f.reading.follows('alice').items,[]);
});

test('ordered browser matching and explicit interface overrides are independent of posting languages',t=>{
  const f=fixture(t);
  assert.equal(resolveInterfaceLocale(['xx','de-CH','fr-CH']),'de');
  assert.equal(resolveInterfaceLocale(['ja-JP','zh-Hans']),'en');
  const initial=f.reading.route(f.ctx('GET','/preferences?languages=ja-JP,fr-CH,de')).body;
  assert.equal(initial.interfaceLocale,null);assert.equal(initial.resolvedInterfaceLocale,'fr');
  assert.deepEqual(initial.supportedInterfaceLocales,['en','de','fr','it','es']);
  const updated=f.reading.route(f.ctx('PATCH','/preferences',{expectedRevision:0,interfaceLocale:'it'})).body;
  assert.equal(updated.revision,1);assert.equal(updated.resolvedInterfaceLocale,'it');
  assert.equal(f.reading.route(f.ctx('PATCH','/preferences',{expectedRevision:0,interfaceLocale:'it'})).body.revision,1);
  assert.throws(()=>f.reading.route(f.ctx('PATCH','/preferences',{expectedRevision:0,interfaceLocale:'de'})),{status:409});
  assert.throws(()=>f.reading.route(f.ctx('PATCH','/preferences',{expectedRevision:1,interfaceLocale:'ja'})),{status:400});
  assert.equal(f.reading.preferences('bob').interfaceLocale,null);
  assert.equal(f.reading.route(f.ctx('PATCH','/preferences',{expectedRevision:1,interfaceLocale:null})).body.resolvedInterfaceLocale,'en');
});

test('language OR sets and followed-only intersect text filters before residual AI, excluding unknown evidence',async t=>{
  let input,classified=[];
  const f=fixture(t,{model:data=>{input=data;return modelOutput({ai:true});},provider:{classifierVersion:CLASSIFIER_VERSION,available:()=>true,classify:async({jobs})=>{classified.push(...jobs.map(j=>j.id));return {decisions:jobs.map(j=>({id:j.id,decision:'accepted'}))};}}});
  f.follow('alpha',true,0);
  const search=await f.create({followedOnly:true,postingLanguages:['fr','en']});
  assert.equal(input.explicitSearchOptions.followedOnly,true);assert.deepEqual(input.explicitSearchOptions.postingLanguages,['en','fr']);
  const first=(await f.route('GET',`/searches/${search.id}/results?revision=1`)).body;
  await f.run('ai_match');
  const page=(await f.route('GET',`/searches/${search.id}/results?revision=1&limit=1`)).body;assert.deepEqual(first.items,[]);
  assert.deepEqual(classified,['a-en','a-fr']);assert.deepEqual(page.items.map(j=>j.id),['a-en']);
  const calls=f.interpretations();
  const options=await f.route('PATCH',`/searches/${search.id}/options`,{expectedRevision:1,followedOnly:false,postingLanguages:[]});
  assert.equal(options.body.search.revision,2);assert.equal(f.interpretations(),calls);assert.equal(f.db.prepare('SELECT count(*) n FROM justup_match_work').get().n,0);
  for(const revision of [1,2])await assert.rejects(()=>f.route('GET',`/searches/${search.id}/results?revision=${revision}&cursor=${page.continuation.cursor}`),{status:409});
  // The verdicts stay, so the wider search checks only the postings it adds.
  await f.route('GET',`/searches/${search.id}/results?revision=2`);await f.run('ai_match');assert.deepEqual(classified,['a-en','a-fr','a-unknown','b-en']);
});

test('a catalogue above 1,000 jobs keeps every option, and residual AI checks every primary match',async t=>{
  // The oldest job is the only German one: a bounded newest-first read would lose it.
  const rows=Array.from({length:1203},(_,i)=>[`job-${String(i).padStart(4,'0')}`,i%2?'beta':'alpha',[i===1202?'de':'en']]);
  // The oldest job is the only accepted one, so it is found only if the checks go past the first 1,000.
  let classified=0;
  const f=fixture(t,{rows,model:()=>modelOutput({ai:true}),provider:{classifierVersion:CLASSIFIER_VERSION,available:()=>true,classify:async({jobs})=>{classified+=jobs.length;return {decisions:jobs.map(j=>({id:j.id,decision:j.id==='job-1202'?'accepted':'rejected'}))};}}});
  assert.deepEqual((await f.route('GET','/search-options')).body.postingLanguages.map(l=>l.id),['de','en']);
  const search=await f.create({followedOnly:false,postingLanguages:['de']});
  assert.deepEqual(search.options.postingLanguages,['de']);
  const updated=(await f.route('PATCH',`/searches/${search.id}/options`,{expectedRevision:1,followedOnly:false,postingLanguages:['de','en']})).body.search;
  assert.equal(updated.revision,2);
  let page=(await f.route('GET',`/searches/${search.id}/results?revision=2&limit=50`)).body;
  const items=[...page.items];
  for(let guard=0;page.continuation.state!=='exhausted'&&guard<400;guard++){
    const task=f.tasks.claim({workerId:'test-runner',kinds:['ai_match']});
    if(task){const result=await f.matching.runTask(task);if(!result.committed)f.tasks.complete(task.id,task.leaseToken,result);}
    page=(await f.route('GET',`/searches/${search.id}/results?revision=2&limit=50${page.continuation.cursor?`&cursor=${page.continuation.cursor}`:''}`)).body;
    items.push(...page.items);
  }
  assert.equal(page.continuation.state,'exhausted');
  assert.equal(classified,1203,'every primary match is checked once');
  assert.deepEqual(items.map(j=>j.id),['job-1202']);
  assert.equal(page.ai.status,'complete');
});

test('conflicting selected and query languages produce honest zero without dropping requirements or inferring',async t=>{
  const f=fixture(t,{model:()=>modelOutput({filters:{postingLanguages:['en']},ai:true})});
  const search=await f.create({followedOnly:false,postingLanguages:['fr']});
  assert.deepEqual(search.configuration.filters.postingLanguages,['en']);assert.deepEqual(search.options.postingLanguages,['fr']);
  const page=(await f.route('GET',`/searches/${search.id}/results?revision=1`)).body;
  assert.deepEqual(page.items,[]);assert.equal(page.continuation.state,'exhausted');assert.equal(f.tasks.claim({workerId:'test',kinds:['ai_match']}),null);
  assert.equal(f.interpretations(),1);
});

test('the compiler catalogue canonicalises a stored row that still holds an older tag',async t=>{
  let seen;
  const f=fixture(t,{model:input=>{seen=input.capabilities.values.postingLanguages;return modelOutput();}});
  // A row written before tags were canonical keeps them until the next sweep rewrites it.
  f.db.prepare("UPDATE justup_jobs SET data_json=json_set(data_json,'$.locales',json('[\"iw\"]')) WHERE id='a-fr'").run();
  const options=(await f.route('GET','/search-options')).body.postingLanguages.map(item=>item.id);
  assert.ok(options.includes('he'));assert.ok(!options.includes('iw'));
  await f.create();
  assert.ok(seen.includes('he'));assert.ok(!seen.includes('iw'));
});

test('a selected language matches its regional and script variants, and offers stay separate per tag',async t=>{
  const rows=[['a-de','alpha',['de']],['a-de-CH','alpha',['de-CH']],['a-de-AT','alpha',['de-AT']],['a-zh-TW','alpha',['zh-Hant-TW']],['a-sr','alpha',['sr']],['a-sr-RS','alpha',['sr-Latn-RS']]];
  const f=fixture(t,{rows});
  const offered=(await f.route('GET','/search-options')).body.postingLanguages.map(item=>item.id).sort();
  assert.deepEqual(offered,['de','de-AT','de-CH','sr','sr-Latn-RS','zh-Hant-TW']);
  const search=await f.create({followedOnly:false,postingLanguages:['de']});
  const ids=async revision=>(await f.route('GET',`/searches/${search.id}/results?revision=${revision}`)).body.items.map(j=>j.id).sort();
  assert.deepEqual(await ids(1),['a-de','a-de-AT','a-de-CH']);
  let revision=1;
  for(const [selection,expected] of [[['de-CH'],['a-de-CH']],[['zh'],['a-zh-TW']],[['sr-Latn'],['a-sr-RS']],[['sr'],['a-sr','a-sr-RS']]]){
    await f.route('PATCH',`/searches/${search.id}/options`,{expectedRevision:revision++,followedOnly:false,postingLanguages:selection});
    assert.deepEqual(await ids(revision),expected,selection.join());
  }
});

test('query and selected language ranges intersect by what they match, in either order',async t=>{
  const jobs=[['de',['de']],['de-CH',['de-CH']],['de-AT',['de-AT']],['fr',['fr']]].map(([id,locales])=>({id,companyId:'alpha',locales}));
  const effective=(query,selected)=>applySearchOptions({filters:{postingLanguages:query}},{followedOnly:false,postingLanguages:selected},[]);
  const ids=(query,selected)=>jobs.filter(primaryFilter(effective(query,selected))).map(j=>j.id);
  assert.deepEqual(effective(['de-CH'],['de']).filters.postingLanguages,['de-CH']);assert.deepEqual(ids(['de-CH'],['de']),['de-CH']);
  assert.deepEqual(effective(['de'],['de-CH']).filters.postingLanguages,['de-CH']);assert.deepEqual(ids(['de'],['de-CH']),['de-CH']);
  assert.deepEqual(ids(['de'],['de']),['de','de-CH','de-AT']);
  assert.deepEqual(ids(['de-CH'],['de-AT']),[]);assert.deepEqual(ids(['de'],['fr']),[]);
  assert.deepEqual(ids(undefined,['de']),['de','de-CH','de-AT']);assert.deepEqual(ids(['de'],[]),['de','de-CH','de-AT']);
  const query=await (async()=>{
    const f=fixture(t,{rows:[['a-de','alpha',['de']],['a-de-CH','alpha',['de-CH']],['a-fr','alpha',['fr']]],model:()=>modelOutput({filters:{postingLanguages:['de-CH']}})});
    const search=await f.create({followedOnly:false,postingLanguages:['de']});
    assert.deepEqual(search.configuration.filters.postingLanguages,['de-CH']);assert.deepEqual(search.options.postingLanguages,['de']);
    return (await f.route('GET',`/searches/${search.id}/results?revision=1`)).body.items.map(j=>j.id);
  })();
  assert.deepEqual(query,['a-de-CH']);
});

test('a catalogue language no posting uses yet is accepted and matches nothing until one does',async t=>{
  const f=fixture(t);
  const search=await f.create({followedOnly:false,postingLanguages:['gsw']});assert.deepEqual(search.options.postingLanguages,['gsw']);
  assert.deepEqual((await f.route('GET',`/searches/${search.id}/results?revision=1`)).body.items,[]);
  const both=(await f.route('PATCH',`/searches/${search.id}/options`,{expectedRevision:1,followedOnly:false,postingLanguages:['fr','gsw']})).body.search;
  assert.deepEqual(both.options.postingLanguages,['fr','gsw']);
  assert.deepEqual((await f.route('GET',`/searches/${search.id}/results?revision=2`)).body.items.map(j=>j.id),['a-fr']);
});

test('selections are stored canonical, refuse extensions, private use and reserved codes, and are capped',async t=>{
  const f=fixture(t,{rows:[['a-de','alpha',['de']],['a-de-CH','alpha',['de-CH']],['a-zh','alpha',['zh']]]});
  const search=await f.create({followedOnly:false,postingLanguages:['DE','de-ch','cmn','de']});
  assert.deepEqual(search.options.postingLanguages,['de','de-CH','zh']);
  assert.deepEqual((await f.route('GET',`/searches/${search.id}/results?revision=1`)).body.items.map(j=>j.id).sort(),['a-de','a-de-CH','a-zh']);
  for(const bad of ['en-x-foo','en-u-ca-gregory','en-t-de','x-foo','qaa','qtz'])
    await assert.rejects(()=>f.route('PATCH',`/searches/${search.id}/options`,{expectedRevision:1,followedOnly:false,postingLanguages:[bad]}),{status:400},bad);
  const many=Array.from({length:MAX_POSTING_LANGUAGES+1},(_,i)=>`x${String.fromCharCode(97+Math.floor(i/26))}${String.fromCharCode(97+i%26)}`);
  await assert.rejects(()=>f.route('PATCH',`/searches/${search.id}/options`,{expectedRevision:1,followedOnly:false,postingLanguages:many}),{status:400});
  const capped=(await f.route('PATCH',`/searches/${search.id}/options`,{expectedRevision:1,followedOnly:false,postingLanguages:many.slice(0,MAX_POSTING_LANGUAGES)})).body.search;
  assert.equal(capped.options.postingLanguages.length,MAX_POSTING_LANGUAGES);
});

test('a full selection of 64 languages persists, empty selection includes unknown, and options preserve drafts with revision fences',async t=>{
  const languages=['af','am','ar','az','be','bg','bn','bs','ca','cs','cy','da','de','el','en','es','et','eu','fa','fi','fr','ga','gl','gu','he','hi','hr','hu','hy','id','is','it','ja','ka','kk','km','kn','ko','lt','lv','mk','ml','mn','mr','ms','mt','nb','ne','nl','nn','pa','pl','pt','ro','ru','si','sk','sl','sq','sr','sv','sw','ta','te','th','tr','uk','ur','uz','vi','zh','zu'].slice(0,64);
  const f=fixture(t,{rows:languages.map((l,i)=>[`job-${i}`,'alpha',[l]]).concat([['unknown','alpha',[]]])});
  const search=await f.create({followedOnly:false,postingLanguages:languages});assert.equal(search.options.postingLanguages.length,languages.length);
  assert.equal((await f.route('GET',`/searches/${search.id}/results?revision=1&limit=50`)).body.items.length,50);
  const edit=await f.route('PATCH',`/searches/${search.id}`,{query:'Unsent replacement remains available',expectedRevision:1,requestKey:'edit'});
  const updated=(await f.route('PATCH',`/searches/${search.id}/options`,{expectedRevision:1,followedOnly:false,postingLanguages:[]})).body.search;
  assert.equal(updated.query,'Engineer work');assert.equal(updated.draft.query,'Unsent replacement remains available');assert.equal(updated.draft.status,'interrupted');assert.equal(f.tasks.get('alice',edit.body.task.id).status,'cancelled');
  await assert.rejects(()=>f.route('PATCH',`/searches/${search.id}/options`,{expectedRevision:1,followedOnly:false,postingLanguages:['en']}),{status:409});
  await assert.rejects(()=>f.route('PATCH',`/searches/${search.id}/options`,{expectedRevision:2,followedOnly:false,postingLanguages:['de_CH']}),{status:400});
  await assert.rejects(()=>f.route('PATCH',`/searches/${search.id}/options`,{expectedRevision:2,followedOnly:false,postingLanguages:[42]}),{status:400});
  const page=(await f.route('GET',`/searches/${search.id}/results?revision=2&limit=50`)).body;
  const last=(await f.route('GET',`/searches/${search.id}/results?revision=2&limit=50&cursor=${page.continuation.cursor}`)).body;
  assert(last.items.some(j=>j.id==='unknown'));
});

test('follow and option changes fence late interpretation, matching pages and classifier replies',async t=>{
  let finishInterpret,finishClassify,holdInterpret=false;
  const f=fixture(t,{model:()=>holdInterpret?new Promise(r=>{finishInterpret=r;}):modelOutput({ai:true}),provider:{classifierVersion:CLASSIFIER_VERSION,available:()=>true,classify:()=>new Promise(r=>{finishClassify=r;})}});
  f.follow('alpha',true,0);const search=await f.create({followedOnly:true,postingLanguages:['en']});
  await f.route('GET',`/searches/${search.id}/results?revision=1`);
  const running=f.run('ai_match');await new Promise(setImmediate);assert(finishClassify);
  const changed=f.follow('alpha',false,1);assert.deepEqual(changed.invalidatedSearchIds,[search.id]);
  finishClassify({decisions:[{id:'a-en',decision:'accepted'}]});await running;
  // The answer was paid for and stays with its condition; the changed search decides whether to show it.
  assert.equal(f.db.prepare('SELECT count(*) n FROM justup_match_verdicts').get().n,1);assert.equal(f.db.prepare('SELECT count(*) n FROM justup_match_work').get().n,0);
  assert.deepEqual((await f.route('GET',`/searches/${search.id}/results?revision=2`)).body.items,[]);
  holdInterpret=true;const edit=await f.route('PATCH',`/searches/${search.id}`,{query:'New text',expectedRevision:2,requestKey:'new-text'}),interpreting=f.run();await Promise.resolve();
  await f.route('PATCH',`/searches/${search.id}/options`,{expectedRevision:2,followedOnly:false,postingLanguages:['fr']});
  finishInterpret(modelOutput());await interpreting;
  assert.equal(f.tasks.get('alice',edit.body.task.id).status,'cancelled');
  const current=(await f.route('GET','/searches')).body.items[0];assert.equal(current.revision,3);assert.equal(current.query,'Engineer work');assert.equal(current.draft.query,'New text');
  let releasePage;f.matching.page=()=>new Promise(r=>{releasePage=r;});
  const paging=f.route('GET',`/searches/${search.id}/results?revision=3`);await Promise.resolve();
  await f.route('PATCH',`/searches/${search.id}/options`,{expectedRevision:3,followedOnly:false,postingLanguages:['en']});releasePage({items:[{id:'late'}],continuation:{position:null,state:'exhausted'}});
  await assert.rejects(()=>paging,{status:409});
});

test('exact-preview acceptance creates one canonical company and follows once while explicit unfollow survives retries and other requests',async t=>{
  const f=fixture(t);
  const created=await f.companies.route(f.ctx('POST','/company-requests',{input:'New Company',requestKey:'new-company'}));await f.run('company_resolution');
  const request=(await f.companies.route(f.ctx('GET','/company-requests'))).body.items[0],path=`/company-requests/${request.id}/accept`,body={candidateId:request.candidate.id,previewRevision:request.previewRevision};
  await assert.rejects(()=>f.companies.route({...f.ctx('POST',path,body,'bob'),idempotencyKey:'accept'}),{status:404});
  const accepted=(await f.companies.route({...f.ctx('POST',path,body),idempotencyKey:'accept'})).body.request,id=publishRequest(f.db,accepted.companyId);
  assert.notEqual(accepted.companyId,id);assert.equal(accepted.candidate.companyId,accepted.companyId);assert.equal(f.feed.company(id).coverage.state,'requested');assert.equal(f.reading.follows('alice').items[0].companyId,id);
  assert.equal(JSON.stringify(f.feed.company(id)).includes('alice'),false);assert(f.feed.companies({q:'New Company'}).items.some(c=>c.id===id));
  assert(f.intent.compilerCapabilities().values.companies.some(c=>c.id===id));
  f.follow(id,false,1);
  await f.companies.route({...f.ctx('POST',path,body),idempotencyKey:'accept'});assert.deepEqual(f.reading.follows('alice').items,[]);
  const second=await f.companies.route(f.ctx('POST','/company-requests',{input:'New Company',scope:'Another region',requestKey:'new-scope'}));
  const next=second.body.request;assert.equal(next.candidate.companyId,id);
  await f.companies.route({...f.ctx('POST',`/company-requests/${next.id}/accept`,{candidateId:next.candidate.id,previewRevision:next.previewRevision}),idempotencyKey:'accept-scope'});
  assert.deepEqual(f.reading.follows('alice').items,[]);assert.equal(f.db.prepare('SELECT count(*) n FROM justup_requested_companies').get().n,1);
  const imported=await f.companies.route(f.ctx('POST','/company-requests',{input:'Alpha',requestKey:'imported'}));
  await f.companies.route({...f.ctx('POST',`/company-requests/${imported.body.request.id}/accept`,{candidateId:imported.body.request.candidate.id,previewRevision:1}),idempotencyKey:'accept-alpha'});
  assert(f.reading.follows('alice').items.some(c=>c.companyId==='alpha'));
});

test('followed-only and live results take nothing from a company that is still being added',async t=>{
  // An imported company has the same name and official host, and a listing.
  const f=fixture(t,{rows:[['a-en','alpha',['en']]]}),rows=snapshot([['a-en','alpha',['en']],['new-role','source-uuid',['en']]]);
  Object.assign(rows.jobs[1],{companyName:'New Company',companySlug:'new-company'});rows.companyIdentities=[{companyId:'source-uuid',officialDomain:'newcompany.com'}];f.store.importSnapshot(rows);
  const {request}=(await f.companies.route(f.ctx('POST','/company-requests',{input:'New Company Ltd',requestKey:'private'}))).body;await f.run('company_resolution');
  const {candidate,previewRevision}=(await f.companies.route(f.ctx('GET','/company-requests'))).body.items[0];
  const {companyId}=(await f.companies.route({...f.ctx('POST',`/company-requests/${request.id}/accept`,{candidateId:candidate.id,previewRevision}),idempotencyKey:'private'})).body.request;
  assert.deepEqual(f.reading.follows('alice').items.map(item=>item.companyId),[companyId]);
  const search=await f.create({followedOnly:true,postingLanguages:[]}),revision=()=>f.db.prepare('SELECT revision FROM justup_searches WHERE id=?').get(search.id).revision;
  const both=async()=>[(await f.route('GET',`/searches/${search.id}/results?revision=${revision()}`)).body,
    (await f.intent.snapshot({ownerId:'alice',activeSearchId:search.id,activeRevision:revision(),viewer:f.ctx('GET','/searches').viewer})).searches[0]];
  const ids=answers=>answers.map(answer=>answer.items.map(item=>item.id));
  const before=await both();
  assert.deepEqual(ids(before),[[],[]]);assert.doesNotMatch(JSON.stringify(before),/New Company|newcompany/u);
  assert.equal(JSON.stringify(before).includes(requestedCompanyId(f.db,companyId)),false);
  f.follow('alpha',true,f.reading.follows('alice').revision);
  assert.deepEqual(ids(await both()),[['a-en'],['a-en']]);
});

test('real account deletion, rollback, reopen and restored-session invalidation include reading state without affecting another owner',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'justup-reading-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));const path=join(dir,'state.sqlite');let reading,intent;
  const config={dbPath:path,allowedOrigin:'https://preview.example',requiresInvitation:false};
  const factory=deps=>{const ownerAuthority=id=>{const access=deps.accessForAccount(id);return access?{account:{id},access}:null;};reading=createReadingPreferencesService({...deps,ownerAuthority});intent=createIntentService({...deps,ownerAuthority,readingPreferences:reading,client:createFakeModelClient({db:deps.db,answers:{search_intent:()=>modelOutput()}})});return [intent,reading];};
  let app=await createApplication({config,now:()=>AT,serviceFactories:[factory]});
  const alice=await app.auth.register({username:'alice',password:'A test password with enough length'}),bob=await app.auth.register({username:'bob',password:'Another test password with enough length'});
  const aliceId=app.auth.session(alice.token).account.id,bobId=app.auth.session(bob.token).account.id;app.store.importSnapshot(snapshot([['a','alpha',['en','fr']]]));
  const ctx=(id,method,path,body)=>({method,path,url:new URL(`https://preview.example${path}`),accountId:id,viewer:{account:{id}},body});
  reading.route(ctx(aliceId,'PATCH','/follows/alpha',{followed:true,expectedRevision:0}));reading.route(ctx(bobId,'PATCH','/follows/alpha',{followed:true,expectedRevision:0}));
  reading.route(ctx(aliceId,'PATCH','/preferences',{interfaceLocale:'es',expectedRevision:0}));reading.route(ctx(bobId,'PATCH','/preferences',{interfaceLocale:'fr',expectedRevision:0}));
  const search=await intent.route(ctx(aliceId,'POST','/searches',{query:'Engineer',requestKey:'search',options:{followedOnly:true,postingLanguages:['fr']}}));
  await app.close();app=await createApplication({config,now:()=>AT,serviceFactories:[factory]});
  assert.equal(reading.preferences(aliceId).interfaceLocale,'es');assert.equal(reading.follows(aliceId).items.length,1);assert.deepEqual(reading.options(aliceId,search.body.search.id),{followedOnly:true,postingLanguages:['fr']});
  assert.throws(()=>app.store.transaction(()=>{reading.deleteAccountData(aliceId);throw Error('rollback');}),/rollback/);assert.equal(reading.follows(aliceId).items.length,1);
  await app.auth.deleteAccount(alice.token,'A test password with enough length');
  for(const table of ['justup_company_follows','justup_follow_revisions','justup_preferences','justup_search_options'])assert.equal(app.store.db.prepare(`SELECT count(*) n FROM ${table} WHERE owner_id=?`).get(aliceId).n,0);
  assert.equal(reading.preferences(bobId).interfaceLocale,'fr');assert.equal(reading.follows(bobId).items.length,1);
  assert.throws(()=>reading.route(ctx(aliceId,'GET','/preferences')),{status:401});await app.close();
  await prepareRestoredDatabase({dbPath:path,journalPath:deletionJournalPath(path),now:()=>AT});app=await createApplication({config,now:()=>AT,serviceFactories:[factory]});t.after(()=>app.close());
  assert.equal(app.auth.session(bob.token),null);assert.equal(reading.preferences(bobId).interfaceLocale,'fr');assert.equal(app.store.db.prepare('SELECT count(*) n FROM justup_company_follows WHERE owner_id=?').get(aliceId).n,0);
});

test('official host metadata does not silently expand a requested-company follow or search to a source UUID',async t=>{
  const f=fixture(t),created=await f.companies.route(f.ctx('POST','/company-requests',{input:'New Company',requestKey:'request-before-import'}));await f.run('company_resolution');
  const candidate=(await f.companies.route(f.ctx('GET','/company-requests'))).body.items[0],acceptBody={candidateId:candidate.candidate.id,previewRevision:1},acceptPath=`/company-requests/${candidate.id}/accept`;
  const accepted=(await f.companies.route({...f.ctx('POST',acceptPath,acceptBody),idempotencyKey:'accept-before-import'})).body.request,publicId=publishRequest(f.db,accepted.companyId);
  const search=await f.create({followedOnly:true,postingLanguages:['en']});assert.deepEqual((await f.route('GET',`/searches/${search.id}/results?revision=1`)).body.items,[]);
  const imported=snapshot([['new-role','source-uuid',['en']]]);imported.jobs[0].companyName='New Company';imported.jobs[0].companySlug='new-company';imported.companyIdentities=[{companyId:'source-uuid',officialDomain:'newcompany.com'}];f.store.importSnapshot(imported);
  assert.equal(f.feed.company(publicId).id,publicId);assert.equal(f.feed.company('source-uuid').id,'source-uuid');assert.equal(f.feed.company(publicId).websiteUrl,'https://newcompany.com/');
  assert.equal(f.feed.companies({q:'New Company'}).items.length,2);
  assert.deepEqual((await f.route('GET',`/searches/${search.id}/results?revision=1`)).body.items,[]);
  const followed=f.follow('source-uuid',true,1);assert.equal(followed.items.length,2);
  const result=(await f.route('GET',`/searches/${search.id}/results?revision=2`)).body;assert.deepEqual(result.items.map(j=>[j.id,j.company.id]),[['new-role','source-uuid']]);
  assert.equal(f.db.prepare('SELECT company_id FROM justup_jobs WHERE id=?').get('new-role').company_id,'source-uuid');assert.equal(JSON.parse(f.db.prepare('SELECT data_json FROM justup_jobs WHERE id=?').get('new-role').data_json).companyId,'source-uuid');
  // Both are called New Company: the name stays with the imported one, so a filter on it is unambiguous.
  assert.deepEqual(f.intent.compilerCapabilities().values.companies.filter(c=>[publicId,'source-uuid'].includes(c.id)).map(c=>c.id),['source-uuid']);
  const unfollow=f.follow('source-uuid',false,2);assert.deepEqual(unfollow.items.map(item=>item.companyId),[publicId]);
  await f.companies.route({...f.ctx('POST',acceptPath,acceptBody),idempotencyKey:'accept-before-import'});assert.deepEqual(f.reading.follows('alice').items.map(item=>item.companyId),[publicId]);
  const wrong=structuredClone(imported);wrong.companyIdentities[0].officialDomain='different-company.com';assert.throws(()=>f.store.importSnapshot(wrong),{status:409});assert.equal(f.feed.company('source-uuid').id,'source-uuid');
  for(const officialDomain of ['greenhouse.io','localhost','newcompany.com/path','https://newcompany.com']){const invalid=structuredClone(imported);invalid.companyIdentities[0].officialDomain=officialDomain;assert.throws(()=>f.store.importSnapshot(invalid),{status:400});}
});

test('model context bounds examples without capping or mutating the applied language selection',()=>{
  const selected=Array.from({length:800},(_,i)=>`en-x-${String(i).padStart(5,'0')}`),options={followedOnly:false,postingLanguages:selected};
  const capabilities={values:{companies:[],locations:[],workplaces:[],employmentTypes:[],postingLanguages:[],seniority:[]},aiAvailable:false};
  const input=intentModelInput({query:'Source query unchanged',capabilities,explicitSearchOptions:options,presentationLocale:'fr'});
  assert.equal(selected.length,800);assert.equal(input.explicitSearchOptions.selectedLanguageCount,800);assert.equal(input.explicitSearchOptions.contextPartial,true);assert.equal(input.presentationLocale,'fr');assert.equal(input.query,'Source query unchanged');assert(Buffer.byteLength(JSON.stringify(input))<22000);
});

test('versioned multilingual qualification cases preserve source queries and intersect every explicit constraint',()=>{
  const corpus=JSON.parse(readFileSync(new URL('./evals/reading-preferences-v1.json',import.meta.url)));
  const capabilities={values:{companies:[],locations:[],workplaces:[],employmentTypes:[],postingLanguages:['de','en','fr','it'],seniority:[]},aiAvailable:false};
  const jobs=['de','en','fr','it'].map(id=>({id,companyId:'alpha',locales:[id]})).concat([{id:'unknown',companyId:'alpha',locales:[]}]);
  for(const c of corpus.cases) {
    const input=intentModelInput({query:c.query,capabilities,explicitSearchOptions:c.options,presentationLocale:c.presentationLocale});
    assert.equal(input.query,c.query,c.id);assert.equal(input.presentationLocale,c.presentationLocale,c.id);
    const effective=applySearchOptions({filters:{postingLanguages:c.queryPostingLanguages}},c.options,[]);
    assert.deepEqual(jobs.filter(primaryFilter(effective)).map(j=>j.id),c.expectedPostingIds,c.id);
  }
});

test('live snapshots share canonical filtering without cursors, scroll advancement or speculative refill and keep known matches above new unchecked work',async t=>{
  const f=fixture(t,{model:()=>modelOutput({ai:true})}),search=await f.create();
  const first=await f.intent.snapshot({ownerId:'alice',activeSearchId:search.id,activeRevision:f.db.prepare('SELECT revision FROM justup_searches WHERE id=?').get(search.id).revision,viewer:f.ctx('GET','/searches').viewer});
  assert.equal(first.searches[0].continuation.cursor,null);assert.equal(first.searches[0].reconciliation.complete,true);
  const taskCount=()=>f.db.prepare('SELECT count(*) n FROM justup_tasks').get().n;
  const pendingCount=taskCount();await f.intent.snapshot({ownerId:'alice',activeSearchId:search.id,activeRevision:f.db.prepare('SELECT revision FROM justup_searches WHERE id=?').get(search.id).revision,viewer:f.ctx('GET','/searches').viewer});assert.equal(taskCount(),pendingCount);
  await f.run('ai_match');const accepted=await f.intent.snapshot({ownerId:'alice',activeSearchId:search.id,activeRevision:f.db.prepare('SELECT revision FROM justup_searches WHERE id=?').get(search.id).revision,viewer:f.ctx('GET','/searches').viewer});
  assert.equal(accepted.searches[0].items.length,4);assert.equal(accepted.searches[0].reconciliation.complete,true);assert.equal(f.db.prepare('SELECT delivered_id FROM justup_match_work').get().delivered_id,null);
  assert.equal(f.db.prepare('SELECT count(*) n FROM justup_search_cursors').get().n,0);
  const next=snapshot([['a-en','alpha',['en']],['a-fr','alpha',['fr']],['a-unknown','alpha',[]],['b-en','beta',['en']]]),newJob=snapshot([['new','alpha',['en']]]).jobs[0];newJob.firstObserved=iso(AT-DAY_MS);next.jobs.push(newJob);f.store.importSnapshot(next);
  const updated=await f.intent.snapshot({ownerId:'alice',activeSearchId:search.id,activeRevision:f.db.prepare('SELECT revision FROM justup_searches WHERE id=?').get(search.id).revision,viewer:f.ctx('GET','/searches').viewer}),state=updated.searches[0];
  assert.notEqual(updated.generation,accepted.generation);assert.equal(updated.revisionKey,JSON.stringify([[search.id,1]]));assert.deepEqual(state.items,accepted.searches[0].items);assert.equal(state.ai.newerUnchecked,true);assert.equal(state.reconciliation.complete,true);assert.deepEqual(state.reconciliation.retainedItemIds,accepted.searches[0].items.map(j=>j.id));
  const existingTasks=taskCount();await f.intent.snapshot({ownerId:'alice',activeSearchId:search.id,activeRevision:f.db.prepare('SELECT revision FROM justup_searches WHERE id=?').get(search.id).revision,viewer:f.ctx('GET','/searches').viewer});assert.equal(taskCount(),existingTasks);assert.equal(f.db.prepare('SELECT delivered_id FROM justup_match_work').get().delivered_id,null);
  f.store.importSnapshot({...next,jobs:next.jobs.filter(j=>j.id!=='a-fr')});const closed=await f.intent.snapshot({ownerId:'alice',activeSearchId:search.id,activeRevision:f.db.prepare('SELECT revision FROM justup_searches WHERE id=?').get(search.id).revision,viewer:f.ctx('GET','/searches').viewer});assert.equal(closed.searches[0].reconciliation.retainedItemIds.includes('a-fr'),false);
});

test('an awaited live snapshot rejects revision, source membership and authority changes before returning public rows',async t=>{
  const f=fixture(t,{model:()=>modelOutput({ai:true})}),search=await f.create();
  let release;f.matching.page=()=>new Promise(resolve=>{release=()=>resolve({items:[],continuation:{position:null,state:'pending'},reconciliation:{complete:false,retainedItemIds:[]}});});
  const viewer=f.ctx('GET','/searches').viewer;
  let pending=f.intent.snapshot({ownerId:'alice',activeSearchId:search.id,activeRevision:f.db.prepare('SELECT revision FROM justup_searches WHERE id=?').get(search.id).revision,viewer});await Promise.resolve();
  await f.route('PATCH',`/searches/${search.id}/options`,{expectedRevision:1,followedOnly:false,postingLanguages:['en']});release();await assert.rejects(()=>pending,{status:409});
  pending=f.intent.snapshot({ownerId:'alice',activeSearchId:search.id,activeRevision:f.db.prepare('SELECT revision FROM justup_searches WHERE id=?').get(search.id).revision,viewer});await Promise.resolve();f.db.prepare("UPDATE justup_jobs SET active=0,listed=0 WHERE id='a-en'").run();release();await assert.rejects(()=>pending,{status:409});
  pending=f.intent.snapshot({ownerId:'alice',activeSearchId:search.id,activeRevision:f.db.prepare('SELECT revision FROM justup_searches WHERE id=?').get(search.id).revision,viewer});await Promise.resolve();f.owners.delete('alice');release();await assert.rejects(()=>pending,{status:409});
});

test('real HTTP exposes account preferences and visitor languages with CSRF, handoff and account isolation',async t=>{
  const origin='https://preview.example';let intent,reading,modelInput;
  const policyAssetProof={origin,sourceCommit:'a'.repeat(40),assetsSha256:'b'.repeat(64),locales:Object.fromEntries(['en','de','fr','it','es'].map(locale=>[locale,{version:'synthetic',privacySha256:'c'.repeat(64),usageSha256:'d'.repeat(64)}]))};
  const app=await createApplication({now:()=>AT,config:{dbPath:':memory:',sourceCommit:'a'.repeat(40),buildIdentity:'synthetic-build',allowedOrigin:origin,requiresInvitation:false,policiesReviewed:true,privacyUrl:origin+'/privacy.html',usageUrl:origin+'/usage.html',policyVersion:'synthetic',policyAssetProof,policyLocales:Object.fromEntries(['en','de','fr','it','es'].map(locale=>[locale,{privacyUrl:origin+'/privacy'+(locale==='en'?'':'.'+locale)+'.html',usageUrl:origin+'/usage'+(locale==='en'?'':'.'+locale)+'.html',version:'synthetic',reviewed:true}]))},serviceFactories:[deps=>{
    const identity=createVisitorIdentity(deps),ownership={ownerAuthority:identity.principal,visitorIdentity:identity};
    reading=createReadingPreferencesService({...deps,...ownership});
    intent=createIntentService({...deps,...ownership,readingPreferences:reading,client:createFakeModelClient({db:deps.db,answers:{search_intent:data=>{modelInput=data;return modelOutput();}}})});
    const visitor=createVisitorService({...deps,identity,intent});return [intent,visitor,reading];
  }]});
  app.store.importSnapshot(snapshot([['en','alpha',['en']],['fr','alpha',['fr']],['unknown','alpha',[]]]));
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));t.after(async()=>{app.server.closeAllConnections();await app.close();});
  const base=`http://127.0.0.1:${app.server.address().port}/api/v1`;
  function client(){const jar=new Map();let csrf;
    return {async call(path,method='GET',body,headers={}){
      const res=await fetch(base+path,{method,headers:{cookie:[...jar].map(([k,v])=>`${k}=${v}`).join('; '),...(method==='GET'?{}:{Origin:origin,'Content-Type':'application/json','X-CSRF-Token':csrf}),...headers},...(body?{body:JSON.stringify(body)}:{})});
      for(const cookie of res.headers.getSetCookie()){const pair=cookie.split(';')[0],at=pair.indexOf('=');jar.set(pair.slice(0,at),pair.slice(at+1));}
      const data=await res.json();if(data.csrfToken)csrf=data.csrfToken;return {status:res.status,body:data};
    }};
  }
  const a=client(),b=client(),session=await a.call('/session');await b.call('/session');
  assert.equal(session.body.capabilities.follows,true);assert.equal(session.body.capabilities.preferences,true);
  assert.equal((await a.call('/follows')).status,401);
  assert.deepEqual((await a.call('/visitor/search-options')).body.postingLanguages.map(l=>l.id),['en','fr']);
  const created=await a.call('/visitor/searches','POST',{query:'Original source query',requestKey:'visitor',presentationLocale:'de',options:{followedOnly:false,postingLanguages:['fr']}},{'Accept-Language':'de'});assert.equal(created.status,202);
  const task=app.tasks.claim({workerId:'fixture',kinds:['search_intent']});assert.equal((await intent.runTask(task)).committed,true);assert.equal(modelInput.presentationLocale,'de');assert.equal(modelInput.query,'Original source query');
  const id=created.body.search.id;
  assert.equal((await a.call(`/visitor/searches/${id}/options`,'PATCH',{expectedRevision:1,followedOnly:true,postingLanguages:['fr']})).status,401);
  const selected=await a.call(`/visitor/searches/${id}/options`,'PATCH',{expectedRevision:1,followedOnly:false,postingLanguages:['en']});assert.equal(selected.status,200);assert.equal(selected.body.search.revision,2);
  assert.deepEqual((await a.call(`/visitor/searches/${id}/results?revision=2`)).body.items.map(j=>j.id),['en']);
  assert.equal((await b.call('/visitor/searches','POST',{query:'Another visitor search',requestKey:'other-owner'})).status,202);
  assert.equal((await b.call(`/visitor/searches/${id}/options`,'PATCH',{expectedRevision:2,followedOnly:false,postingLanguages:[]})).status,404);
  await a.call('/visitor/viewed','POST',{jobId:'en'});
  const registered=await a.call('/auth/register','POST',{acceptance:{usageVersion:'synthetic',locale:'en',adultAndCapable:true},username:'http-alice',password:'A synthetic HTTP account password'});assert.equal(registered.status,201);
  const searches=await a.call('/searches');assert.deepEqual(searches.body.items[0].options,{followedOnly:false,postingLanguages:['en']});assert.equal((await a.call('/workspace')).body.viewed[0].jobId,'en');
  assert.equal((await a.call('/follows/alpha','PATCH',{expectedRevision:0,followed:true},{'X-CSRF-Token':'x'.repeat(43)})).status,403);
  assert.equal((await a.call('/follows/alpha','PATCH',{expectedRevision:0,followed:true})).status,200);
  const prefs=await a.call('/preferences?languages=ja-JP,es-MX,de-CH');assert.equal(prefs.body.resolvedInterfaceLocale,'es');
  assert.equal((await a.call('/preferences','PATCH',{expectedRevision:0,interfaceLocale:'it'})).status,200);
  const localizedSession=await a.call('/session','GET',undefined,{'Accept-Language':'fr-CH'});assert.equal(localizedSession.body.policies.locale,'it');assert.equal(localizedSession.body.policies.reviewedLocale,'it');
  assert.equal((await a.call(`/searches/${id}`,'PATCH',{query:'Query unchanged by locale',expectedRevision:2,requestKey:'invalid-locale',presentationLocale:'ja'})).status,400);
  await b.call('/auth/register','POST',{acceptance:{usageVersion:'synthetic',locale:'en',adultAndCapable:true},username:'http-bob',password:'Another synthetic HTTP password'});assert.deepEqual((await b.call('/follows')).body.items,[]);assert.equal((await b.call('/preferences')).body.interfaceLocale,null);
  assert.equal((await b.call(`/searches/${id}/options`,'PATCH',{expectedRevision:2,followedOnly:false,postingLanguages:[]})).status,404);
  assert.equal((await a.call('/follows')).body.accountId,registered.body.user.id);
});

test('French-only policy approval admits preference, follow and automatic acceptance writes without approving English',async t=>{
  const origin='https://preview.example';let companies,identity,modelCalls=0;
  const app=await createApplication({now:()=>AT,config:{dbPath:':memory:',sourceCommit:'a'.repeat(40),buildIdentity:'synthetic-build',allowedOrigin:origin,
    requiresInvitation:false,policiesReviewed:true,policyLocales:{fr:{privacyUrl:origin+'/privacy.fr.html',usageUrl:origin+'/usage.fr.html',version:'reviewed-fr',reviewed:true}},
    policyAssetProof:{origin,sourceCommit:'a'.repeat(40),assetsSha256:'b'.repeat(64),locales:{fr:{version:'reviewed-fr',privacySha256:'c'.repeat(64),usageSha256:'d'.repeat(64)}}}},
    serviceFactories:[deps=>{
      identity=createVisitorIdentity(deps);
      const reading=createReadingPreferencesService({...deps,ownerAuthority:identity.principal});
      companies=createCompanyService({...deps,ownerAuthority:identity.principal,readingPreferences:reading,model:{resolveCompany:async input=>{
        modelCalls++;assert.equal(input.presentationLocale,'fr');
        return {data:{status:'candidate',candidate:{name:'New Company',domain:'newcompany.com',websiteUrl:'https://newcompany.com/',evidenceUrls:['https://newcompany.com/about']},clarification:null},evidenceVerified:true};
      }}});
      return [reading,companies,{refreshAvailability:identity.refreshAvailability}];
    }]});
  app.store.importSnapshot(snapshot([['alpha-en','alpha',['en']]]));
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));t.after(async()=>{app.server.closeAllConnections();await app.close();});
  const base=`http://127.0.0.1:${app.server.address().port}/api/v1`,jar=new Map([['justup_interface_locale','fr']]);let csrf,language='fr';
  async function call(path,method='GET',body,headers={}){
    const res=await fetch(base+path,{method,headers:{cookie:[...jar].map(([k,v])=>`${k}=${v}`).join('; '),'Accept-Language':language,
      ...(method==='GET'?{}:{Origin:origin,'Content-Type':'application/json','X-CSRF-Token':csrf}),...headers},...(body?{body:JSON.stringify(body)}:{})});
    for(const cookie of res.headers.getSetCookie()){const pair=cookie.split(';')[0],at=pair.indexOf('=');jar.set(pair.slice(0,at),pair.slice(at+1));}
    const data=await res.json();if(data.csrfToken)csrf=data.csrfToken;return {status:res.status,body:data};
  }
  const session=await call('/session');assert.equal(session.body.policies.reviewedLocale,'fr');
  jar.set('justup_interface_locale','es');language='en';
  const registered=await call('/auth/register','POST',{acceptance:{usageVersion:'reviewed-fr',locale:'fr',adultAndCapable:true},username:'french-only',password:'A synthetic French account password'},{'X-Justup-Locale':'fr'});assert.equal(registered.status,201);
  assert.equal(registered.body.policies.locale,'fr');assert.equal(app.store.db.prepare('SELECT count(*) n FROM justup_preferences').get().n,0);language='fr';
  jar.set('justup_interface_locale','es');assert.equal((await call('/session')).body.policies.locale,'fr');
  const owner=registered.body.user.id;assert.equal(identity.principal(owner),null);assert(identity.principal(owner,{locale:'fr'}));
  const preferred=await call('/preferences','PATCH',{expectedRevision:0,interfaceLocale:'fr'});assert.equal(preferred.status,200,JSON.stringify(preferred.body));
  assert.equal(preferred.body.interfaceLocale,'fr');
  language='en';assert.equal((await call('/session')).body.policies.locale,'fr');language='fr';
  assert.equal((await call('/preferences','PATCH',{expectedRevision:1,interfaceLocale:null})).status,200);
  const followed=await call('/follows/alpha','PATCH',{expectedRevision:0,followed:true});assert.equal(followed.status,200,JSON.stringify(followed.body));
  const created=await call('/company-requests','POST',{input:'New Company',requestKey:'french-company'});assert.equal(created.status,202);
  const task=app.tasks.claim({workerId:'fixture',kinds:['company_resolution']});assert.equal(task.payload.presentationLocale,'fr');assert.match(task.payload.policyKey,/^[a-f0-9]{64}$/);
  assert.equal((await companies.runTask(task)).committed,true);assert.equal(modelCalls,1);
  const request=(await call('/company-requests')).body.items[0],acceptPath=`/company-requests/${request.id}/accept`,acceptBody={candidateId:request.candidate.id,previewRevision:request.previewRevision};
  language='en';const deniedSession=await call('/session');assert.equal(deniedSession.body.policies.reviewed,false);
  assert.equal((await call('/session','GET',undefined,{'X-Justup-Locale':'fr'})).body.policies.reviewed,true);
  for(const [path,method,body,headers] of [
    ['/preferences','PATCH',{expectedRevision:2,interfaceLocale:'en'}],
    ['/follows/alpha','PATCH',{expectedRevision:1,followed:false}],
    [acceptPath,'POST',acceptBody,{'Idempotency-Key':'french-accept'}],
  ]){const denied=await call(path,method,body,headers);assert.equal(denied.status,503);assert.equal(denied.body.error.code,'policy_unavailable');}
  assert.equal(app.store.db.prepare('SELECT interface_locale FROM justup_preferences WHERE owner_id=?').get(owner).interface_locale,null);
  assert.equal((await call('/follows')).body.revision,1);assert.equal(app.feed.companies().items.length,1);
  language='fr';
  const accepted=await call(acceptPath,'POST',acceptBody,{'Idempotency-Key':'french-accept'});assert.equal(accepted.status,200,JSON.stringify(accepted.body));
  const id=accepted.body.request.companyId;assert(id);assert.equal(app.feed.company(id,{ownerId:owner}).name,'New Company');
  assert.deepEqual(new Set((await call('/follows')).body.items.map(item=>item.companyId)),new Set(['alpha',id]));
  assert.equal((await call(acceptPath,'POST',acceptBody,{'Idempotency-Key':'french-accept'})).status,200);
  assert.equal((await call('/follows')).body.revision,2);assert.equal(identity.processingAvailable('en'),false);
});
