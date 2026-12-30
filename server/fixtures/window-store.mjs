// A small generated posting window and read accounting for the feed read tests.
// Read when adding a read of the window: it must return what `windowJobs` defines.
import assert from 'node:assert/strict';
import { openStore, DAY_MS } from '../store.mjs';
import { updateCatalogue } from '../catalogue.mjs';
import { canonicalCompanyId } from '../company-identities.mjs';

export const WINDOW_AT = Date.parse('2026-10-31T12:00:00Z');
export const READERS = Object.freeze({
  guest: null,
  limited: { account: { id: 'limited' }, access: { fullAccess: false } },
  full: { account: { id: 'full' }, access: { fullAccess: true } },
});
const iso = (value) => new Date(value).toISOString();

/** A deterministic random source: numbers in [0, 1). */
export function seededRandom(seed) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Observation times fall on few distinct moments, including the exact 48-hour
// and 14-day limits, so pages cut through postings with equal times.
export function generatedJobs(count, companies, random) {
  const pick = (values) => values[Math.floor(random() * values.length)];
  // Berlin, Munich, Bavaria, Germany, DACH, Paris, London in two countries, a place without a country, an unknown ID, and names alone.
  const places = [[2950159, 'Berlin'], [2867714, 'Munich'], [2951839, 'Bavaria'], [2921044, 'Germany'], [5, 'DACH'], [2988507, 'Paris'], [2643743, 'London'], [6058560, 'London'],
    [6697173, 'Antarctica'], [1000000001, 'Newtown'], [null, 'Remote'], [null, null]].map(([id, name]) => ({ id: id && String(id), name }));
  const titles = ['Senior Engineer', 'Data Engineer', 'UX Designer', 'Cook', 'Kubernetes Platform Lead', 'ＱＡ Analyst', 'Werkstudent "IT"', 'Glaciologist'];
  return Array.from({ length: count }, (_, index) => {
    const company = Math.floor(random() ** 2 * companies), id = `job-${String(Math.floor(random() * 1e6)).padStart(6, '0')}-${index}`;
    const seniority = pick([null, 'entry', 'senior', 'lead']), min = Math.floor(random() * 90_000);
    return { id, companyId: `company-${company}`, companyName: `Company ${company}`, companySlug: `company-${company}`,
      title: `${pick(titles)}${random() < 0.3 ? ` ${index}` : ''}`, sourceUrl: `https://jobs.example/${id}`, active: true, reserved: false, hasContent: true,
      firstObserved: iso(WINDOW_AT - Math.min(28, Math.floor(random() * 30)) * DAY_MS / 2), lastObserved: iso(WINDOW_AT),
      locales: pick([['en'], ['de'], ['de-CH'], ['fr', 'en'], ['pt-BR'], []]),
      locations: Array.from({ length: Math.floor(random() * 3) }, () => ({ ...pick(places), workplace: pick(['onsite', 'remote', 'hybrid', null]) })),
      employmentTypes: pick([['full_time'], ['part_time'], ['full_or_part'], ['full_time', 'contract'], []]), seniority: seniority && { id: seniority, name: seniority },
      occupation: random() < 0.7 ? { id: String(1 + Math.floor(random() * 6)), name: 'Role' } : null,
      salary: random() < 0.4 ? { min, max: min + 10_000, currency: 'EUR', period: 'year' } : null,
      evidence: { source: 'jobseek_public', metadataFetchedAt: iso(WINDOW_AT) } };
  });
}

/** One successful sweep at `at` that returns exactly `jobs`. */
export function sweepWindow(store, jobs, at, observations = []) {
  return store.importSnapshot({ schemaVersion: 1, snapshotAt: iso(at), verifiedAt: iso(at), found: jobs.length,
    jobs: jobs.map((job) => ({ ...job, evidence: { ...job.evidence, metadataFetchedAt: iso(at) } })), observations });
}

/**
 * A store after two sweeps: the second no longer returns a tenth of the
 * postings and reports some of them closed. Six source companies are merged
 * into three public ones.
 */
export function openWindowStore({ count = 1200, companies = 40, seed = 7 } = {}) {
  const store = openStore(), jobs = generatedJobs(count, companies, seededRandom(seed));
  sweepWindow(store, jobs, WINDOW_AT);
  const inWindow = jobs.filter((job) => Date.parse(job.firstObserved) >= WINDOW_AT + 60_000 - 14 * DAY_MS);
  const gone = inWindow.filter((_, index) => index % 10 === 3);
  sweepWindow(store, inWindow.filter((job) => !gone.includes(job)), WINDOW_AT + 60_000,
    gone.filter((_, index) => index % 2 === 0).map((job) => ({ id: job.id, active: false, reserved: false, observedAt: iso(WINDOW_AT + 60_000) })));
  const alias = store.db.prepare('INSERT INTO justup_company_aliases VALUES(?,?,?,?)');
  for (let index = 0; index < 6; index++) alias.run(`company-${index}`, `company-${index - index % 2}`, `company-${index}.example`, WINDOW_AT);
  updateCatalogue(store.db);
  return store;
}

