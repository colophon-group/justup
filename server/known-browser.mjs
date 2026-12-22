// Recognises a browser that has signed in before, by a cookie set at every sign-in. Read when a rule treats such a
// browser differently from an unknown one. The cookie holds its own end and a keyed hash of that end, the address and the
// account's browser secret, so it is good for that one account and does not say which one it is. The account also has the
// time from which its cookies count (auth.mjs).
import { createHmac, timingSafeEqual } from 'node:crypto';
import { normalizedEmail } from './account-provider-clients.mjs';

export const KNOWN_BROWSER_TTL_MS = 180 * 24 * 60 * 60 * 1000;
// Four bytes for the end in seconds and 28 of the hash: 43 characters, like the other cookies.
const END_BYTES = 4, HASH_BYTES = 28;

// `browsersOf(email)` gives the account's `{secret,knownFrom}`, null without an account.
export function createKnownBrowsers({ key, now = Date.now, browsersOf }) {
  const hash = (email, end, secret) => createHmac('sha256', key).update(`known-browser:${end}:${normalizedEmail(email)}:`).update(secret).digest().subarray(0, HASH_BYTES);
  function read(token) {
    if (key === undefined || typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
    const bytes = Buffer.from(token, 'base64url'), end = bytes.readUInt32BE(0);
    return end * 1000 > now() && end * 1000 <= now() + KNOWN_BROWSER_TTL_MS ? { end, hash: bytes.subarray(END_BYTES) } : null;
  }
  return {
    // `at` is the start of the session that the sign-in began. Null without a key or an account: then no browser is known.
    issue(email, at = now()) {
      const account = key === undefined ? null : browsersOf(email);
      if (account === null) return null;
      const end = Math.floor((at + KNOWN_BROWSER_TTL_MS) / 1000), start = Buffer.alloc(END_BYTES); start.writeUInt32BE(end);
      return { token: Buffer.concat([start, hash(email, end, account.secret)]).toString('base64url'), expiresAt: end * 1000 };
    },
    // Whether the browser holds such a cookie at all. Only `recognises` proves it.
    remembered: token => read(token) !== null,
    recognises(token, email) {
      const known = read(token);
      if (known === null) return false;
      try {
        const account = browsersOf(normalizedEmail(email));
        // The same work with and without an account.
        if (!timingSafeEqual(known.hash, hash(email, known.end, account?.secret ?? '')) || account === null) return false;
        // The cookie knows its sign-in in whole seconds, so one from the second of `knownFrom` counts.
        return known.end - KNOWN_BROWSER_TTL_MS / 1000 >= Math.floor(account.knownFrom / 1000);
      } catch (error) { if (error.code === 'invalid_input') return false; throw error; }
    },
  };
}
