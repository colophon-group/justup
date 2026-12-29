import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from './store.mjs';
import { createTasks, WIRE_PAUSE_MS } from './tasks.mjs';
import { databaseFile } from './fixtures/database-file.mjs';
function setup(t, config = {}) {
  const s = openStore(); t.after(() => s.close()); let at = 100_000;
  return { db: s.db, tasks: createTasks({ db: s.db, now: () => at, ...config }), advance: (v) => { at += v; } };
}
const input = (extra = {}) => ({ ownerId: 'a', kind: 'search_intent', requestKey: 'one', payload: { query: 'Engineer' }, ...extra });
test('task idempotence is scoped to owner and kind and rejects reused-key payloads', (t) => {
  const { tasks } = setup(t); const one = tasks.enqueue(input());
  assert.equal(tasks.enqueue(input()).id, one.id);
  assert.notEqual(tasks.enqueue(input({ ownerId: 'b' })).id, one.id);
  assert.notEqual(tasks.enqueue(input({ kind: 'company_resolution' })).id, one.id);
  assert.throws(() => tasks.enqueue(input({ payload: { query: 'Other' } })), { status: 409 });
  assert.equal(tasks.get('b', one.id), null);
});
test('single global lease, heartbeat and recovery reject stale completion', (t) => {
  const { tasks, advance } = setup(t); const one = tasks.enqueue(input());
  const claimed = tasks.claim({ workerId: 'worker', leaseMs: 1000 });
  assert.equal(claimed.id, one.id); assert.equal(tasks.claim({ workerId: 'other' }), null);
  advance(500); assert.equal(tasks.heartbeat(one.id, claimed.leaseToken, 1000), true);
  advance(1001); assert.equal(tasks.complete(one.id, claimed.leaseToken, { status: 'succeeded' }), false);
  tasks.recover(); const next = tasks.claim({ workerId: 'other' });
  assert.equal(next.attempts, 2); assert.notEqual(next.leaseToken, claimed.leaseToken);
  assert.equal(tasks.complete(one.id, claimed.leaseToken, { status: 'succeeded' }), false);
  assert.equal(tasks.complete(one.id, next.leaseToken, { status: 'warning', output: { reason: 'unknown' } }), true);
});
test('bounded attempts terminal failure and task ceilings are durable', (t) => {
  const { tasks, advance } = setup(t, { maxAttempts: 1, maxActiveTasks: 1, maxStoredTasks: 1 }); const one = tasks.enqueue(input());
  tasks.claim({ workerId: 'worker', leaseMs: 1000 }); advance(1001); tasks.recover();
  assert.equal(tasks.get('a', one.id).status, 'failed'); assert.equal(tasks.claim({ workerId: 'worker' }), null);
  assert.throws(() => tasks.enqueue(input({ requestKey: 'two' })), { status: 429 });
  assert.throws(() => tasks.enqueue(input({ payload: { text: 'x'.repeat(16384) } })), { code: 'invalid_input' });
});
test('completed work leaves active capacity while exact retries survive a SQLite restart', (t) => {
  const directory=mkdtempSync(join(tmpdir(),'task-history-')),path=join(directory,'queue.sqlite');
  let store=openStore(databaseFile(path)),at=100_000;
  t.after(()=>{store.close();rmSync(directory,{recursive:true,force:true});});
  let tasks=createTasks({db:store.db,now:()=>at}),first;
  for(let i=0;i<96;i++){
    const task=tasks.enqueue(input({requestKey:`work:${i}`}));
    if(i===0)first=task;
    const lease=tasks.claim({workerId:'worker'});
    assert.equal(lease.id,task.id);
    assert.equal(tasks.complete(task.id,lease.leaseToken,{status:'succeeded',output:{done:i}}),true);
  }
  assert.equal(store.db.prepare("SELECT count(*) n FROM justup_tasks WHERE status IN ('pending','running')").get().n,0);
  const next=tasks.enqueue(input({requestKey:'work:96'}));
  assert.equal(next.status,'pending');
  const wire=tasks.enqueue(input({ownerId:'__hiring_wire__',kind:'hiring_wire',requestKey:'edition:next'}));
  assert.equal(wire.status,'pending');
  assert.equal(tasks.enqueue(input({requestKey:'work:0'})).id,first.id);
  store.close();store=openStore(path);tasks=createTasks({db:store.db,now:()=>at});
  assert.equal(tasks.enqueue(input({requestKey:'work:0'})).id,first.id);
  assert.equal(tasks.get('a',next.id).status,'pending');
  assert.equal(tasks.get('__hiring_wire__',wire.id).status,'pending');
  const foreground=tasks.claim({workerId:'worker'});
  assert.equal(foreground.id,next.id);
  assert.equal(tasks.complete(next.id,foreground.leaseToken,{status:'succeeded'}),true);
  assert.equal(tasks.claim({workerId:'worker'}).id,wire.id);
});
test('active and stored ceilings keep recent receipts and recover after retention', (t) => {
  const {tasks,db,advance}=setup(t,{maxActiveTasks:1,maxStoredTasks:3,retentionMs:1000});
  const finish=key=>{
    const task=tasks.enqueue(input({requestKey:key})),lease=tasks.claim({workerId:'worker'});
    assert.equal(tasks.complete(task.id,lease.leaseToken,{status:'succeeded'}),true);
    return task;
  };
  const pending=tasks.enqueue(input({requestKey:'first'}));
  assert.throws(()=>tasks.enqueue(input({requestKey:'second'})),{code:'task_limit'});
  const lease=tasks.claim({workerId:'worker'});
  assert.equal(tasks.complete(pending.id,lease.leaseToken,{status:'succeeded'}),true);
  const second=finish('second'),third=finish('third');
  assert.equal(db.prepare('SELECT count(*) n FROM justup_tasks').get().n,3);
  assert.throws(()=>tasks.enqueue(input({requestKey:'fourth'})),{code:'task_limit'});
  assert.equal(tasks.enqueue(input({requestKey:'first'})).id,pending.id);
  assert.throws(()=>tasks.enqueue(input({requestKey:'first',payload:{query:'Other'}})),{code:'idempotency_conflict'});
  assert.equal(tasks.get('a',second.id).status,'succeeded');
  assert.equal(tasks.get('a',third.id).status,'succeeded');
  advance(1001);
  const fourth=tasks.enqueue(input({requestKey:'fourth'}));
  assert.equal(fourth.status,'pending');
  assert.equal(tasks.get('a',pending.id),null);
  assert.equal(db.prepare('SELECT count(*) n FROM justup_tasks').get().n,1);
});
test('a full ordinary history admits termination while only a proved billing result releases its receipt', t => {
  const {tasks,db}=setup(t);
  const release=(owner,id,proof)=>{
    db.exec('BEGIN');
    try { const result=tasks.releaseCleanupReceipt(owner,id,proof); db.exec('COMMIT'); return result; }
    catch(error) { db.exec('ROLLBACK'); throw error; }
  };
  const seed=db.prepare(`INSERT INTO justup_tasks
    (id,owner_id,kind,request_key,payload_json,status,created_at,updated_at)
    VALUES (?,?, 'search_intent', ?,?,'succeeded',100000,100000)`);
  for(let i=0;i<2048;i++) seed.run(`ordinary-${i}`,`owner-${i}`,`request-${i}`,JSON.stringify({query:'Engineer'}));
  assert.throws(()=>tasks.enqueue(input({ownerId:'new-owner'})),{code:'task_limit'});
  const ordinaryRetry=tasks.enqueue(input({ownerId:'owner-0',requestKey:'request-0'}));
  assert.equal(ordinaryRetry.id,'ordinary-0');
  const termination=tasks.enqueue(input({ownerId:'closing-owner',kind:'billing_terminate',requestKey:'termination:1',payload:{operationId:'operation-1'}}));
  assert.equal(termination.status,'pending');
  assert.equal(tasks.delete('closing-owner',termination.id),false);
  assert.equal(release('closing-owner',termination.id,()=>true),false);
  const lease=tasks.claim({workerId:'worker'});
  assert.equal(lease.id,termination.id);
  db.exec('CREATE TABLE billing_proof (task_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, operation_id TEXT NOT NULL, result TEXT NOT NULL) STRICT');
  const absorbed=receipt=>{
    assert.equal(db.isTransaction,true);
    const proof=db.prepare('SELECT 1 FROM billing_proof WHERE task_id=? AND owner_id=? AND operation_id=? AND result=?')
      .get(receipt.id,receipt.ownerId,receipt.payload.operationId,'settled');
    return Boolean(proof);
  };
  // The handler may commit its canonical result before the runner records
  // completion. Its proof must not remove a task that the runner still owns.
  db.prepare('INSERT INTO billing_proof VALUES (?,?,?,?)').run(termination.id,'closing-owner','operation-1','settled');
  assert.equal(release('closing-owner',termination.id,absorbed),false);
  assert.equal(tasks.complete(termination.id,lease.leaseToken,{status:'succeeded'}),true);
  db.prepare('DELETE FROM billing_proof WHERE task_id=?').run(termination.id);
  assert.equal(release('closing-owner',termination.id,absorbed),false);
  assert.throws(()=>tasks.releaseCleanupReceipt('closing-owner',termination.id,absorbed),TypeError);
  assert.throws(()=>release('closing-owner',termination.id,true),TypeError);
  assert.throws(()=>release('closing-owner',termination.id,async()=>true),TypeError);
  db.prepare('INSERT INTO billing_proof VALUES (?,?,?,?)').run(termination.id,'closing-owner','operation-1','settled');
  assert.equal(release('other-owner',termination.id,absorbed),false);
  assert.equal(release('closing-owner',termination.id,absorbed),true);
  assert.equal(release('closing-owner',termination.id,absorbed),false);
  assert.equal(tasks.get('closing-owner',termination.id),null);
  assert.equal(tasks.enqueue(input({ownerId:'owner-0',requestKey:'request-0'})).id,ordinaryRetry.id);
  assert.equal(tasks.enqueue(input({ownerId:'second-owner',kind:'billing_terminate',requestKey:'termination:2',payload:{operationId:'operation-2'}})).status,'pending');
  assert.equal(db.prepare('SELECT count(*) n FROM justup_tasks').get().n,2049);
});
test('the cleanup reserve does not bypass active work and recycles only after proved completion', t => {
  const {tasks,db}=setup(t,{maxActiveTasks:1,maxStoredTasks:1,maxCleanupReceipts:1});
  const ordinary=tasks.enqueue(input());
  assert.throws(()=>tasks.enqueue(input({ownerId:'closing',kind:'billing_terminate',requestKey:'one',payload:{operationId:'one'}})),{code:'task_limit'});
  const firstLease=tasks.claim({workerId:'worker'});
  assert.equal(tasks.complete(ordinary.id,firstLease.leaseToken,{status:'succeeded'}),true);
  const first=tasks.enqueue(input({ownerId:'closing',kind:'billing_terminate',requestKey:'one',payload:{operationId:'one'}}));
  const cleanupLease=tasks.claim({workerId:'worker'});
  assert.equal(cleanupLease.id,first.id);
  assert.equal(tasks.complete(first.id,cleanupLease.leaseToken,{status:'failed'}),true);
  assert.throws(()=>tasks.enqueue(input({ownerId:'next',kind:'billing_terminate',requestKey:'two',payload:{operationId:'two'}})),{code:'task_limit'});
  assert.equal(tasks.enqueue(input({ownerId:'closing',kind:'billing_terminate',requestKey:'one',payload:{operationId:'one'}})).id,first.id);
  db.exec('BEGIN');
  try {
    assert.equal(tasks.releaseCleanupReceipt('closing',first.id,receipt=>receipt.status==='failed'&&db.isTransaction),true);
    db.exec('COMMIT');
  } catch(error) { db.exec('ROLLBACK'); throw error; }
  assert.equal(tasks.enqueue(input({ownerId:'next',kind:'billing_terminate',requestKey:'two',payload:{operationId:'two'}})).status,'pending');
  assert.equal(tasks.enqueue(input()).id,ordinary.id);
});
test('ordinary receipt expiry cannot erase an unproved termination receipt', t => {
  const {tasks,db,advance}=setup(t,{maxActiveTasks:1,maxStoredTasks:1,maxCleanupReceipts:1});
  const ordinary=tasks.enqueue(input());
  let lease=tasks.claim({workerId:'worker'});
  assert.equal(tasks.complete(ordinary.id,lease.leaseToken,{status:'succeeded'}),true);
  const termination=tasks.enqueue(input({ownerId:'closing',kind:'billing_terminate',requestKey:'termination',payload:{operationId:'operation'}}));
  lease=tasks.claim({workerId:'worker'});
  assert.equal(tasks.complete(termination.id,lease.leaseToken,{status:'failed'}),true);
  advance(31*24*60*60*1000);
  const next=tasks.enqueue(input({requestKey:'new-ordinary'}));
  assert.equal(next.status,'pending');
  assert.equal(tasks.get('a',ordinary.id),null);
  assert.equal(tasks.get('closing',termination.id).status,'failed');
  assert.equal(tasks.enqueue(input({ownerId:'closing',kind:'billing_terminate',requestKey:'termination',payload:{operationId:'operation'}})).id,termination.id);
  assert.throws(()=>tasks.enqueue(input({ownerId:'other',kind:'billing_terminate',requestKey:'later',payload:{operationId:'later'}})),{code:'task_limit'});
  assert.equal(db.prepare('SELECT count(*) n FROM justup_tasks WHERE kind=?').get('billing_terminate').n,1);
});
test('deletion and cancellation invalidate running work and public view omits private material', (t) => {
  const { tasks, db } = setup(t); const one = tasks.enqueue(input()); const lease = tasks.claim({ workerId: 'worker' });
  const view = tasks.publicView(lease); assert.equal(view.result, null); assert.equal(view.error, null);
  assert.throws(() => tasks.publicView(lease, { jobs: ['hidden'] }), /typed result/);
  const failedView = tasks.publicView({ ...lease, status: 'failed', errorCode: 'provider_raw_secret' });
  assert.deepEqual(failedView.error, { code: 'task_failed', message: 'This task could not finish.', retryable: false });
  for (const secret of ['payload', 'leaseToken', 'ownerId', 'requestKey']) assert.ok(!(secret in view));
  db.exec('BEGIN'); tasks.deleteOwner('a'); db.exec('COMMIT');
  assert.equal(tasks.complete(one.id, lease.leaseToken, { status: 'succeeded' }), false); assert.equal(tasks.get('a', one.id), null);
  const next = tasks.enqueue(input()); assert.equal(tasks.cancel('b', next.id), false); assert.equal(tasks.cancel('a', next.id), true);
  assert.equal(tasks.get('a', next.id).payload, null);
});

