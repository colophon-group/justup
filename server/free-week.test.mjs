// The free week: it starts with the account, once per address, and its record outlives the account.
// Real SQLite, a fixed clock and invented keys.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { mailboxOf } from './account-provider-clients.mjs';
import { createAuth } from './auth.mjs';
import { deletionJournalPath } from './database.mjs';
import { databaseFile } from './fixtures/database-file.mjs';
import { createFreeWeekRecords, FREE_WEEK_RECORD_DAYS } from './free-week.mjs';
import { createApplication, prepareRestoredDatabase } from './main.mjs';
import { skipRestoredBilling } from './restored-billing.mjs';
import { applySchema } from './schema.mjs';
import { FREE_WEEK_CONFIG, openPlus } from './sign-in-test-helper.mjs';
import { openStore } from './store.mjs';

const START = Date.UTC(2026, 9, 31, 12), DAY = 86_400_000, WEEK = 7 * DAY;
// The record holds a date: the next midnight after the week.
const DATE = Date.UTC(2026, 10, 8);
const EMAIL = 'reader@example.test', OTHER_KEY = 'synthetic-changed-week-key-0123456789';
const iso = at => new Date(at).toISOString();

function fixture(t, { path = ':memory:', config = FREE_WEEK_CONFIG } = {}) {
  const db = new DatabaseSync(path); t.after(() => { if (db.isOpen) db.close(); });
  applySchema(db);
  openPlus(db); const events = []; let at = START;
  const open = (config, connection = db) => createAuth({ db: connection, config, now: () => at, billingEventVerifier: event => event, onAccessTransition: event => events.push(event.event) });
  const auth = open(config), rows = () => db.prepare('SELECT * FROM access_free_week_uses').all();
  return { db, auth, events, open, rows, now: () => at, setTime: value => { at = value; }, count: table => db.prepare(`SELECT count(*) n FROM ${table}`).get().n,
    access: signedIn => auth.accessForAccount(signedIn.account.id), signIn: (email = EMAIL, steps) => auth.signIn({ email }, steps),
    async deleted(email = EMAIL) { await auth.deleteAccount(auth.signIn({ email }).token); } };
}

test('a new account has full access for exactly one week, and later sign-ins change nothing', t => {
  const f = fixture(t), reader = f.signIn();
  assert.deepEqual(f.access(reader), { kind: 'free', fullAccess: true, legacy: false, premium: false, billingEnabled: false,
    until: iso(START + WEEK), description: 'Free access is active.' });
  assert.equal(f.rows().length, 1); assert.deepEqual(f.events, ['free_activated']);
  const stored = () => [f.rows(), f.db.prepare('SELECT * FROM access_free_periods').all()], before = stored();
  f.setTime(START + 3 * DAY); f.signIn();
  f.setTime(START + WEEK - 1); assert.equal(f.access(reader).fullAccess, true);
  f.setTime(START + WEEK); assert.deepEqual([f.access(reader).kind, f.access(reader).ended, f.access(reader).fullAccess], ['expired', 'free_period', false]);
  f.signIn(); assert.deepEqual(stored(), before); assert.deepEqual(f.events, ['free_activated']);
});

test('an account without a stored week has no access', t => {
  const f = fixture(t), reader = f.signIn();
  f.db.exec('DELETE FROM access_free_periods');
  assert.deepEqual([f.access(reader).kind, f.access(reader).ended, f.access(reader).fullAccess], ['expired', 'free_period', false]);
});

test('an account created again gets what is left of its week, or nothing', async t => {
  const f = fixture(t); f.signIn();
  for (const day of [2, 4, 6]) {
    f.setTime(START + day * DAY); await f.deleted();
    assert.deepEqual([f.access(f.signIn()).kind, f.access(f.signIn()).until], ['free', iso(DATE)]);
  }
  f.setTime(START + 8 * DAY); await f.deleted();
  for (let round = 0; round < 10; round++) {
    assert.deepEqual([f.access(f.signIn()).kind, f.access(f.signIn()).ended], ['expired', 'free_period']); await f.deleted();
  }
  assert.equal(f.rows().length, 1); assert.deepEqual(f.events, ['free_activated']);
});

