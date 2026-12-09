// Top bar presentation: the edition date and the signed-in account summary.
import { formattingLocale, type InterfaceLocale } from '../i18n/locales.ts';
import type { Session } from '../api/types.ts';

export type AccountPlan = 'plus' | 'free-week' | 'welcome-month' | 'free';

/** The edition date in the interface locale's long form, upper-cased, e.g. "SUNDAY, 6 DECEMBER 2026". */
export function editionDate(iso: string, locale: InterfaceLocale): string {
  return new Date(iso).toLocaleDateString(formattingLocale(locale), { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })
    .toLocaleUpperCase(locale);
}

/** The edition day as a machine-readable date for `<time dateTime>`. */
export function editionDay(iso: string): string {
  return new Date(iso).toISOString().slice(0, 10);
}

/** Paid access in any billing state is Plus; an active free period is the free week or, for legacy accounts, the welcome month; everything else is the free plan. */
export function accountPlan(access: Session['access']): AccountPlan {
  if (access.kind === 'paid' || access.kind === 'cancelled' || access.kind === 'past_due') return 'plus';
  if (access.kind === 'free' && access.fullAccess) return access.legacy ? 'welcome-month' : 'free-week';
  return 'free';
}

/** The first two characters of the account name, upper-cased in the interface locale. */
export function accountInitials(username: string, locale: InterfaceLocale): string {
  return Array.from(username.trim()).slice(0, 2).join('').toLocaleUpperCase(locale);
}
