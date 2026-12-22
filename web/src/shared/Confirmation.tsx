// One short message after an action the reader finished, such as signing out. It is not for errors or progress.
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { useInterfaceLocale } from '../i18n/LocaleProvider.tsx';
import type { MessageKey } from '../i18n/messages.ts';

const VISIBLE_MS = 3300;
const ConfirmationContext = createContext<(message: MessageKey, params?: Record<string, string>) => void>(() => {});

/**
 * Returns `confirm(message, params)`. Call it once the server has acknowledged the action, and close any open dialog
 * first: a modal dialog covers the message and hides it from assistive technology. The message outlives the caller.
 */
export const useConfirmation = () => useContext(ConfirmationContext);

export function ConfirmationProvider({ children }: { children: ReactNode }) {
  const { t } = useInterfaceLocale();
  const [shown, setShown] = useState<{ message: MessageKey; params: Record<string, string>; sequence: number } | null>(null);
  const confirm = useCallback((message: MessageKey, params: Record<string, string> = {}) => setShown(previous => ({ message, params, sequence: (previous?.sequence ?? 0) + 1 })), []);
  useEffect(() => {
    if (!shown) return;
    const timer = setTimeout(() => setShown(null), VISIBLE_MS);
    return () => clearTimeout(timer);
  }, [shown]);
  return <ConfirmationContext.Provider value={confirm}>
    {children}
    {/* The live region stays in the page while empty; screen readers announce what is added to it. */}
    <div id="confirmation" role="status">{shown ? <p key={shown.sequence} className="confirmation">{t(shown.message, shown.params)}</p> : null}</div>
  </ConfirmationContext.Provider>;
}