test('the record holds a date and not the time of the sign-up, and gives nobody more than a week from now', async t => {
  const f = fixture(t), midnight = Date.UTC(2026, 10, 1);
  for (const [email, at] of [['early@example.test', midnight - DAY + 1], ['late@example.test', midnight - 1], ['midnight@example.test', midnight]]) {
    f.setTime(at); assert.equal(f.access(f.signIn(email)).until, iso(at + WEEK), 'the account keeps its exact week');
    await f.deleted(email); assert.equal(f.access(f.signIn(email)).until, iso(at + WEEK), email);
  }
  assert.deepEqual(f.rows().map(row => row.ends_at), Array(3).fill(midnight + WEEK));
});

test('a used week counts for 365 days after its end, whether or not cleanup ran', async t => {
  const limit = DATE + FREE_WEEK_RECORD_DAYS * DAY;
  for (const cleaned of [true, false]) {
    const f = fixture(t), records = createFreeWeekRecords({ db: f.db, config: FREE_WEEK_CONFIG, now: f.now });
    await f.deleted();
    f.setTime(limit - 1); if (cleaned) records.cleanup();
    assert.equal(f.access(f.signIn()).kind, 'expired'); await f.deleted();
    f.setTime(limit); if (cleaned) { records.cleanup(); assert.equal(f.rows().length, 0); }
    assert.deepEqual([f.access(f.signIn()).kind, f.access(f.signIn()).until], ['free', iso(limit + WEEK)]);
    assert.equal(f.rows().length, 1); assert.equal(f.rows()[0].ends_at, limit + WEEK);
  }
});

test('the spellings of one mailbox share a week and keep separate accounts', async t => {
  assert.equal(mailboxOf('A.b+x@Googlemail.com'), 'ab@gmail.com'); assert.equal(mailboxOf('Name+a+b@example.com'), 'name@example.com');
  for (const whole of ['+x@example.com', 'a.b@example.com', 'ab@example.com']) assert.equal(mailboxOf(whole), whole);
  const f = fixture(t), first = f.signIn('A.b+x@Googlemail.com');
  f.setTime(START + 3 * DAY);
  for (const email of ['ab@gmail.com', 'a.b@gmail.com', 'AB@GMAIL.COM']) assert.equal(f.access(f.signIn(email)).until, iso(DATE), email);
  assert.notEqual(f.signIn('ab@gmail.com').account.id, first.account.id);
  f.signIn('name@example.com'); for (let index = 0; index < 20; index++) f.signIn(`name+${index}@example.com`);
  assert.equal(f.rows().length, 2);
  f.signIn('na.me@example.com'); assert.equal(f.rows().length, 3);
  // Proton has one mailbox for both.
  f.signIn('f.oo@proton.me'); assert.equal(f.rows().length, 4);
  f.setTime(START + 60 * DAY);
  for (const email of ['foo@pm.me', 'FOO@PM.ME']) { assert.equal(f.access(f.signIn(email)).kind, 'expired', email); await f.deleted(email); }
  assert.equal(f.rows().length, 4);
});

test('a deleted account leaves only a keyed hash, the ID of the key and the date the week ends', async t => {
  const app = await createApplication({ config: { ...FREE_WEEK_CONFIG, allowedOrigin: 'https://preview.example' }, now: () => START }); t.after(() => app.close());
  const db = app.store.db, everything = () => JSON.stringify(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND sql NOT LIKE 'CREATE VIRTUAL%'").all()
    .map(({ name }) => db.prepare(`SELECT * FROM "${name}"`).all().map(row => Object.values(row).map(value => value instanceof Uint8Array ? Buffer.from(value).toString('latin1') : value))));
  const { account, token } = app.auth.signIn({ email: EMAIL });
  for (const mark of [EMAIL, account.id]) assert.ok(everything().includes(mark));
  await app.auth.deleteAccount(token);
  for (const mark of [EMAIL, 'reader', account.id]) assert.ok(!everything().includes(mark), mark);
  const [row, ...others] = db.prepare('SELECT * FROM access_free_week_uses').all();
  assert.equal(others.length, 0); assert.deepEqual(Object.keys(row), ['address_hash', 'key_id', 'ends_at']);
  assert.equal(row.address_hash.length, 32); assert.match(row.key_id, /^[a-f0-9]{16}$/); assert.equal(row.ends_at, DATE);
  assert.ok(!everything().includes(FREE_WEEK_CONFIG.freeWeekKey));
  // Row numbers would keep the order in which the weeks began.
  assert.throws(() => db.prepare('SELECT rowid FROM access_free_week_uses'), /no such column: rowid/);
});

