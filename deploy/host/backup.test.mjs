// Backups of real SQLite files into a temporary volume, with a stand-in for age and an R2 that is a function.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, createPublicKey, generateKeyPairSync, randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { deletionsToReplay, openDeletionJournal, startNewDeletionJournal } from '../../server/deletion-journal.mjs';
import { createDatabase } from '../../server/create-database.mjs';
import { checkDatabase } from '../../server/database.mjs';
import { prepareRestoredDatabase } from '../../server/main.mjs';
import { initializeRequestedCompanies } from '../../server/requested-companies.mjs';
import { finish, openStore, transaction } from '../../server/store.mjs';
import { createStripeBillingApi } from '../../server/stripe-billing.mjs';
import { generatedJobs, searchState, seededRandom, WINDOW_AT } from '../../server/fixtures/window-store.mjs';
import { recordDeletion, takeOver, withdrawDeletion } from './operator.mjs';
import { KEPT_SETS, backUp, backupSettings, bytesForNewSet, createList, createPut, createSeal, readSigningKey, setName, signRequest } from './backup.mjs';
import { DATABASE, JOURNAL, PACKED, checkSet, packDatabase, readManifest, reading, unpackDatabase, writeManifest } from './backup-set.mjs';

const HOUR = 3_600_000, DAY = 24 * HOUR, start = Date.parse('2026-01-10T00:20:00Z');
const RECIPIENT = `age1${'q'.repeat(58)}`, ENDPOINT = `https://${'a'.repeat(32)}.r2.cloudflarestorage.com`;
const hex = key => key.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
const { publicKey, privateKey } = generateKeyPairSync('ed25519'), other = generateKeyPairSync('ed25519');
const HOST = hex(publicKey);

// A running application's database and journal, a bucket that keeps a copy of each packed directory, refuses to
// overwrite one and lists those of the last five days, and a clock.
function host(t) {
  const volume = realpathSync(mkdtempSync(join(tmpdir(), 'justup-backup-test-'))), state = join(volume, 'state'), journals = join(volume, 'journal'), backups = join(volume, 'backups');
  for (const directory of [state, journals, backups]) mkdirSync(directory);
  const journalPath = join(journals, JOURNAL);
  createDatabase(join(state, DATABASE), { deletionJournalPath: journalPath, now: () => start });
  const store = openStore(join(state, DATABASE));
  const self = {
    store,
    volume, state, backups, journalPath, now: start, bucket: new Map(), offline: false, stored: new Map(), leftover: [], unlisted: false, free: 2 ** 40, settings: true, key: privateKey,
    remove: id => transaction(store.db, () => self.journal.record('account', id)),
    run: () => backUp({ volume, clock: () => { self.onClock?.(); return self.now; }, free: () => self.free, signer: () => self.key ?? readSigningKey('not a key'), connect: () => {
      if (!self.settings) backupSettings({});
      return { seal: async (directory, names, output) => writeFileSync(output, JSON.stringify(Object.fromEntries(names.map(name => [name, readFileSync(join(directory, name)).toString('base64')])))),
        put: async (key, file) => { if (self.offline) throw new Error('offline'); assert.ok(!self.bucket.has(key), key); self.bucket.set(key, JSON.parse(readFileSync(file, 'utf8'))); self.stored.set(key, { bytes: statSync(file).size, at: self.now }); },
        list: async () => { if (self.unlisted) throw new Error('refused'); return [...self.leftover, ...[...self.stored].map(([key, object]) => ({ key, ...object })).filter(({ at }) => self.now - at < 5 * DAY)]; } };
    } }),
    sets: () => readdirSync(backups).filter(name => name.endsWith('Z')).sort(),
    // What the owner has after opening an object.
    open(key) {
      const directory = mkdtempSync(join(volume, 'opened-'));
      for (const [name, content] of Object.entries(self.bucket.get(key))) writeFileSync(join(directory, name), Buffer.from(content, 'base64'));
      return directory;
    },
    identity: () => JSON.parse(readFileSync(journalPath, 'utf8').split('\n')[0]).journal,
    keys: folder => [...self.bucket.keys()].filter(key => key.split('/')[1] === folder),
  };
  // The journal reads the clock as soon as it opens.
  self.journal = openDeletionJournal({ db: store.db, path: journalPath, now: () => self.now });
  t.after(() => { store.close(); rmSync(volume, { recursive: true, force: true }); });
  return self;
}

// What a restore does first with a set.
const opens = async set => { await unpackDatabase(set); checkSet(set); };

test('the first run of a day takes a set and every run sends the journal, each under its own name', async t => {
  const site = host(t);
  assert.deepEqual(await site.run(), { event: 'backup', status: 'succeeded', set: '20260110T002000Z', taken: true, sets: 1, roomBeside: 6, newestSetAt: '2026-01-10T00:20:00.000Z', lastSetExpiresAt: '2026-01-16T21:20:00.000Z' });
  await opens(join(site.backups, '20260110T002000Z'));
  assert.deepEqual([...site.bucket.keys()], ['journals', 'sets'].map(folder => `${site.identity()}/${folder}/20260110T002000Z.tar.age`));
  assert.deepEqual(readManifest(site.open(site.keys('sets')[0]), { publicKey: HOST, now: site.now }), { set: '20260110T002000Z', copied: { [PACKED]: start, [JOURNAL]: start } });
  site.now += HOUR; site.remove('account-gone');
  assert.equal((await site.run()).taken, false);
  assert.equal(site.bucket.size, 3);
  const latest = site.open(`${site.identity()}/journals/20260110T012000Z.tar.age`);
  assert.deepEqual(readManifest(latest, { publicKey: HOST, now: site.now }), { set: null, copied: { [JOURNAL]: start + HOUR } });
  assert.match(readFileSync(join(latest, JOURNAL), 'utf8'), /account-gone/u);
  assert.deepEqual(readdirSync(site.backups).filter(name => name.startsWith('.')), []);
});

