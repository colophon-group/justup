// Consolidated schema contracts: fingerprint, classification, index coverage, search rebuild safety and static DDL guardrails.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { connectDatabase, newDatabase } from './database.mjs';
import { databaseFile } from './fixtures/database-file.mjs';
import { SEARCH_RULES, buildSearchTables, dropLeftovers, swapSearchTables } from './job-search.mjs';
import { SCHEMA, SCHEMA_VERSION, TABLES, applySchema, assertCurrentSchema, checkSchema, normalizedSql, schemaFingerprint, tableText } from './schema.mjs';
import { openStore, transaction } from './store.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const userTables = (db) => {
  const shadows = new Set(db.prepare('PRAGMA table_list').all().filter((row) => row.type === 'shadow').map((row) => row.name));
  return db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
    .map((row) => row.name)
    .filter((name) => !shadows.has(name));
};
const indexPrefixes = (db, table) => db.prepare(`PRAGMA index_list("${table}")`).all()
  .map((index) => db.prepare(`PRAGMA index_info("${index.name}")`).all().sort((a, b) => a.seqno - b.seqno).map((col) => col.name));
const leadsIndex = (prefixes, cols) => prefixes.some((indexed) => cols.every((col, i) => indexed[i] === col));

test('a fresh database matches SCHEMA.version and SCHEMA.sha256, and foreign keys are enforced on every connection', (t) => {
  const mem = newDatabase(':memory:'); t.after(() => mem.close());
  assert.equal(mem.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
  applySchema(mem);
  assert.equal(schemaFingerprint(mem), SCHEMA.sha256);
  assert.equal(checkSchema(mem), SCHEMA_VERSION);
  assert.equal(assertCurrentSchema(mem), SCHEMA_VERSION);

  const fresh = openStore(); t.after(() => fresh.close());
  assert.equal(fresh.db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
  assert.equal(schemaFingerprint(fresh.db), SCHEMA.sha256);
  assert.equal(checkSchema(fresh.db), SCHEMA_VERSION);

  const dir = mkdtempSync(join(tmpdir(), 'justup-schema-fk-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = databaseFile(join(dir, 'application.sqlite'));
  const conn = connectDatabase(path); t.after(() => conn.close());
  assert.equal(conn.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
  assert.equal(schemaFingerprint(conn), SCHEMA.sha256);
});

test('a database with matching user_version but modified, missing or extra DDL is refused with database_wrong_schema', (t) => {
  const cases = [
    ['missing table', (db) => db.exec('DROP TABLE justup_companies')],
    ['extra table', (db) => db.exec('CREATE TABLE unexpected_extra (id INTEGER PRIMARY KEY) STRICT')],
    ['missing index', (db) => db.exec('DROP INDEX justup_company_evidence_owner')],
    ['altered column', (db) => db.exec('ALTER TABLE justup_companies ADD COLUMN extra TEXT')],
  ];
  for (const [label, mutate] of cases) {
    const dir = mkdtempSync(join(tmpdir(), 'justup-epoch-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
    const path = databaseFile(join(dir, 'application.sqlite')), db = new DatabaseSync(path); t.after(() => db.close());
    mutate(db);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION, label);
    const before = userTables(db);
    assert.throws(() => connectDatabase(path), { code: 'database_wrong_schema' }, label);
    assert.throws(() => openStore(path), { code: 'database_wrong_schema' }, label);
    assert.deepEqual(userTables(db), before, label);
  }
});

test('TABLES classification matches schema.sql both ways and checks non-personal tables for owner-like columns', (t) => {
  const store = openStore(); t.after(() => store.close());
  const actual = userTables(store.db);
  const declared = Object.keys(TABLES).sort();
  assert.deepEqual(declared, actual, 'TABLES must equal the exact set of tables in schema.sql');

  // Non-personal tables whose column names contain "customer" or "account" for documented non-person reasons.
  const allowedNonPersonalColumns = new Set([
    'justup_billing_unknown_customers.customer_id',
    'justup_billing_scope.stripe_account_id',
  ]);
  const ownerColumnRe = /(?:owner|account|visitor|customer|email|network)/iu;

  for (const [table, meta] of Object.entries(TABLES)) {
    assert.ok(meta.person === null || ['owner', 'account', 'visitor', 'address'].includes(meta.person), `${table}: invalid person`);
    assert.ok(meta.alone === null || typeof meta.alone === 'string', `${table}: invalid alone`);
    assert.equal(typeof meta.why, 'string', `${table}: missing why`);
    assert.ok(meta.why.trim().length > 0, `${table}: empty why`);

    const fks = store.db.prepare(`PRAGMA foreign_key_list("${table}")`).all();
    const cols = store.db.prepare(`PRAGMA table_info("${table}")`).all();
    if (meta.person === null) {
      assert.equal(fks.some((fk) => fk.table === 'auth_accounts'), false, `${table}: person:null table cannot reference auth_accounts`);
      for (const col of cols) {
        if (ownerColumnRe.test(col.name)) {
          assert.ok(allowedNonPersonalColumns.has(`${table}.${col.name}`), `${table}.${col.name}: unexplained owner-like column on person:null table`);
          assert.ok(meta.why.includes(col.name), `${table}.${col.name}: why must explain the column`);
        }
      }
    }
  }
});

test('every foreign key column and personal key column leads an index', (t) => {
  const store = openStore(); t.after(() => store.close());
  for (const table of userTables(store.db)) {
    const prefixes = indexPrefixes(store.db, table);
    const pkCols = store.db.prepare(`PRAGMA table_info("${table}")`).all().filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
    if (pkCols.length) prefixes.push(pkCols);

    // Every foreign key must be backed by an index whose prefix matches the FK columns.
    const fkGroups = new Map();
    for (const fk of store.db.prepare(`PRAGMA foreign_key_list("${table}")`).all()) {
      const list = fkGroups.get(fk.id) ?? [];
      list[fk.seq] = fk.from;
      fkGroups.set(fk.id, list);
    }
    for (const cols of fkGroups.values()) {
      assert.ok(leadsIndex(prefixes, cols), `${table}(${cols.join(',')}) foreign key does not lead an index`);
    }

    // Every personal table's owner/account column (except tiny 10-minute challenge rows keyed by email) leads an index.
    const colNames = new Set(store.db.prepare(`PRAGMA table_info("${table}")`).all().map((c) => c.name));
    if (TABLES[table].person !== null && table !== 'justup_sign_in_challenges') {
      const keyCol = ['owner_id', 'account_id', 'first_owner_id'].find((name) => colNames.has(name));
      if (keyCol) assert.ok(leadsIndex(prefixes, [keyCol]), `${table}.${keyCol} does not lead an index`);
    }
  }
  // Explicit check for justup_company_evidence (section 4 test 3).
  const evidencePrefixes = indexPrefixes(store.db, 'justup_company_evidence');
  assert.ok(leadsIndex(evidencePrefixes, ['owner_id', 'request_id']), 'justup_company_evidence must index (owner_id, request_id)');
  assert.ok(leadsIndex(evidencePrefixes, ['request_id']), 'justup_company_evidence must index (request_id)');
});

test('schemaFingerprint stays equal during and after a search rebuild and another service can open mid-rebuild', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'justup-schema-rebuild-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = databaseFile(join(dir, 'application.sqlite'));
  const store = openStore(path); t.after(() => store.close());
  assert.equal(schemaFingerprint(store.db), SCHEMA.sha256);

  store.db.exec(`CREATE TEMP TABLE swept_jobs (position INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, company_id TEXT NOT NULL,
    first_seen_at INTEGER NOT NULL, source_at INTEGER NOT NULL, data_json TEXT NOT NULL) STRICT`);
  const job = {
    id: 'job-1', companyId: 'co-1', companyName: 'Example', title: 'Systems Engineer',
    sourceUrl: 'https://example.test/jobs/1', firstObserved: '2026-10-01T00:00:00Z',
    locations: [{ placeId: 2657896, name: 'Zurich', workplace: 'onsite' }],
    employmentTypes: ['full_time'], locales: ['en'], seniority: null, salary: null, technologies: [],
  };
  store.db.prepare('INSERT INTO swept_jobs VALUES(1,?,?,?,?,?)').run(job.id, job.companyId, Date.parse(job.firstObserved), Date.parse(job.firstObserved), JSON.stringify(job));

  const gen = buildSearchTables(store.db, {
    transact: (work) => transaction(store.db, work),
    stage: (work) => transaction(store.db, work, 'DEFERRED'),
    batch: 1,
  });
  let build;
  for (;;) {
    const step = gen.next();
    if (step.done) { build = step.value; break; }
    // Mid-rebuild: _next tables exist and a second service opening the database must still accept the schema.
    assert.equal(schemaFingerprint(store.db), SCHEMA.sha256);
    const peer = openStore(path); peer.close();
  }

  transaction(store.db, () => swapSearchTables(store.db, build));
  // After swap, before dropLeftovers: _old tables exist and fingerprint stays equal.
  assert.equal(schemaFingerprint(store.db), SCHEMA.sha256);
  const peerAfterSwap = openStore(path); peerAfterSwap.close();

  dropLeftovers(store.db, (work) => transaction(store.db, work));
  assert.equal(schemaFingerprint(store.db), SCHEMA.sha256);
  assert.equal(store.db.prepare('SELECT version FROM justup_search_rules WHERE one=1').get().version, SEARCH_RULES);
  assert.equal(tableText('justup_job_feed').startsWith('CREATE TABLE justup_job_feed'), true);
});

test('normalizedSql ignores comments, identifier quotes and punctuation spacing while keeping string literals', () => {
  const a = `CREATE TABLE "t" (id TEXT PRIMARY KEY, note TEXT DEFAULT 'a, (b) -- c' -- trailing comment\n) STRICT`;
  const b = `CREATE TABLE t(id TEXT PRIMARY KEY,note TEXT DEFAULT 'a, (b) -- c')STRICT`;
  assert.equal(normalizedSql(a), normalizedSql(b));

  // Verify ALTER TABLE ADD COLUMN after a trailing comment produces the same normalised DDL as a fresh table.
  const d1 = new DatabaseSync(':memory:'), d2 = new DatabaseSync(':memory:');
  try {
    d1.exec('CREATE TABLE t (a TEXT -- comment\n) STRICT; ALTER TABLE t ADD COLUMN b INTEGER;');
    d2.exec('CREATE TABLE t (a TEXT, b INTEGER) STRICT;');
    assert.equal(
      normalizedSql(d1.prepare("SELECT sql FROM sqlite_schema WHERE name='t'").get().sql),
      normalizedSql(d2.prepare("SELECT sql FROM sqlite_schema WHERE name='t'").get().sql),
    );
  } finally { d1.close(); d2.close(); }
});

test('welcome month column is removed and address-change schema elements are present', (t) => {
  const sql = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8').replace(/--[^\n]*/gu, '');
  assert.equal(/\bIF\s+NOT\s+EXISTS\b/iu.test(sql), false, 'schema.sql must not use IF NOT EXISTS');
  const store = openStore(); t.after(() => store.close());
  const freePeriodCols = store.db.prepare('PRAGMA table_info(access_free_periods)').all().map((c) => c.name);
  assert.deepEqual(freePeriodCols, ['account_id', 'started_at', 'ends_at']);
  assert.ok(userTables(store.db).includes('auth_address_changes'));
  assert.ok(userTables(store.db).includes('justup_account_mails'));
  store.db.prepare(`INSERT INTO justup_sign_in_challenges(token_hash,mail_id,purpose,email,locale,state,created_at,expires_at)
    VALUES('th','mid','change_address','a@example.test','en','queued',1,2)`).run();
});

test('no non-test server module creates or alters durable tables or toggles foreign_keys outside database.mjs', () => {
  const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', 'server'], { cwd: ROOT, encoding: 'utf8' })
    .split('\n')
    .filter((file) => file.endsWith('.mjs') && !file.endsWith('.test.mjs') && existsSync(join(ROOT, file)));

  for (const file of files) {
    const source = readFileSync(join(ROOT, file), 'utf8');
    // Strip single-line comments before scanning for SQL DDL keywords.
    const code = source.replace(/\/\/[^\n]*/gu, '');
    assert.equal(/\bCREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX|TRIGGER|VIRTUAL\s+TABLE)\b/iu.test(code), false, `${file} must not declare durable DDL`);
    if (file !== 'server/job-search.mjs') {
      assert.equal(/\bALTER\s+TABLE\b/iu.test(code), false, `${file} must not run ALTER TABLE`);
    }
    if (!['server/database.mjs', 'server/store.mjs', 'server/schema.mjs'].includes(file)) {
      assert.equal(/\b(?:foreign_keys|enableForeignKeyConstraints)\b/iu.test(code), false, `${file} must not toggle foreign_keys`);
    }
  }
});
