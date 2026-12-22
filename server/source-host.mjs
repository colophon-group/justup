// One rate-limited HTTPS source host: bounded time, size and retries, no redirects.
// Read docs/job-data.md before changing the limits.
import { createPacer, retryAfterMs, MAX_PAUSE_MS } from './source-rate.mjs';

const MAX_RETRY_DELAY_MS = 30_000;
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
  // One request through the host's pacer. A 429 is retried after Retry-After
  // (failing if that exceeds MAX_PAUSE_MS) or an exponential delay, and slows
  // the host; 5xx and network errors are retried too. `until` is the caller's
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
      } catch { failure = 'source_unreachable'; }
      if (!failure) return response;
      await response?.body?.cancel().catch(() => {});
      if (attempt >= (failure === 'source_rate_limited' ? rateLimitAttempts : attempts)) throw new SourceFailure(failure);
      const asked = retryAfterMs(response?.headers.get('retry-after') ?? null, now());
      if (asked != null && asked > MAX_PAUSE_MS) throw new SourceFailure(failure);
      const wait = asked ?? Math.min(retryDelayMs * 2 ** (attempt - 1), MAX_RETRY_DELAY_MS);
      pacer.retried();
      if (failure === 'source_rate_limited') pacer.throttled(wait); else pacer.hold(wait);
    }
  }
  // Request counts and the last advertised limit.
  return { request, stats: () => ({ ...pacer.stats }) };
}
