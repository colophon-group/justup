import { expect, test } from '@playwright/test';
import { mockApi, session, search, job, completed } from './api-fixture.mjs';

const guest = () => session({ user: null, access: { kind: 'guest', fullAccess: false, billingEnabled: false }, capabilities: { search: true, visitorSearch: true } });
const museum = { ...search(), id: 'search-2', title: 'Museum desk', query: 'Museum jobs' };
const hold = () => { let release; const held = new Promise(resolve => { release = resolve; }); return { held, release }; };

// One saved search; creating "Museum jobs" waits for `create.release()`, editing it waits for `edit.release()`.
async function workspacePage(page, signedIn) {
  const scope = signedIn ? '' : '/visitor', create = hold(), edit = hold();
  let saved = [search()];
  const remove = id => { saved = saved.filter(item => item.id !== id); return {}; };
  await mockApi(page, {
    ...(signedIn ? {} : { 'GET /session': guest() }),
    [`GET ${scope}/searches`]: () => ({ items: saved }),
    [`GET ${scope}/searches/search-1/results`]: completed(),
    [`GET ${scope}/searches/search-2/results`]: completed([job(2)], 1, 'search-2'),
    [`POST ${scope}/searches`]: async () => { await create.held; saved = [...saved, museum]; return { search: museum }; },
    [`PATCH ${scope}/searches/search-2`]: async ({ body }) => {
      await edit.held;
      const edited = { ...museum, revision: 2, query: body.query };
      saved = saved.map(item => item.id === edited.id ? edited : item);
      return { search: edited };
    },
    [`DELETE ${scope}/searches/search-1`]: () => remove('search-1'),
    [`DELETE ${scope}/searches/search-2`]: () => remove('search-2'),
  });
  await page.goto('/');
  return {
    create, edit,
    tabs: page.locator('#search-tabs [role=tab]'),
    library: page.getByRole('tab', { name: 'Library desk', exact: true }),
    fresh: page.getByRole('tab', { name: 'New search', exact: true }),
    query: page.locator('#query'),
  };
}

