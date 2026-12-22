// The search tables answer every filter like the per-posting definition, and
// sweeps keep them equal to tables built from nothing.
// Loaded first: the module must not depend on another one having loaded it.
import { countMatches, fold, searchPage, searchRules, SEARCH_RULES } from './job-search.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DAY_MS, openStore } from './store.mjs';
import { primaryFilter } from './intent.mjs';
import { evidenceKey } from './jev.mjs';
import { languageRanges } from './language-tags.mjs';
import { generatedJobs, misleadStatistics, openWindowStore, postingAccess, READERS, recordReads, seededRandom, sweepWindow, windowJobs, WINDOW_AT } from './fixtures/window-store.mjs';

const HOUR = 3_600_000, FULL = READERS.full, GUEST = READERS.guest;
const bounds = (viewer, at) => ({ lower: at - 14 * DAY_MS, upper: at - (viewer === FULL ? 0 : 2 * DAY_MS) });

test('random filters give the postings, order, pages and counts of the filter definition', (t) => {
  const store = openWindowStore(); t.after(() => store.close());
  const at = WINDOW_AT + 60_000, recorded = recordReads(store.db), random = seededRandom(11);
  const values = {
    companyInclude: Array.from({ length: 41 }, (_, index) => `company-${index}`), companyExclude: Array.from({ length: 12 }, (_, index) => `company-${index}`),
    titleAny: ['engineer', 'ENGINEER ', 'ux', 'ＵＸ', 'qa', 'k', '"it"', '"', 'data eng', 'OR', '*', 'absent title', 'cook', '99', 'lead -'],
    locations: ['Berlin, Germany', 'Germany', 'germany', 'France', 'United States', 'Remote', 'Nowhere', 'Berlin'],
    workplaces: ['onsite', 'remote', 'hybrid'], employmentTypes: ['full_time', 'part_time', 'contract', 'volunteer'],
    postingLanguages: ['en', 'de', 'de-CH', 'pt', 'pt-BR', 'fr', 'no', 'nb', 'xx'], seniority: ['entry', 'senior', 'lead', 'intern'],
  };
  const choose = (list) => Array.from({ length: 1 + Math.floor(random() ** 2 * 4) }, () => list[Math.floor(random() * list.length)]);
  const jobs = windowJobs(store.db, FULL, at);
  let matched = 0;
  const cases = [{}, ...Object.keys(values).map((key) => ({ [key]: [] })), ...Object.entries(values).flatMap(([key, list]) => list.map((value) => ({ [key]: [value] }))),
    ...Array.from({ length: 250 }, () => Object.fromEntries(Object.entries(values).filter(() => random() < 0.28).map(([key, list]) => [key, choose(list)])))];
  for (const [index, filters] of cases.entries()) {
    const matches = jobs.filter(primaryFilter({ filters })), label = JSON.stringify(filters);
    matched += matches.length > 0;
    const latest = matches.filter((job) => job.first > at - 2 * DAY_MS).length;
    assert.equal(countMatches(recorded.db, filters, { after: at - 2 * DAY_MS, upper: at }), latest, label);
    const viewer = index % 2 ? FULL : GUEST, expected = matches.filter((job) => job.first <= bounds(viewer, at).upper).map((job) => job.id);
    const limit = expected.length > 200 ? 50 : 6, ids = []; let position = null, rows;
    recorded.reads();
    do {
      rows = searchPage(recorded.db, filters, { ...bounds(viewer, at), position, limit });
      ids.push(...rows.map((row) => row.id));
      if (rows.length) position = { first: rows.at(-1).first_seen_at, id: rows.at(-1).id };
    } while (rows.length === limit);
    assert.deepEqual(ids, expected, label);
    for (const { sql, rows: count } of recorded.reads()) { assert.ok(count <= limit); assert.deepEqual(postingAccess(store.db, sql), sql.includes('data_json') ? ['sqlite_autoindex_justup_jobs_1'] : [], sql); }
  }
  assert.ok(matched > cases.length / 2, `${matched} of ${cases.length} cases match postings`);
});

