// The record of used free weeks: a keyed hash of an address and the date its week ends, without a link to the
// account. Read when changing who gets a free week, its key or how long a use is remembered.
import { createHash, createHmac } from 'node:crypto';
import { mailboxOf } from './account-provider-clients.mjs';

const DAY_MS = 86_400_000;
// How long a used week counts after its end. The privacy notice states the same number.
export const FREE_WEEK_RECORD_DAYS = 365;
const RECORD_MS = FREE_WEEK_RECORD_DAYS * DAY_MS;

const validKey = value => typeof value === 'string' && /^[\x21-\x7e]{32,512}$/.test(value);
const keyId = key => createHash('sha256').update(`free-week-key:${key}`).digest('hex').slice(0, 16);

// Returns the configuration unchanged. Without a key no account can be created; reading and deleting need none.
export function validateFreeWeekConfig(config) {
  const { freeWeekKey, freeWeekPreviousKey, signInCodeKey } = config;
  const given = [freeWeekKey, freeWeekPreviousKey].filter(key => key !== undefined);
  if (!given.every(validKey)) throw new TypeError('Invalid free-week key.');
  if (freeWeekPreviousKey !== undefined && freeWeekKey === undefined) throw new TypeError('A previous free-week key needs a current one.');
  if (new Set([...given, signInCodeKey]).size !== given.length + 1) throw new TypeError('The free-week keys and the sign-in code key must differ.');
  return config;
}

export function createFreeWeekRecords({ db, config = {}, now = Date.now, report } = {}) {
  validateFreeWeekConfig(config);
  // The current key first. Only it writes.
  const keys = [config.freeWeekKey, config.freeWeekPreviousKey].filter(key => key !== undefined).map(key => ({ key, id: keyId(key) }));
  const use = db.prepare('SELECT ends_at FROM access_free_week_uses WHERE address_hash=? AND ends_at>?');
  const record = db.prepare('INSERT INTO access_free_week_uses VALUES(?,?,?) ON CONFLICT(address_hash) DO UPDATE SET key_id=excluded.key_id,ends_at=excluded.ends_at');
  const remove = db.prepare('DELETE FROM access_free_week_uses WHERE ends_at<=?');
  const hashes = email => keys.map(({ key }) => createHmac('sha256', key).update(`free-week:${mailboxOf(email)}`).digest());

  if (report) {
    // Rows of a lost key cost some free weeks. They never stop the server.
    const records = db.prepare(`SELECT count(*) n FROM access_free_week_uses WHERE ends_at>? AND key_id NOT IN (${keys.map(() => '?').join(',')})`)
      .get(now() - RECORD_MS, ...keys.map(({ id }) => id)).n;
    if (records) report({ event: 'free_week_key_unknown', records });
  }
  return { name: 'free_week_records', available: keys.length > 0,
    // The recorded end of the week this address has already used, or null. An outdated row does not count, removed or not.
    usedUntil(email, at) {
      const ends = hashes(email).map(hash => use.get(hash, at - RECORD_MS)?.ends_at).filter(end => end !== undefined);
      return ends.length ? Math.max(...ends) : null;
    },
    // Kept to the next midnight: the exact end would give the minute of the sign-up, and with a mail log the address.
    recordUse(email, endsAt) { record.run(hashes(email)[0], keys[0].id, Math.ceil(endsAt / DAY_MS) * DAY_MS); },
    // Copies the later date of the old and new addresses' marks to the new address, leaving the old mark intact.
    // Writes nothing when the old address has no current mark.
    copyUse(fromEmail, toEmail, at = now()) {
      if (!keys.length) return;
      const fromEnd = this.usedUntil(fromEmail, at);
      if (fromEnd === null) return;
      const toEnd = this.usedUntil(toEmail, at);
      const later = toEnd === null ? fromEnd : Math.max(fromEnd, toEnd);
      this.recordUse(toEmail, later);
    },
    cleanup() { remove.run(now() - RECORD_MS); } };
}
