// Restores of real SQLite files and journals: the signed copies that justup-deploy makes, and the files it then puts in place.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { openDeletionJournal } from '../../server/deletion-journal.mjs';
import { createDatabase } from '../../server/create-database.mjs';
import { LIVE_MARK, checkDatabase } from '../../server/database.mjs';
import { createSpendLedger } from '../../server/spend-ledger.mjs';
import { openStore, transaction } from '../../server/store.mjs';
import { ensureAccount } from '../../server/fixtures/owners.mjs';
import { DATABASE, JOURNAL, PACKED, packDatabase, unpackDatabase, writeManifest } from './backup-set.mjs';
import { backUp } from './backup.mjs';
import { clearHalt, openingDate } from './operator.mjs';
import { findStripe, restore } from './restore.mjs';

const HOUR = 3_600_000, DAY = 24 * HOUR, start = Date.parse('2026-01-10T00:20:00Z'), SET = '20260110T002000Z';
const hex = key => key.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');

// A volume whose application runs only inside `running`, as on the host during a restore.
function host(t) {
  const volume = realpathSync(mkdtempSync(join(tmpdir(), 'justup-restore-test-'))), state = join(volume, 'state'), journals = join(volume, 'journal'), backups = join(volume, 'backups');
  const { publicKey, privateKey } = generateKeyPairSync('ed25519'), work = join(volume, 'work'), sent = [];
  for (const directory of [state, journals, backups]) mkdirSync(directory);
  t.after(() => rmSync(volume, { recursive: true, force: true }));
  const self = {
    volume, state, backups, privateKey, publicKey: hex(publicKey), journalPath: join(journals, JOURNAL), ready: join(work, 'ready'),
    running(now, act) {
      const path = join(state, DATABASE);
      if (!existsSync(path)) createDatabase(path, { deletionJournalPath: self.journalPath, now: () => now });
      const store = openStore(path), journal = openDeletionJournal({ db: store.db, path: self.journalPath, now: () => now });
      try { return act({ db: store.db, remove: id => transaction(store.db, () => journal.record('account', id)) }); } finally { store.close(); }
    },
    backUp: now => backUp({ volume, clock: () => now, free: () => 2 ** 40, signer: () => privateKey, connect: () => ({ seal: async (directory, names, output) => writeFileSync(output, ''), put: async (key, file) => { sent.push({ key, bytes: statSync(file).size, at: now }); }, list: async () => sent.filter(({ at }) => now - at < 5 * DAY) }) }),
    // As justup-deploy does: copies, the program, and the files it left in place of the live ones.
    async restore(now, { name = SET, from = self, plusOpenedAt = null } = {}) {
      rmSync(work, { recursive: true, force: true }); mkdirSync(work);
      cpSync(join(from.backups, SET), join(work, 'set'), { recursive: true });
      if (existsSync(join(from.backups, 'journal'))) cpSync(join(from.backups, 'journal'), join(work, 'journal'), { recursive: true });
      const result = await restore({ state, live: self.journalPath, work, name, publicKey: from.publicKey, plusOpenedAt, now });
      checkDatabase(join(self.ready, DATABASE));
      for (const suffix of ['-wal', '-shm']) rmSync(join(state, DATABASE + suffix), { force: true });
      for (const file of readdirSync(self.ready)) cpSync(join(self.ready, file), file === JOURNAL ? self.journalPath : join(state, file));
      return result;
    },
    halts() { const db = new DatabaseSync(join(state, DATABASE)); try { return db.prepare('SELECT reason FROM justup_model_spend_halts ORDER BY provider').all().map(row => row.reason); } finally { db.close(); } },
  };
  return self;
}
const mark = (db, value) => { db.prepare('INSERT INTO justup_companies(id,name,newest_posting_at) VALUES(?,?,1)').run(value, value); };
const marks = db => db.prepare('SELECT id FROM justup_companies ORDER BY id').all().map(row => row.id);

test('a set is prepared with the live journal, which stays where it is', async t => {
  const site = host(t);
  site.running(start, ({ db }) => mark(db, 'before'));
  await site.backUp(start);
  site.running(start + HOUR, ({ db, remove }) => { mark(db, 'after'); remove('account-gone'); });
  const done = await site.restore(start + 2 * HOUR);
  assert.deepEqual([done.set, done.journal, done.journalCopiedAt, done.journalLastEntryAt], [SET, 'live', null, new Date(start + HOUR).toISOString()]);
  assert.deepEqual(readdirSync(site.ready), [DATABASE]);
  assert.deepEqual(site.halts(), ['restored_database', 'restored_database']);
  site.running(start + 2 * HOUR, ({ db }) => assert.deepEqual(marks(db), ['before']));
});