test('a refused or failed first sign-in leaves no account and no record', t => {
  const f = fixture(t), refuse = () => { throw new Error('refused'); };
  for (const steps of [{ consume: refuse }, { beforeCreate: refuse }, { afterAuthenticated: refuse }]) assert.throws(() => f.signIn(EMAIL, steps), /refused/);
  for (const table of ['auth_accounts', 'auth_sessions', 'access_free_periods', 'access_free_week_uses']) assert.equal(f.count(table), 0, table);
  // The visitor's work is taken over with the access of the new account.
  let access; f.signIn(EMAIL, { afterAuthenticated: ({ accountId }) => { access = f.auth.accessForAccount(accountId); } });
  assert.equal(access.fullAccess, true);
});

test('a changed key still finds used weeks while the old one is the previous key', async t => {
  const f = fixture(t); await f.deleted();
  const old = f.rows()[0].key_id, reports = [], report = event => reports.push(event);
  const changed = { ...FREE_WEEK_CONFIG, freeWeekKey: OTHER_KEY, freeWeekPreviousKey: FREE_WEEK_CONFIG.freeWeekKey };
  f.setTime(START + DAY);
  const rotated = f.open(changed), again = rotated.signIn({ email: EMAIL });
  assert.equal(rotated.accessForAccount(again.account.id).until, iso(DATE)); assert.equal(f.rows().length, 1);
  rotated.signIn({ email: 'new@example.test' });
  assert.deepEqual(f.rows().map(row => row.key_id === old).sort(), [false, true]);
  createFreeWeekRecords({ db: f.db, config: changed, now: f.now, report }); assert.deepEqual(reports, []);
  createFreeWeekRecords({ db: f.db, config: { freeWeekKey: OTHER_KEY }, now: f.now, report });
  createFreeWeekRecords({ db: f.db, now: f.now, report });
  assert.deepEqual(reports, [{ event: 'free_week_key_unknown', records: 1 }, { event: 'free_week_key_unknown', records: 2 }]);
  // A row that no longer counts is not reported.
  f.setTime(DATE + FREE_WEEK_RECORD_DAYS * DAY); createFreeWeekRecords({ db: f.db, config: { freeWeekKey: OTHER_KEY }, now: f.now, report });
  assert.equal(reports.length, 2);
  // The week ends as the later of two records says.
  f.setTime(START); f.db.exec('DELETE FROM access_free_week_uses');
  createFreeWeekRecords({ db: f.db, config: FREE_WEEK_CONFIG }).recordUse('two@example.test', START + DAY);
  createFreeWeekRecords({ db: f.db, config: { freeWeekKey: OTHER_KEY } }).recordUse('two@example.test', START + 2 * DAY);
  const both = f.open(changed); assert.equal(both.accessForAccount(both.signIn({ email: 'two@example.test' }).account.id).until, iso(DATE - 5 * DAY));
});

test('without a key no account is created, while existing ones sign in and can be deleted', async t => {
  const f = fixture(t); f.signIn();
  const keyless = f.open({});
  assert.throws(() => keyless.signIn({ email: 'new@example.test' }), { code: 'dependency_unavailable', status: 503 });
  for (const table of ['auth_accounts', 'auth_sessions', 'access_free_periods', 'access_free_week_uses']) assert.equal(f.count(table), 1, table);
  const { token } = keyless.signIn({ email: EMAIL }); assert.deepEqual(await keyless.deleteAccount(token), { deleted: true });
  assert.equal(f.count('auth_accounts'), 0); assert.equal(f.rows().length, 1);
});

