// Takes down a posting, or all postings of a company, for an operator on the host whom someone asked. Read when
// changing removals or the procedure in docs/job-data.md. What to look up comes from standard input, because the
// arguments of a command end up in shell histories and logs. The answer goes to standard output only.
import { realpathSync } from 'node:fs';
import { text } from 'node:stream/consumers';
import { pathToFileURL } from 'node:url';
import { canonicalCompanyId, sourceCompanyIds } from './company-identities.mjs';
import { booleanEnv, runtimeEnv } from './config.mjs';
import { connectDatabase, deletionJournalPath, reportRefusal } from './database.mjs';
import { openDeletionJournal } from './deletion-journal.mjs';
import { addressKey, postingsAtAddress, removalCheck, removeForGood, storedPostings } from './removals.mjs';
import { requestedCompanyId } from './requested-companies.mjs';
import { openStore, problem, transaction } from './store.mjs';

const USAGE = `Usage: node server/remove-posting.mjs
  --find < posting ID, posting address, company ID or company name
  --remove posting-only <ID> <the same ID>
  --remove posting-and-address <ID> <the same ID> <postingsAtAddress>
  --remove company <ID> <the same ID> <postings>
  --keep-out posting|company <ID> <the same ID>
  --keep-out address < posting address`;
const COUNTED = ['posting-and-address', 'company'], KINDS = ['posting-only', ...COUNTED];
const ID = /^[A-Za-z0-9_-]{1,128}$/u, SHOWN = 20;
const ADVICE = 'If this address does not name this one job, use posting-only.';
const iso = (ms) => ms === null ? null : new Date(ms).toISOString();
const LISTED = '(SELECT value FROM json_each(?))';

const viewedMarks = (db, ids) => db.prepare(`SELECT count(*) AS n FROM justup_viewed WHERE job_id IN ${LISTED}`).get(JSON.stringify(ids)).n;
const brief = (row) => { const job = JSON.parse(row.data_json); return { postingId: row.id, title: job.title, company: job.companyName, address: job.sourceUrl }; };
function posting(db, row, postingsAtThisAddress) {
  const { address, ...shown } = brief(row);
  return { ...shown, companyId: canonicalCompanyId(db, row.company_id), address, postingsAtAddress: postingsAtThisAddress, advice: ADVICE,
    firstObserved: iso(row.first_seen_at), listed: row.listed === 1, closedObserved: iso(row.closed_observed_at), viewedMarks: viewedMarks(db, [row.id]) };
}

/** The catalogue ID behind a company's ID, and its source companies in the order in which they are removed. */
function companySources(db, id) {
  // The others are found through the catalogue ID and through the ID that was given, so these two go last: a removal
  // that was cut off finds the rest again.
  const main = canonicalCompanyId(db, requestedCompanyId(db, id)), last = [main, id], sources = sourceCompanyIds(db, [main]);
  return { main, sources: sources.toSorted((a, b) => last.indexOf(a) - last.indexOf(b)) };
}
function company(db, id) {
  const { main, sources } = companySources(db, id), ids = JSON.stringify(sources);
  // A company that someone requested can be in the catalogue before the source has sent a posting of it.
  const entry = db.prepare(`SELECT data_json FROM justup_requested_companies WHERE catalogue_id IN ${LISTED} ORDER BY published_at,id`).get(ids);
  const requested = entry ? JSON.parse(entry.data_json) : null;
  const name = db.prepare(`SELECT name FROM justup_companies WHERE id IN ${LISTED} ORDER BY newest_posting_at DESC`).get(ids)?.name ?? requested?.name;
  if (!name) return null;
  const host = db.prepare(`SELECT official_domain AS host FROM justup_company_aliases WHERE source_company_id IN ${LISTED} ORDER BY source_company_id=? DESC`).get(ids, main)?.host;
  const { postings, listed } = db.prepare(`SELECT count(*) AS postings,count(*) FILTER (WHERE listed=1) AS listed FROM justup_jobs WHERE company_id IN ${LISTED}`).get(ids);
  return { companyId: main, sourceCompanyIds: sources, company: name, website: host ? `https://${host}/` : requested?.websiteUrl ?? null, postings, listed };
}
/** A company with its newest postings. */
function companyWithPostings(db, id) {
  const found = company(db, id);
  if (!found) return null;
  const newest = db.prepare(`SELECT id,data_json FROM justup_jobs WHERE company_id IN ${LISTED} ORDER BY first_seen_at DESC,id LIMIT ${SHOWN}`).all(JSON.stringify(companySources(db, id).sources));
  return { ...found, newestPostings: newest.map((row) => { const { company: _name, ...shown } = brief(row); return shown; }) };
}
const fold = (value) => value.normalize('NFKC').toLocaleLowerCase('en');
function companiesNamed(db, name) {
  const wanted = fold(name), named = [...db.prepare('SELECT id,name FROM justup_companies').all(),
    ...db.prepare("SELECT catalogue_id AS id,json_extract(data_json,'$.name') AS name FROM justup_requested_companies WHERE catalogue_id IS NOT NULL").all()]
    .filter((row) => fold(row.name).includes(wanted)).sort((a, b) => a.name.length - b.name.length || a.name.localeCompare(b.name));
  const ids = [...new Set(named.map((row) => canonicalCompanyId(db, row.id)))];
  return { companiesFound: ids.length, companies: ids.slice(0, SHOWN).map((id) => company(db, id)) };
}

