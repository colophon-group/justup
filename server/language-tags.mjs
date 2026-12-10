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
/**
 * RFC 4647 basic filtering on canonical tags: a language range matches a tag equal to it or a tag that extends
 * it by whole subtags. `de` matches `de`, `de-CH` and `de-AT`; `de-CH` does not match `de`.
 */
export function languageMatches(range, tag) {
  return tag===range||tag.startsWith(`${range}-`);
}
/**
 * `tag => ranges.some(range => languageMatches(range, tag))`, built once for many tags: each tag is looked up
 * as itself and then each shorter prefix (`de-CH`, then `de`), so the cost per tag does not grow with the
 * number of ranges.
 */
export function languageMatcher(ranges) {
  const set=new Set(ranges);
  return tag=>{
    for(let prefix=tag;;prefix=prefix.slice(0,prefix.lastIndexOf('-'))){if(set.has(prefix))return true;if(!prefix.includes('-'))return false;}
  };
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
