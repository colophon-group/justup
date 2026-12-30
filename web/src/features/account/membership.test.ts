import assert from 'node:assert/strict';
import test from 'node:test';
import type { Session } from '../../api/types.ts';
import { POLICY_LOCALES } from '../../../policies/content.ts';
import { policyCopy } from '../../../policies/render.ts';
// @ts-expect-error The server's untyped catalogue is what the browser and notices have to match.
import { currentPrice } from '../../../../server/plus-catalogue.mjs';
import { DEFAULT_PLAN, membershipPlans, membershipView, planPrice } from './membership.ts';

const reader = { id: 'reader', email: 'reader@example.test' };
// Plus is on sale and a Stripe action can run unless a test says otherwise.
const session = (access: Partial<Session['access']>, user: Session['user'] = reader, billing = true, plusOnSale = true) =>
  ({ user, plusOnSale, access: { kind: 'free', fullAccess: false, legacy: false, billingEnabled: billing && !!user, ...access }, capabilities: { billing, cancelRenewal: billing } }) as unknown as Session;
const freeHint = 'No automatic charge at the end of your free period.';

test('a visitor is offered the free week and signs in to buy', () => {
  assert.deepEqual(membershipView(session({ kind: 'guest' }, null), 'en'), {
    heading: 'Keep your edition coming.', box: { kind: 'free-week' }, plans: true, current: null, action: 'sign-in', renewal: null, hint: freeHint,
  });
});

test('a free week or welcome month shows its end and says that buying now does not add it', () => {
  assert.deepEqual(membershipView(session({ kind: 'free', fullAccess: true, until: '2026-12-17T12:00:00.000Z' }), 'en'), {
    heading: 'Keep your edition coming.', box: { kind: 'status', eyebrow: 'Free week active', line: 'Full access until 17 December 2026.' },
    plans: true, current: null, action: 'checkout', renewal: null, hint: 'If you subscribe now, you pay today and your paid period starts today. Your free access until 17 December 2026 is not added.',
  });
  for (const locale of ['de', 'fr', 'it', 'es'] as const) {
    const { hint } = membershipView(session({ kind: 'free', fullAccess: true, until: '2026-12-17T12:00:00.000Z' }), locale)!;
    assert.match(hint ?? '', /17/); assert.doesNotMatch(hint ?? '', /If you subscribe/);
  }
  // Without a button to buy, there is nothing to warn about.
  assert.equal(membershipView(session({ kind: 'free', fullAccess: true, until: '2026-12-17T12:00:00.000Z' }, reader, false), 'en')?.hint, freeHint);
  assert.deepEqual(membershipView(session({ kind: 'free', fullAccess: true, legacy: true, until: '2027-01-05T12:00:00.000Z' }), 'de')?.box,
    { kind: 'status', eyebrow: 'Welcome month', line: 'Voller Zugang bis 5. Januar 2027.' });
  // A subscription that waits for a payment is paid, not bought again.
  const due = membershipView(session({ kind: 'free', fullAccess: true, until: '2026-12-17T12:00:00.000Z', paymentDue: true }), 'en');
  assert.deepEqual([due?.plans, due?.action, due?.hint], [false, 'manage', null]);
  assert.equal(due?.renewal?.change, 'cancel');
  assert.deepEqual(membershipView(session({ kind: 'free', fullAccess: true, until: '2026-12-17T12:00:00.000Z', paymentDue: true, cancelling: true }), 'en')?.renewal, { change: 'resume', unconfirmed: true });
});

test('Plus shows its renewal or access-until date and manages the plan in the billing portal', () => {
  const plus = (kind: string, until: string | null) => membershipView(session({ kind, fullAccess: true, until, plan: 'weekly', renewalStopped: kind === 'cancelled' }), 'en');
  assert.deepEqual(plus('paid', '2027-01-10T12:00:00.000Z'), {
    heading: 'Your Plus edition.', box: { kind: 'status', eyebrow: 'Plus active', line: 'Renews on 10 January 2027.' },
    plans: false, current: 'weekly', action: 'manage', renewal: { change: 'cancel', confirm: 'Your access stays open through the current paid period. Your searches and followed companies stay saved.' }, hint: 'Cancelling renewal keeps access open through your paid period.',
  });
  for (const kind of ['cancelled', 'past_due'])
    assert.deepEqual(plus(kind, '2027-01-10T12:00:00.000Z')?.box, { kind: 'status', eyebrow: 'Plus active', line: 'Access continues until 10 January 2027.' });
  assert.equal(plus('cancelled', null)?.renewal?.change, 'resume'); assert.equal(plus('past_due', null)?.renewal?.change, 'cancel');
  assert.deepEqual(plus('paid', null)?.box, { kind: 'status', eyebrow: 'Plus active', line: null });
});

