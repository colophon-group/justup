// The Settings "Reduce motion" flag, kept in this browser. It adds to the system preference and never turns it off.
const KEY = "justup.reduce-motion";
type Storage = Pick<globalThis.Storage, "getItem" | "setItem" | "removeItem">;

// Reading localStorage itself can throw where the browser blocks storage.
export function savedReducedMotion(storage?: Storage): boolean {
  try { return (storage ?? globalThis.localStorage)?.getItem(KEY) === "true"; } catch { return false; }
}
export function saveReducedMotion(reduced: boolean, storage?: Storage): void {
  try {
    const target = storage ?? globalThis.localStorage;
    if (reduced) target?.setItem(KEY, "true"); else target?.removeItem(KEY);
  } catch { /* The choice then lasts for this page only. */ }
}
/** Motion is reduced when the user asks for it or the system does. */
export function resolveReducedMotion(choice: boolean, system: boolean): boolean {
  return choice || system;
}
