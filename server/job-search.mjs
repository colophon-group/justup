// The search tables of the listed postings: how a sweep keeps them and how a
// filter configuration reads them. Read when changing a primary filter, the
// values a posting matches, or search speed.
import { sourceCompanyIds } from './company-identities.mjs';
import { evidenceKey } from './jev.mjs';
import { languageRanges } from './language-tags.mjs';

/** Titles and title terms compare in this form. */
export const fold = (text) => text.normalize('NFKC').trim().toLocaleLowerCase('en');

// Folding text costs more the longer its runs of combining marks, and anyone
// can write a search. A term over 100 characters, or with more than the 30
// marks in a row that Unicode's stream-safe format allows, matches no title.
const searchable = (term) => term.length <= 100 && !/\p{M}{31}/u.test(term);

// Each kind of filter value, the filter that selects it, the values a posting
// carries and the wider values each of those also matches.
const KINDS = [
  { kind: 'location', filter: 'locations', carried: (job) => job.locations.map((location) => location.name), wider: (name) => [name.split(',').at(-1).trim()] },
  { kind: 'language', filter: 'postingLanguages', carried: (job) => job.locales, wider: languageRanges },
  { kind: 'workplace', filter: 'workplaces', carried: (job) => job.locations.map((location) => location.workplace), wider: () => [] },
  { kind: 'employment', filter: 'employmentTypes', carried: (job) => job.employmentTypes, wider: () => [] },
  { kind: 'seniority', filter: 'seniority', carried: (job) => [job.seniority?.id], wider: () => [] },
];
const columns = (name) => KINDS.map(({ kind }) => name(kind)).join(',');

export function initializeJobSearch(db) {
  db.exec(`
    -- One narrow row for each listed posting, stored in feed order.
    CREATE TABLE IF NOT EXISTS justup_job_feed (
      first_seen_at INTEGER NOT NULL, id TEXT NOT NULL,
      seq INTEGER NOT NULL, -- the row of the title in justup_job_titles
      company_id TEXT NOT NULL, -- the source company
      ${columns((kind) => `${kind}_set INTEGER NOT NULL`)}, title_fold TEXT NOT NULL,
      evidence_key TEXT, -- what the AI filter would judge, null when it cannot
      PRIMARY KEY (first_seen_at DESC, id)
    ) STRICT, WITHOUT ROWID;
    -- One row for each distinct list of values some listed posting carries.
    CREATE TABLE IF NOT EXISTS justup_value_sets (
      id INTEGER PRIMARY KEY, kind TEXT NOT NULL, values_json TEXT NOT NULL, UNIQUE (kind, values_json)
    ) STRICT;
    -- Every filter value that matches a set; observed is 0 for a value no posting of the set carries itself.
    CREATE TABLE IF NOT EXISTS justup_value_set_members (
      kind TEXT NOT NULL, value TEXT NOT NULL, set_id INTEGER NOT NULL REFERENCES justup_value_sets(id) ON DELETE CASCADE,
      observed INTEGER NOT NULL CHECK (observed IN (0,1)), PRIMARY KEY (kind, value, set_id)
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS justup_value_set_members_set ON justup_value_set_members(set_id);
    CREATE VIRTUAL TABLE IF NOT EXISTS justup_job_titles USING fts5(title, content='', contentless_delete=1, tokenize='trigram case_sensitive 1');`);
}

/** Remove what `stageSearchChanges` staged. */
export const dropSearchStages = (db) => db.exec(['search_rows', 'search_sets', 'search_members', 'search_evidence', 'search_gone', 'search_unused']
  .map((name) => `DROP TABLE IF EXISTS temp.${name};`).join(''));

/**
 * Prepare the search rows of one sweep from its staged changes (`swept_jobs`,
 * `sweep_changes`, `sweep_withdrawn`), before the write transaction and in a
 * transaction over temporary tables. Returns the write to run inside the former.
 */
