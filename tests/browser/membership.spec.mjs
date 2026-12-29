// The membership page in each access state at desktop and phone widths: its controls, buying through the
// hosted Checkout URL the server returns, the billing portal for Plus, the page while no Stripe action can run
// and while Plus is not on sale, and the links that lead to it.
import { expect, test } from '@playwright/test';
import { mockApi, session, access, capture } from './api-fixture.mjs';

const now = new Date('2026-12-10T12:00:00.000Z');
const checkoutUrl = 'https://checkout.stripe.com/c/pay/cs_test_fixture';
const portalUrl = 'https://billing.stripe.com/p/session/test_fixture';
// Billing is on: visitors read it from capabilities, accounts from access.
const visitor = session({ user: null, access: access.visitor, capabilities: { search: true, visitorSearch: true, billing: true } });
const account = accessState => session({ access: { ...accessState, billingEnabled: true }, capabilities: { search: true, billing: true } });
const offSale = current => ({ ...current, plusOnSale: false });
const billingOff = current => ({ ...current, access: { ...current.access, billingEnabled: false }, capabilities: { ...current.capabilities, billing: false } });
const freeHint = 'No automatic charge at the end of your free period.';
const plusHint = 'Cancelling renewal keeps access open through your paid period.';
const states = {
  visitor: { session: visitor, heading: 'Keep your edition coming.', freeWeek: true, status: null, plus: false, hint: freeHint },
  // The server refuses checkout while a payment is settled, so there is no button.
  settling: { session: account({ kind: 'pending', fullAccess: false, legacy: false, description: 'Payment status is being checked.' }), heading: 'Keep your edition coming.', freeWeek: false, status: null, plus: false, button: false, hint: freeHint },
  freeWeek: { session: account(access.freeWeek), heading: 'Keep your edition coming.', freeWeek: false, status: ['Free week active', 'Full access until 17 December 2026.'], plus: false, hint: freeHint },
  welcomeMonth: { session: account(access.welcomeMonth), heading: 'Keep your edition coming.', freeWeek: false, status: ['Welcome month', 'Full access until 5 January 2027.'], plus: false, hint: freeHint },
  plus: { session: account(access.plus), heading: 'Your Plus edition.', freeWeek: false, status: ['Plus active', 'Renews on 10 January 2027.'], plus: true, hint: plusHint },
  cancelled: { session: account({ ...access.plus, kind: 'cancelled' }), heading: 'Your Plus edition.', freeWeek: false, status: ['Plus active', 'Access continues until 10 January 2027.'], plus: true, hint: plusHint },
  pastDue: { session: account({ ...access.plus, kind: 'past_due' }), heading: 'Your Plus edition.', freeWeek: false, status: ['Plus active', 'Access continues until 10 January 2027.'], plus: true, hint: plusHint },
  paymentDue: { session: account({ kind: 'past_due', fullAccess: false, legacy: false, description: 'Your last payment failed. Update your payment method to get full access back.' }), heading: 'Your Plus edition.', freeWeek: false, status: ['Justup Plus', 'Your last payment failed. Update your payment method to get full access back.'], plus: true, hint: null },
  freePeriodEnded: { session: account(access.freePeriodEnded), heading: 'Keep your edition coming.', freeWeek: false, status: null, plus: false, hint: freeHint },
  paidEnded: { session: account(access.paidEnded), heading: 'Keep your edition coming.', freeWeek: false, status: null, plus: false, hint: freeHint },
};
const delayed = 'You see matches 48 hours after we first find them. Your searches and followed companies stay saved.';
const operation = (id, status, overrides = {}) => ({ operation: { id, kind: 'checkout', status, url: null, expiresAt: null, retryAfterMs: null, error: null, ...overrides } });
// D38: the product never reads as unfinished, and prices are not illustrative.
const unfinished = /illustrative|prototype|preview|beta|coming soon|not open yet|payments are not enabled|\btest\b|unavailable/i;
const plans = ['WeeklyCancel renewal at any timeUSD 3/week', 'MonthlyCancel renewal at any timeUSD 10/month'];

