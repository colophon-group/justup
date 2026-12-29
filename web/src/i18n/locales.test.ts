import assert from 'node:assert/strict';
import { codesPausedText } from '../features/account/codeStatus.ts';
import test from 'node:test';
import { INTERFACE_LOCALES, dailyResetTime, formattingLocale, parseInterfaceLocale, resolveInterfaceLocale, resolvePresentationLocale } from './locales.ts';
import { messages, translate, translateNotice, translateCount, type MessageKey } from './messages.ts';
import { salaryText, metadataText } from '../features/search/format.ts';
import { ApiError, errorText } from '../api/client.ts';
// @ts-expect-error The set the real store accepts; server modules have no declaration files.
import { EMPLOYMENT_TYPES } from '../../../server/employment-types.mjs';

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
  assert.equal(salaryText({min: 35000, max: null, currency:'EUR', period:'year'}, 'de'), 'EUR 35.000 / Jahr');
  assert.equal(metadataText('remote', 'fr'), 'À distance');
  assert.equal(metadataText('source-defined value', 'es'), 'source-defined value');
  assert.equal(translateNotice('it', 'A freeform model message.'), 'A freeform model message.');
  assert.equal(translateNotice('de', 'Search saved. Your newer edits have not been applied.'), 'Suche gespeichert. Deine neueren Änderungen wurden nicht angewendet.');
  assert.equal(translateNotice('fr', 'The request timed out. Please try again. Reference: abc.'), 'La requête a expiré. Réessayez. Référence : abc.');
  assert.equal(translateNotice('it', 'The request timed out. Please try again. Try again after 40 minutes.'), `${translateNotice('it', 'The request timed out. Please try again.')} Riprova tra 40 minuti.`);
  assert.equal(translateNotice('de', 'The request timed out. Please try again. Try again after 9 hours. Reference: abc.'), `${translateNotice('de', 'The request timed out. Please try again.')} Versuche es in 9 Stunden erneut. Referenz: abc.`);
});

