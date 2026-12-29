// The health rules against synthetic answers and an API started here; no outside network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApplication } from '../../server/main.mjs';
import { createSpendLedger } from '../../server/spend-ledger.mjs';
import { describeHealth, readHealth } from './health.mjs';

const now = Date.parse('2026-01-01T12:00:00Z');
const accepted = finishedAt => ({ status: 'succeeded', finishedAt, error: null }), verifiedAt = '2026-01-01T11:03:00.000Z', recent = accepted('2026-01-01T11:18:00.000Z');
const site = 'https://site.example.test';
const check = async (body, status = 200, host = site) => describeHealth(await readHealth(site, async url => {
  if (url === `${site}/api/v1/version`) return Response.json({ origin: host });
  assert.equal(url, `${site}/api/v1/health`);
  return Response.json({ deletionJournal: { ok: true }, maintenance: { ok: true }, spend: { ok: true }, storage: { ok: true }, sweep: { ok: true }, ...body }, { status });
}), now);

test('a healthy site reports the age of the last accepted sweep and of its listings', async () => {
  assert.deepEqual(await check({ ready: true, coverage: { verifiedAt, current: true, stale: false }, ingest: { lastRun: recent, lastSuccess: recent } }), { healthy: true, lastSweepAgeMinutes: 42, listingsAgeMinutes: 57, problems: [] });
});

test('a host with another address than the site is a problem that names both', async () => {
  const health = await check({ ready: true, coverage: { verifiedAt, current: true, stale: false }, ingest: { lastRun: recent, lastSuccess: recent } }, 200, 'https://old.example.test');
  assert.equal(health.healthy, false); assert.match(health.problems[0], /site\.example\.test.*old\.example\.test/u);
  const silent = await check({ ready: true, coverage: { verifiedAt, current: true, stale: false }, ingest: { lastRun: recent, lastSuccess: recent } }, 200, null);
  assert.deepEqual([silent.healthy, silent.problems], [false, ['The host does not name its address, so it was not compared with the site.']]);
});

test('a refused run is a problem while listings are still served', async () => {
  const health = await check({ ready: true, coverage: { verifiedAt, current: true, stale: false }, ingest: { lastRun: { status: 'failed', error: 'sweep_incomplete' }, lastSuccess: recent } });
  assert.deepEqual(health, { healthy: false, lastSweepAgeMinutes: 42, listingsAgeMinutes: 57, problems: ['The last ingest run failed: sweep_incomplete'] });
});

test('listings that the API no longer calls current are a problem before they pause', async () => {
  const at = coverage => check({ ready: true, coverage: { verifiedAt, ...coverage }, ingest: { lastRun: recent, lastSuccess: recent } });
  assert.deepEqual((await at({ current: false, stale: false })).problems, ['Listings are no longer current: the last change read from the source is 57 minutes old.']);
  assert.deepEqual((await at({ current: false, stale: true })).problems, ['Listings are paused.']);
});

test('a source that stands still is a problem however recent the last sweep is', async () => {
  const health = await check({ ready: true, coverage: { verifiedAt: '2026-01-01T08:00:00.000Z', current: false, stale: false }, ingest: { lastRun: recent, lastSuccess: recent } });
  assert.deepEqual(health, { healthy: false, lastSweepAgeMinutes: 42, listingsAgeMinutes: 240, problems: ['Listings are no longer current: the last change read from the source is 240 minutes old.'] });
});

test('an accepted sweep that read no source time pauses the listings and has no listings age', async () => {
  const health = await check({ ready: true, coverage: { verifiedAt: null, current: false, stale: true }, ingest: { lastRun: recent, lastSuccess: recent } });
  assert.deepEqual(health, { healthy: false, lastSweepAgeMinutes: 42, listingsAgeMinutes: null, problems: ['Listings are paused.'] });
});

test('an accepted sweep that left out many postings is named with its counts', async () => {
  const lossy = { ...recent, found: 2000, failed: 380 };
  const health = await check({ ready: true, coverage: { verifiedAt, current: true, stale: false }, ingest: { lastRun: lossy, lastSuccess: lossy }, sweep: { ok: false } });
  assert.deepEqual(health.problems, ['The last accepted sweep left out 380 of 2000 postings as unusable.']);
});

test('the journal, the maintenance, the model providers and the storage are required and named', async () => {
  const fine = { ready: true, coverage: { verifiedAt, current: true, stale: false }, ingest: { lastRun: recent, lastSuccess: recent } };
  for (const [field, words] of [['deletionJournal', /deletion journal/u], ['maintenance', /Maintenance fails/u], ['spend', /model provider/u], ['storage', /three quarters of its allowed size/u]]) {
    const { problems } = await check({ ...fine, [field]: { ok: false } });
    assert.equal(problems.length, 1); assert.match(problems[0], words);
    await assert.rejects(check({ ...fine, [field]: null }), /not from the Justup API/u);
  }
});

test('an accepted sweep without a usable time is an error, not a healthy site', async () => {
  for (const broken of [undefined, null, '', 'soon']) {
    await assert.rejects(check({ ready: true, coverage: { verifiedAt, current: true, stale: false }, ingest: { lastRun: recent, lastSuccess: accepted(broken) } }), /not from the Justup API/u);
  }
  await assert.rejects(check({ ready: true, coverage: { verifiedAt: 'soon', current: true, stale: false }, ingest: { lastRun: recent, lastSuccess: recent } }), /not from the Justup API/u);
});

test('an API without any sweep or readiness names each problem', async () => {
  const health = await check({ ready: false, coverage: { verifiedAt: null, stale: true }, ingest: { lastRun: null, lastSuccess: null } }, 503);
  assert.deepEqual([health.healthy, health.lastSweepAgeMinutes, health.problems.length], [false, null, 3]);
});

test('an answer that is not from the API is an error', async () => {
  for (const body of [{ error: {} }, null]) await assert.rejects(check(body, 503), { code: 'not_from_api', message: /not from the Justup API/u });
  await assert.rejects(check({}, 404), /answered with 404/u);
});

test('the reader understands the answer of the real API, also while maintenance fails and a provider is off', async t => {
  for (const failing of [false, true]) {
    const application = await createApplication({ config: { allowedOrigin: 'https://preview.example' }, authFactory: () => ({ session: () => null, cleanup() {} }),
      serviceFactories: [() => ({ name: 'searches', cleanup() { if (failing) throw new Error('synthetic damage'); } })] });
    await new Promise(resolve => application.server.listen(0, '127.0.0.1', resolve));
    t.after(async () => { application.server.closeAllConnections(); await application.close(); });
    if (failing) createSpendLedger({ db: application.store.db }).halt('anthropic', 'provider_limit');
    const { ready, paused, acceptedAt, journalOk, maintenanceOk, spendOk, storageOk, sweepOk } = await readHealth(`http://127.0.0.1:${application.server.address().port}`);
    assert.deepEqual({ ready, paused, acceptedAt, journalOk, maintenanceOk, spendOk, storageOk, sweepOk }, { ready: true, paused: true, acceptedAt: null, journalOk: true, maintenanceOk: !failing, spendOk: !failing, storageOk: true, sweepOk: true });
  }
});
