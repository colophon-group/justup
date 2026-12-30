// Provider-free compiler and SQLite state-transition contracts; no model auth.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createIntentService,compileIntent,intentCapabilities,primaryFilter,intentModelInput,INTENT_CACHE_TTL_MS } from './intent.mjs';
import { createFeed } from './feed.mjs';
import { sweepWindow } from './fixtures/window-store.mjs';
import { places } from './places.mjs';
import { openStore } from './store.mjs';
import { createSpendLedger } from './spend-ledger.mjs';
import { GEMINI_PROVIDER,createModelClient,readModelLimits } from './gemini.mjs';
import { createFakeModelClient,FAKE_MODEL,providerError } from './model-fake.mjs';
import { createRunner } from './runner.mjs';
import { createTasks } from './tasks.mjs';
import { ensureOwner } from './fixtures/owners.mjs';

const at=Date.parse('2026-10-31T16:00:00Z');
const FIELDS=['companyInclude','companyExclude','titleAny','locations','workplaces','employmentTypes','postingLanguages','seniority'];
function output(filters={},requirements,residualAi=null) {
  const bindings=Object.entries(filters).filter(([,v])=>v).map(([field,values])=>({field,values}));
  requirements??=[{id:'r1',text:Object.values(filters).flat().join(' ')||'Any job',handling:'primary',reason:'Applied evidence.'}];
  const accounted=requirements.map(r=>({companyReference:null,...r,bindings:r.bindings??(r.handling==='primary'?bindings:[])}));
  if(bindings.length&&!accounted.some(r=>r.handling==='primary'))accounted.unshift({id:'applied',text:Object.values(filters).flat().join(' '),handling:'primary',reason:'Applied evidence.',bindings,companyReference:null});
  return {title:'Backend',configuration:{schemaVersion:1,filters:{...Object.fromEntries(FIELDS.map(k=>[k,null])),...filters},residualAi},requirements:accounted};
}
function job(id,extra={}) { return {id,companyId:'acme',companyName:'Acme Labs',companySlug:'acme-labs',title:'Backend Engineer',firstObserved:`2026-10-2${id==='a'?'9':'8'}T10:00:00Z`,locations:[{id:'2657896',name:'Zurich',workplace:'onsite'}],locales:['en'],employmentTypes:['full_time'],seniority:{id:'senior',name:'Senior'},...extra}; }
// answers: the fake model's {search_intent(input)}; it runs behind the real adapter and ledger.
function fixture(answers={search_intent:async()=>output({titleAny:['backend']})},config={},limits=readModelLimits({}),openedAt=()=>0) {
  const store=openStore(),db=store.db,records=new Map();let seq=0,sweeps=0,clock=at,currentAccess={kind:'free'};
  const ledger=createSpendLedger({db,limits:{[GEMINI_PROVIDER]:limits},now:()=>clock,openedAt}),client=createFakeModelClient({ledger,answers,now:()=>clock});
  const tasks={
    enqueue(args){const prior=[...records.values()].find(r=>r.ownerId===args.ownerId&&r.kind===args.kind&&r.requestKey===args.requestKey);if(prior)return prior;const t={...args,id:`task-${++seq}`,status:'pending',output:null,createdAt:new Date(clock).toISOString(),updatedAt:new Date(clock).toISOString()};records.set(t.id,t);return t;},
    get(owner,id){const r=records.get(id);return r?.ownerId===owner?r:null;},
    complete(id,token,result){const r=records.get(id);if(!r||r.status!=='running'||r.leaseToken!==token||r.leaseUntil<=clock)return false;Object.assign(r,result);return true;},
    cancel(owner,id){const r=this.get(owner,id);if(r)r.status='cancelled';},delete(owner,id){if(this.get(owner,id))records.delete(id);},
    publicView(t,result=null){return {id:t.id,kind:t.kind,status:t.status,createdAt:t.createdAt,updatedAt:t.updatedAt,result:['succeeded','warning'].includes(t.status)?result:null,error:null};},
  };
  const jobs=[job('a'),job('b',{title:'Designer',companyId:'other',companyName:'Other',companySlug:'other'})];
  const feed=createFeed({db,now:()=>clock,cursorSecret:'x'.repeat(32)});
  // One successful sweep that returns exactly these postings, a second after the last one.
  const sweep=(listed=jobs)=>sweepWindow(store,listed.map(j=>({sourceUrl:`https://example.org/${j.id}`,active:true,reserved:false,hasContent:true,lastObserved:new Date(at-600_000).toISOString(),salary:null,...j,
    evidence:{source:'jobseek_public'}})),at-600_000+1000*sweeps++);
  sweep();
  let deletions=0;
  const service=createIntentService({db,feed,tasks,now:()=>clock,recordDeletion:()=>{deletions++;},client,ownerAuthority:id=>({account:{id},access:currentAccess}),...config});
  const ctx=(method,path,body,owner='owner')=>{if(typeof owner==='string'&&owner)ensureOwner(db,owner);return {method,path:path.split('?')[0],url:new URL(`https://preview.example/api/v1${path}`),body,accountId:owner,viewer:owner?{account:{id:owner},access:{kind:'free'}}:null};};
  const route=(method,path,body,owner)=>service.route(ctx(method,path,body,owner));
  async function run(id) { const t=records.get(id);Object.assign(t,{status:'running',leaseToken:`lease-${id}`,leaseUntil:clock+60000});const result=await service.runTask({...t});if(!result.committed)tasks.complete(id,t.leaseToken,result);return {result,task:t,projection:service.taskResult(t,{accountId:t.ownerId})}; }
  return {db,sweep,ledger,tasks,records,jobs,feed,service,ctx,route,run,get deletions(){return deletions;},setClock:v=>clock=v,setAccess:v=>currentAccess=v};
}

test('a reader deleted while a provider call waits to retry gets no new spend rows and no second request',async t=>{
  const store=openStore(),{db}=store,now=()=>at;t.after(()=>store.close());
  const tasks=createTasks({db,now}),ledger=createSpendLedger({db,now,limits:{[GEMINI_PROVIDER]:readModelLimits({})},openedAt:()=>null});
  let requests=0,paused,resume;const pausing=new Promise(resolve=>paused=resolve);
  const client=createModelClient({ledger,now,apiKey:'synthetic-gemini-key-value',fetch:async()=>{requests++;return Response.json({error:{code:429,status:'RESOURCE_EXHAUSTED',message:'Slow down.'}},{status:429});},
    sleep:()=>{paused();return new Promise(resolve=>resume=resolve);}});
  const feed=createFeed({db,now,cursorSecret:'x'.repeat(32)});
  sweepWindow(store,[{sourceUrl:'https://example.org/a',active:true,reserved:false,hasContent:true,lastObserved:new Date(at-600_000).toISOString(),salary:null,...job('a'),evidence:{source:'jobseek_public'}}],at-600_000);
  const service=createIntentService({db,feed,tasks,now,client,recordDeletion:()=>{},ownerAuthority:id=>({account:{id},access:{kind:'free'}})});
  ensureOwner(db,'owner');
  await service.route({method:'POST',path:'/searches',url:new URL('https://preview.example/api/v1/searches'),body:{query:'backend',requestKey:'one'},accountId:'owner',viewer:{account:{id:'owner'},access:{kind:'free'}}});
  const running=createRunner({tasks,handlers:{search_intent:(task,options)=>service.runTask(task,options)}}).runOnce();
  await pausing;const rows=()=>db.prepare("SELECT count(*) AS n FROM justup_model_spend WHERE owner_id='owner'").get().n;
  assert.equal(rows(),1);db.prepare('DELETE FROM justup_owners WHERE id=?').run('owner');resume();await running;
  assert.equal(rows(),0);assert.equal(requests,1);
});

