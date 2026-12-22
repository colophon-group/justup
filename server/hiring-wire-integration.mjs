// Fixed public-reader and private weekly-runner composition. Read before wiring
// Wire into the existing API/queue; this module starts no process or timer.
import { isAbsolute,resolve } from 'node:path';
import { createHiringWireService,WIRE_OWNER } from './hiring-wire.mjs';
import { transaction } from './store.mjs';

const DAY=86_400_000,MAX_ATTEMPTS=3,LAG=2*DAY;
const RETRY_MS=[0,15*60_000,2*60*60_000];
const SOURCE_POLL_MS=15*60_000;
const exact=(value,keys)=>value!==null&&typeof value==='object'&&!Array.isArray(value)
  &&Object.getPrototypeOf(value)===Object.prototype&&Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
const invalid=()=>new TypeError('Invalid Hiring Wire integration configuration.');

// The API deliberately accepts only published storage and a clock. Private
// configuration and source/model constructors are loaded only in runner setup.
export function createHiringWireApi({db,now=Date.now}={}) {
  const reader=createHiringWireService({db,now});
  return Object.freeze({publicRoute:reader.publicRoute,capabilities:reader.capabilities});
}

export function hiringWirePeriodEnd(at) {
  if(!Number.isSafeInteger(at)||at<0)throw invalid();
  const day=new Date(at);day.setUTCHours(0,0,0,0);
  day.setUTCDate(day.getUTCDate()-(day.getUTCDay()+6)%7);
  return day.toISOString();
}

export const validWireConfiguration=value=>value===undefined||exact(value,['enabled'])&&typeof value.enabled==='boolean';

