import { expect, test } from '@playwright/test';
import { CODE, enterDeletionCode, enterSignInCode, requestDeletionCode, requestSignInCode, signInWithCode, watchConfirmations } from './sign-in.mjs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { mockApi, search, job, session, company, completed, task, proposal, companyRequest, capture, access } from './api-fixture.mjs';
const submit = async (page, query = 'Remote library jobs') => { await page.locator('#query').fill(query); await page.locator('#job-search button[type=submit]').click(); };
const saved = { 'GET /searches': { items: [search()] }, 'GET /searches/search-1/results': completed() };
test.beforeEach(async ({ page }) => { await page.setViewportSize({ width: 1280, height: 1100 }); });

test('accepted server searches show actual source links and warnings without a generated summary', async ({ page }) => {
  const calls = await mockApi(page, saved); await page.goto('/');
  await expect(page.locator('#query')).toHaveValue('Remote library jobs'); await expect(page.locator('[data-job]')).toHaveCount(1); await expect(page.locator('#feed-status')).toContainText('You’ve reached the back page.');
  await expect(page.locator('#search-accounting')).toContainText('Salary evidence'); await expect(page.locator('body')).not.toContainText('Metadata only');
  await expect(page.locator('.posting-link')).toHaveAttribute('href', 'https://employer.test/careers/1'); await capture(page, 'desktop-results');
  await page.locator('.job-company').click(); await expect(page.getByRole('heading', { name: 'Test Library', exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: '← Back to search' })).toBeVisible(); await capture(page, 'desktop-company-report'); expect(calls.some(call => call.key.includes('/viewed'))).toBe(false);
  expect(await page.evaluate(() => Object.keys(localStorage))).toEqual(['justup.signed-in-before']);
});

test('Enter before the session is known searches once it is, unless the text is edited; it never calls search unavailable', async ({ page }) => {
  let answer;
  const calls = await mockApi(page, { 'GET /session': () => new Promise(resolve => { answer = resolve; }), 'POST /searches': { search: search() }, 'GET /searches/search-1/results': completed([job(1)]) });
  const query = page.locator('#query'), status = page.locator('#search-status'), searches = () => calls.filter(call => call.key === 'POST /searches').length;
  const press = async () => { await page.goto('about:blank'); answer = undefined; await page.goto('/'); await expect.poll(() => typeof answer).toBe('function');
    await query.fill('Remote library jobs'); await query.press('Enter'); await query.press('Enter');
    await expect(status).toHaveText('Waiting for the connection. Your text is kept.'); };
  await press(); await query.fill('Remote library'); await expect(status).toHaveText('');
  answer(session()); await expect(page.locator('#account-open .account-initials')).toBeVisible(); await expect(query).toHaveValue('Remote library');
  await press(); expect(searches()).toBe(0); answer(session());
  await expect(page.locator('[data-job]')).toHaveCount(1); await expect(status).not.toContainText('unavailable'); expect(searches()).toBe(1);
  await press(); await page.getByRole('navigation').getByRole('link', { name: 'Companies', exact: true }).first().click(); await expect(page.locator('#companies-page')).toBeVisible();
  answer(session()); await expect(page.locator('#account-open .account-initials')).toBeVisible(); expect(searches()).toBe(1);
  await page.goBack(); await expect.poll(searches).toBe(2);
});

test('202 task success accepts one revision; failed edits preserve accepted rows and the unsent query', async ({ page }) => {
  const calls = await mockApi(page, { 'POST /searches': { httpStatus: 202, body: { search: { ...search(0), status: 'pending' }, task: task('task-1') } }, 'GET /tasks/task-1': task('task-1', 'succeeded', { search: search() }), 'PATCH /searches/search-1': { status: 422, body: { error: { code: 'unsupported_requirement', message: 'This requirement cannot be checked.' } } }, 'GET /searches/search-1/results': completed() });
  await page.goto('/'); await submit(page); await expect(page.locator('[data-job]')).toHaveCount(1);
  await submit(page, 'Remote library jobs, predict my future manager'); await expect(page.locator('#search-status')).toContainText('last accepted revision');
  await expect(page.locator('#query')).toHaveValue('Remote library jobs, predict my future manager'); await expect(page.locator('#feed')).toContainText('Librarian 1');
  const create = calls.find(call => call.key === 'POST /searches'); expect(create.headers['x-csrf-token']).toBe('test-only-csrf'); expect(create.body.requestKey).toBeTruthy();
  expect(calls.find(call => call.key.startsWith('PATCH /searches')).body.expectedRevision).toBe(1);
});

test('unavailable API produces an explicit failure and no sample fallback', async ({ page }) => {
  await mockApi(page, { 'GET /session': { status: 503, body: { error: { code: 'unavailable', message: 'Search service unavailable.' } } } }); await page.goto('/');
  await expect(page.locator('#service-notice')).toContainText('Search service unavailable.'); await expect(page.locator('#job-search button[type=submit]')).toBeDisabled(); await expect(page.locator('[data-job]')).toHaveCount(0);
  await page.locator('#header-sign-in').click(); await expect(page.locator('#sign-in-unavailable')).toContainText('unavailable right now');
});

test('unavailable visitor search does not submit or pretend that signing in ran a search', async ({ page }) => {
  const calls = await mockApi(page, { 'GET /session': session({ user: null, visitor: null, capabilities: { search: true, visitorSearch: false }, access: { kind: 'guest', fullAccess: false, billingEnabled: false } }) }); await page.goto('/'); await capture(page, 'desktop-landing'); await page.locator('#query').fill('Part-time museum work');
  await expect(page.locator('#job-search button[type=submit]')).toBeDisabled();
  await expect(page.locator('#sign-in-dialog')).not.toBeVisible(); await expect(page.locator('#query')).toHaveValue('Part-time museum work');
  await page.locator('#header-sign-in').click();
  await expect(page.locator('#sign-in-dialog')).toHaveCSS('background-color', 'rgb(249, 231, 212)');
  expect(calls.some(call => call.key === 'POST /searches' || call.key === 'GET /searches')).toBe(false);
  await expect(page.locator('#sign-in-dialog a[href="/privacy.html"]')).toBeVisible();
});

test('a wrong code keeps the code step and the visitor draft, and a new code replaces an expired one', async ({ page }) => {
  let refusal = { status: 400, body: { error: { code: 'code_invalid', message: 'Synthetic refusal.' } } };
  const calls = await mockApi(page, { 'GET /session': session({ user: null }), 'POST /auth/session': () => refusal });
  await page.goto('/'); await page.locator('#query').fill('Garden jobs'); await page.locator('#header-sign-in').click();
  await requestSignInCode(page, 'reader@example.test');
  await page.locator('#sign-in-code').fill('1234 5678'); await expect(page.locator('#sign-in-code')).toHaveValue('12345678');
  await page.locator('#sign-in-confirm').click();
  await expect(page.locator('#auth-status')).toContainText('Synthetic refusal.'); await expect(page.locator('#sign-in-code')).toHaveValue('12345678');
  await expect(page.locator('#sign-in-code')).toBeFocused(); await expect(page.locator('#sign-in-code')).toHaveAttribute('aria-invalid', 'true');
  refusal = { status: 410, body: { error: { code: 'code_expired', message: 'Synthetic expiry.' } } };
  await enterSignInCode(page); await expect(page.locator('#auth-status')).toContainText('Synthetic expiry.');
  await page.locator('#sign-in-resend').click(); await expect(page.locator('#auth-status')).toHaveText('New code sent.'); await expect(page.locator('#sign-in-code')).toHaveValue('');
  expect(calls.filter(call => call.key === 'POST /auth/code').map(call => call.body.email)).toEqual(['reader@example.test', 'reader@example.test']);
  expect(calls.filter(call => call.key === 'POST /auth/session').map(call => call.body)).toEqual([{ code: '12345678' }, { code: '12345678' }]);
  await page.locator('#sign-in-change-email').click(); await expect(page.locator('#sign-in-email')).toHaveValue('reader@example.test');
  await expect(page.locator('#query')).toHaveValue('Garden jobs'); expect(await page.evaluate(() => Object.keys(localStorage))).toEqual([]);
  expect(calls.some(call => /reader|12345678/.test(call.url.href))).toBe(false);
});

