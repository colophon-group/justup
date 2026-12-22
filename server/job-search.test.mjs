// The search tables answer every filter like the per-posting definition, and
// sweeps keep them equal to tables built from nothing.
// Loaded first: the module must not depend on another one having loaded it.
import { countMatches, fold, matchingIds, searchPage } from './job-search.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DAY_MS, openStore } from './store.mjs';
import { primaryFilter } from './intent.mjs';
import { evidenceKey } from './jev.mjs';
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
  const filters = { companyInclude: ['company-0', 'company-7'], companyExclude: ['company-3'], titleAny: ['engineer', 'ux'], locations: ['Germany'], workplaces: ['remote'], employmentTypes: ['full_time'], postingLanguages: ['de'], seniority: ['senior'] };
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
    sets: db.prepare('SELECT kind,values_json FROM justup_value_sets ORDER BY kind,values_json').all().map((row) => ({ ...row })),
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

test('the title index is merged once a UTC day and answers the same', (t) => {
  const store = openStore(); t.after(() => store.close());
  assert.equal(store.compactSearch(), false);
  const jobs = generatedJobs(200, 5, seededRandom(5)).filter((job) => Date.parse(job.firstObserved) > WINDOW_AT - 12 * DAY_MS);
  sweepWindow(store, jobs, WINDOW_AT);
  const before = searchState(store.db);
  assert.equal(store.compactSearch(), true); assert.deepEqual(searchState(store.db), before);
  sweepWindow(store, jobs, WINDOW_AT + HOUR); assert.equal(store.compactSearch(), false);
  sweepWindow(store, jobs, WINDOW_AT + 13 * HOUR); assert.equal(store.compactSearch(), true);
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
