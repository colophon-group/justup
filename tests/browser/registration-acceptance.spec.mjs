// Outbound acceptance evidence only; fixture denials do not claim durable server acceptance.
import { expect, test } from '@playwright/test';
import { signInWithCode } from './sign-in.mjs';
import { mockApi, session } from './api-fixture.mjs';

const stopped = { status: 400, body: { error: { code: 'invalid_input', message: 'Synthetic stop before a code is sent.' } } };
const policies = (locale, patch = {}) => ({ locale, reviewedLocale: locale, fallback: false, reviewed: true, version: 'synthetic-current-v2',
  privacyUrl: `/privacy${locale === 'en' ? '' : '.' + locale}.html`, usageUrl: `/usage${locale === 'en' ? '' : '.' + locale}.html`, ...patch });
const accountSession = (locale, patch = {}) => session({ user: null, authentication: { method: 'email_code', loginEnabled: true, codesEnabled: true, reason: null, personCheck: null, pendingCode: null, codesResumeAt: null }, policies: policies(locale, patch) });
async function openSignIn(page, locale = 'en') {
  await page.goto(locale === 'en' ? '/' : `/${locale}/`);
  await page.locator('#header-sign-in').click();
  await page.locator('#sign-in-email').fill('reader@example.test');
}

for (const locale of ['en', 'de', 'fr', 'it', 'es']) {
  test(`${locale} sign-in affirms the current admitted version only on explicit submission`, async ({ page }) => {
    const calls = await mockApi(page, { 'GET /session': accountSession(locale), 'POST /auth/code': stopped });
    await openSignIn(page, locale);
    expect(calls.filter(call => call.key.startsWith('POST /auth/'))).toEqual([]);
    await page.locator('#auth-submit').click();
    await expect.poll(() => calls.filter(call => call.key === 'POST /auth/code').length).toBe(1);
    expect(calls.find(call => call.key === 'POST /auth/code').body).toEqual({ email: 'reader@example.test',
      acceptance: { usageVersion: 'synthetic-current-v2', locale, adultAndCapable: true } });
    await expect(page.locator('#sign-in-dialog')).toBeVisible();
    expect(calls.filter(call => call.key === 'POST /auth/session')).toEqual([]);
    expect(calls.filter(call => /activate|free-period/.test(call.key))).toEqual([]);
  });
}

for (const locale of ['en', 'de', 'fr', 'it', 'es']) {
  test(`the ${locale} sign-in dialog with its declaration fits a phone without scrolling`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await mockApi(page, { 'GET /session': accountSession(locale) });
    await openSignIn(page, locale);
    const dialog = page.locator('#sign-in-dialog');
    for (const part of ['#registration-age-notice', '#auth-submit']) await expect(dialog.locator(part)).toBeInViewport({ ratio: 1 });
    expect(await dialog.evaluate(node => [node.scrollWidth <= node.clientWidth, node.scrollHeight <= node.clientHeight])).toEqual([true, true]);
  });
}

test('an approved English document fallback records the requested German scope', async ({ page }) => {
  const calls = await mockApi(page, { 'GET /session': accountSession('de', { reviewedLocale: 'en', fallback: true, privacyUrl: '/privacy.html', usageUrl: '/usage.html' }), 'POST /auth/code': stopped });
  await openSignIn(page, 'de');
  await expect(page.locator('#policy-language-fallback')).toBeVisible();
  await page.locator('#auth-submit').click();
  await expect.poll(() => calls.filter(call => call.key === 'POST /auth/code').length).toBe(1);
  expect(calls.find(call => call.key === 'POST /auth/code').body.acceptance).toEqual({ usageVersion: 'synthetic-current-v2', locale: 'de', adultAndCapable: true });
});

test('missing version and mismatched requested policy locale never request a code', async ({ page }) => {
  for (const patch of [{ reviewed: false, reviewedLocale: null, version: null, privacyUrl: null, usageUrl: null }, { locale: 'en' }]) {
    const calls = await mockApi(page, { 'GET /session': accountSession('de', patch), 'POST /auth/code': stopped });
    await page.goto('/de/'); await page.locator('#header-sign-in').click();
    await expect(page.locator('#sign-in-form')).toBeHidden();
    expect(calls.filter(call => call.key.startsWith('POST /auth/'))).toEqual([]);
    await page.unroute('**/api/v1/**');
  }
});

test('a version admitted while the dialog is open is the one the next request accepts', async ({ page }) => {
  let version = 'synthetic-current-v2';
  const calls = await mockApi(page, { 'GET /session': () => accountSession('en', { version }), 'POST /auth/code': stopped });
  await openSignIn(page);
  version = 'synthetic-new-v3';
  const refreshed = page.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/session');
  await page.evaluate(() => window.dispatchEvent(new Event('pageshow'))); await (await refreshed).finished();
  await expect(page.locator('#auth-submit')).toBeEnabled(); await expect(page.locator('#sign-in-email')).toHaveValue('reader@example.test');
  await page.locator('#auth-submit').click();
  await expect.poll(() => calls.find(call => call.key === 'POST /auth/code')?.body.acceptance.usageVersion).toBe('synthetic-new-v3');
});

