// Pressing a control that then goes away leaves the focus on something visible.
import { expect, test } from '@playwright/test';
import { company, completed, job, mockApi, search, session } from './api-fixture.mjs';
import { signInWithCode } from './sign-in.mjs';

const unavailable = { status: 503, body: { error: { code: 'unavailable', message: 'Unavailable.' } } };
const signedOut = () => session({ user: null });
const hold = () => { let release; const held = new Promise(resolve => { release = resolve; }); return { held, release }; };
const press = async control => { await control.focus(); await control.press('Enter'); };

test('after signing in from the top bar the account button has the focus', async ({ page }) => {
  let signedIn = false;
  await mockApi(page, { 'GET /session': () => signedIn ? session() : signedOut(), 'POST /auth/code': { requested: true },
    'POST /auth/session': () => { signedIn = true; return session(); } });
  await page.goto('/');
  await press(page.locator('#header-sign-in'));
  await signInWithCode(page);
  await expect(page.locator('#header-sign-in')).toHaveCount(0);
  await expect(page.locator('#account-open')).toBeFocused();
});

test('after signing in from the request form its button keeps the focus', async ({ page }) => {
  let signedIn = false;
  await mockApi(page, { 'GET /session': () => signedIn ? session() : signedOut(), 'POST /auth/code': { requested: true },
    'POST /auth/session': () => { signedIn = true; return session(); } });
  await page.goto('/#request');
  await page.locator('#request-query').fill('Fjord Energy');
  await press(page.getByRole('button', { name: 'Find company' }));
  await signInWithCode(page);
  await expect(page.locator('#sign-in-dialog')).toBeHidden();
  await expect(page.getByRole('button', { name: 'Find company' })).toBeFocused();
  await expect(page.locator('#request-query')).toHaveValue('Fjord Energy');
});

test('Reconnect keeps the focus while it works and when it fails, and gives it to the page when it succeeds', async ({ page }) => {
  let attempt = null, down = false;
  await mockApi(page, { 'GET /session': async () => { if (attempt) await attempt.held; return down ? { abort: true } : signedOut(); } });
  await page.goto('/');
  await expect(page.locator('#live-label')).toHaveText('LIVE EDITION');
  down = true;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  const reconnect = page.locator('#retry-session');
  await expect(reconnect).toBeVisible();
  for (const fails of [true, false]) {
    attempt = hold(); down = fails;
    await press(reconnect);
    await expect(reconnect).toHaveAttribute('aria-disabled', 'true');
    await expect(reconnect).toBeFocused();
    attempt.release();
    if (fails) { await expect(reconnect).toHaveAttribute('aria-disabled', 'false'); await expect(reconnect).toBeFocused(); }
  }
  await expect(page.locator('#service-notice')).toBeHidden();
  await expect(page.locator('#main')).toBeFocused();
});

test('View positions and Try again give the focus to the list of positions', async ({ page }) => {
  let reads = 0, answer = hold();
  await mockApi(page, { 'GET /session': signedOut(),
    'GET /companies/library/positions': async () => { reads++; await answer.held; return reads === 1 ? unavailable : { items: [job(1)], continuation: { state: 'exhausted', cursor: null } }; } });
  await page.goto('/companies/library');
  const section = page.locator('#positions');
  for (const name of ['View positions', 'Try again']) {
    await press(section.getByRole('button', { name }));
    await expect(section.getByRole('button')).toHaveCount(0);
    await expect(section).toBeFocused();
    answer.release();
    if (name === 'View positions') { await expect(section.getByRole('button', { name: 'Try again' })).toBeVisible(); answer = hold(); }
  }
  await expect(section.locator('[data-job]')).toHaveCount(1);
  await expect(section).toBeFocused();
});

test('the request page opened by a link takes the focus like any other page', async ({ page }) => {
  await mockApi(page, { 'GET /session': signedOut() });
  await page.goto('/companies');
  const opened = page.locator('#companies-page').getByRole('link', { name: 'Request a company +' }).first();
  await press(opened);
  await expect(page.locator('#request-page')).toBeVisible();
  await expect(page.locator('#main')).toBeFocused();
  await page.locator('#request-query').focus();
  await page.goBack();
  await expect(opened).toBeFocused();
});

for (const from of ['results', 'catalogue']) test(`going back from a company to the ${from} returns to the link that was opened`, async ({ page }) => {
  const companies = Array.from({ length: 20 }, (_, index) => ({ ...company, id: `company-${index}`, name: `Company ${index}` }));
  await mockApi(page, { 'GET /session': session(), 'GET /searches': { items: [search()] }, 'GET /searches/search-1/results': completed(companies.map((item, index) => ({ ...job(index + 1), company: item }))),
    'GET /companies': { items: companies, nextCursor: null }, ...Object.fromEntries(companies.map(item => [`GET /companies/${item.id}`, item])) });
  await page.goto(from === 'results' ? '/' : '/companies');
  const rows = page.locator(from === 'results' ? '[data-job]' : '#company-list [data-company]');
  await expect.poll(async () => { await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight)); return rows.count(); }, { timeout: 20_000 }).toBe(20);
  const link = rows.locator('a[href="/companies/company-14"]').first();
  await press(link); await expect(page).toHaveURL(/company-14$/u); await expect(page.locator('#main')).toBeFocused();
  await page.goBack();
  await expect(link).toBeFocused(); await expect(link).toBeInViewport();
  await page.keyboard.press('Tab'); expect(await page.evaluate(() => !!document.activeElement.closest('[data-job], [data-company]'))).toBe(true);
  if (from === 'results') {
    // The report's own link back returns to the same place.
    await press(link); await press(page.locator('#company-page').getByRole('link', { name: 'Back to search' }).first()); await expect(link).toBeFocused();
  }
});

