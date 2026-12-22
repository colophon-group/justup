// The health rules against synthetic answers and against the answer of the real API on this machine.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfiguredApplication } from '../../server/main.mjs';
import { writeRunnerStatus } from '../../server/runner-adapter.mjs';
import { CHECKS, describeHealth, readHealth } from './health.mjs';

const now = Date.parse('2026-01-01T12:00:00Z');
const accepted = finishedAt => ({ status: 'succeeded', finishedAt, error: null }), verifiedAt = '2026-01-01T11:18:00.000Z', recent = accepted(verifiedAt);
const check = async (body, status = 200) => describeHealth(await readHealth('https://preview.justup.work', async url => {
  assert.equal(url, 'https://preview.justup.work/api/v1/health');
  return Response.json({ ...Object.fromEntries(Object.keys(CHECKS).map(part => [part, { ok: true }])), ...body }, { status });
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

test('each part that the API checks itself is required and named', async () => {
  const fine = { ready: true, coverage: { verifiedAt, current: true, stale: false }, ingest: { lastRun: recent, lastSuccess: recent } };
  for (const [part, { name, failure }] of Object.entries(CHECKS)) {
    assert.deepEqual((await check({ ...fine, [part]: { ok: false } })).problems, [`The ${name} ${failure}.`]);
    await assert.rejects(check({ ...fine, [part]: null }), /not from the Justup API/u);
  }
});

// Yes-or-no parts that say nothing about the health of the site: `runner.ready` repeats `ready`, and a capability is also off
// by a setting or once its daily limit is reached.
const NOT_JUDGED = /^(?:runner\.ready|capabilities\.\w+)$/u;

test('every yes-or-no part of the real answer makes the site unhealthy when it turns', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'justup-health-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = { dbPath: ':memory:', servicesEnabled: true, allowedOrigin: 'http://127.0.0.1:18787', allowInsecureLocalhost: true, sourceCommit: 'a'.repeat(40), buildIdentity: 'build', runnerStatusPath: join(dir, 'runner-status.json') };
  writeRunnerStatus({ path: config.runnerStatusPath, identity: 'runner', config, capabilities: { search: true, companyRequests: true, aiMatching: false } });
  const app = await createConfiguredApplication({ config, authFactory: () => ({}) }); t.after(() => app.close());
  const at = Date.now();
  app.store.db.prepare("INSERT INTO justup_ingest_runs(generation,status,started_at,finished_at,newest_source_at,found) VALUES ('one','succeeded',?,?,?,0)").run(at, at, at);
  await new Promise(done => app.server.listen(0, '127.0.0.1', done));
  const sent = await (await fetch(`http://127.0.0.1:${app.server.address().port}/api/v1/health`)).json(); app.server.closeAllConnections();
  assert.deepEqual((await check(sent)).problems, []);

  const parts = (value, path = []) => typeof value !== 'object' ? typeof value === 'boolean' ? [path] : [] : Object.entries(value ?? {}).flatMap(([key, inner]) => parts(inner, [...path, key]));
  const judged = parts(sent).filter(path => !NOT_JUDGED.test(path.join('.')));
  assert.ok(judged.length >= 3);
  for (const path of judged) {
    const turned = structuredClone(sent), last = path.at(-1), holder = path.slice(0, -1).reduce((value, key) => value[key], turned);
    holder[last] = !holder[last];
    assert.equal((await check(turned)).healthy, false, `${path.join('.')} is sent by the API and has no place in health.mjs`);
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
