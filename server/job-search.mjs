// The search tables of the listed postings: how a sweep keeps them and how a
// filter configuration reads them. Read when changing a primary filter, the
// values a posting matches, or search speed.
import { randomUUID } from 'node:crypto';
import { sourceCompanyIds } from './company-identities.mjs';
import { widerEmploymentTypes } from './employment-types.mjs';
import { fingerprint } from './jev.mjs';
import { languageRanges } from './language-tags.mjs';
import { places, placeValue, widerPlaces } from './places.mjs';

/**
 * The version of the rules that turn a posting into its search rows: `fold`,
 * `languageRanges`, `widerEmploymentTypes`, `fingerprint` and KINDS. Raise the
 * number when one of them gives another result; the next sweep then writes
 * every row anew. The rest is the Unicode and locale data of this Node, which
 * the same functions read.
 */
export const SEARCH_RULES = `1/${process.versions.unicode}/${process.versions.cldr}`;
const stale = (message) => Object.assign(new Error(message), { code: 'stale_import', status: 409 });

/** Titles and title terms compare in this form. */
export const fold = (text) => text.normalize('NFKC').trim().toLocaleLowerCase('en');

// Folding text costs more the longer its runs of combining marks, and anyone
// can write a search. A term over 100 characters, or with more than the 30
// marks in a row that Unicode's stream-safe format allows, matches no title.
const searchable = (term) => term.length <= 100 && !/\p{M}{31}/u.test(term);

// Each kind of filter value, the filter that selects it, the values a posting
// carries, the wider values each of those also matches, the values a filter on
// some of them stands for, and the name shown for a value that is an ID.
const KINDS = [
  { kind: 'location', filter: 'locations', carried: (job) => job.locations.map(placeValue), wider: widerPlaces, selected: (ids) => places().expand(ids) },
  { kind: 'language', filter: 'postingLanguages', carried: (job) => job.locales, wider: languageRanges },
  { kind: 'workplace', filter: 'workplaces', carried: (job) => job.locations.map((location) => location.workplace), wider: () => [] },
  { kind: 'employment', filter: 'employmentTypes', carried: (job) => job.employmentTypes, wider: widerEmploymentTypes },
  { kind: 'seniority', filter: 'seniority', carried: (job) => [job.seniority?.id], wider: () => [], name: (job) => job.seniority?.name },
];
const columns = (name) => KINDS.map(({ kind }) => name(kind)).join(',');

// In the order in which they can be dropped.
const TABLES = ['justup_value_set_members', 'justup_value_sets', 'justup_job_feed', 'justup_job_titles'];
const createTables = (db, set = '') => db.exec(`
    -- One narrow row for each listed posting, stored in feed order.
    CREATE TABLE IF NOT EXISTS justup_job_feed${set} (
      first_seen_at INTEGER NOT NULL, id TEXT NOT NULL,
      seq INTEGER NOT NULL, -- the row of the title in justup_job_titles
      company_id TEXT NOT NULL, -- the source company
      ${columns((kind) => `${kind}_set INTEGER NOT NULL`)}, title_fold TEXT NOT NULL,
      evidence_key TEXT NOT NULL, -- the posting's fingerprint
      PRIMARY KEY (first_seen_at DESC, id)
    ) STRICT, WITHOUT ROWID;
    -- One row for each distinct list of values some listed posting carries.
    CREATE TABLE IF NOT EXISTS justup_value_sets${set} (
      id INTEGER PRIMARY KEY, kind TEXT NOT NULL, values_json TEXT NOT NULL, name TEXT, -- of a seniority
      UNIQUE (kind, values_json)
    ) STRICT;
    -- Every filter value that matches a set; observed is 0 for a value no posting of the set carries itself.
    CREATE TABLE IF NOT EXISTS justup_value_set_members${set} (
      kind TEXT NOT NULL, value TEXT NOT NULL, set_id INTEGER NOT NULL REFERENCES justup_value_sets${set}(id) ON DELETE CASCADE,
      observed INTEGER NOT NULL CHECK (observed IN (0,1)), PRIMARY KEY (kind, value, set_id)
    ) STRICT, WITHOUT ROWID;
    CREATE VIRTUAL TABLE IF NOT EXISTS justup_job_titles${set} USING fts5(title, content='', contentless_delete=1, tokenize='trigram case_sensitive 1');`);

