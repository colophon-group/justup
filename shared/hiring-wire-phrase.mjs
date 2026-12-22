// The rule for a Hiring Wire phrase, shared by publication (hiring-wire-facts.mjs)
// and the browser decoder (web/src/api/decode.ts). A phrase carries no figure, in
// digits or in words: every number on the strip is computed. The claims a phrase
// makes are checked at publication only (hiring-wire-claims.mjs). No imports:
// this file ships to browsers.
export const WIRE_LOCALES = Object.freeze(['en', 'de', 'fr', 'it', 'es']);
export const WIRE_PHRASE_LENGTH = 80;

// Words in lower case, separated by one space; apostrophes and hyphens separate too.
export const wireWords = (text) => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean).join(' ');
// Matches any of the space-separated patterns as whole words; "*" stands for any
// ending and "_" for the space inside a pattern of several words.
export const wordPattern = (list) => new RegExp(`(?:^| )(?:${list.trim().split(/\s+/u).join('|').replaceAll('*', '\\p{L}*').replaceAll('_', ' ')})(?= |$)`, 'u');

// Numbers, ordinals, multiples and fractions. Articles that also mean "one"
// (ein, un, une, uno, una) are allowed.
const NUMBER_WORDS = {
  en: `zero one two three four five six seven eight nine ten eleven twelve (?:thir|four|fif|six|seven|eigh|nine)teen*
    (?:twen|thir|for|fif|six|seven|eigh|nine)t(?:y|ies|ieth) hundred* thousand* million* billion* dozen* couple pair pairs both
    first second third thirds fourth fifth* sixth* seventh* eighth* ninth* tenth* (?:two|three|four|five|six|seven|eight|nine|ten|hundred|many|multi)fold
    twice thrice double* doubling treble* tripl* quadrupl* quintupl* multipl* half halve* halving quarter* percent* cent`,
  de: `null eins (?:zwei|drei|vier|fünf|fuenf|sechs|sieben|acht|neun|zehn|elf|zwölf|zwoelf)(?:t?e[rsnm]?|t|tel*|fach*|mal*|stellig*|einhalb*|erlei)?
    *(?:zehn|zwanzig|dreißig|dreissig|vierzig|fünfzig|fuenfzig|sechzig|siebzig|achtzig|neunzig|hundert|tausend|million|milliarde)*
    erste[rsnm]? erstmal* dritte* drittel* siebte* zweit* beide* dutzend* doppel* doppelt* *verdoppel* *verdreifach* *vervielfach* *vervierfach* mehrfach* vielfach*
    halb* hälfte* haelfte* viertel* prozent*`,
  fr: `zéro deux trois quatre cinq six sept huit neuf dix onze douze treize quatorze quinze seize vingt* trente* quarante* cinquante* soixante* septante* huitante* octante* nonante*
    cent cents centaine* mille milliers? million* milliard* (?:diz|douz|quinz)aine* premi(?:er|ère)s? seconde?s? *ième*
    double* doubl* tripl* quadrupl* multipli* moitié* demi* tiers quarts? paire* pourcent*`,
  it: `zero due tre quattro cinque sei sette otto nove dieci undici dodici tredici quattordici quindici sedici diciassette diciotto diciannove
    (?:venti|trenta|quaranta|cinquanta|sessanta|settanta|ottanta|novanta)* (?:vent|trent|quarant|cinquant|sessant|settant|ottant|novant)(?:uno|otto|ina|ine)
    *cento* centinai* mille* *mila migliai* (?:due|tre|quattro|cinque|sei|sette|otto|nove|dieci)mila* milion* miliard* prim[oaie] second[oaie] terz[oaie] quart[oaie] quint[oaie] sest[oaie] settim[oi] ottav[oaie] non[oi] decim[oaie]
    doppi* raddoppi* tripl* quadrupl* moltiplic* metà mezz[oaie] dozzin* decin* coppi[ae] entramb* percent*`,
  es: `cero uno dos tres cuatro cinco seis siete ocho nueve diez once doce trece catorce quince dieci* veint* treinta* cuarenta* cincuenta* sesenta* setenta* ochenta* noventa*
    cien ciento* *cient[oa]s quinient* mil miles millar* millón millones primer* segund[oa]s? tercer* tercio* cuart[oa]s? quint[oa]s? sext[oa]s? séptim* octav[oa]s? noven[oa]s? décim*
    doble* dobl* duplic* tripl* cuádruple* cuadruplic* multiplic* mitad* medi[oa]s? docena* decena* centenar* ambos ambas porcentaje*`,
};
const NUMBERS = Object.fromEntries(WIRE_LOCALES.map((locale) => [locale, wordPattern(NUMBER_WORDS[locale])]));

// Latin letters, spaces, apostrophes, commas and hyphens, without a figure in words.
export function isWirePhrase(value, locale) {
  return typeof value === 'string' && value.length >= 1 && value.length <= WIRE_PHRASE_LENGTH && value.trim() === value
    && /^(?:(?=\p{L})\p{Script=Latin}|[ '’,-])+$/u.test(value) && /\p{L}/u.test(value) && !NUMBERS[locale].test(wireWords(value));
}
// One phrase for each interface language, and nothing else.
export function isWireHeadlines(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === WIRE_LOCALES.length
    && WIRE_LOCALES.every((locale) => Object.hasOwn(value, locale) && isWirePhrase(value[locale], locale));
}
