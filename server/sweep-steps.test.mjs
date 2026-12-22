// A sweep writes in short transactions. Read when changing a step, their order, or what a sweep that ends early leaves behind.
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DAY_MS, finish, openStore, storageOk } from './store.mjs';
import { createFeed } from './feed.mjs';
import { placeValue } from './places.mjs';
import { runIngest, createSourceClient } from './ingest.mjs';
import { createFakeSource, sourceDocument, FAKE_SOURCE } from './fixtures/job-source.mjs';
import { databaseFile } from './fixtures/database-file.mjs';
import { generatedJobs, READERS, searchState, seededRandom, WINDOW_AT } from './fixtures/window-store.mjs';

const HOUR = 3_600_000, iso = (ms) => new Date(ms).toISOString();
function folder(t) {
  const path = mkdtempSync(join(tmpdir(), 'justup-steps-')); t.after(() => rmSync(path, { recursive: true, force: true }));
  return (name) => join(path, name);
}
const rows = (db, sql, ...values) => db.prepare(sql).all(...values).map((row) => ({ ...row }));

/** The steps of a sweep that returns `jobs` and finds every other open posting closed, a few of them reserved. */
function sweepOf(store, jobs, at, { identities = [] } = {}) {
  const sweep = store.beginSweep(at);
  sweep.stage(jobs.map((job) => ({ ...job, evidence: { ...job.evidence, metadataFetchedAt: iso(at) } })));
  sweep.close(sweep.absentOpen('', 10_000).map((id, index) => ({ id, active: index % 7 === 0, reserved: index % 7 === 0, observedAt: iso(at) })));
  return sweep.write({ verifiedAt: at + 1000, found: jobs.length, companyIdentities: identities });
}
/** Everything a sweep stores, except numbers that only name rows. */
const stored = (db) => ({ search: searchState(db), jobs: rows(db, 'SELECT * FROM justup_jobs ORDER BY id'), companies: rows(db, 'SELECT * FROM justup_companies ORDER BY id'),
  hosts: rows(db, 'SELECT * FROM justup_company_aliases ORDER BY source_company_id') });
/** Each listed posting has its search row and title, and nothing else has one. */
function assertWhole(db) {
  const state = searchState(db), listed = rows(db, 'SELECT id,first_seen_at,company_id,data_json FROM justup_jobs WHERE listed=1 ORDER BY first_seen_at DESC,id');
  assert.deepEqual(state.feed.map(({ id, first_seen_at, company_id, title_fold }) => [id, first_seen_at, company_id, title_fold]),
    listed.map((row) => [row.id, row.first_seen_at, row.company_id, JSON.parse(row.data_json).title.normalize('NFKC').trim().toLowerCase()]));
  assert.deepEqual(state.feed.map((row) => row.location), listed.map((row) => JSON.stringify([...new Set(JSON.parse(row.data_json).locations.map(placeValue).filter(Boolean))].sort())));
}

