import assert from 'node:assert/strict';
import test from 'node:test';
import type { Session } from '../../api/types.ts';
import { accessDate, accessState, accessText, deletionEndsSubscription, isDeletionUnderWay, offersFreeWeek } from './accessState.ts';
import { INTERFACE_LOCALES } from '../../i18n/locales.ts';
import { translate } from '../../i18n/messages.ts';

const session = (access: Partial<Session['access']>, user: Session['user'] = { id: 'reader', email: 'reader@example.test' }) =>
  ({ user, access: { kind: 'free', fullAccess: false, legacy: false, billingEnabled: false, ...access } }) as Session;

test('the access state follows the session and keeps only the dates the server sent', () => {
  assert.deepEqual(accessState(null), { kind: 'guest', freeWeek: false });
  assert.deepEqual(accessState({ ...session({ kind: 'guest' }, null), plusOnSale: true }), { kind: 'guest', freeWeek: true });
  assert.deepEqual(accessState(session({ kind: 'free', fullAccess: true, until: '2026-12-17T12:00:00.000Z' })), { kind: 'free-period', legacy: false, until: '2026-12-17T12:00:00.000Z', paymentDue: false });
  assert.deepEqual(accessState(session({ kind: 'free', fullAccess: true, legacy: true, until: '2027-01-05T12:00:00.000Z' })), { kind: 'free-period', legacy: true, until: '2027-01-05T12:00:00.000Z', paymentDue: false });
  assert.deepEqual(accessState(session({ kind: 'free', fullAccess: true, until: null })), { kind: 'open-ended' });
  assert.deepEqual(accessState(session({ kind: 'paid', fullAccess: true, until: '2027-01-05T12:00:00.000Z' })), { kind: 'plus', renews: true, until: '2027-01-05T12:00:00.000Z' });
  for (const kind of ['cancelled', 'past_due']) assert.deepEqual(accessState(session({ kind, fullAccess: true, until: null })), { kind: 'plus', renews: false, until: null });
  // A period being billed: `until` limits the wait for the payment, and a reader who cancelled has the whole period.
  const billed = { kind: 'paid', fullAccess: true, until: '2027-01-05T15:00:00.000Z', billedUntil: '2027-02-05T12:00:00.000Z' };
  assert.deepEqual(accessState(session({ ...billed, renewalStopped: false })), { kind: 'plus', renews: true, until: '2027-01-05T15:00:00.000Z' });
  assert.deepEqual(accessState(session({ ...billed, renewalStopped: true })), { kind: 'plus', renews: false, until: '2027-02-05T12:00:00.000Z' });
  assert.deepEqual(accessState(session({ ...billed, billedUntil: null, renewalStopped: true })), { kind: 'plus', renews: false, until: null });
  assert.deepEqual(accessState(session({ kind: 'past_due' })), { kind: 'payment-due' });
  assert.deepEqual(accessState(session({ kind: 'expired', ended: 'free_period', description: 'Your free period has ended.' })), { kind: 'free-period-ended' });
  assert.deepEqual(accessState(session({ kind: 'expired', ended: 'paid', description: 'Paid access has ended.' })), { kind: 'paid-ended' });
  assert.deepEqual(accessState(session({ kind: 'expired', description: 'Your free period has ended.' })), { kind: 'other', description: 'Your free period has ended.' });
  assert.deepEqual(accessState(session({ kind: 'pending', description: 'Payment status is being checked.' })), { kind: 'other', description: 'Payment status is being checked.' });
  assert.deepEqual(accessState(session({ kind: 'pending' })), { kind: 'other', description: null });
  assert.deepEqual(accessState(session({ kind: 'pending', subscribed: true, description: 'Payment status is being checked.' })), { kind: 'payment-check', description: 'Payment status is being checked.' });
});

test('plan-state text in each state, with the date written in the interface language', () => {
  assert.deepEqual(accessText({ kind: 'guest', freeWeek: true }, true, 'en'), { heading: 'Signed out', body: 'Your first week of full access is free. No card required.' });
  assert.deepEqual(accessText({ kind: 'free-period', legacy: false, until: '2026-12-17T12:00:00.000Z', paymentDue: false }, true, 'en'), { heading: 'Free week', body: 'Full access until 17 December 2026.' });
  assert.deepEqual(accessText({ kind: 'free-period', legacy: true, until: '2027-01-05T12:00:00.000Z', paymentDue: false }, true, 'de'), { heading: 'Willkommensmonat', body: 'Voller Zugang bis 5. Januar 2027.' });
  assert.deepEqual(accessText({ kind: 'plus', renews: true, until: '2027-01-05T12:00:00.000Z' }, true, 'en'), { heading: 'Justup Plus', body: 'Renews on 5 January 2027.' });
  assert.deepEqual(accessText({ kind: 'plus', renews: false, until: '2027-01-05T12:00:00.000Z' }, true, 'fr'), { heading: 'Justup Plus', body: 'Accès maintenu jusqu’au 5 janvier 2027.' });
  assert.deepEqual(accessText({ kind: 'plus', renews: true, until: null }, true, 'en'), { heading: 'Justup Plus', body: null });
  assert.equal(accessText(accessState(session({ kind: 'free', fullAccess: true, until: '2026-12-17T12:00:00.000Z', paymentDue: true })), true, 'en').body, 'Full access until 17 December 2026. Your last payment failed. Update your payment method to keep full access after your free period.');
  assert.deepEqual(accessText({ kind: 'payment-due' }, true, 'en'), { heading: 'Justup Plus', body: 'Your last payment failed. Update your payment method to get full access back.' });
  assert.deepEqual(accessText({ kind: 'payment-check', description: 'Payment status is being checked.' }, true, 'de'), { heading: 'Justup Plus', body: 'Der Zahlungsstatus wird geprüft.' });
  assert.deepEqual(accessText({ kind: 'payment-check', description: 'Payment status is being checked.' }, false, 'en'), { heading: null, body: 'Payment status is being checked.' });
  assert.deepEqual(accessText({ kind: 'free-period-ended' }, true, 'en'), { heading: 'Free period ended', body: 'Your searches and followed companies stay saved. Subscribe to see the latest matches.' });
  assert.deepEqual(accessText({ kind: 'paid-ended' }, true, 'en'), { heading: 'Paid access ended', body: 'Your searches and followed companies stay saved. Subscribe to see the latest matches.' });
  assert.deepEqual(accessText({ kind: 'paid-ended' }, true, 'de'), { heading: 'Bezahlter Zugang abgelaufen', body: translate('de', 'Your searches and followed companies stay saved. Subscribe to see the latest matches.') });
  assert.deepEqual(accessText({ kind: 'other', description: 'Payment status is being checked.' }, true, 'en'), { heading: null, body: 'Payment status is being checked.' });
  assert.deepEqual(accessText({ kind: 'other', description: null }, true, 'en'), { heading: null, body: null });
});

