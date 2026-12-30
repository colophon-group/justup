// Company service contracts with isolated SQLite and a fake queue/provider.
// The queue's own lease implementation is covered by its integration suite.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCompanyService, REQUEST_REASONS, validateCompanyUrl } from './companies.mjs';
import { foldName } from './catalogue.mjs';
import { noDeletionJournal } from './deletion-journal.mjs';
import { createTasks } from './tasks.mjs';
import { applySchema } from './schema.mjs';
import { validateCompanyIdentities } from './company-identities.mjs';
import { resolveCompanyIdentity } from './company-resolution.mjs';
import { ensureOwner } from './fixtures/owners.mjs';
// A harness that answers every stage with answer(stage, task).
const harness=(answer)=>({run:async(task)=>({...await answer(task.stage,task),webSearches:0,toolCalls:0,costNanodollars:0,model:'test-model',durationMs:1})});

const AT = Date.parse('2026-10-31T16:00:00Z');
const COMPANY = { id: 'source-company', name: 'Known Company', websiteUrl: null,
  evidence: [{ source: 'jobseek_public', url: 'https://jseek.co/' }] };
function fixture(t, { companies = [], model = null, recordDeletion = () => {}, maxPerOwner = 32 } = {}) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  applySchema(db);
  let clock = AT, serial = 0;
  const records = new Map();
  const tasks = {
    enqueue({ ownerId, kind, requestKey, payload }) {
      const task = { id: `task-${++serial}`, ownerId, kind, requestKey, payload, output: null, status: 'pending',
        createdAt: new Date(clock).toISOString(), updatedAt: new Date(clock).toISOString(), leaseToken: null, leaseUntil: null };
      records.set(task.id, task); return { ...task };
    },
    get(ownerId, id) { const task = records.get(id); return task?.ownerId === ownerId ? { ...task } : null; },
    publicView(task, result = null) { return { id: task.id, kind: task.kind, status: task.status,
      createdAt: task.createdAt, updatedAt: task.updatedAt, result, error: null }; },
    cancel(ownerId, id) { const task = records.get(id); if (task?.ownerId === ownerId) task.status = 'cancelled'; },
    delete(ownerId, id) { if (records.get(id)?.ownerId === ownerId) records.delete(id); },
    complete(id, leaseToken, outcome) {
      const task = records.get(id);
      if (task?.status !== 'running' || task.leaseToken !== leaseToken || task.leaseUntil <= clock) return false;
      Object.assign(task, outcome, { leaseToken: null, leaseUntil: null }); return true;
    },
  };
  const feed = { companiesNamed: (name) => companies.filter((company) => foldName(company.name) === foldName(name)) };
  const service = createCompanyService({ db, feed, tasks, model, recordDeletion, now: () => clock,
    config: { maxCompanyRequestsPerOwner: maxPerOwner } });
  const ctx = (method, path = '/company-requests', body, ownerId = 'owner-a', extra = {}) => {
    if (typeof ownerId === 'string' && ownerId) ensureOwner(db, ownerId);
    return { method, path, body, viewer: ownerId ? { account: { id: ownerId } } : null, accountId: ownerId, ...extra };
  };
  const create = (body, ownerId) => service.route(ctx('POST', '/company-requests', body, ownerId));
  const claim = (id) => {
    const task = records.get(id); Object.assign(task, { status: 'running', leaseToken: `lease-${id}`, leaseUntil: clock + 60_000 });
    return { ...task };
  };
  const finish = (id, outcome) => Object.assign(records.get(id), outcome);
  return { db, tasks, records, service, ctx, create, claim, finish, advance: (ms) => { clock += ms; } };
}
const body = (requestKey = 'create-1', extra = {}) => ({ input: 'New Company', requestKey, ...extra });
const candidate = () => ({ data: { status: 'candidate', candidate: { name: 'New Company', domain: 'newcompany.com',
  websiteUrl: 'https://newcompany.com/', evidenceUrls: ['https://newcompany.com/about'] }, clarification: null }, evidenceVerified: true });
const rejectCode = (code, status) => (error) => error.code === code && (status == null || error.status === status);

test('a directory that is also an employer is official on its home page only; boards and suffixes never', async (t) => {
  // The catalogue's Bloomberg keeps its website; a domain of indeed.com is accepted; the import records LinkedIn.
  const f = fixture(t, { companies: [{ ...COMPANY, id: 'bloomberg', name: 'Bloomberg', websiteUrl: 'https://www.bloomberg.com/' }],
    model: { resolveCompany() { assert.fail('A catalogue company needs no research.'); } } });
  const known = await f.create(body('bloomberg', { input: 'Bloomberg' }));
  assert.deepEqual([known.body.request.candidate.domain, known.body.request.candidate.websiteUrl], ['www.bloomberg.com', 'https://www.bloomberg.com/']);
  assert.equal((await f.create(body('indeed', { input: 'Indeed', domain: 'indeed.com' }))).status, 202);
  assert.deepEqual(validateCompanyIdentities([{ companyId: 'linkedin', officialDomain: 'linkedin.com' }]).map((row) => row.officialDomain), ['linkedin.com']);
  assert.equal(validateCompanyUrl('https://linkedin.com/', { official: true }), 'https://linkedin.com/');
  for (const url of ['https://en.wikipedia.org/wiki/Acme', 'https://www.linkedin.com/company/acme', 'https://linkedin.com/?q=acme', 'https://boards.greenhouse.io/', 'https://co.uk/'])
    assert.throws(() => validateCompanyUrl(url, { official: true }), { code: 'invalid_input' }, url);
  // A page below a directory's home only as the target of that lookup's start.
  assert.equal(validateCompanyUrl('https://www.linkedin.com/home', { official: true, startedOn: 'https://linkedin.com/' }), 'https://www.linkedin.com/home');
  assert.throws(() => validateCompanyUrl('https://www.linkedin.com/home', { official: true, startedOn: 'https://acme.com/' }), { code: 'invalid_input' });
  await assert.rejects(f.create(body('board', { input: 'Board', domain: 'greenhouse.io' })), { code: 'invalid_input' });
});
test('known imported identity resolves without provider calls and retains an unknown official site', async (t) => {
  const f = fixture(t, { companies: [COMPANY], model: { resolveCompany() { assert.fail('Known identities must not invoke a model.'); } } });
  const response = await f.create(body('known', { input: '  Known Company  ', scope: 'Switzerland' }));
  assert.equal(response.status, 201);
  assert.equal(response.body.request.status, 'candidate');
  assert.deepEqual(response.body.request.candidate.coverage, { state: 'imported_snapshot' });
  assert.equal(response.body.request.candidate.domain, null);
  assert.equal(response.body.request.candidate.websiteUrl, null);
  assert.equal(response.body.request.taskId, null);
  assert.equal(response.body.request.scope, 'Switzerland');
  assert.equal(f.records.size, 0);
});

