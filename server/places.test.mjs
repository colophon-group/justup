import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {MAX_MEANINGS,describePlaceValue,foldPlaceName,openPlaces,publicPlace} from './places.mjs';
import {buildPlaces,csv} from '../scripts/places.mjs';

const places=openPlaces(),ids=text=>places.find(text).ids;
const ZURICH='2657896',GERMANY='2921044',LANGUAGES=['en','de','fr','it','es'];

const table=()=>readFileSync(new URL('./data/places.tsv',import.meta.url),'utf8').split('\n').filter(line=>line&&!line.startsWith('#')).map(line=>line.split('\t'));

test('a name in any of the five languages finds its place',()=>{
  for(const [id,names] of [
    [GERMANY,['Germany','Deutschland','Allemagne','Germania','Alemania','GERMANY',' germany ']],
    [ZURICH,['Zurich','Zürich','Zurigo','Zúrich','Zuerich','Zu\u0308rich']],
    ['2886242',['Köln','Koeln','Cologne']],['2867714',['Munich','München','Muenchen','Monaco di Baviera']],['2993457',['Monaco']],
    ['2861876',['NRW']],['5128581',['NYC','New York']],['5128638',['New York State']],['2657895',['Canton of Zurich']],
    ['3012874',['Île-de-France','Ile de France','Greater Paris']],['area:bay-area',['Bay Area','SF Bay Area']],['area:europe',['Europe','Europa']],['2',['APAC']],['8',['MENA']],
    [GERMANY,['DE']],['2658434',['CH']],['2635167',['GB','UK','Großbritannien']],['290557',['VAE']],['6252001',['EE. UU.']],['298795',['Türkiye']],['953987',['South Africa']],
    ['3067696',['Praha']],['756135',['Warszawa']],['2618425',['København']],['5391959',['SF']],['3530597',['CDMX']],['2925533',['Frankfurt a.M.']],['2925177',['Freiburg i.Br.']],
    ['2643743',['Greater London']],['area:london',['London area']],['3336901',['Catalunya']],['area:south-tyrol',['Alto Adige','Südtirol']],['area:alsace',['Alsace','Elsass']],
    ['area:western-switzerland',['Romandie','Westschweiz']],['area:asia',['Asia','Asien']],['area:eea',['EEA','EWR']],
  ])for(const name of names)assert.deepEqual(places.find(name),{ids:[id],total:1},name);
  for(const name of ['Remote','Nowhere','Netherlands Antilles','','  ','?'])assert.deepEqual(places.find(name),{ids:[],total:0},name);
});

test('what follows a comma or stands in brackets names a place around the first',()=>{
  for(const [name,id] of [['London','2643743'],['London, Ontario','6058560'],['London, Canada','6058560'],['London (Canada)','6058560'],['London, ON','6058560'],
    ['Portland, OR','5746545'],['Portland, Oregon, United States','5746545'],['Zürich, Schweiz',ZURICH],['Zurich, CH',ZURICH],['Milano (MI)','3173435'],['Zug, ZG','2657908']])assert.deepEqual(ids(name),[id],name);
  assert.deepEqual(ids('Zurich, Germany'),[]);
  assert.ok(!ids('OR').includes('5744337'),'a code alone is not a name');
});

test('the word for a region, before or after the name or in brackets, gives the region',()=>{
  for(const [id,names] of [
    ['6115047',['Province of Quebec','province de Québec','Provincia di Quebec','Quebec (region)','Quebec (Region), Kanada','Province of Quebec, Canada']],
    ['5128638',['New York (region)','New York State','state of New York','New York (région), États-Unis']],['2332453',['Lagos State','Lagos (Bundesstaat)']],
    ['2657895',['Zurich (canton)','Kanton Zürich','cantone di Zurigo']],['2745909',['Province of Utrecht','Provinz Utrecht']],
  ])for(const name of names)assert.deepEqual(places.find(name),{ids:[id],total:1},name);
  for(const name of ['Region','state of','Reading State'])assert.deepEqual(ids(name),[],name);
  // Alone, a name means the city, unless its region is so much larger that the reader has to say which.
  assert.deepEqual(ids('Quebec'),['6115047','6325494']);assert.deepEqual(ids('Utrecht'),['2745912']);
  assert.deepEqual(places.mentioned('Jobs in the canton of Zurich').map(({name})=>name),['canton of Zurich']);
});

