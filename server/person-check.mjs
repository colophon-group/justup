// Checks that a person asks for a sign-in code, with Cloudflare Turnstile, before a mail goes out for a browser that has
// not signed in before. Read when changing that check or its keys. The page gets a token from Turnstile; only Cloudflare
// can say whether it is good (https://developers.cloudflare.com/turnstile/get-started/server-side-validation/).
import { createHash } from 'node:crypto';
import { createKnownBrowsers } from './known-browser.mjs';
import { problem } from './store.mjs';

const SITEVERIFY = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const ACTION = 'sign_in_code', TIMEOUT_MS = 5000, REPORT_INTERVAL_MS = 3_600_000;
const MAX_TOKEN_LENGTH = 2048, TOKEN_TTL_MS = 300_000;
// Answers that say something about our keys or Cloudflare, not about the visitor.
const SERVICE_ERRORS = ['missing-input-secret', 'invalid-input-secret', 'bad-request', 'internal-error'];
// Cloudflare's published keys for tests let everyone through. For them it names no action, always the same host name,
// and gives every browser the same token.
const TEST_KEY = /^[1-3]x0{20}/;
export const isTestKey = value => TEST_KEY.test(value);
export const TEST_PERSON_CHECK = Object.freeze({ siteKey: '1x00000000000000000000AA', secretKey: '1x0000000000000000000000000000000AA' });
export const TEST_TOKEN = 'XXXX.DUMMY.TOKEN.XXXX';

// `required` is true while sign-in is open. A closed site may start before its keys exist.
export function personCheckFromEnv(env, { allowTestKeys = false, required = false } = {}) {
  const siteKey = env.TURNSTILE_SITE_KEY, secretKey = env.TURNSTILE_SECRET_KEY;
  if (siteKey === undefined && secretKey === undefined) {
    if (required) throw new TypeError('Invalid runtime configuration: TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY are required while JUSTUP_POLICIES_REVIEWED opens sign-in.');
    return undefined;
  }
  for (const [name, value] of Object.entries({ TURNSTILE_SITE_KEY: siteKey, TURNSTILE_SECRET_KEY: secretKey })) {
    if (typeof value !== 'string' || !/^[\x21-\x7e]{20,512}$/.test(value)) throw new TypeError(`Invalid runtime configuration: ${name}.`);
    if (!allowTestKeys && isTestKey(value)) throw new TypeError(`Invalid runtime configuration: ${name} is a test key, which lets everyone through.`);
  }
  return { siteKey, secretKey };
}

// `config.personCheck` is {siteKey,secretKey} and, where nothing may leave the process, a `fetch` in place of the real one.
export function createPersonCheck({ config = {}, now = Date.now, report = () => {} }) {
  const keys = config.personCheck, known = createKnownBrowsers({ key: config.signInCodeKey, now });
  const hostname = new URL(config.allowedOrigin ?? 'https://preview.justup.work').hostname;
  const reported = new Map(), spent = new Map();
  function tell(reason) {
    if (now() - (reported.get(reason) ?? -Infinity) < REPORT_INTERVAL_MS) return;
    reported.set(reason, now());
    try { report({ event: 'person_check_unavailable', reason, effect: 'Browsers that have not signed in before get no sign-in code.' }); } catch { /* Reporting cannot stop a request. */ }
  }
  if (!keys) tell('TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY are not set');

  // Cloudflare can take some seconds to refuse a token it has seen, so a token counts as used from its first arrival here.
  function useOnce(token) {
    for (const [hash, until] of spent) { if (until > now()) break; spent.delete(hash); }
    const hash = createHash('sha256').update(token).digest('base64url');
    if (spent.has(hash)) throw problem('person_check_required', 403);
    spent.set(hash, now() + TOKEN_TTL_MS);
  }
  async function ask(token) {
    try {
      const response = await (keys.fetch ?? fetch)(SITEVERIFY, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ secret: keys.secretKey, response: token }) });
      const result = await response.json();
      if (typeof result?.success === 'boolean') return result;
    } catch { /* No usable answer. */ }
    return { success: false, 'error-codes': ['internal-error'] };
  }
  async function verify(token) {
    if (!keys) throw problem('person_check_unavailable', 503);
    if (typeof token !== 'string' || !token || token.length > MAX_TOKEN_LENGTH) throw problem('person_check_required', 403);
    const test = isTestKey(keys.secretKey);
    if (!test) useOnce(token);
    const result = await ask(token);
    const fault = !result.success && SERVICE_ERRORS.find(code => result['error-codes']?.includes?.(code));
    if (fault) { tell(fault); throw problem('person_check_unavailable', 503); }
    if (result.success && !test && result.hostname !== hostname) tell('the check was made on another host name');
    if (!result.success || !test && (result.hostname !== hostname || result.action !== ACTION)) throw problem('person_check_required', 403);
  }

  return { personCheck: true, known,
    // What the page needs for the check, null while there is none. `required` is a hint: `admit` decides.
    page: knownToken => keys ? { siteKey: keys.siteKey, action: ACTION, required: !known.remembered(knownToken) } : null,
    // Returns when a code may be sent to this address on behalf of this browser. The refusals are the same for every
    // address. The result tells whether the browser is known for it.
    // A browser is only known for the address it signed in with, or one sign-in would open the way to any other.
    async admit({ knownToken, email, token }) {
      const recognised = known.recognises(knownToken, email);
      if (!recognised) await verify(token);
      return recognised;
    } };
}
