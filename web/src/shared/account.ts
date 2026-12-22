// The account summary shared by the top bar and the results panel: the plan an access state belongs to and
// the account initials.
import type { InterfaceLocale } from '../i18n/locales.ts';
import type { Session } from '../api/types.ts';

export type AccountPlan = 'plus' | 'free-week' | 'welcome-month' | 'free';

/** Paid access in any billing state is Plus while it lasts; an active free period is the free week or, for legacy accounts, the welcome month; everything else is the free plan. */
export function accountPlan(access: Session['access']): AccountPlan {
  if (access.kind === 'paid' || access.kind === 'cancelled' || (access.kind === 'past_due' && access.fullAccess)) return 'plus';
  if (access.kind === 'free' && access.fullAccess) return access.legacy ? 'welcome-month' : 'free-week';
  return 'free';
}

/** The first two characters of the account name, upper-cased in the interface locale. */
export function accountInitials(username: string, locale: InterfaceLocale): string {
  return Array.from(username.trim()).slice(0, 2).join('').toLocaleUpperCase(locale);
}
