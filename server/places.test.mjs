import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {MAX_MEANINGS,foldPlaceName,openPlaces} from './places.mjs';
import {buildPlaces,csv} from '../scripts/places.mjs';

const places=openPlaces(),ids=text=>places.find(text).ids;
const ZURICH='2657896',GERMANY='2921044',LANGUAGES=['en','de','fr','it','es'];

test('a name in any of the five languages finds its place',()=>{
  for(const [id,names] of [
    [GERMANY,['Germany','Deutschland','Allemagne','Germania','Alemania','GERMANY',' germany ']],
    [ZURICH,['Zurich','Zürich','Zurigo','Zúrich','Zuerich','Zu\u0308rich']],
    ['2886242',['Köln','Koeln','Cologne']],['2867714',['Munich','München','Muenchen','Monaco di Baviera']],['2993457',['Monaco']],
    ['2861876',['NRW']],['5128581',['NYC','New York']],['5128638',['New York State']],['2657895',['Canton of Zurich']],
    ['3012874',['Île-de-France','Ile de France','Greater Paris']],['area:bay-area',['Bay Area','SF Bay Area']],['area:europe',['Europe','Europa']],['2',['APAC']],['8',['MENA']],
  ])for(const name of names)assert.deepEqual(places.find(name),{ids:[id],total:1},name);
  for(const name of ['Remote','Qwertzburg','','  ','?'])assert.deepEqual(places.find(name),{ids:[],total:0},name);
});

test('what follows a comma or stands in brackets names a place around the first',()=>{
  for(const [name,id] of [['London','2643743'],['London, Ontario','6058560'],['London, Canada','6058560'],['London (Canada)','6058560'],['London, ON','6058560'],
    ['Portland, OR','5746545'],['Portland, Oregon, United States','5746545'],['Zürich, Schweiz',ZURICH],['Zurich, CH',ZURICH]])assert.deepEqual(ids(name),[id],name);
  assert.deepEqual(ids('Zurich, Germany'),[]);
  assert.ok(!ids('OR').includes('5744337'),'a code alone is not a name');
});

test('a name nothing settles gives countries, regions, then cities by size, at most six',()=>{
  assert.deepEqual(ids('Georgia'),['614540','4197000']);
  for(const name of ['Valencia','Washington','Cambridge','Springfield','San Jose']){
    const {ids:found,total}=places.find(name);assert.ok(total>1,name);assert.equal(found.length,Math.min(total,MAX_MEANINGS),name);
    const cities=found.map(places.place).filter(place=>place.type==='city').map(place=>place.population??0);
    assert.deepEqual(cities,cities.toSorted((one,other)=>other-one),name);
  }
  assert.deepEqual(ids('Washington').slice(0,2),['5815135','4140963']);
  assert.ok(places.find('Springfield').total>MAX_MEANINGS);
});

test('a label names the country, and the region only where the country has two cities of that name',()=>{
  for(const [id,labels] of [
    [ZURICH,['Zurich, Switzerland','Zürich, Schweiz','Zurich, Suisse','Zurigo, Svizzera','Zúrich, Suiza']],
    ['2867714',['Munich, Germany','München, Deutschland','Munich, Allemagne','Monaco di Baviera, Germania','Múnich, Alemania']],
    ['1880251',['Singapore','Singapur','Singapour','Singapore','Singapur']],['1880252',['Singapore','Singapur','Singapour','Singapore','Singapur']],
    [GERMANY,['Germany','Deutschland','Allemagne','Germania','Alemania']],['5',Array(5).fill('DACH')],
  ])assert.deepEqual(LANGUAGES.map(locale=>places.label(id,locale)),labels,id);
  assert.equal(places.label('5746545'),'Portland, Oregon, United States');
  assert.equal(places.label('999'),null);
});

test('a place knows its names, its parents and its country code',()=>{
  assert.deepEqual(places.place(ZURICH),{id:ZURICH,type:'city',population:415367,names:{en:'Zurich',de:'Zürich',it:'Zurigo',es:'Zúrich'}});
  assert.deepEqual(places.parents(ZURICH),['2657895','2658434']);assert.deepEqual(places.parents(GERMANY),[]);
  assert.deepEqual([ZURICH,GERMANY,'831053','5','area:europe','999'].map(places.countryCode),['CH','DE',null,null,null,null]);
  assert.equal(places.place('999'),null);assert.deepEqual(places.parents('sent:neustadt'),[]);
});

test('a filter on a group, an area or a city also covers its members',()=>{
  assert.deepEqual(new Set(places.expand(['5'])),new Set(['5','2658434','2782113',GERMANY]));
  assert.deepEqual(places.expand(['9']),['9'],'"worldwide" covers only the postings that say so');
  assert.deepEqual(places.expand([GERMANY,'sent:neustadt']),[GERMANY,'sent:neustadt']);
  const bay=places.expand(['area:bay-area']);assert.ok(bay.includes('5391959')&&bay.includes('5392171')&&!bay.includes('area:bay-area'));
  const zurich=places.expand([ZURICH]);assert.equal(zurich[0],ZURICH);assert.ok(zurich.length>5);
  for(const id of zurich)assert.deepEqual(places.parents(id),['2657895','2658434']);
});