// How an address is compared to find a posting: without scheme, fragment, tracking parameters and the slash at the end,
// and with one spelling of the query.
function looseAddress(address) {
  const url = new URL(address), query = new URLSearchParams([...url.searchParams].filter(([name]) => !/^utm_/iu.test(name)));
  return `${url.host}${url.pathname.replace(/\/+$/u, '')}?${query}`;
}
function postingsNear(db, address) {
  const loose = looseAddress(address);
  return db.prepare("SELECT *,json_extract(data_json,'$.sourceUrl') AS address FROM justup_jobs WHERE instr(data_json,?) ORDER BY first_seen_at DESC,id").all(new URL(address).host)
    .filter((row) => looseAddress(row.address) === loose);
}
/** The address in the spelling in which the store keeps every address (`url` in store.mjs), or null. */
function parseAddress(value) {
  if (/[\t\r\n]/u.test(value)) return null;
  const typed = /^https?:\/\//iu.test(value) ? value : /^[^\s/]+\.[^\s/]+\/\S*$/u.test(value) ? `https://${value}` : null;
  try { return typed && new URL(typed).href; } catch { return null; }
}
/**
 * What the database holds under a posting ID, a posting's address, a company ID or a company's name. A closed posting
 * counts until it is deleted. An address is compared loosely here, and exactly when an import asks what to leave out.
 */
export function find({ db, wanted }) {
  const value = wanted.trim(), isRemoved = removalCheck(db), address = parseAddress(value);
  if (!value || value.length > 2048 || value.includes('\n')) throw problem('invalid_input', 400, 'Standard input has to hold one ID, address or name.');
  if (address) {
    const rows = postingsNear(db, address);
    return { postingsFound: rows.length, postings: rows.slice(0, SHOWN).map((row) => posting(db, row, rows.filter((other) => other.address === row.address).length)),
      removed: isRemoved({ address }) ? ['address'] : [] };
  }
  const row = ID.test(value) ? db.prepare('SELECT * FROM justup_jobs WHERE id=?').get(value) : null, found = ID.test(value) ? companyWithPostings(db, value) : null;
  const removed = ['posting', 'company'].filter((kind) => isRemoved({ [kind]: value }));
  if (row) return { postingsFound: 1, postings: [posting(db, row, postingsAtAddress(db, JSON.parse(row.data_json).sourceUrl).length)], removed };
  return found ? { company: found, removed } : { ...companiesNamed(db, value), removed };
}

