// Removing a posting or a company on request, over real SQLite files, the real ingest and a fake source.
// Run when changing removals, the ingest commit, the deletion journal or restore preparation.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deletionJournalPath } from './database.mjs';
import { openDeletionJournal } from './deletion-journal.mjs';
import { createFeed } from './feed.mjs';
import { databaseFile } from './fixtures/database-file.mjs';
import { ensureOwner } from './fixtures/owners.mjs';
import { createFakeSource, FAKE_SOURCE, sourceDocument } from './fixtures/job-source.mjs';
import { createSourceClient, runIngest } from './ingest.mjs';
import { createConfiguredApplication, prepareRestoredDatabase } from './main.mjs';
import { find, keepOut, remove } from './remove-posting.mjs';
import { addressKey, removalCheck, removeForGood } from './removals.mjs';
import { FREE_WEEK_CONFIG } from './sign-in-test-helper.mjs';
import { DAY_MS, openStore } from './store.mjs';

const START = Date.parse('2026-11-01T12:00:00Z'), HOUR = 3_600_000, ORIGIN = 'https://preview.example';
const COMMAND = fileURLToPath(new URL('./remove-posting.mjs', import.meta.url));
const VIEWER = { account: { id: 'reader' }, access: { fullAccess: true } };

// The composed API over a file, whose ingest reads a source with `count` postings of the companies c0, c1 and c2.
async function start(t, { count = 9 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'justup-remove-'));
  let at = START;
  const now = () => at, dbPath = databaseFile(join(dir, 'live.sqlite'), { now });
  const app = await createConfiguredApplication({ now, config: { ...FREE_WEEK_CONFIG, servicesEnabled: true, dbPath, allowedOrigin: ORIGIN } });
  t.after(async () => { await app.close(); rmSync(dir, { recursive: true, force: true }); });
  const document = (index, fields) => sourceDocument(`job-${index}`, START - DAY_MS - index * 60_000, { company_id: `c${index % 3}`, company_name: `Company ${index % 3}`, title: `Role ${index}`, last_seen_at: START / 1000, location_direct_ids: [1_000_000_000 + index, 2921044], location_names: [`Town ${index}, Peru`, 'Germany'], ...fields });
  const source = createFakeSource({ jobs: Array.from({ length: count }, (_, index) => document(index)) });
  const ingest = (store = app.store) => {
    at += HOUR;
    return runIngest({ store, now, client: createSourceClient({ ...FAKE_SOURCE, fetch: source.fetch, now, sleep: async () => {} }) });
  };
  const journal = openDeletionJournal({ db: app.store.db, path: deletionJournalPath(dbPath), now });
  return { app, later: (ms) => { at += ms; }, db: app.store.db, dbPath, dir, now, source, document, ingest, journal, take: (kind, id, postings) => take({ db: app.store.db, journal, kind, id, postings, now }) };
}
// Removes with the number of postings that `find` shows, unless the test gives another one.
function take({ postings, ...options }) {
  const found = find({ db: options.db, wanted: options.id });
  return remove({ ...options, postings: postings ?? (options.kind === 'company' ? found.company?.postings : found.postings?.[0].postingsAtAddress) ?? 0 });
}
const ids = (db, now) => createFeed({ db, now, cursorSecret: 'x'.repeat(32) }).searchResults({}, { scope: {}, viewer: VIEWER, limit: 50 }).items.map((job) => job.id).sort();
const jobs = (...numbers) => numbers.map((number) => `job-${number}`);
const count = (db, sql, ...values) => db.prepare(`SELECT count(*) AS n FROM ${sql}`).get(...values).n;
// Every row of the database that still names an ID, by table; the removal itself aside.
function traces(db, id) {
  const found = [];
  for (const { name } of db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'justup_job_titles%' AND name NOT LIKE 'sqlite_%'").all()) {
    if (name === 'justup_removals' || name === 'justup_deletion_journal') continue;
    if (db.prepare(`SELECT * FROM "${name}"`).all().some((row) => JSON.stringify(row).includes(`"${id}"`) || JSON.stringify(row).includes(`\\"${id}\\"`))) found.push(name);
  }
  return found;
}

