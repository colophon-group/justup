// Deletions people asked for, kept in a file outside the database so that a
// restored backup can repeat them. Read when changing deletion, backups or restore.
import { closeSync, constants, fstatSync, fsyncSync, ftruncateSync, linkSync, lstatSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { LIVE_MARK, refusal } from './database.mjs';
import { hasRemoval, REMOVAL_KINDS } from './removals.mjs';
import { databaseBusy, problem, transaction } from './store.mjs';

// Backups expire at this age, and so does an entry: every backup older than it is gone.
export const DELETION_RETENTION_MS = 7 * 86_400_000;
// A journal that was set aside still names deleted records. What can be read of it is in the new one, so it goes after a
// day. With lines that could not be read it waits for the operator, who deletes it, but not longer than three days.
export const SET_ASIDE_MS = 86_400_000, UNREADABLE_ASIDE_MS = 3 * 86_400_000;
// The database notes every minute that it saw the journal, so an entry written much
// later than that note was not made against this copy of the database.
const SEEN_WINDOW_MS = 3 * 60_000;
// What an entry can name. Each table has a random `id` that stands for one record for good.
// `account_closing` is an account whose confirmed deletion still waits for its billing to end;
// `address_change` is an undone address change (id of the auth_address_changes row);
// `address_closing` is an account closed within the 14-day address-change window.
export const JOURNAL_RECORD_TABLES = Object.freeze({
  account: 'auth_accounts',
  search: 'justup_searches',
  company_request: 'justup_company_requests',
  recovered_draft: 'justup_recovered_drafts',
});
const TABLES = {
  ...JOURNAL_RECORD_TABLES,
  account_closing: 'auth_accounts',
  address_change: 'auth_address_changes',
  address_closing: 'auth_accounts',
};
const known = kind => Object.hasOwn(TABLES, kind) || REMOVAL_KINDS.includes(kind);
const ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const RESTORED = 'The database holds records deleted since it was copied. Prepare it with --prepare-restored-db.';
const unavailable = () => problem('deletion_unavailable', 503, 'Deletion is temporarily unavailable.');
const exact = (value, keys) => value !== null && typeof value === 'object' && Object.keys(value).join() === keys;

// A service composed without a journal cannot delete account data.
export const noDeletionJournal = () => { throw unavailable(); };

const closing = (db, id) => Boolean(db.prepare('SELECT 1 FROM justup_billing_accounts WHERE account_id=? AND closing_revision>0').get(id));
const addressClosed = (db, id) => Boolean(db.prepare('SELECT 1 FROM auth_address_changes WHERE account_id=? AND closed_at IS NOT NULL').get(id));
// Whether the deletion is still to be done. A removal is done when the database remembers it, whether or not it ever held the posting, and an account to close is open.
const stored = (db, { kind, id }) => REMOVAL_KINDS.includes(kind)
  ? !hasRemoval(db, { kind, id })
  : Boolean(db.prepare(`SELECT 1 FROM ${TABLES[kind]} WHERE id=?`).get(id))
    && !(kind === 'account_closing' && closing(db, id))
    && !(kind === 'address_closing' && (addressClosed(db, id) || closing(db, id)));

// The first line is {journal,since}: the journal's identity and the time from
// which it is complete. Then {at,kind,id} per deletion, with the IDs of its `postings` for a removed company or address, and {kept} for a
// deletion whose transaction rolled back.
function readBytes(path, { anyLinks = false } = {}) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || !anyLinks && info.nlink !== 1) throw new Error('The deletion journal is not a regular file.');
    return readFileSync(fd);
  } finally { closeSync(fd); }
}
const validPostings = postings => Array.isArray(postings) && postings.every(id => ID.test(id));
const isEntry = line => (exact(line, 'at,kind,id')
  || exact(line, 'at,kind,id,by') && line.by === 'operator'
  || exact(line, 'at,kind,id,postings') && validPostings(line.postings))
  && Number.isSafeInteger(line.at) && known(line.kind) && ID.test(line.id);
