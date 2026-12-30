// Changing an account's email address, undoing within 14 days, closed accounts, and 2-way deletion.
import { expect, test } from '@playwright/test';
import { mockApi, session, access } from './api-fixture.mjs';
import { answerPersonCheck, CODE, enterDeletionCode, PERSON_TOKEN, requestSignInCode, enterSignInCode, watchConfirmations } from './sign-in.mjs';

const now = new Date('2026-12-10T12:00:00.000Z');
const changedAt = '2026-12-10T12:00:00.000Z';
const undoUntil = '2026-12-24T12:00:00.000Z';
const closedAt = '2026-12-12T12:00:00.000Z';
const OLD_EMAIL = 'old-reader@example.test';
const NEW_EMAIL = 'new-reader@example.test';
const OTHER_EMAIL = 'another-reader@example.test';
const unfinished = /payments are not enabled|preview|beta|coming soon|not open yet|invite|invitation|trial/i;
const freshToken = expect.stringMatching(new RegExp(`^${PERSON_TOKEN}`));

const conflict = (code, message, details = {}) => ({
  status: 409,
  body: { error: { code, message, ...details } },
});

const openSettings = async (page, current, handlers = {}) => {
  await page.clock.setFixedTime(now);
  const calls = await mockApi(page, { 'GET /session': current, ...handlers });
  await page.goto('/');
  await page.locator('#account-open').click();
  const dialog = page.locator('#settings-dialog');
  await expect(dialog).toBeVisible();
  return { dialog, calls };
};

test('changing address runs person check, confirms with Stripe receipt note, and updates Settings without showing the old address', async ({ page }) => {
  await answerPersonCheck(page, 'pass');
  let currentSession = session({ user: { id: 'reader', email: OLD_EMAIL }, access: access.plus });
  const { dialog, calls } = await openSettings(page, () => currentSession, {
    'POST /account/address-code': call => {
      if (!call.body.personCheck) {
        return { status: 403, body: { error: { code: 'person_check_required', message: 'We couldn’t confirm that you’re a person. Try again.' } } };
      }
      return { status: 202, body: { requested: true } };
    },
    'POST /account/address': () => {
      currentSession = session({
        user: { id: 'reader', email: NEW_EMAIL },
        access: access.plus,
        addressChange: { changedAt, undoUntil },
      });
      return { ...currentSession, hasStripeCustomer: true };
    },
  });

  const changeBtn = dialog.locator('#change-address');
  await expect(changeBtn).toHaveText('Change address');
  await changeBtn.click();

  const changeDialog = page.locator('#change-address-dialog');
  await expect(changeDialog).toBeVisible();
  await expect(changeDialog.locator('#change-address-explanation')).toHaveText(
    `We send a code to the new address, and a notice to ${OLD_EMAIL}. For 14 days the change can be undone from ${OLD_EMAIL}. If you delete the account in that time without a code from ${OLD_EMAIL}, it closes at once and is deleted when the 14 days are over.`,
  );
  await expect(changeDialog.getByLabel('New email address')).toBeFocused();
  await changeDialog.locator('#change-address-email').fill(NEW_EMAIL);
  await changeDialog.locator('#change-address-submit').click();
  await expect(changeDialog.locator('#change-address-code')).toBeFocused();
  await expect(changeDialog.locator('#change-address-sent')).toHaveText(`We sent a code to ${NEW_EMAIL}.`);

  // First attempt had no personCheck, server requested one, Turnstile supplied a token.
  const codeCalls = calls.filter(c => c.key === 'POST /account/address-code').map(c => c.body);
  expect(codeCalls).toEqual([{ email: NEW_EMAIL }, { email: NEW_EMAIL, personCheck: freshToken }]);
  await changeDialog.locator('#change-address-code').fill(CODE);
  await changeDialog.locator('#change-address-confirm').click();

  const confirmCall = calls.find(c => c.key === 'POST /account/address');
  expect(confirmCall.body).toEqual({ code: CODE });

  await expect(changeDialog.locator('#change-address-done')).toHaveText(
    `Your address is now ${NEW_EMAIL}. Your other devices are signed out.`,
  );
  await expect(changeDialog.locator('#change-address-stripe-note')).toHaveText(
    'Stripe sends receipts to the address you gave there. Change it under Manage plan.',
  );
  await expect(changeDialog.locator('#change-address-done-close')).toBeFocused();
  await changeDialog.locator('#change-address-done-close').click();
  await expect(changeDialog).toBeHidden();
  await expect(page.locator('#account-open')).toBeFocused();

  // Reopen Settings: shows new address, 14-day line without old address, and no Change address button.
  await page.locator('#account-open').click();
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('#account-email')).toHaveText(NEW_EMAIL);
  await expect(dialog.locator('#account-address-changed')).toHaveText(
    'Changed on 10 December 2026. Can be undone from the previous address until 24 December 2026.',
  );
  await expect(dialog).not.toContainText(OLD_EMAIL);
  await expect(dialog.locator('#change-address')).toHaveCount(0);
});

