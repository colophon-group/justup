// The API as a host starts it: the unit's environment, the example value of every setting and no passed-in client. Its unit
// forbids it every other machine, so no route may try to reach one. Each public and signed-in route is called once; a route
// that needs stored data gets it from the local seed. The runner's work is done by the local stand-ins.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { attemptsDuring, describe } from '../../scripts/stay-local.mjs';
import { STRIPE_API_VERSION } from '../../server/account-provider-clients.mjs';
import { LOCAL_ACCOUNTS, seedLocalStore } from '../../server/local-seed.mjs';
import { openLocalRunner } from '../../server/local-runtime.mjs';
import { createConfiguredApplication } from '../../server/main.mjs';
import { describeNotices } from '../../server/policy-proof.mjs';
import { writeRunnerStatus } from '../../server/runner-adapter.mjs';
import { personCheckHeader } from '../../server/sign-in-test-helper.mjs';
import { apiConfig, exampleSettings, render, unitEnvironment } from './config.mjs';
import { RUNNER_BASE } from './settings.mjs';

const ORIGIN = 'https://site.example.test', VERSION = 'synthetic-1', RELEASE = { sourceSha: 'a'.repeat(40), buildId: 'b'.repeat(64) };
const [NEW_READER, FREE_WEEK, PLUS] = LOCAL_ACCOUNTS.map(({ email }) => email);

// The seed is a tool of this machine and asks Git for the commit, so it runs before the API is watched.
async function seeded(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'justup-api-stays-local-')));
  const open = []; t.after(async () => { for (const close of open.reverse()) await close(); await rm(root, { recursive: true, force: true }); });
  return { root, open, dbPath: (await seedLocalStore({ root })).paths.dbPath };
}

async function host({ root, open, dbPath }) {
  const notices = await describeNotices(path => `<title>${path}</title><meta name="justup-policy-version" content="${VERSION}"><meta name="justup-policy-plus" content="true"><meta name="justup-policy-reviewed" content="true">`);
  const values = exampleSettings(ORIGIN, notices);
  // Plus is off sale by default; put it on sale here so checkout is exercised too.
  values.set('JUSTUP_PLUS_ON_SALE', 'true');
  values.set('JUSTUP_PLUS_OPENED_AT', new Date(Date.now() + 3_600_000).toISOString().replace(/\.\d{3}Z$/u, 'Z'));
  const files = render(values), unit = await unitEnvironment('justup-preview-api.service');
  assert.equal(unit.JUSTUP_DB_PATH, RUNNER_BASE.dbPath);
  // Only the place of the database and its journal differs from a host, and with it the access of its group.
  const config = { ...apiConfig(values, files, unit, { ...RELEASE, proof: { sourceCommit: RELEASE.sourceSha, assetsSha256: 'c'.repeat(64), ...notices } }), dbPath, deletionJournalPath: undefined, sharedState: false };
  const app = await createConfiguredApplication({ config }); open.push(() => { app.server.closeAllConnections(); return app.close(); });
  await new Promise(done => app.server.listen(0, '127.0.0.1', done));

  const mail = [], { signInMail: { apiKey: _none, ...signInMail } } = JSON.parse(files.get('runner.json'));
  const queue = await openLocalRunner({ runner: { dbPath, sharedState: false, signInMail, ...identity(config), runnerStatusPath: join(root, 'stand-in-status.json') } }, { log: line => mail.push(line) });
  open.push(() => queue.deps.close());
  // The status of a runner that has every client.
  writeRunnerStatus({ path: join(dirname(dbPath), 'runner-status.json'), identity: 'runner', config, classifierVersion: 'synthetic', capabilities: { search: true, companyRequests: true, aiMatching: true, signInCodes: true, stripeBilling: true } });

  const called = new Set(), secrets = Object.fromEntries(values);
  let browsers = 0;
  // A browser with an address of its own. `route` is written as in the guides; `ids` fill its variable parts in order.
  function browser() {
    const jar = new Map(), address = `192.0.2.${++browsers}`; let csrf = '';
    return async function call(method, route, { ids = [], query = '', body, headers = {}, status = 200, stream = false, origin = ORIGIN } = {}) {
      called.add(`${method} ${route}`);
      const left = [...ids], path = route.replace(/:\w+/gu, () => encodeURIComponent(left.shift())), stop = new AbortController();
      const response = await fetch(`http://127.0.0.1:${app.server.address().port}/api/v1${path}${query}`, { method, signal: stop.signal,
        headers: { 'X-Justup-Ingress': secrets.JUSTUP_TRUSTED_INGRESS_SECRET, 'X-Justup-Client-IP': address, 'X-Justup-Locale': 'en', Cookie: [...jar].map(pair => pair.join('=')).join('; '),
          ...(method === 'GET' ? {} : { ...(origin ? { Origin: origin } : {}), 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }), ...headers }, ...(method === 'GET' ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body ?? {}) }) });
      for (const cookie of response.headers.getSetCookie()) { const [pair] = cookie.split(';'), at = pair.indexOf('='); jar.set(pair.slice(0, at), pair.slice(at + 1)); }
      if (stream && response.ok) { await response.body.getReader().read(); stop.abort(); return; }
      const answer = await response.json();
      assert.equal(response.status, status, `${method} ${route}: ${JSON.stringify(answer)}`);
      if (answer.csrfToken) csrf = answer.csrfToken;
      return answer;
    };
  }
  const work = async () => { while (await queue.runner.runOnce()); };
  const code = async email => { await queue.deps.signInMail.sendPending(); return /code is (\d{8})$/u.exec(mail.findLast(line => line.includes(` ${email} `)))[1]; };
  async function signIn(call, email, status = 200) {
    await call('GET', '/session');
    const token = randomUUID();
    await call('POST', '/auth/code', { headers: personCheckHeader(ORIGIN, token), body: { email, acceptance: { usageVersion: VERSION, locale: 'en', adultAndCapable: true }, personCheck: token }, status: 202 });
    return call('POST', '/auth/session', { body: { code: await code(email) }, status });
  }
  return { db: app.store.db, maintenance: app.maintenance, secrets, called, browser, work, code, signIn };
}
const identity = ({ sourceCommit, buildIdentity }) => ({ sourceCommit, buildIdentity });

