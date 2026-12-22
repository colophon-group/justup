// Sends one mail to the operator through Resend. Uses only web APIs, so that a Cloudflare Worker can use it too.
// The caller keeps personal data out of the text. Errors name neither the address nor the key.
const refused = () => Object.assign(new Error('The alert was not accepted for delivery.'), { code: 'alert_refused' });

// `id` names the mail: Resend delivers the same id with the same text only once within 24 hours.
export async function sendAlert({ apiKey, email, subject, text, id, request = fetch }) {
  if (!/^[^\s@]{1,64}@[^\s@]+\.[^\s@]+$/u.test(email ?? '') || !/^[\x21-\x7e]{8,512}$/u.test(apiKey ?? '') || !/^[\x20-\x7e]{1,100}$/u.test(subject ?? '')
      || typeof text !== 'string' || !text || text.length > 8192 || !/^[a-f0-9]{64}$/u.test(id ?? '')) throw Object.assign(new Error('Not a valid alert.'), { code: 'invalid_alert' });
  let accepted;
  try {
    const response = await request('https://api.resend.com/emails', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5_000),
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', 'Idempotency-Key': `justup-alert/${id}` },
      body: JSON.stringify({ from: 'Justup <accounts@notify.justup.work>', to: [email], subject, text }),
    });
    accepted = response.ok && typeof (await response.json()).id === 'string';
  } catch { throw refused(); }
  if (!accepted) throw refused();
}
