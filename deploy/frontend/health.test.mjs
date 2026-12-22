// The health rules against synthetic answers; no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { describeHealth, readHealth } from './health.mjs';

const now = Date.parse('2026-01-01T12:00:00Z');
const accepted = finishedAt => ({ status: 'succeeded', finishedAt, error: null }), verifiedAt = '2026-01-01T11:18:00.000Z', recent = accepted(verifiedAt);
const check = async (body, status = 200) => describeHealth(await readHealth('https://preview.justup.work', async url => {
  assert.equal(url, 'https://preview.justup.work/api/v1/health');
  return Response.json(body, { status });
}), now);

test('a healthy site reports the age of the last accepted sweep', async () => {
  assert.deepEqual(await check({ ready: true, coverage: { verifiedAt, current: true, stale: false }, ingest: { lastRun: recent, lastSuccess: recent } }), { healthy: true, lastSweepAgeMinutes: 42, problems: [] });
});

test('a refused run is a problem while listings are still served', async () => {
  const health = await check({ ready: true, coverage: { verifiedAt, current: true, stale: false }, ingest: { lastRun: { status: 'failed', error: 'sweep_incomplete' }, lastSuccess: recent } });
  assert.deepEqual(health, { healthy: false, lastSweepAgeMinutes: 42, problems: ['The last ingest run failed: sweep_incomplete'] });
});

test('a person check that does not work is a problem', async () => {
  const at = personCheck => check({ ready: true, coverage: { verifiedAt, current: true, stale: false }, ingest: { lastRun: recent, lastSuccess: recent }, personCheck });
  assert.deepEqual((await at({ ok: false, reason: 'not_configured' })).problems, ['New browsers get no sign-in code, because the check that a person asks does not work: not_configured']);
  assert.equal((await at({ ok: true, reason: 'not_configured' })).healthy, true);
});

test('listings that the API no longer calls current are a problem before they pause', async () => {
  const at = coverage => check({ ready: true, coverage: { verifiedAt, ...coverage }, ingest: { lastRun: recent, lastSuccess: recent } });
  assert.deepEqual((await at({ current: false, stale: false })).problems, ['Listings are no longer current: no newer sweep was accepted in time.']);
  assert.deepEqual((await at({ current: false, stale: true })).problems, ['Listings are paused.']);
});

test('an accepted sweep without a usable time is an error, not a healthy site', async () => {
  for (const broken of [undefined, null, '', 'soon']) {
    await assert.rejects(check({ ready: true, coverage: { verifiedAt: broken, current: true, stale: false }, ingest: { lastRun: recent, lastSuccess: recent } }), /not from the Justup API/u);
  }
});

test('an API without any sweep or readiness names each problem', async () => {
  const health = await check({ ready: false, coverage: { verifiedAt: null, stale: true }, ingest: { lastRun: null, lastSuccess: null } }, 503);
  assert.deepEqual([health.healthy, health.lastSweepAgeMinutes, health.problems.length], [false, null, 3]);
});

test('an answer that is not from the API is an error', async () => {
  await assert.rejects(check({ error: {} }, 503), /not from the Justup API/u);
  await assert.rejects(check({}, 404), /answered with 404/u);
});
