// The offer to reload an open page of another release, and the reader's text before it.
import { expect, test } from '@playwright/test';
import { completed, job, mockApi, search, session } from './api-fixture.mjs';
import { fullCompanyReport } from './company-report-fixture.mjs';
const OLD = 'a'.repeat(40), NEW = 'b'.repeat(40), notice = page => page.locator('#release-notice'), reload = page => notice(page).getByRole('button', { name: 'Reload' });
const sentence = 'Justup was updated while this page was open, so please reload it.', updated = 'Justup was updated while this page was open.';
const copy = `${updated} The text below may not be saved. Copy it before you reload.`, lost = 'Text or choices that are not saved may be lost when you reload.';
const kept = scope => scope.getByRole('textbox', { name: 'Your unsaved text' });
// A page of commit OLD whose results come from commit NEW. `results` and `site` may change while it is open.
async function open(page, handlers = {}) {
  const state = { results: {}, site: NEW, documents: 0 };
  await page.route(url => ['/', '/companies/library'].includes(url.pathname), async route => {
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
  // The new row waits until its place in the list is in view.
  await expect.poll(async () => { await page.locator('#feed-tail').evaluate(element => element.scrollIntoView({ block: 'center', behavior: 'instant' })); return page.locator('[data-job="job-2"]').count(); }).toBe(1); await expect(notice(page)).toBeEmpty();
});
test('text that cannot be saved holds the reload until the reader presses again', async ({ page }) => {
  const { state } = await open(page, { 'GET /session': session(), 'PATCH /workspace': { status: 503, body: { error: { code: 'unavailable', message: 'Unavailable.' } } } }); await page.goto('/');
  await expect(notice(page)).toContainText(sentence); await page.locator('#query').fill('Nurse in Bern');
  await reload(page).click(); await expect(notice(page)).toContainText(copy); await expect(kept(notice(page))).toHaveValue('Nurse in Bern');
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
  await expect(kept(notice(page))).toHaveValue('A small foundry'); expect(state.documents).toBe(1);
});
for (const deleted of [true, false]) test(`a saved draft that another tab ${deleted ? 'deleted with its search' : 'replaced'} holds the reload`, async ({ page }) => {
  const saved = { revision: 1, state: { activeSearchId: 'search-1', drafts: { 'search-1': 'Previously saved edit' } }, viewed: [], recoveredDrafts: [] };
  let other = false; const second = { ...search(), id: 'search-2', title: 'Museum desk', query: 'Museum jobs' };
  const remote = { ...saved, revision: 2, state: deleted ? { activeSearchId: null, drafts: {} } : { activeSearchId: 'search-1', drafts: { 'search-1': 'Changed in another tab', 'search-2': 'Museum jobs in Basel' } } };
  const { state } = await open(page, { 'GET /workspace': () => other ? remote : saved, 'GET /searches': () => ({ items: other && deleted ? [second] : [search(), second] }),
    'PATCH /workspace': () => ({ status: 409, body: { error: { code: 'revision_conflict', message: 'Workspace changed.' } } }) });
  await page.goto('/'); await expect(page.locator('#query')).toHaveValue('Previously saved edit'); await expect(notice(page)).toContainText(sentence);
  // The first draft was saved before. Another tab changing it alone asks nothing, so there both change the second one too.
  await page.getByRole('tab', { name: 'Museum desk' }).click(); if (!deleted) await page.locator('#query').fill('Museum jobs in Bern');
  other = true; await expect(page.locator('#workspace-conflict')).toBeVisible({ timeout: 15_000 });
  await reload(page).click(); await expect(notice(page)).toContainText(copy); await expect(kept(notice(page))).toHaveValue(deleted ? 'Previously saved edit' : 'Previously saved edit\n\nMuseum jobs in Bern'); expect(state.documents).toBe(1);
});
for (const hidden of [false, true]) test(`text typed before the session became unreadable ${hidden ? 'is only mentioned when it may belong to someone else' : 'can still be selected and copied'}`, async ({ page }) => {
  let unreadable = false;
  const { state } = await open(page); state.results = completed();
  await page.route('**/api/v1/session', route => unreadable ? route.fulfill({ contentType: 'application/json', headers: { 'X-Justup-Release': NEW }, body: '{}' }) : route.fallback());
  await page.goto('/#request'); await page.locator('#request-query').fill('A small foundry');
  unreadable = true;
  await page.evaluate(hidden => hidden ? window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })) : document.dispatchEvent(new Event('visibilitychange')), hidden);
  await expect(notice(page)).toContainText(sentence); await expect(page.locator('#session-private-surfaces')).toHaveAttribute('inert', '');
  await reload(page).click();
  if (hidden) { await expect(notice(page)).toContainText(`${updated} ${lost}`); await expect(kept(notice(page))).toHaveCount(0); await expect(notice(page)).not.toContainText('foundry'); }
  else {
    await expect(notice(page)).toContainText(copy); const text = kept(notice(page)); await expect(text).toHaveValue('A small foundry');
    await expect(text).not.toBeEditable(); await text.focus(); await page.keyboard.press('ControlOrMeta+a');
    expect(await text.evaluate(node => node.value.slice(node.selectionStart, node.selectionEnd))).toBe('A small foundry');
  }
  expect(state.documents).toBe(1); await reload(page).click(); await expect.poll(() => state.documents).toBe(2);
});
test('the notice returns to the offer once the text is saved, and says while it is saving', async ({ page }) => {
  let refuse = true, release; const { state } = await open(page, { 'PATCH /workspace': async () => { if (refuse) return { status: 503, body: { error: { code: 'unavailable', message: 'Unavailable.' } } }; await new Promise(resolve => { release = resolve; }); return undefined; } });
  await page.goto('/'); await expect(notice(page)).toContainText(sentence); await page.locator('#query').fill('Nurse in Bern');
  await reload(page).click(); await expect(notice(page)).toContainText(copy);
  refuse = false; await page.locator('#query').fill('Nurse in Basel'); await expect(kept(notice(page))).toHaveValue('Nurse in Basel');
  await expect.poll(() => typeof release).toBe('function'); release(); await expect(notice(page)).toContainText(sentence); await expect(kept(notice(page))).toHaveCount(0);
  release = undefined; await page.locator('#query').fill('Nurse in Bern'); await reload(page).click();
  await expect(notice(page).getByRole('button', { name: 'Saving…' })).toBeVisible(); await expect.poll(() => typeof release).toBe('function'); release();
  await expect.poll(() => state.documents).toBe(2);
});
test('languages ticked in the dialog are mentioned before a reload', async ({ page }) => {
  const { state } = await open(page); await page.goto('/'); await expect(notice(page)).toContainText(sentence);
  await page.locator('#posting-languages').click(); const dialog = page.locator('#posting-language-dialog');
  await dialog.getByRole('checkbox').first().check(); await dialog.getByRole('button', { name: 'Reload' }).click();
  await expect(dialog).toContainText(`${updated} ${lost}`); expect(state.documents).toBe(1);
});
for (const stored of [true, false]) test(`opened positions that could not be stored ${stored ? 'are all stored before the reload' : 'are mentioned before the reload'}`, async ({ page, context }) => {
  // More than one save sends at once.
  const jobs = [1, 2, 3, 4, 5, 6, 7].map(job), kept = new Set(); let refuse = true;
  await context.route('https://employer.test/**', route => route.fulfill({ contentType: 'text/html', body: '<title>Employer source fixture</title>' }));
  const base = session(), { state } = await open(page, { 'GET /session': { ...base, capabilities: { ...base.capabilities, viewed: true } },
    'POST /viewed': call => { if (refuse) return { status: 503, body: { error: { code: 'unavailable', message: 'Unavailable.' } } }; kept.add(call.body.jobId); return { viewed: true }; } });
  state.results = completed(jobs); await page.goto('/');
  for (const { id } of jobs) {
    const row = page.locator(`#feed [data-job="${id}"]`); await row.scrollIntoViewIfNeeded();
    const opened = page.waitForEvent('popup'); await row.locator('.posting-link').click(); await (await opened).close(); await page.bringToFront(); await expect(row).toHaveClass(/viewed/);
  }
  await expect(page.locator('#workspace-sync-status')).toContainText('not synced yet');
  state.results = {}; await page.locator('#refresh-results').click(); await expect(notice(page)).toContainText(sentence);
  expect(kept.size).toBe(0); refuse = !stored; await reload(page).click();
  if (stored) { await expect.poll(() => state.documents).toBe(2); expect(kept.size).toBe(7); return; }
  await expect(notice(page)).toContainText(`${updated} ${lost}`); expect(state.documents).toBe(1);
  await reload(page).click(); await expect.poll(() => state.documents).toBe(2);
});
for (const drafted of [false, true]) test(`a position opened without a workspace ${drafted ? 'is stored with the first draft before the reload' : 'does not hold the reload'}`, async ({ page, context }) => {
  let readable = false; const guest = session({ user: null, visitor: null, capabilities: { search: true, visitorSearch: true, viewed: true } });
  await context.route('https://employer.test/**', route => route.fulfill({ contentType: 'text/html', body: '<title>Employer source fixture</title>' }));
  const { state, calls } = await open(page, { 'GET /session': guest, 'GET /companies/library/report': fullCompanyReport('library'),
    'GET /companies/library/positions': () => readable ? { items: [{ ...job(1), firstObserved: '2026-10-29T08:00:00.000Z' }], continuation: { state: 'exhausted', cursor: null } } : { headers: { 'X-Justup-Release': NEW }, body: {} } });
  await page.goto('/companies/library#positions'); await expect(notice(page)).toContainText(sentence);
  readable = true; await page.locator('#positions').getByRole('button', { name: 'Try again' }).click();
  const row = page.locator('#positions [data-job="job-1"]'), opened = page.waitForEvent('popup');
  await row.locator('.posting-link').click(); await (await opened).close(); await page.bringToFront(); await expect(row).toHaveClass(/viewed/);
  const sent = () => calls.filter(call => ['POST /visitor/viewed', 'PATCH /visitor/workspace'].includes(call.key)).map(call => call.body.jobId ?? call.body.drafts.new);
  expect(sent()).toEqual([]);
  if (drafted) {
    await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Positions', exact: true }).click();
    await page.locator('#query').fill('Nurse in Bern');
  }
  await reload(page).click(); await expect.poll(() => state.documents).toBe(2);
  expect(sent()).toEqual(drafted ? ['Nurse in Bern', 'job-1'] : []);
});
test('at phone width the notice covers neither the control in focus nor the end of a dialog', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { state } = await open(page); await page.goto('/'); await expect(notice(page)).toContainText(sentence); state.results = completed();
  const uncovered = (scope, edge) => scope.evaluate((node, edge) => {
    const notice = (node.closest('dialog') ?? document).querySelector('.release-notice').getBoundingClientRect(), box = node.getBoundingClientRect();
    return edge === 'top' ? box.top >= notice.bottom : box.bottom <= notice.top || box.top >= notice.bottom;
  }, edge);
  // From the foot of the page back up, every control stops below the notice.
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight)); await page.locator('.policy-footer a').last().focus();
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press('Shift+Tab'); const focused = page.locator(':focus');
    if (await focused.evaluate(node => !!node.closest('#main') && !node.closest('.page-notices'))) expect(await uncovered(focused, 'top')).toBe(true);
  }
  await page.getByRole('button', { name: 'Settings', exact: true }).click(); const dialog = page.locator('#settings-dialog'); await expect(dialog).toContainText(sentence);
  for (let i = 0; i < 8; i++) { await page.keyboard.press('Tab'); const focused = page.locator('#settings-dialog :focus'); if (await focused.count() && !await focused.evaluate(node => !!node.closest('.release-notice'))) expect(await uncovered(focused, 'bottom')).toBe(true); }
});
test('on a small phone the notice leaves the language dialog usable, also while it shows unsaved text', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 664 });
  const { state } = await open(page, { 'PATCH /workspace': { status: 503, body: { error: { code: 'unavailable', message: 'Unavailable.' } } } });
  await page.goto('/'); await expect(notice(page)).toContainText(sentence); await page.locator('#query').fill('Nurse in Bern');
  await page.locator('#posting-languages').click();
  const dialog = page.locator('#posting-language-dialog'), done = dialog.locator('#posting-language-done'), cancel = dialog.getByRole('button', { name: 'Cancel', exact: true });
  await dialog.getByRole('checkbox').first().check();
  // Scrolled by the reader: focus would move the dialog even where it cannot be scrolled by hand.
  const scrollDown = async () => { await dialog.getByRole('heading', { level: 2 }).hover(); await page.mouse.wheel(0, 2000); };
  const uncovered = control => expect.poll(() => control.evaluate(node => { const box = node.getBoundingClientRect(); return node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)); })).toBe(true);
  await scrollDown();
  for (const control of [cancel, done]) await uncovered(control);
  await dialog.getByRole('button', { name: 'Reload' }).click(); await expect(kept(dialog)).toHaveValue('Nurse in Bern'); expect(state.documents).toBe(1);
  await scrollDown(); for (const control of [cancel, done]) await uncovered(control);
  await done.click({ trial: true }); await cancel.click(); await expect(dialog).toBeHidden();
});
test('on a low screen the notice scrolls away with the page', async ({ page }) => {
  await page.setViewportSize({ width: 844, height: 390 });
  await open(page); await page.goto('/'); await expect(notice(page)).toContainText(sentence);
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight)); await expect(notice(page)).not.toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.style.scrollPaddingTop)).toBe('');
});
