// The local seed produces the promised shape through the real store and API.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCAL_ACCOUNTS, seedLocalStore, syntheticCoverage, syntheticSnapshot } from './local-seed.mjs';
import { compileWireSnapshot } from './hiring-wire-facts.mjs';
import { localConfig, openLocalApplication } from './local-runtime.mjs';
import { localInterpretation } from './local-providers.mjs';

const DAY = 86_400_000;

test('the local seed fills postings, catalogue, history and accounts in every access state', async t => {
  // The operator setup command requires a canonical (symlink-free) store path.
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'justup-local-seed-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const at = Date.now();
  const seeded = await seedLocalStore({ root, now: () => at });
  assert.equal(seeded.postings, 600);
  assert.deepEqual(seeded.companies, { imported: 30, requested: 6 });

  const application = await openLocalApplication(await localConfig({ root }));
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
  assert.ok(new Set(jobs.map(job => job.locations[0].name.split(', ').at(-1))).size >= 8, 'several countries');

  const catalogue = application.feed.companies({ limit: 50 }).items;
  assert.equal(catalogue.length, 36);
  const setupState = company => company.setup?.state;
  assert.equal(catalogue.filter(company => company.coverage.state === 'imported_snapshot').length, 30);
  const requested = catalogue.filter(company => company.coverage.state === 'requested');
  assert.deepEqual(requested.map(setupState).sort(), ['blocked', 'in_progress', 'monitoring', 'monitoring', 'queued', 'queued']);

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

  const accounts = db.prepare('SELECT id, username FROM auth_accounts').all();
  const access = Object.fromEntries(accounts.map(account => [account.username, application.auth.accessForAccount(account.id)]));
  assert.deepEqual(Object.keys(access).sort(), LOCAL_ACCOUNTS.map(account => account.username).sort());
  assert.equal(access['new-reader'].kind, 'limited');
  assert.equal(access['free-week'].kind, 'free');
  assert.equal(access['free-week'].fullAccess, true);
  assert.ok(Date.parse(access['free-week'].until) - at > 6 * DAY);
  assert.equal(access.plus.kind, 'paid');
  assert.equal(access.plus.premium, true);
  assert.equal(db.prepare("SELECT count(*) AS n FROM justup_searches").get().n, 2);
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
