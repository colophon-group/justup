// Top bar presentation: the edition date.
import { formattingLocale, type InterfaceLocale } from '../i18n/locales.ts';

/** The edition date in the interface locale's long form, upper-cased, e.g. "SUNDAY, 6 DECEMBER 2026". */
export function editionDate(iso: string, locale: InterfaceLocale): string {
  return new Date(iso).toLocaleDateString(formattingLocale(locale), { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })
    .toLocaleUpperCase(locale);
}

/** The edition day as a machine-readable date for `<time dateTime>`. */
export function editionDay(iso: string): string {
  return new Date(iso).toISOString().slice(0, 10);
}