const pendingCode = (purpose = 'sign_in') => ({ purpose, email: 'r…@example.test', expiresAt: '9999-12-31T23:59:59.000Z' });
test('the code step survives closing the dialog and a reload', async ({ page }) => {
  let requested = false, signedIn = false;
  const calls = await mockApi(page, { 'GET /session': () => session({ user: signedIn ? { id: 'reader', email: 'reader@example.test' } : null, authentication: { ...session().authentication, pendingCode: requested && !signedIn ? pendingCode() : null } }),
    'POST /auth/code': () => { requested = true; return { requested: true }; }, 'POST /auth/session': () => { signedIn = true; return session(); } });
  await page.goto('/'); await page.locator('#header-sign-in').click(); await requestSignInCode(page, 'reader@example.test');
  for (const close of [() => page.keyboard.press('Escape'), () => page.getByRole('button', { name: 'Close sign in', exact: true }).click(), () => page.mouse.click(5, 5)]) {
    await close(); await expect(page.locator('#sign-in-dialog')).not.toBeVisible();
    await page.locator('#header-sign-in').click(); await expect(page.locator('#sign-in-sent')).toContainText('reader@example.test'); await expect(page.locator('#sign-in-code')).toBeFocused();
  }
  await page.reload();
  await expect(page.locator('#sign-in-sent')).toContainText('r…@example.test'); await expect(page.locator('#sign-in-code')).toBeFocused(); expect(page.url()).not.toContain('example.test');
  // The full address is gone, so a new code starts from the address step.
  await page.locator('#sign-in-resend').click(); await expect(page.locator('#sign-in-email')).toBeFocused();
  await page.keyboard.press('Escape'); await expect(page.locator('#sign-in-dialog')).not.toBeVisible();
  await page.reload(); await expect(page.locator('#header-sign-in')).toBeVisible(); await expect(page.locator('#sign-in-dialog')).not.toBeVisible();
  await page.locator('#header-sign-in').click(); await enterSignInCode(page);
  await expect(page.locator('#header-sign-in')).toBeHidden(); expect(calls.filter(call => call.key === 'POST /auth/code')).toHaveLength(1);
});

test('an unavailable service during sign-in keeps the entered code and says so', async ({ page }) => {
  let failing = true, signedIn = false;
  await mockApi(page, { 'GET /session': () => session({ user: signedIn ? { id: 'reader', email: 'tester@example.test' } : null }),
    'POST /auth/session': () => { if (failing) return { status: 503, body: { error: { code: 'dependency_unavailable', message: 'Synthetic outage.' } } }; signedIn = true; return session(); } });
  await page.goto('/'); await page.locator('#header-sign-in').click(); await signInWithCode(page);
  await expect(page.locator('#auth-status')).toContainText('Synthetic outage.'); await expect(page.locator('#sign-in-code')).toHaveValue('12345678'); await expect(page.locator('#sign-in-code')).toBeFocused();
  failing = false; await page.locator('#sign-in-confirm').click(); await expect(page.locator('#header-sign-in')).toBeHidden();
});

const localTime = (page, at) => page.evaluate(value => new Intl.DateTimeFormat('en', { dateStyle: 'long', timeStyle: 'short' }).format(new Date(value)), at);
test('a refused sixth request says when codes are sent again and keeps the code step', async ({ page }) => {
  let refuse = false; await page.clock.setFixedTime(new Date('2026-12-22T09:00:00Z'));
  await mockApi(page, { 'GET /session': session({ user: null }), 'POST /auth/code': () => refuse ? { httpStatus: 429, headers: { 'Retry-After': '3540' }, body: { error: { code: 'rate_limit', message: 'Synthetic limit.' } } } : { requested: true } });
  await page.goto('/'); await page.locator('#header-sign-in').click(); await requestSignInCode(page); refuse = true;
  await page.locator('#sign-in-code').fill('1234'); await page.locator('#sign-in-resend').click();
  await expect(page.locator('#auth-status')).toHaveText(`We can’t send more codes right now. Codes are sent again from ${await localTime(page, '2026-12-22T09:59:00Z')}.`); await expect(page.locator('#sign-in-code')).toHaveValue('1234'); await expect(page.locator('#sign-in-code')).toHaveAttribute('aria-invalid', 'false');
  await page.locator('#sign-in-change-email').click(); await page.locator('#auth-submit').click(); await expect(page.locator('#sign-in-code')).toBeVisible();
});

test('a refusal for the rest of the day names the time from which codes are sent again', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-22T09:00:00Z'));
  await mockApi(page, { 'GET /session': session({ user: null }), 'POST /auth/code': { httpStatus: 429, headers: { 'Retry-After': '54000' }, body: { error: { code: 'rate_limit', message: 'Synthetic limit.', requestId: 'synthetic' } } } });
  await page.goto('/'); await page.locator('#header-sign-in').click();
  await page.locator('#sign-in-email').fill('tester@example.test'); await page.locator('#auth-submit').click();
  await expect(page.locator('#auth-status')).toHaveText(`We can’t send more codes right now. Codes are sent again from ${await localTime(page, '2026-12-23T00:00:00Z')}.`);
});

for (const done of [true, false]) test(`a deletion whose answer is lost ${done ? 'says that the account is gone, not that a session expired' : 'keeps the account and the code when it did not happen'}`, async ({ page }) => {
  let deleted = false;
  await mockApi(page, { ...saved, 'GET /session': () => session(deleted ? { user: null, csrfToken: 'guest-csrf' } : {}), 'DELETE /account': () => { deleted = done; return { abort: true }; } });
  await page.goto('/'); await expect(page.locator('[data-job]')).toHaveCount(1);
  await page.getByRole('button', { name: 'Settings', exact: true }).click(); await page.getByRole('button', { name: 'Delete account', exact: true }).click();
  await requestDeletionCode(page); await enterDeletionCode(page);
  if (done) {
    await expect(page.locator('#confirmation')).toHaveText('Your account has been deleted.'); await expect(page.locator('#header-sign-in')).toBeVisible();
    await expect(page.locator('[data-job]')).toHaveCount(0); await expect(page.locator('#sign-in-dialog')).toBeHidden(); await expect(page.locator('#delete-account-dialog')).toBeHidden();
    await expect(page.locator('#service-notice')).toBeHidden();
  } else {
    await expect(page.locator('#delete-account-status')).not.toBeEmpty(); await expect(page.locator('#delete-code')).toHaveValue(CODE); await expect(page.locator('#confirmation')).toBeEmpty();
  }
  // The browser forgets that somebody signed in only with the account.
  expect(await page.evaluate(() => Object.keys(localStorage))).toEqual(done ? [] : ['justup.signed-in-before']);
});

test('the code step ends with the code, ten minutes after the request, on a page that stays open', async ({ page }) => {
  await page.clock.install(); await mockApi(page, { ...saved, 'GET /session': session({ user: null }) });
  await page.goto('/'); await page.locator('#header-sign-in').click(); await requestSignInCode(page); await page.locator('#sign-in-code').fill('1234');
  await page.clock.runFor(595_000); await expect(page.locator('#sign-in-code')).toHaveValue('1234');
  await page.clock.runFor(10_000); await expect(page.locator('#sign-in-email')).toHaveValue('tester@example.test'); await expect(page.locator('#sign-in-email')).toBeFocused();
  await expect(page.locator('#auth-status')).toHaveText('That code has expired. Send a new one to continue.');
});

