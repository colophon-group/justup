// Phrase rule owner: figures in words, claims against the computed facts,
// in every interface language. Pure functions; server CI lane.
import test from 'node:test';
import assert from 'node:assert/strict';
import { isWirePhrase, WIRE_LOCALES } from '../shared/hiring-wire-phrase.mjs';
import { claimsHold } from './hiring-wire-claims.mjs';

const claim = (metric, direction, metrics = [metric]) => ({ metric, metrics, direction });
const UP = claim('increase', 1), DOWN = claim('decrease', -1), LEVEL = claim('steady', 0);

test('a phrase holds letters and light punctuation, and no number, multiple or fraction in words', () => {
  const rejected = {
    en: ['Twice as many roles', 'Fifty new roles', 'Listings doubled', 'Half the listings', 'A dozen new roles', 'Twenty-one new roles', 'A threefold rise', 'Up by a third', 'Ten percent more', 'First listings appear'],
    de: ['Fünfzig neue Stellen', 'Doppelt so viele Stellen', 'Stellen verdoppelt', 'Halb so viele Stellen', 'Einundzwanzig neue Stellen', 'Zweitausend Stellen', 'Dreimal so viele Stellen', 'Ein Drittel mehr', 'Ein Dutzend Stellen', 'Zehn Prozent mehr'],
    fr: ['Deux fois plus d’offres', 'Cinquante nouveaux postes', 'Les offres doublent', 'Moitié moins d’offres', 'Une dizaine de postes', 'Un tiers de plus', 'Vingt-et-un postes', 'Premières offres publiées', 'Septante offres', 'Nonante-cinq offres'],
    it: ['Cinquanta nuovi posti', 'Annunci raddoppiati', 'Il doppio degli annunci', 'Metà degli annunci', 'Una decina di annunci', 'Un terzo in più', 'Ventuno annunci', 'Duemila annunci', 'Centocinquanta annunci', 'Duecentocinquanta annunci', 'Millecinquecento annunci', 'Tremilaseicento annunci'],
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

test('a comparison with what was ever or usually so is never claimed', () => {
  const rejected = {
    en: ['More new listings than ever', 'Fewer new listings than usual', 'More listings than on average', 'A steady flow, as is typical', 'More listings, as always', 'New listings rise to an all-time high', 'A historic rise in listings'],
    de: ['Mehr neue Anzeigen denn je', 'Weniger neue Anzeigen als üblich', 'Überdurchschnittlich mehr Anzeigen', 'Mehr Anzeigen als sonst', 'Ungewöhnlich weniger Anzeigen', 'So viele neue Anzeigen wie je', 'Mehr Anzeigen, wie immer', 'Anzeigen steigen auf ein Allzeithoch', 'Historisch mehr Anzeigen'],
    fr: ['Plus d’offres que jamais', 'Moins d’offres que d’habitude', 'Plus d’offres que la moyenne', 'Plus d’offres qu’à l’accoutumée', 'Plus d’offres, comme toujours', 'Hausse historique des offres'],
    it: ['Più annunci che mai', 'Meno annunci del solito', 'Più annunci della media', 'Meno annunci che d’abitudine', 'Più annunci, come sempre', 'Aumento storico degli annunci'],
    es: ['Más ofertas que nunca', 'Menos ofertas de lo habitual', 'Más ofertas que el promedio', 'Más ofertas que de costumbre', 'Más ofertas, como siempre', 'Aumento histórico de ofertas'],
  };
  assert.equal(claimsHold('Mehr neue Anzeigen je Tag', 'de', UP), true);
  for (const locale of WIRE_LOCALES) for (const phrase of rejected[locale]) for (const facts of [UP, DOWN, LEVEL]) assert.equal(claimsHold(phrase, locale, facts), false, phrase);
});

test('a direction holds only for the computed one', () => {
  const said = {
    en: ['More roles on the board', 'Fewer new listings', 'New listings hold steady'],
    de: ['Mehr neue Stellen', 'Weniger neue Stellen', 'Neue Stellen bleiben stabil'],
    fr: ['Plus de nouveaux postes', 'Une semaine plus calme', 'Les annonces restent stables'],
    it: ['Più nuovi annunci', 'Una settimana più tranquilla', 'Gli annunci restano stabili'],
    es: ['Más ofertas nuevas', 'Una semana más tranquila', 'Las ofertas se mantienen'],
  };
  for (const locale of WIRE_LOCALES) said[locale].forEach((phrase, i) => [UP, DOWN, LEVEL].forEach((facts, j) =>
    assert.equal(claimsHold(phrase, locale, facts), i === j, `${phrase} ${facts.metric}`)));
});

test('a phrase makes the claim of its own metric and none of the opposite direction', () => {
  const falls = {
    en: ['Listings dry up', 'New listings tumble', 'More listings dry up'], de: ['Stellenangebot schrumpft', 'Neue Stellen brechen ein', 'Mehr Stellen schwinden'], fr: ['Les annonces s’effondrent', 'Le flux se tarit'],
    it: ['Gli annunci crollano', 'Annunci in picchiata'], es: ['Las ofertas se desploman', 'Las ofertas se hunden'],
  };
  const vague = { en: 'New listings on the board', de: 'Neue Stellen am Brett', fr: 'De nouvelles annonces', it: 'Nuovi annunci in bacheca', es: 'Nuevas ofertas en el tablón' };
  for (const locale of WIRE_LOCALES) {
    for (const phrase of falls[locale]) for (const facts of [UP, LEVEL, claim('new_activity', 1)]) assert.equal(claimsHold(phrase, locale, facts), false, phrase);
    for (const [metric, direction] of [['increase', 1], ['decrease', -1], ['steady', 0], ['new_activity', 1], ['most_listings', 1], ['one_day', 1], ['every_day', 1]]) assert.equal(claimsHold(vague[locale], locale, claim(metric, direction)), false, `${vague[locale]} ${metric}`);
  }
});

test('new listings after a pause are not read as a fall', () => {
  const phrases = { en: 'Fresh listings after a lull', de: 'Neue Anzeigen nach einer Flaute', fr: 'Annonces nouvelles après un creux', it: 'Nuovi annunci dopo una pausa', es: 'Nuevas ofertas tras una pausa' };
  for (const locale of WIRE_LOCALES) assert.equal(claimsHold(phrases[locale], locale, claim('new_activity', 1)), true, phrases[locale]);
  assert.equal(claimsHold('Langsamerer Zufluss neuer Anzeigen', 'de', UP), false);
});

test('the most is read without its article too', () => {
  for (const [locale, phrase] of [['es', 'Mayor número de anuncios nuevos'], ['it', 'Maggior numero di annunci nuovi']]) {
    assert.equal(claimsHold(phrase, locale, claim('most_listings', 1)), true, phrase);
    assert.equal(claimsHold(phrase, locale, UP), false, phrase);
  }
});

test('a return is never claimed, because the company may never have listed before', () => {
  const phrases = { en: ['New listings after a pause, again', 'Listings are back after a quiet week'], de: ['Wieder neue Stellen nach ruhiger Woche'], fr: ['De nouveau des annonces après une pause'], it: ['Annunci di nuovo dopo una pausa'], es: ['Ofertas de nuevo tras una pausa'] };
  for (const locale of WIRE_LOCALES) for (const phrase of phrases[locale]) assert.equal(claimsHold(phrase, locale, claim('new_activity', 1)), false, phrase);
});

test('the most, every day and a single day need their metric', () => {
  const said = {
    most_listings: { en: 'The most new listings', de: 'Spitzenreiter bei neuen Stellen', fr: 'Le plus de nouvelles annonces', it: 'Il maggior numero di annunci', es: 'El mayor número de ofertas' },
    every_day: { en: 'New listings every day', de: 'Jeden Tag neue Stellen', fr: 'Des annonces chaque jour', it: 'Nuovi annunci ogni giorno', es: 'Ofertas nuevas cada día' },
    one_day: { en: 'Most listings on a single day', de: 'Die meisten Stellen an einem Tag', fr: 'La plupart des annonces en un seul jour', it: 'La maggior parte in un solo giorno', es: 'La mayoría en un solo día' },
  };
  for (const [metric, phrases] of Object.entries(said)) for (const locale of WIRE_LOCALES) for (const direction of [1, 0, -1]) {
    assert.equal(claimsHold(phrases[locale], locale, claim(metric, direction)), true, phrases[locale]);
    assert.equal(claimsHold(phrases[locale], locale, claim(metric, direction, ['increase'])), false, phrases[locale]);
  }
});