test('never is refused for a backup that knows somebody who has begun to buy, before the backup is prepared', async t => {
  const site = host(t);
  site.running(start, ({ db }) => { ensureAccount(db, 'a', 'a@example.test', 1); db.exec("INSERT INTO justup_billing_accounts(account_id,billing_reference,locale,policy_key) VALUES('a','ref-a','en','p')"); });
  await site.backUp(start);
  await assert.rejects(site.restore(start + HOUR, { plusOpenedAt: openingDate('never') }), { code: 'plus_has_opened' });
  assert.equal(existsSync(site.ready), false);
});

test('never is refused for a backup from before the opening while the present database knows better', async t => {
  const site = host(t), never = { plusOpenedAt: openingDate('never') };
  site.running(start, () => {});
  await site.backUp(start);
  site.running(start + HOUR, ({ db }) => { ensureAccount(db, 'a', 'a@example.test', 1); db.exec("INSERT INTO justup_billing_accounts(account_id,billing_reference,locale,policy_key) VALUES('a','ref-a','en','p')"); });
  await assert.rejects(site.restore(start + HOUR, never), { code: 'plus_has_opened' });
  assert.equal(existsSync(site.ready), false);
  // A database that cannot be read says nothing.
  writeFileSync(join(site.state, DATABASE), 'damaged');
  assert.equal((await site.restore(start + HOUR, never)).set, SET);
});

test('the opening date of a restore is a UTC second or never', () => {
  assert.deepEqual(['never', '2026-01-02T08:00:00Z'].map(openingDate), [null, '2026-01-02T08:00:00Z']);
  for (const word of [undefined, '', 'Never', '2026-01-02', '2026-02-30T08:00:00Z', '2026-01-02T24:00:00Z', '1970-01-01T00:00:00Z', '2026-01-02T08:00:00.000Z']) assert.throws(() => openingDate(word), { code: 'opening_date_invalid' });
});

test('the program that a restore starts takes the set, the key and the opening date in this order', () => {
  const program = fileURLToPath(new URL('./operator.mjs', import.meta.url)), key = 'a'.repeat(64), opened = '2026-01-02T08:00:00Z';
  const said = (...words) => { const { status, stdout } = spawnSync(process.execPath, [program, 'restore', ...words], { encoding: 'utf8' }); return [status, JSON.parse(stdout).error]; };
  for (const words of [[SET, key, '2026-01-02'], [SET, opened, key], [key, 'never', SET]]) assert.deepEqual(said(...words), [1, 'opening_date_invalid'], words.join(' '));
  for (const words of [[SET, key], [SET, key, 'never', opened]]) assert.deepEqual(said(...words), [1, 'unknown_command'], words.join(' '));
});

test('without the live journal the newest signed copy that covers the set is used', async t => {
  const site = host(t);
  site.running(start, () => {});
  await site.backUp(start);
  site.running(start + HOUR, ({ remove }) => remove('account-gone'));
  await site.backUp(start + HOUR);
  rmSync(site.journalPath);
  const done = await site.restore(start + 2 * HOUR);
  assert.deepEqual([done.journal, done.journalCopiedAt, done.journalLastEntryAt], ['copy', new Date(start + HOUR).toISOString(), new Date(start + HOUR).toISOString()]);
  site.running(start + 2 * HOUR, () => {});
});

test('a copy older than the database of the set is refused, although the database accepts it', async t => {
  const site = host(t);
  site.running(start, () => {});
  await site.backUp(start);
  // The set of the next day has no journal of its own, and the latest one was sent before its database was copied.
  const set = join(site.backups, SET), at = start + HOUR;
  rmSync(join(set, JOURNAL));
  writeManifest(set, { set: SET, copied: { [PACKED]: at }, privateKey: site.privateKey });
  rmSync(site.journalPath);
  await assert.rejects(site.restore(at), { code: 'journal_older_than_database' });
});

