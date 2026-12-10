// The Reduce motion flag survives a reload and adds to the system preference without overriding it.
import test from "node:test";
import assert from "node:assert/strict";
import { resolveReducedMotion, savedReducedMotion, saveReducedMotion } from "./motionPreference.ts";

const memory = () => {
  const values = new Map<string, string>();
  return { values, getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } };
};

test("the saved flag adds motion reduction and the system preference always applies", () => {
  const storage = memory();
  assert.equal(savedReducedMotion(storage), false);
  assert.equal(resolveReducedMotion(savedReducedMotion(storage), true), true);
  assert.equal(resolveReducedMotion(savedReducedMotion(storage), false), false);
  saveReducedMotion(true, storage);
  assert.equal(savedReducedMotion(storage), true);
  assert.equal(resolveReducedMotion(savedReducedMotion(storage), false), true);
  saveReducedMotion(false, storage);
  assert.equal(storage.values.size, 0);
  assert.equal(resolveReducedMotion(savedReducedMotion(storage), true), true);
  assert.equal(resolveReducedMotion(false, true), true);
});
test("unreadable or unknown stored values mean no forced flag", () => {
  const broken = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); }, removeItem: () => { throw new Error("blocked"); } };
  assert.equal(savedReducedMotion(broken), false);
  assert.doesNotThrow(() => saveReducedMotion(true, broken));
  assert.doesNotThrow(() => saveReducedMotion(false, broken));
  assert.equal(savedReducedMotion({ getItem: () => "false", setItem: () => {}, removeItem: () => {} }), false);
  assert.equal(savedReducedMotion({ getItem: () => "yes", setItem: () => {}, removeItem: () => {} }), false);
});
