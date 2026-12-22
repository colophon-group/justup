// The check that a person asks for a sign-in code, as a reader meets it. Cloudflare's script is a stand-in.
import { expect, test } from '@playwright/test';
import { CONTACT } from '../../web/policies/content.ts';
import { mockApi, session } from './api-fixture.mjs';
import { answerPersonCheck, PERSON_TOKEN, requestDeletionCode, requestSignInCode } from './sign-in.mjs';

const links = locale => { const suffix = locale === 'en' ? '' : `.${locale}`; return { privacyUrl: `/privacy${suffix}.html`, usageUrl: `/usage${suffix}.html` }; };
const visitor = (required, locale) => session({ user: null, policies: { ...session().policies, locale, reviewedLocale: locale, ...links(locale) }, authentication: { ...session().authentication, personCheck: { siteKey: '1x00000000000000000000AA', action: 'sign_in_code', required } } });
const requests = calls => calls.filter(call => call.key === 'POST /auth/code').map(call => call.body.personCheck);
const fresh = expect.stringMatching(new RegExp(`^${PERSON_TOKEN}`));
const contact = `If it still doesn’t work, write to ${CONTACT}.`;
const refusal = (code, message, httpStatus = 403) => ({ httpStatus, body: { error: { code, message } } });
const open = async (page, { required = true, outcome = 'pass', locale = 'en', handlers = {} } = {}) => {
  const loaded = []; page.on('request', request => { if (new URL(request.url()).hostname === 'challenges.cloudflare.com') loaded.push(request.url()); });
  await answerPersonCheck(page, outcome);
  const calls = await mockApi(page, { 'GET /session': visitor(required, locale), ...handlers });
  await page.goto(locale === 'en' ? '/' : `/${locale}/`); await expect(page.locator('#header-sign-in')).toBeVisible(); expect(loaded).toEqual([]);
  await page.locator('#header-sign-in').click(); await expect(page.locator('#sign-in-email')).toBeFocused();
  return { calls, loaded };
};

test('an unknown browser is checked unseen, and every request carries its own token', async ({ page }) => {
  const { calls, loaded } = await open(page);
  await expect.poll(() => loaded).toEqual(['https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit']); expect(calls.filter(call => call.key === 'POST /auth/code')).toEqual([]);
  await requestSignInCode(page, 'reader@example.test'); expect(requests(calls)).toEqual([fresh]);
  await page.locator('#sign-in-resend').click(); await expect(page.locator('#auth-status')).toHaveText('New code sent.');
  expect(requests(calls)).toEqual([fresh, fresh]); expect(new Set(requests(calls)).size).toBe(2); expect(loaded).toHaveLength(1);
  const checks = await page.evaluate(() => window.personChecks); expect(checks).toHaveLength(2);
  for (const check of checks) expect(check).toMatchObject({ sitekey: '1x00000000000000000000AA', action: 'sign_in_code', language: 'en' });
  await expect(page.locator('.person-check > *')).toHaveCount(0);
});

test('a browser that has signed in before loads nothing from Cloudflare, unless the server asks for the check', async ({ page }) => {
  const { calls, loaded } = await open(page, { required: false, handlers: { 'POST /auth/code': call => call.body.email === 'known@example.test' || call.body.personCheck ? { requested: true } : refusal('person_check_required', 'Synthetic.') } });
  await requestSignInCode(page, 'known@example.test'); expect(requests(calls)).toEqual([undefined]); expect(loaded).toEqual([]);
  await page.locator('#sign-in-change-email').click(); await requestSignInCode(page, 'other@example.test');
  expect(requests(calls)).toEqual([undefined, undefined, fresh]); expect(loaded).toHaveLength(1);
});

for (const [locale, question] of [['en', 'Tick the box to get your code.'], ['de', 'Setze das Häkchen, um deinen Code zu erhalten.'], ['fr', 'Cochez la case pour recevoir votre code.'],
  ['it', 'Spunta la casella per ricevere il codice.'], ['es', 'Marca la casilla para recibir tu código.']]) {
  test(`a box to tick is announced, reached with the next Tab and answered with the keyboard on a phone: ${locale}`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    const { calls } = await open(page, { outcome: 'question', locale });
    await page.locator('#sign-in-email').fill('reader@example.test'); await page.keyboard.press('Tab'); await expect(page.locator('#auth-submit')).toBeFocused(); await page.keyboard.press('Enter');
    await expect(page.locator('#auth-status')).toHaveText(question); await expect(page.locator('#auth-status')).toHaveAttribute('role', 'status'); expect(requests(calls)).toEqual([]);
    await expect(page.locator('#person-box')).toBeInViewport(); expect(await page.evaluate(() => window.personChecks[0])).toMatchObject({ language: locale, size: 'compact' });
    await page.keyboard.press('Tab'); await expect(page.locator('#person-box')).toBeFocused(); await page.keyboard.press('Space');
    await expect(page.locator('#sign-in-code')).toBeFocused(); expect(requests(calls)).toEqual([fresh]);
  });
}