test('after a reload, a refused new code returns to the one that still works', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-22T09:00:00Z'));
  await mockApi(page, { 'GET /session': session({ user: null, authentication: { ...session().authentication, pendingCode: pendingCode() } }), 'POST /auth/code': { status: 429, headers: { 'Retry-After': '600' }, body: { error: { code: 'rate_limit', message: 'Synthetic limit.' } } } });
  await page.goto('/'); await page.locator('#header-sign-in').click(); await page.locator('#sign-in-resend').click();
  await page.locator('#sign-in-email').fill('reader@example.test'); await page.locator('#auth-submit').click();
  await expect(page.locator('#sign-in-code')).toBeFocused(); await expect(page.locator('#auth-status')).toHaveText(`We can’t send more codes right now. Codes are sent again from ${await localTime(page, '2026-12-22T09:10:00Z')}.`);
});

for (const [state, current, text] of [
  ['with paid time left', access.plus, 'Your subscription ends at once. Paid access until 10 January 2027 is lost.'],
  ['with a failed renewal', { ...access.paidEnded, subscribed: true }, 'Your subscription ends at once.'],
  ['without a subscription', { ...access.freeWeek, until: '9999-12-31T23:59:59.000Z' }, null],
]) test(`the delete dialog says what happens to the subscription ${state}`, async ({ page }) => {
  await mockApi(page, { ...saved, 'GET /session': session({ access: current }) }); await page.goto('/');
  await page.getByRole('button', { name: 'Settings', exact: true }).click(); await page.getByRole('button', { name: 'Delete account', exact: true }).click();
  await expect(page.locator('#delete-account-title')).toBeVisible();
  const line = page.locator('#delete-account-subscription'); if (text) await expect(line).toHaveText(text); else await expect(line).toHaveCount(0);
});

test('a deletion that finishes later removes the mark of a sign-in once the account is gone', async ({ page }) => {
  let state = 'open';
  const message = 'Your account is being deleted. This finishes by itself as soon as it is certain that you will not be charged again.', mark = () => page.evaluate(() => localStorage.getItem('justup.signed-in-before'));
  await mockApi(page, { ...saved, 'GET /session': () => session(state === 'gone' ? { user: null } : state === 'closing' ? { access: { ...access.visitor, kind: 'pending', billingEnabled: true, description: 'Your account is being deleted.' } } : {}),
    'DELETE /account': () => { state = 'closing'; return { status: 409, body: { error: { code: 'billing_termination_pending', message } } }; } });
  await page.goto('/'); await expect(page.locator('[data-job]')).toHaveCount(1); expect(await mark()).toBe('true');
  await page.getByRole('button', { name: 'Settings', exact: true }).click(); await page.getByRole('button', { name: 'Delete account', exact: true }).click();
  await requestDeletionCode(page); await enterDeletionCode(page);
  await expect(page.locator('#delete-account-status')).toContainText(message);
  await page.reload(); await expect(page.locator('.account-initials')).toBeVisible(); expect(await mark()).toBe('deletion-sent');
  state = 'gone'; await page.reload(); await expect(page.locator('#header-sign-in')).toBeVisible(); expect(await mark()).toBeNull();
});

test('a deletion the server refuses says so without asking who is signed in', async ({ page }) => {
  const message = 'Deletion is temporarily unavailable.';
  const calls = await mockApi(page, { ...saved, 'DELETE /account': { status: 503, body: { error: { code: 'deletion_unavailable', message } } } });
  await page.goto('/'); await page.getByRole('button', { name: 'Settings', exact: true }).click(); await page.getByRole('button', { name: 'Delete account', exact: true }).click();
  await requestDeletionCode(page); const reads = calls.filter(call => call.key === 'GET /session').length; await enterDeletionCode(page);
  await expect(page.locator('#delete-account-status')).toContainText(message); await expect(page.locator('#delete-code')).toHaveValue(CODE);
  expect(calls.filter(call => call.key === 'GET /session')).toHaveLength(reads);
});

test('a deletion code that cannot be sent keeps focus on the button', async ({ page }) => {
  await mockApi(page, { ...saved, 'POST /account/deletion-code': { status: 503, body: { error: { code: 'codes_paused', message: 'We can’t send more codes right now.' } } } });
  await page.goto('/'); await page.getByRole('button', { name: 'Settings', exact: true }).click(); await page.getByRole('button', { name: 'Delete account', exact: true }).click(); await page.locator('#confirm-delete-account').click();
  await expect(page.locator('#delete-account-status')).toHaveText('We can’t send more codes right now.'); await expect(page.locator('#confirm-delete-account')).toBeFocused();
});

test('used-up sign-in mail says when codes are sent again', async ({ page }) => {
  const at = '2026-12-23T00:00:00.000Z', time = await page.evaluate(value => new Intl.DateTimeFormat('en', { dateStyle: 'long', timeStyle: 'short' }).format(new Date(value)), at);
  await mockApi(page, { 'GET /session': session({ user: null, authentication: { ...session().authentication, codesEnabled: false, codesResumeAt: at } }) });
  await page.goto('/'); await page.locator('#header-sign-in').click(); await expect(page.locator('#sign-in-form')).toBeHidden();
  await expect(page.locator('#sign-in-unavailable')).toHaveText(`We can’t send more codes right now. Codes are sent again from ${time}.`);
});

test('a refused email address is named and keeps focus in its field', async ({ page }) => {
  await mockApi(page, { 'GET /session': session({ user: null }), 'POST /auth/code': { status: 400, body: { error: { code: 'email_invalid', message: 'Check the email address.', requestId: 'synthetic' } } } });
  await page.goto('/'); await page.locator('#header-sign-in').click(); await page.locator('#sign-in-email').fill('anna@gmail'); await page.locator('#auth-submit').click();
  await expect(page.locator('#auth-status')).toHaveText('Check the email address.'); await expect(page.locator('#sign-in-email')).toBeFocused();
  await expect(page.locator('#sign-in-email')).toHaveAttribute('aria-invalid', 'true'); await expect(page.locator('#sign-in-email')).toHaveAttribute('aria-describedby', 'auth-status');
});

test('unverified session policy keeps sign-in closed without calling published notices drafts', async ({ page }) => {
  await mockApi(page, { 'GET /session': session({ user: null, policies: {locale:'en',reviewedLocale:null,fallback:false, reviewed: false, version: 'product-draft-4', privacyUrl: null, usageUrl: null } }) }); await page.goto('/'); await page.locator('#header-sign-in').click();
  await expect(page.locator('#sign-in-unavailable')).toHaveText('Sign-in is unavailable right now. Try again later.'); await expect(page.locator('#sign-in-form')).toBeHidden();
});

test('unfinished zero-yield pages continue, while failed matching never becomes a clean empty search', async ({ page }) => {
  let batches = 0;
  await mockApi(page, { ...saved, 'GET /searches/search-1/results': () => ++batches === 1 ? { searchId: 'search-1', revision: 1, items: [], continuation: { state: 'pending', cursor: 'next', retryAfterMs: 450 }, ai: { status: 'matching' } } : { searchId: 'search-1', revision: 1, items: [], continuation: { state: 'failed', cursor: 'resume', retryAfterMs: null }, ai: { status: 'failed' } } }); await page.goto('/');
  await expect(page.locator('#feed-status')).toContainText('Looking for more matches'); await page.locator('#feed-tail').scrollIntoViewIfNeeded();
  await expect(page.locator('#feed-status')).toContainText('Requirement checks failed'); await expect(page.locator('#feed-status')).not.toContainText('No matches for this search');
});

