import assert from 'node:assert/strict';
import test from 'node:test';
import { INTERFACE_LOCALES, dailyResetTime, formattingLocale, parseInterfaceLocale, resolveInterfaceLocale, resolvePresentationLocale } from './locales.ts';
import { messages, translate, translateNotice, translateCount, type MessageKey } from './messages.ts';
import { salaryText, metadataText } from '../features/search/format.ts';
// @ts-expect-error The set the real store accepts; server modules have no declaration files.
import { EMPLOYMENT_TYPES } from '../../../server/store.mjs';

test('locale resolution is ordered, regional-aware and safe without browser globals', () => {
  assert.equal(resolveInterfaceLocale({}), 'en');
  assert.equal(resolveInterfaceLocale({ browserLanguages: ['nl-NL', 'de-CH', 'fr'] }), 'de');
  assert.equal(resolveInterfaceLocale({ browserLanguages: ['es-419', 'de'] }), 'es');
  assert.equal(resolveInterfaceLocale({ browserLanguages: ['fr-CA', 'de'] }), 'fr');
  assert.equal(resolveInterfaceLocale({ browserLanguages: ['it-IT'] }), 'it');
  assert.equal(resolveInterfaceLocale({ browserLanguages: ['de-CH-u-nu-latn'] }), 'de');
  assert.equal(resolveInterfaceLocale({ browserLanguages: ['ES-mx'] }), 'es');
  assert.equal(resolveInterfaceLocale({ browserLanguages: ['de_bad', 'not a language', 'xx'] }), 'en');
  assert.equal(resolveInterfaceLocale({ override: 'fr', browserLanguages: ['de-CH'] }), 'fr');
  assert.equal(resolveInterfaceLocale({ override: null, browserLanguages: ['de'] }), 'de');
  assert.equal(parseInterfaceLocale('esp'), null);
  assert.equal(parseInterfaceLocale('es'), 'es');
  assert.equal(parseInterfaceLocale(undefined), null);
  assert.equal(parseInterfaceLocale('de-CH'), null);
});
test('English dates are formatted as British English; other languages keep their own locale', () => {
  assert.equal(formattingLocale('en'), 'en-GB');
  for (const locale of ['de', 'fr', 'it', 'es'] as const) assert.equal(formattingLocale(locale), locale);
  const day = new Date('2026-10-31T23:30:00Z');
  assert.equal(new Intl.DateTimeFormat(formattingLocale('en'), { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }).format(day), '31 Oct 2026');
});
test('every catalogue supplies all five languages and preserves interpolation fields', () => {
  const fields = (value: string) => [...value.matchAll(/\{([A-Za-z][A-Za-z0-9]*)\}/gu)].map(match => match[1]).sort();
  for (const key of Object.keys(messages) as MessageKey[]) {
    for (const locale of INTERFACE_LOCALES) {
      const text = translate(locale, key);
      assert.ok(text.trim(), `${locale}: ${key}`);
      assert.deepEqual(fields(text), fields(key), `${locale}: ${key}`);
    }
  }
  assert.equal(translate('es', 'Delete {title}', { title: 'My raw model title' }), 'Eliminar My raw model title');
});
test('structured values format locally while unknown source and model text remain intact', () => {
  assert.equal(salaryText({min: 35000, max: null, currency:'EUR', period:'year'}, 'de'), 'Ab EUR 35.000 / Jahr');
  assert.equal(metadataText('remote', 'fr'), 'À distance');
  assert.equal(metadataText('source-defined value', 'es'), 'source-defined value');
  assert.equal(translateNotice('it', 'A freeform model message.'), 'A freeform model message.');
  assert.equal(translateNotice('de', 'Search saved. Your newer edits have not been applied.'), 'Suche gespeichert. Deine neueren Änderungen wurden nicht angewendet.');
  assert.equal(translateNotice('fr', 'The request timed out. Please try again. Reference: abc.'), 'La requête a expiré. Réessayez. Référence : abc.');
  assert.equal(translateNotice('de', 'The request timed out. Please try again. Try again after 9 hours. Reference: abc.'), `${translateNotice('de', 'The request timed out. Please try again.')} Versuche es nach 9 Stunden erneut. Referenz: abc.`);
});

test('every employment type the server stores has a label in every language', () => {
  for (const type of EMPLOYMENT_TYPES as ReadonlySet<string>) for (const locale of INTERFACE_LOCALES)
    assert.notEqual(metadataText(type, locale), type, `${type} in ${locale}`);
  assert.equal(metadataText('full_or_part', 'en'), 'Full or part time');
});

test('daily limits name the next 00:00 UTC as the reader\'s local time, in every language', () => {
  const winter = Date.parse('2026-12-22T10:00:00Z');
  assert.equal(dailyResetTime('de', winter, 'Europe/Zurich'), '01:00');
  assert.equal(dailyResetTime('de', Date.parse('2026-07-01T10:00:00Z'), 'Europe/Zurich'), '02:00');
  assert.equal(dailyResetTime('en', winter, 'America/New_York'), '19:00');
  // The clock goes back on 25 October at 01:00 UTC: the next reset, not today's offset, decides.
  assert.equal(dailyResetTime('en', Date.parse('2026-10-25T12:00:00Z'), 'Europe/Zurich'), '01:00');
  assert.equal(dailyResetTime('en', Date.parse('2026-12-22T00:00:00Z'), 'UTC'), '00:00');
  const server = 'Today’s free searches are used up. They are back at 00:00 UTC. Your saved searches and their results still work.';
  const key = 'Today’s free searches are used up. They are back at {time}. Your saved searches and their results still work.' as const;
  for (const locale of INTERFACE_LOCALES) {
    const text = translateNotice(locale, server);
    assert.equal(text, translate(locale, key, { time: dailyResetTime(locale) }));
    assert.doesNotMatch(text, /UTC|\{time\}/u);
  }
  assert.ok(translateNotice('de', `${server} Reference: abc.`).endsWith('Referenz: abc.'));
  // Italian and Spanish articles change at one o'clock, so no message puts one before the time.
  for (const [timed, [, , italian, spanish]] of Object.entries(messages).filter(([name]) => name.includes('{time}'))) {
    assert.doesNotMatch(italian, /(?:alle|dalle|dopo le) \{time\}/u, timed); assert.doesNotMatch(spanish, /las? \{time\}/u, timed);
  }
});