/** The postings one reader may see at `at`, in feed order: the definition every indexed read must agree with. */
export function windowJobs(db, viewer, at) {
  const newest = at - (viewer?.access?.fullAccess === true ? 0 : 2 * DAY_MS);
  return db.prepare('SELECT * FROM justup_jobs').all()
    .filter((row) => row.listed === 1 && row.first_seen_at >= at - 14 * DAY_MS && row.first_seen_at <= newest)
    .map((row) => ({ ...JSON.parse(row.data_json), companyId: canonicalCompanyId(db, row.company_id), first: row.first_seen_at }))
    .sort((a, b) => b.first - a.first || (a.id < b.id ? -1 : 1));
}

/**
 * The same database with every read recorded: `reads()` returns and clears
 * `{sql, rows}` for each statement run since the last call.
 */
export function recordReads(db) {
  let reads = [];
  const bind = (target, key) => { const value = target[key]; return typeof value === 'function' ? value.bind(target) : value; };
  const recorded = new Proxy(db, { get(target, key) {
    if (key !== 'prepare') return bind(target, key);
    return (sql) => new Proxy(target.prepare(sql), { get(statement, method) {
      if (method !== 'all' && method !== 'get' && method !== 'iterate') return bind(statement, method);
      return (...values) => {
        const result = method === 'get' ? statement.get(...values) : statement.all(...values);
        reads.push({ sql, rows: method === 'get' ? Number(result !== undefined) : result.length });
        return method === 'iterate' ? result.values() : result;
      };
    } });
  } });
  return { db: recorded, reads() { const taken = reads; reads = []; return taken; } };
}

/**
 * Give SQLite statistics as if gathered when the window was nearly empty, the
 * worst case for a plan: the feed-order index then looks cheaper than a lookup.
 */
export function misleadStatistics(db) {
  db.exec("ANALYZE; DELETE FROM sqlite_stat1 WHERE tbl IN ('justup_jobs','justup_job_feed')");
  const add = db.prepare('INSERT INTO sqlite_stat1 VALUES(?,?,?)');
  add.run('justup_jobs', 'justup_jobs_listed', '2 1 1'); add.run('justup_jobs', 'justup_jobs_order', '2 1 1');
  add.run('justup_jobs', 'justup_jobs_company', '900000 900000 900000 1'); add.run('justup_jobs', 'sqlite_autoindex_justup_jobs_1', '900000 900000');
  add.run('justup_job_feed', 'justup_job_feed', '2 1 1');
  db.exec('ANALYZE sqlite_schema');
}

/**
 * How `sql` reaches `justup_jobs`: the index of each search in it, or `scan`
 * for a walk over the table or an index SQLite builds from it for one statement.
 */
export function postingAccess(db, sql) {
  const names = new Set(['justup_jobs', ...[...sql.matchAll(/\bjustup_jobs (?:AS )?([a-z])\b/gu)].map((match) => match[1])]);
  const steps = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((step) => /^(SCAN|SEARCH) (\S+)(?: USING (AUTOMATIC )?.*?INDEX (\S+))?/u.exec(step.detail));
  return [...new Set(steps.filter((step) => step && names.has(step[2])).map(([, verb, , automatic, index]) => verb === 'SCAN' || automatic || !index ? 'scan' : index))].sort();
}

// The whole content of the search tables without their internal numbers.
export function searchState(db) {
  const kinds = ['location', 'language', 'workplace', 'employment', 'seniority'];
  const values = (kind) => `(SELECT values_json FROM justup_value_sets WHERE kind='${kind}' AND id=f.${kind}_set) AS ${kind}`;
  const feed = db.prepare(`SELECT seq,first_seen_at,id,company_id,title_fold,evidence_key,${kinds.map(values).join(',')} FROM justup_job_feed f ORDER BY first_seen_at DESC,id`).all();
  const find = db.prepare('SELECT count(*) AS n FROM justup_job_titles WHERE justup_job_titles MATCH ? AND rowid=CAST(? AS INTEGER)');
  for (const row of feed) assert.equal(find.get(`"${row.title_fold.replaceAll('"', '""')}"`, row.seq).n, 1, row.title_fold);
  assert.deepEqual(db.prepare('SELECT rowid FROM justup_job_titles ORDER BY rowid').all().map((row) => row.rowid), feed.map((row) => row.seq).sort((a, b) => a - b));
  return { feed: feed.map(({ seq, ...row }) => row),
    sets: db.prepare('SELECT kind,values_json,name FROM justup_value_sets ORDER BY kind,values_json').all().map((row) => ({ ...row })),
    members: db.prepare(`SELECT m.kind,s.values_json,m.value,m.observed FROM justup_value_set_members m JOIN justup_value_sets s ON s.id=m.set_id AND s.kind=m.kind ORDER BY m.kind,s.values_json,m.value`).all().map((row) => ({ ...row })) };
}
