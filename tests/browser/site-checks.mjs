// Checks of a running site that need no fixture: deployed.spec.mjs runs them against the deployed site and
// assembled-site-checks.spec.mjs against the built app on the real server.
import { expect } from '@playwright/test';
import { policyDocuments } from '../../web/policies/render.ts';

const PREFIXES = ['', '/de', '/fr', '/it', '/es'];
// The landing page and catalogue of every language, and every notice. checkCompanyPages adds the company pages.
export const PAGES = [...PREFIXES.map(prefix => `${prefix}/`), ...PREFIXES.map(prefix => `${prefix}/companies`), ...policyDocuments().keys()];
// The site reads as a finished product in every language. Italian "prova" and Spanish "prueba" also mean "evidence" and
// "try", so they count only in phrases that speak of a trial.
export const UNFINISHED = new RegExp(`(?<![\\p{L}])(?:${[
  'preview', 'beta', 'prototype', 'illustrative', 'coming soon', 'not open yet', 'trial', 'invite code', 'invitation code',
  'Vorschauversion', 'Testversion', 'Testzeitraum', 'demnächst', 'Einladungscode',
  'essai', 'bientôt disponible', 'code d’invitation',
  '(?:versione|periodo|giorni|settimana|mese) di prova', 'eventuale prova', 'in prova', 'prova gratuita', 'prossimamente', 'codice di invito',
  '(?:versión|per[ií]odo|días|semana|mes) de prueba', 'cualquier prueba', 'a prueba', 'prueba gratuita', 'próximamente', 'código de invitación'].join('|')})(?![\\p{L}])`, 'giu');
// Places that still have such a word. An entry whose word is gone fails the check and is deleted.
const KNOWN = { '/usage.html': ['trial'], '/usage.de.html': ['Testzeitraum'], '/usage.fr.html': ['essai'],
  '/usage.it.html': ['eventuale prova'], '/usage.es.html': ['cualquier prueba'] };
// Employers' own words: listings, company names and descriptions, roles and skills.
const EMPLOYERS = ['[data-job]', '.company-info', '.company-industry', '.report-identity h1', '.company-subtitle', '.report-description',
  '.report-role-list', '.report-skills', 'a[rel="noopener noreferrer"]'];

// The catalogue adds its rows when they scroll into view.
async function showCompanies(page) {
  await page.locator('.policy-footer').scrollIntoViewIfNeeded();
  await expect(page.locator('#company-list a.company-name').first()).toBeVisible();
}

export async function checkWording(page, path) {
  const response = await page.goto(path);
  expect(response.status(), path).toBe(200);
  if (path.endsWith('/companies')) await showCompanies(page);
  const text = await page.evaluate(employers => {
    const body = document.body.cloneNode(true), company = document.querySelector('#company-page');
    body.querySelectorAll(['script', 'style', 'template', ...employers].join(',')).forEach(element => element.remove());
    // The title and description of a company page repeat the employer's words.
    const head = company ? [] : [document.title, document.querySelector('meta[name="description"]')?.content ?? ''];
    return [...head, body.textContent].join('\n');
  }, EMPLOYERS);
  expect(text.match(UNFINISHED) ?? [], `Unfinished wording on ${path}`).toEqual(KNOWN[path] ?? []);
}

// The first company of the catalogue, in every language.
export async function checkCompanyPages(page) {
  await page.goto('/companies');
  await showCompanies(page);
  const link = await page.locator('#company-list a.company-name').first().getAttribute('href');
  expect(link).toMatch(/^\/companies\/[^/]+$/);
  for (const prefix of PREFIXES) {
    await checkWording(page, prefix + link);
    await expect(page.locator('#company-page h1')).toBeVisible();
  }
}

// What a visitor sees of Plus follows the switch in the site's own session, in every language.
export async function checkOffer(page) {
  const { plusOnSale } = await (await page.request.get('/api/v1/session')).json();
  expect(typeof plusOnSale, 'The session says whether Plus is on sale').toBe('boolean');
  for (const prefix of PREFIXES) {
    await page.goto('about:blank'); await page.goto(`${prefix}/#membership`);
    const prices = page.locator('#membership-page .plan-option strong');
    if (plusOnSale) {
      await expect(prices).toHaveCount(2); await expect(prices.first()).toContainText('USD');
    } else {
      const settings = page.locator('#settings-dialog');
      await expect(settings).toBeVisible(); await expect(settings.locator('#account-access')).not.toBeEmpty();
      await expect(settings.locator('#access-plans')).toHaveCount(0); await expect(page.locator('#membership-page')).toHaveCount(0);
      expect(await page.locator('body').innerText(), `Offer on ${prefix}/`).not.toMatch(/USD|Stripe|Justup Plus/);
    }
  }
}

// One signed-out search, whose visitor is deleted afterwards. Visitors see listings from two to fourteen days old.
export async function checkVisitorSearch(page, { query, newestWithinDays }) {
  await page.goto('/');
  const session = async () => (await page.request.get('/api/v1/session')).json();
  try {
    await page.locator('#query').fill(query);
    await page.locator('#job-search button[type=submit]').click();
    await expect(page.locator('[data-job]').first()).toBeVisible({ timeout: 90_000 });
    const times = await page.locator('[data-job] time').evaluateAll(elements => elements.map(element => Date.parse(element.dateTime)));
    expect(Math.max(...times)).toBeGreaterThan(Date.now() - newestWithinDays * 86_400_000);
  } finally {
    const guest = await session();
    expect(guest.user, 'Only the visitor of this check may be deleted').toBeNull();
    if (guest.visitor) {
      const { origin } = new URL(page.url());
      const removed = await page.request.delete('/api/v1/visitor/session', { headers: { Origin: origin, 'X-CSRF-Token': guest.csrfToken }, data: {} });
      expect(removed.ok(), 'The visitor of this check must be deleted').toBe(true);
      expect((await session()).visitor).toBeNull();
    }
  }
}