test('submission retries and duplicate inputs keep one request while changed request-key bodies conflict', async (t) => {
  const f = fixture(t);
  const first = await f.create(body());
  const retry = await f.create(body());
  const duplicate = await f.create(body('create-2', { input: 'new company' }));
  assert.equal(first.status, 202);
  assert.equal(retry.body.request.id, first.body.request.id);
  assert.equal(duplicate.body.request.id, first.body.request.id);
  assert.equal(f.records.size, 1);
  assert.equal(first.body.task.status, 'pending');
  assert.equal(first.body.task.result, null);
  await assert.rejects(f.create(body('create-1', { scope: 'Europe' })), rejectCode('idempotency_conflict', 409));
  const anotherOwner = await f.create(body(), 'owner-b');
  assert.notEqual(anotherOwner.body.request.id, first.body.request.id);
});

test('company request routes enforce ownership and reject user-supplied identity metadata', async (t) => {
  const f = fixture(t, { companies: [COMPANY] });
  await assert.rejects(f.service.route(f.ctx('GET', '/company-requests', undefined, null)), rejectCode('unauthenticated', 401));
  await assert.rejects(f.create(body('bad', { candidate: { name: 'fake' } })), rejectCode('invalid_input', 400));
  const created = await f.create(body('known', { input: 'Known Company' }));
  const id = created.body.request.id;
  assert.deepEqual((await f.service.route(f.ctx('GET', '/company-requests', undefined, 'owner-b'))).body, { items: [] });
  await assert.rejects(f.service.route(f.ctx('DELETE', `/company-requests/${id}`, {}, 'owner-b')), rejectCode('not_found', 404));
  assert.equal((await f.service.route(f.ctx('GET'))).body.items.length, 1);
});

test('new candidate requires trusted evidence and returns only a safe request projection', async (t) => {
  let sent;
  const f = fixture(t, { model: { async resolveCompany(input) { sent = input; return candidate(); } } });
  const created = await f.create(body('new', { domain: 'newcompany.com', careerUrl: 'https://jobs.greenhouse.io/newcompany', scope: 'Zurich' }));
  const task = f.claim(created.body.task.id), outcome = await f.service.runTask(task);
  assert.equal(outcome.status, 'succeeded');
  assert.equal(outcome.committed, true);
  f.finish(task.id, outcome);
  const result = f.service.taskResult(f.tasks.get('owner-a', task.id), { accountId: 'owner-a' });
  assert.equal(result.request.status, 'candidate');
  assert.equal(result.request.previewRevision, 1);
  assert.equal(result.request.candidate.domain, 'newcompany.com');
  assert.deepEqual(result.request.candidate.coverage, { state: 'requested' });
  assert.deepEqual(Object.keys(sent).sort(), ['careerUrl', 'domain', 'input', 'scope']);
  assert.equal(JSON.stringify(sent).includes('owner-a'), false);
  assert.equal(f.service.taskResult(f.tasks.get('owner-a', task.id), { accountId: 'owner-b' }), null);
  assert.deepEqual(Object.keys(outcome.output).sort(), ['previewRevision', 'requestId']);
});
test('browser input/scope-only website submissions reach one grounded decision without a domain proposal',async t=>{
  for(const raw of ['https://newcompany.com/about','newcompany.com']){
    let inferences=0;
    const f=fixture(t,{model:{resolveCompany(input){
      assert.deepEqual(input,{input:raw,scope:'European roles',domain:null,careerUrl:null});
      return resolveCompanyIdentity(input,{
        fetchPage:async url=>{const text='<title>Cloud Collective</title><h1>Cloud Collective</h1>Official company website.';return {url,finalUrl:url,status:200,contentType:'text/html',text,bytes:Buffer.byteLength(text),sha256:createHash('sha256').update(text).digest('hex')};},
        harness:harness(stage=>{inferences++;assert.equal(stage,'grounded_decision');const result=candidate();result.data.candidate.name='Cloud Collective';result.data.candidate.evidenceUrls=['https://newcompany.com/'];return {data:result.data,usage:{inputTokens:100,outputTokens:50,cacheReadTokens:0,cacheWriteTokens:0}};})
      }).then(({data,evidenceVerified,evidenceProvenance})=>({data,evidenceVerified,evidenceProvenance}));
    }}});
    const created=await f.create({input:raw,scope:'European roles',requestKey:'ui-shaped'}),task=f.claim(created.body.task.id),outcome=await f.service.runTask(task);
    assert.equal(outcome.status,'succeeded');assert.equal(inferences,1);
    const result=f.service.taskResult(f.tasks.get('owner-a',task.id),{accountId:'owner-a'});
    assert.equal(result.request.candidate.name,'Cloud Collective');assert.equal(result.request.input,raw);assert.equal(result.request.scope,'European roles');
  }
});

