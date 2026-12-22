// The deployed site's smoke checks, proved here against the built app on the real server.
import { createHash } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { startVisitorRuntime } from '../assembled/visitor-runtime.mjs';
import { PAGES, checkCompanyPages, checkVisitorSearch, checkWording } from './site-checks.mjs';

const DAY = 86_400_000;
test.use({ ignoreHTTPSErrors: true, baseURL: `https://127.0.0.1:${process.env.JUSTUP_ASSEMBLED_TEST_PORT || 4204}` });
let runtime;
test.beforeEach(async () => { runtime = await startVisitorRuntime({ interpretIntent: () => ({ title: 'Engineering',
  configuration: { schemaVersion: 1, residualAi: null, filters: { companyInclude: null, companyExclude: null, titleAny: ['engineer'], locations: null, workplaces: null,
    employmentTypes: null, postingLanguages: null, seniority: null } },
  requirements: [{ id: 'role', text: 'Engineer', handling: 'primary', reason: 'Synthetic title evidence.', bindings: [{ field: 'titleAny', values: ['engineer'] }], companyReference: null }] }) }); });
test.afterEach(async () => { await runtime?.close(); runtime = undefined; });

function importEngineer(age) {
  const at = Date.now(), url = 'https://example.org/careers/engineer', bodyText = 'Synthetic engineering work with a beta programme. '.repeat(5);
  runtime.app.store.importSnapshot({ schemaVersion: 1, snapshotAt: new Date(at).toISOString(), verifiedAt: new Date(at).toISOString(), observations: [], jobs: [{
    id: 'engineer', companyId: 'assembled', companyName: 'Assembled Company', companySlug: 'assembled', title: 'Engineer, Beta Preview', sourceUrl: url, active: true,
    reserved: false, hasContent: true, firstObserved: new Date(at - age).toISOString(), lastObserved: new Date(at).toISOString(), locales: ['en'], locations: [],
    employmentTypes: [], seniority: null, salary: null, bodyText, evidence: { source: 'jobseek_public', metadataFetchedAt: new Date(at).toISOString(),
      bodyFetchedAt: new Date(at).toISOString(), bodyUrl: url, bodySha256: null, textSha256: createHash('sha256').update(bodyText).digest('hex'),
      bodyBytes: Buffer.byteLength(bodyText), normalizationVersion: 1, truncated: false, aiEligible: true } }] });
}

test('every public page reads as a finished product', async ({ page }) => {
  test.setTimeout(90_000);
  importEngineer(3 * DAY);
  for (const path of PAGES) await checkWording(page, path);
  await checkCompanyPages(page);
});

test('unfinished wording on a page fails the check', async ({ page }) => {
  await page.route('**/privacy.html', async route => {
    const response = await route.fetch();
    await route.fulfill({ response, body: (await response.text()).replace('</body>', '<p>This is a Beta.</p></body>') });
  });
  await expect(checkWording(page, '/privacy.html')).rejects.toThrow(/Unfinished wording on \/privacy\.html/);
  // A known word that is gone fails too, so that its exception is deleted.
  await page.route('**/usage.de.html', async route => {
    const response = await route.fetch();
    await route.fulfill({ response, body: (await response.text()).replace('Testzeitraum', 'kostenlosen Zeitraum') });
  });
  await expect(checkWording(page, '/usage.de.html')).rejects.toThrow(/Unfinished wording on \/usage\.de\.html/);
});

test('the search check accepts current listings and deletes its visitor', async ({ page }) => {
  importEngineer(3 * DAY);
  await checkVisitorSearch(page, { query: 'Engineer', newestWithinDays: 4 });
  expect(runtime.count('justup_visitors')).toBe(0);
});

test('the search check refuses old listings and still deletes its visitor', async ({ page }) => {
  importEngineer(10 * DAY);
  await expect(checkVisitorSearch(page, { query: 'Engineer', newestWithinDays: 4 })).rejects.toThrow();
  expect(runtime.count('justup_visitors')).toBe(0);
});
