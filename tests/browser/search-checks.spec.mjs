// A search check belongs to its search: it goes on, ends or asks its question
// whatever tab, page or connection the reader had meanwhile.
import { expect, test } from '@playwright/test';
import { completed, mockApi, proposal, search, session, task } from './api-fixture.mjs';

const garden = { ...search(1, 'Garden jobs'), id: 'search-2', title: 'Garden desk' };
const tab = (page, name) => page.getByRole('tab', { name, exact: true });
const status = page => page.locator('#search-status');
const submitButton = page => page.locator('#job-search button[type=submit]');
const EDITED = 'Library jobs with visa support';
const submit = async page => { await page.locator('#query').fill(EDITED); await submitButton(page).click(); };
// Two saved searches. Editing the first one starts the check `check`, answered by `read`.
const twoSearches = (page, read, overrides = {}) => mockApi(page, {
  'GET /searches': { items: [search(), garden] },
  'GET /searches/search-1/results': call => completed(undefined, Number(call.url.searchParams.get('revision'))),
  'GET /searches/search-2/results': completed([], 1, 'search-2'),
  'PATCH /searches/search-1': { search: search(), task: task('check') },
  'GET /tasks/check': read, ...overrides,
});
const reads = calls => calls.filter(call => call.key === 'GET /tasks/check').length;

test('a check that ends while another tab is open shows its result on return', async ({ page }) => {
  let finished = false;
  const calls = await twoSearches(page, () => finished ? task('check', 'succeeded', { search: search(2, EDITED) }) : task('check'));
  await page.goto('/'); await expect(tab(page, 'Library desk')).toHaveAttribute('aria-selected', 'true');
  await submit(page); await expect.poll(() => reads(calls)).toBeGreaterThan(0); await expect(submitButton(page)).toHaveText('Reading…');
  await tab(page, 'Garden desk').click(); await expect(page.locator('#query')).toHaveValue('Garden jobs');
  finished = true; await tab(page, 'Library desk').click();
  await expect(status(page)).toContainText('Search saved.'); await expect(page.locator('#query')).toHaveValue(EDITED);
  await expect.poll(() => calls.some(call => call.key === 'GET /searches/search-1/results' && call.url.searchParams.get('revision') === '2')).toBe(true);
  expect(calls.filter(call => call.key === 'PATCH /searches/search-1')).toHaveLength(1);
});

test('a search that waits for a decision still asks after a tab change', async ({ page }) => {
  await twoSearches(page, task('check', 'warning', { proposal: proposal({ query: EDITED, warnings: [{ code: 'unverified_visa', message: 'Visa requirement would remain unverified.' }] }) }));
  await page.goto('/'); await submit(page); await expect(status(page)).toContainText('This search needs your decision.');
  await tab(page, 'Garden desk').click(); await expect(status(page)).not.toContainText('needs your decision');
  await tab(page, 'Library desk').click(); await expect(status(page)).toContainText('This search needs your decision.');
  await expect(page.locator('#confirm-search-proposal')).toBeVisible();
});

test('a check whose record is gone can be sent again', async ({ page }) => {
  let sent = 0;
  const calls = await twoSearches(page, { status: 404, body: { error: { code: 'not_found', message: 'Task not found.' } } }, {
    'GET /searches': { items: [{ ...search(), draft: { query: EDITED, taskId: 'check' } }, garden] },
    'GET /workspace': { revision: 1, state: { activeSearchId: 'search-1', drafts: { 'search-1': EDITED } }, viewed: [], recoveredDrafts: [] },
    'PATCH /searches/search-1': () => { sent++; return { search: search(2, EDITED) }; },
  });
  await page.goto('/'); await expect(status(page)).toContainText('Your earlier check was interrupted.');
  expect(reads(calls)).toBe(1); expect(sent).toBe(0);
  await submitButton(page).click(); await expect(status(page)).toContainText('Search saved.'); expect(sent).toBe(1);
});

test('Enter before the session is read does not say that search is unavailable', async ({ page }) => {
  let release; const held = new Promise(resolve => { release = resolve; });
  await twoSearches(page, task('check'), { 'GET /session': async () => { await held; return session(); } });
  await page.goto('/'); await page.locator('#query').fill('Archive jobs'); await page.locator('#query').press('Enter');
  await expect(status(page)).toHaveText('');
  release(); await expect(submitButton(page)).toBeEnabled(); await expect(status(page)).not.toContainText('unavailable');
});
