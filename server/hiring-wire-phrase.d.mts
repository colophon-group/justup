export const WIRE_LOCALES: readonly ['en', 'de', 'fr', 'it', 'es'];
export const WIRE_PHRASE_LENGTH: number;
export function isWirePhrase(value: unknown, locale: (typeof WIRE_LOCALES)[number]): value is string;
export function isWireHeadlines(value: unknown): value is Readonly<Record<'en' | 'de' | 'fr' | 'it' | 'es', string>>;
export function wireWords(text: string): string;
export function wordPattern(list: string): RegExp;