test('no region has the label of a city in its country, and its label finds it in every language',()=>{
  const rows=table(),regions=rows.filter(row=>row[2]==='region'),cities=new Set(rows.filter(row=>row[2]==='city').map(row=>places.label(row[0])));
  assert.deepEqual(regions.filter(row=>cities.has(places.label(row[0]))),[]);
  assert.equal(places.label('5128638'),'New York (region), United States');assert.equal(places.label('2745909','de'),'Utrecht (Region), Niederlande');
  for(const locale of LANGUAGES)assert.ok(regions.filter(row=>!ids(places.label(row[0],locale)).includes(row[0])).length<=6,locale);
  // The name of the country has brackets of its own.
  assert.deepEqual(ids('Andreas, Man (Île)'),['9782164']);
});

test('an English label means the place that has it, and the region too where the name alone means both',()=>{
  const having=new Map();for(const [id] of table()){const label=places.label(id);having.set(label,[...having.get(label)??[],id]);}
  const labels=[...having].filter(([label])=>/[,(]/.test(label));
  const differing=labels.filter(([label,wanted])=>String([...ids(label)].sort())!==String([...wanted].sort()));
  assert.ok(differing.length>0);
  for(const [label,wanted] of differing){
    const found=ids(label).map(id=>places.place(id));assert.ok(wanted.every(id=>ids(label).includes(id)),label);
    assert.ok(found.some(({type})=>type==='region')&&found.some(({type})=>type==='city'),label);
  }
  // A country alone can share its name with places elsewhere, and a city with its country.
  const others=[...having].filter(([label])=>!labels.some(([other])=>other===label)&&ids(label).some(id=>!having.get(label).includes(id))).map(([label])=>label);
  assert.deepEqual(others.sort(),['Georgia','Grenada','Palau','Saint Barthélemy','Saint Martin']);
  assert.deepEqual([ids('Porto'),ids('Porto, Portugal')],[['2735941','2735943'],['2735941','2735943']]);
  assert.deepEqual([ids('Chiba, Japan'),ids('Chiba (region), Japan'),ids('Kota, India').length],[['2113014','2113015'],['2113014'],1]);
  for(const name of ['Quebec','Quebec, Canada','Quebec, Kanada'])assert.deepEqual(ids(name),['6115047','6325494'],name);
});

test('the word for a region counts only where it belongs to the name',()=>{
  const labels=text=>places.mentioned(text).flatMap(({places})=>places.map(({label})=>label));
  assert.deepEqual(labels('Remote in any state. Georgia office'),['Georgia','Georgia, United States']);
  assert.deepEqual(labels('Solid state Zurich'),['Zurich, Switzerland']);assert.deepEqual(labels('Zurich department store'),['Zurich, Switzerland']);
  assert.deepEqual(labels('Berlin land use'),['Berlin, Germany']);assert.deepEqual(labels('the state of Georgia'),['Georgia, United States']);
  for(const name of ['Canton of St. Gallen','Kanton St. Gallen','canton de Saint-Gall','St. Gallen (Kanton)'])assert.deepEqual(ids(name),['2658821'],name);
  assert.deepEqual(['Tashkent (region), Uzbekistan','Almaty (region), Kazakhstan','Adrar (region), Algeria'].map(name=>places.label(ids(name)[0])),['Tashkent (region), Uzbekistan','Almaty (region), Kazakhstan','Adrar (region), Algeria']);
});

test('one place is left where another of its name is clearly larger or holds it',()=>{
  for(const [name,id] of [['Paris','2988507'],['Manchester','2643123'],['Hanover','2910831'],['Kyiv','703448'],['Moscow','524901'],['Mexico','3996063'],['Luxembourg','2960313'],['Birmingham','2655603'],['Guadalajara','4005539'],
    ['Roma Capitale','3169070'],['Rijsel','2998324'],['Santo Domingo','3492908'],['Copenhagen area','area:copenhagen'],['Greater Copenhagen','area:oresund']])
    assert.deepEqual(places.find(name),{ids:[id],total:1},name);
});

test('several places stay, largest first, where nothing settles the name',()=>{
  const size=id=>places.place(id).population;
  for(const [name,expected] of [['León',['3998655','3618030','3118532']],['Vienne',['2761369','2969284']],['Valence',['2509954','2971053']],['Holland',['2750405','4996248']],
    ['Georgia',['614540','4197000']],['America',['3','6252001']]])assert.deepEqual(places.find(name),{ids:expected,total:expected.length},name);
  // A region leaves out no city: Washington is the state and the capital.
  assert.deepEqual(ids('Washington').slice(0,2),['5815135','4140963']);
  for(const name of ['Valencia','Washington','Cambridge','Springfield','San Jose','Santa Cruz']){
    const {ids:found,total}=places.find(name);assert.ok(total>1,name);assert.equal(found.length,Math.min(total,MAX_MEANINGS),name);
    assert.deepEqual(found.map(size),found.map(size).toSorted((one,other)=>other-one),name);
  }
  assert.ok(places.find('Santa Cruz').total>MAX_MEANINGS);
});

test('where size leaves several places, the smaller cities of that main name are offered too',()=>{
  for(const [name,id] of [['Córdoba','2519240'],['Mérida','2513917'],['Alexandria','4744091']]){
    const found=places.find(name);assert.ok(found.ids.includes(id)&&found.total<=MAX_MEANINGS,name);
  }
});

test('a name written with its accents gives the places written the same first',()=>{
  assert.equal(ids('Münster')[0],'2867543');assert.equal(ids('MÜNSTER')[0],'2867543');assert.equal(ids('Munster')[0],'7521315');
  assert.deepEqual(new Set(ids('Münster')),new Set(ids('Munster')));
  assert.deepEqual(places.mentioned('Stelle in Münster').map(({places:found})=>found[0].label),['Münster, Germany']);
});

test('a larger western city is found by its English name, unless a place with the same English name is five times its size',()=>{
  const rows=table(),byName=Map.groupBy(rows,row=>foldPlaceName(row[4])),districts=new Set(rows.flatMap(row=>row[2]==='city'?(row[11]??'').split(' '):[]));
  const western=new Set(['US','CA','GB','IE','DE','AT','CH','FR','IT','ES','NL','BE','LU']);let checked=0;
  for(const [id,,type,population,en] of rows){
    if(type!=='city'||population<=30_000||districts.has(id)||!western.has(places.countryCode(id)))continue;
    checked++;const {ids:found,total}=places.find(en);
    const outdone=byName.get(foldPlaceName(en)).some(row=>row[0]!==id&&row[2]!=='region'&&row[3]>=5*population);
    assert.ok(found.includes(id)||outdone||total>MAX_MEANINGS,places.label(id));
  }
  assert.ok(checked>3_000);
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

test('structured API place descriptions carry differing names, disambiguating regions and country codes',()=>{
  assert.deepEqual(places.describe(ZURICH),{id:ZURICH,name:'Zurich',names:{de:'Zürich',it:'Zurigo',es:'Zúrich'},region:null,country:null,countryCode:'CH'});
  assert.deepEqual(places.describe('2867714'),{id:'2867714',name:'Munich',names:{de:'München',it:'Monaco di Baviera',es:'Múnich'},region:null,country:null,countryCode:'DE'});
  assert.deepEqual(places.describe(GERMANY),{id:GERMANY,name:'Germany',names:{de:'Deutschland',fr:'Allemagne',it:'Germania',es:'Alemania'},region:null,country:null,countryCode:'DE'});
  assert.deepEqual(places.describe('1880251'),{id:'1880251',name:'Singapore',names:{de:'Singapur',fr:'Singapour',es:'Singapur'},region:null,country:null,countryCode:'SG'});
  assert.deepEqual(places.describe('1880252'),{id:'1880252',name:'Singapore',names:{de:'Singapur',fr:'Singapour',es:'Singapur'},region:null,country:null,countryCode:'SG'});
  assert.deepEqual(places.describe('831053'),{id:'831053',name:'Kosovo',names:{},region:null,country:null,countryCode:null});
  assert.deepEqual(places.describe('786714'),{id:'786714',name:'Pristina',names:{it:'Priština',es:'Priština'},region:null,country:'Kosovo',countryCode:null});
  assert.deepEqual(places.describe('5'),{id:'5',name:'DACH',names:{},region:null,country:null,countryCode:null});
  assert.deepEqual(places.describe('area:europe'),{id:'area:europe',name:'Europe',names:{de:'Europa',it:'Europa',es:'Europa'},region:null,country:null,countryCode:null});
  assert.deepEqual(places.describe('5746545'),{id:'5746545',name:'Portland',names:{},region:'Oregon',country:null,countryCode:'US'});
  assert.deepEqual(places.describe('6115047'),{id:'6115047',name:'Quebec (region)',names:{de:'Quebec (Region)',fr:'Québec (région)',it:'Quebec (regione)',es:'Quebec (región)'},region:null,country:null,countryCode:'CA'});
  assert.equal(places.describe('999'),null);
  assert.deepEqual(publicPlace({id:ZURICH,workplace:'hybrid'}),{id:ZURICH,name:'Zurich',names:{de:'Zürich',it:'Zurigo',es:'Zúrich'},region:null,country:null,countryCode:'CH',workplace:'hybrid'});
  assert.deepEqual(publicPlace({id:'999',name:'Neustadt',workplace:'onsite'}),{id:'999',name:'Neustadt',names:{},region:null,country:null,countryCode:null,workplace:'onsite'});
  assert.deepEqual(publicPlace({id:'999',name:null,workplace:'remote'}),{id:'999',name:null,names:{},region:null,country:null,countryCode:null,workplace:'remote'});
  assert.deepEqual(describePlaceValue('sent:newtown'),{id:'sent:newtown',name:'newtown',names:{},region:null,country:null,countryCode:null});
});

// What a filter covers, without the names for postings whose place is not in the table.
const known=ids=>new Set(places.expand(ids).filter(places.has));
test('a filter on a group, an area or a city also covers its members',()=>{
  assert.deepEqual(known(['5']),new Set(['5','2658434','2782113',GERMANY]));
  assert.deepEqual(places.expand(['9']).filter(id=>places.has(id)),['9'],'"worldwide" covers only the postings that say so');
  assert.deepEqual(known([GERMANY,'sent:xyzzy']),new Set([GERMANY]));assert.ok(places.expand([GERMANY,'sent:xyzzy']).includes('sent:xyzzy'));
  assert.deepEqual(places.expand(['sent:neustadt']),['sent:neustadt',...places.find('Neustadt').ids],'a name that the table has learned');
  assert.ok(places.expand(['2950159']).includes('sent:berlin'),'a posting that names it under an unknown ID');
  assert.ok(!places.expand(['4717560']).includes('sent:paris'),'Paris in Texas is not what the name alone means');
  const bay=places.expand(['area:bay-area']);assert.ok(bay.includes('5391959')&&bay.includes('5392171')&&!bay.includes('area:bay-area'));
  const zurich=places.expand([ZURICH]);assert.equal(zurich[0],ZURICH);assert.ok(zurich.length>5);
  for(const id of known([ZURICH]))assert.deepEqual(places.parents(id),['2657895','2658434']);
});

test('a filter on a group reaches the groups inside it, and one on a city-state its region',()=>{
  const emea=places.expand(['1']);for(const id of ['4','5','7','8',GERMANY])assert.ok(emea.includes(id),id);
  assert.ok(places.expand(['3']).includes('6'));
  assert.ok(places.expand(['2950159']).includes('2950157'));
  assert.deepEqual(known(['area:lake-geneva']),new Set(['2660645','2658182','2658205']));
  const copenhagen=[...known(['area:copenhagen'])],oresund=places.expand(['area:oresund']);
  assert.ok(copenhagen.every(id=>places.countryCode(id)==='DK'&&oresund.includes(id)));assert.ok(oresund.includes('2692969'));
  const ruhr=places.expand(['area:ruhr']);assert.ok(ruhr.includes('2928810')&&ruhr.includes('2911240')&&!ruhr.includes('2934246'),'Essen and Hamm, not Düsseldorf');
});

test('the names in a query are found with all their meanings, and stay hints',()=>{
  const place=(id,label,type)=>({id,label,type});
  assert.deepEqual(places.mentioned('Remote data engineer in München, London, Ontario or the Bay Area, not in the UK, reading documents'),[
    {name:'Bay Area',places:[place('area:bay-area','San Francisco Bay Area','area')]},{name:'UK',places:[place('2635167','United Kingdom','country')]},
    {name:'München',places:[place('2867714','Munich, Germany','city')]},{name:'London, Ontario',places:[place('6058560','London, Canada','city')]}]);
  assert.deepEqual(places.mentioned('empleo en León').map(({places:found})=>found.map(({label})=>label)),[['León de los Aldama, Mexico','León, Nicaragua','León, Spain']]);
  assert.deepEqual(places.mentioned('uk or eu, not us').map(({name})=>name),['eu','uk']);
  assert.deepEqual(places.mentioned('Sede: Milano (MI), 2 giorni').map(({name})=>name),['Milano (MI)']);
  assert.equal(places.mentioned('Springfield '.repeat(1_000)).length,1);
});

test('an ordinary word counts only where the text marks it as a place, and comes last',()=>{
  const names=text=>places.mentioned(text).map(({name})=>name);
  assert.deepEqual(names('We are a bank. You can come at any time. Reading helps. Nice to have: SQL.'),[]);
  assert.deepEqual(names('jobs in reading'),['reading']);assert.deepEqual(names('un poste à nice'),['nice']);assert.deepEqual(names('Offices: Hof, Essen and Reading'),['Essen','Reading']);
  const posting='You can bank on us: we come to work on time, and we can read, plan and lend a hand. ';
  assert.deepEqual(names(`${posting.repeat(20)}The job is in Hamburg.`),['Hamburg']);
  const cities=table().filter(row=>row[2]==='city'&&row[3]>1_000_000).slice(0,30).map(row=>row[4]);
  const many=names(`Offices in Nice, ${cities.join('; ')}`);assert.equal(many.length,24);assert.ok(!many.includes('Nice'));
});

test('every place has a country, every member is a place, and every name of a country, a group or an area finds it',()=>{
  const rows=table();assert.equal(rows.length,places.size);
  for(const [id,parent,type,,en,de,fr,it,es,other='',,members=''] of rows){
    if(type==='city'||type==='region')assert.ok(parent,id);
    for(const member of members.split(' ').filter(Boolean))assert.ok(places.place(member),member);
    if(type==='city'||type==='region')continue;
    for(const name of [en,de,fr,it,es,...other.split('|')].filter(Boolean)){
      const found=ids(name);assert.ok(found.includes(id),name);if(type!=='country'&&foldPlaceName(name)!=='america')assert.deepEqual(found,[id],name);
    }
  }
});

const location=(id,parent_id,type,more={})=>({id,parent_id,type,population:null,lat:null,lng:null,...more});
const name=(location_id,text,locale='en',is_display='t')=>({location_id,locale,name:text,is_display});
const source=()=>({
  locations:[location('10',null,'country'),location('11','10','region'),location('12','11','city',{population:'900',lat:'47.0',lng:'8.0'}),location('13','11','city',{population:'50',lat:'47.01',lng:'8.0'}),location('5',null,'macro')],
  names:[name('10','Land'),name('11','Shire'),name('12','Town'),name('12','Stadt','de'),name('12','Ciudad','es','f'),name('12','Урбан','ru'),name('12','Staden','sv'),name('13','Quarter'),name('5','Group')],
  members:[{macro_id:'5',country_id:'10'}],
  additions:{names:{12:['Old Town']},languages:{10:['sv']},dropped:{},removed:[],spanish:{},codes:{11:'SH SR'},groups:{},cityStates:{},districts:[{city:12,radiusKm:5}],
    areas:[{id:'area:town',names:{en:'Town area'},members:['12 Town']}]},
});
const rowsOf=text=>text.split('\n').filter(line=>line&&!line.startsWith('#')).map(line=>line.split('\t').join(','));

test('the script writes the same table for the same input, sorted by ID',()=>{
  const text=buildPlaces(source());assert.equal(buildPlaces({...source(),present:text}),text);
  assert.deepEqual(rowsOf(text),['5,,group,,Group,,,,,,,10','10,,country,,Land','11,10,region,900,Shire,,,,,,SH SR',
    '12,11,city,900,Town,Stadt,,,Ciudad,Old Town|Staden,,13','13,11,city,50,Quarter','area:town,,area,,Town area,,,,,,,12']);
  const small=openPlaces(Buffer.from(text));
  assert.deepEqual(small.find('Old Town, SR').ids,['12']);assert.equal(small.label('12','de'),'Stadt, Land');
});

test('an ID in the table stays when the source no longer has it',()=>{
  const present=buildPlaces(source()),next=source();
  next.locations=next.locations.filter(({id})=>id!=='13');next.names=next.names.filter(({location_id})=>location_id!=='13');
  const rows=rowsOf(buildPlaces({...next,present}));
  assert.ok(rows.includes('13,11,city,50,Quarter'));assert.equal(rows.length,6);
  assert.ok(rows.includes('12,11,city,900,Town,Stadt,,,Ciudad,Old Town|Staden,,13'),'still a district');
  const hand=structuredClone(next);hand.additions.names[13]=['Old Quarter'];
  assert.ok(rowsOf(buildPlaces({...hand,present})).includes('13,11,city,50,Quarter,,,,,Old Quarter'),'the hand-kept list still reaches it');
  const gone=structuredClone(next);gone.additions.removed=[13];
  assert.ok(!rowsOf(buildPlaces({...gone,present})).some(row=>row.startsWith('13,')));
  const area=source();area.additions.areas=[];assert.throws(()=>buildPlaces({...area,present}),/area:town is in the table and has to stay/u);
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
  refused(input=>{input.additions.areas[0].names.en='Land';},/already the name of a country, a group or an area/u);
  refused(input=>{input.additions.areas[0].members=['99 Missing'];},/99 is not in the source/u);
  refused(input=>input.additions.areas.push(input.additions.areas[0]),/area is listed twice/u);
});

test('CSV fields keep quotes, commas and line breaks, and an empty field is null',()=>{
  assert.deepEqual(csv('a,b\n"x, ""y""\nz",\n,2\n'),[{a:'x, "y"\nz',b:null},{a:null,b:'2'}]);
});

test('names compare without case, accents and punctuation',()=>{
  assert.equal(foldPlaceName(' Saint-Étienne '),foldPlaceName('saint etienne'));assert.equal(foldPlaceName('Malmø'),'malmo');assert.equal(foldPlaceName('東京'),'東京');
});

test('a text states a place and its country also apart, surely, perhaps or not at all',()=>{
  const states=(text,value)=>{const {ids}=places.find(value);assert.ok(ids.length,value);return Math.min(...ids.map(id=>places.states(text,value,id)));};
  for(const [sure,cases] of [
    [2,[['Jobs in London in Canada','London, Canada'],['Jobs in Georgia in the US','Georgia, US'],['Jobs in Canada: London or Toronto','Toronto, Canada'],['Canadian jobs','Canada'],['Swiss jobs','Switzerland'],
      ['American startups','United States'],['Emplois à Londres au Royaume-Uni','London, United Kingdom'],['Zurich office of a Swiss bank','Zurich, Switzerland']]],
    [1,[['Canadian jobs, London only','London, Canada'],['Jobs in London or in Canada','London, Canada'],['Jobs in Canada: London or Toronto','London, Canada'],['Canadian city of London','London, Canada'],
      ['Kanadische Stellen, nur London','London, Canada'],['German-speaking sales manager','Germany'],['German jobs','Germany'],['French teacher','France'],['Turkish coffee','Turkey'],['polish the UI','Poland'],
      ['Swiss German speaker','Switzerland'],['Holländisch von Vorteil','Netherlands'],['Contact us about Georgia','Georgia, US'],
      ['deutschlandweit','Germany'],['Berliner Startup in Germany','Berlin, Germany']]],
    [0,[['Jobs in London','London, Canada'],['Jobs in Canada','London, Canada'],['Indiana jobs, Salem','Salem, India'],['Nigerian jobs, Dosso','Dosso, Niger'],
      ['Australian jobs, Vienna','Vienna, Austria'],['Jobs in Quebec','Canada'],['American jobs, London','London, Canada'],['Empleos estadounidenses en Portland','Portland, Oregon, United States']]],
  ])for(const [text,value] of cases)assert.equal(states(text,value),sure,`${text}: ${value}`);
});

test('an adjective that is also a language, an ordinary word or another place never proves its country alone',()=>{
  const read=name=>JSON.parse(readFileSync(new URL(`./data/${name}.json`,import.meta.url),'utf8')),ordinary=new Set(read('ordinary-words'));
  const countries=new Map(table().filter(row=>row[2]==='country').map(row=>[places.countryCode(row[0]),row[0]])),certain=[];
  const spoken=['en','de','fr','it','es'].flatMap(locale=>{const names=new Intl.DisplayNames([locale],{type:'language'});return ['de','fr','it','es','pt','nl','pl','tr','ru','zh','ja','ko','sv','da','no','fi','el','cs','uk','ga'].map(code=>names.of(code).normalize('NFKD').toLowerCase().replace(/\p{M}+/gu,''));});
  for(const [code,stems] of Object.entries(read('country-adjectives'))){
    const id=countries.get(code);assert.ok(id,code);
    for(const stem of stems){
      assert.match(stem,/^[a-z]+(?: [a-z]+)?$/u);
      const sure=places.states(`${stem} jobs`,places.label(id),id),found=ids(stem);assert.ok(sure>0,stem);
      if(sure<2)continue;
      certain.push(code);assert.ok(!ordinary.has(stem)&&(!found.length||found.includes(id)),stem);
    }
  }
  for(const word of spoken)for(const [code,id] of countries)assert.notEqual(places.states(`${word} required`,places.label(id),id),2,`${word}: ${code}`);
  assert.deepEqual([...new Set(certain)].sort(),['AE','AR','AT','AU','BE','BR','CA','CH','CL','CO','EG','GB','IL','IN','KE','MX','MY','NG','NZ','PK','SA','SG','US','ZA']);
});

test('the name of a language is no hint of a place and never proves one alone, whatever language it is',()=>{
  const letters=[...'abcdefghijklmnopqrstuvwxyz'],codes=letters.flatMap(one=>letters.map(two=>one+two)),both=[];
  for(const locale of LANGUAGES){
    const languages=new Intl.DisplayNames([locale],{type:'language',fallback:'none'});
    for(const name of codes.map(code=>languages.of(code)).filter(name=>name&&!/[^\p{L}\p{M}]/u.test(name))){
      for(const text of [`${name}-speaking manager`,`${name} courant`,`Senior sales manager, ${name.toLowerCase()} courant`]){
        assert.ok(places.names(text,name)<2,text);
        assert.ok(!places.mentioned(text).some(found=>foldPlaceName(found.name)===foldPlaceName(name)),text);
      }
      if(ids(name).length)both.push(foldPlaceName(name));
    }
  }
  for(const name of ['german','russe','corse','chino','persian','italien'])assert.ok(both.includes(name),name);
  // Written as a place, it is a hint, and the shown name of a country is that country.
  assert.deepEqual(places.mentioned('emplois en Corse').map(({name})=>name),['Corse']);assert.equal(places.names('emplois en Corse','Corse'),1);
  assert.deepEqual([places.names('Jobs in Italien','Italien'),places.names('Jobs in Nauru','Nauru'),places.names('cours en italien','Italien')],[2,2,1]);
});

test('a word that only begins with a name, and a small-written code, may mean the place',()=>{
  for(const [sure,cases] of [
    [2,[['jobs in us','US'],['jobs in the us','US'],['remote US','US'],['Jobs in Italien','Italien'],['Stellen nach Georgien','Georgien'],['Jobs in Armenien','Armenien'],['jobs in indonesien','Indonesien']]],
    [1,[['Berliner Startup','Berlin'],['European startups','Europe'],['Latin American sales','Latin America'],['europaweit','Europa'],['deutschlandweit','Deutschland'],['New Yorker Büro','New York'],
      ['remote us','US'],['Contact us','US'],['Commercial, Italien courant','Italien'],['Vertrieb, Georgien bevorzugt','Georgien']]],
    [0,[['Career for a woman','Oman'],['Indiana jobs','India'],['Indianapolis','India'],['Nigerian food','Niger'],['Business jobs','US'],['Romania','Oman'],['Limassol','Lima'],['Romer','Rom'],[`Berlin${'a'.repeat(900)}`,'Berlin']]],
  ])for(const [text,name] of cases)assert.equal(places.names(text,name),sure,`${text}: ${name}`);
});

test('a name counts only as whole words',()=>{
  assert.deepEqual([places.names('Career for a woman','Oman'),places.names('Jobs in Oman','Oman'),places.names('Romania','Oman'),places.names('Jobs in the US','US')],[0,2,0,2]);
});
