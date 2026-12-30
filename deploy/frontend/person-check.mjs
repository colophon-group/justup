// Asks Cloudflare Turnstile whether a person wants a code by email. Read when changing that check or what the API is told
// of it. The Worker asks because the API opens no connections; the API decides (server/person-check.mjs).
const SITEVERIFY = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
export const PERSON_CHECK_HEADER = 'X-Justup-Person-Check';
// The requests that can carry a token: a code for signing in, deleting an account, or changing its address.
const CODE_REQUESTS = ['/api/v1/auth/code', '/api/v1/account/deletion-code', '/api/v1/account/address-code'];
const TIMEOUT_MS = 5000, MAX_BODY_BYTES = 16_384;
const KEY = /^[\x21-\x7e]{20,512}$/, TOKEN = /^[\x21-\x7e]{1,2048}$/, TEXT = /^[\x21-\x7e]{1,255}$/;
// Answers that say something about our keys or Cloudflare, not about the visitor.
const FAULTS = ['missing-input-secret', 'invalid-input-secret', 'bad-request', 'internal-error'];

const text = value => typeof value === 'string' && TEXT.test(value) ? value : null;

async function verdict(token, secret, ask) {
  let answer = null;
  try {
    const response = await ask(SITEVERIFY, { method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ secret, response: token }) });
    answer = await response.json();
  } catch { /* No usable answer. */ }
  // The hash tells the API which token this is about, so an answer cannot be used for another one.
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)));
  const about = { token: btoa(String.fromCharCode(...hash)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '') };
  if (typeof answer?.success !== 'boolean') return { ...about, success: false, fault: 'no_answer' };
  if (answer.success) return { ...about, success: true, hostname: text(answer.hostname), action: text(answer.action) };
  return { ...about, success: false, fault: FAULTS.find(code => answer['error-codes']?.includes?.(code)) ?? null };
}

// The body, or null when it has more bytes than allowed. They are counted: a sender may leave out Content-Length or lie in it.
async function readBody(request) {
  const chunks = [], reader = request.body?.getReader(); let size = 0;
  for (let part = await reader?.read(); part && !part.done; part = await reader.read()) {
    size += part.value.byteLength;
    if (size > MAX_BODY_BYTES) { reader.cancel().catch(() => {}); return null; }
    chunks.push(part.value);
  }
  return new Uint8Array(await new Blob(chunks).arrayBuffer());
}

// Returns the header for the API, null without keys, and the body where it had to be read: a stream is read only once.
// `body` is null when it is too large to be a request for a code.
export async function checkPerson(request, path, env, ask) {
  const { TURNSTILE_SITE_KEY: siteKey, TURNSTILE_SECRET_KEY: secret } = env;
  if (![siteKey, secret].every(key => typeof key === 'string' && KEY.test(key))) return { header: null };
  if (request.method !== 'POST' || !CODE_REQUESTS.includes(path)) return { header: JSON.stringify({ siteKey }) };
  const body = await readBody(request);
  if (body === null) return { header: null, body };
  let token;
  try { token = JSON.parse(new TextDecoder().decode(body)).personCheck; } catch { /* The API refuses the body. */ }
  if (typeof token !== 'string' || !TOKEN.test(token)) return { header: JSON.stringify({ siteKey }), body };
  return { header: JSON.stringify({ siteKey, result: await verdict(token, secret, ask) }), body };
}
