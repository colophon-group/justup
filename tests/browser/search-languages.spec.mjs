// Browser-only interaction contracts complement the real HTTP/SQLite assembly journey.
import { expect, test } from '@playwright/test';
import { mockApi, search, completed, task, proposal } from './api-fixture.mjs';
const catalogue = { postingLanguages: [{ id: 'de-CH', name: 'Swiss High German' }, { id: 'fr', name: 'French' }, ...['AU', 'BE', 'BW', 'BZ', 'CA', 'DK', 'FI', 'GB', 'GH', 'GY', 'HK', 'IE', 'IL', 'IN', 'JM', 'KE', 'MT', 'MY', 'NG', 'NZ', 'PH', 'SG', 'ZA', 'ZW'].map((region, i) => ({ id: `en-${region}`, name: `English variant ${i}` }))], emptySelection: 'any', selectionOperator: 'or', queryCombination: 'intersection' };
const initial = () => ({ ...search(), options: { followedOnly: true, postingLanguages: ['it'] } });
for (const [locale, label, find] of [['en', 'Posting languages.', 'Find a language'], ['de', 'Sprachen der Stellenanzeigen.', 'Sprache finden'], ['fr', 'Langues des offres.', 'Trouver une langue'], ['it', 'Lingue degli annunci.', 'Cerca una lingua'], ['es', 'Idiomas de las ofertas.', 'Buscar un idioma']]) test(`searchable keyboard selection stays independent from ${locale} interface at mobile width`, async ({ browser }) => {
  const context = await browser.newContext({ locale: `${locale}-CH`, viewport: { width: 375, height: 812 } });
  const page = await context.newPage(); let saved = initial();
  const calls = await mockApi(page, {
    'GET /search-options': catalogue, 'GET /searches': () => ({ items: [saved] }),
    'GET /searches/search-1/results': () => completed([], saved.revision),
    'PATCH /searches/search-1/options': call => { saved = { ...saved, revision: saved.revision + 1, options: { followedOnly: call.body.followedOnly, postingLanguages: call.body.postingLanguages } }; return { search: saved }; },
  });
  await page.goto('/');
  // Exercise a wide fallback when the condensed display face is unavailable.
  if (locale === 'de') await page.addStyleTag({ content: ':root { --display: monospace; }' });
  await expect(page.locator('#posting-languages')).toBeEnabled();
  await page.locator('#query').fill('Exact unsent français text  ');
  await page.locator('#posting-languages').focus(); await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog', { name: label })).toBeVisible();
  await expect(page.getByLabel(find)).toBeVisible();
  // A selected identifier absent from the latest import stays removable.
  await expect(page.locator('#posting-language-choices input[value="it"]')).toBeChecked();
  await page.locator('#posting-language-choices input[value="it"]').uncheck();
  await page.getByLabel(find).fill('de-CH');
  await expect(page.locator('#posting-language-choices input')).toHaveCount(1);
  await page.locator('#posting-language-choices input').focus(); await page.keyboard.press('Space');
  await page.getByLabel(find).fill('English variant');
  for (const box of await page.locator('#posting-language-choices input').all()) await box.check();
  await expect(page.locator('#posting-language-choices input:checked')).toHaveCount(24);
  expect(await page.locator('#posting-language-dialog').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.locator('#posting-language-done').click();
  await expect(page.locator('#posting-language-dialog')).not.toBeVisible();
  await expect(page.locator('#posting-languages')).toBeFocused();
  await expect(page.locator('#query')).toHaveValue('Exact unsent français text  ');
  await expect(page.locator('html')).toHaveAttribute('lang', locale);
  const writes = calls.filter(call => call.key === 'PATCH /searches/search-1/options');
  expect(writes).toHaveLength(1); expect(writes[0].body).toEqual({ expectedRevision: 1, followedOnly: true, postingLanguages: ['de-CH', ...catalogue.postingLanguages.slice(2).map(item => item.id)].sort() });
  expect(calls.filter(call => /^(POST|PATCH) \/searches(?:$|\/search-1$)/.test(call.key))).toHaveLength(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await context.close();
});
test('missing or invalid service semantics disable language selection without inventing success', async ({ page }) => {
  await mockApi(page, { 'GET /searches': { items: [initial()] }, 'GET /searches/search-1/results': completed(), 'GET /search-options': { ...catalogue, selectionOperator: 'and' } });
  await page.goto('/'); await expect(page.locator('#posting-languages')).toBeDisabled();
  await expect(page.locator('#posting-languages-unavailable')).toContainText('unavailable');
});
test('a revision conflict reads canonical options, keeps unsent text and requires explicit reapplication', async ({ page }) => {
  let saved = initial();
  const calls = await mockApi(page, {
    'GET /search-options': catalogue, 'GET /searches': () => ({ items: [saved] }), 'GET /searches/search-1/results': () => completed([], saved.revision),
    'PATCH /searches/search-1/options': call => {
      if (saved.revision === 1) { saved = { ...saved, revision: 2, options: { followedOnly: true, postingLanguages: ['fr'] } }; return { status: 409, body: { error: { code: 'revision_conflict', message: 'Changed elsewhere' } } }; }
      expect(call.body.expectedRevision).toBe(2);
      saved = { ...saved, revision: 3, options: { followedOnly: call.body.followedOnly, postingLanguages: call.body.postingLanguages } }; return { search: saved };
    },
  });
  await page.goto('/'); await expect(page.locator('#posting-languages')).toBeEnabled();
  await page.locator('#query').fill('My still unsent text'); await page.locator('#posting-languages').click();
  await page.locator('#posting-language-choices input[value="de-CH"]').check(); await page.locator('#posting-language-done').click();
  await expect(page.locator('#posting-language-dialog')).toContainText('could not be confirmed');
  await expect(page.locator('#query')).toHaveValue('My still unsent text');
  await expect(page.locator('#posting-language-done')).toBeDisabled();
  await page.locator('#review-posting-languages').click();
  await expect(page.locator('#posting-language-choices input[value="fr"]')).toBeChecked();
  await expect(page.locator('#posting-language-choices input[value="de-CH"]')).not.toBeChecked();
  await page.locator('#posting-language-choices input[value="fr"]').uncheck();
  await page.locator('#posting-language-choices input[value="de-CH"]').check();
  await page.locator('#posting-language-done').click();
  await expect(page.locator('#posting-language-dialog')).not.toBeVisible();
  await expect(page.locator('#query')).toHaveValue('My still unsent text');
  expect(saved.options).toEqual({ followedOnly: true, postingLanguages: ['de-CH'] });
  expect(calls.filter(call => call.key === 'PATCH /searches/search-1/options')).toHaveLength(2);
  expect(calls.filter(call => call.key === 'POST /searches' || call.key === 'PATCH /searches/search-1')).toHaveLength(0);
});

test('unchanged Done preserves an existing clarification without issuing an options write', async ({ page }) => {
  const pending = proposal({ query: 'My clarification draft' });
  const saved = { ...initial(), proposal: pending };
  const calls = await mockApi(page, {
    'GET /search-options': catalogue, 'GET /searches': { items: [saved] }, 'GET /searches/search-1/results': completed(),
    'GET /workspace': { revision: 1, state: { activeSearchId: 'search-1', drafts: { 'search-1': pending.query } }, viewed: [], recoveredDrafts: [] },
  });
  await page.goto('/'); await expect(page.locator('#confirm-search-proposal')).toBeVisible();
  await page.locator('#posting-languages').click(); await page.locator('#posting-language-done').click();
  await expect(page.locator('#posting-language-dialog')).not.toBeVisible();
  await expect(page.locator('#confirm-search-proposal')).toBeVisible();
  await expect(page.locator('#query')).toHaveValue(pending.query);
  expect(calls.filter(call => call.key.endsWith('/options') && call.key.startsWith('PATCH'))).toHaveLength(0);
});
test('unchanged Done leaves the recorded interpretation poll running through completion', async ({ page }) => {
  let finish; const held = new Promise(resolve => { finish = resolve; });
  const saved = { ...initial(), draft: { query: 'My submitted refinement', taskId: 'recorded-task', status: 'pending' } };
  const calls = await mockApi(page, {
    'GET /search-options': catalogue, 'GET /searches': { items: [saved] },
    'GET /searches/search-1/results': call => completed([], Number(call.url.searchParams.get('revision'))),
    'GET /tasks/recorded-task': () => held,
  });
  await page.goto('/'); await expect.poll(() => calls.some(call => call.key === 'GET /tasks/recorded-task')).toBe(true);
  await page.locator('#posting-languages').click(); await page.locator('#posting-language-done').click();
  await expect(page.locator('#posting-language-dialog')).not.toBeVisible();
  finish(task('recorded-task', 'succeeded', { search: { ...saved, draft: undefined, revision: 2, query: saved.draft.query } }));
  await expect(page.locator('#search-status')).toContainText('Search saved.');
  await expect(page.locator('#job-search button[type=submit]')).toBeEnabled();
  await expect(page.locator('#query')).toHaveValue(saved.draft.query);
  expect(calls.filter(call => call.key === 'GET /tasks/recorded-task')).toHaveLength(1);
  expect(calls.filter(call => call.key.endsWith('/options') && call.key.startsWith('PATCH'))).toHaveLength(0);
});

test('a failed changed-options write resumes only the canonically unchanged recorded task and keeps newer text', async ({ page }) => {
  let taskReads = 0, releaseFirst;
  const first = new Promise(resolve => { releaseFirst = resolve; });
  const saved = { ...initial(), draft: { query: 'My submitted refinement', taskId: 'recorded-task', status: 'pending' } };
  const finished = { ...saved, draft: undefined, revision: 2, query: saved.draft.query };
  const calls = await mockApi(page, {
    'GET /search-options': catalogue, 'GET /searches': { items: [saved] },
    'GET /searches/search-1/results': call => completed([], Number(call.url.searchParams.get('revision'))),
    'GET /tasks/recorded-task': () => ++taskReads === 1 ? first : task('recorded-task', 'succeeded', { search: finished }),
    'PATCH /searches/search-1/options': { status: 503, body: { error: { code: 'dependency_unavailable', message: 'Write rejected before commit' } } },
  });
  await page.goto('/'); await expect.poll(() => taskReads).toBe(1);
  const newer = 'My newer unsent draft  '; await page.locator('#query').fill(newer);
  await page.locator('#posting-languages').click();
  await page.locator('#posting-language-choices input[value="fr"]').check();
  await page.locator('#posting-language-done').click();
  await expect(page.locator('#posting-language-dialog')).toContainText('could not be confirmed');
  await expect.poll(() => taskReads).toBe(2);
  await expect(page.locator('#search-status')).toContainText('Search saved.');
  await expect(page.locator('#query')).toHaveValue(newer);
  expect(calls.filter(call => call.key === 'PATCH /searches/search-1/options')).toHaveLength(1);
  expect(calls.filter(call => call.key === 'POST /searches' || call.key === 'PATCH /searches/search-1')).toHaveLength(0);
  releaseFirst(task('recorded-task', 'succeeded', { search: finished }));
});
test('a committed options revision never revives the invalidated recorded task after a lost acknowledgement', async ({ page }) => {
  let releaseFirst;
  const first = new Promise(resolve => { releaseFirst = resolve; });
  let saved = { ...initial(), draft: { query: 'My submitted refinement', taskId: 'recorded-task', status: 'pending' } };
  const calls = await mockApi(page, {
    'GET /search-options': catalogue, 'GET /searches': () => ({ items: [saved] }),
    'GET /searches/search-1/results': call => completed([], Number(call.url.searchParams.get('revision'))),
    'GET /tasks/recorded-task': () => first,
    'PATCH /searches/search-1/options': call => {
      saved = { ...saved, revision: 2, options: { followedOnly: true, postingLanguages: call.body.postingLanguages }, draft: { ...saved.draft, taskId: null, status: 'interrupted' } };
      return { abort: true };
    },
  });
  await page.goto('/'); await expect.poll(() => calls.filter(call => call.key === 'GET /tasks/recorded-task').length).toBe(1);
  const newer = 'My newer unsent draft  '; await page.locator('#query').fill(newer);
  await page.locator('#posting-languages').click(); await page.locator('#posting-language-choices input[value="fr"]').check();
  await page.locator('#posting-language-done').click();
  await expect(page.locator('#posting-language-dialog')).toContainText('could not be confirmed');
  await page.locator('#review-posting-languages').click();
  await expect(page.locator('#posting-language-choices input[value="fr"]')).toBeChecked();
  await expect(page.locator('#query')).toHaveValue(newer);
  expect(calls.filter(call => call.key === 'GET /tasks/recorded-task')).toHaveLength(1);
  expect(calls.filter(call => call.key === 'POST /searches' || call.key === 'PATCH /searches/search-1')).toHaveLength(0);
  releaseFirst(task('recorded-task', 'succeeded', { search: { ...initial(), revision: 2, query: 'My submitted refinement' } }));
});

for (const newer of [false, true]) test(`failed options recovery ${newer ? 'does not show an older proposal over newer text' : 'shows a proposal completed while the poll was cancelled'}`, async ({ page }) => {
  let releaseFirst;
  const first = new Promise(resolve => { releaseFirst = resolve; });
  const pending = proposal({ query: 'My submitted refinement' });
  let saved = { ...initial(), draft: { query: pending.query, taskId: 'recorded-task', status: 'pending' } };
  const calls = await mockApi(page, {
    'GET /search-options': catalogue, 'GET /searches': () => ({ items: [saved] }), 'GET /searches/search-1/results': completed(),
    'GET /tasks/recorded-task': () => first,
    'PATCH /searches/search-1/options': () => {
      saved = { ...saved, proposal: pending };
      return { status: 503, body: { error: { code: 'dependency_unavailable', message: 'Write rejected before commit' } } };
    },
  });
  await page.goto('/'); await expect.poll(() => calls.filter(call => call.key === 'GET /tasks/recorded-task').length).toBe(1);
  const text = newer ? 'My newer unsent draft  ' : pending.query;
  if (newer) await page.locator('#query').fill(text);
  await page.locator('#posting-languages').click(); await page.locator('#posting-language-choices input[value="fr"]').check(); await page.locator('#posting-language-done').click();
  await expect(page.locator('#posting-language-dialog')).toContainText('could not be confirmed');
  if (newer) await expect(page.locator('#confirm-search-proposal')).toHaveCount(0);
  else await expect(page.locator('#confirm-search-proposal')).toBeAttached();
  await expect(page.locator('#query')).toHaveValue(text);
  expect(calls.filter(call => call.key === 'GET /tasks/recorded-task')).toHaveLength(1);
  expect(calls.filter(call => call.key === 'POST /searches' || call.key === 'PATCH /searches/search-1')).toHaveLength(0);
  releaseFirst(task('recorded-task', 'warning', { proposal: pending }));
  await page.keyboard.press('Escape');
  if (newer) await expect(page.locator('#confirm-search-proposal')).toHaveCount(0);
  else await expect(page.locator('#confirm-search-proposal')).toBeVisible();
  await expect(page.locator('#query')).toHaveValue(text);
});

test('an unavailable catalogue leaves ordinary default-language search on the optional-options contract', async ({ page }) => {
  const calls = await mockApi(page, {
    'GET /visitor/search-options': { status: 503, body: { error: { code: 'dependency_unavailable', message: 'Options unavailable' } } },
    'GET /search-options': { status: 503, body: { error: { code: 'dependency_unavailable', message: 'Options unavailable' } } },
    'POST /searches': call => {
      expect(Object.keys(call.body).sort()).toEqual(['query', 'requestKey']);
      return { search: search() };
    },
    'GET /searches/search-1/results': completed(),
  });
  await page.goto('/'); await expect(page.locator('#posting-languages')).toBeDisabled();
  await page.locator('#query').fill('Remote library jobs'); await page.locator('#job-search button[type=submit]').click();
  await expect(page.getByRole('tab', { name: 'Library desk', exact: true })).toBeVisible();
  expect(calls.filter(call => call.key === 'POST /searches')).toHaveLength(1);
  expect(calls.filter(call => call.key === 'PATCH /searches/search-1/options')).toHaveLength(0);
});

for (const [width, height] of [[1411, 900], [390, 844]]) test(`the dialog chooses, removes by chip, pages and searches the catalogue, and clears to any language at ${width}px`, async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width, height } });
  const page = await context.newPage(); let saved = { ...search(), options: { followedOnly: false, postingLanguages: [] } };
  const calls = await mockApi(page, {
    'GET /search-options': catalogue, 'GET /searches': () => ({ items: [saved] }),
    'GET /searches/search-1/results': () => completed([], saved.revision),
    'PATCH /searches/search-1/options': call => { saved = { ...saved, revision: saved.revision + 1, options: { followedOnly: call.body.followedOnly, postingLanguages: call.body.postingLanguages } }; return { search: saved }; },
  });
  const chunks = []; page.on('request', request => { if (request.url().includes('language-catalogue')) chunks.push(request.url()); });
  await page.goto('/'); const opener = page.locator('#posting-languages'); await expect(opener).toBeEnabled();
  await opener.click();
  const dialog = page.getByRole('dialog', { name: 'Posting languages.' });
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('.eyebrow')).toHaveText('Your edition');
  await expect(dialog.locator('#posting-language-help')).toHaveText('Choose as many as you like. A posting only needs to match one.');
  await expect(page.locator('#posting-language-find')).toBeFocused();
  await expect(page.locator('#posting-language-any')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#posting-language-count')).toHaveText('0 selected');
  // Languages seen in postings come first; the catalogue waits for Show more or a search.
  const boxes = page.locator('#posting-language-choices input');
  await expect(boxes).toHaveCount(catalogue.postingLanguages.length); await expect(boxes.first()).toHaveValue('fr');
  expect(chunks).toHaveLength(0);
  await dialog.getByRole('checkbox', { name: 'French', exact: true }).check();
  await dialog.getByRole('checkbox', { name: 'Swiss High German', exact: true }).check();
  await expect(page.locator('#posting-language-count')).toHaveText('2 selected');
  await expect(page.locator('#posting-language-any')).toHaveAttribute('aria-pressed', 'false');
  await dialog.getByRole('button', { name: 'Remove language: French' }).click();
  await expect(page.locator('#posting-language-find')).toBeFocused();
  await expect(dialog.getByRole('checkbox', { name: 'French', exact: true })).not.toBeChecked();
  await expect(page.locator('.posting-language-chip')).toHaveText(['Swiss High German×']);
  await expect(page.locator('#posting-language-count')).toHaveText('1 selected');
  await page.locator('#posting-language-more').click();
  await expect(boxes).toHaveCount(catalogue.postingLanguages.length + 60);
  await expect(boxes.nth(catalogue.postingLanguages.length)).toBeFocused();
  expect(chunks).toHaveLength(1);
  await page.locator('#posting-language-find').fill('schwiizertüütsch');
  await expect(boxes).toHaveCount(1);
  // ISO 639-2 codes find a language but are never sent.
  await page.locator('#posting-language-find').fill('dut');
  await expect(boxes.first()).toHaveValue('nl');
  await page.locator('#posting-language-find').fill('Swiss German');
  await expect(boxes.first()).toHaveValue('gsw');
  await dialog.getByRole('checkbox', { name: 'Swiss German', exact: true }).check();
  await expect(page.locator('#posting-language-count')).toHaveText('2 selected');
  expect(await page.locator('#posting-language-dialog').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  // As in the mockup, the list is capped near a third of the viewport height at every width.
  const list = await page.locator('#posting-language-list').boundingBox();
  expect(list.height).toBeLessThanOrEqual(height * (width <= 720 ? 0.3 : 0.31) + 1);
  await page.locator('#posting-language-done').click();
  await expect(dialog).not.toBeVisible(); await expect(opener).toBeFocused();
  const writes = () => calls.filter(call => call.key === 'PATCH /searches/search-1/options').map(call => call.body);
  expect(writes()).toEqual([{ expectedRevision: 1, followedOnly: false, postingLanguages: ['de-CH', 'gsw'] }]);
  await expect(opener).toHaveAttribute('aria-label', 'Posting languages: Swiss High German, Swiss German');
  await opener.click();
  await expect(page.locator('.posting-language-chip')).toHaveCount(2);
  await page.locator('#posting-language-any').click();
  await expect(page.locator('.posting-language-chip')).toHaveCount(0);
  await expect(page.locator('#posting-language-any')).toHaveAttribute('aria-pressed', 'true');
  await page.locator('#posting-language-done').click();
  await expect(dialog).not.toBeVisible();
  expect(writes()[1]).toEqual({ expectedRevision: 2, followedOnly: false, postingLanguages: [] });
  await expect(opener).toHaveAttribute('aria-label', 'Posting languages: Any language');
  await context.close();
});
