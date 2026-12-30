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
import { DELETION_RULES } from './deletion.mjs';
import { JOURNAL_RECORD_TABLES } from './deletion-journal.mjs';
import { databaseFile } from './fixtures/database-file.mjs';
import { ensureAccount, ensureOwner } from './fixtures/owners.mjs';
import { SEARCH_RULES, buildSearchTables, dropLeftovers, swapSearchTables } from './job-search.mjs';
import { createRunner } from './runner.mjs';
import { SCHEMA, SCHEMA_VERSION, TABLES, applySchema, assertCurrentSchema, checkSchema, normalizedSql, schemaFingerprint, tableText } from './schema.mjs';
import { openStore, transaction } from './store.mjs';
import { createTasks, ownerGoneError, storeTaskResult } from './tasks.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const userTables = (db) => {
  const shadows = new Set(db.prepare('PRAGMA table_list').all().filter((row) => row.type === 'shadow').map((row) => row.name));
  return db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
    .map((row) => row.name)
    .filter((name) => !shadows.has(name));
};
const indexPrefixes = (db, table) => db.prepare(`PRAGMA index_list("${table}")`).all()
  .filter((index) => index.partial === 0)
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
  // Explicit check for justup_company_evidence and justup_search_submissions (section 4 test 3).
  const evidencePrefixes = indexPrefixes(store.db, 'justup_company_evidence');
  assert.ok(leadsIndex(evidencePrefixes, ['owner_id', 'request_id']), 'justup_company_evidence must index (owner_id, request_id)');
  assert.ok(leadsIndex(evidencePrefixes, ['request_id']), 'justup_company_evidence must index (request_id)');
  const submissionPrefixes = indexPrefixes(store.db, 'justup_search_submissions');
  assert.ok(leadsIndex(submissionPrefixes, ['owner_id', 'search_id']), 'justup_search_submissions must index (owner_id, search_id)');
});

test('every personal table reaches justup_owners via CASCADE, SET NULL or RESTRICT with a named rule, without dual CASCADE+RESTRICT paths, and composite FKs are NOT NULL (section 4 test 2)', (t) => {
  const store = openStore(); t.after(() => store.close());
  const db = store.db;
  // Build directed FK graph: table -> [{ target, onDelete, cols }].
  const edges = new Map();
  for (const table of userTables(db)) {
    const colInfo = new Map(db.prepare(`PRAGMA table_info("${table}")`).all().map((c) => [c.name, c]));
    const groups = new Map();
    for (const fk of db.prepare(`PRAGMA foreign_key_list("${table}")`).all()) {
      const entry = groups.get(fk.id) ?? { target: fk.table, onDelete: fk.on_delete, onUpdate: fk.on_update, cols: [] };
      entry.cols[fk.seq] = fk.from;
      groups.set(fk.id, entry);
    }
    const list = [...groups.values()];
    edges.set(table, list);
    // Every column of every composite foreign key must be NOT NULL (SQLite skips FK checks when any column is NULL).
    for (const fk of list) {
      if (fk.cols.length > 1) {
        for (const col of fk.cols) {
          assert.equal(colInfo.get(col)?.notnull, 1, `${table}(${fk.cols.join(',')}): composite FK column ${col} must be NOT NULL`);
        }
      }
    }
  }

  // Enumerate all simple paths from `start` to `justup_owners` through allowed delete actions.
  const ALLOWED_DELETE = new Set(['CASCADE', 'SET NULL', 'RESTRICT']);
  function pathsToOwners(start, visited = new Set([start])) {
    if (start === 'justup_owners') return [[]];
    const results = [];
    for (const edge of edges.get(start) ?? []) {
      if (visited.has(edge.target)) continue;
      assert.ok(ALLOWED_DELETE.has(edge.onDelete), `${start} -> ${edge.target}: unexpected ON DELETE ${edge.onDelete}`);
      const next = new Set(visited); next.add(edge.target);
      for (const tail of pathsToOwners(edge.target, next)) results.push([edge, ...tail]);
    }
    return results;
  }

  for (const [table, meta] of Object.entries(TABLES)) {
    const directEdges = edges.get(table) ?? [];
    if (meta.person === null) {
      assert.equal(pathsToOwners(table).length, 0, `${table}: person:null table must not reference justup_owners`);
      continue;
    }
    if (table === 'justup_owners') continue;
    const paths = pathsToOwners(table);
    assert.ok(paths.length >= 1, `${table}: personal table must reach justup_owners via foreign keys`);
    // [P4]: A table reachable via RESTRICT must have no second CASCADE/SET NULL-only path to justup_owners.
    const hasRestrictPath = paths.some((path) => path.some((edge) => edge.onDelete === 'RESTRICT'));
    if (hasRestrictPath) {
      assert.ok(paths.every((path) => path.some((edge) => edge.onDelete === 'RESTRICT')), `${table}: RESTRICT table must not also have a CASCADE-only path to justup_owners`);
    }
    // Every table with a direct RESTRICT edge (or address-keyed deletion) must declare a named rule in DELETION_RULES.
    if (directEdges.some((edge) => edge.onDelete === 'RESTRICT') || meta.person === 'address') {
      assert.ok(DELETION_RULES.includes(meta.rule), `${table}: missing named deletion rule in DELETION_RULES`);
    }
  }
});