test('compiler normalizes dataset aliases and rejects unavailable values with exact paths',()=>{
  const caps=intentCapabilities([job('a')]);
  const good=compileIntent(output({companyInclude:['ACME-LABS'],locations:['zurich, switzerland'],seniority:['Senior']}),caps);
  assert.equal(good.ok,true);assert.deepEqual(good.value.configuration.filters,{companyInclude:['acme'],locations:['2657896'],seniority:['senior']});
  const bad=compileIntent(output({workplaces:['cross-border']}),caps);
  assert.ok(bad.diagnostics.some(d=>d.path==='$.configuration.filters.workplaces[0]'&&d.code==='unknown_value'&&Array.isArray(d.alternatives)));
});
test('compiler knows the base language and macrolanguage of the tags postings carry',()=>{
  const caps=intentCapabilities([job('a',{locales:['de-CH','nb-NO']})]);
  assert.deepEqual(caps.values.postingLanguages,['de','de-CH','nb','nb-NO','no']);
  const compiled=(value,text)=>compileIntent(output({postingLanguages:[value]},[{id:'r1',text,handling:'primary',reason:'Posting language.'}]),caps);
  assert.deepEqual(compiled('de','jobs in German').value.configuration.filters.postingLanguages,['de']);
  assert.deepEqual(compiled('German','jobs in German').value.configuration.filters.postingLanguages,['de']);
  assert.deepEqual(compiled('Norwegian','jobs in Norwegian').value.configuration.filters.postingLanguages,['no']);
  assert.ok(compiled('fr','jobs in French').diagnostics.some(d=>d.code==='unknown_value'));
});
// Folding is the only caller of normalize here, and what a hostile text makes slow.
function countFolds(t,work){const spy=t.mock.method(String.prototype,'normalize');try{work();return spy.mock.callCount();}finally{spy.mock.restore();}}

