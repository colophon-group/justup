// BCP 47 language tags for posting languages and interface preferences. Read when changing how a tag is
// validated, canonicalised or stored.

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