test('a directory whose home page leads below it is accepted and stored with that provenance',async t=>{
  const text='<title>LinkedIn</title><h1>LinkedIn</h1>LinkedIn official website.',hash=createHash('sha256').update(text).digest('hex');
  const f=fixture(t,{model:{resolveCompany(input){
    return resolveCompanyIdentity(input,{
      fetchPage:async url=>({url,finalUrl:'https://www.linkedin.com/home',status:200,contentType:'text/html',text,bytes:Buffer.byteLength(text),sha256:hash}),
      harness:harness((stage,{input:payload})=>{
        // The model takes the last address offered.
        const site=payload.allowedUrls.at(-1),{data}=candidate();
        data.candidate={name:'LinkedIn',domain:'linkedin.com',websiteUrl:site,evidenceUrls:[site]};
        return {data,usage:{inputTokens:100,outputTokens:50,cacheReadTokens:0,cacheWriteTokens:0}};
      })
    }).then(({data,evidenceVerified,evidenceProvenance})=>({data,evidenceVerified,evidenceProvenance}));
  }}});
  const created=await f.create(body('directory',{input:'LinkedIn',domain:'linkedin.com'})),task=f.claim(created.body.task.id);
  assert.equal((await f.service.runTask(task)).status,'succeeded');
  const request=f.service.taskResult(f.tasks.get('owner-a',task.id),{accountId:'owner-a'}).request;
  assert.deepEqual([request.status,request.candidate.websiteUrl],['candidate','https://linkedin.com/']);
  assert.equal(JSON.parse(f.db.prepare('SELECT provenance_json FROM justup_company_evidence').get().provenance_json)[0].finalUrl,'https://www.linkedin.com/home');
});
test('company requests retain protected provenance across the exact www alias',async t=>{
  for(const [host,alias] of [['newcompany.com','www.newcompany.com'],['www.newcompany.com','newcompany.com']]){
    const original=`https://${host}/`,final=`https://${alias}/about`;
    const text='<title>New Company</title><h1>New Company</h1>Official company website.';
    const hash=createHash('sha256').update(text).digest('hex');
    const f=fixture(t,{model:{resolveCompany(input){
      return resolveCompanyIdentity(input,{
        fetchPage:async url=>{assert.equal(url,original);return {url,finalUrl:final,status:200,contentType:'text/html',text,bytes:Buffer.byteLength(text),sha256:hash};},
        harness:harness(()=>{
          const {data}=candidate();
          data.candidate={name:'New Company',domain:host,websiteUrl:final,evidenceUrls:[original,final]};
          return {data,usage:{inputTokens:100,outputTokens:50,cacheReadTokens:0,cacheWriteTokens:0}};
        })
      }).then(({data,evidenceVerified,evidenceProvenance})=>({data,evidenceVerified,evidenceProvenance}));
    }}});
    const created=await f.create(body('alias',{domain:host})),task=f.claim(created.body.task.id);
    const outcome=await f.service.runTask(task);
    assert.equal(outcome.status,'succeeded');
    const request=f.service.taskResult(f.tasks.get('owner-a',task.id),{accountId:'owner-a'}).request;
    assert.equal(request.candidate.domain,host);
    assert.equal(request.candidate.websiteUrl,final);
    const saved=f.db.prepare('SELECT provenance_json FROM justup_company_evidence').get();
    assert.deepEqual(JSON.parse(saved.provenance_json),[original,final].map(url=>({
      url,finalUrl:final,status:200,bytes:Buffer.byteLength(text),sha256:hash
    })));
    assert.equal(Object.hasOwn(request,'provenance'),false);
  }
});

test('ambiguous research returns a warning and clarification without a guessed candidate', async (t) => {
  const f = fixture(t, { model: { async resolveCompany() { return { data: { status: 'clarification', candidate: null,
    clarification: 'Which Acme company and country do you mean?' }, evidenceVerified: false }; } } });
  const created = await f.create(body()), task = f.claim(created.body.task.id);
  const outcome = await f.service.runTask(task); f.finish(task.id, outcome);
  const projected = f.service.taskResult(f.tasks.get('owner-a', task.id), { accountId: 'owner-a' });
  assert.equal(outcome.status, 'warning');
  assert.equal(projected.request.status, 'clarification');
  assert.equal(projected.request.candidate, null);
  assert.match(projected.request.clarification, /Which Acme/u);
  assert.equal(projected.request.reason, undefined);
});

test('a request keeps the whole text and names the website its lookup starts from', async (t) => {
  const f = fixture(t);
  for (const [index, [input, inputWebsite]] of [['acme.com,', 'https://acme.com'], ['Acme — acmerobotics.com', 'https://acmerobotics.com'],
    ['Acme — banking — https://wrong.example.com/jobs', 'https://wrong.example.com/jobs'], ['Acme — Acme Robotics', undefined], ['acme.com — banking', undefined], ['Acme — U.K.', undefined]].entries()) {
    const { request } = (await f.create(body(`answer-${index}`, { input }))).body;
    assert.equal(request.input, input); assert.equal(request.inputWebsite, inputWebsite);
  }
});

