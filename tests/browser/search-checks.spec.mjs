// A search check belongs to its search: it goes on, ends or asks its question
// whatever tab, page or connection the reader had meanwhile.
import { expect, test } from '@playwright/test';
import { completed, mockApi, proposal, search, session, task } from './api-fixture.mjs';

const garden = { ...search(1, 'Garden jobs'), id: 'search-2', title: 'Garden desk' };
const tab = (page, name) => page.getByRole('tab', { name, exact: true });
const status = page => page.locator('#search-status');
const submitButton = page => page.locator('#job-search button[type=submit]');
const EDITED = 'Library jobs with visa support';
// The stored searches are shown first: a text typed before that belongs to a new search.
const submit = async page => { await expect(tab(page, 'Library desk')).toHaveAttribute('aria-selected', 'true'); await page.locator('#query').fill(EDITED); await submitButton(page).click(); };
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

test('text typed while the stored searches arrive never joins the stored text', async ({ page }) => {
  await twoSearches(page, task('check'));
  // Selects and focuses the field right after the page has taken over the stored workspace, before anything else can run.
  await page.addInitScript(() => {
    const send = window.fetch; let listed; const list = new Promise(resolve => { listed = resolve; });
    window.fetch = async (...request) => {
      const response = await send(...request), path = String(request[0]), json = response.json.bind(response);
      if (path.endsWith('/searches')) response.json = async () => { const value = await json(); setTimeout(listed, 50); return value; };
      if (path.endsWith('/workspace')) response.json = async () => {
        const value = await json(); await list;
        void (async () => { for (let turn = 0; turn < 500; turn++) await null; const field = document.querySelector('#query'); field.select(); field.focus(); window.focusedField = true; })();
        return value;
      };
      return response;
    };
  });
  await page.goto('/'); await page.waitForFunction(() => window.focusedField); await expect(tab(page, 'Library desk')).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.insertText(EDITED); await expect(page.locator('#query')).toHaveValue(EDITED);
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

test('leaving the tab before the submission is answered does not lose its check', async ({ page }) => {
  let answer; const held = new Promise(resolve => { answer = resolve; });
  const calls = await twoSearches(page, () => task('check', 'succeeded', { search: search(2, EDITED) }), {
    'PATCH /searches/search-1': async () => { await held; return { search: search(), task: task('check') }; },
  });
  await page.goto('/'); await submit(page); await expect.poll(() => calls.some(call => call.key === 'PATCH /searches/search-1')).toBe(true);
  await tab(page, 'Garden desk').click(); await expect(page.locator('#query')).toHaveValue('Garden jobs');
  const answered = page.waitForResponse(response => response.request().method() === 'PATCH' && response.url().endsWith('/searches/search-1'));
  answer(); await answered; await expect(tab(page, 'Garden desk')).toHaveAttribute('aria-selected', 'true'); await expect(status(page)).toHaveText('');
  await tab(page, 'Library desk').click(); await expect(status(page)).toContainText('Search saved.');
  expect(calls.filter(call => call.key === 'PATCH /searches/search-1')).toHaveLength(1);
});

for (const place of ['a saved search', 'a new search']) test(`a submission from ${place} that fails after its tab was left says so on return`, async ({ page }) => {
  let answer, sent = 0; const held = new Promise(resolve => { answer = resolve; }), created = place === 'a new search', key = created ? 'POST /searches' : 'PATCH /searches/search-1';
  await twoSearches(page, task('check'), { [key]: async () => { if (++sent === 1) await held; return { status: 429, body: { error: { code: 'task_limit', message: 'The task limit has been reached.' } } }; } });
  await page.goto('/'); await expect(tab(page, 'Library desk')).toBeVisible();
  if (created) await page.getByRole('button', { name: '+ New search' }).click();
  await page.locator('#query').fill(EDITED); await submitButton(page).click(); await expect.poll(() => sent).toBe(1);
  const open = () => created ? page.getByRole('tab').last().click() : tab(page, 'Library desk').click();
  await tab(page, 'Garden desk').click(); const answered = page.waitForResponse(response => response.status() === 429); answer(); await answered;
  await expect(status(page)).toHaveText(''); await open();
  await expect(page.locator('#query')).toHaveValue(EDITED); await expect(status(page)).toContainText('The task limit has been reached.');
  await page.locator('#query').fill(`${EDITED} in Bern`); await tab(page, 'Garden desk').click(); await open();
  await expect(page.locator('#query')).toHaveValue(`${EDITED} in Bern`); await expect(status(page)).toHaveText('');
});

test('a check that an update ended says that the text can be sent again', async ({ page }) => {
  await twoSearches(page, { ...task('check', 'failed'), error: { code: 'task_interrupted', message: 'This task could not finish.', retryable: false } });
  await page.goto('/'); await submit(page);
  await expect(status(page)).toContainText('Submit this text when you want to try again.'); await expect(submitButton(page)).toBeEnabled();
});

test('a check that was given up is read again when its tab is opened again', async ({ page }) => {
  await page.clock.install(); let down = true;
  const calls = await twoSearches(page, () => down ? { status: 503, body: { error: { code: 'unavailable', message: 'The service could not complete this request.' } } }
    : task('check', 'succeeded', { search: search(2, EDITED) }));
  // The page's own request limit runs on the same clock, so time moves on only while no read is unanswered.
  await page.addInitScript(() => { const send = window.fetch; window.unanswered = 0;
    window.fetch = async (...request) => { const read = String(request[0]).endsWith('/tasks/check'); if (read) window.unanswered++; try { return await send(...request); } finally { if (read) window.unanswered--; } }; });
  const answered = () => expect.poll(() => page.evaluate(() => window.unanswered)).toBe(0);
  await page.goto('/'); await submit(page); await expect.poll(() => reads(calls)).toBe(1); await answered();
  for (let step = 0; step < 30 && reads(calls) < 7; step++) { await page.clock.fastForward(31_000); await answered(); }
  expect(reads(calls)).toBe(7);
  await expect(status(page)).toContainText('could not complete this request');
  down = false; await tab(page, 'Garden desk').click(); await tab(page, 'Library desk').click();
  await expect(status(page)).toContainText('Search saved.'); expect(calls.filter(call => call.key === 'PATCH /searches/search-1')).toHaveLength(1);
});

test('two running checks each end in their own tab', async ({ page }) => {
  const finished = new Set(), second = 'Garden jobs in winter';
  const calls = await twoSearches(page, () => finished.has('check') ? task('check', 'succeeded', { search: search(2, EDITED) }) : task('check'), {
    'PATCH /searches/search-2': { search: garden, task: task('other-check') },
    'GET /tasks/other-check': () => finished.has('other-check') ? task('other-check', 'succeeded', { search: { ...garden, revision: 2, query: second } }) : task('other-check'),
    'GET /searches/search-2/results': call => completed([], Number(call.url.searchParams.get('revision')), 'search-2'),
  });
  await page.goto('/'); await submit(page); await expect.poll(() => reads(calls)).toBeGreaterThan(0);
  await tab(page, 'Garden desk').click(); await page.locator('#query').fill(second); await submitButton(page).click();
  await expect.poll(() => calls.some(call => call.key === 'GET /tasks/other-check')).toBe(true);
  finished.add('check').add('other-check');
  await expect(status(page)).toContainText('Search saved.'); await expect(page.locator('#query')).toHaveValue(second);
  await tab(page, 'Library desk').click(); await expect(status(page)).toContainText('Search saved.'); await expect(page.locator('#query')).toHaveValue(EDITED);
  expect(calls.filter(call => call.key.startsWith('PATCH /searches/'))).toHaveLength(2);
});

test('the same text can be a new search again after its first check was resumed', async ({ page }) => {
  const text = 'Archive jobs', created = []; let finished = false;
  const made = (id, revision) => ({ ...search(revision, text), id, title: `Archive ${id}` });
  const calls = await twoSearches(page, task('check'), {
    'GET /searches': () => ({ items: [search(), garden, ...created] }),
    'POST /searches': () => { const id = `made-${created.length + 1}`; created.push({ ...made(id, 0), status: 'pending', draft: { query: text, taskId: `task-${id}` } }); return { search: created.at(-1), task: task(`task-${id}`) }; },
    ...Object.fromEntries(['made-1', 'made-2'].flatMap(id => [
      [`GET /tasks/task-${id}`, () => finished ? task(`task-${id}`, 'succeeded', { search: made(id, 1) }) : task(`task-${id}`)],
      [`GET /searches/${id}/results`, completed([], 1, id)],
    ])),
  });
  const create = async () => { await page.getByRole('button', { name: '+ New search' }).click(); await page.locator('#query').fill(text); await submitButton(page).click(); };
  await page.goto('/'); await expect(tab(page, 'Library desk')).toBeVisible(); await create();
  await expect.poll(() => calls.some(call => call.key === 'GET /tasks/task-made-1')).toBe(true);
  await tab(page, 'Garden desk').click(); finished = true; await tab(page, 'Archive made-1').click(); await expect(status(page)).toContainText('Search saved.');
  await create(); await expect(tab(page, 'Archive made-2')).toHaveAttribute('aria-selected', 'true'); await expect(status(page)).toContainText('Search saved.');
  expect(calls.filter(call => call.key === 'POST /searches')).toHaveLength(2); await expect(page.getByRole('tab')).toHaveText(['Library desk', 'Garden desk', 'Archive made-1', 'Archive made-2']);
});

test('a check whose search was changed elsewhere ends and shows the stored search', async ({ page }) => {
  let moved = false;
  const calls = await twoSearches(page, () => { moved = true; return { ...task('check', 'succeeded'), result: null }; }, {
    'GET /searches': () => ({ items: [moved ? search(3, 'Library jobs in Bern') : search(), garden] }),
  });
  await page.goto('/'); await submit(page);
  await expect(submitButton(page)).toHaveText(/Search/); await expect(page.locator('#query')).toHaveValue(EDITED);
  await expect.poll(() => calls.some(call => call.key === 'GET /searches/search-1/results' && call.url.searchParams.get('revision') === '3')).toBe(true);
  await expect(status(page)).not.toContainText('contract'); expect(reads(calls)).toBe(1);
});
