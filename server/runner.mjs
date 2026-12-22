// Two leased tasks at a time, one per place (tasks.mjs PLACES): reader work and
// background work run side by side, and neither interrupts the other. A stopped
// runner lets running tasks end before it aborts them, because an aborted model
// call is paid and its answer is lost. Embedders inject handlers; no polling
// schedule, provider credential loading or production process is started by
// importing this file.
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { BACKGROUND_KINDS, PLACES } from './tasks.mjs';

export function createRunner({tasks,handlers,workerId=`runner-${randomUUID()}`,leaseMs=30_000,taskTimeoutMs=90_000,graceMs=30_000,settleMs=15_000,pollMs=1000,onMetric=()=>{},onTaskFinished=()=>{},beforeClaim=()=>{}}={}) {
  if(!tasks||!handlers||Object.values(handlers).some(h=>typeof h!=='function')||typeof beforeClaim!=='function'||!Number.isInteger(leaseMs)||leaseMs<1000||leaseMs>300_000||!Number.isInteger(taskTimeoutMs)||taskTimeoutMs<1||taskTimeoutMs>120_000||[graceMs,settleMs].some(ms=>!Number.isInteger(ms)||ms<0||ms>60_000)||!Number.isInteger(pollMs)||pollMs<10||pollMs>60_000) throw new TypeError('Invalid runner configuration.');
  const kindsOf={reader:Object.keys(handlers).filter(kind=>!BACKGROUND_KINDS.includes(kind)),background:Object.keys(handlers).filter(kind=>BACKGROUND_KINDS.includes(kind))};
  const busy=new Set(),halts=new Map();
  // Both places share one maintenance pass at a time; a synchronous pass returns null.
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
    busy.add(place);let task,timer,heartbeat,grace,settling;
    const drain=()=>{grace=setTimeout(()=>halts.get(place)?.(),graceMs);};
    try {
      const pass=maintain();if(pass)await pass;
      if(signal?.aborted)return false;
      task=tasks.claim({workerId,kinds:kindsOf[place],leaseMs,place});
      if(!task)return false;
      const controller=new AbortController();
      let rejectBoundary;
      const boundary=new Promise((_,reject)=>{rejectBoundary=reject;});
      const stop=(code)=>{const reason=Object.assign(new Error('Task boundary ended.'),{code});controller.abort(reason);rejectBoundary(reason);};
      // Once halted, a handler has `settleMs` to end its model process and record the spend.
      let abandon;const abandoned=new Promise(resolve=>{abandon=resolve;});
      halts.set(place,()=>{if(settling)return;settling=setTimeout(abandon,settleMs);if(!controller.signal.aborted)stop('runner_stopping');});
      signal?.addEventListener('abort',drain,{once:true});
      timer=setTimeout(()=>stop('task_timeout'),taskTimeoutMs);
      heartbeat=setInterval(()=>{try{if(!tasks.heartbeat(task.id,task.leaseToken,leaseMs))stop('revision_conflict');}catch{stop('task_interrupted');}},Math.max(250,Math.floor(leaseMs/3)));
      controller.signal.addEventListener('abort',()=>rejectBoundary(controller.signal.reason??Object.assign(new Error('Task aborted.'),{code:'task_timeout'})),{once:true});
      let result;
      const handling=Promise.resolve().then(()=>handlers[task.kind](task,{signal:controller.signal}));
      try {result=await Promise.race([handling,boundary]);}
      catch(error){
        const stopping=error.code==='runner_stopping';
        // A background task may hold a model process: its place starts nothing
        // else until the cancelled request has settled.
        if(place==='background'||stopping) {
          const settled=await Promise.race([handling.then(value=>({value}),cause=>({cause})),abandoned]);
          if(settled?.cause)error=settled.cause;
          if(stopping){
            // Without an end its spend may still change: the lease runs out, as after a crash.
            if(!settled)return true;
            result=settled.value;
            // A billing task has noted at its operation how far it came, and is not repeated.
            const ended=result?.committed===true||['succeeded','warning'].includes(result?.status)||task.kind.startsWith('billing_');
            if(!ended)return giveBack(task);
          }
        }
        result??={status:'failed',errorCode:['task_timeout','revision_conflict','task_interrupted'].includes(error.code)?error.code:'task_failed'};
      }
      if(!result||!['succeeded','warning','failed'].includes(result.status))result={status:'failed',errorCode:'invalid_output'};
      const terminal=result.committed===true?tasks.get(task.ownerId,task.id):null;
      const completed=result.committed===true
        ? terminal?.status===result.status&&JSON.stringify(terminal.output)===JSON.stringify(result.output??null)
        : tasks.complete(task.id,task.leaseToken,{status:result.status,output:result.output??null,errorCode:result.errorCode??null});
      if(completed)try{onTaskFinished(task);}catch{}
      try{onMetric({kind:task.kind,code:completed?result.errorCode??result.status:'lease_lost'});}catch{}
      return true;
    } finally {clearTimeout(timer);clearInterval(heartbeat);clearTimeout(grace);clearTimeout(settling);signal?.removeEventListener('abort',drain);halts.delete(place);busy.delete(place);}
  }
  // Runs one task in the first free place that has work, reader place first.
  async function runOnce({signal}={}) {
    for(const place of PLACES)if(await runPlace(place,{signal}))return true;
    return false;
  }
  async function run({signal}={}) {
    tasks.recover();
    await Promise.all(PLACES.map(async place=>{
      while(!signal?.aborted){const worked=await runPlace(place,{signal});if(!worked)try{await delay(pollMs,undefined,{signal});}catch{break;}}
    }));
  }
  // Ends the grace of the running tasks at once.
  const stop=()=>{for(const halt of halts.values())halt();};
  return {runOnce,runPlace,run,stop,ready:()=>busy.size<PLACES.length,workerId};
}

// CLI bootstrap is a fixed reviewed module. Operator JSON supplies bounded
// configuration, never a module, command or browser/model-supplied path.
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) {
  const shutdown=new AbortController();let deps,runner;
  // A second signal ends the grace.
  for(const name of ['SIGTERM','SIGINT'])process.on(name,()=>{if(shutdown.signal.aborted)runner?.stop();else shutdown.abort();});
  try{const module=await import('./runner-adapter.mjs');deps=await module.createRunnerDependencies();runner=createRunner(deps);await runner.run({signal:shutdown.signal});}
  // Of the startup errors only the AI filter's fixed refusals are printed; others can hold configuration.
  catch(error){console.error(error?.code==='jev_not_qualified'?`Runner could not start. ${error.message}`:'Runner could not start.');process.exitCode=1;}
  // A handler that did not settle must not keep the process alive.
  finally{await deps?.close?.();process.exit();}
}