// Every named index of these tables. An index keeps its name when its table is
// renamed, so a swap drops the earlier ones and calls this for the new tables.
const createIndexes = (db) => db.exec('CREATE INDEX IF NOT EXISTS justup_value_set_members_set ON justup_value_set_members(set_id)');

export function initializeJobSearch(db) {
  createTables(db);
  createIndexes(db);
  db.exec(`CREATE TABLE IF NOT EXISTS justup_search_rules (
      one INTEGER PRIMARY KEY CHECK (one = 1),
      version TEXT NOT NULL, -- the SEARCH_RULES that wrote the search tables
      building TEXT, -- the rebuild that owns the tables ending in _next
      merged_on INTEGER -- the UTC day the title index was last merged to the end
    ) STRICT`);
  // Rows without a recorded version count as rows of other rules.
  db.prepare("INSERT INTO justup_search_rules(one,version) SELECT 1,iif(EXISTS(SELECT 1 FROM justup_job_feed),'',?) WHERE true ON CONFLICT DO NOTHING").run(SEARCH_RULES);
}
export const searchRules = (db) => db.prepare('SELECT version,building,merged_on FROM justup_search_rules WHERE one=1').get();

/** Remove what `stageSearchRows` staged. */
export const dropSearchStages = (db) => db.exec(['search_rows', 'search_sets', 'search_members', 'search_step_sets']
  .map((name) => `DROP TABLE IF EXISTS temp.${name};`).join(''));

const STEP_ROWS = `sweep_step t CROSS JOIN justup_jobs j ON j.id=t.id CROSS JOIN justup_job_feed f ON f.first_seen_at=j.first_seen_at AND f.id=j.id`;
/** Remove the search rows of the postings in `sweep_step`. */
export function dropStepRows(db) {
  db.exec(`DELETE FROM justup_job_titles WHERE rowid IN (SELECT f.seq FROM ${STEP_ROWS});
    DELETE FROM justup_job_feed WHERE (first_seen_at,id) IN (SELECT f.first_seen_at,f.id FROM ${STEP_ROWS});`);
}

// Populate the temporary staging tables from `sql` (`id, first_seen_at, company_id, data_json`).
function populateStages(db, sql, ...params) {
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
  for (const row of db.prepare(sql).iterate(...params)) {
    const job = JSON.parse(row.data_json);
    addRow.run(row.id, row.first_seen_at, row.company_id, ...KINDS.map((kind) => setOf(kind, job)), fold(job.title), fingerprint(job));
  }
}

/**
 * Prepare the search rows of one sweep from its staged changes (`swept_jobs`,
 * `sweep_changes`), in a transaction over temporary tables. Returns the write
 * for the postings in `sweep_step`: their rows, titles and lists of values.
 */
