// The Settings dialog in each access state and the sign-in dialog's frame, at desktop and phone widths.
import { expect, test } from '@playwright/test';
import { requestSignInCode } from './sign-in.mjs';
import { mockApi, session, access, capture } from './api-fixture.mjs';

const now = new Date('2026-12-10T12:00:00.000Z');
const visitor = session({ user: null, access: access.visitor, capabilities: { search: true, visitorSearch: true } });
const states = {
  visitor: { session: visitor, heading: 'Signed out', body: 'Your first week of full access is free. No card required.' },
  freeWeek: { session: session({ access: access.freeWeek }), heading: 'Free week', body: 'Full access until 17 December 2026.' },
  welcomeMonth: { session: session({ access: access.welcomeMonth }), heading: 'Welcome month', body: 'Full access until 5 January 2027.' },
  plus: { session: session({ access: access.plus }), heading: 'Justup Plus', body: 'Renews on 10 January 2027.' },
  plusCancelled: { session: session({ access: { ...access.plus, kind: 'cancelled' } }), heading: 'Justup Plus', body: 'Access continues until 10 January 2027.' },
  freePeriodEnded: { session: session({ access: access.freePeriodEnded }), heading: 'Free period ended', body: 'Your searches and followed companies stay saved. Subscribe to see the latest matches.' },
  paidEnded: { session: session({ access: access.paidEnded }), heading: 'Paid access ended', body: 'Your searches and followed companies stay saved. Subscribe to see the latest matches.' },
};
const delayed = 'You see matches 48 hours after we first find them. Your searches and followed companies stay saved.';
// The same accounts while Plus is not on sale; a subscriber sees what the states above show.
const offSale = {
  visitor: { session: visitor, heading: 'Signed out', body: 'Sign in to see the newest matches.' },
  openEnded: { session: session({ access: access.openEnded }), heading: null, body: 'You have full access.' },
  freeWeek: states.freeWeek,
  plus: { ...states.plus, subscriber: true },
  freePeriodEnded: { ...states.freePeriodEnded, heading: null, body: delayed },
  paidEnded: { ...states.paidEnded, heading: null, body: `Paid access has ended. ${delayed}` },
  renewalFailed: { session: session({ access: { ...access.paidEnded, subscribed: true } }), heading: null, body: `Paid access has ended. ${delayed}`, subscriber: true },
  paymentDue: { session: session({ access: { ...access.visitor, kind: 'past_due' } }), heading: 'Justup Plus', body: 'Your last payment failed. Update your payment method to get full access back.', subscriber: true },
  paymentChecked: { session: session({ access: { ...access.visitor, kind: 'pending', subscribed: true, description: 'Payment status is being checked.' } }), heading: null, body: 'Payment status is being checked.', subscriber: true },
};
// D38: the product never reads as unfinished or gated.
const unfinished = /payments are not enabled|preview|beta|coming soon|not open yet|invite|invitation/i;

const openSettings = async (page, current, handlers = {}) => {
  await page.clock.setFixedTime(now);
  await mockApi(page, { 'GET /session': current, ...handlers });
  await page.goto('/');
  await page.locator('#account-open').click();
  const dialog = page.locator('#settings-dialog');
  await expect(dialog).toBeVisible();
  return dialog;
};

