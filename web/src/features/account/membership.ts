// What the membership page offers for a session: the free-week box or the current access, the plan choice
// and what its button does. Dates appear only when the session carries them. While Plus is not on sale the page is
// for subscribers only.
import type { BillingPlan, Session } from '../../api/types.ts';
import type { InterfaceLocale } from '../../i18n/locales.ts';
import { translate, type MessageKey } from '../../i18n/messages.ts';
import { hasSubscription } from '../../shared/account.ts';
import { accessDate, accessState, accessText } from './accessState.ts';

/**
 * Plus is sold at these amounts, weekly or monthly. The page shows them to visitors and while no Stripe action can
 * run, when no server offer can be read, so this is the one place they are written.
 */
export const membershipPlans = [
  { plan: 'weekly', name: 'Weekly', currency: 'USD', amount: 3, per: '/week' },
  { plan: 'monthly', name: 'Monthly', currency: 'USD', amount: 10, per: '/month' },
] as const satisfies readonly { plan: BillingPlan; name: MessageKey; currency: string; amount: number; per: MessageKey }[];
export const DEFAULT_PLAN: BillingPlan = 'monthly';

/** A plan price in the form salaries use, currency code first: "USD 3", "USD 10". */
export function planPrice(plan: { currency: string; amount: number }, locale: InterfaceLocale): string {
  return `${plan.currency} ${new Intl.NumberFormat(locale).format(plan.amount)}`;
}

export type MembershipBox =
  /** "Your first week": a visitor signs in for it, where nobody has signed in before. */
  | { kind: 'free-week' }
  /** The current free period or Plus, with its date line when the session has one. */
  | { kind: 'status'; eyebrow: MessageKey; line: string | null };

export interface MembershipView {
  heading: MessageKey;
  box: MembershipBox | null;
  /** The plan radios with their prices, for everyone without a subscription. */
  plans: boolean;
  /** With Plus: the plan the reader has. */
  current: BillingPlan | null;
  /**
   * The page's button, only while the server can bill: "Continue with Plus ↗" (sign-in for visitors, Stripe
   * Checkout for accounts without a subscription) or, with one, "Manage plan ↗" (the Stripe billing portal). Accounts
   * the server cannot sell to now (`pending`: payment or deletion being settled) get
   * no button.
   */
  action: 'sign-in' | 'checkout' | 'manage' | null;
  /**
   * With Plus or a payment due: "Cancel renewal" or, while the server can bill, "Resume renewal". `confirm` is
   * what the dialog says before cancelling. `unconfirmed`: the reader has cancelled, Stripe does not have it yet,
   * and the reader can take it back.
   */
  renewal: { change: 'cancel'; confirm: string } | { change: 'resume'; unconfirmed?: true } | null;
  hint: string | null;
}

/** Why the server did not change the renewal, by the code of the operation. */
export const renewalRefusals: Partial<Record<string, MessageKey>> = {
  billing_subscription_ended: 'Your subscription has ended. Choose a plan to continue.',
  billing_renewal_refused: 'This subscription cannot be renewed because a payment was refunded or disputed. You can choose a plan again when it ends.',
};

/** Accounts whose checkout the server refuses: payment or deletion is being settled. */
const cannotBuy = new Set(['pending']);

/** What cancelling means for a subscriber whose payments are in order. */
function cancelText(session: Session, locale: InterfaceLocale): string {
  const billedUntil = session.access.billedUntil;
  if (billedUntil === undefined) return translate(locale, 'Your access stays open through the current paid period. Your searches and followed companies stay saved.');
  return billedUntil
    ? translate(locale, 'Your next period has started and its payment is already being taken. If you cancel now, you still pay for it and your access runs until {date}. Your searches and followed companies stay saved.', { date: accessDate(billedUntil, locale) })
    : translate(locale, 'Your next period has started and its payment is already being taken. If you cancel now, you still pay for it and your access runs until it ends. Your searches and followed companies stay saved.');
}

/** What the reader can do about the renewal. Cancelling waits for Stripe on the server, so it is offered while billing is closed too. */
function renewalChange(session: Session, stopped: boolean, confirm: string): MembershipView['renewal'] {
  const open = session.capabilities.billing === true;
  if (session.access.cancelling) return open ? { change: 'resume', unconfirmed: true } : null;
  if (stopped) return open ? { change: 'resume' } : null;
  return session.capabilities.cancelRenewal === true ? { change: 'cancel', confirm } : null;
}

