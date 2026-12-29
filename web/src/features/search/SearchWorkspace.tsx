import type { FollowControl } from "../companies/useFollows.ts";
import { useInterfaceLocale } from "../../i18n/LocaleProvider.tsx";
import { DAILY_RESET } from "../../i18n/messages.ts";
import { useDailyResetPassed } from "../../i18n/useDailyResetPassed.ts";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import { errorText, isAbortError } from "../../api/client.ts";
import type { ApiClient } from "../../api/client.ts";
import type { LiveUnavailable } from "../../api/liveResults.ts";
import type { CompanyRequestPrefill, SavedWorkspaceState, Session } from "../../api/types.ts";
import { Dialog } from "../../shared/Dialog.tsx";
import { useFocusAfterRemoval } from "../../shared/useFocusAfterRemoval.ts";
import { LandingOverview } from "./LandingOverview.tsx";
import { ResultFeed } from "./ResultFeed.tsx";
import { TypingExample } from "./TypingExample.tsx";
import { PostingLanguages } from "./PostingLanguages.tsx";
import { SearchWarning } from "./SearchWarning.tsx";
import { useWorkspace } from "./useWorkspace.ts";
import { draftKey, hasUnsavedTab } from "./workspace.ts";
/** What the page around the workspace may ask of it, about saving, opened positions and about a visitor this workspace may have retired. */
export interface WorkspaceBridge {
  flush: (signal?: AbortSignal) => Promise<void>;
  /** Before a sign-in replaces the workspace: saves, and returns the edits that could not be stored. */
  flushBeforeSignIn: (signal: AbortSignal) => Promise<SavedWorkspaceState | null>;
  /** Texts on this page that are missing from the stored copy. */
  unsavedTexts: () => string[];
  marksUnsent: () => boolean;
  markViewed: (jobId: string) => void;
  mayRetireVisitor: () => boolean;
  visitorRefused: () => boolean;
  visitorRetired: () => void;
  /** Text in the search field that no search has yet. */
  typedText: () => string;
}
/** What stays on the page when a visitor's searches end. */
export interface EndedSearches { text: string; status: string }
interface Props {
  followInvalidation: FollowControl["invalidation"];
  followsNothing: boolean;
  client: ApiClient;
  session: Session | null;
  active: boolean;
  reducedMotion: boolean;
  onSignIn: (reason?: string) => void;
  dialogOpen: boolean;
  onCompanyRequest: (prefill: CompanyRequestPrefill) => void;
  viewed: ReadonlySet<string>;
  onViewedChange: Dispatch<SetStateAction<ReadonlySet<string>>>;
  unsentViewed: Set<string>;
  onPersistenceReady: (bridge: WorkspaceBridge | null) => void;
  /** Read once, when the workspace starts. */
  ended?: EndedSearches | null;
  /** Edits that could not be stored before the sign-in that opened this workspace. Read once, when it opens. */
  unsaved: SavedWorkspaceState | null;
  onVisitorRebootstrap: () => Promise<void>;
  onLiveInvalidated: (reason: LiveUnavailable) => void;
}
export function SearchWorkspace({
  client,
  followInvalidation,
  followsNothing,
  session,
  active,
  reducedMotion,
  onSignIn,
  dialogOpen,
  onCompanyRequest,
  viewed,
  onViewedChange,
  unsentViewed,
  onPersistenceReady,
  ended = null,
  unsaved,
  onVisitorRebootstrap,
  onLiveInvalidated,
}: Props) {
  const { t, notice, locale } = useInterfaceLocale();
  const workspace = useWorkspace(client, session, active, onVisitorRebootstrap, viewed, onViewedChange, unsentViewed, ended, unsaved);
  const { state, search, query } = workspace;
  const limitedSince = useMemo(() => state.status.includes(DAILY_RESET) ? state.statusSince ?? Date.now() : null, [state.status, state.statusSince]);
  const limitOver = useDailyResetPassed(limitedSince);
  const keepFocus = useFocusAfterRemoval();
  const followedOnlyBox = useRef<HTMLInputElement>(null);
  const [followRefresh, setFollowRefresh] = useState(0), [followError, setFollowError] = useState(false);
  useEffect(() => {
    if (!followInvalidation.sequence) return;
    const controller = new AbortController(); setFollowError(false);
    workspace.refreshFollowedSearches(followInvalidation.ids, controller.signal).catch(() => { if (!controller.signal.aborted) setFollowError(true); });
    return () => controller.abort();
  }, [followInvalidation, followRefresh, workspace.refreshFollowedSearches]);
  useLayoutEffect(() => {
    onPersistenceReady({ flush: workspace.flush, flushBeforeSignIn: workspace.flushBeforeSignIn, unsavedTexts: workspace.unsavedTexts, marksUnsent: workspace.marksUnsent, markViewed: workspace.markViewed, mayRetireVisitor: workspace.mayRetireVisitor, visitorRefused: workspace.visitorRefused, visitorRetired: workspace.visitorRetired, typedText: workspace.typedText });
    return () => onPersistenceReady(null);
  }, [onPersistenceReady, workspace.flush, workspace.flushBeforeSignIn, workspace.unsavedTexts, workspace.marksUnsent, workspace.markViewed, workspace.mayRetireVisitor, workspace.visitorRefused, workspace.visitorRetired, workspace.typedText]);
  const [focused, setFocused] = useState(false),
    [pendingDelete, setPendingDelete] = useState<string | null>(null),
    [pendingDiscard, setPendingDiscard] = useState<string | null>(null),
    [deleteError, setDeleteError] = useState(""),
    [deleting, setDeleting] = useState(false);
  const [copiedDraft, setCopiedDraft] = useState<{ id: string; text: string; message: string } | null>(null);
  const copyDraft = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedDraft({ id, text, message: "Copied. You can paste this text into a new search after loading the saved copy." });
    } catch {
      setCopiedDraft({ id, text, message: "Copying is unavailable. Select the text above and copy it before loading the saved copy." });
    }
  };
  const tabRefs = useRef(new Map<string, HTMLButtonElement>());
  const tabs: { id: string | null; title: string; label: string }[] = [
    ...state.searches.map((item) => ({ id: item.id, title: item.title || t("Saved search"), label: item.title || t("search") })),
    ...(hasUnsavedTab(state) ? [{ id: null, title: t("New search"), label: t("New search") }] : []),
  ];
  const pendingTab = tabs.find((tab) => draftKey(tab.id) === pendingDelete);
  const openTab = (id: string | null) => {
    if (id === null) workspace.newSearch();
    else workspace.select(id);
  };
  const inputRef = useRef<HTMLTextAreaElement>(null),
    keepSearchButton = useRef<HTMLButtonElement>(null),
    focusAfterDelete = useRef(false);
  useLayoutEffect(() => {
    if (!active) { setPendingDelete(null); setPendingDiscard(null); }
    // The search is gone, also when only a later read of the list has shown it.
    if (active && pendingDelete !== null && !pendingTab) { focusAfterDelete.current = true; setPendingDelete(null); }
    if (active && pendingDelete === null && !deleting && focusAfterDelete.current) {
      focusAfterDelete.current = false;
      const selectedTab = tabs.length ? tabRefs.current.get(draftKey(state.selectedId)) : undefined;
      (selectedTab ?? inputRef.current)?.focus();
    }
  }, [active, pendingDelete, pendingTab === undefined, deleting]);
  const activeNow = useRef(active);
  activeNow.current = active;
  // The dialog's buttons stay enabled during a deletion, so a failed one leaves the focus where it was.
  const keepSearch = (closed = false) => {
    if (!deleting || closed) setPendingDelete(null);
  };
  const deleteSearch = async () => {
    if (!pendingDelete || deleting) return;
    setDeleting(true);
    setDeleteError("");
    try {
      if (pendingDelete === draftKey(null)) workspace.discardNew();
      else await workspace.remove(pendingDelete);
      focusAfterDelete.current = true;
      setPendingDelete(null);
    } catch (error) {
      // A session check ends the request without an answer: the question stays and can be answered again.
      if (isAbortError(error)) return;
      setDeleteError(errorText(error));
      // Asked again with the error if the browser closed the question meanwhile.
      if (activeNow.current) setPendingDelete(pendingDelete);
    } finally {
      setDeleting(false);
    }
  };
  return (
    <section
      id="jobs-page"
      className={`page${state.searches.length ? "" : " is-first-search"}`}
      hidden={!active}
    >
      <div className="search-workspace">
        <div className="search-sidebar">
          <span className="eyebrow">{t("YOUR SEARCHES")}</span>
          <div id="search-tabs" role="tablist" aria-label={t("Saved searches")}>
            {tabs.map((tab, index) => (
              <div className="search-tab" key={draftKey(tab.id)}>
                <button
                  ref={(node) => {
                    if (node) tabRefs.current.set(draftKey(tab.id), node);
                    else tabRefs.current.delete(draftKey(tab.id));
                  }}
                  role="tab"
                  tabIndex={state.selectedId === tab.id ? 0 : -1}
                  aria-selected={state.selectedId === tab.id}
                  aria-controls="jobs-page"
                  onKeyDown={(event) => {
                    const offset =
                      event.key === "ArrowRight"
                        ? 1
                        : event.key === "ArrowLeft"
                          ? -1
                          : 0;
                    const target =
                      event.key === "Home"
                        ? tabs[0]
                        : event.key === "End"
                          ? tabs.at(-1)
                          : offset
                            ? tabs[(index + offset + tabs.length) % tabs.length]
                            : undefined;
                    if (target) {
                      event.preventDefault();
                      openTab(target.id);
                      tabRefs.current.get(draftKey(target.id))?.focus();
                    }
                  }}
                  onClick={() => openTab(tab.id)}
                >
                  {tab.title}
                </button>
                <button
                  className="tab-remove"
                  aria-label={t("Delete {title}", { title: tab.label })}
                  aria-disabled={deleting}
                  onClick={() => {
                    if (deleting) return;
                    setDeleteError("");
                    setPendingDelete(draftKey(tab.id));
                  }}
                >
                  ×
                </button>
              </div>
            ))}
          </div>
          <button
            className="add-search"
            id="add-search"
            onClick={() => {
              workspace.newSearch();
              inputRef.current?.focus();
            }}
          >{t("+ New search")}</button>
        </div>
        <div className="search-main">
          {search ? null : state.searches.length ? (
            <div className="search-intro" id="search-intro">
              <span className="eyebrow">{t("NEW SEARCH")}</span>
              <h1 id="search-intro-title">{t("What work are you looking for?")}</h1>
              <p>{t("Tell us your role, location and anything that matters.")}</p>
            </div>
          ) : (
            <div className="search-intro" id="search-intro">
              <span className="eyebrow">{t("DIRECT FROM COMPANY CAREER PAGES")}</span>
              <h1 id="search-intro-title">{t("Fresh jobs.")}<br />
                <span>{t("No paid placement.")}</span>
              </h1>
              <p>{t("Fresh listings, straight from company career pages. See every company we monitor.")}</p>
            </div>
          )}
          <div className="search-compose">
            <form
              id="job-search"
              onSubmit={(event) => {
                event.preventDefault();
                void workspace.submit();
              }}
            >
              <label htmlFor="query" id="query-label">
                {state.searches.length ? t("Your search") : t("What work are you looking for?")}
              </label>
              <div className="query-field">
                <div className="query-editor">
                  <textarea
                    ref={inputRef}
                    id="query"
                    rows={2}
                    maxLength={4000}
                    disabled={workspace.recovering}
                    spellCheck={false}
                    aria-describedby="search-guidance"
                    value={query}
                    onChange={(event) => workspace.setQuery(event.target.value)}
                    onFocus={() => {
                      workspace.beginEditing();
                      setFocused(true);
                    }}
                    onBlur={() => { setFocused(false); workspace.saveOnLeave(); }}
                    onKeyDown={(event) => {
                      if (
                        event.key === "Enter" &&
                        !event.shiftKey &&
                        !event.nativeEvent.isComposing
                      ) {
                        event.preventDefault();
                        void workspace.submit();
                      }
                    }}
                  />
                  <TypingExample
                    enabled={active && !focused && !query.trim() && !dialogOpen}
                    reducedMotion={reducedMotion}
                  />
                </div>
                <button
                  type="submit"
                  className="search-submit"
                  disabled={
                    !session ||
                    state.busy || workspace.optionsSaving ||
                    !session.capabilities.search ||
                    (!session.user && !session.capabilities.visitorSearch)
                  }
                >{state.busy ? t("Reading…") : <>{t("Search")}{" "}<span>↵</span></>}
                </button>
              </div>
            </form>
            <p className="search-guidance" id="search-guidance">{t("Be as specific as you need. Every nuance shapes your search.")}</p>
            <div className="search-options" role="group" aria-label={t("SEARCH OPTIONS")}>
              <PostingLanguages key={search?.id ?? "new"} client={client} scope={workspace.scope}
                selected={workspace.postingLanguages} revision={search?.revision} supported={!search || !!search.options}
                disabled={(!search && state.busy) || workspace.loading || workspace.recovering || !!workspace.conflict || search?.status === "unavailable"}
                saving={workspace.optionsSaving} active={active} onSave={workspace.savePostingLanguages} />
              {session?.user && session.capabilities.follows ? <div className="followed-only" aria-busy={workspace.optionsSaving}>
                <label><input ref={followedOnlyBox} id="followed-only" type="checkbox" checked={workspace.followedOnly}
                  disabled={workspace.loading || workspace.recovering || !!workspace.conflict || (!search && state.busy) || (!!search && !search.options) || search?.status === 'unavailable'}
                  aria-disabled={workspace.optionsSaving}
                  onClick={event => { if (workspace.optionsSaving) event.preventDefault(); }}
                  onChange={event => { if (!workspace.optionsSaving) void workspace.saveFollowedOnly(event.target.checked, search?.revision); }} /> {t("Followed only")}</label>
              </div> : null}
            </div>
            {session?.user && !search && (workspace.followedOnly || workspace.postingLanguages.length > 0) ? <p className="helper">{t("Unsaved options reset on reload or sign-out.")}</p> : null}
            {followError ? <p role="status">{t("Followed searches could not be refreshed.")} <button type="button" className="text-link" onClick={event => { keepFocus(event, () => followedOnlyBox.current ?? inputRef.current); setFollowRefresh(value => value + 1); }}>{t("Try again")}</button></p> : null}
          </div>
          <div id="search-status" className="helper" role="status">
            {workspace.waiting ? <span className="sr-only">{t("Waiting for the connection. Your text is kept.")}</span> : null}
            {(limitOver ? "" : notice(state.status)) ||
              (search?.draft?.status === "interrupted" ? t("Your earlier check was interrupted. Submit this text when you want to try again.")
                : session && (!session.capabilities.search || (!session.user && !session.capabilities.visitorSearch))
                ? t(session.authentication.loginEnabled && state.searches.length ? "Search interpretation is unavailable right now. Your accepted searches remain available." : "Search is unavailable right now. Try again later.")
                : "")}
            {workspace.accountSuggested && !limitOver ? <button id="visitor-sign-in" className="text-link" onClick={() => onSignIn("Sign in to keep your searches and continue.")}>{t('Sign in to continue')}</button> : null}
            {workspace.proposal ? (
              <>
                <strong>{t("This search needs your decision.")}</strong>
                <p>
                  {workspace.proposal.message ||
                    t("Some requirements cannot be applied.")}
                </p>
                {workspace.proposal.requirements
                  .filter((item) => item.handling === "unsatisfied")
                  .map((item, index) => (
                    <p key={item.id ?? index}>
                      {item.text}: {item.reason || t("not supported")}
                    </p>
                  ))}
                {workspace.proposal.warnings.map((warning, index) => (
                  <SearchWarning
                    key={index}
                    warning={warning}
                    onCompanyRequest={onCompanyRequest}
                  />
                ))}
                <button
                  className="button outline"
                  id="confirm-search-proposal"
                  disabled={state.busy}
                  onClick={event => { keepFocus(event, () => inputRef.current); void workspace.confirm(); }}
                >{t("Accept these limitations")}</button>
              </>
            ) : null}
          </div>
          {session && !session.user && state.searches.length && !workspace.accountSuggested ? <p className="helper" id="visitor-retention">
            {t("Without an account, all your searches are deleted at the latest 24 hours after the first one.")}{" "}
            <button type="button" className="text-link" onClick={() => onSignIn("Sign in to keep your searches and continue.")}>{t("Sign in to keep them")}</button>
          </p> : null}
          <div className="helper" id="workspace-sync-status" role="status">
            {workspace.syncError ? <>{notice(workspace.syncError)}{" "}<button className="text-link" id="retry-workspace" disabled={workspace.loading || !!workspace.conflict} onClick={workspace.retry}>{t('Retry saving')}</button></> : null}
          </div>
          {workspace.conflict ? <section className="helper" id="workspace-conflict" aria-label={t('Review draft conflict')}>
            <p>{t(workspace.conflict.atSignIn ? 'Your account already has an unsent draft. The text you just typed is still in the search field.' : 'This workspace changed in another tab. Your unsaved text is still in the search field.')}</p>
            {workspace.deletedSearchDrafts.length ? <div id="deleted-search-drafts">
              <p>{t('A search was deleted in another tab. Its edits cannot be saved to that search. Copy any text you want to keep before using the saved copy.')}</p>
              {workspace.deletedSearchDrafts.map(draft => <div key={draft.id}>
                <strong>{draft.title ?? t("Deleted search")}</strong>
                <p style={{ overflowWrap: "anywhere", whiteSpace: "pre-wrap", userSelect: "text" }}>{draft.text || t("Empty draft")}</p>
                <button className="text-link" onClick={() => void copyDraft(draft.id, draft.text)}>{t("Copy text from {title}", { title: draft.title ?? t("Deleted search") })}</button>
                <p role="status">{copiedDraft?.id === draft.id && copiedDraft.text === draft.text ? notice(copiedDraft.message) : ""}</p>
              </div>)}
            </div> : null}
            <details><summary>{t('Review the saved copy')}</summary>{Object.entries(workspace.conflict.remote.state.drafts).map(([id, text]) => <p key={id} style={{ overflowWrap: "anywhere", whiteSpace: "pre-wrap" }}>{text || t("Empty draft")}</p>)}</details>
            <div className="dialog-actions"><button className="button outline" id="keep-local-drafts" disabled={workspace.loading || workspace.deletedSearchDrafts.length > 0} onClick={event => { keepFocus(event, () => inputRef.current); workspace.resolveConflict("local"); }}>{t('Keep my edits')}</button><button className="text-link" id="use-saved-drafts" disabled={workspace.loading} onClick={event => { keepFocus(event, () => inputRef.current); workspace.resolveConflict("saved"); }}>{t('Use saved copy and discard these edits')}</button></div>
          </section> : null}
          {workspace.recoveredDrafts.length ? <details className="helper" id="recovered-drafts"><summary>{t(workspace.recoveredDrafts.length === 1 ? "{count} saved draft" : "{count} saved drafts", { count: workspace.recoveredDrafts.length.toLocaleString(locale) })}</summary>
            {workspace.recoveredDrafts.map(draft => <div key={draft.id} data-recovered-draft={draft.id}>
              <p style={{ overflowWrap: "anywhere", whiteSpace: "pre-wrap" }}>{draft.text}</p>
              <button className="text-link" disabled={workspace.recovering} onClick={event => { keepFocus(event, () => inputRef.current); void workspace.recover(draft.id, "use"); }}>{t('Use this draft')}</button>{" "}
              <button className="text-link" disabled={workspace.recovering} onClick={() => setPendingDiscard(draft.id)}>{t('Discard this saved draft')}</button>
            </div>)}
          </details> : null}
          <div id="search-accounting">
            {search?.requirements
              .filter((item) =>
                ["unsatisfied", "unsupported", "unmet"].includes(item.handling),
              )
              .map((item, index) => (
                <p key={item.id ?? index}>
                  <strong>{t("Not met:")}</strong> {item.text}
                  {item.reason ? ` · ${item.reason}` : ""}
                </p>
              ))}
            {search?.warnings.map((warning, index) => (
              <SearchWarning
                key={index}
                warning={warning}
                onCompanyRequest={onCompanyRequest}
              />
            ))}
          </div>
        </div>
      </div>
      {state.searches.length ? null : <LandingOverview />}
      {search?.status === "ready" ? (
        <ResultFeed
          key={`${session?.access.fullAccess}:${session?.access.kind}:${session?.access.until ?? ''}`}
          client={client}
          search={search}
          active={active}
          // A request for a search that may be gone, along with its visitor, would end the session on the page.
          paused={state.busy || dialogOpen || pendingDelete !== null || pendingDiscard !== null || workspace.deletionUnanswered}
          reducedMotion={reducedMotion}
          session={session}
          followsNothing={followsNothing}
          onSignIn={onSignIn}
          onLiveInvalidated={reason => {
            if (reason === 'search_changed') workspace.invalidateAcceptedSearch(search.id, search.revision);
            onLiveInvalidated(reason);
          }}
          viewed={viewed}
          onViewed={session?.capabilities.viewed ? workspace.markViewed : undefined}
        />
      ) : null}
      <Dialog id="discard-draft-dialog" open={pendingDiscard !== null && active} onClose={closed => { if (closed || !workspace.recovering) setPendingDiscard(null); }} labelledBy="discard-draft-title">
        <h2 id="discard-draft-title">{t('Discard this saved draft?')}</h2>
        <p>{t('This removes only the saved draft you selected. Your other searches and drafts stay saved.')}</p>
        <div className="dialog-actions"><button className="button outline" disabled={workspace.recovering} onClick={() => setPendingDiscard(null)}>{t('Keep draft')}</button>
          <button id="confirm-discard-draft" className="button dark" disabled={workspace.recovering} onClick={event => { keepFocus(event, () => inputRef.current); if (pendingDiscard) void workspace.recover(pendingDiscard, "discard").then(saved => { if (saved) setPendingDiscard(null); }); }}>{t('Discard draft')}</button>
        </div><p role="status">{notice(workspace.syncError)}</p>
      </Dialog>
      <Dialog
        id="delete-search-dialog"
        open={pendingDelete !== null && active}
        onClose={keepSearch}
        labelledBy="delete-search-title"
        describedBy="delete-search-description"
        initialFocus={keepSearchButton}
      >
        <div className="dialog-heading">
          <span className="eyebrow">{t("YOUR SEARCHES")}</span>
          <button
            className="icon-close"
            aria-label={t("Cancel deleting search")}
            aria-disabled={deleting}
            onClick={() => keepSearch()}
          >
            ×
          </button>
        </div>
        <h2 id="delete-search-title">{t("Delete this search?")}</h2>
        <p id="delete-search-description">
          {deleteError ? <span role="alert">{notice(deleteError)}</span> : <>
            {t("“{title}” will be removed from your searches.", { title: pendingTab?.title ?? t("search") })}
            {tabs.length === 1 ? <>{" "}{t("You can start a new search afterward.")}</> : null}
          </>}
        </p>
        <div className="dialog-actions">
          <button
            ref={keepSearchButton}
            className="button outline"
            aria-disabled={deleting}
            onClick={() => keepSearch()}
          >{t("Keep search")}</button>
          <button
            className="button dark"
            id="confirm-delete-search"
            aria-busy={deleting}
            onClick={() => void deleteSearch()}
          >{t("Delete search")}</button>
        </div>
      </Dialog>
    </section>
  );
}