test('a run that is killed while it copies the database has already sent the journal', async t => {
  const site = host(t), child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { copyFileSync, mkdirSync } from 'node:fs';
    import { generateKeyPairSync, randomUUID } from 'node:crypto';
    import { join } from 'node:path';
    import { backUp } from ${JSON.stringify(new URL('./backup.mjs', import.meta.url).href)};
    const volume = process.argv[1], bucket = join(volume, 'bucket');
    mkdirSync(bucket);
    // The database copy asks for free space first.
    await backUp({ volume, signer: () => generateKeyPairSync('ed25519').privateKey, free: () => process.kill(process.pid, 'SIGKILL'),
      connect: () => ({ seal: async (directory, names, output) => copyFileSync(join(directory, names[0]), output), put: async (key, file) => copyFileSync(file, join(bucket, key.split('/')[1])) }) });
  `, site.volume], { stdio: 'ignore' });
  const [, signal] = await once(child, 'close');
  assert.equal(signal, 'SIGKILL');
  assert.deepEqual(readdirSync(join(site.volume, 'bucket')), ['journals']);
  assert.equal(readFileSync(join(site.volume, 'bucket/journals'), 'utf8'), readFileSync(site.journalPath, 'utf8'));
  assert.deepEqual(site.sets(), []);
});

test('a backup while the ingest writes holds the database as it was before', async t => {
  const site = host(t), writer = new DatabaseSync(join(site.state, DATABASE));
  writer.exec('BEGIN IMMEDIATE; CREATE TABLE half_written(value TEXT)');
  const { set } = await site.run();
  writer.exec('COMMIT'); writer.close();
  await opens(join(site.backups, set));
  const copy = new DatabaseSync(join(site.backups, set, DATABASE), { readOnly: true });
  assert.equal(copy.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name='half_written'").get().n, 0);
  copy.close();
});

test('a backup between two steps of an import is restored whole, and the next import completes it', async t => {
  const site = host(t), before = generatedJobs(900, 40, seededRandom(5)), at = WINDOW_AT + HOUR;
  const after = [...before.slice(40).map((job, index) => index % 5 ? job : { ...job, title: `${job.title} II` }), { ...before[50], id: 'only-later', title: 'Lighthouse keeper' }];
  const sweep = (store, jobs, time) => {
    const one = store.beginSweep(time), observedAt = new Date(time).toISOString();
    one.stage(jobs.map(job => ({ ...job, evidence: { ...job.evidence, metadataFetchedAt: observedAt } })));
    one.close(one.absentOpen('', 10_000).map(id => ({ id, active: false, reserved: false, observedAt })));
    return one.write({ verifiedAt: time, found: jobs.length, companyIdentities: [] });
  };
  finish(sweep(site.store, before, WINDOW_AT));
  const { generation } = site.store.latestSweep(), steps = sweep(site.store, after, at);
  for (let step = 0; step < 2; step++) assert.ok(!steps.next().done);
  assert.equal(site.store.latestSweep().generation, generation, 'the import has not ended');
  site.now = at;
  const { set } = await site.run(), directory = join(site.backups, set), restored = join(site.volume, 'restored.sqlite');
  await opens(directory); copyFileSync(join(directory, DATABASE), restored);
  await prepareRestoredDatabase({ dbPath: restored, journalPath: site.journalPath, plusOpenedAt: null, now: () => at });
  const store = openStore(restored);
  try {
    assert.deepEqual(store.db.prepare('PRAGMA integrity_check').all().map(row => row.integrity_check), ['ok']);
    // Finds the title of every listed posting in the title index.
    assert.deepEqual(searchState(store.db), searchState(site.store.db));
    finish(sweep(store, after, at + HOUR)); finish(steps);
    assert.deepEqual(searchState(store.db), searchState(site.store.db));
    assert.equal(searchState(store.db).feed.filter(row => row.title_fold === 'lighthouse keeper').length, 1);
    assert.deepEqual(store.db.prepare('PRAGMA integrity_check').all().map(row => row.integrity_check), ['ok']);
  } finally { store.close(); }
});

test('an identity that is no UUID never becomes part of an address', async t => {
  const site = host(t);
  site.store.db.exec("UPDATE justup_deletion_journal SET journal_id='../other'");
  await assert.rejects(site.run(), error => error.codes.includes('backup_upload_failed') && error.codes.includes('journal_copy_failed'));
  assert.equal(site.bucket.size, 0);
});

test('a set can be restored with a later journal, and is refused with one older than its database', async t => {
  const site = host(t), older = join(site.volume, 'older.jsonl');
  copyFileSync(site.journalPath, older);
  site.remove('account-gone');
  await site.run();
  const set = join(site.backups, site.sets()[0]), restored = join(site.volume, 'restored.sqlite');
  assert.deepEqual(readdirSync(set).sort(), [JOURNAL, 'checked', 'manifest.json', 'manifest.sig', PACKED, 'sent'].sort(), 'The volume holds the database compressed');
  await opens(set);
  copyFileSync(join(set, DATABASE), restored);
  site.now += HOUR; site.remove('account-later');
  assert.equal((await prepareRestoredDatabase({ dbPath: restored, journalPath: site.journalPath, plusOpenedAt: null, now: () => site.now })).journalLastEntryAt, new Date(site.now).toISOString());
  copyFileSync(older, join(set, JOURNAL));
  assert.throws(() => checkSet(set), /lacks deletions that the database knows/u);
  rmSync(join(set, JOURNAL));
  assert.throws(() => checkSet(set), { code: 'ENOENT' });
});

test('an opened backup is refused when it was signed by another key, changed, exchanged or kept too long', async t => {
  const site = host(t), read = (directory, options) => readManifest(directory, { publicKey: HOST, now: site.now, ...options });
  await site.run();
  const key = site.keys('sets')[0], good = site.open(key);
  assert.throws(() => read(good, { publicKey: hex(other.publicKey) }), { code: 'signature_invalid' });
  assert.throws(() => read(good, { now: site.now + 7 * DAY }), { code: 'too_old_or_from_the_future' });
  assert.throws(() => read(good, { now: site.now - HOUR }), { code: 'too_old_or_from_the_future' });
  const changed = site.open(key);
  writeFileSync(join(changed, JOURNAL), `${readFileSync(join(changed, JOURNAL), 'utf8')}{"at":1,"kind":"account","id":"added"}\n`);
  assert.throws(() => read(changed), { code: 'files_differ' });
  const missing = site.open(key); rmSync(join(missing, JOURNAL));
  assert.throws(() => read(missing), { code: 'files_differ' });
  const unsigned = site.open(key); rmSync(join(unsigned, 'manifest.sig'));
  assert.throws(() => read(unsigned), { code: 'manifest_missing' });

  // No deletion lies between these copies, so the database alone cannot tell that this journal is the older one.
  const exchanged = site.open(key); await opens(exchanged); site.now += HOUR;
  writeManifest(exchanged, { set: '20260110T012000Z', copied: { [PACKED]: site.now, [JOURNAL]: start }, privateKey });
  checkSet(exchanged);
  assert.throws(() => read(exchanged), { code: 'journal_older_than_database' });
});

test('the check prints when each file was copied and unpacks the database', async t => {
  const site = host(t), check = fileURLToPath(new URL('./backup-set.mjs', import.meta.url));
  site.now = Date.now();
  await site.run();
  const directory = site.open(site.keys('sets')[0]), run = (...args) => spawnSync(process.execPath, [check, ...args], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(run(directory, HOST).stdout), { set: site.sets()[0], copiedAt: { [PACKED]: new Date(site.now).toISOString(), [JOURNAL]: new Date(site.now).toISOString() } });
  checkSet(directory);
  const refused = run(directory, hex(other.publicKey));
  assert.deepEqual([refused.status, refused.stderr.trimEnd().split('\n').at(-1)], [1, 'Refused: signature_invalid']);
  assert.equal(run(directory).status, 1);

  const db = new DatabaseSync(join(directory, DATABASE)); db.exec('PRAGMA user_version=1'); db.close();
  rmSync(join(directory, PACKED)); await packDatabase(directory);
  writeManifest(directory, { set: site.sets()[0], copied: { [PACKED]: site.now, [JOURNAL]: site.now }, privateKey });
  assert.match(run(directory, HOST).stderr, /Refused: database_other_release\n$/u, 'Not called damaged');
});

test('a journal sent before the database was copied is refused, and the one in the set repeats every deletion', async t => {
  const site = host(t), check = fileURLToPath(new URL('./backup-set.mjs', import.meta.url));
  site.now = Date.now() - HOUR;
  const { db } = site.store;
  db.exec("CREATE TABLE auth_accounts(id TEXT PRIMARY KEY); INSERT INTO auth_accounts VALUES('account-gone')");
  // The account is deleted once the database is copied, so neither the first journal nor the copy knows of it.
  site.onClock = () => {
    site.now += 1000;
    if (!site.sets().length) return;
    site.onClock = null;
    transaction(db, () => { site.journal.record('account', 'account-gone'); db.exec('DELETE FROM auth_accounts'); });
  };
  await site.run();
  const set = site.open(site.keys('sets')[0]), sent = site.open(site.keys('journals')[0]), run = journal => spawnSync(process.execPath, [check, set, HOST, journal], { encoding: 'utf8' });
  const repeated = journal => reading(join(set, DATABASE), db => deletionsToReplay({ db, path: join(journal, JOURNAL) }).deletions.map(({ id }) => id));
  const refused = run(sent);
  assert.deepEqual([refused.status, refused.stderr.trimEnd().split('\n').at(-1)], [1, 'Refused: journal_older_than_database']);
  assert.deepEqual([repeated(sent), repeated(set)], [[], ['account-gone']], 'The database accepts both');
  const accepted = run(set);
  assert.equal(accepted.status, 0, accepted.stderr);
  // The journal of the next hour reaches past the database.
  site.now += HOUR; await site.run();
  assert.equal(run(site.open(site.keys('journals')[1])).status, 0);
});

test('a database copy is kept and sent when the journal is lost, and gets the journal once it is back', async t => {
  const site = host(t), aside = join(site.volume, 'aside');
  renameSync(site.journalPath, aside);
  await assert.rejects(site.run(), { code: 'journal_copy_failed' });
  const [name] = site.sets(), set = join(site.backups, name);
  assert.deepEqual(site.bucket.size, 1);
  assert.deepEqual(readManifest(site.open(site.keys('sets')[0]), { publicKey: HOST, now: site.now }).copied, { [PACKED]: start });
  site.now += HOUR;
  await assert.rejects(site.run(), { code: 'journal_copy_failed' });
  assert.deepEqual(site.sets(), [name]);
  assert.equal(site.bucket.size, 1);
  renameSync(aside, site.journalPath);
  site.now += HOUR; await site.run();
  await opens(set);
  assert.deepEqual(readManifest(site.open(site.keys('sets')[1]), { publicKey: HOST, now: site.now }).copied, { [PACKED]: start, [JOURNAL]: site.now });
});

test('a damaged journal is not copied over the last good one', async t => {
  const site = host(t);
  await site.run();
  const kept = join(site.backups, 'journal', JOURNAL), good = readFileSync(kept, 'utf8');
  writeFileSync(site.journalPath, 'damaged\n');
  await assert.rejects(site.run(), { code: 'journal_copy_failed' });
  assert.equal(readFileSync(kept, 'utf8'), good);
});

test('the journal is still copied when the database cannot be', async t => {
  const site = host(t);
  site.free = 0;
  await assert.rejects(site.run(), { code: 'backup_no_room' });
  assert.deepEqual([site.sets(), site.keys('sets').length, site.keys('journals').length], [[], 0, 1]);
});

test('a copy is never live, and only the live database is copied', async t => {
  const site = host(t), database = join(site.state, DATABASE), copy = join(site.volume, 'copy');
  const { set } = await site.run(), taken = join(site.backups, set);
  assert.deepEqual(readdirSync(taken).sort(), [JOURNAL, 'checked', 'manifest.json', 'manifest.sig', PACKED, 'sent'].sort());
  await opens(taken);
  assert.throws(() => checkDatabase(join(taken, DATABASE)), { code: 'database_not_live' });
  checkDatabase(database);
  renameSync(join(taken, DATABASE), copy);
  const states = { database_missing: () => rmSync(database), database_empty: () => writeFileSync(database, ''), database_unreadable: () => writeFileSync(database, 'x'.repeat(200)), database_not_live: () => copyFileSync(copy, database) };
  for (const [code, make] of Object.entries(states)) {
    make(); site.now += DAY;
    const sent = site.bucket.size;
    await assert.rejects(site.run(), error => { assert.deepEqual([error.codes, error.left.sets, error.left.newestSetAt, error.left.lastSetExpiresAt], [[code], 1, '2026-01-10T00:20:00.000Z', '2026-01-16T21:20:00.000Z']); return error.code === code; });
    assert.deepEqual([site.sets(), site.bucket.size], [[set], sent]);
  }
  // Seven days are the longest, whatever else is wrong.
  site.now = start + 7 * DAY - 3 * HOUR;
  await assert.rejects(site.run(), error => error.code === 'database_not_live' && error.left.sets === 0 && error.left.newestSetAt === null);
});

test('a set of less than half the size is made, and the operator hears of it', async t => {
  const site = host(t);
  site.store.db.exec('CREATE TABLE filler(value BLOB); INSERT INTO filler VALUES(randomblob(1000000))');
  await site.run();
  site.store.db.exec('DELETE FROM filler'); site.now += DAY;
  await assert.rejects(site.run(), { codes: ['set_much_smaller'] });
  assert.equal(site.sets().length, 2);
  site.now += HOUR; await site.run();
  site.now += DAY; await site.run();
});

test('seven sets stay, and none as long as seven days', async t => {
  const site = host(t);
  for (let index = 0; index < 9; index++, site.now += DAY) await site.run();
  assert.equal(site.sets().length, KEPT_SETS);
  assert.equal(site.sets()[0], setName(start + 2 * DAY));
});

test('expired sets and leftovers of a killed run go before settings are read or room is needed', async t => {
  const site = host(t);
  await site.run();
  for (const name of ['.incoming', '.sealed.d']) { mkdirSync(join(site.backups, name)); writeFileSync(join(site.backups, name, DATABASE), 'left behind'); }
  writeFileSync(join(site.backups, '.sealed'), 'left behind');
  site.settings = false; site.free = 0; site.now += 7 * DAY - 3 * HOUR;
  await assert.rejects(site.run(), { codes: ['invalid_settings', 'backup_no_room'], left: { sets: 0, roomBeside: 0, newestSetAt: null, lastSetExpiresAt: null } });
  assert.deepEqual(readdirSync(site.backups), ['journal']);
});

test('wrong settings or a wrong key stop neither the copies on the host nor what the operator is told', async t => {
  const site = host(t), copied = directory => readFileSync(join(site.backups, directory, JOURNAL), 'utf8');
  await site.run();
  const left = { sets: 1, roomBeside: 6, newestSetAt: '2026-01-10T00:20:00.000Z', lastSetExpiresAt: '2026-01-16T21:20:00.000Z' };
  site.settings = false; site.now += HOUR; site.remove('account-gone');
  await assert.rejects(site.run(), { codes: ['invalid_settings'], left });
  assert.match(copied('journal'), /account-gone/u);
  site.settings = true; site.key = null; site.now += DAY; site.remove('account-later');
  await assert.rejects(site.run(), { codes: ['invalid_signing_key'], left });
  assert.match(copied('journal-unsigned'), /account-later/u);
  readManifest(join(site.backups, 'journal'), { publicKey: HOST, now: site.now });
  assert.equal(site.bucket.size, 2, 'Nothing unsigned leaves the host');
  site.key = privateKey; site.now += HOUR; await site.run();
  assert.deepEqual(readdirSync(site.backups).filter(name => name.startsWith('journal')), ['journal']);
});

test('the copies of a new, empty database stand beside those of the lost one', async t => {
  const lost = host(t), fresh = host(t);
  await lost.run();
  const before = new Map(lost.bucket);
  fresh.bucket = lost.bucket;
  // The same second and the same bucket: the fake refuses to overwrite.
  await fresh.run();
  assert.equal(fresh.bucket.size, 4);
  for (const [key, object] of before) assert.deepEqual(fresh.bucket.get(key), object);
  assert.notEqual(lost.identity(), fresh.identity());
});

test('the journal is sent whatever else fails, and the run reports every failure with what is left', async t => {
  const site = host(t);
  await site.run();
  site.now += DAY; site.free = 0;
  await assert.rejects(site.run(), { code: 'backup_no_room', codes: ['backup_no_room'], left: { sets: 1, roomBeside: 0, newestSetAt: '2026-01-10T00:20:00.000Z', lastSetExpiresAt: '2026-01-16T21:20:00.000Z' } });
  assert.equal(site.keys('journals').length, 2);

  // A new journal starts while a set without any is left: that set can never be completed.
  site.free = 2 ** 40; rmSync(site.journalPath);
  await assert.rejects(site.run(), { code: 'journal_copy_failed' });
  startNewDeletionJournal({ db: site.store.db, path: site.journalPath, now: () => site.now });
  site.now += HOUR;
  await assert.rejects(site.run(), { codes: ['journal_copy_failed'] });
  assert.equal(site.keys('journals').length, 3);
  assert.equal(site.keys('journals').at(-1).split('/')[0], site.identity());

  site.now += DAY; site.offline = true;
  await assert.rejects(site.run(), { codes: ['journal_upload_failed', 'backup_upload_failed'] });
});

test('old sets make room for a new one, but the newest that can be restored stays', async t => {
  const site = host(t), aside = join(site.volume, 'aside'), database = join(site.state, DATABASE);
  const size = path => statSync(path, { throwIfNoEntry: false })?.size ?? 0, stored = name => size(join(site.backups, name, PACKED)) + size(join(site.backups, name, JOURNAL));
  const needed = () => bytesForNewSet(size(database) + size(`${database}-wal`));
  for (let day = 0; day < 4; day++, site.now += DAY) await site.run();
  const [first, , third, fourth] = site.sets();
  // One byte more than the oldest set gives: the two oldest go.
  site.free = needed() - stored(first) - 1;
  const { sets, roomBeside } = await site.run();
  assert.deepEqual(site.sets(), [third, fourth, setName(site.now)]);
  assert.equal(sets, 3); assert.ok(roomBeside < 3);

  // The fifth set gets no journal, so the fourth is the newest that can be restored.
  site.now += DAY; site.free = 2 ** 40; renameSync(site.journalPath, aside);
  await assert.rejects(site.run(), { codes: ['journal_copy_failed'] });
  const [oldest, , good, bare] = site.sets();
  site.now += DAY; site.free = needed() - [oldest, fourth, bare].reduce((sum, name) => sum + stored(name), 0);
  await assert.rejects(site.run(), { codes: ['journal_copy_failed'] });
  assert.deepEqual(site.sets(), [good, setName(site.now)]);
  renameSync(aside, site.journalPath);

  // A set that was never sent goes last, although it is the older one, and then the operator hears of it.
  site.now += DAY; site.free = 2 ** 40; site.offline = true;
  await assert.rejects(site.run(), { codes: ['journal_upload_failed', 'backup_upload_failed'] });
  const unsent = setName(site.now);
  site.offline = false; site.now += DAY; await site.run();
  const sent = setName(site.now);
  site.now += DAY; await site.run();
  for (const set of site.sets()) if (set < unsent) rmSync(join(site.backups, set), { recursive: true });
  site.now += DAY; site.free = needed() - stored(sent); await site.run();
  assert.deepEqual([site.sets().includes(unsent), site.sets().includes(sent)], [true, false]);
  site.now += DAY; site.free = needed() - site.sets().slice(0, 2).reduce((sum, name) => sum + stored(name), 0);
  await assert.rejects(site.run(), { codes: ['unsent_set_deleted'] });
  assert.deepEqual([site.sets().includes(unsent), site.sets().at(-1)], [false, setName(site.now)]);

  site.now += DAY; site.free = 0;
  const before = site.sets(), live = readFileSync(database);
  await assert.rejects(site.run(), { code: 'backup_no_room' });
  assert.deepEqual([site.sets(), readFileSync(database)], [before, live], 'Nothing is given up when that would not be enough');
});

test('a database of 2 GiB fits beside its newest set on the volume', () => {
  const MIB = 1024 ** 2;
  // What is free of the 8 GiB beside the releases, the database and one set.
  assert.ok(bytesForNewSet(2048 * MIB) <= 4130 * MIB);
  // A small database still leaves room for the next sweep.
  assert.ok(bytesForNewSet(100 * MIB) >= 1024 * MIB);
});

test('a set from the future counts as expired, and the set just taken is the one that is sent', async t => {
  const site = host(t);
  site.now = start + 3 * DAY; await site.run();
  site.now = start; await site.run();
  assert.deepEqual(site.sets(), [setName(start)]);
  assert.equal(readManifest(site.open(site.keys('sets').at(-1)), { publicKey: HOST, now: site.now }).set, setName(start));
});

test('the drill of the guide starts the API on an opened backup that knows a buyer, and never on an unprepared copy', async t => {
  const site = host(t), { block } = guide(site), port = 20_000 + process.pid % 20_000, opened = join(site.volume, 'opened'), drill = join(opened, 'drill');
  site.store.db.exec("CREATE TABLE auth_accounts(id TEXT PRIMARY KEY,email TEXT NOT NULL UNIQUE,created_at INTEGER NOT NULL,browser_secret BLOB NOT NULL DEFAULT (randomblob(16)),browsers_known_from INTEGER NOT NULL DEFAULT 0) STRICT; INSERT INTO auth_accounts(id,email,created_at) VALUES('buyer','buyer@example.test',1)");
  createStripeBillingApi({ db: site.store.db });
  site.store.db.exec("INSERT INTO justup_billing_accounts(account_id,billing_reference,locale,policy_key) VALUES('buyer','reference','en','policy')");
  site.now = Date.now(); await site.run();
  const checkout = fileURLToPath(new URL('../../', import.meta.url));
  mkdirSync(opened, { mode: 0o700 });
  renameSync(site.open(site.keys('sets').at(-1)), join(opened, 'set')); renameSync(site.open(site.keys('journals').at(-1)), join(opened, 'journal'));
  const run = date => {
    const script = block('Drill', '--prepare-restored-db').replace('<backupPublicKey>', HOST).replace('<plusOpenedAt>', date).replace('127.0.0.1:8787', `127.0.0.1:${port}`)
      .replace(/^( *)node (\S+)/gmu, `$1'${process.execPath}' '${checkout}$2'`);
    return spawnSync('bash', ['-c', `umask 077\n${script}`], { cwd: site.volume, env: { PATH: process.env.PATH, NODE_NO_WARNINGS: '1', JUSTUP_PORT: String(port) }, encoding: 'utf8', timeout: 60_000 });
  };
  const refused = run('never'); assert.notEqual(refused.status, 0); assert.match(refused.stderr, /holds billing accounts/u);
  assert.doesNotMatch(refused.stdout, /deletionJournal/u); assert.ok(!existsSync(join(drill, DATABASE)));
  const answered = run('2026-01-02T08:00:00Z'); assert.match(answered.stdout, /"deletionJournal":\{"ok":true\}/u, answered.stderr);
  await assert.rejects(fetch(`http://127.0.0.1:${port}/api/v1/health`), 'the drill leaves no API running');
});