test('a sweep that ends after any step and is repeated leaves the store of an undisturbed one, and readers see whole postings throughout', (t) => {
  const file = folder(t), at = WINDOW_AT + 3 * DAY_MS, random = seededRandom(41);
  const before = generatedJobs(1500, 60, random), inWindow = (job) => Date.parse(job.firstObserved) >= at - 14 * DAY_MS;
  let store = openStore(databaseFile(file('before.sqlite')));
  finish(sweepOf(store, before, WINDOW_AT)); store.close();
  // Three days later: old postings to delete, others past the window, closed, changed, new and in new companies.
  const after = [...before.filter((job, index) => inWindow(job) && index % 9).map((job, index) => index % 5 ? job : { ...job, title: `${job.title} II`, locales: ['nl'], locations: [{ id: null, name: `Town ${index % 40}, Austria`, workplace: 'hybrid' }] }),
    ...generatedJobs(500, 90, seededRandom(42)).map((job, index) => ({ ...job, id: `new-${index}`, companyId: `new-${job.companyId}`, firstObserved: iso(at - (index % 70) * HOUR) }))];
  const identities = Array.from({ length: 20 }, (_, index) => ({ companyId: before[index * 3].companyId, officialDomain: `${before[index * 3].companyId}.example` }))
    .filter((value, index, all) => all.findIndex((other) => other.companyId === value.companyId) === index);
  copyFileSync(file('before.sqlite'), file('undisturbed.sqlite')); store = openStore(file('undisturbed.sqlite'));
  const steps = sweepOf(store, after, at, { identities }), generation = () => store.latestSweep().generation, first = generation();
  let total = 0;
  for (let next = steps.next(); ; next = steps.next()) {
    if (next.done) { assert.equal(generation(), next.value.generation); break; }
    total++; assertWhole(store.db); assert.equal(generation(), first, 'the time of the update comes last');
  }
  const undisturbed = stored(store.db), counted = store.latestSweep(); store.close();
  const fresh = openStore(); finish(sweepOf(fresh, after, at)); assert.deepEqual(undisturbed.search, searchState(fresh.db), 'no value of a posting that left stays on offer'); fresh.close();
  assert.ok(undisturbed.jobs.length < before.length + 500, 'old postings were deleted');
  assert.ok(counted.new === 500 && counted.updated > 200 && counted.closed > 100); assert.equal(undisturbed.hosts.length, identities.length); assert.ok(total >= 6, `${total} steps`);
  for (let kill = 0, ended = false; !ended; kill++) {
    copyFileSync(file('before.sqlite'), file('killed.sqlite')); store = openStore(file('killed.sqlite'));
    const killed = sweepOf(store, after, at, { identities });
    for (let step = 0; step <= kill && !ended; step++) ended = killed.next().done;
    store.close();
    store = openStore(file('killed.sqlite')); assertWhole(store.db);
    if (!ended) finish(sweepOf(store, after, at, { identities }));
    assert.deepEqual(stored(store.db), undisturbed, `ended after step ${kill + 1}`);
    assert.equal(store.latestSweep().seen, counted.seen); store.close();
  }
});

test('a first import that ends early gives none of its postings a time of its own: all carry that of the import that completes', (t) => {
  const jobs = generatedJobs(900, 30, seededRandom(8)).filter((job) => Date.parse(job.firstObserved) > WINDOW_AT - 12 * DAY_MS);
  for (let kill = 1, ended = false; !ended; kill++) {
    const store = openStore(), feed = createFeed({ db: store.db, now: () => WINDOW_AT + 3 * HOUR, cursorSecret: 'x'.repeat(32) });
    try {
      // Two imports end early, each with postings that are gone afterwards.
      for (const [hour, returned] of [[0, jobs], [1, jobs.slice(30)]]) {
        const steps = sweepOf(store, returned, WINDOW_AT + hour * HOUR);
        for (let step = 0; step < kill && !ended; step++) ended = steps.next().done;
        if (ended) break;
        assert.equal(feed.coverage().stale, true, 'nothing is served before an import completes');
      }
      if (ended) break;
      const at = WINDOW_AT + 2 * HOUR; finish(sweepOf(store, jobs.slice(60), at));
      const times = rows(store.db, 'SELECT first_listed_at AS at,count(*) AS n FROM justup_jobs GROUP BY 1');
      assert.deepEqual(times.map((row) => row.at), [at + 1000], `ended after step ${kill}`); assert.ok(times[0].n >= jobs.length - 60);
      assert.deepEqual(rows(store.db, 'SELECT finished_at,baseline FROM justup_ingest_runs'), [{ finished_at: at + 1000, baseline: 1 }]);
      finish(sweepOf(store, [...jobs.slice(60), { ...jobs[60], id: 'later' }], at + HOUR));
      assert.equal(store.db.prepare("SELECT first_listed_at AS at FROM justup_jobs WHERE id='later'").get().at, at + HOUR + 1000);
      assert.equal(store.latestSweep().baseline, 0);
    } finally { store.close(); }
  }
});

test('a second sweep takes over: the first stops at its next step and the store is that of the second', (t) => {
  const store = openStore(), jobs = generatedJobs(900, 30, seededRandom(9)).filter((job) => Date.parse(job.firstObserved) > WINDOW_AT - 12 * DAY_MS);
  const file = databaseFile(folder(t)('two.sqlite')), first = openStore(file), second = openStore(file), fresh = store; t.after(() => { for (const one of [first, second, fresh]) one.close(); });
  const earlier = sweepOf(first, jobs, WINDOW_AT); earlier.next(); earlier.next();
  const renamed = jobs.slice(5).map((job) => ({ ...job, title: 'Renamed' })), later = sweepOf(second, renamed, WINDOW_AT + 1);
  later.next();
  assert.throws(() => earlier.next(), { code: 'stale_import' });
  finish(later); assert.throws(() => earlier.next().value.never);
  finish(sweepOf(fresh, renamed, WINDOW_AT + 1)); assert.deepEqual(searchState(second.db), searchState(fresh.db));
});

