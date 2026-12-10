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
  await expect(page.locator('#edition-date')).toHaveText('SUNDAY, 6 DECEMBER 2026');
  await expect(page.locator('#edition-date')).toHaveAttribute('datetime', '2026-12-06');
  expect(await topbarOrder(page)).toEqual(['nav', 'edition-date', 'header-sign-in', 'account-open']);
  await expect(page.locator('#header-sign-in')).toHaveCSS('background-color', 'rgb(17, 16, 14)');
  await expect(page.locator('#header-sign-in')).toHaveCSS('color', 'rgb(249, 231, 212)');
  await expect(page.locator('#account-open')).toHaveText('Settings');
  await expect(page.locator('#account-open .account-plan')).toHaveCount(0);
});

for (const [kind, fullAccess, legacy, badge, german] of [['paid', true, false, 'PLUS', 'PLUS'], ['cancelled', true, false, 'PLUS', 'PLUS'], ['free', true, false, 'FREE WEEK', 'KOSTENLOSE WOCHE'], ['free', true, true, 'WELCOME MONTH', 'WILLKOMMENSMONAT'], ['expired', false, false, 'FREE', 'KOSTENLOS']]) {
  test(`a signed-in ${legacy ? 'legacy ' : ''}${kind} account shows initials and the ${badge} badge`, async ({ page }) => {
    await mockApi(page, { 'GET /session': session({ access: { kind, fullAccess, legacy, billingEnabled: false, until: null } }) });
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

for (const locale of ['en', 'de', 'fr', 'it', 'es']) test(`the landing page states its source claim in ${locale} without a coverage check`, async ({ page }) => {
  await mockApi(page, { 'GET /session': session({ coverage: { kind: 'imported_snapshot', stale: true, verifiedAt: null, state: 'import_unavailable' } }) });
  await page.goto(locale === 'en' ? '/' : `/${locale}/`);
  const heading = page.getByRole('heading', { name: translate(locale, 'No agencies. No reposts.'), exact: true });
  await expect(heading).toBeVisible();
  const source = page.locator('#landing-overview .landing-feature', { has: heading });
  await expect(source.getByRole('paragraph')).toHaveText(translate(locale, 'Jobs come from employers’ own career pages. No recruitment agency listings or reposts from job aggregators or social media.'));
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
      'GET /session': session({ access: { kind: 'expired', fullAccess: false, billingEnabled: false } }),
      'GET /searches': { items: [search()] },
      'GET /searches/search-1/results': { ...completed(), ...(hidden ? { hiddenMatches: hidden } : {}) },
    });
    await page.goto('/');
    await expect(page.locator('#refresh-results')).toBeVisible();
    if (!hidden?.count) {
      await expect(page.locator('#hidden-matches-title')).toHaveText('Keep your search fresh.');
      await expect(page.locator('.access-stack')).toHaveCount(0);
      if (hidden?.status === 'exact') await expect(page.locator('#hidden-matches-status')).toHaveCount(0);
      else await expect(page.locator('#hidden-matches-status')).toHaveText(hidden?.status === 'pending' ? 'Checking recent hidden matches…' : hidden?.status === 'lower_bound' ? 'No recent hidden matches confirmed yet.' : 'The recent hidden-match count is unavailable.');
      return;
    }
    await expect(page.locator('#hidden-matches-title')).toHaveText(`${hidden.status === 'exact' ? '' : 'At least '}${hidden.count} recent matches hidden`);
    await expect(page.locator('.access-stack')).toHaveAttribute('aria-hidden', 'true');
    await expect(page.locator('.access-ghost')).toHaveCount(Math.min(4, hidden.count));
    await page.getByRole('button', { name: 'See Plus plans ↗', exact: true }).click();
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
  await expect(page.locator('#feed-status')).toContainText('Looking for more matches');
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

test('the Followed only control draws one tick on a transparent box', async ({ page }) => {
  const follows = session({ capabilities: { search: true, companyRequests: true, follows: true, viewed: false, preferences: false, sse: false, hiddenMatchCounts: false } });
  await mockApi(page, { 'GET /session': follows, 'GET /follows': { items: [] } });
  await page.goto('/');
  const box = page.locator('#followed-only');
  const marks = () => box.evaluate(el => ({
    before: getComputedStyle(el, '::before').content, beforeColor: getComputedStyle(el, '::before').color,
    after: getComputedStyle(el, '::after').content, background: getComputedStyle(el).backgroundColor,
  }));
  expect(await marks()).toEqual({ before: '"✓"', beforeColor: 'rgba(0, 0, 0, 0)', after: 'none', background: 'rgba(0, 0, 0, 0)' });
  await box.check();
  expect(await marks()).toEqual({ before: '"✓"', beforeColor: 'rgb(249, 231, 212)', after: 'none', background: 'rgb(17, 16, 14)' });
});

for (const width of [1411, 390]) test(`the empty sync status adds no space under the first-search form at ${width}px`, async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width, height: 1000 } });
  const page = await context.newPage(); await mockApi(page); await page.goto('/');
  const status = page.locator('#workspace-sync-status');
  await expect(status).toHaveAttribute('role', 'status'); await expect(status).toBeEmpty();
  const layout = await page.evaluate(() => {
    const box = selector => document.querySelector(selector).getBoundingClientRect();
    const style = getComputedStyle(document.querySelector('#workspace-sync-status'));
    return { height: box('#workspace-sync-status').height, margins: style.marginTop + ' ' + style.marginBottom,
      extra: box('.search-main').height - Math.max(box('#search-intro').bottom, box('.search-compose').bottom) + box('.search-main').top };
  });
  expect(layout.height).toBe(0); expect(layout.margins).toBe('0px 0px');
  expect(Math.abs(layout.extra)).toBeLessThan(1);
  await context.close();
});
