// The local seed produces the promised shape through the real store and API.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCAL_ACCOUNTS, apiClient, seedLocalStore, signInLocally, syntheticCoverage, syntheticSnapshot } from './local-seed.mjs';
import { compileWireSnapshot } from './hiring-wire-facts.mjs';
import { localConfig, localPorts, openLocalApplication, openLocalRunner } from './local-runtime.mjs';
import { FAKE_CLASSIFIER_VERSION } from './jev-fake.mjs';
import { localInterpretation } from './local-providers.mjs';

const DAY = 86_400_000;

test('the local run uses the documented ports unless both variables name other valid ones', () => {
  assert.deepEqual(localPorts({}), { web: 5173, api: 8787 });
  assert.deepEqual(localPorts({ JUSTUP_LOCAL_PORT: '5273', JUSTUP_LOCAL_API_PORT: '8887' }), { web: 5273, api: 8887 });
  for (const value of ['', '80', '70000', '5173x', '-5173']) assert.throws(() => localPorts({ JUSTUP_LOCAL_PORT: value }), /JUSTUP_LOCAL_PORT must be a port/);
  assert.throws(() => localPorts({ JUSTUP_LOCAL_PORT: '8787' }), /must differ/);
});

test('the local seed fills postings, catalogue, history and accounts in every access state', async t => {
  // The operator setup command requires a canonical (symlink-free) store path.
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'justup-local-seed-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const at = Date.now();
  const seeded = await seedLocalStore({ root, now: () => at });
  assert.equal(seeded.postings, 600);
  assert.deepEqual(seeded.companies, { imported: 30, requested: 6 });

  const application = await openLocalApplication(await localConfig({ root, plusOpenedAt: '2026-01-01T00:00:00Z' }));
  t.after(() => application.close());
  const { db } = application.store;
  const jobs = db.prepare('SELECT data_json FROM justup_jobs').all().map(row => JSON.parse(row.data_json));
  const ages = jobs.map(job => at - Date.parse(job.firstObserved));
  assert.ok(ages.every(age => age > 0 && age < 14 * DAY));
  assert.ok(ages.filter(age => age < 2 * DAY).length >= 30, 'account-only postings from the last 48 hours');
  assert.ok(ages.filter(age => age > 7 * DAY).length >= 200, 'visitor-visible postings from the older week');
  assert.ok(jobs.every(job => new URL(job.sourceUrl).hostname.endsWith('.example.test')));
  const currencies = new Set(jobs.filter(job => job.salary).map(job => job.salary.currency));
  assert.deepEqual([...currencies].sort(), ['CHF', 'EUR', 'GBP', 'SEK', 'USD']);
  assert.deepEqual([...new Set(jobs.filter(job => job.salary).map(job => job.salary.period))].sort(), ['hour', 'month', 'year']);
  // Only what the ingest can store: Jobseek's taxonomy and GeoNames IDs as decimal strings.
  assert.deepEqual([...new Set(jobs.map(job => job.seniority?.id))].sort(), ['2', '4', '5', undefined]);
  assert.ok(jobs.every(job => [job.occupation, ...job.locations].every(value => value === null || /^\d+$/u.test(value.id))));
  assert.ok(jobs.every(job => job.descriptionLocale && job.employmentTypes.length === 1));
  assert.ok(new Set(jobs.map(job => job.locations[0].name.split(', ').at(-1))).size >= 8, 'several countries');

  const catalogue = application.feed.companies({ limit: 50 }).items;
  assert.equal(catalogue.length, 32, 'imported companies and the two requested ones that are monitored');
  const setupState = company => company.setup?.state;
  assert.equal(catalogue.filter(company => company.coverage.state === 'imported_snapshot').length, 30);
  const requested = catalogue.filter(company => company.coverage.state === 'requested');
  assert.deepEqual(requested.map(setupState).sort(), ['monitoring', 'monitoring']);
  assert.equal(db.prepare('SELECT count(*) AS n FROM justup_requested_companies WHERE catalogue_id IS NULL').get().n, 4);

  await new Promise(resolve => application.server.listen(0, '127.0.0.1', resolve));
  const get = async path => (await fetch(`http://127.0.0.1:${application.server.address().port}/api/v1${path}`)).json();
  const wire = await get('/hiring-wire');
  assert.equal(wire.state, 'published');
  assert.ok(wire.edition.items.length >= 1);
  const report = await get(`/companies/${wire.edition.items[0].company.id}/report`);
  assert.equal(report.hiringHistory.points.length, 2);
  assert.notEqual(report.hiringHistory.state, 'unavailable');
  assert.equal(report.reportedSalaries.state, 'available');
  assert.equal(report.hiringFootprint.state, 'observed');

  const accounts = db.prepare('SELECT id, email FROM auth_accounts').all();
  const access = Object.fromEntries(accounts.map(account => [account.email, application.auth.accessForAccount(account.id)]));
  assert.deepEqual(Object.keys(access).sort(), LOCAL_ACCOUNTS.map(account => account.email).sort());
  assert.equal(access['free-period-ended@example.test'].kind, 'expired');
  assert.equal(access['free-week@example.test'].kind, 'free');
  assert.equal(access['free-week@example.test'].fullAccess, true);
  assert.ok(Date.parse(access['free-week@example.test'].until) - at > 6 * DAY);
  assert.equal(access['plus@example.test'].kind, 'paid');
  assert.equal(access['plus@example.test'].premium, true);
  assert.equal(db.prepare("SELECT count(*) AS n FROM justup_searches").get().n, 2);
});

