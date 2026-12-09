// Structure of the fixed evaluation cases and their scoring through the fake
// model client. Server CI lane; no provider calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readCases,validateIntentCases,validateCompanyCases,scoreIntent,evaluateIntent } from './model-eval.mjs';
import { createFakeModelClient,FAKE_MODEL } from '../model-fake.mjs';
import { readModelLimits } from '../anthropic.mjs';
import { createSpendLedger } from '../spend-ledger.mjs';

const FIELDS=['companyInclude','companyExclude','titleAny','locations','workplaces','employmentTypes','postingLanguages','seniority'];
function answer({filters={},requirements,residualAi=null}) {
  const bindings=Object.entries(filters).map(([field,values])=>({field,values}));
  return {title:'Search',configuration:{schemaVersion:1,filters:{...Object.fromEntries(FIELDS.map(key=>[key,null])),...filters},residualAi},
    requirements:requirements??[{id:'r1',text:Object.values(filters).flat().join(' '),handling:'primary',reason:'Catalogue evidence.',bindings,companyReference:null}]};
}
const aiAnswer=(text,condition)=>answer({requirements:[{id:'r1',text,handling:'ai',reason:'Description condition.',bindings:[],companyReference:null}],residualAi:{condition,requirementIds:['r1']}});

test('intent and company cases keep their fixed size, ids and thresholds',()=>{
  const intent=readCases('intent'),company=readCases('company');
  assert.equal(intent.cases.length,20);assert.equal(company.cases.length,18);
  assert.equal(new Set([...intent.cases,...company.cases].map(entry=>entry.id)).size,38);
  for(const entry of intent.cases)assert.equal(Object.keys(entry.expected.filters).some(key=>key.startsWith('body')),false,entry.id);
  const broken=structuredClone(intent);broken.cases[0].expected.filters={bodyAll:['python']};assert.throws(()=>validateIntentCases(broken),/unavailable/);
  const dropped=structuredClone(intent);dropped.cases.pop();assert.throws(()=>validateIntentCases(dropped),/unavailable/);
  const guessed=structuredClone(company);guessed.cases.find(entry=>entry.expectedStatus).expectedDomain='guess.example';assert.throws(()=>validateCompanyCases(guessed),/unavailable/);
});

test('description conditions are held-out AI conditions, not filters',()=>{
  const cases=readCases('intent').cases;
  for(const [id,term] of [['description-python','python'],['description-exclude-recruiter','recruiter']]) {
    const entry=cases.find(item=>item.id===id);
    assert.equal(entry.aiAvailable,true);assert.deepEqual(entry.expected.filters,{});assert.deepEqual(entry.expected.ai,[term]);
    assert.equal(scoreIntent(aiAnswer(entry.query,`The description ${term==='python'?'mentions':'does not mention'} ${term}.`),entry).correct,true,id);
    assert.equal(scoreIntent(answer({requirements:[{id:'r1',text:entry.query,handling:'unsatisfied',reason:'No filter.',bindings:[],companyReference:null}]}),entry).correct,false,id);
  }
  const withoutAi=structuredClone(cases.find(item=>item.id==='description-python'));delete withoutAi.aiAvailable;
  assert.throws(()=>validateIntentCases({...readCases('intent'),cases:cases.map(item=>item.id===withoutAi.id?withoutAi:item)}),/unavailable/);
});

test('a run through the fake client scores every case and its repeats with cost',async t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const ledger=createSpendLedger({db,limits:{anthropic:readModelLimits({})}});
  const backend=answer({filters:{titleAny:['backend']}});
  const client=createFakeModelClient({ledger,answers:{search_intent:()=>backend}});
  const report=await evaluateIntent({client});
  assert.equal(report.cases.length,22);assert.equal(report.cases.every(record=>record.model===FAKE_MODEL&&record.costNanodollars>0),true);
  assert.deepEqual(report.cases.filter(record=>record.correct).map(record=>record.id),['title-backend','title-backend','title-backend']);
  assert.equal(report.repeatConsistent,true);assert.equal(report.passed,false);
  await assert.rejects(evaluateIntent({client:null}),/unavailable/);
});
