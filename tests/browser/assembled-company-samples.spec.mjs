// Built HTML/browser → real HTTP API and SQLite import; no intercepted report responses.
import { expect, test } from '@playwright/test';
import { startVisitorRuntime } from '../assembled/visitor-runtime.mjs';

test.use({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 1100 } });
let runtime, at;
test.beforeEach(async () => { at = Date.now(); runtime = await startVisitorRuntime({ now: () => at }); });
test.afterEach(async () => { await runtime?.close(); });
function importSamples() {
  const iso = value => new Date(value).toISOString();
  const job = (id, days, changes = {}) => ({ id, companyId: 'assembled', companyName: 'Assembled Company', companySlug: 'assembled', title: 'Engineer',
    sourceUrl: `https://example.org/careers/${id}`, active: true, reserved: false, hasContent: true, firstObserved: iso(at - days * 86400000), lastObserved: iso(at),
    locales: ['en'], locations: [], employmentTypes: [], seniority: null, salary: null, occupation: null, bodyText: null,
    evidence: { source: 'jobseek_public', metadataFetchedAt: iso(at), bodyFetchedAt: null, bodyUrl: null, bodySha256: null, textSha256: null, bodyBytes: 0, normalizationVersion: 1, truncated: false }, ...changes });
  runtime.app.store.importSnapshot({ schemaVersion: 1, snapshotAt: iso(at), verifiedAt: iso(at), observations: [], jobs: [
    job('assembled-engineer', 3, { experience: { min: 2.5, max: 4 }, locations: [{ name: 'Office A', workplace: 'hybrid' }, { name: 'Office B', workplace: 'remote' }],
      occupation: { id: '1', name: 'Software Engineer' }, salary: { min: 90000, max: 120000, currency: 'USD', period: 'year' } }),
    job('sample-usd-year', 4, { experience: { min: 5, max: 99 }, locations: [{ name: 'Office A', workplace: 'remote' }],
      occupation: { id: '1', name: 'Software Engineer' }, salary: { min: 110000, max: 150000, currency: 'USD', period: 'year' } }),
    job('sample-usd-month', 5, { occupation: { id: '8', name: 'Data Scientist' }, salary: { min: 7000, max: null, currency: 'USD', period: 'month' } }),
    job('sample-eur-hour', 6, { salary: { min: null, max: 45, currency: 'EUR', period: 'hour' } }),
    job('sample-incomplete', 7, { salary: { min: 30000, max: 40000, currency: null, period: 'year' } }),
    job('sample-unknown', 8),
    job('hidden-recent', 1, { occupation: { id: 'private', name: 'PRIVATE_ROLE' }, salary: { min: 999, max: 999, currency: 'PRIVATE', period: 'secret' } }),
  ] });
}
async function expectSamples(page) {
  const roles = page.getByRole('region', { name: 'Where the demand is.' });
  await expect(roles.locator('.report-role-row')).toHaveCount(2);
  await expect(roles.locator('.report-role-row').first()).toContainText('Software Engineering');
  await expect(roles.locator('.report-role-row').last()).toContainText('Data & AI');
  await expect(roles.locator('.report-coverage')).toHaveText(['3 labelled · 3 unlabelled', '2 specified · 4 not specified']);
  await expect(roles.locator('.report-levels li')).toHaveText(['2.5–4 years 50%', 'From 5 years 50%']);
  const metrics = page.getByRole('region', { name: 'Listing snapshot' });
  // The API sends no daily counts, so the figure for the last 14 days is left out.
  await expect(metrics.locator('.report-metric')).toHaveCount(3);
  await expect(metrics.locator('.report-metric').nth(0)).toContainText('83%');
  await expect(metrics.locator('.report-metric').nth(0)).toContainText('5 / 6 listings report pay');
  await expect(metrics.locator('.report-metric').nth(1)).toHaveText('REMOTE ROLES100%2 specified · 4 not specified');
  const listings = page.getByRole('region', { name: 'Worth a closer look.' });
  await expect(listings.locator('.report-workplace-key li')).toHaveText(['Remote 100%', 'Hybrid 50%', 'On-site 0%']);
  await expect(listings).toContainText('A listing can report more than one workplace mode.');
  // The API sends no annual ranges per role yet, so the pay panel is absent rather than empty.
  await expect(page.getByRole('region', { name: 'The pay on paper.' })).toHaveCount(0);
  await expect(page.locator('#company-page')).not.toContainText(/PRIVATE_ROLE|PRIVATE 999|84,000|Historical hiring data is not available/);
}

test('real structured samples agree in public HTML, hydration and client company navigation with one report read', async ({ browser, page }) => {
  importSamples();
  const reads = () => runtime.calls.filter(call => call.path === '/api/v1/companies/assembled/report').length;
  const context = await browser.newContext({ javaScriptEnabled: false, ignoreHTTPSErrors: true });
  const staticPage = await context.newPage();
  const beforeStatic = reads(); await staticPage.goto(runtime.origin + '/companies/assembled'); await expectSamples(staticPage);
  expect(reads() - beforeStatic).toBe(1); await context.close();
  const beforeHydration = reads(); await page.goto(runtime.origin + '/companies/assembled'); await expectSamples(page);
  await expect.poll(() => runtime.calls.filter(call => call.path === '/api/v1/session').length).toBeGreaterThan(0);
  expect(reads() - beforeHydration).toBe(1);
  await page.goto(runtime.origin); await page.locator('#query').fill('Engineer'); await page.locator('#job-search button[type=submit]').click();
  await expect(page.locator('[data-job="assembled-engineer"]')).toBeVisible();
  const beforeNavigation = reads(); await page.locator('[data-job="assembled-engineer"] .job-company').click(); await expectSamples(page);
  expect(reads() - beforeNavigation).toBe(1);
  expect(runtime.modelCalls()).toBe(1);
});

test('stale and absent real sample evidence omit numerical sections while retaining company identity', async ({ browser }) => {
  importSamples(); at += 2 * 86400000; runtime.refreshHeartbeat();
  const context = await browser.newContext({ javaScriptEnabled: false, ignoreHTTPSErrors: true }); const page = await context.newPage();
  await page.goto(runtime.origin + '/companies/assembled');
  await expect(page.getByRole('heading', { name: 'Assembled Company', exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Where the demand is.' })).toContainText('Updates delayed');
  await expect(page.locator('.report-coverage-warning')).toHaveText('Updates are delayed. Figures return when listings are up to date again.');
  await expect(page.locator('#company-page')).not.toContainText(/No recent data|Hiring countries are unknown/);
  await expect(page.locator('#company-page')).not.toContainText(/Software Engineering|USD 90,000|listings report pay|Historical hiring data is not available/);
  await context.close();
});
