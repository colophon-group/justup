// Phrase rule owner: figures in words, claims against the computed change, and
// company names, in every interface language. Pure functions; server CI lane.
import test from 'node:test';
import assert from 'node:assert/strict';
import { isWirePhrase, WIRE_LOCALES } from './hiring-wire-phrase.mjs';
import { claimsHold, namesCompany } from './hiring-wire-claims.mjs';

const UP = { direction: 1, metrics: ['increase'] }, DOWN = { direction: -1, metrics: ['decrease'] }, LEVEL = { direction: 0, metrics: ['steady'] };

test('a phrase holds letters and light punctuation, and no number, multiple or fraction in words', () => {
  const rejected = {
    en: ['Twice as many roles', 'Fifty new roles', 'Listings doubled', 'Half the listings', 'A dozen new roles', 'Twenty-one new roles', 'A threefold rise', 'Up by a third', 'Ten percent more', 'First listings appear'],
    de: ['Fünfzig neue Stellen', 'Doppelt so viele Stellen', 'Stellen verdoppelt', 'Halb so viele Stellen', 'Einundzwanzig neue Stellen', 'Zweitausend Stellen', 'Dreimal so viele Stellen', 'Ein Drittel mehr', 'Ein Dutzend Stellen', 'Zehn Prozent mehr'],
    fr: ['Deux fois plus d’offres', 'Cinquante nouveaux postes', 'Les offres doublent', 'Moitié moins d’offres', 'Une dizaine de postes', 'Un tiers de plus', 'Vingt-et-un postes', 'Premières offres publiées'],
    it: ['Cinquanta nuovi posti', 'Annunci raddoppiati', 'Il doppio degli annunci', 'Metà degli annunci', 'Una decina di annunci', 'Un terzo in più', 'Ventuno annunci', 'Duemila annunci'],
    es: ['Cincuenta puestos nuevos', 'El doble de ofertas', 'Se duplican las ofertas', 'La mitad de ofertas', 'Una docena de ofertas', 'Un tercio más', 'Veintiuna ofertas', 'Doscientas ofertas'],
  };
  for (const locale of WIRE_LOCALES) for (const phrase of rejected[locale]) assert.equal(isWirePhrase(phrase, locale), false, phrase);
  // Articles that also mean "one", and words that only resemble a number.
  const accepted = { en: ['A single day brings new listings', 'Often new, always open'], de: ['Ein Schub an einem einzigen Tag', 'Winzige Bewegung'], fr: ['Un jour très actif', 'Une semaine d’annonces'], it: ['Un giorno intenso', 'Una settimana di annunci'], es: ['Un día intenso', 'Una semana de ofertas nuevas'] };
  for (const locale of WIRE_LOCALES) for (const phrase of accepted[locale]) assert.equal(isWirePhrase(phrase, locale), true, phrase);
  for (const phrase of ['', ' New listings', 'New listings.', 'New: listings', 'New listings (many)', 'Up 5', 'Level Ⅷ', 'New\u200blistings', 'Новые listings', '-', 'a'.repeat(81)]) assert.equal(isWirePhrase(phrase, 'en'), false, phrase);
});

test('hires, staff, layoffs, growth, records and time relative to the reader are never claimed', () => {
  const rejected = {
    en: ['Mass layoffs begin', 'Hiring picks up', 'Headcount grows', 'Job cuts ahead', 'More listings this week', 'New listings today', 'A record week', 'New listings on Monday'],
    de: ['Massenentlassungen beginnen', 'Mehr Neueinstellungen', 'Belegschaft wächst', 'Mehr Stellen als letzte Woche', 'Heute neue Stellen', 'Mehr als in der Vorwoche', 'Rekordwoche'],
    fr: ['Les licenciements commencent', 'Les embauches accélèrent', 'Effectifs en hausse', 'Plus d’offres cette semaine', 'Offres publiées aujourd’hui', 'Plus que la semaine précédente'],
    it: ['Iniziano i licenziamenti', 'Più assunzioni', 'Organico in aumento', 'Più annunci questa settimana', 'Nuovi annunci oggi', 'Più della settimana scorsa'],
    es: ['Empiezan los despidos', 'Más contrataciones', 'Crece la plantilla', 'Más ofertas esta semana', 'Ofertas nuevas hoy', 'Más que la semana pasada'],
  };
  for (const locale of WIRE_LOCALES) for (const phrase of rejected[locale]) assert.equal(claimsHold(phrase, locale, UP), false, phrase);
});

