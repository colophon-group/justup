// What the membership page offers for a session: the free-week box or the current access, the plan choice
// and what its button does. Dates appear only when the session carries them. While Plus is not on sale the page is
// for subscribers only.
import type { BillingPlan, Session } from '../../api/types.ts';
import type { InterfaceLocale } from '../../i18n/locales.ts';
import type { MessageKey } from '../../i18n/messages.ts';
import { hasSubscription } from '../../shared/account.ts';
import { accessState, accessText } from './accessState.ts';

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
  /**
   * The page's button, only while the server can bill: "Continue with Plus ↗" (sign-in for visitors, Stripe
   * Checkout for accounts without a subscription) or, with one, "Manage plan ↗" (the Stripe billing portal). Accounts
   * the server cannot sell to now (`pending`: payment or deletion being settled) get
   * no button.
   */
  action: 'sign-in' | 'checkout' | 'manage' | null;
  hint: MessageKey | null;
}

/** Accounts whose checkout the server refuses: payment or deletion is being settled. */
const cannotBuy = new Set(['pending']);

/** Null before the session is known, and for everyone but subscribers while Plus is not on sale. */
export function membershipView(session: Session | null, locale: InterfaceLocale): MembershipView | null {
  if (!session) return null;
  const state = accessState(session), billing = session.capabilities.billing === true, line = accessText(state, session.plusOnSale, locale).body;
  const subscriber = hasSubscription(session);
  if (!session.plusOnSale && !subscriber) return null;
  const freeHint: MessageKey = 'No automatic charge at the end of your free period.';
  switch (state.kind) {
    case 'guest':
      return { heading: 'Keep your edition coming.', box: state.freeWeek ? { kind: 'free-week' } : null, plans: true, action: billing ? 'sign-in' : null,
        hint: state.freeWeek ? freeHint : 'Cancelling renewal keeps access open through your paid period.' };
    case 'plus':
      return {
        heading: 'Your Plus edition.', box: { kind: 'status', eyebrow: 'Plus active', line },
        plans: false, action: billing ? 'manage' : null, hint: 'Cancelling renewal keeps access open through your paid period.',
      };
    case 'payment-due':
      return {
        heading: 'Your Plus edition.', box: { kind: 'status', eyebrow: 'Justup Plus', line },
        plans: false, action: billing ? 'manage' : null, hint: null,
      };
    case 'free-period':
      return {
        heading: 'Keep your edition coming.',
        box: { kind: 'status', eyebrow: state.legacy ? 'Welcome month' : 'Free week active', line },
        plans: !subscriber, action: !billing ? null : subscriber ? 'manage' : 'checkout', hint: subscriber ? null : freeHint,
      };
    default:
      // The renewal failed or the payment is being checked: the subscription is managed, and a second one not offered.
      if (subscriber) return {
        heading: 'Your Plus edition.', box: { kind: 'status', eyebrow: 'Your access', line: accessText(state, false, locale).body },
        plans: false, action: billing ? 'manage' : null, hint: null,
      };
      return {
        heading: 'Keep your edition coming.',
        box: null,
        plans: true, action: billing && !cannotBuy.has(session.access.kind) ? 'checkout' : null, hint: freeHint,
      };
  }
}
