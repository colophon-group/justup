// Countries, regions, cities, groups and metro areas by GeoNames ID, in five languages. The table is
// data/places.tsv, written by scripts/places.mjs. It stays one block of bytes with small number arrays beside it: rows
// are read when asked for, because the same table as objects takes many times the memory. See docs/places.md.
import {readFileSync} from 'node:fs';
import {postingCountryCode} from './geonames-country-codes.mjs';

export const PLACE_COLUMNS=['id','parent','type','population','en','de','fr','it','es','other','code','members'];
export const PLACE_TYPES=['country','region','city','group','area'];
/** An ambiguous name gives at most this many places. */
export const MAX_MEANINGS=6;
const [COUNTRY,REGION,CITY,GROUP]=[0,1,2,3],LANGUAGES=['en','de','fr','it','es'],NAMES=4,OTHER=9,CODE=10,MEMBERS=11;
const TAB=9,LINE=10,HASH=35,ROW_LIMIT=65_536,CLEARLY_LARGER=5;
// Mentions: characters read of a query, words in one name, places returned.
const MAX_QUERY=4_000,MAX_NAME_WORDS=5,MAX_MENTIONS=24;
const LETTERS={ß:'ss',ø:'o',æ:'ae',œ:'oe',ł:'l',đ:'d',ð:'d',þ:'th',ı:'i'};

