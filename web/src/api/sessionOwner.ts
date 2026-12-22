// Whose data a page holds, in memory only; never send it through cross-tab messages or browser storage.
import type { Session } from './types.ts';

/** The account or visitor of a session. The request token is no part of it: a signed-out reader gets a new one every hour. */
export function sessionOwner(session: Session | null): string | null {
  if (!session) return null;
  if (session.user) return `account:${session.user.id}`;
  return session.visitor ? `visitor:${session.visitor.id}` : 'public';
}

/**
 * Whether a newly read session belongs to the reader this page was made for, so that text, results and position stay.
 * `inDoubt`: the account may have changed in between, for example in another tab.
 */
export function sameReader(previous: Session | null, next: Session, inDoubt = false): boolean {
  if (!previous) return false;
  if (previous.user || next.user || previous.visitor) return sessionOwner(previous) === sessionOwner(next);
  // Nothing names a signed-out reader before their workspace starts, which any tab can do. If someone may have
  // signed in and out in between, only an unchanged token shows that nobody did.
  return !inDoubt || previous.csrfToken === next.csrfToken;
}