const entryLine = ({ at, kind, id, postings, by }) => ({ at, kind, id, ...(postings !== undefined && { postings }), ...(by && { by }) });
// Cancels the open entry of `id` and any earlier copy of the same kind (as when taking over several attempts), without touching an earlier `account_closing` of the same account.
const keep = (entries, id) => { const last = entries.findLast(item => item.id === id && !item.kept); if (last) for (const entry of entries) if (entry.id === id && entry.kind === last.kind) entry.kept = true; };
function read(path, options) {
  const text = readBytes(path, options).toString('utf8');
  // An append cut short has no newline, and its SQL transaction never committed.
  const whole = text.slice(0, text.lastIndexOf('\n') + 1), entries = [];
  try {
    const [head, ...lines] = whole.split('\n').slice(0, -1).map(line => JSON.parse(line));
    if (!exact(head, 'journal,since') || !ID.test(head.journal) || !Number.isSafeInteger(head.since)) throw new Error();
    for (const line of lines) {
      if (exact(line, 'kept')) keep(entries, line.kept);
      else if (isEntry(line)) entries.push({ ...line, kept: false });
      else throw new Error();
    }
    return { journal: head.journal, since: head.since, entries, bytes: Buffer.byteLength(whole), torn: whole !== text };
  } catch { throw Object.assign(new Error('The deletion journal is damaged.'), { code: 'deletion_journal_damaged' }); }
}

function parseLines(bytes, entries) {
  let unreadable = 0;
  for (const part of bytes.toString('utf8').split('\n')) {
    if (!part) continue;
    let line; try { line = JSON.parse(part); } catch { line = null; }
    if (exact(line, 'kept') && typeof line.kept === 'string') keep(entries, line.kept);
    else if (isEntry(line)) entries.push({ ...line, kept: false });
    else if (!(exact(line, 'journal,since') && ID.test(line.journal) && Number.isSafeInteger(line.since))) unreadable++;
  }
  return unreadable;
}

// The deletions in a damaged journal, and how many of its lines cannot be read. A second name of the file, which a restore
// that was cut off leaves, does not matter here. A file that cannot be read at all is an error, not an empty journal.
function salvage(path) {
  const entries = [];
  let bytes;
  try { bytes = readBytes(path, { anyLinks: true }); }
  catch (error) { throw new Error(`The present deletion journal cannot be read (${error.code ?? 'not a regular file'}), so nothing was changed. Repair that first.`, { cause: error }); }
  const unreadable = parseLines(bytes, entries);
  return { bytes, entries: entries.filter(entry => !entry.kept), unreadable };
}

// Copies of damaged journals, with the time and the number of unreadable lines in their name, and what a write that was cut off
// left. Call it while writes are held off.
function asideFiles(path) {
  const name = `${basename(path)}.`;
  return readdirSync(dirname(path)).filter(file => file.startsWith(name) && /\.(?:old|tmp)$/u.test(file)).map(file => {
    const [, at, unreadable] = /\.(\d+)\.(\d+)\.old$/u.exec(file)?.map(Number) ?? [];
    return { path: join(dirname(path), file), at, unreadable, keptMs: unreadable ? UNREADABLE_ASIDE_MS : SET_ASIDE_MS };
  });
}

// Whether this journal was made by a takeover that was cut off before the database noted it: everything in it is also in a damaged
// journal that was set aside, so taking it over again loses nothing.
function begunBefore(path, { entries }) {
  const aside = asideFiles(path).filter(file => file.at !== undefined).map(file => new Set(salvage(file.path).entries.map(({ at, id }) => `${at} ${id}`)));
  return aside.some(known => entries.every(({ at, id }) => known.has(`${at} ${id}`)));
}

const unreadableLines = files => files.reduce((sum, file) => sum + (file.unreadable ?? 0), 0);

export function syncDirectory(path) { const fd = openSync(path, 'r'); try { fsyncSync(fd); } finally { closeSync(fd); } }

// Puts a whole file under `path`, or leaves what is there: a rename replaces that, a link as `put` fails. In shared storage, whose directory hands its group on, the
// group may read: the backup runs as its own user.
function writeWhole(path, content, put = renameSync) {
  const directory = dirname(path), temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const fd = openSync(temporary, 'wx', statSync(directory).mode & 0o2000 ? 0o640 : 0o600);
    try { writeFileSync(fd, content); fsyncSync(fd); } finally { closeSync(fd); }
    put(temporary, path);
  } finally { rmSync(temporary, { force: true }); }
}
const place = (path, { journal, since, entries }, put) =>
  writeWhole(path, [{ journal, since }, ...entries.map(entryLine)].map(line => `${JSON.stringify(line)}\n`).join(''), put);

// The same for the journal in use, and it lasts once this returns.
function write(path, state) { place(path, state, renameSync); syncDirectory(dirname(path)); }