test('a failed upload fails the run, and the next one sends the same set', async t => {
  const site = host(t);
  site.offline = true;
  await assert.rejects(site.run(), { codes: ['journal_upload_failed', 'backup_upload_failed'] });
  const sets = site.sets();
  site.offline = false; site.now += HOUR;
  assert.equal((await site.run()).taken, false);
  assert.deepEqual(site.sets(), sets);
  assert.equal(site.bucket.size, 2);
});

test('once a day the bucket has to hold the set, whole, and nothing older than seven days', async t => {
  const site = host(t);
  await site.run();
  // The set of this day was found, so nothing is asked again before the next one.
  site.leftover = [{ key: 'throwaway/old', bytes: 1, at: site.now - 8 * DAY }]; site.unlisted = true;
  site.now += HOUR; await site.run();
  site.now += DAY;
  await assert.rejects(site.run(), { codes: ['bucket_not_listed'] });
  site.unlisted = false; site.now += HOUR;
  await assert.rejects(site.run(), { codes: ['bucket_keeps_too_long'] });
  const object = site.stored.get(site.keys('sets')[1]);
  object.bytes--; site.now += HOUR;
  await assert.rejects(site.run(), { codes: ['bucket_set_missing', 'bucket_keeps_too_long'] });
  object.bytes++; site.leftover = []; site.now += HOUR; await site.run();
});

