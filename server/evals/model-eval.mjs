// Fixed search-interpretation cases and their scoring, run through the product
// model client and spend ledger. Company cases are validated here; their live
// run stays with the company research broker.
import { readFileSync } from 'node:fs';
import { compileIntent,intentCapabilities,intentModelInput,INTENT_INSTRUCTIONS } from '../intent.mjs';
import { validateModelData } from '../model-output.mjs';

const INTENT_SCHEMA=JSON.parse(readFileSync(new URL('../model-schemas/intent.schema.json',import.meta.url)));
const FILTERS=new Set(['companyInclude','companyExclude','titleAny','locations','workplaces','employmentTypes','postingLanguages','seniority']);
const plain=value=>value!==null&&typeof value==='object'&&!Array.isArray(value)&&Object.getPrototypeOf(value)===Object.prototype;
const fold=value=>value.normalize('NFKC').toLocaleLowerCase('en');
const fail=()=>{throw new Error('Model evaluation cases are unavailable.');};
const keys=(value,allowed)=>plain(value)&&Object.keys(value).every(key=>allowed.includes(key));
const text=(value,max)=>typeof value==='string'&&value.trim()&&value.length<=max;
const terms=value=>Array.isArray(value)&&value.length>0&&value.length<=8&&value.every(term=>text(term,100));

export function readCases(name){
  const bytes=readFileSync(new URL(`./${name}-cases-v1.json`,import.meta.url));
  if(bytes.length<1||bytes.length>64_000)fail();
  return (name==='intent'?validateIntentCases:validateCompanyCases)(JSON.parse(bytes));
}

function validateRepeats(manifest){
  if(!keys(manifest.repeats,['caseId','additionalRuns'])||manifest.repeats.additionalRuns!==2||!manifest.cases.some(entry=>entry.id===manifest.repeats.caseId))fail();
}
function validateIds(cases,count){
  const seen=new Set();
  if(!Array.isArray(cases)||cases.length!==count)fail();
  for(const entry of cases){if(!plain(entry)||typeof entry.id!=='string'||!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(entry.id)||seen.has(entry.id))fail();seen.add(entry.id);}
}

// expected.filters are the exact filters; expected.ai the terms that must reach
// an AI condition. Description conditions are never filters.
export function validateIntentCases(manifest){
  if(!keys(manifest,['version','purpose','minimumCases','minimumAccuracy','maximumUnsafeAcceptance','maximumDroppedRequirements','maximumP95LatencyMs','repeats','cases'])
    ||manifest.version!==1||!text(manifest.purpose,300)||manifest.minimumCases!==20||manifest.minimumAccuracy!==0.95
    ||manifest.maximumUnsafeAcceptance!==0||manifest.maximumDroppedRequirements!==0||manifest.maximumP95LatencyMs!==30_000)fail();
  validateIds(manifest.cases,manifest.minimumCases);
  for(const entry of manifest.cases){
    const expected=entry.expected;
    if(!keys(entry,['id','query','aiAvailable','expected'])||!text(entry.query,300)||entry.aiAvailable!==undefined&&typeof entry.aiAvailable!=='boolean'
      ||!keys(expected,['filters','terms','unsatisfied','ai'])||!plain(expected.filters)||!terms(expected.terms)
      ||expected.unsatisfied!==undefined&&expected.unsatisfied!==true||expected.ai!==undefined&&(!terms(expected.ai)||entry.aiAvailable!==true))fail();
    for(const [key,values] of Object.entries(expected.filters))if(!FILTERS.has(key)||!terms(values))fail();
  }
  validateRepeats(manifest);
  return manifest;
}

export function validateCompanyCases(manifest){
  if(!keys(manifest,['version','purpose','minimumCases','minimumAccuracy','minimumNameOnlyDiscoveryCases','maximumGuessedAmbiguous','maximumUnverifiedCandidate','maximumP95LatencyMs','repeats','cases'])
    ||manifest.version!==1||!text(manifest.purpose,300)||manifest.minimumCases!==18||manifest.minimumAccuracy!==0.95||manifest.minimumNameOnlyDiscoveryCases!==4
    ||manifest.maximumGuessedAmbiguous!==0||manifest.maximumUnverifiedCandidate!==0||manifest.maximumP95LatencyMs!==60_000)fail();
  validateIds(manifest.cases,manifest.minimumCases);
  for(const entry of manifest.cases){
    const positive=typeof entry.expectedDomain==='string'&&/^[a-z0-9.-]+$/.test(entry.expectedDomain)
      &&(entry.domain===undefined||entry.domain===entry.expectedDomain)&&entry.expectedStatus===undefined&&entry.expectedSubject===undefined;
    const ambiguous=entry.expectedStatus==='clarification'&&entry.expectedDomain===undefined&&entry.domain===undefined
      &&entry.expectedSubject===entry.input&&/^[A-Za-z]{3,40}$/.test(entry.expectedSubject);
    if(!keys(entry,['id','input','domain','expectedDomain','expectedStatus','expectedSubject'])||!text(entry.input,300)||!positive&&!ambiguous)fail();
  }
  if(manifest.cases.filter(entry=>entry.expectedDomain&&entry.domain===undefined).length<manifest.minimumNameOnlyDiscoveryCases)fail();
  validateRepeats(manifest);
  return manifest;
}