export function stageSearchChanges(db) {
  db.exec(`
    CREATE TEMP TABLE search_rows (position INTEGER PRIMARY KEY, id TEXT NOT NULL, first_seen_at INTEGER NOT NULL, company_id TEXT NOT NULL,
      ${columns((kind) => `${kind}_json TEXT NOT NULL`)}, title_fold TEXT NOT NULL, evidence_key TEXT) STRICT;
    CREATE TEMP TABLE search_evidence (first_seen_at INTEGER NOT NULL, id TEXT NOT NULL, evidence_key TEXT, PRIMARY KEY (first_seen_at, id)) STRICT, WITHOUT ROWID;
    CREATE TEMP TABLE search_sets (kind TEXT NOT NULL, values_json TEXT NOT NULL, PRIMARY KEY (kind, values_json)) STRICT, WITHOUT ROWID;
    CREATE TEMP TABLE search_members (kind TEXT NOT NULL, values_json TEXT NOT NULL, value TEXT NOT NULL, observed INTEGER NOT NULL) STRICT;`);
  const addRow = db.prepare(`INSERT INTO search_rows(id,first_seen_at,company_id,${columns((kind) => `${kind}_json`)},title_fold,evidence_key) VALUES(?,?,?,${columns(() => '?')},?,?)`);
  const addEvidence = db.prepare('INSERT INTO search_evidence VALUES(?,?,?)');
  const addSet = db.prepare('INSERT INTO search_sets VALUES(?,?) ON CONFLICT DO NOTHING');
  const addMember = db.prepare('INSERT INTO search_members VALUES(?,?,?,?)');
  function setOf({ kind, carried, wider }, job) {
    const values = [...new Set(carried(job).filter(Boolean))].sort(), json = JSON.stringify(values);
    if (addSet.run(kind, json).changes) {
      const added = new Set(values.flatMap(wider)).difference(new Set(values));
      for (const value of values) addMember.run(kind, json, value, 1);
      for (const value of added) addMember.run(kind, json, value, 0);
    }
    return json;
  }
  for (const row of db.prepare(`SELECT s.id,s.first_seen_at,s.company_id,s.data_json,
        j.id IS NULL OR j.listed=0 OR json_remove(j.data_json,'$.evidence')<>s.data_json AS listing_changed,
        coalesce(d.evidence_json,json_extract(j.data_json,'$.evidence')) AS evidence_json,
        iif(d.id IS NULL,j.evidence_hash,d.evidence_hash) AS evidence_hash, iif(d.id IS NULL,j.body_text,d.body_text) AS body_text
      FROM sweep_changes c JOIN swept_jobs s ON s.id=c.id LEFT JOIN justup_jobs j ON j.id=s.id LEFT JOIN swept_descriptions d ON d.id=s.id
      ORDER BY s.position`).iterate()) {
    const job = JSON.parse(row.data_json);
    const evidence = evidenceKey({ ...job, bodyText: row.body_text, evidenceHash: row.evidence_hash, evidence: JSON.parse(row.evidence_json ?? 'null') });
    // A posting whose description alone changed keeps its row and title.
    if (row.listing_changed) addRow.run(row.id, row.first_seen_at, row.company_id, ...KINDS.map((kind) => setOf(kind, job)), fold(job.title), evidence);
    else addEvidence.run(row.first_seen_at, row.id, evidence);
  }
  db.exec(`CREATE TEMP TABLE search_gone AS SELECT f.* FROM (SELECT id FROM search_rows UNION ALL SELECT id FROM sweep_withdrawn) c
    CROSS JOIN justup_jobs j ON j.id=c.id CROSS JOIN justup_job_feed f ON f.first_seen_at=j.first_seen_at AND f.id=j.id`);
  // Lists of values that no remaining posting carries: they must not stay on
  // offer. Finding them reads the feed, so it happens before the write lock.
  db.exec(`CREATE TEMP TABLE search_unused AS ${KINDS.map(({ kind }) => `SELECT s.id FROM justup_value_sets s WHERE s.id IN (SELECT ${kind}_set FROM search_gone
      EXCEPT SELECT ${kind}_set FROM justup_job_feed WHERE seq NOT IN (SELECT seq FROM search_gone))
    AND NOT EXISTS (SELECT 1 FROM search_sets n WHERE n.kind=s.kind AND n.values_json=s.values_json)`).join(' UNION ALL ')}`);
  const last = db.prepare('SELECT coalesce(max(seq),0) AS seq FROM justup_job_feed').get().seq;
  return () => {
    db.exec(`DELETE FROM justup_job_titles WHERE rowid IN (SELECT seq FROM search_gone);
      DELETE FROM justup_job_feed WHERE (first_seen_at,id) IN (SELECT first_seen_at,id FROM search_gone);
      INSERT INTO justup_value_sets(kind,values_json) SELECT kind,values_json FROM search_sets WHERE true ON CONFLICT DO NOTHING;
      INSERT INTO justup_value_set_members(kind,value,set_id,observed) SELECT m.kind,m.value,s.id,m.observed
        FROM search_members m JOIN justup_value_sets s ON s.kind=m.kind AND s.values_json=m.values_json WHERE true ON CONFLICT DO NOTHING;`);
    db.prepare(`INSERT INTO justup_job_feed(first_seen_at,id,seq,company_id,${columns((kind) => `${kind}_set`)},title_fold,evidence_key)
      SELECT r.first_seen_at,r.id,CAST(? AS INTEGER)+r.position,r.company_id,
        ${columns((kind) => `(SELECT id FROM justup_value_sets WHERE kind='${kind}' AND values_json=r.${kind}_json)`)},r.title_fold,r.evidence_key FROM search_rows r`).run(last);
    db.prepare('INSERT INTO justup_job_titles(rowid,title) SELECT CAST(? AS INTEGER)+position,title_fold FROM search_rows').run(last);
    db.exec(`UPDATE justup_job_feed AS f SET evidence_key=(SELECT e.evidence_key FROM search_evidence e WHERE e.first_seen_at=f.first_seen_at AND e.id=f.id)
      WHERE (first_seen_at,id) IN (SELECT first_seen_at,id FROM search_evidence)`);
    db.exec('DELETE FROM justup_value_sets WHERE id IN (SELECT id FROM search_unused)');
  };
}
/** Merge the title index. Replaced titles slow every title search until this runs. It holds the write lock. */
export const compactTitles = (db) => db.exec("INSERT INTO justup_job_titles(justup_job_titles) VALUES('optimize')");

