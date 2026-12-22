// Search-owned options use the real catalogue; interface language remains a separate setting.
import { useEffect, useMemo, useRef, useState } from "react";
import type { ApiClient } from "../../api/client.ts";
import { isAbortError } from "../../api/client.ts";
import type { SearchOptionsCatalogue, SearchScope } from "../../api/types.ts";
import { useInterfaceLocale } from "../../i18n/LocaleProvider.tsx";
import { resolveInterfaceLocale } from "../../i18n/locales.ts";
import { Dialog } from "../../shared/Dialog.tsx";
import { useFocusAfterRemoval } from "../../shared/useFocusAfterRemoval.ts";
import {
  LANGUAGE_PAGE, MAX_POSTING_LANGUAGES, browserLanguageNames, languageRows, localLanguageName, orderLanguageRows, otherLanguageNames, selectLanguage,
  type LanguageRecord,
} from "./postingLanguageList.ts";
import { release } from "../../shared/release.ts";
import { useUnsavedChoices } from "../../shared/ReleaseNotice.tsx";

// The language catalogue is a separate browser chunk, fetched once on the first "Show more" or search.
// The server renderer never loads it, so the Worker bundle leaves it out.
let catalogueLoad: Promise<readonly LanguageRecord[]> | null = null;
function loadLanguageCatalogue(): Promise<readonly LanguageRecord[]> {
  if (import.meta.env.SSR) return Promise.reject(new Error("The language catalogue loads only in the browser."));
  catalogueLoad ??= release.load("language-catalogue", () => import("./language-catalogue")).then(module => module.languageCatalogue, error => { catalogueLoad = null; throw error; });
  return catalogueLoad;
}