test('a removed posting leaves every table at once, and no import brings it back', async (t) => {
  const f = await start(t); await f.ingest();
  ensureOwner(f.db, 'reader', 'visitor');
  for (const id of ['search-4', 'search-5']) f.db.prepare("INSERT INTO justup_searches(id,owner_id,created_at,updated_at) VALUES(?,'reader',?,?)").run(id, START, START);
  const view = f.db.prepare('INSERT INTO justup_viewed VALUES(?,?,?)');
  view.run('reader', 'job-4', START); view.run('visitor', 'job-4', START); view.run('reader', 'job-5', START);
  f.db.prepare("INSERT INTO justup_match_conditions(id,hash) VALUES(1,'cond-hash')").run();
  for (const id of jobs(4, 5)) {
    const { first_seen_at: first, evidence_key: evidence } = f.db.prepare('SELECT first_seen_at,evidence_key FROM justup_job_feed WHERE id=?').get(id);
    f.db.prepare("INSERT INTO justup_match_decisions VALUES(1,?,?,?,'accepted',?)").run(first, id, evidence, START + DAY_MS);
  }
  f.db.prepare("INSERT INTO justup_match_work VALUES('reader','search-4','visible',1,1,'g',?,'job-4',?,NULL,NULL,NULL,?)").run(START, START, START);
  f.db.prepare("INSERT INTO justup_match_work VALUES('reader','search-5','visible',1,1,'g',?,'job-5',?,NULL,NULL,NULL,?)").run(START, START, START);
  assert.ok(traces(f.db, 'job-4').includes('justup_job_feed'));

  assert.deepEqual(f.take('posting-and-address', 'job-4'), { kind: 'posting-and-address', id: 'job-4', removal: 'done', postings: 1, viewedMarks: 2,
    staysOut: { address: f.source.jobs[4].source_url, postings: [{ postingId: 'job-4', title: 'Role 4', company: 'Company 1' }] } });
  const left = jobs(0, 1, 2, 3, 5, 6, 7, 8);
  assert.deepEqual(ids(f.db, f.now), left); assert.deepEqual(traces(f.db, 'job-4'), []);
  assert.equal(count(f.db, "justup_viewed WHERE job_id='job-5'"), 1);
  assert.deepEqual([
    count(f.db, "justup_match_decisions WHERE job_id='job-4'"),
    count(f.db, "justup_match_decisions WHERE job_id='job-5'"),
    f.db.prepare('SELECT removals FROM justup_match_conditions WHERE id=1').get().removals,
    { ...f.db.prepare("SELECT delivered_at,delivered_id FROM justup_match_work WHERE search_id='search-4'").get() },
    f.db.prepare("SELECT delivered_id FROM justup_match_work WHERE search_id='search-5'").get().delivered_id,
  ], [0, 1, 1, { delivered_at: null, delivered_id: null }, 'job-5']);
  // Its place is no longer offered, a place that others share is, and its title is not found.
  assert.equal(count(f.db, "justup_value_set_members WHERE value='sent:town 4 peru'"), 0); assert.equal(count(f.db, "justup_value_set_members WHERE value='2921044'"), 8);
  assert.equal(count(f.db, `justup_job_titles WHERE justup_job_titles MATCH '"role 4"'`), 0); assert.equal(count(f.db, `justup_job_titles WHERE justup_job_titles MATCH '"role 5"'`), 1);

  for (let run = 0; run < 3; run++) {
    const summary = await f.ingest();
    assert.deepEqual([summary.found, summary.seen, summary.new, summary.withdrawn, summary.closed, summary.removed], [9, 8, 0, 0, 0, 1]);
    assert.deepEqual(ids(f.db, f.now), left); assert.deepEqual(traces(f.db, 'job-4'), []);
  }
  // The removal is no gap in the coverage. Repeating it changes nothing, and the source may move the date.
  assert.notEqual(f.app.feed.coverage().state, 'limited_coverage');
  f.source.jobs.find((job) => job.id === 'job-4').first_seen_at = START / 1000;
  await f.ingest(); assert.deepEqual(ids(f.db, f.now), left);
  assert.deepEqual(f.take('posting-and-address', 'job-4'), { kind: 'posting-and-address', id: 'job-4', removal: 'already_removed' });
  assert.throws(() => f.take('posting-and-address', 'job-99'), { code: 'not_found' });
  assert.deepEqual(readFileSync(deletionJournalPath(f.dbPath), 'utf8').trimEnd().split('\n').slice(1).map((line) => JSON.parse(line)).map(({ kind, postings }) => [kind, postings]), [['address', ['job-4']]]);
  assert.deepEqual(Object.keys(f.db.prepare('SELECT * FROM justup_removals').get()), ['kind', 'id', 'removed_at']);
});