test('a journal is added only when there is room to check the set', async t => {
  const site = host(t), aside = join(site.volume, 'aside');
  renameSync(site.journalPath, aside);
  await assert.rejects(site.run(), { code: 'journal_copy_failed' });
  renameSync(aside, site.journalPath);
  site.free = 256 * 1024 ** 2; site.now += HOUR;
  await assert.rejects(site.run(), { codes: ['backup_no_room'] });
  assert.equal(existsSync(join(site.backups, site.sets()[0], JOURNAL)), false);
  site.free = 2 ** 40; site.now += HOUR; await site.run();
  assert.ok(existsSync(join(site.backups, site.sets()[0], JOURNAL)));
});

test('a database that cannot be opened is not kept as a set', async t => {
  const site = host(t);
  rmSync(join(site.state, DATABASE)); writeFileSync(join(site.state, DATABASE), 'not a database');
  for (const suffix of ['-wal', '-shm']) rmSync(join(site.state, DATABASE + suffix), { force: true });
  await assert.rejects(site.run(), { codes: ['database_unreadable'] });
  assert.deepEqual(readdirSync(site.backups), []);
});

test('a backup and a proven deletion work with the live database while its log holds the newest rows', async t => {
  const site = host(t), dbPath = join(site.state, DATABASE), id = randomUUID();
  site.store.db.exec('CREATE TABLE auth_accounts(id TEXT PRIMARY KEY) STRICT');
  site.store.db.prepare('INSERT INTO auth_accounts VALUES(?)').run(id);
  assert.ok(statSync(`${dbPath}-wal`).size > 0);
  const { set } = await site.run(), directory = join(site.backups, set);
  await opens(directory);
  assert.equal(reading(join(directory, DATABASE), db => db.prepare('SELECT id FROM auth_accounts').get().id), id);
  assert.deepEqual(recordDeletion({ dbPath, journalPath: site.journalPath, id }), { event: 'record_deletion', deletionsToRepeat: 1 });
  assert.ok(statSync(`${dbPath}-wal`).size > 0, 'Neither writes the log into the database');
});

