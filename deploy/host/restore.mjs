// Prepares a backup to take the place of the live database. Read with "Restore" in deploy/host/README.md. justup-deploy starts
// it as the API's user while everything that writes is stopped, gives it copies nobody else can change, and puts what it
// leaves in `ready/` in place.
import { chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { deletionsToReplay, lacksNotedDeletion } from '../../server/deletion-journal.mjs';
import { prepareRestoredDatabase } from '../../server/main.mjs';
import { DATABASE, JOURNAL, PACKED, journalIdentity, readManifest, reading, unpackDatabase } from './backup-set.mjs';

const refuse = code => { throw Object.assign(new Error('The backup cannot be restored.'), { code }); };
// A set of another release is not damaged.
const unpack = set => unpackDatabase(set).catch(({ code }) => refuse(code === 'database_other_release' ? code : 'set_damaged'));
// Why the journal does not cover the database, or null when it does.
function gap(path, journal) { try { reading(path, db => deletionsToReplay({ db, path: journal })); return null; } catch (error) { return error; } }
const covers = (path, journal) => gap(path, journal) === null;

// The identity of the present database's journal, or null when that cannot be read. A file that lies beside the log of another
// database is not opened, because SQLite would write that log into it.
function presentIdentity(path) { try { return journalIdentity(path); } catch { return null; } }

// The identity in the first line of a journal, or null when that line cannot be read.
function identityOf(journal) {
  try {
    const id = JSON.parse(readFileSync(journal, { encoding: 'utf8', flag: constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK }).split('\n', 1)[0]).journal;
    return typeof id === 'string' ? id : null;
  } catch { return null; }
}

// Whether the database knows a customer, a subscription or a checkout of Stripe.
export const soldIn = path => reading(path, db => ['justup_billing_accounts WHERE customer_id IS NOT NULL OR subscription_id IS NOT NULL', 'justup_billing_operations', 'justup_billing_unknown_customers']
  .some(rows => db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(rows.split(' ')[0]) && db.prepare(`SELECT 1 FROM ${rows} LIMIT 1`).get()));

// Somebody has begun to buy, so Plus has opened.
const openedIn = path => reading(path, db => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='justup_billing_accounts'").get()
  && db.prepare('SELECT 1 FROM justup_billing_accounts LIMIT 1').get()));
const openedNow = path => { try { return openedIn(path); } catch { return false; } };

// Asked before anything stops, on a host without a Stripe key: 'found', 'none', or 'unknown' when the present database is
// not the later state of the backup or cannot be read, so that nothing shows who paid after the backup.
export async function findStripe({ state, work, name, publicKey, now = Date.now() }) {
  const set = join(work, 'set'), database = join(set, DATABASE), present = join(state, DATABASE), manifest = readManifest(set, { publicKey, now });
  if (name !== 'opened' && manifest.set !== name) refuse('another_set');
  if (!manifest.copied[PACKED]) refuse('set_without_database');
  await unpack(set);
  try {
    if (soldIn(database)) return 'found';
    try { return journalIdentity(present) !== journalIdentity(database) ? 'unknown' : soldIn(present) ? 'found' : 'none'; } catch { return 'unknown'; }
  } finally { rmSync(database, { force: true }); }
}

// `live` is the live journal. `name` is the set's name, or 'opened' for one that root brought from another host. `publicKey` is that of the host that
// took it. `work` holds `set/` and, if there is one, the latest signed journal in `journal/`.
// `plusOpenedAt` is when Plus opened, or null for never: the backup can be older than the opening.
export async function restore({ state, live, work, name, publicKey, plusOpenedAt, now = Date.now() }) {
  const set = join(work, 'set'), latest = join(work, 'journal'), ready = join(work, 'ready');
  const manifest = readManifest(set, { publicKey, now });
  if (name !== 'opened' && manifest.set !== name) refuse('another_set');
  if (!manifest.copied[PACKED]) refuse('set_without_database');
  await unpack(set);
  const database = join(set, DATABASE), wanted = journalIdentity(database);
  const present = presentIdentity(join(state, DATABASE));

  // A backup from before the opening does not know it, but the present database may.
  if (plusOpenedAt === null && (openedIn(database) || present !== null && present === wanted && openedNow(join(state, DATABASE)))) refuse('plus_has_opened');

  // The present database may know a deletion that a journal lacks, also the live one when somebody put an older copy there. The
  // restore would bring that record back. A present database that cannot be read says nothing about the journal.
  const lacksKnown = path => {
    if (present !== wanted) return false;
    try { return reading(join(state, DATABASE), db => lacksNotedDeletion({ db, path })); } catch { return false; }
  };

  // The live journal knows every deletion, also when its database is damaged or gone, so nothing replaces it. A copy counts only
  // when there is none.
  let journal = live, copiedAt = null;
  if (lstatSync(live, { throwIfNoEntry: false })) {
    const error = gap(database, live), owner = identityOf(live);
    if (error?.code === 'deletion_journal_damaged' || error && owner === null) refuse('live_journal_damaged');
    if (error) refuse(owner === wanted ? 'live_journal_does_not_cover_set' : 'live_journal_of_another_database');
    if (lacksKnown(live)) refuse('live_journal_lacks_known_deletions');
  } else {
    const copies = [];
    if (existsSync(latest)) copies.push([join(latest, JOURNAL), readManifest(latest, { publicKey, now }).copied[JOURNAL]]);
    if (manifest.copied[JOURNAL]) copies.push([join(set, JOURNAL), manifest.copied[JOURNAL]]);
    // What was deleted while the set's database was copied is missing in an older journal, and the database cannot tell.
    const later = copies.filter(([, at]) => at >= manifest.copied[PACKED]), usable = later.filter(([path]) => covers(database, path)).sort(([, a], [, b]) => b - a)[0];
    if (!usable) refuse(later.length ? 'journal_does_not_cover_set' : copies.length ? 'journal_older_than_database' : 'journal_missing');
    if (lacksKnown(usable[0])) refuse('journal_copy_lacks_known_deletions');
    [journal, copiedAt] = usable;
  }

  const result = await prepareRestoredDatabase({ dbPath: database, journalPath: journal, plusOpenedAt, now: () => now });
  mkdirSync(ready, { mode: 0o700 });
  renameSync(database, join(ready, DATABASE));
  if (journal !== live) { copyFileSync(journal, join(ready, JOURNAL)); chmodSync(join(ready, JOURNAL), 0o640); }
  return { event: 'restore', status: 'succeeded', set: manifest.set, journal: journal === live ? 'live' : 'copy',
    journalCopiedAt: copiedAt === null ? null : new Date(copiedAt).toISOString(), ...result };
}
