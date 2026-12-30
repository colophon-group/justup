// One short message after an action the reader finished, such as signing out. It is not for errors or progress.
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { useInterfaceLocale } from '../i18n/LocaleProvider.tsx';
import type { MessageKey } from '../i18n/messages.ts';

const VISIBLE_MS = 3300;
const ConfirmationContext = createContext<(message: MessageKey, params?: Record<string, string>, first?: MessageKey | null) => void>(() => {});

/**
 * Returns `confirm(message, params, first)`; `first` is a sentence to say before the message. Call it once the server has acknowledged the action, and close any open dialog
 * first: a modal dialog covers the message and hides it from assistive technology. The message outlives the caller.
 */
export const useConfirmation = () => useContext(ConfirmationContext);

export function ConfirmationProvider({ children }: { children: ReactNode }) {
  const { t } = useInterfaceLocale();
  const [shown, setShown] = useState<{ message: MessageKey; params: Record<string, string>; first: MessageKey | null; sequence: number } | null>(null);
  const confirm = useCallback((message: MessageKey, params: Record<string, string> = {}, first: MessageKey | null = null) => setShown(previous => ({ message, params, first, sequence: (previous?.sequence ?? 0) + 1 })), []);
  useEffect(() => {
    if (!shown) return;
    const timer = setTimeout(() => setShown(null), shown.first ? 2 * VISIBLE_MS : VISIBLE_MS);
    return () => clearTimeout(timer);
  }, [shown]);
  return <ConfirmationContext.Provider value={confirm}>
    {children}
    {/* The live region stays in the page while empty; screen readers announce what is added to it. */}
    <div id="confirmation" role="status">{shown ? <p key={shown.sequence} className="confirmation">{shown.first ? `${t(shown.first, shown.params)} ` : null}{t(shown.message, shown.params)}</p> : null}</div>
  </ConfirmationContext.Provider>;
}
