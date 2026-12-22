export const WIRE_LOCALES: readonly ['en', 'de', 'fr', 'it', 'es'];
export const WIRE_PHRASE_LENGTH: number;
export function isWirePhrase(value: unknown): value is string;
export function isWireHeadlines(value: unknown): value is Readonly<Record<'en' | 'de' | 'fr' | 'it' | 'es', string>>;
