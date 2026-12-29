// The signed-in account's accepted company requests, keyed by catalogue company, and the priority action.
import { useCallback, useEffect, useRef, useState } from 'react';
import { type ApiClient, errorText, isAbortError } from '../../api/client.ts';
import type { CompanyRequest, Session } from '../../api/types.ts';

export type RequestedCompany = Pick<CompanyRequest, 'priority' | 'createdAt'>;
/** What pressing "Prioritize" does: ask to sign in, open the plans, or ask the server for priority. */
export type PriorityMode = 'sign-in' | 'plans' | 'request';
export interface RequestedCompanies {
  /** Signed in with company requests: the Requested view and its count can be shown. */
  available: boolean;
  /** The server accepts a new priority request only with full access. Null where pressing would do nothing real. */
  mode: PriorityMode | null;
  items: ReadonlyMap<string, RequestedCompany>;
  /** False until the account's request list has been read; then `items` is the whole list. */
  loaded: boolean;
  /** Changes whenever the request list is read again or a priority request is confirmed. */
  generation: number;
  /** The request list is being read, or will be once the session is confirmed and a page shows the requests. Until then `items` may be out of date. */
  refreshing: boolean;
  /** The company whose priority request is in flight. */
  pending: string | null;
  error: string;
  /** Resolves true only when the server recorded the priority request. */
  prioritize: (companyId: string) => Promise<boolean>;
}

function accepted(items: readonly CompanyRequest[]): Map<string, RequestedCompany> {
  const result = new Map<string, RequestedCompany>();
  for (const item of items) {
    if (item.status !== 'accepted' || !item.companyId) continue;
    const known = result.get(item.companyId);
    // A company requested twice shows its strongest grant and its first request day.
    const priority = known?.priority === 'premium' ? 'premium' : item.priority ?? known?.priority;
    const createdAt = [known?.createdAt, item.createdAt].filter((value): value is string => !!value).sort()[0];
    result.set(item.companyId, { ...(priority ? { priority } : {}), ...(createdAt ? { createdAt } : {}) });
  }
  return result;
}

/**
 * `view` names the page that shows the requests, null when none does; each new one reads the list again.
 * `onAccepted` runs after a confirmed priority request: the server follows the company as it accepts it.
 */
export function useRequestedCompanies(client: ApiClient, session: Session | null, view: string | null, onAccepted?: () => void): RequestedCompanies {
  const owner = session?.user?.id ?? null;
  const available = !!owner && session?.capabilities.companyRequests === true;
  const [state, setState] = useState<{ owner: string; items: Map<string, RequestedCompany>; listed: boolean; generation: number } | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const currentOwner = useRef(owner); currentOwner.current = owner;
  const inFlight = useRef<AbortController | null>(null), reading = useRef<AbortController | null>(null);
  // A session check cancels a read or a priority request under way, and the server may have recorded the request.
  // The list is read again once the session is confirmed.
  const interrupted = useRef(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const stop = client.onSessionSuspended(() => {
      if (!reading.current && !inFlight.current) return;
      reading.current?.abort(); reading.current = null;
      interrupted.current = true; setRefreshing(true);
    });
    const resume = client.onSessionResumed(() => { if (interrupted.current) setAttempt(value => value + 1); });
    return () => { stop(); resume(); };
  }, [client]);
  useEffect(() => {
    setError(''); interrupted.current = false;
    if (!available || !owner) { setRefreshing(false); return; }
    setRefreshing(true);
    if (view === null) return;
    if (client.isSessionSuspended()) { interrupted.current = true; return; }
    const controller = new AbortController(); reading.current = controller;
    client.listCompanyRequests(controller.signal).then(items => {
      if (!controller.signal.aborted && currentOwner.current === owner) setState(previous => ({ owner, items: accepted(items), listed: true, generation: (previous?.generation ?? 0) + 1 }));
    }).catch(failure => {
      if (!controller.signal.aborted && !isAbortError(failure)) setError('Company requests are unavailable right now. Please try again later.');
    }).finally(() => { if (!controller.signal.aborted) { reading.current = null; setRefreshing(false); } });
    return () => { controller.abort(); if (reading.current === controller) reading.current = null; };
  }, [view, available, client, owner, attempt]);
  // A priority request under way outlasts a change of the page, but not of the reader.
  useEffect(() => () => inFlight.current?.abort(), [client, owner, available]);
  const prioritize = useCallback(async (companyId: string): Promise<boolean> => {
    if (!available || !owner || inFlight.current) return false;
    const controller = new AbortController(); inFlight.current = controller;
    setPending(companyId); setError('');
    try {
      const request = await client.prioritizeCompany(companyId, `priority-${crypto.randomUUID()}`, controller.signal);
      if (controller.signal.aborted || currentOwner.current !== owner) return false;
      setState(previous => {
        const mine = previous?.owner === owner ? previous : null;
        const items = new Map(mine?.items ?? []);
        items.set(request.companyId ?? companyId, { priority: request.priority ?? 'premium', ...(request.createdAt ? { createdAt: request.createdAt } : {}) });
        return { owner, items, listed: mine?.listed ?? false, generation: (previous?.generation ?? 0) + 1 };
      });
      // A list on its way may have left the server before this request reached it.
      if (reading.current) setAttempt(value => value + 1);
      onAccepted?.();
      return true;
    } catch (failure) {
      if (!controller.signal.aborted && !isAbortError(failure)) setError(errorText(failure));
      return false;
    } finally {
      if (inFlight.current === controller) { inFlight.current = null; setPending(null); }
    }
  }, [available, client, onAccepted, owner]);
  const mine = state?.owner === owner ? state : null;
  return {
    available,
    mode: !owner ? 'sign-in' : !session?.access.fullAccess ? (session?.plusOnSale ? 'plans' : null) : available ? 'request' : null,
    items: mine?.items ?? new Map(), loaded: mine?.listed === true, generation: mine?.generation ?? 0, refreshing,
    pending, error, prioritize,
  };
}
