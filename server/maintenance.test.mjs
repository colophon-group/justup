// What a failing cleanup stops, how it is shown and when it is tried again.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createMaintenance } from './maintenance.mjs';

const AT = Date.parse('2026-12-22T12:00:00Z');
const busy = () => { throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 }); };
function setup({ auth = {} } = {}) {
  const ran = [], events = [], broken = {}, halts = []; let at = AT;
  const step = (name) => () => { ran.push(name); broken[name]?.(); };
  const maintenance = createMaintenance({ auth: { cleanup: step('accounts'), ...auth }, now: () => at, halts: () => halts, report: (event) => events.push(event),
    journal: { maintain: step('journal') },
    services: [{ name: 'searches', cleanup: step('searches') }, { name: 'visitors', cleanup: step('visitors'), refreshAvailability: step('proof') }, { cleanup: step('nameless') }, {}] });
  return { maintenance, halts, broken, events, advance: (ms) => { at += ms; }, run: () => { ran.length = 0; return maintenance.run(); }, ran };
}

test('one failing cleanup is named, stops nothing else and leaves sign-in open', () => {
  const f = setup(); assert.equal(f.maintenance.accountsClean(), false, 'closed until the first pass');
  f.broken.searches = () => JSON.parse('private words');
  assert.equal(f.run(), 60_000); assert.deepEqual(f.ran, ['accounts', 'searches', 'visitors', 'nameless', 'proof', 'journal']);
  assert.equal(f.maintenance.accountsClean(), true); assert.deepEqual(f.maintenance.state(), { ok: false, failing: ['searches'] });
  f.run(); assert.equal(f.events.length, 1, 'reported once, not every minute');
  assert.equal(f.events[0].event, 'maintenance_failed'); assert.equal(f.events[0].service, 'searches'); assert.equal(f.events[0].error, 'SyntaxError');
  assert.match(f.events[0].at, /^maintenance\.test\.mjs:\d+$/u); assert.doesNotMatch(JSON.stringify(f.events), /private/u);
  delete f.broken.searches; f.run();
  assert.deepEqual(f.maintenance.state(), { ok: true, failing: [] }); assert.deepEqual(f.events[1], { event: 'maintenance_recovered', service: 'searches' });
});

test('only the cleanup of the accounts closes sign-in, and the services are still cleaned', () => {
  const f = setup(); f.run(); f.broken.accounts = () => { throw new Error('damaged'); }; f.run();
  assert.equal(f.maintenance.accountsClean(), false); assert.deepEqual(f.maintenance.state().failing, ['accounts']); assert.equal(f.ran.includes('visitors'), true);
  delete f.broken.accounts; f.run(); assert.equal(f.maintenance.accountsClean(), true);
});

test('a failing availability proof, a service without a name and an asynchronous cleanup are reported', () => {
  const f = setup(); f.broken.proof = f.broken.nameless = () => { throw new Error('damaged'); }; f.run();
  assert.deepEqual(f.maintenance.state().failing, ['unnamed', 'visitors']); assert.equal(f.maintenance.accountsClean(), true);
  const late = setup({ auth: { cleanup: async () => {} } }); late.run(); assert.deepEqual(late.maintenance.state().failing, ['accounts']);
});

test('a waiting deletion that fails does not keep the others, and is shown and tried again', () => {
  const waiting = ['one', 'two'], events = []; let broken = true;
  const maintenance = createMaintenance({ now: () => AT, report: (event) => events.push(event), journal: { maintain() {} }, services: [{ name: 'billing', terminatedAccounts: () => [...waiting] }],
    auth: { cleanup() {}, finishDeletion(id) { if (broken && id === 'one') throw new Error('damaged'); waiting.splice(waiting.indexOf(id), 1); } } });
  maintenance.run(); assert.deepEqual(waiting, ['one']); assert.deepEqual(maintenance.state(), { ok: false, failing: ['account_deletions'] }); assert.equal(maintenance.accountsClean(), true);
  broken = false; maintenance.run(); assert.deepEqual(waiting, []); assert.equal(maintenance.state().ok, true); assert.equal(events.length, 2);
});

