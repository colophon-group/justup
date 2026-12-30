import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from './store.mjs';
import { createTasks, DEFAULT_LANES, readerAdmission, WIRE_PAUSE_MS } from './tasks.mjs';
import { databaseFile } from './fixtures/database-file.mjs';
import { ensureOwner } from './fixtures/owners.mjs';
const withOwners = (db, tasks) => ({ ...tasks, enqueue(args) { if (typeof args?.ownerId === 'string' && args.ownerId) ensureOwner(db, args.ownerId); return tasks.enqueue(args); } });
function setup(t, config = {}) {
  const s = openStore(); t.after(() => s.close()); let at = 100_000;
  return { db: s.db, tasks: withOwners(s.db, createTasks({ db: s.db, now: () => at, ...config })), advance: (v) => { at += v; } };
}
const ONE_PLACE = { system: 1, billing: 1, background: 1, backgroundPaid: 1, paid: 1, trial: 1, open: 1 };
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
  let store=openStore(databaseFile(path)),at=100_000;
  t.after(()=>{store.close();rmSync(directory,{recursive:true,force:true});});
  let tasks=withOwners(store.db,createTasks({db:store.db,now:()=>at})),first;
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
  // The Wire runs in the background place, beside the reader task.
  assert.equal(tasks.claim({workerId:'worker'}).id,next.id);
  assert.equal(tasks.claim({workerId:'worker'}),null,'the reader place runs one task');
  assert.equal(tasks.claim({workerId:'worker',place:'background'}).id,wire.id);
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
  const {tasks,db,advance}=setup(t,{lanes:{system:2,billing:2,background:3,backgroundPaid:1,paid:2,trial:3,open:6}});
  const displaced=[];tasks.onTerminalFailure('search_intent',failure=>displaced.push(failure));
  const ask=(ownerId,network,access='open',extra={})=>{advance(1);return tasks.enqueue(input({ownerId,admission:{networkKey:network,access},...extra}));};
  ask('a1','198.51.100.7');ask('a2','198.51.100.7');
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
  ask('t1','key-one','trial');
  assert.throws(()=>ask('t2','key-one','trial'),{code:'queue_busy'});
  const lease=tasks.claim({workerId:'worker'});
  assert.equal(lease.ownerId,'p1','the system lane holds only the Wire, whose turn comes later, so the paid lane goes first');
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
test('twelve accounts with four company requests each all get research started, and paid access keeps its places', (t) => {
  const {tasks,advance}=setup(t);
  const request=(owner,key,networkKey,access)=>{advance(1);return tasks.enqueue(input({ownerId:owner,kind:'company_resolution',requestKey:key,admission:{networkKey,access}}));};
  const admitted=new Set();
  for (let account=0;account<12;account++) for (let r=0;r<4;r++) {
    try { request(`account-${account}`,`r${r}`,`net-${account}`,'open'); admitted.add(account); }
    catch (error) { assert.equal(error.code,'company_queue_busy'); assert.equal(error.message,'Many company requests are waiting.'); }
  }
  assert.equal(admitted.size,12);
  for (let p=0;p<2;p++) for (let r=0;r<4;r++) assert.equal(request(`paid-${p}`,`r${r}`,`paid-net-${p}`,'paid').status,'pending','paid access has its own places');
});
test('paid work is claimed first, other lanes take turns from a stored position, and four paid claims in a row let one other through', (t) => {
  const {tasks,db,advance}=setup(t);
  const add=(ownerId,access,extra={})=>{advance(1);return tasks.enqueue(input({ownerId,requestKey:`k${ownerId}`,admission:access?{networkKey:ownerId,access}:null,...extra}));};
  const claimAll=(place='reader')=>{const order=[];for(let lease;(lease=tasks.claim({workerId:'worker',place}));){order.push(lease.ownerId);tasks.complete(lease.id,lease.leaseToken,{status:'succeeded'});}return order;};
  for (const owner of ['o1','o2','o3']) add(owner,'open');
  for (const owner of ['t1','t2']) add(owner,'trial');
  add('c1','open',{kind:'company_resolution'});add('m1','open',{kind:'ai_match'});
  add('__hiring_wire__',null,{kind:'hiring_wire'});
  add('c2','open',{kind:'company_resolution'});add('c3','paid',{kind:'company_resolution'});
  add('s1',null);
  add('b1','open',{kind:'billing_checkout'});
  add('p1','paid');add('p2','paid');
  // AI filter batches are reader work; company research and the Wire take turns in the background place.
  assert.deepEqual(claimAll(),['p1','p2','s1','t1','o1','m1','t2','o2','o3']);
  assert.deepEqual(claimAll('background'),['c3','c1','__hiring_wire__','c2']);
  assert.deepEqual(claimAll('billing'),['b1']);
  for (let i=0;i<6;i++) add(`q${i}`,'paid');
  add('o4','open');add('o5','open');
  assert.deepEqual(claimAll(),['q0','q1','q2','q3','o4','q4','q5','o5']);
  // The position is its own row: deleting task rows does not move it.
  add('t3','trial');add('m2','open',{kind:'ai_match'});
  db.prepare("DELETE FROM justup_tasks WHERE status<>'pending'").run();
  assert.equal(tasks.claim({workerId:'worker'}).ownerId,'m2','after the open lane comes the background lane');
  assert.equal(db.prepare("SELECT position FROM justup_task_turn WHERE place='reader'").get().position,4);
});
test('paid searches go before paid AI filter batches, which still get one claim in every six', (t) => {
  const {tasks,advance}=setup(t,{maxPendingPerOwner:16});
  const claimAll=()=>{const order=[];for(let lease;(lease=tasks.claim({workerId:'worker'}));){order.push(lease.kind==='ai_match'?'batch':'search');tasks.complete(lease.id,lease.leaseToken,{status:'succeeded'});}return order;};
  for (let i=0;i<8;i++) { advance(1);tasks.enqueue(input({ownerId:`batcher-${i%4}`,kind:'ai_match',requestKey:`b${i}`,admission:{networkKey:'b',access:'paid'}})); }
  for (let i=0;i<4;i++) { advance(1);tasks.enqueue(input({ownerId:`payer-${i}`,requestKey:'s',admission:{networkKey:'p',access:'paid'}})); }
  // Searches that arrived after eight batches still go first, two at a time; a batch has a turn in between.
  assert.deepEqual(claimAll(),['search','search','batch','search','search','batch','batch','batch','batch','batch','batch','batch']);
  // A steady stream of paid searches does not starve batches.
  const order=[];
  for (let i=0;i<4;i++) { advance(1);tasks.enqueue(input({ownerId:`batcher-${i}`,kind:'ai_match',requestKey:`late${i}`,admission:{networkKey:'b',access:'paid'}})); }
  for (let i=0;i<12;i++) {
    advance(1);tasks.enqueue(input({ownerId:`stream-${i}`,requestKey:'s',admission:{networkKey:'p',access:'paid'}}));
    const lease=tasks.claim({workerId:'worker'});order.push(lease.kind==='ai_match'?'batch':'search');tasks.complete(lease.id,lease.leaseToken,{status:'succeeded'});
  }
  assert.ok(order.filter(kind=>kind==='batch').length>=2,'a batch in every six claims while searches keep coming');
  assert.ok(!order.join(',').includes(Array(6).fill('search').join(',')),'never six searches in a row while a batch waits');
});
test('a paid search waits for at most the running reader task and one other', (t) => {
  const {tasks,advance}=setup(t,{maxPendingPerOwner:16});
  for (let i=0;i<6;i++) { advance(1);tasks.enqueue(input({ownerId:`batcher-${i%4}`,kind:'ai_match',requestKey:`b${i}`,admission:{networkKey:'b',access:'paid'}})); }
  for (let i=0;i<6;i++) { advance(1);tasks.enqueue(input({ownerId:`o${i}`,requestKey:'k',admission:{networkKey:`n${i}`,access:'open'}})); }
  for (let arrival=0;arrival<12;arrival++) {
    const running=tasks.claim({workerId:'worker'});
    advance(1);const paid=tasks.enqueue(input({ownerId:`payer-${arrival}`,requestKey:'s',admission:{networkKey:'p',access:'paid'}}));
    tasks.complete(running.id,running.leaseToken,{status:'succeeded'});
    let claims=0;
    for (let lease;(lease=tasks.claim({workerId:'worker'}));) { claims++;tasks.complete(lease.id,lease.leaseToken,{status:'succeeded'});if(lease.id===paid.id)break; }
    assert.ok(claims<=2,`arrival ${arrival}: claimed after ${claims} claims`);
    advance(1);tasks.enqueue(input({ownerId:`refill-b-${arrival}`,kind:'ai_match',requestKey:'b',admission:{networkKey:`rb${arrival}`,access:'paid'}}));
    advance(1);tasks.enqueue(input({ownerId:`refill-o-${arrival}`,requestKey:'k',admission:{networkKey:`ro${arrival}`,access:'open'}}));
  }
});
test('a paid task arriving while the paid lane is idle waits only for the running reader task', (t) => {
  const {tasks,advance}=setup(t);
  for (let i=0;i<12;i++) { advance(1);tasks.enqueue(input({ownerId:`o${i}`,requestKey:'k',admission:{networkKey:`n${i%6}`,access:i%2?'open':'trial'}})); }
  const running=tasks.claim({workerId:'worker'});
  advance(1);const paid=tasks.enqueue(input({ownerId:'payer',admission:{networkKey:'p',access:'paid'}}));
  tasks.complete(running.id,running.leaseToken,{status:'succeeded'});
  assert.equal(tasks.claim({workerId:'worker'}).id,paid.id);
});
test('a lookup runs in the background place beside reader work and nothing interrupts it', (t) => {
  const {tasks,advance}=setup(t);
  const company=tasks.enqueue(input({ownerId:'reader',kind:'company_resolution',admission:{networkKey:'n',access:'open'}}));
  advance(1);const search=tasks.enqueue(input({ownerId:'payer',admission:{networkKey:'p',access:'paid'}}));
  const lease=tasks.claim({workerId:'worker',place:'background'});
  assert.equal(lease.id,company.id);
  assert.equal(tasks.claim({workerId:'worker'}).id,search.id);
  assert.equal(tasks.claim({workerId:'worker',place:'background'}),null);
  assert.equal(tasks.get('reader',company.id).status,'running');
  assert.equal(tasks.waitingAhead('company_resolution'),false);assert.equal(tasks.pauseBackground(company.id,lease.leaseToken),false);
  assert.throws(()=>tasks.claim({workerId:'worker',place:'other'}),{code:'invalid_input'});
});
test('checkout and portal have their own lane shared by network; termination keeps its system places', (t) => {
  const {tasks,advance}=setup(t);
  const checkout=(owner,networkKey)=>{advance(1);return tasks.enqueue(input({ownerId:owner,kind:'billing_checkout',requestKey:owner,admission:{networkKey,access:'open'}}));};
  checkout('a','n1');checkout('b','n1');
  assert.throws(()=>checkout('c','n1'),{code:'billing_queue_busy',message:'Many billing requests are waiting.',status:429});
  checkout('c','n2');checkout('d','n3');
  assert.throws(()=>checkout('e','n4'),{code:'billing_queue_busy'},'checkout never displaces another reader\'s payment');
  for (let i=0;i<4;i++) assert.equal(tasks.enqueue(input({ownerId:`closing-${i}`,kind:'billing_terminate',requestKey:'t',payload:{operationId:'t'}})).status,'pending');
});
test('a lane refuses at once unless the largest network holds at least two tasks', (t) => {
  const {tasks,advance}=setup(t,{lanes:{...ONE_PLACE,open:3}});
  const ask=(owner,networkKey)=>{advance(1);return tasks.enqueue(input({ownerId:owner,admission:{networkKey,access:'open'}}));};
  const held=[ask('a','n1'),ask('b','n2'),ask('c','n3')];
  assert.throws(()=>ask('d','n4'),{code:'queue_busy',message:'Many searches are waiting.'});
  assert.deepEqual(held.map(task=>tasks.get(task.ownerId,task.id).status),['pending','pending','pending']);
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
    (id,owner_id,kind,request_key,payload_json,status,created_at,updated_at,lane)
    VALUES (?,?, 'search_intent', ?,?,'succeeded',100000,100000,'system')`);
  for(let i=0;i<2048;i++) { ensureOwner(db,`owner-${i}`); seed.run(`ordinary-${i}`,`owner-${i}`,`request-${i}`,JSON.stringify({query:'Engineer'})); }
  const ordinaryRetry=tasks.enqueue(input({ownerId:'owner-0',requestKey:'request-0'}));
  assert.equal(ordinaryRetry.id,'ordinary-0');
  const termination=tasks.enqueue(input({ownerId:'closing-owner',kind:'billing_terminate',requestKey:'termination:1',payload:{operationId:'operation-1'}}));
  assert.equal(termination.status,'pending');
  assert.equal(tasks.delete('closing-owner',termination.id),false);
  assert.equal(release('closing-owner',termination.id,()=>true),false);
  const lease=tasks.claim({workerId:'worker',place:'billing'});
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
  assert.throws(()=>tasks.enqueue(input({ownerId:'closing',kind:'billing_terminate',requestKey:'one',payload:{operationId:'one'}})),{code:'billing_queue_busy'});
  const firstLease=tasks.claim({workerId:'worker'});
  assert.equal(tasks.complete(ordinary.id,firstLease.leaseToken,{status:'succeeded'}),true);
  const first=tasks.enqueue(input({ownerId:'closing',kind:'billing_terminate',requestKey:'one',payload:{operationId:'one'}}));
  const cleanupLease=tasks.claim({workerId:'worker',place:'billing'});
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
  lease=tasks.claim({workerId:'worker',place:'billing'});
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
  for (const code of ['task_interrupted', 'provider_unavailable', 'dependency_unavailable', 'task_timeout', 'rate_limit']) {
    assert.equal(tasks.publicView({ ...task, status: 'failed', errorCode: code }).error.retryable, true);
  }
  for (const code of ['invalid_output', 'free_searches_used_month', 'provider_secret_value']) {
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
test('two stores share one lease and one turn position per place', t => {
  const directory=mkdtempSync(join(tmpdir(),'task-priority-')),path=join(directory,'queue.sqlite');
  const store=openStore(databaseFile(path)),rival=openStore(path);t.after(()=>{rival.close();store.close();rmSync(directory,{recursive:true,force:true});});
  let at=100_000;
  const tasks=withOwners(store.db,createTasks({db:store.db,now:()=>at++})),other=withOwners(rival.db,createTasks({db:rival.db,now:()=>at++}));
  const system=other.enqueue(input({kind:'future_system'}));
  const trial=tasks.enqueue(input({ownerId:'reader',admission:{networkKey:'n',access:'trial'}}));
  const claimed=tasks.claim({workerId:'worker'});
  assert.equal(claimed.id,system.id,'the system lane\'s turn comes first');assert.equal(other.claim({workerId:'racing-worker'}),null);
  tasks.complete(claimed.id,claimed.leaseToken,{status:'succeeded'});
  other.enqueue(input({ownerId:'later',kind:'future_system'}));
  assert.equal(other.claim({workerId:'racing-worker'}).id,trial.id,'the other store continues from the stored position');
});
test('a background pause compares the live lease, never resurrects a task and is not an attempt', t => {
  const {tasks,advance}=setup(t,{maxAttempts:2});
  const wire=tasks.enqueue(input({ownerId:'__hiring_wire__',kind:'hiring_wire'}));
  const first=tasks.claim({workerId:'worker',place:'background'});
  assert.equal(tasks.pauseBackground(wire.id,'wrong-lease'),false);
  assert.equal(tasks.pauseBackground(wire.id,first.leaseToken),true);
  assert.equal(tasks.get(wire.ownerId,wire.id).status,'pending');
  assert.equal(tasks.pauseBackground(wire.id,first.leaseToken),false);
  let latest=first;
  for(let i=0;i<4;i++){
    advance(WIRE_PAUSE_MS-1);assert.equal(tasks.claim({workerId:'worker',place:'background'}),null,'a preempted edition waits');
    assert.equal(tasks.claim({workerId:'worker',kinds:['hiring_wire']}),null);advance(1);
    const next=tasks.claim({workerId:'worker',place:'background'});
    assert.notEqual(next.leaseToken,latest.leaseToken);latest=next;
    assert.equal(tasks.pauseBackground(wire.id,next.leaseToken),true);
    const paused=tasks.get(wire.ownerId,wire.id);
    assert.equal(paused.status,'pending');assert.equal(paused.attempts,0);assert.equal(paused.errorCode,'task_preempted');
  }
  assert.equal(tasks.pauseBackground(wire.id,latest.leaseToken),false);
  const cancelled=tasks.enqueue(input({ownerId:'__hiring_wire__',kind:'hiring_wire',requestKey:'cancelled'}));
  const lease=tasks.claim({workerId:'worker',leaseMs:1000,place:'background'});advance(1001);
  assert.equal(tasks.pauseBackground(cancelled.id,lease.leaseToken),false);
});
test('company research is not preemptable, while waiting company research still ranks ahead of Wire', t => {
  const {tasks}=setup(t);
  const company=tasks.enqueue(input({kind:'company_resolution',requestKey:'company'}));
  assert.equal(tasks.waitingAhead('hiring_wire'),true);
  const lease=tasks.claim({workerId:'worker',place:'background'});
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
  const wire=tasks.enqueue(input({ownerId:'__hiring_wire__',kind:'hiring_wire'}));tasks.claim({workerId:'worker',leaseMs:1000,place:'background'});
  advance(1001);tasks.recover();
  assert.equal(tasks.get(wire.ownerId,wire.id).status,'pending');assert.equal(tasks.claim({workerId:'restart',place:'background'}).id,wire.id);
});

test('every terminal failure reaches the listeners of its kind, whether the handler, the runner or recovery failed it', t => {
  const {tasks,advance}=setup(t,{maxAttempts:1}),seen=[];
  tasks.onTerminalFailure('company_resolution',task=>seen.push([task.id,task.ownerId,task.errorCode]));
  assert.throws(()=>tasks.onTerminalFailure('company_resolution',null),TypeError);
  const handled=tasks.enqueue(input({kind:'company_resolution',requestKey:'handled'}));
  let lease=tasks.claim({workerId:'worker',place:'background'});
  assert.equal(tasks.complete(handled.id,lease.leaseToken,{status:'failed',errorCode:'task_timeout'}),true);
  const expired=tasks.enqueue(input({kind:'company_resolution',requestKey:'expired'}));
  tasks.claim({workerId:'worker',leaseMs:1000,place:'background'});advance(1001);tasks.recover();
  assert.equal(tasks.get('a',expired.id).status,'failed');
  const other=tasks.enqueue(input({requestKey:'other'}));lease=tasks.claim({workerId:'worker'});
  tasks.complete(other.id,lease.leaseToken,{status:'failed',errorCode:'task_failed'});
  const succeeded=tasks.enqueue(input({kind:'company_resolution',requestKey:'fine'}));lease=tasks.claim({workerId:'worker',place:'background'});
  tasks.complete(succeeded.id,lease.leaseToken,{status:'succeeded'});
  assert.deepEqual(seen,[[handled.id,'a','task_timeout'],[expired.id,'a','task_interrupted']]);
});
test('billing work has its own place: with every reader lane full and a reader task running, a termination, a check and a checkout are each claimed at once', (t) => {
  const { tasks, advance } = setup(t);
  for (const [access, size] of [['paid', DEFAULT_LANES.paid], ['trial', DEFAULT_LANES.trial], ['open', DEFAULT_LANES.open]])
    for (let i = 0; i < size; i++) { advance(1); tasks.enqueue(input({ ownerId: `${access}-${i}`, requestKey: `r${i}`, admission: { networkKey: `${access}-net-${i % 3}`, access } })); }
  const running = tasks.claim({ workerId: 'worker' }); assert.equal(running.kind, 'search_intent');
  const billing = [
    tasks.enqueue(input({ ownerId: 'closing', kind: 'billing_terminate', requestKey: 'termination:1', payload: { operationId: 'a' } })),
    tasks.enqueue(input({ ownerId: 'checked', kind: 'billing_reconcile', requestKey: 'scheduled', payload: { operationId: 'b' }, ownerLimit: false })),
    tasks.enqueue(input({ ownerId: 'buyer', kind: 'billing_checkout', requestKey: 'buy', payload: { operationId: 'c' }, admission: { networkKey: 'shop', access: 'open' } })),
  ];
  const claimed = [];
  for (let i = 0; i < 3; i++) {
    const lease = tasks.claim({ workerId: 'worker', place: 'billing' }); claimed.push(lease.id);
    assert.equal(tasks.claim({ workerId: 'worker', place: 'billing' }), null, 'one billing task at a time');
    tasks.complete(lease.id, lease.leaseToken, { status: 'succeeded', output: {} });
  }
  assert.deepEqual(claimed.sort(), billing.map((task) => task.id).sort());
  assert.equal(tasks.get(running.ownerId, running.id).status, 'running');
});
test('the billing place claims two from the billing lane for each one of system work', (t) => {
  const { tasks, advance } = setup(t);
  for (const n of [1, 2, 3]) { advance(1); tasks.enqueue(input({ ownerId: `buyer-${n}`, kind: 'billing_checkout', requestKey: 'buy', payload: { operationId: `c${n}` }, admission: { networkKey: `shop-${n}`, access: 'open' } })); }
  for (const n of [1, 2]) { advance(1); tasks.enqueue(input({ ownerId: `checked-${n}`, kind: 'billing_reconcile', requestKey: 'scheduled', payload: { operationId: `s${n}` }, ownerLimit: false })); }
  const order = [];
  for (let lease; (lease = tasks.claim({ workerId: 'worker', place: 'billing' }));) { order.push(lease.ownerId); tasks.complete(lease.id, lease.leaseToken, { status: 'succeeded', output: {} }); }
  assert.deepEqual(order, ['buyer-1', 'buyer-2', 'checked-1', 'buyer-3', 'checked-2']);
});
test('cleanup removes finished records after the retention without new work, and keeps active work and termination receipts', (t) => {
  const { tasks, advance } = setup(t, { retentionMs: 1000 });
  const finish = (task) => { const lease = tasks.claim({ workerId: 'worker', kinds: [task.kind] }); assert.equal(lease.id, task.id); tasks.complete(lease.id, lease.leaseToken, { status: 'succeeded' }); };
  const done = tasks.enqueue(input({ requestKey: 'done' })); finish(done);
  const closing = tasks.enqueue(input({ ownerId: 'closing', kind: 'billing_terminate', requestKey: 'termination:1', payload: { operationId: 'op' } })); finish(closing);
  const waiting = tasks.enqueue(input({ requestKey: 'waiting' }));
  advance(999); tasks.cleanup(); assert.equal(tasks.get('a', done.id).status, 'succeeded');
  advance(1); tasks.cleanup();
  assert.equal(tasks.get('a', done.id), null); assert.equal(tasks.get('a', waiting.id).status, 'pending'); assert.equal(tasks.get('closing', closing.id).status, 'succeeded');
});
test('the lane of a request follows accessTier, and every free account is trial', () => {
  const access = viewer => readerAdmission({ viewer, networkKey: 'n1' }).access;
  assert.deepEqual([{}, { access: { kind: 'free', fullAccess: true } }, { access: { kind: 'free', fullAccess: true, legacy: true } }, { access: { kind: 'paid', fullAccess: true } }, { access: { kind: 'pending', fullAccess: false } }].map(access),
    ['open', 'trial', 'trial', 'paid', 'open']);
});