test('while Plus is not on sale the access text names no plan, week, card or subscription to someone without one', () => {
  const until = '2026-12-17T12:00:00.000Z', delayed = 'You see matches 48 hours after we first find them. Your searches and followed companies stay saved.';
  assert.deepEqual(accessText({ kind: 'open-ended' }, false, 'en'), { heading: null, body: 'You have full access.' });
  assert.deepEqual(accessText({ kind: 'guest', freeWeek: false }, false, 'en'), { heading: 'Signed out', body: 'Sign in to see the newest matches.' });
  assert.deepEqual(accessText({ kind: 'free-period-ended' }, false, 'en'), { heading: null, body: delayed });
  assert.deepEqual(accessText({ kind: 'paid-ended' }, false, 'en'), { heading: null, body: `Paid access has ended. ${delayed}` });
  // A free week that still runs keeps its date, and a subscriber keeps the plan.
  for (const state of [{ kind: 'free-period', legacy: false, until, paymentDue: false }, { kind: 'free-period', legacy: false, until, paymentDue: true }, { kind: 'payment-due' }, { kind: 'plus', renews: true, until }] as const)
    assert.deepEqual(accessText(state, false, 'en'), accessText(state, true, 'en'));
  const offer = /Plus|stripe|usd|abonn|abbon|suscri|subscri|woche|semaine|settimana|semana|week|karte|carte|carta|tarjeta|card|\d{4}/u;
  for (const locale of INTERFACE_LOCALES) for (const state of [{ kind: 'guest', freeWeek: false }, { kind: 'open-ended' }, { kind: 'free-period-ended' }, { kind: 'paid-ended' }] as const) {
    const { heading, body } = accessText(state, false, locale);
    assert.doesNotMatch(`${heading ?? ''} ${body ?? ''}`, offer, `${locale} ${state.kind}`);
  }
});

test('a free week is offered only to a signed-out reader while Plus is on sale, and not where somebody has signed in before', () => {
  const guest = { ...session({ kind: 'guest' }, null), plusOnSale: true };
  assert.equal(offersFreeWeek(guest, false), true);
  assert.equal(offersFreeWeek(guest, true), false);
  assert.equal(offersFreeWeek({ ...guest, plusOnSale: false }, false), false);
  assert.equal(offersFreeWeek({ ...session({}), plusOnSale: true }, false), false);
  assert.equal(offersFreeWeek(null, false), false);
});

test('deleting an account names the subscription it ends and the paid time it loses', () => {
  const until = '2027-01-05T12:00:00.000Z', paid = session({ kind: 'paid', fullAccess: true, subscribed: true, until });
  assert.equal(deletionEndsSubscription(paid, 'en'), 'Your subscription ends at once. Paid access until 5 January 2027 is lost.');
  assert.equal(deletionEndsSubscription(session({ kind: 'cancelled', fullAccess: true, subscribed: true, until }), 'de'), 'Dein Abo endet sofort. Der bezahlte Zugang bis 5. Januar 2027 geht verloren.');
  for (const access of [{ kind: 'expired', ended: 'paid' as const }, { kind: 'pending' }]) assert.equal(deletionEndsSubscription(session({ ...access, subscribed: true }), 'en'), 'Your subscription ends at once.');
  for (const none of [null, session({ kind: 'guest' }, null), session({ kind: 'free', fullAccess: true, until }), session({ kind: 'expired', ended: 'paid' })]) assert.equal(deletionEndsSubscription(none, 'en'), null);
});

test('access dates are whole days in the interface locale', () => {
  assert.equal(accessDate('2027-01-05T12:00:00.000Z', 'en'), '5 January 2027');
  assert.equal(accessDate('2027-01-05T12:00:00.000Z', 'it'), '5 gennaio 2027');
  assert.equal(accessDate('2027-01-05T12:00:00.000Z', 'es'), '5 de enero de 2027');
});

test('isDeletionUnderWay matches only an account whose confirmed deletion is waiting for billing', () => {
  assert.equal(isDeletionUnderWay(session({ kind: 'pending', description: 'Your account is being deleted.' })), true);
  assert.equal(isDeletionUnderWay(session({ kind: 'pending', description: 'Payment status is being checked.' })), false);
  assert.equal(isDeletionUnderWay(session({ kind: 'paid', fullAccess: true })), false);
  assert.equal(isDeletionUnderWay(null), false);
});
