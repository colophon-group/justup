// After a sign-in made here: carries out what the reader pressed before it, once, and confirms both in one message.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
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
  session: Session | null;
  asked: RefObject<AskedAction | null>;
  signInOpen: boolean;
  /** The page the reader is on. Leaving it gives the action up, as closing the dialog does. */
  place: string;
  follows: FollowControl;
  requests: RequestedCompanies;
}

/**
 * Returns `proveAddress(email)`: call it when a code sent to that address was entered here, before closing the
 * dialog and reading the session. Only a session of that address counts as this sign-in; another tab may have
 * signed in someone else.
 */
export function useSignedIn({ session, asked, signInOpen, place, follows, requests }: Options): (email: string) => void {
  const confirm = useConfirmation();
  const proved = useRef<string | null>(null);
  const [arrival, setArrival] = useState<{ owner: string; action: SignInAction | null } | null>(null);
  const owner = session?.user?.id ?? null, currentOwner = useRef(owner);
  currentOwner.current = owner;

  useLayoutEffect(() => {
    asked.current = null;
    setArrival(current => current && { ...current, action: null });
  }, [asked, place]);
  useLayoutEffect(() => {
    const email = proved.current, before = asked.current;
    proved.current = null;
    if (email === null || !session?.user || !sameAddress(session.user.email, email)) return;
    asked.current = null;
    setArrival({ owner: session.user.id, action: before?.action ?? null });
    // The dialog could not give the focus back while the page behind it was hidden.
    if (before?.button instanceof HTMLElement && document.activeElement === document.body) before.button.focus({ preventScroll: true });
  }, [asked, session]);
  useLayoutEffect(() => { if (!signInOpen && proved.current === null) asked.current = null; }, [asked, signInOpen, session]);

  useEffect(() => {
    if (!arrival) return;
    const { action } = arrival;
    const signedIn = () => confirm('You’re signed in. Your edition is ready.');
    // A failure is told by the page's own notice, which stays until the reader acts on it.
    const settle = (change: Promise<boolean>, done: () => void) => {
      void change.then(confirmed => { if (currentOwner.current === arrival.owner) (confirmed ? done : signedIn)(); });
    };
    if (owner === arrival.owner) {
      if (action?.kind === 'follow' && follows.available && !follows.error) {
        if (follows.disabled) return; // The account's follows are still being read.
        settle(follows.items.has(action.companyId) ? Promise.resolve(true) : follows.change(action.companyId, true),
          () => confirm('You’re signed in. You’re following {company}.', { company: action.name }));
      } else if (action?.kind === 'priority' && requests.available) {
        if (requests.mode !== 'request') confirm('You’re signed in. Your access does not include priority for companies.');
        else {
          if (requests.refreshing || !requests.loaded && !requests.error) return; // The account's requests are still being read.
          settle(requests.items.get(action.companyId)?.priority === 'premium' ? Promise.resolve(true) : requests.prioritize(action.companyId),
            () => confirm('You’re signed in. Priority requested for {company}.', { company: action.name }));
        }
      } else signedIn();
    }
    setArrival(null);
  }, [arrival, confirm, follows, owner, requests]);

  return useCallback((email: string) => { proved.current = email; }, []);
}
