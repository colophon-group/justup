// Hiring Wire service owner: immutable snapshots, internal queue/publication and
// privacy integration. Server CI lane, isolated SQLite, under two seconds.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createTasks } from './tasks.mjs';
import { createRunner } from './runner.mjs';
import { createHiringWireService,WIRE_OWNER } from './hiring-wire.mjs';
import { applySchema } from './schema.mjs';
import { fakeWireItem,providerError } from './model-fake.mjs';
import { AT,END,fakeWireEditorial,wireFixture } from './hiring-wire-fixtures.mjs';

const first=({candidates})=>({items:[fakeWireItem(candidates[0])]});
async function setup(t,{decide,available,source,config}={}) {
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());applySchema(db);let at=AT,reads=0,snapshot=wireFixture();
  const tasks=createTasks({db,now:()=>at});
  const editorial=await fakeWireEditorial(db,decide,{available});
  const service=createHiringWireService({db,tasks,now:()=>at,source:source??{authoritative:true,version:'wire-history-v1',readSnapshot:async()=>{reads++;return snapshot;}},editorial,config});
  const runner=createRunner({tasks,handlers:{hiring_wire:service.runTask},workerId:'wire-test'});
  return {db,tasks,service,runner,setNow:value=>at=value,replaceSnapshot:value=>snapshot=value,reads:()=>reads,calls:editorial.attempts};
}
const read=service=>service.publicRoute({method:'GET',path:'/hiring-wire'}).body;

