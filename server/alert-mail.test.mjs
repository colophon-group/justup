// The operator's mail against a fake Resend; nothing is sent.
import test from 'node:test';
import assert from 'node:assert/strict';
import site from '../deploy/frontend/site.json' with { type: 'json' };
import { sendAlert } from './alert-mail.mjs';

const mail = { apiKey: 're_synthetic_key', email: 'operator@example.org', subject: 'Justup: a problem started', text: 'Text\n', id: 'a'.repeat(64) };

test('an alert goes to the operator once per id', async () => {
  const calls = [];
  await sendAlert({ ...mail, request: async (url, options) => { calls.push({ url, options }); return Response.json({ id: 'synthetic' }); } });
  const [{ url, options }] = calls;
  assert.equal(calls.length, 1); assert.equal(url, 'https://api.resend.com/emails');
  assert.deepEqual([options.method, options.redirect], ['POST', 'error']);
  assert.deepEqual(options.headers, { Authorization: 'Bearer re_synthetic_key', 'Content-Type': 'application/json', 'Idempotency-Key': `justup-alert/${mail.id}` });
  assert.deepEqual(JSON.parse(options.body), { from: `Justup <${site.mailSender}>`, to: [mail.email], subject: mail.subject, text: mail.text });
});

test('a refusal, a broken answer and a lost request fail without naming the address or the key', async () => {
  const lost = async () => { throw new Error(`${mail.email} ${mail.apiKey}`); };
  for (const [request, status] of [[async () => Response.json({ id: 'x' }, { status: 429 }), 429], [async () => new Response('', { status: 401 }), 401], [async () => Response.json({}), 200], [async () => new Response('no'), 200], [lost, null]]) {
    await assert.rejects(sendAlert({ ...mail, request }), error => error.code === 'alert_refused' && error.status === status && !`${error.stack}${error.cause}`.includes(mail.email) && !`${error.stack}`.includes(mail.apiKey));
  }
});

test('an incomplete alert is not sent', async () => {
  for (const change of [{ email: 'nobody' }, { email: undefined }, { apiKey: 'a\nb-and-more' }, { apiKey: undefined }, { subject: 'a\r\nBcc: b' }, { text: '' }, { id: 'short' }]) {
    await assert.rejects(sendAlert({ ...mail, ...change, request: () => assert.fail('sent') }), { code: 'invalid_alert' });
  }
});
