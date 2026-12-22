// Writes server/data/places.tsv from an export of Jobseek's location tables and the list kept by hand in
// server/data/place-additions.json. The same input gives the same bytes. See docs/places.md.
//   node scripts/places.mjs --from <directory with location.csv, location_name.csv and location_macro_member.csv>
import {createHash} from 'node:crypto';
import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {PLACE_COLUMNS,foldPlaceName} from '../server/places.mjs';

const TABLE=new URL('../server/data/places.tsv',import.meta.url),ADDITIONS=new URL('../server/data/place-additions.json',import.meta.url);
const FILES=['location.csv','location_name.csv','location_macro_member.csv'];
const LANGUAGES=['en','de','fr','it','es'],TYPES={macro:'group',country:'country',region:'region',city:'city'};
// Postings placed "worldwide" say so. Its members would match everything.
const WORLDWIDE='9';
const fail=message=>{throw new Error(message);};
const order=(one,other)=>one<other?-1:one>other?1:0;

/** Rows of a CSV with a header, as Postgres writes it: an empty field is null, quotes are doubled. */
export function csv(text) {
  const rows=[];let row=[],at=0;
  while(at<text.length){
    let value;
    if(text[at]==='"'){value='';at++;for(;;){const quote=text.indexOf('"',at);if(quote===-1)fail('Unclosed quote.');value+=text.slice(at,quote);at=quote+1;if(text[at]!=='"')break;value+='"';at++;}}
    else{let end=at;while(end<text.length&&text[end]!==','&&text[end]!=='\n')end++;value=text.slice(at,end)||null;at=end;}
    row.push(value);if(text[at]==='\n'||at>=text.length){rows.push(row);row=[];}at++;
  }
  const [header,...data]=rows;return data.map(values=>Object.fromEntries(header.map((name,column)=>[name,values[column]])));
}

function kilometres(one,other) {
  const [a,b,c,d]=[one.lat,one.lng,other.lat,other.lng].map(degrees=>degrees*Math.PI/180);
  return 12_742*Math.asin(Math.sqrt(Math.sin((c-a)/2)**2+Math.cos(a)*Math.cos(c)*Math.sin((d-b)/2)**2));
}

