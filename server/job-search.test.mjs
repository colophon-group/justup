// The search tables answer every filter like the per-posting definition, and
// sweeps keep them equal to tables built from nothing.
// Loaded first: the module must not depend on another one having loaded it.
import { countMatches, fold, matchingIds, SEARCH_RULES, searchPage, searchRules } from './job-search.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DAY_MS, finish, openStore } from './store.mjs';
import { widerEmploymentTypes } from './employment-types.mjs';
import { primaryFilter } from './intent.mjs';
import { fingerprint } from './jev.mjs';
import { languageRanges } from './language-tags.mjs';
import { removeForGood } from './removals.mjs';
import { databaseFile } from './fixtures/database-file.mjs';
import { generatedJobs, misleadStatistics, openWindowStore, postingAccess, READERS, recordReads, searchState, seededRandom, sweepWindow, windowJobs, WINDOW_AT } from './fixtures/window-store.mjs';

const HOUR = 3_600_000, FULL = READERS.full, GUEST = READERS.guest;
const bounds = (viewer, at) => ({ lower: at - 14 * DAY_MS, upper: at - (viewer === FULL ? 0 : 2 * DAY_MS) });

test('random filters give the postings, order, pages and counts of the filter definition', (t) => {
  const store = openWindowStore(); t.after(() => store.close());
  const at = WINDOW_AT + 60_000, recorded = recordReads(store.db), random = seededRandom(11);
  const values = {
    companyInclude: Array.from({ length: 41 }, (_, index) => `company-${index}`), companyExclude: Array.from({ length: 12 }, (_, index) => `company-${index}`),
    titleAny: ['engineer', 'ENGINEER ', 'ux', 'ＵＸ', 'qa', 'k', '"it"', '"', 'data eng', 'OR', '*', 'absent title', 'cook', '99', 'lead -'],
    // Germany, Bavaria, Berlin, DACH, EMEA, France, Canada, London, a metro area, an unknown ID, sent names.
    locations: ['2921044', '2951839', '2950159', '5', '1', '3017382', '6251999', '2643743', 'area:copenhagen', '1000000001', 'sent:newtown', 'sent:remote', 'sent:nowhere'],
    workplaces: ['onsite', 'remote', 'hybrid'], employmentTypes: ['full_time', 'part_time', 'contract', 'volunteer', 'full_or_part'],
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
    const asked = [...matches.slice(0, 40), ...jobs.slice(index % 50, index % 50 + 40)].map((job) => job.id).filter((id, at, all) => all.indexOf(id) === at);
    assert.deepEqual([...matchingIds(recorded.db, filters, [...asked, 'unknown'], bounds(viewer, at))].sort(), asked.filter((id) => expected.includes(id)).sort(), label);
    // A filter that can match nothing is answered without reading a posting.
    for (const { sql, rows: count } of recorded.reads().filter(({ sql }) => !sql.endsWith('AND (0)'))) { assert.ok(count <= (sql.includes('LIMIT') ? limit : 80)); assert.deepEqual(postingAccess(store.db, sql), sql.includes('justup_jobs j') ? ['sqlite_autoindex_justup_jobs_1'] : [], sql); }
  }
  assert.ok(matched > cases.length / 2, `${matched} of ${cases.length} cases match postings`);
});

test('a search page and count walk the narrow table in order whatever the statistics say', (t) => {
  const store = openWindowStore({ count: 300 }); t.after(() => store.close()); misleadStatistics(store.db);
  const recorded = recordReads(store.db), at = WINDOW_AT + 60_000;
  const filters = { companyInclude: ['company-0', 'company-7'], companyExclude: ['company-3'], titleAny: ['engineer', 'ux'], locations: ['2921044'], workplaces: ['remote'], employmentTypes: ['full_time'], postingLanguages: ['de'], seniority: ['senior'] };
  searchPage(recorded.db, filters, { ...bounds(FULL, at), limit: 13 }); countMatches(recorded.db, filters, { after: at - 2 * DAY_MS, upper: at });
  const searches = recorded.reads().filter(({ sql }) => sql.includes('justup_job_feed')); assert.equal(searches.length, 2);
  matchingIds(recorded.db, filters, ['job-1'], bounds(FULL, at));
  const [{ sql: named }] = recorded.reads().filter(({ sql }) => sql.includes('justup_job_feed')), steps = store.db.prepare(`EXPLAIN QUERY PLAN ${named}`).all().map((step) => step.detail);
  assert.ok(steps.some((step) => /^SEARCH f USING PRIMARY KEY \(first_seen_at=\? AND id=\?\)$/u.test(step)), steps.join('; '));
  assert.ok(!steps.some((step) => step.includes('justup_job_titles')), steps.join('; '));
  assert.deepEqual(postingAccess(store.db, named), ['sqlite_autoindex_justup_jobs_1']);
  for (const { sql } of searches) {
    const plan = store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((step) => step.detail);
    assert.ok(plan.includes('SEARCH f USING PRIMARY KEY (first_seen_at>? AND first_seen_at<?)'), plan.join('; '));
    assert.equal(plan.filter((step) => step === 'SEARCH justup_value_set_members USING PRIMARY KEY (kind=? AND value=?)').length, 5, plan.join('; '));
    assert.equal(plan.some((step) => /^SCAN (?:[fj]$|justup_)|AUTOMATIC|USE TEMP B-TREE FOR (?:LAST TERM OF )?ORDER BY/u.test(step) && !step.startsWith('SCAN justup_job_titles VIRTUAL')), false, plan.join('; '));
  }
});

