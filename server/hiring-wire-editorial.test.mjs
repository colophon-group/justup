// Hiring Wire protocol owner: least-privilege tool/session boundary, driven
// through the real model client over the fake Messages API. Server CI lane.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHiringWireService } from './hiring-wire.mjs';
import { compileWireSnapshot } from './hiring-wire-facts.mjs';
import { createHiringWireEditorial,createHiringWireToolSession,DEFAULT_SCRIPT,previewSelection } from './hiring-wire-editorial.mjs';
import { createFakeModelClient,FAKE_MODEL,providerError,toolUse } from './model-fake.mjs';
import { readModelLimits } from './anthropic.mjs';
import { createSpendLedger } from './spend-ledger.mjs';
import { AT,END,wireFixture } from './hiring-wire-fixtures.mjs';

function context(t) {
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());const service=createHiringWireService({db,now:()=>AT}),compiled=compileWireSnapshot(wireFixture(),{periodEnd:END,now:AT});
  return {db,input:{snapshot:{id:compiled.snapshot.snapshotId,sha256:compiled.snapshotSha256,asOf:END,factsVersion:compiled.factsVersion},facts:compiled.facts,previousEditions:[],workspace:service.workspace}};
}
function editorialFor(db,answer,{onRequest}={}) {
  const ledger=createSpendLedger({db,limits:{anthropic:readModelLimits({})}});
  return {ledger,editorial:createHiringWireEditorial({client:createFakeModelClient({ledger,answers:{hiring_wire:answer},onRequest})})};
}
test('the model can inspect aggregates and prior editions, maintain a durable recipe and execute it',async t=>{
  const {db,input}=context(t),requests=[];
  const {editorial}=editorialFor(db,(task,results)=>{
    const turn=new Set(results.map(r=>r.name));
    if(!turn.has('read_facts'))return toolUse([{name:'read_facts',input:{}},{name:'read_prior_editions',input:{}},{name:'read_selection_script',input:{}}]);
    if(!turn.has('replace_selection_script'))return toolUse([{name:'replace_selection_script',input:{expectedRevision:results.find(r=>r.name==='read_selection_script').result.revision,script:{...DEFAULT_SCRIPT,minCurrent:2,maxItems:1,sort:'most_activity'}}}]);
    if(!turn.has('preview_selection'))return toolUse([{name:'preview_selection',input:{}}]);
    return {snapshotId:task.snapshot.id,items:results.find(r=>r.name==='preview_selection').result};
  },{onRequest:request=>requests.push(request)});
  const result=await editorial.generateHiringWire(input);
  assert.equal(result.execution.toolCalls,5);assert.equal(result.execution.model,FAKE_MODEL);assert.equal(input.workspace.read().script.minCurrent,2);
  assert.deepEqual(result.data.items,previewSelection(input.workspace.read().script,input.facts,[]));
  assert.equal(requests.length,4);
  const sent=JSON.stringify(requests);assert.equal(sent.includes('restricted-'),false);assert.equal(sent.includes('internal-board'),false);
  assert.deepEqual(requests[0].tools.map(tool=>tool.name),['read_facts','read_prior_editions','read_selection_script','replace_selection_script','preview_selection']);
});
test('prior selections change the executed recipe outcome',async t=>{
  const {input}=context(t),prior=[{items:[{company:input.facts[0].company}]}];
  assert.deepEqual(previewSelection(DEFAULT_SCRIPT,input.facts,prior),[]);
  assert.equal(previewSelection({...DEFAULT_SCRIPT,excludeRecent:false},input.facts,prior).length,1);
});
test('unknown tools, extra arguments, excess calls and wrong final claims are rejected',async t=>{
  for(const answer of [
    ()=>toolUse([{name:'exec',input:{command:'cat /auth'}}]),
    ()=>toolUse([{name:'read_facts',input:{path:'/private/database'}}]),
    ()=>toolUse(Array.from({length:13},()=>({name:'read_selection_script',input:{}}))),
    task=>({snapshotId:task.snapshot.id,items:[],headline:'invented'}),
    ()=>({snapshotId:'another-snapshot',items:[{factId:'unknown',angle:'counts'}]})
  ]) {const {db,input}=context(t),{editorial}=editorialFor(db,answer);await assert.rejects(editorial.generateHiringWire(input),{code:'invalid_output'});}
});
test('an unavailable client and an aborted session cannot execute editorial work',async t=>{
  const {db,input}=context(t);let called=0;
  const none=createHiringWireEditorial({client:null});
  assert.equal(none.available('hiring_wire'),false);await assert.rejects(none.generateHiringWire(input),{code:'dependency_unavailable'});
  const {editorial,ledger}=editorialFor(db,()=>{called++;return toolUse([{name:'read_facts',input:{}}]);}),abort=new AbortController();abort.abort();
  await assert.rejects(editorial.generateHiringWire(input,{signal:abort.signal}),{code:'task_timeout'});assert.equal(called,0);
  ledger.halt('anthropic','provider_auth');
  assert.equal(editorial.available('hiring_wire'),false);await assert.rejects(editorial.generateHiringWire(input),{code:'dependency_unavailable'});assert.equal(called,0);
});
test('provider failures become an unavailable dependency, not an editorial defect',async t=>{
  const {db,input}=context(t),{editorial}=editorialFor(db,()=>{throw providerError(529,'overloaded_error');});
  await assert.rejects(editorial.generateHiringWire(input),{code:'dependency_unavailable'});
});
test('expired tool sessions and more than twelve calls cannot continue',t=>{
  const {input}=context(t);let at=0;
  const session=createHiringWireToolSession(input,{executionId:'deadline',clock:()=>at});
  at=90_000;assert.throws(()=>session.call({id:'late',name:'read_facts',arguments:{}}),{code:'task_timeout'});
  const limited=createHiringWireToolSession(input,{executionId:'calls'});
  for(let i=0;i<12;i++)limited.call({id:`call-${i}`,name:'read_selection_script',arguments:{}});
  assert.throws(()=>limited.call({id:'call-13',name:'read_facts',arguments:{}}),{code:'invalid_output'});
});
test('the receipt names the configured Wire model or the edition is rejected',async t=>{
  const {db,input}=context(t),{editorial}=editorialFor(db,task=>({snapshotId:task.snapshot.id,items:[]}));
  assert.equal(editorial.model(),FAKE_MODEL);
  const answer={snapshotId:input.snapshot.id,items:[{factId:input.facts[0].id,angle:'counts'}]};
  const stray=createHiringWireEditorial({client:{available:()=>true,modelFor:()=>FAKE_MODEL,call:async()=>({data:answer,model:'another-model'})}});
  await assert.rejects(stray.generateHiringWire(input),{code:'invalid_output'});
  const same=createHiringWireEditorial({client:{available:()=>true,modelFor:()=>FAKE_MODEL,call:async()=>({data:answer,model:FAKE_MODEL})}});
  assert.equal((await same.generateHiringWire(context(t).input)).execution.model,FAKE_MODEL);
});