test('after a restore the next backup takes a set of the restored database, also on the same day', async t => {
  const site = host(t);
  site.running(start, () => {});
  await site.backUp(start);
  mkdirSync(join(site.backups, 'replaced-20260110T010000Z'));
  const { set, taken } = await site.backUp(start + HOUR);
  assert.deepEqual([set, taken], ['20260110T012000Z', true]);
  assert.equal((await site.backUp(start + 2 * HOUR)).taken, false);
});

test('a copy that lacks a deletion the present database knows is refused', async t => {
  const site = host(t);
  site.running(start, () => {});
  await site.backUp(start);
  site.running(start + HOUR, ({ remove }) => remove('account-gone'));
  rmSync(site.journalPath);
  await assert.rejects(site.restore(start + 2 * HOUR), { code: 'journal_copy_lacks_known_deletions' });
  // Without a database that still opens, nothing knows more than the copy.
  writeFileSync(join(site.state, DATABASE), 'damaged');
  assert.equal((await site.restore(start + 2 * HOUR)).journal, 'copy');
});

test('an older copy that was put in place of the live journal is refused when the present database knows more', async t => {
  const site = host(t);
  site.running(start, () => {});
  await site.backUp(start);
  const older = readFileSync(site.journalPath);
  site.running(start + HOUR, ({ remove }) => remove('account-gone'));
  const live = readFileSync(site.journalPath);
  writeFileSync(site.journalPath, older);
  for (const name of [SET, 'opened']) await assert.rejects(site.restore(start + 2 * HOUR, { name }), { code: 'live_journal_lacks_known_deletions' });
  assert.deepEqual(readFileSync(site.journalPath), older);
  writeFileSync(site.journalPath, live);
  assert.equal((await site.restore(start + 2 * HOUR)).journal, 'live');
});

test('a present database with an unreadable table says nothing against a complete journal', async t => {
  for (const copy of [false, true]) {
    const site = host(t), path = join(site.state, DATABASE);
    site.running(start, () => {});
    await site.backUp(start);
    site.running(start + HOUR, ({ db, remove }) => {
      ensureAccount(db, 'account-stays', 'stays@example.test', 1);
      remove('account-gone');
    });
    await site.backUp(start + HOUR);
    const db = new DatabaseSync(path), pages = db.prepare("SELECT rootpage FROM sqlite_schema WHERE tbl_name='auth_accounts' AND rootpage>0").all().map(row => row.rootpage), size = db.prepare('PRAGMA page_size').get().page_size;
    db.close();
    const content = readFileSync(path);
    for (const page of pages) content.fill(255, (page - 1) * size, page * size);
    writeFileSync(path, content);
    const damaged = new DatabaseSync(path);
    assert.throws(() => damaged.prepare("SELECT 1 FROM auth_accounts WHERE id='account-gone'").get(), /malformed/u);
    damaged.close();
    if (copy) rmSync(site.journalPath);
    const done = await site.restore(start + 2 * HOUR);
    assert.deepEqual([done.journal, done.journalLastEntryAt], [copy ? 'copy' : 'live', new Date(start + HOUR).toISOString()]);
  }
});

test('a damaged live journal and one of another database are never replaced by a copy', async t => {
  const site = host(t);
  site.running(start, () => {});
  await site.backUp(start);
  for (const [content, code] of [['damaged\n', 'live_journal_damaged'], [`${JSON.stringify({ journal: 'another', since: start })}\n`, 'live_journal_of_another_database']]) {
    writeFileSync(site.journalPath, content);
    for (const name of [SET, 'opened']) await assert.rejects(site.restore(start + HOUR, { name }), { code });
    assert.equal(readFileSync(site.journalPath, 'utf8'), content);
  }
});

