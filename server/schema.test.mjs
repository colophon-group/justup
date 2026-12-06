// Disk-backed epoch contracts for normal startup.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from './store.mjs';
import { assertCurrentSchema } from './schema.mjs';

const tables = db => db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => row.name);

test('normal startup initializes empty epoch two and refuses other or inconsistent populated epochs', t => {
  const fresh = openStore(); assert.equal(assertCurrentSchema(fresh.db), 2); fresh.close();
  const dir = mkdtempSync(join(tmpdir(), 'justup-epoch-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'application.sqlite');
  openStore(path).close();
  const db = new DatabaseSync(path); t.after(() => db.close());
  const before = tables(db);
  for (const epoch of [0, 1, 3]) {
    db.exec(`PRAGMA user_version=${epoch}`);
    assert.throws(() => openStore(path), /schema/);
    assert.deepEqual(tables(db), before);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, epoch);
  }
  db.exec('PRAGMA user_version=2; DROP TABLE job_source_identities');
  assert.throws(() => openStore(path), /schema/);
});
