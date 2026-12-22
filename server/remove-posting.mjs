// Takes down a posting, or all postings of a company, for an operator on the host whom someone asked. Read when
// changing removals or the procedure in docs/job-data.md. An ID or address to look up comes from standard input,
// because the arguments of a command end up in shell histories and logs. The answer goes to standard output only.
import { lstatSync, realpathSync } from 'node:fs';
import { text } from 'node:stream/consumers';
import { pathToFileURL } from 'node:url';
import { canonicalCompanyId, sourceCompanyIds } from './company-identities.mjs';
import { booleanEnv, runtimeEnv } from './config.mjs';
import { connectDatabase } from './database.mjs';
import { deletionJournalPath, openDeletionJournal } from './deletion-journal.mjs';
import { addressKey, postingsAtAddress, removalCheck, removeForGood, storedPostings } from './removals.mjs';
import { requestedCompanyId } from './requested-companies.mjs';
import { openStore, problem, transaction } from './store.mjs';

const USAGE = `Usage: node server/remove-posting.mjs --find < posting ID, posting address or company ID
  --remove posting|posting-only <ID> <the same ID>
  --remove address|company <ID> <the same ID> <number of postings>`;
const COUNTED = ['address', 'company'], KINDS = ['posting', 'posting-only', ...COUNTED];
const ID = /^[A-Za-z0-9_-]{1,128}$/u;
const iso = (ms) => ms === null ? null : new Date(ms).toISOString();

const viewedMarks = (db, ids) => db.prepare('SELECT count(*) AS n FROM justup_viewed WHERE job_id IN (SELECT value FROM json_each(?))').get(JSON.stringify(ids)).n;
function posting(db, row, sharing) {
  const job = JSON.parse(row.data_json);
  return { postingId: row.id, title: job.title, companyId: canonicalCompanyId(db, row.company_id), company: job.companyName, address: job.sourceUrl, postingsAtAddress: sharing,
    firstObserved: iso(row.first_seen_at), listed: row.listed === 1, closedObserved: iso(row.closed_observed_at), viewedMarks: viewedMarks(db, [row.id]) };
}
const companySources = (db, id) => sourceCompanyIds(db, [canonicalCompanyId(db, requestedCompanyId(db, id))]);
function company(db, id) {
  const sources = JSON.stringify(companySources(db, id)), LISTED = '(SELECT value FROM json_each(?))';
  // A company that someone requested can be in the catalogue before the source has sent a posting of it.
  const requested = db.prepare(`SELECT data_json FROM justup_requested_companies WHERE catalogue_id IN ${LISTED} ORDER BY published_at,id`).get(sources);
  const name = db.prepare(`SELECT name FROM justup_companies WHERE id IN ${LISTED} ORDER BY newest_posting_at DESC`).get(sources)?.name ?? (requested && JSON.parse(requested.data_json).name);
  if (!name) return null;
  const rows = db.prepare(`SELECT id,listed,data_json FROM justup_jobs WHERE company_id IN ${LISTED} ORDER BY first_seen_at DESC,id`).all(sources);
  return { companyId: canonicalCompanyId(db, requestedCompanyId(db, id)), company: name, postings: rows.length, listed: rows.filter((row) => row.listed === 1).length,
    viewedMarks: viewedMarks(db, rows.map((row) => row.id)),
    items: rows.map((row) => { const job = JSON.parse(row.data_json); return { postingId: row.id, title: job.title, address: job.sourceUrl }; }) };
}

/** What the database holds under a posting ID, a posting's address or a company ID. A closed posting counts until it is deleted. */
export function find({ db, wanted }) {
  const value = wanted.trim(), isRemoved = removalCheck(db);
  if (ID.test(value)) {
    const row = db.prepare('SELECT * FROM justup_jobs WHERE id=?').get(value);
    const postings = row ? [posting(db, row, postingsAtAddress(db, JSON.parse(row.data_json).sourceUrl).length)] : [];
    return { postings, company: company(db, value), removed: ['posting', 'company'].filter((kind) => isRemoved({ [kind]: value })) };
  }
  let address;
  try { address = new URL(value).href; } catch { throw problem('invalid_input', 400, 'Standard input has to hold one ID or one address.'); }
  const rows = postingsAtAddress(db, address);
  return { postings: rows.map((row) => posting(db, row, rows.length)), company: null, removed: isRemoved({ address }) ? ['address'] : [] };
}

