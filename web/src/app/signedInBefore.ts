// Whether somebody has signed in with this browser, kept so that the page says "Sign in" instead of offering a free
// week again. A fixed value: no address, account or time. Signing out keeps it, deleting the account removes it. While Plus is not
// on sale nothing offers the week, and the browser keeps no mark.
const KEY = 'justup.signed-in-before', SIGNED_IN = 'true';
// While a deletion has no answer, for example because its dialog was closed: the next signed-out session settles it.
const DELETING = 'deletion-sent';
type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem' | 'removeItem'>;

// Reading localStorage itself can throw where the browser blocks storage; the page then makes the offer a new reader sees.
function use<T>(storage: Storage | undefined, action: (storage: Storage) => T): T | null {
  try { return action(storage ?? globalThis.localStorage); } catch { return null; }
}
export function signedInBefore(storage?: Storage): boolean {
  return use(storage, kept => [SIGNED_IN, DELETING].includes(kept.getItem(KEY) ?? '')) ?? false;
}
/** Called with every session the server confirms. */
export function sessionConfirmed(signedIn: boolean, plusOnSale: boolean, storage?: Storage): void {
  use(storage, kept => {
    if (!plusOnSale) { kept.removeItem(KEY); return; }
    const deleting = kept.getItem(KEY) === DELETING;
    if (signedIn && !deleting) kept.setItem(KEY, SIGNED_IN);
    if (!signedIn && deleting) kept.removeItem(KEY);
  });
}
/** Called when a deletion is sent, and with the server's answer once there is one. Without a mark it changes nothing. */
export function deletionChanged(state: 'sent' | 'refused' | 'deleted', storage?: Storage): void {
  use(storage, kept => {
    if (state === 'deleted') kept.removeItem(KEY);
    else if (kept.getItem(KEY) !== null) kept.setItem(KEY, state === 'sent' ? DELETING : SIGNED_IN);
  });
}
