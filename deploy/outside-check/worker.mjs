// The scheduled Cloudflare Worker of the outside check, and the object that keeps what it told. The rules are in look.mjs.
import { check } from './look.mjs';

// Cloudflare Email Sending is set up for this subdomain only, beside the one that account mail comes from.
export const SENDER = 'outside-check@alerts.justup.work';

// The site's Worker refuses an API request without a client address. Cloudflare takes the address of a Worker's request from
// this header when both are in one zone. It is one of the addresses kept for documentation, so no reader shares its limits.
const CLIENT = { 'X-Real-IP': '192.0.2.1' };

// One Durable Object holds one JSON value. Only this Worker can reach it.
export class Memory {
  constructor({ storage }) { this.storage = storage; }
  async fetch(request) {
    if (request.method !== 'PUT') return Response.json(await this.storage.get('state') ?? null);
    await this.storage.put('state', await request.json());
    return new Response(null, { status: 204 });
  }
}

// Asked twice, because an object that is being moved or updated drops a request now and then. A write can be repeated.
async function ask(namespace, options) {
  for (let left = 2; ;) {
    try {
      const response = await namespace.get(namespace.idFromName('outside-check')).fetch('https://memory/', { ...options, signal: AbortSignal.timeout(3_000) });
      if (!response.ok) throw new Error('The memory failed');
      return response.status === 204 ? null : await response.json();
    } catch (error) { if (!--left) throw error; }
  }
}

// A mail takes a second or two. The code is one of Cloudflare's, such as E_RECIPIENT_NOT_ALLOWED; its message can name the
// address and stays out of the log. With a code the mail did not go out; without one it may have.
async function sendMail(env, { subject, text }) {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('No answer')), 10_000); });
  try { await Promise.race([env.EMAIL.send({ from: { email: SENDER, name: 'Justup outside check' }, to: env.ALERT_EMAIL, subject, text }), late]); }
  catch (error) { throw Object.assign(new Error('The mail was not accepted'), { code: /^E_[A-Z_]+$/u.test(error?.code) ? error.code : undefined }); }
  finally { clearTimeout(timer); }
}

// The memory does not need the address itself to notice another one.
async function hashOf(address) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(address));
  return [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function run(env, { scheduledAt, request = (...args) => fetch(...args), now = Date.now, wait = ms => new Promise(resolve => { setTimeout(resolve, ms); }) } = {}) {
  const { remembers, refusals } = await check({
    origin: env.PUBLIC_ORIGIN, request: (url, options) => request(url, { ...options, headers: { ...options.headers, ...CLIENT } }), now, scheduledAt, wait,
    store: { read: () => ask(env.MEMORY), write: state => ask(env.MEMORY, { method: 'PUT', body: JSON.stringify(state) }) },
    send: mail => sendMail(env, mail), address: await hashOf(env.ALERT_EMAIL),
  });
  // Cloudflare lists the run as failed and logs this message.
  if (!remembers || refusals.length) throw new Error(`Outside check: ${[!remembers && 'memory failed', refusals.length && `mail not accepted (${refusals.join(', ')})`].filter(Boolean).join(', ')}`);
}

export default { scheduled: ({ scheduledTime }, env) => run(env, { scheduledAt: scheduledTime }) };