test('a set without any journal, a changed one, one under another name and one of another host are refused', async t => {
  const site = host(t), another = host(t);
  site.running(start, () => {});
  const live = readFileSync(site.journalPath);
  await site.backUp(start);
  await assert.rejects(site.restore(start + HOUR, { name: '20260111T002000Z' }), { code: 'another_set' });
  await assert.rejects(site.restore(start + HOUR, { from: { ...site, publicKey: another.publicKey } }), { code: 'signature_invalid' });
  await assert.rejects(site.restore(start + 7 * DAY), { code: 'too_old_or_from_the_future' });
  writeFileSync(join(site.backups, SET, JOURNAL), 'changed\n');
  await assert.rejects(site.restore(start + HOUR), { code: 'files_differ' });
  rmSync(join(site.backups, SET), { recursive: true }); rmSync(join(site.backups, 'journal'), { recursive: true });

  // A backup whose DDL fingerprint differs under the same user_version is refused as database_wrong_schema, not set_damaged.
  const wrong = host(t), wrongSet = join(wrong.backups, SET);
  wrong.running(start, () => {});
  await wrong.backUp(start);
  await unpackDatabase(wrongSet);
  rmSync(join(wrongSet, PACKED));
  const wrongDb = new DatabaseSync(join(wrongSet, DATABASE));
  wrongDb.exec('ALTER TABLE justup_companies ADD COLUMN extra TEXT');
  wrongDb.close();
  await packDatabase(wrongSet);
  writeManifest(wrongSet, { set: SET, copied: { [PACKED]: start, [JOURNAL]: start }, privateKey: wrong.privateKey });
  await assert.rejects(wrong.restore(start + HOUR), { code: 'database_wrong_schema' });

  // This set is taken while the journal is away.
  rmSync(site.journalPath);
  await assert.rejects(site.backUp(start), { codes: ['journal_copy_failed'] });
  await assert.rejects(site.restore(start + HOUR), { code: 'journal_missing' });
  writeFileSync(site.journalPath, live);
  assert.equal((await site.restore(start + HOUR)).journal, 'live');
});

test('a new host takes the opened backup of the lost one with its journal', async t => {
  const lost = host(t), site = host(t);
  lost.running(start, ({ db }) => mark(db, 'kept'));
  await lost.backUp(start);
  // A journal here repeats deletions that the backup does not know, so nothing replaces it, whether its database is there or lost.
  site.running(start + DAY, ({ remove }) => remove('account-gone'));
  const present = readFileSync(site.journalPath, 'utf8');
  for (const lose of [() => {}, () => { for (const end of ['', '-wal', '-shm']) rmSync(join(site.state, DATABASE + end), { force: true }); }]) {
    lose();
    for (const name of [SET, 'opened']) await assert.rejects(site.restore(start + DAY, { name, from: lost }), { code: 'live_journal_of_another_database' });
    assert.equal(readFileSync(site.journalPath, 'utf8'), present);
  }
  rmSync(site.journalPath);
  const done = await site.restore(start + DAY, { name: 'opened', from: lost });
  assert.deepEqual([done.set, done.journal], [SET, 'copy']);
  assert.deepEqual(readdirSync(site.ready).sort(), [JOURNAL, DATABASE]);
  site.running(start + DAY, ({ db }) => assert.deepEqual(marks(db), ['kept']));
});

test('the log of a lost database keeps its bytes when somebody has put another file in its place', async t => {
  const site = host(t), database = join(site.state, DATABASE);
  site.running(start, () => {});
  await site.backUp(start);
  const live = join(site.volume, 'live'), backup = join(site.volume, 'backup');
  for (const [copy, number] of [[live, LIVE_MARK], [backup, 0]]) { const db = new DatabaseSync(database); db.prepare('VACUUM INTO ?').run(copy); db.close(); const other = new DatabaseSync(copy); other.exec(`PRAGMA application_id=${number}`); other.close(); }
  for (const file of [live, backup]) {
    cpSync(file, database); writeFileSync(`${database}-wal`, 'the last changes');
    const before = readFileSync(database);
    for (const lose of [() => {}, () => rmSync(site.journalPath, { force: true })]) {
      lose();
      const work = join(site.volume, 'looked'); rmSync(work, { recursive: true, force: true }); mkdirSync(work);
      cpSync(join(site.backups, SET), join(work, 'set'), { recursive: true });
      await restore({ state: site.state, live: site.journalPath, work, name: SET, publicKey: site.publicKey, plusOpenedAt: null, now: start + HOUR });
      assert.equal(readFileSync(`${database}-wal`, 'utf8'), 'the last changes');
      assert.deepEqual(readFileSync(database), before);
    }
  }
});

test('an opened backup of this very host still needs its live journal', async t => {
  const site = host(t);
  site.running(start, () => {});
  await site.backUp(start);
  site.running(start + HOUR, ({ remove }) => remove('account-gone'));
  const done = await site.restore(start + 2 * HOUR, { name: 'opened' });
  assert.deepEqual([done.journal, done.journalLastEntryAt], ['live', new Date(start + HOUR).toISOString()]);
});

