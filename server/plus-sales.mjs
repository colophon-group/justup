// Whether Plus can be bought, and since when free access ends. Read when changing the sale of Plus, its two settings or
// what a restore does with them.
import { problem, transaction } from './store.mjs';

const DAY_MS = 86_400_000;
// Free access lasts at least this long from the opening on, and the mail about it goes out only within this time.
export const OPENING_WEEK_MS = 7 * DAY_MS;
const iso = at => at === null ? null : new Date(at).toISOString().replace('.000Z', 'Z');

// An opening date as a time, or null for none.
function openingTime(value) {
  if (value === undefined || value === null) return null;
  const at = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value) ? Date.parse(value) : NaN;
  if (!Number.isSafeInteger(at) || at <= 0 || iso(at) !== value) throw Object.assign(new TypeError('Invalid opening date of Plus.'), { code: 'opening_date_invalid' });
  return at;
}
export function validatePlusConfig({ plusOpenedAt } = {}) { openingTime(plusOpenedAt); }

// When Plus opened or is about to, as the database holds it, for the API and the runner. A date that was only planned
// counts for nobody. It is read whenever it is needed, because the API can store it after the runner has started.
export function createOpeningReader(db) {
  let read;
  return () => {
    if (!read && !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='justup_plus_opening'").get()) return null;
    read ??= db.prepare('SELECT opens_at FROM justup_plus_opening WHERE on_sale=1');
    return read.get()?.opens_at ?? null;
  };
}

// When the free access of an account ends: with its own free week, but not before a week after the opening. Null is never.
export function freeAccessEnd(ownWeekEndsAt, openedAt) {
  return openedAt === null ? null : Math.max(ownWeekEndsAt ?? 0, openedAt + OPENING_WEEK_MS);
}

// `on_sale` says whether Plus was put on sale for this date, or is only planned to be. `selling` is the switch as the API
// last started with it. `mail_held` stops the mail about the opening, because a restored database may not know who has it.
const createTable = db => db.exec(`CREATE TABLE IF NOT EXISTS justup_plus_opening (id INTEGER PRIMARY KEY CHECK(id=1),
  opens_at INTEGER NOT NULL, on_sale INTEGER NOT NULL CHECK(on_sale IN (0,1)),
  selling INTEGER NOT NULL DEFAULT 0 CHECK(selling IN (0,1)), mail_held INTEGER NOT NULL DEFAULT 0 CHECK(mail_held IN (0,1))) STRICT;`);
const storedOpening = db => db.prepare('SELECT opens_at,on_sale FROM justup_plus_opening').get();
function store(db, opensAt, onSale, selling) {
  if (opensAt === null) db.exec('DELETE FROM justup_plus_opening');
  else db.prepare(`INSERT INTO justup_plus_opening(id,opens_at,on_sale,selling) VALUES(1,?,?,?)
    ON CONFLICT(id) DO UPDATE SET opens_at=excluded.opens_at,on_sale=excluded.on_sale,selling=excluded.selling`).run(opensAt, Number(onSale), Number(selling));
}
// A billing account exists only after a purchase was started.
const sold = db => db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='justup_billing_accounts'").get() !== undefined
  && db.prepare('SELECT 1 FROM justup_billing_accounts LIMIT 1').get() !== undefined;
const unterminated = db => db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='justup_billing_accounts'").get() !== undefined
  && db.prepare('SELECT 1 FROM justup_billing_accounts WHERE closing_revision<=0 OR termination_revision IS NOT closing_revision OR termination_verified_at IS NULL LIMIT 1').get() !== undefined;

// Runs when the API starts, before it serves. The configured opening date can change until Plus has opened, which takes a
// passed date and Plus on sale; from then on the stored one stays. Reports a setting that the stored date overrides and a
// planned date that passed without a sale. Refuses settings that would sell what nobody can buy, sell while access has no
// end, or drop subscribers. Two processes that start at once do this one after the other. `acceptPastOpening` states that
// a past date is when Plus opened; no setting carries it.
export function settlePlusSale({ db, config, now, report = () => {} }) {
  const configured = openingTime(config.plusOpenedAt), connected = ['test', 'live'].includes(config.stripeBilling?.mode), onSale = config.plusOnSale === true;
  if (onSale && !connected) throw new Error('Plus is on sale, but billing is off.');
  createTable(db);
  const { opening, missed } = transaction(db, () => {
    const at = now(), stored = storedOpening(db), bought = sold(db), past = time => time !== null && time <= at;
    if (unterminated(db) && !connected) throw new Error('Billing accounts are stored, but billing is off. To stop selling, keep billing on and set JUSTUP_PLUS_ON_SALE=false.');
    const opened = stored !== undefined && (bought || stored.on_sale === 1 && past(stored.opens_at)), stated = config.acceptPastOpening === true;
    if (!opened && !stored && past(configured) && !stated) {
      throw new Error('The opening date of Plus is past, but the database does not know it. Set a later one; for a restored database, state it with --plus-opened-at.');
    }
    // A past date never replaces a stored one: a rollback brings back the settings from before the date was moved.
    const opening = opened || stored && past(configured) ? stored.opens_at : configured;
    if (bought && opening === null) throw new Error('Billing accounts are stored, but the opening date of Plus is missing. Set a coming one in JUSTUP_PLUS_OPENED_AT; for a restored database, state it with --plus-opened-at.');
    if (onSale && (opening === null || opening > at + DAY_MS)) throw new Error('Plus is on sale, but its opening date is missing or more than a day ahead.');
    // Everybody has a week from the opening on, so the sale cannot begin with a date that passed without it.
    if (onSale && !opened && past(opening) && !stated) throw new Error('Plus is put on sale, but its opening date passed without a sale. Set a later one.');
    const ends = opened || onSale || stated && past(opening);
    store(db, opening, ends, onSale);
    return { opening, missed: !ends && past(opening) };
  });
  if (configured !== null && configured !== opening) report({ event: 'plus_opening_differs', configured: iso(configured), stored: iso(opening) });
  if (missed) report({ event: 'plus_opening_missed', stored: iso(opening) });
}

// Checks what an operator states about a restored database before any write touches the copy: when Plus opened, or null for never.
// A planned (future) opening is refused, and never is refused when the backup holds billing accounts.
export function checkPlusOpening({ db, plusOpenedAt, now = Date.now }) {
  if (plusOpenedAt === undefined) throw Object.assign(new Error('State when Plus opened.'), { code: 'opening_date_invalid' });
  const stated = openingTime(plusOpenedAt);
  if (stated !== null && stated > now()) throw Object.assign(new Error('The opening date of Plus cannot be in the future.'), { code: 'opening_date_invalid' });
  if (stated === null && sold(db)) throw Object.assign(new Error('The backup holds billing accounts, so Plus has opened. State when.'), { code: 'plus_has_opened' });
  return stated;
}

// What an operator states about a restored database: when Plus opened, or null for never. The backup can be older than the
// opening or than its last change, so this decides and the difference is returned.
export function statePlusOpening({ db, plusOpenedAt, now = Date.now }) {
  const stated = checkPlusOpening({ db, plusOpenedAt, now });
  createTable(db);
  return transaction(db, () => {
    const backup = storedOpening(db)?.opens_at ?? null;
    if (stated === null && sold(db)) throw Object.assign(new Error('The backup holds billing accounts, so Plus has opened. State when.'), { code: 'plus_has_opened' });
    store(db, stated, true, false);
    // Mails sent since the backup are not in it, so somebody could get the mail twice.
    if (stated !== null && now() >= stated && now() < stated + OPENING_WEEK_MS) db.exec('UPDATE justup_plus_opening SET mail_held=1');
    return { backup: iso(backup), stated: iso(stated) };
  });
}

// For the runner's mail about the opening: since when free access ends, whether Plus can be bought now, and whether the mail
// waits for the operator. Null while Plus was never put on sale.
export function readPlusSale(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='justup_plus_opening'").get()) return null;
  const row = db.prepare('SELECT * FROM justup_plus_opening WHERE on_sale=1').get();
  return row ? { opensAt: row.opens_at, onSale: row.selling === 1, held: row.mail_held === 1 } : null;
}
export const releaseOpeningMail = db => db.exec('UPDATE justup_plus_opening SET mail_held=0');

export function refuseUnlessOnSale(config) {
  if (config.plusOnSale !== true) throw problem('plus_not_on_sale', 409);
}
