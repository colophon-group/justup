import { test, expect } from '@playwright/test';
import { mockApi, search, completed, company, job, session, proposal } from './api-fixture.mjs';
import { describePlaceValue, publicPlace } from '../../server/places.mjs';

const ZURICH = publicPlace({ id: '2657896', workplace: 'hybrid' });
const MUNICH = publicPlace({ id: '2867714', workplace: 'onsite' });
const GERMANY = publicPlace({ id: '2921044', workplace: 'remote' });
const SINGAPORE = publicPlace({ id: '1880252', workplace: 'onsite' });
const KOSOVO = publicPlace({ id: '831053', workplace: 'onsite' });
const PRISTINA = publicPlace({ id: '786714', workplace: 'onsite' });
const DACH = publicPlace({ id: '5', workplace: 'remote' });
const PORTLAND = publicPlace({ id: '5746545', workplace: 'hybrid' });
const UNKNOWN = publicPlace({ id: '999', name: 'Neustadt', workplace: 'onsite' });

const EXPECTED = {
  en: {
    zurich: 'Zurich, Switzerland',
    munich: 'Munich, Germany',
    germany: 'Germany',
    singapore: 'Singapore',
    kosovo: 'Kosovo',
    pristina: 'Pristina, Kosovo',
    dach: 'DACH',
    portland: 'Portland, Oregon, United States',
    unknown: 'Neustadt',
    workplaceHybrid: 'Hybrid',
    quebecWarning: '“Quebec” can mean several places, and all of these are searched: Quebec (region), Canada; Québec, Canada. Add a country or a region to choose one.',
    manyWarningPart: '“Santa Cruz” can mean 10 places, and the 6 largest are searched:',
  },
  de: {
    zurich: 'Zürich, Schweiz',
    munich: 'München, Deutschland',
    germany: 'Deutschland',
    singapore: 'Singapur',
    kosovo: 'Kosovo',
    pristina: 'Pristina, Kosovo',
    dach: 'DACH',
    portland: 'Portland, Oregon, Vereinigte Staaten',
    unknown: 'Neustadt',
    workplaceHybrid: 'Hybrid',
    quebecWarning: '„Quebec“ kann mehrere Orte meinen, und alle werden durchsucht: Quebec (Region), Kanada; Quebec, Kanada. Füge ein Land oder eine Region hinzu, um einen auszuwählen.',
    manyWarningPart: '„Santa Cruz“ kann 10 Orte meinen, und die 6 größten werden durchsucht:',
  },
  fr: {
    zurich: 'Zurich, Suisse',
    munich: 'Munich, Allemagne',
    germany: 'Allemagne',
    singapore: 'Singapour',
    kosovo: 'Kosovo',
    pristina: 'Pristina, Kosovo',
    dach: 'DACH',
    portland: 'Portland, Oregon, États-Unis',
    unknown: 'Neustadt',
    workplaceHybrid: 'Hybride',
    quebecWarning: '« Quebec » peut désigner plusieurs lieux, et tous sont inclus dans la recherche : Québec (région), Canada; Québec, Canada. Ajoutez un pays ou une région pour en choisir un.',
    manyWarningPart: '« Santa Cruz » peut désigner 10 lieux, et les 6 plus grands sont inclus dans la recherche :',
  },
  it: {
    zurich: 'Zurigo, Svizzera',
    munich: 'Monaco di Baviera, Germania',
    germany: 'Germania',
    singapore: 'Singapore',
    kosovo: 'Kosovo',
    pristina: 'Priština, Kosovo',
    dach: 'DACH',
    portland: 'Portland, Oregon, Stati Uniti',
    unknown: 'Neustadt',
    workplaceHybrid: 'Ibrido',
    quebecWarning: '“Quebec” può indicare più luoghi, e la ricerca li include tutti: Quebec (regione), Canada; Québec, Canada. Aggiungi un paese o una regione per sceglierne uno.',
    manyWarningPart: '“Santa Cruz” può indicare 10 luoghi, e la ricerca include i 6 più grandi:',
  },
  es: {
    zurich: 'Zúrich, Suiza',
    munich: 'Múnich, Alemania',
    germany: 'Alemania',
    singapore: 'Singapur',
    kosovo: 'Kosovo',
    pristina: 'Priština, Kosovo',
    dach: 'DACH',
    portland: 'Portland, Oregon, Estados Unidos',
    unknown: 'Neustadt',
    workplaceHybrid: 'Híbrido',
    quebecWarning: '«Quebec» puede referirse a varios lugares, y se busca en todos ellos: Quebec (región), Canadá; Quebec, Canadá. Añade un país o una región para elegir uno.',
    manyWarningPart: '«Santa Cruz» puede referirse a 10 lugares, y se busca en los 6 más grandes:',
  },
};

