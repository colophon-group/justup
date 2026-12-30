// Lease/deadline tests for the provider-free bounded worker.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { realpathSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRunner, failureLine } from './runner.mjs';
import { DatabaseSync } from 'node:sqlite';
import { createTasks, WIRE_PAUSE_MS } from './tasks.mjs';
import { databaseFile } from './fixtures/database-file.mjs';
import { ensureOwner } from './fixtures/owners.mjs';
import { applySchema } from './schema.mjs';
const withOwners=(db,tasks)=>({...tasks,enqueue(args){if(typeof args?.ownerId==='string'&&args.ownerId)ensureOwner(db,args.ownerId);return tasks.enqueue(args);}});

function queue(kind='search_intent') {
  const record={id:'task',ownerId:'owner',kind,status:'pending',leaseToken:'lease',output:null};let claims=0,completions=0,beats=0;
  const tasks={claim({kinds}){claims++;if(record.status!=='pending'||!kinds.includes(kind))return null;record.status='running';return {...record};},heartbeat(){beats++;return record.status==='running';},complete(id,token,result){completions++;if(record.status!=='running'||token!==record.leaseToken)return false;Object.assign(record,result);return true;},get:()=>record,recover(){}};
  return {tasks,record,get claims(){return claims;},get completions(){return completions;},get beats(){return beats;}};
}
test('runner dispatches injected handler exactly once and does not claim concurrently',async()=>{
  const q=queue();let release,calls=0;const runner=createRunner({tasks:q.tasks,handlers:{search_intent:async(task,{signal})=>{calls++;assert.equal(signal.aborted,false);return new Promise(resolve=>release=resolve);}}});
  const pending=runner.runOnce();await Promise.resolve();assert.equal(await runner.runOnce(),false);release({status:'succeeded',output:{searchId:'s',revision:1}});assert.equal(await pending,true);assert.equal(await runner.runOnce(),false);assert.equal(calls,1);assert.equal(q.completions,1);
});
test('task deadline aborts handler and clears lease with a safe failure',async()=>{
  const q=queue();let signal;const runner=createRunner({tasks:q.tasks,taskTimeoutMs:20,settleMs:20,handlers:{search_intent:async(_,opts)=>{signal=opts.signal;return new Promise(()=>{});}}});
  assert.equal(await runner.runOnce(),true);assert.equal(signal.aborted,true);assert.equal(q.record.status,'failed');assert.equal(q.record.errorCode,'task_timeout');
});
test('handler exceptions and invalid terminal output become safe task failures',async()=>{
  for(const handler of [()=>{throw Error('private prompt');},()=>({status:'made_up'})]) {const q=queue();await createRunner({tasks:q.tasks,handlers:{search_intent:handler}}).runOnce();assert.equal(q.record.status,'failed');assert.ok(['task_failed','invalid_output'].includes(q.record.errorCode));assert.equal(JSON.stringify(q.record).includes('private'),false);}
});
test('atomic service completion is verified and never completed twice',async()=>{
  const q=queue();const output={searchId:'s',revision:1};const runner=createRunner({tasks:q.tasks,handlers:{search_intent:task=>{q.tasks.complete(task.id,task.leaseToken,{status:'succeeded',output});return {status:'succeeded',output,committed:true};}}});
  await runner.runOnce();assert.equal(q.record.status,'succeeded');assert.equal(q.completions,1);
});
test('deleting a running task prevents a late successful handler from recreating it',async()=>{
  const q=queue();let release;const runner=createRunner({tasks:q.tasks,handlers:{search_intent:()=>new Promise(resolve=>release=resolve)}}),pending=runner.runOnce();await Promise.resolve();q.record.status='deleted';release({status:'succeeded',output:{searchId:'s'}});await pending;assert.equal(q.record.status,'deleted');
});
// A queue of its own with one task of each given kind, and a handler that runs until `finish`, or until it is aborted.
function stopping(t,{kinds=['search_intent'],now=Date.now,...options}={}) {
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());applySchema(db);const tasks=withOwners(db,createTasks({db,now})),shutdown=new AbortController(),calls=[],codes=[];
  const queued=kinds.map((kind,index)=>tasks.enqueue({ownerId:`owner-${index}`,kind,requestKey:'one',payload:{}}));
  let begun;const started=new Promise(resolve=>{begun=resolve;});
  const handler=(task,{signal})=>new Promise((resolve,reject)=>{
    calls.push({kind:task.kind,signal,finish:resolve});if(calls.length===kinds.length)begun();
    signal.addEventListener('abort',()=>reject(Object.assign(new Error('aborted'),{code:'task_timeout'})),{once:true});
  });
  const runner=createRunner({tasks,pollMs:10,graceMs:30,settleMs:30,onMetric:({code})=>codes.push(code),handlers:Object.fromEntries(kinds.map(kind=>[kind,handler])),...options});
  return {tasks,shutdown,calls,codes,queued,started,runner,run:()=>runner.run({signal:shutdown.signal}),state:(index=0)=>tasks.get(`owner-${index}`,queued[index].id)};
}
test('a stopped runner keeps the answer that arrives in time and claims nothing more',async t=>{
  const s=stopping(t,{graceMs:5_000}),running=s.run();await s.started;s.shutdown.abort();
  const later=s.tasks.enqueue({ownerId:'later',kind:'search_intent',requestKey:'two',payload:{}});
  assert.equal(s.calls[0].signal.aborted,false);s.calls[0].finish({status:'succeeded',output:{searchId:'s',revision:1}});await running;
  assert.deepEqual([s.state().status,s.state().output,s.calls.length,s.codes],['succeeded',{searchId:'s',revision:1},1,['succeeded']]);
  assert.equal(s.tasks.get('later',later.id).status,'pending');
});
test('what does not end in time goes back to the queue from both places, with its attempt counted',async t=>{
  const s=stopping(t,{kinds:['search_intent','company_resolution']}),running=s.run();await s.started;s.shutdown.abort();await running;
  for(const index of [0,1])assert.deepEqual([s.state(index).status,s.state(index).attempts,s.state(index).errorCode,s.state(index).leaseToken],['pending',1,null,null]);
  assert.ok(s.calls.every(({signal})=>signal.reason.code==='runner_stopping'));assert.deepEqual(s.codes,['task_released','task_released']);
  // The next runner need not wait for the lease.
  assert.equal(s.tasks.claim({workerId:'next',kinds:['search_intent']}).attempts,2);
});
test('the third stop of one task ends it, and its listeners and the runner are told',async t=>{
  const finished=[],told=[],s=stopping(t,{kinds:['company_resolution'],graceMs:0,onTaskFinished:task=>finished.push(task.id)});s.tasks.onTerminalFailure('company_resolution',({errorCode})=>told.push(errorCode));
  for(const status of ['pending','pending','failed']){
    const stop=new AbortController(),before=s.calls.length,running=s.runner.run({signal:stop.signal});
    while(s.calls.length===before)await new Promise(resolve=>setTimeout(resolve,1));
    stop.abort();await running;assert.equal(s.state().status,status);
  }
  assert.deepEqual([s.state().errorCode,finished,told,s.codes],['task_interrupted',[s.queued[0].id],['task_interrupted'],['task_released','task_released','task_interrupted']]);
});
test('a second stop ends the grace at once',async t=>{
  const s=stopping(t,{graceMs:60_000}),running=s.run();await s.started;s.shutdown.abort();s.runner.stop();s.runner.stop();await running;
  assert.deepEqual([s.state().status,s.state().attempts],['pending',1]);
});
test('an idle runner stops at once',async t=>{
  const s=stopping(t,{kinds:[],pollMs:60_000,graceMs:60_000,handlers:{search_intent:()=>assert.fail('nothing is queued')}}),running=s.run();s.shutdown.abort();await running;assert.deepEqual(s.codes,[]);
});
test('a handler that ignores its abort keeps its lease, so nobody repeats it while it may still spend',async t=>{
  let at=1_000;const s=stopping(t,{now:()=>at,handlers:{search_intent:()=>new Promise(()=>{})}}),running=s.run();
  while(s.state().status!=='running')await new Promise(resolve=>setTimeout(resolve,1));
  s.shutdown.abort();await running;assert.equal(s.state().status,'running');
  at+=30_000;assert.equal(s.tasks.claim({workerId:'next',kinds:['search_intent']}).attempts,2);
});
test('an aborted handler that has ended its task is taken at its word, and a billing task is not repeated',async t=>{
  const ends=result=>(_,{signal})=>new Promise(resolve=>signal.addEventListener('abort',()=>resolve(result),{once:true}));
  for(const [kind,result,status] of [['search_intent',{status:'warning',output:{searchId:'s',proposalId:'p'}},'warning'],['billing_checkout',{status:'failed',errorCode:'task_interrupted'},'failed']]) {
    const s=stopping(t,{kinds:[kind],handlers:{[kind]:ends(result)}}),running=s.run();
    while(s.state().status!=='running')await new Promise(resolve=>setTimeout(resolve,1));
    s.shutdown.abort();await running;assert.deepEqual([s.state().status,s.state().errorCode],[status,result.errorCode??null]);
  }
});
test('fixed maintenance hook enqueues before a claim, once for both places',async t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());applySchema(db);ensureOwner(db,'owner');const tasks=createTasks({db}),order=[];
  const runner=createRunner({tasks,beforeClaim:()=>{
    tasks.enqueue({ownerId:'__hiring_wire__',kind:'hiring_wire',requestKey:'week',payload:{}});
    tasks.enqueue({ownerId:'owner',kind:'search_intent',requestKey:'search',admission:{networkKey:'k',access:'paid'},payload:{}});
  },handlers:{hiring_wire:()=>{order.push('wire');return {status:'succeeded'};},search_intent:()=>{order.push('search');return {status:'succeeded'};}}});
  await runner.runOnce();await runner.runOnce();assert.deepEqual(order,['search','wire']);
});
test('preemption cannot resurrect Wire when cancellation invalidated its lease',async t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());applySchema(db);ensureOwner(db,'owner');const tasks=createTasks({db});
  const wire=tasks.enqueue({ownerId:'__hiring_wire__',kind:'hiring_wire',requestKey:'week',payload:{}});
  const runner=createRunner({tasks,pollMs:10,handlers:{hiring_wire:async(_,{signal})=>{
    tasks.enqueue({ownerId:'owner',kind:'company_resolution',requestKey:'company',payload:{}});
    await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
    tasks.cancel(wire.ownerId,wire.id);return {status:'paused'};
  }}});
  await runner.runOnce();assert.equal(tasks.get(wire.ownerId,wire.id).status,'cancelled');
});
test('a started company lookup finishes when a search arrives, and the search runs next',async t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());applySchema(db);ensureOwner(db,'owner');const tasks=createTasks({db}),order=[];
  const company=tasks.enqueue({ownerId:'owner',kind:'company_resolution',requestKey:'company',payload:{}});
  let started,finish,aborted=false;
  const active=new Promise(resolve=>started=resolve);
  const runner=createRunner({tasks,pollMs:10,handlers:{
    company_resolution:async(_,{signal})=>{
      signal.addEventListener('abort',()=>{aborted=true;},{once:true});
      started();await new Promise(resolve=>finish=resolve);
      assert.equal(signal.aborted,false);
      order.push('company');return {status:'succeeded'};
    },search_intent:()=>{order.push('search');return {status:'succeeded'};},
  }});
  const running=runner.runOnce();await active;
  const search=tasks.enqueue({ownerId:'owner',kind:'search_intent',requestKey:'search',payload:{}});
  await new Promise(resolve=>setTimeout(resolve,40));
  assert.equal(aborted,false);
  finish();await running;
  assert.equal(aborted,false);
  assert.equal(tasks.get('owner',company.id).status,'succeeded');
  assert.equal(tasks.get('owner',company.id).attempts,1);
  assert.equal(await runner.runOnce(),true);
  assert.deepEqual(order,['company','search']);
  assert.equal(tasks.get('owner',search.id).status,'succeeded');
});
test('a waiting company lookup still preempts Wire, which yields and runs after it',async t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());applySchema(db);ensureOwner(db,'owner');let at=Date.now();const tasks=createTasks({db,now:()=>at}),order=[];
  const wire=tasks.enqueue({ownerId:'__hiring_wire__',kind:'hiring_wire',requestKey:'week',payload:{}});
  let started,attempt=0;const active=new Promise(resolve=>started=resolve);
  const runner=createRunner({tasks,pollMs:10,handlers:{
    hiring_wire:async(_,{signal})=>{
      if(++attempt>1){order.push('wire');return {status:'succeeded'};}
      started();await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
      assert.equal(signal.reason.code,'task_preempted');
      return {status:'paused',errorCode:'task_preempted'};
    },company_resolution:()=>{order.push('company');return {status:'succeeded'};},
  }});
  const running=runner.runOnce();await active;
  const company=tasks.enqueue({ownerId:'owner',kind:'company_resolution',requestKey:'company',payload:{}});
  await running;
  assert.equal(tasks.get(wire.ownerId,wire.id).status,'pending');
  assert.equal(tasks.get(wire.ownerId,wire.id).errorCode,'task_preempted');
  assert.equal(tasks.get(wire.ownerId,wire.id).attempts,0);
  await runner.runOnce();
  assert.equal(tasks.get('owner',company.id).status,'succeeded');
  at+=WIRE_PAUSE_MS;await runner.runOnce();
  assert.deepEqual(order,['company','wire']);
  assert.equal(tasks.get(wire.ownerId,wire.id).status,'succeeded');
});
test('a preempted Wire handler that ignores its abort keeps its lease instead of pausing',async t=>{
  let at=1_000;const db=new DatabaseSync(':memory:');t.after(()=>db.close());applySchema(db);ensureOwner(db,'owner');const tasks=createTasks({db,now:()=>at});
  const wire=tasks.enqueue({ownerId:'__hiring_wire__',kind:'hiring_wire',requestKey:'week',payload:{}});
  let started;const active=new Promise(resolve=>started=resolve);
  const runner=createRunner({tasks,pollMs:10,settleMs:30,handlers:{hiring_wire:()=>{started();return new Promise(()=>{});}}});
  const running=runner.runPlace('background');await active;
  tasks.enqueue({ownerId:'owner',kind:'company_resolution',requestKey:'company',payload:{}});
  await running;assert.equal(tasks.get(wire.ownerId,wire.id).status,'running');assert.equal(tasks.get(wire.ownerId,wire.id).errorCode,null);
  at+=30_000;assert.equal(tasks.claim({workerId:'next',place:'background'}).kind,'company_resolution');
});
test('a lookup and a paid search run side by side, and the lookup is not interrupted',async t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());applySchema(db);ensureOwner(db,'owner');const tasks=createTasks({db}),order=[];
  const company=tasks.enqueue({ownerId:'owner',kind:'company_resolution',requestKey:'company',payload:{}});
  let started,finish;const active=new Promise(resolve=>started=resolve);
  const runner=createRunner({tasks,pollMs:10,handlers:{
    company_resolution:async(_,{signal})=>{started();await new Promise(resolve=>finish=resolve);assert.equal(signal.aborted,false);order.push('company');return {status:'succeeded'};},
    search_intent:()=>{order.push('search');return {status:'succeeded'};},
  }});
  const lookup=runner.runPlace('background');await active;
  const search=tasks.enqueue({ownerId:'owner',kind:'search_intent',requestKey:'search',admission:{networkKey:'k',access:'paid'},payload:{}});
  assert.equal(await runner.runOnce(),true,'the reader place is free while the lookup runs');
  assert.equal(tasks.get('owner',search.id).status,'succeeded');assert.equal(tasks.get('owner',company.id).status,'running');
  finish();await lookup;
  assert.deepEqual(order,['search','company']);assert.equal(tasks.get('owner',company.id).status,'succeeded');
});
for(const [place,kind,ownerId] of [['background','hiring_wire','__hiring_wire__'],['billing','billing_checkout','buyer'],['reader','search_intent','owner']])test(`a timed-out ${place} task holds its place until its cancelled request settles`,async t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());applySchema(db);ensureOwner(db,ownerId);let at=Date.now();const tasks=createTasks({db,now:()=>at++});
  const first=tasks.enqueue({ownerId,kind,requestKey:'week',payload:{}});
  tasks.enqueue({ownerId,kind,requestKey:'next',payload:{}});
  let cleaning,releaseCleanup;const cancelling=new Promise(resolve=>cleaning=resolve);
  const runner=createRunner({tasks,taskTimeoutMs:20,handlers:{[kind]:async(_,{signal})=>{
    await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));cleaning();
    await new Promise(resolve=>releaseCleanup=resolve);return {status:'failed',errorCode:'task_timeout'};
  }}});
  const running=runner.runPlace(place);await cancelling;
  assert.equal(await runner.runPlace(place),false);assert.equal(tasks.claim({workerId:'other',place}),null);
  releaseCleanup();assert.equal(await running,true);
  assert.equal(tasks.get(ownerId,first.id).status,'failed');assert.equal(tasks.get(ownerId,first.id).errorCode,'task_timeout');
});
test('AI filter batches run in the reader place; company research and the Wire take turns in the background place',async t=>{
  let at=1_000;const db=new DatabaseSync(':memory:');t.after(()=>db.close());applySchema(db);ensureOwner(db,'owner');const tasks=createTasks({db,now:()=>at++}),order=[];
  tasks.enqueue({ownerId:'__hiring_wire__',kind:'hiring_wire',requestKey:'week',payload:{}});
  tasks.enqueue({ownerId:'owner',kind:'company_resolution',requestKey:'company',payload:{}});
  tasks.enqueue({ownerId:'owner',kind:'ai_match',requestKey:'match',payload:{}});
  const done=kind=>()=>{order.push(kind);return {status:'succeeded'};};
  const runner=createRunner({tasks,handlers:{hiring_wire:done('wire'),company_resolution:done('company'),ai_match:done('match')}});
  while(await runner.runOnce());
  // The reader place goes first in runOnce; in the background place the company request's turn comes before the Wire's.
  assert.deepEqual(order,['match','company','wire']);
});