test('a known wait replaces "Try again later." and reads in minutes from two minutes up, in every language', () => {
  const limited = (retryAfter: number) => errorText(new ApiError(429, 'rate_limit', 'Too many requests. Try again later.', undefined, retryAfter));
  assert.equal(limited(90), 'Too many requests. Try again after 90 seconds.');
  assert.equal(limited(2843), 'Too many requests. Try again after 48 minutes.');
  assert.equal(limited(7200), 'Too many requests. Try again after 2 hours.');
  assert.equal(errorText(new ApiError(429, 'rate_limit', 'Too many requests. Try again later.')), 'Too many requests. Try again later.');
  assert.equal(translateNotice('de', limited(2843)), 'Zu viele Anfragen. Versuche es nach 48 Minuten erneut.');
  assert.equal(translateNotice('fr', limited(2843)), 'Trop de demandes. Réessayez dans 48 minutes.');
  assert.equal(translateNotice('it', limited(2843)), 'Troppe richieste. Riprova tra 48 minuti.');
  assert.equal(translateNotice('es', limited(2843)), 'Demasiadas solicitudes. Inténtalo de nuevo dentro de 48 minutos.');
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
  for (const key of ['Today’s free searches are used up. They are back at {time}. Your saved searches and their results still work.',
    'Today’s limit for new searches without an account has been reached. New searches are back at {time}. Your saved searches and their results still work.',
    'You have reached today’s limit for new searches. New searches are back at {time}. Your saved searches and their results still work.',
    'Search is paused: Justup has reached today’s limit for reading new searches. New searches are back at {time}. Your saved searches and their results still work.'] as const) for (const locale of INTERFACE_LOCALES) {
    const text = translateNotice(locale, key.replace('{time}', '00:00 UTC'));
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

// The words for 0, 1, 2 and 11: French counts 0 as singular, the other languages as plural.
const figureWords = [
  { keys: { one: 'new listing observed', other: 'new listings observed' },
    en: ['new listing observed', 'new listings observed'], de: ['neu erfasste Stelle', 'neu erfasste Stellen'], fr: ['nouvelle offre détectée', 'nouvelles offres détectées'],
    it: ['nuovo annuncio rilevato', 'nuovi annunci rilevati'], es: ['nueva oferta detectada', 'nuevas ofertas detectadas'] },
  { keys: { one: 'listing reports pay', other: 'listings report pay' },
    en: ['listing reports pay', 'listings report pay'], de: ['Stelle mit Gehaltsangabe', 'Stellen mit Gehaltsangabe'], fr: ['offre avec salaire indiqué', 'offres avec salaire indiqué'],
    it: ['annuncio con stipendio', 'annunci con stipendio'], es: ['oferta con salario', 'ofertas con salario'] },
  { keys: { one: 'country in job listings', other: 'countries in job listings' },
    en: ['country in job listings', 'countries in job listings'], de: ['Land in Stellenanzeigen', 'Ländern in Stellenanzeigen'], fr: ['pays dans les offres', 'pays dans les offres'],
    it: ['paese negli annunci', 'paesi negli annunci'], es: ['país en las ofertas', 'países en las ofertas'] },
  { keys: { one: 'salary disclosure', other: 'salary disclosures' },
    en: ['salary disclosure', 'salary disclosures'], de: ['Gehaltsangabe', 'Gehaltsangaben'], fr: ['salaire publié', 'salaires publiés'],
    it: ['stipendio pubblicato', 'stipendi pubblicati'], es: ['salario publicado', 'salarios publicados'] },
] as const;
test('the words beside a report figure follow the figure in every language', () => {
  for (const { keys, ...words } of figureWords) for (const locale of INTERFACE_LOCALES) {
    const [one, other] = words[locale];
    assert.deepEqual([0, 1, 2, 11].map(count => translateCount(locale, count, keys)), [locale === 'fr' ? one : other, one, other, other], `${locale}: ${keys.other}`);
  }
});

test('"new" beside the seven-day figure follows it, and is plural without one', () => {
  const words = { en: ['new / 7 days', 'new / 7 days'], de: ['neu / 7 Tage', 'neu / 7 Tage'], fr: ['nouvelle / 7 jours', 'nouvelles / 7 jours'],
    it: ['nuovo / 7 giorni', 'nuovi / 7 giorni'], es: ['nueva / 7 días', 'nuevas / 7 días'] } as const;
  for (const locale of INTERFACE_LOCALES) {
    const [one, other] = words[locale];
    assert.deepEqual([0, 1, 2, 11].map(count => translateCount(locale, count, 'new / 7 days')), [locale === 'fr' ? one : other, one, other, other], locale);
    assert.equal(translate(locale, 'new / 7 days'), other, locale);
  }
});

test('a wait in seconds follows its number in every language', () => {
  const waits = {
    en: ['Try again after 0 seconds.', 'Try again after 1 second.', 'Try again after 2 seconds.', 'Try again after 45 seconds.'],
    de: ['Versuche es in 0 Sekunden erneut.', 'Versuche es in 1 Sekunde erneut.', 'Versuche es in 2 Sekunden erneut.', 'Versuche es in 45 Sekunden erneut.'],
    fr: ['Réessayez dans 0 seconde.', 'Réessayez dans 1 seconde.', 'Réessayez dans 2 secondes.', 'Réessayez dans 45 secondes.'],
    it: ['Riprova tra 0 secondi.', 'Riprova tra 1 secondo.', 'Riprova tra 2 secondi.', 'Riprova tra 45 secondi.'],
    es: ['Inténtalo de nuevo dentro de 0 segundos.', 'Inténtalo de nuevo dentro de 1 segundo.', 'Inténtalo de nuevo dentro de 2 segundos.', 'Inténtalo de nuevo dentro de 45 segundos.'],
  } as const;
  for (const locale of INTERFACE_LOCALES) [0, 1, 2, 45].forEach((seconds, index) => {
    const text = `Too many requests. Try again later. Try again after ${seconds} ${seconds === 1 ? 'second' : 'seconds'}.`;
    assert.equal(translateNotice(locale, text), `${translate(locale, 'Too many requests. Try again later.')} ${waits[locale][index]}`);
  });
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
    'Sign-in is unavailable right now. Try again later.',
    'Search is unavailable right now. Try again later.',
    'Check the email address.',
    'We can’t send more codes right now.',
    'Too many tries. Try again in {minutes} min.',
    'This is unavailable right now. Try again later.',
    'This company match changed. Reload it and try again.',
    'Choose a supported interface language.',
    'This task could not finish.',
    'Search is paused: Justup has reached its limit for reading new searches. Your saved searches and their results still work.',
  ] as const;
  assert.equal(translateNotice('de', 'Too many tries. Try again in 59 min.'), 'Zu viele Versuche. Versuche es in 59 Min. erneut.');
  assert.equal(translateNotice('de', 'We couldn’t confirm that you’re a person. Try again. If it still doesn’t work, write to help@example.test.'),
    'Wir konnten nicht feststellen, dass du ein Mensch bist. Versuche es erneut. Wenn es weiterhin nicht klappt, schreibe an help@example.test.');
  const at = '2026-12-23T00:00:00.000Z';
  for (const locale of INTERFACE_LOCALES) {
    const shown = translateNotice(locale, codesPausedText(at));
    assert.ok(shown.includes(new Intl.DateTimeFormat(locale, { dateStyle: 'long', timeStyle: 'short' }).format(new Date(at))), shown); assert.ok(!shown.includes(at));
  }
  for (const key of notices) {
    assert.equal(translateNotice('en', key), key);
    for (const locale of INTERFACE_LOCALES.filter(value => value !== 'en')) {
      assert.equal(translateNotice(locale, key), translate(locale, key));
      assert.notEqual(translateNotice(locale, key), key);
    }
  }
  assert.equal(translateNotice('de', 'A source or model statement about hiring.'), 'A source or model statement about hiring.');
});
