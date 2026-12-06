// Application SQLite storage and the job sweep write boundary. Read when changing
// the sweep format, migrations or freshness/source-identity rules.
import { lstatSync, chmodSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { initializeCompanyIdentities,validateCompanyIdentities,recordCompanyIdentities } from './company-identities.mjs';

import { SCHEMA_VERSION, assertCurrentSchema } from './schema.mjs';
export { SCHEMA_VERSION } from './schema.mjs';
export const DAY_MS = 86_400_000;
export const SOURCE_WINDOW_MS = 14 * DAY_MS;
export const RETENTION_MS = 30 * DAY_MS;
export const MAX_BODY_BYTES = 512 * 1024;
export const MAX_SWEEP_JOBS = 200_000;
export const BODY_ERRORS = Object.freeze(['body_unavailable', 'body_missing', 'body_too_large', 'body_invalid_utf8', 'body_invalid_html', 'body_invalid_source']);
const BODY_FIELDS = ['bodyFetchedAt', 'bodyUrl', 'bodySha256', 'textSha256', 'bodyBytes', 'truncated', 'aiEligible', 'bodyError'];
export function problem(code, status = 400, message = 'Invalid request.') {
  return Object.assign(new Error(message), { code, status });
}
export function transaction(db, work) {
  db.exec('BEGIN IMMEDIATE');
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
const EMPLOYMENT = new Set(['full_time', 'part_time', 'contract', 'temporary', 'volunteer', 'full_or_part']);
function normalizedJob(raw, snapshotAt, verifiedAt) {
  if (!raw || raw.active !== true || raw.reserved !== false || raw.hasContent !== true) throw problem('invalid_import');
  const first = timestamp(raw.firstObserved);
  if (first > snapshotAt || first < snapshotAt - SOURCE_WINDOW_MS) throw problem('invalid_import');
  // A source clock ahead of ours cannot make a record newer than its observation.
  const last = raw.lastObserved == null ? null : Math.min(timestamp(raw.lastObserved), verifiedAt);
  if (!Array.isArray(raw.locations) || raw.locations.length > 64) throw problem('invalid_import');
  const bodyText = raw.bodyText == null ? null : (string(raw.bodyText, MAX_BODY_BYTES), raw.bodyText);
  if (bodyText && Buffer.byteLength(bodyText) > MAX_BODY_BYTES) throw problem('invalid_import');
  const textHash = bodyText ? createHash('sha256').update(bodyText).digest('hex') : null;
  const evidence = raw.evidence;
  if (!evidence || evidence.source !== 'jobseek_public' || evidence.normalizationVersion !== 1
      || evidence.textSha256 !== textHash || !Number.isInteger(evidence.bodyBytes)
      || evidence.bodyBytes < 0 || evidence.bodyBytes > MAX_BODY_BYTES || typeof evidence.truncated !== 'boolean'
      || (evidence.truncated && bodyText != null)
      || (evidence.bodyError != null && !BODY_ERRORS.includes(evidence.bodyError))) throw problem('invalid_import');
  const metadataFetchedAt = timestamp(evidence.metadataFetchedAt);
  const bodyFetchedAt = evidence.bodyFetchedAt == null ? null : timestamp(evidence.bodyFetchedAt);
  // Every record of a sweep is observed during that sweep.
  if (metadataFetchedAt < snapshotAt || metadataFetchedAt > verifiedAt
      || (bodyFetchedAt != null && (bodyFetchedAt < snapshotAt || bodyFetchedAt > verifiedAt))) throw problem('invalid_import');
  if (evidence.bodySha256 != null && !/^[a-f0-9]{64}$/.test(evidence.bodySha256)) throw problem('invalid_import');
  const locales = strings(raw.locales).filter((l) => l !== '_none');
  const employmentTypes = strings(raw.employmentTypes).filter((t) => EMPLOYMENT.has(t));
  const job = {
    id: string(raw.id, 128), companyId: string(raw.companyId, 128), companyName: string(raw.companyName),
    companySlug: string(raw.companySlug, 200, true), title: string(raw.title, 1000), sourceUrl: url(raw.sourceUrl),
    firstObserved: new Date(first).toISOString(), lastObserved: last == null ? null : new Date(last).toISOString(),
    locales, locations: raw.locations.map((l) => ({ id: string(l.id, 200, true), name: string(l.name, 200, true),
      workplace: ['onsite', 'remote', 'hybrid'].includes(l.workplace) ? l.workplace : null,
      geoType: string(l.geoType, 100, true) })), employmentTypes,
    seniority: raw.seniority == null ? null : { id: string(raw.seniority.id, 100, true), name: string(raw.seniority.name, 200, true) },
    occupation: raw.occupation == null ? null : { id: string(raw.occupation.id, 100), name: string(raw.occupation.name, 200) },
    salary: raw.salary == null ? null : { min: number(raw.salary.min), max: number(raw.salary.max), currency: string(raw.salary.currency, 10, true), period: string(raw.salary.period, 30, true) },
    experience: { min: number(raw.experience?.min), max: raw.experience?.max === 99 ? null : number(raw.experience?.max), openEnded: raw.experience?.openEnded === true || raw.experience?.max === 99 },
    evidence: { source: 'jobseek_public', metadataFetchedAt: new Date(metadataFetchedAt).toISOString(),
      bodyFetchedAt: bodyFetchedAt == null ? null : new Date(bodyFetchedAt).toISOString(), bodyUrl: evidence.bodyUrl == null ? null : url(evidence.bodyUrl),
      bodySha256: evidence.bodySha256 ?? null, textSha256: textHash, normalizationVersion: 1,
      bodyBytes: evidence.bodyBytes, truncated: evidence.truncated, aiEligible: Boolean(bodyText && [...bodyText].length >= 200 && bodyFetchedAt != null),
      bodyError: evidence.bodyError ?? null },
  };
  // A record without a body observation or body error keeps the stored description.
  const bodyObserved = bodyFetchedAt != null || job.evidence.bodyError != null || bodyText != null;
  return { job, first, last, bodyText, textHash, bodyObserved };
}
// Whether a record passes the sweep validation, so one malformed source
// document is withheld instead of rejecting the whole sweep.
export function admissibleJob(raw, snapshotAt, verifiedAt) {
  try { normalizedJob(raw, snapshotAt, verifiedAt); return true; } catch { return false; }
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
const metadata = (job) => JSON.stringify({ ...job, evidence: undefined });
const RUN_ERROR = /^[a-z][a-z0-9_]{0,63}$/u;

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
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA max_page_count = 262144;');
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
      origin_policy TEXT, origin_rejected_json TEXT,
      CHECK ((status = 'succeeded') = (generation IS NOT NULL AND error IS NULL)),
      CHECK ((origin_policy IS NULL) = (origin_rejected_json IS NULL))
    ) STRICT;
    CREATE INDEX IF NOT EXISTS justup_ingest_runs_succeeded ON justup_ingest_runs(id) WHERE status = 'succeeded';
    CREATE TABLE IF NOT EXISTS justup_jobs (
      id TEXT PRIMARY KEY, company_id TEXT NOT NULL, first_seen_at INTEGER NOT NULL,
      active INTEGER NOT NULL CHECK (active IN (0,1)), reserved INTEGER NOT NULL CHECK (reserved IN (0,1)),
      verified_at INTEGER NOT NULL, closed_observed_at INTEGER, evidence_hash TEXT,
      data_json TEXT NOT NULL, body_text TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS justup_jobs_order ON justup_jobs(first_seen_at DESC, id);
    CREATE INDEX IF NOT EXISTS justup_jobs_company ON justup_jobs(company_id);
    CREATE TABLE IF NOT EXISTS job_source_identities (
      id TEXT PRIMARY KEY, company_id TEXT NOT NULL, first_seen_at INTEGER NOT NULL,
      verified_at INTEGER NOT NULL, active INTEGER NOT NULL CHECK(active IN (0,1)),
      reserved INTEGER NOT NULL CHECK(reserved IN (0,1))
    ) STRICT;
    CREATE INDEX IF NOT EXISTS job_source_identities_company ON job_source_identities(company_id);
    PRAGMA user_version = ${SCHEMA_VERSION};
  `));
  // Retain source lifecycle independently from bounded bodies/metadata, including
  // when reopening a database with the earlier identity-only additive schema.
  const identityColumns = new Set(db.prepare('PRAGMA table_info(job_source_identities)').all().map((column) => column.name));
  for (const [name, definition] of [['verified_at','INTEGER NOT NULL DEFAULT 0'],['active','INTEGER NOT NULL DEFAULT 0 CHECK(active IN (0,1))'],['reserved','INTEGER NOT NULL DEFAULT 1 CHECK(reserved IN (0,1))']]) {
    if (!identityColumns.has(name)) db.exec(`ALTER TABLE job_source_identities ADD COLUMN ${name} ${definition}`);
  }
  db.exec(`INSERT OR IGNORE INTO job_source_identities(id,company_id,first_seen_at,verified_at,active,reserved)
    SELECT id,company_id,first_seen_at,verified_at,active,reserved FROM justup_jobs;
    UPDATE job_source_identities SET (verified_at,active,reserved)=(SELECT verified_at,active,reserved FROM justup_jobs WHERE id=job_source_identities.id)
      WHERE verified_at=0 AND EXISTS(SELECT 1 FROM justup_jobs WHERE id=job_source_identities.id);`);
  initializeCompanyIdentities(db);
  const latestSweep = () => db.prepare("SELECT * FROM justup_ingest_runs WHERE status='succeeded' ORDER BY id DESC LIMIT 1").get() ?? null;
  const latestRun = () => db.prepare('SELECT * FROM justup_ingest_runs ORDER BY id DESC LIMIT 1').get() ?? null;
  // What the ingest needs before it sweeps: open jobs to look up when absent,
  // jobs whose description needs no fetch (stored, final, or missing since
  // `missingBefore`), and companies with a known website.
  function ingestState({ windowStart, missingBefore }) {
    return {
      openIds: new Set(db.prepare('SELECT id FROM justup_jobs WHERE active=1 AND reserved=0 AND first_seen_at>=?').all(windowStart).map(r => r.id)),
      describedIds: new Set(db.prepare(`SELECT id FROM justup_jobs WHERE json_extract(data_json,'$.evidence.bodyFetchedAt') IS NOT NULL
        AND NOT (json_extract(data_json,'$.evidence.bodyError') IS 'body_missing' AND json_extract(data_json,'$.evidence.bodyFetchedAt')<?)`)
        .all(new Date(missingBefore).toISOString()).map(r => r.id)),
      identifiedCompanies: new Set(db.prepare('SELECT source_company_id FROM justup_company_aliases').all().map(r => r.source_company_id)),
    };
  }
  // One complete sweep of the source window. Everything commits together or not at all.
  function importSnapshot(snapshot) {
    if (!snapshot || snapshot.schemaVersion !== 1 || !Array.isArray(snapshot.jobs) || snapshot.jobs.length > MAX_SWEEP_JOBS
        || !Array.isArray(snapshot.observations ?? []) || (snapshot.observations ?? []).length > MAX_SWEEP_JOBS
        || (snapshot.found != null && (!Number.isSafeInteger(snapshot.found) || snapshot.found < 0))) throw problem('invalid_import');
    const origin = snapshot.origin;
    // A run that applied origin admission records its rule version and the postings rejected per reason.
    if (origin !== undefined && (!origin || typeof origin.policyVersion !== 'string' || !/^[a-z0-9-]{1,64}$/u.test(origin.policyVersion)
        || !origin.rejected || typeof origin.rejected !== 'object' || Object.keys(origin.rejected).length > 8
        || Object.entries(origin.rejected).some(([reason, count]) => !/^[a-z_]{1,32}$/u.test(reason) || !Number.isSafeInteger(count) || count < 0))) {
      throw problem('invalid_import');
    }
    const snapshotAt = timestamp(snapshot.snapshotAt), verifiedAt = timestamp(snapshot.verifiedAt);
    if (verifiedAt < snapshotAt || verifiedAt > Date.now() + 60_000) throw problem('invalid_import');
    const jobs = snapshot.jobs.map((r) => normalizedJob(r, snapshotAt, verifiedAt));
    const companyIdentities = validateCompanyIdentities(snapshot.companyIdentities);
    const ids = new Set(jobs.map((j) => j.job.id));
    if (ids.size !== jobs.length) throw problem('invalid_import');
    const observations = (snapshot.observations ?? []).map((o) => {
      if (o.active !== false && o.reserved !== true) throw problem('invalid_import');
      const id = string(o.id, 128), observedAt = timestamp(o.observedAt);
      if (ids.has(id) || observedAt < snapshotAt || observedAt > verifiedAt) throw problem('invalid_import');
      ids.add(id);
      return { id, active: o.active !== false, reserved: o.reserved === true, observedAt };
    });
    const newestSourceAt = Math.min(verifiedAt, jobs.reduce((newest, { first, last }) => Math.max(newest, first, last ?? 0), -1));
    const generation = randomUUID();
    return transaction(db, () => {
      const previous = latestSweep();
      if (previous && previous.finished_at > verifiedAt) throw problem('stale_import', 409, 'A newer sweep is already present.');
      const counts = { seen: 0, new: 0, updated: 0, closed: 0, failed: 0 };
      const identity = db.prepare('SELECT company_id,first_seen_at,verified_at FROM job_source_identities WHERE id=?');
      const stored = db.prepare('SELECT active,reserved,verified_at,data_json,body_text,evidence_hash FROM justup_jobs WHERE id=?');
      const rememberIdentity = db.prepare(`INSERT INTO job_source_identities(id,company_id,first_seen_at,verified_at,active,reserved) VALUES(?,?,?,?,1,0)
        ON CONFLICT(id) DO UPDATE SET company_id=excluded.company_id,verified_at=excluded.verified_at,active=1,reserved=0`);
      const upsert = db.prepare(`INSERT INTO justup_jobs (id, company_id, first_seen_at, active, reserved, verified_at, closed_observed_at, evidence_hash, data_json, body_text)
        VALUES (?, ?, ?, 1, 0, ?, NULL, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET
        company_id=excluded.company_id,active=1,reserved=0,verified_at=excluded.verified_at,closed_observed_at=NULL,
        evidence_hash=excluded.evidence_hash,data_json=excluded.data_json,body_text=excluded.body_text`);
      for (const { job, first, bodyText, textHash, bodyObserved } of jobs) {
        const known = identity.get(job.id);
        // Source discovery time is immutable: a record that changes it is
        // withheld and counted as failed. A changed company is the source's
        // correction and is applied.
        if (known && known.first_seen_at !== first) { counts.failed++; continue; }
        const observedAt = Date.parse(job.evidence.metadataFetchedAt);
        // An older observation never undoes newer lifecycle evidence.
        if (known && observedAt < known.verified_at) continue;
        if (job.evidence.bodyError) counts.failed++;
        const prior = stored.get(job.id);
        let evidenceHash = textHash, body = bodyText;
        if (prior) {
          const before = JSON.parse(prior.data_json);
          if (!bodyObserved) {
            for (const field of BODY_FIELDS) job.evidence[field] = before.evidence?.[field] ?? job.evidence[field];
            evidenceHash = prior.evidence_hash; body = prior.body_text;
          }
          if (!prior.active || prior.reserved || metadata(before) !== metadata(job) || evidenceHash !== prior.evidence_hash) counts.updated++;
        } else counts.new++;
        counts.seen++;
        rememberIdentity.run(job.id, job.companyId, first, observedAt);
        upsert.run(job.id, job.companyId, first, observedAt, evidenceHash, boundedJson(job, 16_384), body);
      }
      recordCompanyIdentities(db, companyIdentities, verifiedAt);
      const close = db.prepare('UPDATE justup_jobs SET active=?,reserved=?,verified_at=?,closed_observed_at=? WHERE id=?');
      const rememberObservation = db.prepare('UPDATE job_source_identities SET active=?,reserved=?,verified_at=? WHERE id=?');
      const lifecycle = db.prepare('SELECT active,reserved,verified_at FROM job_source_identities WHERE id=?');
      for (const o of observations) {
        const prior = lifecycle.get(o.id);
        if (!prior || o.observedAt < prior.verified_at) continue;
        if (prior.active && !prior.reserved) counts.closed++;
        close.run(o.active ? 1 : 0, o.reserved ? 1 : 0, o.observedAt, o.active ? null : o.observedAt, o.id);
        rememberObservation.run(o.active ? 1 : 0, o.reserved ? 1 : 0, o.observedAt, o.id);
      }
      db.prepare(`INSERT INTO justup_ingest_runs(generation,status,started_at,finished_at,newest_source_at,found,seen,new,updated,closed,failed,
        origin_policy,origin_rejected_json) VALUES (?,'succeeded',?,?,?,?,?,?,?,?,?,?,?)`).run(generation, snapshotAt, verifiedAt,
        newestSourceAt < 0 ? null : newestSourceAt, snapshot.found ?? null, counts.seen, counts.new, counts.updated, counts.closed, counts.failed,
        origin?.policyVersion ?? null, origin ? JSON.stringify(origin.rejected) : null);
      db.prepare('DELETE FROM justup_ingest_runs WHERE finished_at < ?').run(verifiedAt - RETENTION_MS);
      db.prepare('DELETE FROM justup_jobs WHERE first_seen_at < ?').run(snapshotAt - RETENTION_MS);
      return { generation, ...counts };
    });
  }
  function recordFailedRun({ startedAt, finishedAt, error }) {
    if (!Number.isSafeInteger(startedAt) || !Number.isSafeInteger(finishedAt) || finishedAt < startedAt
        || typeof error !== 'string' || !RUN_ERROR.test(error)) throw problem('invalid_input');
    transaction(db, () => db.prepare(`INSERT INTO justup_ingest_runs(status,started_at,finished_at,error)
      VALUES ('failed',?,?,?)`).run(startedAt, finishedAt, error));
  }
  return { db, transaction: (fn) => transaction(db, fn), latestSweep, latestRun, ingestState, importSnapshot, recordFailedRun, close: () => db.close() };
}
