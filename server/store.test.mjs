import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { chmodSync, lstatSync, mkdtempSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, DAY_MS } from './store.mjs';
import { databaseFile } from './fixtures/database-file.mjs';

const AT = Date.parse('2026-10-31T12:00:00Z');
const iso = (v) => new Date(v).toISOString();
function fixture(id = 'job-1', first = AT - 3 * DAY_MS) {
  return { id, companyId: 'co-1', companyName: 'Example', companySlug: 'example', title: 'Engineer',
    sourceUrl: `https://example.org/jobs/${id}`, active: true, reserved: false, hasContent: true,
    firstObserved: iso(first), lastObserved: iso(AT), locales: ['en'], locations: [{ id: '2657896', name: 'Zurich', workplace: 'onsite' }],
    employmentTypes: ['full_time'], seniority: null, salary: null, experience: { min: -1, max: 99 },
    evidence: { source: 'jobseek_public', metadataFetchedAt: iso(AT) } };
}
const snapshot = (jobs = [fixture()], extra = {}) => ({ schemaVersion: 1, snapshotAt: iso(AT), verifiedAt: iso(AT), jobs, observations: [], ...extra });

test('a shared database reopens without changing modes on files owned by the other service', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'justup-shared-owner-'));
  const path = join(directory, 'state.sqlite');
  const files = new Set([path, `${path}-wal`, `${path}-shm`]);
  const originalUmask = process.umask(0o007);
  let api, runner;
  try {
    chmodSync(directory, 0o2770);
    api = openStore(databaseFile(path, { sharedState: true }), { sharedState: true });
    api.db.exec("INSERT INTO justup_companies(id,name,newest_posting_at) VALUES('probe','api',1);");
    for (const file of files) assert.equal(lstatSync(file).mode & 0o7777, 0o660);

    const originalChmod = fs.chmodSync;
    t.mock.method(fs, 'chmodSync', (file, mode) => {
      if (files.has(file)) throw Object.assign(new Error('Only the owner can change this mode.'), { code: 'EPERM' });
      return originalChmod(file, mode);
    });
    syncBuiltinESMExports();

    runner = openStore(path, { sharedState: true });
    runner.db.prepare("UPDATE justup_companies SET name=? WHERE id='probe'").run('runner');
    assert.equal(api.db.prepare("SELECT name FROM justup_companies WHERE id='probe'").get().name, 'runner');
    for (const file of files) assert.equal(lstatSync(file).mode & 0o7777, 0o660);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    runner?.close();
    api?.close();
    process.umask(originalUmask);
    rmSync(directory, { recursive: true, force: true });
  }
});

