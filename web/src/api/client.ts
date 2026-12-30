import { parseInterfaceLocale, type InterfaceLocale } from "../i18n/locales.ts";
import { DAILY_RESET } from "../i18n/messages.ts";
// Same-origin transport owns credentials, timeouts and response validation, not UI state.
import {
  decodeAccountCompanyPage,
  decodeAddressChangeResult,
  decodeAddressUndoResult,
  decodeBillingOperation,
  decodeDeleteAccountResult,
  decodeDeletionCodeResponse,
  decodeErrorDetails,
  decodeFollows,
  decodeCompany,
  decodeCompanyReport,
  decodeCompanyPositions,
  decodeCompanyCataloguePage,
  decodeCompanyRequest,
  decodeHiringWire,
  decodeOthersLoggedOut,
  decodeRequestList,
  decodeRequestSubmission,
  decodeResults,
  decodeSearch,
  decodeSearchList,
  decodeSearchOptionsCatalogue,
  decodeSearchSubmission,
  decodeSession,
  decodeTask,
  decodeWorkspace,
  record,
} from "./decode.ts";
import type { AccountCatalogueView, AddressChangeResult, AddressUndoResult, ApiErrorDetails, BillingPlan, DeleteAccountResult, DeletionCodeTarget, RenewalChange, TermsAcceptance, SavedWorkspaceState, SearchOptions, SearchScope, Session } from "./types.ts";
import { decodeShownRows, liveResultsPath, readLiveResults, validEventId, type EventFrame } from "./liveResults.ts";
import { sameReader } from './sessionOwner.ts';
import { release, type ReleaseWatch } from '../shared/release.ts';
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId: string | undefined;
  readonly retryAfter: number | undefined;
  readonly details: ApiErrorDetails | undefined;
  constructor(
    status: number,
    code: string,
    message: string,
    requestId?: string,
    retryAfter?: number,
    details?: ApiErrorDetails,
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.requestId = requestId;
    this.retryAfter = retryAfter;
    this.details = details;
  }
}
export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}
// Server messages that say "Try again later." and how they read when the wait is known.
const WITHOUT_VAGUE_WAIT: Readonly<Record<string, string>> = { "Too many requests. Try again later.": "Too many requests." };
// Seconds below two minutes, minutes up to an hour, hours beyond.
function retryText(seconds: number | undefined): string {
  if (!seconds) return "";
  if (seconds < 120) return ` Try again after ${seconds} ${seconds === 1 ? "second" : "seconds"}.`;
  return seconds <= 3600 ? ` Try again after ${Math.ceil(seconds / 60)} minutes.` : ` Try again after ${Math.ceil(seconds / 3600)} hours.`;
}
export function errorText(error: unknown): string {
  if (error instanceof ApiError) {
    const retry = error.message.includes(DAILY_RESET) ? "" : retryText(error.retryAfter);
    // A known wait replaces the vague one.
    const message = retry ? WITHOUT_VAGUE_WAIT[error.message] ?? error.message : error.message;
    return `${message}${retry}${error.requestId ? ` Reference: ${error.requestId}.` : ""}`;
  }
  return error instanceof Error
    ? error.message
    : "The service is unavailable. Please try again.";
}
interface Options {
  method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  body?: unknown;
  signal?: AbortSignal | undefined;
  key?: string | undefined;
  keepalive?: boolean;
  expectedVisitorReclamation?: boolean;
  /** The request ends the session, so finding it already ended is not an expiry. */
  endsSession?: boolean;
}
interface ClientOptions {
  fetch?: typeof fetch;
  onSessionExpired?: () => void;
  /** A visitor request was refused. The handler ends the session here with `setSession(null)`, or checks it with the server. */
  onVisitorExpired?: () => void;
  timeoutMs?: number;
  onAuthenticationChanged?: () => void;
  /** A signed-out reader's request token ran out and was replaced. The reader is the same. */
  onGuestTokenRenewed?: (renewed: Pick<Session, "csrfToken" | "visitor">) => void;
  /** The session read for a new token names another account or visitor than this page, or no visitor any more. */
  onReaderChanged?: (next: Session) => void;
  release?: Pick<ReleaseWatch, 'answered' | 'read' | 'unreadable'>;
}
const RELEASE_HEADER = 'X-Justup-Release';
const ignored = (value: unknown): void => {
  if (value !== undefined) record(value, "acknowledgement");
};
const id = encodeURIComponent;
const searchPath = (scope: SearchScope) => scope === "visitor" ? "/visitor/searches" : "/searches";
export class ApiClient {
  private explicitRequestLocale: InterfaceLocale | null = null;
  private csrfToken: string | null = null;
  private sessionVersion = 0;
  private suspended = false;
  private session: Session | null = null;
  private renewal: Promise<void> | null = null;
  private readonly privateRequests = new Set<AbortController>();
  private readonly resumed = new Set<() => void>();
  private readonly suspending = new Set<() => void>();
  private readonly fetcher: typeof fetch;
  private readonly onSessionExpired: (() => void) | undefined;
  private readonly onVisitorExpired: (() => void) | undefined;
  private readonly timeoutMs: number;
  private readonly onAuthenticationChanged: (() => void) | undefined;
  private readonly onGuestTokenRenewed: ClientOptions["onGuestTokenRenewed"];
  private readonly onReaderChanged: ClientOptions["onReaderChanged"];
  private readonly release: Pick<ReleaseWatch, 'answered' | 'read' | 'unreadable'>;
  constructor(options: ClientOptions = {}) {
    this.fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.onSessionExpired = options.onSessionExpired;
    this.onVisitorExpired = options.onVisitorExpired;
    this.timeoutMs = options.timeoutMs ?? 20_000;
    this.onAuthenticationChanged = options.onAuthenticationChanged;
    this.onGuestTokenRenewed = options.onGuestTokenRenewed;
    this.onReaderChanged = options.onReaderChanged;
    this.release = options.release ?? release;
  }
  // Request-only route presentation; never persists a preference or changes a query.
  setExplicitRequestLocale(locale: InterfaceLocale | null): void {
    if (locale !== null && parseInterfaceLocale(locale) === null) throw new TypeError('Invalid explicit interface locale.');
    this.explicitRequestLocale = locale;
  }
  /** `keepsReader`: requests in flight go on, and content the page kept resumes. */
  setSession(session: Session | null, keepsReader = session !== null && sameReader(this.session, session)): void {
    const wasSuspended = this.suspended;
    this.sessionVersion++;
    this.session = session;
    this.csrfToken = session?.csrfToken || null;
    this.suspended = false;
    if (!keepsReader) {
      for (const controller of this.privateRequests) controller.abort(new DOMException('Session owner changed', 'AbortError'));
      this.privateRequests.clear();
    }
    const version = this.sessionVersion;
    if (wasSuspended && keepsReader) {
      queueMicrotask(() => { if (!this.suspended && this.sessionVersion === version) for (const listener of this.resumed) listener(); });
    }
  }
  suspendSession(): void {
    this.sessionVersion++;
    this.suspended = true;
    for (const controller of this.privateRequests) controller.abort(new DOMException('Session is being checked', 'AbortError'));
    this.privateRequests.clear();
    for (const listener of this.suspending) listener();
  }
  isSessionSuspended(): boolean { return this.suspended; }
  onSessionSuspended(listener: () => void): () => void {
    this.suspending.add(listener);
    return () => { this.suspending.delete(listener); };
  }
  onSessionResumed(listener: () => void): () => void {
    this.resumed.add(listener);
    return () => { this.resumed.delete(listener); };
  }
  async request<T>(
    path: string,
    decode: (value: unknown, status: number) => T,
    options: Options = {},
  ): Promise<T> {
    const token = this.csrfToken, guest = this.session !== null && !this.session.user;
    try {
      return await this.send(path, decode, options);
    } catch (error) {
      // The cookie behind a signed-out reader's token lasts an hour. The server refuses
      // the token before it reads the request, so nothing was done and one repeat is safe.
      if (!guest || (options.method ?? "GET") === "GET" || !(error instanceof ApiError && error.status === 403 && error.code === "forbidden")) throw error;
    }
    if (this.csrfToken === token) await this.renewGuest();
    if (options.signal?.aborted || this.session === null || this.session.user) throw new DOMException("Request cancelled", "AbortError");
    return this.send(path, decode, options);
  }
  /** Finds out which visitor a signed-out reader became with their first save. */
  async learnVisitor(): Promise<void> {
    if (this.suspended || !this.session || this.session.user || this.session.visitor) return;
    await this.renewGuest();
  }
  // Requests refused together share one read; a second one would replace the first one's cookie.
  private renewGuest(): Promise<void> {
    return this.renewal ??= this.renewGuestToken().finally(() => { this.renewal = null; });
  }
  private async renewGuestToken(): Promise<void> {
    const version = this.sessionVersion, next = await this.getSession(), current = this.session;
    if (version !== this.sessionVersion || current === null) throw new DOMException("Session is being checked", "AbortError");
    if (!sameReader(current, next)) {
      this.onReaderChanged?.(next);
      throw new DOMException("Session owner changed", "AbortError");
    }
    // A workspace that started in the meantime names the reader from here on.
    const renewed = { csrfToken: next.csrfToken, visitor: next.visitor };
    this.session = { ...current, ...renewed };
    this.csrfToken = next.csrfToken;
    this.onGuestTokenRenewed?.(renewed);
  }
  private async send<T>(
    path: string,
    decode: (value: unknown, status: number) => T,
    options: Options,
  ): Promise<T> {
    if (!path.startsWith("/") || path.startsWith("//"))
      throw new Error("Invalid API path.");
    const method = options.method ?? "GET",
      mutation = method !== "GET",
      sessionVersion = this.sessionVersion;
    const companyPositions = /^\/companies\/[^/?]+\/positions(?:\?|$)/u.test(path);
    const publicRead = !mutation && !companyPositions && (path === '/session' || path === '/hiring-wire' || path === '/companies' || path.startsWith('/companies?') || path.startsWith('/companies/'));
    if ((this.suspended && !publicRead) || (companyPositions && this.session === null))
      throw new DOMException('Session is being checked', 'AbortError');
    if (mutation && !this.csrfToken)
      throw new ApiError(
        403,
        "csrf_unavailable",
        "Please reconnect before trying again.",
      );
    const body = mutation && options.body === undefined ? {} : options.body;
    const headers: Record<string, string> = { Accept: "application/json" };
    if (this.explicitRequestLocale !== null) headers["X-Justup-Locale"] = this.explicitRequestLocale;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (mutation && this.csrfToken) headers["X-CSRF-Token"] = this.csrfToken;
    if (options.key) headers["Idempotency-Key"] = options.key;
    const controller = new AbortController();
    if (!publicRead) this.privateRequests.add(controller);
    const stale = () => !publicRead && (sessionVersion !== this.sessionVersion || this.suspended);
    let cancel!: () => void;
    const cancellation = new Promise<never>((_, reject) => {
      cancel = () => reject(new DOMException('Request cancelled', 'AbortError'));
      controller.signal.addEventListener('abort', cancel, { once: true });
    });
    // Call it only once the caller's own cancellation is ruled out: what is left is the time limit.
    const timedOut = () => { if (controller.signal.aborted) throw new ApiError(0, "request_timeout", "The request timed out. Please try again."); };
    const abort = () => controller.abort(options.signal?.reason);
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    const timer = setTimeout(
      () =>
        controller.abort(new DOMException("Request timed out", "TimeoutError")),
      this.timeoutMs,
    );
    try {
      let response: Response;
      try {
        response = await Promise.race([this.fetcher("/api/v1" + path, {
          method,
          credentials: "same-origin",
          cache: "no-store",
          headers,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: controller.signal,
          ...(options.keepalive === undefined ? {} : { keepalive: options.keepalive }),
        }), cancellation]);
      } catch (error) {
        if (options.signal?.aborted || stale())
          throw new DOMException("Request cancelled", "AbortError");
        throw new ApiError(
          0,
          "network_unavailable",
          controller.signal.aborted
            ? "The request timed out. Please try again."
            : "The service is unavailable. Your accepted search has been kept.",
        );
      }
      if (options.signal?.aborted || stale())
        throw new DOMException("Request cancelled", "AbortError");
      timedOut();
      const commit = response.headers.get(RELEASE_HEADER), request = `${method} ${path.split('?')[0]}`;
      this.release.answered();
      let value: unknown;
      try {
        value = response.status === 204 ? undefined : await Promise.race([response.json(), cancellation]);
      } catch {
        if (options.signal?.aborted || stale())
          throw new DOMException("Request cancelled", "AbortError");
        timedOut();
        this.release.unreadable(commit, request);
        throw new ApiError(
          response.status,
          "invalid_response",
          "The service returned an unreadable response. Please retry.",
        );
      }
      if (options.signal?.aborted || stale())
        throw new DOMException("Request cancelled", "AbortError");
      timedOut();
      if (!response.ok) {
        const envelope =
          value !== null && typeof value === "object" && !Array.isArray(value)
            ? record(value)
            : {};
        const failure =
          envelope.error !== null &&
          typeof envelope.error === "object" &&
          !Array.isArray(envelope.error)
            ? record(envelope.error)
            : {};
        const code =
          typeof failure.code === "string" ? failure.code : "unavailable";
        const message =
          typeof failure.message === "string"
            ? failure.message
            : "The service could not complete this request.";
        const retryHeader = response.headers.get("Retry-After");
        const retry =
          retryHeader && /^\d+$/.test(retryHeader)
            ? Number(retryHeader)
            : undefined;
        // Another release may ask for this request in another form.
        if (response.status === 400 && code === "invalid_input") this.release.unreadable(commit, request);
        const error = new ApiError(
          response.status,
          code,
          message,
          typeof failure.requestId === "string" ? failure.requestId : undefined,
          retry,
          decodeErrorDetails(code, failure),
        );
        if (
          response.status === 401 &&
          path !== "/session" &&
          !options.endsSession &&
          sessionVersion === this.sessionVersion &&
          !(options.expectedVisitorReclamation && path === "/visitor/workspace" && method === "PATCH") &&
          ["unauthenticated", "session_expired"].includes(code)
        ) {
          const visitor = path.startsWith("/visitor/");
          if (visitor && this.onVisitorExpired) this.onVisitorExpired();
          else {
            this.setSession(null);
            if (!visitor) this.onSessionExpired?.();
          }
        }
        throw error;
      }
      try { const decoded = decode(value, response.status); this.release.read(request); return decoded; }
      catch (error) { this.release.unreadable(commit, request); throw error; }
    } finally {
      this.privateRequests.delete(controller);
      controller.signal.removeEventListener('abort', cancel);
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
    }
  }
  async streamResults(scope: SearchScope, searchId: string, revision: number, locale: InterfaceLocale,
    lastEventId: string | null, signal: AbortSignal, receive: (frame: EventFrame) => void): Promise<void> {
    if (this.suspended || signal.aborted) throw new DOMException('Session is being checked', 'AbortError');
    if (lastEventId !== null && !validEventId(lastEventId)) throw new TypeError('Invalid live event identity.');
    const controller = new AbortController(), version = this.sessionVersion;
    this.privateRequests.add(controller);
    const abort = () => controller.abort(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    const headersDeadline = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const path = liveResultsPath(scope, searchId, revision, locale), request = `GET ${path.split('?')[0]}`;
      const response = await this.fetcher(path, {
        credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'text/event-stream', ...(lastEventId ? { 'Last-Event-ID': lastEventId } : {}) }, signal: controller.signal,
      });
      clearTimeout(headersDeadline);
      const commit = response.headers.get(RELEASE_HEADER);
      this.release.answered();
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw new ApiError(response.status, 'live_unavailable', 'Live results are unavailable. Check again to reconnect.');
      }
      await readLiveResults(response, controller.signal, frame => {
        if (controller.signal.aborted || this.suspended || version !== this.sessionVersion) return;
        try { receive(frame); this.release.read(request); }
        catch (error) { this.release.unreadable(commit, request); throw error; }
      });
    } finally { clearTimeout(headersDeadline); signal.removeEventListener('abort', abort); this.privateRequests.delete(controller); }
  }
  getSession(signal?: AbortSignal) {
    return this.request("/session", decodeSession, { signal });
  }
  getHiringWire(signal?: AbortSignal) {
    return this.request("/hiring-wire", decodeHiringWire, { signal });
  }
  getWorkspace(scope: SearchScope, signal?: AbortSignal) {
    return this.request(`${scope === "visitor" ? "/visitor" : ""}/workspace`, decodeWorkspace, { signal });
  }
  saveWorkspace(scope: SearchScope, state: SavedWorkspaceState, expectedRevision: number, signal?: AbortSignal, expectedVisitorReclamation = false) {
    return this.request(`${scope === "visitor" ? "/visitor" : ""}/workspace`, decodeWorkspace, {
      method: "PATCH", body: { expectedRevision, ...state }, signal, keepalive: true, expectedVisitorReclamation: scope === "visitor" && expectedVisitorReclamation,
    });
  }
  recoverDraft(scope: SearchScope, draftId: string, action: "use" | "discard", expectedRevision: number, signal?: AbortSignal) {
    return this.request(`${scope === "visitor" ? "/visitor" : ""}/workspace/recovered-drafts/${id(draftId)}`, decodeWorkspace, {
      method: "POST", body: { expectedRevision, action }, signal,
    });
  }
  listSearches(signal?: AbortSignal, scope: SearchScope = "account") {
    return this.request(searchPath(scope), decodeSearchList, { signal });
  }
  getSearchOptions(signal?: AbortSignal, scope: SearchScope = "account") {
    return this.request(`${scope === "visitor" ? "/visitor" : ""}/search-options`, decodeSearchOptionsCatalogue, { signal });
  }
  updateSearchOptions(searchId: string, body: SearchOptions & { expectedRevision: number }, signal?: AbortSignal, scope: SearchScope = "account") {
    return this.request(`${searchPath(scope)}/${id(searchId)}/options`, value => decodeSearch(record(value).search), {
      method: "PATCH", body, signal,
    });
  }
  createSearch(
    body: { query: string; requestKey: string; options?: SearchOptions },
    signal?: AbortSignal,
    scope: SearchScope = "account",
  ) {
    return this.request(searchPath(scope), decodeSearchSubmission, {
      method: "POST",
      body,
      key: body.requestKey,
      signal,
    });
  }
  editSearch(
    searchId: string,
    body: { query: string; requestKey: string; expectedRevision: number },
    signal?: AbortSignal,
    scope: SearchScope = "account",
  ) {
    return this.request(`${searchPath(scope)}/${id(searchId)}`, decodeSearchSubmission, {
      method: "PATCH",
      body,
      key: body.requestKey,
      signal,
    });
  }
  confirmSearch(
    searchId: string,
    body: { proposalId: string; expectedRevision: number },
    key: string,
    signal?: AbortSignal,
    scope: SearchScope = "account",
  ) {
    return this.request(
      `${searchPath(scope)}/${id(searchId)}/confirm`,
      (value) => decodeSearch(record(value).search),
      { method: "POST", body, key, signal },
    );
  }
  deleteSearch(searchId: string, signal?: AbortSignal, scope: SearchScope = "account") {
    return this.request(`${searchPath(scope)}/${id(searchId)}`, ignored, {
      method: "DELETE",
      signal,
    });
  }
  getResults(
    searchId: string,
    revision: number,
    cursor?: string | null,
    signal?: AbortSignal,
    scope: SearchScope = "account",
    limit = 12,
  ) {
    const query = new URLSearchParams({
      revision: String(revision),
      limit: String(limit),
    });
    if (cursor) query.set("cursor", cursor);
    return this.request(
      `${searchPath(scope)}/${id(searchId)}/results?${query}`,
      decodeResults,
      { signal },
    );
  }
  /** Which of these shown rows are still results of the search. */
  getMatchingRows(searchId: string, revision: number, ids: readonly string[], signal: AbortSignal, scope: SearchScope) {
    return this.request(`${searchPath(scope)}/${id(searchId)}/results/shown`, value => decodeShownRows(value, searchId, revision, ids), {
      method: "POST", body: { revision, ids }, signal,
    });
  }
  getFollows(signal?: AbortSignal) {
    return this.request('/follows', decodeFollows, { signal });
  }
  updateFollow(companyId: string, followed: boolean, expectedRevision: number, signal?: AbortSignal) {
    return this.request(`/follows/${id(companyId)}`, decodeFollows, {
      method: 'PATCH', body: { followed, expectedRevision }, signal,
    });
  }
  getCompanyCataloguePage(query: string, cursor?: string | null, signal?: AbortSignal) {
    const params = new URLSearchParams({ q: query, limit: '20' });
    if (cursor) params.set('cursor', cursor);
    return this.request('/companies?' + params, decodeCompanyCataloguePage, { signal });
  }
  getAccountCompanyPage(view: AccountCatalogueView, query: string, cursor?: string | null, signal?: AbortSignal) {
    const params = new URLSearchParams({ view, q: query, limit: '20' });
    if (cursor) params.set('cursor', cursor);
    return this.request('/account/companies?' + params, value => decodeAccountCompanyPage(value, view), { signal });
  }
  prioritizeCompany(companyId: string, requestKey: string, signal?: AbortSignal) {
    return this.request(`/account/companies/${id(companyId)}/priority`, value => decodeCompanyRequest(record(value).request), {
      method: 'POST', body: { requestKey }, signal,
    });
  }
  /** The company at this ID. An earlier ID of it answers with the current one, which the caller goes on to. */
  getCompany(companyId: string, signal?: AbortSignal) {
    return this.request(
      `/companies/${id(companyId)}`,
      (value) => {
        const o = record(value);
        const company = decodeCompany(o.company ?? o);
        if (company.id !== companyId && o.movedFrom !== companyId) throw new TypeError('The company directory could not be verified. Please try again shortly.');
        return company;
      },
      { signal },
    );
  }
  getCompanyReport(companyId: string, signal?: AbortSignal) {
    return this.request(`/companies/${id(companyId)}/report`, value => decodeCompanyReport(value, companyId), { signal });
  }
  getCompanyPositions(companyId: string, cursor: string | null, signal?: AbortSignal) {
    const query = cursor ? '?' + new URLSearchParams({cursor}) : '';
    return this.request(`/companies/${id(companyId)}/positions${query}`, value => decodeCompanyPositions(value, companyId), {signal});
  }
  createCompanyRequest(
    body: {
      input: string;
      requestKey: string;
      domain?: string;
      careerUrl?: string;
      scope?: string;
    },
    signal?: AbortSignal,
  ) {
    return this.request("/company-requests", decodeRequestSubmission, {
      method: "POST",
      body,
      key: body.requestKey,
      signal,
    });
  }
  listCompanyRequests(signal?: AbortSignal) {
    return this.request("/company-requests", decodeRequestList, { signal });
  }
  acceptCompanyRequest(
    requestId: string,
    body: { candidateId: string; previewRevision: number },
    key: string,
    signal?: AbortSignal,
  ) {
    return this.request(
      `/company-requests/${id(requestId)}/accept`,
      (value) => decodeCompanyRequest(record(value).request),
      { method: "POST", body, key, signal },
    );
  }
  deleteCompanyRequest(requestId: string, signal?: AbortSignal) {
    return this.request(`/company-requests/${id(requestId)}`, ignored, {
      method: "DELETE",
      signal,
    });
  }
  getTask(taskId: string, signal?: AbortSignal, scope: SearchScope = "account") {
    return this.request(`${scope === "visitor" ? "/visitor" : ""}/tasks/${id(taskId)}`, decodeTask, { signal });
  }
  markViewed(jobId: string, scope: SearchScope, signal?: AbortSignal) {
    return this.request(`${scope === "visitor" ? "/visitor" : ""}/viewed`, ignored, {
      method: "POST", body: { jobId }, signal,
    });
  }
  /**
   * Asks for a sign-in code by mail. The reply never says whether the address has an account. Without `personCheck`, the
   * token of a finished check, the server refuses with `person_check_required` where nobody has signed in with this address
   * or the codes without a check are used up.
   */
  requestSignInCode(body: { email: string; acceptance: TermsAcceptance; personCheck?: string }, signal?: AbortSignal) {
    return this.request("/auth/code", ignored, { method: "POST", body, signal });
  }
  /** Signs in with the code last requested by this browser, creating the account on first use. Resolves with whether it was created now. */
  async signIn(code: string, signal?: AbortSignal): Promise<boolean> {
    const created = await this.request("/auth/session", (value, status) => { ignored(value); return status === 201; }, { method: "POST", body: { code }, signal });
    this.onAuthenticationChanged?.();
    return created;
  }
  /** Takes back an account whose address was changed within the last 14 days, using the verified sign-in code sent to the old address. */
  async undoAddressChange(code: string, signal?: AbortSignal): Promise<AddressUndoResult> {
    const result = await this.request("/auth/address-undo", decodeAddressUndoResult, { method: "POST", body: { code }, signal });
    this.onAuthenticationChanged?.();
    return result;
  }
  /** Mails a verification code to the requested new address; `personCheck` is sent when the browser is not known for that address. */
  requestAddressCode(body: { email: string; personCheck?: string }, signal?: AbortSignal) {
    return this.request("/account/address-code", ignored, { method: "POST", body, signal });
  }
  /** Confirms an address change with the code sent to the new address. */
  confirmAddressChange(code: string, signal?: AbortSignal): Promise<AddressChangeResult> {
    return this.request("/account/address", decodeAddressChangeResult, { method: "POST", body: { code }, signal });
  }
  /**
   * Asks for a hosted Stripe Checkout for one plan; the operation becomes ready with its URL. Without `acceptance`
   * the server refuses with `terms_acceptance_required` when the account has not accepted the current Terms.
   */
  startCheckout(plan: BillingPlan, requestKey: string, acceptance: TermsAcceptance | null, signal?: AbortSignal) {
    return this.request("/account/billing/checkout", decodeBillingOperation, { method: "POST", body: { plan, requestKey, ...(acceptance ? { acceptance } : {}) }, signal });
  }
  /** Asks for the hosted Stripe billing portal, where a subscriber updates the card and finds the invoices. */
  openBillingPortal(requestKey: string, signal?: AbortSignal) {
    return this.request("/account/billing/manage", decodeBillingOperation, { method: "POST", body: { requestKey }, signal });
  }
  /** Stops the renewal of the subscription or takes that back. Once the operation is ready, re-read the session. */
  changeRenewal(change: RenewalChange, requestKey: string, signal?: AbortSignal) {
    return this.request(`/account/billing/${change}-renewal`, decodeBillingOperation, { method: "POST", body: { requestKey }, signal });
  }
  /** Asks the server to compare its record of the subscription with Stripe's; then re-read the session. */
  reconcileBilling(requestKey: string, signal?: AbortSignal) {
    return this.request("/account/billing/reconcile", decodeBillingOperation, { method: "POST", body: { requestKey }, signal });
  }
  getBillingOperation(operationId: string, signal?: AbortSignal) {
    return this.request(`/account/billing/operations/${id(operationId)}`, decodeBillingOperation, { signal });
  }
  async logout(signal?: AbortSignal) {
    try {
      await this.request("/session/logout", ignored, { method: "POST", signal, endsSession: true });
    } catch (error) {
      // Already over, for example after an expiry or a sign-out in another tab: the reader is signed out.
      if (!(error instanceof ApiError && error.status === 401)) throw error;
    }
    this.onAuthenticationChanged?.();
  }
  /** Ends the sessions of this account from before this one. False: a later one is left, and only a new sign-in here can end it. */
  logoutOthers(signal?: AbortSignal) {
    return this.request("/session/logout-others", decodeOthersLoggedOut, { method: "POST", signal });
  }
  /** Mails a deletion code to the reader's address (or previous address during a 14-day undo window). `personCheck` is needed once the codes without a check are used up. */
  requestDeletionCode(body: { personCheck?: string; target?: DeletionCodeTarget } = {}, signal?: AbortSignal) {
    return this.request("/account/deletion-code", decodeDeletionCodeResponse, { method: "POST", body, signal });
  }
  async deleteAccount(code: string, key?: string, signal?: AbortSignal): Promise<DeleteAccountResult> {
    const result = await this.request("/account", decodeDeleteAccountResult, {
      method: "DELETE",
      body: { code },
      key,
      signal,
    });
    this.onAuthenticationChanged?.();
    return result;
  }
}
