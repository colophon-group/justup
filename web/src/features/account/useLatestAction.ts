// Requests started from an account dialog. Only the latest one may change the
// dialog; cancelling, starting another or unmounting makes it stale.
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { ApiError, errorText } from '../../api/client.ts';

export interface Action { signal: AbortSignal; valid: () => boolean; finish: () => void }

export function useLatestAction() {
  const controller = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const cancel = useCallback(() => { controller.current?.abort(); controller.current = null; setBusy(false); }, []);
  const begin = useCallback((): Action => {
    controller.current?.abort();
    const abort = new AbortController(); controller.current = abort; setBusy(true);
    const valid = () => controller.current === abort && !abort.signal.aborted;
    return { signal: abort.signal, valid, finish: () => { if (valid()) setBusy(false); } };
  }, []);
  useLayoutEffect(() => () => { controller.current?.abort(); controller.current = null; }, []);
  return { busy, begin, cancel };
}

/** What a dialog says about its last request. `refused` marks the entered address or code as the problem. */
export interface ActionStatus { text: string; refused: boolean }
export const NO_STATUS: ActionStatus = { text: '', refused: false };
export const progress = (text: string): ActionStatus => ({ text, refused: false });

/** A refusal is ordinary use, so its message carries no request reference. */
export function codeStatus(error: unknown): ActionStatus {
  if (error instanceof ApiError && ['code_invalid', 'code_expired', 'email_invalid'].includes(error.code)) return { text: error.message, refused: true };
  if (error instanceof ApiError && error.code === 'rate_limit' && error.retryAfter && error.retryAfter <= 3600) return progress(`Too many tries. Try again in ${Math.ceil(error.retryAfter / 60)} min.`);
  return progress(errorText(error));
}
