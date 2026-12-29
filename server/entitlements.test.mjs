// Contract tests for free periods and replay-safe paid access.
// Run with Node 24: npm run test:node -- server/entitlements.test.mjs.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createAuth } from './auth.mjs';
import { createProductRecords } from './product-records.mjs';
import { createTasks } from './tasks.mjs';
import { accessTier, createAccessReader } from './entitlements.mjs';
import { createFeed } from './feed.mjs';
import { applySchema } from './schema.mjs';
import { openStore } from './store.mjs';
import { FREE_WEEK_CONFIG, endFreeWeek, openPlus } from './sign-in-test-helper.mjs';

const START = Date.UTC(2026, 9, 31, 12);
const DAY = 86_400_000;

// Without `freeWeek`, a registered account has already used its week.
function fixture(t, options = {}) {
  const db = new DatabaseSync(':memory:');
  applySchema(db);
  let at = START,records;
  openPlus(db); const auth = createAuth({ db, now: () => at, config: FREE_WEEK_CONFIG,
    billingEventVerifier: options.billingEventVerifier ?? (async (event) => event),
    onAccessTransition:data=>records?.observe(data),deleteAccountData:id=>records?.deleteAccountData(id) });
  if(options.measurement)records=createProductRecords({db,tasks:createTasks({db,now:()=>at}),now:()=>at,ownerAuthority:id=>{const access=auth.accessForAccount(id);return access?{account:{id},access}:null;}});
  t.after(() => db.close());
  const register = () => {
    const signedIn = auth.signIn({ email: 'tester@example.test' });
    if (signedIn.created && !options.freeWeek) endFreeWeek(db, signedIn.account.id);
    return signedIn;
  };
  const event = (accountId, overrides = {}) => {
    const { snapshot = {}, reconcile, ...envelope } = overrides;
    const verified = { eventId: 'event-confirmed-0001', subscriptionId: 'subscription-0001', accountId, ...envelope };
    return auth.applyBillingEvent({ ...verified, reconcile: reconcile ?? (async () => ({
      accountId: verified.accountId, subscriptionId: verified.subscriptionId, observedAt: at, status: 'active',
      plan: 'weekly', paidThroughAt: at + 7 * DAY, ...snapshot })) });
  };
  return { db, auth, records, register, event, advance: (ms) => { at += ms; }, setTime: (value) => { at = value; }, now: () => at };
}

test('payment confirmation, cancellation and failure preserve only paid-through access', async (t) => {
  const f = fixture(t);
  const { account, token } = f.register();
  const paid = await f.event(account.id);
  assert.equal(paid.applied, true);
  assert.equal(paid.access.kind, 'paid');
  assert.equal(paid.access.premium, true);
  assert.equal(paid.access.until, new Date(START + 7 * DAY).toISOString());
  assert.equal((await f.event(account.id)).applied, false, 'exact callback retry is idempotent');
  await assert.rejects(f.event(account.id, { subscriptionId: 'different-subscription' }), { code: 'billing_conflict' });
  f.advance(2 * DAY);
  const cancelled = await f.event(account.id, { eventId: 'event-cancelled-0002',
    snapshot: { status: 'cancelled', paidThroughAt: START + 7 * DAY } });
  assert.equal(cancelled.access.kind, 'cancelled');
  assert.equal(cancelled.access.fullAccess, true);
  await f.event(account.id, { eventId: 'event-failed-0003',
    snapshot: { status: 'past_due', paidThroughAt: START + 7 * DAY } });
  assert.equal(f.auth.session(token).access.kind, 'past_due');
  const old = await f.event(account.id, { eventId: 'event-old-0004',
    snapshot: { status: 'past_due', paidThroughAt: START + 7 * DAY } });
  assert.equal(old.applied, true, 'older webhook still reconciles current state');
  assert.equal(old.access.kind, 'past_due');
  const sameSecond = await f.event(account.id, { eventId: 'event-same-second-0006',
    snapshot: { status: 'past_due', paidThroughAt: START + 7 * DAY } });
  assert.equal(sameSecond.applied, true, 'distinct events in the same second need no guessed ordering');
  f.advance(5 * DAY);
  const nextSession = f.register();
  assert.equal(f.auth.session(nextSession.token).access.fullAccess, false);
  assert.equal(f.auth.session(nextSession.token).access.kind, 'past_due');
  const renewed = await f.event(account.id, { eventId: 'event-renewed-0005',
    snapshot: { paidThroughAt: f.now() + 7 * DAY } });
  assert.equal(renewed.access.kind, 'paid');
  assert.equal(renewed.access.fullAccess, true);
});

