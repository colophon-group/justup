// The membership page in each access state at desktop and phone widths: its controls, buying through the
// hosted Checkout URL the server returns, starting the free week, and the links that lead to it.
import { expect, test } from '@playwright/test';
import { mockApi, session, access, capture } from './api-fixture.mjs';

const now = new Date('2026-12-10T12:00:00.000Z');
const checkoutUrl = 'https://checkout.stripe.com/c/pay/cs_test_fixture';
const visitor = session({ user: null, access: access.visitor, capabilities: { search: true, visitorSearch: true } });
const account = accessState => session({ access: accessState });
const ready = { kind: 'ready', fullAccess: false, legacy: false, billingEnabled: true, canActivateFreePeriod: true, description: 'Your free period is ready to start.' };
const limited = { kind: 'limited', fullAccess: false, legacy: false, billingEnabled: true, canActivateFreePeriod: false, description: 'Verify your account to start your free period.' };
const freeHint = 'No automatic charge at the end of your free period.';
const plusHint = 'Cancelling renewal keeps access open through your paid period.';
const states = {
  visitor: { session: visitor, heading: 'Keep your edition coming.', freeWeek: true, status: null, purchase: true, hint: freeHint },
  freeWeekAvailable: { session: account(ready), heading: 'Keep your edition coming.', freeWeek: true, status: null, purchase: true, hint: freeHint },
  unverified: { session: account(limited), heading: 'Keep your edition coming.', freeWeek: false, status: null, purchase: true, hint: freeHint },
  freeWeek: { session: account(access.freeWeek), heading: 'Keep your edition coming.', freeWeek: false, status: ['Free week active', 'Full access until 17 December 2026.'], purchase: true, hint: freeHint },
  welcomeMonth: { session: account(access.welcomeMonth), heading: 'Keep your edition coming.', freeWeek: false, status: ['Welcome month', 'Full access until 5 January 2027.'], purchase: true, hint: freeHint },
  plus: { session: account(access.plus), heading: 'Your Plus edition.', freeWeek: false, status: ['Plus active', 'Renews on 10 January 2027.'], purchase: false, hint: plusHint },
  cancelled: { session: account({ ...access.plus, kind: 'cancelled' }), heading: 'Your Plus edition.', freeWeek: false, status: ['Plus active', 'Access continues until 10 January 2027.'], purchase: false, hint: plusHint },
  pastDue: { session: account({ ...access.plus, kind: 'past_due' }), heading: 'Your Plus edition.', freeWeek: false, status: ['Plus active', 'Access continues until 10 January 2027.'], purchase: false, hint: plusHint },
  freePeriodEnded: { session: account(access.freePeriodEnded), heading: 'Keep your edition coming.', freeWeek: false, status: null, purchase: true, hint: freeHint },
  paidEnded: { session: account(access.paidEnded), heading: 'Keep your edition coming.', freeWeek: false, status: null, purchase: true, hint: freeHint },
};
// D38: the product never reads as unfinished, and prices are not illustrative.
const unfinished = /illustrative|prototype|preview|beta|coming soon|not open yet|payments are not enabled/i;

const openMembership = async (page, current, handlers = {}) => {
  await page.clock.setFixedTime(now);
  const calls = await mockApi(page, { 'GET /session': current, ...handlers });
  await page.goto('/#membership');
  const membership = page.locator('#membership-page');
  await expect(membership).toBeVisible();
  return { membership, calls };
};

