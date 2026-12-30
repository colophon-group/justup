// The check that a person asks for a code, in the dialogs that request one. `area` is its place in the dialog.
import { useCallback, useEffect, useRef } from 'react';
import { type ApiClient, ApiError } from '../../api/client.ts';
import type { Session } from '../../api/types.ts';
import { useInterfaceLocale } from '../../i18n/LocaleProvider.tsx';
import { useDialogSuspended } from '../../shared/Dialog.tsx';
import { type ActionStatus, progress } from './codeStatus.ts';
import { checkPerson } from './turnstile.ts';

export function usePersonCheck(client: ApiClient, session: Session | null, setStatus: (status: ActionStatus) => void) {
  const { locale } = useInterfaceLocale();
  const suspended = useDialogSuspended();
  const area = useRef<HTMLDivElement>(null);
  // The check under way, and what continues it once the session is confirmed again.
  const checking = useRef<AbortSignal | null>(null), proceed = useRef<(() => void) | null>(null);
  const personCheck = session?.authentication.personCheck ?? null;
  useEffect(() => { if (!client.isSessionSuspended()) proceed.current?.(); }, [client, session, suspended]);

  /** Runs a check. Its token is returned when a request can be sent: not while the session is read again. */
  async function personToken(signal: AbortSignal) {
    const container = area.current;
    if (!personCheck || !container) throw new Error('No place for the person check.');
    checking.current = signal;
    try {
      const token = await checkPerson({ siteKey: personCheck.siteKey, action: personCheck.action, locale, container, signal,
        onQuestion: () => { setStatus(progress('Tick the box to get your code.')); container.scrollIntoView({ block: 'nearest' }); } });
      if (client.isSessionSuspended()) await new Promise<void>((resolve, reject) => {
        proceed.current = resolve; signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
      signal.throwIfAborted();
      return token;
    } finally { if (checking.current === signal) { checking.current = null; proceed.current = null; } }
  }
  /** Sends a request for a code, with the token of a finished check at once (`checkFirst`) or where the server wants one. */
  async function sendChecked<T>(send: (body: { personCheck?: string }) => Promise<T>, signal: AbortSignal, checkFirst = false): Promise<T> {
    const checked = async (): Promise<T> => {
      const token = await personToken(signal);
      setStatus(progress('Sending the code…'));
      return send({ personCheck: token });
    };
    if (checkFirst) return checked();
    try { return await send({}); }
    catch (error) {
      if (personCheck && error instanceof ApiError && error.code === 'person_check_required') return checked();
      throw error;
    }
  }
  /** The reader may be about to tick the box: a check goes on while the session is read again. */
  const checkUnderWay = useCallback(() => checking.current !== null && !checking.current.aborted, []);
  return { area, sendChecked, checkUnderWay };
}
