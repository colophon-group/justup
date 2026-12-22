// The scheduled Cloudflare Worker of the outside check, and the object that keeps what it told. The rules are in look.mjs.
import { sendAlert } from '../../server/alert-mail.mjs';
import { check } from './look.mjs';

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

export async function run(env, { request = (...args) => fetch(...args), now = Date.now, wait = ms => new Promise(resolve => { setTimeout(resolve, ms); }) } = {}) {
  const { remembers, refusals } = await check({
    origin: env.PUBLIC_ORIGIN, request: (url, options) => request(url, { ...options, headers: CLIENT }), now, wait,
    store: { read: () => ask(env.MEMORY), write: state => ask(env.MEMORY, { method: 'PUT', body: JSON.stringify(state) }) },
    send: mail => sendAlert({ apiKey: env.RESEND_API_KEY, email: env.ALERT_EMAIL, ...mail, request }),
  });
  // Cloudflare lists the run as failed and logs this message.
  if (!remembers || refusals.length) throw new Error(`Outside check: ${[!remembers && 'memory failed', refusals.length && `mail not accepted (${refusals.join(', ')})`].filter(Boolean).join(', ')}`);
}

export default { scheduled: (_event, env) => run(env) };
