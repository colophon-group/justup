// Offers the reload that a page of another release needs, on the page and in an open dialog. It never reloads by itself.
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useInterfaceLocale } from '../i18n/LocaleProvider.tsx';
import { release } from './release.ts';
const SAVE_TIMEOUT_MS = 5000, RECHECK_MS = 1000, GAP_PX = 24;

/** What a reload would lose: texts this reader may see, and whether there is more that cannot be shown. */
export interface Unsaved { texts: string[]; more: boolean }
export interface PageEntries { save: () => Promise<unknown>; unsaved: () => Unsaved }
export const PageEntriesContext = createContext<PageEntries>({ save: async () => {}, unsaved: () => ({ texts: [], more: false }) });

const choices = new Set<object>();
export const hasUnsavedChoices = () => choices.size > 0;
/** Marks choices that exist only in this page. They have no text to copy. */
export function useUnsavedChoices(unsaved: boolean): void {
  useEffect(() => {
    if (!unsaved) return;
    const mark = {}; choices.add(mark);
    return () => { choices.delete(mark); };
  }, [unsaved]);
}
const lost = (entries: PageEntries): Unsaved | null => { const now = entries.unsaved(); return now.texts.length || now.more ? now : null; };

export function ReleaseNotice({ id }: { id?: string }) {
  const { t } = useInterfaceLocale(), entries = useContext(PageEntriesContext), box = useRef<HTMLDivElement>(null);
  const outdated = useSyncExternalStore(release.subscribe, () => release.outdated, () => false);
  const [saving, setSaving] = useState(false), [unsaved, setUnsaved] = useState<Unsaved | null>(null), warned = unsaved !== null;
  // The text may be saved after all, change, or stop being this reader's to see.
  useLayoutEffect(() => {
    if (!warned) return;
    const check = () => setUnsaved(shown => { const now = lost(entries); return JSON.stringify(now) === JSON.stringify(shown) ? shown : now; });
    check(); const timer = setInterval(check, RECHECK_MS);
    return () => clearInterval(timer);
  }, [warned, entries]);
  // Where the notice stays in view, what is scrolled to or focused stops short of it.
  useLayoutEffect(() => {
    const node = box.current; if (!outdated || !node) return;
    const dialog = node.closest('dialog'), sticky = dialog ? node : node.parentElement ?? node;
    const scroller = dialog ?? document.documentElement, side = dialog ? 'scrollPaddingBottom' : 'scrollPaddingTop';
    const observer = new ResizeObserver(() => { scroller.style[side] = getComputedStyle(sticky).position === 'sticky' ? `${sticky.offsetHeight + GAP_PX}px` : ''; });
    observer.observe(sticky);
    return () => { observer.disconnect(); scroller.style[side] = ''; };
  }, [outdated]);
  async function reload() {
    if (saving) return;
    if (!warned) {
      setSaving(true);
      await Promise.race([entries.save(), new Promise(resolve => { setTimeout(resolve, SAVE_TIMEOUT_MS); })]).catch(() => {});
      setSaving(false);
      const now = lost(entries); if (now) { setUnsaved(now); return; }
    }
    location.reload();
  }
  return <div ref={box} id={id} className={outdated ? 'release-notice service-notice' : undefined}>
    <div aria-live="polite">{outdated ? <p>{!unsaved ? t("Justup was updated while this page was open, so please reload it.") : [
      t("Justup was updated while this page was open."),
      unsaved.texts.length ? t("The text below may not be saved. Copy it before you reload.") : null,
      unsaved.more ? t("Text or choices that are not saved may be lost when you reload.") : null,
    ].filter(Boolean).join(' ')}</p> : null}</div>
    {unsaved?.texts.length ? <textarea readOnly rows={3} aria-label={t("Your unsaved text")} value={unsaved.texts.join('\n\n')} /> : null}
    {/* A disabled button would lose the focus while the text is saved. */}
    {outdated ? <button type="button" className="button outline" aria-disabled={saving || undefined} aria-busy={saving || undefined} onClick={() => void reload()}>{t(saving ? "Saving…" : "Reload")}</button> : null}
  </div>;
}