test('a new check outlives the code sent before', async ({ page }) => {
  await page.clock.install();
  const { calls } = await open(page); await requestSignInCode(page, 'reader@example.test');
  await page.evaluate(() => { window.personOutcome = 'question'; }); await page.clock.runFor(595_000);
  await page.locator('#sign-in-resend').click(); await expect(page.locator('#person-box')).toBeVisible();
  await page.clock.runFor(10_000); await expect(page.locator('#sign-in-email')).toBeVisible(); await expect(page.locator('#auth-status')).toHaveText('Tick the box to get your code.');
  await page.locator('#person-box').check(); await expect(page.locator('#auth-status')).toHaveText('New code sent.');
  await expect(page.locator('#sign-in-code')).toBeEnabled(); expect(requests(calls)).toEqual([fresh, fresh]);
});

test('a check that says nothing after the box was ticked ends with a message', async ({ page }) => {
  await page.clock.install(); const errors = []; page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  const { calls } = await open(page, { outcome: 'silent' });
  await page.locator('#sign-in-email').fill('reader@example.test'); await page.locator('#auth-submit').click(); await expect(page.locator('#person-box')).toBeVisible();
  // The reader may take as long as they like.
  await page.clock.runFor(120_000); await expect(page.locator('#auth-status')).toHaveText('Tick the box to get your code.');
  await page.locator('#person-box').check(); await page.clock.runFor(60_000);
  await expect(page.locator('#auth-status')).toContainText('isn’t working right now'); expect(errors).toContain('Person check failed no answer'); await expect(page.locator('#auth-submit')).toBeEnabled(); expect(requests(calls)).toEqual([]);
});

// The reader looks at another tab and comes back, and the page reads the session again.
const comeBack = page => page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); });
const sessionReads = calls => calls.filter(call => call.key === 'GET /session').length;

test('a question is still open after a change of tabs, and its answer brings the code', async ({ page }) => {
  const { calls } = await open(page, { outcome: 'question' });
  await page.locator('#sign-in-email').fill('reader@example.test'); await page.locator('#auth-submit').click(); await expect(page.locator('#person-box')).toBeVisible();
  const reads = sessionReads(calls); await comeBack(page); await expect.poll(() => sessionReads(calls)).toBeGreaterThan(reads);
  await expect(page.locator('#person-box')).toBeVisible(); await expect(page.locator('#auth-status')).toHaveText('Tick the box to get your code.'); await expect(page.locator('#auth-submit')).toBeDisabled();
  await page.locator('#person-box').check(); await expect(page.locator('#sign-in-code')).toBeVisible();
  expect(await page.evaluate(() => window.personChecks.length)).toBe(1); expect(requests(calls)).toEqual([fresh]);
});

test('an answer that comes while the session is read again waits for it', async ({ page }) => {
  let held = null, release;
  const { calls } = await open(page, { outcome: 'question', handlers: { 'GET /session': async () => { await held; return visitor(true, 'en'); } } });
  await page.locator('#sign-in-email').fill('reader@example.test'); await page.locator('#auth-submit').click(); await expect(page.locator('#person-box')).toBeVisible();
  const reads = sessionReads(calls); held = new Promise(resolve => { release = resolve; });
  await comeBack(page); await expect.poll(() => sessionReads(calls)).toBeGreaterThan(reads); await expect(page.locator('#sign-in-dialog')).toBeHidden();
  await page.evaluate(() => { document.querySelector('#person-box').click(); }); await expect(page.locator('#person-box')).toHaveCount(0); expect(requests(calls)).toEqual([]);
  release(); await expect(page.locator('#sign-in-code')).toBeVisible(); expect(requests(calls)).toEqual([fresh]);
});

