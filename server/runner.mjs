// Three leased tasks at a time, one per place (tasks.mjs PLACES): reader work, background work and billing
// work run side by side. Only Hiring Wire yields once started, when company research waits in the background
// place; a started company lookup finishes. A stopped runner lets running tasks end before it aborts them,
// because an aborted model call is paid and its answer is lost. Embedders inject handlers; no polling schedule,
// provider credential loading or production process is started by importing this file.
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { reportRefusal } from './database.mjs';
import { databaseBusy } from './store.mjs';
import { PLACES, placeOf, PREEMPTABLE_KINDS } from './tasks.mjs';

export function createRunner({tasks,handlers,workerId=`runner-${randomUUID()}`,leaseMs=30_000,taskTimeoutMs=90_000,graceMs=30_000,settleMs=15_000,pollMs=1000,onMetric=()=>{},onTaskFinished=()=>{},beforeClaim=()=>{}}={}) {
  if(!tasks||!handlers||Object.values(handlers).some(h=>typeof h!=='function')||typeof beforeClaim!=='function'||!Number.isInteger(leaseMs)||leaseMs<1000||leaseMs>300_000||!Number.isInteger(taskTimeoutMs)||taskTimeoutMs<1||taskTimeoutMs>120_000||[graceMs,settleMs].some(ms=>!Number.isInteger(ms)||ms<0||ms>60_000)||!Number.isInteger(pollMs)||pollMs<10||pollMs>60_000) throw new TypeError('Invalid runner configuration.');
  const kindsOf=Object.fromEntries(PLACES.map(place=>[place,Object.keys(handlers).filter(kind=>placeOf(kind)===place)]));
  const busy=new Set(),halts=new Map();
  // The places share one maintenance pass at a time; a synchronous pass returns null.
  let maintenance=null;
  function maintain(){
    if(maintenance)return maintenance;
    const pass=beforeClaim();
    return pass?.then?(maintenance=Promise.resolve(pass).finally(()=>{maintenance=null;})):null;
  }
  // Puts a task whose handler was stopped back into the queue.
  function giveBack(task) {
    const status=tasks.release(task.id,task.leaseToken);
    if(status==='failed')try{onTaskFinished(task);}catch{}
    try{onMetric({kind:task.kind,code:status===null?'lease_lost':status==='failed'?'task_interrupted':'task_released'});}catch{}
    return true;
  }
  async function runPlace(place,{signal}={}) {
    if(busy.has(place)||signal?.aborted||!kindsOf[place].length)return false;
    busy.add(place);let task,timer,heartbeat,preemption,grace,settling;
    const drain=()=>{grace=setTimeout(()=>halts.get(place)?.(),graceMs);};
    try {
      const pass=maintain();if(pass)await pass;
      if(signal?.aborted)return false;
      task=tasks.claim({workerId,kinds:kindsOf[place],leaseMs,place});
      if(!task)return false;
      const controller=new AbortController();
      let rejectBoundary;
      const boundary=new Promise((_,reject)=>{rejectBoundary=reject;});
      // An aborted handler has `settleMs` to end its request and record what it spent.
      let abandon;const abandoned=new Promise(resolve=>{abandon=resolve;});
      const stop=(code)=>{
        if(controller.signal.aborted)return;
        settling=setTimeout(abandon,settleMs);
        const reason=Object.assign(new Error('Task boundary ended.'),{code});controller.abort(reason);rejectBoundary(reason);
      };
      halts.set(place,()=>stop('runner_stopping'));
      signal?.addEventListener('abort',drain,{once:true});
      timer=setTimeout(()=>stop('task_timeout'),taskTimeoutMs);
      // A busy database skips one beat; the lease outlasts three.
      heartbeat=setInterval(()=>{try{if(!tasks.heartbeat(task.id,task.leaseToken,leaseMs))stop('revision_conflict');}catch(error){if(!databaseBusy(error))stop('task_interrupted');}},Math.max(250,Math.floor(leaseMs/3)));
      // Preemptable work (Hiring Wire) yields to waiting work ahead of it in its place; started company lookups finish.
      const preemptable=PREEMPTABLE_KINDS.includes(task.kind)&&typeof tasks.waitingAhead==='function'&&typeof tasks.pauseBackground==='function';
      if(preemptable) {
        const check=()=>{try{if(!controller.signal.aborted&&tasks.waitingAhead(task.kind))stop('task_preempted');}catch(error){if(!databaseBusy(error))stop('task_interrupted');}};
        preemption=setInterval(check,Math.min(pollMs,250));check();
      }
      let result;
      const handling=Promise.resolve().then(()=>handlers[task.kind](task,{signal:controller.signal}));
      try {result=await Promise.race([handling,boundary]);}
      catch(error){
        const stopping=error.code==='runner_stopping',preempted=preemptable&&error.code==='task_preempted';
        // The place starts nothing else until the aborted request has settled:
        // it may hold a model call, or a call to Stripe that is not recorded yet.
        const settled=await Promise.race([handling.then(value=>({value}),cause=>({cause})),abandoned]);
        // Without an end its spend may still change: the lease runs out, as after a crash.
        if((stopping||preempted)&&!settled)return true;
        const value=settled?.value;
        // What the handler has finished stands. A billing task has noted at its operation how far it came, and is not repeated.
        if(value?.committed===true||['succeeded','warning'].includes(value?.status)||value&&task.kind.startsWith('billing_'))result=value;
        else if(preempted){
          const paused=tasks.pauseBackground(task.id,task.leaseToken);
          try{onMetric({kind:task.kind,code:paused?'task_preempted':'lease_lost'});}catch{}
          return true;
        }
        else if(stopping&&!task.kind.startsWith('billing_'))return giveBack(task);
        else {
          const cause=settled?.cause??error;
          if(tasks.ownerGone?.(task.ownerId,cause))result={status:'cancelled'};
          else {const {code}=cause;result={status:'failed',errorCode:['task_timeout','revision_conflict','task_interrupted'].includes(code)?code:code==='runner_stopping'?'task_interrupted':'task_failed'};}
        }
      }
      if(result?.status==='cancelled'){
        try{onMetric({kind:task.kind,code:'cancelled'});}catch{}
        return true;
      }
      if(!result||!['succeeded','warning','failed'].includes(result.status))result={status:'failed',errorCode:'invalid_output'};
      const terminal=result.committed===true?tasks.get(task.ownerId,task.id):null;
      const completed=result.committed===true
        ? terminal?.status===result.status&&JSON.stringify(terminal.output)===JSON.stringify(result.output??null)
        : tasks.complete(task.id,task.leaseToken,{status:result.status,output:result.output??null,errorCode:result.errorCode??null});
      if(completed)try{onTaskFinished(task);}catch{}
      try{onMetric({kind:task.kind,code:completed?result.errorCode??result.status:'lease_lost'});}catch{}
      return true;
    } finally {clearTimeout(timer);clearInterval(heartbeat);clearInterval(preemption);clearTimeout(grace);clearTimeout(settling);signal?.removeEventListener('abort',drain);halts.delete(place);busy.delete(place);}
  }
  // Runs one task in the first free place that has work, in PLACES order.
  async function runOnce({signal}={}) {
    for(const place of PLACES)if(await runPlace(place,{signal}))return true;
    return false;
  }
  // A busy database is no work until the next poll. Any other error of the queue
  // in one place stops the others like a signal, so that their tasks can end,
  // and then rejects.
  async function run({signal}={}) {
    const failure=new AbortController(),ending=signal?AbortSignal.any([signal,failure.signal]):failure.signal;
    const attempt=async work=>{try{return await work();}catch(error){if(databaseBusy(error))return false;failure.abort(error);return false;}};
    while(!ending.aborted&&!await attempt(()=>(tasks.recover(),true)))await delay(pollMs,undefined,{signal:ending}).catch(()=>{});
    await Promise.all(PLACES.map(async place=>{
      while(!ending.aborted)if(!await attempt(()=>runPlace(place,{signal:ending})))await delay(pollMs,undefined,{signal:ending}).catch(()=>{});
    }));
    if(failure.signal.aborted)throw failure.signal.reason;
  }
  // Ends the grace of the running tasks at once.
  const stop=()=>{for(const halt of halts.values())halt();};
  return {runOnce,runPlace,run,stop,ready:()=>busy.size<PLACES.length,workerId};
}

