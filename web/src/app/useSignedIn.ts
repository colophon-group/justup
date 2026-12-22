// Confirms a sign-in once the session it led to has been read.
import { useCallback, useLayoutEffect, useRef } from 'react';
import type { Session } from '../api/types.ts';
import { sameAddress } from '../shared/account.ts';
import { useConfirmation } from '../shared/Confirmation.tsx';

/**
 * Returns `proveAddress(email)`: call it when a code sent to that address was entered here, before reading the
 * session. Only a session of that address counts as this sign-in; another tab may have signed in someone else.
 */
export function useSignedIn(session: Session | null): (email: string) => void {
  const confirm = useConfirmation();
  const proved = useRef<string | null>(null);
  useLayoutEffect(() => {
    const email = proved.current;
    proved.current = null;
    if (email !== null && session?.user && sameAddress(session.user.email, email)) confirm('You’re signed in. Your edition is ready.');
  }, [session, confirm]);
  return useCallback((email: string) => { proved.current = email; }, []);
}