test('an error of the queue in one place lets the task of the other end, claims nothing more and is then thrown',async t=>{
  for(const method of ['claim','complete','release','beforeClaim'])await t.test(method,async t=>{
    const s=stopping(t,{kinds:['search_intent','company_resolution'],graceMs:method==='release'?0:5_000}),broken=Object.assign(new Error('database is locked'),{code:'ERR_SQLITE_ERROR'});
    let armed=false,claims=0;const tasks={...s.tasks,claim:options=>{claims++;if(armed&&method==='claim')throw broken;return s.tasks.claim(options);},
      complete:(id,...rest)=>{if(method==='complete'&&id===s.queued[0].id)throw broken;return s.tasks.complete(id,...rest);},release:(id,...rest)=>{if(method==='release'&&id===s.queued[0].id)throw broken;return s.tasks.release(id,...rest);}};
    const slow={},handler=(task,{signal})=>new Promise((resolve,reject)=>{slow[task.kind]=resolve;signal.addEventListener('abort',()=>reject(signal.reason),{once:true});});
    const runner=createRunner({tasks,pollMs:10,graceMs:method==='release'?0:5_000,settleMs:30,beforeClaim:()=>{if(armed&&method==='beforeClaim')throw broken;},handlers:{search_intent:handler,company_resolution:handler}});
    const running=runner.run({signal:s.shutdown.signal}),thrown=assert.rejects(running,broken);
    while(!slow.search_intent||!slow.company_resolution)await new Promise(resolve=>setTimeout(resolve,1));
    if(method==='release'){s.shutdown.abort();await thrown;assert.deepEqual([s.state(0).status,s.state(1).status],['running','pending']);return;}
    armed=true;slow.search_intent({status:'succeeded'});await new Promise(resolve=>setTimeout(resolve,40));
    const before=claims;assert.equal(s.state(1).status,'running');slow.company_resolution({status:'succeeded',output:{answer:'kept'}});await thrown;
    assert.deepEqual([s.state(1).status,s.state(1).output,claims],['succeeded',{answer:'kept'},before]);
  });
});
test('a task whose time runs out while the runner stops is still waited for, and what billing recorded stands',async t=>{
  let ended=false;const late=result=>(_,{signal})=>new Promise(resolve=>signal.addEventListener('abort',()=>setTimeout(()=>{ended=true;resolve(result);},40),{once:true}));
  for(const [kind,result,expected] of [['billing_checkout',{status:'succeeded',output:{operationId:'o'}},['succeeded',null]],['billing_checkout',{status:'failed',errorCode:'provider_unavailable'},['failed','provider_unavailable']],['search_intent',{status:'failed',errorCode:'provider_unavailable'},['failed','task_timeout']]]) {
    ended=false;const s=stopping(t,{kinds:[kind],graceMs:5_000,settleMs:5_000,taskTimeoutMs:60,handlers:{[kind]:late(result)}}),running=s.run();
    while(s.state().status!=='running')await new Promise(resolve=>setTimeout(resolve,1));
    s.shutdown.abort();await running;assert.equal(ended,true);assert.deepEqual([s.state().status,s.state().errorCode],expected);
  }
});
test('a runner process ends in time after SIGTERM and pays an answer once',async t=>{
  const root=realpathSync(await mkdtemp(join(tmpdir(),'justup-runner-')));t.after(()=>rm(root,{recursive:true,force:true}));
  const preload=join(root,'preload.mjs'),module=name=>JSON.stringify(new URL(name,import.meta.url).href);
  // The process has a search whose model answers after TEST_ANSWER_MS, or never. The timer keeps the process alive, as a stuck handler would.
  await writeFile(join(root,'adapter.mjs'),`import { DatabaseSync } from 'node:sqlite';import { createTasks } from ${module('./tasks.mjs')};
    import { createFakeModelClient } from ${module('./model-fake.mjs')};import { createSpendLedger } from ${module('./spend-ledger.mjs')};import { GEMINI_PROVIDER, readModelLimits } from ${module('./gemini.mjs')};
    const wait=signal=>new Promise((resolve,reject)=>{console.log('calling');signal.addEventListener('abort',()=>reject(signal.reason),{once:true});if(process.env.TEST_ANSWER_MS)setTimeout(()=>resolve({answer:'kept'}),Number(process.env.TEST_ANSWER_MS));});
    export async function createRunnerDependencies(){
      const db=new DatabaseSync(process.env.TEST_DB),client=createFakeModelClient({ledger:createSpendLedger({db,limits:{[GEMINI_PROVIDER]:readModelLimits({})},openedAt:()=>null}),answers:{search_intent:(_,{signal})=>wait(signal)}});
      setInterval(()=>{},1000);
      return {tasks:createTasks({db}),pollMs:10,graceMs:Number(process.env.TEST_GRACE_MS),handlers:{search_intent:async(task,{signal})=>{
        const {data}=await client.call({workload:'search_intent',system:'Fixed.',input:{},schema:{type:'object',additionalProperties:false,required:['answer'],properties:{answer:{type:'string'}}},signal});
        return {status:'succeeded',output:data};}},close(){db.close();console.log('closed');}};
    }`);
  await writeFile(preload,`import { registerHooks } from 'node:module';
    registerHooks({resolve:(name,context,next)=>name==='./runner-adapter.mjs'?{url:${JSON.stringify(pathToFileURL(join(root,'adapter.mjs')).href)},shortCircuit:true}:next(name,context)});`);
  for(const [name,{answerMs='',graceMs,signals},expected] of [
    ['answered in time',{answerMs:'300',graceMs:20_000,signals:1},{status:'succeeded',output:{answer:'kept'}}],
    ['not answered in time',{graceMs:100,signals:1},{status:'pending',output:null}],
    ['a second signal ends the grace',{graceMs:60_000,signals:2},{status:'pending',output:null}],
  ])await t.test(name,async t=>{
    const path=join(root,`${name}.sqlite`),db=new DatabaseSync(path);t.after(()=>db.close());applySchema(db);ensureOwner(db,'owner');const tasks=createTasks({db}),{id}=tasks.enqueue({ownerId:'owner',kind:'search_intent',requestKey:'one',payload:{}});
    const child=spawn(process.execPath,['--disable-warning=ExperimentalWarning','--import',preload,fileURLToPath(new URL('./runner.mjs',import.meta.url))],{stdio:['ignore','pipe','inherit'],env:{PATH:process.env.PATH,TEST_DB:path,TEST_ANSWER_MS:answerMs,TEST_GRACE_MS:String(graceMs)}});
    t.after(()=>child.kill('SIGKILL'));
    let printed='';child.stdout.on('data',chunk=>{printed+=chunk;});const ended=once(child,'exit');await once(child.stdout,'data');
    child.kill('SIGTERM');if(signals===2){await new Promise(resolve=>setTimeout(resolve,200));assert.equal(child.exitCode,null);child.kill('SIGTERM');}
    const late=setTimeout(()=>child.kill('SIGKILL'),15_000);const [code]=await ended;clearTimeout(late);
    assert.equal(code,0);assert.equal(printed,'calling\nclosed\n');
    const task=tasks.get('owner',id);assert.deepEqual({status:task.status,output:task.output},expected);assert.equal(task.attempts,1);
    // One call was reserved, and its spend is settled: nothing stays open for the next runner.
    const spend=db.prepare("SELECT count(*) calls,sum(settled_nano IS NULL) open FROM justup_model_spend WHERE scope='app'").get();assert.deepEqual({...spend},{calls:1,open:0});
  });
});

