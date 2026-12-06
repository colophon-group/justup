// Product state follows server evidence independently of the deployment's audience.
import { expect, test } from '@playwright/test';
import { mockApi, session, search, job, completed } from './api-fixture.mjs';
import { translate } from '../../web/src/i18n/messages.ts';

test.beforeEach(async ({ page }) => { await page.setViewportSize({ width: 1280, height: 1100 }); });

test('account access and billing disclosures follow the session rather than a preview label', async ({ page }) => {
  await mockApi(page, { 'GET /session': session({ access: { kind: 'account', fullAccess: false, billingEnabled: true, description: 'Your membership has expired.' } }) });
  await page.goto('/');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(page.locator('#account-access')).toHaveText('Your membership has expired.');
  await expect(page.locator('#settings-content')).not.toContainText('Payments are not enabled');
  await expect(page.locator('.edition-note')).toHaveCount(0);
  await expect(page.getByRole('combobox', { name: /^Interface language/ })).toBeVisible();
  await expect(page.locator('#settings-dialog')).toHaveCSS('background-color', 'rgb(249, 231, 212)');
});

test('the footer carries the legal links and no coverage disclosure', async ({ page }) => {
  await mockApi(page, { 'GET /session': session({ coverage: { kind: 'catalogue', verifiedAt: null, stale: false, description: 'Coverage is limited to the listed career pages.' } }) });
  await page.goto('/');
  await expect(page.locator('#account-open')).toBeVisible();
  await expect(page.locator('#coverage-disclosure')).toHaveCount(0);
  await expect(page.locator('.policy-footer')).not.toContainText('Coverage is limited');
  await expect(page.locator('.policy-footer a')).toHaveText(['Privacy', 'Terms']);
  await expect(page.locator('.policy-footer a[href="/privacy.html"]')).toBeVisible();
  await expect(page.locator('.policy-footer a[href="/usage.html"]')).toBeVisible();
});

const editionDay = new Date('2026-12-06T10:00:00Z');
const topbarOrder = page => page.locator('.topbar > *').evaluateAll(nodes => nodes.filter(node => getComputedStyle(node).display !== 'none').map(node => node.id || node.tagName.toLowerCase()));

test('a visitor top bar reads nav, edition date, ink Sign in, then Settings', async ({ page }) => {
  await page.clock.setFixedTime(editionDay);
  await mockApi(page, { 'GET /session': session({ user: null }) });
  await page.goto('/');
  await expect(page.locator('#edition-date')).toHaveText('SUNDAY, DECEMBER 6, 2026');
  await expect(page.locator('#edition-date')).toHaveAttribute('datetime', '2026-12-06');
  expect(await topbarOrder(page)).toEqual(['nav', 'edition-date', 'header-sign-in', 'account-open']);
  await expect(page.locator('#header-sign-in')).toHaveCSS('background-color', 'rgb(17, 16, 14)');
  await expect(page.locator('#header-sign-in')).toHaveCSS('color', 'rgb(249, 231, 212)');
  await expect(page.locator('#account-open')).toHaveText('Settings');
  await expect(page.locator('#account-open .account-plan')).toHaveCount(0);
});

for (const [kind, fullAccess, badge, german] of [['paid', true, 'PLUS', 'PLUS'], ['cancelled', true, 'PLUS', 'PLUS'], ['free', true, 'TRIAL', 'PROBEWOCHE'], ['expired', false, 'FREE', 'KOSTENLOS']]) {
  test(`a signed-in ${kind} account shows initials and the ${badge} badge`, async ({ page }) => {
    await mockApi(page, { 'GET /session': session({ access: { kind, fullAccess, billingEnabled: false, until: null } }) });
    await page.goto('/');
    await expect(page.locator('#header-sign-in')).toHaveCount(0);
    await expect(page.locator('#account-open .account-initials')).toHaveText('TE');
    await expect(page.locator('#account-open .account-plan')).toHaveText(badge);
    await expect(page.getByRole('button', { name: 'Settings', exact: true })).toBeVisible();
    await page.goto('/de/');
    await expect(page.locator('#account-open .account-plan')).toHaveText(german);
    await expect(page.getByRole('button', { name: 'Einstellungen', exact: true })).toBeVisible();
  });
}

test('the top bar follows the interface locale for the date and controls', async ({ page }) => {
  await page.clock.setFixedTime(editionDay);
  await mockApi(page, { 'GET /session': session({ user: null }) });
  await page.goto('/de/');
  await expect(page.locator('#edition-date')).toHaveText('SONNTAG, 6. DEZEMBER 2026');
  await expect(page.locator('#header-sign-in')).toHaveText('Anmelden');
  await expect(page.locator('#account-open')).toHaveText('Einstellungen');
  await expect(page.locator('.policy-footer a')).toHaveText(['Datenschutz', 'Nutzungsbedingungen']);
});

