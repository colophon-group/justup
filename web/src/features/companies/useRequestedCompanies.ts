// The signed-in account's accepted company requests, keyed by catalogue company, and the priority action.
import { useCallback, useEffect, useRef, useState } from 'react';
import { type ApiClient, errorText, isAbortError } from '../../api/client.ts';
import type { CompanyRequest, Session } from '../../api/types.ts';

export type RequestedCompany = Pick<CompanyRequest, 'priority' | 'createdAt'>;
export interface RequestedCompanies {
  /** Signed in with company requests: the Requested view and its count can be shown. */
  available: boolean;
  /** The server accepts a new priority request only with full access. */
  canPrioritize: boolean;
  items: ReadonlyMap<string, RequestedCompany>;
  /** The company whose priority request is in flight. */
  pending: string | null;
  error: string;
  prioritize: (companyId: string) => Promise<void>;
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

export function useRequestedCompanies(client: ApiClient, session: Session | null, active: boolean): RequestedCompanies {
  const owner = session?.user?.id ?? null;
  const available = !!owner && session?.capabilities.companyRequests === true;
  const [state, setState] = useState<{ owner: string; items: Map<string, RequestedCompany> } | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState('');
  const currentOwner = useRef(owner); currentOwner.current = owner;
  const inFlight = useRef<AbortController | null>(null);
  useEffect(() => {
    inFlight.current?.abort(); setPending(null); setError('');
    if (!available || !owner || !active) return;
    const controller = new AbortController();
    client.listCompanyRequests(controller.signal).then(items => {
      if (!controller.signal.aborted && currentOwner.current === owner) setState({ owner, items: accepted(items) });
    }).catch(() => { /* The rows stay usable; Requested ✓ appears once a list or a priority reply confirms it. */ });
    return () => controller.abort();
  }, [active, available, client, owner]);
  useEffect(() => () => inFlight.current?.abort(), []);
  const prioritize = useCallback(async (companyId: string) => {
    if (!available || !owner || inFlight.current) return;
    const controller = new AbortController(); inFlight.current = controller;
    setPending(companyId); setError('');
    try {
      const request = await client.prioritizeCompany(companyId, `priority-${crypto.randomUUID()}`, controller.signal);
      if (controller.signal.aborted || currentOwner.current !== owner) return;
      setState(previous => {
        const items = new Map(previous?.owner === owner ? previous.items : []);
        items.set(request.companyId ?? companyId, { priority: request.priority ?? 'premium', ...(request.createdAt ? { createdAt: request.createdAt } : {}) });
        return { owner, items };
      });
    } catch (failure) {
      if (!controller.signal.aborted && !isAbortError(failure)) setError(errorText(failure));
    } finally {
      if (inFlight.current === controller) { inFlight.current = null; setPending(null); }
    }
  }, [available, client, owner]);
  return {
    available,
    canPrioritize: available && session?.access.fullAccess === true,
    items: state?.owner === owner ? state.items : new Map(),
    pending, error, prioritize,
  };
}
