// What Settings says under YOUR ACCESS: the plan the session shows, with a date only when the server sent one.
import type { Session } from '../../api/types.ts';
import { accountPlan } from '../../shared/account.ts';
import { formattingLocale, type InterfaceLocale } from '../../i18n/locales.ts';
import { translate, translateNotice } from '../../i18n/messages.ts';

export type AccessState =
  | { kind: 'guest' }
  /** `paymentDue`: a subscription exists as well, and waits for a payment. */
  | { kind: 'free-period'; legacy: boolean; until: string | null; paymentDue: boolean }
  | { kind: 'plus'; renews: boolean; until: string | null }
  /** A renewal failed and the paid period is over: the subscription exists and waits for a payment. */
  | { kind: 'payment-due' }
  /** A subscription exists, and whether its period is paid is being checked. */
  | { kind: 'payment-check'; description: string | null }
  | { kind: 'free-period-ended' }
  | { kind: 'paid-ended' }
  /** Any other account state (free period not started, account being deleted): only the server's description. */
  | { kind: 'other'; description: string | null };

export function accessState(session: Session | null): AccessState {
  if (!session?.user) return { kind: 'guest' };
  const access = session.access, until = access.until ?? null;
  const plan = accountPlan(access);
  // While a period is being billed, `until` is only the limit of that wait. The reader who cancelled pays for all of it.
  if (plan === 'plus') return { kind: 'plus', renews: access.kind === 'paid' && !access.renewalStopped, until: access.renewalStopped && access.billedUntil !== undefined ? access.billedUntil : until };
  if (plan === 'free-week' || plan === 'welcome-month') return { kind: 'free-period', legacy: plan === 'welcome-month', until, paymentDue: access.paymentDue === true };
  if (access.kind === 'past_due') return { kind: 'payment-due' };
  if (access.kind === 'pending' && access.subscribed) return { kind: 'payment-check', description: access.description ?? null };
  if (access.kind === 'expired' && access.ended === 'free_period') return { kind: 'free-period-ended' };
  if (access.kind === 'expired' && access.ended === 'paid') return { kind: 'paid-ended' };
  return { kind: 'other', description: access.description ?? null };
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

export function accessText(state: AccessState, locale: InterfaceLocale): { heading: string | null; body: string | null } {
  const t = translate.bind(null, locale);
  const dated = (key: 'Full access until {date}.' | 'Renews on {date}.' | 'Access continues until {date}.', until: string | null) =>
    until ? t(key, { date: accessDate(until, locale) }) : null;
  switch (state.kind) {
    case 'guest': return { heading: t('Signed out'), body: t('Your first week of full access is free. No card required.') };
    case 'free-period': return { heading: t(state.legacy ? 'Welcome month' : 'Free week'), body: [
      dated('Full access until {date}.', state.until), state.paymentDue ? t('Your last payment failed. Update your payment method to keep full access after your free period.') : null,
    ].filter(Boolean).join(' ') || null };
    case 'plus': return { heading: t('Justup Plus'), body: dated(state.renews ? 'Renews on {date}.' : 'Access continues until {date}.', state.until) };
    case 'payment-due': return { heading: t('Justup Plus'), body: t('Your last payment failed. Update your payment method to get full access back.') };
    case 'payment-check': return { heading: t('Justup Plus'), body: state.description ? translateNotice(locale, state.description) : null };
    case 'free-period-ended': return { heading: t('Free period ended'), body: t('Your searches and followed companies stay saved. Subscribe to see the latest matches.') };
    case 'paid-ended': return { heading: t('Paid access ended'), body: t('Your searches and followed companies stay saved. Subscribe to see the latest matches.') };
    case 'other': return { heading: null, body: state.description ? translateNotice(locale, state.description) : null };
  }
}
