// Top bar presentation: the edition date.
import { formattingLocale, type InterfaceLocale } from '../i18n/locales.ts';

// A time zone of undefined means the reader's own. The server render and the hydration that must match it use UTC.

/** The edition date in the interface locale's long form, upper-cased, e.g. "SUNDAY, 6 DECEMBER 2026". */
export function editionDate(iso: string, locale: InterfaceLocale, timeZone: string | undefined): string {
  return new Date(iso).toLocaleDateString(formattingLocale(locale), { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone })
    .toLocaleUpperCase(locale);
}

/** The edition day as a machine-readable date for `<time dateTime>`. */
export function editionDay(iso: string, timeZone: string | undefined): string {
  // Swedish formats dates as YYYY-MM-DD.
  return new Date(iso).toLocaleDateString('sv-SE', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone });
}
