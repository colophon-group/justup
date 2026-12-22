// Decides whether a person asks for a code, before a mail goes out that the owner of the address may not have asked for.
// Read when changing that rule. The page gets a token from Cloudflare Turnstile. The frontend Worker asks Cloudflare about
// it (deploy/frontend/person-check.mjs) and passes the answer on in a header, because the API opens no connections.
import { createHash } from 'node:crypto';
import { createKnownBrowsers } from './known-browser.mjs';
import { problem } from './store.mjs';

export const PERSON_CHECK_HEADER = 'x-justup-person-check';
const ACTION = 'sign_in_code', HOUR_MS = 3_600_000;
// Cloudflare's codes for a secret key that is wrong or missing.
const KEY_FAULTS = ['invalid-input-secret', 'missing-input-secret'];
const TOKEN = /^[\x21-\x7e]{1,2048}$/, TOKEN_TTL_MS = 300_000;
const digest = token => createHash('sha256').update(token).digest('base64url');

function read(header) {
  try {
    const { siteKey, result = null } = JSON.parse(header);
    return typeof siteKey === 'string' && siteKey ? { siteKey, result } : null;
  } catch { return null; }
}

// `config.personCheck` stands in for the Worker where there is none, in the local run and in tests: {siteKey,answer}, where
// `answer(token, hostname)` gives what the Worker would pass on. The deployed API has an ingress secret and never uses it.
export function createPersonCheck({ config = {}, now = Date.now, report = () => {}, browserSecret = () => null }) {
  const known = createKnownBrowsers({ key: config.signInCodeKey, now, secretOf: browserSecret }), standIn = config.trustedIngressSecret === undefined ? config.personCheck : undefined;
  const hostname = new URL(config.allowedOrigin ?? 'https://preview.justup.work').hostname;
  const reported = new Map(), spent = new Map();
  let fault = null;
  function tell(reason) {
    const last = fault && now() - fault.at < HOUR_MS ? fault : null;
    // A passing fault does not hide a wrong host name. A wrong key does: no token can be checked until it is right.
    fault = { reason: last?.reason === 'other_host' && !KEY_FAULTS.includes(reason) ? last.reason : reason, at: now(), count: (last?.count ?? 0) + 1 };
    if (now() - (reported.get(reason) ?? -Infinity) < HOUR_MS) return;
    reported.set(reason, now());
    try { report({ event: 'person_check_unavailable', reason }); } catch { /* Reporting cannot stop a request. */ }
  }
  // Cloudflare can take some seconds to refuse a token it has seen, so the API remembers the ones it accepted.
  function useOnce(hash) {
    for (const [old, until] of spent) { if (until > now()) break; spent.delete(old); }
    if (spent.has(hash)) throw problem('person_check_required', 403);
    spent.set(hash, now() + TOKEN_TTL_MS);
  }
  function verify(check, token) {
    if (!check) { tell('not_configured'); throw problem('person_check_unavailable', 503); }
    if (typeof token !== 'string' || !TOKEN.test(token)) throw problem('person_check_required', 403);
    const hash = digest(token), result = standIn ? standIn.answer(token, hostname) : check.result;
    if (result?.token !== hash) throw problem('person_check_required', 403);
    if (typeof result.fault === 'string') { tell(result.fault); throw problem('person_check_unavailable', 503); }
    // A refusal shows that Cloudflare answers and knows our keys. Anybody can cause one with a made-up token, so it says
    // nothing about the host name.
    if (result.success !== true) { if (fault?.reason !== 'other_host') fault = null; throw problem('person_check_required', 403); }
    // The widget or our origin is set up wrongly. The reader cannot help it.
    if (result.hostname !== hostname) { tell('other_host'); throw problem('person_check_unavailable', 503); }
    fault = null;
    if (result.action !== ACTION) throw problem('person_check_required', 403);
    // Turnstile's test keys give the same token to everyone.
    if (!standIn) useOnce(hash);
  }

  return { name: 'person_check', personCheck: true, known,
    // What the Worker says about this request, null when no check is possible. Only for an authenticated ingress.
    read: header => standIn ? { siteKey: standIn.siteKey } : config.trustedIngressSecret === undefined ? null : read(header),
    // What the page needs for the check. `required` is a hint: `admit` decides.
    page: (check, knownToken) => check && { siteKey: check.siteKey, action: ACTION, required: !known.remembered(knownToken) },
    // Returns when a code may be sent to this address on behalf of this browser. The refusals are the same for every
    // address. A browser is only known for the address it signed in with, or one sign-in would open the way to any other.
    // `signedIn` is true for a reader who asks for a code to the address of their own session. `codesLeft` tells whether
    // the owner of the address can get a code without a check. If not, the owner needs one like everybody else. The
    // result tells whether the browser is known, and whether it passed without a check.
    admit({ check, knownToken, email, token, signedIn = false, codesLeft }) {
      const recognised = known.recognises(knownToken, email), unchecked = (signedIn || recognised) && codesLeft();
      if (!unchecked) verify(check, token);
      return { known: recognised, unchecked };
    },
    // Missing keys harm nobody while sign-in is closed. A fault counts from the second in a row, so that one slow answer
    // raises no alarm, until a check works again, at most an hour.
    health(check, signInOpen) {
      const reason = !check ? 'not_configured' : fault?.count > 1 && now() - fault.at < HOUR_MS && fault.reason !== 'not_configured' ? fault.reason : null;
      return { ok: !signInOpen || reason === null, reason };
    } };
}
