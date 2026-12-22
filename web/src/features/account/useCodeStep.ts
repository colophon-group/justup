// Whether a dialog is at its code step: a code was sent from here or, after a
// reload, the session says this browser still waits for one. The step ends with
// the code's ten minutes, also on a page that stays open.
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Session } from '../../api/types.ts';

const CODE_LIFETIME_MS = 600_000;

export function useCodeStep(session: Session | null, purpose: 'sign_in' | 'delete_account', onExpired: () => void) {
  const [sent, setSent] = useState<{ to: string; until: number } | null>(null);
  const [ended, setEnded] = useState<string | null>(null);
  const pending = session?.authentication.pendingCode;
  const waiting = pending?.purpose === purpose && pending.expiresAt !== ended ? pending : null;
  // The server's clock decides how long a code from the session has left.
  const waitingUntil = useMemo(() => waiting ? Date.now() + Date.parse(waiting.expiresAt) - (session?.serverTime ? Date.parse(session.serverTime) : Date.now()) : null, [session, waiting]);
  const until = sent?.until ?? waitingUntil, expired = useRef(onExpired);
  expired.current = onExpired;
  useEffect(() => {
    if (until === null) return;
    const timer = setTimeout(() => { setSent(null); setEnded(pending?.expiresAt ?? null); expired.current(); }, Math.min(CODE_LIFETIME_MS, Math.max(0, until - Date.now())));
    return () => clearTimeout(timer);
  }, [until, pending?.expiresAt]);
  return {
    /** The address the code went to, shortened after a reload; null when no code is awaited. */
    address: sent?.to ?? waiting?.email ?? null,
    /** The whole address, known only to the page that asked. */
    fullAddress: sent?.to ?? null,
    start: (to: string) => setSent({ to, until: Date.now() + CODE_LIFETIME_MS }),
    reset: () => setSent(null),
  };
}
