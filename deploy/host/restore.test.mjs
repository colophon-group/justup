// Restores of real SQLite files and journals in a temporary volume.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDeletionJournal } from '../../server/deletion-journal.mjs';
import { createSpendLedger } from '../../server/spend-ledger.mjs';
import { openStore, transaction } from '../../server/store.mjs';
import { DATABASE, JOURNAL, backUp } from './backup.mjs';
import { clearHalt } from './operator.mjs';
import { restore, unpackSet } from './restore.mjs';

const HOUR = 3_600_000, DAY = 24 * HOUR, start = Date.parse('2026-01-10T00:20:00Z'), SET = '20260110T002000Z';

// A volume whose application runs only inside `running`, as on the host during a restore.
function host(t) {
  const volume = realpathSync(mkdtempSync(join(tmpdir(), 'justup-restore-test-'))), state = join(volume, 'state');
  mkdirSync(state); mkdirSync(join(volume, 'backups'));
  t.after(() => rmSync(volume, { recursive: true, force: true }));
  return {
    volume, state, journalPath: join(state, JOURNAL),
    running(now, work) {
      const store = openStore(join(state, DATABASE)), journal = openDeletionJournal({ db: store.db, path: join(state, JOURNAL), now: () => now });
      try { return work({ db: store.db, remove: id => transaction(store.db, () => journal.record('account', id)) }); } finally { store.close(); }
    },
    backUp: now => backUp({ volume, now, seal: async (directory, names, output) => writeFileSync(output, ''), put: async () => {} }),
    restore: (now, source = SET, options = {}) => restore({ volume, source, now, ...options }),
    halts() { const db = new DatabaseSync(join(state, DATABASE)); try { return db.prepare('SELECT reason FROM justup_model_spend_halts ORDER BY provider').all().map(row => row.reason); } finally { db.close(); } },
  };
}
const mark = (db, value) => { db.exec('CREATE TABLE IF NOT EXISTS mark(value TEXT)'); db.prepare('INSERT INTO mark VALUES(?)').run(value); };
const marks = db => db.prepare('SELECT value FROM mark').all().map(row => row.value);

test('a set takes the place of the live database, which is kept for less than seven days', async t => {
  const site = host(t);
  site.running(start, ({ db }) => mark(db, 'before'));
  await site.backUp(start);
  site.running(start + HOUR, ({ db, remove }) => { mark(db, 'after'); remove('account-gone'); });
  const done = await site.restore(start + 2 * HOUR);
  assert.deepEqual([done.journal, done.journalLastEntryAt], ['live', new Date(start + HOUR).toISOString()]);
  assert.equal(statSync(join(site.state, DATABASE)).mode & 0o777, 0o660);
  assert.deepEqual(site.halts(), ['restored_database', 'restored_database']);
  site.running(start + 2 * HOUR, ({ db }) => assert.deepEqual(marks(db), ['before']));
  const replaced = join(site.state, 'replaced-20260110T022000Z');
  assert.deepEqual(readdirSync(replaced).filter(name => !/-(?:wal|shm)$/u.test(name)).sort(), [JOURNAL, DATABASE]);
  assert.deepEqual(readdirSync(site.state).filter(name => name.startsWith('restored')), []);
  await site.backUp(start + 6 * DAY); assert.ok(existsSync(replaced));
  await site.backUp(start + 7 * DAY); assert.ok(!existsSync(replaced));
});

test('without the live journal the latest copy is used, and one that lacks known deletions is refused', async t => {
  const site = host(t);
  site.running(start, () => {});
  const empty = readFileSync(site.journalPath);
  site.running(start, ({ remove }) => remove('account-gone'));
  await site.backUp(start);
  const live = readFileSync(join(site.state, DATABASE));
  rmSync(site.journalPath);
  writeFileSync(join(site.volume, 'backups', JOURNAL), empty);
  await assert.rejects(site.restore(start + HOUR), { code: 'journal_does_not_cover_set' });
  assert.deepEqual(readFileSync(join(site.state, DATABASE)), live, 'the live database stays');
  copyFileSync(join(site.volume, 'backups', SET, JOURNAL), join(site.volume, 'backups', JOURNAL));
  assert.equal((await site.restore(start + HOUR)).journal, 'copy');
  assert.equal(statSync(site.journalPath).mode & 0o777, 0o600);
});

test('a damaged journal, one of another database and a set without any are refused', async t => {
  const site = host(t);
  site.running(start, () => {});
  await site.backUp(start);
  const good = readFileSync(site.journalPath);
  writeFileSync(site.journalPath, 'damaged\n');
  await assert.rejects(site.restore(start + HOUR), { code: 'journal_damaged' });
  writeFileSync(site.journalPath, `${JSON.stringify({ journal: 'another', since: start })}\n`);
  await assert.rejects(site.restore(start + HOUR), { code: 'journal_of_another_database' });
  rmSync(site.journalPath); rmSync(join(site.volume, 'backups', JOURNAL)); rmSync(join(site.volume, 'backups', SET, JOURNAL));
  await assert.rejects(site.restore(start + HOUR), { code: 'journal_missing' });
  writeFileSync(site.journalPath, good);
  await assert.rejects(site.restore(start + HOUR, '20260111T002000Z'), { code: 'set_not_found' });
  await assert.rejects(site.restore(start + HOUR, SET, { free: () => 0 }), { code: 'backup_no_room' });
  assert.equal((await site.restore(start + HOUR)).journal, 'live');
});

test('a new host takes an uploaded set with its own journal', async t => {
  const lost = host(t), site = host(t), archive = join(lost.volume, 'set.tar.gz');
  lost.running(start, ({ db }) => mark(db, 'kept'));
  await lost.backUp(start);
  const directory = join(lost.volume, 'backups', SET);
  writeFileSync(join(directory, 'other'), 'not part of a set');
  execFileSync('tar', ['--format=ustar', '-C', directory, '-czf', archive, DATABASE, JOURNAL, 'other']);
  site.running(start + DAY, () => {});
  const input = openSync(archive, 'r'); t.after(() => closeSync(input));
  const names = [], done = await site.restore(start + DAY, 'upload', { unpack: async target => { await unpackSet(input, target); names.push(...readdirSync(target).sort()); } });
  assert.deepEqual(names, [JOURNAL, DATABASE]);
  assert.equal(done.journal, 'copy');
  site.running(start + DAY, ({ db }) => assert.deepEqual(marks(db), ['kept']));
  assert.ok(!existsSync(join(site.volume, 'backups/.upload')));
  const rubbish = join(lost.volume, 'rubbish'); writeFileSync(rubbish, 'rubbish');
  const other = openSync(rubbish, 'r'); t.after(() => closeSync(other));
  await assert.rejects(site.restore(start + DAY, 'upload', { unpack: target => unpackSet(other, target) }), { code: 'archive_invalid' });
});

test('a halt is cleared by its reason only', t => {
  const site = host(t), dbPath = join(site.state, DATABASE);
  site.running(start, ({ db }) => createSpendLedger({ db }).halt('anthropic', 'provider_auth'));
  assert.deepEqual((({ cleared, reason }) => ({ cleared, reason }))(clearHalt({ dbPath, provider: 'anthropic', reason: 'usage_overrun' })), { cleared: false, reason: 'provider_auth' });
  assert.equal(clearHalt({ dbPath, provider: 'anthropic', reason: 'provider_auth' }).cleared, true);
  assert.deepEqual(site.halts(), []);
  assert.throws(() => clearHalt({ dbPath, provider: 'another', reason: 'provider_auth' }), { code: 'unknown_provider' });
});
