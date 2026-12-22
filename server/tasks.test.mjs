import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from './store.mjs';
import { createTasks, networkGroup } from './tasks.mjs';
function setup(t, config = {}) {
  const s = openStore(); t.after(() => s.close()); let at = 100_000;
  return { db: s.db, tasks: createTasks({ db: s.db, now: () => at, ...config }), advance: (v) => { at += v; } };
}
const ONE_PLACE = { system: 1, background: 1, paid: 1, trial: 1, open: 1 };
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
  const { tasks, advance } = setup(t, { maxAttempts: 1, lanes: ONE_PLACE }); const one = tasks.enqueue(input());
  assert.throws(() => tasks.enqueue(input({ ownerId: 'b', requestKey: 'two' })), { status: 429, code: 'queue_busy' });
  tasks.claim({ workerId: 'worker', leaseMs: 1000 }); advance(1001); tasks.recover();
  assert.equal(tasks.get('a', one.id).status, 'failed'); assert.equal(tasks.claim({ workerId: 'worker' }), null);
  assert.equal(tasks.enqueue(input({ ownerId: 'b', requestKey: 'two' })).status, 'pending');
  assert.throws(() => tasks.enqueue(input({ payload: { text: 'x'.repeat(16384) } })), { code: 'invalid_input' });
});
test('completed work leaves active capacity while exact retries survive a SQLite restart', (t) => {
  const directory=mkdtempSync(join(tmpdir(),'task-history-')),path=join(directory,'queue.sqlite');
  let store=openStore(path),at=100_000;
  t.after(()=>{store.close();rmSync(directory,{recursive:true,force:true});});
  let tasks=createTasks({db:store.db,now:()=>at}),first;
  for(let i=0;i<96;i++){
    const task=tasks.enqueue(input({ownerId:`owner-${i%4}`,requestKey:`work:${i}`}));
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
  assert.equal(tasks.enqueue(input({ownerId:'owner-0',requestKey:'work:0'})).id,first.id);
  store.close();store=openStore(path);tasks=createTasks({db:store.db,now:()=>at});
  assert.equal(tasks.enqueue(input({ownerId:'owner-0',requestKey:'work:0'})).id,first.id);
  assert.equal(tasks.get('a',next.id).status,'pending');
  assert.equal(tasks.get('__hiring_wire__',wire.id).status,'pending');
  const foreground=tasks.claim({workerId:'worker'});
  assert.equal(foreground.id,next.id);
  assert.equal(tasks.complete(next.id,foreground.leaseToken,{status:'succeeded'}),true);
  assert.equal(tasks.claim({workerId:'worker'}).id,wire.id);
});
test('an owner keeps its newest receipts and never refuses another owner; receipts expire after retention', (t) => {
  const {tasks,db,advance}=setup(t,{maxReceiptsPerOwner:4,maxPendingPerOwner:2,retentionMs:1000});
  const finish=(key,ownerId='a')=>{
    advance(1);
    const task=tasks.enqueue(input({ownerId,requestKey:key})),lease=tasks.claim({workerId:'worker'});
    assert.equal(tasks.complete(task.id,lease.leaseToken,{status:'succeeded'}),true);
    return task;
  };
  const evidence=finish('payment','a');
  db.prepare("UPDATE justup_tasks SET kind='billing_checkout' WHERE id=?").run(evidence.id);
  const first=finish('first'),second=finish('second'),third=finish('third');
  assert.equal(tasks.enqueue(input({requestKey:'first'})).id,first.id);
  assert.throws(()=>tasks.enqueue(input({requestKey:'first',payload:{query:'Other'}})),{code:'idempotency_conflict'});
  const fourth=finish('fourth');
  assert.equal(tasks.get('a',first.id),null,'the oldest ordinary receipt makes room');
  assert.equal(tasks.get('a',evidence.id).status,'succeeded','billing evidence stays');
  assert.deepEqual([second,third,fourth].map(task=>tasks.get('a',task.id).status),['succeeded','succeeded','succeeded']);
  const other=finish('first','b');
  assert.equal(tasks.get('b',other.id).status,'succeeded');
  // Active work and billing evidence are never evicted, so a full owner is refused alone.
  db.prepare("UPDATE justup_tasks SET kind='billing_checkout' WHERE owner_id='a'").run();
  assert.throws(()=>tasks.enqueue(input({requestKey:'fifth'})),{code:'task_limit'});
  assert.equal(tasks.enqueue(input({ownerId:'b',requestKey:'second'})).status,'pending');
  advance(1001);
  assert.equal(tasks.enqueue(input({requestKey:'fifth'})).status,'pending');
  assert.equal(db.prepare("SELECT count(*) n FROM justup_tasks WHERE owner_id='a'").get().n,1);
});
test('each lane keeps its own places; in a lane of strangers a network holding nothing displaces the largest network\'s newest waiting task', (t) => {
  const {tasks,db,advance}=setup(t,{lanes:{system:2,background:3,paid:2,trial:3,open:6}});
  const displaced=[];tasks.onTerminalFailure('search_intent',failure=>displaced.push(failure));
  const ask=(ownerId,network,access='open',extra={})=>{advance(1);return tasks.enqueue(input({ownerId,admission:{networkKey:network,access},...extra}));};
  const [a1]=[ask('a1','198.51.100.7'),ask('a2','198.51.100.7')];
  assert.throws(()=>ask('a3','198.51.100.7'),{code:'queue_busy',status:429,retryAfter:60},'a network holds at most a third of the lane');
  const b=[ask('b1','198.51.100.8'),ask('b2','198.51.100.8')];ask('c1','198.51.100.9');ask('d1','198.51.100.10');
  assert.equal(ask('e1','203.0.113.9').status,'pending','a network holding nothing gets in');
  assert.equal(tasks.get('b2',b[1].id).status,'failed');assert.equal(tasks.get('b2',b[1].id).errorCode,'queue_busy');
  assert.deepEqual(displaced.map(failure=>failure.ownerId),['b2']);
  assert.deepEqual(tasks.publicView(tasks.get('b2',b[1].id)).error,{code:'queue_busy',message:'Many searches are waiting. Try again in a minute.',retryable:true});
  assert.throws(()=>ask('c2','198.51.100.9'),{code:'queue_busy'},'a network already holding a place waits when the lane is full');
  // Other lanes keep their places while the open lane is full.
  assert.equal(ask('p1','198.51.100.7','paid').status,'pending');ask('p2','198.51.100.7','paid');
  assert.throws(()=>ask('p3','198.51.100.11','paid'),{code:'queue_busy'});
  assert.equal(ask('company','198.51.100.7','open',{kind:'company_resolution'}).status,'pending','reader background work has its own lane');
  assert.equal(tasks.enqueue(input({ownerId:'__hiring_wire__',kind:'hiring_wire'})).status,'pending');
  // Admission counts the key it is given; HTTP gives one key per IPv4 address or IPv6 /48.
  assert.deepEqual(['2001:db8:1:1::/64','2001:db8:1:2::/64','198.51.100.7'].map(networkGroup),['2001:db8:1::/48','2001:db8:1::/48','198.51.100.7']);
  ask('t1','key-one','trial');
  assert.throws(()=>ask('t2','key-one','trial'),{code:'queue_busy'});
  const lease=tasks.claim({workerId:'worker'});
  assert.equal(lease.id,a1.id);
  assert.equal(tasks.complete(lease.id,lease.leaseToken,{status:'succeeded'}),true);
  assert.equal(db.prepare('SELECT network_key FROM justup_tasks WHERE id=?').get(lease.id).network_key,null,'a finished task keeps no network key');
  assert.throws(()=>tasks.enqueue(input({ownerId:'x',admission:{networkKey:'n',access:'full'}})),{code:'invalid_input'});
});
test('with default lanes, networks refilling first never shut out a newcomer, a free-week reader or a paying reader', (t) => {
  for (const attackers of [6, 20]) {
    const {tasks,advance}=setup(t);
    const ask=(ownerId,network,access,kind='search_intent')=>{advance(1);try{return tasks.enqueue(input({ownerId,kind,requestKey:`k-${ownerId}`,admission:{networkKey:network,access}}));}catch(error){if(error.code==='queue_busy')return null;throw error;}};
    for (let round=0;round<3;round++) for (let n=0;n<attackers;n++) for (let v=0;v<8;v++) ask(`r${round}-n${n}-v${v}`,`10.0.${n}.1`,'open');
    assert.ok(ask('newcomer','192.0.2.1','open'),`${attackers} networks: a newcomer gets in`);
    for (let n=0;n<3;n++) for (let v=0;v<8;v++) ask(`trial-n${n}-v${v}`,`10.1.${n}.1`,'trial');
    assert.ok(ask('new-trial','192.0.2.2','trial'),`${attackers} networks: a free-week reader on a new network gets in`);
    assert.ok(ask('paying','10.0.0.1','paid'),`${attackers} networks: a paying reader gets in`);
  }
});
test('twelve accounts with four company requests each all get research started', (t) => {
  const {tasks,advance}=setup(t);
  const admitted=new Set();
  for (let account=0;account<12;account++) for (let request=0;request<4;request++) {
    advance(1);
    try { tasks.enqueue(input({ownerId:`account-${account}`,kind:'company_resolution',requestKey:`r${request}`,admission:{networkKey:`10.2.${account}.1`,access:'paid'}})); admitted.add(account); }
    catch (error) { assert.equal(error.code,'queue_busy'); }
  }
  assert.equal(admitted.size,12);
});
test('waiting background work gets a turn after four searches and is not preempted on it', (t) => {
  const {tasks,advance}=setup(t);
  const company=tasks.enqueue(input({ownerId:'reader',kind:'company_resolution',admission:{networkKey:'n',access:'paid'}}));
  const claims=[];
  for (let i=0;i<6;i++) {
    advance(1000);
    tasks.enqueue(input({requestKey:`search-${i}`}));
    advance(1000);
    const lease=tasks.claim({workerId:'worker'});claims.push(lease.kind);
    if (lease.kind==='company_resolution') { assert.equal(tasks.waitingAhead(lease),false,'a turn is not preempted'); break; }
    tasks.complete(lease.id,lease.leaseToken,{status:'succeeded'});
  }
  assert.deepEqual(claims,['search_intent','search_intent','search_intent','search_intent','company_resolution']);
  assert.equal(tasks.get('reader',company.id).status,'running');
});
test('a cancelled task that never ran leaves no receipt; one that ran keeps a cancelled one', (t) => {
  const {tasks,db,advance}=setup(t);
  const waiting=tasks.enqueue(input());advance(1);const running=tasks.enqueue(input({requestKey:'two'}));
  const lease=tasks.claim({workerId:'worker'});
  assert.equal(lease.id,waiting.id);
  assert.equal(tasks.cancel('a',running.id),true);
  assert.equal(tasks.get('a',running.id),null);
  assert.equal(tasks.cancel('a',waiting.id),true);
  assert.equal(tasks.get('a',waiting.id).status,'cancelled');
  assert.equal(tasks.complete(waiting.id,lease.leaseToken,{status:'succeeded'}),false);
  advance(1);const first=tasks.enqueue(input({ownerId:'c'}));advance(1);const second=tasks.enqueue(input({ownerId:'c',requestKey:'two'}));
  assert.equal(tasks.claim({workerId:'worker'}).id,first.id);
  tasks.cancelOwner('c');
  assert.deepEqual([tasks.get('c',first.id).status,tasks.get('c',second.id)],['cancelled',null]);
  assert.equal(db.prepare("SELECT count(*) n FROM justup_tasks WHERE owner_id='c'").get().n,1);
});
test('other owners\' history never refuses new work or termination, and only a proved billing result releases its receipt', t => {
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
  assert.equal(tasks.enqueue(input({ownerId:'new-owner'})).status,'pending');
  assert.equal(db.prepare('SELECT count(*) n FROM justup_tasks').get().n,2050);
});
test('the cleanup reserve does not bypass active work and recycles only after proved completion', t => {
  const {tasks,db}=setup(t,{lanes:ONE_PLACE,maxCleanupReceipts:1});
  const ordinary=tasks.enqueue(input());
  assert.throws(()=>tasks.enqueue(input({ownerId:'closing',kind:'billing_terminate',requestKey:'one',payload:{operationId:'one'}})),{code:'queue_busy'});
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
  const {tasks,db,advance}=setup(t,{lanes:ONE_PLACE,maxCleanupReceipts:1});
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
  assert.equal(tasks.get('a', next.id), null);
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
  const store=openStore(path),rival=openStore(path);t.after(()=>{rival.close();store.close();rmSync(directory,{recursive:true,force:true});});
  const tasks=createTasks({db:store.db,now:()=>100_000}),other=createTasks({db:rival.db,now:()=>100_001});
  const wire=tasks.enqueue(input({ownerId:'__hiring_wire__',kind:'hiring_wire'}));
  const foreground=other.enqueue(input({kind:'future_foreground'}));
  assert.equal(tasks.waitingAhead(wire),true);
  const claimed=tasks.claim({workerId:'worker'});
  assert.equal(claimed.id,foreground.id);assert.equal(other.claim({workerId:'racing-worker'}),null);
  tasks.complete(claimed.id,claimed.leaseToken,{status:'succeeded'});
  assert.equal(tasks.waitingAhead(wire),false);assert.equal(other.claim({workerId:'racing-worker'}).id,wire.id);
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
    const next=tasks.claim({workerId:'worker'});
    assert.notEqual(next.leaseToken,latest.leaseToken);latest=next;
    assert.equal(tasks.pauseBackground(wire.id,next.leaseToken),true);
    const paused=tasks.get(wire.ownerId,wire.id);
    assert.equal(paused.status,'pending');assert.equal(paused.attempts,0);assert.equal(paused.errorCode,null);
  }
  assert.equal(tasks.pauseBackground(wire.id,latest.leaseToken),false);
  const cancelled=tasks.enqueue(input({ownerId:'__hiring_wire__',kind:'hiring_wire',requestKey:'cancelled'}));
  const lease=tasks.claim({workerId:'worker',leaseMs:1000});advance(1001);
  assert.equal(tasks.pauseBackground(cancelled.id,lease.leaseToken),false);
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
