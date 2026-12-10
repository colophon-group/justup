// Rows, order, search and draft selection for the posting-language dialog. Pure, so Node tests cover it.

/** One catalogue entry: ISO 639 code, English reference name and, where known, the native name. */
export type LanguageRecord = readonly [code: string, name: string, native?: string];

export interface LanguageRow {
  code: string;
  /** The name in the interface language, falling back to the English name. */
  local: string;
  /** English reference name; empty for a saved code outside every list. */
  english: string;
  /** Empty when unknown. */
  native: string;
  /** Seen in postings (the server's list) or already saved on this search. */
  seen: boolean;
}

export interface LanguageNames {
  local: (code: string) => string | undefined;
  native: (code: string) => string | undefined;
}

/** Languages people most often search in, after the browser's language. */
export const LANGUAGE_PRIORITY = ['en', 'de', 'fr', 'es', 'pt', 'it', 'nl', 'pl', 'uk', 'ar', 'zh', 'ja', 'ko', 'hi', 'tr', 'ru', 'sv'] as const;
/** Rows shown at first, and added by each "Show more languages". */
export const LANGUAGE_PAGE = 60;

const displayNames = new Map<string, Intl.DisplayNames | null>();
function names(locale: string): Intl.DisplayNames | null {
  if (!displayNames.has(locale)) {
    let value: Intl.DisplayNames | null = null;
    try { value = new Intl.DisplayNames([locale], { type: 'language', fallback: 'none' }); } catch { /* Unknown to this browser. */ }
    displayNames.set(locale, value);
  }
  return displayNames.get(locale) ?? null;
}
function nameOf(locale: string, code: string): string | undefined {
  try { return names(locale)?.of(code) || undefined; } catch { return undefined; }
}
/** The language's name in the interface locale, when the browser knows the code. */
export function localLanguageName(code: string, locale: string): string | undefined {
  return nameOf(locale, code);
}
/** The language's name in itself, when the browser has data for that language. */
export function selfLanguageName(code: string): string | undefined {
  try { if (!Intl.DisplayNames.supportedLocalesOf([code]).length) return undefined; } catch { return undefined; }
  return nameOf(code, code);
}
export function browserLanguageNames(locale: string): LanguageNames {
  return { local: code => localLanguageName(code, locale), native: selfLanguageName };
}

/**
 * One row per code: the server's languages, then saved codes missing from it, then the catalogue.
 * Server and saved rows take their names from the server and the browser; catalogue rows from the catalogue.
 */
export function languageRows(
  seen: readonly { id: string; name: string }[], saved: readonly string[],
  catalogue: readonly LanguageRecord[] | null, languageNames: LanguageNames,
): LanguageRow[] {
  const rows = new Map<string, LanguageRow>();
  const english = new Map(catalogue?.map(([code, name]) => [code, name]));
  const add = (code: string, englishName: string, native: string, isSeen: boolean) => {
    if (!rows.has(code)) rows.set(code, { code, english: englishName, native, local: languageNames.local(code) ?? (englishName || code), seen: isSeen });
  };
  for (const { id, name } of seen) add(id, name, languageNames.native(id) ?? '', true);
  for (const id of saved) add(id, english.get(id) ?? '', languageNames.native(id) ?? '', true);
  for (const [code, name, native = ''] of catalogue ?? []) add(code, name, native, false);
  return [...rows.values()];
}

export function normalizeLanguageSearch(value: string): string {
  return value.normalize('NFKD').replace(/\p{M}/gu, '').toLocaleLowerCase().trim();
}

/**
 * Rows matching the search, in dialog order: seen languages first, then the browser language and
 * LANGUAGE_PRIORITY, then alphabetical by the interface-language name. A search puts exact matches first.
 */
export function orderLanguageRows(rows: readonly LanguageRow[], { query, first, locale }: { query: string; first: string; locale: string }): LanguageRow[] {
  const wanted = normalizeLanguageSearch(query);
  const fields = (row: LanguageRow) => [row.local, row.english, row.native, row.code];
  const matching = wanted ? rows.filter(row => normalizeLanguageSearch(fields(row).join(' ')).includes(wanted)) : [...rows];
  const priority: readonly string[] = [first, ...LANGUAGE_PRIORITY];
  const rank = (code: string) => { const index = priority.indexOf(code); return index < 0 ? priority.length : index; };
  const exact = (row: LanguageRow) => wanted !== '' && fields(row).some(value => value && normalizeLanguageSearch(value) === wanted);
  const collator = new Intl.Collator(locale);
  return matching.sort((a, b) => Number(exact(b)) - Number(exact(a)) || Number(b.seen) - Number(a.seen)
    || rank(a.code) - rank(b.code) || collator.compare(a.local, b.local) || collator.compare(a.code, b.code));
}

/** The secondary line of a row: native and English names that differ from the main name. */
export function otherLanguageNames(row: LanguageRow): { native: string; english: string } {
  const native = row.native && row.native !== row.local ? row.native : '';
  const english = row.english && row.english !== row.local && row.english !== native ? row.english : '';
  return { native, english };
}

/** Draft selection after checking or unchecking a code, in the order the reader chose them. */
export function selectLanguage(draft: readonly string[], code: string, selected: boolean): string[] {
  const rest = draft.filter(value => value !== code);
  return selected ? [...rest, code] : rest;
}