test('a Plus search with a mentioning condition gets verdicts from the fake JEV client', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'justup-local-ai-')));
  let application, deps; const mail = [];
  t.after(async () => {
    try { deps?.close(); application?.server.closeAllConnections(); await application?.close(); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });
  await seedLocalStore({ root });
  const config = await localConfig({ root });
  application = await openLocalApplication(config);
  const opened = await openLocalRunner(config, { log: line => mail.push(line) }), runner = opened.runner;
  deps = opened.deps;
  await new Promise(resolve => application.server.listen(0, '127.0.0.1', resolve));
  const request = apiClient(`http://127.0.0.1:${application.server.address().port}`), drain = async () => { while (await runner.runOnce()); };
  await signInLocally(request, { email: 'plus@example.test', policyVersion: config.api.policyLocales.en.version, mail, deliver: deps.signInMail.sendPending });
  const { search } = await request('/searches', { method: 'POST', body: { query: 'Accountant mentioning customers', requestKey: 'local-ai-filter' } });
  await drain();
  const ready = (await request('/searches')).items.find(item => item.id === search.id);
  assert.deepEqual(ready.configuration.residualAi, { condition: 'customers', requirementIds: ['mention'] });
  const results = `/searches/${search.id}/results?revision=${ready.revision}`;
  assert.equal((await request(results)).ai.status, 'matching');
  await drain();
  const served = await request(results);
  const { db } = application.store;
  const scans = db.prepare('SELECT classifier, condition FROM justup_match_scans WHERE search_id = ?').all(search.id);
  assert.ok(scans.length > 0 && scans.every(scan => scan.classifier === FAKE_CLASSIFIER_VERSION && scan.condition === 'customers'));
  const verdicts = db.prepare('SELECT classifier, decision FROM justup_match_verdicts').all();
  assert.ok(verdicts.length > 0 && verdicts.every(verdict => verdict.classifier === FAKE_CLASSIFIER_VERSION));
  assert.ok(verdicts.some(verdict => verdict.decision === 'accepted'));
  assert.ok(served.items.length > 0, 'accepted postings are served');
});

test('the local interpreter is deterministic and keeps the engineering fallback', () => {
  const engineer = localInterpretation({ query: 'Engineer' });
  assert.deepEqual(localInterpretation({ query: 'anything unrecognized' }), engineer);
  assert.equal(engineer.title, 'Engineering');
  assert.deepEqual(engineer.configuration.filters.titleAny, ['engineer']);
  const designer = localInterpretation({ query: 'Designer in Zürich, remote' });
  assert.equal(designer.title, 'Design in Switzerland (remote)');
  assert.deepEqual(designer.configuration.filters.locations, ['Switzerland']);
  assert.deepEqual(designer.configuration.filters.workplaces, ['remote']);
  assert.deepEqual(localInterpretation({ query: 'Designer in Zürich, remote' }), designer);
  assert.deepEqual(localInterpretation({ query: 'Accountant in Stockholm' }).configuration.filters.locations, ['Sweden']);
  const mention = localInterpretation({ query: 'Designer mentioning customers' });
  assert.deepEqual(mention.configuration.residualAi, { condition: 'customers', requirementIds: ['mention'] });
  assert.equal(engineer.configuration.residualAi, null);
});

test('the Wire coverage compiles for the latest week at any time, including just after Monday midnight', () => {
  for (const at of [Date.parse('2026-12-07T00:00:03Z'), Date.parse('2026-12-06T23:59:00Z'), Date.parse('2026-12-09T12:00:00Z')]) {
    const { companies } = syntheticSnapshot(at), { publishedAt, snapshot } = syntheticCoverage(companies, at);
    assert.ok(publishedAt <= at && publishedAt > Date.parse(snapshot.asOf));
    assert.ok(at - Date.parse(snapshot.asOf) < 7 * DAY);
    const compiled = compileWireSnapshot(snapshot, { periodEnd: snapshot.asOf, now: publishedAt });
    assert.equal(compiled.facts.length, 30 - compiled.suppressed.length);
  }
});