const ROW_ITEMS = [
  { ...job(1), id: 'row-zurich', locations: [ZURICH] },
  { ...job(2), id: 'row-munich', locations: [MUNICH] },
  { ...job(3), id: 'row-germany', locations: [GERMANY] },
  { ...job(4), id: 'row-singapore', locations: [SINGAPORE] },
  { ...job(5), id: 'row-kosovo', locations: [KOSOVO] },
  { ...job(6), id: 'row-pristina', locations: [PRISTINA] },
  { ...job(7), id: 'row-dach', locations: [DACH] },
  { ...job(8), id: 'row-portland', locations: [PORTLAND] },
  { ...job(9), id: 'row-unknown', locations: [UNKNOWN] },
  { ...job(10), id: 'row-two', locations: [ZURICH, MUNICH] },
  { ...job(11), id: 'row-five', locations: [ZURICH, MUNICH, GERMANY, SINGAPORE, DACH] },
];

const AMBIGUOUS_WARNINGS = [
  {
    code: 'ambiguous_place',
    message: '"Quebec" can mean several places, and all of these are searched: Quebec (region), Canada; Québec, Canada. Add a country or a region to choose one.',
    input: 'Quebec',
    places: [describePlaceValue('6115047'), describePlaceValue('6325494')],
    total: 2,
  },
  {
    code: 'ambiguous_place',
    message: '"Santa Cruz" can mean 10 places, and the 6 largest are searched.',
    input: 'Santa Cruz',
    places: ['2657896', '2867714', '2921044', '1880252', '5746545', '786714'].map(describePlaceValue),
    total: 10,
  },
];