test('a restored database of shared storage stays open to its group', async t => {
  const site = host(t), shared = join(site.volume, 'shared'), restored = join(shared, 'restored.sqlite');
  mkdirSync(shared); chmodSync(shared, 0o2770);
  const { set } = await site.run(); await unpackDatabase(join(site.backups, set));
  for (const [sharedState, mode] of [['true', 0o660], ['false', 0o600]]) {
    copyFileSync(join(site.backups, set, DATABASE), restored); chmodSync(restored, 0o660);
    const env = { PATH: process.env.PATH, NODE_NO_WARNINGS: '1', JUSTUP_DB_PATH: join(site.state, DATABASE), JUSTUP_DELETION_JOURNAL_PATH: site.journalPath, JUSTUP_SHARED_STATE: sharedState };
    const done = spawnSync(process.execPath, [fileURLToPath(new URL('../../server/main.mjs', import.meta.url)), '--prepare-restored-db', restored, '--plus-opened-at', 'never'], { env, encoding: 'utf8' });
    assert.equal(done.status, 0, done.stderr);
    assert.equal(statSync(restored).mode & 0o777, mode);
    rmSync(restored);
  }
});

test('the backup user can read the journal of shared storage through its group', t => {
  const site = host(t), shared = join(site.volume, 'shared'), journal = join(shared, 'journal', JOURNAL);
  for (const directory of [shared, join(shared, 'journal')]) { mkdirSync(directory); chmodSync(directory, 0o2770); }
  const mask = process.umask(0o007);
  try { createDatabase(join(shared, DATABASE), { sharedState: true, deletionJournalPath: journal }); } finally { process.umask(mask); }
  assert.equal(statSync(journal).mode & 0o777, 0o640);
  assert.equal(statSync(site.journalPath).mode & 0o777, 0o600);
});

test('the bucket keeps every object for some days and deletes it early enough', async () => {
  const rules = name => JSON.parse(readFileSync(new URL(`./bucket/${name}.json`, import.meta.url), 'utf8')).rules;
  const [lock, ...locks] = rules('lock'), [lifecycle, ...lifecycles] = rules('lifecycle');
  assert.deepEqual([locks, lifecycles, lock.enabled, lifecycle.enabled, lock.prefix, lifecycle.conditions.prefix], [[], [], true, true, '', '']);
  const kept = lock.condition.maxAgeSeconds, deleted = lifecycle.deleteObjectsTransition.condition.maxAge;
  assert.ok(kept < deleted);
  // A set is sent on the day it is taken, and R2 may need another day after the rule applies.
  assert.ok(deleted * 1000 + 2 * DAY <= 7 * DAY);
});

test('files are packed and handed to age with the public key only', async t => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'justup-seal-test-'))); t.after(() => rmSync(directory, { recursive: true, force: true }));
  const age = join(directory, 'age'), output = join(directory, 'out'), seal = createSeal({ recipient: RECIPIENT, age });
  writeFileSync(join(directory, 'one'), 'first'); writeFileSync(join(directory, 'two'), 'second');
  writeFileSync(age, '#!/bin/sh\nprintf "%s\\n" "$*" > "$5.arguments"\nprintf "%s" "$JUSTUP_SECRET" > "$5.secret"\nexec cat > "$5"\n'); chmodSync(age, 0o755);
  process.env.JUSTUP_SECRET = 'synthetic'; t.after(() => { delete process.env.JUSTUP_SECRET; });
  await seal(directory, ['one', 'two'], output);
  assert.equal(readFileSync(`${output}.secret`, 'utf8'), '', 'age gets no environment');
  assert.equal(readFileSync(`${output}.arguments`, 'utf8'), `--encrypt --recipient ${RECIPIENT} --output ${output}\n`);
  assert.equal(execFileSync('tar', ['-xOf', output, 'two'], { encoding: 'utf8' }), 'second');
  await assert.rejects(seal(directory, ['missing'], output));
  writeFileSync(age, '#!/bin/sh\nexit 1\n');
  await assert.rejects(seal(directory, ['one'], output));
});