test('the names in a query are found, longest first, and stay hints',()=>{
  const found=places.mentioned('Remote data engineer in München, London, Ontario or the Bay Area, not in the UK, reading documents');
  assert.deepEqual(found.filter(({name})=>name!=='reading'),[
    {name:'London, Ontario',label:'London, Canada',type:'city'},{name:'Bay Area',label:'San Francisco Bay Area',type:'area'},
    {name:'München',label:'Munich, Germany',type:'city'},{name:'UK',label:'United Kingdom',type:'country'}]);
  assert.ok(found.some(({name})=>name==='reading'));
  assert.equal(places.mentioned('Springfield '.repeat(1_000)).length,24);
});

test('every place has a country, every member is a place, and every name of a group or an area finds it',()=>{
  const rows=readFileSync(new URL('./data/places.tsv',import.meta.url),'utf8').split('\n').filter(line=>line&&!line.startsWith('#')).map(line=>line.split('\t'));
  assert.equal(rows.length,places.size);
  for(const [id,parent,type,,en,de,fr,it,es,other='',,members=''] of rows){
    if(type==='city'||type==='region')assert.ok(parent,id);
    for(const member of members.split(' ').filter(Boolean))assert.ok(places.place(member),member);
    if(type==='group'||type==='area')for(const name of [en,de,fr,it,es,...other.split('|')].filter(Boolean))assert.deepEqual(ids(name),[id],name);
  }
});

const location=(id,parent_id,type,more={})=>({id,parent_id,type,population:null,lat:null,lng:null,...more});
const name=(location_id,text,locale='en',is_display='t')=>({location_id,locale,name:text,is_display});
const source=()=>({
  locations:[location('10',null,'country'),location('11','10','region'),location('12','11','city',{population:'900',lat:'47.0',lng:'8.0'}),location('13','11','city',{lat:'47.01',lng:'8.0'}),location('5',null,'macro')],
  names:[name('10','Land'),name('11','Shire'),name('12','Town'),name('12','Stadt','de'),name('12','Ciudad','es','f'),name('12','Урбан','ru'),name('13','Quarter'),name('5','Group')],
  members:[{macro_id:'5',country_id:'10'}],
  additions:{names:{12:['Old Town']},dropped:{},spanish:{},codes:{11:'SH'},districts:[{city:12,radiusKm:5}],areas:[{id:'area:town',names:{en:'Town area'},center:12,radiusKm:5}]},
});
const rowsOf=text=>text.split('\n').filter(line=>line&&!line.startsWith('#')).map(line=>line.split('\t').join(','));

test('the script writes the same table for the same input, sorted by ID',()=>{
  const text=buildPlaces(source());assert.equal(buildPlaces({...source(),present:text}),text);
  assert.deepEqual(rowsOf(text),['5,,group,,Group,,,,,,,10','10,,country,,Land','11,10,region,,Shire,,,,,,SH',
    '12,11,city,900,Town,Stadt,,,Ciudad,Old Town,,13','13,11,city,,Quarter','area:town,,area,,Town area,,,,,,,12 13']);
  const small=openPlaces(Buffer.from(text));
  assert.deepEqual(small.find('Old Town, SH').ids,['12']);assert.equal(small.label('12','de'),'Stadt, Land');
});

test('an ID in the table stays when the source no longer has it',()=>{
  const present=buildPlaces(source()),next=source();
  next.locations=next.locations.filter(({id})=>id!=='13');next.names=next.names.filter(({location_id})=>location_id!=='13');
  const rows=rowsOf(buildPlaces({...next,present}));
  assert.ok(rows.includes('13,11,city,,Quarter'));assert.equal(rows.length,6);
});

test('the script refuses a source or a list that does not hold together',()=>{
  const refused=(change,message)=>{const input=source();change(input);assert.throws(()=>buildPlaces(input),message);};
  refused(input=>input.locations.push(location('12','11','city')),/12 is listed twice/u);
  refused(input=>{input.locations[1].parent_id='99';},/unknown parent 99/u);
  refused(input=>{input.locations[1].parent_id='12';},/form a loop/u);
  refused(input=>{input.locations[1].parent_id=null;},/has no country/u);
  refused(input=>{input.names=input.names.filter(({name})=>name!=='Shire');},/11 has no English name/u);
  refused(input=>input.names.push(name('12','Bad|name','fr')),/separator/u);
  refused(input=>{input.additions.names[99]=['Missing'];},/99 is not in the source/u);
  refused(input=>{input.additions.dropped[12]=['Unheard'];},/need not be dropped/u);
  refused(input=>{input.additions.districts[0].without=[99];},/need not be left out/u);
  refused(input=>{input.additions.areas[0].names.en='Town';},/already the name of a place/u);
  refused(input=>input.additions.areas.push(input.additions.areas[0]),/area is listed twice/u);
});

test('CSV fields keep quotes, commas and line breaks, and an empty field is null',()=>{
  assert.deepEqual(csv('a,b\n"x, ""y""\nz",\n,2\n'),[{a:'x, "y"\nz',b:null},{a:null,b:'2'}]);
});

test('names compare without case, accents and punctuation',()=>{
  assert.equal(foldPlaceName(' Saint-Étienne '),foldPlaceName('saint etienne'));assert.equal(foldPlaceName('Malmø'),'malmo');assert.equal(foldPlaceName('東京'),'東京');
});