test('an answer that completes the name finds a catalogue company without research; an industry named like one does not', async (t) => {
  const f = fixture(t, { companies: [COMPANY, { ...COMPANY, id: 'retail', name: 'Retail' }, { ...COMPANY, id: 'booking', name: 'Booking.com' }, { ...COMPANY, id: 'eon', name: 'E.ON' }] });
  const known = await f.create(body('full-name', { input: 'Known — known  company' }));
  assert.equal(known.status, 201); assert.equal(known.body.request.candidate.name, COMPANY.name); assert.equal(f.records.size, 0);
  for (const input of ['Booking — Booking.com', 'Eon — E.ON']) assert.equal((await f.create(body(input.slice(0, 3), { input }))).body.request.candidate.name, input.split(' — ')[1]);
  assert.equal(f.records.size, 0);
  const industry = await f.create(body('industry', { input: 'Known — Retail' }));
  assert.equal(industry.status, 202); assert.equal(industry.body.request.candidate, null);
});

test('a question of the server\'s own reaches the request as a code, and no other text or code does', async (t) => {
  for (const [extra, status, reason] of [[{ reason: 'official_website_needed' }, 'clarification', 'official_website_needed'], [{ reason: 'websites_conflict' }, 'clarification', 'websites_conflict'],
    [{ reason: 'Some text' }, 'unresolved', undefined], [{ reason: 'websites_conflict', clarification: 'Which one?' }, 'unresolved', undefined]]) {
    const f = fixture(t, { model: { async resolveCompany() { return { data: { status: 'clarification', candidate: null, clarification: null, ...extra }, evidenceVerified: false }; } } });
    const created = await f.create(body()); await f.service.runTask(f.claim(created.body.task.id));
    const [item] = (await f.service.route(f.ctx('GET'))).body.items;
    assert.equal(item.status, status); assert.equal(item.reason, reason);
    if (reason) assert.equal(item.clarification, null);
  }
});

test('acceptance requires the exact candidate, revision and idempotency key and records one effect', async (t) => {
  const f = fixture(t, { companies: [COMPANY] });
  const created = await f.create(body('known', { input: 'Known Company' })), request = created.body.request;
  const acceptBody = { candidateId: request.candidate.id, previewRevision: request.previewRevision };
  const accept = (payload, key = 'accept-1') => f.service.route(f.ctx('POST', `/company-requests/${request.id}/accept`, payload, 'owner-a', { idempotencyKey: key }));
  await assert.rejects(accept({ ...acceptBody, candidateId: 'another' }), rejectCode('preview_conflict', 409));
  await assert.rejects(accept({ ...acceptBody, previewRevision: 2 }), rejectCode('preview_conflict', 409));
  await assert.rejects(accept(acceptBody, null), rejectCode('invalid_input', 400));
  const accepted = await accept(acceptBody), retry = await accept(acceptBody);
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.request.status, 'accepted');
  assert.deepEqual(retry, accepted);
  assert.deepEqual(accepted.body.request.candidate.coverage, { state: 'imported_snapshot' });
  await assert.rejects(accept(acceptBody, 'accept-2'), rejectCode('idempotency_conflict', 409));
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM justup_company_requests WHERE status='accepted'").get().n, 1);
});

test('public URL validation rejects private and executable URLs and ATS official domains', async (t) => {
  for (const url of ['http://newcompany.com', 'https://localhost/a', 'https://127.0.0.1/', 'https://2130706433/', 'https://[::1]/',
    'https://internal.local/a', 'https://user:pass@newcompany.com', 'https://newcompany.com:8443/', 'file:///etc/passwd',
    'https://newcompany.com/#secret', 'javascript:alert(1)', `https://newcompany.com/${'é'.repeat(400)}`]) {
    assert.throws(() => validateCompanyUrl(url), rejectCode('invalid_input'));
  }
  assert.equal(validateCompanyUrl('https://jobs.greenhouse.io/newcompany'), 'https://jobs.greenhouse.io/newcompany');
  assert.throws(() => validateCompanyUrl('https://jobs.greenhouse.io/newcompany', { official: true }), rejectCode('invalid_input'));
  const f = fixture(t);
  await assert.rejects(f.create(body('ats', { domain: 'greenhouse.io' })), rejectCode('invalid_input'));
});

test('invalid or unverified candidate evidence fails safely and keeps original input', async (t) => {
  for (const mutate of [
    (value) => { value.evidenceVerified = false; },
    (value) => { value.data.candidate.domain = 'greenhouse.io'; value.data.candidate.websiteUrl = 'https://greenhouse.io/newcompany'; },
    (value) => { value.data.candidate.websiteUrl = 'https://anothercompany.com/'; },
    (value) => { value.data.candidate.evidenceUrls = ['https://127.0.0.1/']; },
    (value) => { value.data.candidate.evidenceUrls = ['https://unrelated.com/']; },
    (value) => { value.data.candidate.privateBoardConfig = {}; },
  ]) {
    const f = fixture(t, { model: { async resolveCompany() { const value = candidate(); mutate(value); return value; } } });
    const created = await f.create(body()), outcome = await f.service.runTask(f.claim(created.body.task.id));
    assert.equal(outcome.status, 'failed');
    assert.equal(outcome.errorCode, 'invalid_output');
    assert.equal(outcome.output, null);
    const saved = (await f.service.route(f.ctx('GET'))).body.items[0];
    assert.equal(saved.status, 'unresolved');
    assert.equal(saved.input, 'New Company');
    assert.equal(saved.candidate, null);
    assert.equal(saved.clarification, 'The company evidence could not be verified.');
  }
});

