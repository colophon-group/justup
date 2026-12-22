// Requests started from an account dialog. Only the latest one may change the
// dialog; cancelling, starting another or unmounting makes it stale.
import { useCallback, useLayoutEffect, useRef, useState } from 'react';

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
