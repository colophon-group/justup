// Fixed queue bootstrap. Only this role reads the JEV and Gemini keys and calls
// Gemini for search, Hiring Wire and company research; API composition receives
// availability and spend limits only.
import { lstatSync,readFileSync,writeFileSync,renameSync,unlinkSync,chmodSync,realpathSync } from 'node:fs';
import { dirname,isAbsolute,join,resolve } from 'node:path';
import { createHash,randomUUID } from 'node:crypto';
import { createIntentService } from './intent.mjs';
import { createCompanyService } from './companies.mjs';
import { createCompanyResolver,largestCompanyReservation } from './company-resolution.mjs';
import { createHarness } from './harness.mjs';
import { runtimeEnv } from './config.mjs';
import { createVisitorIdentity } from './visitor.mjs';
import { createReadingPreferencesService } from './reading-preferences.mjs';
import { runnerStatusPath } from './composition.mjs';
import { createHiringWireRunner } from './hiring-wire-integration.mjs';
import { validWireConfiguration } from './hiring-wire-integration.mjs';
import { createProductRecords } from './product-records.mjs';
import { SOURCE_COVERAGE_VERSIONS } from './source-coverage.mjs';
import { createSignInMailer,validateSignInMailConfig } from './sign-in-codes.mjs';
import { createAccountNoticeMailer } from './account-notices.mjs';
import { createOpeningMailer } from './opening-mail.mjs';
import { createStripeBillingRunner,validateStripeBillingConfig } from './stripe-billing.mjs';
import { createDescriptionReader,descriptionConfigFromEnv } from './descriptions.mjs';
import { createJevClient,JEV_PROVIDER,readJevApiKey,readJevLimits } from './jev.mjs';
import { assertJevQualified,JEV_QUALIFICATION } from './jev-qualification.mjs';
import { tidy } from './maintenance.mjs';
import { createOpeningReader } from './plus-sales.mjs';
import { createSpendLedger } from './spend-ledger.mjs';
import { GEMINI_PROVIDER,WORKLOADS as GEMINI_WORKLOADS,assertReaderRoom,createGeminiHarnessAdapter,createModelClient,geminiHarnessReservation,readGeminiApiKey,readModelChoice,readModelLimits } from './gemini.mjs';

function validSourceCoverage(value) {
  return value===undefined||value!==null&&typeof value==='object'&&Object.getPrototypeOf(value)===Object.prototype
    &&Object.keys(value).sort().join(',')==='directory,sourceVersion'&&SOURCE_COVERAGE_VERSIONS.includes(value.sourceVersion)
    &&typeof value.directory==='string'&&isAbsolute(value.directory)&&resolve(value.directory)===value.directory;
}

