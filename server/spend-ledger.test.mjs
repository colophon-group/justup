// Spend ledger limits, UTC windows, settlement, halts, owner deletion and
// cross-connection reservation races, on SQLite files and in memory.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { mkdtempSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSpendLedger, utcDay, MONTH_WINDOW_DAYS } from './spend-ledger.mjs';

const USD = 1_000_000_000;
const limits = { monthlyNanodollars: 4.5 * USD, dailyNanodollars: 0.5 * USD, visitorDailyNanodollars: 0.05 * USD, accountDailyNanodollars: 0.25 * USD };
function setup(t, { at = '2026-03-10T12:00:00Z', providerLimits = limits } = {}) {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  let time = Date.parse(at);
  const ledger = createSpendLedger({ db, limits: { typesafe: providerLimits }, now: () => time });
  const reserve = (amountNanodollars, subject = null) => ledger.reserve({ provider: 'typesafe', workload: 'ai_filter', subject, amountNanodollars });
  const app = () => ({ ...db.prepare("SELECT coalesce(sum(reserved_nano),0) AS reserved, coalesce(sum(settled_nano),0) AS settled FROM justup_model_spend WHERE scope='app'").get() });
  return { db, ledger, reserve, app, set: (iso) => { time = Date.parse(iso); }, advance: (ms) => { time += ms; } };
}

test('UTC day numbers do not depend on the local time zone', () => {
  assert.equal(utcDay(Date.parse('2026-03-31T23:59:59.999Z')) + 1, utcDay(Date.parse('2026-04-01T00:00:00Z')));
  assert.equal(utcDay(Date.parse('2026-04-01T00:00:00+02:00')), utcDay(Date.parse('2026-03-31T22:00:00Z')));
  assert.equal(MONTH_WINDOW_DAYS, 32);
});

test('a reservation counts until it settles, and settles to actual usage', (t) => {
  const s = setup(t);
  const r = s.reserve(0.3 * USD);
  assert.deepEqual(s.app(), { reserved: 0.3 * USD, settled: 0 });
  assert.throws(() => s.reserve(0.3 * USD), { code: 'budget_exhausted' }, 'outstanding reservations count against the day');
  assert.deepEqual(s.ledger.settle(r.id, 0.1 * USD), { overrun: false });
  assert.deepEqual(s.app(), { reserved: 0, settled: 0.1 * USD });
  s.reserve(0.3 * USD);
  assert.equal(s.ledger.status('typesafe').available, true);
});

test('no response settles at the full reservation, never less', (t) => {
  const s = setup(t);
  const r = s.reserve(12_345);
  s.ledger.settle(r.id, null);
  assert.deepEqual(s.app(), { reserved: 0, settled: 12_345 });
  assert.deepEqual(s.ledger.settle(r.id, 0), { overrun: false }, 'a second settlement changes nothing');
  assert.deepEqual(s.app(), { reserved: 0, settled: 12_345 });
});

test('usage above the reservation is recorded and halts the provider until an operator clears it', (t) => {
  const s = setup(t);
  const r = s.reserve(1000);
  assert.deepEqual(s.ledger.settle(r.id, 1001), { overrun: true });
  assert.deepEqual(s.app(), { reserved: 0, settled: 1001 });
  assert.deepEqual(s.ledger.status('typesafe'), { available: false, reason: 'budget_halted' });
  assert.throws(() => s.reserve(1), { code: 'budget_halted' });
  s.advance(40 * 86_400_000);
  assert.throws(() => s.reserve(1), { code: 'budget_halted' }, 'a new day or month does not clear a halt');
  assert.deepEqual([s.ledger.clearHalt('typesafe', 'provider_auth')].map(({ cleared, reason }) => ({ cleared, reason })), [{ cleared: false, reason: 'usage_overrun' }]);
  assert.throws(() => s.reserve(1), { code: 'budget_halted' }, 'another reason clears nothing');
  assert.equal(s.ledger.clearHalt('typesafe', 'usage_overrun').cleared, true);
  assert.equal(s.ledger.clearHalt('typesafe', 'usage_overrun').reason, null);
  assert.equal(s.ledger.status('typesafe').available, true);
});

