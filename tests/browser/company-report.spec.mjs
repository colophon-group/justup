// The company report's hiring history drawn from the daily listing activity; local API fixtures, no provider calls.
import { expect, test } from '@playwright/test';
import { mockApi, session } from './api-fixture.mjs';
import { fullCompanyReport, staleCompanyReport, shortHistoryCompanyReport } from './company-report-fixture.mjs';

async function openLibraryReport(page, report) {
  await mockApi(page, { 'GET /session': session({ user: null }), 'GET /companies/library/report': report });
  await page.goto('/'); await page.getByRole('link', { name: 'Companies', exact: true }).click();
  await page.getByRole('link', { name: 'Test Library', exact: true }).click();
  return page.getByRole('region', { name: 'Historical hiring' });
}

test('hiring over time shows the last two whole weeks of daily activity', async ({ page }) => {
  const history = await openLibraryReport(page, fullCompanyReport('library'));
  await expect(history.getByRole('heading', { name: 'Hiring over time.' })).toBeVisible();
  await expect(history.locator('li b')).toHaveText(['42', '21']);
  await expect(history.locator('li time').first()).toHaveAttribute('datetime', '2026-10-18T00:00:00.000Z');
});

test('a week with an uncovered day shows incomplete coverage and no bar', async ({ page }) => {
  const history = await openLibraryReport(page, staleCompanyReport('library'));
  await expect(history.locator('li b')).toHaveText(['42', 'Incomplete coverage']);
  await expect(history.locator('.history-bar')).toHaveCount(1);
});

test('a history shorter than two weeks shows only its whole week', async ({ page }) => {
  const history = await openLibraryReport(page, shortHistoryCompanyReport('library'));
  await expect(history.locator('li b')).toHaveText(['24']);
});