// Imports against the fake source. `ends` lets a run write everything but its record, or stop at an earlier pause.
function importer(t, jobs, start) {
  const store = openStore(); t.after(() => store.close());
  let at = start; const source = createFakeSource({ jobs }), lines = [];
  const client = createSourceClient({ ...FAKE_SOURCE, fetch: source.fetch, sleep: async (ms) => { at += ms; }, now: () => at, timeoutMs: 1000 });
  async function run({ ends = Infinity, acceptedDrop = 0 } = {}) {
    let pauses = 0;
    const result = await runIngest({ store, client, acceptedDrop, now: () => at, log: (line) => lines.push(line), sleep: async () => { if (++pauses >= ends) throw Object.assign(new Error('ended'), { code: 'ended_early' }); } })
      .then((summary) => summary.seen, (error) => error.code);
    return { result, pauses };
  }
  return { store, source, lines, run, now: () => at, set: (value) => { at = value; } };
}

test('runs that end early for days neither block the import nor hide a loss from the guard', async (t) => {
  const start = Date.parse('2026-11-01T12:00:00Z'), DAYS = 6, arrivals = 70;
  const posting = (id, first) => sourceDocument(id, first, { last_seen_at: Math.floor(first / 1000) });
  // The source on each day: 70 postings arrive, the oldest leave the window and 5% of the others close.
  const world = () => {
    const jobs = Array.from({ length: 14 * arrivals }, (_, index) => posting(`old-${index}`, start - (index + 1) * (14 * DAY_MS / (14 * arrivals + 1))));
    let day = 0;
    return { jobs, next() {
      day++;
      const at = start + day * DAY_MS, kept = jobs.filter((job) => job.first_seen_at * 1000 >= at - 14 * DAY_MS).filter((_, index) => index % 20 !== 3);
      jobs.splice(0, Infinity, ...Array.from({ length: arrivals }, (_, index) => posting(`day-${day}-${index}`, at - HOUR - index * 60_000)), ...kept);
      return at;
    } };
  };
  for (const lost of [0, 0.15, 0.4]) {
    const w = world(), f = importer(t, w.jobs, start), of = (condition) => f.store.db.prepare(`SELECT count(*) AS n FROM justup_jobs WHERE ${condition}`).get().n;
    assert.equal((await f.run()).result, 14 * arrivals);
    for (let day = 1; day < DAYS; day++) {
      f.set(w.next());
      // After its closures, its new postings, everything but the record, its deletions and everything again.
      assert.equal((await f.run({ ends: [1, 2, 4, 1, 4][day - 1] })).result, 'ended_early', `day ${day}`);
    }
    assert.ok(of('active=0') > 25 && of("id LIKE 'old%'") < 14 * arrivals - 25 && of("id LIKE 'day%'") > 25);
    f.set(w.next()); const complete = [...w.jobs]; f.source.jobs.splice(0, Math.round(complete.length * lost));
    const { result } = await f.run();
    if (lost < 0.2) { assert.equal(result, complete.length - Math.round(complete.length * lost)); continue; }
    assert.equal(result, 'sweep_incomplete');
    f.set(f.now() + HOUR); assert.equal((await f.run()).result, 'sweep_incomplete', 'time lifts no refusal');
    f.source.jobs.splice(0, Infinity, ...complete); f.set(f.now() + HOUR);
    const eligible = complete.filter((job) => job.first_seen_at * 1000 >= f.now() - 14 * DAY_MS).length;
    assert.equal((await f.run()).result, eligible, 'a complete answer does');
  }
});