test('the daily limit resets at 00:00 UTC', (t) => {
  const s = setup(t, { at: '2026-03-31T23:59:59Z' });
  s.ledger.settle(s.reserve(0.5 * USD).id, null);
  assert.deepEqual(s.ledger.status('typesafe'), { available: false, reason: 'budget_exhausted' });
  assert.throws(() => s.reserve(1), { code: 'budget_exhausted' });
  s.set('2026-04-01T00:00:00Z');
  assert.equal(s.ledger.status('typesafe').available, true);
  s.reserve(0.5 * USD);
});

test('the monthly limit covers the last 32 UTC days, not the calendar month', (t) => {
  // Nine full days at the end of March fill the month; April 1st brings no reset.
  const m = setup(t, { at: '2026-03-23T12:00:00Z' });
  for (let day = 0; day < 9; day++) { m.ledger.settle(m.reserve(0.5 * USD).id, null); m.advance(86_400_000); }
  assert.equal(m.app().settled, 4.5 * USD);
  m.set('2026-04-01T00:00:00Z');
  assert.deepEqual(m.ledger.status('typesafe'), { available: false, reason: 'budget_exhausted' });
  assert.throws(() => m.reserve(1), { code: 'budget_exhausted' });
  // March 23rd is still inside the window on April 23rd (its 32nd day), and drops out on April 24th (day 33).
  m.set('2026-04-23T23:59:59Z');
  assert.throws(() => m.reserve(1), { code: 'budget_exhausted' }, 'spend from the last 32 days counts');
  m.set('2026-04-24T00:00:00Z');
  m.ledger.cleanup();
  assert.equal(m.app().settled, 4.5 * USD, 'pruning keeps every row the window counts, and more');
  m.reserve(0.5 * USD);
  assert.throws(() => m.reserve(1), { code: 'budget_exhausted' }, 'only one day dropped off');
});

test('a 31-day billing cycle starting at 08:00 UTC stays within the monthly limit', (t) => {
  // A US Pacific month, 12-01T08:00Z to 01-01T08:00Z, touches 32 UTC days. Spending
  // whenever the ledger admits it, hour by hour, never passes the limit inside it.
  const s = setup(t, { at: '2026-12-01T08:00:00Z' });
  const end = Date.parse('2027-01-01T08:00:00Z');
  let cycle = 0;
  for (let at = Date.parse('2026-12-01T08:00:00Z'); at < end; at += 3_600_000) {
    s.set(new Date(at).toISOString());
    for (;;) { try { s.ledger.settle(s.reserve(0.1 * USD).id, null); cycle += 0.1 * USD; } catch (e) { assert.equal(e.code, 'budget_exhausted'); break; } }
  }
  assert(cycle <= limits.monthlyNanodollars, `spent ${cycle / USD} USD in one cycle`);
  assert.equal(cycle, limits.monthlyNanodollars);
});

test('pruning at 40 days never drops a row the 32-day window counts', (t) => {
  const s = setup(t, { at: '2026-01-01T00:00:00Z', providerLimits: { ...limits, monthlyNanodollars: 0.5 * USD } });
  for (let day = 0; day < 40; day++) {
    const counted = s.db.prepare("SELECT coalesce(sum(settled_nano),0) AS n FROM justup_model_spend WHERE scope='app' AND day>=?").get(utcDay(Date.parse('2026-01-01T00:00:00Z')) + day - 31).n;
    s.ledger.cleanup();
    assert.equal(s.db.prepare("SELECT coalesce(sum(settled_nano),0) AS n FROM justup_model_spend WHERE scope='app' AND day>=?").get(utcDay(Date.parse('2026-01-01T00:00:00Z')) + day - 31).n, counted);
    try { s.ledger.settle(s.reserve(0.1 * USD).id, null); } catch (e) { assert.equal(e.code, 'budget_exhausted'); }
    s.advance(86_400_000);
  }
});

test('spend dated after today still counts when the clock steps back', (t) => {
  const s = setup(t, { at: '2026-03-11T00:30:00Z' });
  s.ledger.settle(s.reserve(0.5 * USD).id, null);
  s.set('2026-03-10T23:30:00Z');
  assert.throws(() => s.reserve(1), { code: 'budget_exhausted' });
  const v = setup(t, { at: '2026-03-11T00:30:00Z' });
  v.ledger.settle(v.reserve(0.05 * USD, { scope: 'visitor', id: 'visitor:one' }).id, null);
  v.set('2026-03-10T23:30:00Z');
  assert.throws(() => v.reserve(1, { scope: 'visitor', id: 'visitor:one' }), { code: 'budget_exhausted' });
});

