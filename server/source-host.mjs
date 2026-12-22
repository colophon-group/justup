// One rate-limited HTTPS source host: bounded time, size and retries, no redirects.
// Read docs/job-data.md before changing the limits.
import { createPacer, retryAfterMs, MAX_PAUSE_MS } from './source-rate.mjs';

const MAX_RETRY_DELAY_MS = 30_000;
// The longest wait a host can impose on later requests.
const MAX_HOLD_MS = 3_600_000;
const USER_AGENT = 'Mozilla/5.0 (compatible; Justup job ingest)';
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A failure with a short class for logs and the run table. It never carries
// request headers, keys, response bodies or source content.
export class SourceFailure extends Error {
  constructor(code) { super(code); this.code = code; }
}

export async function readLimited(response, limit, tooLarge) {
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) { await reader.cancel().catch(() => {}); throw new SourceFailure(tooLarge); }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

export function createSourceHost({ requestsPerMinute, fetch = globalThis.fetch, now = Date.now, sleep = delay, timeoutMs = 20_000,
  attempts = 3, rateLimitAttempts = 6, retryDelayMs = 1000, recoverAfterMs = Infinity }) {
  const pacer = createPacer({ requestsPerMinute, sleep, now, recoverAfterMs });
  // One request through the host's pacer. A 429 slows the host and holds every
  // caller for Retry-After or an exponential delay. It is then retried, unless
  // that wait exceeds MAX_PAUSE_MS; 5xx and network errors are retried too. `until` is the caller's
  // cutoff: a request that cannot start before it fails with `timeout`.
  async function request(url, { method = 'GET', headers = {}, body, until = Infinity, signal } = {}) {
    for (let attempt = 1; ; attempt++) {
      try { await pacer.start(until); } catch (error) { throw new SourceFailure(error.code); }
      if (signal?.aborted) throw new SourceFailure('cancelled');
      let response, failure;
      try {
        const timeout = AbortSignal.timeout(timeoutMs);
        response = await fetch(url, { method, body, redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
          headers: { 'User-Agent': USER_AGENT, ...headers } });
        pacer.observe(response.headers);
        if (response.status === 429) failure = 'source_rate_limited';
        else if (response.status >= 500) failure = 'source_unavailable';
      } catch {
        if (signal?.aborted) throw new SourceFailure('cancelled');
        failure = 'source_unreachable';
      }
      if (!failure) return response;
      await response?.body?.cancel().catch(() => {});
      const limited = failure === 'source_rate_limited', asked = retryAfterMs(response?.headers.get('retry-after') ?? null, now());
      const wait = asked ?? Math.min(retryDelayMs * 2 ** (attempt - 1), MAX_RETRY_DELAY_MS);
      if (limited) pacer.throttled(Math.min(wait, MAX_HOLD_MS));
      if (attempt >= (limited ? rateLimitAttempts : attempts) || wait > MAX_PAUSE_MS) throw new SourceFailure(failure);
      pacer.retried();
      if (!limited) pacer.hold(wait);
    }
  }
  // `readyAt` is when the next request could start; `stats` has request counts and the last advertised limit.
  return { request, readyAt: pacer.readyAt, stats: () => ({ ...pacer.stats }) };
}
