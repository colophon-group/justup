// Application SQLite storage and the job sweep write boundary. Read when changing
// the sweep format, migrations or freshness/source-identity rules.
import { lstatSync, chmodSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { checkCompanyIdentities,initializeCompanyIdentities,validateCompanyIdentities,recordCompanyIdentities } from './company-identities.mjs';
import { initializeCatalogue, updateCatalogue } from './catalogue.mjs';
import { EMPLOYMENT_TYPES } from './employment-types.mjs';
import { buildSearchTables, dropLeftovers, dropSearchStages, dropStepRows, initializeJobSearch, mergeTitles, removeFeedRows, SEARCH_RULES, searchRules, stageSearchRows, swapSearchTables, UNUSED_SETS } from './job-search.mjs';
import { MAX_POSTING_TAGS, postingLanguageTags } from './language-tags.mjs';
import { dateCompanies, initializeRemovals, REMOVAL_KINDS, removalCheck, removeForGood, STAGED_REMOVED, storedPostings, withholdRemoved } from './removals.mjs';
import { initializeRequestedCompanies } from './requested-companies.mjs';
import { places } from './places.mjs';

import { SCHEMA_VERSION } from './schema.mjs';
import { checkDatabase, connectDatabase, newDatabase, startLog, truncateLog } from './database.mjs';
export { databaseBusy } from './database.mjs';
export { SCHEMA_VERSION } from './schema.mjs';
export const DAY_MS = 86_400_000;
export const SOURCE_WINDOW_MS = 14 * DAY_MS;
// Postings are kept from UTC midnight this many days ago, so 14 whole UTC days
// can always be counted; the feed itself shows only the source window.
export const POSTING_RETENTION_DAYS = 16;
export const RUN_RETENTION_MS = 30 * DAY_MS;
export const MAX_SWEEP_JOBS = 600_000;
// 2 GiB of 4 KiB pages. Every connection sets it, so no service grows the file past it.
const MAX_PAGES = 524_288;
// How long one step of a sweep should hold the write lock, and how many records the first one takes.
const STEP_MS = 100, FIRST_STEP = 250, MAX_STEP = 5_000;
export function problem(code, status = 400, message = 'Invalid request.') {
  return Object.assign(new Error(message), { code, status });
}
/** A cap that no wait lifts, only deleting something or a new session: the HTTP layer sends no Retry-After for it. */
export function lastingLimit(message) {
  return Object.assign(problem('task_limit', 429, message), { retryAfter: null });
}
export function transaction(db, work, mode = 'IMMEDIATE') {
  db.exec(`BEGIN ${mode}`);
  try {
    const result = work();
    if (result && typeof result.then === 'function') throw new TypeError('Transactions must be synchronous.');
    db.exec('COMMIT');
    return result;
  } catch (error) {
    // SQLite ends the transaction itself when the database is full.
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}
/** Run a generator of steps to its end without a pause, and return its result. */
export function finish(steps) {
  for (;;) { const { done, value } = steps.next(); if (done) return value; }
}
// The share of the page ceiling that rows take. Pages freed by deletions are filled again, so the file size is no measure.
function pagesInUse(db) {
  const pragma = (name) => Object.values(db.prepare(`PRAGMA ${name}`).get())[0];
  return (pragma('page_count') - pragma('freelist_count')) / pragma('max_page_count');
}
/** Whether an operator can wait: from 1.5 of the 2 GiB the database needs attention. */
export const storageOk = (db) => pagesInUse(db) < 0.75;
// A sweep adds nothing from 1.75 GiB on: what is left is for readers, who could not even sign in with a full database.
const storageReserved = (db) => pagesInUse(db) >= 0.875;
export function boundedJson(value, maxBytes = 65_536) {
  let json;
  try { json = JSON.stringify(value); } catch { throw problem('invalid_input'); }
  if (typeof json !== 'string' || Buffer.byteLength(json) > maxBytes) throw problem('invalid_input');
  return json;
}
function string(value, max = 256, optional = false) {
  if (optional && (value == null || value === '')) return null;
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)) throw problem('invalid_import');
  return value.trim();
}
function timestamp(value) {
  const result = typeof value === 'string' ? Date.parse(value) : NaN;
  if (!Number.isFinite(result)) throw problem('invalid_import');
  return result;
}
function url(value) {
  let parsed;
  try { parsed = new URL(string(value, 2048)); } catch { throw problem('invalid_import'); }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) throw problem('invalid_import');
  return parsed.href;
}
function strings(value, max = 32) {
  if (!Array.isArray(value) || value.length > max) throw problem('invalid_import');
  return [...new Set(value.map((v) => string(v, 200)))];
}
function number(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}
// A place of the table is stored by its ID alone, another one with the name the source sent.
function storedPlace(raw) {
  const id = string(raw.id, 200, true), name = string(raw.name, 200, true);
  const workplace = ['onsite', 'remote', 'hybrid'].includes(raw.workplace) ? raw.workplace : null;
  return id && places().has(id) ? { id, workplace } : { id, name, workplace };
}
// The listing fields of one swept record. Observation times are returned
// beside the stored JSON, so an unchanged posting has unchanged JSON.
function normalizedListing(raw, startedAt) {
  if (!raw || raw.active !== true || raw.reserved !== false || raw.hasContent !== true) throw problem('invalid_import');
  if (raw.evidence?.source !== 'jobseek_public') throw problem('invalid_import');
  const first = timestamp(raw.firstObserved), observedAt = timestamp(raw.evidence.metadataFetchedAt);
  if (first > startedAt || first < startedAt - SOURCE_WINDOW_MS || observedAt < startedAt) throw problem('invalid_import');
  if (!Array.isArray(raw.locations) || raw.locations.length > 64) throw problem('invalid_import');
  // Stored tags are canonical, so they match canonical selections exactly.
  const locales = postingLanguageTags(strings(raw.locales, MAX_POSTING_TAGS));
  const listing = {
    id: string(raw.id, 128), companyId: string(raw.companyId, 128), companyName: string(raw.companyName),
    companySlug: string(raw.companySlug, 200, true), title: string(raw.title, 1000), sourceUrl: url(raw.sourceUrl),
    firstObserved: new Date(first).toISOString(),
    // The source's own spelling: it addresses the posting's description.
    descriptionLocale: string(raw.descriptionLocale, 200, true),
    locales, locations: raw.locations.map(storedPlace), employmentTypes: strings(raw.employmentTypes).filter((t) => EMPLOYMENT_TYPES.has(t)),
    seniority: raw.seniority == null ? null : { id: string(raw.seniority.id, 100, true), name: string(raw.seniority.name, 200, true) },
    occupation: raw.occupation == null ? null : { id: string(raw.occupation.id, 100), name: string(raw.occupation.name, 200) },
    salary: raw.salary == null ? null : { min: number(raw.salary.min), max: number(raw.salary.max), currency: string(raw.salary.currency, 10, true), period: string(raw.salary.period, 30, true) },
    experience: { min: number(raw.experience?.min), max: raw.experience?.max === 99 ? null : number(raw.experience?.max), openEnded: raw.experience?.openEnded === true || raw.experience?.max === 99 },
  };
  // A source clock ahead of ours cannot make a record newer than its observation.
  const sourceAt = Math.max(first, raw.lastObserved == null ? 0 : Math.min(timestamp(raw.lastObserved), observedAt));
  const unknownPlaces = listing.locations.filter((place) => place.id && 'name' in place).map(({ id }) => id);
  return { id: listing.id, companyId: listing.companyId, first, sourceAt, observedAt, unknownPlaces, json: boundedJson(listing, 16_384) };
}
function applyStorageMode(path, mode, allowMissing = false) {
  let info;
  try { info = lstatSync(path); } catch (error) {
    if (allowMissing && error.code === 'ENOENT') return;
    throw error;
  }
  if (!info.isFile() || info.isSymbolicLink()) throw new Error('Unsafe application storage file.');
  // A peer service can use a group-private file but cannot change its mode.
  if ((info.mode & 0o7777) !== mode) chmodSync(path, mode);
}
const RUN_ERROR = /^[a-z][a-z0-9_]{0,63}$/u;
// Whether `part` of `total` is too large to be ordinary change: at least 25 and more than `share`, by default a fifth.
export const largeShare = (part, total, share = 0.2) => part >= 25 && part > total * share;
/** Whether the last accepted run could use nearly every posting it was sent. Below a fifth the unusable ones do not refuse a run. */
export const sweepOk = (run) => !run || !largeShare(run.failed, run.found ?? 0, 0.025);
// The most a window may lose within a day of accepted runs, postings that grew too old aside: the
// fifth of one run and a twentieth for a day of closures without a new posting.
const DAY_LOSS_SHARE = 0.25;
// A sweep is staged in this connection's temporary database: a file SQLite
// deletes when the connection closes. It takes no lock on the application
// database, adds nothing to its WAL, and keeps memory independent of the window.
const DROP_STAGES = ['swept_jobs', 'swept_closures', 'swept_companies', 'sweep_changes', 'sweep_off', 'sweep_expired', 'sweep_restamped', 'sweep_unused', 'sweep_step']
  .map((name) => `DROP TABLE IF EXISTS temp.${name};`).join('');