test('a posting the source has closed is removed too, and stays away when it opens again', async (t) => {
  const f = await start(t); await f.ingest();
  const closed = f.source.jobs.find((job) => job.id === 'job-3');
  f.source.close('job-3'); await f.ingest();
  const { postings: [shown] } = find({ db: f.db, wanted: 'job-3' });
  assert.deepEqual([shown.listed, shown.closedObserved !== null], [false, true]);
  assert.equal(f.take('posting-and-address', 'job-3').removal, 'done'); assert.deepEqual(traces(f.db, 'job-3'), []);
  f.source.jobs.push(closed); await f.ingest();
  assert.deepEqual(ids(f.db, f.now), jobs(0, 1, 2, 4, 5, 6, 7, 8));
});

// Company c0 to c2 have a known host after the first import; the company `alone`, with the one posting job-20, has none.
async function withUnknownHost(t) {
  const f = await start(t);
  f.source.jobs.push(f.document(20, { company_id: 'alone', company_name: 'Alone' }));
  f.source.companies = [0, 1, 2].map((index) => ({ id: `c${index}`, website: 'https://www.quillfeather.example/' }));
  f.lookedUp = () => f.source.calls.search.splice(0).filter(({ search }) => search.collection === 'company').map(({ search }) => search.filter_by);
  await f.ingest(); f.lookedUp();
  await f.ingest(); assert.match(f.lookedUp().join(), /alone/u);
  return f;
}
test('the import no longer looks up the host of a company whose only posting was removed', async (t) => {
  const f = await withUnknownHost(t); f.take('posting-and-address', 'job-20');
  assert.equal((await f.ingest()).removed, 1); assert.deepEqual(f.lookedUp(), []);
});
test('a removal while the import looks up the company drops the answer and not the import', async (t) => {
  const f = await withUnknownHost(t); let lookups = 0;
  f.source.companies = null;
  f.source.fail = (kind, _call, search) => { if (kind === 'search' && search.collection === 'company' && !lookups++) f.take('posting-and-address', 'job-20'); return null; };
  const summary = await f.ingest();
  assert.deepEqual([lookups > 0, summary.status, summary.seen, summary.removed], [true, 'succeeded', 9, 1]);
  assert.equal(count(f.db, "justup_company_aliases WHERE source_company_id='alone'"), 0);
});