test('the first page appears at once; later rows wait offscreen until scrolling, then reveal individually at 450ms pacing', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 550 });
  const first = { ...completed(Array.from({ length: 6 }, (_, index) => job(index))), continuation: { state: 'open', cursor: 'next', retryAfterMs: null } };
  await mockApi(page, { ...saved, 'GET /searches/search-1/results': call => call.url.searchParams.get('cursor') ? completed(Array.from({ length: 10 }, (_, index) => job(index + 6))) : first }); await page.goto('/');
  await expect(page.locator('[data-job]')).toHaveCount(6); await page.waitForTimeout(800); expect(await page.locator('[data-job]').count()).toBe(6);
  await page.locator('#feed-tail').scrollIntoViewIfNeeded(); await expect.poll(() => page.locator('[data-job]').count()).toBeGreaterThan(6);
  await page.evaluate(() => scrollTo(0, 0)); await page.waitForTimeout(550); const stopped = await page.locator('[data-job]').count(); await page.waitForTimeout(700); expect(await page.locator('[data-job]').count()).toBe(stopped); expect(stopped).toBeLessThan(16);
});

test('a page over the limit is asked for again after the wait, and the reader loses neither rows nor place', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 550 });
  const first = { ...completed(Array.from({ length: 6 }, (_, index) => job(index))), continuation: { state: 'open', cursor: 'next', retryAfterMs: null } }; let asked = 0;
  await mockApi(page, { ...saved, 'GET /searches/search-1/results': call => {
    if (!call.url.searchParams.get('cursor')) return first;
    return ++asked === 1 ? { status: 429, headers: { 'Retry-After': '3' }, body: { error: { code: 'rate_limit', message: 'Too many requests. Try again later.' } } } : completed([job(6), job(7)]);
  } });
  await page.goto('/'); await expect(page.locator('[data-job]')).toHaveCount(6); await page.locator('#feed-tail').scrollIntoViewIfNeeded();
  await expect.poll(() => asked).toBe(1); const started = Date.now();
  await expect(page.locator('#feed-status')).toContainText('Looking for more matches'); await expect(page.locator('#retry-results')).toHaveCount(0); await expect(page.locator('[data-job]')).toHaveCount(6);
  await expect.poll(() => asked).toBe(2); expect(Date.now() - started).toBeGreaterThan(2000);
  await page.locator('#feed-tail').scrollIntoViewIfNeeded(); await expect(page.locator('[data-job="job-6"]')).toBeVisible();
  await page.locator('#feed-tail').scrollIntoViewIfNeeded(); await expect(page.locator('[data-job]')).toHaveCount(8); await expect(page.locator('#feed-status')).toContainText('back page');
});

test('stale result requests cannot overwrite a newer accepted revision', async ({ page }) => {
  let release; const wait = new Promise(resolve => { release = resolve; });
  await mockApi(page, { ...saved, 'PATCH /searches/search-1': { search: search(2, 'Garden jobs') }, 'GET /searches/search-1/results': async call => { if (call.url.searchParams.get('revision') === '1') { await wait; return completed([job(1)]); } return completed([{ ...job(2), title: 'Gardener' }], 2); } }); await page.goto('/'); await expect(page.locator('#query')).toHaveValue('Remote library jobs'); await submit(page, 'Garden jobs'); await expect(page.locator('#feed')).toContainText('Gardener'); release(); await expect(page.locator('#feed')).not.toContainText('Librarian 1');
});

test('a warned proposal keeps old results until its exact limitations are explicitly confirmed', async ({ page }) => {
  let confirmations = 0;
  const calls = await mockApi(page, { ...saved, 'PATCH /searches/search-1': { search: search(), task: task('warning-task') }, 'GET /tasks/warning-task': task('warning-task', 'warning', { proposal: proposal({ message: 'Visa support cannot be verified.', warnings: [{ code: 'unverified_visa', message: 'Visa requirement would remain unverified.' }] }) }), 'POST /searches/search-1/confirm': () => ++confirmations === 1 ? { status: 503, body: { error: { code: 'dependency_unavailable', message: 'Confirmation is temporarily unavailable.' } } } : { search: search(2, 'Library jobs, visa support preferred') }, 'GET /searches/search-1/results': call => completed([job(1)], Number(call.url.searchParams.get('revision'))) });
  await page.goto('/'); await expect(page.locator('[data-job]')).toHaveCount(1); await submit(page, 'Library jobs with visa support');
  await expect(page.locator('#search-status')).toContainText('needs your decision'); expect(calls.some(call => call.key.endsWith('/confirm'))).toBe(false); await expect(page.locator('#feed')).toContainText('Librarian 1');
  await page.locator('#confirm-search-proposal').click(); await expect(page.locator('#search-status')).toContainText('temporarily unavailable'); await expect(page.locator('#feed')).toContainText('Librarian 1');
  await page.locator('#confirm-search-proposal').click(); await expect(page.locator('#search-status')).toContainText('confirmed limitations'); await expect(page.locator('#query')).toBeFocused();
  const attempts = calls.filter(call => call.key.endsWith('/confirm')); expect(attempts).toHaveLength(2); expect(attempts[0].body).toEqual({ proposalId: 'proposal-1', expectedRevision: 1 }); expect(attempts[1].body).toEqual(attempts[0].body); expect(attempts[1].headers['idempotency-key']).toBe(attempts[0].headers['idempotency-key']);
});

test('request clarification and acceptance bind the exact preview revision', async ({ page }) => {
  let attempts = 0;
  const longName = 'Test Library — ' + 'InternationalCouncil'.repeat(6);
  const layouts = [];
  const measureLayout = async stage => {
    for (const width of [1280, 375]) {
      await page.setViewportSize({ width, height: width === 375 ? 800 : 1100 });
      const layout = await page.locator('#request-content').evaluate((element, stage) => {
        const content = element.getBoundingClientRect(), field = element.querySelector('.query-field'), heading = element.querySelector('.candidate-heading h2');
        return { stage, viewport: innerWidth, document: document.documentElement.scrollWidth, contentRight: content.right, fieldRight: field?.getBoundingClientRect().right ?? null, headingRight: heading?.getBoundingClientRect().right ?? null };
      }, stage);
      layouts.push(layout);
      if (process.env.JUSTUP_CAPTURE_DIR) { await mkdir(process.env.JUSTUP_CAPTURE_DIR, { recursive: true }); await writeFile(join(process.env.JUSTUP_CAPTURE_DIR, 'request-layout.json'), JSON.stringify(layouts, null, 2)); }
      expect(layout.document, `${stage} document at ${width}px`).toBeLessThanOrEqual(width);
      if (layout.fieldRight !== null) expect(layout.fieldRight, `${stage} field at ${width}px`).toBeLessThanOrEqual(layout.contentRight + 1);
      if (layout.headingRight !== null) expect(layout.headingRight, `${stage} heading at ${width}px`).toBeLessThanOrEqual(layout.contentRight + 1);
    }
    await page.setViewportSize({ width: 1280, height: 1100 });
  };
  const calls = await mockApi(page, { 'POST /company-requests': () => ({ request: ++attempts === 1 ? companyRequest({ status: 'clarification', clarification: 'Which library?' }) : companyRequest({ id: 'request-2', input: 'Library, London', previewRevision: 4, candidate: { ...company, name: longName } }) }), 'POST /company-requests/request-2/accept': { request: companyRequest({ id: 'request-2', status: 'accepted', company }) } }); await page.goto('/#request'); await page.locator('#request-query').fill('Library'); await page.getByRole('button', { name: 'Find company' }).click();
  await expect(page.getByText('Which library?', { exact: true })).toBeVisible(); await measureLayout('clarification'); await capture(page, 'desktop-request'); await page.locator('#company-clarification').fill('London'); await page.getByRole('button', { name: 'Continue ↗' }).click();
  await expect(page.getByRole('heading', { name: longName, exact: true })).toBeVisible(); await measureLayout('candidate');
  await page.getByRole('button', { name: 'Yes, that’s the one ↗' }).click(); await expect(page.getByRole('heading', { name: 'Test Library is in the catalogue.' })).toBeVisible();
  const accept = calls.find(call => call.key.endsWith('/accept')); expect(accept.body).toEqual({ candidateId: 'library', previewRevision: 4 }); expect(accept.headers['idempotency-key']).toBeTruthy(); expect(calls.find(call => call.key === 'POST /company-requests').body.input).toBe('Library');
});

