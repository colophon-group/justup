// The Reduce motion choice survives a reload and is not undone by the system preference.
import test from "node:test";
import assert from "node:assert/strict";
import { resolveReducedMotion, savedReducedMotion, saveReducedMotion } from "./motionPreference.ts";

const memory = () => { const values = new Map<string, string>(); return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); } }; };

test("a saved choice wins over the system preference, which only sets the default", () => {
  const storage = memory();
  assert.equal(savedReducedMotion(storage), null);
  assert.equal(resolveReducedMotion(savedReducedMotion(storage), true), true);
  assert.equal(resolveReducedMotion(savedReducedMotion(storage), false), false);
  saveReducedMotion(true, storage);
  assert.equal(resolveReducedMotion(savedReducedMotion(storage), false), true);
  saveReducedMotion(false, storage);
  assert.equal(resolveReducedMotion(savedReducedMotion(storage), true), false);
});
test("unreadable or unknown stored values fall back to the system preference", () => {
  const broken = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } };
  assert.equal(savedReducedMotion(broken), null);
  assert.doesNotThrow(() => saveReducedMotion(true, broken));
  assert.equal(savedReducedMotion({ getItem: () => "yes", setItem: () => {} }), null);
});
