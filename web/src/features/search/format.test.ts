import assert from 'node:assert/strict';
import test from 'node:test';
import type { Place, Warning } from '../../api/types.ts';
import type { InterfaceLocale } from '../../i18n/locales.ts';
import { formatRowPlaces, placeText, warningText } from './format.ts';

const LOCALES: readonly InterfaceLocale[] = ['en', 'de', 'fr', 'it', 'es'];
const inAll = (place: Place) => LOCALES.map(locale => placeText(place, locale));

const ZURICH: Place = { id: '2657896', name: 'Zurich', names: { de: 'Zürich', it: 'Zurigo', es: 'Zúrich' }, region: null, country: null, countryCode: 'CH' };
const MUNICH: Place = { id: '2867714', name: 'Munich', names: { de: 'München', it: 'Monaco di Baviera', es: 'Múnich' }, region: null, country: null, countryCode: 'DE' };
const GERMANY: Place = { id: '2921044', name: 'Germany', names: { de: 'Deutschland', fr: 'Allemagne', it: 'Germania', es: 'Alemania' }, region: null, country: null, countryCode: 'DE' };
const SINGAPORE_COUNTRY: Place = { id: '1880251', name: 'Singapore', names: { de: 'Singapur', fr: 'Singapour', es: 'Singapur' }, region: null, country: null, countryCode: 'SG' };
const SINGAPORE_CITY: Place = { id: '1880252', name: 'Singapore', names: { de: 'Singapur', fr: 'Singapour', es: 'Singapur' }, region: null, country: null, countryCode: 'SG' };
const KOSOVO: Place = { id: '831053', name: 'Kosovo', names: {}, region: null, country: null, countryCode: null };
const PRISTINA: Place = { id: '786714', name: 'Pristina', names: { it: 'Priština', es: 'Priština' }, region: null, country: 'Kosovo', countryCode: null };
const DACH: Place = { id: '5', name: 'DACH', names: {}, region: null, country: null, countryCode: null };
const EUROPE: Place = { id: 'area:europe', name: 'Europe', names: { de: 'Europa', it: 'Europa', es: 'Europa' }, region: null, country: null, countryCode: null };
const PORTLAND: Place = { id: '5746545', name: 'Portland', names: {}, region: 'Oregon', country: null, countryCode: 'US' };
const QUEBEC_REGION: Place = { id: '6115047', name: 'Quebec (region)', names: { de: 'Quebec (Region)', fr: 'Québec (région)', it: 'Quebec (regione)', es: 'Quebec (región)' }, region: null, country: null, countryCode: 'CA' };
const QUEBEC_CITY: Place = { id: '6325494', name: 'Québec', names: { de: 'Quebec', es: 'Quebec' }, region: null, country: null, countryCode: 'CA' };
const UNKNOWN: Place = { id: '999', name: 'Neustadt', names: {}, region: null, country: null, countryCode: null };
const NAMELESS: Place = { id: '998', name: null, names: {}, region: null, country: null, countryCode: null };

test('placeText formats known places, city-states, countries, Kosovo, groups, regions and unknown places in five languages', () => {
  assert.deepEqual(inAll(ZURICH), ['Zurich, Switzerland', 'Zürich, Schweiz', 'Zurich, Suisse', 'Zurigo, Svizzera', 'Zúrich, Suiza']);
  assert.deepEqual(inAll(MUNICH), ['Munich, Germany', 'München, Deutschland', 'Munich, Allemagne', 'Monaco di Baviera, Germania', 'Múnich, Alemania']);
  assert.deepEqual(inAll(GERMANY), ['Germany', 'Deutschland', 'Allemagne', 'Germania', 'Alemania']);
  assert.deepEqual(inAll(SINGAPORE_COUNTRY), ['Singapore', 'Singapur', 'Singapour', 'Singapore', 'Singapur']);
  assert.deepEqual(inAll(SINGAPORE_CITY), ['Singapore', 'Singapur', 'Singapour', 'Singapore', 'Singapur']);
  assert.deepEqual(inAll(KOSOVO), ['Kosovo', 'Kosovo', 'Kosovo', 'Kosovo', 'Kosovo']);
  assert.deepEqual(inAll(PRISTINA), ['Pristina, Kosovo', 'Pristina, Kosovo', 'Pristina, Kosovo', 'Priština, Kosovo', 'Priština, Kosovo']);
  assert.deepEqual(inAll(DACH), ['DACH', 'DACH', 'DACH', 'DACH', 'DACH']);
  assert.deepEqual(inAll(EUROPE), ['Europe', 'Europa', 'Europe', 'Europa', 'Europa']);
  assert.deepEqual(inAll(PORTLAND), [
    'Portland, Oregon, United States',
    'Portland, Oregon, Vereinigte Staaten',
    'Portland, Oregon, États-Unis',
    'Portland, Oregon, Stati Uniti',
    'Portland, Oregon, Estados Unidos',
  ]);
  assert.deepEqual(inAll(QUEBEC_REGION), [
    'Quebec (region), Canada',
    'Quebec (Region), Kanada',
    'Québec (région), Canada',
    'Quebec (regione), Canada',
    'Quebec (región), Canadá',
  ]);
  assert.deepEqual(inAll(UNKNOWN), ['Neustadt', 'Neustadt', 'Neustadt', 'Neustadt', 'Neustadt']);
  assert.deepEqual(inAll(NAMELESS), ['', '', '', '', '']);
  // Countries whose source name differs from CLDR display names never repeat the country name.
  assert.deepEqual(inAll({ id: '6252001', name: 'United States', names: { de: 'USA', fr: 'USA', it: 'USA', es: 'Estados Unidos' }, region: null, country: null, countryCode: 'US' }),
    ['United States', 'Vereinigte Staaten', 'États-Unis', 'Stati Uniti', 'Estados Unidos']);
  assert.deepEqual(inAll({ id: '298795', name: 'Republic of Türkiye', names: { de: 'Türkei', fr: 'Turquie', it: 'Turchia', es: 'Turquía' }, region: null, country: null, countryCode: 'TR' }),
    ['Türkiye', 'Türkei', 'Turquie', 'Turchia', 'Turquía']);
  assert.deepEqual(inAll({ id: '1819729', name: 'Hong Kong', names: { de: 'Hongkong' }, region: null, country: null, countryCode: 'HK' }),
    ['Hong Kong', 'Hongkong', 'Hong Kong', 'Hong Kong', 'Hong Kong']);
});

