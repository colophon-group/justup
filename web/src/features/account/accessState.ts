// What Settings says under YOUR ACCESS: the plan the session shows, with a date only when the server sent one.
// While Plus is not on sale (`plusOnSale`) no text here names a plan, a week or a subscription to someone without one.
import type { Session } from '../../api/types.ts';
import { signedInBefore } from '../../app/signedInBefore.ts';
import { accountPlan } from '../../shared/account.ts';
import { formattingLocale, type InterfaceLocale } from '../../i18n/locales.ts';
import { translate, translateNotice } from '../../i18n/messages.ts';
import { FACTS } from '../../../policies/content.ts';

export type AccessState =
  /** `freeWeek`: the page offers a first free week to this reader. */
  | { kind: 'guest'; freeWeek: boolean }
  /** Free full access without an end. */
  | { kind: 'open-ended' }
  /** `paymentDue`: a subscription exists as well, and waits for a payment. */
  | { kind: 'free-period'; legacy: boolean; until: string; paymentDue: boolean }
  | { kind: 'plus'; renews: boolean; until: string | null }
  /** A renewal failed and the paid period is over: the subscription exists and waits for a payment. */
  | { kind: 'payment-due' }
  /** A subscription exists, and whether its period is paid is being checked. */
  | { kind: 'payment-check'; description: string | null }
  | { kind: 'free-period-ended' }
  | { kind: 'paid-ended' }
  /** Any other account state (such as an account being deleted): only the server's description. */
  | { kind: 'other'; description: string | null };

/**
 * Whether the page offers a free week: to a signed-out reader while Plus is on sale, and not where somebody has signed
 * in before, because their week may be used.
 */
export function offersFreeWeek(session: Session | null, before = signedInBefore()): boolean {
  return !!session && !session.user && session.plusOnSale && !before;
}

export function accessState(session: Session | null): AccessState {
  if (!session?.user) return { kind: 'guest', freeWeek: offersFreeWeek(session) };
  const access = session.access, until = access.until ?? null;
  const plan = accountPlan(access);
  // While a period is being billed, `until` is only the limit of that wait. The reader who cancelled pays for all of it.
  if (plan === 'plus') return { kind: 'plus', renews: access.kind === 'paid' && !access.renewalStopped, until: access.renewalStopped && access.billedUntil !== undefined ? access.billedUntil : until };
  if (plan === 'open-ended') return { kind: 'open-ended' };
  if ((plan === 'free-week' || plan === 'welcome-month') && until) return { kind: 'free-period', legacy: plan === 'welcome-month', until, paymentDue: access.paymentDue === true };
  if (access.kind === 'past_due') return { kind: 'payment-due' };
  if (access.kind === 'pending' && access.subscribed) return { kind: 'payment-check', description: access.description ?? null };
  if (access.kind === 'expired' && access.ended === 'free_period') return { kind: 'free-period-ended' };
  if (access.kind === 'expired' && access.ended === 'paid') return { kind: 'paid-ended' };
  return { kind: 'other', description: access.description ?? null };
}

/** True while a confirmed account deletion waits for billing to finish stopping. */
export function isDeletionUnderWay(session: Session | null): boolean {
  return session?.access.kind === 'pending' && session.access.description === 'Your account is being deleted.';
}

/** A day as Settings and the results panel write it: "17 December 2026", "17. Dezember 2026". */
export function accessDate(value: string, locale: InterfaceLocale): string {
  return new Date(value).toLocaleDateString(formattingLocale(locale), { day: 'numeric', month: 'long', year: 'numeric' });
}

/** What deleting the account does to a subscription, or null without one. */
export function deletionEndsSubscription(session: Session | null, locale: InterfaceLocale): string | null {
  if (!session?.access.subscribed) return null;
  const state = accessState(session);
  return state.kind === 'plus' && state.until
    ? translate(locale, 'Your subscription ends at once. Paid access until {date} is lost.', { date: accessDate(state.until, locale) })
    : translate(locale, 'Your subscription ends at once.');
}

/** What a reader sees without full access, for as long as Plus cannot be bought. `ended` is the grant that ended last. */
export function delayedAccessText(ended: 'free_period' | 'paid' | null, locale: InterfaceLocale): string {
  const delay = translate(locale, 'You see matches {hours} hours after we first find them. Your searches and followed companies stay saved.', { hours: FACTS.visitorDelayHours });
  return ended === 'paid' ? `${translate(locale, 'Paid access has ended.')} ${delay}` : delay;
}

export function accessText(state: AccessState, plusOnSale: boolean, locale: InterfaceLocale): { heading: string | null; body: string | null } {
  const t = translate.bind(null, locale);
  const dated = (key: 'Full access until {date}.' | 'Renews on {date}.' | 'Access continues until {date}.', until: string | null) =>
    until ? t(key, { date: accessDate(until, locale) }) : null;
  switch (state.kind) {
    case 'guest': return { heading: t('Signed out'), body: t(state.freeWeek ? 'Your first week of full access is free. No card required.' : 'Sign in to see the newest matches.') };
    case 'open-ended': return { heading: null, body: t('You have full access.') };
    case 'free-period': return { heading: t(state.legacy ? 'Welcome month' : 'Free week'), body: [
      dated('Full access until {date}.', state.until), state.paymentDue ? t('Your last payment failed. Update your payment method to keep full access after your free period.') : null,
    ].filter(Boolean).join(' ') || null };
    case 'plus': return { heading: t('Justup Plus'), body: dated(state.renews ? 'Renews on {date}.' : 'Access continues until {date}.', state.until) };
    case 'payment-due': return { heading: t('Justup Plus'), body: t('Your last payment failed. Update your payment method to get full access back.') };
    case 'payment-check': return { heading: plusOnSale ? t('Justup Plus') : null, body: state.description ? translateNotice(locale, state.description) : null };
    case 'free-period-ended': return !plusOnSale ? { heading: null, body: delayedAccessText('free_period', locale) } : { heading: t('Free period ended'), body: t('Your searches and followed companies stay saved. Subscribe to see the latest matches.') };
    case 'paid-ended': return !plusOnSale ? { heading: null, body: delayedAccessText('paid', locale) } : { heading: t('Paid access ended'), body: t('Your searches and followed companies stay saved. Subscribe to see the latest matches.') };
    case 'other': return { heading: null, body: state.description ? translateNotice(locale, state.description) : null };
  }
}
