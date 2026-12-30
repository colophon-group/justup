// Hiring Wire editorial owner: the single model call, its input and the checks on
// its answer, through the real model client over the fake Gemini API. Server CI lane.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { compileWireSnapshot } from './hiring-wire-facts.mjs';
import { createHiringWireEditorial } from './hiring-wire-editorial.mjs';
import { createFakeModelClient,FAKE_MODEL,fakeWireItem,fakeWireSelection,providerError } from './model-fake.mjs';
import { GEMINI_PROVIDER,readModelLimits } from './gemini.mjs';
import { createSpendLedger } from './spend-ledger.mjs';
import { applySchema } from './schema.mjs';
import { AT,END,wireFixture } from './hiring-wire-fixtures.mjs';

function context(t) {
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());applySchema(db);
  const {period,facts}=compileWireSnapshot(wireFixture(),{periodEnd:END,now:AT});
  return {db,input:{period,facts,previousEditions:[{id:'2026-10-26',items:[{company:{id:'fixture-company',name:'Earlier Works',url:'https://example.org/'}}]}]}};
}
function editorialFor(db,answer,{onRequest}={}) {
  const ledger=createSpendLedger({db,limits:{[GEMINI_PROVIDER]:readModelLimits({})},openedAt:()=>null});
  return {ledger,editorial:createHiringWireEditorial({client:createFakeModelClient({ledger,answers:{hiring_wire:answer},onRequest})})};
}
test('one call reads aggregates only and returns a metric and five phrases per item',async t=>{
  const {db,input}=context(t),requests=[];
  const {editorial}=editorialFor(db,fakeWireSelection,{onRequest:request=>requests.push(request)});
  const {data,execution}=await editorial.generateHiringWire(input);
  assert.equal(requests.length,1);assert.equal(execution.model,FAKE_MODEL);
  assert.deepEqual(data.items.map(item=>[item.factId,item.metric,Object.keys(item.headlines)]),[[input.facts[0].id,'increase',['en','de','fr','it','es']]]);
  const sent=JSON.parse(requests[0].contents[0].parts[0].text);
  assert.deepEqual(sent.candidates,[{factId:input.facts[0].id,metrics:['increase','most_listings'],current:3,previous:2,change:1,percentageChange:50,daily:[1,0,1,0,0,0,1],featuredRecently:true}]);
  assert.deepEqual(Object.keys(sent).sort(),['candidates','metrics','week']);
  for(const restricted of ['restricted-','internal-board','Earlier','Fixture','fixture-company','https://'])assert.equal(JSON.stringify(sent).includes(restricted),false,restricted);
});
test('figures, a phrase without its claim, a false metric, unknown candidates and extra fields are rejected',async t=>{
  const answers={
    figure:item=>({...item,headlines:{...item.headlines,de:'Stellen legen um 35 zu'}}),
    'other digits':item=>({...item,headlines:{...item.headlines,fr:'Annonces en hausse de ٣'}}),
    'no claim':item=>({...item,headlines:{...item.headlines,en:'New listings on the board'}}),
    'missing language':item=>({...item,headlines:{en:item.headlines.en}}),
    'false metric':item=>({...item,metric:'decrease'}),
    'unknown candidate':item=>({...item,factId:'0'.repeat(32)}),
    'own figure':item=>({...item,activity:{current:900}}),
  };
  for(const [name,alter] of Object.entries(answers))await t.test(name,async t=>{
    const {db,input}=context(t),{editorial}=editorialFor(db,({candidates})=>({items:[alter(fakeWireItem(candidates[0]))]}));
    await assert.rejects(editorial.generateHiringWire(input),{code:'invalid_output'});
  });
  const {db,input}=context(t),{editorial}=editorialFor(db,({candidates})=>({items:[fakeWireItem(candidates[0]),fakeWireItem(candidates[0],'most_listings')]}));
  await assert.rejects(editorial.generateHiringWire(input),{code:'invalid_output'},'one item per company');
});
test('an item with a rejected phrase is left out while three others stand',async t=>{
  const {db,input}=context(t),[fact]=input.facts;
  const facts=['a','b','c','d'].map((id,i)=>({...fact,id:String(i).repeat(32),company:{...fact.company,id,name:`Company ${id}`}}));
  const answering=rejected=>editorialFor(db,({candidates})=>({items:candidates.map((candidate,i)=>{
    const item=fakeWireItem(candidate,'increase');return i<rejected?{...item,headlines:{...item.headlines,en:'Mass layoffs begin'}}:item;})})).editorial;
  assert.equal((await answering(1).generateHiringWire({...input,facts})).data.items.length,3);
  await assert.rejects(answering(2).generateHiringWire({...input,facts}),{code:'invalid_output'});
});
test('phrases are published with typographic apostrophes',async t=>{
  const {db,input}=context(t),{editorial}=editorialFor(db,({candidates})=>{const item=fakeWireItem(candidates[0]);return {items:[{...item,headlines:{...item.headlines,fr:"Plus d'annonces à l'affiche"}}]};});
  assert.equal((await editorial.generateHiringWire(input)).data.items[0].headlines.fr,'Plus d’annonces à l’affiche');
});
test('an unavailable client and an aborted task make no request',async t=>{
  const {db,input}=context(t);let called=0;
  const none=createHiringWireEditorial({client:null});
  assert.equal(none.available('hiring_wire'),false);await assert.rejects(none.generateHiringWire(input),{code:'dependency_unavailable'});
  const {editorial,ledger}=editorialFor(db,()=>{called++;return {};}),abort=new AbortController();abort.abort();
  await assert.rejects(editorial.generateHiringWire(input,{signal:abort.signal}),{code:'task_timeout'});assert.equal(called,0);
  ledger.halt(GEMINI_PROVIDER,'provider_auth');
  assert.equal(editorial.available('hiring_wire'),false);await assert.rejects(editorial.generateHiringWire(input),{code:'dependency_unavailable'});assert.equal(called,0);
});
test('provider failures become an unavailable dependency, not an editorial defect',async t=>{
  const {db,input}=context(t),{editorial}=editorialFor(db,()=>{throw providerError(503,'UNAVAILABLE');});
  await assert.rejects(editorial.generateHiringWire(input),{code:'dependency_unavailable'});
});
test('the receipt names the configured Wire model or the edition is rejected',async t=>{
  const {input}=context(t),data={items:[fakeWireItem({factId:input.facts[0].id,metrics:input.facts[0].metrics})]};
  const answering=model=>createHiringWireEditorial({client:{available:()=>true,modelFor:()=>FAKE_MODEL,call:async()=>({data,model})}});
  await assert.rejects(answering('another-model').generateHiringWire(input),{code:'invalid_output'});
  assert.equal((await answering(FAKE_MODEL).generateHiringWire(input)).execution.model,FAKE_MODEL);
});