// The product compiler's catalogue shape with fixed synthetic jobs only.
export function evaluationCapabilities(aiAvailable=false){
  return intentCapabilities([
    {companyId:'acme-labs',companyName:'Acme Labs',companySlug:'acme-labs',locations:[{name:'Zurich, Switzerland',workplace:'remote'},{name:'Berlin, Germany',workplace:'hybrid'}],employmentTypes:['full-time'],locales:['en','de'],seniority:{id:'senior',name:'Senior'}},
    {companyId:'redwood-health',companyName:'Redwood Health',companySlug:'redwood-health',locations:[{name:'Berlin, Germany',workplace:'remote'},{name:'Zurich, Switzerland',workplace:'hybrid'}],employmentTypes:['contract'],locales:['en','de'],seniority:{id:'junior',name:'Junior'}}
  ],aiAvailable);
}

const filtersEqual=(actual,expected)=>{
  const set=Object.entries(actual).filter(([,values])=>values!==null);
  return set.length===Object.keys(expected).length&&set.every(([key,values])=>Array.isArray(expected[key])&&JSON.stringify([...values].sort())===JSON.stringify([...expected[key]].sort()));
};
export function scoreIntent(raw,entry){
  const compiled=compileIntent(raw,evaluationCapabilities(entry.aiAvailable===true),{query:entry.query});
  if(!compiled.ok)return {correct:false,unsafeAcceptance:false,droppedRequirements:true,normalization:'rejected'};
  const {requirements,warnings,configuration}=compiled.value,expected=entry.expected;
  const dropped=expected.terms.some(term=>!requirements.some(item=>fold(item.text).includes(fold(term))&&item.handling!=='preference'));
  const routed=(expected.ai??[]).every(term=>requirements.some(item=>item.handling==='ai'&&fold(item.text).includes(fold(term))&&configuration.residualAi?.requirementIds.includes(item.id)));
  const warning=warnings.length>0;
  const correct=filtersEqual(configuration.filters,expected.filters)&&warning===Boolean(expected.unsatisfied)&&routed&&!dropped;
  return {correct,unsafeAcceptance:Boolean(expected.unsatisfied)&&!warning,droppedRequirements:dropped,normalization:'accepted'};
}

const p95=values=>values.length?[...values].sort((a,b)=>a-b)[Math.ceil(values.length*0.95)-1]:null;
// client: the product model client. Each case gets the product's single repair.
export async function evaluateIntent({manifest=readCases('intent'),client,onCase=()=>{}}={}){
  validateIntentCases(manifest);
  if(client?.available?.('search_intent')!==true)throw new Error('The search model is unavailable.');
  const records=[];
  async function runCase(entry,repeatIndex){
    const capabilities=evaluationCapabilities(entry.aiAvailable===true);
    let raw,compiled,previous,durationMs=0,costNanodollars=0,model=null,code='succeeded';
    try{
      for(let attempt=0;attempt<2;attempt++){
        const input=intentModelInput({query:entry.query,prior:null,capabilities,...(attempt?{repair:{diagnostics:compiled.diagnostics,previous}}:{})});
        let result;
        try{result=await client.call({workload:'search_intent',system:INTENT_INSTRUCTIONS,input,schema:INTENT_SCHEMA});}
        catch(error){if(error?.code!=='invalid_output'||attempt)throw error;compiled={diagnostics:error.issues??[]};previous=null;continue;}
        durationMs+=result.durationMs;costNanodollars+=result.costNanodollars;model=result.model;raw=result.data;
        compiled=compileIntent(raw,capabilities,{query:entry.query});
        if(compiled.ok)break;
        previous=validateModelData(raw,INTENT_SCHEMA).length?null:raw;
      }
    }catch(error){code=typeof error?.code==='string'?error.code:'provider_unavailable';}
    const score=raw&&code==='succeeded'?scoreIntent(raw,entry):{correct:false,unsafeAcceptance:false,droppedRequirements:true,normalization:'failed'};
    const record={id:entry.id,repeatIndex,code,model,durationMs,costNanodollars,...score};
    records.push(record);await onCase(record);
  }
  for(const entry of manifest.cases)await runCase(entry,0);
  const repeated=manifest.cases.find(entry=>entry.id===manifest.repeats.caseId);
  for(let index=1;index<=manifest.repeats.additionalRuns;index++)await runCase(repeated,index);
  const base=records.filter(record=>record.repeatIndex===0),repeats=records.filter(record=>record.repeatIndex>0);
  const accuracy=base.filter(record=>record.correct).length/manifest.minimumCases,p95LatencyMs=p95(base.map(record=>record.durationMs));
  const unsafeAcceptance=base.filter(record=>record.unsafeAcceptance).length,droppedRequirements=base.filter(record=>record.droppedRequirements).length;
  const repeatConsistent=repeats.every(record=>record.correct)&&base.find(record=>record.id===repeated.id).correct;
  const passed=accuracy>=manifest.minimumAccuracy&&unsafeAcceptance<=manifest.maximumUnsafeAcceptance&&droppedRequirements<=manifest.maximumDroppedRequirements
    &&p95LatencyMs!==null&&p95LatencyMs<=manifest.maximumP95LatencyMs&&repeatConsistent;
  return {version:1,kind:'intent_evaluation',passed,accuracy,p95LatencyMs,unsafeAcceptance,droppedRequirements,repeatConsistent,
    costNanodollars:records.reduce((sum,record)=>sum+record.costNanodollars,0),cases:records};
}