test('an explicit halt keeps its first reason and blocks reservations', (t) => {
  const s = setup(t);
  s.ledger.halt('typesafe', 'restored_database'); s.ledger.halt('typesafe', 'provider_auth');
  assert.equal(s.db.prepare('SELECT reason FROM justup_model_spend_halts').get().reason, 'restored_database');
  assert.throws(() => s.reserve(1), { code: 'budget_halted' });
  assert.throws(() => s.ledger.halt('typesafe', 'Bad reason'), { code: 'invalid_request' });
});

test('spending to the daily limit every day keeps every 32-day span within the monthly limit', (t) => {
  const s = setup(t, { at: '2026-01-01T00:00:00Z' });
  const perDay = [];
  for (let day = 0; day < 90; day++) {
    let spent = 0;
    for (;;) { try { s.ledger.settle(s.reserve(0.07 * USD).id, null); spent += 0.07 * USD; } catch (e) { assert.equal(e.code, 'budget_exhausted'); break; } }
    perDay.push(spent); s.advance(86_400_000);
  }
  for (let start = 0; start + 32 <= perDay.length; start++) {
    assert(perDay.slice(start, start + 32).reduce((a, b) => a + b, 0) <= limits.monthlyNanodollars, `window from day ${start}`);
  }
  assert(perDay.slice(0, 32).reduce((a, b) => a + b, 0) > limits.monthlyNanodollars - 0.07 * USD);
});

test('visitor and account daily caps stop only their own subject', (t) => {
  const s = setup(t);
  const visitor = { scope: 'visitor', id: 'visitor:one' }, account = { scope: 'account', id: 'account-one' };
  s.reserve(0.05 * USD, visitor);
  assert.throws(() => s.reserve(1, visitor), { code: 'budget_exhausted' });
  s.reserve(0.05 * USD, { scope: 'visitor', id: 'visitor:two' });
  s.reserve(0.25 * USD, account);
  assert.throws(() => s.reserve(1, account), { code: 'budget_exhausted' });
  s.reserve(1);
  s.advance(86_400_000);
  s.reserve(0.05 * USD, visitor);
  assert.throws(() => s.reserve(1, { scope: 'owner', id: 'x' }), { code: 'invalid_request' });
});

test('deleting an owner keeps anonymous app spend and a late settlement cannot recreate owner rows', (t) => {
  const s = setup(t);
  const subject = { scope: 'account', id: 'deleted-account' };
  s.ledger.settle(s.reserve(1000, subject).id, 600);
  const inFlight = s.reserve(2000, subject);
  s.ledger.deleteOwner('deleted-account');
  s.ledger.settle(inFlight.id, 1500);
  assert.equal(s.db.prepare("SELECT count(*) AS n FROM justup_model_spend WHERE scope<>'app'").get().n, 0);
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM justup_model_spend_reservations WHERE scope_key IS NOT NULL').get().n, 0);
  assert.deepEqual(s.app(), { reserved: 0, settled: 2100 });
});

test('rows older than 40 days are pruned', (t) => {
  const s = setup(t, { at: '2026-01-01T00:00:00Z' });
  s.ledger.settle(s.reserve(1000).id, null);
  s.reserve(2000);
  s.advance(40 * 86_400_000); s.ledger.cleanup();
  assert.equal(s.app().settled, 1000);
  s.advance(86_400_000); s.ledger.cleanup();
  assert.deepEqual(s.app(), { reserved: 0, settled: 0 });
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM justup_model_spend_reservations').get().n, 0);
});

test('limits must be positive, the day within the month and each cap within the day', (t) => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  for (const bad of [{ ...limits, dailyNanodollars: limits.monthlyNanodollars + 1 }, { ...limits, visitorDailyNanodollars: limits.dailyNanodollars + 1 },
    { ...limits, accountDailyNanodollars: 0 }, { ...limits, monthlyNanodollars: 1.5 }, { ...limits, extra: 1 }]) {
    assert.throws(() => createSpendLedger({ db, limits: { typesafe: bad } }), /Invalid spend limits/);
  }
  const keyless = createSpendLedger({ db });
  assert.deepEqual(keyless.status('typesafe'), { available: false, reason: 'budget_unavailable' });
  assert.throws(() => keyless.reserve({ provider: 'typesafe', workload: 'ai_filter', amountNanodollars: 1 }), { code: 'budget_unavailable' });
});