test('at 390px the top bar drops the date and keeps the gear, Sign in and initials only', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockApi(page, { 'GET /session': session({ user: null }) });
  await page.goto('/');
  await expect(page.locator('#header-sign-in')).toBeVisible();
  expect(await topbarOrder(page)).toEqual(['nav', 'header-sign-in', 'account-open']);
  await expect(page.locator('#account-open .account-label')).toBeHidden();
  await expect(page.locator('#account-open svg')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Settings', exact: true })).toBeVisible();
  await mockApi(page, { 'GET /session': session({ access: { kind: 'paid', fullAccess: true, billingEnabled: false, until: null } }) });
  await page.reload();
  await expect(page.locator('#account-open .account-initials')).toBeVisible();
  await expect(page.locator('#account-open .account-plan')).toBeHidden();
  const width = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(width).toBeLessThanOrEqual(390);
});

const postingOriginAt = Date.parse('2026-11-01T12:00:00Z');
const verifiedOrigin = { kind: 'imported_snapshot', stale: false, verifiedAt: new Date(postingOriginAt - 1000).toISOString(),
  postingOrigin: 'direct_only', postingOriginExpiresAt: new Date(postingOriginAt + 5000).toISOString() };

for (const locale of ['en', 'de', 'fr', 'it', 'es']) test(`the landing page displays its verified origin claim in ${locale}`, async ({ page }) => {
  await page.clock.install({ time: new Date('2030-01-01T12:00:00Z') });
  await mockApi(page, { 'GET /session': session({ serverTime: new Date(postingOriginAt).toISOString(), coverage: verifiedOrigin }) });
  await page.goto(locale === 'en' ? '/' : `/${locale}/`);
  const source = page.locator('#landing-posting-origin');
  await expect(source.getByRole('heading')).toHaveText(translate(locale, 'No agencies. No reposts.'));
  await expect(source.getByRole('paragraph')).toHaveText(translate(locale, 'This verified edition lists jobs directly from employers. Open the original posting to read more and apply.'));
  if (locale === 'en') {
    await page.clock.runFor(6000);
    await expect(source.getByRole('heading')).toHaveText('The original source.');
  }
});

test('a session revalidation withdraws the origin claim when the current sweep no longer carries it', async ({ page }) => {
  let coverage = verifiedOrigin;
  await mockApi(page, { 'GET /session': () => session({ serverTime: new Date(postingOriginAt).toISOString(), coverage }) });
  await page.goto('/');
  const heading = page.locator('#landing-posting-origin').getByRole('heading');
  await expect(heading).toHaveText('No agencies. No reposts.');
  const { postingOrigin, postingOriginExpiresAt, ...withoutClaim } = verifiedOrigin;
  coverage = withoutClaim;
  await page.evaluate(() => window.dispatchEvent(new Event('pageshow')));
  await expect(heading).toHaveText('The original source.');
});

test('a backward wall-clock change cannot revive an expired claim after returning to jobs', async ({ page }) => {
  const browserTime = Date.parse('2030-01-01T12:00:00Z');
  await page.clock.install({ time: browserTime });
  const calls = await mockApi(page, { 'GET /session': session({ serverTime: new Date(postingOriginAt).toISOString(), coverage: verifiedOrigin }) });
  await page.goto('/');
  const source = page.locator('#landing-posting-origin').getByRole('heading');
  await expect(source).toHaveText('No agencies. No reposts.');
  const sessionReads = calls.filter(call => call.key === 'GET /session').length;
  await page.clock.setSystemTime(browserTime - 30_000);
  await page.getByRole('link', { name: 'Browse included companies' }).click();
  await expect(page).toHaveURL(/\/companies$/u);
  await page.clock.runFor(6000);
  await page.evaluate(() => {
    history.pushState(null, '', '/#jobs');
    dispatchEvent(new PopStateEvent('popstate'));
  });
  await expect(source).toBeVisible();
  await expect(source).toHaveText('The original source.');
  expect(calls.filter(call => call.key === 'GET /session')).toHaveLength(sessionReads);
});

test('checking new positions refreshes the accepted revision without interpreting the unsent draft', async ({ page }) => {
  let results = 0;
  const calls = await mockApi(page, {
    'GET /searches': { items: [search()] },
    'GET /searches/search-1/results': () => completed([job(++results)]),
  });
  await page.goto('/');
  await expect(page.locator('[data-job="job-1"]')).toBeVisible();
  await page.locator('#query').fill('An unsent museum search');
  await page.getByRole('button', { name: 'Check for new positions', exact: true }).click();
  await expect(page.locator('[data-job="job-2"]')).toBeVisible();
  await expect(page.locator('[data-job="job-1"]')).toHaveCount(0);
  await expect(page.locator('#query')).toHaveValue('An unsent museum search');
  const reads = calls.filter(call => call.key === 'GET /searches/search-1/results');
  expect(reads).toHaveLength(2);
  expect(reads.every(call => call.url.searchParams.get('revision') === '1' && !call.url.searchParams.has('cursor'))).toBe(true);
  expect(calls.some(call => call.key.startsWith('POST /searches') || call.key.startsWith('PATCH /searches'))).toBe(false);
});