test('a removal during an import wins, whether it falls into the sweep or between two steps of the writing', async (t) => {
  const f = await start(t); await f.ingest();
  const other = openStore(f.dbPath); t.after(() => other.close());
  const journal = openDeletionJournal({ db: other.db, path: deletionJournalPath(f.dbPath), now: f.now });
  const takeNow = (kind, id) => take({ db: other.db, journal, kind, id, now: f.now });
  // After the page was read. The changed title makes the import write the row.
  f.source.page = (search, result) => { if (search.sort_by) { for (const { document } of result.hits) document.title += ' again'; takeNow('posting-and-address', 'job-1'); f.source.page = (_, value) => value; } return result; };
  assert.equal((await f.ingest()).removed, 1); assert.deepEqual(traces(f.db, 'job-1'), []);
  // While it writes: before each of its transactions in turn, a new posting of a new company with a new host is stored and removed.
  // The transactions of this import are counted first, so that every place is tried.
  const exec = f.db.exec.bind(f.db); let begun = 0, at = Infinity, act = () => {};
  t.mock.method(f.db, 'exec', (sql) => { if (sql === 'BEGIN IMMEDIATE' && ++begun === at) act(); return exec(sql); });
  const change = (round) => {
    for (const job of f.source.jobs) job.title += ` ${round}`;
    f.source.jobs.push(f.document(100 + round, { company_id: `new-${round}`, company_name: `New ${round}` }));
  };
  change(0); await f.ingest(); const places = begun; assert.ok(places >= 4, `${places} transactions`);
  const added = ['job-100'];
  for (at = 1; at <= places; at++) {
    const round = at, id = `job-${100 + round}`, company = `new-${round}`; begun = 0;
    // An operator cannot remove what the store does not hold yet, so the entry is made as the command makes it.
    act = () => other.transaction(() => { removeForGood(other.db, 'posting', 'job-2', START); removeForGood(other.db, round % 2 ? 'company' : 'posting', round % 2 ? company : id, START); });
    change(round); const summary = await f.ingest();
    assert.equal(summary.status, 'succeeded', `transaction ${round}`);
    assert.deepEqual(ids(f.db, f.now), [...jobs(0, 3, 4, 5, 6, 7, 8), ...added].sort(), `transaction ${round}`);
    assert.deepEqual(traces(f.db, id), [], `transaction ${round}`); assert.deepEqual(traces(f.db, 'job-2'), []);
    if (round % 2) assert.deepEqual(traces(f.db, company), [], `transaction ${round}`);
    else assert.equal(f.db.prepare('SELECT newest_posting_at AS at FROM justup_companies WHERE id=?').get(company)?.at ?? 0, 0, `transaction ${round}`);
  }
  // An import that ends before its last transaction leaves no company that counts as hiring by a removed posting.
  for (at = 1; at < places; at++) {
    const round = 50 + at, id = `job-${100 + round}`, company = `new-${round}`; begun = 0;
    act = () => { other.transaction(() => removeForGood(other.db, 'posting', id, START)); at = places; act = () => { throw new Error('cut off'); }; };
    const place = at; change(round); await assert.rejects(f.ingest(), (error) => error.cause?.message === 'cut off'); at = place;
    assert.equal(f.db.prepare('SELECT newest_posting_at AS at FROM justup_companies WHERE id=?').get(company)?.at ?? 0, 0, `cut after ${place}`);
  }
});

test('a restored backup repeats a removal, even of a posting that the backup never held', async (t) => {
  const f = await start(t); await f.ingest();
  const backup = join(f.dir, 'backup.sqlite'); f.db.prepare('VACUUM INTO ?').run(backup);
  // Both came after the backup: job-30 is removed by itself, and job-31 with its company c1.
  f.source.jobs.push(f.document(30), f.document(31)); await f.ingest();
  assert.ok(ids(f.db, f.now).includes('job-31'));
  f.take('posting-and-address', 'job-30'); f.take('posting-and-address', 'job-0'); f.take('company', 'c1');

  assert.equal((await prepareRestoredDatabase({ dbPath: backup, journalPath: deletionJournalPath(f.dbPath), plusOpenedAt: FREE_WEEK_CONFIG.plusOpenedAt, now: f.now })).deletionsRepeated, 3);
  const restored = openStore(backup); t.after(() => restored.close());
  for (let run = 0; run < 2; run++) {
    assert.deepEqual(ids(restored.db, f.now), jobs(2, 3, 5, 6, 8)); for (const id of ['job-30', 'job-31', 'job-0', 'c1']) assert.deepEqual(traces(restored.db, id), [], id);
    await f.ingest(restored);
  }
});

test('a company goes with every source it has, all its postings and its catalogue entry', async (t) => {
  const f = await start(t); await f.ingest();
  f.db.prepare("UPDATE justup_company_aliases SET company_id='c0' WHERE source_company_id='c1'").run();
  const { company } = find({ db: f.db, wanted: 'c1' });
  assert.deepEqual([company.companyId, company.postings, company.listed], ['c0', 6, 6]);
  assert.deepEqual(company.newestPostings[0], { postingId: 'job-0', title: 'Role 0', address: f.source.jobs[0].source_url }); assert.equal(company.newestPostings.length, 6);
  assert.deepEqual(f.take('company', 'c0'), { kind: 'company', id: 'c0', removal: 'done', postings: 6, viewedMarks: 0, staysOut: { company: 'Company 0', companyId: 'c0', sourceCompanyIds: ['c1', 'c0'] } });
  f.source.jobs.push(f.document(9)); // A new posting of c0.
  const summary = await f.ingest();
  assert.deepEqual([summary.status, summary.removed], ['succeeded', 7]);
  assert.deepEqual(ids(f.db, f.now), jobs(2, 5, 8)); assert.throws(() => f.app.feed.company('c0'), { code: 'not_found' });
  assert.deepEqual(f.app.feed.companies({}).items.map((item) => item.id), ['c2']);
  assert.equal(f.take('company', 'c0').removal, 'already_removed');
});