test('concurrent reservations from separate connections cannot overshoot the limit', async (t) => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'justup-spend-ledger-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'ledger.sqlite');
  const setupDb = new DatabaseSync(path); setupDb.exec('PRAGMA journal_mode=WAL'); createSpendLedger({ db: setupDb }); setupDb.close();
  const source = `
    const { workerData, parentPort } = require('node:worker_threads');
    const { DatabaseSync } = require('node:sqlite');
    import(workerData.module).then(({ createSpendLedger }) => {
      const db = new DatabaseSync(workerData.path); db.exec('PRAGMA busy_timeout=10000');
      const ledger = createSpendLedger({ db, limits: { typesafe: workerData.limits }, now: () => workerData.at });
      let reserved = 0;
      for (;;) {
        try { ledger.reserve({ provider: 'typesafe', workload: 'ai_filter', amountNanodollars: workerData.amount }); reserved++; }
        catch (e) { if (e.code !== 'budget_exhausted') throw e; break; }
      }
      db.close(); parentPort.postMessage(reserved);
    });`;
  const amount = 7_000_000, at = Date.parse('2026-03-10T12:00:00Z');
  const runs = Array.from({ length: 4 }, () => new Promise((resolve, reject) => {
    const worker = new Worker(source, { eval: true, workerData: { module: new URL('./spend-ledger.mjs', import.meta.url).href, path, limits, amount, at } });
    worker.once('message', resolve); worker.once('error', reject);
  }));
  const counts = await Promise.all(runs);
  const total = counts.reduce((a, b) => a + b, 0);
  assert.equal(total, Math.floor(limits.dailyNanodollars / amount));
  const db = new DatabaseSync(path); t.after(() => db.close());
  assert(db.prepare("SELECT sum(reserved_nano) AS n FROM justup_model_spend WHERE scope='app'").get().n <= limits.dailyNanodollars);
});

test('per-workload daily limits and the read-only check refuse before anything is reserved', (t) => {
  const s = setup(t, { providerLimits: { ...limits, workloadDailyNanodollars: { search_intent: 0.2 * USD } } });
  const search = (amountNanodollars, subject = null) => s.ledger.reserve({ provider: 'typesafe', workload: 'search_intent', subject, amountNanodollars });
  search(0.15 * USD);
  assert.deepEqual(s.ledger.check({ provider: 'typesafe', workload: 'search_intent', amountNanodollars: 0.1 * USD }), { code: 'budget_exhausted', scope: 'workload' });
  assert.equal(s.app().reserved, 0.15 * USD, 'check reserves nothing');
  assert.throws(() => search(0.1 * USD), (e) => e.code === 'budget_exhausted' && e.scope === 'workload');
  assert.equal(s.ledger.check({ provider: 'typesafe', workload: 'ai_filter', amountNanodollars: 0.3 * USD }), null, 'other workloads keep the day');
  assert.equal(s.ledger.status('typesafe', 'search_intent').available, true);
  search(0.05 * USD);
  assert.deepEqual(s.ledger.status('typesafe', 'search_intent'), { available: false, reason: 'budget_exhausted' });
  assert.equal(s.ledger.status('typesafe').available, true);
  assert.throws(() => createSpendLedger({ db: s.db, limits: { typesafe: { ...limits, workloadDailyNanodollars: { search_intent: USD } } } }), TypeError, 'a workload limit above the day is refused');
});

