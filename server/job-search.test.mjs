// The search tables answer every filter like the per-posting definition, and
// sweeps keep them equal to tables built from nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DAY_MS, openStore } from './store.mjs';
import { primaryFilter } from './intent.mjs';
import { countMatches, fold, searchPage } from './job-search.mjs';
import { generatedJobs, openWindowStore, READERS, recordReads, seededRandom, sweepWindow, windowJobs, windowScans, WINDOW_AT } from './fixtures/window-store.mjs';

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
    for (const { sql, rows: count } of recorded.reads()) { assert.ok(count <= limit); assert.deepEqual(windowScans(store.db, sql), [], sql); }
  }
  assert.ok(matched > cases.length / 2, `${matched} of ${cases.length} cases match postings`);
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
  const feed = db.prepare(`SELECT seq,first_seen_at,id,company_id,title_fold,${kinds.map(values).join(',')} FROM justup_job_feed f ORDER BY first_seen_at DESC,id`).all();
  const find = db.prepare('SELECT count(*) AS n FROM justup_job_titles WHERE justup_job_titles MATCH ? AND rowid=CAST(? AS INTEGER)');
  for (const row of feed) assert.equal(find.get(`"${row.title_fold.replaceAll('"', '""')}"`, row.seq).n, 1, row.title_fold);
  assert.deepEqual(db.prepare('SELECT rowid FROM justup_job_titles ORDER BY rowid').all().map((row) => row.rowid), feed.map((row) => row.seq).sort((a, b) => a - b));
  return { feed: feed.map(({ seq, ...row }) => row),
    sets: db.prepare('SELECT kind,values_json FROM justup_value_sets ORDER BY kind,values_json').all().map((row) => ({ ...row })),
    members: db.prepare(`SELECT m.kind,s.values_json,m.value,m.observed FROM justup_value_set_members m JOIN justup_value_sets s ON s.id=m.set_id AND s.kind=m.kind ORDER BY m.kind,s.values_json,m.value`).all().map((row) => ({ ...row })) };
}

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
        locations: [{ id: null, name: `Town ${round}, Austria`, workplace: 'hybrid', geoType: 'city' }], locales: ['de-AT'], seniority: null });
    away = [...away.filter((job) => !returning.includes(job)), ...leaving];
    sweepWindow(store, listed, at, leaving.filter((_, index) => index % 2).map((job) => ({ id: job.id, active: false, reserved: false, observedAt: new Date(at).toISOString() })));
    seen.withdrawn += leaving.length; seen.relisted += returning.length;
    seen.pruned = all.length - waiting.length - store.db.prepare('SELECT count(*) AS n FROM justup_jobs').get().n;
    const rebuilt = openStore();
    try { sweepWindow(rebuilt, listed, at); assert.deepEqual(searchState(store.db), searchState(rebuilt.db), `round ${round}`); } finally { rebuilt.close(); }
  }
  for (const [name, count] of Object.entries(seen)) assert.ok(count > 0, name);
});

test('an unchanged sweep and a new description write no search row', (t) => {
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

test('a refused sweep leaves the search tables unchanged', (t) => {
  const store = openWindowStore({ count: 300 }); t.after(() => store.close());
  const before = searchState(store.db), at = WINDOW_AT + 30_000;
  const renamed = generatedJobs(300, 40, seededRandom(7)).filter((job) => Date.parse(job.firstObserved) >= at - 14 * DAY_MS).map((job) => ({ ...job, title: 'Renamed' }));
  // One sweep loses most listings; the other started before the stored one ended.
  assert.throws(() => sweepWindow(store, renamed.slice(0, 20), WINDOW_AT + HOUR), { code: 'sweep_incomplete' });
  assert.throws(() => sweepWindow(store, renamed, at), { code: 'stale_import' });
  assert.deepEqual(searchState(store.db), before);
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

test('titles and terms fold width, case and surrounding space', () => assert.equal(fold(' ＵＸ Lead '), 'ux lead'));
