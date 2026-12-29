// The smoke test of the deployed site. No request is intercepted and nothing is faked.
import { expect, test } from '@playwright/test';
import { PAGES, checkCompanyPages, checkOffer, checkVisitorSearch, checkWording } from './site-checks.mjs';

const commit = process.env.JUSTUP_SMOKE_COMMIT;

test('the site and its API run the deployed commit', async ({ request }) => {
  expect(commit, 'Set JUSTUP_SMOKE_COMMIT to the deployed commit').toMatch(/^[a-f0-9]{40}$/);
  expect((await (await request.get('/__release/version')).json()).sourceSha).toBe(commit);
  const version = await (await request.get('/api/v1/version')).json();
  expect(version.sourceCommit).toBe(commit);
  expect(version.runner.ready).toBe(true);
  expect(await (await request.get('/robots.txt')).text()).toBe('User-agent: *\nDisallow: /api/\nDisallow: /__release/\n');
});

test('the interface loads with a real session and its notices', async ({ page, request }) => {
  const session = await request.get('/api/v1/session');
  expect(session.ok(), 'The deployed service requires a reachable session API').toBe(true);
  const body = await session.json(); expect(body).toHaveProperty('user'); expect(body).toHaveProperty('capabilities');
  await page.goto('/'); await expect(page.getByRole('link', { name: 'Justup home' })).toBeVisible();
  await expect(page.locator('#service-notice')).toBeHidden();
  await expect(page.locator('.policy-footer a[href="/privacy.html"]')).toBeVisible();
  await expect(page.locator('.policy-footer a[href="/usage.html"]')).toBeVisible();
});

test('every public page reads as a finished product', async ({ page }) => {
  test.setTimeout(120_000);
  for (const path of PAGES) await checkWording(page, path);
  await checkCompanyPages(page);
});

test('Plus and its prices show only while it is on sale', async ({ page }) => {
  await checkOffer(page);
});

test('a signed-out search shows current listings', async ({ page }) => {
  test.setTimeout(120_000);
  await checkVisitorSearch(page, { query: 'Software engineer', newestWithinDays: 4 });
});