test('guest cookie contains only an explicit supported presentation choice', async () => {
  const { readGuestLocale, serializeGuestLocale } = await import('./guestPreference.ts');
  assert.equal(readGuestLocale('other=123; justup_interface_locale=de'), 'de');
  assert.equal(readGuestLocale('justup_interface_locale=de-CH'), null);
  assert.equal(readGuestLocale('justup_interface_locale=%65%73'), null);
  assert.equal(readGuestLocale('justup_interface_locale=de; justup_interface_locale=es'), null);
  assert.equal(serializeGuestLocale('es', {secure:true}), 'justup_interface_locale=es; Path=/; SameSite=Lax; Max-Age=31536000; Secure');
  assert.equal(serializeGuestLocale(null, {secure:false}), 'justup_interface_locale=; Path=/; SameSite=Lax; Max-Age=0');
});
test('preference response rejects malformed, unknown or inconsistent metadata', async () => {
  const { decodeInterfacePreferences } = await import('./preferences.ts');
  const value = {accountId:'a',revision:0,interfaceLocale:null,supportedInterfaceLocales:[...INTERFACE_LOCALES],defaultInterfaceLocale:'en',resolvedInterfaceLocale:'de'};
  assert.deepEqual(decodeInterfacePreferences(value),value);
  for (const patch of [{revision:-1},{interfaceLocale:'esp'},{supportedInterfaceLocales:['en','xx']},{resolvedInterfaceLocale:'xx'},{defaultInterfaceLocale:'fr'},{accountId:''}]) {
    assert.throws(() => decodeInterfacePreferences({...value,...patch}));
  }
});

test('counted notices use locale plural rules and number separators', () => {
  const forms = {one:'{count} recent match hidden',other:'{count} recent matches hidden'} as const;
  assert.equal(translateCount('fr',1,forms), '1 offre récente masquée');
  assert.equal(translateCount('de',2000,forms), '2.000 neue Treffer verborgen');
});

test('presentation documents and account approval remain separate for all locales', async () => {
  const {policyDocument, reviewedPolicyLinks} = await import('./policies.ts');
  for (const locale of INTERFACE_LOCALES) {
    const suffix = locale==='en'?'':'.'+locale;
    assert.equal(policyDocument(locale,'privacy'), `/privacy${suffix}.html`);
    assert.equal(policyDocument(locale,'usage'), `/usage${suffix}.html`);
  }
  const base = {locale:'de',reviewedLocale:'de',fallback:false,reviewed:true,version:'synthetic-v1',privacyUrl:'/privacy.de.html',usageUrl:'/usage.de.html'} as const;
  assert.deepEqual(reviewedPolicyLinks(base,'de','https://example.test'), {privacy:'/privacy.de.html',usage:'/usage.de.html',fallbackLocale:null});
  const fallback={...base,reviewedLocale:'en',fallback:true,privacyUrl:'/privacy.html',usageUrl:'/usage.html'} as const;
  assert.equal(reviewedPolicyLinks(fallback,'de','https://example.test')?.fallbackLocale,'en');
  for (const policy of [{...base,locale:'en' as const},{...base,reviewed:false},{...base,privacyUrl:'/privacy.html'},{...base,usageUrl:'https://other.test/usage.de.html'},{...base,privacyUrl:'/privacy.de.html?x=1'},{...base,privacyUrl:'/other/../privacy.de.html'},{...fallback,fallback:false},{...base,version:''}]) {
    assert.equal(reviewedPolicyLinks(policy,'de','https://example.test'),null);
  }
});

test('hydration seeds release to account or visitor preference while explicit routes stay fixed', () => {
  const options={hydrationLocale:'en',guestOverride:'es',browserLanguages:['fr-CH']} as const;
  assert.equal(resolvePresentationLocale({...options,hydrating:true}), 'en');
  assert.equal(resolvePresentationLocale({...options,hydrating:false}), 'es');
  assert.equal(resolvePresentationLocale({...options,accountOverride:{locale:'de'}}), 'de');
  assert.equal(resolvePresentationLocale({...options,accountOverride:{locale:null}}), 'fr');
  assert.equal(resolvePresentationLocale({...options,explicitLocale:'it',accountOverride:{locale:'de'}}), 'it');
});


test('processing admission, free-period and edge notices are translated as owned UI text', () => {
  const notices = [
    'This is unavailable right now. Try again later.',
    'This company match changed. Reload it and try again.',
    'Verify your account to activate the free period.',
    'The free period is unavailable.',
    'Choose a supported interface language.',
    'This task could not finish.',
    'Search is paused: Justup has reached its limit for reading new searches. Your saved searches and their results still work.',
    "You have reached today's limit for new searches. Your saved searches and their results still work.",
  ] as const;
  for (const key of notices) {
    assert.equal(translateNotice('en', key), key);
    for (const locale of INTERFACE_LOCALES.filter(value => value !== 'en')) {
      assert.equal(translateNotice(locale, key), translate(locale, key));
      assert.notEqual(translateNotice(locale, key), key);
    }
  }
  assert.equal(translateNotice('de', 'A source or model statement about hiring.'), 'A source or model statement about hiring.');
});
