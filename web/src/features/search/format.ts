import type { Place, Salary, Warning } from "../../api/types.ts";
import type { InterfaceLocale } from "../../i18n/locales.ts";
import { translate } from "../../i18n/messages.ts";
import { geonamesCountryCode } from "../../../../shared/geonames-country-codes.mjs";
/**
 * The salary as "CHF 135,000–165,000 / year". `compact` is the result-row and report form: whole amounts from
 * 1,000 in thousands ("135k", "92.55k"), whole thousands from 1,000,000 in millions ("10m", "10.5m"), and no unit
 * for a yearly salary, so "CHF 135k–165k"; other periods keep their unit. Amounts with a fraction are shown in full.
 * Amounts are never rounded; one with a fraction has at least two decimals ("19.50"). A lone lower amount stands
 * without "from": the source sends the same for "from", "up to" and exact pay.
 */
export function salaryText(salary: Salary | null, locale: InterfaceLocale = 'en', { compact = false }: { compact?: boolean } = {}): string {
  if (!salary || (salary.min === null && salary.max === null)) return "";
  // Only whole amounts take the k form and only whole thousands the m form: with three fraction digits both stay
  // exact (1,250 is "1.25k", 10,500,000 is "10.5m"; 1,234,567 is "1,234.567k").
  const exact = new Intl.NumberFormat(locale, { maximumFractionDigits: 20 }),
    scaled = new Intl.NumberFormat(locale, { maximumFractionDigits: 3 });
  const decimals = new Intl.NumberFormat(locale, { minimumFractionDigits: 2, maximumFractionDigits: 20 });
  const format = (value: number) => !Number.isInteger(value) ? decimals.format(value) : !compact || Math.abs(value) < 1000 ? exact.format(value)
    : Math.abs(value) >= 1_000_000 && value % 1000 === 0 ? `${scaled.format(value / 1_000_000)}m` : `${scaled.format(value / 1000)}k`;
  const amount = salary.min !== null && salary.max !== null
    ? salary.min === salary.max ? format(salary.min) : `${format(salary.min)}–${format(salary.max)}`
    : format(salary.min ?? salary.max ?? 0);
  const yearly = knownMetadata[salary.period?.toLowerCase() as keyof typeof knownMetadata] === 'year';
  const unit = !salary.period || (compact && yearly) ? '' : metadataText(salary.period, locale);
  const value = `${salary.currency ? salary.currency + ' ' : ''}${amount}${unit ? ' / ' + unit : ''}`;
  return salary.min === null ? translate(locale, 'Up to {amount}', { amount: value }) : value;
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
  full_time: 'Full time', part_time: 'Part time', full_or_part: 'Full or part time', volunteer: 'Volunteer', contract: 'Contract', internship: 'Internship', temporary: 'Temporary',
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

const regionDisplay = new Map<string, Intl.DisplayNames | null>();
function regionName(code: string, locale: InterfaceLocale, style: 'long' | 'short' = 'long'): string | null {
  const key = `${locale}:${style}`;
  let formatter = regionDisplay.get(key);
  if (formatter === undefined) {
    try { formatter = new Intl.DisplayNames([locale], { type: 'region', style, fallback: 'none' }); } catch { formatter = null; }
    regionDisplay.set(key, formatter);
  }
  try { return formatter?.of(code) ?? null; } catch { return null; }
}

/**
 * Formats one structured place in the reader's interface language:
 * "Zurich, Switzerland" / "Zürich, Schweiz", "Portland, Oregon, United States", "Singapore", "Kosovo", "DACH".
 * A country and a city of the same name are shown once; groups, areas and unknown places show no country.
 */
export function placeText(place: Place, locale: InterfaceLocale = 'en'): string {
  const localized = (locale !== 'en' ? place.names?.[locale] : undefined) ?? place.name;
  const country = place.countryCode ? regionName(place.countryCode, locale) : place.country ?? null;
  if (place.id && place.countryCode && geonamesCountryCode(place.id) === place.countryCode) {
    return country ?? localized ?? '';
  }
  if (!localized) return country ?? '';
  const parts = [localized];
  if (place.region) parts.push(place.region);
  const shortCountry = place.countryCode ? regionName(place.countryCode, locale, 'short') : null;
  if (country && country !== localized && shortCountry !== localized) parts.push(country);
  return parts.join(', ');
}

const MAX_ROW_PLACES = 2;
/** Formats a posting's places for a result row: up to two joined by " · ", then "+N" with the full list for label/title. */
export function formatRowPlaces(locations: readonly Place[], locale: InterfaceLocale = 'en'): {
  visible: string;
  overflow: number;
  full: string;
} {
  const labels = [...new Set(locations.map(location => placeText(location, locale)).filter(Boolean))];
  if (!labels.length) return { visible: '', overflow: 0, full: '' };
  const full = labels.join(' · ');
  if (labels.length <= MAX_ROW_PLACES) return { visible: full, overflow: 0, full };
  const overflow = labels.length - MAX_ROW_PLACES;
  return { visible: `${labels.slice(0, MAX_ROW_PLACES).join(' · ')} · +${overflow}`, overflow, full };
}

/** Renders a search warning in the reader's interface language when structured place metadata is present. */
export function warningText(warning: Warning, locale: InterfaceLocale = 'en'): string {
  if (warning.code === 'ambiguous_place' && warning.places?.length) {
    const labels = warning.places.map(place => placeText(place, locale)).filter(Boolean);
    if (labels.length) {
      const places = labels.join('; ');
      if (warning.input && warning.places.length >= 2) {
        const total = warning.total ?? warning.places.length;
        if (total > warning.places.length) {
          return translate(
            locale,
            '“{name}” can mean {total} places, and the {shown} largest are searched: {places}. Add a country or a region to choose one.',
            {
              name: warning.input,
              total: new Intl.NumberFormat(locale).format(total),
              shown: new Intl.NumberFormat(locale).format(warning.places.length),
              places,
            },
          );
        }
        return translate(
          locale,
          '“{name}” can mean several places, and all of these are searched: {places}. Add a country or a region to choose one.',
          { name: warning.input, places },
        );
      }
      if (warning.text) {
        return translate(
          locale,
          'The search is limited to {places}, but “{text}” may mean something else. Name the place, as in “in {places}”, to be certain.',
          { places, text: warning.text },
        );
      }
    }
  }
  return warning.message;
}
