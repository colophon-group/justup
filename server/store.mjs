// Application SQLite storage and the job sweep write boundary. Read when changing
// the sweep format, migrations or freshness/source-identity rules.
import { lstatSync, chmodSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { initializeCatalogue, updateCatalogue } from './catalogue.mjs';
import { initializeCompanyIdentities,validateCompanyIdentities,recordCompanyIdentities } from './company-identities.mjs';
import { initializeRequestedCompanies } from './requested-companies.mjs';
import { buildSearchTables, dropLeftovers, dropSearchStages, initializeJobSearch, mergeTitles, searchRules, SEARCH_RULES, stageSearchChanges, swapSearchTables } from './job-search.mjs';
import { MAX_POSTING_TAGS, postingLanguageTags } from './language-tags.mjs';

import { SCHEMA_VERSION, assertCurrentSchema } from './schema.mjs';
export { SCHEMA_VERSION } from './schema.mjs';
export const DAY_MS = 86_400_000;
export const SOURCE_WINDOW_MS = 14 * DAY_MS;
// Postings are kept from UTC midnight this many days ago, so 14 whole UTC days
// can always be counted; the feed itself shows only the source window.
export const POSTING_RETENTION_DAYS = 16;
export const RUN_RETENTION_MS = 30 * DAY_MS;
export const MAX_BODY_BYTES = 512 * 1024;
export const MAX_SWEEP_JOBS = 200_000;
export const BODY_ERRORS = Object.freeze(['body_unavailable', 'body_missing', 'body_too_large', 'body_invalid_utf8', 'body_invalid_html', 'body_invalid_source']);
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
    db.exec('ROLLBACK');
    throw error;
  }
}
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
/** The employment types a job can carry. The browser has a translated label for each. */
export const EMPLOYMENT_TYPES = new Set(['full_time', 'part_time', 'contract', 'temporary', 'volunteer', 'full_or_part']);
const EVIDENCE = Object.freeze({ source: 'jobseek_public', normalizationVersion: 1 });
const UNDESCRIBED = JSON.stringify({ ...EVIDENCE, bodyFetchedAt: null, bodyUrl: null, bodySha256: null, textSha256: null,
  bodyBytes: 0, truncated: false, aiEligible: false, bodyError: null });