for (const hidden of [{ count: 7, status: 'exact' }, { count: 3, status: 'lower_bound' }, { count: 0, status: 'lower_bound' }, { count: 0, status: 'exact' }, { count: null, status: 'pending' }, { count: null, status: 'unavailable' }, null]) {
  test(`hidden-match access notice uses only reported counts: ${JSON.stringify(hidden)}`, async ({ page }) => {
    await mockApi(page, {
      'GET /session': session({ access: { kind: 'account', fullAccess: false, billingEnabled: false } }),
      'GET /searches': { items: [search()] },
      'GET /searches/search-1/results': { ...completed(), ...(hidden ? { hiddenMatches: hidden } : {}) },
    });
    await page.goto('/');
    await expect(page.locator('#refresh-results')).toBeVisible();
    if (hidden?.status === 'exact' && hidden.count === 0) {
      await expect(page.locator('#hidden-matches')).toHaveCount(0); return;
    }
    if (!hidden?.count) {
      await expect(page.locator('#hidden-matches-title')).toHaveText(hidden?.status === 'pending' ? 'Checking recent hidden matches…' : hidden?.status === 'lower_bound' ? 'No recent hidden matches confirmed yet.' : 'The recent hidden-match count is unavailable.');
      await expect(page.locator('.compressed-matches')).toHaveCount(0); return;
    }
    await expect(page.locator('#hidden-matches-title')).toHaveText(`${hidden.status === 'exact' ? '' : 'At least '}${hidden.count} recent matches hidden`);
    await expect(page.locator('.compressed-matches')).toHaveAttribute('aria-hidden', 'true');
    await page.getByRole('button', { name: 'Account access ↗', exact: true }).click();
    await expect(page.locator('#settings-dialog')).toBeVisible();
  });
}

for (const requiresInvitation of [false, true, undefined]) {
  test(`registration invitation requirement follows the server, defaulting closed: ${requiresInvitation}`, async ({ page }) => {
    const authentication = { method: 'username_password', loginEnabled: true, registrationEnabled: true, reason: null, ...(requiresInvitation === undefined ? {} : { requiresInvitation }) };
    let signedIn = false;
    const calls = await mockApi(page, {
      'GET /session': () => session({ user: signedIn ? { id: 'reader', username: 'tester' } : null, authentication }),
      'POST /auth/register': () => { signedIn = true; return {}; },
    });
    await page.goto('/'); await page.locator('#header-sign-in').click();
    await page.locator('#auth-register').check();
    await page.locator('#auth-username').fill('tester'); await page.locator('#auth-password').fill('test-only-password');
    if (requiresInvitation !== false) {
      await expect(page.locator('#auth-invite')).toBeVisible();
      await expect(page.locator('#auth-invite')).toHaveAttribute('required', '');
      await page.locator('#auth-submit').click();
      expect(calls.some(call => call.key === 'POST /auth/register')).toBe(false);
      await page.locator('#auth-invite').fill('test-only-invitation');
    } else {
      await expect(page.locator('#auth-invite-field')).toBeHidden();
      await expect(page.locator('#auth-invite')).not.toHaveAttribute('required', '');
    }
    await page.locator('#auth-submit').click();
    await expect(page.locator('#sign-in-dialog')).not.toBeVisible();
    const register = calls.find(call => call.key === 'POST /auth/register');
    expect(register.body).toEqual({ username: 'tester', password: 'test-only-password', acceptance: { usageVersion: 'test-v1', locale: 'en', adultAndCapable: true }, ...(requiresInvitation !== false ? { inviteCode: 'test-only-invitation' } : {}) });
  });
}

test('a manual refresh does not reuse the previous reveal count for offscreen new results', async ({ page }) => {
  await page.clock.install();
  await page.setViewportSize({ width: 375, height: 420 });
  let reads = 0, release;
  const refreshed = new Promise(resolve => { release = resolve; });
  await mockApi(page, {
    'GET /searches': { items: [search()] },
    'GET /searches/search-1/results': async () => {
      const batch = ++reads;
      if (batch > 1) await refreshed;
      return completed(Array.from({ length: 10 }, (_, index) => job(batch * 100 + index)));
    },
  });
  await page.goto('/');
  await expect(page.locator('#feed-status')).toContainText('Still checking');
  await page.locator('#feed-tail').scrollIntoViewIfNeeded();
  await page.clock.runFor(500);
  await expect.poll(() => page.locator('[data-job]').count()).toBeGreaterThan(0);
  await page.locator('#refresh-results').click();
  await expect.poll(() => reads).toBe(2);
  // Pin the real slot outside the viewport before releasing refreshed network data.
  await page.evaluate(() => scrollTo(0, 0));
  await expect.poll(() => page.locator('#feed-tail').evaluate(element => element.getBoundingClientRect().top)).toBeGreaterThan(420);
  release();
  await expect(page.locator('#refresh-results')).toBeEnabled();
  await page.clock.runFor(600);
  await expect(page.locator('[data-job]')).toHaveCount(0);
});
