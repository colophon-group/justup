// Bounded lifecycle signals and server-clock deadlines. No identity or query leaves this page.
import type { Session } from '../api/types.ts';
import { sessionOwner } from '../api/sessionOwner.ts';
import { sameAddress } from '../shared/account.ts';

export const SESSION_CHANNEL = 'justup-session';
export const SESSION_INVALIDATED = 'invalidate';
const MAX_TIMER = 2_147_483_647;

export function sessionDeadlineRemaining(session: Session, requestStarted: number, now: number): number | null {
  const serverNow = session.serverTime ? Date.parse(session.serverTime) + Math.max(0, now - requestStarted) : now;
  const candidates = [session.user ? session.expiresAt : session.visitor?.expiresAt, session.access.fullAccess ? session.access.until : null]
    .filter((value): value is string => typeof value === 'string').map(value => Date.parse(value));
  if (!candidates.length) return null;
  return Math.min(...candidates) - serverNow;
}

export function nextSessionDeadline(session: Session, requestStarted: number, now: number): number | null {
  const remaining = sessionDeadlineRemaining(session, requestStarted, now);
  return remaining === null ? null : Math.min(MAX_TIMER, Math.max(0, remaining));
}

export function expiredSessionSnapshot(session: Session, requestStarted = Date.now(), now = Date.now()): boolean {
  const at = session.serverTime ? Date.parse(session.serverTime) + Math.max(0, now - requestStarted) : now;
  return Boolean(session.user && session.expiresAt && Date.parse(session.expiresAt) <= at
    || session.visitor && Date.parse(session.visitor.expiresAt) <= at
    || session.access.fullAccess && session.access.until && Date.parse(session.access.until) <= at);
}

/** Whether a signed-in session ran out, rather than being ended by a sign-out. Both times come from the server. */
export function accountSessionExpired(previous: Session | null, next: Session): boolean {
  return Boolean(previous?.user && !next.user && previous.expiresAt
    && Date.parse(previous.expiresAt) <= (next.serverTime ? Date.parse(next.serverTime) : Date.now()));
}

export function confirmsCredentialRecovery(session: Session, attemptedEmail: string | undefined, previous: Session | null = null): boolean {
  return Boolean(attemptedEmail && session.user && sameAddress(session.user.email, attemptedEmail)
    && (previous?.user?.id !== session.user?.id || previous?.csrfToken !== session.csrfToken));
}

export function keepsOwnedVisitorEditor(session: Session | null, expectedReclamation: boolean, ownershipUncertain: boolean): boolean {
  return Boolean(expectedReclamation && session && !session.user && session.capabilities.visitorSearch && !ownershipUncertain);
}

/** Whether the visitor on the page was retired and nobody took their place, as this page's own deletion can cause. */
export function retiredVisitor(previous: Session | null, next: Session): boolean {
  return Boolean(previous && !previous.user && !next.user && next.visitor === null);
}

/**
 * What the page does with the previous session's content until a session read succeeds.
 * `open`: usable. `inert`: visible, but nothing on it can act. `hidden`: not shown either, because the content
 * may belong to someone else or its session or access has ended.
 */
/** Whether a session read beside the page would show the reader something else: another owner, access or offer. */
export function sessionOfferChanged(previous: Session, next: Session): boolean {
  const shown = (session: Session) => JSON.stringify([sessionOwner(session), session.access, session.plusOnSale]);
  return shown(previous) !== shown(next);
}

export type SessionBarrier = 'open' | 'inert' | 'hidden';
export function sessionBarrier(previous: Session | null, { keepEditor, ownerInDoubt, requestStarted, now }: {
  keepEditor: boolean; ownerInDoubt: boolean; requestStarted: number; now: number;
}): SessionBarrier {
  if (!previous || keepEditor) return 'open';
  return ownerInDoubt || (sessionDeadlineRemaining(previous, requestStarted, now) ?? Infinity) <= 0 ? 'hidden' : 'inert';
}

export function openSessionSignals(invalidate: () => void): { notify: () => void; close: () => void } {
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const channel = new BroadcastChannel(SESSION_CHANNEL);
      channel.onmessage = event => { if (event.data === SESSION_INVALIDATED) invalidate(); };
      return { notify: () => { try { channel.postMessage(SESSION_INVALIDATED); } catch { /* Resume remains available if the browser closes its channel. */ } }, close: () => channel.close() };
    }
  } catch { /* Browser policy can disable cross-tab channels; use the fixed storage hint. */ }
  const key = 'justup-session-invalidation';
  const receive = (event: StorageEvent) => { if (event.key === key && event.newValue === SESSION_INVALIDATED) invalidate(); };
  window.addEventListener('storage', receive);
  return {
    notify: () => { try { localStorage.setItem(key, SESSION_INVALIDATED); localStorage.removeItem(key); } catch { /* Resume still revalidates when browser storage is unavailable. */ } },
    close: () => window.removeEventListener('storage', receive),
  };
}