test('a direction holds only for the computed one', () => {
  const said = {
    en: ['More roles on the board', 'Fewer new listings', 'New listings hold steady'],
    de: ['Mehr neue Stellen', 'Weniger neue Stellen', 'Neue Stellen bleiben stabil'],
    fr: ['Plus de nouveaux postes', 'Une semaine plus calme', 'Les annonces restent stables'],
    it: ['Più nuovi annunci', 'Una settimana più tranquilla', 'Gli annunci restano stabili'],
    es: ['Más ofertas nuevas', 'Una semana más tranquila', 'Las ofertas se mantienen'],
  };
  for (const locale of WIRE_LOCALES) said[locale].forEach((phrase, i) => [UP, DOWN, LEVEL].forEach((claim, j) =>
    assert.equal(claimsHold(phrase, locale, claim), i === j, `${phrase} ${claim.metrics[0]}`)));
});

test('new listings after a pause are not read as a fall', () => {
  const phrases = { en: 'Fresh listings after a lull', de: 'Neue Anzeigen nach einer Flaute', fr: 'Annonces nouvelles après un creux', it: 'Nuovi annunci dopo una pausa', es: 'Nuevas ofertas tras una pausa' };
  for (const locale of WIRE_LOCALES) assert.equal(claimsHold(phrases[locale], locale, { direction: 1, metrics: ['new_activity'] }), true, phrases[locale]);
  assert.equal(claimsHold('Langsamerer Zufluss neuer Anzeigen', 'de', UP), false);
});

test('the most, every day and a single day need their metric', () => {
  const said = {
    most_listings: { en: 'The most new listings', de: 'Spitzenreiter bei neuen Stellen', fr: 'Le plus de nouvelles annonces', it: 'Il maggior numero di annunci', es: 'El mayor número de ofertas' },
    every_day: { en: 'New listings every day', de: 'Jeden Tag neue Stellen', fr: 'Des annonces chaque jour', it: 'Nuovi annunci ogni giorno', es: 'Ofertas nuevas cada día' },
    one_day: { en: 'Most listings on a single day', de: 'Die meisten Stellen an einem Tag', fr: 'La plupart des annonces en un seul jour', it: 'La maggior parte in un solo giorno', es: 'La mayoría en un solo día' },
  };
  for (const [metric, phrases] of Object.entries(said)) for (const locale of WIRE_LOCALES) for (const direction of [1, 0, -1]) {
    assert.equal(claimsHold(phrases[locale], locale, { direction, metrics: [metric] }), true, phrases[locale]);
    assert.equal(claimsHold(phrases[locale], locale, { direction, metrics: ['increase'] }), false, phrases[locale]);
  }
});

test('company names are found as whole words, whatever their case and punctuation', () => {
  for (const [phrase, name] of [['Coca-Cola picks up', 'Coca-Cola'], ['coca cola picks up', 'Coca-Cola'], ['ACME (AG) wins', 'Acme [AG]'], ['L’Oréal legt zu', 'L\'Oréal'], ['News at C and A', 'C and A.*']]) assert.equal(namesCompany(phrase, name), true, name);
  for (const [phrase, name] of [['Newer listings', 'New'], ['New listings', '***'], ['New listings', 'a|New+'], ['More roles', '.*']]) assert.equal(namesCompany(phrase, name), false, name);
});
