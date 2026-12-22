// How the application database is opened. Run when adding a program that opens it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectDatabase } from './database.mjs';

test('every connection overwrites what it deletes, in the file and after the log is written back', t => {
  const dir = mkdtempSync(join(tmpdir(), 'justup-connection-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'application.sqlite'), first = connectDatabase(path);
  first.exec("PRAGMA journal_mode = WAL; CREATE TABLE probe(text TEXT); INSERT INTO probe VALUES('deleted by a command')"); first.close();
  assert.ok(readFileSync(path).includes('deleted by a command'));
  const second = connectDatabase(path); second.exec('DELETE FROM probe'); second.close();
  assert.equal(readFileSync(path).includes('deleted by a command'), false);
  const reader = connectDatabase(path, { readOnly: true });
  assert.throws(() => reader.exec("INSERT INTO probe VALUES('x')"), /readonly/); reader.close();
});

test('no other file opens a database file', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', 'server', 'scripts', 'deploy'], { cwd: root, encoding: 'utf8' }).split('\n')
    .filter(file => /\.(mjs|js|ts)$/u.test(file) && !/\.test\.mjs$/u.test(file));
  // A database in memory holds nothing that has to leave a file.
  const opening = files.filter(file => /new DatabaseSync\((?!':memory:'\))/u.test(readFileSync(join(root, file), 'utf8')));
  assert.deepEqual(opening, ['server/database.mjs']);
});
