import assert from 'node:assert/strict';
import test from 'node:test';
import { languageCatalogue } from './language-catalogue.ts';
import {
  LANGUAGE_PRIORITY, browserLanguageNames, languageRows, normalizeLanguageSearch, orderLanguageRows, otherLanguageNames, selectLanguage,
  type LanguageNames, type LanguageRecord,
} from './postingLanguageList.ts';

// Fixed names keep ordering independent of the test runtime's ICU data.
const fixed: LanguageNames = {
  local: code => ({ de: 'German', fr: 'French', en: 'English', es: 'Spanish', 'de-CH': 'Swiss High German', gsw: 'Swiss German', it: 'Italian', zu: 'Zulu', af: 'Afrikaans' } as Record<string, string>)[code],
  native: code => ({ de: 'Deutsch', fr: 'français', es: 'español', 'de-CH': 'Schweizer Hochdeutsch', gsw: 'Schwiizertüütsch', it: 'italiano' } as Record<string, string>)[code],
};
const catalogue: LanguageRecord[] = [['af', 'Afrikaans', '', ['afr']], ['de', 'German', 'Deutsch', ['ger', 'deu']], ['en', 'English', '', ['eng']], ['es', 'Spanish', 'español', ['spa']], ['fr', 'French', 'français', ['fre', 'fra']], ['gsw', 'Swiss German', 'Schwiizertüütsch'], ['it', 'Italian', 'italiano', ['ita']], ['zu', 'Zulu', '', ['zul']]];
const seen = [{ id: 'fr', name: 'French' }, { id: 'de-CH', name: 'Swiss High German' }, { id: 'zu', name: 'Zulu' }];
const codes = (rows: { code: string }[]) => rows.map(row => row.code);

test('server languages come first, then the browser language and the priority list, then the alphabet', () => {
  const rows = languageRows(seen, [], catalogue, fixed);
  assert.deepEqual(codes(orderLanguageRows(rows, { query: '', first: 'en', locale: 'en' })), ['fr', 'de-CH', 'zu', 'en', 'de', 'es', 'it', 'af', 'gsw']);
  assert.deepEqual(codes(orderLanguageRows(rows, { query: '', first: 'es', locale: 'en' })), ['fr', 'de-CH', 'zu', 'es', 'en', 'de', 'it', 'af', 'gsw']);
  // Before the catalogue loads only the server list and saved codes exist.
  assert.deepEqual(codes(orderLanguageRows(languageRows(seen, ['it'], null, fixed), { query: '', first: 'en', locale: 'en' })), ['fr', 'it', 'de-CH', 'zu']);
  assert.deepEqual(LANGUAGE_PRIORITY.slice(0, 5), ['en', 'de', 'fr', 'es', 'pt']);
});

test('rows keep one entry per code, the server name for seen languages and a name for saved unknown codes', () => {
  const rows = languageRows(seen, ['fr', 'tok', 'it'], catalogue, fixed);
  assert.equal(rows.filter(row => row.code === 'fr').length, 1);
  assert.deepEqual(rows.find(row => row.code === 'de-CH'), { code: 'de-CH', local: 'Swiss High German', english: 'Swiss High German', native: 'Schweizer Hochdeutsch', aliases: [], seen: true, keys: ['swiss high german', 'swiss high german', 'schweizer hochdeutsch', 'de-ch'] });
  assert.deepEqual(rows.find(row => row.code === 'tok'), { code: 'tok', local: 'tok', english: '', native: '', aliases: [], seen: true, keys: ['tok', 'tok'] });
  // A seen language takes its search aliases from the catalogue once it has loaded.
  assert.deepEqual(rows.find(row => row.code === 'fr')?.aliases, ['fre', 'fra']);
  assert.equal(rows.find(row => row.code === 'it')?.english, 'Italian');
  assert.equal(rows.find(row => row.code === 'gsw')?.seen, false);
  assert.deepEqual(otherLanguageNames(rows.find(row => row.code === 'de-CH')!), { native: 'Schweizer Hochdeutsch', english: '' });
  assert.deepEqual(otherLanguageNames({ local: 'Deutsch', english: 'German', native: 'Deutsch' }), { native: '', english: 'German' });
});