// jev: absent leaves the AI filter off; {client:'live'} calls the provider with
// the runner's key. The runner configuration cannot select another client.
function validJevConfiguration(value){
  return value===undefined||value!==null&&typeof value==='object'&&!Array.isArray(value)
    &&Object.keys(value).every(k=>['client','timeoutMs','maxRetries'].includes(k))&&value.client==='live';
}
// gemini: absent leaves search and Hiring Wire off; {client:'live'} calls the
// Gemini API with the runner's key. Only the local launcher injects the fake client.
function validModelClientConfiguration(value){
  return value===undefined||value!==null&&typeof value==='object'&&!Array.isArray(value)
    &&Object.keys(value).length===1&&value.client==='live';
}
// harness: absent leaves company research off; {client:'gemini'} calls the
// Gemini API with Google Search grounding using the runner's Gemini key.
function validHarnessConfiguration(value){
  return value===undefined||value!==null&&typeof value==='object'&&!Array.isArray(value)
    &&Object.keys(value).length===1&&value.client==='gemini';
}
export function runnerIdentity(env=process.env){
  const sourceCommit=runtimeEnv(env,'SOURCE_COMMIT'),buildIdentity=runtimeEnv(env,'BUILD_ID');
  if(!/^[a-f0-9]{40}$/.test(sourceCommit??'')||!/^[a-f0-9]{64}$/.test(buildIdentity??''))throw new Error('Runner build identity is unavailable.');
  return {sourceCommit,buildIdentity};
}
// Every key runner.json may have.
export const RUNNER_KEYS=Object.freeze(['dbPath','sharedState','runnerStatusPath','gemini','harness','jev','matching','sweepTtlMs','hiringWire','sourceCoverage','signInMail','stripeBilling']);
export function bindRunnerConfig(config,env=process.env){
  const identity=runnerIdentity(env);
  if(!config||typeof config!=='object'||Array.isArray(config)||Object.keys(config).some(k=>!RUNNER_KEYS.includes(k))||typeof config.dbPath!=='string'||!isAbsolute(config.dbPath)||!isAbsolute(runnerStatusPath(config))||!validWireConfiguration(config.hiringWire)||!validSourceCoverage(config.sourceCoverage)||!validJevConfiguration(config.jev)||!validModelClientConfiguration(config.gemini)||!validHarnessConfiguration(config.harness))throw new Error('Runner configuration is unavailable.');
  validateSignInMailConfig(config.signInMail);
  validateStripeBillingConfig(config.stripeBilling);
  // The launcher's environment, never operator JSON, names the build.
  return {...config,...identity};
}
export function readRunnerConfig(path,env=process.env){
  path ??= runtimeEnv(env,'RUNNER_CONFIG');
  if(typeof path!=='string'||!isAbsolute(path)||realpathSync(path)!==path)throw new Error('Runner configuration is unavailable.');
  const meta=lstatSync(path);if(!meta.isFile()||meta.uid!==0||(meta.mode&0o027)!==0||meta.size>32_768)throw new Error('Runner configuration is unavailable.');
  return bindRunnerConfig(JSON.parse(readFileSync(path,'utf8')),env);
}
export function writeRunnerStatus({path,identity,config,capabilities,classifierVersion=null,paidProviders=null,ready=true,now=Date.now}){
  const parent=dirname(path),meta=lstatSync(parent);if(!isAbsolute(path)||!meta.isDirectory()||meta.isSymbolicLink()||(meta.mode&0o002)!==0)throw new Error('Runner status storage is unavailable.');
  const value={schemaVersion:1,identity,sourceCommit:config.sourceCommit,buildIdentity:config.buildIdentity,updatedAt:new Date(now()).toISOString(),ready,classifierVersion,paidProviders,capabilities};
  const temp=join(parent,`.runner-status-${randomUUID()}.tmp`);
  try{writeFileSync(temp,JSON.stringify(value),{flag:'wx',mode:0o640});chmodSync(temp,0o640);renameSync(temp,path);}finally{try{unlinkSync(temp);}catch(error){if(error.code!=='ENOENT')throw error;}}
}
// classifierVersion is the JEV client's: the API keys the scans it creates by it.
export function createRunnerStatusPublisher({path,identity,config,capabilities,classifierVersion=null,paidProviders=null,now=Date.now}){
  function heartbeat(){
    const available=Object.fromEntries(Object.entries(capabilities).map(([kind,read])=>[kind,read()]));
    writeRunnerStatus({path,identity,config,capabilities:available,classifierVersion,paidProviders,ready:true,now});
  }
  return {heartbeat};
}
// Completion observation is non-destructive in the queue role. The API owns
// receipt release.
export function createBillingRunnerHooks({billing,onTaskFinished,beforeClaim}){
  return {onTaskFinished(task){try{onTaskFinished(task);}finally{billing.taskFinished(task);}},
    async beforeClaim(){await beforeClaim();billing.reconcileCompletedTasks();billing.scheduleChecks();}};
}
// The live client starts only when the recorded evaluation pass is of its own version.
export function createJevProvider({config,ledger,env=process.env,qualification=JEV_QUALIFICATION}){
  if(config===undefined)return null;
  if(config.client!=='live')throw new Error('The JEV configuration is unavailable.');
  assertJevQualified(qualification);
  const bounds={...(config.timeoutMs===undefined?{}:{timeoutMs:config.timeoutMs}),...(config.maxRetries===undefined?{}:{maxRetries:config.maxRetries})};
  return createJevClient({ledger,apiKey:readJevApiKey(env),...bounds});
}
export function createModelProvider({config,ledger,env=process.env}){
  if(config===undefined)return null;
  if(config.client!=='live')throw new Error('The Gemini configuration is unavailable.');
  return createModelClient({ledger,apiKey:readGeminiApiKey(env),models:readModelChoice(env)});
}
export function createHarnessProvider({config,ledger,env=process.env}){
  if(config===undefined)return null;
  if(config.client!=='gemini')throw new Error('The harness configuration is unavailable.');
  return createHarness({ledger,adapter:createGeminiHarnessAdapter({apiKey:readGeminiApiKey(env),models:readModelChoice(env)})});
}
// The model limits, refused at startup when a reader's part does not cover one search or one company lookup.
export function readRunnerModelLimits(env=process.env){
  const limits=readModelLimits(env),models=readModelChoice(env);
  assertReaderRoom(limits,'company_resolution',largestCompanyReservation({reservation:geminiHarnessReservation,model:models.company_resolution??GEMINI_WORKLOADS.company_resolution.model}));
  return limits;
}
export async function createRunnerDependencies(){
  const config=readRunnerConfig();
  // Limits are checked before anything opens, so an unsafe limit stops startup.
  const jevLimits=readJevLimits(process.env),modelLimits=readRunnerModelLimits(process.env);
  // Shared-state startup checks the service's operator-owned umask; never change
  // a caller's process mask silently or point this at another application's DB.
  if(config.sharedState===true&&(process.umask()&0o070)!==0)throw new Error('Shared runner state requires group access.');
  return composeRunnerDependencies({config,jevLimits,modelLimits});
}
// Queue composition over bound configuration. The deployed runner passes only its
// configuration and limits and gets the live Gemini, Gemini harness and JEV
// clients and the Resend client. The local launcher (server/local-runtime.mjs)
// passes factories for the fake model client, fake company research (harness and
// evidence fetcher) and fake JEV client over the runner's ledger, synthetic job
// descriptions, and its console mail client.
export async function composeRunnerDependencies({config,jevLimits,modelLimits,modelClient,companyResearch,jevClient,descriptions,mailClient}){
  const [{openStore},{createFeed},{createTasks},{createMatchingService},{createAccessReader},{assertRestoredBillingSettled}]=await Promise.all([import('./store.mjs'),import('./feed.mjs'),import('./tasks.mjs'),import('./matching.mjs'),import('./entitlements.mjs'),import('./restored-billing.mjs')]);
  // The runner waits twice as long as the API for a write lock, so that one long write elsewhere, such as an
  // import step, does not lose a finished task's result; the API answers readers and waits only 5 s.
  const store=openStore(config.dbPath,{sharedState:config.sharedState===true,busyTimeoutMs:10_000});let heartbeatTimer,cleanupTimer,mailTimer,openingTimer;
  try{
    // The runner acts at Stripe by itself.
    assertRestoredBillingSettled(store.db);
    const feed=createFeed({db:store.db,sweepTtlMs:config.sweepTtlMs}),tasks=createTasks({db:store.db});
    const identity=createVisitorIdentity({db:store.db,config:{dbPath:config.dbPath,sourceCommit:config.sourceCommit,buildIdentity:config.buildIdentity},accessForAccount:createAccessReader({db:store.db})});
    const ownership={ownerAuthority:identity.principal,visitorIdentity:identity,taskAdmission:identity.admitMatching};
    const records=createProductRecords({db:store.db,tasks,ownerAuthority:identity.principal});
    const readingPreferences=createReadingPreferencesService({db:store.db,feed,ownerAuthority:identity.principal});
    const ledger=createSpendLedger({db:store.db,limits:{[JEV_PROVIDER]:jevLimits,[GEMINI_PROVIDER]:modelLimits},openedAt:createOpeningReader(store.db),mailboxKey:config.signInMail?.codeKey});
    const jev=jevClient?jevClient({ledger}):createJevProvider({config:config.jev,ledger});
    const client=modelClient?modelClient({ledger}):createModelProvider({config:config.gemini,ledger});
    const research=companyResearch?companyResearch({ledger}):{harness:createHarnessProvider({config:config.harness,ledger})};
    const companyModel=createCompanyResolver({harness:research.harness,...(research.fetchPage?{fetchPage:research.fetchPage}:{}),onMetric:records.onModelMetric});
    const matching=createMatchingService({db:store.db,feed,tasks,...ownership,readingPreferences,ledger,provider:jev,descriptions:descriptions??createDescriptionReader(descriptionConfigFromEnv()),config:{matching:config.matching}});
    const intent=createIntentService({db:store.db,feed,tasks,...ownership,readingPreferences,client,matching,records}),companies=createCompanyService({db:store.db,feed,tasks,model:companyModel,readingPreferences,...ownership,records});
    const wire=await createHiringWireRunner({db:store.db,tasks,now:Date.now,hiringWire:config.hiringWire,sourceCoverage:config.sourceCoverage,client});
    const signInMail=createSignInMailer({db:store.db,config:config.signInMail,client:mailClient,logger:event=>console.warn(JSON.stringify(event))});
    const accountNotices=createAccountNoticeMailer({db:store.db,mailer:signInMail,logger:event=>console.warn(JSON.stringify(event))});
    const openingMail=createOpeningMailer({db:store.db,mailer:signInMail,logger:event=>console.warn(JSON.stringify(event))});
    const billing=createStripeBillingRunner({db:store.db,tasks,config,now:Date.now,report:event=>console.error(JSON.stringify(event))});
    const workerId=`runner-${config.sourceCommit.slice(0,12)}-${createHash('sha256').update(config.buildIdentity).digest('hex').slice(0,12)}`;
    const statusPath=runnerStatusPath(config),{heartbeat}=createRunnerStatusPublisher({path:statusPath,identity:workerId,config,classifierVersion:jev?.classifierVersion??null,
      paidProviders:[...(jev?[JEV_PROVIDER]:[]),...(client||research.harness?[GEMINI_PROVIDER]:[])],
      capabilities:{search:()=>client?.available('search_intent')===true,companyRequests:()=>companyModel.available('company_resolution'),aiMatching:()=>matching.available(),
        signInCodes:()=>signInMail.available(),...(config.stripeBilling!==undefined?{stripeBilling:()=>billing.available()}: {})}});
    const cleanup=()=>{tidy(tasks.cleanup);tidy(matching.cleanup);tidy(intent.cleanup);};
    cleanup();heartbeat();
    heartbeatTimer=setInterval(()=>{try{heartbeat();}catch{ /* stale status fails closed in the API */ }},10_000);
    cleanupTimer=setInterval(cleanup,60_000);
    // Codes and security notices leave on their own timer: a long model task or a full queue never delays them.
    mailTimer=setInterval(()=>{signInMail.sendPending().then(()=>accountNotices.sendPending()).catch(()=>{ /* the next tick continues with what is still queued */ });},500);
    // One mail every five seconds, far slower than codes.
    openingTimer=setInterval(()=>{openingMail.sendNext().catch(()=>{ /* the next tick tries again */ });},5_000);
    return {tasks,handlers:{search_intent:(task,options)=>records.runTask(task,intent.runTask,options),company_resolution:(task,options)=>records.runTask(task,companies.runTask,options),ai_match:(task,options)=>records.runTask(task,matching.runTask,options),hiring_wire:wire.runTask,
      ...Object.fromEntries(billing.kinds.map(kind=>[kind,billing.runTask]))},...createBillingRunnerHooks({billing,onTaskFinished:records.taskFinished,beforeClaim:wire.beforeClaim}),workerId,signInMail,
      // The API hears first that nothing works here any more; mails on their way still need the store.
      async close(){clearInterval(heartbeatTimer);clearInterval(cleanupTimer);clearInterval(mailTimer);clearInterval(openingTimer);try{writeRunnerStatus({path:statusPath,identity:workerId,config,capabilities:{search:false,companyRequests:false,aiMatching:false},ready:false});}finally{await signInMail.finish();store.close();}}};
  }catch(error){clearInterval(heartbeatTimer);clearInterval(cleanupTimer);clearInterval(mailTimer);clearInterval(openingTimer);store.close();throw error;}
}
