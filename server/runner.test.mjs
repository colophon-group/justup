// Lease/deadline tests for the provider-free bounded worker.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRunner } from './runner.mjs';
import { DatabaseSync } from 'node:sqlite';
import { createTasks, WIRE_PAUSE_MS } from './tasks.mjs';
import { databaseFile } from './fixtures/database-file.mjs';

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
  const q=queue();let signal;const runner=createRunner({tasks:q.tasks,taskTimeoutMs:20,handlers:{search_intent:async(_,opts)=>{signal=opts.signal;return new Promise(()=>{});}}});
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
test('shutdown aborts active work and the polling loop exits',async()=>{
  const q=queue();let started;const ready=new Promise(resolve=>started=resolve),shutdown=new AbortController();const runner=createRunner({tasks:q.tasks,handlers:{search_intent:()=>{started();return new Promise(()=>{});}}});
  const running=runner.run({signal:shutdown.signal});await ready;shutdown.abort();await running;assert.equal(q.record.status,'failed');assert.equal(q.record.errorCode,'task_timeout');
});
test('fixed maintenance hook enqueues before a claim, once for both places',async t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());const tasks=createTasks({db}),order=[];
  const runner=createRunner({tasks,beforeClaim:()=>{
    tasks.enqueue({ownerId:'__hiring_wire__',kind:'hiring_wire',requestKey:'week',payload:{}});
    tasks.enqueue({ownerId:'owner',kind:'search_intent',requestKey:'search',admission:{networkKey:'k',access:'paid'},payload:{}});
  },handlers:{hiring_wire:()=>{order.push('wire');return {status:'succeeded'};},search_intent:()=>{order.push('search');return {status:'succeeded'};}}});
  await runner.runOnce();await runner.runOnce();assert.deepEqual(order,['search','wire']);
});
test('preemption cannot resurrect Wire when cancellation invalidated its lease',async t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());const tasks=createTasks({db});
  const wire=tasks.enqueue({ownerId:'__hiring_wire__',kind:'hiring_wire',requestKey:'week',payload:{}});
  const runner=createRunner({tasks,pollMs:10,handlers:{hiring_wire:async(_,{signal})=>{
    tasks.enqueue({ownerId:'owner',kind:'company_resolution',requestKey:'company',payload:{}});
    await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
    tasks.cancel(wire.ownerId,wire.id);return {status:'paused'};
  }}});
  await runner.runOnce();assert.equal(tasks.get(wire.ownerId,wire.id).status,'cancelled');
});
test('a started company lookup finishes when a search arrives, and the search runs next',async t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());const tasks=createTasks({db}),order=[];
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
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());let at=Date.now();const tasks=createTasks({db,now:()=>at}),order=[];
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
test('a lookup and a paid search run side by side, and the lookup is not interrupted',async t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());const tasks=createTasks({db}),order=[];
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
for(const [place,kind,ownerId] of [['background','hiring_wire','__hiring_wire__'],['billing','billing_checkout','buyer']])test(`a timed-out ${place} task holds its place until its cancelled request settles`,async t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());let at=Date.now();const tasks=createTasks({db,now:()=>at++});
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
  let at=1_000;const db=new DatabaseSync(':memory:');t.after(()=>db.close());const tasks=createTasks({db,now:()=>at++}),order=[];
  tasks.enqueue({ownerId:'__hiring_wire__',kind:'hiring_wire',requestKey:'week',payload:{}});
  tasks.enqueue({ownerId:'owner',kind:'company_resolution',requestKey:'company',payload:{}});
  tasks.enqueue({ownerId:'owner',kind:'ai_match',requestKey:'match',payload:{}});
  const done=kind=>()=>{order.push(kind);return {status:'succeeded'};};
  const runner=createRunner({tasks,handlers:{hiring_wire:done('wire'),company_resolution:done('company'),ai_match:done('match')}});
  while(await runner.runOnce());
  // The reader place goes first in runOnce; in the background place the company request's turn comes before the Wire's.
  assert.deepEqual(order,['match','company','wire']);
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
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());const tasks=createTasks({db});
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
