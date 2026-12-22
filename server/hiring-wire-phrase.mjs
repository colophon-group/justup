// The rule for a Hiring Wire phrase, shared by publication (hiring-wire-facts.mjs)
// and the browser decoder (web/src/api/decode.ts). A phrase carries no figure:
// every number on the strip is computed. No imports: this file ships to browsers.
export const WIRE_LOCALES = Object.freeze(['en', 'de', 'fr', 'it', 'es']);
export const WIRE_PHRASE_LENGTH = 80;
export function isWirePhrase(value) {
  return typeof value === 'string' && value.length >= 1 && value.length <= WIRE_PHRASE_LENGTH && value.trim() === value
    && !/[\p{Cc}\p{Cf}\p{N}<>]/u.test(value);
}
// One phrase for each interface language, and nothing else.
export function isWireHeadlines(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === WIRE_LOCALES.length
    && WIRE_LOCALES.every((locale) => Object.hasOwn(value, locale) && isWirePhrase(value[locale]));
}
