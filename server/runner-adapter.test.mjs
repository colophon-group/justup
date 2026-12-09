// The queue binds root-launcher identities without reading credentials or making
// provider requests. Filesystem ownership checks remain in readRunnerConfig.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,readFileSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { bindRunnerConfig,runnerIdentity,createRunnerStatusPublisher,createJevProvider,createModelProvider } from './runner-adapter.mjs';
import { ANTHROPIC_PROVIDER,readModelLimits } from './anthropic.mjs';
import { FAKE_MODEL } from './model-fake.mjs';
import { createSpendLedger } from './spend-ledger.mjs';
import { JEV_PROVIDER,readJevLimits } from './jev.mjs';

const env={JUSTUP_SOURCE_COMMIT:'a'.repeat(40),JUSTUP_BUILD_ID:'b'.repeat(64),JUSTUP_HOST_PLAN_SHA256:'c'.repeat(64)};
const config=()=>({dbPath:'/preview/state/application.sqlite',model:{enabled:false}});

test('queue model proof and heartbeat use the exact trusted launcher identities',()=>{
  const value=bindRunnerConfig(config(),{...env,OPENAI_API_KEY:'must-not-be-copied'});
  assert.deepEqual(runnerIdentity(env),{sourceCommit:env.JUSTUP_SOURCE_COMMIT,buildIdentity:env.JUSTUP_BUILD_ID,hostPlanSha256:env.JUSTUP_HOST_PLAN_SHA256});
  assert.equal(value.sourceCommit,env.JUSTUP_SOURCE_COMMIT);assert.equal(value.buildIdentity,env.JUSTUP_BUILD_ID);
  assert.deepEqual(value.model,{enabled:false,buildIdentity:env.JUSTUP_BUILD_ID,hostPlanSha256:env.JUSTUP_HOST_PLAN_SHA256});
  assert.equal(JSON.stringify(value).includes('must-not-be-copied'),false);assert.deepEqual(config(),{dbPath:'/preview/state/application.sqlite',model:{enabled:false}});
});

test('missing or malformed launcher identity fails closed even with model disabled',()=>{
  for(const name of Object.keys(env)){
    for(const value of [undefined,'','A'.repeat(name==='JUSTUP_SOURCE_COMMIT'?40:64),'other'])assert.throws(()=>bindRunnerConfig(config(),{...env,[name]:value}),/identity is unavailable/);
  }
});

test('operator JSON cannot duplicate or override artifact and installed-plan identities',()=>{
  for(const name of ['sourceCommit','buildIdentity','hostPlanSha256']){
    assert.throws(()=>bindRunnerConfig({...config(),[name]:'d'.repeat(64)},env),/configuration is unavailable/);
    assert.throws(()=>bindRunnerConfig({...config(),model:{[name]:'d'.repeat(64)}},env),/configuration is unavailable/);
  }
  for(const value of [{...config(),dbPath:'relative.sqlite'},{...config(),model:[]},{...config(),modulePath:'/arbitrary/plugin.mjs'}])assert.throws(()=>bindRunnerConfig(value,env),/configuration is unavailable/);
});

test('the AI filter client is off, fake or live as configured, and only live reads the key',async()=>{
  for(const jev of [undefined,{client:'fake'},{client:'live',timeoutMs:5000,maxRetries:0}])assert.deepEqual(bindRunnerConfig({...config(),jev},env).jev,jev);
  for(const jev of [null,{},{client:'other'},{client:'live',token:'x'},{client:'live',projectId:'x'}])assert.throws(()=>bindRunnerConfig({...config(),jev},env),/configuration is unavailable/);
  const db=new DatabaseSync(':memory:'),ledger=createSpendLedger({db,limits:{[JEV_PROVIDER]:readJevLimits({})}});
  try{
    const read=[];
    const watched=new Proxy({TYPESAFE_API_KEY:'synthetic-key-value'},{get(target,key){read.push(key);return target[key];}});
    assert.equal(createJevProvider({config:undefined,ledger,env:watched}),null);
    const fake=createJevProvider({config:{client:'fake'},ledger,env:watched});
    assert.equal(fake.available(),true);assert.deepEqual(read,[],'development never reads the key');
    assert.equal(createJevProvider({config:{client:'live'},ledger,env:watched}).available(),true);assert.deepEqual(read,['TYPESAFE_API_KEY']);
    assert.throws(()=>createJevProvider({config:{client:'live'},ledger,env:{}}),/TYPESAFE_API_KEY/);
  }finally{db.close();}
});

test('the Claude client is off, fake or live as configured, and only live reads the key',()=>{
  for(const anthropic of [undefined,{client:'fake'},{client:'live'}])assert.deepEqual(bindRunnerConfig({...config(),anthropic},env).anthropic,anthropic);
  for(const anthropic of [null,{},{client:'other'},{client:'live',apiKey:'x'},{client:'live',model:'claude-opus'}])assert.throws(()=>bindRunnerConfig({...config(),anthropic},env),/configuration is unavailable/);
  const db=new DatabaseSync(':memory:'),ledger=createSpendLedger({db,limits:{[ANTHROPIC_PROVIDER]:readModelLimits({})}});
  try{
    const read=[];
    const watched=new Proxy({ANTHROPIC_API_KEY:'synthetic-anthropic-key-value'},{get(target,key){read.push(key);return target[key];}});
    assert.equal(createModelProvider({config:undefined,ledger,env:watched}),null);
    const fake=createModelProvider({config:{client:'fake'},ledger,env:watched});
    assert.equal(fake.available('search_intent'),true);assert.equal(fake.modelFor('hiring_wire'),FAKE_MODEL);assert.deepEqual(read,[],'development never reads the key');
    assert.equal(createModelProvider({config:{client:'live'},ledger,env:watched}).available('hiring_wire'),true);assert.ok(read.includes('ANTHROPIC_API_KEY'));
    assert.throws(()=>createModelProvider({config:{client:'live'},ledger,env:{}}),/ANTHROPIC_API_KEY/);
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