for (const width of [1411, 390]) for (const signedIn of [true, false]) test(`an unsaved new search is one tab until it becomes the saved search at ${width}px ${signedIn ? 'signed in' : 'signed out'}`, async ({ page }) => {
  await page.setViewportSize({ width, height: 1000 });
  const { create, edit, tabs, library, fresh, query } = await workspacePage(page, signedIn);
  const dialog = page.locator('#delete-search-dialog');
  await expect(library).toHaveAttribute('aria-selected', 'true');
  await expect(tabs).toHaveCount(1);

  await page.locator('#add-search').click();
  await expect(tabs).toHaveText(['Library desk', 'New search']);
  await expect(fresh).toHaveAttribute('aria-selected', 'true');
  await expect(fresh).toHaveCSS('text-decoration-line', 'underline');
  await expect(library).toHaveAttribute('aria-selected', 'false');
  await expect(page.locator('#search-intro .eyebrow')).toHaveText('NEW SEARCH');
  await expect(query).toBeFocused();
  await query.fill('Museum jobs');

  await library.click();
  await expect(library).toHaveAttribute('aria-selected', 'true');
  await expect(fresh).toHaveAttribute('aria-selected', 'false');
  await expect(query).toHaveValue('Remote library jobs');
  await fresh.click();
  await expect(fresh).toHaveAttribute('aria-selected', 'true');
  await expect(query).toHaveValue('Museum jobs');
  await library.click();
  await page.locator('#add-search').click();
  await expect(tabs).toHaveText(['Library desk', 'New search']);
  await expect(fresh).toHaveAttribute('aria-selected', 'true');
  await expect(query).toHaveValue('Museum jobs');

  await page.getByRole('button', { name: 'Delete New search' }).click();
  await expect(dialog).toBeVisible();
  await expect(page.locator('#delete-search-description')).toHaveText('“New search” will be removed from your searches.');
  await expect(page.getByRole('button', { name: 'Keep search' })).toBeFocused();
  await page.getByRole('button', { name: 'Keep search' }).click();
  await expect(tabs).toHaveText(['Library desk', 'New search']);
  await expect(query).toHaveValue('Museum jobs');
  await page.getByRole('button', { name: 'Delete New search' }).click();
  await page.locator('#confirm-delete-search').click();
  await expect(dialog).not.toBeVisible();
  await expect(tabs).toHaveText(['Library desk']);
  await expect(library).toHaveAttribute('aria-selected', 'true');
  await expect(library).toBeFocused();
  await page.locator('#add-search').click();
  await expect(fresh).toHaveAttribute('aria-selected', 'true');
  await expect(query).toHaveValue('');

  await page.evaluate(() => {
    const list = document.querySelector('#search-tabs');
    const seen = window.__tabSnapshots = [];
    const record = () => seen.push([...list.querySelectorAll('[role=tab]')].map(tab => tab.textContent));
    new MutationObserver(record).observe(list, { childList: true, subtree: true, characterData: true });
  });
  await query.fill('Museum jobs');
  await page.locator('#job-search button[type=submit]').click();
  await expect(page.locator('#job-search button[type=submit]')).toBeDisabled();
  await expect(page.locator('#job-search button[type=submit]')).toHaveText('Reading…');
  // Opening the tab that is already selected keeps the running create.
  await fresh.click();
  await page.locator('#add-search').click();
  await expect(fresh).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#job-search button[type=submit]')).toBeDisabled();
  create.release();
  const saved = page.getByRole('tab', { name: 'Museum desk', exact: true });
  await expect(saved).toHaveAttribute('aria-selected', 'true');
  await expect(tabs).toHaveText(['Library desk', 'Museum desk']);
  await expect(query).toHaveValue('Museum jobs');
  await expect(page.locator('#search-intro')).toHaveCount(0);
  const snapshots = await page.evaluate(() => window.__tabSnapshots);
  expect(snapshots.length).toBeGreaterThan(0);
  for (const snapshot of snapshots) expect([['Library desk', 'New search'], ['Library desk', 'Museum desk']]).toContainEqual(snapshot);

  // The same holds for a saved tab: clicking it during an edit keeps the edit.
  await query.fill('Museum jobs in Rome');
  await page.locator('#job-search button[type=submit]').click();
  await expect(page.locator('#job-search button[type=submit]')).toBeDisabled();
  await saved.click();
  edit.release();
  await expect(page.locator('#search-status')).toContainText('Search saved.');
  await expect(query).toHaveValue('Museum jobs in Rome');

  // Deleting the selected tab selects and focuses its neighbour.
  await page.getByRole('button', { name: 'Delete Museum desk' }).click();
  await expect(page.locator('#delete-search-description')).toHaveText('“Museum desk” will be removed from your searches.');
  await page.locator('#confirm-delete-search').click();
  await expect(tabs).toHaveText(['Library desk']);
  await expect(library).toHaveAttribute('aria-selected', 'true');
  await expect(library).toBeFocused();
  await page.getByRole('button', { name: 'Delete Library desk' }).click();
  await expect(page.locator('#delete-search-description')).toHaveText('“Library desk” will be removed from your searches. You can start a new search afterward.');
  await page.locator('#confirm-delete-search').click();
  await expect(tabs).toHaveCount(0);
  await expect(query).toBeFocused();
});

test('arrow keys, Home and End move across saved and unsaved tabs', async ({ page }) => {
  await page.setViewportSize({ width: 1411, height: 1000 });
  const { library, fresh, query } = await workspacePage(page, true);
  const at = async (tab, other, text) => {
    await expect(tab).toHaveAttribute('aria-selected', 'true');
    await expect(other).toHaveAttribute('aria-selected', 'false');
    await expect(tab).toBeFocused();
    await expect(query).toHaveValue(text);
  };
  await page.locator('#add-search').click();
  await query.fill('Unsent museum draft');
  await library.click();
  await at(library, fresh, 'Remote library jobs');
  await page.keyboard.press('End');
  await at(fresh, library, 'Unsent museum draft');
  await page.keyboard.press('ArrowRight');
  await at(library, fresh, 'Remote library jobs');
  await page.keyboard.press('ArrowLeft');
  await at(fresh, library, 'Unsent museum draft');
  await page.keyboard.press('Home');
  await at(library, fresh, 'Remote library jobs');
});

