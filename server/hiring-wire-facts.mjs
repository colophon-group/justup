// Immutable Hiring Wire fact compiler. Only an authoritative history projection
// can establish comparable coverage; a current listing snapshot cannot do so.
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { claimsHold, namesCompany } from './hiring-wire-claims.mjs';
import { WIRE_LOCALES, isWireHeadlines } from './hiring-wire-phrase.mjs';

export const WIRE_FACT_VERSION = 'hiring-wire-facts-v2';
export const DAY = 86_400_000;
export const WEEK = 7 * DAY;
export const WIRE_PUBLIC_BOUNDS=Object.freeze({companyName:200,companyUrl:2048,items:6,editionBytes:16_384});
export const METHOD = 'Distinct newly observed listings on the same continuously tracked career pages; listing activity does not measure hires or headcount.';
export const wireError = code => Object.assign(new Error('Hiring Wire could not be prepared.'), {code});
export const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
export function exact(value, keys) {
  if (!plain(value) || Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) throw wireError('invalid_output');
}
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (plain(value)) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}
export const digest = value => createHash('sha256').update(canonical(value)).digest('hex');
export function bounded(value, max = 65_536) {
  const bytes = JSON.stringify(value);
  if (typeof bytes !== 'string' || Buffer.byteLength(bytes) > max) throw wireError('invalid_output');
  return JSON.parse(bytes);
}
export function iso(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(value) || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) throw wireError('invalid_output');
  return Date.parse(value);
}
export function token(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/u.test(value)) throw wireError('invalid_output');
  return value;
}
function label(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 200 || /[\u0000-\u001f\u007f<>]/u.test(value)) throw wireError('invalid_output');
  return value;
}
function companyUrl(value) {
  if(typeof value!=='string'||value.length>2048||/[\u0000-\u0020\u007f\\?#]/u.test(value)
    ||/%(?:0[0-9a-f]|1[0-9a-f]|7f)/iu.test(value)||!/^https:\/\//iu.test(value)
    ||/^https:\/\/[^/]*@/iu.test(value))throw wireError('invalid_output');
  let url; try { url = new URL(value); } catch { throw wireError('invalid_output'); }
  if (url.href.length>2048 || url.hostname.length>253 || url.protocol !== 'https:' || url.username || url.password || url.port || url.hash || url.search || isIP(url.hostname)
    || !/^[a-z0-9.-]+\.[a-z]{2,}$/u.test(url.hostname) || /(?:^|\.)(?:localhost|local|localdomain|internal|invalid|test|home|lan|private|corp|intranet|arpa|onion)$/u.test(url.hostname)
    || url.hostname.split('.').some(part => part.length>63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(part))) throw wireError('invalid_output');
  return url.href;
}
function publicCareerLink(value, generatedAt) {
  if (value === null) return;
  exact(value, ['url','status','provenance','approvedAt']);
  if (value.status !== 'approved' || !['employer-careers','ats-careers','reviewed-redirect'].includes(value.provenance)
      || iso(value.approvedAt) > generatedAt || typeof value.url !== 'string'
      || /[^\u0021-\u007e]|%/u.test(value.url) || companyUrl(value.url) !== value.url
      || /(?:^|\.)example$/u.test(new URL(value.url).hostname)) throw wireError('invalid_output');
}
export function periodFor(periodEnd) {
  const end = iso(periodEnd);
  if (new Date(end).getUTCDay() !== 1 || end % DAY !== 0) throw wireError('invalid_input');
  return {id: periodEnd.slice(0,10), start: new Date(end-WEEK).toISOString(), end: periodEnd, previousStart: new Date(end-2*WEEK).toISOString()};
}

export function compileWireSnapshot(input, {periodEnd, now = Date.now()} = {}) {
  const value = bounded(input, 16 * 1024 * 1024), period = periodFor(periodEnd), end = iso(period.end), start = iso(period.previousStart);
  exact(value, ['schemaVersion','sourceVersion','snapshotId','asOf','generatedAt','companies','scopes','postings']);
  const v2 = value.schemaVersion === 2 && value.sourceVersion === 'jobseek-coverage-v2';
  if (!(v2 || value.schemaVersion === 1 && value.sourceVersion !== 'jobseek-coverage-v2') || value.asOf !== periodEnd) throw wireError('invalid_output');
  token(value.sourceVersion); token(value.snapshotId);
  const generatedAt = iso(value.generatedAt);
  if (generatedAt < end || generatedAt > now || now-generatedAt > DAY || generatedAt-end > DAY) throw wireError('dependency_unavailable');
  if (!Array.isArray(value.companies) || value.companies.length > 500 || !Array.isArray(value.scopes) || value.scopes.length > 2000 || !Array.isArray(value.postings) || value.postings.length > 100_000) throw wireError('invalid_output');
  const companies = new Map(), scopes = new Map(), suppressed = [];
  for (const company of value.companies) {
    exact(company, ['id','name','url']); token(company.id); label(company.name);
    if (companies.has(company.id)) throw wireError('invalid_output');
    companies.set(company.id, {...company,url:companyUrl(company.url)});
  }
  for (const scope of value.scopes) {
    exact(scope, ['id','companyId','revision','trackedSince','lastVerifiedAt','coverage',...(v2 ? ['publicLink'] : [])]);
    if (v2) publicCareerLink(scope.publicLink, generatedAt);
    token(scope.id); token(scope.revision);
    if (!companies.has(scope.companyId) || scopes.has(scope.id) || !Array.isArray(scope.coverage) || scope.coverage.length > 128) throw wireError('invalid_output');
    const tracked = iso(scope.trackedSince), verified = scope.lastVerifiedAt===null?null:iso(scope.lastVerifiedAt);
    // Scope metadata is captured at generation, after the observation cutoff.
    // A later reset is valid evidence, but cannot establish comparable history.
    if (tracked > generatedAt || verified!==null&&(verified > generatedAt || tracked > verified)) throw wireError('invalid_output');
    let reason = verified===null?'never_verified_scope':tracked > start ? 'new_scope' : verified < end ? 'stale_scope' : null;
    let cursor = start;
    for (const interval of scope.coverage) {
      exact(interval,['start','end','state']); const a=iso(interval.start), b=iso(interval.end);
      if (a >= b || a < start || b > end || !['complete','interrupted','unknown'].includes(interval.state)) throw wireError('invalid_output');
      if (a !== cursor) reason ??= 'insufficient_history';
      if (interval.state !== 'complete') reason ??= 'interrupted_scope';
      cursor = b;
    }
    if (cursor !== end) reason ??= 'insufficient_history';
    // Whether the current week alone was observed in full.
    const weekObserved = verified!==null && tracked <= end-WEEK && verified >= end && cursor === end
      && scope.coverage.every(interval=>interval.state==='complete' || iso(interval.end)<=end-WEEK);
    scopes.set(scope.id, {...scope, eligible:reason===null, weekObserved});
    if (reason) suppressed.push({scopeId:scope.id,reason});
  }
  const identities = new Map(), observations = new Map();
  for (const posting of value.postings) {
    exact(posting,['id','scopeId','firstObserved']); token(posting.id);
    const scope=scopes.get(posting.scopeId), first=iso(posting.firstObserved);
    if (!scope || first < start || first >= end) throw wireError('invalid_output');
    const identity=identities.get(posting.id);
    if (identity && (identity.firstObserved!==posting.firstObserved || identity.companyId!==scope.companyId)) throw wireError('invalid_output');
    identities.set(posting.id,{firstObserved:posting.firstObserved,companyId:scope.companyId});
    observations.set(posting.id,{companyId:scope.companyId,first,eligible:scope.eligible||observations.get(posting.id)?.eligible===true});
  }
  const counts = new Map();
  for (const scope of scopes.values()) if (scope.eligible) {
    const count = counts.get(scope.companyId) ?? {daily:Array(7).fill(0),previous:0,scopeCount:0};
    count.scopeCount++; counts.set(scope.companyId,count);
  }
  const week = end-WEEK, observed = new Map();
  for (const posting of observations.values()) {
    if (posting.first >= week) observed.set(posting.companyId,(observed.get(posting.companyId)??0)+1);
    if (!posting.eligible) continue;
    const count = counts.get(posting.companyId);
    if (posting.first >= week) count.daily[Math.floor((posting.first-week)/DAY)]++; else count.previous++;
  }
  // The most listings any company can have had, over all its scopes: unknown
  // (infinite) where a scope missed part of the week.
  const most = new Map([...companies.keys()].map(id=>[id,observed.get(id)??0]));
  for (const scope of scopes.values()) if (!scope.weekObserved) most.set(scope.companyId,Infinity);
  return {period,snapshot:value,snapshotSha256:digest(value),factsVersion:WIRE_FACT_VERSION,
    facts:wireFacts([...counts].map(([id,count])=>({company:companies.get(id),...count})),periodEnd,most),suppressed};
}

// What can make a company interesting in a week. The descriptions are the
// editorial model's definition of each metric.
export const WIRE_METRICS = Object.freeze({
  increase: 'More newly observed listings than the week before.',
  decrease: 'Fewer newly observed listings than the week before.',
  steady: 'About as many newly observed listings as the week before: the change rounds to 0%.',
  new_activity: 'Newly observed listings after a week with none.',
  most_listings: 'More newly observed listings than any other company this week.',
  one_day: 'Most of the week\'s newly observed listings appeared on a single day.',
  every_day: 'Newly observed listings appeared on every day of the week.'
});
// 1, 0 or -1, as the strip shows it: 0 when the change rounds to 0%.
const directionOf = ({previous,change}) => previous > 0 && Math.round(Math.abs(change)/previous*100) === 0 ? 0 : Math.sign(change);
function metricsOf(fact, leads) {
  const {daily,current,previous} = fact, metrics = [previous === 0 ? 'new_activity' : {1:'increase',0:'steady','-1':'decrease'}[directionOf(fact)]];
  if (current > 0 && leads) metrics.push('most_listings');
  if (current >= 4 && Math.max(...daily)*2 > current) metrics.push('one_day');
  if (daily.every(count => count > 0)) metrics.push('every_day');
  return metrics;
}
// companies: [{company, daily, previous, scopeCount}], where daily counts the
// week's observations per UTC day. The week's total is their sum, so the two agree.
// most: the highest possible count per company of the snapshot.
function wireFacts(companies, periodEnd, most) {
  const facts = companies.map(({company,daily,previous,scopeCount})=>{
    const current = daily.reduce((sum,count)=>sum+count,0), change = current-previous;
    return {id:digest({periodEnd,companyId:company.id,version:WIRE_FACT_VERSION}).slice(0,32),company,current,previous,scopeCount,daily,change,
      percentageChange:previous===0?null:Math.round(change/previous*1000)/10};
  }).sort((a,b)=>a.company.id.localeCompare(b.company.id));
  const leads = fact => [...most].every(([id,count])=>id===fact.company.id || count < fact.current);
  return facts.map(fact=>({...fact,metrics:fact.current+fact.previous===0?[]:metricsOf(fact,leads(fact))}));
}

// The candidates the editorial chooses from: the largest changes, then the
// busiest companies the changes alone would miss.
export function wireCandidates(facts) {
  const active = facts.filter(fact=>fact.metrics.length), id = (a,b)=>a.company.id.localeCompare(b.company.id);
  const changed = [...active].sort((a,b)=>Math.abs(b.change)-Math.abs(a.change)||b.current-a.current||id(a,b)).slice(0,48);
  const busiest = [...active].sort((a,b)=>b.current-a.current||id(a,b)).slice(0,16);
  return [...new Set([...changed,...busiest])];
}

// Accepts a selection of known candidates, each with a metric true for it. An
// item whose phrases break a rule is left out; the edition stands while at least
// three items remain, or all of a smaller selection. Throws on anything else; the
// model supplies no figure.
export function validateWireSelection(data, facts) {
  bounded(data,16_384); exact(data,['items']);
  if (!Array.isArray(data.items) || data.items.length < 1 || data.items.length > WIRE_PUBLIC_BOUNDS.items) throw wireError('invalid_output');
  const seen=new Set(), names=wireCandidates(facts).map(fact=>fact.company.name);
  const items=data.items.map(item=>{
    exact(item,['factId','metric','headlines']);
    const fact=facts.find(f=>f.id===item.factId);
    if (!fact || seen.has(fact.id) || !fact.metrics.includes(item.metric)) throw wireError('invalid_output');
    seen.add(fact.id);
    return {item,claim:{direction:directionOf(fact),metrics:fact.metrics}};
  }).filter(({item,claim})=>isWireHeadlines(item.headlines) && WIRE_LOCALES.every(locale=>
    claimsHold(item.headlines[locale],locale,claim) && !names.some(name=>namesCompany(item.headlines[locale],name))));
  if (items.length < Math.min(3,data.items.length)) throw wireError('invalid_output');
  // Typographic apostrophes, as in the rest of the interface.
  return {items:items.map(({item})=>({factId:item.factId,metric:item.metric,headlines:Object.fromEntries(WIRE_LOCALES.map(locale=>[locale,item.headlines[locale].replaceAll('\'','’')]))}))};
}

// The public items: phrases from the selection, every figure from the facts.
export function renderWireItems({items}, facts) {
  return items.map(({factId,headlines})=>{
    const {company,current,previous,change,percentageChange,daily}=facts.find(f=>f.id===factId);
    return {company:{...company},headlines:{...headlines},activity:{current,previous,change,percentageChange,daily:[...daily]},scope:'Comparable career pages'};
  });
}