/** The conditions on `justup_job_feed f` for one filter configuration. An empty list of values matches nothing. */
export function conditions(db, filters) {
  const sql = [], values = [];
  const add = (condition, ...bound) => { sql.push(` AND ${condition}`); values.push(...bound); };
  for (const [list, operator] of [[filters.companyInclude, 'IN'], [filters.companyExclude, 'NOT IN']]) {
    // Filters name public companies, and the feed rows source companies.
    if (list) add(`f.company_id ${operator} (SELECT value FROM json_each(?))`, JSON.stringify(sourceCompanyIds(db, list)));
  }
  for (const { kind, filter } of KINDS) if (filters[filter]) {
    add(`f.${kind}_set IN (SELECT set_id FROM justup_value_set_members WHERE kind='${kind}' AND value IN (SELECT value FROM json_each(?)))`, JSON.stringify(filters[filter]));
  }
  if (filters.titleAny) {
    // The index holds three-character sequences, so it cannot find a shorter term.
    const terms = filters.titleAny.filter(searchable).map(fold), indexed = terms.filter((term) => [...term].length >= 3), short = terms.filter((term) => [...term].length < 3);
    const any = short.map(() => 'instr(f.title_fold,?)>0');
    if (indexed.length) any.unshift('f.seq IN (SELECT rowid FROM justup_job_titles WHERE justup_job_titles MATCH ?)');
    add(`(${any.join(' OR ') || '0'})`, ...(indexed.length ? [indexed.map((term) => `"${term.replaceAll('"', '""')}"`).join(' OR ')] : []), ...short);
  }
  return { sql: sql.join(''), values };
}
/**
 * At most `limit` matching postings first observed from `lower` through
 * `upper`, newest first and by ID, after `position` ({first, id}) when given.
 */
export function searchPage(db, filters, { lower, upper, position = null, limit }) {
  const match = conditions(db, filters), first = position?.first ?? upper + 1;
  return db.prepare(`SELECT j.id,j.first_seen_at,j.company_id,j.data_json FROM (SELECT f.id,f.first_seen_at FROM justup_job_feed f
      WHERE f.first_seen_at>=? AND f.first_seen_at<=? AND (f.first_seen_at<? OR f.id>?)${match.sql} ORDER BY f.first_seen_at DESC,f.id LIMIT ?) p
    CROSS JOIN justup_jobs j INDEXED BY sqlite_autoindex_justup_jobs_1 ON j.id=p.id ORDER BY p.first_seen_at DESC,p.id`)
    .all(lower, Math.min(upper, first), first, position?.id ?? '', ...match.values, limit);
}
/** How many matching postings were first observed after `after` and through `upper`. */
export function countMatches(db, filters, { after, upper }) {
  const match = conditions(db, filters);
  return db.prepare(`SELECT count(*) AS n FROM justup_job_feed f WHERE f.first_seen_at>? AND f.first_seen_at<=?${match.sql}`).get(after, upper, ...match.values).n;
}
/** The filter values of one kind that listed postings carry themselves. */
export const observedValues = (db, kind) => db.prepare('SELECT DISTINCT value FROM justup_value_set_members WHERE kind=? AND observed=1 ORDER BY value').all(kind).map((row) => row.value);
/** `{id, name}` of every seniority a listed posting carries, named as in the newest one. */
export const observedSeniority = (db) => db.prepare(`SELECT s.id FROM justup_value_sets s WHERE s.kind='seniority' AND s.values_json<>'[]'`).all().map(({ id }) => JSON.parse(db.prepare(`SELECT
    json_extract(j.data_json,'$.seniority') AS seniority FROM (SELECT id FROM justup_job_feed WHERE seniority_set=? ORDER BY first_seen_at DESC,id LIMIT 1) f
    CROSS JOIN justup_jobs j INDEXED BY sqlite_autoindex_justup_jobs_1 ON j.id=f.id`).get(id).seniority));
