import { expect, test } from '@playwright/test';
import { mockApi, session, search, job, completed } from './api-fixture.mjs';

const guest = () => session({ user: null, access: { kind: 'guest', fullAccess: false, billingEnabled: false }, capabilities: { search: true, visitorSearch: true } });
const museum = { ...search(), id: 'search-2', title: 'Museum desk', query: 'Museum jobs' };
const hold = () => { let release; const held = new Promise(resolve => { release = resolve; }); return { held, release }; };

// One saved search; creating "Museum jobs" waits for `create.release()`, editing it waits for `edit.release()`.
async function workspacePage(page, signedIn) {
  const scope = signedIn ? '' : '/visitor', create = hold(), edit = hold();
  let saved = [search()];
  let workspace = { revision: 0, state: { activeSearchId: null, drafts: {} }, viewed: [], recoveredDrafts: [] };
  // Like the server, deletion also drops the search from the stored workspace.
  const remove = id => {
    saved = saved.filter(item => item.id !== id);
    const { [id]: _, ...drafts } = workspace.state.drafts;
    if (Object.hasOwn(workspace.state.drafts, id) || workspace.state.activeSearchId === id)
      workspace = { ...workspace, revision: workspace.revision + 1, state: { activeSearchId: workspace.state.activeSearchId === id ? null : workspace.state.activeSearchId, drafts } };
    return {};
  };
  await mockApi(page, {
    ...(signedIn ? {} : { 'GET /session': guest() }),
    [`GET ${scope}/searches`]: () => ({ items: saved }),
    [`GET ${scope}/searches/search-1/results`]: completed(),
    [`GET ${scope}/searches/search-2/results`]: completed([job(2)], 1, 'search-2'),
    [`GET ${scope}/workspace`]: () => structuredClone(workspace),
    [`PATCH ${scope}/workspace`]: ({ body }) => {
      if (body.expectedRevision !== workspace.revision) return { status: 409, body: { error: { code: 'revision_conflict', message: 'Workspace changed.' } } };
      workspace = { ...workspace, revision: workspace.revision + 1, state: { activeSearchId: body.activeSearchId, drafts: body.drafts } };
      return structuredClone(workspace);
    },
    // Like the server, creation moves the stored new draft to the created search.
    [`POST ${scope}/searches`]: async () => {
      await create.held; saved = [...saved, museum];
      const { new: draft, ...drafts } = workspace.state.drafts;
      workspace = { ...workspace, revision: workspace.revision + 1, state: { activeSearchId: workspace.state.activeSearchId ?? museum.id, drafts: { ...drafts, [museum.id]: draft ?? museum.query } } };
      return { search: museum };
    },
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