test('preparing a restored database needs no key, repeats the deletion and keeps the record that still counts', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'justup-free-week-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = databaseFile(join(dir, 'live.sqlite'), { now: () => START }), backup = join(dir, 'backup.sqlite'), config = { ...FREE_WEEK_CONFIG, allowedOrigin: 'https://preview.example' };
  let at = START;
  const live = await createApplication({ config: { ...config, dbPath: path }, now: () => at });
  // Its week ended so long ago that cleanup has not removed it yet, but it no longer counts.
  createFreeWeekRecords({ db: live.store.db, config }).recordUse('old@example.test', START + DAY - FREE_WEEK_RECORD_DAYS * DAY);
  const { token } = live.auth.signIn({ email: EMAIL });
  live.store.db.prepare('VACUUM INTO ?').run(backup);
  await live.auth.deleteAccount(token); await live.close();
  at = START + 2 * DAY;
  const prepared = await prepareRestoredDatabase({ plusOpenedAt: FREE_WEEK_CONFIG.plusOpenedAt, dbPath: backup, journalPath: deletionJournalPath(path), now: () => at });
  assert.equal(prepared.deletionsRepeated, 1);
  const store = openStore(backup); skipRestoredBilling({ db: store.db }); store.close();
  const restored = await createApplication({ config: { ...config, dbPath: backup }, now: () => at }); t.after(() => restored.close());
  assert.equal(restored.store.db.prepare('SELECT count(*) n FROM auth_accounts').get().n, 0);
  assert.equal(restored.store.db.prepare('SELECT count(*) n FROM access_free_week_uses').get().n, 1);
  const until = email => restored.auth.accessForAccount(restored.auth.signIn({ email }).account.id).until;
  assert.equal(until(EMAIL), iso(DATE)); assert.equal(until('old@example.test'), iso(at + WEEK));
});

test('two connections that create accounts for one address give one account and one record', t => {
  const dir = mkdtempSync(join(tmpdir(), 'justup-free-week-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'state.sqlite'), f = fixture(t, { path }), peer = new DatabaseSync(path, { timeout: 0 }); t.after(() => peer.close());
  const other = f.open(FREE_WEEK_CONFIG, peer);
  f.signIn(EMAIL, { afterAuthenticated: () => assert.throws(() => other.signIn({ email: EMAIL }), /locked/) });
  assert.equal(other.signIn({ email: EMAIL }).created, false);
  other.signIn({ email: 'reader+1@example.test' });
  assert.equal(f.count('auth_accounts'), 2); assert.equal(f.rows().length, 1);
  assert.equal(new Set(f.db.prepare('SELECT ends_at FROM access_free_periods').all().map(row => row.ends_at)).size, 1);
});

test('Plus and the free week run beside each other', async t => {
  const f = fixture(t), reader = f.signIn(), kind = () => f.access(reader).kind;
  const billing = (eventId, snapshot, during) => f.auth.applyBillingEvent({ accountId: reader.account.id, eventId, subscriptionId: 'subscription-0001', reconcile: async () => {
    during?.(); return { accountId: reader.account.id, subscriptionId: 'subscription-0001', observedAt: f.now(), ...snapshot }; } });
  const paid = { status: 'active', plan: 'monthly', paidThroughAt: START + 30 * DAY };
  // A payment that is being checked does not interrupt the week.
  await billing('event-paid-0001', paid, () => assert.equal(kind(), 'free')); assert.equal(kind(), 'paid');
  await billing('event-cancelled-0002', { ...paid, status: 'cancelled' }); assert.equal(kind(), 'cancelled');
  await billing('event-refunded-0003', { status: 'ended', plan: null, paidThroughAt: null });
  assert.deepEqual([kind(), f.access(reader).until], ['free', iso(START + WEEK)]);
  f.setTime(START + WEEK); assert.equal(kind(), 'expired');
});
