// Request pacing for one source host: a fixed request rate, slowed by advertised
// limits and by 429 responses. Read docs/job-data.md before changing the limits.

export const MAX_PAUSE_MS = 60_000;
const MAX_SLOWDOWN = 8;

const integer = (value) => {
  const match = /^\s*(\d{1,12})/u.exec(value ?? '');
  return match ? Number(match[1]) : null;
};
const parameter = (value, name) => {
  const match = new RegExp(`(?:^|[;,\\s])${name}=(\\d{1,12})`, 'u').exec(value ?? '');
  return match ? Number(match[1]) : null;
};
// Reset values are delta seconds; a value that looks like a Unix time is converted.
const resetSeconds = (value, nowMs) => value == null ? null : value > 1e9 ? Math.max(0, Math.ceil(value - nowMs / 1000)) : value;

// The rate-limit state a response advertises, from the IETF `RateLimit` and
// `RateLimit-Policy` fields (both drafts), `RateLimit-*` or `X-RateLimit-*`.
// Returns null when the response carries none.
export function advertisedLimit(headers, nowMs) {
  const get = (name) => headers.get(name);
  const combined = get('ratelimit'), policy = get('ratelimit-policy');
  const limit = integer(get('ratelimit-limit')) ?? integer(get('x-ratelimit-limit')) ?? parameter(combined, 'limit')
    ?? parameter(policy, 'q') ?? integer(policy);
  const remaining = integer(get('ratelimit-remaining')) ?? integer(get('x-ratelimit-remaining')) ?? parameter(combined, 'remaining')
    ?? parameter(combined, 'r');
  const reset = resetSeconds(integer(get('ratelimit-reset')) ?? integer(get('x-ratelimit-reset')) ?? parameter(combined, 'reset')
    ?? parameter(combined, 't'), nowMs);
  const windowSeconds = parameter(policy, 'w') ?? parameter(get('ratelimit-limit') ?? get('x-ratelimit-limit'), 'w');
  if (limit == null && remaining == null && reset == null) return null;
  return { limit, remaining, resetSeconds: reset, windowSeconds };
}

// Milliseconds a `Retry-After` value asks for (delta seconds or an HTTP date), or null.
export function retryAfterMs(value, nowMs) {
  if (value == null || value.trim() === '') return null;
  if (/^\s*\d{1,9}\s*$/u.test(value)) return Number(value) * 1000;
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, at - nowMs) : null;
}

// Paces request starts for one host. Each start reserves the next slot, so
// concurrent callers share the rate. `requestsPerMinute` is the ceiling; an
// advertised limit can only lower it. A start that would have to wait longer
// than MAX_PAUSE_MS fails with `source_rate_limited` instead of sending a
// request the source has said it will refuse. A slowed host returns to the
// ceiling after `recoverAfterMs` without a 429.
export function createPacer({ requestsPerMinute, sleep, now, recoverAfterMs = Infinity }) {
  if (!Number.isFinite(requestsPerMinute) || requestsPerMinute <= 0) throw new TypeError('requestsPerMinute must be positive.');
  const base = 60_000 / requestsPerMinute;
  let interval = base, next = 0, last = 0, limitedAt = null;
  const stats = { requests: 0, rateLimited: 0, retries: 0, pausedMs: 0, advertised: null };
  return {
    stats,
    // When the next request could start.
    readyAt: () => Math.max(now(), next),
    // Fails with `timeout` when the start would fall at or after `until`.
    async start(until = Infinity) {
      const at = now();
      if (limitedAt != null && at - limitedAt >= recoverAfterMs) { interval = base; limitedAt = null; }
      const slot = Math.max(at, next);
      if (slot >= until) throw Object.assign(new Error('The run cutoff came before this request.'), { code: 'timeout' });
      if (slot - at > MAX_PAUSE_MS) throw Object.assign(new Error('Source rate limit wait exceeds the pause bound.'), { code: 'source_rate_limited' });
      last = slot; next = slot + interval;
      stats.requests++;
      if (slot > at) { stats.pausedMs += slot - at; await sleep(slot - at); }
    },
    // Apply what a response advertised: never exceed limit/window, and wait for
    // the reset once the remaining allowance is spent.
    observe(headers) {
      const at = now(), advertised = advertisedLimit(headers, at);
      if (!advertised) return;
      stats.advertised = advertised;
      if (advertised.limit > 0 && advertised.windowSeconds > 0) {
        interval = Math.max(interval, advertised.windowSeconds * 1000 / advertised.limit);
        next = Math.max(next, last + interval);
      }
      if (advertised.remaining === 0 && advertised.resetSeconds != null) {
        next = Math.max(next, at + advertised.resetSeconds * 1000);
      }
    },
    // Hold every caller until `waitMs` has passed.
    hold(waitMs) { next = Math.max(next, now() + waitMs); },
    // A 429: halve the rate, then hold.
    throttled(waitMs) {
      stats.rateLimited++; limitedAt = now();
      interval = Math.max(interval, Math.min(interval * 2, base * MAX_SLOWDOWN));
      next = Math.max(next, last + interval);
      this.hold(waitMs);
    },
    retried() { stats.retries++; },
  };
}