test('provider failure is distinct from ambiguity and leaks no provider text', async (t) => {
  const f = fixture(t, { model: { async resolveCompany() { throw new Error('secret provider raw trace'); } } });
  const created = await f.create(body()), outcome = await f.service.runTask(f.claim(created.body.task.id));
  assert.equal(outcome.status, 'failed');
  assert.equal(outcome.errorCode, 'provider_unavailable');
  assert.equal(outcome.output, null);
  const result = await f.service.route(f.ctx('GET'));
  assert.equal(result.body.items[0].status, 'unresolved'); assert.equal(result.body.items[0].reason, 'research_unavailable');
  assert.equal(JSON.stringify(result).includes('secret'), false);
});
test('research spends against the requesting account, and a spend limit says when research resumes', async (t) => {
  let options;
  const f = fixture(t, { model: { async resolveCompany(_input, given) { options = given; throw Object.assign(new Error('limit'), { code: 'budget_exhausted' }); } } });
  const created = await f.create(body()), outcome = await f.service.runTask(f.claim(created.body.task.id));
  const { live, ...subject } = options.subject;
  assert.equal(live(), false, 'the finished task may spend no more');
  assert.deepEqual(subject, { scope: 'account', id: 'owner-a', tier: 'open' }, 'access that cannot be read counts as none');
  assert.equal(outcome.status, 'failed'); assert.equal(outcome.errorCode, 'company_research_limit');
  const [item] = (await f.service.route(f.ctx('GET'))).body.items;
  assert.equal(item.status, 'unresolved'); assert.equal(item.reason, 'research_limit_day'); assert.equal(item.clarification, null);
  for (const [scope, reason] of [['month', 'research_limit_month'], ['workload', 'research_limit_day'], ['share', 'research_limit_free'], ['share_month', 'research_limit_free_month'], ['day', 'research_limit_day'], ['account', 'research_limit_own']]) {
    const g = fixture(t, { model: { async resolveCompany() { throw Object.assign(new Error('limit'), { code: 'budget_exhausted', scope }); } } });
    const again = await g.create(body(scope)); await g.service.runTask(g.claim(again.body.task.id));
    const stopped = (await g.service.route(g.ctx('GET'))).body.items[0];
    assert.equal(stopped.reason, reason, scope); assert.ok(Number.isFinite(Date.parse(stopped.reasonAt)));
  }
});
test('every reason in the list can be stored', async (t) => {
  const f = fixture(t); await f.create(body());
  const store = (reason) => f.db.prepare('UPDATE justup_company_requests SET reason=?').run(reason).changes;
  for (const reason of REQUEST_REASONS) assert.equal(store(reason), 1, reason);
});
test('new request key retries unresolved research and deletion purges every attempt',async t=>{
  let down=true;const f=fixture(t,{model:{resolveCompany:async()=>{if(down)throw Error('offline');return candidate();}}});
  const first=await f.create(body('first'));await f.service.runTask(f.claim(first.body.task.id));down=false;
  const retry=await f.create(body('retry'));assert.equal(retry.status,202);assert.equal(retry.body.request.id,first.body.request.id);assert.notEqual(retry.body.task.id,first.body.task.id);
  await f.service.runTask(f.claim(retry.body.task.id));assert.equal((await f.service.route(f.ctx('GET'))).body.items[0].previewRevision,2);
  await f.service.route(f.ctx('DELETE',`/company-requests/${retry.body.request.id}`));assert.equal(f.records.size,0);assert.equal(f.db.prepare('SELECT count(*) n FROM justup_company_request_tasks').get().n,0);
});

test('request deletion purges private tasks and a late model response cannot recreate it', async (t) => {
  let resolve; const recorded = [];
  const f = fixture(t, { recordDeletion: (...entry) => recorded.push(entry), model: { resolveCompany() { return new Promise((done) => { resolve = done; }); } } });
  const created = await f.create(body()), task = f.claim(created.body.task.id);
  const pending = f.service.runTask(task);
  const deleted = await f.service.route(f.ctx('DELETE', `/company-requests/${created.body.request.id}`, {}));
  assert.deepEqual(deleted, { status: 200, body: { deleted: true } });
  assert.deepEqual(recorded, [['company_request', created.body.request.id]]);
  assert.equal(f.records.size, 0);
  resolve(candidate());
  assert.equal((await pending).errorCode, 'preview_conflict');
  assert.deepEqual((await f.service.route(f.ctx('GET'))).body, { items: [] });
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM justup_company_request_keys').get().n, 0);
});

test('expired or superseded leases cannot apply a candidate', async (t) => {
  for (const mode of ['expiry', 'new-lease', 'abort']) {
    let resolve;
    const f = fixture(t, { model: { resolveCompany() { return new Promise((done) => { resolve = done; }); } } });
    const created = await f.create(body()), task = f.claim(created.body.task.id), controller = new AbortController();
    const pending = f.service.runTask(task, { signal: controller.signal });
    if (mode === 'expiry') f.advance(60_000);
    if (mode === 'new-lease') f.records.get(task.id).leaseToken = 'new-lease';
    if (mode === 'abort') controller.abort();
    resolve(candidate());
    assert.equal((await pending).errorCode, 'preview_conflict');
    const saved = (await f.service.route(f.ctx('GET'))).body.items[0];
    assert.equal(saved.status, 'pending');
    assert.equal(saved.candidate, null);
  }
});

test('terminal task completion and preview acceptance share one database transaction', async (t) => {
  const f = fixture(t, { model: { async resolveCompany() { return candidate(); } } });
  const created = await f.create(body()), task = f.claim(created.body.task.id);
  f.tasks.complete = () => false;
  const outcome = await f.service.runTask(task);
  assert.equal(outcome.errorCode, 'preview_conflict');
  const saved = (await f.service.route(f.ctx('GET'))).body.items[0];
  assert.equal(saved.previewRevision, 0);
  assert.equal(saved.status, 'pending');
  assert.equal(saved.candidate, null);
});

test('provided identity evidence cannot be silently ignored by a known-name match', async (t) => {
  const f = fixture(t, { companies: [COMPANY] });
  const response = await f.create(body('contradiction', { input: 'Known Company', careerUrl: 'https://anothercompany.com/jobs' }));
  assert.equal(response.status, 202);
  assert.equal(response.body.request.candidate, null);
});

