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

async function readLimited(response, limit, tooLarge) {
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

// Failures another attempt can cure. Every other one ends the request.
const RETRIED = new Set(['source_unavailable', 'source_unreachable', 'source_invalid_json']);

// An attempt that takes longer than `slowMs`, answered or failed, is followed by a pause of at least the same length.
export function createSourceHost({ requestsPerMinute, fetch = globalThis.fetch, now = Date.now, sleep = delay, timeoutMs = 20_000,
  attempts = 3, rateLimitAttempts = 1, retryDelayMs = 1000, recoverAfterMs = Infinity, slowMs = Infinity }) {
  const pacer = createPacer({ requestsPerMinute, sleep, now, recoverAfterMs });
  // One request through the host's pacer: `{status, value, ms}`, where `value` is what `decode`
  // makes of a successful body of at most `maxBytes`, and null for any other status, and `ms` is
  // the time from sending the request to the end of the body. An attempt
  // includes the body, so a connection that breaks halfway is a failed attempt. A 429 slows the
  // host and holds every caller for Retry-After or an exponential delay. It is retried up to
  // `rateLimitAttempts`, unless that wait exceeds MAX_PAUSE_MS; 5xx, network errors and broken bodies are retried too. `until`
  // is the caller's cutoff: a request that cannot start before it fails with `timeout`.
  async function request(url, { method = 'GET', headers = {}, body, until = Infinity, signal, maxBytes, tooLarge = 'source_response_too_large', decode }) {
    for (let attempt = 1; ; attempt++) {
      try { await pacer.start(until); } catch (error) { throw new SourceFailure(error.code); }
      if (signal?.aborted) throw new SourceFailure('cancelled');
      const timeout = AbortSignal.timeout(timeoutMs), sentAt = now();
      let response, failure;
      try {
        response = await fetch(url, { method, body, redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
          headers: { 'User-Agent': USER_AGENT, ...headers } });
        pacer.observe(response.headers);
        if (response.ok) {
          const value = decode(await readLimited(response, maxBytes, tooLarge)), ms = now() - sentAt;
          if (ms > slowMs) pacer.hold(ms);
          return { status: response.status, value, ms };
        }
        await response.body?.cancel().catch(() => {});
        if (response.status !== 429 && response.status < 500) return { status: response.status, value: null, ms: now() - sentAt };
        failure = new SourceFailure(response.status === 429 ? 'source_rate_limited' : 'source_unavailable');
      } catch (error) {
        if (signal?.aborted) throw new SourceFailure('cancelled');
        failure = error instanceof SourceFailure ? error : new SourceFailure('source_unreachable');
        if (!RETRIED.has(failure.code)) throw failure;
      }
      const limited = failure.code === 'source_rate_limited', ms = now() - sentAt;
      const wait = retryAfterMs(response?.headers.get('retry-after') ?? null, now()) ?? Math.min(retryDelayMs * 2 ** (attempt - 1), MAX_RETRY_DELAY_MS);
      if (limited) pacer.throttled(Math.min(wait, MAX_HOLD_MS));
      if (attempt >= (limited ? rateLimitAttempts : attempts) || wait > MAX_PAUSE_MS) throw failure;
      pacer.retried();
      if (!limited) pacer.hold(ms > slowMs ? Math.max(wait, ms) : wait);
    }
  }
  // `readyAt` is when the next request could start; `stats` has request counts and the last advertised limit.
  return { request, readyAt: pacer.readyAt, stats: () => ({ ...pacer.stats }) };
}
