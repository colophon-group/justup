// BCP 47 language tags for posting languages and interface preferences. Read when changing how a tag is
// validated, canonicalised, stored or matched.

/** The most posting languages one search may select. */
export const MAX_POSTING_LANGUAGES = 64;
/** The most language tags one posting may carry. */
export const MAX_POSTING_TAGS = 20;

export function canonicalLanguage(value) {
  if(typeof value!=='string'||value.length>200)return null;
  try{return Intl.getCanonicalLocales(value)[0]??null;}catch{return null;}
}
/** The canonical form of a posting language (`DE` -> `de`, `iw` -> `he`), or null for extensions, private use and qaa-qtz. */
export function postingLanguageTag(value) {
  const tag=canonicalLanguage(value),parts=tag?.split('-');
  if(!parts||parts.some(part=>part.length===1)||/^q[a-t][a-z]$/u.test(parts[0]))return null;
  return tag;
}
/** A posting's language tags from source metadata: `de_CH` reads as `de-CH`, invalid tags drop, the rest are canonical and unique. */
export function postingLanguageTags(values) {
  const tags=new Set();
  for(const value of Array.isArray(values)?values:[]) {
    const tag=typeof value==='string'?postingLanguageTag(value.replaceAll('_','-')):null;
    if(tag)tags.add(tag);
    if(tags.size>=MAX_POSTING_TAGS)break;
  }
  return [...tags];
}
// Members of a macrolanguage (the IANA registry's `Macrolanguage` field) that canonicalisation leaves as their own
// primary subtag and job sources use interchangeably with it: Bokmål and Nynorsk are both Norwegian.
const MACROLANGUAGES=new Map([['nb','no'],['nn','no']]);
/**
 * Every language range that matches a canonical tag, narrowest first: the tag, each shorter prefix by whole
 * subtags (RFC 4647 basic filtering) and then the macrolanguage. `de-CH` gives `de-CH`, `de`; `nb-NO` gives
 * `nb-NO`, `nb`, `no`.
 */
export function languageRanges(tag) {
  const ranges=[tag];
  for(let prefix=tag;prefix.includes('-');){prefix=prefix.slice(0,prefix.lastIndexOf('-'));ranges.push(prefix);}
  const macrolanguage=MACROLANGUAGES.get(ranges.at(-1));
  if(macrolanguage)ranges.push(macrolanguage);
  return ranges;
}
/** Whether a range matches a tag. `de` matches `de`, `de-CH` and `de-AT`, and `no` matches `nb`; `de-CH` does not match `de`. */
export function languageMatches(range, tag) {
  return languageRanges(tag).includes(range);
}
/**
 * `tag => ranges.some(range => languageMatches(range, tag))`, built once for many tags: only the ranges of each
 * tag are looked up, so the cost per tag does not grow with the number of ranges.
 */
export function languageMatcher(ranges) {
  const set=new Set(ranges);
  return tag=>languageRanges(tag).some(range=>set.has(range));
}
/**
 * The tags both range lists accept, as one range list: for each pair where one range matches the other, the
 * narrower one. `[de]` with `[de-CH]` gives `[de-CH]` in either order; `[de-CH]` with `[fr]` gives `[]`.
 */
export function intersectLanguageRanges(a, b) {
  const ranges=new Set();
  for(const x of a)for(const y of b){if(languageMatches(x,y))ranges.add(y);else if(languageMatches(y,x))ranges.add(x);}
  return [...ranges];
}
