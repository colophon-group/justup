// In-memory request limits per client network. Read when adding a limited request
// category or changing a ceiling. Counts belong to one API process and reset with it.
import { problem } from './store.mjs';

const MINUTE = 60_000;
const CATEGORIES = Object.freeze({
  read: { ceiling: 120, windowMs: MINUTE },
  mutation: { ceiling: 30, windowMs: MINUTE },
  auth: { ceiling: 6, windowMs: MINUTE },
  visitor: { ceiling: 20, windowMs: 60 * MINUTE },
  // Below 5,000 in the visitor lifetime of 24 hours, so one site cannot replace the table.
  visitorSite: { ceiling: 200, windowMs: 60 * MINUTE },
  signup: { ceiling: 10, windowMs: 60 * MINUTE },
});

export function createRateLimiter({ ceilings = {}, maxNetworks = 10_000, keyOf = String, now = Date.now } = {}) {
  // Each category has its own table, so cheap reads cannot push out sign-up counts.
  // Renewed windows move to the end: the first entry is always the next to expire.
  const tables = new Map(Object.keys(CATEGORIES).map(category => [category, new Map()]));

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
  };
}