test('an opened backup never passes over a live journal that may be its own, whatever happened to the database', async t => {
  for (const loss of [path => writeFileSync(path, 'damaged'), path => rmSync(path)]) {
    const site = host(t), database = join(site.state, DATABASE);
    site.running(start, () => {});
    await site.backUp(start);
    site.running(start + HOUR, ({ remove }) => remove('account-gone'));
    for (const suffix of ['-wal', '-shm']) rmSync(database + suffix, { force: true });
    loss(database);
    const journal = readFileSync(site.journalPath, 'utf8');
    // Unreadable from the start, or damaged further down.
    for (const content of ['damaged\n', `${journal}damaged\n`]) {
      writeFileSync(site.journalPath, content);
      await assert.rejects(site.restore(start + 2 * HOUR, { name: 'opened' }), { code: 'live_journal_damaged' });
    }
    writeFileSync(site.journalPath, journal);
    const done = await site.restore(start + 2 * HOUR, { name: 'opened' });
    assert.deepEqual([done.journal, done.journalLastEntryAt], ['live', new Date(start + HOUR).toISOString()]);
  }
});

test('a halt inside the backup does not hide that the database was restored', async t => {
  const site = host(t);
  site.running(start, ({ db }) => createSpendLedger({ db }).halt('gemini', 'provider_auth'));
  await site.backUp(start);
  await site.restore(start + HOUR);
  assert.deepEqual(site.halts(), ['restored_database', 'restored_database']);
});

test('before a restore without a Stripe key, the set and the present database are searched for customers', async t => {
  const site = host(t), another = host(t), work = join(site.volume, 'work');
  const look = async (present = site, name = SET) => {
    rmSync(work, { recursive: true, force: true }); mkdirSync(work);
    cpSync(join(site.backups, SET), join(work, 'set'), { recursive: true });
    const found = await findStripe({ state: present.state, work, name, publicKey: site.publicKey, now: start + HOUR });
    assert.ok(!existsSync(join(work, 'set', DATABASE)));
    return found;
  };
  // The tables of server/stripe-billing.mjs that name Stripe.
  site.running(start, ({ db }) => { ensureAccount(db, 'a', 'a@example.test', 1); db.exec("INSERT INTO justup_billing_accounts(account_id,billing_reference,locale,policy_key) VALUES('a','ref-a','en','p')"); });
  another.running(start, () => {});
  await site.backUp(start);
  assert.equal(await look(), 'none');
  assert.equal(await look(another, 'opened'), 'unknown');
  await assert.rejects(look(site, '20260111T002000Z'), { code: 'another_set' });
  site.running(start, ({ db }) => db.exec("UPDATE justup_billing_accounts SET customer_id='cus_One'"));
  assert.equal(await look(), 'found', 'Somebody paid after the backup');
  rmSync(join(site.state, DATABASE)); assert.equal(await look(), 'unknown');
});

test('the replaced database leaves with the backups', async t => {
  const site = host(t), replaced = join(site.backups, 'replaced-20260110T022000Z');
  site.running(start, () => {});
  mkdirSync(replaced); writeFileSync(join(replaced, DATABASE), 'old');
  await site.backUp(start + 6 * DAY); assert.ok(existsSync(replaced));
  await site.backUp(start + 7 * DAY); assert.ok(!existsSync(replaced));
});

test('a halt is cleared by its reason only', t => {
  const site = host(t), dbPath = join(site.state, DATABASE);
  site.running(start, ({ db }) => createSpendLedger({ db }).halt('gemini', 'provider_auth'));
  assert.deepEqual((({ cleared, reason }) => ({ cleared, reason }))(clearHalt({ dbPath, provider: 'gemini', reason: 'usage_overrun' })), { cleared: false, reason: 'provider_auth' });
  assert.equal(clearHalt({ dbPath, provider: 'gemini', reason: 'provider_auth' }).cleared, true);
  assert.deepEqual(site.halts(), []);
  assert.throws(() => clearHalt({ dbPath, provider: 'another', reason: 'provider_auth' }), { code: 'unknown_provider' });
  rmSync(dbPath);
  assert.throws(() => clearHalt({ dbPath, provider: 'gemini', reason: 'provider_auth' }), { code: 'database_missing' });
  assert.ok(!existsSync(dbPath));
});
