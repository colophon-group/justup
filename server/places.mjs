// Countries, regions, cities, groups and metro areas by GeoNames ID, in five languages. The table is
// data/places.tsv, written by scripts/places.mjs. It stays one block of bytes with small number arrays beside it: rows
// are read when asked for, because the same table as objects takes many times the memory. See docs/places.md.
import {readFileSync} from 'node:fs';
import {geonamesCountryCode} from '../shared/geonames-country-codes.mjs';

export const PLACE_COLUMNS=['id','parent','type','population','en','de','fr','it','es','other','code','members'];
export const PLACE_TYPES=['country','region','city','group','area'];
/** An ambiguous name gives at most this many places. */
export const MAX_MEANINGS=6;
const [COUNTRY,REGION_TYPE,CITY,GROUP,AREA]=[0,1,2,3,4],LANGUAGES=['en','de','fr','it','es'],NAMES=4,OTHER=9,CODE=10,MEMBERS=11;
const TAB=9,LINE=10,HASH=35,ROW_LIMIT=65_536,CLEARLY_LARGER=5;
// Mentions: characters read of a query, words in one name, names returned.
const MAX_QUERY=4_000,MAX_NAME_WORDS=5,MAX_MENTIONS=24;
const LETTERS={ß:'ss',ø:'o',æ:'ae',œ:'oe',ł:'l',đ:'d',ð:'d',þ:'th',ı:'i'};

// Words after which a place is likely. Italian and Spanish "a" is not here, because it is also the English article.
// Then the codes that readers also write small.
const PLACE_PREPOSITIONS=new Set(['in','near','nach','bei','à','en']),LOWER_CASE_CODES=new Set(['uk','eu']);
// A shorter name begins too many other words, and a longer ending is no form of the name.
const INFLECTED_LETTERS=4,MAX_INFLECTION=20;
// "Jobs in Italien" is the country. "En italien" is the language, so "en" is not here.
const COUNTRY_PREPOSITIONS=new Set(['in','nach']);
const ORDINARY_WORDS=new Set(JSON.parse(readFileSync(new URL('./data/ordinary-words.json',import.meta.url),'utf8')));
// How adjectives of a country begin, in the five languages: "canad" in Canadian, canadien and canadese.
const ADJECTIVES=JSON.parse(readFileSync(new URL('./data/country-adjectives.json',import.meta.url),'utf8')),MAX_ENDING=6;
// Words between a place and what it lies in: "Georgia in the US", "Londres au Canada".
const JOINING_WORDS=new Set('in the of im der den en au aux a la le les dans nel nella negli del de des'.split(' '));
/** The group that stands for no limit at all. */
export const WORLDWIDE='9';

// The word that tells a region from the city of its name, as a label writes it, and all that a reader may write.
const REGION={en:'region',de:'Region',fr:'région',it:'regione',es:'región'};
const REGION_WORDS=new Set(('region state province canton county department prefecture governorate bundesstaat staat provinz kanton bundesland land departement '
  +'prafektur praefektur gouvernement etat gouvernorat regione stato provincia cantone dipartimento prefettura governatorato estado departamento prefectura gobernacion').split(' '));
// "State Zurich" is no English name of a region, and "Berlin land" or "Zurich department" begins another word.
const LINKED_REGION_WORDS=new Set(['state','county','department']);
const TRAILING_REGION_WORDS=new Set('region state province canton county prefecture governorate'.split(' '));
const LINKING_WORDS=new Set('of the de du des d del della di la le l von der'.split(' '));