function checkedEvidence(evidence) {
  if (evidence?.source !== EVIDENCE.source || evidence.normalizationVersion !== EVIDENCE.normalizationVersion) throw problem('invalid_import');
  return evidence;
}
// The listing fields of one swept record. Observation times are returned
// beside the stored JSON, so an unchanged posting has unchanged JSON.
function normalizedListing(raw, startedAt) {
  if (!raw || raw.active !== true || raw.reserved !== false || raw.hasContent !== true) throw problem('invalid_import');
  const first = timestamp(raw.firstObserved), observedAt = timestamp(checkedEvidence(raw.evidence).metadataFetchedAt);
  if (first > startedAt || first < startedAt - SOURCE_WINDOW_MS || observedAt < startedAt) throw problem('invalid_import');
  if (!Array.isArray(raw.locations) || raw.locations.length > 64) throw problem('invalid_import');
  // Stored tags are canonical, so they match canonical selections exactly.
  const locales = postingLanguageTags(strings(raw.locales, MAX_POSTING_TAGS));
  const listing = {
    id: string(raw.id, 128), companyId: string(raw.companyId, 128), companyName: string(raw.companyName),
    companySlug: string(raw.companySlug, 200, true), title: string(raw.title, 1000), sourceUrl: url(raw.sourceUrl),
    firstObserved: new Date(first).toISOString(),
    locales, locations: raw.locations.map((l) => ({ id: string(l.id, 200, true), name: string(l.name, 200, true),
      workplace: ['onsite', 'remote', 'hybrid'].includes(l.workplace) ? l.workplace : null,
      geoType: string(l.geoType, 100, true) })), employmentTypes: strings(raw.employmentTypes).filter((t) => EMPLOYMENT_TYPES.has(t)),
    seniority: raw.seniority == null ? null : { id: string(raw.seniority.id, 100, true), name: string(raw.seniority.name, 200, true) },
    occupation: raw.occupation == null ? null : { id: string(raw.occupation.id, 100), name: string(raw.occupation.name, 200) },
    salary: raw.salary == null ? null : { min: number(raw.salary.min), max: number(raw.salary.max), currency: string(raw.salary.currency, 10, true), period: string(raw.salary.period, 30, true) },
    experience: { min: number(raw.experience?.min), max: raw.experience?.max === 99 ? null : number(raw.experience?.max), openEnded: raw.experience?.openEnded === true || raw.experience?.max === 99 },
  };
  // A source clock ahead of ours cannot make a record newer than its observation.
  const sourceAt = Math.max(first, raw.lastObserved == null ? 0 : Math.min(timestamp(raw.lastObserved), observedAt));
  return { id: listing.id, companyId: listing.companyId, first, sourceAt, observedAt, json: boundedJson(listing, 16_384) };
}
// One description observation, or null when the record carries none.
function normalizedDescription({ bodyText: rawText = null, evidence }, startedAt) {
  checkedEvidence(evidence);
  const text = rawText == null ? null : (string(rawText, MAX_BODY_BYTES), rawText);
  if (text && Buffer.byteLength(text) > MAX_BODY_BYTES) throw problem('invalid_import');
  const textHash = text ? createHash('sha256').update(text).digest('hex') : null;
  if (evidence.textSha256 !== textHash || !Number.isInteger(evidence.bodyBytes)
      || evidence.bodyBytes < 0 || evidence.bodyBytes > MAX_BODY_BYTES || typeof evidence.truncated !== 'boolean'
      || (evidence.truncated && text != null)
      || (evidence.bodyError != null && !BODY_ERRORS.includes(evidence.bodyError))
      || (evidence.bodySha256 != null && !/^[a-f0-9]{64}$/.test(evidence.bodySha256))) throw problem('invalid_import');
  const fetchedAt = evidence.bodyFetchedAt == null ? null : timestamp(evidence.bodyFetchedAt);
  if (fetchedAt != null && fetchedAt < startedAt) throw problem('invalid_import');
  if (fetchedAt == null && evidence.bodyError == null && text == null) return null;
  const json = boundedJson({ ...EVIDENCE, bodyFetchedAt: fetchedAt == null ? null : new Date(fetchedAt).toISOString(),
    bodyUrl: evidence.bodyUrl == null ? null : url(evidence.bodyUrl), bodySha256: evidence.bodySha256 ?? null, textSha256: textHash,
    bodyBytes: evidence.bodyBytes, truncated: evidence.truncated, aiEligible: Boolean(text && [...text].length >= 200 && fetchedAt != null),
    bodyError: evidence.bodyError ?? null }, 16_384);
  return { json, text, textHash, observedAt: fetchedAt ?? startedAt, failed: evidence.bodyError != null };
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
// Whether `part` of `total` is too large to be ordinary change: at least 25 and more than a fifth.
export const largeShare = (part, total) => part >= 25 && part > total * 0.2;
// A sweep is staged in this connection's temporary database: a file SQLite
// deletes when the connection closes. It takes no lock on the application
// database, adds nothing to its WAL, and keeps memory independent of the window.
const DROP_STAGES = ['swept_jobs', 'swept_descriptions', 'swept_closures', 'swept_companies', 'sweep_changes', 'sweep_withdrawn']
  .map((name) => `DROP TABLE IF EXISTS temp.${name};`).join('');

export function openStore(path = ':memory:', { sharedState = false } = {}) {
  const mode = sharedState ? 0o660 : 0o600;
  const sidecars = [`${path}-wal`, `${path}-shm`];
  if (path !== ':memory:') {
    const directory = lstatSync(dirname(resolve(path)));
    if (!directory.isDirectory() || directory.isSymbolicLink()
        || (sharedState && ((directory.mode & 0o7777) !== 0o2770 || process.umask() !== 0o007))) throw new Error('Shared application storage requires a setgid 02770 directory and umask 0007.');
    for (const file of [path, ...sidecars]) applyStorageMode(file, mode, true);
  }
  const db = new DatabaseSync(path);
  try {
    if (path !== ':memory:') applyStorageMode(path, mode);
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA max_page_count = 262144; PRAGMA journal_size_limit = 67108864;');
    if (path !== ':memory:') for (const file of sidecars) applyStorageMode(file, mode, true);
    assertCurrentSchema(db, { allowEmpty: true });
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
      CHECK ((status = 'succeeded') = (generation IS NOT NULL AND error IS NULL))
    ) STRICT;
    CREATE INDEX IF NOT EXISTS justup_ingest_runs_succeeded ON justup_ingest_runs(id) WHERE status = 'succeeded';
    CREATE TABLE IF NOT EXISTS justup_jobs (
      id TEXT PRIMARY KEY, company_id TEXT NOT NULL, first_seen_at INTEGER NOT NULL,
      active INTEGER NOT NULL CHECK (active IN (0,1)), reserved INTEGER NOT NULL CHECK (reserved IN (0,1)),
      -- 1 while the last successful sweep returned the posting; only such a job is shown.
      listed INTEGER NOT NULL CHECK (listed IN (0,1)), closed_observed_at INTEGER, evidence_hash TEXT,
      data_json TEXT NOT NULL, body_text TEXT,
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
  initializeRequestedCompanies(db);
  initializeCatalogue(db);
  const latestSweep = () => db.prepare("SELECT * FROM justup_ingest_runs WHERE status='succeeded' ORDER BY id DESC LIMIT 1").get() ?? null;
  const latestRun = () => db.prepare('SELECT * FROM justup_ingest_runs ORDER BY id DESC LIMIT 1').get() ?? null;
  // One sweep of the source window: stage records as they arrive, then commit
  // the difference to the stored window. Nothing is visible before the commit.
  const discard = () => { db.exec(DROP_STAGES); dropSearchStages(db); };
  // A new sweep replaces an unfinished one of the same store.
  function beginSweep(startedAt) {
    if (!Number.isSafeInteger(startedAt)) throw problem('invalid_import');
    discard();
    db.exec(`CREATE TEMP TABLE swept_jobs (position INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, company_id TEXT NOT NULL,
        first_seen_at INTEGER NOT NULL, source_at INTEGER NOT NULL, asset_locale TEXT, data_json TEXT NOT NULL) STRICT;
      CREATE TEMP TABLE swept_descriptions (id TEXT PRIMARY KEY, evidence_hash TEXT, evidence_json TEXT NOT NULL,
        failed INTEGER NOT NULL, body_text TEXT) STRICT;
      CREATE TEMP TABLE swept_closures (id TEXT PRIMARY KEY, active INTEGER NOT NULL, reserved INTEGER NOT NULL, observed_at INTEGER NOT NULL) STRICT;`);
    const windowStart = startedAt - SOURCE_WINDOW_MS;
    let staged = 0, observedThrough = startedAt, build = null;
    const addJob = db.prepare(`INSERT INTO swept_jobs(id,company_id,first_seen_at,source_at,asset_locale,data_json)
      VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`);
    const addDescription = db.prepare('INSERT INTO swept_descriptions(id,evidence_hash,evidence_json,failed,body_text) VALUES(?,?,?,?,?)');
    const addClosure = db.prepare('INSERT INTO swept_closures(id,active,reserved,observed_at) VALUES(?,?,?,?)');
    const stagedJob = db.prepare('SELECT 1 FROM swept_jobs WHERE id=?');
    const absent = db.prepare(`SELECT id FROM justup_jobs j WHERE id>? AND active=1 AND reserved=0 AND first_seen_at>=?
      AND NOT EXISTS(SELECT 1 FROM swept_jobs s WHERE s.id=j.id) ORDER BY id LIMIT ?`);
    // A deferred transaction over temporary tables takes no lock on the application database.
    const stageAll = (work) => transaction(db, work, 'DEFERRED');
    // Stage open listings. A record staged before is ignored; a malformed one
    // is withheld and counted, so it cannot reject the sweep.
    function stage(records) {
      let added = 0, rejected = 0;
      build = null;
      stageAll(() => {
        for (const raw of records) {
          let job;
          try { job = normalizedListing(raw, startedAt); } catch { rejected++; continue; }
          if (!addJob.run(job.id, job.companyId, job.first, job.sourceAt, raw.assetLocale ?? null, job.json).changes) continue;
          observedThrough = Math.max(observedThrough, job.observedAt);
          added++;
        }
      });
      staged += added;
      if (staged > MAX_SWEEP_JOBS) throw problem('sweep_too_large');
      return { added, rejected };
    }
    // Stage one description observation of a staged job.
    function describe(id, record) {
      const description = normalizedDescription(record, startedAt);
      if (!description) return;
      build = null;
      addDescription.run(id, description.textHash, description.json, description.failed ? 1 : 0, description.text);
      observedThrough = Math.max(observedThrough, description.observedAt);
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
    // The listed postings of the window, and how many of them the commit would
    // withdraw without a closure: `missing` are not staged, `redated` are staged
    // with another discovery time and therefore withheld.
    const absence = () => ({ ...db.prepare(`SELECT count(*) AS listed,
      count(*) FILTER (WHERE s.id IS NULL AND NOT EXISTS(SELECT 1 FROM swept_closures c WHERE c.id=j.id)) AS missing,
      count(*) FILTER (WHERE s.first_seen_at<>j.first_seen_at) AS redated
      FROM justup_jobs j LEFT JOIN swept_jobs s ON s.id=j.id WHERE j.listed=1 AND j.first_seen_at>=?`).get(windowStart) });
    // Every staged company in sweep order, and whether its official host is recorded.
    const companies = () => db.prepare(`SELECT company_id AS companyId,
      EXISTS(SELECT 1 FROM justup_company_aliases a WHERE a.source_company_id=s.company_id) AS identified
      FROM swept_jobs s GROUP BY company_id ORDER BY min(position)`).all().map((row) => ({ companyId: row.companyId, identified: row.identified === 1 }));
    // Staged jobs that need a description: none was read, or it was missing
    // when last asked before `missingBefore`.
    function undescribed({ missingBefore, limit }) {
      const from = `FROM swept_jobs s LEFT JOIN justup_jobs j ON j.id=s.id WHERE json_extract(j.data_json,'$.evidence.bodyFetchedAt') IS NULL
        OR (json_extract(j.data_json,'$.evidence.bodyError') IS 'body_missing' AND json_extract(j.data_json,'$.evidence.bodyFetchedAt')<?)`;
      const before = new Date(missingBefore).toISOString();
      return { total: db.prepare(`SELECT count(*) AS n ${from}`).get(before).n,
        jobs: db.prepare(`SELECT s.id,s.asset_locale AS assetLocale ${from} ORDER BY s.position LIMIT ?`).all(before, limit) };
    }
    const rebuildsSearch = () => searchRules(db).version !== SEARCH_RULES;
    // Write every search row anew when other rules wrote the stored ones, in
    // batches. Yields the milliseconds each held the write lock, so the caller
    // can let other writers in. Nothing is visible before the commit.
    function* rebuildSearch({ batch } = {}) {
      if (build === null && rebuildsSearch()) build = yield* buildSearchTables(db, { transact: (work) => transaction(db, work), stage: stageAll, batch });
    }
    // Write only what differs from the stored window. The comparison runs
    // before the transaction, so the write lock is held for the changes alone.
    // A source that answers with a fraction of its postings must not hide the
    // rest, so a large absence is refused unless `acceptDrop` is set.
    function commit({ verifiedAt, found = null, companyIdentities: identities = [], acceptDrop = false }) {
      if (!Number.isSafeInteger(verifiedAt) || verifiedAt < observedThrough || verifiedAt > Date.now() + 60_000
          || (found != null && (!Number.isSafeInteger(found) || found < 0))) throw problem('invalid_import');
      const companyIdentities = validateCompanyIdentities(identities);
      const { listed, missing, redated } = absence(), withdrawn = missing + redated;
      if (!acceptDrop && largeShare(withdrawn, listed)) throw problem('sweep_incomplete', 409, 'The sweep misses too many listed postings.');
      db.exec(`-- Source discovery time is immutable: a record that changes it is withheld.
        CREATE TEMP TABLE sweep_changes AS SELECT s.id AS id, j.id IS NULL AS added,
            j.id IS NOT NULL AND (j.active=0 OR j.reserved=1 OR json_remove(j.data_json,'$.evidence')<>s.data_json
              OR (d.id IS NOT NULL AND d.evidence_hash IS NOT j.evidence_hash)) AS updated
          FROM swept_jobs s LEFT JOIN justup_jobs j ON j.id=s.id LEFT JOIN swept_descriptions d ON d.id=s.id
          WHERE j.id IS NULL OR (j.first_seen_at=s.first_seen_at AND (j.listed=0 OR d.id IS NOT NULL
            OR json_remove(j.data_json,'$.evidence')<>s.data_json));
        CREATE TEMP TABLE sweep_withdrawn AS SELECT j.id AS id FROM justup_jobs j WHERE j.listed=1
          AND NOT EXISTS(SELECT 1 FROM swept_jobs s WHERE s.id=j.id AND s.first_seen_at=j.first_seen_at);
        -- A company is named as in its newest posting.
        CREATE TEMP TABLE swept_companies AS SELECT company_id AS id, first_seen_at AS newest_posting_at,
            json_extract(data_json,'$.companyName') AS name, json_extract(data_json,'$.companySlug') AS slug
          FROM (SELECT *, row_number() OVER (PARTITION BY company_id ORDER BY first_seen_at DESC, id) AS newest FROM swept_jobs) WHERE newest=1;`);
      const one = (sql) => db.prepare(sql).get();
      const conflicts = one('SELECT count(*) AS n FROM swept_jobs s JOIN justup_jobs j ON j.id=s.id WHERE j.first_seen_at<>s.first_seen_at').n;
      const newestSourceAt = one('SELECT max(source_at) AS at FROM swept_jobs').at;
      const changes = one('SELECT count(*) FILTER (WHERE added) AS added, count(*) FILTER (WHERE updated) AS updated FROM sweep_changes');
      const rebuild = rebuildsSearch();
      if (rebuild) for (const _ of rebuildSearch()); // Builds what the caller has not.
      const writeSearchChanges = rebuild ? () => swapSearchTables(db, build) : stageAll(() => stageSearchChanges(db));
      const generation = randomUUID();
      const result = transaction(db, () => {
        // Sweeps are serial: one that overlaps a committed sweep compared
        // itself with an older window and may hold older observations.
        if (latestSweep()?.finished_at > startedAt) throw problem('stale_import', 409, 'A newer sweep is already present.');
        const counts = { seen: staged - conflicts, new: changes.added, updated: changes.updated,
          closed: one('SELECT count(*) AS n FROM swept_closures c JOIN justup_jobs j ON j.id=c.id WHERE j.active=1 AND j.reserved=0').n,
          failed: conflicts + one('SELECT count(*) AS n FROM swept_descriptions WHERE failed=1').n };
        db.prepare(`INSERT INTO justup_jobs(id,company_id,first_seen_at,active,reserved,listed,closed_observed_at,evidence_hash,data_json,body_text)
          SELECT s.id,s.company_id,s.first_seen_at,1,0,1,NULL, iif(d.id IS NULL,j.evidence_hash,d.evidence_hash),
            json_set(s.data_json,'$.evidence',json(coalesce(d.evidence_json,json_extract(j.data_json,'$.evidence'),?))),
            iif(d.id IS NULL,j.body_text,d.body_text)
          FROM sweep_changes c JOIN swept_jobs s ON s.id=c.id LEFT JOIN justup_jobs j ON j.id=s.id LEFT JOIN swept_descriptions d ON d.id=s.id
          WHERE true ON CONFLICT(id) DO UPDATE SET company_id=excluded.company_id,active=1,reserved=0,listed=1,closed_observed_at=NULL,
            evidence_hash=excluded.evidence_hash,data_json=excluded.data_json,body_text=excluded.body_text`).run(UNDESCRIBED);
        db.exec(`UPDATE justup_jobs SET listed=0 WHERE id IN (SELECT id FROM sweep_withdrawn);
          UPDATE justup_jobs SET active=c.active,reserved=c.reserved,closed_observed_at=iif(c.active=1,NULL,c.observed_at)
            FROM swept_closures c WHERE justup_jobs.id=c.id AND (justup_jobs.active<>c.active OR justup_jobs.reserved<>c.reserved);
          INSERT INTO justup_companies(id,name,slug,newest_posting_at) SELECT id,name,slug,newest_posting_at FROM swept_companies
            WHERE true ON CONFLICT(id) DO UPDATE SET name=excluded.name,slug=excluded.slug,newest_posting_at=max(newest_posting_at,excluded.newest_posting_at)
            WHERE name<>excluded.name OR slug IS NOT excluded.slug OR newest_posting_at<excluded.newest_posting_at;`);
        writeSearchChanges();
        recordCompanyIdentities(db, companyIdentities, verifiedAt);
        updateCatalogue(db);
        db.prepare(`INSERT INTO justup_ingest_runs(generation,status,started_at,finished_at,newest_source_at,found,seen,new,updated,closed,failed)
          VALUES (?,'succeeded',?,?,?,?,?,?,?,?,?)`).run(generation, startedAt, verifiedAt,
          newestSourceAt == null ? null : Math.min(verifiedAt, newestSourceAt), found, counts.seen, counts.new, counts.updated, counts.closed, counts.failed);
        db.prepare('DELETE FROM justup_ingest_runs WHERE finished_at < ?').run(verifiedAt - RUN_RETENTION_MS);
        // A posting older than the window cannot be listed again: its discovery time never changes.
        db.prepare('DELETE FROM justup_jobs WHERE first_seen_at < ?').run((Math.floor(startedAt / DAY_MS) - POSTING_RETENTION_DAYS) * DAY_MS);
        return { generation, ...counts, withdrawn, rebuilt: rebuild };
      });
      // The sweep is committed. Tables left here only take space, and the next sweep drops them.
      try { dropLeftovers(db, (work) => transaction(db, work)); } catch { /* See above. */ }
      return result;
    }
    return { stage, describe, close, absentOpen, absence, companies, undescribed, rebuildsSearch, rebuildSearch, commit, discard };
  }
  // One complete sweep given as a single value. A malformed record rejects it.
  function importSnapshot(snapshot) {
    if (snapshot?.schemaVersion !== 1 || !Array.isArray(snapshot.jobs) || !Array.isArray(snapshot.observations ?? [])) throw problem('invalid_import');
    const sweep = beginSweep(timestamp(snapshot.snapshotAt));
    try {
      if (sweep.stage(snapshot.jobs).added !== snapshot.jobs.length) throw problem('invalid_import');
      for (const job of snapshot.jobs) sweep.describe(job.id, job);
      sweep.close(snapshot.observations ?? []);
      return sweep.commit({ verifiedAt: timestamp(snapshot.verifiedAt), found: snapshot.found, companyIdentities: snapshot.companyIdentities });
    } finally { sweep.discard(); }
  }
  // Merge the title index once a UTC day, in steps. Yields the milliseconds each
  // step took. A merge that stops halfway goes on after the next sweep.
  function* compactSearch(options) {
    const last = latestSweep(), day = last && Math.floor(last.finished_at / DAY_MS);
    if (!last || searchRules(db).merged_on === day) return;
    yield* mergeTitles(db, options);
    db.prepare('UPDATE justup_search_rules SET merged_on=?').run(day);
  }
  // A failed run, with the source's count for the window when the source reported one.
  function recordFailedRun({ startedAt, finishedAt, error, found = null }) {
    if (!Number.isSafeInteger(startedAt) || !Number.isSafeInteger(finishedAt) || finishedAt < startedAt
        || typeof error !== 'string' || !RUN_ERROR.test(error)
        || (found !== null && (!Number.isSafeInteger(found) || found < 0))) throw problem('invalid_input');
    transaction(db, () => db.prepare(`INSERT INTO justup_ingest_runs(status,started_at,finished_at,found,error)
      VALUES ('failed',?,?,?,?)`).run(startedAt, finishedAt, found, error));
  }
  return { db, transaction: (fn) => transaction(db, fn), latestSweep, latestRun, beginSweep, importSnapshot, compactSearch, recordFailedRun, close: () => db.close() };
}