/** The renewal of a subscription that waits for a payment. */
function unpaidRenewal(session: Session, locale: InterfaceLocale): MembershipView['renewal'] {
  return renewalChange(session, false, translate(locale, 'Your last payment failed, so your subscription ends now and no further payment is taken. Your searches and followed companies stay saved.'));
}

/** The renewal of a subscription whose payment is being checked. */
function checkedRenewal(session: Session, locale: InterfaceLocale): MembershipView['renewal'] {
  return renewalChange(session, session.access.renewalStopped === true, translate(locale, 'Your last payment is still being checked. If you cancel now, your subscription no longer renews, but a payment that has already started can still be taken. Your searches and followed companies stay saved.'));
}

/** Null before the session is known, and for everyone but subscribers while Plus is not on sale. */
export function membershipView(session: Session | null, locale: InterfaceLocale): MembershipView | null {
  if (!session) return null;
  const state = accessState(session), billing = session.capabilities.billing === true, line = accessText(state, session.plusOnSale, locale).body;
  const subscriber = hasSubscription(session);
  if (!session.plusOnSale && !subscriber) return null;
  const freeHint = translate(locale, 'No automatic charge at the end of your free period.');
  switch (state.kind) {
    case 'guest':
      return { heading: 'Keep your edition coming.', box: state.freeWeek ? { kind: 'free-week' } : null, plans: true, current: null, action: billing ? 'sign-in' : null, renewal: null,
        hint: state.freeWeek ? freeHint : translate(locale, 'Cancelling renewal keeps access open through your paid period.') };
    case 'plus':
      return {
        heading: 'Your Plus edition.', box: { kind: 'status', eyebrow: 'Plus active', line },
        plans: false, current: session.access.plan ?? null, action: billing ? 'manage' : null,
        renewal: renewalChange(session, session.access.renewalStopped === true, cancelText(session, locale)),
        hint: translate(locale, 'Cancelling renewal keeps access open through your paid period.'),
      };
    case 'payment-due':
      return {
        heading: 'Your Plus edition.', box: { kind: 'status', eyebrow: 'Justup Plus', line },
        plans: false, current: null, action: billing ? 'manage' : null, renewal: unpaidRenewal(session, locale), hint: null,
      };
    case 'payment-check':
      return {
        heading: 'Your Plus edition.', box: { kind: 'status', eyebrow: 'Justup Plus', line },
        plans: false, current: null, action: billing ? 'manage' : null, renewal: checkedRenewal(session, locale), hint: null,
      };
    case 'free-period':
      return {
        heading: 'Keep your edition coming.',
        box: { kind: 'status', eyebrow: state.legacy ? 'Welcome month' : 'Free week active', line },
        plans: !subscriber, current: null, action: !billing ? null : subscriber ? 'manage' : 'checkout',
        renewal: state.paymentDue ? unpaidRenewal(session, locale) : subscriber ? checkedRenewal(session, locale) : null,
        // Beside the button, the sentence about the free period would read as if buying cost nothing yet.
        hint: subscriber ? null : billing ? translate(locale, 'If you subscribe now, you pay today and your paid period starts today. Your free access until {date} is not added.', { date: accessDate(state.until, locale) }) : freeHint,
      };
    default:
      // The renewal failed or the payment is being checked: the subscription is managed, and a second one not offered.
      if (subscriber) return {
        heading: 'Your Plus edition.', box: { kind: 'status', eyebrow: 'Your access', line: accessText(state, false, locale).body },
        plans: false, current: null, action: billing ? 'manage' : null,
        renewal: session.access.paymentDue ? unpaidRenewal(session, locale) : checkedRenewal(session, locale), hint: null,
      };
      return {
        heading: 'Keep your edition coming.',
        box: null,
        plans: true, current: null, action: billing && !cannotBuy.has(session.access.kind) ? 'checkout' : null, renewal: null,
        // No free period is ahead: any purchase is charged at once.
        hint: null,
      };
  }
}