test('going back to the results when the row that was opened is no longer shown gives the focus to the page', async ({ page }) => {
  const rows = completed([1, 2].map(index => ({ ...job(index), company: { ...company, id: `company-${index}`, name: `Company ${index}` } })));
  await mockApi(page, { 'GET /session': session(), 'GET /searches': { items: [search()] }, 'GET /searches/search-1/results': rows, 'GET /companies/company-2': { ...company, id: 'company-2', name: 'Company 2' } });
  await page.goto('/'); await expect(page.locator('[data-job]')).toHaveCount(2);
  await press(page.locator('[data-job]').nth(1).locator('a[href="/companies/company-2"]').first()); await expect(page).toHaveURL(/company-2$/u);
  await page.evaluate(() => { document.querySelectorAll('[data-job]')[1].hidden = true; });
  await page.goBack(); await expect(page.locator('#jobs-page')).toBeVisible();
  await expect(page.locator('#main')).toBeFocused();
});

test('a company that could not be opened, tried again, leaves the focus on the page', async ({ page }) => {
  let reads = 0; const second = hold();
  await mockApi(page, { 'GET /session': signedOut(), 'GET /companies/library': async () => { if (++reads === 1) return unavailable; await second.held; return company; } });
  await page.goto('/companies/library');
  await press(page.getByRole('button', { name: 'Try again' }));
  await expect(page.locator('#company-page')).toHaveText('Opening the company report…');
  await expect(page.locator('#main')).toBeFocused();
  second.release();
  await expect(page.getByRole('heading', { level: 1, name: 'Test Library' })).toBeVisible();
  await expect(page.locator('#main')).toBeFocused();
});

test('Reload directory gives the focus to the heading of the directory', async ({ page }) => {
  let failing = true; const second = hold();
  await mockApi(page, { 'GET /session': signedOut(), 'GET /companies': async () => { if (failing) return unavailable; await second.held; return { items: [company], nextCursor: null }; } });
  await page.goto('/companies');
  const reload = page.getByRole('button', { name: 'Reload directory' });
  await expect(reload).toBeVisible();
  failing = false;
  await press(reload);
  await expect(reload).toHaveCount(0);
  await expect(page.getByRole('heading', { level: 1, name: 'The sources.' })).toBeFocused();
  second.release();
  await expect(page.locator('[data-company="library"]')).toBeVisible();
  await expect(page.getByRole('heading', { level: 1, name: 'The sources.' })).toBeFocused();
});

test('Try again for the results gives the focus to their status', async ({ page }) => {
  let failing = true; const second = hold();
  await mockApi(page, { 'GET /searches': { items: [search()] },
    'GET /searches/search-1/results': async () => { if (failing) return unavailable; await second.held; return completed(); } });
  await page.goto('/');
  const retry = page.locator('#retry-results');
  await expect(retry).toBeVisible();
  failing = false;
  await press(retry);
  await expect(retry).toHaveCount(0);
  await expect(page.locator('#feed-status')).toBeFocused();
  second.release();
  await expect(page.locator('#feed-status')).toContainText('You’ve reached the back page.');
  await expect(page.locator('#feed-status')).toBeFocused();
});

test('Try again for posting languages stays in place, then the language button has the focus', async ({ page }) => {
  let failing = true; const second = hold();
  await mockApi(page, { 'GET /searches': { items: [search()] }, 'GET /searches/search-1/results': completed(),
    'GET /search-options': async () => { if (failing) return unavailable; await second.held; return undefined; } });
  await page.goto('/');
  const again = page.locator('#posting-languages-unavailable').getByRole('button', { name: 'Try again' });
  await expect(again).toBeVisible();
  failing = false;
  await press(again);
  await expect(again).toHaveAttribute('aria-disabled', 'true');
  await expect(again).toBeFocused();
  second.release();
  await expect(page.locator('#posting-languages')).toBeEnabled();
  await expect(page.locator('#posting-languages')).toBeFocused();
});

for (const dialog of ['languages', 'delete']) test(`a dialog closed after a session check returns the focus to the control that opened it (${dialog})`, async ({ page }) => {
  let reads = 0;
  await mockApi(page, { 'GET /session': () => { reads++; return session(); }, 'GET /searches': { items: [search()] }, 'GET /searches/search-1/results': completed() });
  await page.goto('/'); await expect(page.locator('[data-job]')).toHaveCount(1);
  const opener = dialog === 'languages' ? page.locator('#posting-languages') : page.getByRole('button', { name: 'Delete Library desk', exact: true });
  const opened = page.locator('dialog[open]'), before = reads;
  await press(opener); await expect(opened).toBeVisible();
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect.poll(() => reads).toBeGreaterThan(before); await expect(page.locator('#session-private-surfaces')).not.toHaveAttribute('inert', ''); await expect(opened).toBeVisible();
  // The language button is disabled while its options are read again.
  await expect(opener).toBeEnabled();
  await page.keyboard.press('Escape'); await expect(opened).toHaveCount(0);
  await expect(opener).toBeFocused();
});
