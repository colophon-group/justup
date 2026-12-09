// Shared model output checks. Server CI lane; no provider calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import { validateModelData,decoderSchema,canonicalEnums } from './model-output.mjs';

test('strict validator rejects additional fields, oversized/blank values and unsupported schemas',()=>{
  const s={type:'object',additionalProperties:false,required:['name'],properties:{name:{type:'string',minLength:1,maxLength:4}}};
  assert.deepEqual(validateModelData({name:'Acme'},s),[]);
  for(const v of [{name:'Acme',secret:'x'},{name:'     '},{name:' '},{name:1},{}])assert.ok(validateModelData(v,s).length);
  assert.ok(validateModelData({name:'x'.repeat(100)},s,10).length);assert.throws(()=>validateModelData('x',{format:'email'}),TypeError);
});
test('decoder schema drops only the keywords the decoder cannot enforce; validation keeps them',()=>{
  const s={$schema:'x',type:'object',additionalProperties:false,required:['tags'],properties:{tags:{type:'array',minItems:2,maxItems:3,uniqueItems:true,items:{type:'string',minLength:1,maxLength:4,pattern:'^a'}}}};
  assert.deepEqual(decoderSchema(s),{type:'object',additionalProperties:false,required:['tags'],properties:{tags:{type:'array',items:{type:'string'}}}});
  assert.ok(validateModelData({tags:['abcdef']},s).length);
});
test('enum casing is repaired only when exactly one value matches',()=>{
  const s={type:'object',properties:{angle:{enum:['increase','Increase2']},kind:{enum:['a','A']}}};
  assert.deepEqual(canonicalEnums({angle:'INCREASE',kind:'a'},s),{angle:'increase',kind:'a'});
  assert.deepEqual(canonicalEnums({kind:'á'},s),{kind:'á'});
});
