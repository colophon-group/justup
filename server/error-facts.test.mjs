// An unexpected error is described without its message.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { errorFacts } from './error-facts.mjs';

test('an error is named by class, code and place, never by its message', () => {
  let failure;
  try { new DatabaseSync(':memory:').exec("SELECT * FROM justup_reader_text WHERE q='private words'"); } catch (error) { failure = error; }
  const facts = errorFacts(failure);
  assert.equal(facts.error, 'Error'); assert.equal(facts.code, 'ERR_SQLITE_ERROR'); assert.equal(facts.errcode, 1); assert.match(facts.at, /^error-facts\.test\.mjs:\d+$/u);
  const quoted = new TypeError('private\n/server/secret.mjs:1 private'); quoted.code = 'private words';
  assert.deepEqual(Object.keys(errorFacts(quoted)), ['error', 'at']); assert.doesNotMatch(JSON.stringify([facts, errorFacts(quoted)]), /private|secret/u);
  assert.deepEqual(errorFacts(undefined), { error: 'unknown', at: null }); assert.deepEqual(errorFacts('private words'), { error: 'unknown', at: null });
});