const openMembership = async (page, current, handlers = {}) => {
  await page.clock.setFixedTime(now);
  const calls = await mockApi(page, { 'GET /session': current, ...handlers });
  await page.goto('about:blank');
  await page.goto('/#membership');
  const membership = page.locator('#membership-page');
  await expect(membership).toBeVisible();
  return { membership, calls };
};

test('nothing to press is offered until the session is known', async ({ page }) => {
  let answer;
  const { membership } = await openMembership(page, () => new Promise(resolve => { answer = resolve; }));
  await expect.poll(() => typeof answer).toBe('function');
  await expect(membership.getByRole('heading', { level: 1 })).toHaveCount(0);
  await expect(membership.getByRole('button')).toHaveCount(0); await expect(membership.getByRole('radio')).toHaveCount(0);
  answer(states.plus.session);
  await expect(membership.getByRole('heading', { level: 1 })).toBeVisible();
  await expect(membership.locator('.membership-status')).toBeVisible(); await expect(membership.locator('.membership-trial')).toHaveCount(0);
});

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
        await expect(membership.locator('.membership-pitch li')).toHaveText(['Matches from the last 14 days, including the newest', 'Live updates as matching jobs arrive', 'Saved searches and followed companies', 'Priority for your company requests']);
        await expect(membership.locator('.membership-trial')).toHaveCount(state.freeWeek ? 1 : 0);
        if (state.freeWeek) {
          await expect(membership.locator('.membership-trial h2')).toHaveText('Start with full access.');
          await expect(membership.getByRole('button', { name: 'Start your free week ↗', exact: true })).toBeVisible();
        }
        if (state.status) await expect(membership.locator('.membership-status')).toHaveText(state.status.join(''));
        else await expect(membership.locator('.membership-status')).toHaveCount(0);
        if (!state.plus) {
          await expect(membership.getByRole('group', { name: 'Choose your rhythm' })).toBeVisible();
          await expect(membership.locator('.plan-option')).toHaveText(plans);
          await expect(membership.getByRole('radio', { name: /Monthly/ })).toBeChecked();
          // The price stays inside its card.
          expect(await membership.locator('.plan-option').evaluateAll(cards => cards.every(card => card.scrollWidth <= card.clientWidth
            && card.querySelector('strong').getBoundingClientRect().right <= card.getBoundingClientRect().right))).toBe(true);
          if (state.button === false) await expect(membership.locator('#membership-submit')).toHaveCount(0);
          else await expect(membership.locator('#membership-submit')).toHaveText('Continue with Plus ↗');
        } else {
          await expect(membership.getByRole('radio')).toHaveCount(0);
          await expect(membership.locator('#membership-submit')).toHaveText('Manage plan ↗');
        }
        if (state.button !== false) await expect(membership.locator('#membership-submit')).toBeEnabled();
        await expect(membership.locator('.membership-choice > .settings-hint')).toHaveText(state.hint ? [state.hint] : []);
        await expect(membership).not.toContainText(unfinished);
        // Two columns on desktop, one on a phone; nothing wider than the screen.
        const [pitch, choice] = await Promise.all([membership.locator('.membership-pitch').boundingBox(), membership.locator('.membership-choice').boundingBox()]);
        const [heading, eyebrow] = await Promise.all([membership.locator('.section-heading h1').boundingBox(), membership.locator('.section-heading .eyebrow').boundingBox()]);
        if (width === 1411) {
          expect(Math.abs(choice.y - pitch.y)).toBeLessThan(2);
          expect(eyebrow.y).toBeLessThan(heading.y + heading.height);
        } else {
          expect(choice.y).toBeGreaterThan(pitch.y + pitch.height);
          // "JUSTUP PLUS" sits under the heading on a phone.
          expect(eyebrow.y).toBeGreaterThanOrEqual(heading.y + heading.height);
        }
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

    test('Plus opens the billing portal the server returns, where renewal is cancelled', async ({ page }) => {
      await page.route('https://billing.stripe.com/**', route => route.fulfill({ contentType: 'text/html', body: '<title>Billing</title><p>Hosted portal</p>' }));
      const operation = { operation: { id: '1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f', kind: 'portal', status: 'ready', url: portalUrl, expiresAt: null, retryAfterMs: null, error: null } };
      const { membership, calls } = await openMembership(page, account({ ...access.plus, kind: 'cancelled' }), { 'POST /account/billing/manage': { status: 202, body: operation } });
      await membership.getByRole('button', { name: 'Manage plan ↗', exact: true }).click();
      await page.waitForURL(portalUrl);
      const posts = calls.filter(call => call.key === 'POST /account/billing/manage');
      expect(posts).toHaveLength(1);
      expect(Object.keys(posts[0].body)).toEqual(['requestKey']);
    });

    test('while no Stripe action can run the page keeps its prices and has no button to buy or manage, and says nothing about it', async ({ page }) => {
      for (const current of [visitor, account(access.freePeriodEnded), account(access.freeWeek), account(access.plus)]) {
        const { membership, calls } = await openMembership(page, billingOff(current));
        await expect(membership.getByRole('heading', { level: 1 })).toHaveText(current.access.kind === 'paid' ? 'Your Plus edition.' : 'Keep your edition coming.');
        await expect(membership.locator('#membership-submit')).toHaveCount(0);
        await expect(membership.getByRole('button', { name: /Continue with Plus|Manage plan/ })).toHaveCount(0);
        await expect(membership.locator('.membership-choice > .settings-hint')).toBeVisible();
        if (current.access.kind !== 'paid') await expect(membership.locator('.plan-option')).toHaveText(plans);
        await expect(membership).not.toContainText(unfinished);
        expect(calls.some(call => call.key.includes('/account/billing'))).toBe(false);
      }
      await expect(page.locator('#membership-page .membership-trial')).toHaveCount(0);
    });

    test('a refused Checkout shows the server\'s message in the interface language and can be tried again with the same key', async ({ page }) => {
      const refusal = { status: 503, body: { error: { code: 'billing_unavailable', message: 'Payments are temporarily unavailable. Please try again later.' } } };
      const { membership, calls } = await openMembership(page, account(access.paidEnded), { 'POST /account/billing/checkout': refusal });
      const buy = membership.getByRole('button', { name: 'Continue with Plus ↗', exact: true });
      await buy.click();
      await expect(membership.locator('#membership-status')).toHaveText('Payments are temporarily unavailable. Please try again later.');
      await expect(buy).toBeEnabled();
      await buy.click();
      await expect.poll(() => calls.filter(call => call.key === 'POST /account/billing/checkout').length).toBe(2);
      const [first, second] = calls.filter(call => call.key === 'POST /account/billing/checkout');
      expect(second.body.requestKey).toBe(first.body.requestKey);
      await page.goto('/de/#membership');
      await page.getByRole('button', { name: 'Mit Plus weiter ↗', exact: true }).click();
      await expect(page.locator('#membership-status')).toHaveText('Zahlungen sind vorübergehend nicht möglich. Bitte versuche es später erneut.');
    });

    test('a reader who has not accepted the current Terms accepts them on the page and then buys', async ({ page }) => {
      await page.route('https://checkout.stripe.com/**', route => route.fulfill({ contentType: 'text/html', body: '<title>Checkout</title><p>Hosted checkout</p>' }));
      const refusal = { status: 409, body: { error: { code: 'terms_acceptance_required', message: 'Accept the current Terms to continue.' } } };
      const ready = { status: 202, body: operation('5a6b7c8d-9e0f-4a1b-2c3d-4e5f6a7b8c9d', 'ready', { url: checkoutUrl }) };
      const { membership, calls } = await openMembership(page, account(access.paidEnded), { 'POST /account/billing/checkout': call => call.body.acceptance ? ready : refusal });
      const buy = membership.getByRole('button', { name: 'Continue with Plus ↗', exact: true }), terms = membership.locator('#membership-terms');
      await expect(terms).toHaveCount(0);
      await buy.click();
      await expect(membership.locator('#membership-status')).toHaveText('Accept the current Terms to continue.');
      await expect(terms).toHaveText('By continuing, you accept the Terms and confirm that you are at least 18 and legally able to do so. Read the Terms');
      expect(await terms.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
      await expect(terms.getByRole('link', { name: 'Read the Terms' })).toHaveAttribute('href', /\/usage\.html$/);
      await buy.click();
      await page.waitForURL(checkoutUrl);
      const [first, second] = calls.filter(call => call.key === 'POST /account/billing/checkout');
      expect(first.body.acceptance).toBeUndefined();
      expect(second.body).toEqual({ plan: 'monthly', requestKey: first.body.requestKey, acceptance: { usageVersion: 'test-v1', locale: 'en', adultAndCapable: true } });
    });

    test('the declaration fits the page in German, its longest language', async ({ page }) => {
      const german = { ...account(access.paidEnded), policies: { locale: 'de', reviewedLocale: 'de', fallback: false, reviewed: true, version: 'test-v1', privacyUrl: '/privacy.de.html', usageUrl: '/usage.de.html' } };
      await mockApi(page, { 'GET /session': german, 'POST /account/billing/checkout': { status: 409, body: { error: { code: 'terms_acceptance_required', message: 'Accept the current Terms to continue.' } } } });
      await page.goto('/de/#membership');
      await page.getByRole('button', { name: 'Mit Plus weiter ↗', exact: true }).click();
      await expect(page.locator('#membership-status')).toHaveText('Stimme den aktuellen Nutzungsbedingungen zu, um fortzufahren.');
      await expect(page.locator('#membership-terms')).toContainText('ihnen rechtswirksam zustimmen kannst. Nutzungsbedingungen lesen');
      expect(await page.evaluate(() => [document.documentElement, document.querySelector('#membership-terms'), document.querySelector('#membership-status')]
        .every(node => node.scrollWidth <= node.clientWidth))).toBe(true);
    });

    test('coming back from Stripe has the payment checked, then shows the access the server confirms', async ({ page }) => {
      const id = '6b7c8d9e-0f1a-4b2c-8d4e-5f6a7b8c9d0e';
      let current = account(access.freePeriodEnded), release;
      const settled = new Promise(resolve => { release = resolve; });
      await page.clock.setFixedTime(now);
      const calls = await mockApi(page, {
        'GET /session': () => current,
        'POST /account/billing/reconcile': { status: 202, body: operation(id, 'pending', { kind: 'reconcile', retryAfterMs: 50 }) },
        [`GET /account/billing/operations/${id}`]: async () => { await settled; current = account(access.plus); return operation(id, 'ready', { kind: 'reconcile' }); },
      });
      await page.goto('/?billing=return#membership');
      const membership = page.locator('#membership-page');
      await expect(membership.locator('#membership-status')).toHaveText('Payment status is being checked.');
      await expect(membership.locator('#membership-submit')).toBeDisabled();
      release();
      await expect(membership.locator('.membership-status')).toHaveText('Plus activeRenews on 10 January 2027.');
      await expect(membership.locator('#membership-status')).toHaveText('');
      await expect(page).toHaveURL(/\/#membership$/);
      // The session may be re-read while the page opens; a repeated check then carries the same key.
      const keys = calls.filter(call => call.key === 'POST /account/billing/reconcile').map(call => call.body.requestKey);
      expect(new Set(keys).size).toBe(1);
    });

    test('coming back from Stripe without paying leaves the page ready to buy', async ({ page }) => {
      const id = '7c8d9e0f-1a2b-4c3d-8e5f-6a7b8c9d0e1f';
      await page.clock.setFixedTime(now);
      await mockApi(page, { 'GET /session': account(access.freePeriodEnded),
        'POST /account/billing/reconcile': { status: 202, body: operation(id, 'ready', { kind: 'reconcile' }) } });
      await page.goto('/?billing=return#membership');
      await expect(page).toHaveURL(/\/#membership$/);
      await expect(page.locator('#membership-submit')).toBeEnabled();
      await expect(page.locator('#membership-submit')).toHaveText('Continue with Plus ↗');
      await expect(page.locator('#membership-status')).toHaveText('');
    });

    test('a key whose operation is spent is replaced within the same press', async ({ page }) => {
      await page.route('https://checkout.stripe.com/**', route => route.fulfill({ contentType: 'text/html', body: '<title>Checkout</title>' }));
      const keys = [];
      const { membership } = await openMembership(page, account(access.freePeriodEnded), {
        'POST /account/billing/checkout': ({ body }) => { keys.push(body.requestKey); return { status: 202, body: keys.length === 1 ? operation('8d9e0f1a-2b3c-4d4e-8f6a-7b8c9d0e1f2a', 'failed') : operation('9e0f1a2b-3c4d-4e5f-8a7b-8c9d0e1f2a3b', 'ready', { url: checkoutUrl }) }; },
      });
      await membership.getByRole('button', { name: 'Continue with Plus ↗', exact: true }).click();
      await page.waitForURL(checkoutUrl);
      expect(keys).toHaveLength(2);
      expect(keys[0]).not.toBe(keys[1]);
    });

    test('a failed operation shows the generic message and the next press asks for a new one', async ({ page }) => {
      const id = '2d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f6a';
      const { membership, calls } = await openMembership(page, account(access.freePeriodEnded), {
        'POST /account/billing/checkout': { status: 202, body: operation(id, 'pending', { retryAfterMs: 50 }) },
        [`GET /account/billing/operations/${id}`]: operation(id, 'failed', { error: { code: 'processing_unavailable', retryable: true } }),
      });
      const buy = membership.getByRole('button', { name: 'Continue with Plus ↗', exact: true });
      await buy.click();
      await expect(membership.locator('#membership-status')).toHaveText('The service is unavailable. Please try again.');
      await buy.click();
      await expect.poll(() => calls.filter(call => call.key === 'POST /account/billing/checkout').length).toBe(2);
      const [first, second] = calls.filter(call => call.key === 'POST /account/billing/checkout');
      expect(second.body.requestKey).not.toBe(first.body.requestKey);
    });

    test('a pending operation the server says cannot be retried stops at once', async ({ page }) => {
      const id = '3e4f5a6b-7c8d-4e9f-0a1b-2c3d4e5f6a7b';
      const { membership, calls } = await openMembership(page, account(access.freePeriodEnded), {
        'POST /account/billing/checkout': { status: 202, body: operation(id, 'pending', { retryAfterMs: null, error: { code: 'billing_operator_reconciliation_required', retryable: false } }) },
      });
      await membership.getByRole('button', { name: 'Continue with Plus ↗', exact: true }).click();
      await expect(membership.locator('#membership-status')).toHaveText('The service could not complete this request.');
      await expect(membership.getByRole('button', { name: 'Continue with Plus ↗', exact: true })).toBeEnabled();
      expect(calls.some(call => call.key.startsWith('GET /account/billing/operations'))).toBe(false);
    });

    test('after the wait runs out, pressing again re-sends the same key', async ({ page }) => {
      const id = '4f5a6b7c-8d9e-4f0a-1b2c-3d4e5f6a7b8c';
      await page.clock.install({ time: now });
      const calls = await mockApi(page, {
        'GET /session': account(access.freePeriodEnded),
        'POST /account/billing/checkout': { status: 202, body: operation(id, 'pending', { retryAfterMs: 5000 }) },
        [`GET /account/billing/operations/${id}`]: operation(id, 'pending', { retryAfterMs: 5000 }),
      });
      await page.goto('/#membership');
      const buy = page.locator('#membership-page').getByRole('button', { name: 'Continue with Plus ↗', exact: true });
      await buy.click();
      await expect.poll(() => calls.filter(call => call.key === 'POST /account/billing/checkout').length).toBe(1);
      // Move time on in steps until the page gives up waiting, wherever its poll loop is.
      await expect.poll(async () => { await page.clock.fastForward(10_000); return page.locator('#membership-status').textContent(); },
        { timeout: 15_000 }).toBe('The request timed out. Please try again.');
      await buy.click();
      await expect.poll(() => calls.filter(call => call.key === 'POST /account/billing/checkout').length).toBe(2);
      const [first, second] = calls.filter(call => call.key === 'POST /account/billing/checkout');
      expect(second.body.requestKey).toBe(first.body.requestKey);
    });

    test('back from Stripe, pressing again asks with a new key, so that a payment is noticed', async ({ page }) => {
      const id = '5a6b7c8d-9e0f-4a1b-2c3d-4e5f6a7b8c9d';
      // The aborted navigation leaves the browser on this page; it then behaves as when the browser restores it
      // from history (Playwright's Chromium has no back-forward cache).
      const visits = [];
      await page.route('https://checkout.stripe.com/**', route => { visits.push(route.request().url()); return route.abort('aborted'); });
      const { membership, calls } = await openMembership(page, account(access.freePeriodEnded), {
        'POST /account/billing/checkout': { status: 202, body: operation(id, 'ready', { url: checkoutUrl }) },
      });
      const buy = membership.getByRole('button', { name: 'Continue with Plus ↗', exact: true });
      await buy.click();
      await expect.poll(() => visits.length).toBe(1);
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
      await expect(buy).toBeEnabled();
      await buy.click();
      await expect.poll(() => visits.length).toBe(2);
      expect(visits).toEqual([checkoutUrl, checkoutUrl]);
      const [first, second] = calls.filter(call => call.key === 'POST /account/billing/checkout');
      expect(second.body.requestKey).not.toBe(first.body.requestKey);
    });

    test('a visitor signs in to start the free week or to buy', async ({ page }) => {
      const { membership } = await openMembership(page, visitor);
      await membership.getByRole('button', { name: 'Start your free week ↗', exact: true }).click();
      await expect(page.locator('#sign-in-dialog')).toBeVisible();
      await page.keyboard.press('Escape');
      await membership.getByRole('button', { name: 'Continue with Plus ↗', exact: true }).click();
      await expect(page.locator('#sign-in-dialog')).toBeVisible();
    });

    test('while Plus is not on sale everyone but a subscriber lands on the search page with Settings open at their access', async ({ page }) => {
      // A Stripe action can run in every one of these sessions, which must not bring the page back.
      for (const [current, body] of [[visitor, 'Sign in to see the newest matches.'], [account(access.openEnded), 'You have full access.'],
        [account(access.freeWeek), 'Full access until 17 December 2026.'], [account(access.freePeriodEnded), delayed], [account(access.paidEnded), `Paid access has ended. ${delayed}`]]) {
        await page.clock.setFixedTime(now);
        const calls = await mockApi(page, { 'GET /session': offSale(current) });
        await page.goto('about:blank');
        await page.goto('/#membership');
        const settings = page.locator('#settings-dialog');
        await expect(settings).toBeVisible();
        await expect(settings.locator('#account-access')).toHaveText(body);
        await expect(settings.locator('#account-access')).toBeInViewport();
        await expect(settings.locator('#access-plans')).toHaveCount(0);
        await expect(page).not.toHaveURL(/membership/);
        await expect(page.locator('#membership-page')).toHaveCount(0);
        await expect(page.locator('body')).not.toContainText(/USD|Justup Plus|Explore Plus/);
        expect(calls.some(call => call.key.includes('/account/billing'))).toBe(false);
      }
    });

    test('while Plus is not on sale a subscriber keeps the card and the billing portal, without plans', async ({ page }) => {
      for (const state of [{ ...access.plus }, { ...access.plus, kind: 'cancelled' }, { ...access.plus, kind: 'past_due' }, { ...access.paidEnded, subscribed: true },
        { ...access.visitor, kind: 'past_due' }, { ...access.visitor, kind: 'pending', subscribed: true, description: 'Payment status is being checked.' }]) {
        const { membership } = await openMembership(page, offSale(account(state)));
        await expect(membership.getByRole('heading', { level: 1 })).toHaveText('Your Plus edition.');
        await expect(membership.locator('#membership-submit')).toHaveText('Manage plan ↗');
        await expect(membership.locator('.plan-option')).toHaveCount(0);
        await expect(membership).not.toContainText('USD');
      }
    });

    test('a payment made just before sales closed is still checked on return from Stripe', async ({ page }) => {
      const id = '6b7c8d9e-0f1a-4b2c-8d4e-5f6a7b8c9d0f';
      let current = offSale(account(access.freePeriodEnded)), release;
      const settled = new Promise(resolve => { release = resolve; });
      await page.clock.setFixedTime(now);
      await mockApi(page, {
        'GET /session': () => current,
        'POST /account/billing/reconcile': { status: 202, body: operation(id, 'pending', { kind: 'reconcile', retryAfterMs: 50 }) },
        [`GET /account/billing/operations/${id}`]: async () => { await settled; current = offSale(account(access.plus)); return operation(id, 'ready', { kind: 'reconcile' }); },
      });
      await page.goto('/?billing=return#membership');
      const membership = page.locator('#membership-page');
      await expect(membership.locator('#membership-status')).toHaveText('Payment status is being checked.');
      await expect(membership).not.toContainText('USD');
      release();
      await expect(membership.locator('.membership-status')).toHaveText('Plus activeRenews on 10 January 2027.');
      await expect(membership.locator('.plan-option')).toHaveCount(0);
    });

    test('on return from Stripe an outage or a lost session keeps the check for later', async ({ page }) => {
      const id = '6b7c8d9e-0f1a-4b2c-8d4e-5f6a7b8c9d10';
      let current = billingOff(offSale(account(access.freePeriodEnded)));
      await page.clock.setFixedTime(now);
      const calls = await mockApi(page, { 'GET /session': () => current,
        'POST /account/billing/reconcile': { status: 202, body: operation(id, 'ready', { kind: 'reconcile' }) } });
      const checks = () => calls.filter(call => call.key === 'POST /account/billing/reconcile').length;
      const status = page.locator('#membership-status');
      await page.goto('/?billing=return#membership');
      await expect(status).toHaveText('Payments are temporarily unavailable. Please try again later.');
      await expect(page).toHaveURL(/\?billing=return#membership$/);
      current = offSale(visitor); await page.reload();
      await expect(status).toHaveText('Your session expired. Sign in again.');
      await page.locator('#membership-page').getByRole('button', { name: 'Sign in ↗', exact: true }).click();
      await expect(page.locator('#sign-in-dialog')).toBeVisible();
      await expect(page).toHaveURL(/\?billing=return#membership$/);
      expect(checks()).toBe(0);
      current = offSale(account(access.freePeriodEnded)); await page.reload();
      // The check has finished and found no payment, so the page has nothing left to show.
      await expect(page.locator('#settings-dialog')).toBeVisible();
      expect(checks()).toBeGreaterThan(0);
      await expect(page).not.toHaveURL(/billing=return/);
    });

    test('a purchase pressed after sales closed says why, and the page stops offering Plus', async ({ page }) => {
      let current = account(access.freePeriodEnded);
      const { membership } = await openMembership(page, () => current, {
        'POST /account/billing/checkout': () => { current = offSale(current); return { status: 409, body: { error: { code: 'plus_not_on_sale', message: 'Plus is not on sale. Nothing was charged.' } } }; },
      });
      await membership.getByRole('button', { name: 'Continue with Plus ↗', exact: true }).click();
      await expect(membership.locator('.plan-option')).toHaveCount(0);
      await expect(membership.locator('#membership-status')).toHaveText('Plus is not on sale. Nothing was charged.');
      await expect(membership.locator('#membership-submit')).toHaveCount(0);
      await expect(membership).not.toContainText('USD');
    });

    test('before the session is known the page names no price and no plan', async ({ page }) => {
      let release;
      const known = new Promise(resolve => { release = resolve; });
      const { membership } = await openMembership(page, async () => { await known; return account(access.freePeriodEnded); });
      await expect(membership).not.toContainText(/Plus|USD/);
      release();
      await expect(membership.locator('.plan-option')).toHaveText(plans);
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