test('the visitor pool caps all visitors together and survives visitor deletion', (t) => {
  const s = setup(t, { providerLimits: { ...limits, visitorPoolDailyNanodollars: 0.1 * USD } });
  const visitor = (id) => ({ scope: 'visitor', id });
  const first = s.reserve(0.05 * USD, visitor('v1'));
  s.ledger.settle(s.reserve(0.05 * USD, visitor('v2')).id, 0.04 * USD);
  assert.deepEqual(s.ledger.check({ provider: 'typesafe', workload: 'ai_filter', subject: visitor('v3'), amountNanodollars: 0.02 * USD }), { code: 'budget_exhausted', scope: 'visitor_pool' });
  assert.equal(s.ledger.check({ provider: 'typesafe', workload: 'ai_filter', subject: { scope: 'account', id: 'a1' }, amountNanodollars: 0.02 * USD }), null, 'accounts are outside the pool');
  s.db.exec('BEGIN'); s.ledger.deleteOwner('v1'); s.db.exec('COMMIT');
  s.ledger.settle(first.id, 0.05 * USD);
  const pool = () => s.db.prepare("SELECT reserved_nano AS reserved, settled_nano AS settled FROM justup_model_spend WHERE scope='visitor_pool'").get();
  assert.deepEqual({ ...pool() }, { reserved: 0, settled: 0.09 * USD });
  assert.throws(() => s.reserve(0.02 * USD, visitor('v3')), (e) => e.scope === 'visitor_pool');
  assert.equal(s.db.prepare("SELECT count(*) AS n FROM justup_model_spend WHERE scope_key='v1'").get().n, 0);
  assert.throws(() => createSpendLedger({ db: s.db, limits: { typesafe: { ...limits, visitorPoolDailyNanodollars: 0.01 * USD } } }), TypeError, 'a pool below one visitor is refused');
});

test('settlement undoes only the pool charge its reservation made, whatever the current limits', (t) => {
  const s = setup(t);
  const pool = () => ({ ...(s.db.prepare("SELECT coalesce(sum(reserved_nano),0) AS reserved, coalesce(sum(settled_nano),0) AS settled, count(*) AS n FROM justup_model_spend WHERE scope='visitor_pool'").get()) });
  const visitor = { scope: 'visitor', id: 'v1' };
  // Reserved before a pool was configured: no pool row exists, and settling under a pool adds none.
  const unpooled = s.reserve(0.02 * USD, visitor);
  const pooledLedger = createSpendLedger({ db: s.db, limits: { typesafe: { ...limits, visitorPoolDailyNanodollars: 0.1 * USD } }, now: () => Date.parse('2026-03-10T12:00:00Z') });
  pooledLedger.settle(unpooled.id, 0.01 * USD);
  assert.deepEqual(pool(), { reserved: 0, settled: 0, n: 0 });
  // Reserved under the pool: settling without a pool still releases the pool's reservation.
  const pooled = pooledLedger.reserve({ provider: 'typesafe', workload: 'ai_filter', subject: visitor, amountNanodollars: 0.02 * USD });
  assert.deepEqual(pool(), { reserved: 0.02 * USD, settled: 0, n: 1 });
  s.ledger.settle(pooled.id, 0.015 * USD);
  assert.deepEqual(pool(), { reserved: 0, settled: 0.015 * USD, n: 1 });
});

test('halts are listed with their first reason and time, for providers without limits too', (t) => {
  const s = setup(t); assert.deepEqual(s.ledger.halts(), []);
  s.ledger.halt('typesafe', 'provider_auth'); s.advance(1000); s.ledger.halt('typesafe', 'usage_overrun'); s.ledger.halt('anthropic', 'provider_limit');
  assert.deepEqual(s.ledger.halts(), [{ provider: 'anthropic', reason: 'provider_limit', since: '2026-03-10T12:00:01.000Z' }, { provider: 'typesafe', reason: 'provider_auth', since: '2026-03-10T12:00:00.000Z' }]);
});

test('a reservation table from before the pool gains the pooled column', (t) => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  db.exec('CREATE TABLE justup_model_spend_reservations (id TEXT PRIMARY KEY, provider TEXT NOT NULL, day INTEGER NOT NULL, workload TEXT NOT NULL, scope TEXT, scope_key TEXT, amount_nano INTEGER NOT NULL, created_at INTEGER NOT NULL) STRICT');
  db.exec("INSERT INTO justup_model_spend_reservations VALUES('old','typesafe',1,'ai_filter','visitor','v1',5,1)");
  createSpendLedger({ db });
  assert.equal(db.prepare("SELECT pooled FROM justup_model_spend_reservations WHERE id='old'").get().pooled, 0);
});
