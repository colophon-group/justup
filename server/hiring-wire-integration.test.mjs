// Weekly integration contracts: real SQLite, editorial and model client, fixed
// synthetic source and the fake Gemini API only. Server CI lane; no provider calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTasks, WIRE_PAUSE_MS } from './tasks.mjs';
import { createRunner } from './runner.mjs';
import { createHiringWireApi,createHiringWireRunner,hiringWirePeriodEnd } from './hiring-wire-integration.mjs';
import { SOURCE_COVERAGE_VERSION } from './source-coverage.mjs';
import { AT,END,wireFixture } from './hiring-wire-fixtures.mjs';
import { createFakeModelClient,fakeWireItem,providerError } from './model-fake.mjs';
import { GEMINI_PROVIDER,readModelLimits } from './gemini.mjs';
import { createSpendLedger } from './spend-ledger.mjs';
import { applySchema } from './schema.mjs';
import { ensureOwner } from './fixtures/owners.mjs';

const model={enabled:true};
const sourceCoverage={directory:'/protected/history',sourceVersion:SOURCE_COVERAGE_VERSION};
const published=api=>api.publicRoute({method:'GET',path:'/hiring-wire'}).body;
function state(t,{path=':memory:',at=AT}={}) {
  const db=new DatabaseSync(path);t.after(()=>{try{db.close();}catch{}});
  if(!db.prepare('PRAGMA user_version').get().user_version)applySchema(db);
  let instant=at;const now=()=>instant,tasks=createTasks({db,now});
  return {db,tasks,now,setNow:value=>instant=value};
}
// calls counts editorial calls; decide(input, {signal}) returns the selection
// from the model's input, or throws providerError(...).
function fakes({snapshot=()=>{const value=wireFixture();value.sourceVersion=SOURCE_COVERAGE_VERSION;return value;},decide,hasSnapshot=async()=>true,client=true}={}) {
  let reads=0,calls=0;
  const answer=(input,options)=>{calls++;return decide?decide(input,options):{items:[fakeWireItem(input.candidates[0])]};};
  return {reads:()=>reads,calls:()=>calls,
    client:db=>client?createFakeModelClient({ledger:createSpendLedger({db,limits:{[GEMINI_PROVIDER]:readModelLimits({})},openedAt:()=>null}),answers:{hiring_wire:answer}}):null,
    factories:{source:()=>({authoritative:true,version:SOURCE_COVERAGE_VERSION,hasSnapshot,readSnapshot:async()=>{reads++;return snapshot();}})}};
}
async function composition(s,fake,extra={}) {
  const wire=await createHiringWireRunner({...s,hiringWire:model,sourceCoverage,client:fake.client(s.db),factories:fake.factories,...extra});
  const runner=createRunner({tasks:s.tasks,handlers:{hiring_wire:wire.runTask},beforeClaim:wire.beforeClaim,workerId:'weekly-test',pollMs:10});
  return {wire,runner,api:createHiringWireApi({db:s.db,now:s.now})};
}