test('a deletion ended by a session check shows no error, and one that fails is asked again', async ({ page }) => {
  let saved = [search()], attempts = 0;
  const failing = hold();
  const calls = await mockApi(page, {
    'GET /searches': () => ({ items: saved }),
    'GET /searches/search-1/results': completed(),
    'DELETE /searches/search-1': async () => {
      attempts++;
      if (attempts === 1) return new Promise(() => {});
      if (attempts === 2) { await failing.held; return { status: 503, body: { error: { code: 'unavailable', message: 'Unavailable.' } } }; }
      saved = [];
      return {};
    },
  });
  const sessions = () => calls.filter(call => call.key === 'GET /session').length;
  const dialog = page.locator('#delete-search-dialog'), confirm = page.locator('#confirm-delete-search');
  await page.goto('/');
  await page.getByRole('button', { name: 'Delete Library desk' }).click();
  await confirm.click();
  await expect.poll(() => attempts).toBe(1);
  await expect(confirm).toHaveAttribute('aria-busy', 'true');
  const before = sessions();
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect.poll(sessions).toBeGreaterThan(before);
  await expect(confirm).toHaveAttribute('aria-busy', 'false');
  await expect(page.locator('#delete-search-description')).toContainText('will be removed from your searches.');
  await expect(dialog).toBeVisible();

  // The browser may close a dialog whatever the page wants, as on a second Escape.
  await confirm.click();
  await expect.poll(() => attempts).toBe(2);
  await dialog.evaluate(node => new Promise(resolve => { node.addEventListener('close', resolve, { once: true }); node.close(); }));
  await expect(dialog).toBeHidden();
  failing.release();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('alert')).not.toBeEmpty();
  await confirm.click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('#search-tabs [role=tab]')).toHaveCount(0);
  await expect(page.locator('#query')).toBeFocused();
});