test('an expired account reports which grant ended last, and its description follows it', async (t) => {
  const ended = (access) => [access.kind, access.ended, access.description];
  const freeOnly = fixture(t, { freeWeek: true });
  const reader = freeOnly.register();
  freeOnly.advance(8 * DAY);
  assert.deepEqual(ended(freeOnly.auth.accessForAccount(reader.account.id)), ['expired', 'free_period', 'Your free period has ended.']);

  const paidOnly = fixture(t);
  const buyer = paidOnly.register();
  await paidOnly.event(buyer.account.id, { snapshot: { status: 'cancelled' } });
  paidOnly.advance(8 * DAY);
  assert.deepEqual(ended(paidOnly.auth.accessForAccount(buyer.account.id)), ['expired', 'paid', 'Paid access has ended.']);

  const both = fixture(t, { freeWeek: true });
  const member = both.register();
  both.advance(8 * DAY);
  await both.event(member.account.id, { snapshot: { status: 'cancelled' } });
  both.advance(8 * DAY);
  assert.deepEqual(ended(both.auth.accessForAccount(member.account.id)), ['expired', 'paid', 'Paid access has ended.']);

  const revoked = fixture(t, { freeWeek: true });
  const lapsed = revoked.register();
  await revoked.event(lapsed.account.id);
  await revoked.event(lapsed.account.id, { eventId: 'event-ended', snapshot: { status: 'ended', plan: null, paidThroughAt: null } });
  revoked.advance(8 * DAY);
  assert.deepEqual(ended(revoked.auth.accessForAccount(lapsed.account.id)), ['expired', 'paid', 'Paid access has ended.']);

  // A subscription that never settled a payment granted nothing.
  const unpaid = fixture(t, { freeWeek: true });
  const lead = unpaid.register();
  await unpaid.event(lead.account.id, { snapshot: { status: 'ended', plan: null, paidThroughAt: null } });
  assert.equal(unpaid.auth.accessForAccount(lead.account.id).kind, 'free');
  unpaid.advance(8 * DAY);
  assert.deepEqual(ended(unpaid.auth.accessForAccount(lead.account.id)), ['expired', 'free_period', 'Your free period has ended.']);
});

test('access says whether a subscription exists that deleting the account would end', async (t) => {
  const f = fixture(t, { freeWeek: true }), { account } = f.register(), access = () => f.auth.accessForAccount(account.id);
  assert.equal('subscribed' in access(), false);
  await f.event(account.id); assert.deepEqual([access().kind, access().subscribed], ['paid', true]);
  f.advance(8 * DAY); assert.deepEqual([access().kind, access().subscribed], ['pending', true]);
  await f.event(account.id, { eventId: 'event-owed', snapshot: { status: 'past_due' } }); assert.deepEqual([access().kind, access().subscribed], ['past_due', true]);
  await f.event(account.id, { eventId: 'event-ended', snapshot: { status: 'ended', plan: null, paidThroughAt: null } });
  assert.equal(access().kind, 'expired'); assert.equal('subscribed' in access(), false);

  // A first payment that has not succeeded: no access yet, but a subscription.
  const g = fixture(t), unpaid = g.register();
  await g.event(unpaid.account.id, { snapshot: { status: 'past_due', plan: 'weekly', paidThroughAt: null } });
  const state = g.auth.accessForAccount(unpaid.account.id); assert.deepEqual([state.kind, state.subscribed], ['past_due', true]);
});