/**
 * Removes a posting by its ID alone (`posting-only`), a posting with its address and so every posting there
 * (`posting-and-address`), or every source company behind a company ID (`company`). The last two need the number of
 * postings that go. The answer says what stays out for good. Each source company is a transaction of its own, because the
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
  const done = (staysOut) => ({ kind, id, removal: 'done', ...total, staysOut });
  if (kind === 'company') {
    const { main, sources } = companySources(db, id), pending = sources.filter((source) => !isRemoved({ company: source }));
    if (!pending.length) return { kind, id, removal: 'already_removed' };
    const found = company(db, id);
    if (!found && pending.length === sources.length) throw unknown();
    confirm(found?.postings ?? 0);
    for (const source of pending) transaction(db, () => erase('company', source, storedPostings(db, 'company', source)));
    return done({ company: found?.company ?? null, companyId: main, sourceCompanyIds: pending });
  }
  // Counted under the write lock, so that no import adds a posting in between.
  return transaction(db, () => {
    const row = db.prepare('SELECT id,data_json FROM justup_jobs WHERE id=?').get(id);
    if (!row) { if (isRemoved({ posting: id })) return { kind, id, removal: 'already_removed' }; throw unknown(); }
    const { address, ...shown } = brief(row);
    if (kind === 'posting-only') { erase('posting', id, [id]); return done(shown); }
    const rows = postingsAtAddress(db, address);
    confirm(rows.length); erase('address', addressKey(address), rows.map((other) => other.id));
    return done({ address, postings: rows.slice(0, SHOWN).map((other) => { const { address: _same, ...rest } = brief(other); return rest; }) });
  });
}

/**
 * Keeps out what the database does not hold, for a removal that was lost with the host or its journal. What it holds is
 * answered as `stored` and nothing is recorded: the address may be stored in another spelling than the one that was given.
 */
export function keepOut({ db, journal, kind, wanted, now = Date.now }) {
  const address = kind === 'address' ? parseAddress(wanted.trim()) : null, id = kind === 'address' ? address && addressKey(address) : wanted;
  if (!id) throw problem('invalid_input', 400, 'Standard input has to hold one address.');
  return transaction(db, () => {
    if (removalCheck(db)({ [kind]: address ?? id })) return { kind, removal: 'already_removed' };
    const stored = kind === 'company' ? [company(db, id)].filter(Boolean)
      : (kind === 'address' ? postingsNear(db, address) : db.prepare('SELECT id,data_json FROM justup_jobs WHERE id=?').all(id)).map(brief);
    if (stored.length) return { kind, removal: 'stored', stored: stored.slice(0, SHOWN) };
    journal.record(kind, id, kind === 'posting' ? undefined : []);
    removeForGood(db, kind, id, now(), []);
    return { kind, removal: 'done', staysOut: { [kind]: address ?? id } };
  });
}

async function command([mode, kind, ...args]) {
  const path = runtimeEnv(process.env, 'DB_PATH');
  if (!path) throw new Error('Set explicit JUSTUP_DB_PATH to the live application database file.');
  if (mode === '--find' && kind === undefined) {
    const wanted = await text(process.stdin), db = connectDatabase(path, { readOnly: true });
    try { return find({ db, wanted }); } finally { db.close(); }
  }
  const [id, again, postings] = args, confirmed = ID.test(id) && id === again, counted = COUNTED.includes(kind);
  const removing = mode === '--remove' && KINDS.includes(kind) && confirmed && args.length === (counted ? 3 : 2) && (!counted || /^\d{1,6}$/u.test(postings));
  const byAddress = mode === '--keep-out' && kind === 'address' && !args.length;
  if (!removing && !byAddress && !(mode === '--keep-out' && ['posting', 'company'].includes(kind) && confirmed && args.length === 2)) throw new Error(USAGE);
  const wanted = byAddress ? await text(process.stdin) : id, sharedState = booleanEnv(process.env, 'SHARED_STATE');
  process.umask(sharedState ? 0o007 : 0o077);
  const journalPath = deletionJournalPath(path, { path: runtimeEnv(process.env, 'DELETION_JOURNAL_PATH'), sharedState });
  const store = openStore(path, { sharedState });
  try {
    const journal = openDeletionJournal({ db: store.db, path: journalPath });
    try {
      return removing ? remove({ db: store.db, journal, kind, id, postings: Number(postings) }) : keepOut({ db: store.db, journal, kind, wanted });
    } finally { journal.settle(); }
  } finally { store.close(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href)
  try {
    const answer = await command(process.argv.slice(2));
    console.log(JSON.stringify(answer, null, 2));
    if (answer.removal === 'stored') process.exitCode = 1;
  }
  catch (error) { if (!reportRefusal(error)) { console.error([error.code, error.message].filter(Boolean).join(': ')); process.exitCode = 1; } }
