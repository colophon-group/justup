// The sale of Plus: which settings the server starts with, and when free access ends. Fixed clock, invented values.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createAuth } from './auth.mjs';
import { createAccessReader } from './entitlements.mjs';
import { LIVE_MARK, checkDatabase, deletionJournalPath } from './database.mjs';
import { databaseFile } from './fixtures/database-file.mjs';
import { createFreeWeekRecords } from './free-week.mjs';
import { createApplication, prepareRestoredDatabase } from './main.mjs';
import { createOpeningReader, settlePlusSale, statePlusOpening, validatePlusConfig } from './plus-sales.mjs';
import { skipRestoredBilling } from './restored-billing.mjs';
import { FREE_WEEK_CONFIG } from './sign-in-test-helper.mjs';

const DAY = 86_400_000, WEEK = 7 * DAY, OPENED_AT = '2027-01-15T08:00:00Z', OPENING = Date.parse(OPENED_AT);
const ORIGIN = 'https://preview.example', { freeWeekKey } = FREE_WEEK_CONFIG;
const iso = at => new Date(at).toISOString();
const offer = priceId => ({ priceId, currency: 'usd', amount: 300 });
const stripeBilling = { enabled: true, accountId: 'acct_Synthetic', portalConfigurationId: 'bpc_Synthetic', origin: ORIGIN,
  offers: { weekly: offer('price_Weekly'), monthly: offer('price_Monthly') }, webhookSecret: 'whsec_synthetic_endpoint_secret_value' };
const OFF = { enabled: false }, ON = { stripeBilling, plusOnSale: true, plusOpenedAt: OPENED_AT };

