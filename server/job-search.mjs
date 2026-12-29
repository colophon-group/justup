// The search tables of the listed postings: how a sweep keeps them and how a
// filter configuration reads them. Read when changing a primary filter, the
// values a posting matches, or search speed.
import { sourceCompanyIds } from './company-identities.mjs';
import { widerEmploymentTypes } from './employment-types.mjs';
import { fingerprint } from './jev.mjs';
import { languageRanges } from './language-tags.mjs';

/** Titles and title terms compare in this form. */
export const fold = (text) => text.normalize('NFKC').trim().toLocaleLowerCase('en');

// Folding text costs more the longer its runs of combining marks, and anyone
// can write a search. A term over 100 characters, or with more than the 30
// marks in a row that Unicode's stream-safe format allows, matches no title.
const searchable = (term) => term.length <= 100 && !/\p{M}{31}/u.test(term);

// Each kind of filter value, the filter that selects it, the values a posting
// carries, the wider values each of those also matches, and the name shown for
// a value that is an ID.
const KINDS = [
  { kind: 'location', filter: 'locations', carried: (job) => job.locations.map((location) => location.name), wider: (name) => [name.split(',').at(-1).trim()] },
  { kind: 'language', filter: 'postingLanguages', carried: (job) => job.locales, wider: languageRanges },
  { kind: 'workplace', filter: 'workplaces', carried: (job) => job.locations.map((location) => location.workplace), wider: () => [] },
  { kind: 'employment', filter: 'employmentTypes', carried: (job) => job.employmentTypes, wider: widerEmploymentTypes },
  { kind: 'seniority', filter: 'seniority', carried: (job) => [job.seniority?.id], wider: () => [], name: (job) => job.seniority?.name },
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
      evidence_key TEXT NOT NULL, -- the posting's fingerprint
      PRIMARY KEY (first_seen_at DESC, id)
    ) STRICT, WITHOUT ROWID;
    -- One row for each distinct list of values some listed posting carries.
    CREATE TABLE IF NOT EXISTS justup_value_sets (
      id INTEGER PRIMARY KEY, kind TEXT NOT NULL, values_json TEXT NOT NULL, name TEXT, -- of a seniority
      UNIQUE (kind, values_json)
    ) STRICT;
    -- Every filter value that matches a set; observed is 0 for a value no posting of the set carries itself.
    CREATE TABLE IF NOT EXISTS justup_value_set_members (
      kind TEXT NOT NULL, value TEXT NOT NULL, set_id INTEGER NOT NULL REFERENCES justup_value_sets(id) ON DELETE CASCADE,
      observed INTEGER NOT NULL CHECK (observed IN (0,1)), PRIMARY KEY (kind, value, set_id)
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS justup_value_set_members_set ON justup_value_set_members(set_id);
    CREATE VIRTUAL TABLE IF NOT EXISTS justup_job_titles USING fts5(title, content='', contentless_delete=1, tokenize='trigram case_sensitive 1');`);
}

/** Remove what `stageSearchRows` staged. */
export const dropSearchStages = (db) => db.exec(['search_rows', 'search_sets', 'search_members', 'search_step_sets']
  .map((name) => `DROP TABLE IF EXISTS temp.${name};`).join(''));

const STEP_ROWS = `sweep_step t CROSS JOIN justup_jobs j ON j.id=t.id CROSS JOIN justup_job_feed f ON f.first_seen_at=j.first_seen_at AND f.id=j.id`;
/** Remove the search rows of the postings in `sweep_step`. */
export function dropStepRows(db) {
  db.exec(`DELETE FROM justup_job_titles WHERE rowid IN (SELECT f.seq FROM ${STEP_ROWS});
    DELETE FROM justup_job_feed WHERE (first_seen_at,id) IN (SELECT f.first_seen_at,f.id FROM ${STEP_ROWS});`);
}

/**
 * Prepare the search rows of one sweep from its staged changes (`swept_jobs`,
 * `sweep_changes`), in a transaction over temporary tables. Returns the write
 * for the postings in `sweep_step`: their rows, titles and lists of values.
 */
export function stageSearchRows(db) {
  db.exec(`
    CREATE TEMP TABLE search_rows (position INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, first_seen_at INTEGER NOT NULL, company_id TEXT NOT NULL,
      ${columns((kind) => `${kind}_list INTEGER NOT NULL`)}, title_fold TEXT NOT NULL, evidence_key TEXT NOT NULL) STRICT;
    CREATE TEMP TABLE search_sets (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, values_json TEXT NOT NULL, name TEXT, UNIQUE (kind, values_json)) STRICT;
    CREATE TEMP TABLE search_members (list INTEGER NOT NULL, value TEXT NOT NULL, observed INTEGER NOT NULL, PRIMARY KEY (list, value)) STRICT, WITHOUT ROWID;
    CREATE TEMP TABLE search_step_sets (list INTEGER PRIMARY KEY) STRICT;`);
  const addRow = db.prepare(`INSERT INTO search_rows(id,first_seen_at,company_id,${columns((kind) => `${kind}_list`)},title_fold,evidence_key) VALUES(?,?,?,${columns(() => '?')},?,?)`);
  const knownSet = db.prepare('SELECT id FROM search_sets WHERE kind=? AND values_json=?');
  const addSet = db.prepare('INSERT INTO search_sets(kind,values_json,name) VALUES(?,?,?)'), addMember = db.prepare('INSERT INTO search_members VALUES(?,?,?)');
  function setOf({ kind, carried, wider, name }, job) {
    const values = [...new Set(carried(job).filter(Boolean))].sort(), json = JSON.stringify(values), known = knownSet.get(kind, json);
    if (known) return known.id;
    const list = addSet.run(kind, json, name?.(job) ?? null).lastInsertRowid;
    for (const value of values) addMember.run(list, value, 1);
    for (const value of new Set(values.flatMap(wider)).difference(new Set(values))) addMember.run(list, value, 0);
    return list;
  }
  for (const row of db.prepare('SELECT s.id,s.first_seen_at,s.company_id,s.data_json FROM sweep_changes c JOIN swept_jobs s ON s.id=c.id ORDER BY c.rowid').iterate()) {
    const job = JSON.parse(row.data_json);
    addRow.run(row.id, row.first_seen_at, row.company_id, ...KINDS.map((kind) => setOf(kind, job)), fold(job.title), fingerprint(job));
  }
  const last = db.prepare('SELECT coalesce(max(seq),0) AS seq FROM justup_job_feed').get().seq;
  // CROSS JOIN keeps the order: SQLite would walk every staged row in each step and look it up in the step.
  const STAGED = 'sweep_step t CROSS JOIN search_rows r ON r.id=t.id', STORED = 'search_sets s JOIN justup_value_sets v ON v.kind=s.kind AND v.values_json=s.values_json';
  const addTitles = db.prepare(`INSERT INTO justup_job_titles(rowid,title) SELECT CAST(? AS INTEGER)+r.position,r.title_fold FROM ${STAGED}`);
  const addRows = db.prepare(`INSERT INTO justup_job_feed(first_seen_at,id,seq,company_id,${columns((kind) => `${kind}_set`)},title_fold,evidence_key)
    SELECT r.first_seen_at,r.id,CAST(? AS INTEGER)+r.position,r.company_id,${columns((kind) => `(SELECT v.id FROM ${STORED} WHERE s.id=r.${kind}_list)`)},r.title_fold,r.evidence_key FROM ${STAGED}`);
  return () => {
    dropStepRows(db);
    db.exec(`DELETE FROM search_step_sets;
      INSERT INTO search_step_sets ${KINDS.map(({ kind }) => `SELECT r.${kind}_list FROM ${STAGED}`).join(' UNION ')};
      INSERT INTO justup_value_sets(kind,values_json,name) SELECT kind,values_json,name FROM search_sets WHERE id IN (SELECT list FROM search_step_sets)
        ON CONFLICT(kind,values_json) DO UPDATE SET name=excluded.name WHERE name IS NOT excluded.name;
      INSERT INTO justup_value_set_members(kind,value,set_id,observed) SELECT s.kind,m.value,v.id,m.observed
        FROM search_step_sets t CROSS JOIN ${STORED} AND s.id=t.list JOIN search_members m ON m.list=s.id
        WHERE NOT EXISTS(SELECT 1 FROM justup_value_set_members known WHERE known.set_id=v.id);`);
    addRows.run(last); addTitles.run(last);
  };
}
/** Remove the search rows of postings, given as a JSON list of IDs, and the lists of values that no other posting carries. */
export function removeSearchRows(db, ids) {
  const gone = db.prepare(`SELECT f.* FROM json_each(?) i CROSS JOIN justup_jobs j ON j.id=i.value
    CROSS JOIN justup_job_feed f ON f.first_seen_at=j.first_seen_at AND f.id=j.id`).all(ids);
  if (!gone.length) return;
  const title = db.prepare('DELETE FROM justup_job_titles WHERE rowid=?'), row = db.prepare('DELETE FROM justup_job_feed WHERE first_seen_at=? AND id=?');
  for (const { seq, first_seen_at: first, id } of gone) { title.run(seq); row.run(first, id); }
  for (const { kind } of KINDS) {
    db.prepare(`DELETE FROM justup_value_sets WHERE id IN (SELECT value FROM json_each(?) EXCEPT SELECT ${kind}_set FROM justup_job_feed)`)
      .run(JSON.stringify([...new Set(gone.map((posting) => posting[`${kind}_set`]))]));
  }
}

/** The lists of values that no listed posting carries, whichever sweep left them: they must not stay on offer. */
export const UNUSED_SETS = `SELECT id FROM justup_value_sets WHERE id NOT IN (${KINDS.map(({ kind }) => `SELECT ${kind}_set FROM justup_job_feed`).join(' UNION ')})`;

/**
 * Merge the title index: replaced titles slow every title search until then.
 * Each step is one short write, and the generator yields the milliseconds it took.
 */
export function* mergeTitles(db, { pages = 200 } = {}) {
  const changes = () => db.prepare('SELECT total_changes() AS n').get().n;
  // A negative number of pages starts a merge of everything; positive ones go on with it.
  for (let step = -pages, before = changes(); ; step = pages, before = changes()) {
    const started = performance.now();
    db.exec(`INSERT INTO justup_job_titles(justup_job_titles,rank) VALUES('merge',${step})`);
    const changed = changes() - before;
    yield performance.now() - started;
    if (changed < 2) return;
  }
}

/**
 * The conditions on `justup_job_feed f` for one filter configuration. An empty
 * list of values matches nothing. `named`: the query reads a few postings by ID,
 * so it compares their titles instead of listing every match of the title index.
 */
export function conditions(db, filters, { named = false } = {}) {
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
    const terms = filters.titleAny.filter(searchable).map(fold), indexed = named ? [] : terms.filter((term) => [...term].length >= 3), compared = terms.filter((term) => !indexed.includes(term));
    const any = compared.map(() => 'instr(f.title_fold,?)>0');
    if (indexed.length) any.unshift('f.seq IN (SELECT rowid FROM justup_job_titles WHERE justup_job_titles MATCH ?)');
    add(`(${any.join(' OR ') || '0'})`, ...(indexed.length ? [indexed.map((term) => `"${term.replaceAll('"', '""')}"`).join(' OR ')] : []), ...compared);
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
/** A number that differs once a sweep has written a row, in any of its steps. Rows it only removed may leave it as it is. */
export const lastWrittenRow = (db) => db.prepare('SELECT max(rowid) AS row FROM justup_job_titles').get().row;
/** Which of the postings `ids` match and were first observed from `lower` through `upper`. */
export function matchingIds(db, filters, ids, { lower, upper }) {
  const match = conditions(db, filters, { named: true });
  return new Set(db.prepare(`SELECT f.id FROM justup_jobs j INDEXED BY sqlite_autoindex_justup_jobs_1
    CROSS JOIN justup_job_feed f ON f.first_seen_at=j.first_seen_at AND f.id=j.id
    WHERE j.id IN (SELECT value FROM json_each(?)) AND f.first_seen_at>=? AND f.first_seen_at<=?${match.sql}`)
    .all(JSON.stringify(ids), lower, upper, ...match.values).map((row) => row.id));
}
/** The filter values of one kind that listed postings carry themselves. */
export const observedValues = (db, kind) => db.prepare('SELECT DISTINCT value FROM justup_value_set_members WHERE kind=? AND observed=1 ORDER BY value').all(kind).map((row) => row.value);
/** `{id, name}` of every seniority a listed posting carries. */
export const observedSeniority = (db) => db.prepare("SELECT json_extract(values_json,'$[0]') AS id,name FROM justup_value_sets WHERE kind='seniority' AND name IS NOT NULL ORDER BY id").all().map((row) => ({ ...row }));
