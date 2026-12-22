// Backups of real SQLite files into a temporary volume, with a stand-in for age and an R2 that is a function.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deletionJournalPath, openDeletionJournal } from '../../server/deletion-journal.mjs';
import { prepareRestoredDatabase } from '../../server/main.mjs';
import { openStore, transaction } from '../../server/store.mjs';
import { DATABASE, JOURNAL, KEPT_SETS, backUp, backupSettings, checkSet, createPut, createSeal, setName, signRequest } from './backup.mjs';

const HOUR = 3_600_000, DAY = 24 * HOUR, start = Date.parse('2026-01-10T00:20:00Z');
const RECIPIENT = `age1${'q'.repeat(58)}`, ENDPOINT = `https://${'a'.repeat(32)}.r2.cloudflarestorage.com`;

// A running application's database and journal, a bucket that keeps what was put, and a clock.
function host(t) {
  const volume = realpathSync(mkdtempSync(join(tmpdir(), 'justup-backup-test-'))), state = join(volume, 'state'), backups = join(volume, 'backups');
  mkdirSync(state); mkdirSync(backups);
  const store = openStore(join(state, DATABASE)), journalPath = deletionJournalPath(join(state, DATABASE));
  // The journal reads the clock as soon as it opens, so it joins last.
  const self = {
    volume, state, backups, journalPath, now: start, bucket: new Map(), offline: false, free: 2 ** 40,
    remove: id => transaction(store.db, () => self.journal.record('account', id)),
    run: () => backUp({ volume, now: self.now, free: () => self.free,
      seal: async (directory, names, output) => writeFileSync(output, JSON.stringify(Object.fromEntries(names.map(name => [name, createHash('sha256').update(readFileSync(join(directory, name))).digest('hex')])))),
      put: async (key, file) => { if (self.offline) throw new Error('offline'); self.bucket.set(key, JSON.parse(readFileSync(file, 'utf8'))); } }),
    sets: () => readdirSync(backups).filter(name => name.endsWith('Z')).sort(),
  };
  self.journal = openDeletionJournal({ db: store.db, path: journalPath, now: () => self.now });
  t.after(() => { store.close(); rmSync(volume, { recursive: true, force: true }); });
  return self;
}

test('the first run of a day takes a set and every run sends the journal', async t => {
  const site = host(t);
  assert.deepEqual(await site.run(), { event: 'backup', status: 'succeeded', set: '20260110T002000Z', taken: true });
  const set = join(site.backups, '20260110T002000Z');
  checkSet(set);
  assert.equal(statSync(join(set, JOURNAL)).mode & 0o777, 0o600);
  const first = site.bucket.get('deletion-journal.jsonl.tar.gz.age');
  assert.deepEqual([...site.bucket].map(([key, files]) => [key.replace(/odd|even/u, '*'), Object.keys(files)]).sort(), [[`${JOURNAL}.tar.gz.age`, [JOURNAL]], ['set-*.tar.gz.age', [DATABASE, JOURNAL]]]);
  site.now += HOUR; site.remove('account-gone');
  assert.equal((await site.run()).taken, false);
  assert.notDeepEqual(site.bucket.get('deletion-journal.jsonl.tar.gz.age'), first);
  assert.match(readFileSync(join(site.backups, JOURNAL), 'utf8'), /account-gone/u);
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

test('a database copy is kept and sent when the journal is lost, and gets the journal once it is back', async t => {
  const site = host(t), aside = join(site.volume, 'aside');
  renameSync(site.journalPath, aside);
  await assert.rejects(site.run(), { code: 'journal_copy_failed' });
  const [name] = site.sets(), set = join(site.backups, name), key = [...site.bucket.keys()][0];
  assert.deepEqual([...site.bucket].map(([, files]) => Object.keys(files)), [[DATABASE]]);
  site.now += HOUR;
  await assert.rejects(site.run(), { code: 'journal_copy_failed' });
  assert.deepEqual(site.sets(), [name]);
  renameSync(aside, site.journalPath);
  site.now += HOUR; await site.run();
  checkSet(set);
  assert.deepEqual(Object.keys(site.bucket.get(key)), [DATABASE, JOURNAL]);
});

test('a damaged journal is not copied over the last good one', async t => {
  const site = host(t);
  await site.run();
  const good = readFileSync(join(site.backups, JOURNAL), 'utf8');
  writeFileSync(site.journalPath, 'damaged\n');
  await assert.rejects(site.run(), { code: 'journal_copy_failed' });
  assert.equal(readFileSync(join(site.backups, JOURNAL), 'utf8'), good);
});

test('seven sets stay, none as long as seven days, on two objects off the host', async t => {
  const site = host(t);
  for (let index = 0; index < 9; index++, site.now += DAY) await site.run();
  assert.equal(site.sets().length, KEPT_SETS);
  assert.equal(site.sets()[0], setName(start + 2 * DAY));
  assert.equal([...site.bucket.keys()].filter(key => key.startsWith('set-')).length, 2);
  // Nothing can be copied any more; the sets still leave in time.
  site.free = 0; site.now += 4 * DAY;
  await assert.rejects(site.run(), { code: 'backup_no_room' });
  for (const name of site.sets()) assert.ok(Date.parse(name.replace(/(....)(..)(..)T(..)(..)(..)Z/u, '$1-$2-$3T$4:$5:$6Z')) > site.now - 7 * DAY + HOUR, name);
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

test('files are packed and handed to age with the public key only', async t => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'justup-seal-test-'))); t.after(() => rmSync(directory, { recursive: true, force: true }));
  const age = join(directory, 'age'), output = join(directory, 'out'), seal = createSeal({ recipient: RECIPIENT, age });
  writeFileSync(join(directory, 'one'), 'first'); writeFileSync(join(directory, 'two'), 'second');
  writeFileSync(age, '#!/bin/sh\nprintf "%s\\n" "$*" > "$5.arguments"\nexec cat > "$5"\n'); chmodSync(age, 0o755);
  await seal(directory, ['one', 'two'], output);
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
  assert.equal(backupSettings(env).endpoint, ENDPOINT);
  for (const wrong of [{ JUSTUP_BACKUP_RECIPIENT: 'AGE-SECRET-KEY-1SYNTHETIC' }, { JUSTUP_BACKUP_ENDPOINT: 'https://example.org' }, { JUSTUP_BACKUP_SECRET_ACCESS_KEY: '' }]) {
    assert.throws(() => backupSettings({ ...env, ...wrong }), { code: 'invalid_settings' });
  }
});