test('a removed posting stays out under a new ID at its address, and one at a new address comes in', async (t) => {
  const f = await start(t), shared = 'https://jobs.quillfeather.example/apply';
  f.source.jobs[4].source_url = shared; f.source.jobs[5].source_url = shared; await f.ingest();
  const backup = join(f.dir, 'backup.sqlite'); f.db.prepare('VACUUM INTO ?').run(backup);
  assert.deepEqual(find({ db: f.db, wanted: 'job-4' }).postings.map((posting) => posting.postingsAtAddress), [2]);
  // Another posting shares the address, and the number has to say so.
  for (const postings of [1, 3]) assert.throws(() => f.take('posting-and-address', 'job-4', postings), { code: 'confirmation_mismatch' });
  assert.throws(() => f.take('company', 'c0', 2), { code: 'confirmation_mismatch' });
  assert.equal(ids(f.db, f.now).length, 9); assert.equal(count(f.db, 'justup_removals'), 0);
  assert.equal(f.take('posting-and-address', 'job-4', 2).postings, 2);
  f.source.jobs.push(f.document(20, { source_url: shared }), f.document(21, { source_url: `${shared}/2` }));
  // The other posting of the address moves; its own ID was recorded with the removal.
  f.source.jobs[5].source_url = `${shared}/3`;
  const left = [...jobs(0, 1, 2, 3, 6, 7, 8), 'job-21'].sort();
  assert.equal((await f.ingest()).removed, 3); assert.deepEqual(ids(f.db, f.now), left);
  assert.ok(!JSON.stringify(f.db.prepare('SELECT * FROM justup_removals').all()).includes('quillfeather')); assert.ok(!readFileSync(deletionJournalPath(f.dbPath), 'utf8').includes('quillfeather'));
  await prepareRestoredDatabase({ dbPath: backup, journalPath: deletionJournalPath(f.dbPath), plusOpenedAt: FREE_WEEK_CONFIG.plusOpenedAt, now: f.now });
  const restored = openStore(backup); t.after(() => restored.close());
  await f.ingest(restored); assert.deepEqual(ids(restored.db, f.now), left);
});

test('one posting of a shared address can go alone, and the others stay', async (t) => {
  const f = await start(t), shared = 'https://jobs.quillfeather.example/apply';
  f.source.jobs[4].source_url = shared; f.source.jobs[5].source_url = shared; await f.ingest();
  assert.deepEqual(f.take('posting-only', 'job-4'), { kind: 'posting-only', id: 'job-4', removal: 'done', postings: 1, viewedMarks: 0, staysOut: { postingId: 'job-4', title: 'Role 4', company: 'Company 1' } });
  // The employer's next job at that address is not affected.
  f.source.jobs.push(f.document(20, { source_url: shared }));
  await f.ingest(); assert.deepEqual(ids(f.db, f.now), [...jobs(0, 1, 2, 3, 5, 6, 7, 8), 'job-20'].sort());
  assert.equal(f.take('posting-only', 'job-4').removal, 'already_removed');
});

