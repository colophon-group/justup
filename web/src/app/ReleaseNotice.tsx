// Offers the reload that a page of another release needs. It never reloads by itself.
import { useState, useSyncExternalStore } from 'react';
import { useInterfaceLocale } from '../i18n/LocaleProvider.tsx';
import { release } from '../shared/release.ts';
const SAVE_TIMEOUT_MS = 5000;
/** `keep` saves the reader's text and tells whether all of it is safe. */
export function ReleaseNotice({ keep }: { keep: () => Promise<boolean> }) {
  const { t } = useInterfaceLocale();
  const outdated = useSyncExternalStore(release.subscribe, () => release.outdated, () => false);
  const [state, setState] = useState<'offered' | 'saving' | 'unsaved'>('offered');
  async function reload() {
    if (state === 'offered') {
      setState('saving');
      const kept = await Promise.race([keep(), new Promise<boolean>(resolve => { setTimeout(() => resolve(false), SAVE_TIMEOUT_MS); })]).catch(() => false);
      if (!kept) { setState('unsaved'); return; }
    }
    location.reload();
  }
  return <div id="release-notice" className="release-notice" role="status">{outdated ? <div className="service-notice">
    <p>{t(state === 'unsaved' ? "Your unsent text may not be saved. Copy it before you reload." : "Justup was updated while this page was open, so please reload it.")}</p>
    <button className="button outline" disabled={state === 'saving'} onClick={() => void reload()}>{t("Reload")}</button>
  </div> : null}</div>;
}