test('code-confirmed deletion sends no request before confirmation and clears private state', async ({ page }) => {
  let deleted = false; const calls = await mockApi(page, { ...saved, 'GET /session': () => session({ user: deleted ? null : { id: 'reader', email: 'tester@example.test' } }), 'DELETE /account': call => { expect(call.body).toEqual({ code: '12345678' }); deleted = true; return {}; } }); await page.goto('/'); await expect(page.locator('[data-job]')).toHaveCount(1);
  await page.getByRole('button', { name: 'Settings', exact: true }).click(); await page.getByRole('button', { name: 'Delete account', exact: true }).click(); expect(calls.some(call => call.key === 'DELETE /account')).toBe(false);
  await requestDeletionCode(page); expect(calls.some(call => call.key === 'DELETE /account')).toBe(false); await enterDeletionCode(page); await expect(page.locator('[data-job]')).toHaveCount(0); await expect(page.locator('#header-sign-in')).toBeVisible(); await expect(page.locator('#account-name')).toHaveCount(0); await expect(page.locator('#settings-dialog')).not.toBeVisible();
});

test('401 expiry clears private state and rejects a late request preview from the prior session', async ({ page }) => {
  let expired = false, release; const pending = new Promise(resolve => { release = resolve; });
  await mockApi(page, { ...saved, 'POST /company-requests': async () => { await pending; return { request: companyRequest({ id: 'old', candidate: { ...company, name: 'Private old preview' } }) }; }, 'GET /session': () => session(expired ? { user: null } : {}), 'GET /searches/search-1/results': () => expired ? { status: 401, body: { error: { code: 'session_expired', message: 'Your session expired.' } } } : completed() }); await page.goto('/'); await expect(page.locator('[data-job]')).toHaveCount(1);
  await page.goto('/#request'); await page.locator('#request-query').fill('Old lead'); await page.getByRole('button', { name: 'Find company' }).click(); await page.getByRole('link', { name: 'Positions', exact: true }).click(); expired = true; await page.locator('#refresh-results').click(); await expect(page.locator('#sign-in-dialog')).toBeVisible(); release(); await page.waitForTimeout(100); await expect(page.locator('body')).not.toContainText('Private old preview'); await expect(page.locator('[data-job]')).toHaveCount(0); await expect(page.locator('#search-tabs [role=tab]')).toHaveCount(0);
});

test('inactive deletion and tab changes preserve per-search drafts without reloading active results', async ({ page }) => {
  const other = { ...search(), id: 'search-2', title: 'Garden desk', query: 'Garden jobs' }; const calls = await mockApi(page, { ...saved, 'GET /searches': { items: [search(), other] }, 'GET /searches/search-2/results': completed([job(2)], 1, 'search-2'), 'DELETE /searches/search-2': {} }); await page.goto('/'); await expect(page.getByRole('tab', { name: 'Library desk' })).toHaveAttribute('aria-selected', 'true'); await expect(page.locator('#query')).toHaveValue('Remote library jobs'); await page.locator('#query').fill('Unsent library draft'); await page.getByRole('tab', { name: 'Garden desk' }).click(); await page.locator('#query').fill('Unsent garden draft'); await page.getByRole('tab', { name: 'Library desk' }).click(); await expect(page.locator('#query')).toHaveValue('Unsent library draft'); const before = calls.filter(call => call.key === 'GET /searches/search-1/results').length;
  await page.getByRole('button', { name: 'Delete Garden desk' }).click(); await page.locator('#confirm-delete-search').click(); await expect(page.getByRole('tab', { name: 'Garden desk' })).toHaveCount(0); await expect(page.locator('#query')).toHaveValue('Unsent library draft'); expect(calls.filter(call => call.key === 'GET /searches/search-1/results').length).toBe(before);
});

test('unsafe source URLs cause an explicit contract error; the language filter stays and optional surfaces are absent', async ({ page }) => {
  await mockApi(page, { ...saved, 'GET /searches/search-1/results': completed([{ ...job(1), sourceUrl: 'javascript:alert(1)' }]) }); await page.goto('/'); await expect(page.locator('#feed-status')).toContainText('invalid position source URL'); await expect(page.locator('[data-job]')).toHaveCount(0); await expect(page.locator('#posting-languages')).toBeVisible(); await expect(page.locator('#followed-only')).toHaveCount(0); await expect(page.locator('#hiring-wire')).toHaveCount(0);
});

test('an incorrect deletion code keeps the account and accepted results intact', async ({ page }) => {
  await mockApi(page, { ...saved, 'DELETE /account': { status: 400, body: { error: { code: 'code_invalid', message: 'Synthetic refusal.' } } } }); await page.goto('/'); await expect(page.locator('[data-job]')).toHaveCount(1);
  await page.getByRole('button', { name: 'Settings', exact: true }).click(); await page.getByRole('button', { name: 'Delete account', exact: true }).click(); await requestDeletionCode(page); await enterDeletionCode(page, '00000000');
  await expect(page.locator('#delete-account-status')).toContainText('Synthetic refusal.'); await expect(page.locator('[data-job]')).toHaveCount(1); await expect(page.locator('#sign-in-dialog')).not.toBeVisible(); await expect(page.locator('#delete-code')).toHaveValue('00000000'); await expect(page.locator('#delete-code')).toBeFocused(); await expect(page.locator('#delete-code')).toHaveAttribute('aria-invalid', 'true');
  await page.keyboard.press('Escape'); await page.getByRole('button', { name: 'Settings', exact: true }).click(); await page.getByRole('button', { name: 'Delete account', exact: true }).click(); await expect(page.locator('#delete-code')).toBeFocused();
});

test('a pending company task resumes after polling failure without a duplicate submission', async ({ page }) => {
  let attempts = 0; const calls = await mockApi(page, { 'POST /company-requests': { httpStatus: 202, body: { request: companyRequest({ status: 'pending' }), task: task('company-task', 'pending', null, 'company_resolution') } }, 'GET /tasks/company-task': () => ++attempts === 1 ? { status: 503, body: { error: { code: 'unavailable', message: 'Task service unavailable.' } } } : task('company-task', 'succeeded', { request: companyRequest() }, 'company_resolution') });
  await page.goto('/#request'); await page.locator('#request-query').fill('Library'); await page.getByRole('button', { name: 'Find company' }).click(); await expect(page.locator('#request-status')).toContainText('Task service unavailable'); await page.getByRole('button', { name: 'Check again', exact: true }).click(); await expect(page.getByRole('heading', { name: 'Test Library' })).toBeVisible(); expect(calls.filter(call => call.key === 'POST /company-requests')).toHaveLength(1);
});