test('a restore keeps out the postings removed with a company, also those the backup never held, wherever they move', async (t) => {
  const f = await start(t); await f.ingest(); f.take('posting-and-address', 'job-8'); f.later(2 * DAY_MS); f.journal.maintain();
  const backup = join(f.dir, 'backup.sqlite'); f.db.prepare('VACUUM INTO ?').run(backup);
  f.source.jobs.push(f.document(30)); await f.ingest(); f.take('company', 'c0');
  // The entry of job-8 expires: the journal is written anew, with the list of the company's postings.
  f.later(6 * DAY_MS); f.journal.maintain(); assert.ok(!readFileSync(deletionJournalPath(f.dbPath), 'utf8').includes('job-8'));
  for (const job of f.source.jobs) job.last_seen_at = f.now() / 1000;
  for (const job of f.source.jobs) if (['job-0', 'job-30'].includes(job.id)) Object.assign(job, { company_id: 'moved', company_name: 'Moved' });
  await prepareRestoredDatabase({ dbPath: backup, journalPath: deletionJournalPath(f.dbPath), plusOpenedAt: FREE_WEEK_CONFIG.plusOpenedAt, now: f.now });
  const restored = openStore(backup); t.after(() => restored.close());
  await f.ingest(restored); assert.deepEqual(ids(restored.db, f.now), jobs(1, 2, 4, 5, 7));
});

test('a posting removed with its company stays out when the source moves it to another company', async (t) => {
  const f = await start(t); await f.ingest(); f.take('company', 'c0');
  Object.assign(f.source.jobs[0], { company_id: 'moved', company_name: 'Moved' });
  f.source.jobs.push(f.document(20, { company_id: 'moved', company_name: 'Moved' }));
  await f.ingest(); assert.deepEqual(ids(f.db, f.now), [...jobs(1, 2, 4, 5, 7, 8), 'job-20'].sort());
});

test('a company whose only posting was removed no longer counts as hiring, and its report changes at once', async (t) => {
  const f = await start(t); f.source.jobs.push(f.document(20, { company_id: 'alone', company_name: 'Alone' }));
  // A public report counts postings from two days on: these two of c1.
  f.source.jobs.push(f.document(4321), f.document(4324)); await f.ingest();
  const report = async (id) => (await f.app.services.find((service) => service.report).report(id)).hiringRoles.sampleSize, newest = () => f.db.prepare("SELECT newest_posting_at AS at FROM justup_companies WHERE id='alone'").get().at;
  assert.equal(await report('c1'), 2); assert.ok(newest() > 0);
  f.take('posting-and-address', 'job-20'); assert.equal(newest(), 0);
  f.take('posting-and-address', 'job-4321'); assert.equal(await report('c1'), 1);
});

test('removed postings leave the daily loss guard as strict as before', async (t) => {
  // Of 150 postings 50 are removed, and the run from before is over a day old. A loss of 20 in each of two runs passes the check against the last run; together they are over a quarter.
  const f = await start(t, { count: 150 }); await f.ingest(); f.take('company', 'c0'); f.later(DAY_MS); await f.ingest();
  const lose = () => { let left = 20; f.source.jobs.splice(0, Infinity, ...f.source.jobs.filter((job) => job.company_id === 'c0' || left-- <= 0)); };
  lose(); assert.equal((await f.ingest()).status, 'succeeded');
  lose(); await assert.rejects(f.ingest(), { code: 'sweep_incomplete' });
});

test('removing much of the window is no loss that stops the import', async (t) => {
  const f = await start(t, { count: 120 }); await f.ingest(); f.take('company', 'c0');
  assert.deepEqual((({ status, seen, removed }) => [status, seen, removed])(await f.ingest()), ['succeeded', 80, 40]);
  assert.equal((await f.ingest()).seen, 80);
});

test('a company removal that is cut off after any source finds the rest when it is repeated with the same ID', async (t) => {
  for (const id of ['c0', 'c1']) for (const cut of [1, 2]) {
    const f = await start(t); await f.ingest();
    f.db.prepare("UPDATE justup_company_aliases SET company_id='c0'").run();
    let steps = 0; const journal = { record: (...entry) => { if (++steps > cut) throw new Error('cut off'); f.journal.record(...entry); } };
    assert.throws(() => remove({ db: f.db, journal, kind: 'company', id, postings: 9, now: f.now }), /cut off/u);
    assert.equal(ids(f.db, f.now).length, 9 - cut * 3, `${id} after ${cut}`);
    assert.equal(f.take('company', id).removal, 'done'); assert.deepEqual(ids(f.db, f.now), [], `${id} after ${cut}`);
    assert.equal(f.take('company', id).removal, 'already_removed');
  }
});