test('changing address without a Stripe customer omits the Stripe receipt note, and hides Change address while deletion is under way', async ({ page }) => {
  let currentSession = session({ user: { id: 'reader', email: OLD_EMAIL }, access: access.freeWeek });
  const { dialog } = await openSettings(page, () => currentSession, {
    'POST /account/address-code': { status: 202, body: { requested: true } },
    'POST /account/address': () => {
      currentSession = session({
        user: { id: 'reader', email: NEW_EMAIL },
        access: access.freeWeek,
        addressChange: { changedAt, undoUntil },
      });
      return { ...currentSession, hasStripeCustomer: false };
    },
  });

  await dialog.locator('#change-address').click();
  const changeDialog = page.locator('#change-address-dialog');
  await changeDialog.locator('#change-address-email').fill(NEW_EMAIL);
  await changeDialog.locator('#change-address-submit').click();
  await changeDialog.locator('#change-address-code').fill(CODE);
  await changeDialog.locator('#change-address-confirm').click();

  await expect(changeDialog.locator('#change-address-done')).toHaveText(
    `Your address is now ${NEW_EMAIL}. Your other devices are signed out.`,
  );
  await expect(changeDialog.locator('#change-address-stripe-note')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(changeDialog).toBeHidden();

  // While a deletion is under way, both Change address and the undo line are hidden.
  currentSession = session({
    user: { id: 'reader', email: OLD_EMAIL },
    addressChange: { changedAt, undoUntil },
    access: { kind: 'pending', fullAccess: false, legacy: false, billingEnabled: false, description: 'Your account is being deleted.' },
  });
  await page.goto('/');
  await page.locator('#account-open').click();
  await expect(dialog.locator('#change-address')).toHaveCount(0);
  await expect(dialog.locator('#account-address-changed')).toHaveCount(0);
});

test('Change address handles address_unchanged, address_in_use, invalid code, and expired code cleanly', async ({ page }) => {
  let step = 'unchanged';
  const currentSession = session({ user: { id: 'reader', email: OLD_EMAIL } });
  const { dialog } = await openSettings(page, () => currentSession, {
    'POST /account/address-code': call => {
      if (call.body.email === OLD_EMAIL) return conflict('address_unchanged', 'This is already your address.');
      return { status: 202, body: { requested: true } };
    },
    'POST /account/address': call => {
      if (call.body.code === '00000000') return { status: 400, body: { error: { code: 'code_invalid', message: 'That code didn’t work. Check it and try again.' } } };
      if (step === 'in_use') {
        step = 'expired';
        return conflict('address_in_use', 'There is already an account with this address. Choose another, or delete that account first.');
      }
      return { status: 410, body: { error: { code: 'code_expired', message: 'That code has expired. Send a new one to continue.' } } };
    },
  });

  await dialog.locator('#change-address').click();
  const changeDialog = page.locator('#change-address-dialog');

  // Same address refused at Step 1.
  await changeDialog.locator('#change-address-email').fill(OLD_EMAIL);
  await changeDialog.locator('#change-address-submit').click();
  await expect(changeDialog.locator('#change-address-status')).toHaveText('This is already your address.');
  await expect(changeDialog.locator('#change-address-email')).toHaveAttribute('aria-invalid', 'true');

  // Valid new address -> invalid code -> address_in_use returns to email step with message.
  step = 'in_use';
  await changeDialog.locator('#change-address-email').fill(NEW_EMAIL);
  await changeDialog.locator('#change-address-submit').click();
  await changeDialog.locator('#change-address-code').fill('00000000');
  await changeDialog.locator('#change-address-confirm').click();
  await expect(changeDialog.locator('#change-address-status')).toHaveText('That code didn’t work. Check it and try again.');
  await expect(changeDialog.locator('#change-address-code')).toBeFocused();

  await changeDialog.locator('#change-address-code').fill(CODE);
  await changeDialog.locator('#change-address-confirm').click();
  await expect(changeDialog.locator('#change-address-email')).toBeVisible();
  await expect(changeDialog.locator('#change-address-email')).toHaveValue(NEW_EMAIL);
  await expect(changeDialog.locator('#change-address-email')).toHaveAttribute('aria-invalid', 'true');
  await expect(changeDialog.locator('#change-address-status')).toHaveText(
    'There is already an account with this address. Choose another, or delete that account first.',
  );

  // Another address -> expired code clears the code field.
  await changeDialog.locator('#change-address-email').fill(OTHER_EMAIL);
  await changeDialog.locator('#change-address-submit').click();
  await changeDialog.locator('#change-address-code').fill(CODE);
  await changeDialog.locator('#change-address-confirm').click();
  await expect(changeDialog.locator('#change-address-code')).toHaveValue('');
  await expect(changeDialog.locator('#change-address-status')).toHaveText('That code has expired. Send a new one to continue.');
});

test('signing in with the old address prompts to undo: Leave it does nothing, Take it back restores the account and notes ended renewal when closed', async ({ page }) => {
  await page.clock.setFixedTime(now);
  let signedIn = false, closed = false;
  const visitor = session({ user: null, access: access.visitor, capabilities: { search: true, visitorSearch: true } });
  const restoredSession = () => session({
    user: { id: 'reader', email: OLD_EMAIL },
    access: closed ? { ...access.plus, kind: 'cancelled', renewalStopped: true } : access.plus,
  });
  const calls = await mockApi(page, {
    'GET /session': () => signedIn ? restoredSession() : visitor,
    'POST /auth/code': { status: 202, body: { requested: true } },
    'POST /auth/session': () => conflict('address_changed', 'The address of this account was changed.', {
      changedAt,
      undoUntil,
      closedAt: closed ? closedAt : null,
    }),
    'POST /auth/address-undo': () => {
      signedIn = true;
      return { ...restoredSession(), visitorHandoff: { status: 'none' }, undone: true, wasClosed: closed };
    },
  });

  await page.goto('/');
  const confirmations = await watchConfirmations(page);

  // First try: unclosed account, click "Leave it".
  await page.locator('#header-sign-in').click();
  const signIn = page.locator('#sign-in-dialog');
  await requestSignInCode(page, OLD_EMAIL);
  await enterSignInCode(page, CODE);

  await expect(signIn.locator('#sign-in-undo-prompt')).toHaveText(
    'The address of this account was changed on 10 December 2026. Take the account back?',
  );
  await expect(signIn.locator('#sign-in-undo-closed')).toHaveCount(0);
  await expect(signIn.locator('#sign-in-undo-leave')).toBeFocused();
  await signIn.locator('#sign-in-undo-leave').click();
  await expect(signIn).toBeHidden();
  expect(calls.filter(c => c.key === 'POST /auth/address-undo')).toHaveLength(0);
  await expect(page.locator('#header-sign-in')).toBeVisible();

  // Second try: closed account with ended renewal, click "Take it back".
  closed = true;
  await page.locator('#header-sign-in').click();
  await signIn.locator('#sign-in-change-email').click();
  await requestSignInCode(page, OLD_EMAIL);
  await enterSignInCode(page, CODE);

  await expect(signIn.locator('#sign-in-undo-prompt')).toHaveText(
    'The address of this account was changed on 10 December 2026. Take the account back?',
  );
  await expect(signIn.locator('#sign-in-undo-closed')).toHaveText(
    'It was closed on 12 December 2026 and will be deleted on 24 December 2026.',
  );
  await signIn.locator('#sign-in-undo-confirm').click();

  await expect(signIn).toBeHidden();
  const undoCalls = calls.filter(c => c.key === 'POST /auth/address-undo');
  expect(undoCalls).toHaveLength(1);
  expect(undoCalls[0].body).toEqual({ code: CODE });
  await expect(page.locator('#header-sign-in')).toHaveCount(0);
  expect((await confirmations()).at(-1)).toContain('Plus is not renewed. You can resume it under Manage plan.');
});

test('undoing a closed Plus account via Follow sign-in interpolates the company name alongside the ended-renewal notice', async ({ page }) => {
  await page.clock.setFixedTime(now);
  let signedIn = false, followRevision = 0;
  const followed = [];
  const visitor = session({ user: null, access: access.visitor, capabilities: { search: true, visitorSearch: true, follows: true } });
  const restored = session({
    user: { id: 'reader', email: OLD_EMAIL },
    access: { ...access.plus, kind: 'cancelled', renewalStopped: true },
    capabilities: { search: true, follows: true, viewed: true },
  });
  await mockApi(page, {
    'GET /session': () => signedIn ? restored : visitor,
    'GET /follows': () => ({ accountId: 'reader', revision: followRevision, items: followed, invalidatedSearchIds: [] }),
    'PATCH /follows/library': () => {
      followRevision++;
      followed.push({ companyId: 'library', followedAt: now.toISOString() });
      return { accountId: 'reader', revision: followRevision, items: followed, invalidatedSearchIds: [] };
    },
    'POST /auth/code': { status: 202, body: { requested: true } },
    'POST /auth/session': () => conflict('address_changed', 'The address of this account was changed.', { changedAt, undoUntil, closedAt }),
    'POST /auth/address-undo': () => {
      signedIn = true;
      return { ...restored, visitorHandoff: { status: 'none' }, undone: true, wasClosed: true };
    },
  });

  await page.goto('/companies');
  const confirmations = await watchConfirmations(page);
  await page.getByRole('button', { name: 'Follow Test Library' }).click();
  await requestSignInCode(page, OLD_EMAIL);
  await enterSignInCode(page, CODE);
  await page.locator('#sign-in-undo-confirm').click();

  await expect(page.locator('#sign-in-dialog')).toBeHidden();
  await expect.poll(async () => (await confirmations()).at(-1)).toBe(
    'You’re signed in. You’re following Test Library. Plus is not renewed. You can resume it under Manage plan.',
  );
});

test('signing in with the present address of a closed account shows the deletion date with no dead end', async ({ page }) => {
  await page.clock.setFixedTime(now);
  const visitor = session({ user: null, access: access.visitor, capabilities: { search: true, visitorSearch: true } });
  await mockApi(page, {
    'GET /session': visitor,
    'POST /auth/code': { status: 202, body: { requested: true } },
    'POST /auth/session': () => conflict('account_closed', 'This account is closed and will be deleted when the 14-day period ends.', {
      closedAt,
      deleteAt: undoUntil,
    }),
  });

  await page.goto('/');
  await page.locator('#header-sign-in').click();
  const signIn = page.locator('#sign-in-dialog');
  await requestSignInCode(page, NEW_EMAIL);
  await enterSignInCode(page, CODE);

  await expect(signIn.locator('#sign-in-closed')).toHaveText(
    'This account is closed and will be deleted on 24 December 2026.',
  );
  await expect(signIn.locator('#sign-in-closed-close')).toBeFocused();
  // Can switch to another email cleanly without being trapped.
  await signIn.locator('#sign-in-closed-other').click();
  await expect(signIn.locator('#sign-in-email')).toBeVisible();
  await expect(signIn.locator('#sign-in-email')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(signIn).toBeHidden();
  await expect(page.locator('#header-sign-in')).toBeVisible();
});

test('deleting within 14 days defaults to previous address for immediate deletion and never shows the old address', async ({ page }) => {
  let deleted = false;
  const activeSession = session({
    user: { id: 'reader', email: NEW_EMAIL },
    access: access.plus,
    addressChange: { changedAt, undoUntil },
  });
  const visitor = session({ user: null, access: access.visitor, capabilities: { search: true, visitorSearch: true } });
  const { dialog, calls } = await openSettings(page, () => deleted ? visitor : activeSession, {
    'POST /account/deletion-code': call => ({ status: 202, body: { requested: true, target: call.body.target ?? 'previous' } }),
    'DELETE /account': () => { deleted = true; return { deleted: true }; },
  });

  const confirmations = await watchConfirmations(page);
  await dialog.locator('#delete-account').click();
  const deleteDialog = page.locator('#delete-account-dialog');
  await expect(deleteDialog).toBeVisible();
  await expect(deleteDialog.locator('#delete-account-code-sent')).toHaveText(
    'Your address was changed on 10 December 2026. To delete the account now, we send a code to your previous address.',
  );
  await expect(deleteDialog.locator('#delete-no-previous-mailbox')).toHaveText('I can no longer read that mailbox.');
  await expect(deleteDialog).not.toContainText(OLD_EMAIL);

  await deleteDialog.locator('#confirm-delete-account').click();
  await expect(deleteDialog.locator('#delete-code')).toBeFocused();
  await expect(deleteDialog.locator('#delete-account-code-sent')).toHaveText(
    'We sent a code to your previous address. Enter it to delete your account.',
  );
  expect(calls.filter(c => c.key === 'POST /account/deletion-code').map(c => c.body)).toEqual([{ target: 'previous' }]);

  await enterDeletionCode(page, CODE);
  await expect(deleteDialog).toBeHidden();
  await expect(page.locator('#header-sign-in')).toBeVisible();
  expect((await confirmations()).at(-1)).toBe('Your account has been deleted.');
});

test('deleting within 14 days without the old mailbox closes the account, explains before code entry, signs out and confirms deletion date', async ({ page }) => {
  let closed = false;
  const activeSession = session({
    user: { id: 'reader', email: NEW_EMAIL },
    access: access.plus,
    addressChange: { changedAt, undoUntil },
  });
  const visitor = session({ user: null, access: access.visitor, capabilities: { search: true, visitorSearch: true } });
  const { dialog, calls } = await openSettings(page, () => closed ? visitor : activeSession, {
    'POST /account/deletion-code': call => ({ status: 202, body: { requested: true, target: call.body.target ?? 'previous' } }),
    'DELETE /account': () => {
      closed = true;
      return { deleted: false, closed: true, closedAt, deleteAt: undoUntil };
    },
  });

  const confirmations = await watchConfirmations(page);
  await dialog.locator('#delete-account').click();
  const deleteDialog = page.locator('#delete-account-dialog');
  await expect(deleteDialog).toBeVisible();

  await deleteDialog.locator('#delete-no-previous-mailbox').click();
  await expect(deleteDialog.locator('#delete-code')).toBeFocused();
  expect(calls.filter(c => c.key === 'POST /account/deletion-code').map(c => c.body)).toEqual([{ target: 'current' }]);
  await expect(deleteDialog.locator('#delete-account-closing-notice')).toHaveText(
    'Your account closes now and Plus is not renewed. It is deleted on 24 December 2026. Until then only your previous address can take it back.',
  );
  await expect(deleteDialog.locator('#delete-account-subscription')).toHaveCount(0);
  await expect(deleteDialog.locator('#delete-account-code-sent')).toHaveText(
    `We sent a code to ${NEW_EMAIL}. Enter it to close your account.`,
  );
  await expect(deleteDialog.locator('#confirm-delete-account')).toHaveText('Close account');

  // Closing and reopening the dialog preserves the present-address closing code step.
  await page.keyboard.press('Escape');
  await expect(deleteDialog).toBeHidden();
  await page.locator('#account-open').click();
  await dialog.locator('#delete-account').click();
  await expect(deleteDialog).toBeVisible();
  await expect(deleteDialog.locator('#delete-code')).toBeFocused();
  await expect(deleteDialog.locator('#delete-account-closing-notice')).toBeVisible();
  await expect(deleteDialog.locator('#confirm-delete-account')).toHaveText('Close account');

  await enterDeletionCode(page, CODE);
  await expect(deleteDialog).toBeHidden();
  await expect(page.locator('#header-sign-in')).toBeVisible();
  expect((await confirmations()).at(-1)).toBe('Your account is closed and will be deleted on 24 December 2026.');
});

for (const width of [1411, 390]) {
  test(`no horizontal overflow at ${width}px across change-address, undo, closed, and 2-way deletion dialogs in all 5 languages`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.clock.setFixedTime(now);
    let revision = 0, interfaceLocale = null;
    const preferences = () => ({
      accountId: 'reader', revision, interfaceLocale,
      supportedInterfaceLocales: ['en', 'de', 'fr', 'it', 'es'],
      defaultInterfaceLocale: 'en', resolvedInterfaceLocale: interfaceLocale ?? 'en',
    });
    let currentSession = session({
      user: { id: 'reader', email: 'very.long.email.address.reader+tag@sub.example.test' },
      access: access.plus,
      capabilities: { ...session().capabilities, preferences: true },
    });
    await mockApi(page, {
      'GET /session': () => currentSession,
      'GET /preferences': preferences,
      'PATCH /preferences': call => { revision++; interfaceLocale = call.body.interfaceLocale; return preferences(); },
      'POST /account/address-code': { status: 202, body: { requested: true } },
      'POST /account/deletion-code': call => ({ status: 202, body: { requested: true, target: call.body.target ?? 'previous' } }),
    });
    await page.goto('/');

    const assertFits = async locator => {
      await expect(locator).toBeVisible();
      await expect(locator).not.toContainText(unfinished);
      expect(await locator.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    };

    const locales = [
      ['en', 'Change address'],
      ['de', 'Adresse ändern'],
      ['fr', 'Changer d’adresse'],
      ['it', 'Cambia indirizzo'],
      ['es', 'Cambiar dirección'],
    ];

    for (const [lang, label] of locales) {
      await page.locator('#account-open').click();
      const settings = page.locator('#settings-dialog');
      await assertFits(settings);
      await settings.locator('#interface-language').selectOption(lang);
      await expect(page.locator('html')).toHaveAttribute('lang', lang);
      await expect(settings.locator('#change-address')).toHaveText(label);
      await assertFits(settings);
      await settings.locator('#change-address').click();
      const changeDialog = page.locator('#change-address-dialog');
      await assertFits(changeDialog);
      await page.keyboard.press('Escape');
      await expect(changeDialog).toBeHidden();
    }

    // Also check active 14-day Settings line + 2-way deletion dialog in German (longest copy) at this width.
    currentSession = session({
      user: { id: 'reader', email: 'very.long.email.address.reader+tag@sub.example.test' },
      access: access.plus,
      addressChange: { changedAt, undoUntil },
      capabilities: { ...session().capabilities, preferences: true },
    });
    await page.goto('/');
    await page.locator('#account-open').click();
    const settings = page.locator('#settings-dialog');
    await settings.locator('#interface-language').selectOption('de');
    await assertFits(settings);
    await expect(settings.locator('#account-address-changed')).toBeVisible();
    await settings.locator('#delete-account').click();
    const deleteDialog = page.locator('#delete-account-dialog');
    await assertFits(deleteDialog);
    await deleteDialog.locator('#delete-no-previous-mailbox').click();
    await expect(deleteDialog.locator('#delete-code')).toBeVisible();
    await assertFits(deleteDialog);
    await page.keyboard.press('Escape');

    // Also check Sign-in undo and account_closed states at this width.
    let signInState = 'undo';
    currentSession = session({
      user: null,
      access: access.visitor,
      capabilities: { search: true, visitorSearch: true },
      policies: { ...session().policies, locale: 'de', reviewedLocale: 'de', privacyUrl: '/privacy.de.html', usageUrl: '/usage.de.html' },
    });
    await mockApi(page, {
      'GET /session': () => currentSession,
      'POST /auth/code': { status: 202, body: { requested: true } },
      'POST /auth/session': () => signInState === 'undo'
        ? conflict('address_changed', 'The address of this account was changed.', { changedAt, undoUntil, closedAt })
        : conflict('account_closed', 'This account is closed and will be deleted when the 14-day period ends.', { closedAt, deleteAt: undoUntil }),
    });
    await page.goto('/de/');
    await page.locator('#header-sign-in').click();
    const signIn = page.locator('#sign-in-dialog');
    await requestSignInCode(page, OLD_EMAIL);
    await enterSignInCode(page, CODE);
    await expect(signIn.locator('#sign-in-undo-closed')).toBeVisible();
    await assertFits(signIn);
    await signIn.locator('#sign-in-undo-leave').click();

    signInState = 'closed';
    await page.locator('#header-sign-in').click();
    await signIn.locator('#sign-in-change-email').click();
    await requestSignInCode(page, NEW_EMAIL);
    await enterSignInCode(page, CODE);
    await expect(signIn.locator('#sign-in-closed')).toBeVisible();
    await assertFits(signIn);
  });
}