function exists(path) {
  try { lstatSync(path); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

// What the database noted about its journal: the identity, when it last saw it, and
// the newest deletion in it. A backup carries the note as of the time it was taken.
const readNote = db => db.prepare('SELECT * FROM justup_deletion_journal WHERE id=1').get();
const writeNote = (db, { journal, at, last }) => db.prepare('INSERT OR REPLACE INTO justup_deletion_journal VALUES(1,?,?,?,?)').run(journal, at, last?.at ?? null, last?.id ?? null);
const newest = entries => entries.findLast(entry => !entry.kept);
// Why this journal cannot be the noted one, or null. The noted deletion must be in
// it unless it has expired; otherwise the file is an old or shortened copy.
function mismatch(note, { journal, since, entries }) {
  if (note.journal_id !== journal) return 'The deletion journal belongs to another database.';
  if (note.last_id !== null && note.last_at >= since && !entries.some(entry => entry.at === note.last_at && entry.id === note.last_id))
    return 'The deletion journal lacks deletions that the database knows. Put its latest copy back.';
  return null;
}

// Opens the live database's journal. Every write holds the SQLite write
// reservation, so API processes sharing the database never interleave.
// `report` receives {event} objects for the operator.
export function openDeletionJournal({ db, path, now = Date.now, report = () => {} }) {
  if (path === null) return { state: () => ({ ok: true }), record() {}, settle() {}, maintain() {} };
  // The latest recorded deletion, until its transaction is known to have committed.
  let unsettled = null, working = true, clockReported = false, aside = [];
  // The file and its length after the last append, which spare the next one a full read.
  let end = null;
  const tell = event => { try { report(event); } catch { /* Reporting cannot stop a deletion. */ } };
  function setWorking(value, error) {
    if (working !== value) tell(value ? { event: 'deletion_journal_recovered' } : { event: 'deletion_journal_failed', reason: error.message });
    working = value;
  }
  // Times never run backwards. A note from the future means that the clock had
  // jumped forward, which can drop entries too early; their backups are then refused.
  function currentTime() {
    const at = now(), seenAt = readNote(db)?.seen_at ?? at;
    if (seenAt - at > SEEN_WINDOW_MS && !clockReported) { clockReported = true; tell({ event: 'deletion_journal_clock_behind', aheadMs: seenAt - at }); }
    return Math.max(at, seenAt);
  }
  function current() {
    const state = read(path), problem = mismatch(readNote(db), state);
    if (problem) throw new Error(problem);
    return state;
  }
  function appendLines(lines) {
    const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const text = lines.map(line => `${JSON.stringify(line)}\n`).join('');
    try {
      const { ino, size } = fstatSync(fd);
      if (end?.ino !== ino || end.size !== size) {
        const state = current();
        if (state.torn) ftruncateSync(fd, state.bytes);
        end = { ino, size: state.bytes };
      }
      const written = { ino, size: end.size + Buffer.byteLength(text) };
      end = null;
      writeFileSync(fd, text);
      fsyncSync(fd);
      end = written;
    } finally { closeSync(fd); }
  }
  const append = line => appendLines([line]);

  // If an undone address-change entry was for a closed account whose undo rolled back,
  // re-record its address_closing entry so a restore still replays the closing.
  function keepLinesFor(kind, id, entries = null) {
    const lines = [{ kept: id }];
    if (kind === 'address_change') {
      const row = db.prepare('SELECT account_id FROM auth_address_changes WHERE id=? AND closed_at IS NOT NULL').get(id);
      if (row && (!entries || !entries.some(entry => !entry.kept && entry.kind === 'address_closing' && entry.id === row.account_id))) {
        lines.push({ at: currentTime(), kind: 'address_closing', id: row.account_id });
      }
    }
    return lines;
  }

  // A process that dies between its entry and its SQL commit, or whose commit and `kept` line both fail, leaves the last
  // deletion undone. Whoever holds the write lock next marks it as kept before writing anything, so only the last entry can
  // ever be undone. Returns the ID it marked, or null. An entry much later than the database last saw the journal was made against another copy.
  function closeUndone(state) {
    const last = state.entries.at(-1);
    if (!last || last.kept || !stored(db, last)) return null;
    const note = readNote(db);
    if (!note || last.at > note.seen_at + SEEN_WINDOW_MS) throw new Error(RESTORED);
    const lines = keepLinesFor(last.kind, last.id, state.entries);
    appendLines(lines);
    last.kept = true;
    if (lines.length > 1) state.entries.push({ ...lines[1], kept: false });
    tell({ event: 'deletion_kept', kind: last.kind });
    return last.id;
  }
  // The same before an entry, unless the last line is the one this process wrote.
  function closeForeign() {
    const { ino, size } = lstatSync(path);
    if (end?.ino === ino && end.size === size) return null;
    const state = current();
    if (!state.torn) end = { ino, size: state.bytes };
    return closeUndone(state);
  }

  // A rolled-back deletion leaves its record stored; a replay must not remove it.
  function settle() {
    if (!unsettled) return;
    if (stored(db, unsettled)) {
      // Another process may have written since: its undone deletion goes first, and it may have deleted this record.
      const keep = () => {
        if (closeForeign() !== unsettled.id && stored(db, unsettled)) {
          const lines = [{ kept: unsettled.id }];
          if (unsettled.keepClosing && addressClosed(db, unsettled.keepClosing)) {
            lines.push({ at: currentTime(), kind: 'address_closing', id: unsettled.keepClosing });
          }
          appendLines(lines);
          tell({ event: 'deletion_kept', kind: unsettled.kind });
        }
      };
      if (db.isTransaction) keep(); else transaction(db, keep);
    }
    unsettled = null;
  }

  // Call once per SQL transaction, inside it and before deleting the record or closing the account.
  // `extra` is optional postings array (for company/address removals) or `{ keepClosing: accountId }`
  // when undoing a closed account's address change.
  function record(kind, id, extra) {
    if (!db.isTransaction) throw new TypeError('A deletion is recorded inside its SQL transaction.');
    const postings = Array.isArray(extra) ? extra : undefined;
    const keepClosing = !Array.isArray(extra) && extra !== undefined && exact(extra, 'keepClosing') ? extra.keepClosing : undefined;
    if (!known(kind) || !ID.test(id)
        || (extra !== undefined && postings === undefined && keepClosing === undefined)
        || (postings !== undefined && !validPostings(postings))
        || (keepClosing !== undefined && (kind !== 'address_change' || !ID.test(keepClosing)))) throw new TypeError('Unknown deletion.');
    try {
      settle();
      closeForeign();
      unsettled = { kind, id, keepClosing };
      const entry = { at: currentTime(), kind, id, ...(postings !== undefined && { postings }) };
      appendLines(keepClosing !== undefined ? [entry, { kept: keepClosing }] : [entry]);
      // Commits or rolls back with the deletion itself.
      writeNote(db, { journal: readNote(db).journal_id, at: entry.at, last: entry });
      setWorking(true);
    } catch (error) { setWorking(false, error); throw unavailable(); }
    // Transactions are synchronous: this one has ended when the callback runs.
    setImmediate(() => { try { settle(); } catch (error) { setWorking(false, error); /* The next deletion, maintenance or startup settles it. */ } });
  }

  // A damaged journal must not keep an earlier one that was set aside.
  function deleteAside() {
    transaction(db, () => {
      aside = asideFiles(path).filter(file => {
        const stays = file.at !== undefined && Math.abs(now() - file.at) < file.keptMs;
        if (!stays) rmSync(file.path, { force: true, recursive: true });
        return stays;
      });
    });
  }

  // Passes a held write lock on to the caller: it says nothing about the journal.
  function maintain() {
    try {
      try { deleteAside(); } finally { settle(); }
      transaction(db, () => {
        end = null;
        const state = current();
        closeUndone(state);
        const at = currentTime(), cutoff = now() - DELETION_RETENTION_MS;
        writeNote(db, { journal: state.journal, at, last: newest(state.entries) });
        if (state.entries.some(entry => entry.at <= cutoff)) {
          write(path, { journal: state.journal, since: Math.max(state.since, cutoff + 1),
            entries: state.entries.filter(entry => entry.at > cutoff && !entry.kept) });
          end = null;
        }
      });
      setWorking(true);
    } catch (error) {
      if (databaseBusy(error)) throw error;
      setWorking(false, error);
    }
  }

  transaction(db, () => {
    const note = readNote(db);
    if (!note) throw refusal('database_no_journal_note');
    if (!exists(path)) throw new Error('The deletion journal of this database is missing. Put its latest copy back.');
    const state = read(path), last = state.entries.at(-1), problem = mismatch(note, state);
    if (problem) throw new Error(problem);
    if (state.entries.some(entry => entry !== last && !entry.kept && stored(db, entry))) throw new Error(RESTORED);
    closeUndone(state);
    writeNote(db, { journal: state.journal, at: currentTime(), last: newest(state.entries) });
  });
  // Until when a damaged journal, which the operator has to know about, lies beside this one, and how much of it is unreadable.
  const state = () => ({ ok: working, ...aside.length && { setAsideUntil: new Date(Math.max(...aside.map(file => file.at + file.keptMs))).toISOString(),
    unreadableLines: unreadableLines(aside) } });
  return { state, record, settle, maintain };
}

// The journal of a new database: its note first, then its file, which fails with EEXIST when a journal is there.
export function noteNewDeletionJournal({ db, now = Date.now }) {
  const journal = randomUUID(), at = now();
  writeNote(db, { journal, at, last: null });
  return { journal, since: at, entries: [] };
}
export const placeNewDeletionJournal = (path, state) => place(path, state, linkSync);

// Starts a journal for a database whose own is lost or damaged. Returns how many deletions it took over, and how
// many lines of the old file it could not read. A copy of the old file stays aside for a while. No earlier backup is covered
// by the new one. Cut off at any point, it can run again: the name always has the old file or the new one.
export function startNewDeletionJournal({ db, path, now = Date.now }) {
  return transaction(db, () => {
    const note = readNote(db);
    let entries = [];
    if (exists(path)) {
      // Only a damaged journal is lost, or one with a second name, which a restore that was cut off leaves.
      let state = null;
      try { state = read(path, { anyLinks: true }); } catch { /* The next step reads what is left, or says why it cannot. */ }
      const fits = state && note && mismatch(note, state) === null;
      if (state && !fits && !begunBefore(path, state)) throw new Error('A readable deletion journal that does not fit this database is there and stays. It may hold deletions that a restore must repeat.');
      if (fits && lstatSync(path).nlink === 1) throw new Error('The deletion journal is intact and stays in use.');
      // A record that was still stored when the database saw the journal later was not deleted after all.
      const old = salvage(path);
      entries = old.entries.filter(entry => entry.at > now() - DELETION_RETENTION_MS && !(note && entry.at <= note.seen_at && stored(db, entry)));
      // An earlier run that was cut off may have copied it already.
      if (!asideFiles(path).some(file => file.at !== undefined && readFileSync(file.path).equals(old.bytes))) writeWhole(`${path}.${now()}.${old.unreadable}.old`, old.bytes);
    }
    // Any other record that is still stored shows an older copy of the database. It keeps the time it last saw its journal, so
    // that the API refuses it until it was prepared.
    const older = entries.some(entry => stored(db, entry));
    const journal = randomUUID(), at = older ? note?.seen_at ?? 0 : Math.max(now(), note?.seen_at ?? 0);
    write(path, { journal, since: at, entries });
    writeNote(db, { journal, at, last: newest(entries) });
    return { deletionsKept: entries.length, unreadableLines: unreadableLines(asideFiles(path)) };
  });
}

// Writes a deletion that only a person can prove, because its entry was lost with the journal. The record stays in the database until
// that is prepared again, so nothing else may use the database. The time is past the window in which an opening takes the last entry
// for a deletion that was not committed, and would drop it. Returns how many deletions the preparation then repeats.
export function recordProvenDeletion({ db, path, id, now = Date.now }) {
  const refuse = code => { throw Object.assign(new Error('The deletion was not recorded.'), { code }); };
  const { deletions } = deletionsToReplay({ db, path }), entry = { kind: 'account', id };
  if (!ID.test(id) || !stored(db, entry)) refuse('unknown_account');
  if (deletions.some(known => known.kind === entry.kind && known.id === id)) refuse('already_recorded');
  const { bytes, entries } = read(path), at = Math.max(now(), readNote(db).seen_at + SEEN_WINDOW_MS + 1, entries.at(-1)?.at ?? 0);
  writeWhole(path, Buffer.concat([readBytes(path).subarray(0, bytes), Buffer.from(`${JSON.stringify({ at, ...entry, by: 'operator' })}\n`)]));
  syncDirectory(dirname(path));
  return { deletionsToRepeat: deletionsToReplay({ db, path }).deletions.length };
}

// Takes back a proven deletion that an operator recorded, while the account is still in the database. Refuses any ID with an
// open entry that Justup recorded itself, so a real deletion cannot be undone.
export function withdrawProvenDeletion({ db, path, id }) {
  const refuse = code => { throw Object.assign(new Error('The deletion was not withdrawn.'), { code }); };
  deletionsToReplay({ db, path });
  const { bytes, entries } = read(path), open = entries.filter(entry => !entry.kept && entry.id === id);
  if (!open.length) refuse('not_recorded');
  if (open.some(entry => entry.by !== 'operator')) refuse('recorded_by_justup');
  if (!stored(db, { kind: 'account', id })) refuse('unknown_account');
  writeWhole(path, Buffer.concat([readBytes(path).subarray(0, bytes), Buffer.from(`${JSON.stringify({ kept: id })}\n`)]));
  syncDirectory(dirname(path));
  return { deletionsToRepeat: deletionsToReplay({ db, path }).deletions.length };
}

// Replays journals of undone attempts in the order of their names so that withdrawals resolve across attempts, and adds what
// remains to the present journal of a placed set. Never touches a live database or adds kept lines to the present journal.
export function takeOverDeletions({ db, path, from }) {
  const refuse = code => { throw Object.assign(new Error('The deletions were not taken over.'), { code }); };
  if (db.prepare('PRAGMA application_id').get().application_id === LIVE_MARK) refuse('database_is_live');
  deletionsToReplay({ db, path });
  const entries = [], unreadableLines = {};
  const ordered = [...from].sort((a, b) => (basename(a) < basename(b) ? -1 : basename(a) > basename(b) ? 1 : 0));
  for (const file of ordered) {
    const count = parseLines(readBytes(file), entries);
    if (count) unreadableLines[basename(file)] = count;
  }
  const current = read(path), open = new Set(current.entries.filter(entry => !entry.kept).map(({ kind, id }) => `${kind} ${id}`));
  const byKey = new Map();
  for (const entry of entries) {
    if (entry.kept) continue;
    const key = `${entry.kind} ${entry.id}`;
    if (open.has(key)) continue;
    if (!byKey.has(key) || byKey.get(key).by && !entry.by) byKey.set(key, entry);
  }
  const added = [...byKey.values()];
  if (added.length) {
    writeWhole(path, Buffer.concat([readBytes(path).subarray(0, current.bytes), Buffer.from(added.map(entry => `${JSON.stringify(entryLine(entry))}\n`).join(''))]));
    syncDirectory(dirname(path));
  }
  return { added: added.length, deletionsToRepeat: deletionsToReplay({ db, path }).deletions.length, unreadableLines };
}

// Whether the database noted a deletion that this journal lacks. It reads only the note, so an unreadable record elsewhere in
// the database does not look like a gap in the journal.
export function lacksNotedDeletion({ db, path }) {
  const note = readNote(db);
  return Boolean(note) && mismatch(note, read(path)) !== null;
}

// The deletions a restored database must repeat, oldest first, and the time of the
// newest one in the journal. Refuses a backup the journal cannot vouch for.
export function deletionsToReplay({ db, path }) {
  const state = read(path), note = readNote(db);
  if (!note || note.journal_id !== state.journal || note.seen_at < state.since) throw new Error('The deletion journal does not cover this backup.');
  const problem = mismatch(note, state);
  if (problem) throw new Error(problem);
  const deleted = new Set(state.entries.filter(({ kind, kept }) => kind === 'account' && !kept).map(({ id }) => id));
  const finalClosing = new Set(state.entries.filter(({ kind, kept }) => kind === 'account_closing' && !kept).map(({ id }) => id));
  const reopening = new Set(state.entries
    .filter(({ kind, kept }) => kind === 'address_change' && !kept)
    .map(({ id }) => db.prepare('SELECT account_id FROM auth_address_changes WHERE id=?').get(id)?.account_id)
    .filter(Boolean));
  const shouldReplay = entry => {
    if (entry.kept) return false;
    if (entry.kind === 'account_closing') return !deleted.has(entry.id) && stored(db, entry);
    if (entry.kind === 'address_closing') {
      if (deleted.has(entry.id) || finalClosing.has(entry.id) || closing(db, entry.id)) return false;
      return Boolean(db.prepare('SELECT 1 FROM auth_accounts WHERE id=?').get(entry.id))
        && (!addressClosed(db, entry.id) || reopening.has(entry.id));
    }
    return stored(db, entry);
  };
  return { deletions: state.entries.filter(shouldReplay), lastEntryAt: newest(state.entries)?.at ?? null };
}