test('a posting matches by its place, the region and country around it and every wider language range, and offers only its own values', (t) => {
  const store = openStore(); t.after(() => store.close());
  const [job] = generatedJobs(1, 1, seededRandom(1));
  sweepWindow(store, [{ ...job, locales: ['nb-NO'], locations: [{ id: '2657896', name: 'Zurich', workplace: null }, { id: '1000000001', name: 'Neu-Zürich, Switzerland', workplace: 'remote' }], seniority: null, employmentTypes: [] }], WINDOW_AT);
  const members = store.db.prepare('SELECT kind,value,observed FROM justup_value_set_members ORDER BY kind,observed DESC,value').all().map((row) => Object.values(row).join('|'));
  assert.deepEqual(members, ['language|nb-NO|1', 'language|nb|0', 'language|no|0', 'location|2657896|1', 'location|sent:neu zurich switzerland|1', 'location|2657895|0', 'location|2658434|0', 'workplace|remote|1']);
});

test('sweeps that add, change, withdraw, close, relist and prune keep the tables equal to a new build', (t) => {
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
        locations: [{ id: null, name: `Town ${round}, Austria`, workplace: 'hybrid' }], locales: ['de-AT'], seniority: null });
    away = [...away.filter((job) => !returning.includes(job)), ...leaving];
    sweepWindow(store, listed, at, leaving.filter((_, index) => index % 2).map((job) => ({ id: job.id, active: false, reserved: false, observedAt: new Date(at).toISOString() })));
    seen.withdrawn += leaving.length; seen.relisted += returning.length;
    seen.pruned = all.length - waiting.length - store.db.prepare('SELECT count(*) AS n FROM justup_jobs').get().n;
    const rebuilt = openStore();
    try { sweepWindow(rebuilt, listed, at); assert.deepEqual(searchState(store.db), searchState(rebuilt.db), `round ${round}`); } finally { rebuilt.close(); }
  }
  for (const [name, count] of Object.entries(seen)) assert.ok(count > 0, name);
});

test('an unchanged sweep changes no search row', (t) => {
  const store = openStore(); t.after(() => store.close());
  const jobs = generatedJobs(40, 5, seededRandom(3)).filter((job) => Date.parse(job.firstObserved) > WINDOW_AT - 13 * DAY_MS);
  sweepWindow(store, jobs, WINDOW_AT);
  const rows = () => store.db.prepare('SELECT * FROM justup_job_feed').all(), before = rows();
  sweepWindow(store, jobs, WINDOW_AT + HOUR);
  assert.deepEqual(rows(), before);
});