test('weekly queue publishes one immutable edition and exposes only approved aggregates',async t=>{
  const {service,runner,tasks,db,calls}=await setup(t),task=service.enqueuePeriod(END);
  assert.equal(read(service).state,'unavailable');assert.equal(service.capabilities().hiringWire,false);
  assert.equal(service.enqueuePeriod(END).id,task.id);assert.equal(task.ownerId,WIRE_OWNER);
  assert.equal(await runner.runOnce(),true);assert.equal(tasks.get(WIRE_OWNER,task.id).status,'succeeded');
  const edition=read(service).edition;
  assert.equal(edition.expiresAt,'2026-11-16T00:00:00.000Z');
  assert.deepEqual(edition.items,[{company:{id:'fixture-company',name:'Fixture Engineering',url:'https://example.com/'},scope:'Comparable career pages',
    headlines:{en:'Listing activity picks up',de:'Stellenaktivität nimmt zu',fr:'Les annonces accélèrent',it:'L’attività degli annunci accelera',es:'Aumentan las nuevas ofertas'},
    activity:{current:3,previous:2,change:1,percentageChange:50,daily:[1,0,1,0,0,0,1]}}]);
  assert.equal(JSON.parse(db.prepare('SELECT selection_json FROM hiring_wire_editions').get().selection_json).items[0].metric,'increase');
  assert.equal(service.capabilities().hiringWire,true);
  for(const restricted of ['restricted-old','restricted-new','internal-board','coverage','metric','executionId','account','query','body'])assert.equal(JSON.stringify(edition).includes(restricted),false);
  assert.equal(service.publicRoute({method:'GET',path:'/hiring-wire/editions/2026-11-02'}).body.state,'published');
  assert.equal(service.enqueuePeriod(END).id,task.id);assert.equal(await runner.runOnce(),false);assert.equal(calls(),1);
  assert.throws(()=>db.prepare("UPDATE hiring_wire_editions SET public_json='{}'").run(),/immutable/);
  assert.throws(()=>db.prepare("UPDATE hiring_wire_editions SET snapshot_json='{}'").run(),/immutable/);
  assert.equal(service.taskResult(task),undefined);
});
test('a company removed on request is in no new edition, whenever it is removed',async t=>{
  const fixture=wireFixture(),two={...fixture,companies:[...fixture.companies,{id:'gone',name:'Gone Company',url:'https://gone.example.com/'}],
    scopes:[...fixture.scopes,{...fixture.scopes[0],id:'gone-board',companyId:'gone'}],postings:[...fixture.postings,...fixture.postings.map(p=>({...p,id:`gone-${p.id}`,scopeId:'gone-board'}))]};
  // Before the snapshot, between it and the editorial call that publishes, and during that call.
  for(const when of ['before','between','during']) {
    const asked=[];let f;
    const remove=()=>f.db.prepare("INSERT OR IGNORE INTO justup_removals VALUES('company','gone',?)").run(AT);
    f=await setup(t,{decide:({candidates})=>{
      asked.push(candidates.length);
      if(when==='during')remove();
      if(when==='between'&&!f.db.prepare('SELECT count(*) AS n FROM justup_removals').get().n)throw providerError(500);
      return {items:candidates.map(candidate=>fakeWireItem(candidate))};
    }});
    f.replaceSnapshot(two);if(when==='before')remove();
    f.service.enqueuePeriod(END);await f.runner.runOnce();
    if(when!=='before') {
      assert.equal(read(f.service).state,'unavailable',when);assert.equal(asked[0],2,when);
      if(when==='between')remove();
      f.setNow(AT+600_000);f.service.enqueuePeriod(END);await f.runner.runOnce();
    }
    const answer=read(f.service);assert.equal(answer.state,'published',when);assert.equal(asked.at(-1),1,when);
    assert.deepEqual(answer.edition.items.map(item=>item.company.id),['fixture-company'],when);
    assert.equal(JSON.stringify(f.db.prepare('SELECT snapshot_json FROM hiring_wire_editions').all()).includes('Gone'),when!=='before');
  }
});
test('a failed editorial attempt retries frozen facts despite a changed source',async t=>{
  const {service,runner,tasks,reads,db,replaceSnapshot}=await setup(t,{decide:(context,attempt)=>{
    if(attempt===1)throw providerError(500,'api_error','private provider message');
    return first(context);
  }});
  const failed=service.enqueuePeriod(END);await runner.runOnce();
  assert.equal(tasks.get(WIRE_OWNER,failed.id).status,'failed');assert.equal(read(service).edition,null);assert.equal(reads(),1);
  const frozen=db.prepare('SELECT snapshot_sha256 FROM hiring_wire_editions').get().snapshot_sha256;
  const changed=wireFixture();changed.snapshotId='changed-source';changed.postings=[];replaceSnapshot(changed);
  assert.throws(()=>db.prepare("UPDATE hiring_wire_editions SET period_id='2026-10-26'").run(),/immutable/);
  const retry=service.enqueuePeriod(END);assert.notEqual(retry.id,failed.id);assert.equal(service.enqueuePeriod(END).id,retry.id);
  await runner.runOnce();assert.equal(tasks.get(WIRE_OWNER,retry.id).status,'succeeded');assert.equal(reads(),1);
  assert.equal(read(service).edition.items[0].activity.current,3);
  assert.equal(db.prepare('SELECT snapshot_sha256 FROM hiring_wire_editions').get().snapshot_sha256,frozen);
  assert.deepEqual(db.prepare('SELECT outcome FROM hiring_wire_executions ORDER BY started_at,id').all().map(x=>x.outcome).sort(),['failed','published']);
});
test('a publication failure rolls back queue success and can retry the same edition',async t=>{
  const {service,runner,tasks,db,calls}=await setup(t);const original=tasks.complete;let fail=true;
  tasks.complete=(...args)=>fail?false:original(...args);
  const first=service.enqueuePeriod(END);await runner.runOnce();
  assert.equal(read(service).state,'unavailable');assert.equal(db.prepare('SELECT status FROM hiring_wire_editions').get().status,'pending');
  // Simulate the runner's expired-lease recovery after the failed final commit.
  fail=false;tasks.complete(first.id,tasks.get(WIRE_OWNER,first.id).leaseToken,{status:'failed',errorCode:'task_interrupted'});
  service.enqueuePeriod(END);await runner.runOnce();assert.equal(read(service).state,'published');
  assert.equal(calls(),1,'the paid answer is kept');
});
test('lease cancellation before completion cannot publish late model output',async t=>{
  let taskId,tasks;const setupResult=await setup(t,{decide:context=>{
    tasks.cancel(WIRE_OWNER,taskId);return first(context);
  }});tasks=setupResult.tasks;const {service,runner}=setupResult;
  taskId=service.enqueuePeriod(END).id;await runner.runOnce();assert.equal(read(service).edition,null);assert.equal(tasks.get(WIRE_OWNER,taskId).status,'cancelled');
});
test('a preempted edition stops paying after five calls, and an answer that beat the preemption is kept',async t=>{
  const preempt=()=>Object.assign(new Error('preempted'),{code:'task_preempted'});
  for(const answered of [false,true])await t.test(String(answered),async t=>{
    let abort;
    const {service,tasks,calls}=await setup(t,{decide:context=>{if(!answered){abort.abort(preempt());throw preempt();}return first(context);}});
    service.enqueuePeriod(END);const task=tasks.claim({workerId:'preempted',place:'background'});
    const complete=tasks.complete;let outcome;
    if(answered)tasks.complete=()=>{throw Object.assign(new Error('late'),{code:'revision_conflict'});};
    for(let i=0;i<8;i++){abort=new AbortController();outcome=await service.runTask(task,{signal:abort.signal});}
    assert.equal(calls(),answered?1:5);assert.equal(read(service).state,'unavailable');
    if(!answered){assert.deepEqual(outcome,{status:'failed',errorCode:'dependency_unavailable'});return;}
    tasks.complete=complete;abort=new AbortController();
    assert.equal((await service.runTask(task,{signal:abort.signal})).status,'succeeded');assert.equal(calls(),1);
  });
});
test('missing history, an unavailable model and unapproved outputs keep publication closed',async t=>{
  for(const mode of ['no-history','sparse','no-model','fabricated','figure']) {
    await t.test(mode,async t=>{
      const snapshot=wireFixture();if(mode==='sparse')snapshot.scopes[0].coverage=[];
      const {service,runner,tasks}=await setup(t,{source:{authoritative:mode!=='no-history',version:'wire-history-v1',readSnapshot:async()=>snapshot},available:mode!=='no-model',decide:context=>{
        const {items:[item]}=first(context);
        return {items:[mode==='figure'?{...item,headlines:{...item.headlines,it:'Trentacinque annunci, 35 in tutto'}}:{...item,activity:{current:900}}]};
      }});
      const task=service.enqueuePeriod(END);await runner.runOnce();assert.equal(read(service).state,'unavailable');assert.equal(tasks.get(WIRE_OWNER,task.id).status,'failed');
    });
  }
});
test('published reads need no owner while mutation and account task generation have no route',async t=>{
  const {service,tasks}=await setup(t);
  for(const method of ['POST','PUT','DELETE'])assert.equal(service.publicRoute({method,path:'/hiring-wire'}),null);
  assert.equal(service.publicRoute({method:'GET',path:'/hiring-wire/generate'}),null);
  assert.equal(service.publicRoute({method:'GET',path:'/hiring-wire/editions/2026-10-26'}).body.edition,null);
  assert.equal((await service.runTask({ownerId:'private-user',kind:'hiring_wire',payload:{periodEnd:END}})).status,'failed');
  const task=service.enqueuePeriod(END);assert.equal(tasks.get('private-user',task.id),null);
});
test('private deletion does not attach account state to editions and retention remains bounded',async t=>{
  const {service,runner,db,setNow}=await setup(t);service.enqueuePeriod(END);await runner.runOnce();
  service.deleteAccountData('deleted-user');assert.equal(read(service).state,'published');
  setNow(AT+31*86_400_000);service.cleanup();assert.equal(db.prepare('SELECT count(*) n FROM hiring_wire_executions').get().n,0);
  assert.equal(read(service).state,'unavailable');
  assert.equal(service.publicRoute({method:'GET',path:'/hiring-wire/editions/2026-11-02'}).body.state,'published');
});
test('an edition stays up through one failed week and gives way to the next one',async t=>{
  const {service,runner,tasks,setNow,replaceSnapshot}=await setup(t,{decide:(context,attempt)=>{
    if(attempt===2)throw providerError(500);
    return first(context);
  }});
  service.enqueuePeriod(END);await runner.runOnce();
  const next='2026-11-09T00:00:00.000Z',shift=value=>new Date(Date.parse(value)+7*86_400_000).toISOString();
  const later=JSON.parse(JSON.stringify(wireFixture()),(key,value)=>/^\d{4}-\d\d-\d\dT/u.test(value)&&key!=='trackedSince'?shift(value):value);
  replaceSnapshot(later);setNow(AT+7*86_400_000);
  const failed=service.enqueuePeriod(next);await runner.runOnce();
  assert.equal(tasks.get(WIRE_OWNER,failed.id).status,'failed');
  assert.equal(read(service).edition.id,'2026-11-02');assert.equal(service.capabilities().hiringWire,true);
  service.enqueuePeriod(next);await runner.runOnce();
  assert.equal(read(service).edition.id,'2026-11-09');
  setNow(Date.parse('2026-11-22T23:59:59.999Z'));assert.equal(read(service).state,'published');
  setNow(Date.parse('2026-11-23T00:00:00.000Z'));assert.equal(read(service).state,'unavailable');assert.equal(service.capabilities().hiringWire,false);
  assert.equal(service.publicRoute({method:'GET',path:'/hiring-wire/editions/2026-11-09'}).body.edition.expiresAt,'2026-11-23T00:00:00.000Z');
});
test('weekly continuity reads prior editions and retains the configured complete history budget',async t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());applySchema(db);let at=AT,featured=[];
  const tasks=createTasks({db,now:()=>at});
  const source={authoritative:true,version:'wire-history-v1',readSnapshot:async({periodEnd})=>{
    const snapshot=wireFixture(),offset=Date.parse(periodEnd)-Date.parse(END),shift=value=>new Date(Date.parse(value)+offset).toISOString();
    snapshot.snapshotId=`snapshot-${periodEnd.slice(0,10)}`;snapshot.asOf=periodEnd;snapshot.generatedAt=new Date(at).toISOString();
    snapshot.scopes[0].lastVerifiedAt=periodEnd;snapshot.scopes[0].coverage[0].start=shift(snapshot.scopes[0].coverage[0].start);snapshot.scopes[0].coverage[0].end=periodEnd;
    snapshot.postings=snapshot.postings.map(posting=>({...posting,id:`${posting.id}-${periodEnd.slice(0,10)}`,firstObserved:shift(posting.firstObserved)}));return snapshot;
  }};
  const editorial=await fakeWireEditorial(db,context=>{
    featured.push(context.candidates[0].featuredRecently);return first(context);
  });
  const service=createHiringWireService({db,tasks,source,editorial,now:()=>at,config:{retainedEditions:8}}),runner=createRunner({tasks,handlers:{hiring_wire:service.runTask},workerId:'history'});
  for(let i=0;i<9;i++){at=AT+i*7*86_400_000;service.enqueuePeriod(new Date(Date.parse(END)+i*7*86_400_000).toISOString());await runner.runOnce();}
  assert.deepEqual(featured,[false,...Array(8).fill(true)]);assert.equal(db.prepare("SELECT count(*) n FROM hiring_wire_editions WHERE status='published'").get().n,8);
  assert.equal(service.publicRoute({method:'GET',path:'/hiring-wire/editions/2026-11-02'}).body.state,'unavailable');
  assert.equal(read(service).edition.id,'2026-12-28');
});
test('continuous source outages still enforce attempt and pending-edition retention',async t=>{
  const {service,runner,db}=await setup(t,{source:{authoritative:false}});
  db.prepare("INSERT INTO hiring_wire_editions(period_id,period_end,status,created_at,publication_outcome) VALUES ('2025-01-06','2025-01-06T00:00:00.000Z','pending',?,'dependency_unavailable')").run(AT-31*86_400_000);
  const insert=db.prepare("INSERT INTO hiring_wire_executions(id,period_id,task_id,started_at,outcome) VALUES (?,'outage','fake-task',?,'failed')");
  for(let i=0;i<300;i++)insert.run(`outage-${i}`,AT-1000+i);
  service.enqueuePeriod(END);assert.equal(db.prepare("SELECT count(*) n FROM hiring_wire_editions WHERE period_id='2025-01-06'").get().n,0);
  await runner.runOnce();assert.equal(read(service).state,'unavailable');assert.equal(db.prepare('SELECT count(*) n FROM hiring_wire_executions').get().n,256);
});