test('account deletion composes synchronously and a failed journal write preserves a request', async (t) => {
  const f = fixture(t, { recordDeletion() { throw new Error('journal unavailable'); } });
  const created = await f.create(body());
  await assert.rejects(f.service.route(f.ctx('DELETE', `/company-requests/${created.body.request.id}`, {})), /journal unavailable/u);
  assert.equal((await f.service.route(f.ctx('GET'))).body.items.length, 1);
  assert.equal(f.records.size, 1);
  f.db.exec('BEGIN IMMEDIATE');
  assert.equal(f.service.deleteAccountData('owner-a'), undefined);
  f.db.exec('COMMIT');
  assert.equal(f.records.size, 0);
  assert.deepEqual((await f.service.route(f.ctx('GET'))).body.items, []);
});

test('missing deletion journal leaves private state intact and advertises temporary unavailability', async (t) => {
  const f = fixture(t, { recordDeletion: noDeletionJournal });
  const created = await f.create(body());
  await assert.rejects(f.service.route(f.ctx('DELETE', `/company-requests/${created.body.request.id}`, {})), rejectCode('deletion_unavailable', 503));
  assert.equal((await f.service.route(f.ctx('GET'))).body.items.length, 1);
  assert.equal(f.records.size, 1);
});

test('bounded requests and malformed task projections fail without publishing private payloads', async (t) => {
  const f = fixture(t, { maxPerOwner: 1 });
  const created = await f.create(body());
  await assert.rejects(f.create(body('new', { input: 'Another Company' })), (error) => rejectCode('task_limit', 429)(error) && error.retryAfter === null);
  const task = f.claim(created.body.task.id);
  assert.equal(f.service.taskResult({ ...task, status: 'succeeded', output: null }, { accountId: 'owner-a' }), null);
  assert.equal(f.service.taskResult({ ...task, kind: 'search_intent' }, { accountId: 'owner-a' }), undefined);
  assert.equal((await f.service.runTask({ ...task, payload: {} })).errorCode, 'invalid_output');
});

test('a research task that fails outside its handler leaves the request unresolved, and the same input can be asked again', async (t) => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close()); applySchema(db); ensureOwner(db, 'owner-a');
  let clock = AT;
  const tasks = createTasks({ db, now: () => clock, maxAttempts: 1 });
  const service = createCompanyService({ db, feed: { companiesNamed: () => [] }, tasks, model: { resolveCompany: async () => candidate() }, now: () => clock });
  const ctx = (method, path = '/company-requests', payload) => ({ method, path, body: payload, viewer: { account: { id: 'owner-a' } }, accountId: 'owner-a' });
  const first = await service.route(ctx('POST', '/company-requests', body('first')));
  // The runner fails the task itself (a deadline), then a later lease expires during recovery.
  let lease = tasks.claim({ workerId: 'runner', place: 'background' });
  tasks.complete(lease.id, lease.leaseToken, { status: 'failed', errorCode: 'task_timeout' });
  let [item] = (await service.route(ctx('GET'))).body.items;
  assert.equal(item.status, 'unresolved'); assert.equal(item.reason, 'research_unavailable');
  const retry = await service.route(ctx('POST', '/company-requests', body('retry')));
  assert.equal(retry.status, 202); assert.equal(retry.body.request.id, first.body.request.id); assert.equal(retry.body.request.status, 'pending');
  assert.equal(retry.body.request.reason, undefined);
  lease = tasks.claim({ workerId: 'runner', leaseMs: 1000, place: 'background' }); clock += 1001; tasks.recover();
  [item] = (await service.route(ctx('GET'))).body.items;
  assert.equal(tasks.get('owner-a', lease.id).status, 'failed'); assert.equal(item.status, 'unresolved'); assert.equal(item.reason, 'research_interrupted');
});