test('a locked database ends the pass, is tried again soon and is shown only when it lasts', () => {
  const f = setup(); f.run(); f.broken.accounts = busy;
  assert.equal(f.run(), 5_000); assert.deepEqual(f.ran, ['accounts'], 'nothing else waits for the same lock');
  assert.equal(f.maintenance.accountsClean(), true); assert.equal(f.maintenance.state().ok, true);
  f.advance(120_000); f.run();
  assert.deepEqual(f.maintenance.state(), { ok: false, failing: ['database'] }); assert.equal(f.events[0].code, 'ERR_SQLITE_ERROR'); assert.equal(f.events[0].errcode, 5); assert.equal(f.maintenance.accountsClean(), true);
  delete f.broken.accounts; assert.equal(f.run(), 60_000); assert.equal(f.maintenance.state().ok, true);
  const locked = setup(); locked.broken.accounts = busy; locked.run(); assert.equal(locked.maintenance.accountsClean(), false, 'a start under a lock stays closed until a pass succeeds');
});

test('a pass that meets a lock leaves the log alone, and the next free one cuts it once, after everything else', () => {
  const ran = []; let lock = true;
  const maintenance = createMaintenance({ now: () => AT, services: [], journal: { maintain: () => ran.push('journal') }, truncateLog: () => { ran.push('cut'); return null; },
    auth: { cleanup() { if (lock) busy(); ran.push('accounts'); } } });
  assert.equal(maintenance.run(), 5_000); assert.deepEqual(ran, []);
  lock = false; assert.equal(maintenance.run(), 60_000); assert.deepEqual(ran, ['accounts', 'journal', 'cut']);
});

test('a halted provider is told once, with its reason', () => {
  const f = setup(), halt = { provider: 'gemini', reason: 'provider_limit', since: '2026-12-22T11:00:00.000Z' }; f.halts.push(halt); f.run(); f.run();
  assert.deepEqual(f.events, [{ event: 'provider_halted', ...halt }]); assert.equal(f.maintenance.state().ok, true);
  f.halts.length = 0; f.run(); f.halts.push({ ...halt, since: '2026-12-22T12:30:00.000Z' }); f.run(); assert.equal(f.events.length, 2, 'a new halt after a cleared one');
});

test('a pass never waits for a lock and gives the connection its own patience back', () => {
  const db = new DatabaseSync(':memory:'), timeout = () => db.prepare('PRAGMA busy_timeout').get().timeout, seen = []; db.exec('PRAGMA busy_timeout = 5000');
  let fail = null;
  const maintenance = createMaintenance({ db, auth: { cleanup() { seen.push(timeout()); fail?.(); } }, services: [], journal: { maintain() {} }, now: () => AT });
  for (fail of [null, busy, () => { throw new Error('damaged'); }]) { maintenance.run(); assert.equal(timeout(), 5000); }
  assert.deepEqual(seen, [0, 0, 0]); db.close();
});
test('tasks cleanup runs on its own and its failure is reported without blocking services', () => {
  const ran = [], events = []; let fail = true;
  const maintenance = createMaintenance({ now: () => AT, report: (event) => events.push(event), journal: { maintain: () => ran.push('journal') },
    auth: { cleanup: () => ran.push('accounts') },
    tasks: { cleanup() { ran.push('tasks'); if (fail) throw new Error('damaged'); } },
    services: [{ name: 'searches', cleanup: () => ran.push('searches') }] });
  maintenance.run();
  assert.deepEqual(ran, ['accounts', 'tasks', 'searches', 'journal']);
  assert.equal(maintenance.accountsClean(), true);
  assert.deepEqual(maintenance.state(), { ok: false, failing: ['tasks'] });
  fail = false; maintenance.run();
  assert.deepEqual(maintenance.state(), { ok: true, failing: [] });
  assert.equal(events.at(-1).event, 'maintenance_recovered');
});