test('closing the dialog ends an open question', async ({ page }) => {
  const { calls } = await open(page, { outcome: 'question' });
  await page.locator('#sign-in-email').fill('reader@example.test'); await page.locator('#auth-submit').click(); await expect(page.locator('#person-box')).toBeVisible();
  await page.keyboard.press('Escape'); await expect(page.locator('#sign-in-dialog')).toBeHidden(); await expect(page.locator('#person-box')).toHaveCount(0);
  await page.locator('#header-sign-in').click(); await expect(page.locator('#auth-submit')).toBeEnabled(); await expect(page.locator('#auth-status')).toHaveText(''); expect(requests(calls)).toEqual([]);
});

for (const outcome of ['blocked', 'error']) {
  test(`a check that does not work says so and can be tried again: ${outcome}`, async ({ page }) => {
    const errors = []; page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    const { calls } = await open(page, { outcome });
    await page.locator('#sign-in-email').fill('reader@example.test'); await page.locator('#auth-submit').click();
    await expect(page.locator('#auth-status')).toHaveText(`The check that you’re a person isn’t working right now. Try again in a few minutes or use another browser. ${contact}`);
    if (outcome === 'error') expect(errors).toContain('Person check failed 300030');
    await expect(page.locator('#sign-in-email')).toHaveValue('reader@example.test'); await expect(page.locator('#sign-in-email')).toBeFocused(); expect(requests(calls)).toEqual([]);
    if (outcome === 'blocked') { await answerPersonCheck(page); await page.locator('#auth-submit').click(); await expect(page.locator('#sign-in-code')).toBeVisible(); expect(requests(calls)).toEqual([fresh]); }
  });
}

test('a refused token leaves the address and offers another try', async ({ page }) => {
  let refuse = true;
  const { calls } = await open(page, { handlers: { 'POST /auth/code': () => refuse ? refusal('person_check_required', 'We couldn’t confirm that you’re a person. Try again.') : { requested: true } } });
  await page.locator('#sign-in-email').fill('reader@example.test'); await page.locator('#auth-submit').click();
  await expect(page.locator('#auth-status')).toHaveText(`We couldn’t confirm that you’re a person. Try again. ${contact}`); expect(requests(calls)).toEqual([fresh]);
  refuse = false; await page.locator('#auth-submit').click(); await expect(page.locator('#sign-in-code')).toBeVisible();
});

// The deletion dialog with a code sent. From then on the server asks for the check.
const openDeletion = async page => {
  let ask = false; await answerPersonCheck(page, 'question');
  const member = { ...session(), authentication: { ...session().authentication, personCheck: { siteKey: '1x00000000000000000000AA', action: 'sign_in_code', required: false } } };
  const calls = await mockApi(page, { 'GET /session': member, 'POST /account/deletion-code': call => ask && !call.body.personCheck ? refusal('person_check_required', 'Synthetic.') : { requested: true } });
  await page.goto('/'); await page.getByRole('button', { name: 'Settings', exact: true }).click(); await page.getByRole('button', { name: 'Delete account', exact: true }).click();
  await requestDeletionCode(page); ask = true;
  return () => calls.filter(call => call.key === 'POST /account/deletion-code').map(call => call.body);
};

test('a deletion code runs the check only when the server asks for it, and a box to tick is announced', async ({ page }) => {
  const sent = await openDeletion(page); await page.locator('#delete-resend').click();
  await expect(page.locator('#delete-account-status')).toHaveText('Tick the box to get your code.'); await page.locator('#person-box').check();
  await expect(page.locator('#delete-account-status')).toHaveText('New code sent.');
  expect(sent()).toEqual([{}, {}, { personCheck: fresh }]);
});

test('a new check outlives the deletion code sent before', async ({ page }) => {
  await page.clock.install(); const sent = await openDeletion(page); await page.clock.runFor(595_000);
  await page.locator('#delete-resend').click(); await expect(page.locator('#person-box')).toBeVisible();
  await page.clock.runFor(10_000); await expect(page.locator('#delete-code')).toHaveCount(0); await expect(page.locator('#delete-account-status')).toHaveText('Tick the box to get your code.');
  await page.locator('#person-box').check(); await expect(page.locator('#delete-account-status')).toHaveText('New code sent.');
  await expect(page.locator('#delete-code')).toBeEnabled(); expect(sent()).toEqual([{}, {}, { personCheck: fresh }]);
});