test('safe transient task failures report retryable while validation and unknown failures do not', (t) => {
  const { tasks } = setup(t), task = tasks.enqueue(input());
  for (const code of ['provider_unavailable', 'provider_down', 'task_timeout', 'timeout', 'rate_limit', 'provider_rate_limit']) {
    assert.equal(tasks.publicView({ ...task, status: 'failed', errorCode: code }).error.retryable, true);
  }
  for (const code of ['invalid_output', 'unsupported_requirements', 'provider_secret_value']) {
    assert.equal(tasks.publicView({ ...task, status: 'failed', errorCode: code }).error.retryable, false);
  }
});

test('private Wire work reserves its system owner and cannot produce a public task envelope', t => {
  const {tasks}=setup(t);
  assert.throws(()=>tasks.enqueue(input({kind:'hiring_wire'})),{code:'invalid_input'});
  assert.throws(()=>tasks.enqueue(input({ownerId:'__hiring_wire__'})),{code:'invalid_input'});
  const wire=tasks.enqueue(input({ownerId:'__hiring_wire__',kind:'hiring_wire'}));
  assert.equal(tasks.get('a',wire.id),null);
  assert.throws(()=>tasks.publicView(wire),{status:404});
});
test('all foreground kinds claim before older Wire work with one global lease', t => {
  const directory=mkdtempSync(join(tmpdir(),'task-priority-')),path=join(directory,'queue.sqlite');
  const store=openStore(databaseFile(path)),rival=openStore(path);t.after(()=>{rival.close();store.close();rmSync(directory,{recursive:true,force:true});});
  const tasks=createTasks({db:store.db,now:()=>100_000}),other=createTasks({db:rival.db,now:()=>100_001});
  const wire=tasks.enqueue(input({ownerId:'__hiring_wire__',kind:'hiring_wire'}));
  const foreground=other.enqueue(input({kind:'future_foreground'}));
  assert.equal(tasks.waitingAhead('hiring_wire'),true);
  const claimed=tasks.claim({workerId:'worker'});
  assert.equal(claimed.id,foreground.id);assert.equal(other.claim({workerId:'racing-worker'}),null);
  tasks.complete(claimed.id,claimed.leaseToken,{status:'succeeded'});
  assert.equal(tasks.waitingAhead('hiring_wire'),false);assert.equal(other.claim({workerId:'racing-worker'}).id,wire.id);
});
test('a background pause compares the live lease, never resurrects a task and is not an attempt', t => {
  const {tasks,advance}=setup(t,{maxAttempts:2});
  const wire=tasks.enqueue(input({ownerId:'__hiring_wire__',kind:'hiring_wire'}));
  const first=tasks.claim({workerId:'worker'});
  assert.equal(tasks.pauseBackground(wire.id,'wrong-lease'),false);
  assert.equal(tasks.pauseBackground(wire.id,first.leaseToken),true);
  assert.equal(tasks.get(wire.ownerId,wire.id).status,'pending');
  assert.equal(tasks.pauseBackground(wire.id,first.leaseToken),false);
  let latest=first;
  for(let i=0;i<4;i++){
    advance(WIRE_PAUSE_MS-1);assert.equal(tasks.claim({workerId:'worker'}),null,'a preempted edition waits');
    assert.equal(tasks.claim({workerId:'worker',kinds:['hiring_wire']}),null);advance(1);
    const next=tasks.claim({workerId:'worker'});
    assert.notEqual(next.leaseToken,latest.leaseToken);latest=next;
    assert.equal(tasks.pauseBackground(wire.id,next.leaseToken),true);
    const paused=tasks.get(wire.ownerId,wire.id);
    assert.equal(paused.status,'pending');assert.equal(paused.attempts,0);assert.equal(paused.errorCode,'task_preempted');
  }
  assert.equal(tasks.pauseBackground(wire.id,latest.leaseToken),false);
  const cancelled=tasks.enqueue(input({ownerId:'__hiring_wire__',kind:'hiring_wire',requestKey:'cancelled'}));
  const lease=tasks.claim({workerId:'worker',leaseMs:1000});advance(1001);
  assert.equal(tasks.pauseBackground(cancelled.id,lease.leaseToken),false);
});
test('company research is not preemptable, while waiting company research still ranks ahead of Wire', t => {
  const {tasks}=setup(t);
  const company=tasks.enqueue(input({kind:'company_resolution',requestKey:'company'}));
  assert.equal(tasks.waitingAhead('hiring_wire'),true);
  const lease=tasks.claim({workerId:'worker'});
  assert.equal(lease.id,company.id);
  tasks.enqueue(input({kind:'search_intent',requestKey:'search'}));
  assert.equal(tasks.waitingAhead('company_resolution'),false);
  assert.equal(tasks.pauseBackground(company.id,lease.leaseToken),false);
  const running=tasks.get('a',company.id);
  assert.equal(running.status,'running');
  assert.equal(running.attempts,1);
});
test('an expired Wire lease is recovered like any other task',t=>{
  const {tasks,advance}=setup(t);
  const wire=tasks.enqueue(input({ownerId:'__hiring_wire__',kind:'hiring_wire'}));tasks.claim({workerId:'worker',leaseMs:1000});
  advance(1001);tasks.recover();
  assert.equal(tasks.get(wire.ownerId,wire.id).status,'pending');assert.equal(tasks.claim({workerId:'restart'}).id,wire.id);
});