for (const width of [1411, 390]) {
  test.describe(`at ${width}px`, () => {
    test.beforeEach(async ({ page }) => { await page.setViewportSize({ width, height: 900 }); });

    for (const [name, state] of Object.entries(states)) {
      test(`the membership page shows the ${name} state`, async ({ page }) => {
        const { membership } = await openMembership(page, state.session);
        await expect(page).toHaveTitle('Your access — Justup');
        await expect(membership.getByRole('heading', { level: 1 })).toHaveText(state.heading);
        await expect(membership.locator('.section-heading .eyebrow')).toHaveText('Justup Plus');
        await expect(membership.locator('.membership-pitch h2')).toHaveText('Full access.Clear sources.');
        await expect(membership.locator('.membership-pitch li')).toHaveText(['Every eligible match from the last 14 days', 'Live updates as matching jobs arrive', 'Saved searches and followed companies', 'Priority for your company requests']);
        await expect(membership.locator('.membership-trial')).toHaveCount(state.freeWeek ? 1 : 0);
        if (state.freeWeek) {
          await expect(membership.locator('.membership-trial h2')).toHaveText('Start with full access.');
          await expect(membership.getByRole('button', { name: 'Start your free week ↗', exact: true })).toBeVisible();
        }
        if (state.status) await expect(membership.locator('.membership-status')).toHaveText(state.status.join(''));
        else await expect(membership.locator('.membership-status')).toHaveCount(0);
        const radios = membership.getByRole('radio');
        if (state.purchase) {
          await expect(membership.getByRole('group', { name: 'Choose your rhythm' })).toBeVisible();
          await expect(membership.locator('.plan-option')).toHaveText(['WeeklyCancel renewal at any time$3/week', 'MonthlyCancel renewal at any time$10/month']);
          await expect(membership.getByRole('radio', { name: /Monthly/ })).toBeChecked();
          await expect(membership.getByRole('button', { name: 'Continue with Plus ↗', exact: true })).toBeEnabled();
        } else {
          await expect(radios).toHaveCount(0);
          await expect(membership.locator('#membership-submit')).toHaveCount(0);
        }
        await expect(membership.locator('.membership-choice > .settings-hint')).toHaveText(state.hint);
        await expect(membership).not.toContainText(unfinished);
        // Two columns on desktop, one on a phone; nothing wider than the screen.
        const [pitch, choice] = await Promise.all([membership.locator('.membership-pitch').boundingBox(), membership.locator('.membership-choice').boundingBox()]);
        if (width === 1411) expect(Math.abs(choice.y - pitch.y)).toBeLessThan(2);
        else expect(choice.y).toBeGreaterThan(pitch.y + pitch.height);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        await capture(page, `${width === 390 ? 'm390' : 'desktop'}-membership-${name}`);
      });
    }

    test('buying asks the server for Checkout with the chosen plan and follows the URL it returns', async ({ page }) => {
      await page.route('https://checkout.stripe.com/**', route => route.fulfill({ contentType: 'text/html', body: '<title>Checkout</title><p>Hosted checkout</p>' }));
      const operation = status => ({ operation: { id: '0b7e8f2c-1d2e-4f3a-9b8c-7d6e5f4a3b2c', kind: 'checkout', status, url: status === 'ready' ? checkoutUrl : null, expiresAt: null, retryAfterMs: status === 'ready' ? null : 50, error: null } });
      const { membership, calls } = await openMembership(page, account(access.freePeriodEnded), {
        'POST /account/billing/checkout': { status: 202, body: operation('pending') },
        'GET /account/billing/operations/0b7e8f2c-1d2e-4f3a-9b8c-7d6e5f4a3b2c': operation('ready'),
      });
      await membership.getByRole('radio', { name: /Weekly/ }).check();
      await membership.getByRole('button', { name: 'Continue with Plus ↗', exact: true }).click();
      await page.waitForURL(checkoutUrl);
      const posts = calls.filter(call => call.key === 'POST /account/billing/checkout');
      expect(posts).toHaveLength(1);
      expect(posts[0].body.plan).toBe('weekly');
      expect(posts[0].body.requestKey).toMatch(/^[A-Za-z0-9_.:-]{1,128}$/);
      expect(posts[0].headers['x-csrf-token']).toBe('test-only-csrf');
    });

    test('a Checkout the server cannot open is reported, and buying can be tried again', async ({ page }) => {
      let attempts = 0;
      const { membership } = await openMembership(page, account(access.paidEnded), {
        'POST /account/billing/checkout': () => { attempts++; return { status: 409, body: { error: { code: 'billing_pending', message: 'A billing operation is already in progress.' } } }; },
      });
      const buy = membership.getByRole('button', { name: 'Continue with Plus ↗', exact: true });
      await buy.click();
      await expect(membership.locator('#membership-status')).toHaveText('A billing operation is already in progress.');
      await expect(buy).toBeEnabled();
      await buy.click();
      await expect.poll(() => attempts).toBe(2);
    });

    test('a visitor signs in to start the free week or to buy', async ({ page }) => {
      const { membership } = await openMembership(page, visitor);
      await membership.getByRole('button', { name: 'Start your free week ↗', exact: true }).click();
      await expect(page.locator('#sign-in-dialog')).toBeVisible();
      await page.keyboard.press('Escape');
      await membership.getByRole('button', { name: 'Continue with Plus ↗', exact: true }).click();
      await expect(page.locator('#sign-in-dialog')).toBeVisible();
    });

    test('an account that can start its free week starts it here and then sees it active', async ({ page }) => {
      let current = account(ready);
      const { membership, calls } = await openMembership(page, () => current, {
        'POST /access/activate': () => { current = account(access.freeWeek); return current; },
      });
      await membership.getByRole('button', { name: 'Start your free week ↗', exact: true }).click();
      await expect(membership.locator('.membership-status')).toHaveText('Free week activeFull access until 17 December 2026.');
      await expect(membership.locator('.membership-trial')).toHaveCount(0);
      expect(calls.filter(call => call.key === 'POST /access/activate')).toHaveLength(1);
    });

    test('Settings leads to the membership page, and the page leads back to Settings', async ({ page }) => {
      await page.clock.setFixedTime(now);
      await mockApi(page, { 'GET /session': account(access.plus) });
      await page.goto('/');
      await page.locator('#account-open').click();
      await page.locator('#settings-dialog').getByRole('link', { name: 'Manage plan ↗', exact: true }).click();
      await expect(page.locator('#settings-dialog')).not.toBeVisible();
      await expect(page).toHaveURL(/\/#membership$/);
      await expect(page.locator('#membership-page h1')).toHaveText('Your Plus edition.');
      await page.locator('#membership-page').getByRole('link', { name: '← Settings', exact: true }).click();
      await expect(page.locator('#settings-dialog')).toBeVisible();
      await expect(page.locator('#membership-page')).toHaveCount(0);
    });
  });
}
