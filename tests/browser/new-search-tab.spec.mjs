import { expect, test } from '@playwright/test';
import { mockApi, session, search, job, completed } from './api-fixture.mjs';

const guest = () => session({ user: null, access: { kind: 'guest', fullAccess: false, billingEnabled: false }, capabilities: { search: true, visitorSearch: true } });
const museum = { ...search(), id: 'search-2', title: 'Museum desk', query: 'Museum jobs' };

for (const width of [1411, 390]) for (const signedIn of [true, false]) test(`an unsaved new search is one tab until it becomes the saved search at ${width}px ${signedIn ? 'signed in' : 'signed out'}`, async ({ page }) => {
  await page.setViewportSize({ width, height: 1000 });
  const scope = signedIn ? '' : '/visitor';
  let created = false, release;
  const held = new Promise(resolve => { release = resolve; });
  let workspace = { revision: 0, state: { activeSearchId: null, drafts: {} }, viewed: [], recoveredDrafts: [] };
  await mockApi(page, {
    ...(signedIn ? {} : { 'GET /session': guest() }),
    [`GET ${scope}/searches`]: () => ({ items: created ? [search(), museum] : [search()] }),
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
      await held; created = true;
      const { new: draft, ...drafts } = workspace.state.drafts;
      workspace = { ...workspace, revision: workspace.revision + 1, state: { activeSearchId: workspace.state.activeSearchId ?? museum.id, drafts: { ...drafts, [museum.id]: draft ?? museum.query } } };
      return { search: museum };
    },
  });
  await page.goto('/');
  const tabs = page.locator('#search-tabs [role=tab]');
  const library = page.getByRole('tab', { name: 'Library desk', exact: true });
  const fresh = page.getByRole('tab', { name: 'New search', exact: true });
  await expect(library).toHaveAttribute('aria-selected', 'true');
  await expect(tabs).toHaveCount(1);

  await page.locator('#add-search').click();
  await expect(tabs).toHaveText(['Library desk', 'New search']);
  await expect(fresh).toHaveAttribute('aria-selected', 'true');
  await expect(fresh).toHaveCSS('text-decoration-line', 'underline');
  await expect(library).toHaveAttribute('aria-selected', 'false');
  await expect(page.locator('#search-intro .eyebrow')).toHaveText('NEW SEARCH');
  await expect(page.locator('#query')).toBeFocused();
  await page.locator('#query').fill('Museum jobs');

  await library.click();
  await expect(library).toHaveAttribute('aria-selected', 'true');
  await expect(fresh).toHaveAttribute('aria-selected', 'false');
  await expect(page.locator('#query')).toHaveValue('Remote library jobs');
  await fresh.click();
  await expect(fresh).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#query')).toHaveValue('Museum jobs');
  await library.click();
  await page.locator('#add-search').click();
  await expect(tabs).toHaveText(['Library desk', 'New search']);
  await expect(fresh).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#query')).toHaveValue('Museum jobs');

  await page.getByRole('button', { name: 'Delete New search' }).click();
  await expect(tabs).toHaveText(['Library desk']);
  await expect(library).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#delete-search-dialog')).not.toBeVisible();
  await page.locator('#add-search').click();
  await expect(fresh).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#query')).toHaveValue('');

  await page.evaluate(() => {
    const list = document.querySelector('#search-tabs');
    const seen = window.__tabSnapshots = [];
    const record = () => seen.push([...list.querySelectorAll('[role=tab]')].map(tab => tab.textContent));
    new MutationObserver(record).observe(list, { childList: true, subtree: true, characterData: true });
  });
  await page.locator('#query').fill('Museum jobs');
  await page.locator('#job-search button[type=submit]').click();
  await expect(fresh).toHaveAttribute('aria-selected', 'true');
  release();
  await expect(page.getByRole('tab', { name: 'Museum desk', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(tabs).toHaveText(['Library desk', 'Museum desk']);
  await expect(page.locator('#query')).toHaveValue('Museum jobs');
  await expect(page.locator('#search-intro')).toHaveCount(0);
  const snapshots = await page.evaluate(() => window.__tabSnapshots);
  expect(snapshots.length).toBeGreaterThan(0);
  for (const snapshot of snapshots) expect([['Library desk', 'New search'], ['Library desk', 'Museum desk']]).toContainEqual(snapshot);
});