test('a lookup that waited while a release changed is told as interrupted, one without permission as unavailable', async (t) => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close()); applySchema(db); ensureOwner(db, 'owner-a');
  let key = 'release-1', calls = 0; const tasks = createTasks({ db, now: () => AT });
  const service = createCompanyService({ db, feed: { companiesNamed: () => [] }, tasks, model: { resolveCompany: async () => { calls++; return candidate(); } }, now: () => AT,
    ownerAuthority: () => key && { processingPolicy: { key } } });
  const ctx = (method, payload) => ({ method, path: '/company-requests', body: payload, viewer: { account: { id: 'owner-a' } }, accountId: 'owner-a' });
  const lookup = async (requestKey, next) => {
    assert.equal((await service.route(ctx('POST', body(requestKey)))).status, 202); key = next;
    const lease = tasks.claim({ workerId: 'runner', place: 'background' }), result = await service.runTask(lease); tasks.complete(lease.id, lease.leaseToken, result);
    return [result.errorCode, (await service.route(ctx('GET'))).body.items[0].reason];
  };
  assert.deepEqual(await lookup('waited', 'release-2'), ['task_interrupted', 'research_interrupted']);
  assert.deepEqual(await lookup('again', null), ['processing_unavailable', 'research_unavailable']);
  assert.equal(calls, 0);
});
test('asking, starting research and deleting the request is admitted only as often as the limit for a day', async (t) => {
  const f = fixture(t, { model: { resolveCompany: async () => candidate() } });
  const old = await f.create(body('old', { input: 'Old Company' }));
  f.advance(86_400_001);
  await f.service.route(f.ctx('DELETE', `/company-requests/${old.body.request.id}`));
  assert.equal(f.db.prepare('SELECT count(*) n FROM justup_company_request_deletions').get().n, 0, 'clearing up an old request makes room at once');
  let admitted = 0, refused = null;
  for (let i = 0; i < 200 && !refused; i++) {
    try {
      const created = await f.create(body(`loop-${i}`, { input: `Loop Company ${i}` }));
      admitted++; f.claim(created.body.task.id);
      await f.service.route(f.ctx('DELETE', `/company-requests/${created.body.request.id}`));
    } catch (error) { refused = error; }
  }
  assert.equal(admitted, 32); assert.equal(refused.code, 'task_limit'); assert.equal(refused.status, 429);
  assert.ok(refused.retryAfter > 0 && refused.retryAfter <= 86_400);
  assert.equal(f.db.prepare('SELECT count(*) n FROM justup_company_requests').get().n, 0, 'the deletions stay deletions');
  assert.deepEqual(Object.keys(f.db.prepare('SELECT * FROM justup_company_request_deletions').get()), ['owner_id', 'created_at']);
  f.advance(86_400_001);
  assert.equal((await f.create(body('next-day', { input: 'Next Day Company' }))).status, 202);
  await f.service.deleteAccountData('owner-a');
  assert.equal(f.db.prepare('SELECT count(*) n FROM justup_company_request_deletions').get().n, 0);
});
test('research from one named website starts a few times an hour per reader and per network, counting only what is queued', async (t) => {
  const f = fixture(t, { model: { resolveCompany: async () => candidate() } });
  let n = 0;
  const ask = (owner, network, input = 'https://www.slow-site.example/') => f.service.route(f.ctx('POST', '/company-requests', body(`host-${n++}`, { input }), owner, network ? { networkKey: network } : {}));
  const refusedFor = (promise) => assert.rejects(promise, (error) => error.code === 'rate_limit' && error.retryAfter > 0 && error.retryAfter <= 3600);
  const counted = () => f.db.prepare('SELECT count(*) n FROM justup_company_host_asks').get().n;
  for (let i = 0; i < 4; i++) assert.equal((await ask('reader', 'net-home', `Slow Site ${i} — slow-site.example`)).status, 202);
  await refusedFor(ask('reader', 'net-other', 'slow-site.example'));
  for (let i = 0; i < 16; i++) assert.equal((await ask(`neighbour-${i}`, 'net-home')).status, 202);
  await refusedFor(ask('neighbour-16', 'net-home'));
  assert.equal((await ask('neighbour-17', 'net-far')).status, 202, 'another network');
  const before = counted();
  for (const input of ['Other Company', 'https://boards.greenhouse.io/slow', 'http://slow-site.example/', 'https://slow-site.example:8443/', 'slow-site.example.'])
    await ask('neighbour-18', 'net-home', input).catch(() => null);
  assert.equal(counted(), before, 'a name, a job board, plain HTTP, a port or a final dot fetches nothing and counts nothing');
  f.advance(3_600_001); f.service.cleanup();
  assert.equal(counted(), 0, 'cleanup removes the hour');
  assert.equal((await ask('neighbour-16', 'net-home')).status, 202, 'an hour later');
});
test('a runner in another process never sees a research task before its request', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'company-queue-')); t.after(() => rmSync(folder, { recursive: true, force: true }));
  const path = join(folder, 'state.sqlite'), db = new DatabaseSync(path), runnerDb = new DatabaseSync(path, { timeout: 0 });
  t.after(() => { runnerDb.close(); db.close(); });
  db.exec('PRAGMA journal_mode = WAL');
  applySchema(db); ensureOwner(db, 'owner-a');
  let down = true;
  const tasks = createTasks({ db }), runnerTasks = createTasks({ db: runnerDb });
  const service = createCompanyService({ db, feed: { companiesNamed: () => [] }, tasks,
    model: { resolveCompany: async () => { if (down) throw Error('offline'); return candidate(); } } });
  const enqueue = tasks.enqueue; let tries = 0;
  tasks.enqueue = (input) => {
    const task = enqueue(input); tries++;
    assert.throws(() => runnerTasks.claim({ workerId: 'runner', place: 'background' }), /locked|busy/i, 'the runner waits for the request');
    return task;
  };
  const ctx = (payload) => ({ method: 'POST', path: '/company-requests', body: payload, viewer: { account: { id: 'owner-a' } }, accountId: 'owner-a' });
  const first = await service.route(ctx(body('first')));
  let lease = runnerTasks.claim({ workerId: 'runner', place: 'background' });
  assert.equal(lease.id, first.body.task.id);
  await service.runTask(lease);
  assert.equal(db.prepare('SELECT status FROM justup_company_requests').get().status, 'unresolved');
  down = false;
  const retry = await service.route(ctx(body('retry')));
  lease = runnerTasks.claim({ workerId: 'runner', place: 'background' });
  assert.equal(lease.id, retry.body.task.id); assert.equal(tries, 2);
  await service.runTask(lease);
  assert.equal(db.prepare('SELECT status FROM justup_company_requests').get().status, 'candidate');
});
test('the host limit counts every host research reads first, in the order the resolver takes them', async (t) => {
  const f = fixture(t, { model: { resolveCompany: async () => candidate() } });
  let n = 0;
  const ask = (owner, fields) => f.service.route(f.ctx('POST', '/company-requests', body(`pages-${n++}`, fields), owner, { networkKey: `net-${owner}` }));
  const limited = async (owner, fields) => {
    for (let i = 0; i < 4; i++) assert.equal((await ask(owner, fields(i))).status, 202);
    await assert.rejects(ask(owner, fields(4)), { code: 'rate_limit' });
  };
  // A domain with a job-board career page: the board is never fetched, the domain is.
  await limited('domain-and-board', (i) => ({ input: `Victim ${i}`, domain: 'victim.example', careerUrl: `https://boards.greenhouse.io/victim-${i}` }));
  // The website in the text with a job-board career page.
  await limited('site-and-board', (i) => ({ input: `https://victim.example/?from=${i}`, careerUrl: `https://boards.greenhouse.io/victim-${i}` }));
  // A new subdomain as career page each time: the domain's home page is read every time.
  await limited('subdomains', (i) => ({ input: `Victim ${i}`, domain: 'victim.example', careerUrl: `https://jobs-${i}.victim.example/` }));
  const hosts = f.db.prepare("SELECT host FROM justup_company_host_asks WHERE owner_id='subdomains' ORDER BY host").all().map((row) => row.host);
  assert.equal(hosts.filter((host) => host === 'victim.example').length, 4);
  assert.equal(hosts.length, 8, 'each subdomain counts too');
});
test('cleanup removes deleted-request counts after a day', async (t) => {
  const f = fixture(t, { model: { resolveCompany: async () => candidate() } });
  const created = await f.create(body('gone', { input: 'Gone Company' }));
  await f.service.route(f.ctx('DELETE', `/company-requests/${created.body.request.id}`));
  f.service.cleanup(); assert.equal(f.db.prepare('SELECT count(*) n FROM justup_company_request_deletions').get().n, 1);
  f.advance(86_400_001); f.service.cleanup();
  assert.equal(f.db.prepare('SELECT count(*) n FROM justup_company_request_deletions').get().n, 0);
});

