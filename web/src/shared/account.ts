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

/** The name shown for an account: the part of its address before the @, with separators as spaces. */
export function accountName(email: string): string {
  const local = email.split('@')[0] ?? '';
  return local.replace(/[._-]+/gu, ' ').trim() || local;
}

/** The first two characters of the account name, upper-cased in the interface locale. */
export function accountInitials(email: string, locale: InterfaceLocale): string {
  return Array.from(accountName(email)).slice(0, 2).join('').toLocaleUpperCase(locale);
}

/** `attempted` is the address as typed or, after a reload, as the session shortens it: `r…@example.test`. */
export function sameAddress(email: string, attempted: string): boolean {
  const [start = '', domain] = attempted.trim().toLowerCase().split('…');
  return domain === undefined ? email === start : email.startsWith(start) && email.slice(email.indexOf('@')) === domain;
}