test('a search page and count walk the narrow table in order whatever the statistics say', (t) => {
  const store = openWindowStore({ count: 300 }); t.after(() => store.close()); misleadStatistics(store.db);
  const recorded = recordReads(store.db), at = WINDOW_AT + 60_000;
  const filters = { companyInclude: ['company-0', 'company-7'], companyExclude: ['company-3'], titleAny: ['engineer', 'ux'], locations: ['Germany'], workplaces: ['remote'], employmentTypes: ['full_time'], postingLanguages: ['de'], seniority: ['senior'] };
  searchPage(recorded.db, filters, { ...bounds(FULL, at), limit: 13 }); countMatches(recorded.db, filters, { after: at - 2 * DAY_MS, upper: at });
  const searches = recorded.reads().filter(({ sql }) => sql.includes('justup_job_feed')); assert.equal(searches.length, 2);
  for (const { sql } of searches) {
    const plan = store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((step) => step.detail);
    assert.ok(plan.includes('SEARCH f USING PRIMARY KEY (first_seen_at>? AND first_seen_at<?)'), plan.join('; '));
    assert.equal(plan.filter((step) => step === 'SEARCH justup_value_set_members USING PRIMARY KEY (kind=? AND value=?)').length, 5, plan.join('; '));
    assert.equal(plan.some((step) => /^SCAN (?:[fj]$|justup_)|AUTOMATIC|USE TEMP B-TREE FOR (?:LAST TERM OF )?ORDER BY/u.test(step) && !step.startsWith('SCAN justup_job_titles VIRTUAL')), false, plan.join('; '));
  }
});

test('a posting matches by its place suffix and every wider language range, and offers only its own values', (t) => {
  const store = openStore(); t.after(() => store.close());
  const [job] = generatedJobs(1, 1, seededRandom(1));
  sweepWindow(store, [{ ...job, locales: ['nb-NO'], locations: [{ name: 'Bern, Kanton Bern, Switzerland', workplace: null }, { name: 'Zug,', workplace: 'remote' }], seniority: null, employmentTypes: [] }], WINDOW_AT);
  const members = store.db.prepare('SELECT kind,value,observed FROM justup_value_set_members ORDER BY kind,observed DESC,value').all().map((row) => Object.values(row).join('|'));
  assert.deepEqual(members, ['language|nb-NO|1', 'language|nb|0', 'language|no|0', 'location|Bern, Kanton Bern, Switzerland|1', 'location|Zug,|1', 'location||0', 'location|Switzerland|0', 'workplace|remote|1']);
});

