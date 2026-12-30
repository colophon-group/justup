import { useFollows } from "../features/companies/useFollows.ts";
import { useRequestedCompanies } from "../features/companies/useRequestedCompanies.ts";
import { policyDocument } from "../i18n/policies.ts";
import { useAccountLocale } from "../i18n/useAccountLocale.ts";
import { useInterfaceLocale } from "../i18n/LocaleProvider.tsx";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ApiClient, errorText, isAbortError } from "../api/client.ts";
import type { CompanyRequestPrefill, SavedWorkspaceState, Session } from "../api/types.ts";
import { AccountButton, AccountControls } from "../features/account/AccountControls.tsx";
import { DEFAULT_SIGN_IN_REASON, type SignInOutcome } from "../features/account/SignInDialog.tsx";
import type { AccountDialog } from "../features/account/AccountControls.tsx";
import { CompaniesPage } from "../features/companies/CompaniesPage.tsx";
import { CompanyPage } from "../features/companies/CompanyPage.tsx";
import { canPrioritize, catalogueStatus, type CatalogueView } from "../features/companies/presentation.ts";
import { CompanyRequestPage } from "../features/companies/CompanyRequestPage.tsx";
import { UnsentLead } from "../features/companies/unsentLead.ts";
import { MembershipPage } from "../features/account/MembershipPage.tsx";
import { SearchWorkspace, type EndedSearches, type WorkspaceBridge } from "../features/search/SearchWorkspace.tsx";
import { useRoute, pageHref, navigate } from "./useRoute.ts";
import { applyPublicMetadata, publicMetadata, type PublicDocumentState } from '../public/metadata.ts';
import type { PublicBootstrap } from "../public/bootstrap.ts";
import wordmarkUrl from "./justup-wordmark.svg?inline";
import { editionDate, editionDay } from "./topbar.ts";
import { useEditionTime } from "./useEditionTime.ts";
import { HiringWire } from "../features/news/HiringWire.tsx";
import { resolveReducedMotion, savedReducedMotion, saveReducedMotion } from "./motionPreference.ts";
import { hasUnsavedChoices, PageEntriesContext, ReleaseNotice, type PageEntries } from '../shared/ReleaseNotice.tsx';
import { sessionConfirmed } from './signedInBefore.ts';
import { DialogSuspension } from '../shared/Dialog.tsx';
import { sameAddress } from '../shared/account.ts';
import { useSignedIn, type SignInAction } from './useSignedIn.ts';
import { focusWhenLost, shown, useFocusAfterRemoval } from '../shared/useFocusAfterRemoval.ts';
import { sameReader, sessionOwner } from '../api/sessionOwner.ts';
import { accountSessionExpired, confirmsCredentialRecovery, expiredSessionSnapshot, keepsOwnedVisitorEditor, nextSessionDeadline, openSessionSignals, retiredVisitor, sessionBarrier, sessionDeadlineRemaining, sessionOfferChanged, type SessionBarrier } from './sessionCoherence.ts';