test('UTC schedule uses the most recent fixed Monday without local-time drift',()=>{
  assert.equal(hiringWirePeriodEnd(Date.parse('2026-11-01T23:59:59.999Z')),'2026-10-26T00:00:00.000Z');
  assert.equal(hiringWirePeriodEnd(Date.parse(END)),END);
  assert.equal(hiringWirePeriodEnd(Date.parse('2026-11-08T23:59:59.999Z')),END);
});
test('queue source selection binds explicit v2 and rejects a different returned source version',async t=>{
  for(const wrongSnapshot of [false,true])await t.test(String(wrongSnapshot),async t=>{
    const s=state(t),fake=fakes(),selected={...sourceCoverage,sourceVersion:'jobseek-coverage-v2'};
    fake.factories.source=options=>{
      assert.deepEqual(options,selected);
      return {authoritative:true,version:options.sourceVersion,readSnapshot:async()=>{
        const value=wireFixture();value.sourceVersion=wrongSnapshot?SOURCE_COVERAGE_VERSION:options.sourceVersion;
        if(!wrongSnapshot){value.schemaVersion=2;for(const scope of value.scopes)scope.publicLink=null;}
        return value;
      }};
    };
    const {runner,api}=await composition(s,fake,{sourceCoverage:selected});
    await runner.runOnce();
    assert.equal(published(api).state,wrongSnapshot?'unavailable':'published');
    assert.equal(fake.calls(),wrongSnapshot?0:1);
  });
  const s=state(t),fake=fakes();
  await assert.rejects(composition(s,fake,{sourceCoverage:{...sourceCoverage,sourceVersion:'jobseek-coverage-v2'}}),TypeError);
});
test('default disabled runner schedules nothing and public reader ignores private configuration',async t=>{
  const s=state(t),deps={db:s.db,now:s.now};
  for(const key of ['hiringWire','sourceCoverage','client'])Object.defineProperty(deps,key,{get(){throw Error('private configuration read');}});
  const api=createHiringWireApi(deps),wire=await createHiringWireRunner(s);
  assert.deepEqual(await wire.beforeClaim(),{state:'disabled'});assert.equal(published(api).state,'unavailable');
  assert.deepEqual(Object.keys(api).sort(),['capabilities','publicRoute']);
  assert.equal(s.db.prepare('SELECT count(*) n FROM justup_tasks').get().n,0);
});
test('enabled weekly path publishes synthetic facts once across SQLite restart and expiry',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'wire-integration-'));t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const path=join(directory,'weekly.sqlite'),s=state(t,{path}),fake=fakes();
  const {runner,wire,api}=await composition(s,fake);
  assert.equal(await runner.runOnce(),true);assert.equal(published(api).edition.items[0].activity.current,3);
  assert.equal(fake.reads(),1);assert.equal(fake.calls(),1);
  for(let i=0;i<20;i++)assert.equal((await wire.beforeClaim()).state,'published');
  assert.equal(s.db.prepare('SELECT count(*) n FROM justup_tasks').get().n,1);
  s.db.close();
  const restarted=state(t,{path}),next=await composition(restarted,fake);
  assert.equal(await next.runner.runOnce(),false);assert.equal(fake.calls(),1);
  assert.equal(published(next.api).state,'published');
  restarted.setNow(Date.parse(END)+14*86_400_000);
  assert.equal(published(next.api).state,'unavailable');
  assert.equal(next.api.publicRoute({method:'GET',path:'/hiring-wire/editions/2026-11-02'}).body.state,'published');
  for(const method of ['POST','PUT','DELETE'])assert.equal(next.api.publicRoute({method,path:'/hiring-wire'}),null);
});
test('an unconfigured source reserves no publication attempt',async t=>{
  const s=state(t),fake=fakes(),{runner,wire,api}=await composition(s,fake,{sourceCoverage:undefined});
  assert.equal(await runner.runOnce(),false);assert.equal(published(api).state,'unavailable');
  assert.deepEqual(await wire.beforeClaim(),{state:'source_unconfigured'});
  assert.equal(s.db.prepare('SELECT count(*) n FROM justup_tasks').get().n,0);
  assert.equal(fake.calls(),0);assert.equal(fake.reads(),0);
});
test('a source delivered late on Monday publishes after durable bounded polling',async t=>{
  const s=state(t),exportedAt=Date.parse(END)+22*3_600_000;
  let ready=false,probes=0;
  const fake=fakes({
    hasSnapshot:async input=>{assert.deepEqual(input,{periodEnd:END});probes++;return ready;},
    snapshot:()=>({...wireFixture(),sourceVersion:SOURCE_COVERAGE_VERSION,generatedAt:new Date(exportedAt).toISOString()}),
  });
  const initial=await composition(s,fake);
  assert.equal(await initial.runner.runOnce(),false);
  ensureOwner(s.db,'fixture-foreground');
  const foreground=s.tasks.enqueue({ownerId:'fixture-foreground',kind:'search_intent',requestKey:'ready-query',payload:{}});
  const shared=createRunner({tasks:s.tasks,handlers:{search_intent:async()=>({status:'succeeded',output:{ready:true}})},beforeClaim:initial.wire.beforeClaim});
  assert.equal(await shared.runOnce(),true);
  assert.equal(s.tasks.get('fixture-foreground',foreground.id).status,'succeeded');
  for(let i=0;i<100;i++)assert.equal((await initial.wire.beforeClaim()).state,'awaiting_source');
  assert.equal(probes,1);assert.equal(fake.reads(),0);assert.equal(fake.calls(),0);
  assert.equal(s.db.prepare('SELECT attempts FROM hiring_wire_schedule').get().attempts,0);
  s.setNow(exportedAt+60_000);ready=true;
  const resumed=await composition(s,fake);
  assert.equal(await resumed.runner.runOnce(),true);
  assert.equal(published(resumed.api).state,'published');
  assert.equal(s.db.prepare('SELECT attempts FROM hiring_wire_schedule').get().attempts,1);
  assert.equal(probes,2);assert.equal(fake.reads(),1);assert.equal(fake.calls(),1);
});
test('dependency retries use the frozen snapshot and stop after bounded backoff',async t=>{
  const s=state(t);
  let probes=0;
  const fake=fakes({
    hasSnapshot:async()=>++probes===1,
    decide:()=>{throw providerError(503,'api_error','Synthetic outage.');},
  });
  const {runner,wire,api}=await composition(s,fake);
  await runner.runOnce();assert.equal(published(api).state,'unavailable');
  assert.equal((await wire.beforeClaim()).state,'dependency_unavailable');
  for(let i=0;i<100;i++)await wire.beforeClaim();
  assert.equal(s.db.prepare('SELECT count(*) n FROM justup_tasks').get().n,1);
  s.setNow(AT+15*60_000);await runner.runOnce();await wire.beforeClaim();
  s.setNow(AT+15*60_000+2*60*60_000);await runner.runOnce();await wire.beforeClaim();
  s.setNow(AT+86_400_000);for(let i=0;i<100;i++)await wire.beforeClaim();
  assert.equal(s.db.prepare('SELECT count(*) n FROM justup_tasks').get().n,3);
  // Three attempts, each repeated once by the model client.
  assert.equal(fake.calls(),6);assert.equal(fake.reads(),1);assert.equal(probes,1);
});
test('a spent daily budget is no attempt, and the next day publishes',async t=>{
  // The app's day, with the part held back for the Wire, or the Wire's own limit is spent, or has too little left for one call.
  const cases={day:[['hiring_wire',150_000_000],['search_intent',700_000_000],['company_resolution',450_000_000]],workload:[['hiring_wire',500_000_000]]};
  for(const [name,spends] of Object.entries(cases))for(const left of [0,1000])await t.test(`${name} ${left}`,async t=>{
    const s=state(t);let calls=0;
    const ledger=createSpendLedger({db:s.db,now:s.now,limits:{[GEMINI_PROVIDER]:readModelLimits({})},openedAt:()=>null});
    spends.forEach(([workload,amount],i)=>{const spent=amount-(i?0:left);ledger.settle(ledger.reserve({provider:GEMINI_PROVIDER,workload,amountNanodollars:spent}).id,spent);});
    const client=createFakeModelClient({ledger,onRequest:()=>calls++});
    const first=await composition(s,fakes(),{client});
    await first.runner.runOnce();assert.equal((await first.wire.beforeClaim()).state,'model_budget_exhausted');
    const row=()=>({...s.db.prepare('SELECT attempts,next_attempt FROM hiring_wire_schedule').get()});
    assert.deepEqual(row(),{attempts:0,next_attempt:Date.parse(END)+86_400_000});
    s.setNow(Date.parse(END)+86_400_000-1);assert.equal(await first.runner.runOnce(),false);assert.equal(calls,0);
    s.setNow(Date.parse(END)+86_400_000);
    await first.runner.runOnce();assert.equal(published(first.api).state,'published');assert.equal(calls,1);assert.equal(row().attempts,1);
  });
});
test('a stale missing-file probe cannot move an enqueued edition back to waiting',async t=>{
  const s=state(t);
  let startProbe,finishProbe;
  const entered=new Promise(resolve=>{startProbe=resolve;});
  const missing=new Promise(resolve=>{finishProbe=resolve;});
  const first=await composition(s,fakes({hasSnapshot:async()=>{startProbe();return missing;}}));
  const second=await composition(s,fakes());
  const probing=first.wire.beforeClaim();
  await entered;
  try {assert.equal((await second.wire.beforeClaim()).state,'pending');}
  finally {finishProbe(false);}
  assert.equal((await probing).state,'queued');
  assert.equal(s.db.prepare('SELECT attempts FROM hiring_wire_schedule').get().attempts,1);
  assert.equal(s.db.prepare('SELECT count(*) n FROM justup_tasks').get().n,1);
});
test('a disappearing source does not let a terminal task reset the polling interval',async t=>{
  const s=state(t),missing=Object.assign(new Error(),{code:'dependency_unavailable'});
  let probes=0,ready=true;
  const fake=fakes({hasSnapshot:async()=>{probes++;return ready;},snapshot:()=>{throw missing;}});
  const {runner,wire}=await composition(s,fake);
  await runner.runOnce();ready=false;
  assert.equal((await wire.beforeClaim()).state,'dependency_unavailable');
  s.setNow(AT+15*60_000);
  assert.equal((await wire.beforeClaim()).state,'awaiting_source');
  for(let i=0;i<100;i++)assert.equal((await wire.beforeClaim()).state,'awaiting_source');
  assert.equal(probes,2);
  assert.equal(s.db.prepare('SELECT attempts FROM hiring_wire_schedule').get().attempts,1);
  assert.equal(fake.reads(),1);assert.equal(fake.calls(),0);
  s.setNow(Date.parse(END)+2*86_400_000+1);
  assert.equal((await wire.beforeClaim()).state,'publication_window_closed');
  assert.equal(probes,2);
});
test('without a model client the edition waits on the dependency and makes no editorial call',async t=>{
  const s=state(t),fake=fakes({client:false});
  const {runner,wire,api}=await composition(s,fake);
  await runner.runOnce();assert.equal((await wire.beforeClaim()).state,'dependency_unavailable');
  assert.equal(published(api).state,'unavailable');assert.equal(fake.reads(),1);assert.equal(fake.calls(),0);
});
test('invalid facts and rejected editorial output repeat within the attempt limit and publish nothing',async t=>{
  for(const mode of ['facts','quality'])await t.test(mode,async t=>{
    const s=state(t),fake=fakes(mode==='facts'?{snapshot:()=>({...wireFixture(),sourceVersion:SOURCE_COVERAGE_VERSION,privateQuery:'forbidden'})}:{decide:({candidates:[candidate]})=>({items:[{...fakeWireItem(candidate),metric:'steady'}]})});
    const {runner,wire,api}=await composition(s,fake);await runner.runOnce();
    assert.equal((await wire.beforeClaim()).state,'invalid_output');
    for(const wait of [15*60_000,3*60*60_000,86_400_000]){s.setNow(AT+wait);await runner.runOnce();for(let i=0;i<20;i++)await wire.beforeClaim();}
    assert.equal(s.db.prepare('SELECT count(*) n FROM justup_tasks').get().n,3);assert.equal(published(api).state,'unavailable');
    assert.equal(fake.calls(),mode==='facts'?0:3);
  });
});
test('scheduler restart rediscovers an enqueued task if its durable reference write was interrupted',async t=>{
  const s=state(t),fake=fakes(),first=await composition(s,fake);
  await first.wire.beforeClaim();const task=s.db.prepare('SELECT id FROM justup_tasks').get().id;
  s.db.prepare("UPDATE hiring_wire_schedule SET task_id=NULL,attempts=0,outcome='pending'").run();
  const restarted=await composition(s,fake);await restarted.wire.beforeClaim();
  assert.equal(s.db.prepare('SELECT count(*) n FROM justup_tasks').get().n,1);
  assert.equal(s.db.prepare('SELECT task_id FROM hiring_wire_schedule').get().task_id,task);
  await restarted.runner.runOnce();assert.equal(fake.calls(),1);
});
test('writing the schedule reference and queue task is atomic',async t=>{
  const s=state(t),fake=fakes(),{wire}=await composition(s,fake);
  s.db.exec(`CREATE TRIGGER reject_wire_schedule_reference BEFORE UPDATE OF task_id ON hiring_wire_schedule
    WHEN NEW.task_id IS NOT NULL BEGIN SELECT RAISE(ABORT,'injected reference failure'); END;`);
  await assert.rejects(wire.beforeClaim(),/injected reference failure/);
  assert.equal(s.db.prepare('SELECT count(*) n FROM justup_tasks').get().n,0);
  assert.equal(s.db.prepare('SELECT attempts FROM hiring_wire_schedule').get().attempts,0);
  s.db.exec('DROP TRIGGER reject_wire_schedule_reference');
  assert.equal((await wire.beforeClaim()).state,'pending');
  assert.equal(s.db.prepare('SELECT count(*) n FROM justup_tasks').get().n,1);
});
test('configuration pins source version and rejects extra keys or caller-selected modules',async t=>{
  const s=state(t);
  for(const extra of [{hiringWire:{...model,buildIdentity:'d'.repeat(64)}},{hiringWire:{enabled:'yes'}},{factories:{transport:()=>({})}},{sourceCoverage:{...sourceCoverage,sourceVersion:'caller-version'}},
    {sourceCoverage:{...sourceCoverage,directory:'/protected/../other'}},{sourceCoverage:{...sourceCoverage,module:'/tmp/caller.mjs'}}]) {
    await assert.rejects(createHiringWireRunner({...s,hiringWire:model,sourceCoverage,...extra}),TypeError);
  }
});
test('a weekly editorial runs beside a paid search and is not interrupted by it',async t=>{
  const s=state(t);let started,finish;
  const active=new Promise(resolve=>started=resolve);
  const fake=fakes({decide:async(context,{signal})=>{
    started();await new Promise(resolve=>finish=resolve);assert.equal(signal.aborted,false);
    return {items:[fakeWireItem(context.candidates[0])]};
  }});
  const {wire,api}=await composition(s,fake),runner=createRunner({tasks:s.tasks,beforeClaim:wire.beforeClaim,pollMs:10,handlers:{
    hiring_wire:wire.runTask,search_intent:()=>({status:'succeeded'})
  }});
  const pending=runner.runPlace('background');await active;
  ensureOwner(s.db,'account');
  const foreground=s.tasks.enqueue({ownerId:'account',kind:'search_intent',requestKey:'interactive',admission:{networkKey:'k',access:'paid'},payload:{}});
  assert.equal(await runner.runPlace('reader'),true);assert.equal(s.tasks.get('account',foreground.id).status,'succeeded');
  finish();assert.equal(await pending,true);
  assert.equal(published(api).state,'published');assert.equal(fake.calls(),1);
  assert.equal(s.db.prepare("SELECT count(*) n FROM justup_tasks WHERE kind='hiring_wire'").get().n,1);
});
test('preempted weekly editorial settles, publishes nothing, then resumes the same task after company research',async t=>{
  const s=state(t);let started,turn=0,settled=false;
  const active=new Promise(resolve=>started=resolve);
  const fake=fakes({decide:async(context,{signal})=>{
    if(++turn===1) {
      started();await new Promise((_,reject)=>signal.addEventListener('abort',()=>{settled=true;reject(Error('aborted'));},{once:true}));
    }
    return {items:[fakeWireItem(context.candidates[0])]};
  }});
  const {wire,api}=await composition(s,fake),runner=createRunner({tasks:s.tasks,beforeClaim:wire.beforeClaim,pollMs:10,handlers:{
    hiring_wire:wire.runTask,company_resolution:()=>{assert.equal(settled,true);return {status:'succeeded'};}
  }});
  const pending=runner.runPlace('background');await active;
  const wireId=s.db.prepare("SELECT id FROM justup_tasks WHERE kind='hiring_wire'").get().id;
  ensureOwner(s.db,'account');
  const company=s.tasks.enqueue({ownerId:'account',kind:'company_resolution',requestKey:'lookup',admission:{networkKey:'k',access:'paid'},payload:{}});
  await pending;
  assert.equal(s.tasks.get('__hiring_wire__',wireId).status,'pending');assert.equal(published(api).state,'unavailable');
  assert.equal(s.db.prepare('SELECT error_code FROM hiring_wire_executions').get().error_code,'task_preempted');
  await runner.runPlace('background');assert.equal(s.tasks.get('account',company.id).status,'succeeded');
  assert.equal(await runner.runPlace('background'),false,'the preempted edition waits');
  assert.equal(fake.calls(),1);
  s.setNow(AT+WIRE_PAUSE_MS);await runner.runPlace('background');assert.equal(published(api).state,'published');assert.equal(fake.calls(),2);
  assert.equal(s.db.prepare("SELECT count(*) n FROM justup_tasks WHERE kind='hiring_wire'").get().n,1);
});
test('a Wire task whose runner died is recovered after its lease and published',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'wire-expired-'));t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const path=join(directory,'queue.sqlite'),s=state(t,{path}),fake=fakes(),{wire}=await composition(s,fake);
  await wire.beforeClaim();const held=s.tasks.claim({workerId:'died',leaseMs:1000,place:'background'});
  s.db.close();
  const restarted=state(t,{path,at:AT+60_000}),next=await composition(restarted,fake);
  assert.equal(await next.runner.runOnce(),true);
  assert.equal(restarted.tasks.get('__hiring_wire__',held.id).status,'succeeded');assert.equal(published(next.api).state,'published');
});