/** A name as it is compared: without case, accents and punctuation. */
export function foldPlaceName(text) {
  if(/^[a-zA-Z ]*$/.test(text))return text.toLowerCase().replace(/ +/g,' ').trim();
  return text.normalize('NFKD').toLowerCase().replace(/\p{M}+/gu,'').replace(/[ßøæœłđðþı]/g,letter=>LETTERS[letter]).replace(/[^\p{L}\p{N}]+/gu,' ').trim();
}
const german=name=>name.normalize('NFC').replace(/[äöüÄÖÜ]/g,letter=>({ä:'ae',ö:'oe',ü:'ue'})[letter.toLowerCase()]);
/** Every form a name is found by. German also writes "Köln" as "Koeln". */
const forms=name=>/[äöüÄÖÜ\u0308]/.test(name)?[foldPlaceName(name),foldPlaceName(german(name))]:[foldPlaceName(name)];
let languages=null;
/** The folded names of all languages with a code of two letters, in the five languages, and of Swiss German. */
function languageNames() {
  if(languages)return languages;
  const letters=[...'abcdefghijklmnopqrstuvwxyz'],codes=[...letters.flatMap(one=>letters.map(two=>one+two)),'gsw'];
  // "Schweizerdeutsch" is one word and begins like an adjective of the country.
  return languages=new Set(LANGUAGES.flatMap(locale=>{
    const names=new Intl.DisplayNames([locale],{type:'language',fallback:'none'});
    return codes.map(code=>[code,names.of(code)]).filter(([code,name])=>name&&(code!=='gsw'||name.includes(' '))).map(([,name])=>foldPlaceName(name));
  }));
}
/** Whether the adjectives of a country are also the name of a language, or this one begins such a name in the text: "Swiss German". */
const isLanguage=(country,word,said)=>[...languageNames()].some(name=>name.includes(' ')?name.startsWith(`${word} `)&&said.includes(` ${name} `):ADJECTIVES[country].some(stem=>name.startsWith(stem)));
const wordsOf=text=>[...text.matchAll(/[\p{L}\p{N}\p{M}]+/gu)];
/** Whether a word begins with a capital inside a sentence. */
const capital=(text,words,at)=>at>0&&/^\p{Lu}/u.test(words[at][0])&&!/[.!?:;\n•]/u.test(text.slice(words[at-1].index+words[at-1][0].length,words[at].index));
const follows=(words,at,prepositions)=>at>0&&prepositions.has(words[at-1][0].toLowerCase());
const written=text=>text.normalize('NFC').toLowerCase().trim();
function hash(text) {
  let value=0x811c9dc5;for(let index=0;index<text.length;index++)value=Math.imul(value^text.charCodeAt(index),0x01000193);return value>>>0;
}

