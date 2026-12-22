// The health rules against synthetic answers; no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { describeHealth, readHealth } from './health.mjs';

const now = Date.parse('2026-01-01T12:00:00Z');
const accepted = finishedAt => ({ status: 'succeeded', finishedAt, error: null }), verifiedAt = '2026-01-01T11:18:00.000Z', recent = accepted(verifiedAt);
const check = async (body, status = 200) => describeHealth(await readHealth('https://preview.justup.work', async url => {
  assert.equal(url, 'https://preview.justup.work/api/v1/health');
  return Response.json({ deletionJournal: { ok: true }, maintenance: { ok: true }, spend: { ok: true }, ...body }, { status });
}), now);

test('a healthy site reports the age of the last accepted sweep', async () => {
  assert.deepEqual(await check({ ready: true, coverage: { verifiedAt, current: true, stale: false }, ingest: { lastRun: recent, lastSuccess: recent } }), { healthy: true, lastSweepAgeMinutes: 42, listingsAgeMinutes: 42, problems: [] });
});

test('a refused run is a problem while listings are still served', async () => {
  const health = await check({ ready: true, coverage: { verifiedAt, current: true, stale: false }, ingest: { lastRun: { status: 'failed', error: 'sweep_incomplete' }, lastSuccess: recent } });
  assert.deepEqual(health, { healthy: false, lastSweepAgeMinutes: 42, listingsAgeMinutes: 42, problems: ['The last ingest run failed: sweep_incomplete'] });
});

test('listings that the API no longer calls current are a problem before they pause', async () => {
  const at = coverage => check({ ready: true, coverage: { verifiedAt, ...coverage }, ingest: { lastRun: recent, lastSuccess: recent } });
  assert.deepEqual((await at({ current: false, stale: false })).problems, ['Listings are no longer current: no sweep was accepted in time, or the source stands still.']);
  assert.deepEqual((await at({ current: false, stale: true })).problems, ['Listings are paused.']);
});

test('the age of the sweep and that of the listings are two times', async () => {
  const health = await check({ ready: true, coverage: { verifiedAt: '2026-01-01T09:30:00.000Z', current: true, stale: false }, ingest: { lastRun: recent, lastSuccess: recent } });
  assert.deepEqual([health.lastSweepAgeMinutes, health.listingsAgeMinutes, health.healthy], [42, 150, true]);
});

test('the journal, the maintenance and the model providers are required and named', async () => {
  const fine = { ready: true, coverage: { verifiedAt, current: true, stale: false }, ingest: { lastRun: recent, lastSuccess: recent } };
  for (const [field, words] of [['deletionJournal', /deletion journal/u], ['maintenance', /Maintenance fails/u], ['spend', /model provider/u]]) {
    const { problems } = await check({ ...fine, [field]: { ok: false } });
    assert.equal(problems.length, 1); assert.match(problems[0], words);
    await assert.rejects(check({ ...fine, [field]: null }), /not from the Justup API/u);
  }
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

test('JSON that is not from the API is told apart from no answer', async () => {
  const read = response => readHealth('https://preview.justup.work', async () => response).catch(error => error);
  for (const body of [{ error: { code: 'dependency_unavailable' } }, null, {}]) assert.equal((await read(Response.json(body, { status: 503 }))).code, 'not_from_api');
  const lost = await read(new Response('gone', { status: 502 })); assert.ok(lost instanceof Error); assert.equal(lost.code, undefined);
});