export function stageSearchRows(db) {
  populateStages(db, 'SELECT s.id,s.first_seen_at,s.company_id,s.data_json FROM sweep_changes c JOIN swept_jobs s ON s.id=c.id ORDER BY c.rowid');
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

function insertBatch(db, offset, set = '') {
  const STORED = `search_sets s JOIN justup_value_sets${set} v ON v.kind=s.kind AND v.values_json=s.values_json`;
  db.exec(`INSERT INTO justup_value_sets${set}(kind,values_json,name) SELECT kind,values_json,name FROM search_sets WHERE true
      ON CONFLICT(kind,values_json) DO UPDATE SET name=excluded.name WHERE name IS NOT excluded.name;
    INSERT OR IGNORE INTO justup_value_set_members${set}(kind,value,set_id,observed) SELECT s.kind,m.value,v.id,m.observed
      FROM ${STORED} JOIN search_members m ON m.list=s.id;`);
  const added = db.prepare(`INSERT INTO justup_job_feed${set}(first_seen_at,id,seq,company_id,${columns((kind) => `${kind}_set`)},title_fold,evidence_key)
    SELECT r.first_seen_at,r.id,CAST(? AS INTEGER)+r.position,r.company_id,${columns((kind) => `(SELECT v.id FROM ${STORED} WHERE s.id=r.${kind}_list)`)},r.title_fold,r.evidence_key FROM search_rows r`).run(offset).changes;
  db.prepare(`INSERT INTO justup_job_titles${set}(rowid,title) SELECT CAST(? AS INTEGER)+r.position,r.title_fold FROM search_rows r`).run(offset);
  return Number(added);
}

/**
 * Build a second set of the search tables from every posting of the staged
 * sweep, for a sweep that finds rows of other rules. Readers keep the first set
 * until `swapSearchTables`. Each batch is one short write; the generator yields
 * the milliseconds it held the write lock and returns the name of the build.
 */
export function* buildSearchTables(db, { transact, stage, batch = 10_000, excludeSql = '' }) {
  const build = randomUUID();
  // A build that starts later owns the tables: an earlier one stops at its next batch.
  transact(() => db.prepare('UPDATE justup_search_rules SET building=?').run(build));
  for (const table of leftovers(db)) transact(() => { ownedBy(db, build); db.exec(`DROP TABLE IF EXISTS ${table}`); });
  transact(() => { ownedBy(db, build); createTables(db, '_next'); });
  const end = db.prepare('SELECT coalesce(max(position),0) AS position FROM swept_jobs').get().position;
  for (let from = 0, rows = 0; from < end; from += batch) {
    dropSearchStages(db);
    // The commit withholds a posting that changes its discovery time or was removed.
    stage(() => populateStages(db, `SELECT s.id,s.first_seen_at,s.company_id,s.data_json FROM swept_jobs s LEFT JOIN justup_jobs j ON j.id=s.id
      WHERE s.position>? AND s.position<=? AND (j.id IS NULL OR j.first_seen_at=s.first_seen_at)${excludeSql} ORDER BY s.position`, from, from + batch));
    const started = performance.now();
    transact(() => { ownedBy(db, build); rows += insertBatch(db, rows, '_next'); });
    yield performance.now() - started;
  }
  dropSearchStages(db);
  return build;
}
function ownedBy(db, build) {
  if (searchRules(db).building !== build) throw stale('Another sweep rebuilds the search tables.');
}
/** Put a finished build in place of the search tables. Runs inside the commit of its sweep. */
export function swapSearchTables(db, build) {
  ownedBy(db, build);
  // Renaming a table renames it in the references of the others too.
  for (const table of TABLES) db.exec(`ALTER TABLE ${table} RENAME TO ${table}_old`);
  for (const table of TABLES) db.exec(`ALTER TABLE ${table}_next RENAME TO ${table}`);
  for (const table of TABLES) for (const { name } of db.prepare("SELECT name FROM sqlite_schema WHERE type='index' AND tbl_name=? AND sql IS NOT NULL").all(`${table}_old`)) db.exec(`DROP INDEX ${name}`);
  createIndexes(db);
  db.prepare('UPDATE justup_search_rules SET version=?,building=NULL,merged_on=NULL').run(SEARCH_RULES);
}
// Tables of an earlier set, or of a build that did not finish.
const leftovers = (db) => TABLES.flatMap((table) => [`${table}_old`, `${table}_next`]).filter((table) => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table));
/** Drop what a swap or an unfinished build left, unless a build is under way. */
export function dropLeftovers(db, transact) {
  for (const table of leftovers(db)) transact(() => { if (searchRules(db).building === null) db.exec(`DROP TABLE IF EXISTS ${table}`); });
}

/** Remove the given `justup_job_feed` rows, their titles, and any lists of values left unused. */
export function removeFeedRows(db, gone) {
  if (!gone.length) return;
  const title = db.prepare('DELETE FROM justup_job_titles WHERE rowid=?'), row = db.prepare('DELETE FROM justup_job_feed WHERE first_seen_at=? AND id=?');
  for (const { seq, first_seen_at: first, id } of gone) { title.run(seq); row.run(first, id); }
  for (const { kind } of KINDS) {
    db.prepare(`DELETE FROM justup_value_sets WHERE id IN (SELECT value FROM json_each(?) EXCEPT SELECT ${kind}_set FROM justup_job_feed)`)
      .run(JSON.stringify([...new Set(gone.map((posting) => posting[`${kind}_set`]))]));
  }
}
/** Remove the search rows of postings, given as a JSON list of IDs, and the lists of values that no other posting carries. */
export function removeSearchRows(db, ids) {
  removeFeedRows(db, db.prepare(`SELECT f.* FROM json_each(?) i CROSS JOIN justup_jobs j ON j.id=i.value
    CROSS JOIN justup_job_feed f ON f.first_seen_at=j.first_seen_at AND f.id=j.id`).all(ids));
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
  for (const { kind, filter, selected } of KINDS) if (filters[filter]) {
    add(`f.${kind}_set IN (SELECT set_id FROM justup_value_set_members WHERE kind='${kind}' AND value IN (SELECT value FROM json_each(?)))`, JSON.stringify(selected?.(filters[filter]) ?? filters[filter]));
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
