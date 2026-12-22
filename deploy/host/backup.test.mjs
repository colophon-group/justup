// Backups of real SQLite files into a temporary volume, with a stand-in for age and an R2 that is a function.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { deletionJournalPath, openDeletionJournal, startNewDeletionJournal } from '../../server/deletion-journal.mjs';
import { prepareRestoredDatabase } from '../../server/main.mjs';
import { openStore, transaction } from '../../server/store.mjs';
import { KEPT_SETS, backUp, backupSettings, createPut, createSeal, setName, signRequest } from './backup.mjs';
import { DATABASE, JOURNAL, checkSet, readManifest, writeManifest } from './backup-set.mjs';

const HOUR = 3_600_000, DAY = 24 * HOUR, start = Date.parse('2026-01-10T00:20:00Z');
const RECIPIENT = `age1${'q'.repeat(58)}`, ENDPOINT = `https://${'a'.repeat(32)}.r2.cloudflarestorage.com`;
const hex = key => key.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
const { publicKey, privateKey } = generateKeyPairSync('ed25519'), other = generateKeyPairSync('ed25519');
const HOST = hex(publicKey);

// A running application's database and journal, a bucket that keeps a copy of each packed directory and refuses to
// overwrite one, and a clock.
function host(t) {
  const volume = realpathSync(mkdtempSync(join(tmpdir(), 'justup-backup-test-'))), state = join(volume, 'state'), backups = join(volume, 'backups');
  mkdirSync(state); mkdirSync(backups);
  const store = openStore(join(state, DATABASE)), journalPath = deletionJournalPath(join(state, DATABASE));
  const self = {
    store,
    volume, state, backups, journalPath, now: start, bucket: new Map(), offline: false, free: 2 ** 40, settings: true,
    remove: id => transaction(store.db, () => self.journal.record('account', id)),
    run: () => backUp({ volume, clock: () => self.now, free: () => self.free, connect: () => {
      if (!self.settings) backupSettings({}, () => '');
      return { privateKey, seal: async (directory, names, output) => writeFileSync(output, JSON.stringify(Object.fromEntries(names.map(name => [name, readFileSync(join(directory, name)).toString('base64')])))),
        put: async (key, file) => { if (self.offline) throw new Error('offline'); assert.ok(!self.bucket.has(key), key); self.bucket.set(key, JSON.parse(readFileSync(file, 'utf8'))); } };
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

test('the first run of a day takes a set and every run sends the journal, each under its own name', async t => {
  const site = host(t);
  assert.deepEqual(await site.run(), { event: 'backup', status: 'succeeded', set: '20260110T002000Z', taken: true, lastSetExpiresAt: '2026-01-16T22:20:00.000Z', roomLow: false });
  checkSet(join(site.backups, '20260110T002000Z'));
  assert.deepEqual([...site.bucket.keys()], ['sets', 'journals'].map(folder => `${site.identity()}/${folder}/20260110T002000Z.tar.gz.age`));
  assert.deepEqual(readManifest(site.open(site.keys('sets')[0]), { publicKey: HOST, now: site.now }), { set: '20260110T002000Z', copied: { [DATABASE]: start, [JOURNAL]: start } });
  site.now += HOUR; site.remove('account-gone');
  assert.equal((await site.run()).taken, false);
  assert.equal(site.bucket.size, 3);
  const latest = site.open(`${site.identity()}/journals/20260110T012000Z.tar.gz.age`);
  assert.deepEqual(readManifest(latest, { publicKey: HOST, now: site.now }), { set: null, copied: { [JOURNAL]: start + HOUR } });
  assert.match(readFileSync(join(latest, JOURNAL), 'utf8'), /account-gone/u);
  assert.deepEqual(readdirSync(site.backups).filter(name => name.startsWith('.')), []);
});

test('a set can be restored with a later journal, and is refused with one older than its database', async t => {
  const site = host(t), older = join(site.volume, 'older.jsonl');
  copyFileSync(site.journalPath, older);
  site.remove('account-gone');
  await site.run();
  const set = join(site.backups, site.sets()[0]), restored = join(site.volume, 'restored.sqlite');
  copyFileSync(join(set, DATABASE), restored);
  site.now += HOUR; site.remove('account-later');
  assert.equal((await prepareRestoredDatabase({ dbPath: restored, journalPath: site.journalPath, now: () => site.now })).journalLastEntryAt, new Date(site.now).toISOString());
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
  const exchanged = site.open(key); site.now += HOUR;
  writeManifest(exchanged, { set: '20260110T012000Z', copied: { [DATABASE]: site.now, [JOURNAL]: start }, privateKey });
  checkSet(exchanged);
  assert.throws(() => read(exchanged), { code: 'journal_older_than_database' });
});

test('the check prints when each file was copied', async t => {
  const site = host(t), check = fileURLToPath(new URL('./backup-set.mjs', import.meta.url));
  site.now = Date.now();
  await site.run();
  const directory = site.open(site.keys('sets')[0]), run = (...args) => spawnSync(process.execPath, [check, ...args], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(run(directory, HOST).stdout), { set: site.sets()[0], copiedAt: { [DATABASE]: new Date(site.now).toISOString(), [JOURNAL]: new Date(site.now).toISOString() } });
  const refused = run(directory, hex(other.publicKey));
  assert.deepEqual([refused.status, refused.stderr], [1, 'Refused: signature_invalid\n']);
  assert.equal(run(directory).status, 1);
});

test('a database copy is kept and sent when the journal is lost, and gets the journal once it is back', async t => {
  const site = host(t), aside = join(site.volume, 'aside');
  renameSync(site.journalPath, aside);
  await assert.rejects(site.run(), { code: 'journal_copy_failed' });
  const [name] = site.sets(), set = join(site.backups, name);
  assert.deepEqual(site.bucket.size, 1);
  assert.deepEqual(readManifest(site.open(site.keys('sets')[0]), { publicKey: HOST, now: site.now }).copied, { [DATABASE]: start });
  site.now += HOUR;
  await assert.rejects(site.run(), { code: 'journal_copy_failed' });
  assert.deepEqual(site.sets(), [name]);
  assert.equal(site.bucket.size, 1);
  renameSync(aside, site.journalPath);
  site.now += HOUR; await site.run();
  checkSet(set);
  assert.deepEqual(readManifest(site.open(site.keys('sets')[1]), { publicKey: HOST, now: site.now }).copied, { [DATABASE]: start, [JOURNAL]: site.now });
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
  site.settings = false; site.free = 0; site.now += 7 * DAY - 2 * HOUR;
  await assert.rejects(site.run(), { code: 'invalid_settings' });
  assert.deepEqual(readdirSync(site.backups), ['journal']);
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
  await assert.rejects(site.run(), { code: 'backup_no_room', codes: ['backup_no_room'], lastSetExpiresAt: '2026-01-16T22:20:00.000Z' });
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
  await assert.rejects(site.run(), { codes: ['backup_upload_failed', 'journal_upload_failed'] });
});

test('room that runs out is told while backups still fit, and a set that does not fit is never begun', async t => {
  const site = host(t), bytes = () => statSync(join(site.state, DATABASE)).size + (statSync(join(site.state, `${DATABASE}-wal`), { throwIfNoEntry: false })?.size ?? 0), reserve = 256 * 1024 ** 2;
  site.free = reserve + 5 * bytes();
  assert.equal((await site.run()).roomLow, true);
  site.now += DAY; site.free = reserve + 3 * bytes() - 1;
  const before = readFileSync(join(site.state, DATABASE)), sets = site.sets();
  await assert.rejects(site.run(), { code: 'backup_no_room', roomLow: true });
  assert.deepEqual([site.sets(), readFileSync(join(site.state, DATABASE))], [sets, before]);
  site.free = reserve + 100 * bytes();
  assert.equal((await site.run()).roomLow, false);
});

test('after the clock jumped, the set just taken is the one that is sent', async t => {
  const site = host(t);
  site.now = start + 3 * DAY; await site.run();
  site.now = start; await site.run();
  assert.deepEqual(site.sets(), [setName(start), setName(start + 3 * DAY)]);
  assert.equal(readManifest(site.open(site.keys('sets').at(-1)), { publicKey: HOST, now: site.now }).set, setName(start));
});

test('the drill of the guide starts the API on an opened backup', async t => {
  const site = host(t), drill = join(site.volume, 'drill'), port = 20_000 + process.pid % 20_000;
  site.now = Date.now(); await site.run();
  const set = site.open(site.keys('sets')[0]), journal = site.open(site.keys('journals')[0]);
  mkdirSync(drill, { mode: 0o700 });
  const env = { PATH: process.env.PATH, JUSTUP_DB_PATH: join(drill, DATABASE), JUSTUP_ORIGIN: `http://127.0.0.1:${port}`, JUSTUP_ALLOW_LOCAL_HTTP: 'true',
    JUSTUP_PORT: String(port), JUSTUP_TRUSTED_INGRESS_SECRET: 'A'.repeat(43) }, main = fileURLToPath(new URL('../../server/main.mjs', import.meta.url));
  copyFileSync(join(journal, JOURNAL), join(drill, JOURNAL)); chmodSync(join(drill, JOURNAL), 0o600);
  copyFileSync(join(set, DATABASE), join(drill, 'restored.sqlite'));
  const prepared = spawnSync(process.execPath, [main, '--prepare-restored-db', join(drill, 'restored.sqlite')], { env, encoding: 'utf8' });
  assert.equal(prepared.status, 0, prepared.stderr);
  renameSync(join(drill, 'restored.sqlite'), join(drill, DATABASE));
  const api = spawn(process.execPath, [main], { env, stdio: 'ignore' }), ended = once(api, 'exit');
  t.after(async () => { api.kill('SIGTERM'); await ended; });
  let health;
  for (let attempt = 0; !health && attempt < 100; attempt++) {
    try { health = await (await fetch(`http://127.0.0.1:${port}/api/v1/health`, { headers: { 'X-Justup-Ingress': 'A'.repeat(43), 'X-Justup-Client-IP': '127.0.0.1' } })).json(); }
    catch { await sleep(100); }
  }
  assert.deepEqual(health?.deletionJournal, { ok: true });
});

test('a failed upload fails the run, and the next one sends the same set', async t => {
  const site = host(t);
  site.offline = true;
  await assert.rejects(site.run(), { code: 'backup_upload_failed' });
  const sets = site.sets();
  site.offline = false; site.now += HOUR;
  assert.equal((await site.run()).taken, false);
  assert.deepEqual(site.sets(), sets);
  assert.equal(site.bucket.size, 2);
});

test('a database that cannot be opened is not kept as a set', async t => {
  const site = host(t);
  rmSync(join(site.state, DATABASE)); writeFileSync(join(site.state, DATABASE), 'not a database');
  for (const suffix of ['-wal', '-shm']) rmSync(join(site.state, DATABASE + suffix), { force: true });
  await assert.rejects(site.run(), { code: 'backup_copy_failed' });
  assert.deepEqual(readdirSync(site.backups), []);
});

test('the backup user can read the journal of shared storage through its group', t => {
  const site = host(t), shared = join(site.volume, 'shared');
  mkdirSync(shared); chmodSync(shared, 0o2770);
  const mask = process.umask(0o007);
  try {
    const store = openStore(join(shared, DATABASE), { sharedState: true });
    openDeletionJournal({ db: store.db, path: join(shared, JOURNAL) }); store.close();
  } finally { process.umask(mask); }
  assert.equal(statSync(join(shared, JOURNAL)).mode & 0o777, 0o640);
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
  assert.equal(execFileSync('tar', ['-xzOf', output, 'two'], { encoding: 'utf8' }), 'second');
  await assert.rejects(seal(directory, ['missing'], output));
  writeFileSync(age, '#!/bin/sh\nexit 1\n');
  await assert.rejects(seal(directory, ['one'], output));
});

test('requests carry the signature that AWS documents for its example', () => {
  const headers = signRequest({ method: 'GET', url: 'https://examplebucket.s3.amazonaws.com/test.txt', headers: { range: 'bytes=0-9' }, payloadSha256: createHash('sha256').digest('hex'),
    accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', region: 'us-east-1', now: Date.parse('2013-05-24T00:00:00Z') });
  assert.equal(headers.authorization, 'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request,SignedHeaders=host;range;x-amz-content-sha256;x-amz-date,Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41');
});

test('an object is stored under its key, and a refusal is an error', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'justup-put-test-')), file = join(directory, 'object'); t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(file, 'sealed');
  let sent, status = 200;
  const put = createPut({ endpoint: ENDPOINT, accessKeyId: 'synthetic', secretAccessKey: 'synthetic', request: async (url, options) => { sent = { url, ...options }; return new Response(null, { status }); } });
  await put('set-odd.tar.gz.age', file);
  assert.equal(sent.url, `${ENDPOINT}/justup-backups/set-odd.tar.gz.age`);
  assert.equal(sent.headers['x-amz-content-sha256'], createHash('sha256').update('sealed').digest('hex'));
  assert.equal(await sent.body.text(), 'sealed');
  status = 403;
  await assert.rejects(put('set-odd.tar.gz.age', file), /403/u);
  assert.ok(existsSync(file));
});

test('settings are complete, name R2 and never hold a private key', () => {
  const env = { JUSTUP_BACKUP_RECIPIENT: RECIPIENT, JUSTUP_BACKUP_ENDPOINT: ENDPOINT, JUSTUP_BACKUP_ACCESS_KEY_ID: 'synthetic', JUSTUP_BACKUP_SECRET_ACCESS_KEY: 'synthetic' };
  const pem = privateKey.export({ format: 'pem', type: 'pkcs8' });
  assert.equal(backupSettings(env, () => pem).storage.endpoint, ENDPOINT);
  assert.throws(() => backupSettings(env, () => 'not a key'), { code: 'invalid_settings' });
  assert.throws(() => backupSettings(env, () => { throw new Error('missing'); }), { code: 'invalid_settings' });
  for (const wrong of [{ JUSTUP_BACKUP_RECIPIENT: 'AGE-SECRET-KEY-1SYNTHETIC' }, { JUSTUP_BACKUP_ENDPOINT: 'https://example.org' }, { JUSTUP_BACKUP_SECRET_ACCESS_KEY: '' }]) {
    assert.throws(() => backupSettings({ ...env, ...wrong }, () => pem), { code: 'invalid_settings' });
  }
});
