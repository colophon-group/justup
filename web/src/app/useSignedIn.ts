// After a sign-in made here: carries out what the reader pressed before it, once, and confirms both in one message.
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { ApiClient } from '../api/client.ts';
import type { Session } from '../api/types.ts';
import type { FollowControl } from '../features/companies/useFollows.ts';
import type { RequestedCompanies } from '../features/companies/useRequestedCompanies.ts';
import { sameAddress } from '../shared/account.ts';
import type { MessageKey } from '../i18n/messages.ts';
import { useConfirmation } from '../shared/Confirmation.tsx';

/** What a signed-out reader pressed for one company. */
export interface SignInAction { kind: 'follow' | 'priority'; companyId: string; name: string }
/** Opens the sign-in dialog with a reason, and with what to carry out after it. */
export type AskToSignIn = (reason?: string, action?: SignInAction) => void;

interface Options {
  client: ApiClient;
  session: Session | null;
  asked: RefObject<SignInAction | null>;
  /**
   * The address a code entered here was sent to. Set it before closing the dialog and reading the session; the next
   * session clears it, a failed read does not. Only a session of that address counts as this sign-in; another tab
   * may have signed in someone else. `created`: the sign-in made the account, which the message says.
   */
  proved: RefObject<{ email: string; created: boolean; renewalStopped?: boolean } | null>;
  /** The page the reader is on. Leaving it gives the action up, as opening the dialog anew does. */
  place: string;
  follows: FollowControl;
  requests: RequestedCompanies;
}

export function useSignedIn({ client, session, asked, proved, place, follows, requests }: Options): void {
  const confirm = useConfirmation();
  const [arrival, setArrival] = useState<{ owner: string; created: boolean; renewalStopped: boolean; action: SignInAction | null } | null>(null);
  const owner = session?.user?.id ?? null, currentOwner = useRef(owner);
  currentOwner.current = owner;
  // Whether the action in hand was started. A render from before its answer must not act on it again.
  const started = useRef(false);

  useLayoutEffect(() => {
    asked.current = null;
    setArrival(current => current && { ...current, action: null });
  }, [asked, place]);
  useLayoutEffect(() => {
    const proof = proved.current, action = asked.current;
    proved.current = null;
    if (proof === null || !session?.user || !sameAddress(session.user.email, proof.email)) return;
    asked.current = null; started.current = false;
    setArrival({ owner: session.user.id, created: proof.created, renewalStopped: proof.renewalStopped === true, action });
  }, [asked, proved, session]);

  useEffect(() => {
    if (!arrival) return;
    if (owner !== arrival.owner) { setArrival(null); return; }
    if (started.current || client.isSessionSuspended()) return;
    const { action } = arrival;
    const say = (message: MessageKey, params: Record<string, string> = {}) => {
      if (arrival.renewalStopped) confirm('Plus is not renewed. You can resume it under Manage plan.', params, message);
      else confirm(message, params, arrival.created ? 'This address had no account, so we created a new one.' : null);
    };
    const signedIn = () => say('You’re signed in. Your edition is ready.');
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
        () => say('You’re signed in. You’re following {company}.', { company: action.name }));
      return;
    }
    // A priority request the reader makes meanwhile replaces the one that waits.
    if (action?.kind === 'priority' && requests.available && requests.pending === null) {
      if (requests.mode === 'request') {
        if (requests.refreshing || !requests.loaded && !requests.error) return; // The account's requests are still being read.
        settle(requests.items.get(action.companyId)?.priority === 'premium' ? Promise.resolve(true) : requests.prioritize(action.companyId),
          () => say('You’re signed in. Priority requested for {company}.', { company: action.name }));
        return;
      }
      say('You’re signed in. Your access does not include priority for companies.');
    } else signedIn();
    setArrival(null);
  }, [arrival, client, confirm, follows, owner, requests]);
}