/** Reads the table. The index of names is built when a name is first looked up. */
export function openPlaces(bytes=readFileSync(new URL('./data/places.tsv',import.meta.url))) {
  let lines=0;for(let at=bytes.indexOf(LINE);at!==-1;at=bytes.indexOf(LINE,at+1))lines++;
  if(lines>=ROW_LIMIT)throw new RangeError('Too many places.');
  const starts=new Uint32Array(lines+1),numbers=new Int32Array(lines),parents=new Int32Array(lines),types=new Uint8Array(lines),populations=new Uint32Array(lines);
  const named=new Map();let count=0,index=null;
  for(let start=0;start<bytes.length;){
    const end=bytes.indexOf(LINE,start);if(end===-1)throw new Error('The place table is cut off.');
    if(bytes[start]!==HASH){
      let from=start;const field=()=>{const at=bytes.indexOf(TAB,from),value=bytes.latin1Slice(from,at);from=at+1;return value;};
      const id=field(),parent=field(),type=PLACE_TYPES.indexOf(field());
      if(/^\d+$/.test(id))numbers[count]=Number(id);else named.set(id,count);
      parents[count]=Number(parent);types[count]=type;populations[count]=Number(field());starts[count++]=start;
    }
    start=end+1;starts[count]=start;
  }
  const numbered=count-named.size;

  function rowOf(id) {
    const text=String(id);if(!/^\d{1,10}$/.test(text))return named.get(text)??-1;
    const wanted=Number(text);let low=0,high=numbered-1;
    while(low<=high){const middle=(low+high)>>1;if(numbers[middle]===wanted)return middle;if(numbers[middle]<wanted)low=middle+1;else high=middle-1;}
    return -1;
  }
  const fields=row=>bytes.toString('utf8',starts[row],starts[row+1]-1).split('\t');
  const idOf=row=>row<numbered?String(numbers[row]):fields(row)[0];
  const namesOf=row=>{const values=fields(row);return [...values.slice(NAMES,OTHER),...(values[OTHER]??'').split('|')].filter(Boolean);};
  const membersOf=row=>(fields(row)[MEMBERS]??'').split(' ').filter(Boolean);
  function ancestors(row) {
    const rows=[];for(let parent=parents[row];parent;parent=parents[rows.at(-1)])rows.push(rowOf(parent));return rows;
  }
  const countryOf=row=>types[row]===COUNTRY?row:ancestors(row).at(-1)??-1;
  const isoOf=row=>geonamesCountryCode(idOf(row));
  const codesOf=row=>types[row]===COUNTRY?[isoOf(row)]:(fields(row)[CODE]??'').split(' ').filter(Boolean);
  const nameOf=(row,locale)=>{const values=fields(row);return values[NAMES+LANGUAGES.indexOf(locale)]||values[NAMES];};

  // One number per name: its hash, then the row. Sorted, so that a name is found by halving.
  function nameIndex() {
    const entries=[];for(let row=0;row<count;row++)for(const form of new Set(namesOf(row).flatMap(forms)))entries.push(hash(form)*ROW_LIMIT+row);
    return Float64Array.from(entries).sort();
  }
  /** The rows a folded name belongs to. */
  function rowsOf(form) {
    if(!form)return [];
    index??=nameIndex();const wanted=hash(form)*ROW_LIMIT,rows=[];let low=0,high=index.length;
    while(low<high){const middle=(low+high)>>1;if(index[middle]<wanted)low=middle+1;else high=middle;}
    for(;index[low]<wanted+ROW_LIMIT;low++){const row=index[low]-wanted;if(namesOf(row).some(name=>forms(name).includes(form)))rows.push(row);}
    return rows;
  }
  /** The regions of a name with the word for one: "Province of Quebec", "Lagos State", "Kanton Zürich", "Zurich (canton)". */
  function regionsOf(text) {
    const words=[...text.matchAll(/[\p{L}\p{N}\p{M}]+/gu)],folded=words.map(([word])=>foldPlaceName(word)),last=words.length-1;
    const end=at=>words[at].index+words[at][0].length,gap=at=>text.slice(end(at),words[at+1].index);
    let name=null;
    if(last>0&&REGION_WORDS.has(folded[0])){
      let first=1;while(first<last&&LINKING_WORDS.has(folded[first]))first++;
      if((first>1||!LINKED_REGION_WORDS.has(folded[0]))&&words.slice(0,first).every((_,at)=>/^[\s'’]+$/u.test(gap(at))))name=text.slice(words[first].index);
    }else if(last>0&&(/^\s*\($/u.test(gap(last-1))?REGION_WORDS:TRAILING_REGION_WORDS).has(folded[last])&&/^\s*[\s(]$/u.test(gap(last-1)))name=text.slice(0,end(last-1));
    return name===null?[]:rowsOf(foldPlaceName(name)).filter(row=>types[row]===REGION_TYPE);
  }
  /** The rows of a name, or the regions if it holds the word for one. */
  const namedRows=text=>{const rows=rowsOf(foldPlaceName(text));return rows.length?rows:regionsOf(text);};
  const answersTo=(row,part)=>codesOf(row).includes(part.toUpperCase())||namesOf(row).some(value=>forms(value).includes(foldPlaceName(part)));
  // "Portland, OR": what follows a comma or stands in brackets names a place around the first. Codes count only here.
  // Names have commas and brackets of their own, as "Andreas, Man (Île)" has, so each one is tried as the division.
  function qualified(text) {
    for(const {index} of [...text.matchAll(/[,(]/g)].reverse()){
      const name=text.slice(0,index).trim(),rest=text.slice(index+1).replace(/\)\s*$/,'').trim(),parts=rest.split(/[,()]/).map(part=>part.trim()).filter(Boolean);
      const rows=parts.length?[...new Set([...rowsOf(foldPlaceName(name)),...regionsOf(name)])].filter(row=>{const outer=ancestors(row);
        return [[rest],parts].some(around=>around.every(part=>outer.some(place=>answersTo(place,part))));}):[];
      if(rows.length)return {name,rows};
    }
    return {name:text,rows:[]};
  }
  /** What is left of the places with one name, largest first. `form` is that name. */
  function settle(rows,form) {
    if(rows.length<2)return rows;
    // A group or area leaves out every place of its name but a country: "America" is also the United States.
    if(rows.some(row=>types[row]===GROUP||types[row]===AREA))return rows.filter(row=>[GROUP,AREA,COUNTRY].includes(types[row]));
    // Of places inside each other, a country wins over its parts, and a city over its region and its own districts,
    // unless the region is so much larger that its name may well mean the region: Quebec. A city also wins over a smaller region of its name beside it, as Kyiv does.
    const districts=new Set(rows.flatMap(row=>types[row]===CITY?membersOf(row):[])),outer=new Map(rows.map(row=>[row,ancestors(row)]));
    rows=rows.filter(row=>!outer.get(row).some(place=>types[place]===COUNTRY&&rows.includes(place))&&!districts.has(idOf(row))
      &&!(types[row]===REGION_TYPE&&rows.some(city=>types[city]===CITY&&(outer.get(city).includes(row)&&populations[row]<CLEARLY_LARGER*populations[city]||countryOf(city)===countryOf(row)&&populations[city]>populations[row]))));
    // The English name is the main one. Whoever has the name only as another one, however large, does not push that
    // place out: "León" is also the city in Spain. Nor does a region push out a city, or anything a country.
    const main=new Set(rows.filter(row=>forms(fields(row)[NAMES]).includes(form)));
    const left=rows.filter(row=>types[row]===COUNTRY||!rows.some(other=>populations[other]>0&&populations[other]>=CLEARLY_LARGER*populations[row]
      &&(main.has(other)||!main.has(row))&&!(types[other]===REGION_TYPE&&types[row]===CITY)));
    // Size settles the name only if it leaves one place. Otherwise the reader chooses, also among the smaller cities.
    return (left.length<2?left:rows.filter(row=>left.includes(row)||types[row]===CITY&&main.has(row)))
      .sort((one,other)=>populations[other]-populations[one]||one-other);
  }
  /** The places that have this label in one of `locales`. */
  const labelled=(rows,text,locales)=>rows.filter(row=>locales.some(locale=>written(label(idOf(row),locale))===written(text)));
  function meanings(text) {
    const whole=namedRows(text),{name,rows}=whole.length?{name:text,rows:whole}:qualified(text),settled=settle(rows,foldPlaceName(name));
    let left=settled;
    if(/[,(]/.test(text)){
      // A label means the place that has it, the English one first. It is also how a reader writes, and leaves out no region: "Quebec, Canada" is the province too.
      const own=labelled(rows,text,['en']),exact=own.length?own:labelled(rows,text,LANGUAGES);
      if(exact.length&&!settled.some(row=>types[row]===REGION_TYPE&&settled.some(other=>types[other]===CITY)))left=exact;
    }
    if(left.length<2||/^[\x00-\x7f]*$/.test(name))return left;
    // A name written with its accents means first the places written the same: "Münster" is not Munster in Ireland.
    const same=row=>namesOf(row).some(value=>written(value)===written(name));
    return [...left.filter(same),...left.filter(row=>!same(row))];
  }

  /** `names` has only the languages whose name differs from the English one. */
  function place(id) {
    const row=rowOf(id);if(row===-1)return null;const values=fields(row);
    return {id:values[0],type:PLACE_TYPES[types[row]],population:populations[row]||null,
      names:Object.fromEntries(LANGUAGES.map((locale,column)=>[locale,values[NAMES+column]]).filter(([,name])=>name))};
  }
  const has=id=>rowOf(id)!==-1;
  /** The region, if any, and the country of a place. */
  function parentsOf(id) {const row=rowOf(id);return row===-1?[]:ancestors(row).map(idOf);}
  /** ISO 3166-1, null for groups, areas and the few countries without a code. */
  function countryCode(id) {const row=rowOf(id),country=row===-1?-1:countryOf(row);return country===-1?null:isoOf(country);}
  /** The place's own name in `locale`, marking a region as one when its country or a city there shares that name. */
  function displayName(row,country,locale) {
    const name=nameOf(row,locale);
    if(types[row]===REGION_TYPE&&country!==-1&&(nameOf(country,locale)===name||rowsOf(foldPlaceName(name)).some(other=>types[other]===CITY&&countryOf(other)===country)))
      return `${name} (${REGION[locale]})`;
    return name;
  }
  /** The city's region row when the country has another city of the same English name, else -1. */
  function disambiguatingRegion(row,country) {
    if(types[row]!==CITY||country===-1)return -1;
    const english=nameOf(row,'en');
    if(!rowsOf(foldPlaceName(english)).some(other=>other!==row&&types[other]===CITY&&countryOf(other)===country&&nameOf(other,'en')===english))return -1;
    return ancestors(row).find(outer=>types[outer]===REGION_TYPE)??-1;
  }
  /**
   * Structured place for API responses: `{ id, name, names, region, country, countryCode }`.
   * `name` is English; `names` holds only the other interface languages (`de`, `fr`, `it`, `es`) whose name differs.
   * `region` is sent only when the country has another city with the same English name.
   * `countryCode` is the ISO 3166-1 code when known; `country` is sent only when there is no code (e.g. Kosovo).
   */
  function describe(id) {
    const row=rowOf(id);if(row===-1)return null;
    const country=countryOf(row),name=displayName(row,country,'en'),localized={};
    for(const locale of LANGUAGES){
      if(locale==='en')continue;
      const value=displayName(row,country,locale);
      if(value&&value!==name)localized[locale]=value;
    }
    const regionRow=disambiguatingRegion(row,country),region=regionRow===-1?null:nameOf(regionRow,'en');
    const code=country===-1?null:isoOf(country);
    const countryName=country===-1||country===row||code!==null?null:nameOf(country,'en');
    return {id:idOf(row),name,names:localized,region,country:countryName,countryCode:code};
  }
  /**
   * "Zurich, Switzerland". The region of a city is named only where the country has another city of that name, and a
   * region is called one where the country or one of its cities has that name: "New York (region), United States".
   */
  function label(id,locale='en') {
    const row=rowOf(id);if(row===-1)return null;
    const raw=nameOf(row,locale),country=countryOf(row);if(country===-1||country===row)return raw;
    const parts=[displayName(row,country,locale)];
    const regionRow=disambiguatingRegion(row,country);
    if(regionRow!==-1)parts.push(nameOf(regionRow,locale));
    const last=nameOf(country,locale);
    if(last!==raw)parts.push(last);
    return parts.join(', ');
  }
  /** The places a name can mean, at most six of `total`: none, one, or several when nothing settles it. */
  function find(text) {
    const rows=meanings(text.trim());return {ids:rows.slice(0,MAX_MEANINGS).map(idOf),total:rows.length};
  }
  /**
   * Whether a word of a text, folded as `form`, is the name of a language rather than of a place: "German" is also a region on the Isle of Man, "Russe" a city.
   * The shown name of a country is the country where it is written as a place: "Jobs in Italien".
   */
  function isSpoken(form,text,words,at) {
    if(!languageNames().has(form))return false;
    const country=rowsOf(form).some(row=>types[row]===COUNTRY&&LANGUAGES.some(locale=>foldPlaceName(nameOf(row,locale))===form));
    return !country||!(capital(text,words,at)||follows(words,at,COUNTRY_PREPOSITIONS));
  }
  /** Whether a folded text has a word that begins with the name and is no place: "Berliner", "europaweit", "Latin American", but not "Indiana" for India. */
  function inflects(said,form) {
    if(form.length-form.lastIndexOf(' ')-1<INFLECTED_LETTERS)return false;
    for(let at=said.indexOf(` ${form}`);at!==-1;at=said.indexOf(` ${form}`,at+1)){
      const word=said.slice(at+1,said.indexOf(' ',at+1+form.length));let place=word===form||word.length>form.length+MAX_INFLECTION;
      // Nor "Nigerian" for Niger: another name is the longer beginning.
      for(let end=form.length+1;end<=word.length&&!place;end++)place=[word.slice(0,end),word.slice(word.lastIndexOf(' ')+1,end)].some(name=>rowsOf(name).length>0);
      if(!place)return true;
    }
    return false;
  }
  /** How surely a text holds a folded name as whole words. A code of two letters in small letters is one only after "in": "jobs in us". */
  function holds(words,said,form) {
    if(form.length<2||!said.includes(` ${form} `))return 0;
    if(form.length>2||LOWER_CASE_CODES.has(form)||words.some(([word])=>word===form.toUpperCase()))return 2;
    const before=at=>words[at]?.[0].toLowerCase();
    return words.some(([word],at)=>foldPlaceName(word)===form&&(before(at-1)==='in'||before(at-1)==='the'&&before(at-2)==='in'))?2:1;
  }
  /** How surely a text names a place by this name: 2, or 1 when the word is also a language or only begins with the name, or 0. */
  function names(text,name) {
    const form=foldPlaceName(name),said=` ${foldPlaceName(text)} `,words=wordsOf(text),held=holds(words,said,form);
    if(!held)return form&&inflects(said,form)?1:0;
    if(held<2||!languageNames().has(form)||form.includes(' '))return held;
    // A capital is not enough here: "Commercial, Italien courant" is the language.
    return words.some(([word],at)=>foldPlaceName(word)===form&&follows(words,at,COUNTRY_PREPOSITIONS)&&!isSpoken(form,text,words,at))?2:1;
  }
  /**
   * The names of places in a text, each with what it can mean, strongest first: ordinary words last, then by size. A word
   * such as "can" or "Bank" counts only where the text marks it as a place. Still each is only a hint.
   */
  function mentioned(text) {
    const query=text.slice(0,MAX_QUERY),words=wordsOf(query),folded=words.map(([word])=>foldPlaceName(word));
    const used=new Set(),found=new Map(),known=new Map();
    // An ordinary word counts with a capital inside a sentence or after a preposition of place. A language has a capital anywhere in English.
    const marked=(at,ordinary)=>follows(words,at,PLACE_PREPOSITIONS)||ordinary&&capital(query,words,at);
    for(let size=MAX_NAME_WORDS;size>0;size--)for(let first=0;first+size<=words.length;first++){
      const last=words[first+size-1],form=size===1?folded[first]:folded.slice(first,first+size).join(' ');
      const spoken=size===1&&isSpoken(form,query,words,first),ordinary=spoken||size===1&&ORDINARY_WORDS.has(form);
      if(size===1&&(form.length<3&&words[first][0]!==words[first][0].toUpperCase()&&!LOWER_CASE_CODES.has(form)||ordinary&&!marked(first,!spoken)))continue;
      let taken=false;for(let at=first;at<first+size;at++)taken||=used.has(at);if(taken)continue;
      const end=last.index+last[0].length,open=query.slice(words[first].index,end),name=/\([^)]*$/.test(open)&&query[end]===')'?`${open})`:open;
      if(!known.has(name))known.set(name,meanings(name));
      const rows=known.get(name);if(!rows.length)continue;
      for(let at=first;at<first+size;at++)used.add(at);
      if(!found.has(form))found.set(form,{name,rows,ordinary});
    }
    const size=({rows})=>types[rows[0]]===GROUP||types[rows[0]]===AREA?Infinity:populations[rows[0]];
    return [...found.values()].sort((one,other)=>one.ordinary-other.ordinary||(size(other)>size(one)?1:size(other)<size(one)?-1:0)).slice(0,MAX_MENTIONS)
      .map(({name,rows})=>({name,places:rows.slice(0,MAX_MEANINGS).map(row=>({id:idOf(row),label:label(idOf(row)),type:PLACE_TYPES[types[row]]}))}));
  }
  /**
   * How surely a text names the one place that a value means, also with its parts apart or a country as an adjective: 2 when it does, 1 when
   * it may mean something else, 0 when a part of the value is not named. "Canadian jobs, London only" may mean the other
   * London, and "German jobs" the language.
   */
  function states(text,value,id) {
    const row=rowOf(id);if(row===-1)return 0;
    const said=` ${foldPlaceName(text)} `,all=wordsOf(text),words=new Set(all.map(([word])=>word)),says=form=>holds(all,said,form);
    const inflected=place=>namesOf(place).some(name=>forms(name).some(form=>inflects(said,form)));
    /** The words of the text that are an adjective of this country. */
    const adjectives=place=>types[place]!==COUNTRY?[]:(ADJECTIVES[isoOf(place)]??[]).flatMap(stem=>{
      const found=[];
      for(let at=said.indexOf(` ${stem}`);at!==-1;at=said.indexOf(` ${stem}`,at+1)){
        const end=said.indexOf(' ',at+1+stem.length),word=said.slice(at+1,end);
        // "Indiana" is a place of its own and no adjective of India.
        if(end-at-1-stem.length<=MAX_ENDING&&(word===stem||!rowsOf(word).length))found.push(word);
      }
      return found;
    });
    const spoken=row=>namesOf(row).flatMap(forms).filter(says);
    const [name,...around]=value.split(/[,()]/).map(part=>part.trim()).filter(part=>part&&!REGION_WORDS.has(foldPlaceName(part)));
    if(!around.length){
      const found=adjectives(row);
      return !found.length?Number(inflected(row)):found.some(word=>!ORDINARY_WORDS.has(word)&&!isLanguage(isoOf(row),word,said))?2:1;
    }
    const inner=[foldPlaceName(name),...spoken(row)].filter(says);
    const outer=around.map(part=>ancestors(row).filter(place=>answersTo(place,part)).flatMap(place=>[...words.has(part)?[foldPlaceName(part)]:[],...spoken(place),...adjectives(place)]));
    // A part that is only the beginning of a word, or a code that may be the word "us", leaves the place in doubt.
    const doubtful=found=>found.every(form=>says(form)===1);
    if(!inner.length&&!inflected(row)||outer.some((found,at)=>!found.length&&!ancestors(row).some(place=>answersTo(place,around[at])&&inflected(place))))return 0;
    if(!inner.length||outer.some(doubtful))return 1;
    const alone=meanings(name);if(alone.length===1&&alone[0]===row)return 2;
    // "London in Canada", but not "London or in Canada".
    return inner.some(one=>outer.flat().some(other=>said.split(` ${one} `).slice(1).some(rest=>{
      const next=` ${rest}`,at=next.indexOf(` ${other} `);return at!==-1&&next.slice(0,at).split(' ').every(word=>!word||JOINING_WORDS.has(word));
    })))?2:1;
  }
  /** What postings of these places can carry: groups, areas and cities with listed districts also give their members. */
  function expand(ids) {
    const all=new Set(),seen=new Set(),add=id=>{
      if(seen.has(id))return;
      seen.add(id);const row=rowOf(id);if(row===-1||row<numbered)all.add(id);if(row!==-1)membersOf(row).forEach(add);
    };
    for(const id of ids.map(String)){
      add(id);
      // A search saved before the table had the place finds it under its ID too.
      if(isSentName(id))find(id.slice(SENT.length)).ids.forEach(add);
      // A posting can name the place under an ID that the table does not have, or under none.
      else if(rowOf(id)!==-1)for(const name of namesOf(rowOf(id)))if(find(name).ids.includes(id))all.add(sentName(name));
    }
    return [...all];
  }
  return {size:count,has,place,describe,parents:parentsOf,countryCode,label,find,mentioned,names,states,expand};
}

let shared=null;
/** The one table of this process, read at the first call. */
export const places=()=>shared??=openPlaces();

const SENT='sent:';
/** What a posting's place is searched by: the ID of a known one, or else the name the source sent. */
export function placeValue({id,name}) {
  return id&&places().has(id)?id:name?sentName(name):null;
}
/** The value of a name that the table does not have, null when it holds no letter or digit. */
export function sentName(name) {const folded=foldPlaceName(name);return folded?SENT+folded:null;}
export const isSentName=value=>value.startsWith(SENT);
/** The region and country that a place value also matches. */
export const widerPlaces=value=>isSentName(value)?[]:places().parents(value);
/** A place value as a reader or a model sees it. */
export const placeValueName=(value,locale)=>isSentName(value)?value.slice(SENT.length):places().label(value,locale)??value;
/** The name of a posting's place: the label of a known one, or else the name the source sent. */
export const placeName=({id,name},locale)=>(id?places().label(id,locale):null)??name??null;
/** A posting's place in the public API shape: `{ id, name, names, region, country, countryCode, workplace }`. */
export function publicPlace({id=null,name=null,workplace=null}) {
  const known=id?places().describe(id):null;
  if(known)return {...known,workplace};
  return {id:id??null,name:name??null,names:{},region:null,country:null,countryCode:null,workplace};
}
/** A filter or warning place value in the public API shape: `{ id, name, names, region, country, countryCode }`. */
export function describePlaceValue(value) {
  if(isSentName(value))return {id:value,name:value.slice(SENT.length),names:{},region:null,country:null,countryCode:null};
  return places().describe(value)??{id:value,name:value,names:{},region:null,country:null,countryCode:null};
}