test('every search row has the key of the posting version a verdict belongs to', (t) => {
  const store = openWindowStore({ count: 300 }); t.after(() => store.close());
  const rows = store.db.prepare('SELECT f.evidence_key AS key,j.data_json AS json FROM justup_job_feed f JOIN justup_jobs j ON j.id=f.id').all();
  assert.ok(rows.length > 200);
  for (const { key, json } of rows) assert.equal(key, fingerprint(JSON.parse(json)));
  const one = openStore(); t.after(() => one.close());
  const job = { ...generatedJobs(1, 1, seededRandom(1))[0], firstObserved: new Date(WINDOW_AT - DAY_MS).toISOString() };
  let at = WINDOW_AT;
  const key = (fields) => { sweepWindow(one, [{ ...job, ...fields }], at += HOUR); return one.db.prepare('SELECT evidence_key AS key FROM justup_job_feed').get().key; };
  const first = key({});
  assert.match(first, /^[a-f0-9]{64}$/u);
  assert.equal(key({ employmentTypes: ['contract'], seniority: null, locales: ['pl'] }), first);
  assert.notEqual(key({ title: 'Renamed' }), first); assert.notEqual(key({ companyName: 'Renamed' }), first);
  assert.equal(key({}), first);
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
  const directory = mkdtempSync(join(tmpdir(), 'justup-search-')), path = databaseFile(join(directory, 'store.sqlite')), stores = [];
  t.after(() => { for (const store of stores) store.close(); rmSync(directory, { recursive: true, force: true }); });
  return () => { const store = openStore(path); stores.push(store); return store; };
}
// A tenth of the titles is new, which leaves its own part of the index: one that replaces most titles would merge itself.
const retitled = (jobs, round) => jobs.map((job, index) => (index % 10 === round ? { ...job, title: `${job.title} ${round}` } : job));

test('the title index is merged once a UTC day, in steps, and answers the same', (t) => {
  const store = openStore(), { db } = store; t.after(() => store.close());
  assert.equal(finish(store.compactSearch()), false);
  const jobs = recent(600, 5);
  sweepWindow(store, jobs, WINDOW_AT);
  const before = searchState(db);
  assert.equal(finish(store.compactSearch()), true); assert.deepEqual(searchState(db), before);
  sweepWindow(store, retitled(jobs, 1), WINDOW_AT + HOUR);
  assert.equal(finish(store.compactSearch()), false, 'the same day'); assert.ok(segments(db) > 1);
  sweepWindow(store, jobs, WINDOW_AT + 13 * HOUR);
  let steps = 0; for (const _ of store.compactSearch({ pages: 1 })) steps++;
  assert.ok(steps > 1, 'more than one step'); assert.equal(segments(db), 1); assert.deepEqual(searchState(db), before);
});

test('a title merge that stops halfway goes on after the next sweep of the same day', (t) => {
  const store = openStore(), { db } = store; t.after(() => store.close());
  const jobs = recent(600, 5);
  for (const round of [0, 1]) sweepWindow(store, retitled(jobs, round), WINDOW_AT + round * HOUR);
  const before = searchState(db);
  for (const _ of store.compactSearch({ pages: 1 })) break;
  assert.ok(segments(db) > 1); assert.equal(searchRules(db).merged_on, null); assert.deepEqual(searchState(db), before);
  sweepWindow(store, jobs, WINDOW_AT + 3 * HOUR);
  let steps = 0; for (const _ of store.compactSearch({ pages: 1 })) steps++;
  assert.ok(steps > 1); assert.equal(segments(db), 1);
  assert.equal(finish(store.compactSearch()), false);
});

test('a sweep that finds rows of other rules writes every row anew and swaps them in with its commit', (t) => {
  const open = fileStore(t), store = open(), reader = open(), jobs = recent(300, 7), at = WINDOW_AT + HOUR;
  // Some titles change, some postings are gone, one is new and one is withheld because it changes its discovery time.
  const next = jobs.slice(5).map((job, index) => (index % 9 ? job : { ...job, title: `${job.title} new` }));
  next.push({ ...jobs[0], id: 'added', companyId: 'company-new', companyName: 'A New Company' });
  next[3] = { ...next[3], firstObserved: new Date(Date.parse(next[3].firstObserved) + 1000).toISOString() };
  sweepWindow(store, jobs, WINDOW_AT);
  const plain = openStore(); t.after(() => plain.close());
  sweepWindow(plain, jobs, WINDOW_AT);
  assert.equal(sweepOf(plain, next, at).finish().rebuilt, false);
  writeOtherRows(store.db);
  const objects = schema(store.db);
  assert.ok(objects.some((row) => row.type === 'index' && row.sql && row.tbl_name === 'justup_value_set_members'));
  const other = reader.db.prepare('SELECT * FROM justup_job_feed ORDER BY id').all(), sweep = sweepOf(store, next, at);
  assert.equal(sweep.rebuildsSearch(), true);
  let batches = 0;
  for (const ms of sweep.rebuildSearch({ batch: 100 })) {
    batches++; assert.ok(ms >= 0);
    // Readers see only the earlier set while the second one is built.
    assert.deepEqual(reader.db.prepare('SELECT * FROM justup_job_feed ORDER BY id').all(), other);
  }
  assert.equal(batches, Math.ceil(next.length / 100));
  assert.equal(sweep.finish().rebuilt, true);
  assert.deepEqual(searchState(reader.db), searchState(plain.db)); assert.deepEqual(extraTables(store.db), []);
  assert.deepEqual(schema(store.db), objects, 'the swap keeps every table and index');
  assert.deepEqual({ ...searchRules(store.db) }, { version: SEARCH_RULES, building: null, merged_on: null });
  // The next sweep writes differences again, and both stores stay equal.
  for (const each of [store, plain]) { const again = sweepOf(each, jobs, at + HOUR); assert.equal(again.rebuildsSearch(), false); assert.deepEqual([...again.rebuildSearch()], []); again.finish(); }
  assert.deepEqual(searchState(store.db), searchState(plain.db));
});

test('a killed rebuild changes nothing, and the next sweep starts again', (t) => {
  const open = fileStore(t), jobs = recent(200, 9), store = open();
  sweepWindow(store, jobs, WINDOW_AT);
  const before = searchState(store.db); writeOtherRows(store.db);
  for (const _ of sweepOf(store, jobs, WINDOW_AT + HOUR).rebuildSearch({ batch: 50 })) break;
  assert.ok(extraTables(store.db).length > 0);
  // A fresh connection sees the earlier set, and its sweep builds cleanly.
  const next = open();
  assert.notEqual(searchRules(next.db).version, SEARCH_RULES);
  assert.equal(sweepOf(next, jobs, WINDOW_AT + 2 * HOUR).finish().rebuilt, true);
  assert.deepEqual(searchState(next.db), before); assert.deepEqual(extraTables(next.db), []);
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

test('stored rows with an older recorded version are written anew', (t) => {
  const open = fileStore(t), jobs = recent(60, 9), store = open();
  assert.equal(searchRules(store.db).version, SEARCH_RULES);
  sweepWindow(store, jobs, WINDOW_AT); const before = searchState(store.db);
  writeOtherRows(store.db); store.db.exec("UPDATE justup_search_rules SET version=''");
  const next = open(); assert.equal(searchRules(next.db).version, '');
  assert.equal(sweepOf(next, jobs, WINDOW_AT + HOUR).finish().rebuilt, true); assert.deepEqual(searchState(next.db), before);
});

test('tables that a stopped process left are dropped by the next sweep', (t) => {
  const store = openStore(), jobs = recent(60, 9); t.after(() => store.close());
  sweepWindow(store, jobs, WINDOW_AT);
  store.db.exec('CREATE TABLE justup_job_feed_old(x INT); CREATE TABLE justup_value_sets_next(x INT)');
  assert.equal(sweepOf(store, jobs, WINDOW_AT + HOUR).finish().rebuilt, false);
  assert.deepEqual(extraTables(store.db), []);
});

test('of two rebuilds the later one wins, and a sweep that another overtook is refused', (t) => {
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

test('a posting removed during a rebuild stays out of the swapped search tables', (t) => {
  const open = fileStore(t), [store, other] = [open(), open()], jobs = recent(120, 11);
  sweepWindow(store, jobs, WINDOW_AT); writeOtherRows(store.db);
  const sweep = sweepOf(store, jobs, WINDOW_AT + HOUR), removed = jobs[10];
  for (const _ of sweep.rebuildSearch({ batch: 40 }));
  other.transaction(() => removeForGood(other.db, 'posting', removed.id, WINDOW_AT + HOUR));
  assert.equal(sweep.finish().rebuilt, true);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM justup_job_feed WHERE id=?').get(removed.id).n, 0);
  const plain = openStore(); t.after(() => plain.close());
  sweepWindow(plain, jobs.filter((job) => job.id !== removed.id), WINDOW_AT + HOUR);
  assert.deepEqual(searchState(store.db), searchState(plain.db));
});

test('rules that give another result need another version', () => {
  // When this fails, raise the number in SEARCH_RULES and record it here with the new digests.
  const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 12);
  const job = { id: 'a', title: 'Engineer', companyName: 'Example' };
  const store = openStore();
  try {
    sweepWindow(store, recent(80, 3), WINDOW_AT);
    const { sets, members } = searchState(store.db);
    assert.deepEqual({ rules: SEARCH_RULES.split('/')[0],
      fold: digest([' ＵＸ  Lead ', 'STRASSE Straße', 'İstanbul', 'Café', '№ 5', ''].map(fold)),
      languageRanges: digest(['en', 'de-CH', 'pt-BR', 'nb-NO', 'zh-Hant-TW', 'sr-Latn-RS', 'es-419', 'yue'].map((tag) => [...languageRanges(tag)])),
      employmentTypes: digest(['full_time', 'part_time', 'full_or_part', 'contract'].map(widerEmploymentTypes)),
      fingerprint: digest([job, { ...job, title: 'Cook' }, { ...job, companyName: 'Other' }].map(fingerprint)),
      values: digest([sets, members]) }, { rules: '2', fold: '9c483e8210e7', languageRanges: 'c5cb8c2bf343', employmentTypes: 'b7119642d5e1', fingerprint: 'fd50249737a8', values: '3af5fa04a50b' });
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

test('a posting for full or part time answers both searches', (t) => {
  const store = openWindowStore(); t.after(() => store.close());
  const jobs = windowJobs(store.db, FULL, WINDOW_AT + 60_000), either = jobs.filter((job) => job.employmentTypes.includes('full_or_part'));
  assert.ok(either.length);
  for (const type of ['full_time', 'part_time', 'full_or_part', 'contract']) {
    const found = new Set(searchPage(store.db, { employmentTypes: [type] }, { ...bounds(FULL, WINDOW_AT + 60_000), limit: 10_000 }).map((row) => row.id));
    assert.equal(either.filter((job) => found.has(job.id)).length, type === 'contract' ? 0 : either.length, type);
  }
});