test('an accepted loss whose run ends early is recorded by the repeat with the flag, and the next runs count from there', async (t) => {
  const start = Date.parse('2026-11-01T12:00:00Z');
  // A loss that the day's limit refuses, and one that only the limit of a single run refuses.
  for (const [left, ends] of [[600, 1], [600, 2], [780, 1]]) {
    const f = importer(t, Array.from({ length: 1000 }, (_, index) => sourceDocument(`job-${index}`, start - DAY_MS - index * 1000)), start);
    let hour = 0; const next = (count, options) => { f.set(start + ++hour * HOUR); f.source.jobs.splice(count); return f.run(options); };
    assert.equal((await f.run()).result, 1000);
    assert.equal((await next(left)).result, 'sweep_incomplete');
    // Some or all of its closures are written; the record is not.
    assert.equal((await next(left, { acceptedDrop: 1000 - left, ends })).result, 'ended_early');
    assert.ok(f.store.db.prepare('SELECT count(*) AS n FROM justup_jobs WHERE active=0').get().n >= 200);
    assert.equal((await next(left, { acceptedDrop: 1000 - left })).result, left);
    assert.equal(f.store.latestSweep().drop_accepted, 1, `${left} left, ended after step ${ends}`);
    // Both are within the limits of a day that starts at the accepted run.
    for (const later of [left - 10, Math.round(left * 0.85)]) assert.equal((await next(later)).result, later);
    assert.equal((await next(Math.round(left * 0.7))).result, 'sweep_incomplete');
  }
});

test('an accepted number lets the same postings go after a run that ended early, however far the source falls meanwhile', async (t) => {
  const start = Date.parse('2026-11-01T12:00:00Z');
  // 1,000 postings, 600 left, 400 accepted. The rule holds for the other 600: 480 of them have to stay, and not 280 or 160 after a cut.
  for (const ends of [0, 1, 2]) {
    const f = importer(t, Array.from({ length: 1000 }, (_, index) => sourceDocument(`job-${index}`, start - DAY_MS - index * 1000)), start);
    let hour = 0; const all = [...f.source.jobs], next = (count, options) => { f.set(start + ++hour * HOUR); f.source.jobs.splice(0, Infinity, ...all.slice(0, count)); return f.run(options); };
    assert.equal((await f.run()).result, 1000);
    if (ends) assert.equal((await next(600, { acceptedDrop: 400, ends })).result, 'ended_early');
    const closed = f.store.db.prepare('SELECT count(*) AS n FROM justup_jobs WHERE active=0').get().n;
    assert.ok([closed === 0, closed > 0 && closed < 400, closed === 400][ends], `${closed} closed`);
    for (const left of [160, 280, 479]) assert.equal((await next(left, { acceptedDrop: 400 })).result, 'sweep_incomplete', `${left} left, ended after step ${ends}`);
    // The line of a refusal without a number has what a number needs to cover, with what is already closed.
    assert.equal((await next(400)).result, 'sweep_incomplete');
    const { expected, distinct, missing, redated, closedBefore } = f.lines.at(-1).refused, needed = Math.max(missing + redated, expected - distinct + redated) + closedBefore;
    assert.deepEqual([closedBefore, needed], [closed, 600]);
    if (ends === 1) { assert.equal((await next(400, { acceptedDrop: needed })).result, 400); continue; }
    assert.equal((await next(480, { acceptedDrop: 400 })).result, 480);
  }
});

