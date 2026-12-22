// Published Hiring Wire reads and system-owned weekly tasks. Read before wiring
// source history, the editorial model, publication or retention into the runner.
import { randomUUID } from 'node:crypto';
import { DAY, METHOD, WEEK, bounded, canonical, compileWireSnapshot, exact, iso, periodFor, renderWireItems, validateWireSelection, wireCandidates, wireError } from './hiring-wire-facts.mjs';
import { validateEditorialExecution } from './hiring-wire-editorial.mjs';
import { initializeRemovals, removalCheck } from './removals.mjs';

export const WIRE_OWNER='__hiring_wire__';
// An edition stays up for its week and one more, so a failed week keeps the last one.
const EDITION_LIFETIME=2*WEEK;
// Paid editorial calls for one edition, over all its tasks and preemptions.
const MAX_EDITORIAL_CALLS=5;
// Companies of this many earlier editions count as featured recently.
const RECENT_EDITIONS=2;
const tx=(db,fn)=>{
  db.exec('SAVEPOINT hiring_wire_write');
  try {const result=fn();db.exec('RELEASE hiring_wire_write');return result;}
  catch(error){db.exec('ROLLBACK TO hiring_wire_write; RELEASE hiring_wire_write');throw error;}
};
const parse=value=>value===null?null:JSON.parse(value);
export function createHiringWireService({db,tasks=null,now=Date.now,source=null,editorial=null,config={}}={}) {
  if(!db || typeof now!=='function' || Object.keys(config).some(key=>!['publicationLagMs','retainedEditions'].includes(key))) throw new TypeError('Invalid Hiring Wire configuration.');
  const publicationLagMs=config.publicationLagMs??2*DAY,retainedEditions=config.retainedEditions??52;
  if(!Number.isInteger(publicationLagMs) || publicationLagMs<DAY || publicationLagMs>7*DAY || !Number.isInteger(retainedEditions) || retainedEditions<8 || retainedEditions>52) throw new TypeError('Invalid Hiring Wire configuration.');
  db.exec(`CREATE TABLE IF NOT EXISTS hiring_wire_editions (
    period_id TEXT PRIMARY KEY, period_end TEXT NOT NULL UNIQUE, status TEXT NOT NULL CHECK(status IN ('pending','published')),
    created_at INTEGER NOT NULL, published_at INTEGER, snapshot_json TEXT, snapshot_sha256 TEXT, facts_json TEXT,
    prior_json TEXT, selection_json TEXT, execution_json TEXT, public_json TEXT, publication_outcome TEXT NOT NULL,
    editorial_calls INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE TABLE IF NOT EXISTS hiring_wire_executions (
    id TEXT PRIMARY KEY,period_id TEXT NOT NULL,task_id TEXT NOT NULL,started_at INTEGER NOT NULL,finished_at INTEGER,
    outcome TEXT NOT NULL CHECK(outcome IN ('running','published','failed')),error_code TEXT
  ) STRICT;
  CREATE TRIGGER IF NOT EXISTS hiring_wire_published_immutable BEFORE UPDATE ON hiring_wire_editions WHEN OLD.status='published'
    BEGIN SELECT RAISE(ABORT,'Published Hiring Wire editions are immutable'); END;
  CREATE TRIGGER IF NOT EXISTS hiring_wire_period_immutable BEFORE UPDATE ON hiring_wire_editions WHEN NEW.period_id IS NOT OLD.period_id OR NEW.period_end IS NOT OLD.period_end
    BEGIN SELECT RAISE(ABORT,'Hiring Wire periods are immutable'); END;
  CREATE TRIGGER IF NOT EXISTS hiring_wire_snapshot_immutable BEFORE UPDATE ON hiring_wire_editions
    WHEN OLD.snapshot_json IS NOT NULL AND (NEW.snapshot_json IS NOT OLD.snapshot_json OR NEW.snapshot_sha256 IS NOT OLD.snapshot_sha256 OR NEW.facts_json IS NOT OLD.facts_json OR NEW.prior_json IS NOT OLD.prior_json OR NEW.period_end IS NOT OLD.period_end)
    BEGIN SELECT RAISE(ABORT,'Hiring Wire snapshots are immutable'); END;`);
  const row=id=>db.prepare('SELECT * FROM hiring_wire_editions WHERE period_id=?').get(id);
  const latest=()=>db.prepare("SELECT public_json FROM hiring_wire_editions WHERE status='published' AND period_end>? AND period_end<=? ORDER BY period_end DESC LIMIT 1").get(new Date(now()-EDITION_LIFETIME).toISOString(),new Date(now()).toISOString());
  function enqueuePeriod(periodEnd) {
    if(!tasks?.enqueue)throw wireError('dependency_unavailable');
    const period=periodFor(periodEnd),end=iso(periodEnd);
    if(end>now() || now()-end>publicationLagMs)throw wireError('invalid_input');
    tx(db,cleanup);
    let requestKey=`edition-${period.id}`;
    for(let retry=0;retry<8;retry++) {
      const task=tasks.enqueue({ownerId:WIRE_OWNER,kind:'hiring_wire',requestKey,payload:{periodEnd}});
      if(!['failed','cancelled'].includes(task.status))return task;
      requestKey=`retry-${task.id}`;
    }
    throw wireError('task_limit');
  }
  function liveTask(task) {
    const current=tasks?.get(WIRE_OWNER,task.id);
    if(current?.kind!=='hiring_wire' || current.status!=='running' || current.leaseToken!==task.leaseToken || current.leaseUntil<=now())throw wireError('revision_conflict');
  }
  // Companies taken down on request have the same IDs here as in the import. The compiler checks the shape of the rest.
  initializeRemovals(db);
  const isRemoved=removalCheck(db);
  function withoutRemoved(snapshot) {
    if(![snapshot?.companies,snapshot?.scopes,snapshot?.postings].every(Array.isArray))return snapshot;
    const gone=new Set(snapshot.companies.map(company=>company?.id).filter(id=>typeof id==='string'&&isRemoved({company:id})));
    if(!gone.size)return snapshot;
    const scopes=snapshot.scopes.filter(scope=>!gone.has(scope?.companyId)),dropped=new Set(snapshot.scopes.filter(scope=>gone.has(scope?.companyId)).map(scope=>scope.id));
    return {...snapshot,companies:snapshot.companies.filter(company=>!gone.has(company?.id)),scopes,postings:snapshot.postings.filter(posting=>!dropped.has(posting?.scopeId))};
  }
  function previousEditions(periodEnd) {
    return db.prepare("SELECT public_json FROM hiring_wire_editions WHERE status='published' AND period_end<? ORDER BY period_end DESC LIMIT ?").all(periodEnd,RECENT_EDITIONS).map(item=>parse(item.public_json));
  }
  // The answer an earlier attempt paid for but could not publish. One the current
  // checks, model or instructions no longer accept is asked for again.
  function savedAnswer(edition,facts) {
    if(edition.selection_json===null)return null;
    try {return {selection:validateWireSelection(parse(edition.selection_json),facts),execution:validateEditorialExecution(parse(edition.execution_json),editorial?.model?.())};}
    catch(error) {if(error.code!=='invalid_output')throw error;return null;}
  }
  // Counts the call before it is sent, and keeps its answer before anything can
  // stop publication, so neither a preemption nor a failed commit pays without bound.
  async function askEditorial(task,period,facts,previousEditions,signal) {
    const refused=editorial?editorial.refusal():'dependency_unavailable';if(refused)throw wireError(refused);
    const counted=tx(db,()=>{liveTask(task);return db.prepare("UPDATE hiring_wire_editions SET editorial_calls=editorial_calls+1 WHERE period_id=? AND status='pending' AND editorial_calls<?").run(period.id,MAX_EDITORIAL_CALLS).changes===1;});
    if(!counted)throw wireError('dependency_unavailable');
    const result=bounded(await editorial.generateHiringWire({period,facts:wireCandidates(facts),previousEditions},{signal}),65_536);
    exact(result,['data','execution']);
    const selection=validateWireSelection(result.data,facts),execution=validateEditorialExecution(result.execution,editorial.model?.());
    db.prepare("UPDATE hiring_wire_editions SET selection_json=?,execution_json=? WHERE period_id=? AND status='pending'").run(canonical(selection),canonical(execution),period.id);
    return {selection,execution};
  }
  async function runTask(task,{signal}={}) {
    if(task?.kind!=='hiring_wire' || task.ownerId!==WIRE_OWNER)return {status:'failed',errorCode:'invalid_output'};
    let period,attempt;
    try {
      exact(task.payload,['periodEnd']);period=periodFor(task.payload.periodEnd);liveTask(task);
      if(signal?.aborted)throw wireError('task_timeout');
      if(iso(period.end)>now() || now()-iso(period.end)>publicationLagMs)throw wireError('dependency_unavailable');
      const existing=row(period.id);
      if(existing?.status==='published')return tx(db,()=>{liveTask(task);const output={editionId:period.id};if(!tasks.complete(task.id,task.leaseToken,{status:'succeeded',output}))throw wireError('revision_conflict');return {status:'succeeded',output,committed:true};});
      attempt=randomUUID();
      tx(db,()=>{
        liveTask(task);
        db.prepare("INSERT OR IGNORE INTO hiring_wire_editions(period_id,period_end,status,created_at,publication_outcome) VALUES (?,?,'pending',?,'pending')").run(period.id,period.end,now());
        db.prepare("UPDATE hiring_wire_executions SET outcome='failed',finished_at=?,error_code='task_interrupted' WHERE period_id=? AND outcome='running'").run(now(),period.id);
        db.prepare("INSERT INTO hiring_wire_executions(id,period_id,task_id,started_at,outcome) VALUES (?,?,?,?,'running')").run(attempt,period.id,task.id,now());
      });
      let edition=row(period.id);
      if(!edition.snapshot_json) {
        if(source?.authoritative!==true || typeof source.readSnapshot!=='function')throw wireError('dependency_unavailable');
        const snapshot=withoutRemoved(await source.readSnapshot({periodEnd:period.end,signal}));
        if(signal?.aborted)throw wireError('task_timeout');
        if(snapshot?.sourceVersion!==source.version)throw wireError('dependency_unavailable');
        const compiled=compileWireSnapshot(snapshot,{periodEnd:period.end,now:now()});
        // Evidence stays bounded separately from the public edition and never
        // enters the editorial model context, browser projection or task result.
        bounded(compiled.snapshot,4*1024*1024);
        tx(db,()=>{
          liveTask(task);const current=row(period.id);if(current.snapshot_json)return;
          db.prepare('UPDATE hiring_wire_editions SET snapshot_json=?,snapshot_sha256=?,facts_json=?,prior_json=? WHERE period_id=?').run(canonical(compiled.snapshot),compiled.snapshotSha256,canonical({version:compiled.factsVersion,facts:compiled.facts,suppressed:compiled.suppressed}),canonical(previousEditions(period.end)),period.id);
        });
        edition=row(period.id);
      }
      // A company can be removed between the snapshot and the editorial call, and during the call.
      const factSet=parse(edition.facts_json),previous=parse(edition.prior_json);
      factSet.facts=factSet.facts.filter(fact=>!isRemoved({company:fact.company.id}));
      if(!factSet.facts.some(f=>f.current+f.previous>0))throw wireError('dependency_unavailable');
      const {selection,execution}=savedAnswer(edition,factSet.facts)??await askEditorial(task,period,factSet.facts,previous,signal);
      return tx(db,()=>{
        liveTask(task);
        if(signal?.aborted)throw wireError('task_timeout');
        if(now()-iso(period.end)>publicationLagMs || canonical(previousEditions(period.end))!==canonical(previous) || db.prepare("SELECT 1 FROM hiring_wire_editions WHERE status='published' AND period_end>=?").get(period.end))throw wireError('revision_conflict');
        const publicEdition=bounded({id:period.id,title:'Hiring Wire',period:{start:period.start,end:period.end,previousStart:period.previousStart},snapshotAt:period.end,publishedAt:new Date(now()).toISOString(),expiresAt:new Date(iso(period.end)+EDITION_LIFETIME).toISOString(),methodology:METHOD,items:renderWireItems(selection,factSet.facts)},16_384);
        if(publicEdition.items.some(item=>isRemoved({company:item.company.id})))throw wireError('revision_conflict');
        const output={editionId:period.id};
        if(!tasks.complete(task.id,task.leaseToken,{status:'succeeded',output}))throw wireError('revision_conflict');
        db.prepare("UPDATE hiring_wire_editions SET status='published',published_at=?,selection_json=?,execution_json=?,public_json=?,publication_outcome='published' WHERE period_id=?").run(now(),canonical(selection),canonical(execution),canonical(publicEdition),period.id);
        db.prepare("UPDATE hiring_wire_executions SET outcome='published',finished_at=? WHERE id=?").run(now(),attempt);
        db.prepare("DELETE FROM hiring_wire_editions WHERE status='published' AND period_id NOT IN (SELECT period_id FROM hiring_wire_editions WHERE status='published' ORDER BY period_end DESC LIMIT ?)").run(retainedEditions);
        cleanup();
        return {status:'succeeded',output,committed:true};
      });
    } catch(error) {
      const preempted=signal?.aborted&&signal.reason?.code==='task_preempted';
      const code=preempted?'task_preempted':['dependency_unavailable','model_budget_exhausted','task_timeout','revision_conflict','invalid_output'].includes(error.code)?error.code:'invalid_output';
      if(attempt)tx(db,()=>{
        db.prepare("UPDATE hiring_wire_executions SET outcome='failed',finished_at=?,error_code=? WHERE id=? AND outcome='running'").run(now(),code,attempt);
        db.prepare("UPDATE hiring_wire_editions SET publication_outcome=? WHERE period_id=? AND status='pending'").run(code,period.id);
        cleanup();
      });
      return {status:preempted?'paused':'failed',errorCode:code};
    }
  }
  function cleanup() {
    db.prepare("DELETE FROM hiring_wire_editions WHERE status='pending' AND created_at<?").run(now()-30*DAY);
    db.prepare('DELETE FROM hiring_wire_executions WHERE started_at<?').run(now()-30*DAY);
    db.exec('DELETE FROM hiring_wire_executions WHERE id NOT IN (SELECT id FROM hiring_wire_executions ORDER BY started_at DESC,id DESC LIMIT 256)');
  }
  function publicRoute(ctx) {
    if(ctx.method!=='GET')return null;
    let value;
    if(ctx.path==='/hiring-wire')value=latest();
    else if(/^\/hiring-wire\/editions\/\d{4}-\d\d-\d\d$/u.test(ctx.path))value=db.prepare("SELECT public_json FROM hiring_wire_editions WHERE period_id=? AND status='published'").get(ctx.path.slice(-10));
    else return null;
    return {status:200,body:{state:value?'published':'unavailable',edition:value?parse(value.public_json):null}};
  }
  return {publicRoute,capabilities:()=>({hiringWire:!!latest()}),enqueuePeriod,runTask,cleanup,
    taskResult:()=>undefined,deleteAccountData:()=>{}};
}