test('every alone kind in TABLES matches a journal record kind and vice versa (section 4 test 5)', () => {
  const aloneTables = Object.fromEntries(
    Object.entries(TABLES).filter(([, meta]) => meta.alone !== null).map(([table, meta]) => [meta.alone, table]),
  );
  assert.deepEqual(aloneTables, JOURNAL_RECORD_TABLES);
});

test('no non-test server module writes to any parent table with INSERT OR REPLACE or REPLACE INTO ([P5])', (t) => {
  const store = openStore(); t.after(() => store.close());
  const parents = new Set();
  for (const table of userTables(store.db)) {
    for (const fk of store.db.prepare(`PRAGMA foreign_key_list("${table}")`).all()) parents.add(fk.table);
  }
  assert.ok(parents.has('justup_owners') && parents.has('auth_accounts') && parents.has('justup_searches') && parents.has('justup_company_requests'));
  const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', 'server'], { cwd: ROOT, encoding: 'utf8' })
    .split('\n')
    .filter((file) => file.endsWith('.mjs') && !file.endsWith('.test.mjs') && existsSync(join(ROOT, file)));
  const parentPattern = new RegExp(`\\b(?:INSERT\\s+OR\\s+REPLACE|REPLACE)\\s+INTO\\s+"?(?:${[...parents].join('|')})"?\\b`, 'iu');
  for (const file of files) {
    const code = readFileSync(join(ROOT, file), 'utf8').replace(/\/\/[^\n]*/gu, '');
    assert.equal(parentPattern.test(code), false, `${file} must not write a parent table with REPLACE`);
  }
});

