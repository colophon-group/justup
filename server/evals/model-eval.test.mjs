// Structure of the fixed evaluation cases. Server CI lane; no provider calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readCases,validateIntentCases,validateCompanyCases } from './model-eval.mjs';

test('intent and company cases keep their fixed size, ids and thresholds',()=>{
  const intent=readCases('intent'),company=readCases('company');
  assert.equal(intent.cases.length,30);assert.equal(company.cases.length,22);
  assert.equal(new Set([...intent.cases,...company.cases].map(entry=>entry.id)).size,52);
  for(const entry of intent.cases)assert.equal(Object.keys(entry.expected.filters).some(key=>key.startsWith('body')),false,entry.id);
  const broken=structuredClone(intent);broken.cases[0].expected.filters={bodyAll:['python']};assert.throws(()=>validateIntentCases(broken),/unavailable/);
  const dropped=structuredClone(intent);dropped.cases.pop();assert.throws(()=>validateIntentCases(dropped),/unavailable/);
  const guessed=structuredClone(company);guessed.cases.find(entry=>entry.expectedStatus).expectedDomain='guess.example';assert.throws(()=>validateCompanyCases(guessed),/unavailable/);
  const unrepeated=structuredClone(company);unrepeated.repeats.caseIds.pop();assert.throws(()=>validateCompanyCases(unrepeated),/unavailable/);
  const vague=structuredClone(company);vague.cases.find(entry=>entry.id==='ambiguous-atlas').expectedStatus=['unresolved'];assert.throws(()=>validateCompanyCases(vague),/unavailable/);
});

test('description conditions are held-out AI conditions, not filters',()=>{
  const cases=readCases('intent').cases;
  for(const [id,term] of [['description-python','python'],['description-exclude-recruiter','recruiter']]) {
    const entry=cases.find(item=>item.id===id);
    assert.equal(entry.aiAvailable,true);assert.deepEqual(entry.expected.filters,{});assert.deepEqual(entry.expected.ai,[term]);
  }
  assert.equal(cases.find(item=>item.id==='description-exclude-recruiter').expected.aiNegated,true);
  assert.equal(cases.find(item=>item.id==='description-python').expected.aiNegated,undefined);
  const negatedWithoutAi=structuredClone(readCases('intent'));negatedWithoutAi.cases.find(item=>item.id==='senior').expected.aiNegated=true;assert.throws(()=>validateIntentCases(negatedWithoutAi),/unavailable/);
  const unknownTerm=structuredClone(readCases('intent'));unknownTerm.cases.find(item=>item.id==='unsupported-visa').expected.unsatisfied=['salary'];assert.throws(()=>validateIntentCases(unknownTerm),/unavailable/);
  const withoutAi=structuredClone(cases.find(item=>item.id==='description-python'));delete withoutAi.aiAvailable;
  assert.throws(()=>validateIntentCases({...readCases('intent'),cases:cases.map(item=>item.id===withoutAi.id?withoutAi:item)}),/unavailable/);
});