test('the entry point tells the operator why the AI filter keeps it from starting, and nothing about other errors',async t=>{
  const root=realpathSync(await mkdtemp(join(tmpdir(),'justup-runner-')));t.after(()=>rm(root,{recursive:true,force:true}));
  const path=join(root,'runner.json'),preload=join(root,'preload.mjs');
  await writeFile(path,JSON.stringify({dbPath:databaseFile(join(root,'application.sqlite')),jev:{client:'live'}}),{mode:0o600});
  // The configuration has to belong to root and the record is null or invalid here, whatever the repository holds.
  await writeFile(preload,`import fs from 'node:fs';import { syncBuiltinESMExports } from 'node:module';
    const {lstatSync,readFileSync}=fs;
    fs.lstatSync=(file,...rest)=>{const meta=lstatSync(file,...rest);if(file===${JSON.stringify(path)})meta.uid=0;return meta;};
    fs.readFileSync=(file,...rest)=>String(file).endsWith('/jev-qualification.json')?process.env.TEST_RECORD:readFileSync(file,...rest);
    syncBuiltinESMExports();`);
  const start=(record,env={})=>{const run=spawnSync(process.execPath,['--disable-warning=ExperimentalWarning','--import',preload,fileURLToPath(new URL('./runner.mjs',import.meta.url))],{encoding:'utf8',timeout:20_000,
    env:{PATH:process.env.PATH,JUSTUP_RUNNER_CONFIG:path,JUSTUP_SOURCE_COMMIT:'a'.repeat(40),JUSTUP_BUILD_ID:'b'.repeat(64),TYPESAFE_API_KEY:'private-canary-key',TEST_RECORD:record,...env}});
    assert.equal(run.status,1);assert.equal(run.stdout,'');return run.stderr;};
  assert.equal(start('{"schemaVersion":1,"pass":null}'),'Runner could not start. The live AI filter has no recorded evaluation pass.\n');
  assert.equal(start('{"schemaVersion":1,"pass":{"classifierVersion":"private-canary"}}'),'Runner could not start. The recorded evaluation pass of the AI filter is invalid or for another version.\n');
  assert.equal(start('{"schemaVersion":1,"pass":null}',{JUSTUP_BUILD_ID:'private-canary'}),'Runner could not start.\n');
});
test('billing work runs in its own place while a search and a lookup are running',async t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());applySchema(db);ensureOwner(db,'reader','buyer');const tasks=createTasks({db});
  const hold=()=>{let finish;const done=new Promise(resolve=>finish=resolve);return {finish,done};},search=hold(),lookup=hold();let started=0,ready;const both=new Promise(resolve=>ready=resolve);
  const runner=createRunner({tasks,pollMs:10,handlers:{
    search_intent:async()=>{if(++started===2)ready();await search.done;return {status:'succeeded'};},
    company_resolution:async()=>{if(++started===2)ready();await lookup.done;return {status:'succeeded'};},
    billing_checkout:()=>({status:'succeeded',output:{}}),
  }});
  tasks.enqueue({ownerId:'reader',kind:'search_intent',requestKey:'search',admission:{networkKey:'k',access:'paid'},payload:{}});
  tasks.enqueue({ownerId:'reader',kind:'company_resolution',requestKey:'company',admission:{networkKey:'k',access:'paid'},payload:{}});
  const running=[runner.runPlace('reader'),runner.runPlace('background')];await both;
  const checkout=tasks.enqueue({ownerId:'buyer',kind:'billing_checkout',requestKey:'buy',admission:{networkKey:'b',access:'open'},payload:{}});
  assert.equal(await runner.runOnce(),true,'the billing place is free');
  assert.equal(tasks.get('buyer',checkout.id).status,'succeeded');
  search.finish();lookup.finish();await Promise.all(running);
});
test('a busy database is no work until the next poll, a busy heartbeat skips a beat, and another error stops the runner with its code',async()=>{
  const busy=()=>Object.assign(new Error('database is locked'),{code:'ERR_SQLITE_ERROR',errcode:5});
  {
    const q=queue(),claim=q.tasks.claim,heartbeat=q.tasks.heartbeat;let refusals=0,beats=0;
    q.tasks.claim=input=>{if(refusals++<2)throw busy();return claim(input);};
    q.tasks.heartbeat=(...a)=>{beats++;if(beats===1)throw busy();return heartbeat(...a);};
    const shutdown=new AbortController();
    const runner=createRunner({tasks:q.tasks,pollMs:10,leaseMs:1000,handlers:{search_intent:async()=>{await new Promise(resolve=>setTimeout(resolve,700));shutdown.abort();return {status:'succeeded',output:{searchId:'s'}};}}});
    await runner.run({signal:shutdown.signal});
    assert.equal(q.record.status,'succeeded');assert.ok(beats>=2,'the beat after the busy one went through');
  }
  {
    const q=queue();q.tasks.claim=()=>{throw Object.assign(new Error('private path /var/lib/justup'),{code:'ERR_SQLITE_ERROR',errcode:13});};
    const runner=createRunner({tasks:q.tasks,pollMs:10,handlers:{search_intent:()=>({status:'succeeded'})}});
    const error=await runner.run({signal:new AbortController().signal}).then(()=>null,cause=>cause);
    assert.equal(error.errcode,13);
    assert.equal(failureLine(error),'{"event":"runner_failed","code":"sqlite_13"}');
    assert.equal(failureLine(Object.assign(new Error('x'),{code:'disk full: /secret'})),'{"event":"runner_failed","code":"unknown"}');
    assert.equal(failureLine(Object.assign(new Error('x'),{code:'ENOSPC'})),'{"event":"runner_failed","code":"ENOSPC"}');
  }
});