for (const change of ['version', 'locale']) {
  test(`a changed admitted ${change} while visitor draft saving is pending keeps the code step and sends no code`, async ({ page }) => {
    let locale = 'en', version = 'synthetic-current-v2', release;
    const pending = new Promise(resolve => { release = resolve; });
    const calls = await mockApi(page, { 'GET /session': () => accountSession(locale, { version }),
      'PATCH /visitor/workspace': async call => { await pending; return { revision: call.body.expectedRevision + 1,
        state: { activeSearchId: call.body.activeSearchId, drafts: call.body.drafts }, viewed: [], recoveredDrafts: [] }; } });
    await page.goto('/'); await page.locator('#query').fill('Part-time museum jobs');
    await page.locator('#header-sign-in').click(); await signInWithCode(page);
    await expect.poll(() => calls.filter(call => call.key === 'PATCH /visitor/workspace').length).toBe(1);
    const refreshed = page.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/session' && response.request().method() === 'GET');
    if (change === 'version') {
      version = 'synthetic-new-v3';
      await page.evaluate(() => window.dispatchEvent(new Event('pageshow')));
    } else {
      locale = 'de';
      await page.evaluate(() => { history.pushState({}, '', '/de/'); window.dispatchEvent(new PopStateEvent('popstate')); });
    }
    expect((await (await refreshed).json()).policies).toMatchObject({ locale, version, reviewed: true });
    await expect(page.locator('html')).toHaveAttribute('lang', locale);
    await expect(page.locator('#sign-in-code')).toHaveValue('12345678');
    await expect(page.locator('#sign-in-confirm')).toBeEnabled();
    release();
    await page.waitForTimeout(100);
    expect(calls.filter(call => call.key === 'POST /auth/session')).toEqual([]);
  });
}

// The Terms change while the reader waits for the code. A new code never accepts notices that were not on screen.
const sentence = 'By continuing, you accept the Terms and confirm that you are at least 18 and legally able to do so.';
const versions = calls => calls.filter(call => call.key === 'POST /auth/code').map(call => call.body.acceptance.usageVersion);

test('after a code that expired with the Terms, a new code goes back to the current Terms', async ({ page }) => {
  let version = 'synthetic-current-v2';
  const calls = await mockApi(page, { 'GET /session': () => accountSession('en', { version }),
    'POST /auth/session': { status: 410, body: { error: { code: 'code_expired', message: 'That code has expired. Send a new one to continue.' } } } });
  await openSignIn(page);
  await page.locator('#auth-submit').click(); await expect(page.locator('#sign-in-code')).toBeVisible();
  version = 'synthetic-new-v3';
  await page.locator('#sign-in-code').fill('12345678'); await page.locator('#sign-in-confirm').click();
  await expect(page.locator('#auth-status')).toHaveText('That code has expired. Send a new one to continue.');
  await page.locator('#sign-in-resend').click();
  await expect(page.locator('#registration-age-notice')).toHaveText(sentence);
  await expect(page.locator('#auth-status')).toHaveText('Accept the current Terms to continue.');
  await expect(page.locator('#sign-in-email')).toHaveValue('reader@example.test');
  expect(versions(calls)).toEqual(['synthetic-current-v2']);
  await page.locator('#auth-submit').click(); await expect(page.locator('#sign-in-code')).toBeVisible();
  expect(versions(calls)).toEqual(['synthetic-current-v2', 'synthetic-new-v3']);
});

test('a new code asked for under Terms the page does not know are replaced leads to the current ones', async ({ page }) => {
  let version = 'synthetic-current-v2';
  const calls = await mockApi(page, { 'GET /session': () => accountSession('en', { version }),
    'POST /auth/code': call => call.body.acceptance.usageVersion === version ? { requested: true }
      : { status: 409, body: { error: { code: 'terms_acceptance_required', message: 'Accept the current Terms to continue.' } } } });
  await openSignIn(page);
  await page.locator('#auth-submit').click(); await expect(page.locator('#sign-in-code')).toBeVisible();
  await page.locator('#sign-in-resend').click(); await expect(page.locator('#auth-status')).toHaveText('New code sent.');
  version = 'synthetic-new-v3';
  await page.locator('#sign-in-resend').click();
  await expect(page.locator('#registration-age-notice')).toHaveText(sentence);
  await expect(page.locator('#auth-status')).toHaveText('Accept the current Terms to continue.');
  await page.locator('#auth-submit').click(); await expect(page.locator('#sign-in-code')).toBeVisible();
  expect(versions(calls)).toEqual(['synthetic-current-v2', 'synthetic-current-v2', 'synthetic-current-v2', 'synthetic-new-v3']);
});
