// Sends one mail to the operator through Resend. Uses only web APIs, so that a Cloudflare Worker can use it too.
// The caller keeps personal data out of the text. Errors name neither the address nor the key.
import site from '../deploy/frontend/site.json' with { type: 'json' };

// `status` is Resend's HTTP status, or null without an answer: 401 and 403 a key that does not work, 429 a used-up quota or
// too many requests, 409 an id that was sent with another text.
const refused = (status = null) => Object.assign(new Error(`The alert was not accepted for delivery (${status ?? 'no answer'}).`), { code: 'alert_refused', status });

// Whether a mail can go out with this key to this address, as far as their form tells.
export const validAccount = ({ apiKey, email }) => /^[^\s@]{1,64}@[^\s@]+\.[^\s@]+$/u.test(email ?? '') && /^[\x21-\x7e]{8,512}$/u.test(apiKey ?? '');

// `id` names the mail: Resend delivers the same id with the same text only once within 24 hours.
export async function sendAlert({ apiKey, email, subject, text, id, request = fetch }) {
  if (!validAccount({ apiKey, email }) || !/^[\x20-\x7e]{1,100}$/u.test(subject ?? '')
      || typeof text !== 'string' || !text || text.length > 8192 || !/^[a-f0-9]{64}$/u.test(id ?? '')) throw Object.assign(new Error('Not a valid alert.'), { code: 'invalid_alert' });
  let status, accepted;
  try {
    const response = await request('https://api.resend.com/emails', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5_000),
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', 'Idempotency-Key': `justup-alert/${id}` },
      body: JSON.stringify({ from: `Justup <${site.mailSender}>`, to: [email], subject, text }),
    });
    status = response.status;
    accepted = response.ok && typeof (await response.json()).id === 'string';
  } catch { throw refused(status); }
  if (!accepted) throw refused(status);
}
