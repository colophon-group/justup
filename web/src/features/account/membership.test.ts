import assert from 'node:assert/strict';
import test from 'node:test';
import type { Session } from '../../api/types.ts';
import { DEFAULT_PLAN, membershipPlans, membershipView, planPrice } from './membership.ts';

const reader = { id: 'reader', email: 'reader@example.test' };
// Plus is on sale and a Stripe action can run unless a test says otherwise.
const session = (access: Partial<Session['access']>, user: Session['user'] = reader, billing = true, plusOnSale = true) =>
  ({ user, plusOnSale, access: { kind: 'free', fullAccess: false, legacy: false, billingEnabled: billing && !!user, ...access }, capabilities: { billing } }) as unknown as Session;
const freeHint = 'No automatic charge at the end of your free period.';

test('a visitor is offered the free week and signs in to buy', () => {
  assert.deepEqual(membershipView(session({ kind: 'guest' }, null), 'en'), {
    heading: 'Keep your edition coming.', box: { kind: 'free-week' }, plans: true, action: 'sign-in', hint: freeHint,
  });
});

test('a free week or welcome month shows its end', () => {
  assert.deepEqual(membershipView(session({ kind: 'free', fullAccess: true, until: '2026-12-17T12:00:00.000Z' }), 'en'), {
    heading: 'Keep your edition coming.', box: { kind: 'status', eyebrow: 'Free week active', line: 'Full access until 17 December 2026.' },
    plans: true, action: 'checkout', hint: freeHint,
  });
  assert.deepEqual(membershipView(session({ kind: 'free', fullAccess: true, legacy: true, until: '2027-01-05T12:00:00.000Z' }), 'de')?.box,
    { kind: 'status', eyebrow: 'Welcome month', line: 'Voller Zugang bis 5. Januar 2027.' });
  // A subscription that waits for a payment is paid, not bought again.
  const due = membershipView(session({ kind: 'free', fullAccess: true, until: '2026-12-17T12:00:00.000Z', paymentDue: true }), 'en');
  assert.deepEqual([due?.plans, due?.action, due?.hint], [false, 'manage', null]);
});

test('Plus shows its renewal or access-until date and manages the plan in the billing portal', () => {
  const plus = (kind: string, until: string | null) => membershipView(session({ kind, fullAccess: true, until }), 'en');
  assert.deepEqual(plus('paid', '2027-01-10T12:00:00.000Z'), {
    heading: 'Your Plus edition.', box: { kind: 'status', eyebrow: 'Plus active', line: 'Renews on 10 January 2027.' },
    plans: false, action: 'manage', hint: 'Cancelling renewal keeps access open through your paid period.',
  });
  for (const kind of ['cancelled', 'past_due'])
    assert.deepEqual(plus(kind, '2027-01-10T12:00:00.000Z')?.box, { kind: 'status', eyebrow: 'Plus active', line: 'Access continues until 10 January 2027.' });
  assert.deepEqual(plus('paid', null)?.box, { kind: 'status', eyebrow: 'Plus active', line: null });
});

test('a failed renewal whose paid period is over leads to the billing portal, not to another purchase', () => {
  assert.deepEqual(membershipView(session({ kind: 'past_due' }), 'en'), {
    heading: 'Your Plus edition.', box: { kind: 'status', eyebrow: 'Justup Plus', line: 'Your last payment failed. Update your payment method to get full access back.' }, plans: false, action: 'manage', hint: null,
  });
});

test('an account without full access buys Plus through Checkout, whatever ended', () => {
  for (const access of [{ kind: 'expired', ended: 'free_period' as const }, { kind: 'expired', ended: 'paid' as const }])
    assert.deepEqual(membershipView(session(access), 'en'), { heading: 'Keep your edition coming.', box: null, plans: true, action: 'checkout', hint: freeHint });
});

test('an account whose payment or deletion is being settled sees the plans and no button', () => {
  // The server refuses their checkout (billing_conflict, billing_termination_pending).
  assert.deepEqual(membershipView(session({ kind: 'pending' }), 'en'), { heading: 'Keep your edition coming.', box: null, plans: true, action: null, hint: freeHint });
});

test('while no Stripe action can run there is no button to buy or manage; the plans and the rest stay', () => {
  const guest = membershipView(session({ kind: 'guest' }, null, false), 'en');
  assert.equal(guest?.action, null); assert.equal(guest?.plans, true); assert.deepEqual(guest?.box, { kind: 'free-week' });
  for (const access of [{ kind: 'expired', ended: 'paid' as const }, { kind: 'free', fullAccess: true, until: '2026-12-17T12:00:00.000Z' }]) {
    const view = membershipView(session(access, reader, false), 'en');
    assert.equal(view?.action, null); assert.equal(view?.plans, true);
  }
  const plus = membershipView(session({ kind: 'paid', fullAccess: true, until: '2027-01-10T12:00:00.000Z' }, reader, false), 'en');
  assert.equal(plus?.action, null); assert.equal(plus?.hint, 'Cancelling renewal keeps access open through your paid period.');
});

test('while Plus is not on sale only a subscriber has a membership page, whether or not a Stripe action can run', () => {
  assert.equal(membershipView(null, 'en'), null);
  for (const billing of [true, false]) {
    const offSale = (access: Partial<Session['access']>, user: Session['user'] = reader) => membershipView(session(access, user, billing, false), 'en');
    assert.equal(offSale({ kind: 'guest' }, null), null);
    for (const access of [{ kind: 'free', fullAccess: true, until: null }, { kind: 'free', fullAccess: true, until: '2026-12-17T12:00:00.000Z' },
      { kind: 'expired', ended: 'free_period' as const }, { kind: 'expired', ended: 'paid' as const }, { kind: 'pending' }]) assert.equal(offSale(access), null);
    for (const kind of ['paid', 'cancelled', 'past_due']) {
      const access = { kind, fullAccess: true, until: '2027-01-10T12:00:00.000Z' };
      assert.deepEqual(offSale(access), membershipView(session(access, reader, billing), 'en'));
      assert.equal(offSale(access)?.plans, false);
    }
  }
});

test('a subscription whose payment failed or is being checked is managed, with no second plan offered', () => {
  for (const plusOnSale of [true, false]) for (const [access, line] of [
    [{ kind: 'pending', subscribed: true, description: 'Payment status is being checked.' }, 'Payment status is being checked.'],
    [{ kind: 'expired', ended: 'paid' as const, subscribed: true }, /^Paid access has ended\. You see matches 48 hours/],
  ] as const) {
    const view = membershipView(session(access, reader, true, plusOnSale), 'en');
    assert.deepEqual([view?.heading, view?.plans, view?.action], ['Your Plus edition.', false, 'manage']);
    const shown = view?.box?.kind === 'status' ? view.box.line ?? '' : '';
    if (typeof line === 'string') assert.equal(shown, line); else assert.match(shown, line);
    assert.equal(membershipView(session(access, reader, false, plusOnSale), 'en')?.action, null);
  }
});

test('the plans are USD 3 a week and USD 10 a month in every language, monthly first chosen', () => {
  assert.deepEqual(membershipPlans.map(plan => [plan.plan, planPrice(plan, 'en'), plan.per]), [['weekly', 'USD 3', '/week'], ['monthly', 'USD 10', '/month']]);
  for (const locale of ['de', 'fr', 'it', 'es'] as const) assert.deepEqual(membershipPlans.map(plan => planPrice(plan, locale)), ['USD 3', 'USD 10']);
  assert.equal(DEFAULT_PLAN, 'monthly');
});
