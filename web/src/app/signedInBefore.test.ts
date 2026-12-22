// The browser's mark that somebody has signed in: a fixed value that goes with the account, and none where storage is blocked.
import assert from 'node:assert/strict';
import test from 'node:test';
import { deletionChanged, sessionConfirmed, signedInBefore } from './signedInBefore.ts';

function browser() {
  const values = new Map<string, string>();
  return { values, getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } };
}

test('a sign-in leaves one fixed value, which a sign-out keeps', () => {
  const storage = browser();
  sessionConfirmed(false, true, storage); assert.equal(signedInBefore(storage), false); assert.equal(storage.values.size, 0);
  sessionConfirmed(true, true, storage); assert.deepEqual([...storage.values], [['justup.signed-in-before', 'true']]);
  sessionConfirmed(false, true, storage); assert.equal(signedInBefore(storage), true);
});

test('a deleted account takes the mark with it, also when nobody waited for the answer', () => {
  const storage = browser();
  sessionConfirmed(true, true, storage); deletionChanged('sent', storage); deletionChanged('deleted', storage);
  assert.equal(storage.values.size, 0);
  // The dialog was closed. A read that overtook the deletion settles nothing, a signed-out one does.
  sessionConfirmed(true, true, storage); deletionChanged('sent', storage);
  sessionConfirmed(true, true, storage); assert.equal(signedInBefore(storage), true);
  sessionConfirmed(false, true, storage); assert.equal(storage.values.size, 0);
});

test('while Plus is not on sale the browser keeps no mark, also after a deletion was refused', () => {
  const storage = browser();
  sessionConfirmed(true, true, storage); sessionConfirmed(true, false, storage); assert.equal(storage.values.size, 0);
  deletionChanged('sent', storage); deletionChanged('refused', storage); assert.equal(storage.values.size, 0);
});

test('a refused deletion keeps the mark through a later sign-out', () => {
  const storage = browser();
  sessionConfirmed(true, true, storage); deletionChanged('sent', storage); deletionChanged('refused', storage);
  sessionConfirmed(false, true, storage); assert.equal(signedInBefore(storage), true);
});

test('a browser that blocks storage counts as one nobody signed in with', () => {
  const refuse = () => { throw new Error('blocked'); }, blocked = { getItem: refuse, setItem: refuse, removeItem: refuse };
  assert.equal(signedInBefore(blocked), false);
  assert.doesNotThrow(() => { sessionConfirmed(true, true, blocked); sessionConfirmed(false, true, blocked); for (const state of ['sent', 'refused', 'deleted'] as const) deletionChanged(state, blocked); });
});