test('SQLite foreign key proofs from section 13 hold on this Node runtime (*)', async (t) => {
  // 1. Composite key (*), ON UPDATE CASCADE (*), and INSERT OR REPLACE vs upsert ([P5]).
  const s = openStore(); t.after(() => s.close());
  const db = s.db;
  ensureOwner(db, 'visitor:1', 'account:1', 'account:2');
  db.prepare("INSERT INTO justup_searches(id,owner_id,revision,created_at,updated_at) VALUES('s1','visitor:1',1,1,1),('s2','account:2',1,1,1)").run();
  db.prepare("INSERT INTO justup_search_options VALUES('visitor:1','s1','{}')").run();
  db.prepare("INSERT INTO justup_search_proposals VALUES('p1','visitor:1','s1',1,'t1','{}')").run();
  db.prepare("INSERT INTO justup_search_submissions VALUES('visitor:1','rk1','s1','h1','t1')").run();
  db.prepare("INSERT INTO justup_match_conditions(id,hash) VALUES(1,'cond-1')").run();
  db.prepare("INSERT INTO justup_match_links VALUES('visitor:1','s1',1,1)").run();
  db.prepare("INSERT INTO justup_match_work VALUES('visitor:1','s1','visible',1,1,'g',NULL,NULL,1,NULL,NULL,NULL,1)").run();

  // Cross-owner child for another person's search is refused (787).
  assert.throws(() => db.prepare("INSERT INTO justup_search_options VALUES('visitor:1','s2','{}')").run(), { errcode: 787 });
  // ON UPDATE CASCADE moves children to an existing owner and refuses a missing owner (787).
  assert.throws(() => db.prepare("UPDATE justup_searches SET owner_id='missing' WHERE id='s1'").run(), { errcode: 787 });
  db.prepare("DELETE FROM justup_search_submissions WHERE owner_id='visitor:1'").run();
  db.prepare("UPDATE justup_searches SET owner_id='account:1' WHERE owner_id='visitor:1'").run();
  for (const table of ['justup_search_options', 'justup_search_proposals', 'justup_match_links', 'justup_match_work']) {
    assert.equal(db.prepare(`SELECT count(*) n FROM ${table} WHERE owner_id='account:1'`).get().n, 1, `ON UPDATE CASCADE: ${table}`);
    assert.equal(db.prepare(`SELECT count(*) n FROM ${table} WHERE owner_id='visitor:1'`).get().n, 0, `ON UPDATE CASCADE old: ${table}`);
  }
  // Upsert preserves children whereas INSERT OR REPLACE wipes children ([P5]).
  db.prepare("INSERT INTO justup_searches(id,owner_id,revision,created_at,updated_at) VALUES('s1','account:1',2,1,2) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision").run();
  assert.equal(db.prepare("SELECT count(*) n FROM justup_search_options WHERE search_id='s1'").get().n, 1);
  db.prepare("INSERT OR REPLACE INTO justup_searches(id,owner_id,revision,created_at,updated_at) VALUES('s1','account:1',3,1,3)").run();
  assert.equal(db.prepare("SELECT count(*) n FROM justup_search_options WHERE search_id='s1'").get().n, 0);

  // 2. RESTRICT beside cascade in one delete (*, [P4]): billing (2 levels) and company_requests (1 level) both raise 1811 and change nothing.
  ensureAccount(db, 'account:1', 'a1@example.test', 1);
  db.prepare("INSERT INTO justup_preferences VALUES('account:1',1,'en')").run();
  db.prepare("INSERT INTO justup_billing_accounts(account_id,billing_reference,locale,policy_key) VALUES('account:1','ref-1','en','p')").run();
  db.prepare("INSERT INTO justup_company_requests(id,owner_id,input_text,fingerprint,status,preview_revision,created_at) VALUES('req-1','account:1','Acme','fp1','pending',0,1)").run();
  db.prepare("INSERT INTO justup_company_evidence VALUES('req-1','account:1',1,'[]')").run();
  db.prepare("INSERT INTO justup_model_spend_reservations(id,provider,day,workload,scope,owner_id,amount_nano,created_at,tier,mailbox_key) VALUES('res-1','gemini',1,'search_intent','account','account:1',100,1,'open','mb1')").run();
  db.prepare("INSERT INTO justup_model_spend(provider,day,scope,scope_key,owner_id,workload,calls,reserved_nano,settled_nano) VALUES('gemini',1,'app','',NULL,'search_intent',1,0,50)").run();
  db.prepare("INSERT INTO justup_model_spend(provider,day,scope,scope_key,owner_id,workload,calls,reserved_nano,settled_nano) VALUES('gemini',1,'account','','account:1','search_intent',1,0,50)").run();
  assert.throws(() => db.prepare("INSERT INTO justup_model_spend(provider,day,scope,scope_key,owner_id,workload,calls,reserved_nano,settled_nano) VALUES('gemini',1,'app','',NULL,'search_intent',1,0,10)").run(), /UNIQUE/);

  db.exec('BEGIN IMMEDIATE');
  assert.throws(() => db.prepare("DELETE FROM justup_owners WHERE id='account:1'").run(), { errcode: 1811 });
  assert.equal(db.prepare("SELECT count(*) n FROM justup_preferences WHERE owner_id='account:1'").get().n, 1, 'failed RESTRICT delete leaves siblings untouched');
  db.prepare("DELETE FROM justup_billing_accounts WHERE account_id='account:1'").run();
  assert.throws(() => db.prepare("DELETE FROM justup_owners WHERE id='account:1'").run(), { errcode: 1811 }, 'company_requests still restricts');
  db.prepare("DELETE FROM justup_company_requests WHERE id='req-1'").run();
  assert.equal(db.prepare("SELECT count(*) n FROM justup_company_evidence WHERE request_id='req-1'").get().n, 0, 'child cascades from request');
  db.prepare("DELETE FROM justup_owners WHERE id='account:1'").run();
  db.exec('COMMIT');
  assert.equal(db.prepare("SELECT count(*) n FROM auth_accounts WHERE id='account:1'").get().n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM justup_preferences WHERE owner_id='account:1'").get().n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM justup_model_spend WHERE owner_id='account:1'").get().n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM justup_model_spend WHERE scope='app'").get().n, 1);
  assert.deepEqual({ ...db.prepare("SELECT owner_id,amount_nano,tier,mailbox_key FROM justup_model_spend_reservations WHERE id='res-1'").get() }, { owner_id: null, amount_nano: 100, tier: 'open', mailbox_key: 'mb1' });
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);

  // 3. Late runner write on two WAL connections (*, [P2]): INSERT / OR IGNORE / upsert fail with 787, UPDATE changes 0, storeTaskResult & runner treat deleted-owner 787 as cancelled while keeping other 787 loud.
  const dir = mkdtempSync(join(tmpdir(), 'justup-schema-p2-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = databaseFile(join(dir, 'application.sqlite'));
  const apiDb = connectDatabase(path), runnerDb = connectDatabase(path);
  t.after(() => { runnerDb.close(); apiDb.close(); });
  ensureOwner(apiDb, 'late-owner', 'live-owner');
  apiDb.prepare("INSERT INTO justup_searches(id,owner_id,revision,created_at,updated_at) VALUES('live-search','live-owner',1,1,1)").run();
  const tasks = createTasks({ db: runnerDb });
  const task = tasks.enqueue({ ownerId: 'late-owner', kind: 'search_intent', requestKey: 'k1', payload: {} });
  apiDb.prepare("DELETE FROM justup_owners WHERE id='late-owner'").run();

  for (const sql of [
    "INSERT INTO justup_preferences VALUES('late-owner',1,'en')",
    "INSERT OR IGNORE INTO justup_preferences VALUES('late-owner',1,'en')",
    "INSERT INTO justup_preferences VALUES('late-owner',1,'en') ON CONFLICT(owner_id) DO UPDATE SET revision=2",
  ]) {
    assert.throws(() => runnerDb.prepare(sql).run(), { errcode: 787 }, sql);
  }
  assert.equal(runnerDb.prepare("UPDATE justup_preferences SET revision=2 WHERE owner_id='late-owner'").run().changes, 0);
  // storeTaskResult turns deleted-owner 787 into cancelled, while keeping a real bug (787 for a live owner) loud.
  assert.deepEqual(storeTaskResult(runnerDb, 'late-owner', () => runnerDb.prepare("INSERT INTO justup_preferences VALUES('late-owner',1,'en')").run()), { status: 'cancelled' });
  assert.throws(() => storeTaskResult(runnerDb, 'live-owner', () => runnerDb.prepare("INSERT INTO justup_search_options VALUES('live-owner','missing-search','{}')").run()), { errcode: 787 });
  assert.equal(ownerGoneError(runnerDb, 'live-owner', { code: 'ERR_SQLITE_ERROR', errcode: 787 }), false);

  // Runner treats a handler throwing a deleted-owner 787 as cancelled (metric 'cancelled', no retry/error).
  ensureOwner(apiDb, 'vanishing-owner');
  const vanishingTask = tasks.enqueue({ ownerId: 'vanishing-owner', kind: 'search_intent', requestKey: 'k2', payload: {} });
  assert.ok(task.id && vanishingTask.id);
  const metrics = [];
  const runner = createRunner({
    tasks,
    onMetric: (m) => metrics.push(m),
    handlers: {
      search_intent: () => {
        apiDb.prepare("DELETE FROM justup_owners WHERE id='vanishing-owner'").run();
        runnerDb.prepare("INSERT INTO justup_preferences VALUES('vanishing-owner',1,'en')").run();
        return { status: 'succeeded' };
      },
    },
  });
  assert.equal(await runner.runOnce(), true);
  assert.deepEqual(metrics, [{ kind: 'search_intent', code: 'cancelled' }]);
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
    assert.equal(/\bdefer_foreign_keys\b/iu.test(code), false, `${file} must not use defer_foreign_keys`);
  }
});