test('editing a warned query invalidates its old confirmation action', async ({ page }) => {
  await mockApi(page, { ...saved, 'PATCH /searches/search-1': { search: search(), task: task('warning-task') }, 'GET /tasks/warning-task': task('warning-task', 'warning', { proposal: proposal({ query: 'Warned request', message: 'Cannot check this.' }) }) });
  await page.goto('/');
  await expect(page.locator('[data-job]')).toHaveCount(1);
  await submit(page, 'Warned request');
  await expect(page.locator('#confirm-search-proposal')).toBeVisible();
  await page.locator('#query').fill('A different query');
  await expect(page.locator('#confirm-search-proposal')).toHaveCount(0);
});

test('an older save finishing cannot release the busy state of a newer tab submission', async ({ page }) => {
  let finishOld, finishNew;
  const oldResponse = new Promise(resolve => { finishOld = resolve; }), newResponse = new Promise(resolve => { finishNew = resolve; });
  const second = { ...search(), id: 'search-2', title: 'Garden desk', query: 'Garden jobs' };
  await mockApi(page, { ...saved, 'GET /searches': { items: [search(), second] }, 'GET /searches/search-2/results': completed([job(2)], 1, 'search-2'), 'PATCH /searches/search-1': async () => { await oldResponse; return { search: search(2, 'Old changed request') }; }, 'PATCH /searches/search-2': async () => { await newResponse; return { search: { ...second, revision: 2, query: 'New changed request' } }; } });
  await page.goto('/'); await submit(page, 'Old changed request'); await page.getByRole('tab', { name: 'Garden desk' }).click(); await submit(page, 'New changed request');
  await expect(page.locator('#job-search button[type=submit]')).toBeDisabled(); finishOld(); await page.waitForTimeout(100); await expect(page.locator('#job-search button[type=submit]')).toBeDisabled();
  finishNew(); await expect(page.locator('#job-search button[type=submit]')).toBeEnabled(); await expect(page.locator('#query')).toHaveValue('New changed request');
});

test('configured authentication availability is enforced independently of reviewed policies', async ({ page }) => {
  await mockApi(page, { 'GET /session': session({ user: null, authentication: { method: 'email_code', loginEnabled: false, codesEnabled: false, reason: 'dependency_unavailable', personCheck: null, pendingCode: null, codesResumeAt: null } }) }); await page.goto('/'); await page.locator('#header-sign-in').click(); await expect(page.locator('#sign-in-form')).toBeHidden(); await expect(page.locator('#sign-in-unavailable')).toContainText('unavailable right now');
});

for (const [language, prefix, search, signIn] of [['en', '', 'Search is unavailable right now. Try again later.', 'Sign-in is unavailable right now. Try again later.'],
  ['de', '/de', 'Die Suche ist gerade nicht möglich. Versuche es später erneut.', 'Die Anmeldung ist gerade nicht möglich. Versuche es später erneut.'],
  ['fr', '/fr', 'La recherche est momentanément indisponible. Réessayez plus tard.', 'La connexion est momentanément indisponible. Réessayez plus tard.'],
  ['it', '/it', 'La ricerca non è disponibile al momento. Riprova più tardi.', 'L’accesso non è disponibile al momento. Riprova più tardi.'],
  ['es', '/es', 'No se puede buscar ahora. Vuelve a intentarlo más tarde.', 'No se puede iniciar sesión ahora. Vuelve a intentarlo más tarde.']]) test(`while search and sign-in are closed the page says so before the reader writes (${language})`, async ({ page }) => {
  await mockApi(page, { 'GET /session': session({ user: null, visitor: null, authentication: { method: 'email_code', loginEnabled: false, codesEnabled: false, reason: 'policy_unavailable', personCheck: null, pendingCode: null, codesResumeAt: null },
    capabilities: { search: false, visitorSearch: false, companyRequests: false } }) });
  await page.goto(`${prefix}/`); await expect(page.locator('#search-status')).toHaveText(search);
  await page.evaluate(() => { location.hash = '#request'; });
  await expect(page.locator('#request-closed')).toHaveText(signIn);
  for (const field of ['#request-query', '#request-scope']) await expect(page.locator(field)).toHaveJSProperty('readOnly', true);
  await expect(page.locator('#request-form button')).toBeDisabled();
});

for (const reason of ['policy_unavailable', 'dependency_unavailable']) test(`a lead typed before sign-in closes (${reason}) stays readable and can be sent once sign-in is open again`, async ({ page }) => {
  let open = true; const before = session({ user: null });
  // The server's own closed answer (server/http.mjs): nothing is on offer, and the visitor is still named.
  const closed = { ...before, capabilities: { ...before.capabilities, search: false, companyRequests: false, visitorSearch: false },
    authentication: { ...before.authentication, loginEnabled: false, codesEnabled: false, reason },
    policies: reason === 'policy_unavailable' ? { ...before.policies, reviewed: false, reviewedLocale: null } : before.policies };
  const calls = await mockApi(page, { 'GET /session': () => open ? before : closed });
  // The reader comes back to the tab, and the page reads the session again.
  const comeBack = () => page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); });
  const query = page.locator('#request-query'), scope = page.locator('#request-scope'), send = page.getByRole('button', { name: 'Find company' });
  await page.goto('/#request'); await query.fill('A local museum'); await scope.fill('Its archive');
  await expect(page.locator('#request-closed')).toBeHidden(); await expect(send).toBeEnabled();
  open = false; await comeBack(); await expect(page.locator('#request-closed')).toHaveText('Sign-in is unavailable right now. Try again later.');
  for (const [field, text] of [[query, 'A local museum'], [scope, 'Its archive']]) { await expect(field).toHaveValue(text); await expect(field).toHaveJSProperty('readOnly', true); }
  await expect(send).toBeDisabled(); await expect(page.getByText('Your searches without an account no longer exist.')).toHaveCount(0);
  open = true; await comeBack(); await expect(page.locator('#request-closed')).toBeHidden(); await expect(query).toHaveJSProperty('readOnly', false);
  await expect(query).toHaveValue('A local museum'); await expect(scope).toHaveValue('Its archive');
  // Sending asks a signed-out reader to sign in first, and the lead waits.
  await send.click(); await expect(page.locator('#sign-in-dialog')).toBeVisible(); await expect(page.locator('#sign-in-form')).toBeVisible();
  await expect(query).toHaveValue('A local museum'); expect(calls.some(call => call.key === 'POST /company-requests')).toBe(false);
});

for (const [reader, overrides, prefix] of [['an account', {}, ''], ['a signed-out reader', { user: null }, '/visitor']]) test(`${reader} with accepted searches is told that they remain while only interpretation is unavailable, and not once the site closes`, async ({ page }) => {
  const base = session(overrides), outage = { ...base, capabilities: { ...base.capabilities, search: false } };
  const closed = { ...base, capabilities: { ...outage.capabilities, companyRequests: false, visitorSearch: false }, policies: { ...base.policies, reviewed: false, reviewedLocale: null },
    authentication: { ...base.authentication, loginEnabled: false, codesEnabled: false, reason: 'policy_unavailable' } };
  let current = outage;
  await mockApi(page, { 'GET /session': () => current, [`GET ${prefix}/searches`]: { items: [search()] }, [`GET ${prefix}/searches/search-1/results`]: completed() });
  await page.goto('/'); await expect(page.getByRole('tab', { name: 'Library desk' })).toBeVisible();
  await expect(page.locator('#search-status')).toHaveText('Search interpretation is unavailable right now. Your accepted searches remain available.');
  current = closed; await page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); });
  await expect(page.locator('#search-status')).toHaveText('Search is unavailable right now. Try again later.');
});

