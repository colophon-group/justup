import assert from 'node:assert/strict';
import test from 'node:test';
import type { Session } from '../../api/types.ts';
import { DEFAULT_PLAN, membershipPlans, membershipView } from './membership.ts';

const reader = { id: 'reader', username: 'reader' };
const session = (access: Partial<Session['access']>, user: Session['user'] = reader) =>
  ({ user, access: { kind: 'free', fullAccess: false, legacy: false, billingEnabled: false, ...access } }) as Session;
const freeHint = 'No automatic charge at the end of your free period.';

test('a visitor is offered the free week and signs in to buy', () => {
  for (const current of [null, session({ kind: 'guest' }, null)]) assert.deepEqual(membershipView(current, 'en'), {
    heading: 'Keep your edition coming.', box: { kind: 'free-week', action: 'sign-in' }, purchase: 'sign-in', hint: freeHint,
  });
});

test('an account whose session says it can start the free week starts it here; others are not offered it', () => {
  assert.deepEqual(membershipView(session({ kind: 'ready', canActivateFreePeriod: true }), 'en'), {
    heading: 'Keep your edition coming.', box: { kind: 'free-week', action: 'activate' }, purchase: 'checkout', hint: freeHint,
  });
  // `limited` (not yet verified) and `pending` cannot start a free week.
  for (const kind of ['limited', 'pending'])
    assert.deepEqual(membershipView(session({ kind, canActivateFreePeriod: false }), 'en').box, null);
  assert.deepEqual(membershipView(session({ kind: 'ready' }), 'en').box, null);
});

test('a free week or welcome month shows its end, only when the session carries it', () => {
  assert.deepEqual(membershipView(session({ kind: 'free', fullAccess: true, until: '2026-12-17T12:00:00.000Z' }), 'en'), {
    heading: 'Keep your edition coming.', box: { kind: 'status', eyebrow: 'Free week active', line: 'Full access until 17 December 2026.' },
    purchase: 'checkout', hint: freeHint,
  });
  assert.deepEqual(membershipView(session({ kind: 'free', fullAccess: true, legacy: true, until: '2027-01-05T12:00:00.000Z' }), 'de').box,
    { kind: 'status', eyebrow: 'Welcome month', line: 'Voller Zugang bis 5. Januar 2027.' });
  assert.deepEqual(membershipView(session({ kind: 'free', fullAccess: true, until: null }), 'en').box,
    { kind: 'status', eyebrow: 'Free week active', line: null });
});

test('Plus shows its renewal or access-until date and no purchase', () => {
  const plus = (kind: string, until: string | null) => membershipView(session({ kind, fullAccess: true, until }), 'en');
  assert.deepEqual(plus('paid', '2027-01-10T12:00:00.000Z'), {
    heading: 'Your Plus edition.', box: { kind: 'status', eyebrow: 'Plus active', line: 'Renews on 10 January 2027.' },
    purchase: null, hint: 'Cancelling renewal keeps access open through your paid period.',
  });
  for (const kind of ['cancelled', 'past_due'])
    assert.deepEqual(plus(kind, '2027-01-10T12:00:00.000Z').box, { kind: 'status', eyebrow: 'Plus active', line: 'Access continues until 10 January 2027.' });
  assert.deepEqual(plus('paid', null).box, { kind: 'status', eyebrow: 'Plus active', line: null });
});

test('an account without full access buys Plus through Checkout, whatever ended', () => {
  for (const access of [
    { kind: 'expired', ended: 'free_period' as const }, { kind: 'expired', ended: 'paid' as const },
    { kind: 'limited' }, { kind: 'pending' },
  ]) assert.deepEqual(membershipView(session(access), 'en'), { heading: 'Keep your edition coming.', box: null, purchase: 'checkout', hint: freeHint });
});

test('the plans are USD 3 a week and USD 10 a month, monthly first chosen', () => {
  assert.deepEqual(membershipPlans.map(plan => [plan.plan, plan.price, plan.per]), [['weekly', '$3', '/week'], ['monthly', '$10', '/month']]);
  assert.equal(DEFAULT_PLAN, 'monthly');
});
