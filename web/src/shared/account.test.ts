import assert from 'node:assert/strict';
import test from 'node:test';
import { accountInitials, accountName, accountPlan } from './account.ts';

test('the plan badge follows the server access kind', () => {
  const access = (kind: string, fullAccess: boolean, legacy = false) => ({ kind, fullAccess, legacy, billingEnabled: false });
  for (const kind of ['paid', 'cancelled', 'past_due']) assert.equal(accountPlan(access(kind, true)), 'plus');
  assert.equal(accountPlan(access('free', true)), 'free-week');
  assert.equal(accountPlan(access('free', true, true)), 'welcome-month');
  assert.equal(accountPlan(access('expired', false, true)), 'free');
  for (const kind of ['free', 'expired', 'past_due', 'pending', 'ready', 'guest']) assert.equal(accountPlan(access(kind, false)), 'free');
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