// The one line the entry point prints when the runner stops on an error after it started: the event and a code,
// never a message, which can hold configuration or data.
export function failureLine(error) {
  const code=error?.code==='ERR_SQLITE_ERROR'&&Number.isInteger(error.errcode)?`sqlite_${error.errcode}`:typeof error?.code==='string'&&/^[A-Za-z0-9_]{1,64}$/u.test(error.code)?error.code:'unknown';
  return JSON.stringify({event:'runner_failed',code});
}

// CLI bootstrap is a fixed reviewed module. Operator JSON supplies bounded
// configuration, never a module, command or browser/model-supplied path.
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) {
  const shutdown=new AbortController();let deps,runner;
  // A second signal ends the grace.
  for(const name of ['SIGTERM','SIGINT'])process.on(name,()=>{if(shutdown.signal.aborted)runner?.stop();else shutdown.abort();});
  try{const module=await import('./runner-adapter.mjs');deps=await module.createRunnerDependencies();runner=createRunner(deps);await runner.run({signal:shutdown.signal});}
  // Of the startup errors only the AI filter's fixed refusals are printed; others can hold configuration.
  catch(error){if(!reportRefusal(error))console.error(runner?failureLine(error):error?.code==='jev_not_qualified'?`Runner could not start. ${error.message}`:'Runner could not start.');process.exitCode=1;}
  // A handler that did not settle must not keep the process alive.
  finally{await deps?.close?.();process.exit();}
}