test('search matches the local, English and native names, the code and the aliases, ignoring case and accents, exact matches first', () => {
  const rows = languageRows(seen, [], catalogue, fixed);
  const find = (query: string) => codes(orderLanguageRows(rows, { query, first: 'en', locale: 'en' }));
  assert.deepEqual(find('schwiizertuutsch'), ['gsw']);
  assert.deepEqual(find('FRANCAIS'), ['fr']);
  assert.deepEqual(find('gsw'), ['gsw']);
  assert.deepEqual(find('  swiss '), ['de-CH', 'gsw']);
  assert.deepEqual(find('swiss german'), ['gsw']);
  assert.deepEqual(find('German'), ['de', 'de-CH', 'gsw']);
  assert.deepEqual(find('de'), ['de', 'de-CH']);
  assert.deepEqual(find('klingon'), []);
  // ISO 639-2 aliases are searched and matched exactly, but the row keeps its canonical code.
  assert.deepEqual(find('deu'), ['de', 'de-CH']);
  assert.deepEqual(find('GER'), ['de', 'de-CH', 'gsw']);
  assert.deepEqual(find('fre'), ['fr']);
  assert.equal(normalizeLanguageSearch(' Français '), 'francais');
});

test('selection keeps the reader order, removes through a chip and clears for any language', () => {
  let draft = selectLanguage([], 'fr', true);
  draft = selectLanguage(draft, 'gsw', true);
  draft = selectLanguage(draft, 'fr', true);
  assert.deepEqual(draft, ['gsw', 'fr']);
  assert.deepEqual(selectLanguage(draft, 'gsw', false), ['fr']);
  assert.deepEqual(selectLanguage(draft, 'it', false), ['gsw', 'fr']);
});

test('the shipped catalogue holds unique canonical codes with names and search-only aliases, and browser names fall back cleanly', () => {
  assert.equal(languageCatalogue.length, 7861);
  assert.equal(new Set(languageCatalogue.map(([code]) => code)).size, languageCatalogue.length);
  for (const [code, name, native = '', aliases = []] of languageCatalogue) {
    assert.equal(Intl.getCanonicalLocales(code)[0], code, code);
    // Canonical, with no extension or private-use part, and outside qaa-qtz.
    assert.ok(code.split('-').every(part => part.length > 1) && !/^q[a-t][a-z](-|$)/u.test(code), code);
    assert.ok(name.trim() && native === native.trim() && aliases.every(alias => alias.trim() && alias !== code), code);
  }
  const entry = (code: string) => languageCatalogue.find(record => record[0] === code);
  assert.deepEqual(entry('zh')?.[3], ['cmn', 'Mandarin Chinese', 'chi', 'zho']);
  assert.deepEqual(entry('nl')?.[3], ['dut', 'nld']);
  assert.equal(entry('cmn'), undefined);
  // Language collections (ISO 639-5 families) are not rows.
  assert.equal(entry('ine'), undefined); assert.equal(entry('sgn'), undefined);
  const names = browserLanguageNames('de');
  assert.equal(names.local('fr'), 'Französisch');
  assert.equal(names.native('de'), 'Deutsch');
  assert.equal(names.native('qaa'), undefined);
});

test('renamed subtags stay findable: as aliases of the language they became, or as rows under their canonical tag', () => {
  const rows = languageRows([], [], languageCatalogue, browserLanguageNames('en'));
  const find = (query: string) => codes(orderLanguageRows(rows, { query, first: 'en', locale: 'en' })).slice(0, 1);
  assert.deepEqual(find('Tagalog'), ['fil']);
  assert.deepEqual(find('tgl'), ['fil']);
  assert.deepEqual(find('Montenegrin'), ['sr-ME']);
  assert.deepEqual(find('cnr'), ['sr-ME']);
  assert.deepEqual(find('Dari'), ['fa-AF']);
  assert.deepEqual(find('bih'), ['bho']);
});
