// Postings, companies and posting addresses taken down because someone asked. Read when changing what a removal erases
// or how the ingest keeps a removed posting out. An entry holds an ID of the source or the hash of an address, and the
// time. It stays for good.
import { hash } from 'node:crypto';
import { removeSearchRows } from './job-search.mjs';
import { removeFromCatalogue } from './requested-companies.mjs';

/** What can be removed: also the kinds under which the deletion journal records it. */
export const REMOVAL_KINDS = Object.freeze(['posting', 'company', 'address']);
/** The ID of a posting's address, by which a posting is known again under a new ID of the source. */
export const addressKey = (address) => hash('sha256', address, 'base64url');

export function initializeRemovals(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS justup_removals (
    kind TEXT NOT NULL CHECK (kind IN ('posting','company','address')), id TEXT NOT NULL, removed_at INTEGER NOT NULL, PRIMARY KEY (kind,id)
  ) STRICT, WITHOUT ROWID`);
  db.function('justup_address_key', { deterministic: true }, addressKey);
}
/**
 * Returns `isRemoved({ posting, company, address })`: whether the posting ID, the company ID or the address was removed.
 * Prepared once per connection; every call reads the current state, so a writer asks inside the transaction that writes
 * the posting.
 */
export function removalCheck(db) {
  const find = db.prepare(`SELECT 1 FROM justup_removals WHERE (kind='posting' AND id=?) OR (kind='company' AND id=?) OR (kind='address' AND id=?)`);
  return ({ posting = null, company = null, address = null }) => Boolean(find.get(posting, company, address === null ? null : addressKey(address)));
}
/** Whether this very entry exists. */
export const hasRemoval = (db, { kind, id }) => Boolean(db.prepare('SELECT 1 FROM justup_removals WHERE kind=? AND id=?').get(kind, id));

const REMOVED = (kind) => `(SELECT id FROM justup_removals WHERE kind='${kind}')`;
/** The condition on `swept_jobs s` for a staged posting that was removed. */
export const STAGED_REMOVED = `(s.id IN ${REMOVED('posting')} OR s.company_id IN ${REMOVED('company')}
  OR (EXISTS${REMOVED('address')} AND justup_address_key(json_extract(s.data_json,'$.sourceUrl')) IN ${REMOVED('address')}))`;

/** Take removed postings out of a staged sweep. Returns how many, and the companies that have no staged posting left. */
export function withholdRemoved(db) {
  const withheld = db.prepare(`DELETE FROM swept_jobs AS s WHERE ${STAGED_REMOVED} RETURNING company_id`).all().map((row) => row.company_id);
  const staged = db.prepare('SELECT 1 FROM swept_jobs WHERE company_id=? LIMIT 1');
  return { count: withheld.length, companies: new Set([...new Set(withheld)].filter((id) => !staged.get(id))) };
}

const hasTable = (db, name) => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name));

/**
 * Set the newest posting of companies whose postings were removed. A company counts as hiring by it; without one it stays
 * known, like a company whose postings expired.
 */
export const dateCompanies = (db, ids) => db.prepare(`UPDATE justup_companies SET
  newest_posting_at=coalesce((SELECT max(first_seen_at) FROM justup_jobs WHERE company_id=justup_companies.id),0)
  WHERE id IN (SELECT value FROM json_each(?))`).run(JSON.stringify(ids));

/** Erase what the database holds of postings, given their IDs. Runs inside a transaction. */
function erasePostings(db, postingIds) {
  const ids = JSON.stringify(postingIds), LISTED = '(SELECT value FROM json_each(?))';
  const companies = db.prepare(`SELECT DISTINCT company_id AS id FROM justup_jobs WHERE id IN ${LISTED}`).all(ids).map((row) => row.id);
  removeSearchRows(db, ids);
  const viewedMarks = hasTable(db, 'justup_viewed') ? Number(db.prepare(`DELETE FROM justup_viewed WHERE job_id IN ${LISTED}`).run(ids).changes) : 0;
  if (hasTable(db, 'justup_match_jobs')) {
    // A scan fixes its list of postings, so it goes as a whole; an open search starts a new one.
    db.prepare(`DELETE FROM justup_match_verdicts WHERE cache_key IN (SELECT cache_key FROM justup_match_jobs WHERE job_id IN ${LISTED})`).run(ids);
    const scans = db.prepare(`SELECT id,task_id FROM justup_match_scans WHERE id IN (SELECT scan_id FROM justup_match_jobs WHERE job_id IN ${LISTED})`).all(ids);
    const dropTask = db.prepare('DELETE FROM justup_tasks WHERE id=?'), dropScan = db.prepare('DELETE FROM justup_match_scans WHERE id=?');
    for (const scan of scans) { if (scan.task_id) dropTask.run(scan.task_id); dropScan.run(scan.id); }
  }
  const postings = Number(db.prepare(`DELETE FROM justup_jobs WHERE id IN ${LISTED}`).run(ids).changes);
  dateCompanies(db, companies);
  return { postings, viewedMarks };
}

/** The stored postings at an address, newest first. It compares text, which takes an eighth of the time of hashing every address. */
export const postingsAtAddress = (db, address) => db.prepare("SELECT * FROM justup_jobs WHERE json_extract(data_json,'$.sourceUrl')=? ORDER BY first_seen_at DESC,id").all(address);
const MEMBERS = { posting: 'id=?', company: 'company_id=?', address: "justup_address_key(json_extract(data_json,'$.sourceUrl'))=?" };
/** The IDs of the stored postings that go with a removal. */
export const storedPostings = (db, kind, id) => db.prepare(`SELECT id FROM justup_jobs WHERE ${MEMBERS[kind]}`).all(id).map((row) => row.id);

/**
 * Keep a posting, a source company or an address out for good and erase its `postings`, given by ID. Each of them stays
 * out by its own ID too, wherever the source moves it. Runs inside a transaction; repeating it is harmless.
 */
export function removeForGood(db, kind, id, at, postings = storedPostings(db, kind, id)) {
  if (!REMOVAL_KINDS.includes(kind)) throw new TypeError('Unknown removal.');
  const enter = db.prepare('INSERT INTO justup_removals VALUES(?,?,?) ON CONFLICT DO NOTHING');
  enter.run(kind, id, at);
  for (const posting of postings) enter.run('posting', posting, at);
  const erased = erasePostings(db, postings);
  if (kind === 'company') {
    db.prepare('DELETE FROM justup_companies WHERE id=?').run(id);
    if (hasTable(db, 'justup_requested_companies')) removeFromCatalogue(db, id, at);
    db.prepare('DELETE FROM justup_company_aliases WHERE source_company_id=?').run(id);
  }
  return erased;
}