/** The table's text. `present` is the table as it is now: an ID it has never leaves, because saved searches hold it. */
export function buildPlaces({locations,names,members,additions,present='',sources=[]}) {
  const places=new Map();
  for(const {id,parent_id,type,population,lat,lng} of locations){
    if(places.has(id))fail(`Place ${id} is listed twice.`);
    places.set(id,{id,parent:parent_id??'',type:TYPES[type]??fail(`Place ${id} has no known type.`),population:population??'',names:{},other:[],code:'',members:[],
      lat:lat===null?null:Number(lat),lng:lng===null?null:Number(lng)});
  }
  const known=id=>places.get(String(id))??fail(`Place ${id} is not in the source.`);
  const spanish=new Map();
  for(const {location_id,locale,name:raw,is_display} of names){
    if(!LANGUAGES.includes(locale))continue;
    const place=known(location_id),name=raw.trim();if(!foldPlaceName(name))continue;
    if(is_display==='t')place.names[locale]=name;else place.other.push(name);
    // The source marks no Spanish name as the one to show.
    if(locale==='es'&&!spanish.has(location_id))spanish.set(location_id,name);
  }
  for(const [id,name] of spanish)places.get(id).names.es??=name;
  for(const [id,name] of Object.entries(additions.spanish))known(id).names.es=name;
  for(const [id,extra] of Object.entries(additions.names))known(id).other.push(...extra);
  for(const [id,unwanted] of Object.entries(additions.dropped)){
    const place=known(id);for(const name of unwanted)if(!place.other.includes(name))fail(`"${name}" is not another name of place ${id}, so it need not be dropped.`);
    place.other=place.other.filter(name=>!unwanted.includes(name));
  }
  for(const [id,code] of Object.entries(additions.codes))known(id).code=code;
  for(const {macro_id,country_id} of members)if(macro_id!==WORLDWIDE)known(macro_id).members.push(known(country_id).id);

  for(const line of present.split('\n')){
    if(!line||line.startsWith('#'))continue;
    const [id,parent,type,population,en,de,fr,it,es,other='',code='',inside='']=line.split('\t');
    if(!places.has(id)&&type!=='area')places.set(id,{id,parent,type,population,names:{en,de,fr,it,es},other:other.split('|').filter(Boolean),code,members:inside.split(' ').filter(Boolean),lat:null,lng:null});
  }

  const cities=[...places.values()].filter(place=>place.type==='city'&&place.lat!==null);
  const near=(id,radius)=>{const center=known(id);if(center.lat===null)fail(`Place ${id} has no coordinates.`);return cities.filter(city=>kilometres(center,city)<=radius);};
  for(const {city,radiusKm,without=[]} of additions.districts){
    const center=known(city),inside=near(city,radiusKm).filter(place=>place.parent===center.parent&&place!==center).map(place=>place.id);
    for(const id of without)if(!inside.includes(String(id)))fail(`Place ${id} is not near ${city}, so it need not be left out.`);
    center.members=inside.filter(id=>!without.includes(Number(id)));
  }
  const areas=additions.areas.map(({id,names:{other=[],...shown},center,radiusKm,members:inside})=>{
    if(!/^area:[a-z-]+$/.test(id))fail(`${id} is not an area ID.`);
    return {id,parent:'',type:'area',population:'',names:shown,other,code:'',members:inside?inside.map(member=>known(member).id):near(center,radiusKm).map(place=>place.id)};
  });

  const taken=new Set();
  for(const place of places.values()){
    let outer=place,steps=0;
    while(outer.parent){outer=places.get(outer.parent)??fail(`Place ${outer.id} has an unknown parent ${outer.parent}.`);if(++steps>3)fail(`The parents of place ${place.id} form a loop.`);}
    if(outer.type!=='country'&&place.type!=='group')fail(`Place ${place.id} has no country.`);
    for(const name of [...Object.values(place.names),...place.other])if(name)taken.add(foldPlaceName(name));
  }
  if(new Set(areas.map(area=>area.id)).size!==areas.length)fail('An area is listed twice.');
  for(const area of areas)for(const name of [...Object.values(area.names),...area.other])
    if(taken.has(foldPlaceName(name)))fail(`"${name}" of ${area.id} is already the name of a place.`);

  const rows=[...[...places.values()].sort((one,other)=>one.id-other.id),...areas.sort((one,other)=>order(one.id,other.id))].map(place=>{
    const english=place.names.en||fail(`Place ${place.id} has no English name.`);
    const shown=LANGUAGES.map(locale=>locale!=='en'&&place.names[locale]===english?'':place.names[locale]??'');
    const other=[...new Set(place.other)].filter(name=>!shown.includes(name)).sort(order);
    for(const name of [...shown,...other])if(/[\t\n|]/.test(name))fail(`A name of place ${place.id} has a separator in it.`);
    return [place.id,place.parent,place.type,place.population,...shown,other.join('|'),place.code,place.members.sort((one,two)=>one-two).join(' ')].join('\t').replace(/\t+$/,'');
  });
  return ['# Places of job postings. Written by scripts/places.mjs; see docs/places.md. Do not edit.',
    '# Contains data from GeoNames, https://www.geonames.org/, licensed under CC BY 4.0, https://creativecommons.org/licenses/by/4.0/,',
    '# in the selection kept by Jobseek. Changed: names in five languages only, some names added, left out or chosen, own groups and areas.',
    '# This file is available under the same licence, without warranty of any kind.',
    ...sources.map(({name,sha256})=>`# Source: ${name} SHA-256 ${sha256}`),`# ${PLACE_COLUMNS.join('\t')}`,...rows,''].join('\n');
}

function main(args) {
  if(args.length!==2||args[0]!=='--from')fail('Usage: node scripts/places.mjs --from <directory>');
  const inputs=[...FILES.map(name=>[name,join(args[1],name)]),['place-additions.json',ADDITIONS]].map(([name,path])=>({name,bytes:readFileSync(path)}));
  const [locations,names,members]=inputs.slice(0,3).map(({bytes})=>csv(bytes.toString('utf8')));
  const text=buildPlaces({locations,names,members,additions:JSON.parse(inputs[3].bytes),present:existsSync(TABLE)?readFileSync(TABLE,'utf8'):'',
    sources:inputs.map(({name,bytes})=>({name,sha256:createHash('sha256').update(bytes).digest('hex')}))});
  writeFileSync(TABLE,text);
  console.log(`${text.split('\n').filter(line=>line&&!line.startsWith('#')).length} places, ${Buffer.byteLength(text)} bytes`);
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try{main(process.argv.slice(2));}catch(error){console.error(error.message);process.exitCode=1;}
}
