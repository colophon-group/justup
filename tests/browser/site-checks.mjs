// Checks of a running site that need no fixture: deployed.spec.mjs runs them against the deployed site and
// assembled-site-checks.spec.mjs against the built app on the real server.
import { expect } from '@playwright/test';

export const PAGES = ['/', '/de/', '/fr/', '/it/', '/es/', '/privacy.html', '/usage.html'];
// The site reads as a finished product in every language.
const UNFINISHED = new RegExp(`(?<![\\p{L}])(?:${[
  'preview', 'beta', 'prototype', 'illustrative', 'coming soon', 'not open yet', 'free trial', 'invite code', 'invitation code',
  'Vorschauversion', 'Testversion', 'Testzeitraum', 'demnächst', 'Einladungscode',
  'version d’essai', 'bientôt disponible', 'code d’invitation', 'versione di prova', 'prossimamente', 'codice di invito',
  'versión de prueba', 'próximamente', 'código de invitación'].join('|')})(?![\\p{L}])`, 'iu');

// Job rows carry employers' own words, so they are left out.
export async function checkWording(page, path) {
  await page.goto(path);
  await expect(page.locator('body')).toBeVisible();
  const text = await page.evaluate(() => {
    const body = document.body.cloneNode(true);
    body.querySelectorAll('script, style, template, [data-job]').forEach(element => element.remove());
    return [document.title, document.querySelector('meta[name="description"]')?.content ?? '', body.textContent].join('\n');
  });
  expect(text.match(UNFINISHED)?.[0] ?? null, `Unfinished wording on ${path}`).toBeNull();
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