test('the compiler folds each catalogue text once however many values an answer has',t=>{
  const label=i=>`City${i}, Region${i%5}, Country${i%3}`;
  const jobs=Array.from({length:60},(_,i)=>job(`j${i}`,{companyId:`c${i}`,sourceCompanyId:`c${i}`,companyName:`Company ${i}`,companySlug:`company-${i}`,locations:[{name:label(i),workplace:'remote'}]})),caps=intentCapabilities(jobs);
  const texts=new Set(caps.values.companies.flatMap(c=>[c.id,c.name,...c.aliases]).concat(caps.values.locations)).size;
  // One requirement per field keeps each text within the schema's 1,000 characters.
  const answer=filters=>output(filters,Object.entries(filters).map(([field,values])=>({id:field,text:values.join(' '),handling:'primary',reason:'Asked for.',bindings:[{field,values}]})));
  const known=n=>answer({companyInclude:Array.from({length:n},(_,i)=>`company ${i}`),locations:Array.from({length:n},(_,i)=>label(i).toLowerCase())});
  const unknown=n=>answer({locations:Array.from({length:n},(_,i)=>`nowhere${i} region${i}`)});
  for(const [make,missing] of [[known,0],[unknown,1]])for(const n of [1,32]){
    let result;const folds=countFolds(t,()=>{result=compileIntent(make(n),caps);});
    assert.equal((result.diagnostics??[]).filter(d=>d.code==='unknown_value').length,missing*n);assert.equal(result.ok,!missing,JSON.stringify(result.diagnostics));
    assert.ok(folds<=texts+20*n,`${folds} folds for ${n} values and ${texts} catalogue texts`);
  }
});
test('the title filter folds its terms once and each title once',t=>{
  const terms=Array.from({length:20},(_,i)=>`missing ${i}`);let predicate;
  assert.equal(countFolds(t,()=>{predicate=primaryFilter({filters:{titleAny:terms}});}),20);
  assert.equal(countFolds(t,()=>{for(let i=0;i<50;i++)assert.equal(predicate({title:`Engineer ${i}`}),false);}),50);
  assert.equal(primaryFilter({filters:{titleAny:['ＢＡＣＫ']}})({title:'Backend'}),true);
});
test('compiler rejects conflicts, unknown keys, blank terms and AI without availability',()=>{
  const caps=intentCapabilities([job('a')]);
  for(const raw of [output({companyInclude:['acme'],companyExclude:['acme']}),output({salary:['100000']}),output({titleAny:['  ']}),output({},[{id:'r1',text:'Visa',handling:'ai',reason:'No primary field.'}],{condition:'Visa sponsorship',requirementIds:['r1']})]) assert.equal(compileIntent(raw,caps).ok,false);
});
test('unrelated existing filter cannot masquerade as implementation of a hard requirement',()=>{
  const bad=output({titleAny:['backend']},[{id:'r1',text:'Visa sponsorship required',handling:'primary',reason:'Claimed supported.',bindings:[{field:'titleAny',values:['backend']}]}]);
  const result=compileIntent(bad,intentCapabilities([job('a')]));assert.equal(result.ok,false);assert.ok(result.diagnostics.some(d=>d.code==='unimplemented_primary_requirement'));
  const missing=output({titleAny:['backend']});missing.requirements[0].bindings=[];assert.equal(compileIntent(missing,intentCapabilities([job('a')])).ok,false);
});
test('large catalogue projection and bounded repair fit stdin while compiler sees all canonical values',()=>{
  const jobs=Array.from({length:1000},(_,i)=>job(String(i),{companyId:`company-${i}`,companyName:`Company ${i}`,companySlug:`company-${i}`,locations:[{id:i%2?'2950159':'2657896',workplace:'onsite'}]})),caps=intentCapabilities(jobs);
  const query='Backend at Company 947 in Germany',input=intentModelInput({query,capabilities:caps});assert.ok(Buffer.byteLength(JSON.stringify(input))<22000);assert.equal(input.query,query);assert.ok(input.capabilities.values.companies.some(c=>c.id==='company-947'));assert.equal(input.capabilities.catalogue.totals.companies,1000);assert.deepEqual(input.capabilities.values.locations,[{name:'Germany',meanings:[{label:'Germany',type:'country'}]}]);
  const wrong=compileIntent(output({companyInclude:['Company 947'],locations:['City 9999']}),caps);assert.equal(wrong.ok,false);assert.ok(wrong.diagnostics.some(d=>d.path==='$.configuration.filters.locations[0]'&&d.alternatives.length<=6));
  const repair=intentModelInput({query,capabilities:caps,prior:{query,configuration:{schemaVersion:1,filters:{locations:places().expand(['1'])},residualAi:null}},repair:{diagnostics:wrong.diagnostics,previous:output({companyInclude:['Company 947'],locations:['City 9999']})}});assert.ok(Buffer.byteLength(JSON.stringify(repair))+1600<24576);assert.equal(repair.prior.configurationContextPartial,true);
  const compiled=compileIntent(output({locations:['Germany']}),caps);assert.equal(compiled.ok,true);assert.deepEqual(compiled.value.configuration.filters.locations,['2921044']);assert.equal(jobs.filter(primaryFilter(compiled.value.configuration)).length,500);
});
const inPlace=(text,values=[text],extra={})=>compileIntent(output({locations:values},[{id:'where',text,handling:'primary',reason:'Named place.'}]),intentCapabilities([job('a'),job('b',{locations:[{id:'1000000001',name:'Newtown',workplace:'onsite'}]})]),extra);
test('a place is understood in the words of the reader, in any language and with or without a posting there',()=>{
  const ids=(...args)=>inPlace(...args).value?.configuration.filters.locations;
  assert.deepEqual([ids('in München'),ids('in München',['München']),ids('in München',['Munich']),ids('Jobs in Munich, Germany',['Munich, Germany'])],[undefined,...Array(3).fill(['2867714'])]);
  assert.deepEqual([ids('London'),ids('London, Ontario'),ids('EU'),ids('Bay Area'),ids('Reykjavik')],[['2643743'],['6058560'],['4'],['area:bay-area'],['3413829']]);
  assert.deepEqual([ids('NEWTOWN'),inPlace('Newtown').value.description],[['sent:newtown'],'Places: newtown.']);
  assert.equal(inPlace('Munich').value.description,'Places: Munich, Germany.');
  assert.deepEqual([ids('Business in the US',['US']),ids('Business jobs',['US'])],[['6252001'],undefined]);
  // A binding that says more than its requirement is not stated.
  assert.ok(inPlace('London',['London, Ontario']).diagnostics.some(d=>d.code==='unimplemented_primary_requirement'));
  const unknown=inPlace('Xyzzy near Berlin');assert.deepEqual(unknown.diagnostics[0],{path:'$.configuration.filters.locations[0]',code:'unknown_value',value:'Xyzzy near Berlin',alternatives:['Berlin, Germany']});
});
test('a place and its country may stand apart in the words of the reader',()=>{
  const ids=(...args)=>inPlace(...args).value?.configuration.filters.locations;
  assert.deepEqual(ids('Jobs in London in Canada',['London, Canada']),['6058560']);
  assert.deepEqual(ids('Canadian jobs, London only',['London, Canada']),['6058560']);
  assert.deepEqual(ids('Jobs in Georgia in the US',['Georgia, US']),['4197000']);
  assert.deepEqual(ids('Jobs in Canada: London or Toronto',['London, Canada','Toronto, Canada']),['6058560','6167865']);
  for(const [text,value] of [['Jobs in London','London, Canada'],['Jobs in Georgia','Georgia, US']])
    assert.ok(inPlace(text,[value]).diagnostics.some(d=>d.code==='unimplemented_primary_requirement'),text);
});
test('a language that shares its name with a place limits no search without a question',()=>{
  for(const [text,value,id] of [['German-speaking sales manager','German','9782171'],['Russe courant','Russe','727523']]){
    const {value:compiled}=inPlace(text,[value]);assert.deepEqual(compiled.configuration.filters.locations,[id]);
    assert.deepEqual(compiled.warnings.map(({code,places})=>[code,places]),[['ambiguous_place',[id]]],text);
    assert.deepEqual(intentModelInput({query:text,capabilities:intentCapabilities([job('a')])}).capabilities.values.locations,[],text);
  }
  assert.ok(inPlace('Career for a woman',['Oman']).diagnostics.some(d=>d.code==='unimplemented_primary_requirement'));
});
test('a word that begins with a place, a small-written code and a language with the name of a country all ask the reader',()=>{
  for(const [text,value] of [['Berliner Startup','Berlin'],['European startups','Europe'],['Latin American sales','Latin America'],['europaweit','Europa'],['deutschlandweit','Germany'],['remote us','US'],['Contact us','US'],['Commercial, Italien courant','Italien']]){
    const {value:compiled}=inPlace(text,[value]);assert.deepEqual(compiled?.warnings.map(({code})=>code),['ambiguous_place'],text);
  }
  for(const [text,value] of [['jobs in us','US'],['Jobs in Italien','Italien']])assert.deepEqual(inPlace(text,[value]).value.warnings,[],text);
  for(const [text,value] of [['Career for a woman','Oman'],['Indiana jobs','India']])assert.ok(inPlace(text,[value]).diagnostics.some(d=>d.code==='unimplemented_primary_requirement'),text);
});
test('words that may not mean the place are searched and asked about once',()=>{
  for(const [text,value,id] of [['German-speaking sales manager','Germany','2921044'],['polish the UI','Poland','798544'],['Jobs in London or in Canada','London, Canada','6058560'],['Canadian jobs, London only','London, Canada','6058560']]){
    const {value:compiled}=inPlace(text,[value]);assert.deepEqual(compiled.configuration.filters.locations,[id]);
    assert.deepEqual(compiled.warnings.map(({code,places,total,requirementIds})=>({code,places,total,requirementIds})),[{code:'ambiguous_place',places:[id],total:1,requirementIds:['where']}],text);
    assert.deepEqual(inPlace(text,[value],{prior:compiled}).value.warnings,[],'already answered');
  }
  for(const [text,value] of [['Jobs in London in Canada','London, Canada'],['Canadian jobs','Canada'],['Jobs in Germany','Germany']])assert.deepEqual(inPlace(text,[value]).value.warnings,[],text);
});
test('anywhere is no limit, so the search has no filter on places',()=>{
  for(const value of ['anywhere','Worldwide'])assert.deepEqual(inPlace('Jobs anywhere in the world',[value]).value.configuration.filters,{});
  const remote=compileIntent(output({locations:['worldwide'],workplaces:['remote']}),intentCapabilities([job('a',{locations:[{id:'2657896',workplace:'remote'}]})]));
  assert.deepEqual(remote.value.configuration.filters,{workplaces:['remote']});
  assert.equal(inPlace('Jobs in Berlin',['worldwide']).ok,false,'nobody asked for it');
  // "Anywhere in Switzerland" is Switzerland, also when only the query names it.
  for(const lost of [inPlace('anywhere in Switzerland',['anywhere']),inPlace('anywhere',['anywhere'],{query:'Data engineer anywhere in Switzerland'})])
    assert.deepEqual(lost.diagnostics,[{path:'$.configuration.filters.locations',code:'place_left_out',value:'anywhere',alternatives:['Switzerland']}]);
  assert.deepEqual(inPlace('anywhere in Switzerland',['Switzerland'],{query:'anywhere in Switzerland'}).value.configuration.filters.locations,['2658434']);
  const without=compileIntent(output({locations:['anywhere']},[{id:'where',text:'anywhere',handling:'primary',reason:'Named place.'},{id:'not',text:'not in India',handling:'unsatisfied',reason:'Places cannot be excluded.',bindings:[]}]),intentCapabilities([job('a')]),{query:'Anywhere but not in India'});
  assert.equal(without.ok,true);assert.deepEqual(without.value.configuration.filters,{});
});
test('a name with several meanings searches all of them and asks once',()=>{
  const {value}=inPlace('Quebec'),[warning]=value.warnings;
  assert.deepEqual(value.configuration.filters.locations,['6115047','6325494']);assert.equal(value.warnings.length,1);
  assert.deepEqual({...warning,message:null},{code:'ambiguous_place',message:null,requirementIds:['where'],input:'Quebec',places:['6115047','6325494'],total:2});
  assert.match(warning.message,/^"Quebec" can mean several places, and all of these are searched: Quebec \(region\), Canada; Québec, Canada\. /u);
  const many=inPlace('Springfield').value.warnings[0];assert.ok(many.places.length<=6&&many.total>=many.places.length);
  assert.deepEqual(inPlace('Quebec',['Quebec'],{prior:value}).value.warnings,[]);
  assert.deepEqual(inPlace('Province of Quebec').value.warnings,[]);
});
test('the search that a query refines reaches the model with labels, and its places stay the same',()=>{
  const prior={query:'Jobs in Georgia, Porto or Newtown',configuration:{schemaVersion:1,filters:{locations:['614540','2735943']},residualAi:null}},capabilities=intentCapabilities([job('a')]);
  const input=intentModelInput({query:'Only remote',prior,capabilities});
  assert.deepEqual(input.prior.configuration.filters.locations,['Georgia','Porto, Portugal']);assert.doesNotMatch(JSON.stringify(input),/614540|2735943/u);
  const kept=inPlace('Georgia, Porto, Portugal',['Georgia','Porto, Portugal'],{prior}).value;assert.deepEqual([kept.configuration.filters.locations,kept.warnings],[['614540','2735943'],[]]);
  // The country alone was meant before; a new search has to ask.
  assert.equal(inPlace('Georgia').value.warnings[0].places.length,2);
  const repair=intentModelInput({query:'Berlin',capabilities,repair:{diagnostics:inPlace('Xyzzy near Berlin').diagnostics,previous:null}});assert.deepEqual(repair.repair.diagnostics[0].alternatives,['Berlin, Germany']);
});
test('a reader confirms an ambiguous place once, and a refined search keeps it',async t=>{
  const inputs=[],f=fixture({search_intent:async input=>{inputs.push(input);return output(input.query.includes('on site')?{locations:['Quebec'],workplaces:['onsite']}:{locations:['Quebec']});}});t.after(()=>f.db.close());
  const created=await f.route('POST','/searches',{query:'Jobs in Quebec',requestKey:'one'}),asked=await f.run(created.body.task.id),{proposal}=asked.projection,id=created.body.search.id;
  assert.equal(asked.task.status,'warning');assert.equal(proposal.warnings[0].code,'ambiguous_place');
  assert.equal(proposal.warnings[0].input,'Quebec');
  assert.deepEqual(proposal.warnings[0].places,[
    {id:'6115047',name:'Quebec (region)',names:{de:'Quebec (Region)',fr:'Québec (région)',it:'Quebec (regione)',es:'Quebec (región)'},region:null,country:null,countryCode:'CA'},
    {id:'6325494',name:'Québec',names:{de:'Quebec',es:'Quebec'},region:null,country:null,countryCode:'CA'},
  ]);
  assert.deepEqual(proposal.places,proposal.warnings[0].places);
  const confirmed=await f.route('POST',`/searches/${id}/confirm`,{proposalId:proposal.proposalId,expectedRevision:0});
  assert.deepEqual(confirmed.body.search.places,proposal.places);
  assert.deepEqual(confirmed.body.search.warnings[0].places,proposal.warnings[0].places);
  const edited=await f.route('PATCH',`/searches/${id}`,{query:'Jobs in Quebec, on site',requestKey:'two',expectedRevision:1}),done=await f.run(edited.body.task.id);
  assert.equal(done.task.status,'succeeded');assert.deepEqual(done.projection.search.configuration.filters,{locations:['6115047','6325494'],workplaces:['onsite']});
  assert.deepEqual(done.projection.search.places,proposal.places);
  assert.deepEqual(inputs[1].prior.configuration.filters.locations,['Quebec (region), Canada','Québec, Canada']);assert.doesNotMatch(JSON.stringify(inputs),/6115047|6325494/u);
});
test('ambiguous place warnings with more than six meanings project the six largest structured places and total',async t=>{
  const f=fixture({search_intent:async()=>output({locations:['Santa Cruz']},[{id:'where',text:'in Santa Cruz',handling:'primary',reason:'Named place.'}])});t.after(()=>f.db.close());
  const created=await f.route('POST','/searches',{query:'Jobs in Santa Cruz',requestKey:'santa'}),asked=await f.run(created.body.task.id),{proposal}=asked.projection;
  assert.equal(asked.task.status,'warning');
  const [warning]=proposal.warnings;
  assert.equal(warning.code,'ambiguous_place');assert.equal(warning.input,'Santa Cruz');
  assert.equal(warning.places.length,6);assert.ok(warning.total>6);
  assert.ok(warning.places.every(p=>typeof p.id==='string'&&typeof p.name==='string'&&typeof p.names==='object'&&p.names!==null));
});
test('the model is given the places a query can name, and no place for a word that is none',()=>{
  const seen=query=>intentModelInput({query,capabilities:intentCapabilities([job('a')])}).capabilities.values.locations.map(({name})=>name);
  assert.deepEqual([seen('Reading documents'),seen('Remote, EU'),seen('Ingénieur à Genève')],[[],['EU'],['Genève']]);
  const compiled=compileIntent(output({locations:['EU'],workplaces:['remote']}),intentCapabilities([job('a',{locations:[{id:'2657896',workplace:'remote'}]})]));
  assert.deepEqual(compiled.value.configuration.filters,{locations:['4'],workplaces:['remote']});
});
test('company prefill is bounded positive unknown metadata, never a known, ambiguous, excluded or unrelated mention',()=>{
  const caps=intentCapabilities([job('a'),job('b',{companyId:'shared-1',companyName:'Shared',companySlug:'shared-one'}),job('c',{companyId:'shared-2',companyName:'Shared',companySlug:'shared-two'})]);
  const raw=(name,handling='unsatisfied')=>output({},[{id:'company',text:`Company ${name}`,handling,reason:'This company is unavailable.',bindings:[],companyReference:{input:name,scope:'Zurich'}}]);
  const accepted=compileIntent(raw('Newco'),caps,{query:'Jobs at Newco in Zurich'});assert.equal(accepted.ok,true);assert.deepEqual(accepted.value.warnings[0].companyRequestPrefill,{input:'Newco',scope:'Zurich'});assert.equal(accepted.value.warnings[0].code,'company_not_found');assert.deepEqual(Object.keys(accepted.value.requirements[0]).sort(),['handling','id','reason','text']);
  assert.equal(compileIntent(raw('Newco'),caps,{query:'Newco jobs'}).value.warnings[0].companyRequestPrefill.scope,null);
  for(const [name,query,handling] of [['Acme Labs','Jobs at Acme Labs','unsatisfied'],['acme-labs','Jobs at acme-labs','unsatisfied'],['Shared','Jobs at Shared','unsatisfied'],['Newco','Exclude Newco','unsatisfied'],['Newco','Ideally Newco','preference'],['Newco','Example mention Newco; backend jobs at Acme Labs','unsatisfied'],['Unrelated','Jobs at Newco','unsatisfied']])assert.equal(compileIntent(raw(name,handling),caps,{query}).value.warnings.some(w=>w.companyRequestPrefill),false,query);
  for(const name of ['https://example.com','javascript:alert(1)','example.com?tracking=1','会社.example','<script>','Bad\nName'])assert.equal(compileIntent(raw(name),caps,{query:`Jobs at ${name}`}).value.warnings.some(w=>w.companyRequestPrefill),false,name);
});
test('warned company prefill survives explicit confirmation without creating a company request',async t=>{
  const f=fixture({search_intent:async()=>output({},[{id:'company',text:'Company Newco',handling:'unsatisfied',reason:'Company is not imported.',bindings:[],companyReference:{input:'Newco',scope:null}}])});t.after(()=>f.db.close());
  const created=await f.route('POST','/searches',{query:'Jobs at Newco',requestKey:'newco'}),done=await f.run(created.body.task.id),proposal=done.projection.proposal;
  assert.equal(done.task.status,'warning');assert.deepEqual(proposal.warnings[0].companyRequestPrefill,{input:'Newco',scope:null});assert.equal(f.records.size,1);
  const confirmed=await f.route('POST',`/searches/${created.body.search.id}/confirm`,{proposalId:proposal.proposalId,expectedRevision:0});assert.deepEqual(confirmed.body.search.warnings[0],proposal.warnings[0]);assert.equal(f.records.size,1);
});
test('known imported company without eligible jobs compiles to a fresh zero result and never a missing-company hint',async t=>{
  let sent;const f=fixture({search_intent:async input=>{sent=input;return output({companyInclude:['known-old']});}});t.after(()=>f.db.close());
  const secret='must-not-enter-capabilities';f.sweep([...f.jobs,job(secret,{companyId:'known-old',companyName:'Known Old',companySlug:'known-old',title:secret,bodyText:secret})]);
  assert.equal(JSON.stringify(f.service.compilerCapabilities()).includes(secret),false);f.sweep();
  const caps=f.service.compilerCapabilities();assert(caps.values.companies.some(c=>c.id==='known-old'));
  const reference=output({},[{id:'company',text:'Company known-old',handling:'unsatisfied',reason:'No current jobs.',bindings:[],companyReference:{input:'known-old',scope:null}}]);assert.equal(compileIntent(reference,caps,{query:'Jobs at known-old'}).value.warnings.some(w=>w.companyRequestPrefill),false);
  const created=await f.route('POST','/searches',{query:'Jobs at known-old',requestKey:'known'}),done=await f.run(created.body.task.id);assert.equal(done.task.status,'succeeded');assert.equal(JSON.stringify(sent).includes('must-not-enter-capabilities'),false);
  const page=(await f.route('GET',`/searches/${created.body.search.id}/results?revision=1`)).body;assert.deepEqual(page.items,[]);assert.equal(page.continuation.state,'exhausted');assert.equal(page.coverage.stale,false);
});
test('missing location/seniority evidence cannot satisfy required terms',()=>{
  for(const filters of [{locations:['2657896']},{workplaces:['remote']},{seniority:['senior']}]) assert.equal(primaryFilter({filters})(job('a',{locations:[],seniority:null})),false);
  assert.equal(primaryFilter({filters:{titleAny:['BACKEND']}})(job('a')),true);
});
test('description conditions are not filters: body filters fail the schema and phrases go to the AI filter',()=>{
  const caps=intentCapabilities([job('a')],true);
  for(const field of ['bodyAll','bodyNone']){
    const raw=output({titleAny:['backend']});raw.configuration.filters[field]=['python'];
    const result=compileIntent(raw,caps);assert.equal(result.ok,false);assert.ok(result.diagnostics.some(d=>d.code==='unknown_field'&&d.path.endsWith(field)),field);
  }
  assert.equal(JSON.stringify(caps.operators).includes('body'),false);
  const routed=compileIntent(output({},[{id:'r1',text:'Mentions Python',handling:'ai',reason:'Only the description can say this.'}],{condition:'The description mentions Python',requirementIds:['r1']}),caps,{query:'Jobs whose description mentions Python'});
  assert.equal(routed.ok,true);assert.deepEqual(routed.value.configuration.filters,{});assert.equal(routed.value.configuration.residualAi.condition,'The description mentions Python');
});
test('create is owner-only and request-key retries preserve one revision-zero draft',async t=>{
  const f=fixture();t.after(()=>f.db.close());
  await assert.rejects(()=>f.route('POST','/searches',{query:'backend',requestKey:'one'},null),{status:401});
  const a=await f.route('POST','/searches',{query:'backend',requestKey:'one'}),b=await f.route('POST','/searches',{query:'backend',requestKey:'one'});
  assert.equal(a.status,202);assert.equal(a.body.search.revision,0);assert.equal(a.body.search.title,'');assert.equal(a.body.search.draft.query,'backend');assert.deepEqual(b,a);assert.equal(f.records.size,1);
  await assert.rejects(()=>f.route('POST','/searches',{query:'designer',requestKey:'one'}),{status:409});
  assert.deepEqual((await f.route('GET','/searches',undefined,'another')).body,{items:[]});
});
test('accepted valid zero-result search is success and retains exact user query',async t=>{
  const f=fixture({search_intent:async()=>output({titleAny:['astronaut']})});t.after(()=>f.db.close());
  const a=await f.route('POST','/searches',{query:'Astronaut jobs',requestKey:'one'}),done=await f.run(a.body.task.id);
  assert.equal(done.result.committed,true);assert.equal(done.task.status,'succeeded');assert.equal(done.projection.search.query,'Astronaut jobs');
  const page=await f.route('GET',`/searches/${a.body.search.id}/results?revision=1`);
  assert.deepEqual(page.body.items,[]);assert.equal(page.body.continuation.state,'exhausted');assert.equal(page.body.ai.status,'not_required');
});
test('repair receives field diagnostics once without account IDs or job bodies',async t=>{
  const inputs=[];const f=fixture({search_intent:async input=>{inputs.push(input);return inputs.length===1?output({workplaces:['from anywhere']}):output({titleAny:['backend']});}});t.after(()=>f.db.close());
  const a=await f.route('POST','/searches',{query:'backend',requestKey:'one'});await f.run(a.body.task.id);
  assert.equal(inputs.length,2);assert.equal(inputs[1].repair.diagnostics[0].path,'$.configuration.filters.workplaces[0]');
  assert.equal(JSON.stringify(inputs).includes('owner'),false);assert.equal(JSON.stringify(inputs).includes('Python services'),false);
});
test('failed repair and provider failure retain accepted state plus pending draft',async t=>{
  let mode='good',calls=0;const f=fixture({search_intent:async()=>{calls++;if(mode==='down')throw providerError(500,'api_error','private provider text');return mode==='bad'?output({workplaces:['unknown']}):output({titleAny:['backend']});}});t.after(()=>f.db.close());
  const first=await f.route('POST','/searches',{query:'backend',requestKey:'one'});await f.run(first.body.task.id);
  for(const [requestKey,query,next] of [['two','invalid workplace','bad'],['three','edited backend','down']]) {
    mode=next;const a=await f.route('PATCH',`/searches/${first.body.search.id}`,{query,expectedRevision:1,requestKey});const before=calls,done=await f.run(a.body.task.id);
    // An invalid answer gets one repair; a failed request is retried once by the adapter.
    assert.equal(done.task.status,'failed');assert.equal(calls-before,2);
    const current=(await f.route('GET','/searches')).body.items[0];assert.equal(current.query,'backend');assert.equal(current.revision,1);assert.equal(current.draft.query,query);
  }
});
test('unsupported requirement produces explicit proposal; stale preview cannot confirm',async t=>{
  let warning=false;const f=fixture({search_intent:async()=>warning?output({titleAny:['backend']},[{id:'r1',text:'Visa sponsorship',handling:'unsatisfied',reason:'Visa evidence is unavailable.'}]):output({titleAny:['backend']})});t.after(()=>f.db.close());
  const a=await f.route('POST','/searches',{query:'backend',requestKey:'one'});await f.run(a.body.task.id);warning=true;
  const b=await f.route('PATCH',`/searches/${a.body.search.id}`,{query:'backend with visa',expectedRevision:1,requestKey:'two'}),done=await f.run(b.body.task.id);
  assert.equal(done.task.status,'warning');const p=done.projection.proposal;assert.equal(p.expectedRevision,1);
  assert.equal((await f.route('GET','/searches')).body.items[0].query,'backend');
  const accepted=await f.route('POST',`/searches/${a.body.search.id}/confirm`,{proposalId:p.proposalId,expectedRevision:1});
  assert.equal(accepted.body.search.revision,2);assert.equal(accepted.body.search.warnings[0].code,'unsupported_requirement');
  await assert.rejects(()=>f.route('POST',`/searches/${a.body.search.id}/confirm`,{proposalId:p.proposalId,expectedRevision:1}),{status:409});
});
test('edits replace criteria and receive the prior accepted query/configuration',async t=>{
  const seen=[];const f=fixture({search_intent:async input=>{seen.push(input);return seen.length===1?output({titleAny:['backend'],workplaces:['onsite']}):output({titleAny:['designer']});}});t.after(()=>f.db.close());
  const a=await f.route('POST','/searches',{query:'onsite backend',requestKey:'one'});await f.run(a.body.task.id);
  const b=await f.route('PATCH',`/searches/${a.body.search.id}`,{query:'designer',expectedRevision:1,requestKey:'two'});const done=await f.run(b.body.task.id);
  assert.equal(seen[1].prior.query,'onsite backend');assert.deepEqual(done.projection.search.configuration.filters,{titleAny:['designer']});
  await assert.rejects(()=>f.route('PATCH',`/searches/${a.body.search.id}`,{query:'old',expectedRevision:1,requestKey:'three'}),{status:409});
});
test('newer drafts and deletion make late model completions inert',async t=>{
  let release;const f=fixture({search_intent:()=>new Promise(resolve=>{release=resolve;})});t.after(()=>f.db.close());
  const a=await f.route('POST','/searches',{query:'backend',requestKey:'one'}),running=f.run(a.body.task.id);await Promise.resolve();
  const b=await f.route('PATCH',`/searches/${a.body.search.id}`,{query:'designer',expectedRevision:0,requestKey:'two'});release(output({titleAny:['backend']}));await running;
  assert.equal((await f.route('GET','/searches')).body.items[0].draft.query,'designer');
  const next=f.run(b.body.task.id);await Promise.resolve();await f.route('DELETE',`/searches/${a.body.search.id}`);release(output({titleAny:['designer']}));await next;
  assert.deepEqual((await f.route('GET','/searches')).body.items,[]);assert.equal(f.records.size,0);assert.equal(f.deletions,1);
});
test('a search cursor lasts across sweeps and is bound to its search, revision and access',async t=>{
  const f=fixture({search_intent:async()=>output({},[{id:'r1',text:'All jobs',handling:'preference',reason:'No binding filter.'}])});t.after(()=>f.db.close());
  const a=await f.route('POST','/searches',{query:'All jobs',requestKey:'one'});await f.run(a.body.task.id);
  const path=`/searches/${a.body.search.id}/results?revision=1&limit=1`,page=(await f.route('GET',path)).body;
  assert.equal(page.items[0].id,'a');assert.equal(page.continuation.state,'open');assert.equal(JSON.stringify(page).includes('bodyText'),false);
  const next=(await f.route('GET',`${path}&cursor=${page.continuation.cursor}`)).body;assert.equal(next.items[0].id,'b');assert.equal(next.continuation.state,'exhausted');
  const again=(from=path)=>f.route('GET',`${from}&cursor=${page.continuation.cursor}`);
  // A sweep adds a newer posting and withdraws the one already served; hours pass.
  f.sweep([job('new',{firstObserved:'2026-10-29T12:00:00Z'}),f.jobs[1]]);f.setClock(at+2*3_600_000);assert.deepEqual((await again()).body.items.map(j=>j.id),['b']);
  f.setAccess({kind:'expired'});assert.equal((await again()).body.items[0].id,'b','the reader sees the same postings');
  f.setAccess({kind:'paid',fullAccess:true});await assert.rejects(()=>again(),{code:'stale_cursor',status:409});f.setAccess({kind:'free'});
  const other=await f.route('POST','/searches',{query:'All jobs',requestKey:'two'});await f.run(other.body.task.id);
  await assert.rejects(()=>again(`/searches/${other.body.search.id}/results?revision=1&limit=1`),{code:'stale_cursor'});
  await assert.rejects(()=>f.route('GET',`${path}&cursor=${page.continuation.cursor}x`),{code:'invalid_cursor',status:400});
  const edit=await f.route('PATCH',`/searches/${a.body.search.id}`,{query:'Every job',expectedRevision:1,requestKey:'edit'});await f.run(edit.body.task.id);
  await assert.rejects(()=>again(path.replace('revision=1','revision=2')),{code:'stale_cursor'});
});
test('results and the hidden count follow the filters and the reader\'s access',async t=>{
  const f=fixture({search_intent:async()=>output({titleAny:['engineer'],locations:['Switzerland']})});t.after(()=>f.db.close());
  const fresh=(id,extra)=>job(id,{firstObserved:'2026-10-31T10:00:00Z',...extra});
  f.sweep([...f.jobs,fresh('hidden-1'),fresh('hidden-2'),fresh('hidden-other',{title:'Cook'})]);
  const a=await f.route('POST','/searches',{query:'Engineer in Switzerland',requestKey:'one'});await f.run(a.body.task.id);
  const results=async()=>(await f.route('GET',`/searches/${a.body.search.id}/results?revision=1`)).body,limited=await results();
  assert.deepEqual(limited.items.map(j=>j.id),['a']);assert.deepEqual(limited.hiddenMatches,{status:'exact',count:2});assert.equal(JSON.stringify(limited).includes('hidden-'),false);
  f.setAccess({kind:'paid',fullAccess:true});const full=await results();
  assert.deepEqual(full.items.map(j=>j.id),['hidden-1','hidden-2','a']);assert.deepEqual(full.hiddenMatches,{status:'exact',count:0});
});
test('the catalogue offers what listed postings carry themselves',async t=>{
  const f=fixture();t.after(()=>f.db.close());
  f.sweep([job('a',{locales:['de-CH'],locations:[{id:'2661552',workplace:'hybrid'},{id:'1000000001',name:'Newtown',workplace:'hybrid'}],seniority:{id:'lead',name:'Lead'},employmentTypes:['part_time']}),job('b',{seniority:null})]);
  const {values}=f.service.compilerCapabilities();
  assert.deepEqual([values.locations,values.workplaces,values.employmentTypes,values.seniority],[['sent:newtown'],['hybrid','onsite'],['full_time','part_time'],[{id:'lead',name:'Lead',aliases:['Lead']}]]);
  assert.deepEqual((await f.route('GET','/search-options')).body.postingLanguages.map(l=>l.id),['de-CH','en']);
  f.sweep([job('b',{seniority:{id:'lead',name:'Team lead'}})]);assert.deepEqual(f.service.compilerCapabilities().values.seniority,[{id:'lead',name:'Team lead',aliases:['Team lead']}],'a renamed level');
  f.sweep([job('b')]);assert.deepEqual((await f.route('GET','/search-options')).body.postingLanguages.map(l=>l.id),['en']);
});
test('stale listings pause results with the reader\'s own cursor and resume after the next sweep',async t=>{
  const f=fixture({search_intent:async()=>output({},[{id:'r1',text:'All jobs',handling:'preference',reason:'No binding filter.'}])});t.after(()=>f.db.close());
  const created=await f.route('POST','/searches',{query:'All jobs',requestKey:'one'});await f.run(created.body.task.id);
  const path=`/searches/${created.body.search.id}/results?revision=1&limit=1`,{cursor}=(await f.route('GET',path)).body.continuation;
  f.setClock(at+24*3_600_000);
  for(const own of [null,cursor]){const page=(await f.route('GET',own?`${path}&cursor=${own}`:path)).body;
    assert.deepEqual(page.continuation,{cursor:own,state:'paused',retryAfterMs:5000});assert.deepEqual(page.items,[]);assert.deepEqual(page.hiddenMatches,{status:'unavailable',count:null});
    assert.equal(page.coverage.state,'import_unavailable');assert.equal(page.coverage.description,'Listings are out of date. Results return with the next update.');assert.equal(page.ai.status,'not_required');}
  f.setClock(at);f.sweep();assert.deepEqual((await f.route('GET',`${path}&cursor=${cursor}`)).body.items.map(j=>j.id),['b']);
});
test('residual condition without matching stays active with a paused empty page',async t=>{
  const f=fixture({search_intent:async()=>output({titleAny:['backend']},[{id:'r1',text:'Infrastructure',handling:'ai',reason:'Requires body interpretation.'}],{condition:'Infrastructure work',requirementIds:['r1']})},{config:{aiMatchingAvailable:true}});t.after(()=>f.db.close());
  const a=await f.route('POST','/searches',{query:'infrastructure backend',requestKey:'one'});await f.run(a.body.task.id);
  const path=`/searches/${a.body.search.id}/results?revision=1`,page=(await f.route('GET',path)).body;
  assert.equal(page.continuation.state,'paused');assert.equal(page.ai.status,'dependency_unavailable');assert.deepEqual(page.items,[]);
  assert.equal(page.continuation.cursor,null);
});
test('the matching service reads an AI search by position, and its cursor survives a sweep but not another reader',async t=>{
  const asked=[];let result={items:[],continuation:{state:'pending',position:null,retryAfterMs:1000},ai:{status:'matching'}};
  const matching={available:()=>true,page:args=>{asked.push(args);return result;},hiddenCount:()=>({status:'exact',count:3})};
  const f=fixture({search_intent:async()=>output({titleAny:['backend']},[{id:'r1',text:'Infrastructure',handling:'ai',reason:'Needs body.'}],{condition:'Infrastructure',requirementIds:['r1']})},{matching});t.after(()=>f.db.close());
  const a=await f.route('POST','/searches',{query:'Infrastructure backend',requestKey:'one'});await f.run(a.body.task.id);
  const path=`/searches/${a.body.search.id}/results?revision=1`,empty=(await f.route('GET',path)).body;
  assert.deepEqual([empty.continuation,empty.hiddenMatches],[{state:'pending',cursor:null,retryAfterMs:1000},{status:'exact',count:3}]);
  const position={first:at,id:'a'};result={items:[{id:'a'}],continuation:{state:'open',position,retryAfterMs:null},ai:{status:'matching'}};
  const {cursor}=(await f.route('GET',path)).body.continuation;
  f.sweep();result={items:[],continuation:{state:'paused',position,retryAfterMs:60_000},ai:{status:'budget_exhausted'}};
  const paused=(await f.route('GET',`${path}&cursor=${cursor}`)).body;
  assert.deepEqual(asked.at(-1).position,position);assert.deepEqual(paused.continuation,{state:'paused',cursor,retryAfterMs:60_000},'an empty page returns its cursor');
  const calls=asked.length;f.feed.coverage=()=>({stale:true,verifiedAt:null});
  const stale=(await f.route('GET',`${path}&cursor=${cursor}`)).body;assert.deepEqual([stale.continuation.state,stale.continuation.cursor,stale.ai.status],['paused',cursor,'dependency_unavailable']);assert.equal(asked.length,calls);
  f.feed.coverage=()=>({stale:false,verifiedAt:new Date(at).toISOString()});
  const foreign=f.feed.cursors.issue('ai_results',{owner:'another',search:a.body.search.id,revision:1,full:false},position);
  await assert.rejects(()=>f.route('GET',`${path}&cursor=${foreign}`),{code:'stale_cursor',status:409});
  f.setAccess({kind:'paid',fullAccess:true});await assert.rejects(()=>f.route('GET',`${path}&cursor=${cursor}`),{code:'stale_cursor',status:409});
  await assert.rejects(()=>f.route('GET',`${path}&cursor=invented`),{code:'invalid_cursor',status:400});
});
test('account deletion composes synchronously and a missing deletion journal preserves private data',async t=>{
  const f=fixture();t.after(()=>f.db.close());const a=await f.route('POST','/searches',{query:'backend',requestKey:'one'});
  const noDelete=createIntentService({db:f.db,feed:f.feed,tasks:f.tasks,ownerAuthority:id=>({account:{id},access:{kind:'free'}})});
  await assert.rejects(()=>noDelete.route(f.ctx('DELETE',`/searches/${a.body.search.id}`)),{status:503});assert.equal(f.records.size,1);
  f.db.exec('BEGIN');f.db.prepare('DELETE FROM justup_owners WHERE id=?').run('owner');f.db.exec('COMMIT');assert.deepEqual((await f.route('GET','/searches')).body.items,[]);
});
test('an account search is recorded in the transaction that deletes it; a visitor search is not',async t=>{
  const f=fixture();t.after(()=>f.db.close());const recorded=[];
  const service=createIntentService({db:f.db,feed:f.feed,tasks:f.tasks,ownerAuthority:id=>id==='visitor'?{visitor:{id},access:{kind:'guest'}}:{account:{id},access:{kind:'free'}},
    recordDeletion:(kind,id)=>{assert.equal(f.db.isTransaction,true);assert.ok(f.db.prepare('SELECT 1 FROM justup_searches WHERE id=?').get(id));recorded.push([kind,id]);}});
  const first=(await f.route('POST','/searches',{query:'backend',requestKey:'one'})).body.search.id,second=(await f.route('POST','/searches',{query:'frontend',requestKey:'two'})).body.search.id;
  assert.equal((await service.route(f.ctx('DELETE',`/searches/${first}`))).status,200);assert.deepEqual(recorded,[['search',first]]);
  ensureOwner(f.db,'visitor');
  f.db.prepare('UPDATE justup_searches SET owner_id=? WHERE id=?').run('visitor',second);
  assert.equal((await service.route({...f.ctx('DELETE',`/searches/${second}`),accountId:null,viewer:{visitor:{id:'visitor'}}})).status,200);assert.equal(recorded.length,1);
  assert.equal(f.db.prepare('SELECT count(*) n FROM justup_searches').get().n,0);
});
test('held-out compiler fixtures enforce acceptance, warning and unsafe-output rejection',()=>{
  const fixtures=JSON.parse(readFileSync(new URL('./evals/intent-heldout.json',import.meta.url)));
  for(const item of fixtures.cases) {
    const result=compileIntent(output(item.filters,item.requirements,item.residualAi??null),intentCapabilities([job('a')],item.aiAvailable??false));
    assert.equal(result.ok,item.expected!=='invalid',item.id);
    if(result.ok)assert.equal(result.value.warnings.length>0,item.expected==='warning',item.id);
  }
});
test('identical model input is answered from the cache for ten minutes and compiled again each time',async t=>{
  let calls=0;const f=fixture({search_intent:async()=>{calls++;return output({seniority:['Senior']});}});t.after(()=>f.db.close());
  const first=await f.route('POST','/searches',{query:'Acme jobs',requestKey:'one'});assert.equal((await f.run(first.body.task.id)).task.status,'succeeded');
  const second=await f.route('POST','/searches',{query:'Acme jobs',requestKey:'two'},'someone-else');assert.equal((await f.run(second.body.task.id)).task.status,'succeeded');
  assert.equal(calls,1,'a second owner with identical input reuses the answer');
  assert.equal(f.db.prepare("SELECT count(*) n FROM justup_model_spend WHERE scope='account' AND owner_id='someone-else'").get().n,0,'a hit spends nothing');
  // A changed catalogue changes the model input, so the answer is asked for again; a cached answer the catalogue rejects is never accepted.
  f.sweep(f.jobs.map(j=>({...j,seniority:null})));
  const third=await f.route('POST','/searches',{query:'Acme jobs',requestKey:'three'});await f.run(third.body.task.id);assert.equal(calls,3,'a new input misses, and its rejected answer gets one repair');
  const again=await f.route('POST','/searches',{query:'Acme jobs',requestKey:'again'});await f.run(again.body.task.id);assert.equal(calls,5,'rejected answers are not cached, so the same text asks the model again');
  f.sweep();f.setClock(at+INTENT_CACHE_TTL_MS+1);
  const fourth=await f.route('POST','/searches',{query:'Acme jobs',requestKey:'four'});await f.run(fourth.body.task.id);assert.equal(calls,6,'an expired entry misses');
  assert.equal(f.db.prepare('SELECT count(*) n FROM justup_intent_cache').get().n,1,'expired entries are removed on write');
  f.db.exec('BEGIN');f.db.prepare('DELETE FROM justup_owners WHERE id=?').run('owner');f.db.exec('COMMIT');
  assert.equal(f.db.prepare('SELECT count(*) n FROM justup_intent_cache').get().n,0,'entries first written for a deleted owner go with it');
});
test('a search the budget cannot cover is refused at submission without a task',async t=>{
  let refusal=null;const asked=[];const f=fixture(undefined,{budget:input=>{asked.push(input);return refusal;}});t.after(()=>f.db.close());
  await f.route('POST','/searches',{query:'backend',requestKey:'one'});assert.deepEqual(asked,[{subject:{scope:'account',id:'owner',tier:'open'}}]);
  for(const [scope,code,status] of [['day','model_budget_exhausted',503],['month','model_budget_exhausted_month',503],['workload','model_budget_exhausted',503],['share','free_searches_used',429],['share_month','free_searches_used_month',429],['visitors','visitor_searches_used',429],['visitors_month','visitor_searches_used_month',429],['account','search_limit',429],['visitor','search_limit',429]]){
    refusal={code:'budget_exhausted',scope};
    await assert.rejects(f.route('POST','/searches',{query:'backend',requestKey:`k-${scope}`}),e=>e.code===code&&e.status===status&&(scope.endsWith('month')?e.retryAfter===null:e.retryAfter>0),scope);
  }
  refusal={code:'budget_halted',scope:'halt'};
  await assert.rejects(f.route('POST','/searches',{query:'backend',requestKey:'halted'}),{code:'dependency_unavailable',status:503});
  assert.equal(f.records.size,1,'refused submissions enqueue nothing');
});
test('the runner refuses at dispatch when the ledger has no room, with the same codes',async t=>{
  const tiny=1000,f=fixture(undefined,{},{...readModelLimits({}),accountDailyNanodollars:tiny});t.after(()=>f.db.close());
  const a=await f.route('POST','/searches',{query:'backend',requestKey:'one'}),done=await f.run(a.body.task.id);
  assert.deepEqual([done.task.status,done.task.errorCode],['failed','search_limit']);
  const g=fixture(undefined,{},{...readModelLimits({}),workloadDailyNanodollars:{search_intent:tiny,hiring_wire:tiny}});t.after(()=>g.db.close());
  g.setAccess({kind:'paid',fullAccess:true});
  const b=await g.route('POST','/searches',{query:'backend',requestKey:'one'}),refused=await g.run(b.body.task.id);
  assert.deepEqual([refused.task.status,refused.task.errorCode],['failed','model_budget_exhausted']);
  const h=fixture(undefined,{});t.after(()=>h.db.close());
  ensureOwner(h.db,'someone','someone-else','a-third');
  h.ledger.reserve({provider:GEMINI_PROVIDER,workload:'search_intent',subject:{scope:'account',id:'someone',tier:'trial'},amountNanodollars:250_000_000});
  h.ledger.reserve({provider:GEMINI_PROVIDER,workload:'search_intent',subject:{scope:'account',id:'someone-else'},amountNanodollars:250_000_000});
  h.ledger.reserve({provider:GEMINI_PROVIDER,workload:'search_intent',subject:{scope:'account',id:'a-third'},amountNanodollars:150_000_000});
  const free=await h.route('POST','/searches',{query:'backend',requestKey:'one'}),used=await h.run(free.body.task.id);
  assert.deepEqual([used.task.status,used.task.errorCode],['failed','free_searches_used'],'the 40 % open share is used up');
  h.setAccess({kind:'paid',fullAccess:true});
  const paid=await h.route('POST','/searches',{query:'backend',requestKey:'two'},'payer');assert.equal((await h.run(paid.body.task.id)).task.status,'succeeded');
  g.ledger.halt(GEMINI_PROVIDER,'provider_auth');assert.equal(g.service.capabilities().search,false);
});
test('a billed answer the schema rejects still reports its cost to the execution record',async t=>{
  const metrics=[],records={onModelMetric:m=>metrics.push(m),compilation:()=>{}};
  const f=fixture({search_intent:async()=>({title:'Broken'})},{records});t.after(()=>f.db.close());
  const created=await f.route('POST','/searches',{query:'Backend jobs',requestKey:'billed'});
  assert.equal((await f.run(created.body.task.id)).task.status,'failed');
  assert.equal(metrics.length,2,'both the first answer and the repair were billed');
  assert.ok(metrics.every(m=>m.kind==='search_intent'&&m.model===FAKE_MODEL&&m.costNanodollars>0&&m.usage.inputTokens>0));
});
test('the cleanup cycle prunes expired answers and a transfer re-owns cached ones',async t=>{
  const f=fixture();t.after(()=>f.db.close());
  const created=await f.route('POST','/searches',{query:'Backend jobs',requestKey:'cache'},'visitor-owner');await f.run(created.body.task.id);
  const owners=()=>f.db.prepare('SELECT first_owner_id o FROM justup_intent_cache').all().map(r=>r.o);
  assert.deepEqual(owners(),['visitor-owner']);
  ensureOwner(f.db,'account-owner');
  f.db.exec('BEGIN');f.service.transferOwner('visitor-owner','account-owner');f.db.exec('COMMIT');
  assert.deepEqual(owners(),['account-owner']);
  f.service.cleanup();assert.deepEqual(owners(),['account-owner']);
  f.setClock(at+10*60_000);f.service.cleanup();assert.deepEqual(owners(),[]);
});