/**
 * Removes a posting and its address (`posting`), the ID alone (`posting-only`), all postings at the address of this one
 * (`address`), or every source company behind a company ID (`company`). The last two need the number of postings that go,
 * and `posting` is refused when others share the address. Each source company is a transaction of its own, because the
 * journal records one deletion per transaction; a repeated command does what a failure left out.
 */
export function remove({ db, journal, kind, id, postings, now = Date.now }) {
  const total = { postings: 0, viewedMarks: 0 }, isRemoved = removalCheck(db);
  const confirm = (found) => { if (found !== postings) throw problem('confirmation_mismatch', 409, `This would remove ${found} postings, not ${postings}. Nothing was removed.`); };
  function erase(target, targetId, ids) {
    journal.record(target, targetId, target === 'posting' ? undefined : ids);
    const erased = removeForGood(db, target, targetId, now(), ids);
    total.postings += erased.postings; total.viewedMarks += erased.viewedMarks;
  }
  const unknown = () => problem('not_found', 404, 'The database holds nothing under this ID.');
  if (kind === 'company') {
    const sources = companySources(db, id), pending = sources.filter((source) => !isRemoved({ company: source }));
    if (!pending.length) return { kind, id, removal: 'already_removed' };
    const found = company(db, id);
    if (!found && pending.length === sources.length) throw unknown();
    confirm(found?.postings ?? 0);
    for (const source of pending) transaction(db, () => erase('company', source, storedPostings(db, 'company', source)));
    return { kind, id, removal: 'done', ...total };
  }
  // Counted under the write lock, so that no import adds a posting in between.
  return transaction(db, () => {
    const row = db.prepare('SELECT data_json FROM justup_jobs WHERE id=?').get(id);
    if (!row) { if (isRemoved({ posting: id })) return { kind, id, removal: 'already_removed' }; throw unknown(); }
    if (kind === 'posting-only') erase('posting', id, [id]);
    else {
      const { sourceUrl } = JSON.parse(row.data_json), ids = postingsAtAddress(db, sourceUrl).map((posting) => posting.id);
      if (kind === 'address') confirm(ids.length);
      else if (ids.length > 1) throw problem('shared_address', 409, `${ids.length} postings have this address. Nothing was removed. Choose posting-only for this ID alone, or address with the number for all of them.`);
      erase('address', addressKey(sourceUrl), ids);
    }
    return { kind, id, removal: 'done', ...total };
  });
}

async function command([mode, ...args]) {
  const path = runtimeEnv(process.env, 'DB_PATH');
  if (!path || !lstatSync(path).isFile()) throw new Error('Set explicit JUSTUP_DB_PATH to the live application database file.');
  if (mode === '--find' && !args.length) {
    const wanted = await text(process.stdin), db = connectDatabase(path, { readOnly: true });
    try { return find({ db, wanted }); } finally { db.close(); }
  }
  const [kind, id, again, postings] = args;
  if (mode !== '--remove' || !KINDS.includes(kind) || args.length !== (COUNTED.includes(kind) ? 4 : 3) || (COUNTED.includes(kind) && !/^\d{1,6}$/u.test(postings)) || !ID.test(id) || id !== again) throw new Error(USAGE);
  const sharedState = booleanEnv(process.env, 'SHARED_STATE');
  process.umask(sharedState ? 0o007 : 0o077);
  const journalPath = deletionJournalPath(path, { path: runtimeEnv(process.env, 'DELETION_JOURNAL_PATH'), sharedState });
  const store = openStore(path, { sharedState });
  try {
    const journal = openDeletionJournal({ db: store.db, path: journalPath });
    try { return remove({ db: store.db, journal, kind, id, postings: Number(postings) }); } finally { journal.settle(); }
  } finally { store.close(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href)
  try { console.log(JSON.stringify(await command(process.argv.slice(2)), null, 2)); }
  catch (error) { console.error([error.code, error.message].filter(Boolean).join(': ')); process.exitCode = 1; }
