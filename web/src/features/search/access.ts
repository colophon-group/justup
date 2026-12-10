// What the results panel shows about access: nothing with full access, the free-period notice during a
// free week or welcome month, and the access gate for everyone without full access.
import type { Session } from '../../api/types.ts';
import { accountPlan } from '../../shared/account.ts';

export type FeedAccess =
  | { kind: 'full' }
  | { kind: 'free-period'; legacy: boolean; until: string }
  | { kind: 'visitor' }
  | { kind: 'member'; freePeriodEnded: boolean };

export function feedAccess(session: Session | null): FeedAccess {
  const access = session?.access;
  if (access?.fullAccess) {
    const plan = accountPlan(access);
    return (plan === 'free-week' || plan === 'welcome-month') && access.until
      ? { kind: 'free-period', legacy: plan === 'welcome-month', until: access.until }
      : { kind: 'full' };
  }
  if (!session?.user) return { kind: 'visitor' };
  return { kind: 'member', freePeriodEnded: access?.kind === 'expired' };
}

/** The number of decorative ghost rows behind the gate: one per hidden match, at most four. */
export function ghostRows(hiddenCount: number): number {
  return Math.max(0, Math.min(4, Math.floor(hiddenCount)));
}
