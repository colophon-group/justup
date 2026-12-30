// Spend ledger limits, UTC windows, settlement, halts, owner deletion and
// cross-connection reservation races, on SQLite files and in memory.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { copyFileSync, mkdtempSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { geminiHarnessReservation, readModelLimits, WORKLOADS } from './gemini.mjs';
import { largestCompanyReservation } from './company-resolution.mjs';
import { JEV_MAX_RESERVATION_NANODOLLARS, readJevLimits } from './jev.mjs';
import { createOpeningReader, settlePlusSale } from './plus-sales.mjs';
import { applySchema } from './schema.mjs';
import { createSpendLedger, spendSubject, utcDay, MONTH_WINDOW_DAYS } from './spend-ledger.mjs';
import { ensureAccount, ensureOwner } from './fixtures/owners.mjs';

const USD = 1_000_000_000;
const limits = { monthlyNanodollars: 4.5 * USD, dailyNanodollars: 0.5 * USD, visitorDailyNanodollars: 0.05 * USD, accountDailyNanodollars: 0.25 * USD };
function setup(t, { at = '2026-03-10T12:00:00Z', providerLimits = limits, openedAt = () => 0 } = {}) {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close()); applySchema(db);
  let time = Date.parse(at);
  const ledger = createSpendLedger({ db, limits: { typesafe: providerLimits }, now: () => time, openedAt });
  const reserve = (amountNanodollars, subject = null) => {
    if (subject?.id) ensureOwner(db, subject.id);
    return ledger.reserve({ provider: 'typesafe', workload: 'ai_filter', subject, amountNanodollars });
  };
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
  assert.deepEqual(s.ledger.status('typesafe'), { available: false, reason: 'budget_halted', scope: 'halt' });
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
  assert.deepEqual(s.ledger.status('typesafe'), { available: false, reason: 'budget_exhausted', scope: 'day' });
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
  assert.deepEqual(m.ledger.status('typesafe'), { available: false, reason: 'budget_exhausted', scope: 'month' });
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
  s.db.prepare('DELETE FROM justup_owners WHERE id=?').run('deleted-account');
  s.ledger.settle(inFlight.id, 1500);
  assert.equal(s.db.prepare("SELECT count(*) AS n FROM justup_model_spend WHERE scope<>'app'").get().n, 0);
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM justup_model_spend_reservations WHERE owner_id IS NOT NULL').get().n, 0);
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

test('limits must be positive, the day within the month, each cap within the day, and openedAt is required with limits', (t) => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close()); applySchema(db);
  for (const bad of [{ ...limits, dailyNanodollars: limits.monthlyNanodollars + 1 }, { ...limits, visitorDailyNanodollars: limits.dailyNanodollars + 1 },
    { ...limits, accountDailyNanodollars: 0 }, { ...limits, monthlyNanodollars: 1.5 }, { ...limits, extra: 1 }]) {
    assert.throws(() => createSpendLedger({ db, limits: { typesafe: bad }, openedAt: () => null }), /Invalid spend limits/);
  }
  assert.throws(() => createSpendLedger({ db, limits: { typesafe: limits } }), /opening-date reader is required/);
  const keyless = createSpendLedger({ db });
  assert.deepEqual(keyless.status('typesafe'), { available: false, reason: 'budget_unavailable' });
  assert.throws(() => keyless.reserve({ provider: 'typesafe', workload: 'ai_filter', amountNanodollars: 1 }), { code: 'budget_unavailable' });
});

