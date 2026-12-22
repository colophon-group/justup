// The two sign-in steps and the deletion step as a reader takes them, shared by the browser journeys.
export const CODE = '12345678';
export const READER = 'assembled-reader@example.test';

export async function requestSignInCode(page, email = 'tester@example.test') {
  await page.locator('#sign-in-email').fill(email); await page.locator('#auth-submit').click();
  await page.locator('#sign-in-code').waitFor();
}
export async function enterSignInCode(page, code = CODE) {
  await page.locator('#sign-in-code').fill(code); await page.locator('#sign-in-confirm').click();
}
// In the open sign-in dialog. `code` may be a function that reads the mail once it is sent.
export async function signInWithCode(page, { email, code = CODE } = {}) {
  await requestSignInCode(page, email);
  await enterSignInCode(page, typeof code === 'function' ? await code(email) : code);
}
// Every confirmation shown from now on. An empty region alone proves little: a message leaves it after a few seconds.
export async function watchConfirmations(page) {
  await page.evaluate(() => {
    const region = document.querySelector('#confirmation'), shown = window.shownConfirmations = [];
    new MutationObserver(() => { if (region.textContent) shown.push(region.textContent); }).observe(region, { childList: true, subtree: true, characterData: true });
  });
  return () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(window.shownConfirmations)))));
}
// In the open deletion dialog.
export async function requestDeletionCode(page) {
  await page.locator('#confirm-delete-account').click(); await page.locator('#delete-code').waitFor();
}
export async function enterDeletionCode(page, code = CODE) {
  await page.locator('#delete-code').fill(code); await page.locator('#confirm-delete-account').click();
}
