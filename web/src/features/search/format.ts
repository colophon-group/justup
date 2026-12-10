import type { Salary } from "../../api/types.ts";
import type { InterfaceLocale } from "../../i18n/locales.ts";
import { translate } from "../../i18n/messages.ts";
/**
 * The salary as "CHF 135,000–165,000 / year". `compact` is the result-row form: whole amounts from 1,000 in
 * thousands ("135k", "92.55k") and no unit for a yearly salary, so "CHF 135k–165k"; other periods keep their unit.
 * Amounts with a fraction are shown in full. Amounts are never rounded.
 */
export function salaryText(salary: Salary | null, locale: InterfaceLocale = 'en', { compact = false }: { compact?: boolean } = {}): string {
  if (!salary || (salary.min === null && salary.max === null)) return "";
  // Only whole amounts take the k form; with three fraction digits a whole amount stays exact (1,250 is "1.25k").
  const exact = new Intl.NumberFormat(locale, { maximumFractionDigits: 20 }),
    thousands = new Intl.NumberFormat(locale, { maximumFractionDigits: 3 });
  const format = (value: number) => compact && Number.isInteger(value) && Math.abs(value) >= 1000 ? `${thousands.format(value / 1000)}k` : exact.format(value);
  const amount = salary.min !== null && salary.max !== null
    ? salary.min === salary.max ? format(salary.min) : `${format(salary.min)}–${format(salary.max)}`
    : format(salary.min ?? salary.max ?? 0);
  const yearly = knownMetadata[salary.period?.toLowerCase() as keyof typeof knownMetadata] === 'year';
  const unit = !salary.period || (compact && yearly) ? '' : metadataText(salary.period, locale);
  const value = `${salary.currency ? salary.currency + ' ' : ''}${amount}${unit ? ' / ' + unit : ''}`;
  return salary.min === null ? translate(locale, 'Up to {amount}', { amount: value })
    : salary.max === null ? translate(locale, 'From {amount}', { amount: value }) : value;
}
/** Time since first seen: "now" under a minute, then minutes, hours and days ("12m", "5h", "3d" in English). */
export function ageText(value: string, locale: InterfaceLocale = 'en'): string {
  const minutes = Math.floor(Math.max(0, Date.now() - Date.parse(value)) / 60000);
  if (minutes < 1) return translate(locale, 'now');
  const unit = minutes < 60 ? 'minute' : minutes < 1440 ? 'hour' : 'day';
  const count = minutes < 60 ? minutes : minutes < 1440 ? Math.floor(minutes / 60) : Math.floor(minutes / 1440);
  if (locale === 'en') return `${count}${unit === 'minute' ? 'm' : unit === 'hour' ? 'h' : 'd'}`;
  return new Intl.NumberFormat(locale, { style: 'unit', unit, unitDisplay: 'narrow' }).format(count);
}
const knownMetadata = {
  year: 'year', yearly: 'year', annual: 'year', month: 'month', monthly: 'month', week: 'week', weekly: 'week', day: 'day', daily: 'day', hour: 'hour', hourly: 'hour',
  remote: 'Remote', hybrid: 'Hybrid', onsite: 'On-site', on_site: 'On-site',
  full_time: 'Full time', part_time: 'Part time', contract: 'Contract', internship: 'Internship', temporary: 'Temporary',
} as const;
// Only known structured enum values are UI labels. Unrecognized source values remain intact.
export function metadataText(value: string, locale: InterfaceLocale): string {
  const key = knownMetadata[value.toLowerCase() as keyof typeof knownMetadata];
  return key ? translate(locale, key) : value;
}
/** The workplace kind of a known structured value, for its row icon; null for source-defined text. */
export function workplaceKind(value: string): 'remote' | 'hybrid' | 'onsite' | null {
  const key = knownMetadata[value.toLowerCase() as keyof typeof knownMetadata];
  return key === 'Remote' ? 'remote' : key === 'Hybrid' ? 'hybrid' : key === 'On-site' ? 'onsite' : null;
}
