// Reviewed visitor contracts share public paths and presentation locales without rewriting user text.
import { expect, test } from '@playwright/test';
import { completed, job, mockApi, search, session } from './api-fixture.mjs';

const cases = [
  ['en', '1 saved draft', 'Use this draft', 'Viewed'],
  ['de', '1 gespeicherter Entwurf', 'Diesen Entwurf verwenden', 'Angesehen'],
  ['fr', '1 brouillon enregistré', 'Utiliser ce brouillon', 'Consultée'],
  ['it', '1 bozza salvata', 'Usa questa bozza', 'Visualizzata'],
  ['es', '1 borrador guardado', 'Usar este borrador', 'Vista'],
];
for (const [locale, summary, useDraft, viewed] of cases) {
  test(`${locale} visitor recovery preserves original content through company navigation`, async ({ browser }) => {
    const context = await browser.newContext({ locale, viewport: { width: 375, height: 900 }, reducedMotion: 'reduce' });
    const page = await context.newPage();
    await page.clock.install({ time: new Date('2026-10-27T12:00:00.000Z') });
    const draft = 'Exact user text: musée, Python, no night shifts';
    const record = { ...search(), draft: { query: draft, taskId: null, status: 'interrupted' } };
    const calls = await mockApi(page, {
      'GET /session': session({ user: null, capabilities: { search: true, visitorSearch: true, viewed: true } }),
      'GET /visitor/searches': { items: [record] },
      'GET /visitor/workspace': { revision: 1, state: { activeSearchId: 'search-1', drafts: { 'search-1': draft } }, viewed: [{ jobId: 'job-1', firstViewedAt: '2026-10-27T10:00:00.000Z' }], recoveredDrafts: [{ id: 'recovered', text: 'An exact recovered draft', createdAt: '2026-10-27T10:00:00.000Z' }] },
      'GET /visitor/searches/search-1/results': completed([{ ...job(1), firstObserved: '2026-10-24T08:00:00.000Z' }]),
    });
    await page.goto('/');
    await expect(page.locator('html')).toHaveAttribute('lang', locale);
    await expect(page.locator('#query')).toHaveValue(draft);
    await expect(page.getByRole('tab', { name: 'Library desk', exact: true })).toBeVisible();
    await expect(page.locator('#recovered-drafts summary')).toHaveText(summary);
    await page.locator('#recovered-drafts summary').click();
    await expect(page.getByRole('button', { name: useDraft, exact: true })).toBeVisible();
    await expect(page.locator('#recovered-drafts')).toContainText('An exact recovered draft');
    if (locale !== 'en') await expect(page.locator('#search-status')).not.toContainText('Your earlier check was interrupted');
    await page.locator('#feed-tail').scrollIntoViewIfNeeded();
    await expect(page.getByRole('img', { name: viewed, exact: true })).toBeVisible();
    await expect(page.locator('#search-accounting')).toContainText('Salary evidence is not available for every posting.');
    await page.locator('.topbar nav a').nth(1).click();
    await page.getByRole('link', { name: 'Test Library', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Test Library', exact: true })).toBeVisible();
    await page.locator('.topbar nav a').first().click();
    await expect(page.locator('#query')).toHaveValue(draft);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(calls.some(call => /^(POST|PATCH) \/(?:visitor\/)?searches/.test(call.key))).toBe(false);
    await context.close();
  });
}