// client: the runner's model client, or null when no model is configured.
// The source factory is an isolated-test seam; operator JSON cannot select a
// module, command, provider, schema or factory.
export async function createHiringWireRunner({db,tasks,now=Date.now,hiringWire,sourceCoverage,client=null,factories={}}={}) {
  if(!validWireConfiguration(hiringWire)||typeof now!=='function'||!db||!tasks)throw invalid();
  if(Object.keys(factories).some(key=>key!=='source')||Object.values(factories).some(value=>typeof value!=='function'))throw invalid();
  let source=null,editorial=null;
  if(sourceCoverage!==undefined) {
    if(!exact(sourceCoverage,['directory','sourceVersion'])||typeof sourceCoverage.directory!=='string'
      ||!isAbsolute(sourceCoverage.directory)||resolve(sourceCoverage.directory)!==sourceCoverage.directory)throw invalid();
    const {createSourceCoverageReader,SOURCE_COVERAGE_VERSIONS}=await import('./source-coverage.mjs');
    if(!SOURCE_COVERAGE_VERSIONS.includes(sourceCoverage.sourceVersion))throw invalid();
    if(hiringWire?.enabled===true) {
      source=(factories.source??createSourceCoverageReader)({...sourceCoverage});
      if(source?.version!==sourceCoverage.sourceVersion)throw invalid();
    }
  }
  if(hiringWire?.enabled===true) {
    const {createHiringWireEditorial}=await import('./hiring-wire-editorial.mjs');
    editorial=createHiringWireEditorial({client});
  }
  const service=createHiringWireService({db,tasks,now,source,editorial});
  db.exec(`CREATE TABLE IF NOT EXISTS hiring_wire_schedule (
    period_end TEXT PRIMARY KEY,task_id TEXT,attempts INTEGER NOT NULL CHECK(attempts BETWEEN 0 AND 3),
    next_attempt INTEGER NOT NULL,outcome TEXT NOT NULL
  ) STRICT;`);
  const scheduled=end=>db.prepare('SELECT * FROM hiring_wire_schedule WHERE period_end=?').get(end);
  async function beforeClaim() {
    if(hiringWire?.enabled!==true)return {state:'disabled'};
    if(!source)return {state:'source_unconfigured'};
    let at=now();
    const end=hiringWirePeriodEnd(at),endAt=Date.parse(end);
    if(at-endAt>LAG)return {state:'publication_window_closed',periodEnd:end};
    // One row per UTC week bounds restart/poll behavior independently of task
    // retention. No source history is inferred or synthesized by the schedule.
    db.prepare('INSERT OR IGNORE INTO hiring_wire_schedule VALUES (?,NULL,0,?,\'pending\')').run(end,endAt);
    db.prepare('DELETE FROM hiring_wire_schedule WHERE period_end<?').run(new Date(endAt-52*7*DAY).toISOString());
    let schedule=scheduled(end),task=schedule.task_id?tasks.get(WIRE_OWNER,schedule.task_id):null;
    if(task&&['pending','running'].includes(task.status))return {state:task.status,periodEnd:end};
    if(task?.status==='succeeded') {
      if(schedule.outcome!=='published')db.prepare("UPDATE hiring_wire_schedule SET outcome='published' WHERE period_end=? AND task_id=?").run(end,task.id);
      return {state:'published',periodEnd:end};
    }
    if(task) {
      const outcome=task.status==='cancelled'?'cancelled':task.errorCode??'task_failed';
      if(schedule.outcome!==outcome&&!(schedule.outcome==='awaiting_source'&&outcome==='dependency_unavailable')) {
        // A spent daily budget is no attempt: the next day's is used instead.
        const ended=Date.parse(task.updatedAt),overBudget=outcome==='model_budget_exhausted';
        const attempts=schedule.attempts-(overBudget?1:0),retryAt=overBudget?(Math.floor(ended/DAY)+1)*DAY:ended+(RETRY_MS[schedule.attempts]??0);
        const record=db.prepare(`UPDATE hiring_wire_schedule SET outcome=?,next_attempt=?,attempts=?
          WHERE period_end=? AND task_id=? AND attempts=? AND next_attempt=? AND outcome=?`)
          .run(outcome,retryAt,attempts,end,task.id,schedule.attempts,schedule.next_attempt,schedule.outcome);
        if(!record.changes)return {state:scheduled(end)?.outcome??'task_unavailable',periodEnd:end};
        schedule={...schedule,outcome,attempts,next_attempt:retryAt};
      }
      // A failed attempt is repeated on the frozen facts, within the bounded
      // backoff. A cancelled one stays cancelled.
      if(outcome==='cancelled')return {state:outcome,periodEnd:end};
    } else if(schedule.task_id) {
      // A removed terminal task is not permission to recreate an old edition.
      return {state:'task_unavailable',periodEnd:end};
    } else if(schedule.attempts>0&&!['task_limit','awaiting_source'].includes(schedule.outcome)) {
      return {state:schedule.outcome,periodEnd:end};
    }
    if(schedule.attempts>=MAX_ATTEMPTS||at<schedule.next_attempt)return {state:schedule.outcome,periodEnd:end};
    // A missing delivery never occupies the shared lease or spends an
    // editorial retry. A frozen snapshot can be retried after inbox retirement.
    const frozen=db.prepare('SELECT 1 FROM hiring_wire_editions WHERE period_end=? AND snapshot_sha256 IS NOT NULL').get(end);
    if(!frozen&&typeof source.hasSnapshot==='function') {
      const available=await source.hasSnapshot({periodEnd:end});
      at=now();
      if(at<endAt||at-endAt>LAG)return {state:'publication_window_closed',periodEnd:end};
      if(at<schedule.next_attempt)return {state:schedule.outcome,periodEnd:end};
      if(!available) {
        const wait=db.prepare(`UPDATE hiring_wire_schedule SET outcome='awaiting_source',next_attempt=?
          WHERE period_end=? AND task_id IS ? AND attempts=? AND next_attempt=? AND outcome=?`)
          .run(at+SOURCE_POLL_MS,end,schedule.task_id,schedule.attempts,schedule.next_attempt,schedule.outcome);
        return {state:wait.changes?'awaiting_source':scheduled(end)?.outcome??'task_unavailable',periodEnd:end};
      }
    }
    // Revalidate after file I/O. Queue admission and its schedule reference
    // commit together, so a competing scheduler cannot skip task backoff.
    return transaction(db,()=>{
      at=now();
      if(at<endAt||at-endAt>LAG)return {state:'publication_window_closed',periodEnd:end};
      const current=scheduled(end);
      if(!current)return {state:'task_unavailable',periodEnd:end};
      if(current.task_id!==schedule.task_id||current.attempts!==schedule.attempts
        ||current.next_attempt!==schedule.next_attempt||current.outcome!==schedule.outcome||at<current.next_attempt) {
        return {state:current.outcome,periodEnd:end};
      }
      try {task=service.enqueuePeriod(end);}
      catch(error) {
        // A full queue lane is the same wait as the queue's own limit.
        const outcome=['task_limit','queue_busy'].includes(error?.code)?'task_limit':'invalid_output';
        db.prepare('UPDATE hiring_wire_schedule SET attempts=min(3,attempts+1),outcome=?,next_attempt=? WHERE period_end=?')
          .run(outcome,at+(RETRY_MS[schedule.attempts+1]??LAG),end);
        return {state:outcome,periodEnd:end};
      }
      db.prepare("UPDATE hiring_wire_schedule SET attempts=min(3,attempts+CASE WHEN task_id IS ? THEN 0 ELSE 1 END),task_id=?,outcome='queued' WHERE period_end=?")
        .run(task.id,task.id,end);
      return {state:task.status,periodEnd:end};
    });
  }
  return Object.freeze({runTask:service.runTask,beforeClaim});
}