test('while the next period is being billed, cancelling says that it is still paid and until when access runs', () => {
  const confirm = (billedUntil: string | null, locale: 'en' | 'de') => {
    const { renewal } = membershipView(session({ kind: 'paid', fullAccess: true, plan: 'weekly', until: '2027-01-10T15:00:00.000Z', billedUntil }), locale)!;
    return renewal?.change === 'cancel' ? renewal.confirm : null;
  };
  assert.equal(confirm('2027-01-17T12:00:00.000Z', 'en'), 'Your next period has started and its payment is already being taken. If you cancel now, you still pay for it and your access runs until 17 January 2027. Your searches and followed companies stay saved.');
  assert.match(confirm('2027-01-17T12:00:00.000Z', 'de') ?? '', /bis 17\. Januar 2027 offen/);
  assert.match(confirm(null, 'en') ?? '', /you still pay for it and your access runs until it ends/);
  // Cancelled during that time: the session is still "paid", and the page offers to resume.
  const stopped = membershipView(session({ kind: 'paid', fullAccess: true, plan: 'weekly', until: '2027-01-10T15:00:00.000Z', billedUntil: '2027-01-17T12:00:00.000Z', renewalStopped: true }), 'en')!;
  assert.deepEqual(stopped.renewal, { change: 'resume' });
  assert.deepEqual(stopped.box, { kind: 'status', eyebrow: 'Plus active', line: 'Access continues until 17 January 2027.' });
});

test('a cancellation that has not reached Stripe can be taken back, and nothing says that the renewal is cancelled', () => {
  const view = membershipView(session({ kind: 'paid', fullAccess: true, plan: 'weekly', until: '2027-01-10T12:00:00.000Z', renewalStopped: false, cancelling: true }), 'en')!;
  assert.deepEqual(view.renewal, { change: 'resume', unconfirmed: true });
  assert.deepEqual(view.box, { kind: 'status', eyebrow: 'Plus active', line: 'Renews on 10 January 2027.' });
  assert.deepEqual(membershipView(session({ kind: 'past_due', cancelling: true }), 'en')?.renewal, { change: 'resume', unconfirmed: true });
  assert.equal(membershipView(session({ kind: 'past_due', cancelling: true }, reader, false), 'en')?.renewal, null);
});

test('a failed renewal whose paid period is over leads to the billing portal, not to another purchase', () => {
  assert.deepEqual(membershipView(session({ kind: 'past_due' }), 'en'), {
    heading: 'Your Plus edition.', box: { kind: 'status', eyebrow: 'Justup Plus', line: 'Your last payment failed. Update your payment method to get full access back.' }, plans: false, current: null, action: 'manage', renewal: { change: 'cancel', confirm: 'Your last payment failed, so your subscription ends now and no further payment is taken. Your searches and followed companies stay saved.' }, hint: null,
  });
});

test('an account without full access buys Plus through Checkout, whatever ended', () => {
  for (const access of [{ kind: 'expired', ended: 'free_period' as const }, { kind: 'expired', ended: 'paid' as const }])
    assert.deepEqual(membershipView(session(access), 'en'), { heading: 'Keep your edition coming.', box: null, plans: true, current: null, action: 'checkout', renewal: null, hint: null });
});