test('requests carry the signature that AWS documents for its example', () => {
  const headers = signRequest({ method: 'GET', url: 'https://examplebucket.s3.amazonaws.com/test.txt', headers: { range: 'bytes=0-9' }, payloadSha256: createHash('sha256').digest('hex'),
    accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', region: 'us-east-1', now: Date.parse('2013-05-24T00:00:00Z') });
  assert.equal(headers.authorization, 'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request,SignedHeaders=host;range;x-amz-content-sha256;x-amz-date,Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41');
});

test('the signature covers the query, as in the second example of AWS, and the list is read to its end', async () => {
  const example = { method: 'GET', payloadSha256: createHash('sha256').digest('hex'), accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', region: 'us-east-1', now: Date.parse('2013-05-24T00:00:00Z') };
  assert.match(signRequest({ ...example, url: 'https://examplebucket.s3.amazonaws.com/?prefix=J&max-keys=2' }).authorization, /Signature=34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7$/u);
  const asked = [], page = (name, more) => `<?xml version="1.0"?><ListBucketResult><Name>justup-backups</Name>${more}<Contents><Key>${name}</Key><LastModified>2026-01-10T00:00:00.000Z</LastModified><Size>5</Size></Contents></ListBucketResult>`;
  const answers = [page('one', '<IsTruncated>true</IsTruncated><NextContinuationToken>a/b+c=</NextContinuationToken>'), page('two', '<IsTruncated>false</IsTruncated>')];
  const list = createList({ endpoint: ENDPOINT, accessKeyId: 'synthetic', secretAccessKey: 'synthetic', request: async url => {
    const answer = answers.shift(); asked.push(url.href); return new Response(answer ?? 'no', { status: answer ? 200 : 403 }); } });
  assert.deepEqual(await list(), ['one', 'two'].map(key => ({ key, bytes: 5, at: Date.parse('2026-01-10T00:00:00Z') })));
  assert.deepEqual(asked, [`${ENDPOINT}/justup-backups?list-type=2`, `${ENDPOINT}/justup-backups?list-type=2&continuation-token=a%2Fb%2Bc%3D`]);
  await assert.rejects(list(), /403/u);
});

test('an object is stored under its key, and a refusal is an error', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'justup-put-test-')), file = join(directory, 'object'); t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(file, 'sealed');
  let sent, status = 200;
  const put = createPut({ endpoint: ENDPOINT, accessKeyId: 'synthetic', secretAccessKey: 'synthetic', request: async (url, options) => { sent = { url, ...options }; return new Response(null, { status }); } });
  await put('object.tar.age', file);
  assert.equal(sent.url, `${ENDPOINT}/justup-backups/object.tar.age`);
  assert.equal(sent.headers['x-amz-content-sha256'], createHash('sha256').update('sealed').digest('hex'));
  assert.equal(await sent.body.text(), 'sealed');
  status = 403;
  await assert.rejects(put('object.tar.age', file), /403/u);
  assert.ok(existsSync(file));
});

test('settings are complete, name R2 and never hold a private key', () => {
  const env = { JUSTUP_BACKUP_RECIPIENT: RECIPIENT, JUSTUP_BACKUP_ENDPOINT: ENDPOINT, JUSTUP_BACKUP_ACCESS_KEY_ID: 'synthetic', JUSTUP_BACKUP_SECRET_ACCESS_KEY: 'synthetic' };
  const pem = privateKey.export({ format: 'pem', type: 'pkcs8' });
  assert.equal(backupSettings(env).storage.endpoint, ENDPOINT);
  assert.equal(hex(createPublicKey(readSigningKey(pem))), HOST);
  assert.throws(() => readSigningKey('not a key'));
  assert.throws(() => readSigningKey(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'pem', type: 'pkcs8' })), /another kind/u);
  for (const wrong of [{ JUSTUP_BACKUP_RECIPIENT: 'AGE-SECRET-KEY-1SYNTHETIC' }, { JUSTUP_BACKUP_ENDPOINT: 'https://example.org' }, { JUSTUP_BACKUP_SECRET_ACCESS_KEY: '' }]) {
    assert.throws(() => backupSettings({ ...env, ...wrong }), /four JUSTUP_BACKUP settings/u);
  }
});

