// Disk-backed epoch contracts for normal startup.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { databaseFile } from './fixtures/database-file.mjs';
import { openStore } from './store.mjs';
import { SCHEMA_VERSION, assertCurrentSchema } from './schema.mjs';

const tables = db => db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => row.name);

test('a store in memory starts with the tables of this release, and a database that lacks one of them is refused', t => {
  const fresh = openStore(); assert.equal(assertCurrentSchema(fresh.db), SCHEMA_VERSION); fresh.close();
  const dir = mkdtempSync(join(tmpdir(), 'justup-epoch-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = databaseFile(join(dir, 'application.sqlite')), db = new DatabaseSync(path); t.after(() => db.close());
  db.exec('DROP TABLE justup_companies');
  const before = tables(db);
  assert.throws(() => openStore(path), /schema/);
  assert.deepEqual(tables(db), before);
});
