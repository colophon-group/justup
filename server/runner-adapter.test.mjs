// The queue binds root-launcher identities without reading credentials or making
// provider requests. Filesystem ownership checks remain in readRunnerConfig.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,readFileSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { bindRunnerConfig,runnerIdentity,createRunnerStatusPublisher,createJevProvider,createModelProvider,createHarnessProvider,readRunnerModelLimits } from './runner-adapter.mjs';
import { ANTHROPIC_PROVIDER,readModelLimits } from './anthropic.mjs';
import { largestCompanyReservation } from './company-resolution.mjs';
import { claudeCodeReservation,WORKLOADS as CLAUDE_CODE_WORKLOADS } from './harness-claude-code.mjs';
import { createSpendLedger } from './spend-ledger.mjs';
import { CLASSIFIER_VERSION,JEV_PROVIDER,readJevLimits } from './jev.mjs';
import { LANGUAGES,REQUIRED_CALLS } from './jev-qualification.mjs';

const env={JUSTUP_SOURCE_COMMIT:'a'.repeat(40),JUSTUP_BUILD_ID:'b'.repeat(64)};
const config=()=>({dbPath:'/preview/state/application.sqlite'});

test('the queue configuration and heartbeat use the exact launcher identities',()=>{
  const value=bindRunnerConfig(config(),{...env,ANTHROPIC_API_KEY:'must-not-be-copied'});
  assert.deepEqual(runnerIdentity(env),{sourceCommit:env.JUSTUP_SOURCE_COMMIT,buildIdentity:env.JUSTUP_BUILD_ID});
  assert.equal(value.sourceCommit,env.JUSTUP_SOURCE_COMMIT);assert.equal(value.buildIdentity,env.JUSTUP_BUILD_ID);
  assert.equal(JSON.stringify(value).includes('must-not-be-copied'),false);assert.deepEqual(config(),{dbPath:'/preview/state/application.sqlite'});
});

test('missing or malformed launcher identity fails closed',()=>{
  for(const name of Object.keys(env)){
    for(const value of [undefined,'','A'.repeat(name==='JUSTUP_SOURCE_COMMIT'?40:64),'other'])assert.throws(()=>bindRunnerConfig(config(),{...env,[name]:value}),/identity is unavailable/);
  }
});

test('operator JSON cannot duplicate or override the build identities',()=>{
  for(const name of ['sourceCommit','buildIdentity'])assert.throws(()=>bindRunnerConfig({...config(),[name]:'d'.repeat(64)},env),/configuration is unavailable/);
  for(const value of [{...config(),dbPath:'relative.sqlite'},{...config(),model:{enabled:false}},{...config(),modulePath:'/arbitrary/plugin.mjs'}])assert.throws(()=>bindRunnerConfig(value,env),/configuration is unavailable/);
});

test('the runner configuration turns the AI filter off or on with the live client only',async()=>{
  for(const jev of [undefined,{client:'live',timeoutMs:5000,maxRetries:0}])assert.deepEqual(bindRunnerConfig({...config(),jev},env).jev,jev);
  for(const jev of [null,{},{client:'fake'},{client:'other'},{client:'live',token:'x'},{client:'live',projectId:'x'}])assert.throws(()=>bindRunnerConfig({...config(),jev},env),/configuration is unavailable/);
  const db=new DatabaseSync(':memory:'),ledger=createSpendLedger({db,limits:{[JEV_PROVIDER]:readJevLimits({})}});
  try{
    const read=[];
    const watched=new Proxy({TYPESAFE_API_KEY:'synthetic-key-value'},{get(target,key){read.push(key);return target[key];}});
    assert.equal(createJevProvider({config:undefined,ledger,env:watched}),null);
    assert.throws(()=>createJevProvider({config:{client:'fake'},ledger,env:watched}),/configuration is unavailable/);
    assert.deepEqual(read,[],'no key is read before the client is known');
    const round=Object.fromEntries(LANGUAGES.map(language=>[language,{accepted:{cases:12,accepted:12},rejected:{cases:12,accepted:0},insufficient_evidence:{cases:16,accepted:0}}]));
    const qualification={schemaVersion:1,pass:{classifierVersion:CLASSIFIER_VERSION,casesSha256:'c'.repeat(64),commit:'a'.repeat(40),finishedAt:'2026-12-22T00:00:00.000Z',rounds:[round,round,round],stable:200,calls:REQUIRED_CALLS,costNanodollars:1}};
    for(const [record,problem] of [[{schemaVersion:1,pass:null},/no recorded evaluation pass/],[{...qualification,pass:{...qualification.pass,classifierVersion:'jev-1.14.0/older'}},/for another version/]])
      assert.throws(()=>createJevProvider({config:{client:'live'},ledger,env:watched,qualification:record}),problem);
    assert.deepEqual(read,[],'no key is read for a filter without a pass');
    assert.equal(createJevProvider({config:{client:'live'},ledger,env:watched,qualification}).available(),true);assert.deepEqual(read,['TYPESAFE_API_KEY']);
    assert.throws(()=>createJevProvider({config:{client:'live'},ledger,env:{},qualification}),/TYPESAFE_API_KEY/);
  }finally{db.close();}
});