test('guest company submission prompts sign-in without a model POST or clearing either draft', async ({ page }) => {
  const calls = await mockApi(page, { 'GET /session': session({ user: null, capabilities: { search: false, companyRequests: true } }) });
  await page.goto('/'); await expect(page.locator('#job-search button[type=submit]')).toBeDisabled(); await page.locator('#query').fill('Part-time museum jobs');
  await page.getByRole('link', { name: 'Companies', exact: true }).click(); await page.getByRole('link', { name: 'Request a company +' }).click();
  await expect(page.locator('#request-closed')).toBeHidden(); await page.locator('#request-query').fill('A local museum'); await page.getByRole('button', { name: 'Find company' }).click();
  await expect(page.locator('#sign-in-dialog')).toBeVisible(); await expect(page.locator('#request-query')).toHaveValue('A local museum'); await expect(page.locator('#query')).toHaveValue('Part-time museum jobs');
  expect(calls.some(call => call.key === 'POST /company-requests')).toBe(false); await expect(page.locator('#service-notice')).toBeHidden(); await expect(page.locator('#search-status')).not.toContainText('expired');
});

test('a short mobile company list stays empty below the fold until its real slot is visible', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 420 });
  const items = Array.from({ length: 10 }, (_, index) => ({ ...company, id: `company-${index}`, name: `Library ${index}` }));
  await mockApi(page, { ...saved, 'GET /companies': { items } });
  const rows = '#company-list [data-company]', tail = '#company-tail';
  await page.goto('/companies');
  // Mid-list: rows wait below the fold, and the tail shows neither the loading line nor the end line.
  await expect(page.locator('#company-scroll-status')).toHaveText('');
  await expect.poll(() => page.locator(tail).evaluate(element => element.getBoundingClientRect().top)).toBeGreaterThan(420);
  await page.waitForTimeout(600); await expect(page.locator(rows)).toHaveCount(0);
  await page.locator(tail).scrollIntoViewIfNeeded(); await expect.poll(() => page.locator(rows).count()).toBeGreaterThan(0); await capture(page, 'mobile-companies');
  await page.evaluate(() => scrollTo(0, 0)); await page.waitForTimeout(500); const stopped = await page.locator(rows).count();
  await page.waitForTimeout(600); expect(await page.locator(rows).count()).toBe(stopped); expect(stopped).toBeLessThan(10);
});

test('the first job page appears whole; company initial fills measure wrapped row geometry instead of assuming a fixed row height', async ({ page }) => {
  const tallTitle = 'Long role title with detailed responsibilities '.repeat(18);
  const tallDescription = 'Imported company description with several lines of public evidence. '.repeat(25);
  await mockApi(page, { ...saved, 'GET /searches/search-1/results': completed(Array.from({ length: 12 }, (_, index) => ({ ...job(index), title: tallTitle + index }))), 'GET /companies': { items: Array.from({ length: 12 }, (_, index) => ({ ...company, id: `company-${index}`, description: tallDescription })) } });
  await page.goto('/'); await expect(page.locator('#feed [data-job]')).toHaveCount(12);
  for (const [route, rows] of [['/companies', '#company-list [data-company]']]) {
    await page.goto(route); await expect.poll(() => page.locator(rows).count()).toBeGreaterThan(0); await page.waitForTimeout(550);
    const tops = await page.locator(rows).evaluateAll(elements => elements.map(element => element.getBoundingClientRect().top));
    expect(tops.every(top => top < 1100)).toBe(true); expect(tops.length).toBeLessThan(12);
  }
});

test('logout and deletion mutations send the JSON object required by the HTTP boundary', async ({ page }) => {
  let signedOut = false;
  const calls = await mockApi(page, { ...saved, 'GET /session': () => session({ user: signedOut ? null : { id: 'reader', email: 'tester@example.test' } }), 'DELETE /searches/search-1': { deleted: true }, 'POST /company-requests': { request: companyRequest() }, 'DELETE /company-requests/request-1': { deleted: true }, 'POST /session/logout': () => { signedOut = true; return {}; } });
  await page.goto('/'); await expect(page.getByRole('tab', { name: 'Library desk' })).toBeVisible();
  await page.getByRole('button', { name: 'Delete Library desk' }).click(); await page.locator('#confirm-delete-search').click(); await expect(page.getByRole('tab', { name: 'Library desk' })).toHaveCount(0);
  await page.getByRole('link', { name: 'Companies', exact: true }).click(); await page.getByRole('link', { name: 'Request a company +' }).click(); await page.locator('#request-query').fill('Library'); await page.getByRole('button', { name: 'Find company' }).click(); await page.getByRole('button', { name: 'Not this company' }).click(); await expect(page.locator('#request-query')).toBeVisible();
  await page.getByRole('button', { name: 'Settings', exact: true }).click(); await page.getByRole('button', { name: 'Log out ↗', exact: true }).click(); await expect(page.locator('#header-sign-in')).toBeVisible();
  expect(await page.evaluate(() => Object.keys(localStorage))).toEqual(['justup.signed-in-before']);
  for (const key of ['DELETE /searches/search-1', 'DELETE /company-requests/request-1', 'POST /session/logout']) {
    const call = calls.find(item => item.key === key); expect(call, key).toBeTruthy(); expect(call.headers['content-type']).toBe('application/json'); expect(call.body).toEqual({}); expect(call.headers['x-csrf-token']).toBe('test-only-csrf');
  }
});

test('reported salary ranges show their currency, bounds in thousands and any period other than a year, skills follow the pay, and unknown pay is omitted', async ({ page }) => {
  const cases = [
    { salary: { min: 80000, max: 110000, currency: 'USD', period: 'year' }, expected: 'USD 80k–110k' },
    { salary: { min: 6000, max: null, currency: 'CHF', period: 'month' }, expected: 'CHF 6k / month' },
    { salary: { min: null, max: 45.5, currency: 'EUR', period: 'hour' }, expected: 'Up to EUR 45.50 / hour' },
    { salary: { min: 300000, max: null, currency: 'JPY', period: null }, expected: 'JPY 300k' },
    { salary: { min: 400, max: 500, currency: 'GBP', period: 'fortnight' }, expected: 'GBP 400–500 / fortnight' },
    { salary: null, expected: null },
    { salary: { min: null, max: null, currency: 'USD', period: 'year' }, expected: null },
    { salary: { min: 80000, max: 110000, currency: 'USD', period: 'year' }, skills: ['Go'], expected: 'USD 80k–110k · Go' },
    { salary: null, skills: ['Go', 'Terraform'], expected: 'Go · Terraform' },
  ];
  await page.setViewportSize({ width: 1280, height: 2400 }); await mockApi(page, { ...saved, 'GET /searches/search-1/results': completed(cases.map((item, index) => ({ ...job(index), salary: item.salary, skills: item.skills ?? [] }))) }); await page.goto('/');
  for (const [index, item] of cases.entries()) {
    const row = page.locator(`[data-job="job-${index}"]`); await expect(row).toBeVisible();
    if (item.expected) await expect(row.locator('.job-salary')).toHaveText(item.expected);
    else { await expect(row.locator('.job-salary')).toHaveCount(0); await expect(row).not.toContainText('Salary not listed'); }
  }
});

test('a whole company list ends with the catalogue line', async ({ page }) => {
  await mockApi(page); await page.goto('/companies'); await expect(page.locator('#companies-page')).toBeVisible(); await expect(page.locator('#company-list [data-company]')).toHaveCount(1); await expect(page.locator('#company-scroll-status')).toContainText('All companies in our catalogue.');
  await expect(page.locator('#company-tail')).not.toContainText('Send us a lead'); await expect(page.getByRole('link', { name: 'Request a company +' })).toBeVisible(); await capture(page, 'desktop-companies');
  await page.getByRole('link', { name: 'Request a company +' }).click(); await expect(page.getByRole('button', { name: 'Find company' })).toBeEnabled();
});