test('a stale concurrent snapshot cannot overwrite a newer cancellation', async (t) => {
  const f = fixture(t);
  const { account, token } = f.register();
  await f.event(account.id);
  f.advance(2 * DAY);
  let enterReconcile, finishReconcile;
  const entered = new Promise((resolve) => { enterReconcile = resolve; });
  const held = new Promise((resolve) => { finishReconcile = resolve; });
  const stale = f.event(account.id, { eventId: 'event-stale', reconcile: async () => {
    enterReconcile();
    return held;
  } });
  await entered;
  assert.equal(f.auth.session(token).access.kind, 'paid', 'a check in progress leaves the settled access');
  const cancelled = await f.event(account.id, { eventId: 'event-cancelled',
    snapshot: { status: 'cancelled', paidThroughAt: START + 7 * DAY } });
  assert.equal(cancelled.access.kind, 'cancelled');
  finishReconcile({ accountId: account.id, subscriptionId: 'subscription-0001', observedAt: f.now(),
    status: 'active', plan: 'weekly', paidThroughAt: START + 7 * DAY });
  await assert.rejects(stale, { code: 'billing_reconcile_required', status: 409 });
  assert.equal(f.db.prepare('SELECT status FROM access_subscriptions').get().status, 'cancelled');
  assert.equal(f.db.prepare('SELECT count(*) n FROM access_billing_events').get().n, 2);
  assert.equal(f.auth.session(token).access.kind, 'cancelled');
  const retried = await f.event(account.id, { eventId: 'event-stale',
    snapshot: { status: 'cancelled', paidThroughAt: START + 7 * DAY } });
  assert.equal(retried.access.kind, 'cancelled');
  assert.equal(f.db.prepare('SELECT count(*) n FROM access_billing_events').get().n, 3);
});

test('a check in progress or failed leaves settled access, for a renewing subscription up to three hours past its end', async (t) => {
  const f = fixture(t);
  const { account, token } = f.register();
  await f.event(account.id);
  f.advance(DAY);
  await assert.rejects(f.event(account.id, { eventId: 'event-provider-error',
    reconcile: async () => { throw new Error('provider unavailable'); } }), /provider unavailable/);
  assert.equal(f.auth.session(token).access.kind, 'paid');
  assert.equal(f.db.prepare('SELECT count(*) n FROM access_billing_events').get().n, 1);
  const access = (at) => { f.setTime(at); return f.auth.accessForAccount(account.id); };
  const end = START + 7 * DAY, limit = end + 3 * 3_600_000;
  assert.equal(access(end - 1).until, new Date(end).toISOString());
  assert.equal(access(limit - 1).kind, 'paid');
  assert.equal(access(limit - 1).until, new Date(limit).toISOString());
  assert.equal(access(limit).fullAccess, false);
  assert.equal(access(limit).kind, 'pending');
  f.setTime(START + DAY);
  const recovered = await f.event(account.id, { eventId: 'event-provider-error',
    snapshot: { paidThroughAt: START + 7 * DAY } });
  assert.equal(recovered.access.kind, 'paid');
  // A subscription that does not renew ends with its paid period.
  for (const status of ['cancelled', 'past_due']) {
    f.setTime(START + 2 * DAY);
    await f.event(account.id, { eventId: `event-${status}`, snapshot: { status, paidThroughAt: end } });
    assert.equal(access(end - 1).fullAccess, true);
    assert.equal(access(end).fullAccess, false);
  }
  assert.equal(f.db.prepare('SELECT count(*) n FROM access_billing_events').get().n, 4);
});

