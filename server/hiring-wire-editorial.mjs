// The Hiring Wire editorial: one model call a week that chooses among computed
// candidates and writes a phrase for each in every interface language. It
// receives aggregate facts only, and no number in its answer is ever published.
import { performance } from 'node:perf_hooks';
import { randomUUID } from 'node:crypto';
import { isDailyLimit } from './anthropic.mjs';
import { WIRE_LOCALES, WIRE_PHRASE_LENGTH } from '../shared/hiring-wire-phrase.mjs';
import { WIRE_METRICS, bounded, digest, exact, token, validateWireSelection, wireError } from './hiring-wire-facts.mjs';

export const WIRE_PROFILE='hiring_wire';
const MAX_INPUT_BYTES=81_920,MAX_MS=90_000;
const strict=properties=>({type:'object',additionalProperties:false,required:Object.keys(properties),properties});
export const WIRE_SELECTION_SCHEMA=Object.freeze(strict({items:{type:'array',minItems:1,maxItems:6,items:strict({
  factId:{type:'string',pattern:'^[a-f0-9]{32}$'},metric:{type:'string',enum:Object.keys(WIRE_METRICS)},
  headlines:strict(Object.fromEntries(WIRE_LOCALES.map(locale=>[locale,{type:'string',minLength:1,maxLength:WIRE_PHRASE_LENGTH}])))
})}}));
export const WIRE_INSTRUCTIONS=`You edit the Hiring Wire, a weekly strip of short news about companies' job listings.

The input holds the candidates of the week. Each is one company, without its name, with counts of newly observed job listings and the metrics that are true for it. "metrics" explains each metric. "featuredRecently" is true when one of the last two editions already had the company.

Choose three to six candidates, or fewer when there are fewer, that make the most interesting edition together. Always include the candidate with the largest change up or down. Then vary the metrics, prefer clear signals over tiny counts, and avoid companies featured recently unless their news is stronger. Put the most interesting item first.

For each item return its factId, the one metric from its own list that makes it interesting, and "headlines": a phrase about that metric in English (en), German (de), French (fr), Italian (it) and Spanish (es).

Rules for every phrase, checked in every language. An item that breaks one is dropped:
- Two to seven words, at most ${WIRE_PHRASE_LENGTH} characters, sentence case. Letters, spaces, apostrophes, commas and hyphens only.
- Say what the metric says, in plain words, in every language:
  - increase: a word for up, as in "More new listings" or "Listing activity picks up".
  - decrease: a word for down, as in "Fewer new listings" or "A slower week for new listings".
  - steady: "steady", "stable" or "unchanged".
  - new_activity: the form "New listings after a quiet week". Never "again", "back" or "return": the company may never have listed before.
  - most_listings: "the most" or "busiest".
  - one_day: "a single day".
  - every_day: "every day".
- Say nothing more. Never give a cause, a forecast or a judgement of the company.
- No numbers in any form: no digits, number words, ordinals ("first"), percentages, multiples ("doubled") or fractions ("half"). The strip shows the computed figures beside the phrase.
- The phrase must agree with the change between the weeks. Words like "more", "pick up" or "busier" only when it is up, "fewer", "slow" or "quieter" only when it is down, and "steady" or "unchanged" only for the steady metric, in any language. This holds for the other metrics too: write "Listings on every day of the week", not "Steady listings".
- Use the words of one metric only for a company that has it: "the most" only with most_listings, "after" only with new_activity.
- You do not know the company. Never name one.
- The counts are new job listings. Never write about hires, staff, recruiting, growth, cuts or layoffs, and never of a record.
- Never compare with what is usual or has ever been: not "than usual", "than ever", "as always" or "all-time high".
- No time relative to the reader: not "today", "now", "this week", "last week", "previous week", "before" or a weekday. The phrase may be read a week later.
- Write each language as a native newspaper editor would, not word for word. No two items share a phrase.`;
export const WIRE_PROMPT_VERSION=`hiring-wire-${digest([WIRE_INSTRUCTIONS,WIRE_SELECTION_SCHEMA,WIRE_METRICS]).slice(0,16)}`;

// model: the configured Wire model, which the receipt must name.
export function validateEditorialExecution(execution,model) {
  exact(execution,['executionId','model','promptVersion','elapsedMs']);
  token(execution.executionId);token(execution.model);
  if(execution.model!==model || execution.promptVersion!==WIRE_PROMPT_VERSION || !Number.isInteger(execution.elapsedMs) || execution.elapsedMs<0 || execution.elapsedMs>MAX_MS)throw wireError('invalid_output');
  return {...execution};
}
// What the model reads: aggregates only, no company name, identity or link.
// previousEditions: the earlier editions whose companies count as featured recently.
export function editorialInput({period,facts,previousEditions}) {
  const featured=new Set(previousEditions.flatMap(edition=>edition.items.map(item=>item.company.id)));
  return bounded({week:{start:period.start,end:period.end},metrics:WIRE_METRICS,
    candidates:facts.map(({id,company,metrics,current,previous,change,percentageChange,daily})=>({factId:id,metrics,current,previous,change,percentageChange,daily,featuredRecently:featured.has(company.id)}))},MAX_INPUT_BYTES);
}
// A daily limit has its own code, so the schedule can wait for the next day's budget.
const modelCode=error=>isDailyLimit(error)?'model_budget_exhausted':['task_timeout','invalid_output'].includes(error.code)?error.code:'dependency_unavailable';

// client: the model client (anthropic.mjs). The model ID it reports is recorded with the edition.
export function createHiringWireEditorial({client}={}) {
  const available=kind=>kind===WIRE_PROFILE && client?.available?.(WIRE_PROFILE)===true;
  // Why no call can be made now, as a task error code, or null.
  const refusal=()=>available(WIRE_PROFILE)?null:client?.dailyLimitReached?.(WIRE_PROFILE)?'model_budget_exhausted':'dependency_unavailable';
  // input: {period, facts, previousEditions}, the latest edition first.
  async function generateHiringWire(input,{signal}={}) {
    const refused=refusal();if(refused)throw wireError(refused);
    const started=performance.now();
    let result;
    try{result=await client.call({workload:WIRE_PROFILE,system:WIRE_INSTRUCTIONS,input:editorialInput(input),schema:WIRE_SELECTION_SCHEMA,signal});}
    catch(error){if(error?.name==='ModelError')throw wireError(modelCode(error));throw error;}
    // The adapter already rejects a reply from another model; the receipt check guards it.
    const execution={executionId:randomUUID(),model:result.model,promptVersion:WIRE_PROMPT_VERSION,elapsedMs:Math.floor(performance.now()-started)};
    return {data:validateWireSelection(result.data,input.facts),execution:validateEditorialExecution(execution,client.modelFor(WIRE_PROFILE))};
  }
  return {available,refusal,generateHiringWire,model:()=>client?.modelFor?.(WIRE_PROFILE)};
}