for (const [width, height] of [[1411, 900], [390, 844]]) {
  test.describe(`localized places at ${width}px`, () => {
    test.use({ viewport: { width, height }, reducedMotion: 'reduce' });

    test('rows and ambiguous-place warnings localize across five languages and update on switch without refetching', async ({ page }) => {
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      const warnedSearch = {
        ...search(),
        warnings: AMBIGUOUS_WARNINGS,
        proposal: proposal({ warnings: AMBIGUOUS_WARNINGS }),
      };
      const calls = await mockApi(page, {
        'GET /session': session({ user: null }),
        'GET /visitor/searches': { items: [warnedSearch] },
        'GET /visitor/searches/search-1/results': completed(ROW_ITEMS),
      });

      await page.goto('/');
      await expect(page.locator('[data-job="row-zurich"]')).toBeVisible();

      const resultsCountBefore = calls.filter(c => c.key === 'GET /visitor/searches/search-1/results').length;
      expect(resultsCountBefore).toBe(1);

      for (const locale of ['en', 'de', 'fr', 'it', 'es']) {
        if (locale !== 'en') {
          await page.locator('#account-open').click();
          await page.locator('#interface-language').selectOption(locale);
          await expect(page.locator('html')).toHaveAttribute('lang', locale);
          await page.locator('#settings-dialog .icon-close').click();
        }
        const exp = EXPECTED[locale];
        await expect(page.locator('[data-job="row-zurich"] .job-facts .job-fact').first()).toHaveText(exp.zurich);
        await expect(page.locator('[data-job="row-zurich"] .job-facts .job-fact').nth(1)).toHaveText(exp.workplaceHybrid);
        await expect(page.locator('[data-job="row-munich"] .job-facts .job-fact').first()).toHaveText(exp.munich);
        await expect(page.locator('[data-job="row-germany"] .job-facts .job-fact').first()).toHaveText(exp.germany);
        await expect(page.locator('[data-job="row-singapore"] .job-facts .job-fact').first()).toHaveText(exp.singapore);
        await expect(page.locator('[data-job="row-kosovo"] .job-facts .job-fact').first()).toHaveText(exp.kosovo);
        await expect(page.locator('[data-job="row-pristina"] .job-facts .job-fact').first()).toHaveText(exp.pristina);
        await expect(page.locator('[data-job="row-dach"] .job-facts .job-fact').first()).toHaveText(exp.dach);
        await expect(page.locator('[data-job="row-portland"] .job-facts .job-fact').first()).toHaveText(exp.portland);
        await expect(page.locator('[data-job="row-unknown"] .job-facts .job-fact').first()).toHaveText(exp.unknown);

        // Two places joined by " · ", without "+N" or overflow label.
        const twoPlaces = page.locator('[data-job="row-two"] .job-facts .job-fact').first();
        await expect(twoPlaces).toHaveText(`${exp.zurich} · ${exp.munich}`);
        await expect(twoPlaces).not.toHaveAttribute('title');
        await expect(twoPlaces).not.toHaveAttribute('aria-label');

        // Five places show first two + " · +3" with full localized list as aria-label and title.
        const fivePlaces = page.locator('[data-job="row-five"] .job-facts .job-fact').first();
        const fullFive = [exp.zurich, exp.munich, exp.germany, exp.singapore, exp.dach].join(' · ');
        await expect(fivePlaces).toHaveText(`${exp.zurich} · ${exp.munich} · +3`);
        await expect(fivePlaces).toHaveAttribute('title', fullFive);
        await expect(fivePlaces).toHaveAttribute('aria-label', fullFive);

        // Ambiguous-place warnings (<=6 and >6) localize immediately.
        const warnings = page.locator('#search-accounting .model-warning');
        await expect(warnings.nth(0)).toHaveText(exp.quebecWarning);
        await expect(warnings.nth(1)).toContainText(exp.manyWarningPart);
        await expect(warnings.nth(1)).toContainText(exp.munich);

        // No horizontal overflow at this viewport, and places stay within the row story column.
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        const story = await page.locator('[data-job="row-five"] .job-story').boundingBox();
        const fact = await fivePlaces.boundingBox();
        expect(fact.x).toBeGreaterThanOrEqual(story.x - 1);
        expect(fact.x + fact.width).toBeLessThanOrEqual(story.x + story.width + 1);
      }

      // Switching through all five languages made zero additional results or search-interpretation requests.
      expect(calls.filter(c => c.key === 'GET /visitor/searches/search-1/results').length).toBe(resultsCountBefore);
      expect(calls.filter(c => /^(POST|PATCH) \/visitor\/search/.test(c.key))).toEqual([]);
      expect(errors).toEqual([]);
    });

    test('company positions use the same localized 2-place + "+N" row display', async ({ page }) => {
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      const calls = await mockApi(page, {
        'GET /session': session({ user: null }),
        'GET /companies/library': company,
        'GET /companies/library/report': { companyId: 'library', asOf: '2026-11-01T12:00:00Z', sourceChecks: { state: 'unavailable', items: [] } },
        'GET /companies/library/positions': {
          items: [{ ...job(1), id: 'pos-five', locations: [ZURICH, MUNICH, GERMANY, SINGAPORE, DACH] }],
          continuation: { state: 'exhausted', cursor: null },
        },
      });
      await page.goto('/companies/library#positions');
      const placeFact = page.locator('[data-job="pos-five"] .job-facts .job-fact').first();
      await expect(placeFact).toHaveText('Zurich, Switzerland · Munich, Germany · +3');
      await expect(placeFact).toHaveAttribute('title', 'Zurich, Switzerland · Munich, Germany · Germany · Singapore · DACH');
      const before = calls.filter(c => c.key === 'GET /companies/library/positions').length;

      await page.locator('#account-open').click();
      await page.locator('#interface-language').selectOption('de');
      await page.locator('#settings-dialog .icon-close').click();

      await expect(placeFact).toHaveText('Zürich, Schweiz · München, Deutschland · +3');
      await expect(placeFact).toHaveAttribute('aria-label', 'Zürich, Schweiz · München, Deutschland · Deutschland · Singapur · DACH');
      expect(calls.filter(c => c.key === 'GET /companies/library/positions').length).toBe(before);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      expect(errors).toEqual([]);
    });
  });
}
