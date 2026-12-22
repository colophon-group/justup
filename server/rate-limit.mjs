// In-memory request limits per client network. Read when adding a limited request
// category or changing a ceiling. Counts belong to one API process and reset with it.
import { problem } from './store.mjs';

const MINUTE = 60_000;
const CATEGORIES = Object.freeze({
  read: { ceiling: 120, windowMs: MINUTE },
  mutation: { ceiling: 30, windowMs: MINUTE },
  auth: { ceiling: 6, windowMs: MINUTE },
  // Requests to the Stripe webhook without a well-formed signature header, per site.
  webhook: { ceiling: 30, windowMs: MINUTE },
  // Requests for a code that only lacked the person check. They do not count as `auth`: the page repeats them with it.
  unchecked: { ceiling: 12, windowMs: MINUTE },
  // Code mails. After a person check: for one network, and for signing in from one site to one mailbox and from all to it.
  // To the owner of a mailbox: for known browsers without a check, and for deleting an account. The days are in sign-in-codes.mjs.
  code: { ceiling: 30, windowMs: 60 * MINUTE },
  codeSite: { ceiling: 5, windowMs: 60 * MINUTE },
  codeMailbox: { ceiling: 10, windowMs: 60 * MINUTE },
  codeOwner: { ceiling: 5, windowMs: 60 * MINUTE },
  visitor: { ceiling: 20, windowMs: 60 * MINUTE },
  // Below 5,000 in the visitor lifetime of 24 hours, so one site cannot replace the table.
  visitorSite: { ceiling: 200, windowMs: 60 * MINUTE },
  signup: { ceiling: 10, windowMs: 60 * MINUTE },
});

export function createRateLimiter({ ceilings = {}, maxNetworks = 10_000, keyOf = String, now = Date.now } = {}) {
  // Each category has its own table, so cheap reads cannot push out sign-up counts.
  // Renewed windows move to the end: the first entry is always the next to expire.
  const tables = new Map(Object.keys(CATEGORIES).map(category => [category, new Map()]));

  // The key is a network, or for code limits a mailbox, address or account.
  function bucketFor(network, category) {
    const table = tables.get(category), key = keyOf(`${category}:${network}`), at = now();
    let bucket = table.get(key);
    if (!bucket || bucket.until <= at) {
      table.delete(key);
      // A full table forgets its oldest network. It never refuses a new one.
      if (table.size >= maxNetworks) table.delete(table.keys().next().value);
      bucket = { count: 0, until: at + CATEGORIES[category].windowMs };
      table.set(key, bucket);
    }
    return bucket;
  }
  // Throws 429 when nothing is left, without counting a use.
  function check(network, category) {
    const bucket = bucketFor(network, category);
    if (bucket.count >= (ceilings[category] ?? CATEGORIES[category].ceiling)) {
      throw Object.assign(problem('rate_limit', 429), { retryAfter: Math.max(1, Math.ceil((bucket.until - now()) / 1000)) });
    }
    return bucket;
  }
  // Counts one use. Throws 429 above the ceiling.
  function limit(network, category) { check(network, category).count++; }
  // Takes back one use of a request that turned out to belong to another category.
  function release(network, category) {
    const bucket = bucketFor(network, category);
    if (bucket.count > 0) bucket.count--;
  }
  return Object.assign(limit, { check, release });
}
