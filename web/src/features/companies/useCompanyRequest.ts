// Keep task identity and idempotency together so a pending lookup can resume safely.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { type ApiClient, errorText, isAbortError } from '../../api/client';
import { pollTask, TaskFailure } from '../../api/tasks';
import type { CompanyRequest, RequestSubmission } from '../../api/types';

interface PendingLookup { input: string; scope: string | null; key: string; submission?: RequestSubmission }
export function useCompanyRequest(client: ApiClient, active: boolean, accountEpoch: number, onAccepted?: () => void) {
  const [request, setRequest] = useState<CompanyRequest | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);
  const controller = useRef<AbortController | null>(null);
  const pending = useRef<PendingLookup | null>(null);
  const acceptance = useRef<{ requestId: string; preview: number; key: string } | null>(null);
  // A lookup is under way: set until it settles, so one interrupted by leaving the page resumes on return.
  const lookingUp = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; generation.current++; controller.current?.abort(); }; }, []);
  useLayoutEffect(() => {
    generation.current++; controller.current?.abort(); pending.current = null; acceptance.current = null; lookingUp.current = false;
    setRequest(null); setError(''); setBusy(false);
  }, [accountEpoch]);
  useEffect(() => {
    if (active) {
      if (lookingUp.current && pending.current) void resolveLookup(pending.current.input, pending.current.scope);
      // A lookup that did not settle here may have ended on the server meanwhile.
      else if (request?.status === 'pending') void refresh();
      return;
    }
    generation.current++; controller.current?.abort();
    if (!lookingUp.current) setBusy(false);
    // A finished request is over once its ending is left; the updates list keeps it.
    setRequest(current => current?.status === 'accepted' ? null : current);
  }, [active]);
  function begin() {
    controller.current?.abort();
    const abort = new AbortController(); controller.current = abort;
    lookingUp.current = false;
    const id = ++generation.current; setBusy(true); setError('');
    return { abort, valid: () => mounted.current && id === generation.current && !abort.signal.aborted };
  }
  const showRequest = (next: CompanyRequest) => {
    setRequest(next);
    // Accepted requests may automatically follow a company. Read the shared
    // canonical follow snapshot after this owned acknowledgement/recovery.
    if (next.status === 'accepted') onAccepted?.();
  };
  async function resolveLookup(input: string, scope: string | null = null) {
    if (!input.trim()) return;
    const operation = begin();
    lookingUp.current = true;
    if (pending.current?.input !== input || pending.current.scope !== scope)
      pending.current = { input, scope, key: crypto.randomUUID() };
    const lookup = pending.current;
    try {
      const submission = lookup.submission ?? await client.createCompanyRequest({ input, ...(scope === null ? {} : { scope }), requestKey: lookup.key }, operation.abort.signal);
      if (!operation.valid()) return;
      lookup.submission = submission; showRequest(submission.request);
      if (!submission.task) { pending.current = null; return; }
      const result = await pollTask(client, submission.task.id, operation.abort.signal);
      if (!operation.valid()) return;
      if (!('request' in result)) throw new Error('The company check returned an unexpected result. Please try another lead.');
      showRequest(result.request); pending.current = null;
    } catch (failure) {
      if (!operation.valid() || isAbortError(failure)) return;
      if (failure instanceof TaskFailure) {
        // The lookup is over, also for a reader who leaves while its outcome is read: nothing is left to resume.
        pending.current = null; lookingUp.current = false;
        // A failed lookup leaves its request unresolved with a reason the page words; show that instead of the task error.
        const settled = lookup.submission ? await settledRequest(lookup.submission.request.id, operation.abort.signal) : null;
        if (!operation.valid()) return;
        if (settled) { showRequest(settled); return; }
      }
      setError(errorText(failure));
    } finally { if (operation.valid()) { lookingUp.current = false; setBusy(false); } }
  }
  async function settledRequest(id: string, signal: AbortSignal): Promise<CompanyRequest | null> {
    try {
      const updated = (await client.listCompanyRequests(signal)).find(item => item.id === id);
      return updated && updated.status !== 'pending' ? updated : null;
    } catch { return null; }
  }
  async function refresh() {
    if (pending.current) { await resolveLookup(pending.current.input, pending.current.scope); return; }
    if (!request) return;
    const current = request, operation = begin();
    try {
      const items = await client.listCompanyRequests(operation.abort.signal);
      if (!operation.valid()) return;
      const updated = items.find(item => item.id === current.id);
      if (!updated) throw new Error('This request is no longer available.');
      showRequest(updated);
    } catch (failure) { if (operation.valid() && !isAbortError(failure)) setError(errorText(failure)); }
    finally { if (operation.valid()) setBusy(false); }
  }
  async function accept() {
    if (!request?.candidate || request.previewRevision === null) return;
    const current = request, preview = request.previewRevision, candidate = request.candidate, operation = begin();
    if (acceptance.current?.requestId !== current.id || acceptance.current.preview !== preview) acceptance.current = { requestId: current.id, preview, key: crypto.randomUUID() };
    try {
      const result = await client.acceptCompanyRequest(current.id, { candidateId: candidate.id, previewRevision: preview }, acceptance.current.key, operation.abort.signal);
      if (operation.valid()) { showRequest(result); pending.current = null; }
    } catch (failure) { if (operation.valid() && !isAbortError(failure)) setError(errorText(failure)); }
    finally { if (operation.valid()) setBusy(false); }
  }
  const reset = useCallback(() => {
    generation.current++; controller.current?.abort(); pending.current = null; acceptance.current = null; lookingUp.current = false;
    setRequest(null); setError(''); setBusy(false);
  }, []);
  async function reject() {
    if (!request) { reset(); return; }
    const operation = begin();
    try { await client.deleteCompanyRequest(request.id, operation.abort.signal); if (operation.valid()) reset(); }
    catch (failure) { if (operation.valid() && !isAbortError(failure)) setError(errorText(failure)); }
    finally { if (operation.valid()) setBusy(false); }
  }
  /** Leaves a company the catalogue already has: nothing was requested, so its lookup is not kept. */
  function discard() {
    if (request) void client.deleteCompanyRequest(request.id).catch(() => { /* An unconfirmed lookup is shown nowhere. */ });
    reset();
  }
  return { request, error, busy, resolveLookup, refresh, accept, reject, discard, reset };
}
