// Spend ledger limits, UTC windows, settlement, halts, owner deletion and
// cross-connection reservation races, on SQLite files and in memory.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { mkdtempSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSpendLedger, spendSubject, utcDay, MONTH_WINDOW_DAYS } from './spend-ledger.mjs';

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
  s.db.prepare("DELETE FROM justup_model_spend_halts WHERE provider='typesafe'").run();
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
  const visitor = { scope: 'visitor', id: 'visitor:one' }, account = { scope: 'account', id: 'account-one', tier: 'paid' };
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
  const subject = { scope: 'account', id: 'deleted-account', tier: 'paid' };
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

for (const [name, subject, limit] of [['the limit', null, limits.dailyNanodollars], ['a reader share', { scope: 'account', id: 'a', tier: 'open' }, 0.2 * USD]]) test(`concurrent reservations from separate connections cannot overshoot ${name}`, async (t) => {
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
        try { ledger.reserve({ provider: 'typesafe', workload: 'ai_filter', subject: workerData.subject, amountNanodollars: workerData.amount }); reserved++; }
        catch (e) { if (e.code !== 'budget_exhausted') throw e; break; }
      }
      db.close(); parentPort.postMessage(reserved);
    });`;
  const amount = 7_000_000, at = Date.parse('2026-03-10T12:00:00Z');
  const runs = Array.from({ length: 4 }, () => new Promise((resolve, reject) => {
    const worker = new Worker(source, { eval: true, workerData: { module: new URL('./spend-ledger.mjs', import.meta.url).href, path, limits, amount, at, subject } });
    worker.once('message', resolve); worker.once('error', reject);
  }));
  const counts = await Promise.all(runs);
  const total = counts.reduce((a, b) => a + b, 0);
  assert.equal(total, Math.floor(limit / amount));
  const db = new DatabaseSync(path); t.after(() => db.close());
  assert(db.prepare("SELECT sum(reserved_nano) AS n FROM justup_model_spend WHERE scope='app'").get().n <= limit);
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

const reader = (tier, id = `${tier}-reader`) => ({ scope: 'account', id, tier });
const visitor = (id) => ({ scope: 'visitor', id });
// A day of 1.30 USD with 0.15 held back for the Wire, and no per-reader limit in the way.
const shared = { monthlyNanodollars: 40 * USD, dailyNanodollars: 1_300_000_000, visitorDailyNanodollars: 1_300_000_000, accountDailyNanodollars: 1_300_000_000,
  heldBackDailyNanodollars: { hiring_wire: 150_000_000 }, workloadDailyNanodollars: { search_intent: USD, hiring_wire: 500_000_000, company_resolution: 600_000_000 } };
function day(t, options = {}) {
  const s = setup(t, { providerLimits: shared, ...options });
  const input = (workload, subject, amountNanodollars) => ({ provider: 'typesafe', workload, subject, amountNanodollars });
  const use = (workload, subject, amountNanodollars) => s.ledger.reserve(input(workload, subject, amountNanodollars));
  // The limit that would refuse, by the read-only check and by reserve alike.
  const refused = (workload, subject, amountNanodollars = 1) => {
    const scope = s.ledger.check(input(workload, subject, amountNanodollars))?.scope ?? null;
    if (scope) assert.throws(() => use(workload, subject, amountNanodollars), { code: 'budget_exhausted', scope });
    return scope;
  };
  return { ...s, use, refused };
}

test('a spend subject takes its tier from current access, and anything unclear is open', () => {
  const account = (access) => spendSubject('a', { account: { id: 'a' }, access }).tier;
  assert.equal(account({ kind: 'free', fullAccess: true, legacy: false }), 'trial');
  assert.equal(account({ kind: 'free', fullAccess: true, legacy: true }), 'paid', 'a welcome month counts as paid access');
  for (const kind of ['paid', 'cancelled', 'past_due']) assert.equal(account({ kind, fullAccess: true }), 'paid', kind);
  assert.equal(account({ kind: 'pending', fullAccess: false, lastConfirmed: 'paid' }), 'paid', 'a payment being checked keeps the last confirmed tier');
  for (const access of [undefined, null, { kind: 'pending', fullAccess: false }, { kind: 'expired', fullAccess: false }, { kind: 'paid', fullAccess: false }, { kind: 'paid' }]) assert.equal(account(access), 'open');
  assert.deepEqual(spendSubject('v', { visitor: { id: 'v' }, access: { kind: 'guest', fullAccess: false } }), { scope: 'visitor', id: 'v', tier: 'open' });
  assert.deepEqual(spendSubject('a', null), { scope: 'account', id: 'a', tier: 'open' });
});

test('visitors and free accounts together stop exactly at 40 % of a workload', (t) => {
  const s = day(t);
  s.use('search_intent', visitor('v1'), 150_000_000);
  s.use('search_intent', { scope: 'account', id: 'no-tier' }, 150_000_000);
  assert.equal(s.refused('search_intent', reader('open'), 100_000_001), 'share');
  s.use('search_intent', reader('open'), 100_000_000);
  for (const subject of [visitor('v2'), reader('open', 'new'), { scope: 'account', id: 'no-tier-2' }, { ...visitor('v3'), tier: 'paid' }]) assert.equal(s.refused('search_intent', subject), 'share');
  assert.equal(s.refused('search_intent', reader('trial')), null);
  assert.equal(s.refused('search_intent', reader('paid')), null);
  assert.throws(() => s.use('search_intent', reader('gold'), 1), { code: 'invalid_request' });
});

test('with free-week readers the shares stop exactly at 70 %, and paid readers may use all that is left', (t) => {
  const s = day(t);
  s.use('search_intent', reader('open'), 400_000_000);
  assert.equal(s.refused('search_intent', reader('trial'), 300_000_001), 'share');
  s.use('search_intent', reader('trial'), 300_000_000);
  assert.equal(s.refused('search_intent', reader('trial', 'new')), 'share');
  assert.equal(s.refused('search_intent', reader('paid'), 300_000_001), 'workload');
  s.use('search_intent', reader('paid'), 300_000_000);
  assert.equal(s.refused('search_intent', reader('paid')), 'workload');

  // Free-week readers may use the whole 70 %, which leaves the readers before them nothing.
  const full = day(t);
  full.use('search_intent', reader('trial'), 700_000_000);
  assert.equal(full.refused('search_intent', reader('open')), 'share');
  assert.equal(full.refused('search_intent', reader('paid'), 300_000_000), null);

  // Paid readers may use everything; the rest hear about their own share, not the whole limit.
  const paid = day(t);
  paid.use('search_intent', reader('paid'), USD);
  assert.equal(paid.refused('search_intent', visitor('v1')), 'share');
  assert.equal(paid.refused('search_intent', reader('paid')), 'workload');
});

test('the shares also hold across workloads, on the day without the part held back for the Wire', (t) => {
  // 40 % and 70 % of 1.15 USD are 0.46 and 0.805.
  const s = day(t);
  s.use('company_resolution', reader('open'), 240_000_000);
  assert.equal(s.refused('company_resolution', reader('open')), 'share', '40 % of 0.60');
  assert.equal(s.refused('search_intent', reader('open'), 220_000_001), 'share');
  s.use('search_intent', reader('open'), 220_000_000);
  s.use('company_resolution', reader('trial'), 180_000_000);
  assert.equal(s.refused('search_intent', reader('trial'), 165_000_001), 'share');
  s.use('search_intent', reader('trial'), 165_000_000);
  assert.equal(s.refused('search_intent', reader('paid'), 345_000_000), null, 'the last 30 % stays for paid readers');
  // A provider without workload limits, like the AI filter's, shares its day.
  const filter = day(t, { providerLimits: { ...limits, visitorDailyNanodollars: 0.5 * USD, accountDailyNanodollars: 0.5 * USD } });
  filter.use('ai_filter', visitor('v1'), 200_000_000);
  assert.equal(filter.refused('ai_filter', reader('open')), 'share');
  filter.use('ai_filter', reader('trial'), 150_000_000);
  assert.equal(filter.refused('ai_filter', reader('trial')), 'share');
  filter.use('ai_filter', reader('paid'), 150_000_000);
  assert.equal(filter.refused('ai_filter', reader('paid')), 'day');
});

test('readers can never use the 0.15 USD held back for the Wire, and Wire spend within it costs them nothing', (t) => {
  const s = day(t);
  s.use('company_resolution', reader('paid'), 600_000_000);
  assert.equal(s.refused('search_intent', reader('paid'), 550_000_001), 'day');
  s.use('search_intent', reader('paid'), 550_000_000);
  assert.equal(s.refused('search_intent', reader('paid')), 'day');
  assert.equal(s.refused('search_intent', null), 'day', 'work for no reader leaves it too');
  assert.deepEqual(s.ledger.status('typesafe', 'search_intent'), { available: false, reason: 'budget_exhausted' });
  assert.equal(s.ledger.status('typesafe', 'hiring_wire').available, true);
  s.use('hiring_wire', null, 150_000_000);
  assert.equal(s.refused('hiring_wire', null), 'day');

  const first = day(t);
  first.use('hiring_wire', null, 150_000_000);
  first.use('company_resolution', reader('paid'), 600_000_000);
  assert.equal(first.refused('search_intent', reader('paid'), 550_000_000), null);
  // Beyond its part, the Wire takes room that readers without paid access have left.
  first.use('hiring_wire', null, 350_000_000);
  assert.equal(first.refused('hiring_wire', null), 'workload');
  assert.equal(first.refused('search_intent', reader('paid'), 200_000_001), 'day');
  assert.equal(first.refused('search_intent', reader('paid'), 200_000_000), null);
  assert.throws(() => createSpendLedger({ db: s.db, limits: { typesafe: { ...shared, heldBackDailyNanodollars: { hiring_wire: shared.dailyNanodollars } } } }), TypeError);
});

test('Wire spend beyond its part shrinks the free shares and never takes the paid part, in either order', (t) => {
  // 0.35 USD beyond leaves 0.80 USD to share: 0.32 open, 0.56 with free weeks, and 0.24 for paid readers.
  const wire = day(t);
  wire.use('hiring_wire', null, 500_000_000);
  assert.equal(wire.refused('search_intent', reader('open'), 320_000_001), 'share');
  wire.use('search_intent', reader('open'), 320_000_000);
  wire.use('search_intent', reader('trial'), 240_000_000);
  assert.equal(wire.refused('search_intent', reader('trial')), 'share');
  assert.equal(wire.refused('search_intent', reader('paid'), 240_000_000), null);

  // With the free shares used up first, the Wire has its own part and no more.
  const free = day(t);
  free.use('search_intent', reader('open'), 400_000_000); free.use('search_intent', reader('trial'), 300_000_000);
  free.use('company_resolution', reader('trial'), 105_000_000);
  free.use('hiring_wire', null, 150_000_000);
  assert.equal(free.refused('hiring_wire', null), 'day');
  assert.equal(free.refused('company_resolution', reader('paid'), 345_000_000), null, 'the paid 30 % is whole');

  // In between, it takes exactly what keeps 30 % of the rest for paid readers: 0.56 USD of free use allows 0.35 beyond.
  const between = day(t);
  between.use('search_intent', reader('open'), 400_000_000); between.use('search_intent', reader('trial'), 160_000_001);
  assert.equal(between.refused('hiring_wire', null, 500_000_000), 'day');
  assert.equal(between.refused('hiring_wire', null, 499_999_000), null);
});

test('over 40 days free readers use at most 40 % and 70 % of the rolling month, and paid readers always have the rest', (t) => {
  const generous = { ...limits, visitorDailyNanodollars: 0.5 * USD, accountDailyNanodollars: 0.5 * USD }, step = 10_000_000;
  const s = day(t, { at: '2026-01-01T12:00:00Z', providerLimits: generous });
  const fill = (tier) => { let used = 0; while (!s.refused('ai_filter', reader(tier), step)) { s.use('ai_filter', reader(tier), step); used += step; } return used; };
  const open = [], trial = [], reasons = new Set();
  const window = (days) => days.slice(-MONTH_WINDOW_DAYS).reduce((sum, n) => sum + n, 0);
  for (let n = 0; n < 40; n++) {
    open.push(fill('open')); reasons.add(s.refused('ai_filter', reader('open'), step));
    trial.push(fill('trial'));
    assert.ok(window(open) <= 1.8 * USD, `day ${n}: open`); assert.ok(window(open) + window(trial) <= 3.15 * USD, `day ${n}: open and trial`);
    assert.equal(s.refused('ai_filter', reader('paid'), 0.15 * USD), null, `day ${n}: a paid reader has the last 30 %`);
    s.advance(86_400_000);
  }
  assert.deepEqual([...reasons], ['share', 'share_month']);
  assert.equal(open[9], 0, 'nine days of 0.20 USD use the 1.80 USD up');
  assert.equal(open[31], 0); assert.equal(open[32], 0.2 * USD, 'the first day has left the window');

  // Paid readers who use the month up are refused by the month itself, and so is everyone else.
  const paid = day(t, { at: '2026-01-01T12:00:00Z', providerLimits: generous });
  for (let n = 0; n < 9; n++) { paid.use('ai_filter', reader('paid'), 0.5 * USD); paid.advance(86_400_000); }
  assert.equal(paid.refused('ai_filter', reader('paid')), 'month'); assert.equal(paid.refused('ai_filter', reader('open')), 'month');
});

test('the month keeps the Wire’s part and the paid part whole, whoever spends first', (t) => {
  // 4.8 USD of the 40 USD are held back for 32 days; the shares are taken from the other 35.2.
  const s = day(t, { at: '2026-01-01T12:00:00Z', providerLimits: { ...limits, dailyNanodollars: 40 * USD, heldBackDailyNanodollars: { hiring_wire: 0.15 * USD },
    workloadDailyNanodollars: { hiring_wire: 20 * USD }, visitorDailyNanodollars: 40 * USD, accountDailyNanodollars: 40 * USD, monthlyNanodollars: 40 * USD } });
  s.use('search_intent', reader('open'), 14.08 * USD); assert.equal(s.refused('search_intent', reader('open')), 'share_month');
  s.use('search_intent', reader('trial'), 10.56 * USD); assert.equal(s.refused('search_intent', reader('trial')), 'share_month');
  s.advance(86_400_000);
  s.use('hiring_wire', null, 4.8 * USD); assert.equal(s.refused('hiring_wire', null), 'month');
  assert.equal(s.refused('search_intent', reader('paid'), 10.56 * USD), null);
});

test('a task that has ended reserves nothing, so a deleted reader gets no new rows', (t) => {
  const s = setup(t); let live = true;
  const subject = { scope: 'account', id: 'gone', tier: 'open', live: () => live };
  s.ledger.settle(s.reserve(1000, subject).id, 0);
  s.ledger.deleteOwner('gone'); live = false;
  assert.throws(() => s.reserve(1000, subject), { code: 'task_ended' });
  assert.equal(s.db.prepare("SELECT count(*) AS n FROM justup_model_spend WHERE scope_key='gone'").get().n, 0);
  assert.throws(() => s.reserve(1000, { ...subject, live: true }), { code: 'invalid_request' });
});

test('every share is free again at 00:00 UTC and not before', (t) => {
  const s = day(t, { at: '2026-03-10T12:00:00Z' });
  s.use('search_intent', reader('open'), 400_000_000); s.use('search_intent', reader('trial'), 300_000_000);
  s.set('2026-03-10T23:59:59.999Z');
  assert.equal(s.refused('search_intent', visitor('v1')), 'share'); assert.equal(s.refused('search_intent', reader('trial')), 'share');
  s.set('2026-03-11T00:00:00Z');
  assert.equal(s.refused('search_intent', visitor('v1'), 400_000_000), null); assert.equal(s.refused('search_intent', reader('trial'), 700_000_000), null);
});

test('settling below a reservation returns the unused room to the share it came from, also after deletion', (t) => {
  const s = day(t);
  const open = s.use('search_intent', visitor('v1'), 400_000_000), trial = s.use('search_intent', reader('trial'), 300_000_000);
  assert.equal(s.refused('search_intent', visitor('v2')), 'share');
  s.db.exec('BEGIN'); s.ledger.deleteOwner('v1'); s.db.exec('COMMIT');
  s.ledger.settle(open.id, 100_000_000);
  assert.equal(s.refused('search_intent', visitor('v2'), 300_000_001), 'share');
  assert.equal(s.refused('search_intent', visitor('v2'), 300_000_000), null);
  s.ledger.settle(trial.id, 0);
  assert.equal(s.refused('search_intent', reader('trial'), 600_000_001), 'share');
  assert.equal(s.refused('search_intent', reader('trial'), 600_000_000), null);
  // Deleting an owner neither returns spend nor leaves its rows.
  assert.equal(s.db.prepare("SELECT count(*) AS n FROM justup_model_spend WHERE scope_key='v1'").get().n, 0);
});

test('a ledger from before the reader shares keeps its visitor spend as open spend', (t) => {
  const s = setup(t);
  s.reserve(100_000_000, reader('open'));
  s.db.exec(`UPDATE justup_model_spend SET scope='visitor_pool' WHERE scope='open';
    ALTER TABLE justup_model_spend_reservations ADD COLUMN pooled INTEGER NOT NULL DEFAULT 0 CHECK(pooled IN (0,1));
    UPDATE justup_model_spend_reservations SET pooled=1; ALTER TABLE justup_model_spend_reservations DROP COLUMN tier;`);
  const ledger = createSpendLedger({ db: s.db, limits: { typesafe: limits }, now: () => Date.parse('2026-03-10T12:00:00Z') });
  const open = () => ({ ...s.db.prepare("SELECT reserved_nano AS reserved, settled_nano AS settled FROM justup_model_spend WHERE scope='open'").get() });
  assert.deepEqual(open(), { reserved: 100_000_000, settled: 0 });
  ledger.settle(s.db.prepare('SELECT id FROM justup_model_spend_reservations').get().id, 30_000_000);
  assert.deepEqual(open(), { reserved: 0, settled: 30_000_000 });
});
