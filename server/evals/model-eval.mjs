// Fixed cases for a live evaluation of search interpretation and company
// resolution, and the validation that keeps their structure fixed.
import { readFileSync } from 'node:fs';

const FILTERS=new Set(['companyInclude','companyExclude','titleAny','locations','workplaces','employmentTypes','postingLanguages','seniority']);
const INTENT_LANGUAGES=['en','de','fr','it','es'];
const plain=value=>value!==null&&typeof value==='object'&&!Array.isArray(value)&&Object.getPrototypeOf(value)===Object.prototype;
const fail=()=>{throw new Error('Model evaluation cases are unavailable.');};
const keys=(value,allowed)=>plain(value)&&Object.keys(value).every(key=>allowed.includes(key));
const text=(value,max)=>typeof value==='string'&&value.trim()&&value.length<=max;
const terms=value=>Array.isArray(value)&&value.length>0&&value.length<=8&&value.every(term=>text(term,100));
const subset=(value,all)=>terms(value)&&value.every(term=>all.includes(term));

export function readCases(name){
  const bytes=readFileSync(new URL(`./${name}-cases-v1.json`,import.meta.url));
  if(bytes.length<1||bytes.length>64_000)fail();
  return (name==='intent'?validateIntentCases:validateCompanyCases)(JSON.parse(bytes));
}

// repeats.caseIds run additionalRuns more times each, after every case has run once.
function validateRepeats(manifest){
  const ids=manifest.repeats?.caseIds;
  if(!keys(manifest.repeats,['caseIds','additionalRuns'])||manifest.repeats.additionalRuns!==2||!Array.isArray(ids)||!ids.length||new Set(ids).size!==ids.length
    ||!ids.every(id=>manifest.cases.some(entry=>entry.id===id)))fail();
}
function validateIds(cases,count){
  const seen=new Set();
  if(!Array.isArray(cases)||cases.length!==count)fail();
  for(const entry of cases){if(!plain(entry)||typeof entry.id!=='string'||!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(entry.id)||seen.has(entry.id))fail();seen.add(entry.id);}
}

// expected.filters are the exact filters; expected.ai the terms that must reach
// an AI condition, negated when aiNegated, and aiExcludes the filter words it must not repeat; expected.unsatisfied the terms that
// must be reported unsatisfied. language is the query's, English when absent. Description conditions are never filters.
export function validateIntentCases(manifest){
  if(!keys(manifest,['version','purpose','minimumCases','minimumAccuracy','maximumUnsafeAcceptance','maximumDroppedRequirements','maximumP95LatencyMs','repeats','cases'])
    ||manifest.version!==1||!text(manifest.purpose,300)||manifest.minimumCases!==30||manifest.minimumAccuracy!==0.95
    ||manifest.maximumUnsafeAcceptance!==0||manifest.maximumDroppedRequirements!==0||manifest.maximumP95LatencyMs!==30_000)fail();
  validateIds(manifest.cases,manifest.minimumCases);
  for(const entry of manifest.cases){
    const expected=entry.expected;
    if(!keys(entry,['id','language','query','aiAvailable','expected'])||!text(entry.query,300)||entry.language!==undefined&&!INTENT_LANGUAGES.includes(entry.language)
      ||entry.aiAvailable!==undefined&&typeof entry.aiAvailable!=='boolean'
      ||!keys(expected,['filters','terms','unsatisfied','ai','aiNegated','aiExcludes'])||!plain(expected.filters)||!terms(expected.terms)
      ||expected.unsatisfied!==undefined&&!subset(expected.unsatisfied,expected.terms)||expected.ai!==undefined&&(!terms(expected.ai)||entry.aiAvailable!==true)
      ||expected.aiNegated!==undefined&&(expected.aiNegated!==true||expected.ai===undefined)
      ||expected.aiExcludes!==undefined&&(expected.ai===undefined||!terms(expected.aiExcludes)))fail();
    for(const [key,values] of Object.entries(expected.filters))if(!FILTERS.has(key)||!terms(values))fail();
  }
  validateRepeats(manifest);
  return manifest;
}

export function validateCompanyCases(manifest){
  if(!keys(manifest,['version','purpose','minimumCases','minimumAccuracy','minimumNameOnlyDiscoveryCases','maximumGuessedAmbiguous','maximumUnverifiedCandidate','maximumP95LatencyMs','repeats','cases'])
    ||manifest.version!==1||!text(manifest.purpose,300)||manifest.minimumCases!==22||manifest.minimumAccuracy!==0.95||manifest.minimumNameOnlyDiscoveryCases!==4
    ||manifest.maximumGuessedAmbiguous!==0||manifest.maximumUnverifiedCandidate!==0||manifest.maximumP95LatencyMs!==60_000)fail();
  validateIds(manifest.cases,manifest.minimumCases);
  for(const entry of manifest.cases){
    const positive=typeof entry.expectedDomain==='string'&&/^[a-z0-9.-]+$/.test(entry.expectedDomain)
      &&(entry.domain===undefined||entry.domain===entry.expectedDomain)&&entry.expectedStatus===undefined&&entry.expectedSubject===undefined;
    // expectedStatus: a question, or a question or unresolved.
    const statuses=JSON.stringify(entry.expectedStatus);
    const ambiguous=(statuses==='["clarification"]'||statuses==='["clarification","unresolved"]')&&entry.expectedDomain===undefined&&entry.domain===undefined
      &&entry.expectedSubject===entry.input&&/^[A-Za-z]{3,40}$/.test(entry.expectedSubject);
    if(!keys(entry,['id','input','domain','expectedDomain','expectedStatus','expectedSubject'])||!text(entry.input,300)||!positive&&!ambiguous)fail();
  }
  const nameOnly=manifest.cases.filter(entry=>entry.expectedDomain&&entry.domain===undefined).map(entry=>entry.id);
  if(nameOnly.length<manifest.minimumNameOnlyDiscoveryCases)fail();
  validateRepeats(manifest);
  // Every case without a domain repeats: these pass or fail by chance more than the others.
  if(manifest.repeats.caseIds.join(',')!==manifest.cases.filter(entry=>entry.domain===undefined).map(entry=>entry.id).join(','))fail();
  return manifest;
}
