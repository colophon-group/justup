// The health rules against synthetic answers and against the answer of the real API on this machine.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApplication, createConfiguredApplication } from '../../server/main.mjs';
import { writeRunnerStatus } from '../../server/runner-adapter.mjs';
import { createSpendLedger } from '../../server/spend-ledger.mjs';
import { CHECKS, describeHealth, isSilent, readHealth } from './health.mjs';

const now = Date.parse('2026-01-01T12:00:00Z');
const accepted = finishedAt => ({ status: 'succeeded', finishedAt, error: null }), verifiedAt = '2026-01-01T11:03:00.000Z', recent = accepted('2026-01-01T11:18:00.000Z');
const site = 'https://site.example.test';
const judge = async (body, status = 200, host = site) => describeHealth(await readHealth(site, async url => {
  if (url === `${site}/api/v1/version`) return Response.json({ origin: host });
  assert.equal(url, `${site}/api/v1/health`);
  return Response.json(body, { status });
}), now);
// The parts that the API checks itself are well unless a test says otherwise.
const check = (body, status, host) => judge({ ...Object.fromEntries(Object.keys(CHECKS).map(part => [part, { ok: true }])), watchers: { since: verifiedAt, outside: verifiedAt, host: null }, ...body }, status, host);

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

test('a person check that does not work is a problem', async () => {
  const at = personCheck => check({ ready: true, coverage: { verifiedAt, current: true, stale: false }, ingest: { lastRun: recent, lastSuccess: recent }, personCheck });
  assert.deepEqual((await at({ ok: false, reason: 'not_configured' })).problems, ['New browsers get no sign-in code, because the check that a person asks does not work: not_configured']);
  assert.equal((await at({ ok: true, reason: 'not_configured' })).healthy, true);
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

test('each part that the API checks itself is required and named', async () => {
  const fine = { ready: true, coverage: { verifiedAt, current: true, stale: false }, ingest: { lastRun: recent, lastSuccess: recent } };
  for (const [part, { name, failure }] of Object.entries(CHECKS)) {
    assert.deepEqual((await check({ ...fine, [part]: { ok: false } })).problems, [`The ${name} ${failure}.`]);
    await assert.rejects(check({ ...fine, [part]: null }), /not from the Justup API/u);
  }
});

test('a part that a newer API sends is a problem when it fails', async () => {
  const fine = { ready: true, coverage: { verifiedAt, current: true, stale: false }, ingest: { lastRun: recent, lastSuccess: recent } };
  assert.match((await check({ ...fine, futurePart: { ok: false } })).problems.join(), /^The unnamed part futurePart reports a problem that .*\.$/u);
  for (const other of [{ ok: true }, {}, null, true]) assert.deepEqual((await check({ ...fine, futurePart: other })).problems, []);
});

// Every field of the answer: with a value that has to make the site unhealthy, or as one that only informs. A field that the
// API adds belongs here, and into health.mjs when it can name a fault.
const FAULTS = [[/^ready$|^coverage\.current$|^\w+\.ok$/u, false], [/^coverage\.stale$/u, true], [/^ingest\.lastRun\.status$/u, 'failed'], [/^(?:ingest\.lastSuccess\.finishedAt|coverage\.verifiedAt|watchers\.\w+)$/u, 'soon']];
// Fields that only inform, each by its full name: a new one fails the test until someone has decided that it names no fault.
const INFORMATION = {
  // Repeats `ready`, and names the runner.
  runner: ['ready', 'identity', 'sourceCommit', 'buildIdentity', 'lastHeartbeat'],
  // Also off by a setting, or once a daily limit is reached.
  capabilities: ['search', 'companyRequests', 'aiMatching'],
  // `changesAt` says when `current` or `stale` turns next.
  coverage: ['kind', 'changesAt'],
  // The times, the reason and the counts of a run. Its status and the end of the accepted one are judged.
  'ingest.lastRun': ['startedAt', 'finishedAt', 'error', 'found', 'seen', 'new', 'updated', 'closed', 'failed', 'unknownPlaces', 'newestSourceAt'],
  'ingest.lastSuccess': ['status', 'startedAt', 'error', 'found', 'seen', 'new', 'updated', 'closed', 'failed', 'unknownPlaces', 'newestSourceAt'],
  // Names the reason when `personCheck.ok` is false, or `not_configured` while sign-in is closed.
  personCheck: ['reason'],
};
const informs = path => INFORMATION[path.slice(0, -1).join('.')]?.includes(path.at(-1)) === true;

test('every field of the real answer is judged or known to name no fault', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'justup-health-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = { dbPath: ':memory:', servicesEnabled: true, allowedOrigin: 'http://127.0.0.1:18787', allowInsecureLocalhost: true, sourceCommit: 'a'.repeat(40), buildIdentity: 'build', runnerStatusPath: join(dir, 'runner-status.json') };
  writeRunnerStatus({ path: config.runnerStatusPath, identity: 'runner', config, capabilities: { search: true, companyRequests: true, aiMatching: false } });
  const app = await createConfiguredApplication({ config, authFactory: () => ({}) }); t.after(() => app.close());
  const at = Date.now();
  app.store.db.prepare("INSERT INTO justup_ingest_runs(generation,status,started_at,finished_at,newest_source_at,found) VALUES ('one','succeeded',?,?,?,0)").run(at, at, at);
  await new Promise(done => app.server.listen(0, '127.0.0.1', done));
  const sent = await (await fetch(`http://127.0.0.1:${app.server.address().port}/api/v1/health`)).json(); app.server.closeAllConnections();
  assert.deepEqual((await judge(sent)).problems, []);

  const leaves = (value, path = []) => value !== null && typeof value === 'object' && !Array.isArray(value) ? Object.entries(value).flatMap(([key, inner]) => leaves(inner, [...path, key])) : [path];
  const judged = [];
  for (const path of leaves(sent)) {
    const name = path.join('.'), fault = FAULTS.find(([known]) => known.test(name));
    if (!fault) { assert.ok(informs(path), `${name} is sent by the API and is not in the lists above`); continue; }
    const changed = structuredClone(sent); path.slice(0, -1).reduce((value, key) => value[key], changed)[path.at(-1)] = fault[1]; judged.push(name);
    assert.equal(await judge(changed).then(({ healthy }) => healthy, () => false), false, `${name} is sent by the API and has no place in health.mjs`);
  }
  assert.ok(judged.includes('personCheck.ok'), 'personCheck.ok must be judged by health.mjs');
  assert.deepEqual(judged.filter(name => name.endsWith('.ok') && name !== 'personCheck.ok').sort(), Object.keys(CHECKS).map(part => `${part}.ok`).sort(), 'CHECKS in health.mjs has to name exactly the parts that the API sends');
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

test('a watcher names itself, and is silent after an hour in which the site answered', async () => {
  const seen = [], answer = { ready: true, coverage: { verifiedAt, stale: false }, ingest: { lastRun: recent, lastSuccess: recent }, ...Object.fromEntries(Object.keys(CHECKS).map(part => [part, { ok: true }])), watchers: { since: verifiedAt, outside: verifiedAt, host: null } };
  const read = watcher => readHealth(site, async (url, { headers } = {}) => {
    if (url === `${site}/api/v1/version`) return Response.json({ origin: site });
    seen.push(headers['X-Justup-Check']); return Response.json(answer);
  }, watcher);
  assert.deepEqual((await read('host')).watchers, { since: Date.parse(verifiedAt), outside: Date.parse(verifiedAt), host: null }); await read(); assert.deepEqual(seen, ['host', undefined]);
  for (const name of ['since', 'outside', 'host']) { const kept = answer.watchers; answer.watchers = { ...kept, [name]: undefined }; await assert.rejects(read(), { code: 'not_from_api' }, name); answer.watchers = kept; }
  answer.watchers.since = null; await assert.rejects(read(), { code: 'not_from_api' });
  // The last sighting, the start of the API and since when the site answers.
  const HOUR = 3_600_000, over = now - HOUR - 1, within = now - HOUR, told = (host, since, answeredSince) => isSilent({ since, outside: now, host }, 'host', answeredSince, now);
  assert.deepEqual([told(within, 0, 0), told(over, 0, within), told(over, 0, over), told(null, within, 0), told(null, over, within), told(null, over, over)], [false, null, true, null, null, true]);
});

test('an answer that is not from the API is an error', async () => {
  await assert.rejects(check({ error: {} }, 503), /not from the Justup API/u);
  await assert.rejects(check({}, 404), /answered with 404/u);
});

test('JSON that is not from the API is told apart from no answer', async () => {
  const read = response => readHealth(site, async () => response).catch(error => error);
  for (const body of [{ error: { code: 'dependency_unavailable' } }, null, {}]) assert.equal((await read(Response.json(body, { status: 503 }))).code, 'not_from_api');
  const lost = await read(new Response('gone', { status: 502 })); assert.ok(lost instanceof Error); assert.equal(lost.code, undefined);
});

test('the reader understands the answer of the real API, also while maintenance fails and a provider is off', async t => {
  for (const failing of [false, true]) {
    const application = await createApplication({ config: { allowedOrigin: 'https://preview.example' }, authFactory: () => ({ session: () => null, cleanup() {} }),
      serviceFactories: [() => ({ name: 'searches', cleanup() { if (failing) throw new Error('synthetic damage'); } })] });
    await new Promise(resolve => application.server.listen(0, '127.0.0.1', resolve));
    t.after(async () => { application.server.closeAllConnections(); await application.close(); });
    if (failing) createSpendLedger({ db: application.store.db }).halt('gemini', 'provider_limit');
    const { ready, paused, acceptedAt, failing: found } = await readHealth(`http://127.0.0.1:${application.server.address().port}`);
    assert.deepEqual({ ready, paused, acceptedAt, found }, { ready: true, paused: true, acceptedAt: null, found: failing ? ['maintenance', 'spend'] : [] });
  }
});
