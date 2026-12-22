// In-memory request limits per client network. Read when adding a limited request
// category or changing a ceiling. Counts belong to one API process and reset with it.
import { problem } from './store.mjs';

const MINUTE = 60_000;
const CATEGORIES = Object.freeze({
  read: { ceiling: 120, windowMs: MINUTE },
  mutation: { ceiling: 30, windowMs: MINUTE },
  auth: { ceiling: 6, windowMs: MINUTE },
  // Sign-in codes: requests per network, per address and network, per address,
  // and wrong or right codes entered per address and network.
  code: { ceiling: 10, windowMs: 60 * MINUTE },
  codeAddress: { ceiling: 5, windowMs: 60 * MINUTE },
  codeAddressTotal: { ceiling: 20, windowMs: 60 * MINUTE },
  codeAttempt: { ceiling: 15, windowMs: 60 * MINUTE },
  visitor: { ceiling: 20, windowMs: 60 * MINUTE },
  signup: { ceiling: 10, windowMs: 60 * MINUTE },
});

export function createRateLimiter({ ceilings = {}, maxNetworks = 10_000, keyOf = String, now = Date.now } = {}) {
  // Each category has its own table, so cheap reads cannot push out sign-up counts.
  // Renewed windows move to the end: the first entry is always the next to expire.
  const tables = new Map(Object.keys(CATEGORIES).map(category => [category, new Map()]));

  // Counts one use and returns the count so far; throws 429 above the ceiling.
  // The key is a network, or for code limits an address with or without one.
  return function limit(network, category) {
    const table = tables.get(category), { windowMs } = CATEGORIES[category];
    const ceiling = ceilings[category] ?? CATEGORIES[category].ceiling;
    const at = now(), key = keyOf(`${category}:${network}`);
    let bucket = table.get(key);
    if (!bucket || bucket.until <= at) {
      table.delete(key);
      // A full table forgets its oldest network. It never refuses a new one.
      if (table.size >= maxNetworks) table.delete(table.keys().next().value);
      bucket = { count: 0, until: at + windowMs };
      table.set(key, bucket);
    }
    if (++bucket.count > ceiling) {
      throw Object.assign(problem('rate_limit', 429), { retryAfter: Math.max(1, Math.ceil((bucket.until - at) / 1000)) });
    }
    return bucket.count;
  };
}