test('company research shares one daily quarter-cap across mailbox spellings and account deletion until 00:00 UTC', async (t) => {
  const { createSpendLedger } = await import('./spend-ledger.mjs');
  const { GEMINI_PROVIDER, readModelLimits } = await import('./gemini.mjs');
  const db = new DatabaseSync(':memory:'); t.after(() => db.close()); applySchema(db);
  let clock = Date.parse('2026-10-31T23:50:00Z');
  const now = () => clock, mailboxKey = 'company-mailbox-key-'.repeat(3);
  const ledger = createSpendLedger({ db, limits: { [GEMINI_PROVIDER]: readModelLimits({}) }, now, openedAt: () => 0, mailboxKey });
  const tasks = createTasks({ db, now });
  const accounts = new Map([
    ['acc-1', { account: { id: 'acc-1', email: 'alice+1@gmail.com' }, access: { kind: 'expired', fullAccess: false } }],
    ['acc-2', { account: { id: 'acc-2', email: 'a.l.i.c.e@gmail.com' }, access: { kind: 'expired', fullAccess: false } }],
    ['acc-3', { account: { id: 'acc-3', email: 'carol@gmail.com' }, access: { kind: 'expired', fullAccess: false } }],
  ]);
  ensureOwner(db, 'acc-1', 'acc-2', 'acc-3', 'acc-reborn');
  const model = {
    available: () => true,
    async resolveCompany(_input, { subject }) {
      const r = ledger.reserve({ provider: GEMINI_PROVIDER, workload: 'company_resolution', subject, amountNanodollars: 60_000_000 });
      ledger.settle(r.id, 60_000_000);
      return candidate();
    },
  };
  const service = createCompanyService({ db, feed: { companiesNamed: () => [] }, tasks, model, now, ownerAuthority: (id) => accounts.get(id) ?? null });
  const runRequest = async (ownerId, name, key) => {
    const created = await service.route({ method: 'POST', path: '/company-requests', body: { input: name, requestKey: key }, viewer: accounts.get(ownerId), accountId: ownerId });
    assert.equal(created.status, 202);
    const lease = tasks.claim({ workerId: 'w', kinds: ['company_resolution'] });
    const outcome = await service.runTask(lease);
    if (!outcome.committed) tasks.complete(lease.id, lease.leaseToken, outcome);
    return { ...db.prepare('SELECT status, reason FROM justup_company_requests WHERE id=?').get(created.body.request.id) };
  };
  // Open share: 40 % of 0.60 USD = 0.24 USD; quarter is 0.06 USD. acc-1 uses its full quarter in one lookup.
  assert.deepEqual(await runRequest('acc-1', 'Alpha Corp', 'k1'), { status: 'candidate', reason: null });
  // Second spelling of the same mailbox hits research_limit_own.
  assert.deepEqual(await runRequest('acc-2', 'Beta Corp', 'k2'), { status: 'unresolved', reason: 'research_limit_own' });
  // Deleting acc-1 removes its account spend row, while a newly registered account on the same mailbox still hits research_limit_own.
  service.deleteAccountData('acc-1');
  db.prepare('DELETE FROM justup_owners WHERE id=?').run('acc-1');
  assert.equal(db.prepare("SELECT count(*) n FROM justup_model_spend WHERE scope='account' AND owner_id='acc-1'").get().n, 0);
  accounts.set('acc-reborn', { account: { id: 'acc-reborn', email: 'alice+again@googlemail.com' }, access: { kind: 'expired', fullAccess: false } });
  assert.deepEqual(await runRequest('acc-reborn', 'Gamma Corp', 'k3'), { status: 'unresolved', reason: 'research_limit_own' });
  // Another mailbox still succeeds.
  assert.deepEqual(await runRequest('acc-3', 'Delta Corp', 'k4'), { status: 'candidate', reason: null });
  // After 00:00 UTC, cleanup deletes the mailbox row and the mailbox can research again.
  clock = Date.parse('2026-11-01T00:00:00Z');
  ledger.cleanup();
  assert.equal(db.prepare("SELECT count(*) n FROM justup_model_spend WHERE scope='mailbox'").get().n, 0);
  assert.deepEqual(await runRequest('acc-reborn', 'Epsilon Corp', 'k5'), { status: 'candidate', reason: null });
});
