// The offer to reload an open page of another release, and the reader's text before it.
import { expect, test } from '@playwright/test';
import { completed, job, mockApi, search, session } from './api-fixture.mjs';
const OLD = 'a'.repeat(40), NEW = 'b'.repeat(40), notice = page => page.locator('#release-notice'), reload = page => notice(page).getByRole('button', { name: 'Reload' });
const sentence = 'Justup was updated while this page was open, so please reload it.';
// A page of commit OLD whose results come from commit NEW. `results` and `site` may change while it is open.
async function open(page, handlers = {}) {
  const state = { results: {}, site: NEW, documents: 0 };
  await page.route('/', async route => {
    const response = await route.fetch(); state.documents++;
    await route.fulfill({ response, body: (await response.text()).replace('</head>', `<meta name="justup-source" content="${OLD}"></head>`) });
  });
  const calls = await mockApi(page, { 'GET /searches': { items: [search()] }, ...handlers });
  await page.route('**/api/v1/searches/search-1/results?*', route => route.fulfill({ contentType: 'application/json', headers: { 'X-Justup-Release': NEW }, body: JSON.stringify(state.results) }));
  await page.route('**/__release/version', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ sourceSha: state.site }) }));
  return { state, calls };
}

test('an unreadable answer of a new release offers one reload, which first saves the draft', async ({ page }) => {
  const { state, calls } = await open(page); await page.goto('/');
  await expect(notice(page)).toContainText(sentence); await expect(notice(page).getByRole('button')).toHaveCount(1);
  await page.locator('#query').fill('Nurse in Bern'); expect(state.documents).toBe(1);
  await reload(page).click(); await expect.poll(() => state.documents).toBe(2);
  expect(calls.filter(call => call.key === 'PATCH /workspace').at(-1).body.drafts['search-1']).toBe('Nurse in Bern');
  await expect(page.locator('#query')).toHaveValue('Nurse in Bern');
});
test('another release alone shows nothing, and neither does a failure while the site still serves this page', async ({ page }) => {
  const { state } = await open(page); state.results = completed(); await page.goto('/');
  await expect(page.locator('[data-job]')).toHaveCount(1); await expect(notice(page)).toBeEmpty();
  state.results = {}; state.site = OLD; const checked = page.waitForResponse('**/__release/version');
  await page.locator('#refresh-results').click(); await (await checked).finished();
  // A later answer is on screen, so an offer would be too.
  state.results = completed([job(2)]); await page.locator('#resume-results, #refresh-results').first().click();
  await expect(page.locator('[data-job="job-2"]')).toHaveCount(1); await expect(notice(page)).toBeEmpty();
});
test('text that cannot be saved holds the reload until the reader presses again', async ({ page }) => {
  const { state } = await open(page, { 'GET /session': session(), 'PATCH /workspace': { status: 503, body: { error: { code: 'unavailable', message: 'Unavailable.' } } } }); await page.goto('/');
  await expect(notice(page)).toContainText(sentence); await page.locator('#query').fill('Nurse in Bern');
  await reload(page).click(); await expect(notice(page)).toContainText('Your unsent text may not be saved. Copy it before you reload.');
  await expect(reload(page)).toBeFocused(); expect(state.documents).toBe(1); await expect(page.locator('#query')).toHaveValue('Nurse in Bern');
  await reload(page).click(); await expect.poll(() => state.documents).toBe(2);
});
test('a file that a new release removed offers the reload, and an unsent company lead is not lost', async ({ page }) => {
  const { state } = await open(page); state.results = completed();
  await page.route('**/assets/language-catalogue-*.js', route => route.fulfill({ status: 404, body: '' }));
  await page.goto('/'); await expect(page.locator('[data-job]')).toHaveCount(1);
  await page.evaluate(() => { location.hash = '#request'; });
  await page.locator('#request-query').fill('A small foundry');
  await page.goBack(); await page.locator('#posting-languages').click(); await page.locator('#posting-language-find').fill('Romansh');
  // The dialog covers the page, so the offer is in it too.
  const dialog = page.locator('#posting-language-dialog'); await expect(dialog).toContainText(sentence);
  await expect(dialog.getByRole('button', { name: 'Reload' })).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click(); await reload(page).click();
  await expect(notice(page)).toContainText('Copy it before you reload.'); expect(state.documents).toBe(1);
});
for (const deleted of [true, false]) test(`a saved draft that another tab ${deleted ? 'deleted with its search' : 'replaced'} holds the reload`, async ({ page }) => {
  const saved = { revision: 1, state: { activeSearchId: 'search-1', drafts: { 'search-1': 'Previously saved edit' } }, viewed: [], recoveredDrafts: [] };
  let other = false; const second = { ...search(), id: 'search-2', title: 'Museum desk', query: 'Museum jobs' };
  const remote = { ...saved, revision: 2, state: deleted ? { activeSearchId: null, drafts: {} } : { activeSearchId: 'search-1', drafts: { 'search-1': 'Changed in another tab' } } };
  const { state } = await open(page, { 'GET /workspace': () => other ? remote : saved, 'GET /searches': () => ({ items: other && deleted ? [second] : [search(), second] }),
    'PATCH /workspace': () => ({ status: 409, body: { error: { code: 'revision_conflict', message: 'Workspace changed.' } } }) });
  await page.goto('/'); await expect(page.locator('#query')).toHaveValue('Previously saved edit'); await expect(notice(page)).toContainText(sentence);
  // Only the selection is new here; the draft was saved before.
  other = true; await page.getByRole('tab', { name: 'Museum desk' }).click(); await expect(page.locator('#workspace-conflict')).toBeVisible({ timeout: 15_000 });
  await reload(page).click(); await expect(notice(page)).toContainText('Copy it before you reload.'); expect(state.documents).toBe(1);
});