// The routes that a visitor and an account both have, under their own prefix.
async function searchAndRead(call, work, prefix, job) {
  const at = path => `${prefix}${path}`;
  await call('GET', at('/search-options')); await call('GET', at('/workspace')); await call('GET', at('/searches'));
  const created = await call('POST', at('/searches'), { body: { query: 'Designer mentioning a pension', requestKey: 'first' }, status: 202 }), ids = [created.search.id]; await work();
  const task = await call('GET', at('/tasks/:id'), { ids: [created.task.id] }); assert.equal(task.status, 'succeeded');
  await call('GET', at('/searches/:id/results'), { ids, query: '?revision=1' }); await work();
  await call('GET', at('/searches/:id/results'), { ids, query: '?revision=1&limit=12' });
  await call('POST', at('/searches/:id/results/shown'), { ids, body: { revision: 1, ids: ['unknown'] } });
  await call('GET', at('/workspace/events'), { query: `?searchId=${ids[0]}&revision=1`, stream: true });
  await call('PATCH', at('/searches/:id'), { ids, body: { query: 'Engineer', expectedRevision: 1, requestKey: 'second' }, status: 202 }); await work();
  await call('PATCH', at('/searches/:id/options'), { ids, body: { expectedRevision: 2, followedOnly: false, postingLanguages: ['en'] } });
  // The stand-in interprets every text in full, so there is nothing to confirm.
  await call('POST', at('/searches/:id/confirm'), { ids, body: { proposalId: 'none', expectedRevision: 3 }, status: 409 });
  await call('POST', at('/viewed'), { body: { jobId: job.id } });
  const { revision } = await call('GET', at('/workspace'));
  await call('PATCH', at('/workspace'), { body: { expectedRevision: revision, activeSearchId: null, drafts: { new: `Draft of ${prefix || 'the account'}` } } });
  await call('DELETE', at('/searches/:id'), { ids });
}

