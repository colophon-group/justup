// Offers the reload that a page of another release needs. It never reloads by itself.
import { createContext, useContext, useState, useSyncExternalStore } from 'react';
import { useInterfaceLocale } from '../i18n/LocaleProvider.tsx';
import { release } from './release.ts';
const SAVE_TIMEOUT_MS = 5000;
/** Saves the reader's text and tells whether all of it is safe. */
export const KeepText = createContext<() => Promise<boolean>>(async () => true);
export const useOutdated = () => useSyncExternalStore(release.subscribe, () => release.outdated, () => false);
/** The sentence and its button. Place it in a live region, inside the dialog when one is open. */
export function ReleaseOffer() {
  const { t } = useInterfaceLocale(), keep = useContext(KeepText);
  const [state, setState] = useState<'offered' | 'saving' | 'unsaved'>('offered');
  async function reload() {
    if (state === 'saving') return;
    if (state === 'offered') {
      setState('saving');
      const kept = await Promise.race([keep(), new Promise<boolean>(resolve => { setTimeout(() => resolve(false), SAVE_TIMEOUT_MS); })]).catch(() => false);
      if (!kept) { setState('unsaved'); return; }
    }
    location.reload();
  }
  return <>
    <p>{t(state === 'unsaved' ? "Your unsent text may not be saved. Copy it before you reload." : "Justup was updated while this page was open, so please reload it.")}</p>
    {/* A disabled button would lose the focus while the text is saved. */}
    <button type="button" className="button outline" aria-disabled={state === 'saving' || undefined} onClick={() => void reload()}>{t("Reload")}</button>
  </>;
}