test('what the database does not hold can be kept out before the next import brings it', async (t) => {
  const f = await start(t), out = (kind, wanted) => keepOut({ db: f.db, journal: f.journal, kind, wanted, now: f.now });
  assert.deepEqual(out('posting', 'job-1'), { kind: 'posting', removal: 'done', staysOut: { posting: 'job-1' } });
  assert.equal(out('company', 'c0').removal, 'done'); assert.equal(out('address', `${f.source.jobs[4].source_url}\n`).removal, 'done');
  assert.equal(out('company', 'c0').removal, 'already_removed'); assert.throws(() => out('address', 'no address'), { code: 'invalid_input' });
  const backup = join(f.dir, 'backup.sqlite'); f.db.prepare('VACUUM INTO ?').run(backup);
  await f.ingest(); assert.deepEqual(ids(f.db, f.now), jobs(2, 5, 7, 8));
  const address = f.source.jobs[2].source_url, before = count(f.db, 'justup_removals');
  assert.deepEqual(out('posting', 'job-2'), { kind: 'posting', removal: 'stored', stored: [{ postingId: 'job-2', title: 'Role 2', company: 'Company 2', address }] });
  assert.deepEqual(out('company', 'c2').stored.map((found) => found.company), ['Company 2']);
  // Recorded as it was typed, the address would keep nothing out, so the answer has the stored one.
  for (const typed of [address, `${address}/`, address.replace('https:', 'http:'), `${address}?utm_source=mail`]) assert.deepEqual([out('address', typed).removal, out('address', typed).stored[0].address], ['stored', address], typed);
  assert.equal(count(f.db, 'justup_removals'), before);
});

test('an address with capitals or accents is kept out and found as the source writes it', async (t) => {
  const f = await start(t), written = ['https://Jobs.Quillfeather.example/Büro', 'https://jobs.bücher.example/a?q=ü'];
  f.source.jobs[4].source_url = written[0]; f.source.jobs[5].source_url = written[1];
  const seen = await start(t); seen.source.jobs[4].source_url = written[0]; seen.source.jobs[5].source_url = written[1]; await seen.ingest();
  assert.deepEqual(written.map((wanted) => find({ db: seen.db, wanted }).postings.map((shown) => shown.postingId)), [['job-4'], ['job-5']]);
  for (const wanted of written) assert.equal(keepOut({ db: f.db, journal: f.journal, kind: 'address', wanted: ` ${wanted}\n`, now: f.now }).removal, 'done');
  await f.ingest(); assert.deepEqual(ids(f.db, f.now), jobs(0, 1, 2, 3, 6, 7, 8));
});

test('looking up forgives how an address was copied, finds a company by name, and shows at most 20 postings', async (t) => {
  const f = await start(t, { count: 63 }); await f.ingest(); const look = (wanted) => find({ db: f.db, wanted }), address = f.source.jobs[4].source_url;
  for (const typed of [address, address.replace('https:', 'http:'), address.replace('https://', ''), `${address}/`, `${address}#apply`, `${address}?utm_source=mail&utm_medium=x`]) {
    const { postings: [shown], postingsFound } = look(typed);
    assert.deepEqual([shown.postingId, shown.address, shown.postingsAtAddress, postingsFound], ['job-4', address, 1, 1], typed); assert.match(shown.advice, /use posting-only/u);
  }
  f.source.jobs[7].source_url = 'https://jobs.quillfeather.example/apply?q=a%20b'; await f.ingest();
  for (const query of ['q=a%20b', 'q=a+b', 'q=a%20b&utm_x=1']) assert.deepEqual(look(`https://jobs.quillfeather.example/apply?${query}`).postings.map((shown) => shown.postingId), ['job-7'], query);
  assert.equal(look(`${address}?job=2`).postingsFound, 0, 'another parameter can name another job');
  const byName = look('company 1'); assert.deepEqual([byName.companiesFound, byName.companies], [1, [{ companyId: 'c1', sourceCompanyIds: ['c1'], company: 'Company 1', website: 'https://www.quillfeather.example/', postings: 21, listed: 21 }]]);
  assert.equal(look('company').companiesFound, 3); assert.deepEqual(look('nobody'), { companiesFound: 0, companies: [], removed: [] });
  const { company } = look('c1'); assert.deepEqual([company.postings, company.newestPostings.length], [21, 20]);
});

