// The Settings "Reduce motion" choice, kept in this browser. Without a saved choice the system preference applies.
const KEY = "justup.reduce-motion";
type Storage = Pick<globalThis.Storage, "getItem" | "setItem">;

// Reading localStorage itself can throw where the browser blocks storage.
export function savedReducedMotion(storage?: Storage): boolean | null {
  try {
    const value = (storage ?? globalThis.localStorage)?.getItem(KEY);
    return value === "true" ? true : value === "false" ? false : null;
  } catch { return null; }
}
export function saveReducedMotion(reduced: boolean, storage?: Storage): void {
  try { (storage ?? globalThis.localStorage)?.setItem(KEY, String(reduced)); } catch { /* The choice then lasts for this page only. */ }
}
/** A saved choice wins over the system preference. */
export function resolveReducedMotion(saved: boolean | null, system: boolean): boolean {
  return saved ?? system;
}