test('formatRowPlaces shows up to two places joined by " · " and summarizes additional places as "+N" with the full list', () => {
  assert.deepEqual(formatRowPlaces([], 'en'), { visible: '', overflow: 0, full: '' });
  assert.deepEqual(formatRowPlaces([NAMELESS], 'en'), { visible: '', overflow: 0, full: '' });
  assert.deepEqual(formatRowPlaces([ZURICH], 'en'), { visible: 'Zurich, Switzerland', overflow: 0, full: 'Zurich, Switzerland' });
  assert.deepEqual(formatRowPlaces([ZURICH, ZURICH], 'de'), { visible: 'Zürich, Schweiz', overflow: 0, full: 'Zürich, Schweiz' });
  assert.deepEqual(formatRowPlaces([ZURICH, MUNICH], 'de'), {
    visible: 'Zürich, Schweiz · München, Deutschland',
    overflow: 0,
    full: 'Zürich, Schweiz · München, Deutschland',
  });
  assert.deepEqual(formatRowPlaces([ZURICH, MUNICH, GERMANY, SINGAPORE_CITY, DACH], 'en'), {
    visible: 'Zurich, Switzerland · Munich, Germany · +3',
    overflow: 3,
    full: 'Zurich, Switzerland · Munich, Germany · Germany · Singapore · DACH',
  });
  assert.deepEqual(formatRowPlaces([ZURICH, MUNICH, GERMANY, SINGAPORE_CITY, DACH], 'it'), {
    visible: 'Zurigo, Svizzera · Monaco di Baviera, Germania · +3',
    overflow: 3,
    full: 'Zurigo, Svizzera · Monaco di Baviera, Germania · Germania · Singapore · DACH',
  });
});

test('warningText localizes ambiguous_place warnings (<=6, >6, and doubtful) across all five languages', () => {
  const few: Warning = {
    code: 'ambiguous_place',
    message: 'English fallback',
    input: 'Quebec',
    places: [QUEBEC_REGION, QUEBEC_CITY],
    total: 2,
  };
  assert.equal(warningText(few, 'en'), '“Quebec” can mean several places, and all of these are searched: Quebec (region), Canada; Québec, Canada. Add a country or a region to choose one.');
  assert.equal(warningText(few, 'de'), '„Quebec“ kann mehrere Orte meinen, und alle werden durchsucht: Quebec (Region), Kanada; Quebec, Kanada. Füge ein Land oder eine Region hinzu, um einen auszuwählen.');
  assert.equal(warningText(few, 'fr'), '« Quebec » peut désigner plusieurs lieux, et tous sont inclus dans la recherche : Québec (région), Canada; Québec, Canada. Ajoutez un pays ou une région pour en choisir un.');
  assert.equal(warningText(few, 'it'), '“Quebec” può indicare più luoghi, e la ricerca li include tutti: Quebec (regione), Canada; Québec, Canada. Aggiungi un paese o una regione per sceglierne uno.');
  assert.equal(warningText(few, 'es'), '«Quebec» puede referirse a varios lugares, y se busca en todos ellos: Quebec (región), Canadá; Quebec, Canadá. Añade un país o una región para elegir uno.');

  const many: Warning = {
    code: 'ambiguous_place',
    message: 'English fallback',
    input: 'Santa Cruz',
    places: [ZURICH, MUNICH, PORTLAND, PRISTINA, SINGAPORE_CITY, GERMANY],
    total: 10,
  };
  for (const locale of LOCALES) {
    const rendered = warningText(many, locale);
    assert.ok(rendered.includes('10') && rendered.includes('6'), locale);
    assert.ok(rendered.includes(placeText(MUNICH, locale)), locale);
    assert.notEqual(rendered, 'English fallback', locale);
  }

  const doubtful: Warning = {
    code: 'ambiguous_place',
    message: 'English fallback',
    text: 'German-speaking sales manager',
    places: [GERMANY],
    total: 1,
  };
  assert.equal(warningText(doubtful, 'de'), 'Die Suche ist auf Deutschland begrenzt, aber „German-speaking sales manager“ kann etwas anderes meinen. Nenne den Ort, etwa „in Deutschland“, um sicherzugehen.');
  assert.equal(warningText(doubtful, 'fr'), 'La recherche est limitée à Allemagne, mais « German-speaking sales manager » peut vouloir dire autre chose. Précisez le lieu, par exemple « à Allemagne », pour en être sûr.');

  // Without structured place metadata, falls back cleanly to server message.
  assert.equal(warningText({ code: 'ambiguous_place', message: 'Server message.' }, 'de'), 'Server message.');
});
