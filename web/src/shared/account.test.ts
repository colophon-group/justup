import assert from 'node:assert/strict';
import test from 'node:test';
import { accountInitials, accountPlan } from './account.ts';

test('the plan badge follows the server access kind', () => {
  const access = (kind: string, fullAccess: boolean, legacy = false) => ({ kind, fullAccess, legacy, billingEnabled: false });
  for (const kind of ['paid', 'cancelled', 'past_due']) assert.equal(accountPlan(access(kind, true)), 'plus');
  assert.equal(accountPlan(access('free', true)), 'free-week');
  assert.equal(accountPlan(access('free', true, true)), 'welcome-month');
  assert.equal(accountPlan(access('expired', false, true)), 'free');
  for (const kind of ['free', 'expired', 'past_due', 'pending', 'ready', 'limited', 'guest']) assert.equal(accountPlan(access(kind, false)), 'free');
});

test('initials are the first two characters of the account name', () => {
  assert.equal(accountInitials('tester', 'en'), 'TE');
  assert.equal(accountInitials('  ivy', 'en'), 'IV');
  assert.equal(accountInitials('élodie', 'fr'), 'ÉL');
  assert.equal(accountInitials('😀x', 'en'), '😀X');
});