// The whole content of the search tables without their internal numbers.
function searchState(db) {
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

test('sweeps that add, change, describe, withdraw, close, relist and prune keep the tables equal to a new build', (t) => {
  const store = openStore(); t.after(() => store.close());
  const random = seededRandom(23), all = generatedJobs(420, 12, random);
  let at = WINDOW_AT, listed = all.slice(0, 300), waiting = all.slice(300);
  sweepWindow(store, listed, at);
  const seen = { withdrawn: 0, relisted: 0, pruned: 0 }; let away = [];
  for (let round = 1; round <= 12; round++) {
    at += round % 4 === 0 ? 26 * HOUR : HOUR;
    const inWindow = (job) => Date.parse(job.firstObserved) >= at - 14 * DAY_MS;
    const leaving = listed.filter((job, index) => inWindow(job) && index % 17 === round % 17);
    const returning = away.filter((job, index) => inWindow(job) && index % 2 === 0);
    listed = [...listed.filter((job) => inWindow(job) && !leaving.includes(job)), ...returning, ...waiting.splice(0, 12).map((job) => ({ ...job, firstObserved: new Date(at - HOUR).toISOString() }))]
      .map((job, index) => index % 13 !== round ? job : { ...job, title: `${job.title} ${round}`, companyId: `company-${round % 5}`,
        locations: [{ id: null, name: `Town ${round}, Austria`, workplace: 'hybrid', geoType: 'city' }], locales: ['de-AT'], seniority: null });
    away = [...away.filter((job) => !returning.includes(job)), ...leaving];
    // Descriptions are read some sweeps after their posting and change now and
    // then; a sweep that reads none keeps what is stored.
    const described = new Set(listed.filter((job, index) => index % 11 === round).map((job) => job.id));
    listed = listed.map((job) => described.has(job.id) ? { ...job, bodyText: `Text ${round}. `.repeat(job.id.length % 2 ? 40 : 5) } : job);
    sweepWindow(store, listed.map((job, index) => described.has(job.id) || index % 5 === 0 || returning.some((back) => back.id === job.id) ? job : { ...job, bodyText: null }), at, leaving.filter((_, index) => index % 2).map((job) => ({ id: job.id, active: false, reserved: false, observedAt: new Date(at).toISOString() })));
    seen.withdrawn += leaving.length; seen.relisted += returning.length;
    seen.pruned = all.length - waiting.length - store.db.prepare('SELECT count(*) AS n FROM justup_jobs').get().n;
    const rebuilt = openStore();
    try { sweepWindow(rebuilt, listed, at); assert.deepEqual(searchState(store.db), searchState(rebuilt.db), `round ${round}`); } finally { rebuilt.close(); }
  }
  const keys = store.db.prepare('SELECT count(evidence_key) AS some,count(*) AS n FROM justup_job_feed').get();
  assert.ok(keys.some > 10 && keys.some < keys.n);
  for (const [name, count] of Object.entries(seen)) assert.ok(count > 0, name);
});

test('an unchanged sweep and an unreadable description change no search row', (t) => {
  const store = openStore(); t.after(() => store.close());
  const jobs = generatedJobs(40, 5, seededRandom(3)).filter((job) => Date.parse(job.firstObserved) > WINDOW_AT - 13 * DAY_MS);
  sweepWindow(store, jobs, WINDOW_AT);
  const rows = () => store.db.prepare('SELECT * FROM justup_job_feed').all(), before = rows();
  sweepWindow(store, jobs, WINDOW_AT + HOUR);
  const sweep = store.beginSweep(WINDOW_AT + 2 * HOUR), at = new Date(WINDOW_AT + 2 * HOUR).toISOString();
  sweep.stage(jobs.map((job) => ({ ...job, evidence: { ...job.evidence, metadataFetchedAt: at } })));
  sweep.describe(jobs[0].id, { bodyText: null, evidence: { ...jobs[0].evidence, bodyFetchedAt: at, bodyError: 'body_missing' } });
  sweep.commit({ verifiedAt: WINDOW_AT + 2 * HOUR, found: jobs.length }); sweep.discard();
  assert.deepEqual(rows(), before);
});

test('a new description changes only the evidence key, which follows what the AI filter would judge', (t) => {
  const store = openStore(); t.after(() => store.close());
  const job = { ...generatedJobs(1, 1, seededRandom(1))[0], firstObserved: new Date(WINDOW_AT - DAY_MS).toISOString() };
  const row = () => ({ ...store.db.prepare('SELECT * FROM justup_job_feed').get() }), text = 'Repairs glacier instruments. '.repeat(10);
  sweepWindow(store, [job], WINDOW_AT); const bare = row(); assert.equal(bare.evidence_key, null);
  sweepWindow(store, [{ ...job, bodyText: text }], WINDOW_AT + HOUR); const first = row();
  assert.match(first.evidence_key, /^[a-f0-9]{64}$/u); assert.deepEqual({ ...first, evidence_key: null }, bare);
  sweepWindow(store, [{ ...job, bodyText: text }], WINDOW_AT + 2 * HOUR); assert.deepEqual(row(), first);
  sweepWindow(store, [{ ...job, bodyText: `${text}!` }], WINDOW_AT + 3 * HOUR); const edited = row(); assert.notEqual(edited.evidence_key, first.evidence_key);
  sweepWindow(store, [{ ...job, title: 'Renamed' }], WINDOW_AT + 4 * HOUR); assert.notEqual(row().evidence_key, edited.evidence_key);
  sweepWindow(store, [{ ...job, bodyText: 'Too short.' }], WINDOW_AT + 5 * HOUR); assert.equal(row().evidence_key, null);
  const stored = store.db.prepare('SELECT data_json,body_text,evidence_hash FROM justup_jobs').get();
  assert.equal(evidenceKey({ ...JSON.parse(stored.data_json), bodyText: stored.body_text, evidenceHash: stored.evidence_hash }), null);
});

test('a refused sweep leaves the search tables unchanged', (t) => {
  const store = openWindowStore({ count: 300 }); t.after(() => store.close());
  const before = searchState(store.db), at = WINDOW_AT + 30_000;
  const renamed = generatedJobs(300, 40, seededRandom(7)).filter((job) => Date.parse(job.firstObserved) >= at - 14 * DAY_MS).map((job) => ({ ...job, title: 'Renamed' }));
  // One sweep loses most listings; the other started before the stored one ended.
  assert.throws(() => sweepWindow(store, renamed.slice(0, 20), WINDOW_AT + HOUR), { code: 'sweep_incomplete' });
  assert.throws(() => sweepWindow(store, renamed, at), { code: 'stale_import' });
  assert.deepEqual(searchState(store.db), before);
});

test('a failure after the search rows are written rolls them back with the postings', (t) => {
  const store = openWindowStore({ count: 300 }); t.after(() => store.close());
  const at = WINDOW_AT + HOUR, listed = generatedJobs(300, 40, seededRandom(7)).filter((job) => Date.parse(job.firstObserved) >= at - 14 * DAY_MS);
  // New, changed and withdrawn postings in one sweep.
  const next = [...listed.slice(5).map((job, index) => index % 9 ? job : { ...job, title: 'Renamed' }), { ...listed[5], id: 'added' }];
  const state = () => ({ search: searchState(store.db), jobs: store.db.prepare('SELECT * FROM justup_jobs ORDER BY id').all() }), before = state();
  // The run record is written last.
  store.db.exec("CREATE TRIGGER fail_run BEFORE INSERT ON justup_ingest_runs BEGIN SELECT RAISE(ABORT,(SELECT count(*) FROM justup_job_feed WHERE title_fold='renamed')||' renamed rows written'); END");
  assert.throws(() => sweepWindow(store, next, at), /^Error: [1-9]\d* renamed rows written$/u);
  assert.deepEqual(state(), before);
  store.db.exec('DROP TRIGGER fail_run');
  sweepWindow(store, next, at); assert.notDeepEqual(state(), before);
});

const recent = (count, seed, days = 12) => generatedJobs(count, 5, seededRandom(seed)).filter((job) => Date.parse(job.firstObserved) > WINDOW_AT - days * DAY_MS);
// The number of parts of the title index: FTS5 keeps the part in the high bits of a page's ID.
const segments = (db) => db.prepare('SELECT count(DISTINCT id>>37) AS n FROM justup_job_titles_data WHERE id>10').get().n;
const extraTables = (db) => db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND (name LIKE '%\\_old%' ESCAPE '\\' OR name LIKE '%\\_next%' ESCAPE '\\')").all().map((row) => row.name);
// Every table and index, as SQLite records it. A renamed table has a quoted name.
const schema = (db) => db.prepare('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name').all()
  .map((row) => ({ ...row, sql: row.sql?.replaceAll('"', '').replace(/CREATE (VIRTUAL )?TABLE '(\w+)'/u, 'CREATE $1TABLE $2').replaceAll(/\s+/gu, ' ') }));
// Rows as another version of the rules could have left them.
const writeOtherRows = (db, version = '0') => db.exec(`DELETE FROM justup_job_titles; INSERT INTO justup_job_titles(rowid,title) SELECT seq,'old '||title_fold FROM justup_job_feed;
  UPDATE justup_job_feed SET title_fold='old '||title_fold,evidence_key='old'; UPDATE justup_value_set_members SET value='old '||value; UPDATE justup_search_rules SET version='${version}'`);
function sweepOf(store, jobs, at) {
  const sweep = store.beginSweep(at), iso = new Date(at).toISOString();
  sweep.stage(jobs.map((job) => ({ ...job, evidence: { ...job.evidence, metadataFetchedAt: iso } })));
  return { ...sweep, finish: () => sweep.commit({ verifiedAt: at, found: jobs.length }) };
}
function fileStore(t) {
  const directory = mkdtempSync(join(tmpdir(), 'justup-search-')), path = join(directory, 'store.sqlite'), stores = [];
  t.after(() => { for (const store of stores) store.close(); rmSync(directory, { recursive: true }); });
  return () => { const store = openStore(path); stores.push(store); return store; };
}

// A tenth of the titles is new, which leaves its own part of the index: one that replaces most titles would merge itself.
const retitled = (jobs, round) => jobs.map((job, index) => (index % 10 === round ? { ...job, title: `${job.title} ${round}` } : job));

test('the title index is merged once a UTC day, in steps, and answers the same', (t) => {
  const store = openStore(), { db } = store; t.after(() => store.close());
  const merge = (options) => [...store.compactSearch(options)].length;
  assert.equal(merge(), 0);
  const jobs = recent(600, 5);
  sweepWindow(store, jobs, WINDOW_AT);
  const before = searchState(db);
  assert.ok(merge() > 0); assert.deepEqual(searchState(db), before);
  sweepWindow(store, retitled(jobs, 1), WINDOW_AT + HOUR);
  assert.equal(merge(), 0, 'the same day'); assert.ok(segments(db) > 1);
  sweepWindow(store, jobs, WINDOW_AT + 13 * HOUR);
  assert.ok(merge({ pages: 1 }) > 1, 'more than one step'); assert.equal(segments(db), 1); assert.deepEqual(searchState(db), before);
});

test('a title merge that stops halfway goes on after the next sweep of the same day', (t) => {
  const store = openStore(), { db } = store; t.after(() => store.close());
  const jobs = recent(600, 5);
  for (const round of [0, 1]) sweepWindow(store, retitled(jobs, round), WINDOW_AT + round * HOUR);
  const before = searchState(db);
  for (const _ of store.compactSearch({ pages: 1 })) break;
  assert.ok(segments(db) > 1); assert.equal(searchRules(db).merged_on, null); assert.deepEqual(searchState(db), before);
  sweepWindow(store, jobs, WINDOW_AT + 3 * HOUR);
  assert.ok([...store.compactSearch({ pages: 1 })].length > 1); assert.equal(segments(db), 1);
  assert.equal([...store.compactSearch()].length, 0);
});

test('a sweep that finds rows of other rules writes every row anew and swaps them in with its commit', (t) => {
  const open = fileStore(t), store = open(), reader = open(), jobs = recent(300, 7), at = WINDOW_AT + HOUR;
  // Some titles change, some postings are gone, one is new and one is withheld because it changes its discovery time.
  const next = jobs.slice(5).map((job, index) => (index % 9 ? job : { ...job, title: `${job.title} new`, bodyText: null }));
  next.push({ ...jobs[0], id: 'added', companyId: 'company-new', companyName: 'A New Company' }); next[3] = { ...next[3], firstObserved: new Date(Date.parse(next[3].firstObserved) + 1000).toISOString() };
  sweepWindow(store, jobs.map((job, index) => (index % 4 ? job : { ...job, bodyText: `${job.title} `.repeat(40) })), WINDOW_AT);
  const plain = openStore(); t.after(() => plain.close());
  sweepWindow(plain, jobs.map((job, index) => (index % 4 ? job : { ...job, bodyText: `${job.title} `.repeat(40) })), WINDOW_AT);
  assert.equal(sweepOf(plain, next, at).finish().rebuilt, false);
  writeOtherRows(store.db);
  const objects = schema(store.db);
  const catalogue = (db) => db.prepare('SELECT * FROM justup_catalogue ORDER BY position').all(), listedBefore = catalogue(reader.db);
  assert.ok(objects.some((row) => row.type === 'index' && row.sql && row.tbl_name === 'justup_value_set_members'));
  const other = reader.db.prepare('SELECT * FROM justup_job_feed ORDER BY id').all(), sweep = sweepOf(store, next, at);
  assert.equal(sweep.rebuildsSearch(), true);
  let batches = 0;
  for (const spent of sweep.rebuildSearch({ batch: 100 })) {
    assert.ok(spent >= 0); assert.equal(store.db.isTransaction, false); batches++;
    // Another process writes between two batches and still reads the earlier set.
    reader.recordFailedRun({ startedAt: 1, finishedAt: 2 + batches, error: 'test' });
    assert.deepEqual(reader.db.prepare('SELECT * FROM justup_job_feed ORDER BY id').all(), other);
    assert.deepEqual(catalogue(reader.db), listedBefore);
    assert.equal(searchPage(reader.db, { titleAny: ['old '] }, { ...bounds(FULL, WINDOW_AT), limit: 5 }).length, 5);
  }
  assert.equal(batches, Math.ceil(next.length / 100));
  assert.equal(sweep.finish().rebuilt, true);
  // The catalogue changes in the same commit.
  assert.deepEqual(catalogue(reader.db), catalogue(plain.db)); assert.equal(catalogue(reader.db).some((row) => row.id === 'company-new'), true); assert.equal(listedBefore.some((row) => row.id === 'company-new'), false);
  assert.deepEqual(searchState(reader.db), searchState(plain.db)); assert.deepEqual(extraTables(store.db), []);
  assert.deepEqual(schema(store.db), objects, 'the swap keeps every table and index');
  assert.deepEqual({ ...searchRules(store.db) }, { version: SEARCH_RULES, building: null, merged_on: null });
  // The next sweep writes differences again, and both stores stay equal.
  for (const each of [store, plain]) { const again = sweepOf(each, jobs, at + HOUR); assert.equal(again.rebuildsSearch(), false); assert.deepEqual([...again.rebuildSearch()], []); again.finish(); }
  assert.deepEqual(searchState(store.db), searchState(plain.db));
  assert.deepEqual(store.db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('a killed rebuild changes nothing, and the next sweep starts again', (t) => {
  const open = fileStore(t), jobs = recent(200, 9), killed = open();
  sweepWindow(killed, jobs, WINDOW_AT);
  const before = searchState(killed.db); writeOtherRows(killed.db, '9/later'); // Also when an earlier release runs again.
  const other = killed.db.prepare('SELECT * FROM justup_job_feed').all();
  for (const _ of sweepOf(killed, jobs, WINDOW_AT + HOUR).rebuildSearch({ batch: 50 })) break;
  assert.ok(extraTables(killed.db).length > 0); assert.equal(searchRules(killed.db).version, '9/later');
  assert.deepEqual(killed.db.prepare('SELECT * FROM justup_job_feed').all(), other);
  const store = open(); assert.equal(sweepOf(store, jobs, WINDOW_AT + 2 * HOUR).finish().rebuilt, true);
  assert.deepEqual(searchState(store.db), before); assert.deepEqual(extraTables(store.db), []);
});

test('after a killed rebuild an ordinary sweep of the earlier release drops the second set', (t) => {
  const open = fileStore(t), jobs = recent(200, 9), store = open();
  sweepWindow(store, jobs, WINDOW_AT);
  const before = searchState(store.db), setVersion = (version) => store.db.prepare('UPDATE justup_search_rules SET version=?').run(version);
  setVersion('0'); for (const _ of sweepOf(store, jobs, WINDOW_AT + HOUR).rebuildSearch({ batch: 50 })) break;
  assert.ok(extraTables(store.db).length > 0); assert.notEqual(searchRules(store.db).building, null);
  // For the earlier release its own rules wrote the stored rows.
  setVersion(SEARCH_RULES);
  const earlier = open(); assert.equal(sweepOf(earlier, jobs, WINDOW_AT + 2 * HOUR).finish().rebuilt, false);
  assert.deepEqual(extraTables(earlier.db), []); assert.equal(searchRules(earlier.db).building, null); assert.deepEqual(searchState(earlier.db), before);
});

test('stored rows without a recorded version are written anew', (t) => {
  const open = fileStore(t), jobs = recent(60, 9), store = open();
  assert.equal(searchRules(store.db).version, SEARCH_RULES);
  sweepWindow(store, jobs, WINDOW_AT); const before = searchState(store.db);
  writeOtherRows(store.db); store.db.exec('DROP TABLE justup_search_rules');
  const next = open(); assert.equal(searchRules(next.db).version, '');
  assert.equal(sweepOf(next, jobs, WINDOW_AT + HOUR).finish().rebuilt, true); assert.deepEqual(searchState(next.db), before);
});

test('tables that a stopped process left are dropped by the next sweep', (t) => {
  const store = openStore(), jobs = recent(60, 9); t.after(() => store.close());
  sweepWindow(store, jobs, WINDOW_AT);
  const before = searchState(store.db);
  store.db.exec('CREATE TABLE justup_job_feed_old(x); CREATE VIRTUAL TABLE justup_job_titles_next USING fts5(title)');
  sweepWindow(store, jobs, WINDOW_AT + HOUR);
  assert.deepEqual(extraTables(store.db), []); assert.deepEqual(searchState(store.db), before);
});

test('of two rebuilds at once the later one wins, and a sweep that another overtook is refused', (t) => {
  const open = fileStore(t), [first, second] = [open(), open()], jobs = recent(200, 9);
  sweepWindow(first, jobs, WINDOW_AT);
  const before = searchState(first.db); writeOtherRows(first.db);
  const early = sweepOf(first, jobs, WINDOW_AT + HOUR), late = sweepOf(second, jobs, WINDOW_AT + HOUR + 1);
  const steps = early.rebuildSearch({ batch: 50 }); steps.next();
  const own = late.rebuildSearch({ batch: 50 }); own.next();
  assert.throws(() => steps.next(), { code: 'stale_import', status: 409 });
  for (const _ of own);
  assert.equal(late.finish().rebuilt, true); assert.deepEqual(searchState(first.db), before);
  // A finished build does not replace the tables of a sweep that committed after it started.
  writeOtherRows(first.db);
  const slow = sweepOf(first, jobs, WINDOW_AT + 2 * HOUR); for (const _ of slow.rebuildSearch());
  assert.equal(sweepOf(second, jobs, WINDOW_AT + 2 * HOUR + 1).finish().rebuilt, true);
  assert.throws(() => slow.finish(), { code: 'stale_import' }); assert.deepEqual(searchState(first.db), before);
});

test('a description read after the rebuild is part of it', (t) => {
  const store = openStore(), jobs = recent(60, 9); t.after(() => store.close());
  sweepWindow(store, jobs, WINDOW_AT); writeOtherRows(store.db);
  const at = WINDOW_AT + HOUR, sweep = sweepOf(store, jobs, at), text = 'A long enough description. '.repeat(20), read = new Date(at).toISOString();
  for (const _ of sweep.rebuildSearch());
  sweep.describe(jobs[0].id, { bodyText: text, evidence: { ...jobs[0].evidence, metadataFetchedAt: read, bodyFetchedAt: read, textSha256: createHash('sha256').update(text).digest('hex'), bodyBytes: Buffer.byteLength(text) } });
  sweep.finish();
  assert.notEqual(store.db.prepare('SELECT evidence_key FROM justup_job_feed WHERE id=?').get(jobs[0].id).evidence_key, null);
});

test('rules that give another result need another version', () => {
  // When this fails, raise the number in SEARCH_RULES and record it here with the new digests.
  const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 12);
  const job = { id: 'a', title: 'Engineer', companyName: 'Example', bodyText: 'Work with others. '.repeat(30), evidenceHash: 'h', locations: [{ name: 'Bern, Switzerland', workplace: 'hybrid' }], locales: ['de-CH'],
    employmentTypes: ['full_time'], seniority: { id: 'lead', name: 'Lead' }, evidence: { aiEligible: true, truncated: false, normalizationVersion: 1 } };
  const store = openStore();
  try {
    sweepWindow(store, recent(80, 3), WINDOW_AT);
    const { sets, members } = searchState(store.db);
    assert.deepEqual({ rules: SEARCH_RULES.split('/')[0],
      fold: digest([' ＵＸ  Lead ', 'STRASSE Straße', 'İstanbul', 'Café', '№ 5', ''].map(fold)),
      languageRanges: digest(['en', 'de-CH', 'pt-BR', 'nb-NO', 'zh-Hant-TW', 'sr-Latn-RS', 'es-419', 'yue'].map((tag) => [...languageRanges(tag)])),
      evidenceKey: digest([job, { ...job, title: 'Cook' }, { ...job, companyName: 'Other' }, { ...job, evidenceHash: 'i' }, { ...job, locations: [] }, { ...job, locales: ['en'] }, { ...job, bodyText: 'short' }, { ...job, bodyText: null },
        { ...job, evidence: { ...job.evidence, truncated: true } }].map(evidenceKey)),
      values: digest([sets, members]) }, { rules: '1', fold: '9c483e8210e7', languageRanges: 'c5cb8c2bf343', evidenceKey: 'ca7754c5098f', values: '5f509741fb13' });
  } finally { store.close(); }
});

test('a search folds each term once and no title, and an oversized term matches nothing', (t) => {
  const store = openWindowStore({ count: 300 }); t.after(() => store.close());
  const at = WINDOW_AT + 60_000, terms = ['Engineer', 'ＵＸ', 'manager'], range = { ...bounds(FULL, at), limit: 13 };
  const normalize = String.prototype.normalize; let folds = 0;
  String.prototype.normalize = function (...form) { folds++; return normalize.apply(this, form); };
  t.after(() => { String.prototype.normalize = normalize; });
  const folded = (read) => { folds = 0; read(); return folds; };
  assert.equal(folded(() => assert.equal(searchPage(store.db, { titleAny: terms }, range).length, 13)), terms.length);
  assert.equal(folded(() => assert.ok(countMatches(store.db, { titleAny: terms }, { after: at - 14 * DAY_MS, upper: at }) > 13)), terms.length);
  const marks = `e${'\u0315'.repeat(50)}${'\u0316'.repeat(49)}`;
  for (const oversized of [marks, 'engineer '.repeat(12)]) {
    assert.equal(folded(() => assert.deepEqual(searchPage(store.db, { titleAny: [oversized] }, range), [])), 0);
    assert.deepEqual(searchPage(store.db, { titleAny: [oversized, 'Engineer'] }, range), searchPage(store.db, { titleAny: ['Engineer'] }, range));
  }
});

test('titles and terms fold width, case and surrounding space', () => assert.equal(fold(' ＵＸ Lead '), 'ux lead'));