async function store(t) {
  const dir = mkdtempSync(join(tmpdir(), 'justup-plus-sales-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = databaseFile(join(dir, 'state.sqlite'), { now: () => OPENING - 5 * DAY }), backup = join(dir, 'backup.sqlite');
  const read = (path, work) => { const db = new DatabaseSync(path); try { return work(db); } finally { db.close(); } };
  const reports = [], open = (config, at, path = dbPath) => createApplication({ config: { freeWeekKey, dbPath: path, allowedOrigin: ORIGIN, ...config }, now: () => at, report: event => reports.push(event) });
  return { dbPath, backup, open, reports, differences: () => reports.splice(0).filter(({ event }) => event === 'plus_opening_differs').map(({ configured, stored }) => [configured, stored]), start: async (...options) => { await (await open(...options)).close(); },
    stored: (path = dbPath) => read(path, db => { const row = db.prepare('SELECT opens_at FROM justup_plus_opening').get(); return row ? iso(row.opens_at) : null; }),
    // When free access ends for everybody who came before the opening, or null for never.
    ends: () => read(dbPath, db => { const at = createOpeningReader(db)(); return at === null ? null : iso(at + WEEK); }),
    copy: () => read(dbPath, db => db.prepare('VACUUM INTO ?').run(backup)),
    // Somebody has begun to buy.
    async bought(at) {
      const app = await open(ON, at), { account } = app.auth.signIn({ email: 'buyer@example.test' });
      app.store.db.prepare("INSERT INTO justup_billing_accounts(account_id,billing_reference,locale,policy_key) VALUES(?,'reference','en','policy')").run(account.id); await app.close(); return account.id;
    },
    async prepare(plusOpenedAt) {
      const result = await prepareRestoredDatabase({ dbPath: backup, journalPath: deletionJournalPath(dbPath), plusOpenedAt, now: () => OPENING + 2 * DAY });
      read(backup, db => skipRestoredBilling({ db })); return result;
    } };
}

test('an opening date is one instant in UTC', () => {
  for (const valid of [undefined, OPENED_AT]) validatePlusConfig({ plusOpenedAt: valid });
  for (const invalid of ['', '2027-01-15', '2027-01-15T08:00:00', '2027-01-15T08:00:00+01:00', '2027-01-15T08:00:00.000Z', '2027-02-30T08:00:00Z', '2027-01-15T24:00:00Z', '1970-01-01T00:00:00Z', OPENING]) {
    assert.throws(() => validatePlusConfig({ plusOpenedAt: invalid }), /opening date/, String(invalid));
  }
});

test('the server starts only with settings that sell what can be bought', async t => {
  const { start } = await store(t);
  for (const config of [{}, { stripeBilling: OFF }, { stripeBilling }]) await start(config, OPENING - 5 * DAY);
  for (const plusOpenedAt of [undefined, OPENED_AT]) await assert.rejects(start({ stripeBilling: OFF, plusOnSale: true, plusOpenedAt }, OPENING - DAY), /billing is off/);
  await assert.rejects(start({ stripeBilling, plusOnSale: true }, OPENING - DAY), /opening date is missing/);
  await assert.rejects(start(ON, OPENING - DAY - 1), /more than a day ahead/);
  await start(ON, OPENING - DAY);
  for (const config of [ON, { ...ON, plusOnSale: false }, { stripeBilling: OFF, plusOpenedAt: OPENED_AT }]) await start(config, OPENING + DAY);
});

test('a planned date changes nothing for readers, and can be moved after it passed without a sale', async t => {
  const { start, open, stored, ends, reports } = await store(t), planned = plusOpenedAt => ({ stripeBilling, plusOpenedAt }), later = '2027-03-01T08:00:00Z';
  // The year typed wrong on the opening morning.
  await assert.rejects(start(planned('2026-01-15T08:00:00Z'), OPENING), /is past/);
  await assert.rejects(start(planned(OPENED_AT), OPENING), /is past/);
  await start(planned('2027-01-14T08:00:00Z'), OPENING - 3 * DAY); await start({}, OPENING - 3 * DAY); assert.equal(stored(), null);
  await start(planned(OPENED_AT), OPENING - 3 * DAY); assert.equal(stored(), iso(OPENING)); reports.length = 0;
  // Passed, sales off: whoever signed in long ago keeps access, and the start says that nothing opened.
  const app = await open(planned(OPENED_AT), OPENING + 30 * DAY), { id } = app.auth.signIn({ email: 'reader@example.test' }).account; await app.close();
  assert.deepEqual(reports.splice(0), [{ event: 'plus_opening_missed', stored: OPENED_AT }]); assert.equal(ends(), null);
  const access = await open(planned(OPENED_AT), OPENING + 60 * DAY - DAY * 20);
  assert.deepEqual([access.auth.accessForAccount(id).fullAccess, access.auth.accessForAccount(id).until], [true, null]); await access.close();
  // Selling from that date on would end everybody's access at once.
  await assert.rejects(start(ON, OPENING + 30 * DAY), /passed without a sale/); assert.equal(ends(), null);
  await start(planned(later), OPENING + 30 * DAY); assert.equal(stored(), '2027-03-01T08:00:00.000Z'); assert.equal(ends(), null);
  await start({ ...ON, plusOpenedAt: later }, Date.parse(later) - DAY); assert.equal(ends(), '2027-03-08T08:00:00.000Z');
});

test('the date is fixed once it has passed with Plus on sale', async t => {
  const { start, stored, ends, differences } = await store(t), OFF_SALE = { ...ON, plusOnSale: false };
  // Taken back before the opening: nothing has opened.
  await start(ON, OPENING - DAY); assert.equal(ends(), iso(OPENING + WEEK));
  await start(OFF_SALE, OPENING - 1); assert.equal(ends(), null); assert.equal(stored(), iso(OPENING));
  await start(ON, OPENING - 1); assert.deepEqual(differences(), []);
  for (const plusOpenedAt of ['2026-01-15T08:00:00Z', '2027-01-16T08:00:00Z', '2028-01-15T08:00:00Z']) for (const plusOnSale of [true, false]) {
    await start({ ...ON, plusOnSale, plusOpenedAt }, OPENING); assert.equal(ends(), iso(OPENING + WEEK)); assert.deepEqual(differences(), [[plusOpenedAt, OPENED_AT]]);
  }
  for (const config of [ON, OFF_SALE, { stripeBilling }, {}]) { await start(config, OPENING); assert.equal(ends(), iso(OPENING + WEEK)); }
  assert.deepEqual(differences(), []);
});

test('a rollback to the release before the opening was moved starts before and after the opening', async t => {
  const { start, stored, ends, differences } = await store(t), later = '2027-01-15T20:00:00Z', moved = OPENING + DAY / 2;
  await start(ON, OPENING - DAY / 2); await start({ ...ON, plusOpenedAt: later }, OPENING - DAY / 4); assert.equal(stored(), iso(moved));
  for (const at of [OPENING, moved - 1, moved, moved + 9 * DAY]) {
    await start(ON, at); assert.equal(ends(), iso(moved + WEEK)); assert.deepEqual(differences(), [[OPENED_AT, later]]);
  }
});

test('two servers that start with different dates agree on one', async t => {
  const { open, stored } = await store(t), later = { ...ON, plusOpenedAt: '2027-01-15T20:00:00Z' }, moved = OPENING + DAY / 2;
  const first = await open(ON, OPENING - 1), { id } = first.auth.signIn({ email: 'reader@example.test' }).account;
  // For the one that starts after the first date has passed, Plus has opened.
  const late = await open(later, OPENING); await late.close(); assert.equal(stored(), iso(OPENING));
  const second = await open(later, OPENING - 1); assert.equal(stored(), iso(moved));
  for (const app of [first, second]) { assert.equal(app.auth.accessForAccount(id).until, iso(moved + WEEK)); await app.close(); }
});

test('the release from before the opening starts without a date, follows the stored one and still serves subscribers', async t => {
  const { start, stored, open, bought } = await store(t), closed = { stripeBilling };
  // Bought in the hours between switching on and the opening: the date stays although it could still be removed.
  const id = await bought(OPENING - 1); await start(closed, OPENING - 1); assert.equal(stored(), iso(OPENING));
  const app = await open(closed, OPENING + DAY); assert.equal(app.auth.accessForAccount(id).until, iso(OPENING + WEEK)); await app.close();
  await assert.rejects(start({ stripeBilling: OFF }, OPENING + DAY), /keep billing on and set JUSTUP_PLUS_ON_SALE=false/);
});

test('a runner that starts before the opening date is stored follows it once it is', () => {
  const db = new DatabaseSync(':memory:'), runner = createOpeningReader(db);
  try {
    assert.equal(runner(), null);
    settlePlusSale({ db, config: ON, now: () => OPENING - DAY }); assert.equal(runner(), OPENING);
    settlePlusSale({ db, config: {}, now: () => OPENING - DAY }); assert.equal(runner(), null);
  } finally { db.close(); }
});

test('a restore stops until somebody states when Plus opened, and names what the backup held', async t => {
  const f = await store(t);
  // A backup from before the opening knows no date.
  await f.start({}, OPENING - 5 * DAY); f.copy();
  await assert.rejects(f.prepare(undefined), { code: 'opening_date_invalid', message: /State when Plus opened/ }); assert.equal(f.stored(f.backup), null);
  await assert.rejects(f.prepare('2027-02-30T08:00:00Z'), { code: 'opening_date_invalid', message: /Invalid opening date/ });
  // A future (planned) opening date is refused before the copy is marked as being prepared.
  await assert.rejects(f.prepare('2027-01-20T08:00:00Z'), { code: 'opening_date_invalid', message: /in the future/ });
  const mem = new DatabaseSync(':memory:');
  try { assert.throws(() => statePlusOpening({ db: mem, plusOpenedAt: '2027-01-20T08:00:00Z', now: () => OPENING + 2 * DAY }), { code: 'opening_date_invalid', message: /in the future/ }); } finally { mem.close(); }
  assert.equal(checkDatabase(f.backup, { state: 'copy' }), LIVE_MARK);
  assert.deepEqual((await f.prepare(null)).plusOpening, { backup: null, stated: null });
  await assert.rejects(f.start({ ...ON }, OPENING + 2 * DAY, f.backup), /state it with --plus-opened-at/);
  assert.deepEqual((await f.prepare(OPENED_AT)).plusOpening, { backup: null, stated: OPENED_AT });
  await f.start({ ...ON }, OPENING + 2 * DAY, f.backup);
  // A backup from before the date was moved holds the older one. The statement decides, and settings that differ are reported.
  assert.deepEqual((await f.prepare('2027-01-16T08:00:00Z')).plusOpening, { backup: OPENED_AT, stated: '2027-01-16T08:00:00Z' });
  f.differences(); await f.start({ ...ON }, OPENING + 2 * DAY, f.backup); assert.deepEqual(f.differences(), [[OPENED_AT, '2027-01-16T08:00:00Z']]);
});

test('the columns for a mail about the opening stay at 0 through the opening, a restore and a second start, and keep what is written to them', async t => {
  const f = await store(t), query = (path, sql) => { const db = new DatabaseSync(path); try { return db.prepare(sql).all().map(row => ({ ...row })); } finally { db.close(); } };
  const row = path => query(path, 'SELECT opens_at,on_sale,selling,mail_held FROM justup_plus_opening'), opened = (selling, mail_held) => [{ opens_at: OPENING, on_sale: 1, selling, mail_held }];
  await f.start({}, OPENING - 5 * DAY); assert.deepEqual(row(f.dbPath), []);
  await f.start({ stripeBilling, plusOpenedAt: OPENED_AT }, OPENING - 3 * DAY); assert.deepEqual(row(f.dbPath), [{ ...opened(0, 0)[0], on_sale: 0 }]);
  await f.start(ON, OPENING - DAY); await f.start(ON, OPENING); assert.deepEqual(row(f.dbPath), opened(0, 0));
  f.copy(); await f.prepare(OPENED_AT); await f.start(ON, OPENING + 2 * DAY, f.backup); assert.deepEqual(row(f.backup), opened(0, 0));
  // Written by a release that sends the mail, before a rollback to this one.
  query(f.backup, 'UPDATE justup_plus_opening SET selling=1,mail_held=1 RETURNING id');
  await f.start(ON, OPENING + 3 * DAY, f.backup); assert.deepEqual(row(f.backup), opened(1, 1));
});

test('a backup with billing accounts cannot be declared to be from before the opening', async t => {
  const f = await store(t); await f.bought(OPENING - DAY); f.copy();
  await assert.rejects(f.prepare(null), { code: 'plus_has_opened', message: /Plus has opened/ }); assert.equal(f.stored(f.backup), iso(OPENING));
  // Refusing before marking leaves the copy intact so preparing it again with the real date succeeds.
  assert.equal(checkDatabase(f.backup, { state: 'copy' }), LIVE_MARK);
  assert.deepEqual((await f.prepare(OPENED_AT)).plusOpening, { backup: OPENED_AT, stated: OPENED_AT });
});

test('free access has no end before the opening, and then ends a week after it or with the own week', async t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  let at; const auth = createAuth({ db, config: { freeWeekKey }, now: () => at, billingEventVerifier: event => event }), runner = createAccessReader({ db, now: () => at });
  const joined = (time, email) => { at = time; return auth.signIn({ email }).account.id; };
  // The last millisecond with access and the first one without.
  const endsAt = (id, end) => {
    at = end - 1; for (const read of [auth.accessForAccount, runner]) assert.deepEqual([read(id).kind, read(id).fullAccess, read(id).until], ['free', true, iso(end)]);
    at = end; for (const read of [auth.accessForAccount, runner]) assert.deepEqual([read(id).kind, read(id).fullAccess, read(id).ended], ['expired', false, 'free_period']);
  };
  createFreeWeekRecords({ db, config: { freeWeekKey } }).recordUse('again@example.test', OPENING - 200 * DAY);
  const early = joined(OPENING - 100 * DAY, 'early@example.test'), recent = joined(OPENING - DAY, 'recent@example.test');
  const again = joined(OPENING - DAY, 'again@example.test'), unrecorded = joined(OPENING - DAY, 'unrecorded@example.test');
  db.prepare('DELETE FROM access_free_periods WHERE account_id=?').run(unrecorded);
  assert.equal(db.prepare('SELECT count(*) n FROM access_free_week_uses').get().n, 4, 'the record is kept from the first day');
  for (at of [OPENING - DAY, OPENING + 1000 * DAY]) for (const id of [early, recent, again, unrecorded]) {
    const access = auth.accessForAccount(id); assert.deepEqual([access.kind, access.fullAccess, access.until], ['free', true, null]);
  }
  statePlusOpening({ db, plusOpenedAt: OPENED_AT, now: () => OPENING });
  for (const id of [early, recent, again, unrecorded]) endsAt(id, OPENING + WEEK);
  endsAt(joined(OPENING + 5 * DAY, 'later@example.test'), OPENING + 12 * DAY);

  const until = OPENING + 40 * DAY; at = OPENING + 10 * DAY;
  await auth.applyBillingEvent({ accountId: early, eventId: 'event-paid-0001', subscriptionId: 'subscription-0001',
    reconcile: async () => ({ accountId: early, subscriptionId: 'subscription-0001', observedAt: at, status: 'cancelled', plan: 'monthly', paidThroughAt: until }) });
  assert.equal(auth.accessForAccount(early).kind, 'cancelled');
  at = until; assert.deepEqual([auth.accessForAccount(early).kind, auth.accessForAccount(early).ended], ['expired', 'paid']);
});

test('paid access comes first, then free access, then a payment that is due', t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close()); let at = OPENING - 10 * DAY; statePlusOpening({ db, plusOpenedAt: OPENED_AT, now: () => OPENING });
  const auth = createAuth({ db, config: { freeWeekKey }, now: () => at }), { id } = auth.signIn({ email: 'reader@example.test' }).account;
  db.prepare('INSERT INTO access_subscriptions (subscription_hash,account_id,state_version,status,plan,paid_through_at,reconcile_pending) VALUES(?,?,?,?,?,?,?)').run('synthetic', id, at, 'past_due', 'weekly', OPENING + DAY, 0);
  const seen = time => { at = time; const { kind, fullAccess, paymentDue = false, until } = auth.accessForAccount(id); return [kind, fullAccess, paymentDue, until]; };
  assert.deepEqual(seen(OPENING + DAY - 1), ['past_due', true, false, iso(OPENING + DAY)]);
  assert.deepEqual(seen(OPENING + DAY), ['free', true, true, iso(OPENING + WEEK)]);
  assert.deepEqual(seen(OPENING + WEEK), ['past_due', false, false, null]);
});
