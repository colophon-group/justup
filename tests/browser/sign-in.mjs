// The two sign-in steps and the deletion step as a reader takes them, shared by the browser journeys.
export const CODE = '12345678';
export const READER = 'assembled-reader@example.test';

// How the stand-in's tokens begin. Each check gives another one, as Cloudflare does.
export const PERSON_TOKEN = 'synthetic-person-';

// Stands in for Cloudflare's script, so no test leaves this machine. `outcome` is 'pass', 'question' (a box to tick),
// 'silent' (a box, and no answer after it), 'error', or 'blocked', when the script itself cannot be loaded. `window.personChecks` records what the
// page asked for, and `window.personOutcome` changes the outcome of the next checks.
export async function answerPersonCheck(page, outcome = 'pass') {
  await page.route('https://challenges.cloudflare.com/**', route => outcome === 'blocked' ? route.abort() : route.fulfill({ contentType: 'text/javascript', body: `(${turnstile})(${JSON.stringify(outcome)}, ${JSON.stringify(PERSON_TOKEN)})` }));
}
function turnstile(planned, token) {
  const places = new Map(); window.personChecks = [];
  window.turnstile = {
    render(container, options) {
      const outcome = window.personOutcome ?? planned;
      const id = `widget-${window.personChecks.push({ sitekey: options.sitekey, action: options.action, language: options.language, size: options.size })}`;
      const place = container.appendChild(document.createElement('div')); places.set(id, place);
      if (outcome === 'question' || outcome === 'silent') {
        const label = place.appendChild(document.createElement('label')), box = document.createElement('input');
        box.type = 'checkbox'; box.id = 'person-box'; box.onchange = () => { options['after-interactive-callback'](); if (outcome === 'question') options.callback(token + crypto.randomUUID()); }; label.append(box, 'Synthetic box');
        setTimeout(options['before-interactive-callback']);
      } else setTimeout(() => outcome === 'error' ? options['error-callback']('300030') : options.callback(token + crypto.randomUUID()));
      return id;
    },
    remove(id) { places.get(id)?.remove(); places.delete(id); },
  };
}
// Opens the dialog in a browser that has not signed in before.
export async function openSignIn(page) {
  await answerPersonCheck(page); await page.locator('#header-sign-in').click();
}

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