test('store isolates SQLite settings and strips unapproved imported fields', (t) => {
  const s = openStore(); t.after(() => s.close());
  const raw = fixture(); raw.privateBoardConfig = { password: 'never' };
  s.importSnapshot(snapshot([raw]));
  const row = s.db.prepare('SELECT * FROM justup_jobs').get();
  assert.equal(s.db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
  assert.equal(s.db.prepare('PRAGMA synchronous').get().synchronous, 2);
  assert.equal(s.db.prepare('PRAGMA busy_timeout').get().timeout, 5000);
  assert.equal(row.first_seen_at, AT - 3 * DAY_MS);
  assert.ok(!row.data_json.includes('privateBoardConfig'));
  assert.deepEqual(JSON.parse(row.data_json).experience, { min: null, max: null, openEnded: true });
});
test('a sweep stores canonical posting-language tags and rewrites older tags of the jobs it sees', (t) => {
  const s = openStore(); t.after(() => s.close());
  const locales = () => JSON.parse(s.db.prepare('SELECT data_json FROM justup_jobs').get().data_json).locales;
  s.importSnapshot(snapshot([{ ...fixture(), locales: ['de_CH', 'en-us', 'iw', 'in', 'DE', 'EN-US', 'de'] }]));
  assert.deepEqual(locales(), ['de-CH', 'en-US', 'he', 'id', 'de']);
  s.importSnapshot(snapshot([{ ...fixture(), locales: ['_none', 'not a tag', 'en-x-private', 'qaa', 'tl'] }]));
  assert.deepEqual(locales(), ['fil']);
  // A row written before tags were canonical is rewritten by the next sweep that sees the job.
  s.db.prepare("UPDATE justup_jobs SET data_json=json_set(data_json,'$.locales',json('[\"de_CH\"]'))").run();
  s.importSnapshot(snapshot([{ ...fixture(), locales: ['de_CH'] }]));
  assert.deepEqual(locales(), ['de-CH']);
});

test('a sweep records its counts and a run row; a changed source discovery is withheld, not rewritten', (t) => {
  const s = openStore(); t.after(() => s.close());
  assert.deepEqual(s.importSnapshot(snapshot([fixture('a'), fixture('b')], { found: 2 })), { generation: s.latestSweep().generation, seen: 2, new: 2, updated: 0, closed: 0, failed: 0, withdrawn: 0, removed: 0, rebuilt: false, unknownPlaces: [] });
  const renamed = fixture('b'); renamed.title = 'Senior Engineer';
  const later = (job) => { job.evidence.metadataFetchedAt = iso(AT + 1000); return job; };
  const result = s.importSnapshot(snapshot([later(fixture('a')), later(renamed), later(fixture('c', AT - DAY_MS)), later(fixture('d', AT - 2 * DAY_MS))],
    { snapshotAt: iso(AT + 1000), verifiedAt: iso(AT + 2000) }));
  assert.deepEqual({ ...result, generation: undefined }, { generation: undefined, seen: 4, new: 2, updated: 1, closed: 0, failed: 0, withdrawn: 0, removed: 0, rebuilt: false, unknownPlaces: [] });
  const conflict = later(fixture('a', AT - DAY_MS)); conflict.evidence.metadataFetchedAt = iso(AT + 3000);
  assert.equal(s.importSnapshot(snapshot([conflict], { snapshotAt: iso(AT + 3000), verifiedAt: iso(AT + 3000) })).failed, 1);
  assert.equal(s.db.prepare("SELECT first_seen_at FROM justup_jobs WHERE id='a'").get().first_seen_at, AT - 3 * DAY_MS);
  const run = s.latestSweep();
  assert.equal(run.status, 'succeeded'); assert.equal(run.started_at, AT + 3000); assert.equal(run.newest_source_at, AT);
  assert.equal(s.db.prepare("SELECT found FROM justup_ingest_runs WHERE status='succeeded' ORDER BY id LIMIT 1").get().found, 2);
});
test('an older sweep is refused and a failed run is recorded without touching jobs', (t) => {
  const s = openStore(); t.after(() => s.close());
  s.importSnapshot(snapshot([fixture()], { verifiedAt: iso(AT + 5000) }));
  assert.throws(() => s.importSnapshot(snapshot([fixture('other')])), { code: 'stale_import', status: 409 });
  s.recordFailedRun({ startedAt: AT + 6000, finishedAt: AT + 7000, error: 'search_unavailable' });
  assert.equal(s.latestRun().status, 'failed'); assert.equal(s.latestRun().error, 'search_unavailable');
  assert.equal(s.latestSweep().finished_at, AT + 5000);
  assert.equal(s.latestRun().found, null);
  s.recordFailedRun({ startedAt: AT + 8000, finishedAt: AT + 9000, error: 'sweep_too_large', found: 250_000 });
  assert.deepEqual([s.latestRun().error, s.latestRun().found], ['sweep_too_large', 250_000]);
  assert.throws(() => s.recordFailedRun({ startedAt: AT, finishedAt: AT, error: 'Contains source text' }), { code: 'invalid_input' });
  for (const found of [-1, 1.5, '7']) assert.throws(() => s.recordFailedRun({ startedAt: AT, finishedAt: AT, error: 'timeout', found }), { code: 'invalid_input' });
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM justup_jobs').get().n, 1);
});
test('inactive and reserved observations suppress independently and count as closed', (t) => {
  const s = openStore(); t.after(() => s.close()); s.importSnapshot(snapshot([fixture('absent'), fixture('closed'), fixture('reserved')]));
  const result = s.importSnapshot(snapshot([], { observations: [{ id: 'closed', active: false, observedAt: iso(AT) }, { id: 'reserved', active: true, reserved: true, observedAt: iso(AT) }] }));
  assert.equal(result.closed, 2);
  const row = (id) => s.db.prepare('SELECT * FROM justup_jobs WHERE id=?').get(id);
  assert.equal(row('absent').active, 1);
  assert.equal(row('closed').active, 0); assert.equal(row('closed').closed_observed_at, AT);
  assert.equal(row('reserved').reserved, 1); assert.equal(row('reserved').closed_observed_at, AT);
});
test('unsafe links, unknown sources and pre-sweep observations fail closed', (t) => {
  const s = openStore(); t.after(() => s.close());
  for (const edit of [(j) => { j.sourceUrl = 'javascript:alert(1)'; }, (j) => { j.evidence.source = 'elsewhere'; }, (j) => { delete j.evidence; },
    (j) => { j.evidence.metadataFetchedAt = iso(AT - 1); }]) {
    const job = fixture(); edit(job); assert.throws(() => s.importSnapshot(snapshot([job])), { code: 'invalid_import' });
  }
  assert.equal(s.latestSweep(), null);
});
test('a stored posting holds no description, and every connection has the 2 GiB page ceiling', (t) => {
  const s = openStore(); t.after(() => s.close());
  s.importSnapshot(snapshot([{ ...fixture(), descriptionLocale: 'de_CH', bodyText: 'PRIVATE description' }]));
  const row = s.db.prepare('SELECT * FROM justup_jobs').get();
  assert.ok(!JSON.stringify(row).includes('PRIVATE')); assert.equal(JSON.parse(row.data_json).descriptionLocale, 'de_CH');
  assert.equal(s.db.prepare('PRAGMA max_page_count').get().max_page_count * s.db.prepare('PRAGMA page_size').get().page_size, 2 * 1024 ** 3);
});
test('asynchronous transaction work rolls back writes', (t) => {
  const s = openStore(); t.after(() => s.close());
  assert.throws(() => s.transaction(() => { s.db.exec('CREATE TABLE transient(x)'); return Promise.resolve(); }), /synchronous/);
  assert.equal(s.db.prepare("SELECT name FROM sqlite_master WHERE name='transient'").get(), undefined);
});

test('a sweep withholds a changed discovery time, applies a changed company and names companies by their newest posting', (t) => {
  const s = openStore(); t.after(() => s.close());
  const later = (job, seconds) => { job.evidence.metadataFetchedAt = iso(AT + seconds * 1000); return job; };
  const sweep = (jobs, seconds) => s.importSnapshot(snapshot(jobs, { snapshotAt: iso(AT + seconds * 1000), verifiedAt: iso(AT + seconds * 1000) }));
  sweep([fixture()], 0);
  const { generation, ...counts } = sweep([later(fixture('job-1', AT - DAY_MS), 1)], 1);
  assert.deepEqual(counts, { seen: 0, new: 0, updated: 0, closed: 0, failed: 1, withdrawn: 1, removed: 0, rebuilt: false, unknownPlaces: [] });
  assert.deepEqual({ ...s.db.prepare('SELECT first_seen_at,active,listed FROM justup_jobs').get() }, { first_seen_at: AT - 3 * DAY_MS, active: 1, listed: 0 });
  const newest = later(Object.assign(fixture('job-2', AT - DAY_MS), { companyName: 'Example Group' }), 2);
  assert.equal(sweep([later(Object.assign(fixture(), { companyId: 'co-2' }), 2), newest, later(fixture('job-3'), 2)], 2).updated, 1);
  assert.equal(s.db.prepare("SELECT company_id FROM justup_jobs WHERE id='job-1'").get().company_id, 'co-2');
  assert.deepEqual(s.db.prepare('SELECT id,name,newest_posting_at FROM justup_companies ORDER BY id').all().map((row) => ({ ...row })),
    [{ id: 'co-1', name: 'Example Group', newest_posting_at: AT - DAY_MS }, { id: 'co-2', name: 'Example', newest_posting_at: AT - 3 * DAY_MS }]);
});
test('a sweep that overlaps a committed one is refused, and a later sweep reopens a closed job', (t) => {
  const s = openStore(); t.after(() => s.close()); s.importSnapshot(snapshot());
  s.importSnapshot(snapshot([], { verifiedAt: iso(AT + 1000), observations: [{ id: 'job-1', active: false, observedAt: iso(AT + 1000) }] }));
  assert.throws(() => s.importSnapshot(snapshot()), { code: 'stale_import', status: 409 });
  const row = () => ({ ...s.db.prepare('SELECT active,listed,closed_observed_at FROM justup_jobs').get() });
  assert.deepEqual(row(), { active: 0, listed: 0, closed_observed_at: AT + 1000 });
  const fresh = fixture(); fresh.evidence.metadataFetchedAt = iso(AT + 2000);
  assert.equal(s.importSnapshot(snapshot([fresh], { snapshotAt: iso(AT + 2000), verifiedAt: iso(AT + 2000) })).updated, 1);
  assert.deepEqual(row(), { active: 1, listed: 1, closed_observed_at: null });
});
test('postings are kept from UTC midnight 16 days ago and companies stay', (t) => {
  const s = openStore(); t.after(() => s.close());
  const midnight = Date.parse('2026-10-31T00:00:00Z');
  s.importSnapshot(snapshot([fixture('before', midnight - 10 * DAY_MS - 1), fixture('edge', midnight - 10 * DAY_MS)]));
  const sweep = (at) => s.importSnapshot(snapshot([], { snapshotAt: iso(at), verifiedAt: iso(at) }));
  const rows = () => s.db.prepare('SELECT id,active,listed FROM justup_jobs ORDER BY id').all().map((row) => ({ ...row }));
  sweep(midnight + 6 * DAY_MS - 1);
  assert.deepEqual(rows(), [{ id: 'before', active: 1, listed: 0 }, { id: 'edge', active: 1, listed: 0 }], 'past the window a posting is kept, not listed');
  sweep(midnight + 6 * DAY_MS); assert.deepEqual(rows().map((row) => row.id), ['edge']);
  sweep(midnight + 40 * DAY_MS); assert.deepEqual(rows(), []);
  assert.equal(s.db.prepare('SELECT name FROM justup_companies').get().name, 'Example');
});
test('a posting keeps the time it was first listed through changes, a closure, a return and a restore; the first import is the baseline', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'justup-first-listed-')); t.after(() => rmSync(directory, { recursive: true, force: true }));
  let s = openStore(databaseFile(join(directory, 'live.sqlite'))); t.after(() => s.close());
  const sweep = (at, jobs, observations = []) => s.importSnapshot(snapshot(jobs.map((job) => ({ ...job, lastObserved: iso(at), evidence: { ...job.evidence, metadataFetchedAt: iso(at) } })),
    { snapshotAt: iso(at), verifiedAt: iso(at + 1000), observations }));
  const listed = () => Object.fromEntries(s.db.prepare('SELECT id,first_listed_at AS at FROM justup_jobs ORDER BY id').all().map((row) => [row.id, row.at]));
  const baselines = () => s.db.prepare('SELECT finished_at AS at FROM justup_ingest_runs WHERE baseline=1').all().map((row) => row.at);
  const hour = 3_600_000, start = AT + 1000;
  sweep(AT - hour, []); assert.deepEqual(baselines(), [], 'an empty import lists nothing');
  s.recordFailedRun({ startedAt: AT - 2000, finishedAt: AT - 1000, error: 'search_failed' });
  sweep(AT, [fixture('a'), fixture('b')]);
  assert.deepEqual([listed(), baselines()], [{ a: start, b: start }, [start]]);
  // Discovered by the source long before, but complete only now.
  sweep(AT + hour, [{ ...fixture('a'), title: 'Changed', companyId: 'co-2' }, fixture('b'), fixture('late', AT - 5 * DAY_MS)]);
  const expected = { a: start, b: start, late: start + hour };
  assert.deepEqual(listed(), expected);
  sweep(AT + 2 * hour, [fixture('late', AT - 5 * DAY_MS)], [{ id: 'a', active: false, observedAt: iso(AT + 2 * hour) }]); assert.deepEqual(listed(), expected);
  sweep(AT + 3 * hour, ['a', 'b'].map((id) => fixture(id)).concat(fixture('late', AT - 5 * DAY_MS))); assert.deepEqual(listed(), expected, 'closed or hidden, then listed again');
  const backup = join(directory, 'backup.sqlite'); s.db.exec(`VACUUM INTO '${backup}'`); s.close(); s = openStore(backup);
  sweep(AT + 4 * hour, [fixture('a'), fixture('b'), fixture('c')]);
  assert.deepEqual([listed(), baselines()], [{ ...expected, c: start + 4 * hour }, [start]]);
  // Once age has deleted the row, the same ID is a new posting.
  sweep(AT + 12 * DAY_MS, [fixture('a', AT + 11 * DAY_MS)]);
  assert.equal(listed().a, start, 'the row is still kept, so the changed discovery is withheld');
  sweep(AT + 20 * DAY_MS, [fixture('d', AT + 19 * DAY_MS)]); assert.deepEqual(Object.keys(listed()), ['d']);
  sweep(AT + 20 * DAY_MS + hour, [fixture('a', AT + 19 * DAY_MS), fixture('d', AT + 19 * DAY_MS)]);
  assert.deepEqual([listed().a, baselines()], [start + 20 * DAY_MS + hour, [start]]);
});
test('the commit refuses to withdraw a large share of listed postings unless they closed or the drop is accepted', (t) => {
  const s = openStore(); t.after(() => s.close());
  const jobs = Array.from({ length: 100 }, (_, index) => fixture(`job-${index}`));
  s.importSnapshot(snapshot(jobs));
  const listed = () => s.db.prepare('SELECT count(*) AS n FROM justup_jobs WHERE listed=1').get().n;
  assert.throws(() => s.importSnapshot(snapshot(jobs.slice(0, 75))), { code: 'sweep_incomplete' }); assert.equal(listed(), 100);
  const closed = jobs.slice(0, 40).map(({ id }) => ({ id, active: false, observedAt: iso(AT) }));
  assert.equal(s.importSnapshot(snapshot(jobs.slice(40), { observations: closed })).closed, 40); assert.equal(listed(), 60);
  const sweep = s.beginSweep(AT); sweep.stage(jobs.slice(90));
  assert.throws(() => sweep.commit({ verifiedAt: AT }), { code: 'sweep_incomplete' });
  assert.equal(sweep.commit({ verifiedAt: AT, acceptedDrop: 90 }).seen, 10); assert.equal(listed(), 10);
});
test('staging a sweep takes no lock: another process writes and reads the previous window until the commit', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'justup-sweep-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = databaseFile(join(dir, 'store.sqlite')), s = openStore(path), api = openStore(path); t.after(() => { s.close(); api.close(); });
  api.db.exec('PRAGMA busy_timeout = 0');
  const sweep = s.beginSweep(AT), jobs = () => api.db.prepare('SELECT count(*) AS n FROM justup_jobs WHERE listed=1').get().n;
  assert.deepEqual(sweep.stage([fixture('a'), fixture('a'), { ...fixture('b'), title: '' }, fixture('c')]), { added: 2, rejected: ['b'] });
  api.db.prepare("INSERT INTO justup_companies(id,name,newest_posting_at) VALUES('probe',?,1)").run('written while staging');
  assert.equal(jobs(), 0);
  assert.equal(sweep.commit({ verifiedAt: AT, found: 2 }).new, 2); sweep.discard();
  assert.equal(jobs(), 2);
  assert.throws(() => api.db.prepare("UPDATE justup_jobs SET active=0 WHERE id='a'").run(), /CHECK constraint/, 'a listed job is open');
});

test('a source time ahead of the observation is clamped to it', (t) => {
  const store = openStore(); t.after(() => store.close());
  const ahead = fixture(); ahead.lastObserved = iso(AT + 3_600_000);
  store.importSnapshot(snapshot([ahead]));
  assert.equal(store.latestSweep().newest_source_at, AT);
});
test('the runner waits twice as long for a write lock as the API', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'justup-busy-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = databaseFile(join(dir, 'state.sqlite')), timeout = (options) => { const s = openStore(path, options); try { return s.db.prepare('PRAGMA busy_timeout').get().timeout; } finally { s.close(); } };
  assert.equal(timeout(), 5000);
  assert.equal(timeout({ busyTimeoutMs: 10_000 }), 10_000);
  assert.throws(() => openStore(path, { busyTimeoutMs: -1 }), TypeError);
});