test('a search the server deleted without answering leaves with the next session check, and nothing about it is saved', async ({ page }) => {
  let saved = [search()], sent = 0;
  const calls = await mockApi(page, {
    'GET /searches': () => ({ items: saved }),
    'GET /searches/search-1/results': completed(),
    'DELETE /searches/search-1': () => { sent++; saved = []; return new Promise(() => {}); },
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Delete Library desk' }).click();
  const dialog = page.locator('#delete-search-dialog');
  await page.locator('#confirm-delete-search').click();
  await expect.poll(() => sent).toBe(1);
  await expect(dialog.getByRole('button', { name: 'Keep search' })).toHaveAttribute('aria-disabled', 'true');
  await dialog.getByRole('button', { name: 'Keep search' }).click({ force: true });
  await expect(dialog).toBeVisible();
  const before = calls.length;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(dialog).toBeHidden();
  await expect(page.locator('#search-tabs [role=tab]')).toHaveCount(0);
  await expect(page.locator('#query')).toBeFocused();
  await expect(page.locator('#workspace-sync-status')).toBeEmpty();
  await expect(page.locator('#workspace-conflict')).toHaveCount(0);
  expect(sent).toBe(1);
  for (const call of calls.slice(before).filter(item => item.key === 'PATCH /workspace')) expect(JSON.stringify(call.body)).not.toContain('search-1');
});

test('the question closes when the deletion is confirmed, not after the workspace is read again', async ({ page }) => {
  let saved = [search(), museum];
  const reread = hold();
  await mockApi(page, {
    'GET /searches': async () => { if (saved.length === 1) await reread.held; return { items: saved }; },
    'GET /searches/search-1/results': completed(),
    'GET /searches/search-2/results': completed([job(2)], 1, 'search-2'),
    'DELETE /searches/search-1': () => { saved = [museum]; return {}; },
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Delete Library desk' }).click();
  await page.locator('#confirm-delete-search').click();
  await expect(page.locator('#delete-search-dialog')).toBeHidden();
  await expect(page.locator('#search-tabs [role=tab]')).toHaveText(['Museum desk']);
  reread.release();
  await expect(page.locator('#workspace-sync-status')).toBeEmpty();
});

test('a search that is already deleted on the server counts as deleted', async ({ page }) => {
  let saved = [search()];
  await mockApi(page, {
    'GET /searches': () => ({ items: saved }),
    'GET /searches/search-1/results': completed(),
    'DELETE /searches/search-1': () => { saved = []; return { status: 404, body: { error: { code: 'not_found', message: 'Not found.' } } }; },
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Delete Library desk' }).click();
  await page.locator('#confirm-delete-search').click();
  await expect(page.locator('#delete-search-dialog')).toBeHidden();
  await expect(page.locator('#search-tabs [role=tab]')).toHaveCount(0);
  await expect(page.locator('#workspace-sync-status')).toBeEmpty();
});

test('text written after a deletion without an answer is kept for review when the search turns out to be deleted', async ({ page }) => {
  let saved = [search()], sent = 0;
  const calls = await mockApi(page, {
    'GET /searches': () => ({ items: saved }),
    'GET /searches/search-1/results': completed(),
    'DELETE /searches/search-1': () => { sent++; saved = []; return { abort: true }; },
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Delete Library desk' }).click();
  const dialog = page.locator('#delete-search-dialog');
  await page.locator('#confirm-delete-search').click();
  await expect(dialog.getByRole('alert')).not.toBeEmpty();
  await dialog.getByRole('button', { name: 'Keep search' }).click();
  await page.locator('#query').fill('Library jobs in Lugano');
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(page.locator('#deleted-search-drafts')).toContainText('Library jobs in Lugano');
  await expect(page.getByRole('button', { name: 'Copy text from Library desk' })).toBeVisible();
  await expect(page.locator('#query')).toHaveValue('Library jobs in Lugano');
  await expect(page.getByRole('tab', { name: 'Library desk', exact: true })).toBeVisible();
  // Another session check reads the workspace again and keeps the review.
  const reads = () => calls.filter(call => call.key === 'GET /workspace').length, before = reads();
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect.poll(reads).toBeGreaterThan(before);
  await expect(page.locator('#use-saved-drafts')).toBeEnabled();
  await expect(page.locator('#deleted-search-drafts')).toContainText('Library jobs in Lugano');
  await page.locator('#use-saved-drafts').click();
  await expect(page.locator('#search-tabs [role=tab]')).toHaveCount(0);
  await expect(page.locator('#workspace-conflict')).toHaveCount(0);
  expect(sent).toBe(1);
  expect(calls.filter(call => call.key === 'PATCH /workspace').some(call => JSON.stringify(call.body).includes('Lugano'))).toBe(false);
});

for (const signedIn of [true, false]) test(`a session check finishes a deletion whose list could not be read, and later text is saved ${signedIn ? 'signed in' : 'signed out'}`, async ({ page }) => {
  const scope = signedIn ? '' : '/visitor';
  let saved = [search(), museum], failing = false;
  const calls = await mockApi(page, {
    ...(signedIn ? {} : { 'GET /session': guest() }),
    [`GET ${scope}/searches`]: () => failing ? { status: 503, body: { error: { code: 'unavailable', message: 'Unavailable.' } } } : { items: saved },
    [`GET ${scope}/searches/search-1/results`]: completed(),
    [`GET ${scope}/searches/search-2/results`]: completed([job(2)], 1, 'search-2'),
    [`DELETE ${scope}/searches/search-1`]: () => { saved = [museum]; failing = true; return {}; },
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Delete Library desk' }).click();
  await page.locator('#confirm-delete-search').click();
  await expect(page.locator('#retry-workspace')).toBeEnabled();
  failing = false;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(page.locator('#workspace-sync-status')).toBeEmpty();
  await page.locator('#query').fill('Written after the check');
  await expect.poll(() => calls.some(call => call.key === `PATCH ${scope}/workspace` && JSON.stringify(call.body).includes('Written after the check')), { timeout: 10_000 }).toBe(true);
  await expect(page.locator('#workspace-sync-status')).toBeEmpty();
  await expect(page.getByRole('tab', { name: 'Library desk', exact: true })).toHaveCount(0);
});

test('a visitor the server keeps refusing after a lost deletion is checked once, then the session ends', async ({ page }) => {
  let gone = false;
  const calls = await mockApi(page, {
    'GET /session': guest(),
    'GET /visitor/searches': () => gone ? { status: 401, body: { error: { code: 'unauthenticated', message: 'Sign in again.' } } } : { items: [search()] },
    'GET /visitor/searches/search-1/results': completed(),
    'DELETE /visitor/searches/search-1': () => { gone = true; return { abort: true }; },
  });
  const sessions = () => calls.filter(call => call.key === 'GET /session').length;
  await page.goto('/');
  await page.getByRole('button', { name: 'Delete Library desk' }).click();
  await page.locator('#confirm-delete-search').click();
  await expect(page.locator('#delete-search-dialog').getByRole('alert')).not.toBeEmpty();
  await page.getByRole('button', { name: 'Keep search' }).click();
  const before = sessions();
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(page.locator('#service-notice')).toContainText('Your searches without an account no longer exist.');
  // The check of the network event, and one after the first refusal.
  expect(sessions()).toBe(before + 2);
  await expect(page.locator('#retry-session')).toBeVisible();
  expect(sessions()).toBe(before + 2);
});