// Every route that a guide names, without the prefix, the query and the names of the variable parts.
async function documentedRoutes() {
  const directory = new URL('../../docs/', import.meta.url), found = new Set();
  for (const name of await readdir(directory)) if (name.endsWith('.md')) for (const [, method, path] of (await readFile(new URL(name, directory), 'utf8')).matchAll(/`(GET|POST|PUT|PATCH|DELETE) (\/[^`?]+)[^`]*`/gu)) found.add(plain(`${method} ${path}`));
  // The search service of the job source has this one.
  found.delete('POST /multi_search');
  return found;
}
const plain = route => route.replace('/api/v1/', '/').replace(/:\w+|\{\w+\}|YYYY-MM-DD/gu, ':id');

test('no route of the API tries to reach another machine', async t => {
  const data = await seeded(t); let called;
  const found = await attemptsDuring(async () => {
    const { db, maintenance, secrets, browser, work, code, signIn, ...api } = await host(data); called = api.called;
    const visitor = browser();
    const health = await visitor('GET', '/health', { headers: { 'X-Justup-Check': 'outside' } }); assert.equal(health.ready, true);
    await visitor('GET', '/version');
    const { capabilities } = await visitor('GET', '/session');
    for (const name of ['search', 'aiMatching', 'companyRequests', 'visitorSearch', 'billing']) assert.equal(capabilities[name], true, `${name} is off, so its routes would show nothing`);
    const [company] = (await visitor('GET', '/companies')).items;
    await visitor('GET', '/companies/:id', { ids: [company.id] });
    const [job] = (await visitor('GET', '/companies/:id/positions', { ids: [company.id] })).items;
    await visitor('GET', '/companies/:id/report', { ids: [company.id] });
    await searchAndRead(visitor, work, '/visitor', job);
    const { edition } = await visitor('GET', '/hiring-wire'); await visitor('GET', '/hiring-wire/editions/:id', { ids: [edition.id] });
    // As a visitor who has a kept draft.
    db.prepare("INSERT INTO justup_recovered_drafts SELECT 'kept', id, 'A kept draft', 0 FROM justup_visitors").run();
    const { revision: drafted } = await visitor('GET', '/visitor/workspace');
    await visitor('POST', '/visitor/workspace/recovered-drafts/:id', { ids: ['kept'], body: { expectedRevision: drafted, action: 'use' } });
    await visitor('DELETE', '/visitor/session');

    const plus = browser(); await signIn(plus, PLUS);
    await searchAndRead(plus, work, '', job);
    await plus('GET', '/preferences', { query: '?languages=de-CH,fr,en' }); await plus('PATCH', '/preferences', { body: { expectedRevision: 0, interfaceLocale: 'en' } });
    const { revision } = await plus('GET', '/follows'); await plus('PATCH', '/follows/:id', { ids: [company.id], body: { followed: true, expectedRevision: revision } });
    await plus('GET', '/account/companies', { query: '?view=followed' }); await plus('GET', '/company-requests');
    await plus('POST', '/account/companies/:id/priority', { ids: [company.id], body: { requestKey: 'priority' } });
    await plus('POST', '/company-requests', { body: { input: 'Velvetmoss Holdings', requestKey: 'request' }, status: 202 }); await work();
    const request = (await plus('GET', '/company-requests')).items.find(({ input }) => input === 'Velvetmoss Holdings');
    await plus('POST', '/company-requests/:id/accept', { ids: [request.id], body: { candidateId: request.candidate.id, previewRevision: request.previewRevision }, headers: { 'Idempotency-Key': 'accept' } });
    await plus('DELETE', '/company-requests/:id', { ids: [request.id] });
    // Another browser brings a draft of its own to the account, which keeps both.
    const second = browser(); await second('GET', '/session');
    await second('PATCH', '/visitor/workspace', { body: { expectedRevision: 0, activeSearchId: null, drafts: { new: 'Another draft' } } }); await signIn(second, PLUS);
    const workspace = await second('GET', '/workspace');
    await second('POST', '/workspace/recovered-drafts/:id', { ids: [workspace.recoveredDrafts[0].id], body: { expectedRevision: workspace.revision, action: 'use' } });
    await second('POST', '/session/logout-others');
    await second('POST', '/session/logout');

    const buyer = browser(); await signIn(buyer, NEW_READER);
    await buyer('GET', '/account/billing');
    const { operation } = await buyer('POST', '/account/billing/checkout', { body: { plan: 'weekly', requestKey: 'checkout' }, status: 202 });
    await buyer('GET', '/account/billing/operations/:id', { ids: [operation.id] });
    // What the queue records once Stripe has answered.
    db.prepare("UPDATE justup_billing_operations SET status='failed'").run(); db.prepare("UPDATE justup_tasks SET status='failed' WHERE kind LIKE 'billing_%'").run(); db.prepare("UPDATE justup_billing_accounts SET customer_id='cus_example'").run();
    await buyer('POST', '/account/billing/manage', { body: { requestKey: 'manage' }, status: 202 });
    await buyer('POST', '/account/billing/reconcile', { body: { requestKey: 'reconcile' }, status: 202 });
    db.prepare("UPDATE justup_tasks SET status='succeeded' WHERE kind LIKE 'billing_%'").run();
    db.prepare("INSERT INTO access_subscriptions SELECT 'a' || hex(randomblob(31)), account_id, 1, 'active', 'weekly', ?, 0 FROM justup_billing_accounts").run(Date.now() + 86_400_000);
    await buyer('POST', '/account/billing/cancel-renewal', { body: { requestKey: 'cancel' }, status: 202 });
    db.prepare("UPDATE justup_billing_operations SET status='ready' WHERE kind='cancel_renewal'").run(); db.prepare("UPDATE justup_tasks SET status='succeeded' WHERE kind='billing_cancel_renewal'").run();
    await buyer('POST', '/account/billing/resume-renewal', { body: { requestKey: 'resume' }, status: 202 });
    const event = JSON.stringify({ id: 'evt_example', object: 'event', livemode: true, api_version: STRIPE_API_VERSION, type: 'customer.subscription.updated', data: { object: { id: 'sub_example', object: 'subscription', livemode: true, customer: 'cus_example' } } });
    const signedAt = Math.floor(Date.now() / 1000), signature = createHmac('sha256', secrets.JUSTUP_STRIPE_WEBHOOK_SECRET).update(`${signedAt}.${event}`).digest('hex');
    await browser()('POST', '/billing/stripe/webhook', { body: event, origin: null, headers: { 'Stripe-Signature': `t=${signedAt},v1=${signature}` } });

    const leaving = browser(); await signIn(leaving, FREE_WEEK);
    const changeToken = randomUUID(), movedEmail = 'moved-free@example.test';
    await leaving('POST', '/account/address-code', { headers: personCheckHeader(ORIGIN, changeToken), body: { email: movedEmail, personCheck: changeToken }, status: 202 });
    await leaving('POST', '/account/address', { body: { code: await code(movedEmail) } });
    const undo = browser(); await undo('GET', '/session');
    const undoToken = randomUUID();
    await undo('POST', '/auth/code', { headers: personCheckHeader(ORIGIN, undoToken), body: { email: FREE_WEEK, acceptance: { usageVersion: VERSION, locale: 'en', adultAndCapable: true }, personCheck: undoToken }, status: 202 });
    await undo('POST', '/auth/address-undo', { body: { code: await code(FREE_WEEK) } });
    await undo('POST', '/account/deletion-code', { status: 202 }); await undo('DELETE', '/account', { body: { code: await code(FREE_WEEK) } });
    // The cleanup that runs by itself, on what the calls left.
    maintenance.run(); assert.equal(maintenance.state().ok, true);
  }, { asUnit: true });
  assert.equal(describe(found), '');
  const reached = new Set([...called].map(plain));
  assert.deepEqual([...await documentedRoutes()].filter(route => !reached.has(route)), [], 'These routes are in a guide, but not called here');
});