// Opens the live database, or one in memory. The commands that work on a backup name another
// `state` of checkDatabase, and createDatabase names 'new' for its empty file.
export function openStore(path = ':memory:', { sharedState = false, state = 'live', busyTimeoutMs } = {}) {
  const mode = sharedState ? 0o660 : 0o600;
  const sidecars = [`${path}-wal`, `${path}-shm`];
  const file = path !== ':memory:', existing = file && state !== 'new';
  if (file) {
    // First, so that a refused file keeps its mode and its folder.
    if (existing) checkDatabase(path, { state });
    const directory = lstatSync(dirname(resolve(path)));
    if (!directory.isDirectory() || directory.isSymbolicLink()
        || (sharedState && ((directory.mode & 0o7777) !== 0o2770 || process.umask() !== 0o007))) throw new Error('Shared application storage requires a setgid 02770 directory and umask 0007.');
    for (const name of [path, ...sidecars]) applyStorageMode(name, mode, true);
  }
  const db = existing ? connectDatabase(path, { state, busyTimeoutMs }) : newDatabase(path, { busyTimeoutMs });
  try {
    if (file) applyStorageMode(path, mode);
    startLog(db);
    db.exec(`PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA max_page_count = ${MAX_PAGES}; PRAGMA journal_size_limit = 67108864;`);
    if (file) for (const name of sidecars) applyStorageMode(name, mode, true);
  } catch (error) {
    db.close();
    throw error;
  }
  transaction(db, () => db.exec(`
    CREATE TABLE IF NOT EXISTS justup_ingest_runs (
      id INTEGER PRIMARY KEY, generation TEXT UNIQUE, status TEXT NOT NULL CHECK (status IN ('succeeded','failed')),
      started_at INTEGER NOT NULL, finished_at INTEGER NOT NULL, newest_source_at INTEGER, found INTEGER,
      seen INTEGER NOT NULL DEFAULT 0, new INTEGER NOT NULL DEFAULT 0, updated INTEGER NOT NULL DEFAULT 0,
      closed INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0, error TEXT,
      -- Companies without a known official host whose lookup failed; the next run asks again.
      companies_unread INTEGER NOT NULL DEFAULT 0,
      -- Distinct place IDs of the run that the table of places does not have.
      unknown_places INTEGER NOT NULL DEFAULT 0,
      -- How long the source's search took to answer, in milliseconds.
      answer_ms_median INTEGER, answer_ms_max INTEGER,
      -- 1 for a run whose large loss an operator accepted. Runs before it no longer count for the loss of a day.
      drop_accepted INTEGER NOT NULL DEFAULT 0 CHECK (drop_accepted IN (0,1)),
      -- 1 for the run that filled an empty store: its postings were there from the start, not new that day.
      baseline INTEGER NOT NULL DEFAULT 0 CHECK (baseline IN (0,1)),
      -- How many of its postings no longer count for the loss of a day: a later sweep deleted them by age.
      expired INTEGER NOT NULL DEFAULT 0,
      -- Postings the source sent and an operator had removed.
      removed INTEGER NOT NULL DEFAULT 0,
      CHECK ((status = 'succeeded') = (generation IS NOT NULL AND error IS NULL))
    ) STRICT;
    -- The sweep that is writing. A later one takes over, and the earlier one stops at its next step.
    CREATE TABLE IF NOT EXISTS justup_ingest_writer (one INTEGER PRIMARY KEY CHECK (one = 1), token TEXT NOT NULL) STRICT;
    CREATE INDEX IF NOT EXISTS justup_ingest_runs_succeeded ON justup_ingest_runs(id) WHERE status = 'succeeded';
    CREATE TABLE IF NOT EXISTS justup_jobs (
      id TEXT PRIMARY KEY, company_id TEXT NOT NULL, first_seen_at INTEGER NOT NULL,
      active INTEGER NOT NULL CHECK (active IN (0,1)), reserved INTEGER NOT NULL CHECK (reserved IN (0,1)),
      -- 1 while the last sweep that wrote returned the posting; only such a job is shown.
      listed INTEGER NOT NULL CHECK (listed IN (0,1)),
      closed_observed_at INTEGER, -- when a lookup found it closed or reserved
      -- When Justup first listed the posting: finished_at of that run. Never changed while the row exists,
      -- except by the run that completes an unfinished first import.
      first_listed_at INTEGER NOT NULL,
      data_json TEXT NOT NULL,
      CHECK (listed = 0 OR (active = 1 AND reserved = 0))
    ) STRICT;
    CREATE INDEX IF NOT EXISTS justup_jobs_order ON justup_jobs(first_seen_at DESC, id);
    CREATE INDEX IF NOT EXISTS justup_jobs_listed ON justup_jobs(first_seen_at DESC, id) WHERE listed = 1;
    CREATE INDEX IF NOT EXISTS justup_jobs_company ON justup_jobs(company_id, first_seen_at DESC, id);
    CREATE TABLE IF NOT EXISTS justup_companies (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT, newest_posting_at INTEGER NOT NULL
    ) STRICT;
    PRAGMA user_version = ${SCHEMA_VERSION};
  `));
  initializeCompanyIdentities(db);
  initializeJobSearch(db);
  initializeRemovals(db);
  initializeRequestedCompanies(db);
  initializeCatalogue(db);
  const latestSweep = () => db.prepare("SELECT * FROM justup_ingest_runs WHERE status='succeeded' ORDER BY id DESC LIMIT 1").get() ?? null;
  const latestRun = () => db.prepare('SELECT * FROM justup_ingest_runs ORDER BY id DESC LIMIT 1').get() ?? null;
  // One sweep of the source window: stage records as they arrive, then write
  // the difference to the stored window. Nothing is written before that.
  const discard = () => { db.exec(DROP_STAGES); dropSearchStages(db); };
  // A new sweep replaces an unfinished one of the same store.
  function beginSweep(startedAt) {
    if (!Number.isSafeInteger(startedAt)) throw problem('invalid_import');
    discard();
    db.exec(`CREATE TEMP TABLE swept_jobs (position INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, company_id TEXT NOT NULL,
        first_seen_at INTEGER NOT NULL, source_at INTEGER NOT NULL, data_json TEXT NOT NULL) STRICT;
      CREATE TEMP TABLE swept_closures (id TEXT PRIMARY KEY, active INTEGER NOT NULL, reserved INTEGER NOT NULL, observed_at INTEGER NOT NULL) STRICT;`);
    const windowStart = startedAt - SOURCE_WINDOW_MS;
    const unknownPlaces = new Set();
    let staged = 0, observedThrough = startedAt, build = null, removalsBeforeBuild = null;
    const addJob = db.prepare(`INSERT INTO swept_jobs(id,company_id,first_seen_at,source_at,data_json)
      VALUES(?,?,?,?,?) ON CONFLICT(id) DO NOTHING`);
    const addClosure = db.prepare('INSERT INTO swept_closures(id,active,reserved,observed_at) VALUES(?,?,?,?)');
    const stagedJob = db.prepare('SELECT 1 FROM swept_jobs WHERE id=?');
    const absent = db.prepare(`SELECT id FROM justup_jobs j WHERE id>? AND active=1 AND reserved=0 AND first_seen_at>=?
      AND NOT EXISTS(SELECT 1 FROM swept_jobs s WHERE s.id=j.id) ORDER BY id LIMIT ?`);
    // A deferred transaction over temporary tables takes no lock on the application database.
    const stageAll = (work) => transaction(db, work, 'DEFERRED');
    // Stage open listings. A record staged before is ignored; a malformed one
    // is withheld and named, so it cannot reject the sweep.
    function stage(records) {
      const rejected = [];
      let added = 0;
      stageAll(() => {
        for (const raw of records) {
          let job;
          try { job = normalizedListing(raw, startedAt); } catch { rejected.push(raw?.id); continue; }
          if (!addJob.run(job.id, job.companyId, job.first, job.sourceAt, job.json).changes) continue;
          observedThrough = Math.max(observedThrough, job.observedAt);
          for (const place of job.unknownPlaces) unknownPlaces.add(place);
          added++;
        }
      });
      staged += added;
      if (staged > MAX_SWEEP_JOBS) throw problem('sweep_too_large');
      return { added, rejected };
    }
    // Stage closures and reservations the source reported for known postings.
    function close(observations) {
      stageAll(() => {
        for (const o of observations) {
          const id = string(o.id, 128), observedAt = timestamp(o.observedAt);
          if ((o.active !== false && o.reserved !== true) || observedAt < startedAt || stagedJob.get(id)) throw problem('invalid_import');
          addClosure.run(id, o.active === false ? 0 : 1, o.reserved === true ? 1 : 0, observedAt);
          observedThrough = Math.max(observedThrough, observedAt);
        }
      });
    }
    // Stored open jobs of the window that are not staged, in ID order after `after`.
    const absentOpen = (after, limit) => absent.all(after, windowStart, limit).map((row) => row.id);
    // The staged postings discovered first: the end of the sweep's last page.
    const oldestStaged = (limit) => db.prepare('SELECT id FROM swept_jobs ORDER BY first_seen_at,id LIMIT ?').all(limit).map((row) => row.id);
    // The listed postings of the window, and how many of them the sweep would
    // withdraw without a closure: `missing` are not staged, `redated` are staged
    // with another discovery time and therefore withheld. `expected` is the most that any accepted
    // run of the 24 hours up to the last one, or the run before that, listed, less those of its postings that have grown too old or
    // that a sweep since the last one found closed, before it ended early. It is only for the log line. `large` tells
    // whether a sweep needs an operator: against the last run, or against that most before such closures (`before`), which
    // neither a slow loss nor a sweep that ended early can lower and which does not fade while runs are refused. Removed postings are staged, so `before` and `expected` have them too. Closures staged by a lookup explain a loss, and so do the
    // `accepted` postings an operator lets go: they count neither as lost nor in the total. That number is measured
    // from the state before a sweep that ended early, so that repeating it lets no more go: it includes `closedBefore`,
    // what such sweeps closed since the last accepted run.
    // An accepted sweep that ended early has already closed what it lost. For the run record that loss still counts:
    // later sweeps are compared with runs that listed those postings, unless this one is marked.
    let dropNeeded = false;
    // The accepted runs a loss is measured against: those of the 24 hours up to the last one, and always the one before
    // it, so that a gap between two runs hides no loss.
    function guarded() {
      const [last = 0, before = last] = db.prepare("SELECT finished_at FROM justup_ingest_runs WHERE status='succeeded' ORDER BY id DESC LIMIT 2").all().map((run) => run.finished_at);
      return { last, since: Math.min(last - DAY_MS, before) };
    }
    function absence(accepted = 0) {
      const counts = db.prepare(`SELECT count(*) AS listed,
      count(*) FILTER (WHERE s.id IS NULL AND NOT EXISTS(SELECT 1 FROM swept_closures c WHERE c.id=j.id)) AS missing,
      count(*) FILTER (WHERE s.first_seen_at<>j.first_seen_at) AS redated
      FROM justup_jobs j LEFT JOIN swept_jobs s ON s.id=j.id WHERE j.listed=1 AND j.first_seen_at>=?`).get(windowStart);
      const { last, since } = guarded();
      const day = db.prepare(`SELECT max(kept-closed) AS expected, max(kept) AS before, max(closed) AS closed FROM (SELECT r.seen+r.removed-r.expired
          -(SELECT count(*) FROM justup_jobs j WHERE j.first_seen_at>=r.started_at-${SOURCE_WINDOW_MS} AND j.first_seen_at<$windowStart
            AND j.active=1 AND j.reserved=0 AND j.first_listed_at<=r.finished_at)
          -(SELECT count(*) FROM justup_jobs j WHERE j.closed_observed_at>$last AND j.first_listed_at<=r.finished_at AND j.first_seen_at<$windowStart) AS kept,
          (SELECT count(*) FROM justup_jobs j WHERE j.closed_observed_at>$last AND j.first_listed_at<=r.finished_at AND j.first_seen_at>=$windowStart
            AND NOT EXISTS(SELECT 1 FROM swept_jobs s WHERE s.id=j.id)) AS closed
        FROM justup_ingest_runs r WHERE r.status='succeeded' AND r.finished_at>=$since
        AND r.id>=(SELECT coalesce(max(id),0) FROM justup_ingest_runs WHERE drop_accepted=1))`).get({ windowStart, last, since });
      const expected = day.expected ?? 0, before = day.before ?? 0, closedBefore = day.closed ?? 0;
      const closed = db.prepare('SELECT count(*) AS n FROM swept_closures').get().n;
      const tooMany = (from, closedBefore, accepted) => largeShare(counts.missing + counts.redated + closedBefore - accepted, counts.listed + closedBefore - accepted)
        || largeShare(from - (staged - counts.redated) - closed - accepted, from - accepted, DAY_LOSS_SHARE);
      // Remembered for the run record, without the accepted number: after the lookups, their closures may explain the whole loss.
      dropNeeded ||= tooMany(before, closedBefore, 0);
      return { ...counts, expected, closedBefore, large: accepted ? tooMany(before, closedBefore, accepted) : tooMany(before, 0, 0) };
    }
    // The IDs of the staged companies without a recorded official host. A removed posting does not count.
    const unidentifiedCompanies = () => db.prepare(`SELECT DISTINCT company_id AS id FROM swept_jobs s
      WHERE NOT EXISTS(SELECT 1 FROM justup_company_aliases a WHERE a.source_company_id=s.company_id) AND NOT ${STAGED_REMOVED} ORDER BY company_id`).all().map((row) => row.id);
    const rebuildsSearch = () => searchRules(db).version !== SEARCH_RULES;
    // Write every search row anew when other rules wrote the stored ones, in
    // batches. Yields the milliseconds each held the write lock, so the caller
    // can let other writers in. Nothing is visible before the commit.
    function* rebuildSearch({ batch } = {}) {
      if (build === null && rebuildsSearch()) {
        removalsBeforeBuild = db.prepare('SELECT count(*) AS n FROM justup_removals').get().n;
        build = yield* buildSearchTables(db, { transact: (work) => transaction(db, work), stage: stageAll, batch, excludeSql: ` AND NOT ${STAGED_REMOVED}` });
      }
    }
    // Write only what differs from the stored window, in short transactions. Each treats some postings completely, so
    // a reader between two of them sees every posting whole, some already as in this sweep. The generator
    // yields the milliseconds a step held the write lock, for the caller to let other writers in. A sweep that ends early
    // leaves its finished steps, and the next one writes what is still different.
    // A source that answers with a fraction of its postings must not hide the rest, so a large absence is refused
    // before the first write, beyond the `acceptedDrop` postings an operator lets go.
    function* write({ verifiedAt, found = null, answerMs = null, companyIdentities: identities = [], companiesUnread = 0, malformed = 0, acceptedDrop = 0 }) {
      if (!Number.isSafeInteger(verifiedAt) || verifiedAt < observedThrough || verifiedAt > Date.now() + 60_000
          || (found != null && (!Number.isSafeInteger(found) || found < 0))
          || !Number.isSafeInteger(companiesUnread) || companiesUnread < 0 || !Number.isSafeInteger(malformed) || malformed < 0
          || !Number.isSafeInteger(acceptedDrop) || acceptedDrop < 0) throw problem('invalid_import');
      const { missing, redated, large } = absence(acceptedDrop), withdrawn = missing + redated;
      if (large) throw problem('sweep_incomplete', 409, 'The sweep misses too many listed postings.');
      // After the loss guard, which would take a removal for a loss.
      const withheld = withholdRemoved(db);
      const companyIdentities = validateCompanyIdentities(identities).filter(({ companyId }) => !withheld.companies.has(companyId));
      checkCompanyIdentities(db, companyIdentities);
      // Taken before the comparison, so that nobody changes the stored window after it.
      const token = randomUUID(), { last, since } = guarded();
      const superseded = () => problem('stale_import', 409, 'A newer sweep is already present.');
      transaction(db, () => {
        if (latestSweep()?.finished_at > startedAt) throw superseded();
        db.prepare('INSERT INTO justup_ingest_writer VALUES(1,?) ON CONFLICT(one) DO UPDATE SET token=excluded.token').run(token);
      });
      const one = (sql, ...values) => db.prepare(sql).get(...values), count = (table) => one(`SELECT count(*) AS n FROM ${table}`).n;
      // Postings are kept from this UTC midnight. An older one cannot be listed again: its discovery time never changes.
      const cutoff = (Math.floor(startedAt / DAY_MS) - POSTING_RETENTION_DAYS) * DAY_MS;
      // The run that first lists anything, also when an earlier one ended early.
      const baseline = staged > 0 && !one("SELECT EXISTS(SELECT 1 FROM justup_ingest_runs WHERE status='succeeded' AND seen>0) AS listed").listed;
      db.exec(`CREATE TEMP TABLE sweep_step (id TEXT PRIMARY KEY) STRICT, WITHOUT ROWID;
        CREATE TEMP TABLE sweep_expired AS SELECT id FROM justup_jobs WHERE first_seen_at<${cutoff};
        -- Source discovery time is immutable: a record that changes it is withheld.
        CREATE TEMP TABLE sweep_changes AS SELECT s.id AS id, j.id IS NULL AS added,
            j.id IS NOT NULL AND (j.active=0 OR j.reserved=1 OR j.data_json<>s.data_json) AS updated
          FROM swept_jobs s LEFT JOIN justup_jobs j ON j.id=s.id
          WHERE j.id IS NULL OR (j.first_seen_at=s.first_seen_at AND (j.listed=0 OR j.data_json<>s.data_json)) ORDER BY s.position;
        CREATE TEMP TABLE sweep_off AS SELECT j.id AS id FROM justup_jobs j WHERE j.first_seen_at>=${cutoff} AND (
          (j.listed=1 AND NOT EXISTS(SELECT 1 FROM swept_jobs s WHERE s.id=j.id AND s.first_seen_at=j.first_seen_at))
          OR EXISTS(SELECT 1 FROM swept_closures c WHERE c.id=j.id AND (c.active<>j.active OR c.reserved<>j.reserved)));
        -- A company is named as in its newest posting.
        CREATE TEMP TABLE swept_companies AS SELECT s.* FROM (SELECT company_id AS id, first_seen_at AS newest_posting_at,
            json_extract(data_json,'$.companyName') AS name, json_extract(data_json,'$.companySlug') AS slug
          FROM (SELECT *, row_number() OVER (PARTITION BY company_id ORDER BY first_seen_at DESC, id) AS newest FROM swept_jobs) WHERE newest=1) s
          LEFT JOIN justup_companies c ON c.id=s.id WHERE c.id IS NULL OR c.name<>s.name OR c.slug IS NOT s.slug OR c.newest_posting_at<s.newest_posting_at;`);
      if (baseline) db.exec(`CREATE TEMP TABLE sweep_restamped AS SELECT id FROM justup_jobs WHERE first_listed_at<>${verifiedAt}`);
      const conflicts = one('SELECT count(*) AS n FROM swept_jobs s JOIN justup_jobs j ON j.id=s.id WHERE j.first_seen_at<>s.first_seen_at').n;
      const newestSourceAt = one('SELECT max(source_at) AS at FROM swept_jobs').at;
      const changes = one('SELECT count(*) FILTER (WHERE added) AS added, count(*) FILTER (WHERE updated) AS updated FROM sweep_changes');
      const counts = { seen: staged - conflicts - withheld.count, new: changes.added, updated: changes.updated,
        closed: one('SELECT count(*) AS n FROM swept_closures c JOIN justup_jobs j ON j.id=c.id WHERE j.active=1 AND j.reserved=0').n,
        failed: conflicts + malformed };
      const owner = db.prepare('SELECT token FROM justup_ingest_writer');
      function step(work) {
        let started;
        transaction(db, () => {
          started = performance.now();
          if (owner.get()?.token !== token) throw superseded();
          work();
        });
        return performance.now() - started;
      }
      const adding = (work) => (...range) => { if (storageReserved(db)) throw problem('storage_reserved', 507, 'The rest of the database is kept for readers.'); work(...range); };
      const rebuild = rebuildsSearch();
      if (rebuild && build === null) {
        removalsBeforeBuild = one('SELECT count(*) AS n FROM justup_removals').n;
        build = yield* buildSearchTables(db, { transact: (work) => step(adding(work)), stage: stageAll, excludeSql: ` AND NOT ${STAGED_REMOVED}` });
      }
      const writeSearchRows = rebuild ? null : stageAll(() => stageSearchRows(db));
      // Treats `total` records in ranges (from, to]. A step takes more of them after a short one and fewer after a long one.
      function* inSteps(total, work) {
        for (let from = 0, size = FIRST_STEP; from < total;) {
          const to = Math.min(total, from + size), spent = step(() => work(from, to));
          from = to; size = Math.min(MAX_STEP, Math.max(10, Math.round(size * Math.min(2, STEP_MS / spent))));
          yield spent;
        }
      }
      // The same for the postings of a temporary table: each step finds its own in `sweep_step`.
      function* eachPosting(table, work) {
        const pick = db.prepare(`INSERT INTO sweep_step SELECT id FROM ${table} WHERE rowid>? AND rowid<=?`);
        yield* inSteps(count(table), (from, to) => { db.exec('DELETE FROM sweep_step'); pick.run(from, to); work(); });
      }
      // Someone can remove a posting or a company while this writes, so each step asks again in its own transaction.
      const isRemoved = removalCheck(db), skip = db.prepare('DELETE FROM sweep_step WHERE id=?');
      const picked = db.prepare(`SELECT s.id AS posting,s.company_id AS company,json_extract(s.data_json,'$.sourceUrl') AS address
        FROM sweep_step t CROSS JOIN swept_jobs s ON s.id=t.id`);
      // Their companies were written before, dated by postings that now stay out.
      function skipRemoved() {
        const gone = picked.all().filter(isRemoved);
        for (const { posting } of gone) skip.run(posting);
        counts.seen -= gone.length; withheld.count += gone.length;
        return gone.map(({ company }) => company);
      }
      // Deletions come first: they make room for the rest. A run that counted a deleted posting remembers it.
      const forget = db.prepare(`UPDATE justup_ingest_runs AS r SET expired=expired+(SELECT count(*) FROM sweep_step t CROSS JOIN justup_jobs j ON j.id=t.id
          WHERE j.first_seen_at>=r.started_at-${SOURCE_WINDOW_MS} AND j.first_listed_at<=r.finished_at AND ((j.active=1 AND j.reserved=0) OR j.closed_observed_at>$last))
        WHERE r.status='succeeded' AND r.finished_at>=$since AND r.started_at-${SOURCE_WINDOW_MS}<$cutoff`);
      yield* eachPosting('sweep_expired', () => { forget.run({ last, since, cutoff }); dropStepRows(db); db.exec('DELETE FROM justup_jobs WHERE id IN (SELECT id FROM sweep_step)'); });
      yield* eachPosting('sweep_off', () => {
        dropStepRows(db);
        db.exec(`UPDATE justup_jobs SET listed=0 WHERE listed=1 AND id IN (SELECT id FROM sweep_step);
          UPDATE justup_jobs SET active=c.active,reserved=c.reserved,closed_observed_at=c.observed_at
            FROM swept_closures c WHERE justup_jobs.id=c.id AND c.id IN (SELECT id FROM sweep_step) AND (justup_jobs.active<>c.active OR justup_jobs.reserved<>c.reserved);`);
      });
      const addCompanies = db.prepare(`INSERT INTO justup_companies(id,name,slug,newest_posting_at) SELECT id,name,slug,newest_posting_at FROM swept_companies WHERE rowid>? AND rowid<=?
          AND id NOT IN (SELECT id FROM justup_removals WHERE kind='company')
        ON CONFLICT(id) DO UPDATE SET name=excluded.name,slug=excluded.slug,newest_posting_at=max(newest_posting_at,excluded.newest_posting_at)`);
      yield* inSteps(count('swept_companies'), adding((from, to) => addCompanies.run(from, to)));
      yield* inSteps(companyIdentities.length, adding((from, to) => recordCompanyIdentities(db, companyIdentities.slice(from, to).filter(({ companyId }) => !isRemoved({ company: companyId })), verifiedAt)));
      const addPostings = db.prepare(`INSERT INTO justup_jobs(id,company_id,first_seen_at,active,reserved,listed,closed_observed_at,first_listed_at,data_json)
        SELECT s.id,s.company_id,s.first_seen_at,1,0,1,NULL,CAST(? AS INTEGER),s.data_json FROM sweep_step t CROSS JOIN swept_jobs s ON s.id=t.id
        WHERE true ON CONFLICT(id) DO UPDATE SET company_id=excluded.company_id,active=1,reserved=0,listed=1,closed_observed_at=NULL,data_json=excluded.data_json`);
      yield* eachPosting('sweep_changes', adding(() => { const removed = skipRemoved(); addPostings.run(verifiedAt); writeSearchRows?.(); if (removed.length) dateCompanies(db, removed); }));
      if (baseline) {
        const restamp = db.prepare('UPDATE justup_jobs SET first_listed_at=? WHERE id IN (SELECT id FROM sweep_step)');
        yield* eachPosting('sweep_restamped', () => restamp.run(verifiedAt));
      }
      if (!rebuild) {
        db.exec(`CREATE TEMP TABLE sweep_unused AS ${UNUSED_SETS}`);
        const dropSets = db.prepare('DELETE FROM justup_value_sets WHERE id IN (SELECT id FROM sweep_unused WHERE rowid>? AND rowid<=?)');
        yield* inSteps(count('sweep_unused'), (from, to) => dropSets.run(from, to));
      }
      const generation = randomUUID();
      step(() => {
        if (rebuild) {
          swapSearchTables(db, build);
          if (one('SELECT count(*) AS n FROM justup_removals').n !== removalsBeforeBuild) {
            removeFeedRows(db, db.prepare('SELECT f.* FROM justup_job_feed f WHERE NOT EXISTS(SELECT 1 FROM justup_jobs j WHERE j.id=f.id AND j.listed=1)').all());
          }
        } else {
          if (searchRules(db).version !== SEARCH_RULES) throw problem('stale_import', 409, 'The search rules changed.');
          // No build outlives the commit of another sweep: what an unfinished one left can go.
          db.exec('UPDATE justup_search_rules SET building=NULL WHERE building IS NOT NULL');
        }
        updateCatalogue(db);
        db.prepare(`INSERT INTO justup_ingest_runs(generation,status,started_at,finished_at,newest_source_at,found,seen,new,updated,closed,failed,companies_unread,unknown_places,removed,answer_ms_median,answer_ms_max,drop_accepted,baseline)
          VALUES (?,'succeeded',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(generation, startedAt, verifiedAt,
          newestSourceAt == null ? null : Math.min(verifiedAt, newestSourceAt), found, counts.seen, counts.new, counts.updated, counts.closed, counts.failed, companiesUnread, unknownPlaces.size, withheld.count, answerMs?.median ?? null, answerMs?.max ?? null, acceptedDrop && dropNeeded ? 1 : 0, baseline ? 1 : 0);
        db.prepare('DELETE FROM justup_ingest_runs WHERE finished_at < ?').run(verifiedAt - RUN_RETENTION_MS);
      });
      // The sweep is committed. Tables left here only take space, and the next sweep drops them.
      try { dropLeftovers(db, (work) => transaction(db, work)); } catch { /* See above. */ }
      return { generation, ...counts, withdrawn, removed: withheld.count, rebuilt: rebuild, unknownPlaces: [...unknownPlaces] };
    }
    const commit = (options) => finish(write(options));
    return { stage, close, absentOpen, absence, oldestStaged, unidentifiedCompanies, rebuildsSearch, rebuildSearch, write, commit, discard };
  }
  // One complete sweep given as a single value. A malformed record rejects it.
  function importSnapshot(snapshot) {
    if (snapshot?.schemaVersion !== 1 || !Array.isArray(snapshot.jobs) || !Array.isArray(snapshot.observations ?? [])) throw problem('invalid_import');
    const sweep = beginSweep(timestamp(snapshot.snapshotAt));
    try {
      if (sweep.stage(snapshot.jobs).added !== snapshot.jobs.length) throw problem('invalid_import');
      sweep.close(snapshot.observations ?? []);
      return sweep.commit({ verifiedAt: timestamp(snapshot.verifiedAt), found: snapshot.found, companyIdentities: snapshot.companyIdentities });
    } finally { sweep.discard(); }
  }
  // Merge the title index once a UTC day, in short steps. Yields the milliseconds
  // each held the write lock, and returns whether it merged. A merge that stops
  // halfway goes on after the next sweep.
  function* compactSearch(options) {
    const last = latestSweep(), day = last && Math.floor(last.finished_at / DAY_MS);
    if (!last || searchRules(db).merged_on === day) return false;
    yield* mergeTitles(db, options);
    db.prepare('UPDATE justup_search_rules SET merged_on=?').run(day);
    return true;
  }
  // A failed run, with the source's count for the window when the source reported one.
  function recordFailedRun({ startedAt, finishedAt, error, found = null, answerMs = null }) {
    if (!Number.isSafeInteger(startedAt) || !Number.isSafeInteger(finishedAt) || finishedAt < startedAt
        || typeof error !== 'string' || !RUN_ERROR.test(error)
        || (found !== null && (!Number.isSafeInteger(found) || found < 0))) throw problem('invalid_input');
    transaction(db, () => db.prepare(`INSERT INTO justup_ingest_runs(status,started_at,finished_at,found,error,answer_ms_median,answer_ms_max)
      VALUES ('failed',?,?,?,?,?,?)`).run(startedAt, finishedAt, found, error, answerMs?.median ?? null, answerMs?.max ?? null));
  }
  // Repeats a removal in a restored database, which may never have held the posting.
  const replayDeletion = Object.fromEntries(REMOVAL_KINDS.map((kind) => [kind, (id, at, postings = []) => {
    removeForGood(db, kind, id, at, [...new Set([...postings, ...storedPostings(db, kind, id)])]);
  }]));
  return { replayDeletion, db, transaction: (fn) => transaction(db, fn), latestSweep, latestRun, beginSweep, importSnapshot, compactSearch, recordFailedRun, truncateLog: () => truncateLog(db), close: () => db.close() };
}