test('deletion during provider reconciliation cannot recreate account access', async (t) => {
  const f = fixture(t);
  const { account, token } = f.register();
  let enterReconcile, finishReconcile;
  const entered = new Promise((resolve) => { enterReconcile = resolve; });
  const held = new Promise((resolve) => { finishReconcile = resolve; });
  const pending = f.event(account.id, { reconcile: async () => {
    enterReconcile();
    return held;
  } });
  await entered;
  assert.equal(f.auth.session(token).access.kind, 'pending');
  assert.equal(accessTier(f.auth.session(token).access), 'open', 'a first payment is not confirmed yet');
  await f.auth.deleteAccount(token);
  finishReconcile({ accountId: account.id, subscriptionId: 'subscription-0001',
    observedAt: f.now(), status: 'active', plan: 'weekly', paidThroughAt: f.now() + 7 * DAY });
  await assert.rejects(pending, { code: 'unauthenticated' });
  assert.equal(f.auth.accessForAccount(account.id), null);
  assert.equal(f.db.prepare('SELECT count(*) n FROM access_subscriptions').get().n, 0);
  assert.equal(f.db.prepare('SELECT count(*) n FROM access_billing_events').get().n, 0);
});

test('an unverified billing event cannot award access, while an authoritative end revokes paid access', async (t) => {
  const f = fixture(t, { billingEventVerifier: async () => ({ kind: 'payment_succeeded' }) });
  const { token } = f.register();
  await assert.rejects(f.auth.applyBillingEvent({}), { code: 'invalid_input' });
  assert.equal(f.auth.session(token).access.fullAccess, false);
  assert.equal(f.db.prepare('SELECT count(*) n FROM access_billing_events').get().n, 0);

  const g = fixture(t);
  const buyer = g.register();
  await g.event(buyer.account.id);
  await assert.rejects(g.event(buyer.account.id, { eventId: 'event-wrong-binding',
    snapshot: { subscriptionId: 'other-subscription' } }), { code: 'invalid_input' });
  assert.equal(g.auth.session(buyer.token).access.until, new Date(START + 7 * DAY).toISOString());
  await assert.rejects(g.event(buyer.account.id, { eventId: 'event-invalid-window',
    snapshot: { paidThroughAt: START + 63 * DAY } }), { code: 'invalid_input' });
  const revoked = await g.event(buyer.account.id, { eventId: 'event-ended',
    snapshot: { status: 'ended', plan: null, paidThroughAt: null } });
  assert.equal(revoked.access.fullAccess, false);
  assert.equal(g.auth.session(buyer.token).access.kind, 'expired');
  assert.equal(accessTier(g.auth.session(buyer.token).access), 'open');
  assert.equal(accessTier({ kind: 'free', fullAccess: true, legacy: false }), 'trial');
  assert.equal(accessTier({ kind: 'free', fullAccess: true, legacy: true }), 'trial');
  assert.equal(accessTier({ kind: 'paid', fullAccess: true }), 'paid');
  assert.equal(accessTier({ kind: 'cancelled', fullAccess: true }), 'paid');
  assert.equal(accessTier({ kind: 'past_due', fullAccess: true }), 'paid');
});

test('grants survive restore and a failed deletion, and erasure removes them', async t => {
  const f = fixture(t);
  const { account, token } = f.register();
  await f.event(account.id);
  const tables = ['access_free_periods', 'access_subscriptions', 'access_billing_events'];
  const rows = () => tables.map(table => f.db.prepare(`SELECT * FROM ${table}`).all());
  const original = rows();
  assert.deepEqual(f.auth.invalidateAllSessions(), { sessionsDeleted: 1 });
  assert.equal(f.auth.session(token), null);
  const signedIn = f.register();
  assert.equal(f.auth.session(signedIn.token).access.kind, 'paid');
  assert.deepEqual(rows(), original);

  f.db.exec(`CREATE TRIGGER interrupt_account_delete BEFORE DELETE ON auth_accounts
    BEGIN SELECT RAISE(ABORT, 'test deletion interrupted'); END;`);
  await assert.rejects(f.auth.deleteAccount(signedIn.token), /test deletion interrupted/);
  assert.equal(f.auth.session(signedIn.token).access.kind, 'paid');
  assert.deepEqual(rows(), original);
  f.db.exec('DROP TRIGGER interrupt_account_delete');

  assert.deepEqual(await f.auth.deleteAccount(signedIn.token), { deleted: true });
  assert.equal(f.auth.accessForAccount(account.id), null);
  assert.equal(f.auth.session(signedIn.token), null);
  assert.deepEqual(rows(), [[], [], []]);
});