test('small losses add up over a day and over a longer gap, whatever part of them a run that ended early closed', async (t) => {
  const start = Date.parse('2026-11-01T12:00:00Z'), REFUSED = 'sweep_incomplete', CUT = { ends: 2 };
  // Each run: the hours since the one before, the postings left, and the result or the options of a run that ends early.
  for (const [size, ...runs] of [
    [2000, [1, 1800, { ends: 1 }], [1, 1620, 1620], [1, 1480, REFUSED]],
    [2000, [1, 1620, CUT], [1, 1313, REFUSED], [1, 1064, REFUSED], [1, 1064, 1064, { acceptedDrop: 936 }], [1, 1050, 1050]],
    // A cut run and a complete one in turn.
    [2000, [1, 1620, CUT], [1, 1620, 1620], [1, 1313, REFUSED], [1, 1064, REFUSED]],
    // The run before the last one counts, however long ago it was.
    [2000, [26, 1620, 1620], [1, 1313, REFUSED]],
    [1900, [26, 1620, CUT], [1, 1313, REFUSED], [1, 1064, REFUSED]],
    // An accepted run ended early. The hourly run does not complete it when the loss is large: the operator repeats the flag.
    [1000, [1, 600, { ends: 2, acceptedDrop: 400 }], [1, 600, REFUSED], [1, 600, 600, { acceptedDrop: 400 }], [1, 590, 590]],
    // It does when the loss is within the limit of a day.
    [1000, [1, 780, { ends: 1, acceptedDrop: 220 }], [1, 780, 780], [1, 770, 770]],
  ]) {
    const f = importer(t, Array.from({ length: size }, (_, index) => sourceDocument(`job-${index}`, start - DAY_MS - index * 1000)), start);
    assert.equal((await f.run()).result, size);
    let hours = 0;
    for (const [index, [gap, left, result, options = result]] of runs.entries()) {
      f.set(start + (hours += gap) * HOUR); f.source.jobs.splice(left);
      assert.equal((await f.run(typeof options === 'object' ? options : {})).result, typeof result === 'object' ? 'ended_early' : result, `run ${index + 2} of ${JSON.stringify([size, ...runs])}`);
    }
  }
});

test('the number a guard expects counts every posting once, whatever unfinished sweeps did to it', (t) => {
  const store = openStore(); t.after(() => store.close());
  const at = WINDOW_AT, job = (id, age) => ({ ...generatedJobs(1, 1, seededRandom(1))[0], id, firstObserved: iso(at - age) });
  // Of 400 postings 100 leave the window within the next hours, and are deleted two days later.
  const old = Array.from({ length: 100 }, (_, index) => job(`old-${index}`, 14 * DAY_MS - HOUR - index * 1000)), young = Array.from({ length: 300 }, (_, index) => job(`young-${index}`, DAY_MS + index * 1000));
  finish(sweepOf(store, [...old, ...young], at));
  const expected = (now, returned) => { const sweep = store.beginSweep(now); sweep.stage(returned.map((one) => ({ ...one, evidence: { ...one.evidence, metadataFetchedAt: iso(now) } }))); const { expected } = sweep.absence(); sweep.discard(); return expected; };
  const end = (now, returned) => { const steps = sweepOf(store, returned, now); let last = steps.next(); for (;;) { const kinds = store.db.prepare('SELECT count(*) AS n FROM justup_jobs').get().n; last = steps.next(); if (last.done) throw new Error('completed'); if (store.db.prepare("SELECT count(*) AS n FROM justup_jobs WHERE id LIKE 'extra%'").get().n && kinds) break; } };
  assert.equal(expected(at + DAY_MS, young), 300, 'aged');
  // Ten of the old ones close while they are in the window, in a sweep that ends; a day later they have left it like the others.
  end(at + HOUR / 2, [...old.slice(10), ...young, job('extra-0', 0)]);
  assert.equal(expected(at + DAY_MS, young), 300, 'closed first and aged later counts once');
  // Closes 20, adds one, and ends. Another ends three days later, after it deleted the old ones.
  end(at + DAY_MS, [...young.slice(20), job('extra-1', 0)]);
  assert.equal(expected(at + DAY_MS + HOUR, young.slice(20)), 280, 'closed by an unfinished sweep');
  assert.equal(expected(at + DAY_MS + HOUR, young), 300, 'and open again');
  end(at + 3 * DAY_MS, [...young.slice(40), job('extra-1', 0), job('extra-2', -DAY_MS)]);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM justup_jobs WHERE id LIKE 'old%'").get().n, 0);
  assert.equal(expected(at + 3 * DAY_MS + HOUR, young.slice(40)), 260, 'deleted by an unfinished sweep');
  // A closed posting that no accepted run had listed takes nothing off.
  end(at + 3 * DAY_MS + 2 * HOUR, [...young.slice(40), job('extra-2', -DAY_MS), job('extra-3', -DAY_MS)]);
  assert.equal(expected(at + 3 * DAY_MS + 3 * HOUR, young.slice(40)), 260);
});

