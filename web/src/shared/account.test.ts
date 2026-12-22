import assert from 'node:assert/strict';
import test from 'node:test';
import { accountInitials, accountName, accountPlan, hasSubscription } from './account.ts';

test('the plan badge follows the server access kind', () => {
  const access = (kind: string, fullAccess: boolean, legacy = false, until: string | null = '2027-01-05T12:00:00.000Z') => ({ kind, fullAccess, legacy, billingEnabled: false, until });
  for (const kind of ['paid', 'cancelled', 'past_due']) assert.equal(accountPlan(access(kind, true)), 'plus');
  assert.equal(accountPlan(access('free', true)), 'free-week');
  assert.equal(accountPlan(access('free', true, true)), 'welcome-month');
  assert.equal(accountPlan(access('free', true, false, null)), 'open-ended');
  assert.equal(accountPlan(access('expired', false, true)), 'free');
  for (const kind of ['free', 'expired', 'past_due', 'pending', 'guest']) assert.equal(accountPlan(access(kind, false)), 'free');
});

test('the account name is the readable local part of the address', () => {
  assert.equal(accountName('first.last-name_x@example.test'), 'first last name x');
  assert.equal(accountName('reader+jobs@example.test'), 'reader+jobs');
  assert.equal(accountName('_@example.test'), '_');
});

test('initials are the first two characters of the account name', () => {
  assert.equal(accountInitials('tester@example.test', 'en'), 'TE');
  assert.equal(accountInitials('_ivy@example.test', 'en'), 'IV');
  assert.equal(accountInitials('élodie@example.test', 'fr'), 'ÉL');
});

test('a subscription is Plus in any billing state, or one whose payment failed or is being checked', () => {
  const holds = (kind: string, subscribed?: boolean, user = true) => hasSubscription({ user: user ? { id: 'a', email: 'a@example.test' } : null, access: { kind, fullAccess: false, legacy: false, billingEnabled: false, subscribed } } as never);
  // `past_due` without access: the paid period is over and the payment is still open.
  for (const kind of ['paid', 'cancelled', 'past_due']) assert.equal(holds(kind), true, kind);
  assert.equal(hasSubscription({ user: { id: 'a', email: 'a@example.test' }, access: { kind: 'free', fullAccess: true, legacy: false, billingEnabled: false, paymentDue: true } } as never), true);
  for (const kind of ['expired', 'pending', 'free']) { assert.equal(holds(kind, true), true, kind); assert.equal(holds(kind), false, kind); assert.equal(holds(kind, false), false, kind); }
  assert.equal(holds('guest', undefined, false), false); assert.equal(hasSubscription(null), false);
});
