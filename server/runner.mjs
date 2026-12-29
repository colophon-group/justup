// Three leased tasks at a time, one per place (tasks.mjs PLACES): reader work, background work and billing
// work run side by side. Only Hiring Wire yields once started, when company research waits in the background
// place; a started company lookup finishes. Embedders inject handlers; no polling schedule, provider
// credential loading or production process is started by importing this file.
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { reportRefusal } from './database.mjs';
import { PLACES, placeOf, PREEMPTABLE_KINDS } from './tasks.mjs';

export function createRunner({tasks,handlers,workerId=`runner-${randomUUID()}`,leaseMs=30_000,taskTimeoutMs=90_000,pollMs=1000,onMetric=()=>{},onTaskFinished=()=>{},beforeClaim=()=>{}}={}) {
  if(!tasks||!handlers||Object.values(handlers).some(h=>typeof h!=='function')||typeof beforeClaim!=='function'||!Number.isInteger(leaseMs)||leaseMs<1000||leaseMs>300_000||!Number.isInteger(taskTimeoutMs)||taskTimeoutMs<1||taskTimeoutMs>120_000||!Number.isInteger(pollMs)||pollMs<10||pollMs>60_000) throw new TypeError('Invalid runner configuration.');
  const kindsOf=Object.fromEntries(PLACES.map(place=>[place,Object.keys(handlers).filter(kind=>placeOf(kind)===place)]));
  const busy=new Set(),controllers=new Map();
  // The places share one maintenance pass at a time; a synchronous pass returns null.
  let maintenance=null;
  function maintain(){
    if(maintenance)return maintenance;
    const pass=beforeClaim();
    return pass?.then?(maintenance=Promise.resolve(pass).finally(()=>{maintenance=null;})):null;
  }
  async function runPlace(place,{signal}={}) {
    if(busy.has(place)||signal?.aborted||!kindsOf[place].length)return false;
    busy.add(place);let task,timer,heartbeat,preemption,abort;
    try {
      const pass=maintain();if(pass)await pass;
      if(signal?.aborted)return false;
      task=tasks.claim({workerId,kinds:kindsOf[place],leaseMs,place});
      if(!task)return false;
      const controller=new AbortController();controllers.set(place,controller);
      let rejectBoundary;
      const boundary=new Promise((_,reject)=>{rejectBoundary=reject;});
      const stop=(code)=>{const reason=Object.assign(new Error('Task boundary ended.'),{code});controller.abort(reason);rejectBoundary(reason);};
      abort=()=>stop('task_timeout');signal?.addEventListener('abort',abort,{once:true});
      timer=setTimeout(()=>stop('task_timeout'),taskTimeoutMs);
      heartbeat=setInterval(()=>{try{if(!tasks.heartbeat(task.id,task.leaseToken,leaseMs))stop('revision_conflict');}catch{stop('task_interrupted');}},Math.max(250,Math.floor(leaseMs/3)));
      controller.signal.addEventListener('abort',()=>rejectBoundary(controller.signal.reason??Object.assign(new Error('Task aborted.'),{code:'task_timeout'})),{once:true});
      // Preemptable work (Hiring Wire) yields to waiting work ahead of it in its place; started company lookups finish.
      const preemptable=PREEMPTABLE_KINDS.includes(task.kind)&&typeof tasks.waitingAhead==='function'&&typeof tasks.pauseBackground==='function';
      if(preemptable) {
        const check=()=>{try{if(!controller.signal.aborted&&tasks.waitingAhead(task.kind))stop('task_preempted');}catch{stop('task_interrupted');}};
        preemption=setInterval(check,Math.min(pollMs,250));check();
      }
      let result;
      const handling=Promise.resolve().then(()=>handlers[task.kind](task,{signal:controller.signal}));
      try {result=await Promise.race([handling,boundary]);}
      catch(error){
        // A background task may hold a model process, and a billing task a Stripe request: their place starts
        // nothing else until the cancelled handler has settled.
        if(place!=='reader') {
          try{await handling;}catch(cause){error=cause;}
        }
        result={status:'failed',errorCode:['task_timeout','revision_conflict','task_interrupted'].includes(error.code)?error.code:'task_failed'};
      }
      if(preemptable&&controller.signal.reason?.code==='task_preempted') {
        const paused=tasks.pauseBackground(task.id,task.leaseToken);
        try{onMetric({kind:task.kind,code:paused?'task_preempted':'lease_lost'});}catch{}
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
    } finally {clearTimeout(timer);clearInterval(heartbeat);clearInterval(preemption);signal?.removeEventListener('abort',abort);controllers.delete(place);busy.delete(place);}
  }
  // Runs one task in the first free place that has work, in PLACES order.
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
  return {runOnce,runPlace,run,stop:()=>{for(const controller of controllers.values())controller.abort(Object.assign(new Error('Runner stopped.'),{code:'task_timeout'}));},ready:()=>busy.size<PLACES.length,workerId};
}

// CLI bootstrap is a fixed reviewed module. Operator JSON supplies bounded
// configuration, never a module, command or browser/model-supplied path.
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) {
  const shutdown=new AbortController();process.once('SIGTERM',()=>shutdown.abort());process.once('SIGINT',()=>shutdown.abort());let deps;
  try{const module=await import('./runner-adapter.mjs');deps=await module.createRunnerDependencies();await createRunner(deps).run({signal:shutdown.signal});}
  // Of the startup errors only the AI filter's fixed refusals are printed; others can hold configuration.
  catch(error){if(!reportRefusal(error))console.error(error?.code==='jev_not_qualified'?`Runner could not start. ${error.message}`:'Runner could not start.');process.exitCode=1;}
  finally{await deps?.close?.();}
}