test('a sweep stops with a reason of its own before the database is full, deletes old postings first and leaves room for readers', async (t) => {
  const start = Date.parse('2026-11-01T12:00:00Z'), old = Array.from({ length: 700 }, (_, index) => sourceDocument(`old-${index}`, start - 13 * DAY_MS - index * 1000));
  const f = importer(t, [...old], start), pragma = (name) => Object.values(f.store.db.prepare(`PRAGMA ${name}`).get())[0], count = (like) => f.store.db.prepare('SELECT count(*) AS n FROM justup_jobs WHERE id LIKE ?').get(like).n;
  assert.equal((await f.run()).result, 700); assert.equal(storageOk(f.store.db), true);
  // Large enough that the last eighth holds several steps, as in a real database.
  f.store.db.exec(`CREATE TABLE filler(value BLOB); INSERT INTO filler VALUES(zeroblob(60000000)); PRAGMA max_page_count=${Math.ceil((pragma('page_count') + 60_000_000 / 4096) / 0.87)}`); assert.equal(storageOk(f.store.db), false);
  const fill = (day, size) => f.source.jobs.splice(0, Infinity, ...Array.from({ length: size }, (_, index) => sourceDocument(`new-${index}`, start + day * DAY_MS - DAY_MS - index * 1000)));
  f.set(start + 4 * DAY_MS); fill(4, 6000);
  assert.equal((await f.run()).result, 'storage_reserved');
  assert.deepEqual([f.lines.at(-1).error, f.store.latestRun().error, count('old%')], ['storage_reserved', 'storage_reserved', 0]);
  assert.ok(count('new%') < 6000); assertWhole(f.store.db);
  f.store.db.exec("CREATE TABLE reader(value TEXT); INSERT INTO reader VALUES('signed in')");
  // It stops again while nothing changes, and completes once there is room.
  f.set(start + 4 * DAY_MS + HOUR); assert.equal((await f.run()).result, 'storage_reserved');
  f.store.db.exec(`PRAGMA max_page_count=${pragma('page_count') * 2}`);
  f.set(start + 4 * DAY_MS + 2 * HOUR); assert.equal((await f.run()).result, 6000); assert.equal(storageOk(f.store.db), true); assertWhole(f.store.db);
});

test('a run pauses after every step, at least as long as a waiting writer needs to ask again', async (t) => {
  const start = Date.parse('2026-11-01T12:00:00Z'), f = createFakeSource({ jobs: Array.from({ length: 600 }, (_, index) => sourceDocument(`job-${index}`, start - DAY_MS - index * 1000, { last_seen_at: start / 1000 - 600 })) });
  const store = openStore(); t.after(() => store.close()); const pauses = [];
  await runIngest({ store, client: createSourceClient({ ...FAKE_SOURCE, fetch: f.fetch, sleep: async () => {}, now: () => start }), now: () => start, sleep: async (ms) => { pauses.push(ms); } });
  assert.ok(pauses.length >= 4); assert.ok(pauses.every((ms) => ms >= 100));
  assert.equal(createFeed({ db: store.db, now: () => start, cursorSecret: 'x'.repeat(32) }).searchResults({}, { scope: {}, viewer: READERS.full, limit: 1 }).items.length, 1);
});

test('a step reads only its own postings, however many the sweep has', (t) => {
  const store = openStore(); t.after(() => store.close());
  const statements = new Set(), prepare = store.db.prepare.bind(store.db), exec = store.db.exec.bind(store.db);
  store.db.prepare = (sql) => { statements.add(sql); return prepare(sql); };
  store.db.exec = (sql) => { for (const one of sql.split(';')) statements.add(one); return exec(sql); };
  const steps = sweepOf(store, generatedJobs(400, 20, seededRandom(5)), WINDOW_AT); let plans = 0;
  for (let next = steps.next(); !next.done; next = steps.next()) {
    // The stage exists while the sweep runs, so its statements can be explained between two steps.
    for (const sql of statements) if (/sweep_step t/u.test(sql) && /^\s*(?:INSERT|SELECT|UPDATE|DELETE)/u.test(sql)) {
      const plan = prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((row) => row.detail); plans++;
      assert.deepEqual(plan.filter((detail) => /^SCAN (?:r|s|j|f|v|search_rows|swept_jobs|justup_jobs|justup_job_feed)\b/u.test(detail) && !detail.includes('justup_ingest_runs')), [], sql);
    }
    statements.clear();
  }
  assert.ok(plans >= 4, `${plans} statements explained`);
});