test('a successful sign-in retains the visitor draft and uses the refreshed server CSRF', async ({ page }) => {
  let signedIn = false;
  const draft = 'Part-time museum work';
  const accountSession = () => session({ user: signedIn ? { id: 'reader', email: 'tester@example.test' } : null, csrfToken: signedIn ? 'fresh-account-csrf' : 'test-only-csrf' });
  const calls = await mockApi(page, {
    'GET /session': accountSession,
    'POST /auth/session': () => { signedIn = true; return accountSession(); },
    'POST /searches': { search: search(1, draft) },
    'GET /searches/search-1/results': completed(),
    'POST /session/logout': () => { signedIn = false; return {}; },
  });
  await page.goto('/'); await page.locator('#query').fill(draft); await page.locator('#header-sign-in').click(); await expect(page.locator('#sign-in-dialog')).toBeVisible();
  await expect(page.locator('#registration-age-notice')).toContainText('at least 18 and legally able');
  await signInWithCode(page);
  await expect(page.locator('#confirmation[role=status]')).toHaveText('You’re signed in. Your edition is ready.');
  await expect(page.locator('#sign-in-dialog')).not.toBeVisible(); await expect(page.locator('#header-sign-in')).toBeHidden(); await expect(page.locator('#query')).toHaveValue(draft);
  await expect(page.locator('#confirmation')).toBeEmpty();
  expect(calls.filter(call => call.key === 'POST /searches')).toHaveLength(0);
  await page.locator('#job-search button[type=submit]').click(); await expect(page.locator('[data-job]')).toHaveCount(1);
  const create = calls.find(call => call.key === 'POST /searches'); expect(create.headers['x-csrf-token']).toBe('fresh-account-csrf'); expect(create.body.query).toBe(draft);
  expect(calls.find(call => call.key === 'POST /auth/code').body).toEqual({ email: 'tester@example.test', acceptance: { usageVersion: 'test-v1', locale: 'en', adultAndCapable: true } });
  expect(calls.find(call => call.key === 'POST /auth/session').body).toEqual({ code: '12345678' });
  await page.getByRole('button', { name: 'Settings', exact: true }).click(); await page.getByRole('button', { name: 'Log out ↗', exact: true }).click();
  await expect(page.locator('#header-sign-in')).toBeVisible(); await expect(page.locator('[data-job]')).toHaveCount(0); await expect(page.getByRole('tab', { name: 'Library desk' })).toHaveCount(0); await expect(page.locator('#query')).toHaveValue('');
});

test('a sign-in whose reply is lost is confirmed from the session, and one that did not happen is not', async ({ page }) => {
  let user = null, attempts = 0;
  await mockApi(page, { 'GET /session': () => session({ user, csrfToken: user ? 'account-csrf' : 'test-only-csrf' }),
    'POST /auth/session': () => { if (++attempts === 2) user = { id: 'reader', email: 'tester@example.test' }; return { abort: true }; } });
  await page.goto('/'); await page.locator('#header-sign-in').click();
  await signInWithCode(page);
  await expect(page.locator('#auth-status')).not.toBeEmpty(); await expect(page.locator('#sign-in-confirm')).toBeEnabled();
  await expect(page.locator('#confirmation')).toBeEmpty();
  await page.locator('#sign-in-confirm').click();
  await expect(page.locator('#confirmation')).toHaveText('You’re signed in. Your edition is ready.');
  await expect(page.locator('#sign-in-dialog')).toBeHidden();
});

test('a session of another account is not confirmed as this sign-in', async ({ page }) => {
  let user = null;
  await mockApi(page, { 'GET /session': () => session({ user, csrfToken: user ? 'account-csrf' : 'test-only-csrf' }),
    'POST /auth/session': () => { user = { id: 'other', email: 'other@example.test' }; return {}; } });
  await page.goto('/'); await page.locator('#header-sign-in').click();
  const shown = await watchConfirmations(page);
  await signInWithCode(page);
  await expect(page.locator('#account-open .account-initials')).toHaveText('OT');
  expect(await shown()).toEqual([]);
});

test('closing a pending sign-in dialog prevents its late completion from refreshing account state', async ({ page }) => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const calls = await mockApi(page, { 'GET /session': session({ user: null }), 'POST /auth/session': async () => { await pending; return session(); } });
  await page.goto('/'); await page.locator('#query').fill('A visitor draft'); await page.locator('#header-sign-in').click();
  await signInWithCode(page);
  await expect.poll(() => calls.filter(call => call.key === 'POST /auth/session').length).toBe(1);
  await page.getByRole('button', { name: 'Close sign in', exact: true }).click(); release();
  await page.waitForTimeout(200); await expect(page.locator('#sign-in-dialog')).not.toBeVisible(); await expect(page.locator('#header-sign-in')).toBeVisible(); await expect(page.locator('#query')).toHaveValue('A visitor draft');
  expect(calls.filter(call => call.key === 'GET /session')).toHaveLength(1);
});

test('settings can open deletion confirmation and Escape restores a useful account control', async ({ page }) => {
  await mockApi(page); await page.goto('/');
  await page.getByRole('button', { name: 'Settings', exact: true }).click(); await expect(page.locator('#settings-dialog')).toBeVisible(); await capture(page, 'desktop-settings');
  await page.getByRole('button', { name: 'Delete account', exact: true }).click();
  await expect(page.locator('#delete-account-dialog')).toBeVisible(); await expect(page.locator('#settings-dialog')).not.toBeVisible();
  await expect(page.locator('#delete-account-dialog .dialog-actions').getByRole('button', { name: 'Keep account' })).toBeFocused(); await capture(page, 'desktop-delete-confirmation');
  await page.keyboard.press('Escape'); await expect(page.locator('#delete-account-dialog')).not.toBeVisible(); await expect(page.getByRole('button', { name: 'Settings', exact: true })).toBeFocused();
});

test('skip navigation focuses content and search tabs support keyboard changes without resubmitting drafts', async ({ page }) => {
  const other = { ...search(), id: 'search-2', title: 'Garden desk', query: 'Garden jobs' };
  const calls = await mockApi(page, { ...saved, 'GET /searches': { items: [search(), other] }, 'GET /searches/search-2/results': completed([job(2)], 1, 'search-2') });
  await page.goto('/'); await expect(page.getByRole('tab', { name: 'Library desk' })).toBeVisible();
  await page.keyboard.press('Tab'); await expect(page.getByRole('link', { name: 'Skip to content' })).toBeFocused(); await page.keyboard.press('Enter');
  await expect(page.locator('#main')).toBeFocused(); await expect(page).not.toHaveURL(/#main$/);
  const library = page.getByRole('tab', { name: 'Library desk' }), garden = page.getByRole('tab', { name: 'Garden desk' });
  await library.focus(); await page.keyboard.press('ArrowRight'); await expect(garden).toBeFocused(); await expect(garden).toHaveAttribute('aria-selected', 'true'); await expect(page.locator('#query')).toHaveValue('Garden jobs');
  await page.locator('#query').fill('Unsubmitted garden draft'); await garden.focus(); await page.keyboard.press('Home'); await expect(library).toBeFocused();
  await page.keyboard.press('End'); await expect(garden).toBeFocused(); await expect(page.locator('#query')).toHaveValue('Unsubmitted garden draft');
  expect(calls.some(call => call.key === 'POST /searches' || call.key.startsWith('PATCH /searches/'))).toBe(false);
  await page.getByRole('link', { name: 'Companies', exact: true }).click(); await page.getByRole('link', { name: 'Skip to content' }).focus(); await page.keyboard.press('Enter'); await expect(page.locator('#main')).toBeFocused(); await expect(page).toHaveURL(/companies$/);
});