// The steps that the guide gives root, on a temporary volume. Only what needs root or systemd is replaced: a unit becomes a
// process of this user with the unit's environment, and /var/tmp becomes the directory that the unit would show there.
function guide(site) {
  const text = readFileSync(new URL('./README.md', import.meta.url), 'utf8'), checkout = fileURLToPath(new URL('../../', import.meta.url)), work = join(site.volume, 'restore/work');
  mkdirSync(join(site.volume, 'restore'), { mode: 0o700 });
  const block = (heading, mark) => {
    const from = text.search(new RegExp(`\n##+ ${heading}\n`, 'u')), end = `${text.slice(from + 4)}\n## `.search(/\n##+ /u);
    const found = [...text.slice(from, from + 4 + end).matchAll(/^ *```sh\n([^]*?)^ *```$/gmu)].map(([, script]) => script).filter(script => script.includes(mark));
    assert.equal(found.length, 1, `${heading}: ${mark}`);
    return found[0];
  };
  const here = script => [['/srv/justup_preview/current/app', checkout], ['/srv/justup_preview/current/runtime/bin/node', process.execPath], ['../runtime/bin/node', process.execPath],
    ['/srv/justup_preview', site.volume], ['/var/tmp', work], ['<backupPublicKey>', HOST], ['<plusOpenedAt>', 'never'], // Only GNU's mv has -T.
    ...process.platform === 'linux' ? [] : [['mv -T ', `${process.execPath} -e "fs.renameSync(...process.argv.slice(1))" `]]]
    .reduce((all, [from, to]) => all.replaceAll(from, to), script);
  const functions = block('Run a program of a release', 'run_as()'), stand = `
    umask 022
    chown() { :; }
    systemctl() {
      local name
      if [ "$1" = list-units ]; then
        ! grep -qx broken '${site.volume}/running' 2>/dev/null || return 1
        grep -E '^justup-ingest-accept-drop@.+[.]service$' '${site.volume}/running' 2>/dev/null || :; return
      fi
      for name in "$@"; do case "$name" in *.service) grep -qxF "$name" '${site.volume}/running' 2>/dev/null && echo active || echo inactive;; esac; done
    }
    install() {
      local kept=()
      while [ $# -gt 0 ]; do case "$1" in -o|-g) shift 2;; *) kept+=("$1"); shift;; esac; done
      command install "\${kept[@]}"
    }
    run_as() (
      set -o pipefail; [ "$1" = justup-preview-api ] || exit 9; shift
      # What only root may read.
      if [ -f '${site.volume}/root-only' ]; then chmod 0 '${site.volume}/root-only'; trap "chmod 600 '${site.volume}/root-only'" EXIT; fi
      environment=(); umask 007; cd '${checkout}'
      # Like systemd, which starts nothing when a directory of the unit is missing.
      while [ $# -gt 0 ]; do case "$1" in -p) case "$2" in
        BindPaths=*) directory="\${2#*=}"; [ -d "\${directory%%:*}" ] || { echo "no \$directory" >&2; exit 226; };;
        ReadWritePaths=*) for directory in \${2#*=}; do [ -d "\$directory" ] || { echo "no \$directory" >&2; exit 226; }; done;; esac; shift 2;; -E) environment+=("$2"); shift 2;; *) break;; esac; done
      env "\${environment[@]}" "$@" 2>&1 | cat -v
    )`;
  // `shell` is what the root shell knows: without the functions it is a new one.
  const run = (script, shell = functions) => spawnSync('bash', ['-c', `${here(shell)}\n${stand}\n${here(script)}`], { encoding: 'utf8', env: { PATH: process.env.PATH, NODE_NO_WARNINGS: '1' } });
  return { block, run, works: (script, shell) => { const done = run(script, shell); assert.equal(done.status, 0, done.stdout + done.stderr); return done.stdout; } };
}
test('the programs that the guide starts reach no more of the network than the units do', t => {
  const { works } = guide(host(t)), text = readFileSync(new URL('./README.md', import.meta.url), 'utf8'), unit = readFileSync(new URL('./justup-preview-runner.service', import.meta.url), 'utf8');
  // One option for each range: systemd-run reads no list that has a name in it. `hostname` stands for GNU's, which prints the host's own addresses.
  const options = works('hostname() { echo "203.0.113.7 2001:db8::7 "; }\n' + /^public=\([^]*?^done$/mu.exec(text)[0] + '\nprintf "%s\\n" "${public[@]}"').trim().split('\n').filter(line => line !== '-p');
  const of = name => options.filter(line => line.startsWith(`${name}=`)).map(line => line.slice(name.length + 1)), given = name => new RegExp(`^${name}=(.+)$`, 'mu').exec(unit)[1];
  for (const name of ['RestrictAddressFamilies', 'IPAddressAllow']) assert.deepEqual(of(name), [given(name)]);
  assert.deepEqual(of('IPAddressDeny'), [...given('IPAddressDeny').split(' '), '203.0.113.7', '2001:db8::7']);
  // `as_api` has no network at all.
  const calls = [...text.matchAll(/^.*\brun_as justup-(?:[^\n]*\\\n)*[^\n]*/gmu)].map(([call]) => call);
  assert.equal(calls.length, 2);
  for (const call of calls) assert.match(call, /-p PrivateNetwork=yes|"\$\{public\[@\]\}"/u);
});

test('the guide finds and removes a posting as the API\'s user, with what to find from a pipe', t => {
  const site = host(t), { block, works } = guide(site), commands = block('Removing a posting on request', 'removal()');
  const removal = commands.slice(0, commands.indexOf('cat |')), before = readFileSync(site.journalPath, 'utf8');
  initializeRequestedCompanies(site.store.db);
  // As on the host, where the API and the runner share the directory.
  chmodSync(site.state, 0o2770); for (const name of readdirSync(site.state)) chmodSync(join(site.state, name), 0o660);
  assert.match(commands, /^cat \| removal --find$/mu);
  assert.deepEqual(JSON.parse(works(`${removal}\necho nobody | cat | removal --find`)), { companiesFound: 0, companies: [], removed: [] });
  assert.equal(JSON.parse(works(`${removal}\nremoval --keep-out posting job-1 job-1`)).removal, 'done');
  assert.match(readFileSync(site.journalPath, 'utf8').slice(before.length), /^\{"at":\d+,"kind":"posting","id":"job-1"\}\n$/u);
  assert.deepEqual(JSON.parse(works(`${removal}\necho job-1 | cat | removal --find`)).removed, ['posting']);
});

// A host with a set of a database with these accounts, whose journal is lost everywhere.
async function restorable(t, ids) {
  const site = host(t), { block, run, works } = guide(site), heading = 'When the journal is lost everywhere';
  site.store.db.exec('CREATE TABLE auth_accounts(id TEXT PRIMARY KEY,email TEXT NOT NULL UNIQUE,created_at INTEGER NOT NULL,browser_secret BLOB NOT NULL DEFAULT (randomblob(16)),browsers_known_from INTEGER NOT NULL DEFAULT 0) STRICT');
  // The table of server/stripe-billing.mjs in which the guide looks a customer up.
  site.store.db.exec(`CREATE TABLE justup_billing_accounts(account_id TEXT PRIMARY KEY,billing_reference TEXT NOT NULL UNIQUE,customer_id TEXT UNIQUE,subscription_id TEXT UNIQUE,
    settled_invoice_id TEXT,locale TEXT NOT NULL,policy_key TEXT NOT NULL,closing_revision INTEGER NOT NULL DEFAULT 0,termination_revision INTEGER,termination_verified_at INTEGER,
    current_checkout_operation_id TEXT,next_check_at INTEGER,check_failures INTEGER NOT NULL DEFAULT 0) STRICT`);
  for (const id of ids) site.store.db.prepare('INSERT INTO auth_accounts(id,email,created_at) VALUES(?,?,1)').run(id, `${id}@example.test`);
  site.now = Date.now() - HOUR; await site.run();
  rmSync(site.journalPath);
  const [name] = site.sets();
  return { block: mark => block(heading, mark), undoing: mark => block('Undo an unfinished restore', mark), run, works, site, name,
    bring: block(heading, 'cp -RP /srv/justup_preview/backups/').replace('<UTC time>', name), check: block(heading, 'hand_over'), place: block(heading, 'mv -T $state'),
    start: block(heading, '--new-deletion-journal'), prepare: block(heading, '--prepare-restored-db'), finish: block(heading, 'rm -f preview.sqlite-wal'), undo: block('Undo an unfinished restore', '/refused-'),
    found: id => {
      assert.equal(block(heading, 'record-deletion').trim(), 'justup-deploy record-deletion <account-id>');
      return recordDeletion({ dbPath: join(site.state, DATABASE), journalPath: site.journalPath, id }).deletionsToRepeat;
    },
    withdrawn: id => {
      assert.equal(block(heading, 'withdraw-deletion').trim(), 'justup-deploy withdraw-deletion <account-id>');
      return withdrawDeletion({ dbPath: join(site.state, DATABASE), journalPath: site.journalPath, id }).deletionsToRepeat;
    },
    takenOver: () => {
      assert.equal(block('Undo an unfinished restore', 'take-over-deletions').trim(), 'justup-deploy take-over-deletions');
      return takeOver({ dbPath: join(site.state, DATABASE), journalPath: site.journalPath, directory: join(site.volume, 'restore') });
    },
    aside: prefix => readdirSync(join(site.volume, 'restore')).filter(name => name.startsWith(prefix)),
    accounts: () => reading(join(site.state, DATABASE), db => db.prepare('SELECT id FROM auth_accounts ORDER BY id').all().map(({ id }) => id)) };
}

test('the guide restores a set without any journal, keeps what only the log holds, and follows no link in the state directory', async t => {
  const { block, run, works, site, name, bring, check, place, start, prepare, finish, undo, found, aside, accounts } = await restorable(t, ['also', 'gone', 'stays']);
  const secret = join(site.volume, 'root-only');
  writeFileSync(secret, 'root');
  // What a service that was broken into can leave there.
  symlinkSync(secret, join(site.state, 'restored.sqlite'));
  writeFileSync(join(site.volume, 'restore/checked'), 'lost\n');
  works(bring); assert.ok(!existsSync(join(site.volume, 'restore/checked')), 'a check counts only for its own set');
  assert.ok(works(check).includes(`"set": "${name}"`));
  works(place);
  assert.equal(statSync(site.state).mode & 0o7777, 0o2770);
  // A second time it would replace the only copy of the database that was there before.
  assert.notEqual(run(place).status, 0);
  writeFileSync(join(site.state, `${DATABASE}-wal`), 'old');
  assert.match(run(start).stdout, /preview.sqlite-wal is there already/u);
  rmSync(join(site.state, `${DATABASE}-wal`));
  assert.match(works(start), /"deletionJournal":"new"/u);
  const lookUp = address => works(block('Address or number').replace(/read -rp '[^']*' known/u, `known='${address}'`));
  // Whoever opens the database last without writing leaves its log there, and the next command has to take it for what it is.
  for (const [index, id] of ['gone', 'also'].entries()) {
    assert.match(lookUp(`${id}@Example.test`), new RegExp(`id: '${id}'`, 'u'));
    assert.ok(existsSync(join(site.state, `${DATABASE}-wal`)));
    assert.equal(found(id), index + 1);
  }
  // A process that is killed leaves its last writes in the -wal alone.
  spawnSync(process.execPath, ['--no-warnings', '-e', `const db = new (require('node:sqlite').DatabaseSync)(${JSON.stringify(join(site.state, DATABASE))});
    db.exec("PRAGMA journal_mode=WAL; INSERT INTO auth_accounts(id,email,created_at) VALUES('late','late@example.test',1)"); process.kill(process.pid, 'SIGKILL');`]);
  symlinkSync(secret, join(site.state, 'restored.sqlite'));
  assert.match(works(prepare), /"deletionsRepeated":2/u);
  assert.deepEqual(aside('old'), ['old']);
  works(finish);
  assert.deepEqual([accounts(), readFileSync(secret, 'utf8'), aside('old'), aside('replaced-').length], [['late', 'stays'], 'root', [], 1]);
  // The comparison with Stripe and the services open it as other users of the group.
  assert.equal(statSync(join(site.state, DATABASE)).mode & 0o777, 0o660);
  // `restore-opened` deletes the directory that the unit shows as /var/tmp.
  rmSync(join(site.volume, 'restore/work'), { recursive: true });
  assert.match(lookUp('Stays@Example.test'), /id: 'stays'/u);
  assert.match(works(block('--skip')), /"restoredBilling": "skipped"/u);
  // Neither a repeated step nor an undo that comes too late touches the restored database.
  writeFileSync(join(site.state, `${DATABASE}-wal`), '');
  for (const step of [place, finish]) assert.notEqual(run(step).status, 0);
  assert.ok(existsSync(join(site.state, `${DATABASE}-wal`)));
  assert.match(works(undo), /Nothing to put back/u);
  assert.deepEqual(accounts(), ['late', 'stays']);
  // Another restore within the seven days, with the set of the first one still there.
  assert.notEqual(run(bring).status, 0); assert.ok(!existsSync(join(site.volume, 'restore/set', name)));
  rmSync(join(site.volume, 'restore/set'), { recursive: true });
  works(bring); works(check); works(place);
  assert.deepEqual([aside('old'), aside('replaced-').length], [['old'], 1]);
  rmSync(site.journalPath); works(start);
  assert.match(works(prepare.replace('<plusOpenedAt>', '2026-01-02T08:00:00Z')), /"plusOpening":\{"backup":null,"stated":"2026-01-02T08:00:00Z"\}/u);
  // The names of what goes aside have the second in them, and two restores in one second would collide.
  renameSync(join(site.volume, 'restore', aside('replaced-')[0]), join(site.volume, 'restore', 'replaced-earlier'));
  works(finish);
  assert.deepEqual([accounts(), aside('old'), aside('replaced-').length], [['also', 'gone', 'stays'], [], 2]);
});

test('in a new shell without the functions, no step of the restore without a journal changes anything', async t => {
  const { run, site, accounts } = await restorable(t, ['stays']), text = readFileSync(new URL('./README.md', import.meta.url), 'utf8');
  const part = text.slice(text.indexOf('\n### When the journal is lost everywhere\n'), text.indexOf('\n## justup-deploy\n'));
  const steps = [...part.matchAll(/^ *```sh\n([^]*?)^ *```$/gmu)].map(([, script]) => script).filter(script => /\$\{?(?:state|aside)\b/u.test(script));
  assert.equal(steps.length, 8);
  for (const step of steps) {
    assert.notEqual(run(step, '').status, 0, step);
    assert.deepEqual([accounts(), readdirSync(join(site.volume, 'restore')), readdirSync(join(site.volume, 'journal'))], [['stays'], [], []]);
  }
});

test('before the deletions are repeated, the guide shows each one with its account in the set', async t => {
  const { block, works, site, bring, check, place, start, prepare, found, withdrawn, accounts } = await restorable(t, ['again', 'gone', 'stays']);
  // What the guide reads is the set, not the database that was there.
  site.store.db.exec("UPDATE auth_accounts SET email=id||'@changed-since.test'");
  works(bring); works(check); works(place); works(start);
  const show = () => works(block('NOT IN THE SET')).trim().split('\n').map(line => line.replace(/^\S+Z /u, ''));
  assert.deepEqual(show(), ['In the set: 0']);
  for (const id of ['gone', 'stays', 'again']) found(id);
  writeFileSync(site.journalPath, '{"at":1,"kind":"account","id":"unknown"}\n{"at":2,"kind":"posting","id":"job-gone"}\n', { flag: 'a' });
  assert.deepEqual(show(), ['account gone operator gone@example.test', 'account stays operator stays@example.test', 'account again operator again@example.test', 'account unknown justup NOT IN THE SET', 'posting job-gone justup to repeat', 'In the set: 4']);
  assert.match(works(prepare), /"deletionsRepeated":4/u);
  // A Justup-recorded line cannot be withdrawn; operator lines can, and one can be recorded again.
  assert.throws(() => withdrawn('unknown'), { code: 'recorded_by_justup' });
  for (const id of ['stays', 'again']) withdrawn(id);
  found('again');
  assert.deepEqual(show(), ['account gone operator gone@example.test', 'account unknown justup NOT IN THE SET', 'posting job-gone justup to repeat', 'account again operator again@example.test', 'In the set: 3']);
  assert.match(works(prepare), /"deletionsRepeated":3/u);
  works(block('rm -f preview.sqlite-wal'));
  assert.deepEqual(accounts(), ['stays']);
});

test('an unfinished restore without any journal is undone without deleting a database, and the next attempt keeps the deletions that were found', async t => {
  const { block, undoing, run, works, site, bring, check, place, start, prepare, finish, undo, found, withdrawn, takenOver, aside, accounts } = await restorable(t, ['gone', 'stays']);
  works(bring); works(check); works(place);
  rmSync(join(site.volume, 'restore/work/set', DATABASE));
  assert.notEqual(run(start).status, 0);
  const skip = run(block('--skip')); assert.deepEqual([skip.status, skip.stdout], [1, ''], 'the comparison waits for the end of the restore');
  // Not under running services, and in a new shell without the functions.
  // `broken` stands for a service manager that does not answer.
  for (const service of ['justup-preview-api.service', 'justup-preview-runner.service', 'justup-ingest.service', 'justup-backup.service', 'justup-ingest-accept-drop@120.service', 'broken']) {
    writeFileSync(join(site.volume, 'running'), `${service}\n`);
    assert.match(run(undo, '').stderr, /Justup runs/u, service); assert.deepEqual(aside('old'), ['old']);
    assert.match(run('stopped').stderr, /Justup runs/u, service);
  }
  rmSync(join(site.volume, 'running'));
  works(undo, '');
  assert.deepEqual([accounts(), aside('old'), aside('refused-').length], [['gone', 'stays'], [], 1]);
  // Cut off between the two moves.
  renameSync(site.state, join(site.volume, 'restore/old'));
  works(undo);
  assert.deepEqual([accounts(), aside('old'), aside('refused-').length], [['gone', 'stays'], [], 1]);
  // Without a new check nothing moves.
  assert.notEqual(run(place).status, 0); assert.deepEqual(aside('old'), []);
  works(check); works(undo); assert.notEqual(run(place).status, 0, 'the undo took the copies');
  works(check);
  writeFileSync(join(site.volume, 'running'), 'justup-preview-api.service\n'); assert.notEqual(run(place).status, 0); rmSync(join(site.volume, 'running'));
  assert.deepEqual(aside('old'), []);
  // Attempt 1 adds a wrong line (`stays`) and withdraws it with the command; it must not come back in attempt 2.
  works(place); works(start); found('gone'); found('stays'); withdrawn('stays');
  // The names of what goes aside have the second in them.
  rmSync(join(site.volume, 'restore', aside('refused-')[0]), { recursive: true });
  works(undo); works(check); works(place);
  const refused = run(start);
  assert.notEqual(refused.status, 0); assert.match(refused.stdout, /does not fit this database is there and stays/u);
  works(undoing('mv -T /srv/justup_preview/journal/')); rmSync(join(site.state, DATABASE)); works(start);
  assert.deepEqual(takenOver(), { event: 'take_over_deletions', added: 1, deletionsToRepeat: 1, unreadableLines: {} });
  assert.deepEqual(takenOver(), { event: 'take_over_deletions', added: 0, deletionsToRepeat: 1, unreadableLines: {} });
  assert.match(works(prepare), /"deletionsRepeated":1/u);
  works(finish);
  assert.deepEqual([accounts(), aside('old'), aside('replaced-').length], [['stays'], [], 1]);
});
