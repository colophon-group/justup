// Whether a dialog is at its code step: a code was sent from here or, after a
// reload, the session says this browser still waits for one. The step ends with
// the code's ten minutes, also on a page that stays open.
import { useEffect, useMemo, useRef, useState } from 'react';
import type { DeletionCodeTarget, Session } from '../../api/types.ts';

const CODE_LIFETIME_MS = 600_000;

export function useCodeStep(session: Session | null, purpose: 'sign_in' | 'delete_account' | 'change_address', onExpired: () => void) {
  const [sent, setSent] = useState<{ to: string | null; target?: DeletionCodeTarget; until: number } | null>(null);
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
  const waitingTarget: DeletionCodeTarget | null = waiting?.purpose === 'delete_account' ? (waiting.target ?? 'current') : null;
  return {
    /** Whether a code is currently awaited (even when its address is withheld, as for a previous-mailbox deletion code). */
    active: sent !== null || waiting !== null,
    /** The address the code went to, shortened after a reload; null when no code is awaited or the address is withheld. */
    address: sent ? sent.to : waiting?.email ?? null,
    /** The whole address, known only to the page that asked. */
    fullAddress: sent?.to ?? null,
    /** For deletion codes, which mailbox the code went to. */
    target: sent?.target ?? waitingTarget,
    start: (to: string | null, target?: DeletionCodeTarget) => setSent({ to, ...(target ? { target } : {}), until: Date.now() + CODE_LIFETIME_MS }),
    reset: () => setSent(null),
  };
}