for (const width of [1411, 390]) {
  test.describe(`at ${width}px`, () => {
    test.beforeEach(async ({ page }) => { await page.setViewportSize({ width, height: 900 }); });

    for (const [name, state] of Object.entries(states)) {
      test(`Settings shows the ${name} plan state`, async ({ page }) => {
        const dialog = await openSettings(page, state.session);
        await expect(dialog.getByRole('heading', { level: 1 })).toHaveText('Settings.');
        await expect(dialog.locator('.settings-intro')).toHaveText('Make this edition yours.');
        await expect(dialog.locator('.settings-section > .eyebrow')).toHaveText(['Account', 'Your access', 'Language & display']);
        await expect(dialog.locator('#access-plan')).toHaveText(state.heading);
        await expect(dialog.locator('#account-access')).toHaveText(state.body);
        const plans = dialog.locator('#access-plans');
        await expect(plans).toHaveText(name.startsWith('plus') ? 'Manage plan ↗' : 'Explore Plus ↗');
        await expect(plans).toHaveAttribute('href', '/#membership');
        if (state.session.user) {
          await expect(dialog.locator('#account-name')).toHaveText('tester');
          await expect(dialog.getByRole('button', { name: 'Log out ↗', exact: true })).toBeVisible();
          await expect(dialog.getByRole('button', { name: 'Delete account', exact: true })).toBeVisible();
        } else {
          await expect(dialog.locator('#settings-account h2')).toHaveText('Your edition starts here.');
          await expect(dialog.getByRole('button', { name: 'Sign in ↗', exact: true })).toBeVisible();
        }
        await expect(dialog).not.toContainText(unfinished);
        await capture(page, `${width === 390 ? 'm390' : 'desktop'}-settings-${name}`);
      });
    }

    for (const [name, state] of Object.entries(offSale)) {
      test(`while Plus is not on sale Settings shows the ${name} state without an offer`, async ({ page }) => {
        const dialog = await openSettings(page, { ...state.session, plusOnSale: false });
        if (state.heading) await expect(dialog.locator('#access-plan')).toHaveText(state.heading);
        else await expect(dialog.locator('#access-plan')).toHaveCount(0);
        await expect(dialog.locator('#account-access')).toHaveText(state.body);
        await expect(page.locator('#account-open .account-plan')).toHaveCount(name === 'plus' ? 1 : 0);
        if (state.subscriber) await expect(dialog.locator('#access-plans')).toHaveText('Manage plan ↗');
        else {
          await expect(dialog.locator('#access-plans')).toHaveCount(0);
          await expect(dialog).not.toContainText(/Plus|USD|Subscribe|No card/);
        }
        await expect(dialog).not.toContainText(unfinished);
        await capture(page, `${width === 390 ? 'm390' : 'desktop'}-settings-off-sale-${name}`);
      });
    }

    test('while Plus is not on sale the sign-in dialog names no free week', async ({ page }) => {
      const dialog = await openSettings(page, { ...visitor, plusOnSale: false });
      await dialog.getByRole('button', { name: 'Sign in ↗', exact: true }).click();
      await expect(page.locator('#sign-in-reason')).toHaveText('Keep your searches, follow companies and see the latest matches.');
      await expect(page.locator('#sign-in-free-week')).toHaveCount(0);
      await expect(page.locator('#sign-in-dialog')).not.toContainText(/week|card/i);
    });

    test('Settings frames its three sections, changes the interface language and carries the quiet legal links', async ({ page }) => {
      const dialog = await openSettings(page, visitor);
      const box = await dialog.boundingBox();
      if (width === 1411) expect(box.width).toBe(940);
      else expect(box.width).toBe(366);
      const [account, display] = await Promise.all([dialog.locator('#settings-account').boundingBox(), dialog.locator('#settings-display').boundingBox()]);
      // Two columns on desktop; one column, language last, on a phone.
      if (width === 1411) expect(Math.abs(display.y - account.y)).toBeLessThan(2);
      else expect(display.y).toBeGreaterThan(account.y + account.height);

      const language = dialog.getByRole('combobox', { name: 'Interface language' });
      await expect(language.locator('option')).toHaveText(['Browser preference', 'English', 'Deutsch', 'Français', 'Italiano', 'Español']);
      await expect(dialog.locator('.settings-hint').first()).toHaveText('Browser preference: English');
      const motion = dialog.getByRole('checkbox', { name: 'Reduce motion' });
      await expect(motion).toBeVisible();
      await expect(motion).toHaveAccessibleDescription('Your system motion preference is also respected.');
      await expect(dialog.locator('.settings-legal a')).toHaveText(['Privacy', 'Terms']);
      await expect(dialog.locator('.settings-legal a').last()).toHaveAttribute('href', '/usage.html');

      await language.selectOption('de');
      await expect(page.locator('html')).toHaveAttribute('lang', 'de');
      await expect(dialog.getByRole('heading', { level: 1 })).toHaveText('Einstellungen.');
      await expect(dialog.locator('.settings-section > .eyebrow')).toHaveText(['Konto', 'Dein Zugang', 'Sprache & Anzeige']);
      await expect(dialog.locator('#access-plan')).toHaveText('Abgemeldet');
      await expect(dialog.getByRole('checkbox', { name: 'Bewegung reduzieren' })).toBeVisible();
      await expect(dialog.locator('.settings-legal a')).toHaveText(['Datenschutz', 'Nutzungsbedingungen']);
      await dialog.getByRole('combobox', { name: 'Sprache der Oberfläche' }).selectOption('');
      await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    });

    test('signing out other devices names a failure and a later sign-in, then succeeds, and fits in every language', async ({ page }) => {
      let revision = 0, interfaceLocale = null;
      const preferences = () => ({ accountId: 'reader', revision, interfaceLocale, supportedInterfaceLocales: ['en', 'de', 'fr', 'it', 'es'], defaultInterfaceLocale: 'en', resolvedInterfaceLocale: interfaceLocale ?? 'en' });
      const dialog = await openSettings(page, session({ access: access.plus, capabilities: { ...session().capabilities, preferences: true } }), {
        'GET /preferences': preferences,
        'PATCH /preferences': call => { revision++; interfaceLocale = call.body.interfaceLocale; return preferences(); },
      }), refused = Promise.withResolvers();
      let calls = 0;
      await page.route('**/api/v1/session/logout-others', async route => {
        if (++calls > 1) { await route.fulfill({ json: { othersLoggedOut: calls > 2 } }); return; }
        await refused.promise;
        await route.fulfill({ status: 503, json: { error: { code: 'unavailable', message: 'The service is unavailable. Please try again.' } } });
      });
      const button = dialog.locator('#logout-others'), status = dialog.locator('#account-status');
      await expect(button).toHaveText('Sign out other devices');
      await expect(dialog.getByText('If you think this browser’s own sign-in was copied, log out here too.')).toBeVisible();
      await button.focus(); await page.keyboard.press('Enter');
      await expect(status).toHaveText('Signing out other devices…'); await expect(button).toHaveAttribute('aria-disabled', 'true');
      await page.keyboard.press('Enter'); refused.resolve();
      await expect(status).toHaveText('The service is unavailable. Please try again.'); expect(calls).toBe(1);
      await expect(button).toBeFocused(); await page.keyboard.press('Enter');
      await expect(status).toHaveText('A more recent sign-in is active on another device. Log out and sign in again here, then sign out other devices.');
      await expect(button).toBeFocused(); await page.keyboard.press('Enter');
      await expect(status).toHaveText('Other devices are signed out.'); await expect(button).toBeFocused();
      for (const [language, label] of [['de', 'Andere Geräte abmelden'], ['fr', 'Déconnecter les autres appareils'], ['it', 'Disconnetti gli altri dispositivi'], ['es', 'Cerrar sesión en otros dispositivos']]) {
        await dialog.locator('#interface-language').selectOption(language); await expect(button).toHaveText(label);
        expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
      }
    });

    test('sign-in takes an email address, then a code, inside the edition frame', async ({ page }) => {
      const dialog = await openSettings(page, visitor);
      await dialog.getByRole('button', { name: 'Sign in ↗', exact: true }).click();
      const signIn = page.locator('#sign-in-dialog');
      await expect(signIn).toBeVisible();
      await expect(signIn.locator('.dialog-heading .eyebrow')).toHaveText('Your Justup edition');
      await expect(signIn.getByRole('heading', { level: 2 })).toHaveText('Your edition awaits.');
      await expect(signIn.locator('#sign-in-reason')).toHaveText('Sign in for your first free week, saved searches and followed companies.');
      // The reason already names the free week.
      await expect(signIn.locator('#sign-in-free-week')).toHaveCount(0);
      await expect(signIn.getByLabel('Email address')).toBeFocused();
      await expect(signIn.getByRole('button', { name: 'Continue ↗', exact: true })).toBeVisible();
      await expect(signIn.locator('#registration-age-notice')).toContainText('at least 18 and legally able');
      const box = await signIn.boundingBox();
      if (width === 1411) expect(box.width).toBe(470);
      else expect(box.width).toBe(352);
      await capture(page, `${width === 390 ? 'm390' : 'desktop'}-signin`);
      await requestSignInCode(page);
      await expect(signIn.getByRole('heading', { level: 2 })).toHaveText('Check your email.');
      await expect(signIn.locator('#sign-in-sent')).toHaveText('We sent a sign-in code to tester@example.test.');
      await expect(signIn).toContainText('The email comes from Justup. The code expires in 10 minutes.');
      await expect(signIn.getByLabel('Sign-in code')).toBeFocused();
      await expect(signIn.getByRole('button', { name: 'Sign in ↗', exact: true })).toBeVisible();
      expect((await signIn.boundingBox()).width).toBe(box.width);
      await capture(page, `${width === 390 ? 'm390' : 'desktop'}-signin-code`);
    });
  });
}