test('a catalogue with only full-or-part-time postings offers full time and part time',()=>{
  const offered=types=>intentCapabilities([{companyId:'c',companyName:'C',locations:[],locales:[],seniority:null,employmentTypes:types}]).values.employmentTypes;
  assert.deepEqual(offered(['full_or_part']),['full_time','part_time']);
  assert.deepEqual(offered(['contract','full_or_part','full_time']),['contract','full_time','part_time']);
});

test('two spellings of one mailbox and a re-registered account share one daily search quarter-cap until 00:00 UTC',async t=>{
  const mailboxKey='intent-mailbox-key-'.repeat(3),store=openStore(),{db}=store;t.after(()=>store.close());
  let clock=Date.parse('2026-10-31T23:50:00Z');
  const limits={...readModelLimits({}),workloadDailyNanodollars:{search_intent:10_000_000,hiring_wire:10_000_000}};
  const ledger=createSpendLedger({db,limits:{[GEMINI_PROVIDER]:limits},now:()=>clock,openedAt:()=>0,mailboxKey});
  const client=createFakeModelClient({ledger,now:()=>clock,answers:{search_intent:async()=>output({titleAny:['backend']})}});
  const feed=createFeed({db,now:()=>clock,cursorSecret:'x'.repeat(32)}),tasks=createTasks({db,now:()=>clock});
  sweepWindow(store,[{sourceUrl:'https://example.org/a',active:true,reserved:false,hasContent:true,lastObserved:new Date(clock-600_000).toISOString(),salary:null,...job('a'),evidence:{source:'jobseek_public'}}],clock-600_000);
  const accounts=new Map([['acc-1',{account:{id:'acc-1',email:'alice+one@gmail.com'},access:{kind:'expired',fullAccess:false}}],
    ['acc-2',{account:{id:'acc-2',email:'a.l.i.c.e@gmail.com'},access:{kind:'expired',fullAccess:false}}],
    ['acc-3',{account:{id:'acc-3',email:'bob@gmail.com'},access:{kind:'expired',fullAccess:false}}]]);
  ensureOwner(db,'acc-1','acc-2','acc-3','acc-reborn');
  const service=createIntentService({db,feed,tasks,now:()=>clock,client,ownerAuthority:id=>accounts.get(id)??null,
    budget:({subject})=>ledger.check({provider:GEMINI_PROVIDER,workload:'search_intent',subject,amountNanodollars:1})});
  const submit=(owner,query,requestKey)=>service.route({method:'POST',path:'/searches',url:new URL('https://preview.example/api/v1/searches'),body:{query,requestKey},accountId:owner,viewer:accounts.get(owner)});
  // Open share is 40 % of 10M = 4M; quarter is 1M. Seed 1M of spend on acc-1 so its quarter is reached.
  ledger.settle(ledger.reserve({provider:GEMINI_PROVIDER,workload:'search_intent',subject:{scope:'account',id:'acc-1',tier:'open',email:'alice+one@gmail.com'},amountNanodollars:1_000_000}).id,1_000_000);
  // A second spelling of the same mailbox is refused at API submission with 429 search_limit.
  await assert.rejects(submit('acc-2','Backend jobs','k-variant'),e=>e.code==='search_limit'&&e.status===429&&e.retryAfter>0);
  // Deleting acc-1 wipes its account row, while a re-registered account on the same mailbox still hits the cap.
  db.prepare('DELETE FROM justup_owners WHERE id=?').run('acc-1');
  assert.equal(db.prepare("SELECT count(*) n FROM justup_model_spend WHERE scope='account' AND owner_id='acc-1'").get().n,0);
  accounts.set('acc-reborn',{account:{id:'acc-reborn',email:'alice+reborn@googlemail.com'},access:{kind:'expired',fullAccess:false}});
  await assert.rejects(submit('acc-reborn','Backend jobs','k-reborn'),e=>e.code==='search_limit'&&e.status===429);
  // A different mailbox still submits and runs cleanly.
  const other=await submit('acc-3','Backend jobs','k-bob');assert.equal(other.status,202);
  // After 00:00 UTC, cleanup deletes the mailbox row and the mailbox can search again.
  clock=Date.parse('2026-11-01T00:00:00Z');ledger.cleanup();
  assert.equal(db.prepare("SELECT count(*) n FROM justup_model_spend WHERE scope='mailbox'").get().n,0);
  assert.equal((await submit('acc-reborn','Backend jobs','k-next-day')).status,202);
});