for (const [name, subject, limit] of [['the limit', null, limits.dailyNanodollars], ['a reader share', { scope: 'account', id: 'a', tier: 'open' }, 0.2 * USD]]) test(`concurrent reservations from separate connections cannot overshoot ${name}`, async (t) => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'justup-spend-ledger-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'ledger.sqlite');
  const setupDb = new DatabaseSync(path); setupDb.exec('PRAGMA journal_mode=WAL'); applySchema(setupDb); createSpendLedger({ db: setupDb });
  for (let i = 0; i < 64; i++) ensureOwner(setupDb, `reader-${i}`);
  setupDb.close();
  const source = `
    const { workerData, parentPort } = require('node:worker_threads');
    const { DatabaseSync } = require('node:sqlite');
    import(workerData.module).then(({ createSpendLedger }) => {
      const db = new DatabaseSync(workerData.path); db.exec('PRAGMA busy_timeout=10000');
      const ledger = createSpendLedger({ db, limits: { typesafe: workerData.limits }, now: () => workerData.at, openedAt: () => 0 });
      let reserved = 0;
      for (;;) {
        try { ledger.reserve({ provider: 'typesafe', workload: 'ai_filter', subject: workerData.subject && { ...workerData.subject, id: 'reader-' + reserved }, amountNanodollars: workerData.amount }); reserved++; }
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
  assert.deepEqual(s.ledger.status('typesafe', 'search_intent'), { available: false, reason: 'budget_exhausted', scope: 'workload' });
  assert.equal(s.ledger.status('typesafe').available, true);
  assert.throws(() => createSpendLedger({ db: s.db, limits: { typesafe: { ...limits, workloadDailyNanodollars: { search_intent: USD } } }, openedAt: () => 0 }), TypeError, 'a workload limit above the day is refused');
});

const reader = (tier, id = `${tier}-reader`) => ({ scope: 'account', id, tier });
const visitor = (id) => ({ scope: 'visitor', id });
// A day of 1.30 USD with 0.15 held back for the Wire, and no per-reader limit in the way.
const shared = { monthlyNanodollars: 40 * USD, dailyNanodollars: 1_300_000_000, visitorDailyNanodollars: 1_300_000_000, accountDailyNanodollars: 1_300_000_000,
  heldBackDailyNanodollars: { hiring_wire: 150_000_000 }, workloadDailyNanodollars: { search_intent: USD, hiring_wire: 500_000_000, company_resolution: 600_000_000 } };
function day(t, options = {}) {
  const s = setup(t, { providerLimits: shared, ...options });
  const input = (workload, subject, amountNanodollars) => ({ provider: 'typesafe', workload, subject, amountNanodollars });
  const use = (workload, subject, amountNanodollars) => {
    if (subject?.id) ensureOwner(s.db, subject.id);
    return s.ledger.reserve(input(workload, subject, amountNanodollars));
  };
  // The limit that would refuse, by the read-only check and by reserve alike.
  const refused = (workload, subject, amountNanodollars = 1) => {
    const scope = s.ledger.check(input(workload, subject, amountNanodollars))?.scope ?? null;
    if (scope) assert.throws(() => use(workload, subject, amountNanodollars), { code: 'budget_exhausted', scope });
    return scope;
  };
  return { ...s, use, refused };
}

test('a spend subject takes its tier from current access, every free account is trial, and anything unclear is open', () => {
  const account = (access) => spendSubject('a', { account: { id: 'a' }, access }).tier;
  assert.equal(account({ kind: 'free', fullAccess: true, legacy: false }), 'trial');
  assert.equal(account({ kind: 'free', fullAccess: true, legacy: true }), 'trial', 'every kind: free account counts as trial');
  for (const kind of ['paid', 'cancelled', 'past_due']) assert.equal(account({ kind, fullAccess: true }), 'paid', kind);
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
  assert.deepEqual(s.ledger.status('typesafe', 'search_intent'), { available: false, reason: 'budget_exhausted', scope: 'day' });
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
  assert.throws(() => createSpendLedger({ db: s.db, limits: { typesafe: { ...shared, heldBackDailyNanodollars: { hiring_wire: shared.dailyNanodollars } } }, openedAt: () => 0 }), TypeError);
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
  const fill = (tier) => { let used = 0; while (!s.refused('ai_filter', reader(tier, `${tier}-${used}`), step)) { s.use('ai_filter', reader(tier, `${tier}-${used}`), step); used += step; } return used; };
  const open = [], trial = [], reasons = new Set();
  const window = (days) => days.slice(-MONTH_WINDOW_DAYS).reduce((sum, n) => sum + n, 0);
  for (let n = 0; n < 40; n++) {
    open.push(fill('open')); reasons.add(s.refused('ai_filter', reader('open', 'another'), step));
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
  const month = { ...limits, dailyNanodollars: 40 * USD, heldBackDailyNanodollars: { hiring_wire: 0.15 * USD },
    workloadDailyNanodollars: { hiring_wire: 20 * USD }, visitorDailyNanodollars: 40 * USD, accountDailyNanodollars: 40 * USD, monthlyNanodollars: 40 * USD };
  const s = day(t, { at: '2026-01-01T12:00:00Z', providerLimits: month });
  s.use('search_intent', reader('open'), 14.08 * USD); assert.equal(s.refused('search_intent', reader('open')), 'share_month');
  s.use('search_intent', reader('trial'), 10.56 * USD); assert.equal(s.refused('search_intent', reader('trial')), 'share_month');
  s.advance(86_400_000);
  s.use('hiring_wire', null, 4.8 * USD); assert.equal(s.refused('hiring_wire', null), 'month');
  assert.equal(s.refused('search_intent', reader('paid'), 10.56 * USD), null);

  // Paid readers may use all the free readers leave, and stop where the Wire's part begins.
  const paid = day(t, { at: '2026-01-01T12:00:00Z', providerLimits: month });
  paid.use('search_intent', reader('paid'), 35.2 * USD);
  for (const subject of [reader('paid'), reader('trial'), reader('open'), null]) assert.equal(paid.refused('search_intent', subject), 'month');
  assert.equal(paid.ledger.status('typesafe', 'hiring_wire').available, true);
  paid.use('hiring_wire', null, 4.8 * USD); assert.equal(paid.refused('hiring_wire', null), 'month');
  assert.throws(() => createSpendLedger({ db: s.db, limits: { typesafe: { ...month, monthlyNanodollars: 4.8 * USD, dailyNanodollars: USD, workloadDailyNanodollars: {}, visitorDailyNanodollars: USD, accountDailyNanodollars: USD } }, openedAt: () => 0 }), TypeError);
});

test('32 days at the daily limits leave the Wire its 0.15 USD on every day', (t) => {
  const s = day(t, { at: '2026-01-01T12:00:00Z' });
  let readers = 0;
  for (let n = 0; n < 40; n++) {
    for (const workload of ['company_resolution', 'search_intent']) while (!s.refused(workload, reader('paid'), 50_000_000)) { s.use(workload, reader('paid'), 50_000_000); if (n < MONTH_WINDOW_DAYS) readers += 50_000_000; }
    assert.equal(s.refused('hiring_wire', null, 150_000_000), null, `day ${n}`); s.use('hiring_wire', null, 150_000_000);
    s.advance(86_400_000);
  }
  assert.equal(readers, 35.2 * USD);
});

// The assumed cost of one request of each kind: what it reserves and what it settles at.
const KINDS = { search: { limits: readModelLimits({}), workload: 'search_intent', reserved: 5_000_000, cost: 5_000_000 },
  lookup: { limits: readModelLimits({}), workload: 'company_resolution', reserved: largestCompanyReservation({ reservation: geminiHarnessReservation, model: WORKLOADS.company_resolution.model }), cost: 20_000_000 },
  batch: { limits: readJevLimits({}), workload: 'ai_filter', reserved: JEV_MAX_RESERVATION_NANODOLLARS, cost: 1_000_000 } };
function useUp(s, kind, subject) {
  let requests = 0;
  while (!s.refused(kind.workload, subject, kind.reserved)) { s.ledger.settle(s.use(kind.workload, subject, kind.reserved).id, kind.cost); requests++; }
  return { requests, scope: s.refused(kind.workload, subject, kind.reserved) };
}
for (const [name, open, trial, visitors] of [['search', 20, 35, 10], ['lookup', 3, 6, null], ['batch', 50, 88, 48]]) {
  const kind = KINDS[name];
  test(`with the default limits one reader can do something useful and never ends the ${name} for the others`, (t) => {
    for (const [tier, requests] of [['open', open], ['trial', trial]]) {
      const s = day(t, { providerLimits: kind.limits });
      assert.deepEqual(useUp(s, kind, reader(tier)), { requests, scope: 'account' });
      for (const other of ['open', 'trial', 'paid']) assert.equal(s.refused(kind.workload, reader(other, 'other'), kind.reserved), null, `${tier}, then ${other}`);
      s.advance(86_400_000); assert.equal(s.refused(kind.workload, reader(tier), kind.reserved), null, 'the next day');
    }
    if (visitors === null) return;
    const s = day(t, { providerLimits: kind.limits });
    for (let n = 1; n <= 3; n++) assert.deepEqual(useUp(s, kind, visitor(`browser-${n}`)), { requests: visitors, scope: 'visitor' });
    assert.equal(s.refused(kind.workload, visitor('other'), kind.reserved), null, 'three browsers of one person leave room for another reader');
  });
}

test('a used-up part stops one kind of work only, and paid readers have no such part', (t) => {
  const s = day(t, { providerLimits: { ...shared, accountDailyNanodollars: 250_000_000 } });
  s.use('company_resolution', reader('open'), 60_000_000);
  assert.equal(s.refused('company_resolution', reader('open')), 'account'); assert.equal(s.refused('search_intent', reader('open')), null);
  s.use('company_resolution', reader('paid'), 249_999_999); assert.equal(s.refused('company_resolution', reader('paid')), null);
  s.use('company_resolution', reader('paid'), 1); assert.equal(s.refused('company_resolution', reader('paid')), 'account');
});

test('a task that has ended reserves nothing, so a deleted reader gets no new rows', (t) => {
  const s = setup(t); let live = true;
  const subject = { scope: 'account', id: 'gone', tier: 'open', live: () => live };
  s.ledger.settle(s.reserve(1000, subject).id, 0);
  s.db.prepare('DELETE FROM justup_owners WHERE id=?').run('gone'); live = false;
  assert.throws(() => s.ledger.reserve({ provider: 'typesafe', workload: 'ai_filter', subject, amountNanodollars: 1000 }), { code: 'task_ended' });
  assert.equal(s.db.prepare("SELECT count(*) AS n FROM justup_model_spend WHERE owner_id='gone'").get().n, 0);
  assert.throws(() => s.ledger.reserve({ provider: 'typesafe', workload: 'ai_filter', subject: { ...subject, live: true }, amountNanodollars: 1000 }), { code: 'invalid_request' });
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
  s.db.exec('BEGIN'); s.db.prepare('DELETE FROM justup_owners WHERE id=?').run('v1'); s.db.exec('COMMIT');
  s.ledger.settle(open.id, 100_000_000);
  assert.equal(s.refused('search_intent', visitor('v2'), 300_000_001), 'share');
  assert.equal(s.refused('search_intent', visitor('v2'), 300_000_000), null);
  s.ledger.settle(trial.id, 0);
  assert.equal(s.refused('search_intent', reader('trial'), 600_000_001), 'share');
  assert.equal(s.refused('search_intent', reader('trial'), 600_000_000), null);
  // Deleting an owner neither returns spend nor leaves its rows.
  assert.equal(s.db.prepare("SELECT count(*) AS n FROM justup_model_spend WHERE owner_id='v1'").get().n, 0);
});

// The AI filter's limits, whose day follows the month. Every batch settles at the cost of the model
// table: nine postings of about 4,300 characters.
const paced = readJevLimits({}), BATCH = 4_000_000, MONTH = MONTH_WINDOW_DAYS, LEAST = Math.floor((4.5 * USD - 0.5 * USD) / (MONTH - 1));
function filter(t, { path = ':memory:', openingTime = 0, openedAt = () => openingTime, at = '2026-03-10T00:00:00Z' } = {}) {
  let db, ledger, time = Date.parse(at), initialized = false;
  const open = () => { db = new DatabaseSync(path); if (!initialized) { applySchema(db); initialized = true; } ledger = createSpendLedger({ db, limits: { typesafe: paced }, now: () => time, openedAt }); };
  open(); t.after(() => db.close());
  const request = (subject) => ({ provider: 'typesafe', workload: 'ai_filter', subject, amountNanodollars: BATCH });
  const refused = (subject) => ledger.check(request(subject))?.scope ?? null;
  // Spends up to `most`, by as many readers of one kind as it takes, and returns the sum and the refusal that ended it.
  function spend(kind, most = Infinity) {
    let sum = 0;
    for (let n = 0; ; n++) {
      const subject = kind === 'visitor' ? { scope: 'visitor', id: `v${n}` } : { scope: 'account', id: `a${n}`, tier: kind };
      ensureOwner(db, subject.id);
      let scope;
      while (sum < most && !(scope = refused(subject))) { ledger.settle(ledger.reserve(request(subject)).id, BATCH); sum += BATCH; }
      if (sum >= most || !['visitor', 'account'].includes(scope)) return { sum, scope: scope ?? null };
    }
  }
  const reserve = (subject) => { if (subject?.id) ensureOwner(db, subject.id); return ledger.settle(ledger.reserve(request(subject)).id, BATCH); };
  return { spend, refused, reserve, nextDay: () => { time += 86_400_000; }, advance: (ms) => { time += ms; }, close: () => db.close(), open, restart: () => { db.close(); open(); } };
}
const windows = (days) => days.map((_, n) => days.slice(Math.max(0, n - MONTH + 1), n + 1).reduce((sum, value) => sum + value, 0));

for (const [name, kind, openingTime, share, scope] of [['paid readers', 'paid', 0, 100, 'day'], ['readers in a free week', 'trial', 0, 70, 'share'], ['visitors', 'visitor', 0, 40, 'share'],
  ['accounts before Plus is on sale', 'trial', null, 100, 'day'], ['visitors before Plus is on sale', 'visitor', null, 40, 'visitors']]) {
  test(`70 days in full use by ${name} leave no day without checks, use the whole month and are refused until tomorrow only`, (t) => {
    const s = filter(t, { openingTime }), days = [], scopes = new Set();
    for (let n = 0; n < 70; n++) { const used = s.spend(kind); days.push(used.sum); scopes.add(used.scope); s.nextDay(); }
    const least = LEAST * share / 100 - 2 * BATCH, sums = windows(days);
    assert(days.every((sum) => sum >= least && sum <= 0.5 * USD * share / 100), days.join(' '));
    assert(sums.every((sum) => sum <= 4.5 * USD * share / 100));
    assert(sums[MONTH - 1] > 4.5 * USD * share / 100 - MONTH * 2 * BATCH, 'the month is used, not only kept');
    assert.deepEqual([...scopes], [scope]);
  });
}

test('a month without room tomorrow either is named, for a share and for everyone', (t) => {
  const s = day(t, { providerLimits: { ...limits, monthlyNanodollars: 9 * USD, dailyNanodollars: USD, accountDailyNanodollars: USD } });
  // 0.695 USD a day by free-week readers, 3.475 USD in five days. Then the limits are lowered.
  for (let n = 0; n < 5; n++) { for (const id of ['a', 'b', 'c', 'd', 'e']) s.use('ai_filter', reader('trial', id), 139_000_000); s.advance(86_400_000); }
  const refusedUnder = (monthlyNanodollars, tier) => createSpendLedger({ db: s.db, limits: { typesafe: { ...paced, monthlyNanodollars } }, now: () => Date.parse('2026-03-15T12:00:00Z'), openedAt: () => 0 })
    .check({ provider: 'typesafe', workload: 'ai_filter', subject: reader(tier, 'z'), amountNanodollars: BATCH })?.scope ?? null;
  assert.equal(refusedUnder(4 * USD, 'trial'), 'share_month'); assert.equal(refusedUnder(4 * USD, 'paid'), null);
  assert.equal(refusedUnder(3 * USD, 'trial'), 'month'); assert.equal(refusedUnder(3 * USD, 'paid'), 'month');
});

test('one paid account gets half of a day at most, and its own limit on a large one', (t) => {
  const s = filter(t), one = { scope: 'account', id: 'one', tier: 'paid' };
  const alone = () => { let sum = 0; while (!s.refused(one)) { s.reserve(one); sum += BATCH; } assert.equal(s.refused(one), 'account'); return sum; };
  assert(alone() > 0.25 * USD - BATCH); s.spend('paid'); s.nextDay();
  const usual = alone(); assert(usual <= LEAST / 2 && usual > LEAST / 2 - 2 * BATCH, `${usual}`);
  assert.equal(s.refused({ ...one, id: 'other' }), null);
});

test('a quiet week pays for one busy day, and every day after it still has checks', (t) => {
  const s = filter(t), days = [];
  for (let n = 0; n < 40; n++) { days.push(s.spend('paid').sum); s.nextDay(); }
  for (let n = 0; n < 7; n++) { days.push(s.spend('paid', 10 * BATCH).sum); s.nextDay(); }
  const busy = s.spend('paid'); days.push(busy.sum); s.nextDay();
  assert.equal(busy.scope, 'day'); assert(busy.sum > 3 * LEAST, `${busy.sum}`);
  for (let n = 0; n < 40; n++) { days.push(s.spend('paid').sum); s.nextDay(); }
  assert(days.slice(48).every((sum) => sum >= LEAST - 2 * BATCH)); assert(windows(days).every((sum) => sum <= 4.5 * USD));
});

test('a restart changes nothing, and a restored database counts what it holds', (t) => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'justup-paced-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'spend.db'), backup = join(dir, 'backup.db');
  const s = filter(t, { path }), days = [];
  for (let n = 0; n < 45; n++) {
    let sum = s.spend('visitor', 20 * BATCH).sum; s.restart(); sum += s.spend('visitor').sum;
    if (n === 10) { s.close(); copyFileSync(path, backup); s.open(); }
    // The spend of days 11 and 12 is not in the backup.
    if (n === 12) { s.close(); copyFileSync(backup, path); s.open(); }
    else assert.notEqual(s.refused({ scope: 'visitor', id: 'other' }), null, 'nothing more after a restart');
    days.push(sum); s.nextDay();
  }
  assert(days.every((sum) => sum >= LEAST * 0.4 - 2 * BATCH), days.join(' '));
});

test('before Plus is on sale accounts may use what visitors leave, and no refusal is named after a free share', (t) => {
  const s = filter(t, { openingTime: null });
  const visitors = s.spend('visitor'); assert.equal(visitors.scope, 'visitors'); assert.equal(visitors.sum, 0.2 * USD);
  const accounts = s.spend('trial'); assert.equal(accounts.scope, 'day'); assert.equal(accounts.sum, 0.3 * USD);
  const one = filter(t, { openingTime: null }), accountReader = { scope: 'account', id: 'a0', tier: 'trial' };
  one.spend('trial', 0.125 * USD); assert.equal(one.refused(accountReader), 'account', 'a quarter of the day'); assert.equal(one.refused({ ...accountReader, id: 'a1' }), null);
});

test('before Plus is on sale the visitors’ used-up part of the month is named as theirs, and accounts go on', (t) => {
  const month = { ...limits, monthlyNanodollars: 10 * USD, dailyNanodollars: 10 * USD, visitorDailyNanodollars: 10 * USD, accountDailyNanodollars: 10 * USD };
  const db = new DatabaseSync(':memory:'); t.after(() => db.close()); applySchema(db);
  const ledger = createSpendLedger({ db, limits: { typesafe: month }, now: () => Date.parse('2026-03-10T12:00:00Z'), openedAt: () => null });
  const request = (subject, amountNanodollars = BATCH) => ({ provider: 'typesafe', workload: 'search_intent', subject, amountNanodollars });
  const scope = (subject) => ledger.check(request(subject))?.scope ?? null;
  ensureOwner(db, 'one', 'paid-reader');
  ledger.reserve(request({ scope: 'visitor', id: 'one' }, 4 * USD));
  assert.equal(scope({ scope: 'visitor', id: 'two' }), 'visitors_month'); assert.equal(scope(reader('open')), null);
  ledger.reserve(request(reader('paid'), 6 * USD));
  assert.equal(scope({ scope: 'visitor', id: 'two' }), 'month'); assert.equal(scope(reader('open')), 'month');
});

test('when Plus goes on sale in the middle of a day, the free share starts empty and the day’s limit holds', (t) => {
  const at = '2026-03-10T00:00:00Z', s = filter(t, { at, openingTime: Date.parse(at) + 40 * 86_400_000 + 43_200_000 });
  for (let n = 0; n < 40; n++) { s.spend('trial'); s.nextDay(); }
  const before = s.spend('trial', 8 * BATCH); assert.equal(before.sum, 8 * BATCH);
  s.advance(43_200_000);
  const after = s.spend('trial'); assert.equal(after.scope, 'share'); assert(after.sum >= LEAST * 0.7 - 2 * BATCH);
  const paid = s.spend('paid'); assert.equal(paid.scope, 'day'); assert(before.sum + after.sum + paid.sum >= LEAST - 2 * BATCH);
  s.nextDay(); assert(s.spend('trial').sum >= LEAST * 0.7 - 2 * BATCH, 'use before the sale does not close the first free weeks');
});

test('an opening date stored after the ledger was created counts from then on', (t) => {
  let stored = null; const s = filter(t, { openedAt: () => stored }), at = Date.parse('2026-03-10T00:00:00Z');
  assert.equal(s.spend('visitor').scope, 'visitors');
  stored = at + 3_600_000; assert.equal(s.refused({ scope: 'visitor', id: 'other' }), 'visitors', 'not open yet');
  s.advance(3_600_000); assert.equal(s.refused({ scope: 'visitor', id: 'other' }), 'share');
});

test('API and runner ledgers sharing one database switch to shares when Plus opens while both run, and ignore on_sale=0 or future dates', (t) => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'justup-opening-live-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'app.sqlite');
  const apiDb = new DatabaseSync(path); apiDb.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000'); applySchema(apiDb); t.after(() => apiDb.close());
  const runnerDb = new DatabaseSync(path); runnerDb.exec('PRAGMA busy_timeout=5000'); t.after(() => runnerDb.close());
  let time = Date.parse('2026-06-01T10:00:00Z');
  const modelLimits = shared;
  const apiLedger = createSpendLedger({ db: apiDb, limits: { gemini: modelLimits }, now: () => time, openedAt: createOpeningReader(apiDb) });
  const runnerLedger = createSpendLedger({ db: runnerDb, limits: { gemini: modelLimits }, now: () => time, openedAt: createOpeningReader(runnerDb) });
  const check = (subject, amountNanodollars = 1) => apiLedger.check({ provider: 'gemini', workload: 'search_intent', subject, amountNanodollars })?.scope ?? null;
  const spend = (subject, amountNanodollars) => { if (subject?.id) ensureOwner(runnerDb, subject.id); return runnerLedger.reserve({ provider: 'gemini', workload: 'search_intent', subject, amountNanodollars }); };

  // Before opening: a visitor stops at 40 %, while an account passes 40 % and 70 % of the workload.
  spend(visitor('v1'), 400_000_000);
  assert.equal(check(visitor('v2')), 'visitors');
  spend(reader('trial', 'a1'), 200_000_000);
  spend(reader('trial', 'a2'), 200_000_000);
  // Total spent is 800M (> 70 % of 1.00 USD), yet another account still passes before opening.
  assert.equal(check(reader('open', 'a3'), 100_000_000), null);

  // Planning an opening with on_sale=0 changes nothing for either process.
  settlePlusSale({ db: apiDb, config: { plusOpenedAt: '2026-06-01T12:00:00Z', plusOnSale: false }, now: () => time });
  assert.equal(check(visitor('v2')), 'visitors');
  assert.equal(check(reader('open', 'a3'), 100_000_000), null);

  // Putting Plus on sale for a future date still ahead changes nothing until that moment arrives.
  settlePlusSale({ db: apiDb, config: { plusOpenedAt: '2026-06-01T12:00:00Z', plusOnSale: true, stripeBilling: { mode: 'test' } }, now: () => time });
  assert.equal(check(visitor('v2')), 'visitors');
  assert.equal(check(reader('open', 'a3'), 100_000_000), null);

  // Once the opening time arrives while both processes are running, the next request is held to the share.
  time = Date.parse('2026-06-01T12:00:00Z');
  assert.equal(check(visitor('v2')), 'share');
  assert.equal(check(reader('open', 'a3'), 1), 'share');
  assert.throws(() => spend(reader('open', 'a3'), 1), { code: 'budget_exhausted', scope: 'share' });
  // Paid readers still have the remaining room.
  assert.equal(check(reader('paid', 'p1'), 200_000_000), null);
});

test('halts, replace and clearHalt still work on the changed ledger', (t) => {
  const s = setup(t); assert.deepEqual(s.ledger.halts(), []);
  s.ledger.halt('typesafe', 'provider_auth'); s.advance(1000); s.ledger.halt('typesafe', 'usage_overrun'); s.ledger.halt('gemini', 'provider_limit');
  assert.deepEqual(s.ledger.halts(), [{ provider: 'gemini', reason: 'provider_limit', since: '2026-03-10T12:00:01.000Z' }, { provider: 'typesafe', reason: 'provider_auth', since: '2026-03-10T12:00:00.000Z' }]);
  s.ledger.halt('typesafe', 'restored_database', { replace: true });
  assert.equal(s.ledger.clearHalt('typesafe', 'provider_auth').cleared, false);
  const cleared = s.ledger.clearHalt('typesafe', 'restored_database');
  assert.equal(cleared.cleared, true); assert.equal(cleared.reason, 'restored_database');
  assert.deepEqual(s.ledger.halts(), [{ provider: 'gemini', reason: 'provider_limit', since: '2026-03-10T12:00:01.000Z' }]);
});

const MAILBOX_KEY = 'mailbox-spend-key-'.repeat(3);

test('different spellings of one mailbox share one daily quarter-cap and account limit without storing plaintext addresses', (t) => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close()); applySchema(db);
  let time = Date.parse('2026-03-10T12:00:00Z');
  assert.throws(() => createSpendLedger({ db, mailboxKey: 'short' }), /Invalid mailbox key/);
  const ledger = createSpendLedger({ db, limits: { gemini: shared }, now: () => time, openedAt: () => 0, mailboxKey: MAILBOX_KEY });
  const req = (workload, subject, amountNanodollars = 1) => ({ provider: 'gemini', workload, subject, amountNanodollars });
  const check = (workload, subject, amountNanodollars = 1) => ledger.check(req(workload, subject, amountNanodollars))?.scope ?? null;

  assert.throws(() => ledger.check(req('search_intent', { scope: 'visitor', id: 'v1', email: 'alice@gmail.com' })), { code: 'invalid_request' });
  assert.throws(() => ledger.check(req('search_intent', { scope: 'account', id: 'a1', email: 'not-an-email' })), { code: 'invalid_request' });

  // Open tier: 40 % of 1.00 USD search_intent is 0.40 USD; one reader's quarter is 0.10 USD.
  const alice1 = spendSubject('acc-1', { account: { id: 'acc-1', email: 'Alice+one@gmail.com' }, access: { kind: 'expired', fullAccess: false } });
  const alice2 = spendSubject('acc-2', { account: { id: 'acc-2', email: 'a.l.i.c.e@googlemail.com' }, access: { kind: 'expired', fullAccess: false } });
  const bob = spendSubject('acc-3', { account: { id: 'acc-3', email: 'bob@gmail.com' }, access: { kind: 'expired', fullAccess: false } });
  ensureOwner(db, 'acc-1', 'acc-2', 'acc-3', 'p-1', 'p-2');
  ledger.settle(ledger.reserve(req('search_intent', alice1, 60_000_000)).id, 60_000_000);
  ledger.settle(ledger.reserve(req('search_intent', alice2, 40_000_000)).id, 40_000_000);
  assert.equal(check('search_intent', alice1), 'account');
  assert.equal(check('search_intent', alice2), 'account');
  assert.throws(() => ledger.reserve(req('search_intent', alice2, 1)), { code: 'budget_exhausted', scope: 'account' });
  assert.equal(check('search_intent', bob), null, 'another mailbox keeps its own quarter');

  // Proton variants (dots/underscores/hyphens and pm.me) also share one quarter (company_resolution: 40 % of 0.60 / 4 = 0.06 USD).
  const proton1 = spendSubject('p-1', { account: { id: 'p-1', email: 'foo@proton.me' }, access: { kind: 'expired', fullAccess: false } });
  const proton2 = spendSubject('p-2', { account: { id: 'p-2', email: 'f.o_o+tag@pm.me' }, access: { kind: 'expired', fullAccess: false } });
  ledger.settle(ledger.reserve(req('company_resolution', proton1, 60_000_000)).id, 60_000_000);
  assert.equal(check('company_resolution', proton2), 'account');

  // Plaintext addresses never appear anywhere in the spend tables.
  const dump = JSON.stringify([db.prepare('SELECT * FROM justup_model_spend').all(), db.prepare('SELECT * FROM justup_model_spend_reservations').all()]).toLowerCase();
  for (const text of ['alice', 'gmail', 'googlemail', 'proton', 'pm.me', 'foo']) assert.equal(dump.includes(text), false, text);
});

test('account deletion wipes account rows immediately while today’s mailbox spend persists until 00:00 UTC and is deleted on cleanup', (t) => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close()); applySchema(db);
  let time = Date.parse('2026-03-10T23:50:00Z');
  const ledger = createSpendLedger({ db, limits: { gemini: shared }, now: () => time, openedAt: () => 0, mailboxKey: MAILBOX_KEY });
  const req = (subject, amountNanodollars = 1) => ({ provider: 'gemini', workload: 'search_intent', subject, amountNanodollars });
  ensureAccount(db, 'acc-old', 'alice+1@gmail.com', 1);

  // auth_accounts provides the email even when subject omits it (as runner identity.principal does).
  const oldSubject = { scope: 'account', id: 'acc-old', tier: 'open' };
  ledger.settle(ledger.reserve(req(oldSubject, 40_000_000)).id, 40_000_000);
  const inFlight = ledger.reserve(req(oldSubject, 50_000_000));
  const orphan = ledger.reserve(req(oldSubject, 40_000_000));
  db.prepare('DELETE FROM justup_owners WHERE id=?').run('acc-old');

  // Account-id rows are gone immediately, and settling the in-flight reservation returns unused room to the mailbox without recreating account rows.
  assert.equal(db.prepare("SELECT count(*) AS n FROM justup_model_spend WHERE scope='account'").get().n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM justup_model_spend WHERE scope='mailbox'").get().n, 1);
  ledger.settle(inFlight.id, 10_000_000); // 40M + 10M settled + 40M still reserved = 90M (< 100M quarter)
  assert.equal(db.prepare("SELECT count(*) AS n FROM justup_model_spend WHERE scope='account'").get().n, 0);
  const dayKeyBefore = db.prepare("SELECT scope_key FROM justup_model_spend WHERE scope='mailbox'").get().scope_key;

  // Re-registering the same mailbox on the same UTC day sees the 90M already spent, so only 10M remains before hitting the 100M quarter cap.
  ensureAccount(db, 'acc-new', 'a.l.i.c.e+2@gmail.com', 1);
  const newSubject = { scope: 'account', id: 'acc-new', tier: 'open' };
  assert.equal(ledger.check(req(newSubject, 10_000_000)), null);
  ledger.settle(ledger.reserve(req(newSubject, 10_000_000)).id, 10_000_000);
  assert.equal(ledger.check(req(newSubject))?.scope, 'account');
  assert.throws(() => ledger.reserve(req(newSubject, 1)), { code: 'budget_exhausted', scope: 'account' });

  // Cleanup before 00:00 UTC keeps today's mailbox record.
  time = Date.parse('2026-03-10T23:59:59Z');
  ledger.cleanup();
  assert.equal(db.prepare("SELECT count(*) AS n FROM justup_model_spend WHERE scope='mailbox'").get().n, 1);

  // At 00:00 UTC, cleanup deletes the mailbox row completely and clears any orphaned reservation's mailbox_key, while app rows stay for 40 days.
  time = Date.parse('2026-03-11T00:00:00Z');
  ledger.cleanup();
  assert.equal(db.prepare("SELECT count(*) AS n FROM justup_model_spend WHERE scope='mailbox'").get().n, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM justup_model_spend_reservations WHERE mailbox_key IS NOT NULL').get().n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM justup_model_spend WHERE scope='app'").get().n, 1);
  // Late settlement of yesterday's orphaned reservation cannot recreate the deleted mailbox row.
  ledger.settle(orphan.id, 5_000_000);
  assert.equal(db.prepare("SELECT count(*) AS n FROM justup_model_spend WHERE scope='mailbox'").get().n, 0);

  // On the new UTC day, the mailbox gets a fresh daily share under an unlinkable day-salted hash.
  assert.equal(ledger.check(req(newSubject, 10_000_000)), null);
  ledger.settle(ledger.reserve(req(newSubject, 10_000_000)).id, 10_000_000);
  const dayKeyAfter = db.prepare("SELECT scope_key FROM justup_model_spend WHERE scope='mailbox'").get().scope_key;
  assert.notEqual(dayKeyAfter, dayKeyBefore, 'each UTC day uses an unlinkable hash');
});

test('a paid account hitting accountDailyNanodollars is held to that daily cap across email spellings and deletion until 00:00 UTC', (t) => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close()); applySchema(db);
  let time = Date.parse('2026-03-10T23:55:00Z');
  const ledger = createSpendLedger({ db, limits: { gemini: { ...shared, accountDailyNanodollars: 250_000_000 } }, now: () => time, openedAt: () => 0, mailboxKey: MAILBOX_KEY });
  const req = (workload, subject, amountNanodollars = 1) => ({ provider: 'gemini', workload, subject, amountNanodollars });
  const paid1 = spendSubject('paid-1', { account: { id: 'paid-1', email: 'alice+paid@gmail.com' }, access: { kind: 'paid', fullAccess: true } });
  const paid2 = spendSubject('paid-2', { account: { id: 'paid-2', email: 'a.l.i.c.e@googlemail.com' }, access: { kind: 'paid', fullAccess: true } });
  const paidReborn = spendSubject('paid-3', { account: { id: 'paid-3', email: 'alice@gmail.com' }, access: { kind: 'paid', fullAccess: true } });
  ensureOwner(db, 'paid-1', 'paid-2', 'paid-3');

  ledger.settle(ledger.reserve(req('search_intent', paid1, 150_000_000)).id, 150_000_000);
  ledger.settle(ledger.reserve(req('company_resolution', paid2, 100_000_000)).id, 100_000_000);
  assert.equal(ledger.check(req('search_intent', paid1))?.scope, 'account');
  assert.equal(ledger.check(req('search_intent', paid2))?.scope, 'account');
  assert.throws(() => ledger.reserve(req('search_intent', paid2, 1)), { code: 'budget_exhausted', scope: 'account' });

  db.prepare('DELETE FROM justup_owners WHERE id=?').run('paid-1');
  db.prepare('DELETE FROM justup_owners WHERE id=?').run('paid-2');
  assert.equal(db.prepare("SELECT count(*) AS n FROM justup_model_spend WHERE scope='account'").get().n, 0);
  assert.equal(ledger.check(req('search_intent', paidReborn))?.scope, 'account');
  assert.throws(() => ledger.reserve(req('search_intent', paidReborn, 1)), { code: 'budget_exhausted', scope: 'account' });

  time = Date.parse('2026-03-11T00:00:00Z');
  ledger.cleanup();
  assert.equal(db.prepare("SELECT count(*) AS n FROM justup_model_spend WHERE scope='mailbox'").get().n, 0);
  assert.equal(ledger.check(req('search_intent', paidReborn, 250_000_000)), null);
});