interface Props {
  client: ApiClient;
  scope: SearchScope | null;
  selected: string[];
  revision: number | undefined;
  supported: boolean;
  disabled: boolean;
  saving: boolean;
  active: boolean;
  onSave: (languages: string[], revision?: number) => Promise<boolean>;
}
export function PostingLanguages({ client, scope, selected, revision, supported, disabled, saving, active, onSave }: Props) {
  const { t, locale } = useInterfaceLocale();
  const [catalogue, setCatalogue] = useState<SearchOptionsCatalogue | null>(null);
  const [attempt, setAttempt] = useState(0), [loading, setLoading] = useState(false);
  // Pressed after a failure: the button stays in place until the options are here.
  const [retrying, setRetrying] = useState(false);
  const keepFocus = useFocusAfterRemoval();
  const [open, setOpen] = useState(false), [filter, setFilter] = useState("");
  const [draft, setDraft] = useState<string[]>([]), [baseRevision, setBaseRevision] = useState<number>();
  const [failed, setFailed] = useState(false);
  const [languages, setLanguages] = useState<readonly LanguageRecord[] | null>(null);
  const [languagesState, setLanguagesState] = useState<"idle" | "loading" | "failed">("idle");
  const [limit, setLimit] = useState(LANGUAGE_PAGE), [focusIndex, setFocusIndex] = useState<number | null>(null);
  useUnsavedChoices(open && active && [...draft].sort().join() !== [...selected].sort().join());
  const trigger = useRef<HTMLButtonElement>(null), find = useRef<HTMLInputElement>(null), choices = useRef<HTMLFieldSetElement>(null);
  useEffect(() => client.onSessionResumed(() => setAttempt(value => value + 1)), [client]);
  useEffect(() => {
    const controller = new AbortController();
    setCatalogue(null);
    if (!scope) return;
    setLoading(true);
    void client.getSearchOptions(controller.signal, scope).then(value => {
      if (!controller.signal.aborted) setCatalogue(value);
    }).catch(error => { if (!isAbortError(error) && !controller.signal.aborted) setCatalogue(null); })
      .finally(() => { if (!controller.signal.aborted) { setLoading(false); setRetrying(false); } });
    return () => controller.abort();
  }, [client, scope, attempt, locale]);
  const activeNow = useRef(active);
  activeNow.current = active;
  useEffect(() => { if (!active) setOpen(false); }, [active]);
  useEffect(() => { if (open && active) find.current?.focus(); }, [open, active]);
  const names = useMemo(() => browserLanguageNames(locale), [locale]);
  const serverLanguages = catalogue?.postingLanguages;
  // Callers may pass a fresh array with the same codes on every render.
  const savedKey = selected.join("\n");
  const saved = useMemo(() => savedKey ? savedKey.split("\n") : [], [savedKey]);
  const rows = useMemo(() => languageRows(serverLanguages ?? [], saved, languages, names), [serverLanguages, saved, languages, names]);
  const rowNames = useMemo(() => new Map(rows.map(row => [row.code, row.local])), [rows]);
  const first = useMemo(() => resolveInterfaceLocale({ browserLanguages: typeof navigator === "undefined" ? [] : navigator.languages }), []);
  const ordered = useMemo(() => open ? orderLanguageRows(rows, { query: filter, first, locale }) : [], [open, rows, filter, first, locale]);
  const visible = ordered.slice(0, limit);
  const nameOf = (id: string) => rowNames.get(id) ?? localLanguageName(id, locale) ?? id;
  const visibleCount = Math.min(limit, ordered.length);
  useEffect(() => {
    // "Show more" moves focus to the first added row once it exists, which may be after the catalogue loads.
    const box = focusIndex === null ? undefined : choices.current?.querySelectorAll<HTMLInputElement>("input[type=checkbox]")[focusIndex];
    if (box) { box.focus(); setFocusIndex(null); }
  }, [focusIndex, visibleCount]);
  const wantLanguages = () => {
    if (languages || languagesState === "loading") return;
    setLanguagesState("loading");
    loadLanguageCatalogue().then(value => { setLanguages(value); setLanguagesState("idle"); }, () => { setLanguagesState("failed"); setFocusIndex(null); });
  };
  const close = (closed = false) => { if (closed || !saving) { setOpen(false); trigger.current?.focus(); } };
  const selectedNames = selected.map(nameOf);
  const summary = selectedNames.length
    ? selectedNames.slice(0, 2).join(", ") + (selectedNames.length > 2 ? ` +${selectedNames.length - 2}` : "")
    : t("Any language");
  const unavailable = !catalogue || !supported;
  const locked = saving || disabled || unavailable;
  const full = draft.length >= MAX_POSTING_LANGUAGES;
  const showMore = languages ? ordered.length > limit : languagesState !== "failed";
  return <div className="posting-languages">
    <button ref={trigger} type="button" id="posting-languages" className="language-trigger"
      disabled={disabled || loading || unavailable} aria-haspopup="dialog" aria-expanded={open}
      aria-label={`${t("Posting languages")}: ${summary}`} title={selectedNames.join(", ") || t("Any language")}
      aria-describedby={unavailable ? "posting-languages-unavailable" : undefined}
      onClick={() => { setDraft([...selected]); setBaseRevision(revision); setFilter(""); setLimit(LANGUAGE_PAGE); setFailed(false); setOpen(true); }}>
      <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m5 8 6 6m-7 0 6-6M2 5h12M7 2h1m14 20-5-11-5 11m2-4h6" /></svg>
      <strong>{summary}</strong>
      <span aria-hidden="true">⌄</span>
    </button>
    {unavailable ? <span className="helper" id="posting-languages-unavailable" role="status">
      {loading ? t("Loading posting languages…") : t("Posting language options are unavailable.")}
      {(!loading || retrying) && scope ? <> <button type="button" className="text-link" aria-disabled={retrying} aria-busy={retrying} onClick={event => {
        if (retrying) return;
        keepFocus(event, () => trigger.current);
        setRetrying(true); setAttempt(value => value + 1);
      }}>{t("Try again")}</button></> : null}
    </span> : null}
    <Dialog open={open && active} onClose={close} labelledBy="posting-language-title" describedBy="posting-language-help" id="posting-language-dialog">
      <div className="dialog-heading"><span className="eyebrow">{t("Your edition")}</span><button type="button" className="icon-close" disabled={saving} onClick={() => close()} aria-label={t("Cancel language selection")}>×</button></div>
      <h2 id="posting-language-title">{t("Posting languages.")}</h2>
      <p id="posting-language-help">{t("Choose as many as you like. A posting only needs to match one.")}</p>
      {revision === undefined ? <p className="posting-language-note">{t("For a new search, language choices stay in this page until you submit Search. Reloading or signing in clears these unsaved choices.")}</p> : null}
      <label className="sr-only" htmlFor="posting-language-find">{t("Find a language")}</label>
      <input ref={find} type="search" id="posting-language-find" value={filter} placeholder={t("Search by name or language code")} autoComplete="off" spellCheck={false}
        onChange={event => { setFilter(event.target.value); setLimit(LANGUAGE_PAGE); setFocusIndex(null); if (event.target.value.trim()) wantLanguages(); }} />
      <div className="posting-language-selection">
        <button type="button" id="posting-language-any" aria-pressed={!draft.length} disabled={locked} onClick={() => setDraft([])}>{t("Any language")}</button>
        <span id="posting-language-count" aria-live="polite">{t("{count} selected", { count: draft.length })}</span>
      </div>
      {draft.length ? <div id="posting-language-chips">
        {draft.map(id => <button key={id} type="button" className="posting-language-chip" disabled={locked}
          aria-label={t("Remove language: {language}", { language: nameOf(id) })}
          onClick={() => { setDraft(values => selectLanguage(values, id, false)); find.current?.focus(); }}>
          <span>{nameOf(id)}</span><span aria-hidden="true">×</span>
        </button>)}
      </div> : null}
      <div id="posting-language-list">
        <fieldset id="posting-language-choices" ref={choices} disabled={locked}>
          <legend className="sr-only">{t("Posting languages")}</legend>
          {visible.map(row => {
            const other = otherLanguageNames(row), id = `posting-language-${row.code}`;
            return <label key={row.code} className="posting-language-choice">
              <input type="checkbox" value={row.code} checked={draft.includes(row.code)} disabled={full && !draft.includes(row.code)} aria-labelledby={`${id}-name`} aria-describedby={`${other.native || other.english ? `${id}-other ` : ""}${id}-code`}
                onChange={event => setDraft(values => selectLanguage(values, row.code, event.target.checked))} />
              <span>
                <b id={`${id}-name`}>{row.local}</b>
                {other.native || other.english ? <small id={`${id}-other`}>
                  {other.native ? <span lang={row.code}>{other.native}</span> : null}
                  {other.native && other.english ? " · " : null}
                  {other.english ? <span lang="en">{other.english}</span> : null}
                </small> : null}
              </span>
              <span className="posting-language-code" id={`${id}-code`}>{row.code.toUpperCase()}</span>
            </label>;
          })}
        </fieldset>
        {!ordered.length && languagesState !== "loading" ? <p id="posting-language-empty">{t("No languages found. Try another name or code.")}</p> : null}
        {languagesState === "loading" ? <p className="posting-language-load-state" role="status">{t("Loading languages…")}</p> : null}
        {languagesState === "failed" ? <p className="posting-language-load-state" role="status">
          {t("Could not load languages.")} <button type="button" className="text-link" onClick={event => { keepFocus(event, () => find.current); wantLanguages(); }}>{t("Try again")}</button>
        </p> : null}
        {showMore ? <button type="button" id="posting-language-more" onClick={event => {
          keepFocus(event, () => find.current);
          setFocusIndex(visible.length);
          setLimit(visible.length + LANGUAGE_PAGE);
          wantLanguages();
        }}>{t("Show more languages")} <span aria-hidden="true">↓</span></button> : null}
      </div>
      {failed ? <p role="status">{t("Posting language changes could not be confirmed. Review the saved choices before trying again.")}</p> : null}
      <div className="dialog-actions posting-language-actions">
        {failed ? <button type="button" id="review-posting-languages" className="button outline" disabled={saving} onClick={() => {
          // An explicit review replaces staged choices with the last canonical
          // snapshot. A concurrent revision still needs a new CAS acknowledgement.
          setDraft([...selected]); setBaseRevision(revision); setFilter(""); setFailed(false);
        }}>{t("Review saved choices")}</button> : null}
        <button type="button" className="button outline" disabled={saving} onClick={() => close()}>{t("Cancel")}</button>
        <button type="button" id="posting-language-done" className="button dark" disabled={failed || locked} onClick={async () => {
          const success = await onSave([...draft].sort(), baseRevision);
          if (success) { setOpen(false); trigger.current?.focus(); }
          // Opened again with the message if the browser closed the dialog meanwhile.
          else { setFailed(true); if (activeNow.current) setOpen(true); }
        }}>{t(saving ? "Saving…" : "Done")}</button>
      </div>
    </Dialog>
  </div>;
}
