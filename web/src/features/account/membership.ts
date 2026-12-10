// What the membership page offers for a session: the free-week box or the current access, the plan choice
// and what its button does. Dates appear only when the session carries them.
import type { BillingPlan, Session } from '../../api/types.ts';
import type { InterfaceLocale } from '../../i18n/locales.ts';
import type { MessageKey } from '../../i18n/messages.ts';
import { accessState, accessText } from './accessState.ts';

/** Plus is sold at these amounts (USD), weekly or monthly. */
export const membershipPlans = [
  { plan: 'weekly', name: 'Weekly', price: '$3', per: '/week' },
  { plan: 'monthly', name: 'Monthly', price: '$10', per: '/month' },
] as const satisfies readonly { plan: BillingPlan; name: MessageKey; price: string; per: MessageKey }[];
export const DEFAULT_PLAN: BillingPlan = 'monthly';

export type MembershipBox =
  /** "Your first week": a visitor signs in for it; an account that can start it starts it here. */
  | { kind: 'free-week'; action: 'sign-in' | 'activate' }
  /** The current free period or Plus, with its date line when the session has one. */
  | { kind: 'status'; eyebrow: MessageKey; line: string | null };

export interface MembershipView {
  heading: MessageKey;
  box: MembershipBox | null;
  /** The plan radios and "Continue with Plus ↗": sign-in for visitors, Stripe Checkout for accounts without Plus. */
  purchase: 'sign-in' | 'checkout' | null;
  hint: MessageKey;
}

export function membershipView(session: Session | null, locale: InterfaceLocale): MembershipView {
  const state = accessState(session);
  const freeHint: MessageKey = 'No automatic charge at the end of your free period.';
  switch (state.kind) {
    case 'guest':
      return { heading: 'Keep your edition coming.', box: { kind: 'free-week', action: 'sign-in' }, purchase: 'sign-in', hint: freeHint };
    case 'plus':
      return {
        heading: 'Your Plus edition.', box: { kind: 'status', eyebrow: 'Plus active', line: accessText(state, locale).body },
        purchase: null, hint: 'Cancelling renewal keeps access open through your paid period.',
      };
    case 'free-period':
      return {
        heading: 'Keep your edition coming.',
        box: { kind: 'status', eyebrow: state.legacy ? 'Welcome month' : 'Free week active', line: accessText(state, locale).body },
        purchase: 'checkout', hint: freeHint,
      };
    default:
      return {
        heading: 'Keep your edition coming.',
        box: session?.access.canActivateFreePeriod === true ? { kind: 'free-week', action: 'activate' } : null,
        purchase: 'checkout', hint: freeHint,
      };
  }
}