test('the Claude client is off or live as configured, and only live reads the key',()=>{
  for(const anthropic of [undefined,{client:'live'}])assert.deepEqual(bindRunnerConfig({...config(),anthropic},env).anthropic,anthropic);
  for(const anthropic of [null,{},{client:'fake'},{client:'other'},{client:'live',apiKey:'x'},{client:'live',model:'claude-opus'}])assert.throws(()=>bindRunnerConfig({...config(),anthropic},env),/configuration is unavailable/);
  const db=new DatabaseSync(':memory:'),ledger=createSpendLedger({db,limits:{[ANTHROPIC_PROVIDER]:readModelLimits({})}});
  try{
    const read=[];
    const watched=new Proxy({ANTHROPIC_API_KEY:'synthetic-anthropic-key-value'},{get(target,key){read.push(key);return target[key];}});
    assert.equal(createModelProvider({config:undefined,ledger,env:watched}),null);assert.deepEqual(read,[]);
    assert.equal(createModelProvider({config:{client:'live'},ledger,env:watched}).available('hiring_wire'),true);assert.ok(read.includes('ANTHROPIC_API_KEY'));
    assert.throws(()=>createModelProvider({config:{client:'live'},ledger,env:{}}),/ANTHROPIC_API_KEY/);
    assert.throws(()=>createModelProvider({config:{client:'fake'},ledger,env:watched}),/configuration is unavailable/);
  }finally{db.close();}
});

test('the runner refuses limits under which a reader could not run one company lookup',()=>{
  assert.deepEqual(readRunnerModelLimits({}),readModelLimits({}));
  const lookup=largestCompanyReservation({reservation:claudeCodeReservation,model:CLAUDE_CODE_WORKLOADS.company_resolution.model});
  assert.throws(()=>readRunnerModelLimits({JUSTUP_ANTHROPIC_COMPANY_DAILY_LIMIT_NANODOLLARS:String(2*lookup)}),/could not run company_resolution once/u);
  assert.throws(()=>readRunnerModelLimits({JUSTUP_ANTHROPIC_ACCOUNT_DAILY_LIMIT_NANODOLLARS:String(lookup-1)}),/could not run company_resolution once/u);
  assert.equal(readRunnerModelLimits({JUSTUP_ANTHROPIC_ACCOUNT_DAILY_LIMIT_NANODOLLARS:String(lookup)}).accountDailyNanodollars,lookup);
});

test('company research is off without a harness and fails closed with a clear error without a binary',()=>{
  for(const harness of [undefined,{client:'claude-code',executable:'/opt/claude'},{client:'claude-code'}])assert.deepEqual(bindRunnerConfig({...config(),harness},env).harness,harness);
  for(const harness of [null,{},{client:'fake'},{client:'claude-code',executable:'/opt/claude',flags:['--bare']}])assert.throws(()=>bindRunnerConfig({...config(),harness},env),/configuration is unavailable/);
  const db=new DatabaseSync(':memory:'),ledger=createSpendLedger({db,limits:{[ANTHROPIC_PROVIDER]:readModelLimits({})}});
  try{
    const key={ANTHROPIC_API_KEY:'synthetic-anthropic-key-value'};
    assert.equal(createHarnessProvider({config:undefined,ledger,env:key}),null);
    for(const executable of [undefined,'claude','/nonexistent/claude'])assert.throws(()=>createHarnessProvider({config:{client:'claude-code',executable},ledger,env:key}),/Claude Code executable is not configured/);
    assert.throws(()=>createHarnessProvider({config:{client:'other'},ledger,env:key}),/harness configuration is unavailable/);
  }finally{db.close();}
});

test('queue admits only an enabled flag for Wire and pinned source configuration without identity overrides',()=>{
  const hiringWire={enabled:true};
  const sourceCoverage={directory:'/private/source-history',sourceVersion:'jobseek-coverage-v1'};
  const input={...config(),hiringWire,sourceCoverage},bound=bindRunnerConfig(input,env);
  assert.deepEqual(bound.hiringWire,hiringWire);assert.deepEqual(bound.sourceCoverage,sourceCoverage);
  const v2={...sourceCoverage,sourceVersion:'jobseek-coverage-v2'};
  assert.deepEqual(bindRunnerConfig({...input,sourceCoverage:v2},env).sourceCoverage,v2);
  assert.deepEqual(bindRunnerConfig({...config(),hiringWire:{enabled:false}},env).hiringWire,{enabled:false});
  for(const patch of [{hiringWire:{...hiringWire,buildIdentity:'e'.repeat(64)}},{hiringWire:{enabled:false,module:'/tmp/caller.mjs'}},{hiringWire:{enabled:true,socketPath:'/private/model.sock'}},
    {sourceCoverage:{...sourceCoverage,directory:'relative'}},{sourceCoverage:{...sourceCoverage,directory:'/private/../source'}},
    {sourceCoverage:{...sourceCoverage,sourceVersion:'caller-version'}},{sourceCoverage:{...sourceCoverage,command:'caller-command'}}]) {
    assert.throws(()=>bindRunnerConfig({...input,...patch},env),/configuration is unavailable/);
  }
});
test('runner status publishes each capability as its client reports it',t=>{
  const directory=mkdtempSync(join(tmpdir(),'runner-status-')),path=join(directory,'runner.json');
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  let search=true,at=1000;
  const publisher=createRunnerStatusPublisher({path,identity:'runner',config:bindRunnerConfig(config(),env),classifierVersion:'fake-jev/fixture',now:()=>at,
    capabilities:{search:()=>search,companyRequests:()=>false,aiMatching:()=>true}});
  const status=()=>JSON.parse(readFileSync(path,'utf8'));
  publisher.heartbeat();assert.equal(status().ready,true);assert.equal(status().classifierVersion,'fake-jev/fixture');
  assert.deepEqual(status().capabilities,{search:true,companyRequests:false,aiMatching:true});
  search=false;at+=10_000;publisher.heartbeat();
  assert.equal(status().updatedAt,new Date(at).toISOString());assert.equal(status().capabilities.search,false);
});