test('the command reads what to find from standard input, removes on a repeated ID and logs nothing', async (t) => {
  const f = await start(t); await f.ingest();
  const env = { PATH: process.env.PATH, NODE_NO_WARNINGS: '1', JUSTUP_DB_PATH: f.dbPath };
  const run = (args, input) => spawnSync(process.execPath, [COMMAND, ...args], { env, input, encoding: 'utf8' });
  const address = f.source.jobs[4].source_url, found = run(['--find'], `${address}\n`);
  assert.equal(found.status, 0, found.stderr); assert.equal(found.stderr, '');
  const [posting] = JSON.parse(found.stdout).postings;
  assert.deepEqual([posting.postingId, posting.title, posting.companyId, posting.address, posting.listed], ['job-4', 'Role 4', 'c1', address, true]);
  const wide = ['--remove', 'posting-and-address', 'job-4', 'job-4'];
  for (const [args, input] of [[['--find', address]], [['--find'], 'two\nlines'], [['--remove', 'posting', 'job-4', 'job-4']], [['--remove', 'posting-only', 'job-4']], [['--remove', 'posting-only', 'job-4', 'job-5']],
    [['--remove', 'posting-only', 'job-4', 'job-4', '1']], [wide], [[...wide, '2']], [['--remove', 'company', 'c1', 'c1']], [['--remove', 'posting-only', address, address]], [['--keep-out', 'address', address]], [['--keep-out', 'account', 'a', 'a']], [[]]]) {
    const refused = run(args, input); assert.equal(refused.status, 1, args.join(' ')); assert.equal(refused.stdout, ''); assert.doesNotMatch(refused.stderr, /quillfeather|two/u);
  }
  assert.equal(ids(f.db, f.now).length, 9);
  const unknown = run(['--remove', 'posting-only', 'job-99', 'job-99']); assert.equal(unknown.status, 1); assert.match(unknown.stderr, /^not_found: /u);
  const removed = run([...wide, '1']);
  assert.equal(removed.status, 0, removed.stderr); assert.equal(removed.stderr, ''); assert.equal(JSON.parse(removed.stdout).removal, 'done');
  // The running API sees it, and its own deletions still find the journal in order.
  assert.deepEqual(ids(f.db, f.now), jobs(0, 1, 2, 3, 5, 6, 7, 8)); assert.equal(f.take('posting-only', 'job-5').removal, 'done');
  assert.deepEqual(JSON.parse(run(['--find'], 'job-4').stdout), { companiesFound: 0, companies: [], removed: ['posting'] });
  assert.deepEqual(JSON.parse(run(['--find'], address).stdout), { postingsFound: 0, postings: [], removed: ['address'] });
  const stored = run(['--keep-out', 'address'], f.source.jobs[6].source_url); assert.deepEqual([stored.status, stored.stderr, JSON.parse(stored.stdout).removal], [1, '', 'stored']);
  assert.equal(JSON.parse(run(['--keep-out', 'address'], 'https://jobs.quillfeather.example/later\n').stdout).removal, 'done');
});

test('the check for one posting answers by its own ID, its company and its address, from the current state', async (t) => {
  const f = await start(t), isRemoved = removalCheck(f.db);
  const add = (kind, id) => f.db.prepare('INSERT INTO justup_removals VALUES(?,?,?)').run(kind, id, START);
  assert.equal(isRemoved({ posting: 'a', company: 'c' }), false);
  add('posting', 'a'); add('company', 'd');
  assert.equal(isRemoved({ posting: 'a', company: 'c' }), true); assert.equal(isRemoved({ posting: 'b', company: 'd' }), true);
  add('address', addressKey('https://a.example/1')); assert.equal(isRemoved({ posting: 'b', company: 'c', address: 'https://a.example/1' }), true);
  assert.equal(isRemoved({ posting: 'd', company: 'a', address: 'https://a.example/2' }), false, 'an ID counts for its own kind only');
});