/** A name as it is compared: without case, accents and punctuation. */
export function foldPlaceName(text) {
  if(/^[a-zA-Z ]*$/.test(text))return text.toLowerCase().replace(/ +/g,' ').trim();
  return text.normalize('NFKD').toLowerCase().replace(/\p{M}+/gu,'').replace(/[ßøæœłđðþı]/g,letter=>LETTERS[letter]).replace(/[^\p{L}\p{N}]+/gu,' ').trim();
}
const german=name=>name.normalize('NFC').replace(/[äöüÄÖÜ]/g,letter=>({ä:'ae',ö:'oe',ü:'ue'})[letter.toLowerCase()]);
/** Every form a name is found by. German also writes "Köln" as "Koeln". */
const forms=name=>/[äöüÄÖÜ\u0308]/.test(name)?[foldPlaceName(name),foldPlaceName(german(name))]:[foldPlaceName(name)];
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
  const codeOf=row=>types[row]===COUNTRY?postingCountryCode({id:idOf(row),geoType:'country'}):fields(row)[CODE]||null;
  const nameOf=(row,locale)=>{const values=fields(row);return values[NAMES+LANGUAGES.indexOf(locale)]||values[NAMES];};

  // One number per name: its hash, then the row. Sorted, so that a name is found by halving.
  function nameIndex() {
    const entries=[];for(let row=0;row<count;row++)for(const form of new Set(namesOf(row).flatMap(forms)))entries.push(hash(form)*ROW_LIMIT+row);
    return Float64Array.from(entries).sort();
  }
  function rowsNamed(text) {
    const form=foldPlaceName(text);if(!form)return [];
    index??=nameIndex();const wanted=hash(form)*ROW_LIMIT,rows=[];let low=0,high=index.length;
    while(low<high){const middle=(low+high)>>1;if(index[middle]<wanted)low=middle+1;else high=middle;}
    for(;index[low]<wanted+ROW_LIMIT;low++){const row=index[low]-wanted;if(namesOf(row).some(name=>forms(name).includes(form)))rows.push(row);}
    return rows;
  }
  // "Portland, OR": every part after the comma names a place around the first. Codes count only here.
  function rowsQualified(text) {
    const [name,...around]=text.split(/[,()]/).map(part=>part.trim()).filter(Boolean);if(!around.length)return [];
    const names=(row,part)=>codeOf(row)===part.toUpperCase()||namesOf(row).some(value=>forms(value).includes(foldPlaceName(part)));
    return rowsNamed(name).filter(row=>{const outer=ancestors(row);return around.every(part=>outer.some(place=>names(place,part)));});
  }
  function meanings(text) {
    let rows=rowsNamed(text);if(!rows.length)rows=rowsQualified(text);if(rows.length<2)return rows;
    // APAC is the group, not the town in Uganda.
    const group=rows.find(row=>types[row]===GROUP);if(group!==undefined)return [group];
    // Of places inside each other, a country wins over its parts, and a city over its region and its own districts.
    const districts=new Set(rows.flatMap(row=>types[row]===CITY?membersOf(row):[])),outer=new Map(rows.map(row=>[row,ancestors(row)]));
    rows=rows.filter(row=>!(types[row]===REGION&&rows.some(other=>types[other]===CITY&&outer.get(other).includes(row)))
      &&!outer.get(row).some(place=>types[place]===COUNTRY&&rows.includes(place))&&!districts.has(idOf(row)));
    // Countries, then regions, whose population the table does not have, then cities.
    rows.sort((one,other)=>types[one]-types[other]||populations[other]-populations[one]||one-other);
    if(rows.length>1&&rows.every(row=>types[row]!==REGION)){
      const [largest,next]=rows.toSorted((one,other)=>populations[other]-populations[one]);
      if(populations[largest]>0&&populations[largest]>=CLEARLY_LARGER*populations[next])return [largest];
    }
    return rows;
  }

  /** `names` has only the languages whose name differs from the English one. */
  function place(id) {
    const row=rowOf(id);if(row===-1)return null;const values=fields(row);
    return {id:values[0],type:PLACE_TYPES[types[row]],population:populations[row]||null,
      names:Object.fromEntries(LANGUAGES.map((locale,column)=>[locale,values[NAMES+column]]).filter(([,name])=>name))};
  }
  /** The region, if any, and the country of a place. */
  function parentsOf(id) {const row=rowOf(id);return row===-1?[]:ancestors(row).map(idOf);}
  /** ISO 3166-1, null for groups, areas and the few countries without a code. */
  function countryCode(id) {const row=rowOf(id),country=row===-1?-1:countryOf(row);return country===-1?null:codeOf(country);}
  /** "Zurich, Switzerland". The region is named only where the country has another city of that name. */
  function label(id,locale='en') {
    const row=rowOf(id);if(row===-1)return null;
    const name=nameOf(row,locale),country=countryOf(row);if(country===-1||country===row)return name;
    const parts=[name],english=nameOf(row,'en');
    if(types[row]===CITY&&rowsNamed(english).some(other=>other!==row&&types[other]===CITY&&countryOf(other)===country&&nameOf(other,'en')===english))
      for(const outer of ancestors(row))if(types[outer]===REGION)parts.push(nameOf(outer,locale));
    const last=nameOf(country,locale);if(last!==name)parts.push(last);
    return parts.join(', ');
  }
  /** The places a name can mean, at most six of `total`: none, one, or several when nothing settles it. */
  function find(text) {
    const rows=meanings(text.trim());return {ids:rows.slice(0,MAX_MEANINGS).map(idOf),total:rows.length};
  }
  /** The runs of words in a text that can name a place, longest first. "Reading" and "Nice" are words too, so each is only a hint. */
  function mentioned(text) {
    const query=text.slice(0,MAX_QUERY),words=[...query.matchAll(/[\p{L}\p{N}\p{M}]+/gu)],used=new Set(),found=[];
    for(let size=MAX_NAME_WORDS;size>0;size--)for(let first=0;first+size<=words.length&&found.length<MAX_MENTIONS;first++){
      const run=words.slice(first,first+size),name=query.slice(run[0].index,run.at(-1).index+run.at(-1)[0].length);
      // "in" and "de" are words; "UK" is a name.
      if(run.some((_,offset)=>used.has(first+offset))||name.length<3&&name!==name.toUpperCase())continue;
      const {ids}=find(name);if(!ids.length)continue;
      run.forEach((_,offset)=>used.add(first+offset));
      for(const id of ids.slice(0,MAX_MENTIONS-found.length))found.push({name,label:label(id),type:place(id).type});
    }
    return found;
  }
  /** What postings of these places can carry: groups, areas and cities with listed districts also give their members. */
  function expand(ids) {
    const all=new Set();
    for(const id of ids){const row=rowOf(id);if(row===-1||row<numbered)all.add(String(id));if(row!==-1)for(const member of membersOf(row))all.add(member);}
    return [...all];
  }
  return {size:count,place,parents:parentsOf,countryCode,label,find,mentioned,expand};
}
