// In-memory request limits per reader, network and site. Read when adding a limited
// request category or changing a ceiling. Counts belong to one API process and reset with it.
import { problem } from './store.mjs';

const MINUTE = 60_000;
const CATEGORIES = Object.freeze({
  // One account or visitor; everyone else on one network together; one site.
  read: { ceiling: 120, windowMs: MINUTE },
  readGuest: { ceiling: 600, windowMs: MINUTE },
  readSite: { ceiling: 1200, windowMs: MINUTE },
  mutation: { ceiling: 30, windowMs: MINUTE },
  mutationGuest: { ceiling: 150, windowMs: MINUTE },
  mutationSite: { ceiling: 300, windowMs: MINUTE },
  auth: { ceiling: 6, windowMs: MINUTE },
  authSite: { ceiling: 60, windowMs: MINUTE },
  // Sign-in codes: requests per network, per address and network, networks with
  // the full allowance per address, and codes entered per address and network.
  // The daily limit per network is durable (sign-in-codes.mjs).
  code: { ceiling: 30, windowMs: 60 * MINUTE },
  codeAddress: { ceiling: 5, windowMs: 60 * MINUTE },
  codeAddressNetworks: { ceiling: 20, windowMs: 60 * MINUTE },
  codeAttempt: { ceiling: 15, windowMs: 60 * MINUTE },
  visitor: { ceiling: 20, windowMs: 60 * MINUTE },
  // Below 5,000 in the visitor lifetime of 24 hours, so one site cannot replace the table.
  visitorSite: { ceiling: 200, windowMs: 60 * MINUTE },
  signup: { ceiling: 10, windowMs: 60 * MINUTE },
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
  // network when nobody is known. Then against the site, where accounts are counted apart, so that signed-out
  // traffic cannot lock them out. A refused request does not use up the site's allowance.
  function limitRequest(category, { network, site, accountId = null, visitorId = null }) {
    const siteKey = `${accountId ? 'account' : 'guest'}:${site}`, siteCategory = `${category}Site`;
    check(siteKey, siteCategory);
    if (category === 'auth') limit(network, category);
    else if (accountId ?? visitorId) limit(accountId ?? visitorId, category);
    else limit(network, `${category}Guest`);
    limit(siteKey, siteCategory);
  }
  return Object.assign(limit, { check, request: limitRequest });
}
