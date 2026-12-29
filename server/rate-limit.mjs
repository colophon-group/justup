// In-memory request limits per reader, network and site. Read when adding a limited
// request category or changing a ceiling. Counts belong to one API process and reset with it.
import { integerEnv } from './config.mjs';
import { problem } from './store.mjs';

const MINUTE = 60_000;
const CATEGORIES = Object.freeze({
  // One account or visitor.
  read: { ceiling: 120, windowMs: MINUTE },
  mutation: { ceiling: 30, windowMs: MINUTE },
  // Pages of search results and openings of a live stream, which computes one. They cost far more than other reads.
  results: { ceiling: 30, windowMs: MINUTE },
  // All accounts of one site together, and as much again for all its visitors.
  readSite: { ceiling: 6000, windowMs: MINUTE },
  mutationSite: { ceiling: 600, windowMs: MINUTE },
  resultsSite: { ceiling: 120, windowMs: MINUTE },
  // Requests that name no reader: one network, and all networks of one site.
  readGuest: { ceiling: 3000, windowMs: MINUTE },
  readGuestSite: { ceiling: 6000, windowMs: MINUTE },
  mutationGuest: { ceiling: 300, windowMs: MINUTE },
  mutationGuestSite: { ceiling: 600, windowMs: MINUTE },
  // Requests to the Stripe webhook without a well-formed signature header, per site.
  webhook: { ceiling: 30, windowMs: MINUTE },
  // Requests for a code that only lacked the person check. They do not count as mutations: the page repeats them with it.
  unchecked: { ceiling: 12, windowMs: MINUTE },
  // Sign-in codes: requests per network, per address and network, networks with
  // the full allowance per address, and codes entered per address and network.
  // The daily limit per network is durable (sign-in-codes.mjs).
  code: { ceiling: 30, windowMs: 60 * MINUTE },
  codeAddress: { ceiling: 5, windowMs: 60 * MINUTE },
  codeAddressNetworks: { ceiling: 20, windowMs: 60 * MINUTE },
  codeAttempt: { ceiling: 15, windowMs: 60 * MINUTE },
  // New visitors of one IPv6 /64, and of one site. The site's stays below 5,000 in the
  // visitor lifetime of 24 hours, so one site alone cannot fill the table. A full one keeps visitors with a search
  // longest (visitor.mjs).
  visitor: { ceiling: 20, windowMs: 60 * MINUTE },
  visitorSite: { ceiling: 200, windowMs: 60 * MINUTE },
  signup: { ceiling: 10, windowMs: 60 * MINUTE },
});

// The ceilings an operator can change.
export const readRateLimits = env => ({
  results: integerEnv(env, 'RESULTS_PER_MINUTE') ?? CATEGORIES.results.ceiling,
  resultsSite: integerEnv(env, 'RESULTS_SITE_PER_MINUTE') ?? CATEGORIES.resultsSite.ceiling,
});

export function createRateLimiter({ ceilings = {}, maxEntries = 10_000, keyOf = String, now = Date.now } = {}) {
  // Each category has its own table, so cheap reads cannot push out sign-up counts.
  // Renewed windows move to the end: the first entry is always the next to expire.
  const tables = new Map(Object.keys(CATEGORIES).map(category => [category, new Map()]));

  // The key is a reader, a network or a site, or for code limits an address with or without a network.
  function bucketFor(subject, category) {
    const table = tables.get(category), key = keyOf(`${category}:${subject}`), at = now();
    let bucket = table.get(key);
    if (!bucket || bucket.until <= at) {
      table.delete(key);
      // A full table forgets its oldest entry. It never refuses a new one.
      if (table.size >= maxEntries) table.delete(table.keys().next().value);
      bucket = { count: 0, until: at + CATEGORIES[category].windowMs };
      table.set(key, bucket);
    }
    return bucket;
  }
  // Throws 429 when nothing is left, without counting a use.
  function check(subject, category) {
    const bucket = bucketFor(subject, category);
    if (bucket.count >= (ceilings[category] ?? CATEGORIES[category].ceiling)) {
      throw Object.assign(problem('rate_limit', 429), { retryAfter: Math.max(1, Math.ceil((bucket.until - now()) / 1000)) });
    }
    return bucket;
  }
  // Counts one use, or all that are left, and returns the count so far. Throws 429 above the ceiling.
  function limit(subject, category, { all = false } = {}) {
    const bucket = check(subject, category);
    return bucket.count += all ? Infinity : 1;
  }
  // Counts one request: against its account or visitor, who share an address with others, or against the
  // network when it names neither. Then against the site, where accounts, visitors and requests without a reader
  // are counted apart, so that none of the three can use up another's part. A refused request does not use up
  // the site's allowance.
  function limitRequest(category, { network, site, accountId = null, visitorId = null }) {
    const reader = accountId ?? visitorId, guest = reader === null ? 'Guest' : '';
    const siteKey = `${accountId !== null ? 'account' : visitorId !== null ? 'visitor' : 'guest'}:${site}`, siteCategory = `${category}${guest}Site`;
    check(siteKey, siteCategory);
    limit(reader ?? network, `${category}${guest}`);
    limit(siteKey, siteCategory);
  }
  // Takes back one use of a request that turned out to belong to another category.
  function release(subject, category) {
    const bucket = bucketFor(subject, category);
    if (bucket.count > 0) bucket.count--;
  }
  function releaseRequest(category, { network, site, accountId = null, visitorId = null }) {
    const reader = accountId ?? visitorId, guest = reader === null ? 'Guest' : '';
    const siteKey = `${accountId !== null ? 'account' : visitorId !== null ? 'visitor' : 'guest'}:${site}`, siteCategory = `${category}${guest}Site`;
    release(reader ?? network, `${category}${guest}`);
    release(siteKey, siteCategory);
  }
  return Object.assign(limit, { check, request: limitRequest, release, releaseRequest });
}
