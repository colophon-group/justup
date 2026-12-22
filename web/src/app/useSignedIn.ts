// After a sign-in made here: carries out what the reader pressed before it, once, and confirms both in one message.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { ApiClient } from '../api/client.ts';
import type { Session } from '../api/types.ts';
import type { FollowControl } from '../features/companies/useFollows.ts';
import type { RequestedCompanies } from '../features/companies/useRequestedCompanies.ts';
import { sameAddress } from '../shared/account.ts';
import { useConfirmation } from '../shared/Confirmation.tsx';

/** What a signed-out reader pressed for one company. */
export interface SignInAction { kind: 'follow' | 'priority'; companyId: string; name: string }
/** Opens the sign-in dialog with a reason, and with what to carry out after it. */
export type AskToSignIn = (reason?: string, action?: SignInAction) => void;
/** The action that opened the sign-in dialog, and the button it goes back to. Kept in this page's memory only. */
export interface AskedAction { action: SignInAction; button: Element | null }

interface Options {
  client: ApiClient;
  session: Session | null;
  asked: RefObject<AskedAction | null>;
  /** The page the reader is on. Leaving it gives the action up, as opening the dialog anew does. */
  place: string;
  follows: FollowControl;
  requests: RequestedCompanies;
}

/**
 * Returns `proveAddress(email)`: call it when a code sent to that address was entered here, before closing the
 * dialog and reading the session. Only a session of that address counts as this sign-in; another tab may have
 * signed in someone else.
 */
export function useSignedIn({ client, session, asked, place, follows, requests }: Options): (email: string) => void {
  const confirm = useConfirmation();
  const proved = useRef<string | null>(null);
  const [arrival, setArrival] = useState<{ owner: string; action: SignInAction | null } | null>(null);
  const owner = session?.user?.id ?? null, currentOwner = useRef(owner);
  currentOwner.current = owner;
  // Whether the action in hand was started. A render from before its answer must not act on it again.
  const started = useRef(false);

  useLayoutEffect(() => {
    asked.current = null;
    setArrival(current => current && { ...current, action: null });
  }, [asked, place]);
  useLayoutEffect(() => {
    const email = proved.current, before = asked.current;
    proved.current = null;
    if (email === null || !session?.user || !sameAddress(session.user.email, email)) return;
    asked.current = null; started.current = false;
    setArrival({ owner: session.user.id, action: before?.action ?? null });
    // The dialog could not give the focus back while the page behind it was hidden.
    if (before?.button instanceof HTMLElement && document.activeElement === document.body) before.button.focus({ preventScroll: true });
  }, [asked, session]);

  useEffect(() => {
    if (!arrival) return;
    if (owner !== arrival.owner) { setArrival(null); return; }
    if (started.current || client.isSessionSuspended()) return;
    const { action } = arrival;
    const signedIn = () => confirm('You’re signed in. Your edition is ready.');
    // A failure is told by the page's own notice, which stays until the reader acts on it.
    const settle = (change: Promise<boolean>, done: () => void) => {
      started.current = true;
      void change.then(confirmed => {
        if (currentOwner.current !== arrival.owner) return;
        // A session check cancelled the change. The account is read again after it, which shows whether anything is left to do.
        if (!confirmed && client.isSessionSuspended()) { started.current = false; return; }
        (confirmed ? done : signedIn)();
        setArrival(null);
      });
    };
    if (action?.kind === 'follow' && follows.available && !follows.error) {
      if (follows.disabled) return; // The account's follows are still being read.
      settle(follows.items.has(action.companyId) ? Promise.resolve(true) : follows.change(action.companyId, true),
        () => confirm('You’re signed in. You’re following {company}.', { company: action.name }));
      return;
    }
    // A priority request the reader makes meanwhile replaces the one that waits.
    if (action?.kind === 'priority' && requests.available && requests.pending === null) {
      if (requests.mode === 'request') {
        if (requests.refreshing || !requests.loaded && !requests.error) return; // The account's requests are still being read.
        settle(requests.items.get(action.companyId)?.priority === 'premium' ? Promise.resolve(true) : requests.prioritize(action.companyId),
          () => confirm('You’re signed in. Priority requested for {company}.', { company: action.name }));
        return;
      }
      confirm('You’re signed in. Your access does not include priority for companies.');
    } else signedIn();
    setArrival(null);
  }, [arrival, client, confirm, follows, owner, requests]);

  return useCallback((email: string) => { proved.current = email; }, []);
}