test('a subscriber whose payment is being checked can manage and cancel, and is not offered another plan', () => {
  const checked = { kind: 'pending', subscribed: true, description: 'Payment status is being checked.' };
  const { renewal, ...view } = membershipView(session(checked), 'en')!;
  assert.deepEqual(view, { heading: 'Your Plus edition.', box: { kind: 'status', eyebrow: 'Justup Plus', line: 'Payment status is being checked.' }, plans: false, current: null, action: 'manage', hint: null });
  assert.match(renewal?.change === 'cancel' ? renewal.confirm : '', /^Your last payment is still being checked\./);
  assert.deepEqual(membershipView(session({ ...checked, renewalStopped: true }), 'en')?.renewal, { change: 'resume' });
  assert.deepEqual(membershipView(session({ ...checked, cancelling: true }), 'en')?.renewal, { change: 'resume', unconfirmed: true });
  // The same while a free period is still running.
  const free = membershipView(session({ kind: 'free', fullAccess: true, subscribed: true, until: '2026-12-17T12:00:00.000Z' }), 'en')!;
  assert.deepEqual([free.plans, free.action, free.renewal?.change, free.hint], [false, 'manage', 'cancel', null]);
});

test('an account that is being deleted sees the plans and no button', () => {
  // The server refuses its checkout (billing_termination_pending).
  assert.deepEqual(membershipView(session({ kind: 'pending' }), 'en'), { heading: 'Keep your edition coming.', box: null, plans: true, current: null, action: null, renewal: null, hint: null });
});

test('while no Stripe action can run there is no button to buy or manage; the plans and the rest stay', () => {
  const guest = membershipView(session({ kind: 'guest' }, null, false), 'en');
  assert.equal(guest?.action, null); assert.equal(guest?.plans, true); assert.deepEqual(guest?.box, { kind: 'free-week' });
  for (const access of [{ kind: 'expired', ended: 'paid' as const }, { kind: 'free', fullAccess: true, until: '2026-12-17T12:00:00.000Z' }]) {
    const view = membershipView(session(access, reader, false), 'en');
    assert.equal(view?.action, null); assert.equal(view?.plans, true);
  }
  const plus = membershipView(session({ kind: 'paid', fullAccess: true, until: '2027-01-10T12:00:00.000Z' }, reader, false), 'en');
  assert.equal(plus?.action, null); assert.equal(plus?.renewal, null); assert.equal(plus?.hint, 'Cancelling renewal keeps access open through your paid period.');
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

test('the web plan prices and all five locale notices match the server catalogue', () => {
  const weekly = currentPrice('weekly') as { plan: string; currency: string; amount: number; interval: string } | null;
  const monthly = currentPrice('monthly') as { plan: string; currency: string; amount: number; interval: string } | null;
  assert.ok(weekly && monthly);
  assert.deepEqual(membershipPlans.map(plan => plan.plan), ['weekly', 'monthly']);
  for (const plan of membershipPlans) {
    const line = currentPrice(plan.plan) as { currency: string; amount: number; interval: string } | null;
    assert.ok(line, plan.plan);
    assert.equal(plan.currency.toLowerCase(), line.currency);
    assert.equal(plan.amount * 100, line.amount);
    assert.equal(plan.per, `/${line.interval}`);
  }
  const currency = weekly.currency.toUpperCase(), weeklyUnits = weekly.amount / 100, monthlyUnits = monthly.amount / 100;
  assert.equal(monthly.currency.toUpperCase(), currency);
  const pricePattern = (units: number) => new RegExp(`(?:\\b${currency} ${units}\\b|\\b${units} ${currency}\\b)`, 'u');
  for (const locale of POLICY_LOCALES) {
    const text = policyCopy(locale, true)['usage.billing.prices'];
    const weeklyMatch = pricePattern(weeklyUnits).exec(text), monthlyMatch = pricePattern(monthlyUnits).exec(text);
    assert.ok(weeklyMatch, `${locale} missing weekly price`);
    assert.ok(monthlyMatch, `${locale} missing monthly price`);
    assert.ok(weeklyMatch.index < monthlyMatch.index, `${locale} weekly price should appear before monthly`);
  }
});

test('while billing is closed the renewal can be cancelled but not resumed', () => {
  const closed = (access: Partial<Session['access']>) => {
    const current = session({ kind: 'paid', fullAccess: true, plan: 'monthly', until: '2027-01-05T12:00:00.000Z', ...access }, undefined, false);
    return membershipView({ ...current, capabilities: { billing: false, cancelRenewal: true } }, 'en')!;
  };
  assert.deepEqual([closed({}).action, closed({}).renewal?.change], [null, 'cancel']);
  assert.equal(closed({ cancelling: true }).renewal, null); assert.equal(closed({ kind: 'cancelled', renewalStopped: true }).renewal, null);
});