const SIGNED_OUT_ELSEWHERE = "You’re no longer signed in on this device.";
export function App({ initialPublicPage }: { initialPublicPage?: PublicBootstrap | undefined }) {
  const { t, locale, explicitRequestLocale, notice: localizeNotice } = useInterfaceLocale();
  const [interactive, setInteractive] = useState(!initialPublicPage);
  useEffect(() => setInteractive(true), []);
  const expiryHandler = useRef<() => void>(() => {});
  const visitorExpiryHandler = useRef<() => void>(() => {});
  const authenticationChanged = useRef<() => void>(() => {});
  const guestTokenRenewed = useRef<(renewed: Pick<Session, 'csrfToken' | 'visitor'>) => void>(() => {});
  const readerChanged = useRef<(next: Session) => void>(() => {});
  const ownAuthentication = useRef(false);
  const provedAddress = useRef<{ email: string; created: boolean; renewalStopped?: boolean } | null>(null);
  const signalBus = useRef<ReturnType<typeof openSessionSignals> | null>(null);
  const [client] = useState(
    () => new ApiClient({ onSessionExpired: () => expiryHandler.current(), onVisitorExpired: () => visitorExpiryHandler.current(), onAuthenticationChanged: () => authenticationChanged.current(),
      onGuestTokenRenewed: renewed => guestTokenRenewed.current(renewed), onReaderChanged: next => readerChanged.current(next) }),
  );
  useLayoutEffect(() => {
    client.setExplicitRequestLocale(explicitRequestLocale);
  }, [client, explicitRequestLocale]);
  const workspaceBridge = useRef<WorkspaceBridge | null>(null);
  // One set of opened positions for the search results and the company page; the saved workspace fills and stores it.
  const [viewed, setViewed] = useState<ReadonlySet<string>>(() => new Set());
  const [unsentViewed] = useState(() => new Set<string>());
  /** For another reader. After a sign-in made here the marks stay, and those not stored yet go to the account. */
  const forgetViewed = useCallback(() => { unsentViewed.clear(); setViewed(new Set()); }, [unsentViewed]);
  const markViewed = useCallback((jobId: string) => workspaceBridge.current?.markViewed(jobId), []);
  // Edits a visitor could not store before signing in. Only the workspace that the sign-in opens gets them.
  const unsavedBeforeSignIn = useRef<SavedWorkspaceState | null>(null);
  const [unsavedAtSignIn, setUnsavedAtSignIn] = useState<SavedWorkspaceState | null>(null);
  const persistenceReady = useCallback((bridge: WorkspaceBridge | null) => { workspaceBridge.current = bridge; }, []);
  const beforeAuthenticate = useCallback(async (signal: AbortSignal) => { unsavedBeforeSignIn.current = await workspaceBridge.current?.flushBeforeSignIn(signal) ?? null; }, []);
  const [session, setSession] = useState<Session | null>(null),
    [notice, setNotice] = useState("Connecting to the edition…"),
    [connecting, setConnecting] = useState(true),
    [epoch, setEpoch] = useState(0),
    [searchGeneration, setSearchGeneration] = useState(0);
  const [barrier, setBarrier] = useState<SessionBarrier>('open');
  const quarantined = barrier !== 'open';
  // Reconnect was pressed and stays in place until the read ends.
  const [reconnecting, setReconnecting] = useState(false);
  useEffect(() => { if (!connecting) setReconnecting(false); }, [connecting]);
  // The last session read failed, so the session on screen is unconfirmed.
  const [sessionCheckFailed, setSessionCheckFailed] = useState(false);
  const [sessionRequestStart, setSessionRequestStart] = useState({ wall: 0, monotonic: 0 });
  const sessionStartedAt = sessionRequestStart.wall;
  const sessionStartedRef = useRef(0);
  // Checking the session again keeps loaded positions and monitoring labels on screen.
  const positionsReady = !!session && barrier !== 'hidden';
  const monitoringClock = positionsReady && session.serverTime
    ? {serverTime:Date.parse(session.serverTime),monotonic:sessionRequestStart.monotonic} : null;
  const heldFocus = useRef<{ element: HTMLElement | null; scroll: { left: number; top: number } | null; selection: [number | null, number | null] | null } | null>(null);
  // The confirmed session whose deadline already led to a read. A newly confirmed one gets its own.
  const consumedDeadline = useRef<Session | null>(null);
  const ownershipUncertain = useRef(false);
  // The account may have changed since the last confirmed session (another tab, a sign-in here, a refused result stream, a restored page); only a successful read settles it.
  const ownerInDoubt = useRef(false);
  const networkReturned = useRef(false);
  // This page removed a reader's content, and no session has been read since.
  const readerRemoved = useRef(false);
  // Until somebody signs in: the page may have found out while nobody looked at it.
  const signedOutElsewhere = useRef(false);
  // The session the server refused. The next successful read asks the reader to sign in again.
  const refusedSession = useRef<Session | null>(null);
  const [companyPrefill, setCompanyPrefill] =
    useState<CompanyRequestPrefill | null>(null);
  const [unsentLead] = useState(() => new UnsentLead());
  // Behind the hidden barrier the texts may belong to someone else.
  const pageEntries = useMemo<PageEntries>(() => ({
    save: async () => {
      // A flush sends a few marks. Go on while they get fewer.
      let left: number;
      do { left = unsentViewed.size; await workspaceBridge.current?.flush(); } while (unsentViewed.size && unsentViewed.size < left);
    },
    unsaved: () => {
      const lead = unsentLead.unsaved(sessionRef.current?.user?.id ?? null), texts = [...workspaceBridge.current?.unsavedTexts() ?? [], ...lead.texts], hidden = barrier === 'hidden';
      return { texts: hidden ? [] : texts, more: lead.more || hidden && texts.length > 0 || workspaceBridge.current?.marksUnsent() === true || hasUnsavedChoices() };
    },
  }), [barrier, unsentLead, unsentViewed]);
  const consumePrefill = useCallback(() => setCompanyPrefill(null), []);
  const [catalogueView, setCatalogueView] = useState<CatalogueView | null>(null);
  const trackRequests = useCallback(() => setCatalogueView("requested"), []);
  const catalogueViewOpened = useCallback(() => setCatalogueView(null), []);

  const [dialog, setDialog] = useState<AccountDialog>(null),
    [signInReason, setSignInReason] = useState(DEFAULT_SIGN_IN_REASON);
  // Settings can add motion reduction to the system preference, never remove it.
  const [motionChoice, setMotionChoice] = useState(false),
    [systemReduced, setSystemReduced] = useState(false),
    [backToTop, setBackToTop] = useState(false);
  const reducedMotion = resolveReducedMotion(motionChoice, systemReduced);
  const sessionRef = useRef<Session | null>(null),
    sessionRequest = useRef<AbortController | null>(null),
    requestGeneration = useRef(0);
  const { route, returnFocus } = useRoute(initialPublicPage?.route);
  const requestCompany = useCallback((prefill: CompanyRequestPrefill) => { setCompanyPrefill(prefill); navigate(pageHref("request", locale)); }, [locale]);
  const publicPage = initialPublicPage?.route.locale === route.locale && initialPublicPage.route.page === route.page && (route.page !== "company" || (initialPublicPage.route.page === "company" && initialPublicPage.route.id === route.id)) ? initialPublicPage : undefined;
  const [companyDocument, setCompanyDocument] = useState<{ id: string; state: PublicDocumentState } | null>(null);
  const companyDocumentChanged = useCallback((id: string, state: PublicDocumentState) => setCompanyDocument({ id, state }), []);
  // Public HTML does not know a company that is still being added for the reader; signed in, the page asks again.
  const notFound = route.page === "invalid" || publicPage?.outcome === "not-found" && !(route.page === "company" && session?.user);
  const editionTime = useEditionTime(initialPublicPage?.renderedAt);
  const editionZone = interactive ? undefined : 'UTC';
  const topLink = useRef<HTMLAnchorElement>(null),
    mainRef = useRef<HTMLElement>(null),
    accountButton = useRef<HTMLButtonElement>(null),
    signInOpener = useRef<HTMLElement | null>(null),
    justSignedIn = useRef(false);
  const focusMain = useCallback(() => mainRef.current?.focus({ preventScroll: true }), []);
  // What the reader pressed that asked for the open sign-in. Kept in this page's memory only.
  const askedAction = useRef<SignInAction | null>(null);
  const openSignIn = useCallback((reason = DEFAULT_SIGN_IN_REASON, action?: SignInAction) => {
    askedAction.current = action ?? null;
    const opener = document.activeElement;
    signInOpener.current = opener instanceof HTMLElement && opener !== document.body ? opener : null;
    setSignInReason(reason);
    setDialog("sign-in");
  }, []);
  // What the next search workspace starts with after the visitor's searches ended here: the text typed on this page, and what to say.
  const [ended, setEnded] = useState<EndedSearches | null>(null);
  const clearPrivate = useCallback((ended: EndedSearches | null = null) => {
    setEnded(ended);
    heldFocus.current = null;
    ownershipUncertain.current = false;
    ownerInDoubt.current = false;
    refusedSession.current = null;
    readerRemoved.current = true;
    setBarrier('open');
    client.setSession(null);
    sessionRef.current = null;
    setSession(null);
    unsavedBeforeSignIn.current = null;
    setUnsavedAtSignIn(null);
    setCompanyPrefill(null);
    forgetViewed();
    setEpoch((value) => value + 1);
    setDialog(null);
  }, [client, forgetViewed]);
  expiryHandler.current = () => {
    const refused = sessionRef.current;
    clearPrivate();
    refusedSession.current = refused;
    void refreshSession();
  };
  /** Whether this page's own deletion can be why the server no longer knows its visitor. If someone else may have used the browser since, it is not. */
  const mayHaveRetiredVisitor = useCallback(() => {
    const previous = sessionRef.current;
    return previous !== null && !ownerInDoubt.current && !expiredSessionSnapshot(previous, sessionStartedRef.current)
      && workspaceBridge.current?.mayRetireVisitor() === true;
  }, []);
  visitorExpiryHandler.current = () => {
    // One check per deletion: if the server refuses again after it, the session is over.
    if (mayHaveRetiredVisitor() && workspaceBridge.current?.visitorRefused()) { void refreshSession(); return; }
    const text = ownerInDoubt.current ? "" : workspaceBridge.current?.typedText() ?? "";
    requestGeneration.current++;
    sessionRequest.current?.abort();
    unsentLead.clear();
    clearPrivate({ text, status: "" });
    setConnecting(false);
    setNotice("Your searches without an account no longer exist. Reconnect to start a new search.");
  };
  /** Resolves with the session it confirmed, or null when the read failed or a newer one replaced it. */
  const refreshSession = useCallback(async (expectedReclamation = false, recoveryEmail?: string, ownDeletion = false): Promise<Session | null> => {
    const generation = ++requestGeneration.current;
    sessionRequest.current?.abort();
    const previous = sessionRef.current;
    const keepVisitorEditor = keepsOwnedVisitorEditor(previous, expectedReclamation, ownershipUncertain.current);
    if (previous && !keepVisitorEditor) ownershipUncertain.current = true;
    const localAuthentication = ownAuthentication.current;
    ownAuthentication.current = false;
    if (recoveryEmail) ownerInDoubt.current = true;
    networkReturned.current = false;
    const nextBarrier = sessionBarrier(previous, { keepEditor: keepVisitorEditor, ownerInDoubt: ownerInDoubt.current, requestStarted: sessionStartedRef.current, now: Date.now() });
    if (previous && !keepVisitorEditor && !heldFocus.current) {
      const element = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      heldFocus.current = { element, scroll: nextBarrier === 'hidden' ? { left: scrollX, top: scrollY } : null,
        selection: element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement ? [element.selectionStart, element.selectionEnd] : null };
    }
    client.suspendSession();
    setBarrier(nextBarrier);
    const controller = new AbortController();
    sessionRequest.current = controller;
    let started = { wall: Date.now(), monotonic: performance.now() };
    setConnecting(true);
    if (!previous) setNotice("Connecting to the edition…");
    try {
      const superseded = () => generation !== requestGeneration.current || controller.signal.aborted;
      let next = await client.getSession(controller.signal);
      if (superseded()) return null;
      // The deadline passed while the answer travelled, but not yet on the server. Read once more when it has.
      const left = sessionDeadlineRemaining(next, started.wall, started.wall) ?? 0;
      if (left > 0 && expiredSessionSnapshot(next, started.wall)) {
        await new Promise(resolve => setTimeout(resolve, left));
        if (superseded()) return null;
        started = { wall: Date.now(), monotonic: performance.now() };
        next = await client.getSession(controller.signal);
        if (superseded()) return null;
      }
      if (expiredSessionSnapshot(next, started.wall)) {
        if (nextBarrier === 'inert') setBarrier('hidden');
        throw new Error("Your session expired. Reconnect before signing in again.");
      }
      const refused = refusedSession.current;
      // The server still names the session it just refused. Asking again would repeat the refusal.
      if (refused && sessionOwner(refused) === sessionOwner(next) && refused.csrfToken === next.csrfToken) {
        refusedSession.current = null;
        throw new Error("The service is unavailable. Please try again.");
      }
      const keepsReader = sameReader(previous, next, ownerInDoubt.current);
      // A retired owned visitor intentionally receives a new unallocated hint
      // and CSRF seed. Preserve that local editor only for this owned renewal.
      // A check that runs by itself, or after one that failed, can be the first to see it after a deletion here.
      const reclaimedVisitor = (keepVisitorEditor || mayHaveRetiredVisitor()) && retiredVisitor(previous, next);
      const accountExpired = accountSessionExpired(refused ?? previous, next);
      // Signed out on another device or tab, or the account is gone. The server does not know which.
      const accountEnded = !accountExpired && !next.user && !localAuthentication && !ownDeletion && Boolean((refused ?? previous)?.user);
      // Another tab can have started new searches by the time this page finds out.
      const visitorEnded = !ownerInDoubt.current && !reclaimedVisitor && !next.user && previous?.visitor != null
        && (next.visitor === null || expiredSessionSnapshot(previous, sessionStartedRef.current));
      const recoveredAuthentication = confirmsCredentialRecovery(next, recoveryEmail, previous);
      // The text on a page without a session was typed by whoever used it last. That may not be who this session belongs to.
      const strangerArrived = !previous && !localAuthentication && !recoveredAuthentication
        && (ownerInDoubt.current || readerRemoved.current && next.user !== null && sessionOwner(refused) !== sessionOwner(next));
      // Also after a read that failed right behind the code: the address stays proved until a session answers.
      const visitorSignedIn = previous && !previous.user && next.user && provedAddress.current !== null && sameAddress(next.user.email, provedAddress.current.email);
      // A mark still to be sent never outlives the text of its reader.
      if (strangerArrived || previous && !keepsReader && !reclaimedVisitor && !visitorSignedIn) forgetViewed();
      if (previous && !previous.user && next.user && (localAuthentication || recoveredAuthentication)) {
        heldFocus.current = null;
        // Search handoff must reload the merged server workspace, while a
        // company lead prepared by this visitor remains in its own editor.
        setEnded(null);
        setUnsavedAtSignIn(unsavedBeforeSignIn.current);
        unsavedBeforeSignIn.current = null;
        setSearchGeneration((value) => value + 1);
        setDialog(null);
      } else if (strangerArrived || previous && !keepsReader && !reclaimedVisitor) {
        heldFocus.current = null;
        setEnded(visitorEnded ? { text: workspaceBridge.current?.typedText() ?? "", status: "Your searches without an account no longer exist." } : null);
        unsavedBeforeSignIn.current = null;
        setUnsavedAtSignIn(null);
        setEpoch((value) => value + 1);
        setCompanyPrefill(null);
        // Signed out elsewhere, or another visitor. An expired account finds its lead again after signing in.
        if (!next.user && !accountExpired) unsentLead.clear();
        setDialog(null);
      }
      justSignedIn.current = !!next.user && (localAuthentication || recoveredAuthentication);
      if (accountExpired) openSignIn("Your session expired. Sign in again.");
      else if (accountEnded && refused) openSignIn(SIGNED_OUT_ELSEWHERE);
      refusedSession.current = null;
      readerRemoved.current = false;
      sessionConfirmed(Boolean(next.user), next.plusOnSale);
      sessionRef.current = next;
      client.setSession(next, keepsReader);
      setSession(next);
      setSessionRequestStart(started);
      sessionStartedRef.current = started.wall;
      setBarrier('open');
      setSessionCheckFailed(false);
      ownershipUncertain.current = false;
      ownerInDoubt.current = false;
      signedOutElsewhere.current = !next.user && (signedOutElsewhere.current || accountEnded && !refused);
      setNotice(signedOutElsewhere.current ? SIGNED_OUT_ELSEWHERE : "");
      // For a reader who is still the same, the client resumes the workspace itself.
      if (reclaimedVisitor && !expectedReclamation && !keepsReader) workspaceBridge.current?.visitorRetired();
      if (recoveredAuthentication) signalBus.current?.notify();
      return next;
    } catch (error) {
      if (generation === requestGeneration.current && !isAbortError(error)) {
        setSessionCheckFailed(true);
        setNotice(errorText(error));
        // The network came back while this read was already under way.
        if (networkReturned.current) void refreshSession();
      }
      return null;
    } finally {
      if (generation === requestGeneration.current) { setConnecting(false); sessionRequest.current = null; }
    }
  }, [client, forgetViewed, mayHaveRetiredVisitor, openSignIn, unsentLead]);
  authenticationChanged.current = () => { ownAuthentication.current = true; ownerInDoubt.current = true; signalBus.current?.notify(); };
  // The next session read compares against these. On screen only a visitor's name counts: their searches end at its deadline.
  guestTokenRenewed.current = renewed => {
    const known = sessionRef.current;
    if (!known) return;
    sessionRef.current = { ...known, ...renewed };
    if (!known.visitor && renewed.visitor) setSession(sessionRef.current);
  };
  readerChanged.current = next => {
    // A visitor retired by a deletion here is not another reader. The check that follows decides again.
    if (!(mayHaveRetiredVisitor() && retiredVisitor(sessionRef.current, next))) ownerInDoubt.current = true;
    void refreshSession();
  };
  useLayoutEffect(() => {
    if (quarantined || !heldFocus.current) return;
    const held = heldFocus.current, generation = requestGeneration.current;
    heldFocus.current = null;
    if (generation !== requestGeneration.current) return;
    if (held.element?.isConnected) {
      held.element.focus({ preventScroll: true });
      if (held.selection && (held.element instanceof HTMLTextAreaElement || held.element instanceof HTMLInputElement)
        && held.selection[0] !== null && held.selection[1] !== null) held.element.setSelectionRange(...held.selection as [number, number]);
    }
    if (held.scroll) window.scrollTo({ ...held.scroll, behavior: 'instant' });
  }, [quarantined, session]);
  // Back to the control that opened the sign-in, or to the account button if it is gone.
  useLayoutEffect(() => {
    if (!justSignedIn.current) return;
    justSignedIn.current = false;
    const opener = signInOpener.current;
    signInOpener.current = null;
    focusWhenLost(() => opener && shown(opener) ? opener : accountButton.current);
  }, [session]);
  const keepFocus = useFocusAfterRemoval();
  useEffect(() => {
    let queued = false;
    const resume = () => {
      if (document.visibilityState === 'hidden' || queued || sessionRequest.current) return;
      queued = true;
      queueMicrotask(() => { queued = false; if (!sessionRequest.current && document.visibilityState !== 'hidden') void refreshSession(); });
    };
    // A page restored from history may have missed another tab's sign-out.
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) { ownerInDoubt.current = true; void refreshSession(); } else resume();
    };
    const online = () => {
      if (sessionRequest.current) networkReturned.current = true; else resume();
    };
    const bus = openSessionSignals(() => { ownerInDoubt.current = true; void refreshSession(); });
    signalBus.current = bus;
    window.addEventListener('pageshow', restore);
    window.addEventListener('online', online);
    document.addEventListener('visibilitychange', resume);
    return () => { bus.close(); signalBus.current = null; window.removeEventListener('pageshow', restore); window.removeEventListener('online', online); document.removeEventListener('visibilitychange', resume); };
  }, [refreshSession]);
  useEffect(() => {
    // Kept content must go at its deadline too, whether or not the server can be reached.
    if (!session || barrier === 'hidden') return;
    const delay = nextSessionDeadline(session, sessionStartedAt, Date.now());
    if (delay === null) return;
    if (consumedDeadline.current === session) return;
    const timer = setTimeout(() => {
      if ((sessionDeadlineRemaining(session, sessionStartedAt, Date.now()) ?? Infinity) <= 0) consumedDeadline.current = session;
      void refreshSession();
    }, delay);
    return () => clearTimeout(timer);
  }, [session, sessionStartedAt, barrier, connecting, refreshSession]);
  /** Reads the session beside the page after the server was away, and shows it only when access or the offer changed. */
  const recheckOffer = useCallback(async () => {
    const shown = sessionRef.current;
    if (!shown || sessionRequest.current) return;
    try {
      const next = await client.getSession();
      if (sessionRef.current === shown && !sessionRequest.current && sessionOfferChanged(shown, next)) void refreshSession();
    } catch { /* The next regular read reports a failure. */ }
  }, [client, refreshSession]);
  const rebootstrapVisitor = useCallback(async () => {
    const previous = sessionRef.current;
    const generation = requestGeneration.current + 1;
    await refreshSession(true);
    const next = sessionRef.current;
    if (requestGeneration.current !== generation || !next || next === previous || next.user || !next.capabilities.visitorSearch
      || next.visitor !== null && !sameReader(previous, next))
      throw new Error("Reconnect the saved workspace before continuing.");
  }, [refreshSession]);
  /** After a deletion here whose answer was lost. */
  const deletionCheck = useCallback(() => refreshSession(false, undefined, true), [refreshSession]);
  const signedOut = useCallback(async () => {
    unsentLead.clear();
    clearPrivate();
    navigate(pageHref("jobs", route.locale));
    await refreshSession();
  }, [clearPrivate, refreshSession, route.locale, unsentLead]);
  useEffect(() => {
    void refreshSession();
    return () => {
      requestGeneration.current++;
      sessionRequest.current?.abort();
    };
  }, [refreshSession]);
  useEffect(() => {
    const media = matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setSystemReduced(media.matches);
    setMotionChoice(savedReducedMotion());
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  useEffect(() => {
    document.body.classList.toggle("reduce-motion", reducedMotion);
    return () => document.body.classList.remove("reduce-motion");
  }, [reducedMotion]);
  useEffect(() => {
    const update = () => setBackToTop(scrollY > 500);
    window.addEventListener("scroll", update, { passive: true });
    update();
    return () => window.removeEventListener("scroll", update);
  }, []);
  useEffect(() => {
    const state: PublicDocumentState = route.page === 'company'
      ? companyDocument?.id === route.id ? companyDocument.state : publicPage ?? { outcome: 'pending' }
      : publicPage ?? { outcome: route.page === 'invalid' ? 'not-found' : 'ready' };
    const privateSurface = !!(location.search || location.hash || dialog || (route.page === 'jobs' && (session?.user || session?.visitor)));
    applyPublicMetadata(publicMetadata(route, state, location.origin, location.pathname, privateSurface, locale));
  }, [route, publicPage, companyDocument, locale, dialog, session]);
  const previousPage = useRef(route);
  useEffect(() => {
    const previous = previousPage.current;
    previousPage.current = route;
    const left = returnFocus.current;
    returnFocus.current = null;
    // A lead brought along has taken the focus in its field.
    if (route.page === 'request' && document.activeElement?.closest('#request-page')) return;
    if (previous.page === route.page && !(route.page === 'company' && previous.page === 'company' && previous.id !== route.id)) return;
    // Back on the control that was left. Its scroll position is restored apart from this.
    left?.focus({ preventScroll: true });
    if (!left || document.activeElement !== left) focusMain();
  }, [route, returnFocus, focusMain]);
  const onLocaleAdopted = useCallback(() => { void refreshSession(); }, [refreshSession]);
  const interfaceLanguage = useAccountLocale(client, session, onLocaleAdopted);
  const follows = useFollows(client, session);
  const place = route.page === 'company' ? `company/${route.id}` : route.page;
  const reportCompany = route.page === 'company' && companyDocument?.id === route.id ? companyDocument.state.company : undefined;
  // The catalogue and the report of a company being set up show priority requests.
  const requestsView = route.page === 'companies' || reportCompany && canPrioritize(catalogueStatus(reportCompany, locale, null)) ? place : null;
  // The server follows a company when it accepts a priority request for it.
  const requests = useRequestedCompanies(client, session, requestsView, follows.retry);
  useSignedIn({ client, session, asked: askedAction, proved: provedAddress, place, follows, requests });
  const signedIn = useCallback(async (email: string, created: boolean, outcome?: SignInOutcome) => {
    provedAddress.current = { email, created, ...(outcome?.renewalStopped ? { renewalStopped: true } : {}) };
    setDialog(null);
    await refreshSession();
  }, [refreshSession]);
  const addressChanged = useCallback((next: Session) => {
    const started = { wall: Date.now(), monotonic: performance.now() };
    sessionRef.current = next;
    client.setSession(next, true);
    setSession(next);
    setSessionRequestStart(started);
    sessionStartedRef.current = started.wall;
    signalBus.current?.notify();
  }, [client]);
  const recoverAuthentication = useCallback(async (email: string) => {
    provedAddress.current = { email, created: false };
    await refreshSession(false, email);
  }, [refreshSession]);
  const previousLocale = useRef({ locale, explicitRequestLocale });
  useEffect(() => {
    if (previousLocale.current.locale === locale && previousLocale.current.explicitRequestLocale === explicitRequestLocale) return;
    previousLocale.current = { locale, explicitRequestLocale };
    void refreshSession();
  }, [locale, explicitRequestLocale, refreshSession]);
  return (
    <DialogSuspension.Provider value={quarantined}><PageEntriesContext.Provider value={pageEntries}>
      <a
        className="skip"
        href="#main"
        onClick={(event) => {
          event.preventDefault();
          mainRef.current?.focus();
        }}
      >{t("Skip to content")}</a>
      <div className="paper">
        <header className="topbar">
          <nav aria-label={t("Main navigation")}>
            <a
              ref={topLink}
              href={pageHref("jobs", locale)}
              aria-current={route.page === "jobs" ? "page" : undefined}
            >{t("Positions")}</a>
            <a
              href={pageHref("companies", locale)}
              aria-current={route.page === "companies" ? "page" : route.page === "company" ? "true" : undefined}
            >{t("Companies")}</a>
          </nav>
          <time id="edition-date" dateTime={editionDay(editionTime, editionZone)}>{editionDate(editionTime, locale, editionZone)}</time>
          {session?.user ? null : (
            <button
              className="header-sign-in"
              id="header-sign-in"
              onClick={() => openSignIn()}
            >{t("Sign in")}</button>
          )}
          <AccountButton session={barrier === 'hidden' ? null : session} onOpen={() => setDialog("settings")} buttonRef={accountButton} />
        </header>
        <div className="masthead">
          <a className="brand" href={pageHref("jobs", locale)} aria-label={t("Justup home")}>
            <img src={wordmarkUrl} alt="" width="606" height="198" />
          </a>
          <p className="motto">{t("Fresh work.")}<br />{t("Clear sources.")}</p>
          <span className="live">
            <i />
            <span id="live-label">
              {connecting
                ? t("CONNECTING")
                : session && !sessionCheckFailed
                  ? t("LIVE EDITION")
                  : t("SERVICE UNAVAILABLE")}
            </span>
          </span>
        </div>
        <HiringWire client={client} connected={!!session} reducedMotion={reducedMotion} dialogOpen={dialog !== null} onFocusExit={focusMain} />
        <main ref={mainRef} id="main" tabIndex={-1}>
          <div className="page-notices">
          <ReleaseNotice id="release-notice" />
          <div
            id="service-notice"
            className="service-notice"
            role="status"
            hidden={!notice}
          >
            <p>{localizeNotice(notice)}</p>
            {notice !== SIGNED_OUT_ELSEWHERE && (!connecting || reconnecting) ? (
              <button
                id="retry-session"
                className="button outline"
                aria-disabled={connecting}
                aria-busy={connecting}
                onClick={event => {
                  if (connecting) return;
                  keepFocus(event, () => mainRef.current);
                  setReconnecting(true);
                  void refreshSession();
                }}
              >{t("Reconnect")}</button>
            ) : null}
          </div>
          </div>
          <div id="session-private-surfaces" style={{ visibility: barrier === 'hidden' ? 'hidden' : undefined }} inert={quarantined || undefined} aria-busy={quarantined && connecting}>
          {interactive || route.page === "jobs" ? <SearchWorkspace
            key={`search-${epoch}-${searchGeneration}`}
            followInvalidation={follows.invalidation}
            followsNothing={follows.loaded && !follows.items.size}
            client={client}
            session={session}
            active={route.page === "jobs"}
            reducedMotion={reducedMotion}
            onSignIn={openSignIn}
            dialogOpen={dialog !== null}
            onCompanyRequest={requestCompany}
            viewed={viewed}
            onViewedChange={setViewed}
            unsentViewed={unsentViewed}
            onPersistenceReady={persistenceReady}
            ended={ended}
            unsaved={unsavedAtSignIn}
            onVisitorRebootstrap={rebootstrapVisitor}
            onLiveInvalidated={reason => { if (reason === 'reconnect') { void recheckOffer(); return; } if (reason === 'authority_lost' && !mayHaveRetiredVisitor()) ownerInDoubt.current = true; void refreshSession(); }}
          /> : null}
          {interactive || route.page === "companies" ? <CompaniesPage
            key={`companies-${epoch}`}
            follows={follows}
            requests={requests}
            client={client}
            session={session}
            onSignIn={openSignIn}
            onCompanyRequest={requestCompany}
            openView={catalogueView}
            onViewOpened={catalogueViewOpened}
            active={route.page === "companies" && publicPage?.outcome !== "unavailable"}
            initialCompanies={publicPage?.companies}
            initialCatalogue={publicPage?.catalogue}
            monitoringClock={monitoringClock}
          /> : null}
          {route.page === "company" && publicPage?.outcome !== "unavailable" && !notFound ? (
            <CompanyPage
              key={`${epoch}:${route.id}`}
              follows={follows}
              requests={requests}
              viewed={viewed}
              onViewed={session?.capabilities.viewed ? markViewed : undefined}
              signedIn={!!session?.user}
              sessionKnown={session !== null}
              onSignIn={openSignIn}
              fullAccess={session?.access.fullAccess === true}
              positionsReady={positionsReady}
              monitoringClock={monitoringClock}
              client={client}
              id={route.id}
              initialCompany={initialPublicPage?.company?.id === route.id ? initialPublicPage.company : undefined}
              initialReport={initialPublicPage?.companyReport?.companyId === route.id ? initialPublicPage.companyReport : undefined}
              onDocumentState={companyDocumentChanged}
            />
          ) : null}
          {interactive ? <CompanyRequestPage
            key={`request-${epoch}`}
            onFollowsChanged={follows.retry}
            client={client}
            session={session}
            active={route.page === "request"}
            monitoringClock={monitoringClock}
            onSignIn={openSignIn}
            accountEpoch={epoch}
            unsent={unsentLead}
            prefill={companyPrefill}
            onPrefillConsumed={consumePrefill}
            onTrackRequests={trackRequests}
          /> : null}
          {route.page === "membership" ? <MembershipPage
            key={`membership-${epoch}`}
            client={client}
            session={session}
            onSignIn={() => openSignIn()}
            onSettings={() => setDialog("settings")}
            onSessionRefresh={refreshSession}
          /> : null}
          {publicPage?.outcome === "unavailable" ? <section className="page empty-state"><h1>{t('Coverage temporarily unavailable')}</h1><p>{t('The company directory could not be verified. Please try again shortly.')}</p><a className="button outline" href={pageHref(route.page === "company" ? "company" : "companies", locale, route.page === "company" ? route.id : undefined)}>{t('Try again')}</a><a href={pageHref("jobs", locale)}>{t("← Back to search")}</a></section> : null}
          {notFound ? (
            <section className="page empty-state">
              <h1>{t("Page not found.")}</h1>
              <a className="button dark" href={pageHref("jobs", locale)}>{t("Back to search ↗")}</a>
            </section>
          ) : null}
          </div>
        </main>
        <footer className="policy-footer">
          <nav aria-label={t("Legal")}>
            <a href={policyDocument(locale, "privacy")}>{t("Privacy")}</a>
            <a href={policyDocument(locale, "usage")}>{t("Terms")}</a>
            <a href="/licenses.txt">{t("Licences")}</a>
          </nav>
        </footer>
      </div>
      {interactive ? <AccountControls
        key={`account-${epoch}`}
        client={client}
        session={session}
        interfaceLanguage={interfaceLanguage}
        dialog={dialog}
        onDialogChange={setDialog}
        onSignIn={openSignIn}
        onSessionRefresh={refreshSession}
        onAddressChanged={addressChanged}
        onDeletionCheck={deletionCheck}
        onSignedIn={signedIn}
        onAuthenticationRecovery={recoverAuthentication}
        onSignedOut={signedOut}
        motionChoice={motionChoice}
        onMotionChoiceChange={reduced => { saveReducedMotion(reduced); setMotionChoice(reduced); }}
        signInReason={signInReason}
        onBeforeAuthenticate={beforeAuthenticate}
      /> : null}
      <button
        className="back-to-top"
        id="back-to-top"
        aria-label={t("Back to top")}
        title={t("Back to top")}
        hidden={!backToTop}
        onClick={() => {
          window.scrollTo({
            top: 0,
            behavior: reducedMotion ? "instant" : "smooth",
          });
          topLink.current?.focus({ preventScroll: true });
        }}
      >
        <span aria-hidden="true">↑</span>
      </button>
    </PageEntriesContext.Provider></DialogSuspension.Provider>
  );
}
