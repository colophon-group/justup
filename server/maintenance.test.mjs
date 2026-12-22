// What a failing cleanup stops, how it is shown and when it is tried again.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMaintenance } from './maintenance.mjs';

const AT = Date.parse('2026-12-22T12:00:00Z');
const busy = () => { throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 }); };
function setup({ auth = {} } = {}) {
  const ran = [], events = [], broken = {}; let at = AT;
  const step = (name) => () => { ran.push(name); broken[name]?.(); };
  const maintenance = createMaintenance({ auth: { cleanup: step('accounts'), ...auth }, now: () => at, report: (event) => events.push(event),
    journal: { maintain: step('journal') },
    services: [{ name: 'searches', cleanup: step('searches') }, { name: 'visitors', cleanup: step('visitors'), refreshAvailability: step('proof') }, { cleanup: step('nameless') }, {}] });
  return { maintenance, broken, events, advance: (ms) => { at += ms; }, run: () => { ran.length = 0; return maintenance.run(); }, ran };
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

test('a locked database ends the pass, is tried again soon and is shown only when it lasts', () => {
  const f = setup(); f.run(); f.broken.accounts = busy;
  assert.equal(f.run(), 5_000); assert.deepEqual(f.ran, ['accounts'], 'nothing else waits for the same lock');
  assert.equal(f.maintenance.accountsClean(), true); assert.equal(f.maintenance.state().ok, true);
  f.advance(120_000); f.run();
  assert.deepEqual(f.maintenance.state(), { ok: false, failing: ['database'] }); assert.equal(f.events[0].errcode, 5); assert.equal(f.maintenance.accountsClean(), true);
  delete f.broken.accounts; assert.equal(f.run(), 60_000); assert.equal(f.maintenance.state().ok, true);
  const locked = setup(); locked.broken.accounts = busy; locked.run(); assert.equal(locked.maintenance.accountsClean(), false, 'a start under a lock stays closed until a pass succeeds');
});