test('every terminal failure reaches the listeners of its kind, whether the handler, the runner or recovery failed it', t => {
  const {tasks,advance}=setup(t,{maxAttempts:1}),seen=[];
  tasks.onTerminalFailure('company_resolution',task=>seen.push([task.id,task.ownerId,task.errorCode]));
  assert.throws(()=>tasks.onTerminalFailure('company_resolution',null),TypeError);
  const handled=tasks.enqueue(input({kind:'company_resolution',requestKey:'handled'}));
  let lease=tasks.claim({workerId:'worker'});
  assert.equal(tasks.complete(handled.id,lease.leaseToken,{status:'failed',errorCode:'task_timeout'}),true);
  const expired=tasks.enqueue(input({kind:'company_resolution',requestKey:'expired'}));
  tasks.claim({workerId:'worker',leaseMs:1000});advance(1001);tasks.recover();
  assert.equal(tasks.get('a',expired.id).status,'failed');
  const other=tasks.enqueue(input({requestKey:'other'}));lease=tasks.claim({workerId:'worker'});
  tasks.complete(other.id,lease.leaseToken,{status:'failed',errorCode:'task_failed'});
  const succeeded=tasks.enqueue(input({kind:'company_resolution',requestKey:'fine'}));lease=tasks.claim({workerId:'worker'});
  tasks.complete(succeeded.id,lease.leaseToken,{status:'succeeded'});
  assert.deepEqual(seen,[[handled.id,'a','task_timeout'],[expired.id,'a','task_interrupted']]);
});