test('a read-only lookup without entitlement rows grants no access', t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  applySchema(db);
  db.exec("INSERT INTO auth_accounts (id, email, created_at) VALUES ('reader', 'reader@example.test', 1)"); openPlus(db);
  const read = createAccessReader({ db, now: () => START });
  assert.equal(read('reader').fullAccess, false);
  assert.equal(read('missing'), null);
});

test('without a billing adapter no event grants access', async t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  applySchema(db);
  openPlus(db); const auth = createAuth({ db, config: FREE_WEEK_CONFIG, now: () => START });
  const { account, token } = auth.signIn({ email: 'tester@example.test' }); endFreeWeek(db, account.id);
  await assert.rejects(auth.applyBillingEvent({ accountId: account.id }), { code: 'billing_unavailable', status: 503 });
  assert.equal(auth.session(token).access.fullAccess, false);
});

test('the same feed shows fresh jobs during the free week and withholds them after it', async (t) => {
  const store = openStore(); t.after(() => store.close());
  const at = START, iso = (value) => new Date(value).toISOString();
  const job = (id, ageDays) => ({ id, companyId: 'company', companyName: 'Example', companySlug: 'example',
    title: `Role ${id}`, sourceUrl: `https://example.org/${id}`, active: true, reserved: false, hasContent: true,
    firstObserved: iso(at - ageDays * DAY), lastObserved: iso(at), locales: ['en'],
    locations: [{ name: null, workplace: null }], employmentTypes: [], seniority: null, salary: null, bodyText: null,
    evidence: { source: 'jobseek_public', metadataFetchedAt: iso(at), bodyFetchedAt: null, bodyUrl: null,
      bodySha256: null, textSha256: null, bodyBytes: 0, normalizationVersion: 1, truncated: false } });
  store.importSnapshot({ schemaVersion: 1, snapshotAt: iso(at), verifiedAt: iso(at),
    jobs: [job('fresh', 1), job('older', 3)], observations: [] });
  openPlus(store.db); const auth = createAuth({ db: store.db, config: FREE_WEEK_CONFIG, now: () => at });
  const feed = createFeed({ db: store.db, now: () => at, cursorSecret: 'x'.repeat(32) });
  const { account, token } = auth.signIn({ email: 'tester@example.test' });
  assert.deepEqual(feed.searchResults({}, { scope: {}, viewer: auth.session(token) }).items.map((row) => row.id), ['fresh', 'older']);
  endFreeWeek(store.db, account.id);
  assert.deepEqual(feed.searchResults({}, { scope: {}, viewer: auth.session(token) }).items.map((row) => row.id), ['older']);
});


test('measurement records only committed new free activation and applied subscription transitions despite replay or observer failure',async t=>{
  const f=fixture(t,{measurement:true,freeWeek:true}),{account,token}=f.register();f.register();
  assert.equal(f.db.prepare("SELECT count(*) n FROM justup_journey_events WHERE event='free_activated'").get().n,1);
  await f.event(account.id);await f.event(account.id);
  assert.equal(f.db.prepare("SELECT count(*) n FROM justup_journey_events WHERE event='subscription_transition'").get().n,1);
  const aggregate=JSON.stringify(f.records.report());assert(aggregate.includes('free_activated'));assert(!aggregate.includes(account.id));assert(!aggregate.includes('event-confirmed'));
  f.records.observe=()=>{throw Error('private diagnostic failure');};
  const cancelled=await f.event(account.id,{eventId:'event-cancelled-failure',snapshot:{status:'cancelled',paidThroughAt:START+7*DAY}});assert.equal(cancelled.applied,true);assert.equal(cancelled.access.kind,'cancelled');
  await f.auth.deleteAccount(token);assert.equal(f.db.prepare('SELECT count(*) n FROM justup_journey_events').get().n,0);
});
