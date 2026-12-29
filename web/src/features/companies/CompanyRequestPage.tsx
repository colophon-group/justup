import { openPage, pageHref } from '../../app/useRoute.ts';
import { useInterfaceLocale } from "../../i18n/LocaleProvider.tsx";
import { dailyResetTime } from "../../i18n/locales.ts";
import { useDailyResetPassed } from "../../i18n/useDailyResetPassed.ts";
// A request records a supported identity, never an invented company or crawler start.
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import type { ApiClient } from '../../api/client';
import type { CompanyRequestPrefill, Session } from '../../api/types';
import { CompanyMark } from '../../shared/CompanyMark';
import { canPrioritize, catalogueStatus, isBeingAdded, safeSourceUrl, useMonitoringClock, type MonitoringClock } from './presentation';
import { useCompanyRequest } from './useCompanyRequest';
import { CompanyRequestUpdates } from './CompanyRequestUpdates.tsx';
import type { UnsentLead } from './unsentLead.ts';

/** The longest lead the server accepts, with any details added to it. */
const LEAD_LIMIT = 300;
const DETAILS_JOIN = ' — ';

export interface CompanyRequestPageProps {
  /** The server follows a company as its request is confirmed, and may end that when the request is deleted. */
  onFollowsChanged?: (() => void) | undefined;
  client: ApiClient;
  session: Session | null;
  active: boolean;
  monitoringClock?: MonitoringClock | null;
  onSignIn: (reason?: string) => void;
  accountEpoch: number;
  /** Outlives this page's content when the session changes. */
  unsent: UnsentLead;
  prefill: CompanyRequestPrefill | null;
  onPrefillConsumed: () => void;
  /** Opens the catalogue's Requested view. */
  onTrackRequests: () => void;
}
export function CompanyRequestPage({ client, session, active, onSignIn, accountEpoch, unsent, prefill, onPrefillConsumed, onTrackRequests, onFollowsChanged, monitoringClock = null }: CompanyRequestPageProps) {
  const { t, locale, notice } = useInterfaceLocale();
  const account = session?.user?.id ?? null;
  const [input, setInput] = useState('');
  const [scope, setScope] = useState('');
  // Details typed for one question; they stay until that question is answered.
  const [clarification, setClarification] = useState<{ requestId: string; text: string } | null>(null);
  // A lead sent before the session is known goes out once it is. Editing the lead or leaving the page takes it back.
  const [waiting, setWaiting] = useState(false);
  const content = useRef<HTMLDivElement>(null);
  // Set by each action: the step it leads to takes focus on its heading or field.
  const moveFocus = useRef(false);
  const [lastDeleted, setLastDeleted] = useState<string | null>(null);
  const flow = useCompanyRequest(client, active, accountEpoch, onFollowsChanged);
  function editLead(input: string, scope: string) {
    setInput(input); setScope(scope); setWaiting(false);
    unsent.write(account, { input, scope });
  }
  useLayoutEffect(() => {
    const lead = unsent.read(account);
    setInput(lead?.input ?? ''); setScope(lead?.scope ?? ''); setClarification(null);
  }, [account, unsent]);
  useLayoutEffect(() => {
    if (!prefill) return;
    moveFocus.current = true;
    flow.reset();
    editLead(prefill.input, prefill.scope ?? '');
    setClarification(null);
    onPrefillConsumed();
  }, [prefill, onPrefillConsumed, flow.reset]);
  useLayoutEffect(() => {
    if (!moveFocus.current || !active || flow.busy) return;
    const target = content.current?.querySelector<HTMLElement>('[data-step-focus]');
    if (!target) return;
    moveFocus.current = false;
    target.focus();
  }, [active, flow.request, flow.busy, prefill, lastDeleted]);
  // The form starts empty after a finished request.
  useLayoutEffect(() => { if (flow.request?.status === 'accepted') editLead('', ''); }, [flow.request]);
  const request = flow.request;
  const dailyLimit = ['research_limit_own', 'research_limit_free', 'research_limit_day'].includes(request?.reason ?? '');
  const limitOver = useDailyResetPassed(dailyLimit && request?.reasonAt ? Date.parse(request.reasonAt) : null);
  const details = clarification?.requestId === request?.id ? clarification?.text ?? '' : '';
  // A question about the link itself is answered with another one, which replaces the lead.
  const replacesLead = request?.status === 'clarification' && request.reason !== undefined;
  const detailsLimit = replacesLead ? LEAD_LIMIT : Math.max(0, LEAD_LIMIT - (request?.input.length ?? 0) - DETAILS_JOIN.length);
  // Signing in comes before a request. While sign-in is closed, the page says so before a lead is written.
  // Paused codes do not close it: the sign-in dialog says when codes are sent again, and the lead stays here.
  const signInClosed = !!session && !session.user && !session.authentication.loginEnabled;
  const canSubmit = !signInClosed && (!session?.user || session.capabilities.companyRequests === true);
  function act(action: () => unknown) { moveFocus.current = true; void action(); }
  /** Back to the form with the lead as it was sent, details included. */
  function startOver() { act(() => { if (request) editLead(request.input, scope); flow.reset(); }); }
  function requestDeleted(id: string, last: boolean) {
    // A deleted request's ending has nothing left to show.
    if (flow.request?.id === id) flow.reset();
    // The list is gone with its last request; the current step takes the focus once the dialog has closed.
    if (last) { moveFocus.current = true; setLastDeleted(id); }
  }
  /** The lead with these details, as it is looked up next. */
  function withDetails(text: string) { return replacesLead || !request ? text : request.input + DETAILS_JOIN + text; }
  function editDetails(text: string) {
    if (!request) return;
    setClarification({ requestId: request.id, text });
    unsent.write(account, { input: text.trim() ? withDetails(text) : request.input, scope });
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (session) sendLead(session); else setWaiting(true);
  }
  function sendLead(current: Session) {
    if (signInClosed) return;
    if (!current.user) { onSignIn('Sign in to request a company. Your lead stays here.'); return; }
    if (!canSubmit || flow.busy) return;
    act(() => flow.resolveLookup(input.trim(), scope.trim() || null));
  }
  useEffect(() => {
    if (!waiting || (active && !session)) return;
    setWaiting(false);
    if (active && session) sendLead(session);
  }, [waiting, active, session]);
  function submitClarification(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!request || !details.trim() || flow.busy) return;
    act(() => flow.resolveLookup(withDetails(details.trim()), scope.trim() || null));
  }
  const candidate = request?.candidate;
  const setup = request?.setup ?? candidate?.setup;
  const at = useMonitoringClock([setup], active ? monitoringClock : null);
  // Set for a lookup the catalogue answered: that company is opened or prioritised, not requested.
  const listedId = request?.status === 'candidate' ? request.companyId : undefined;
  const status = candidate && (listedId || request?.status === 'accepted')
    ? catalogueStatus({ ...candidate, ...(setup ? { setup } : {}) }, locale, at) : null;
  const addedId = request?.companyId ?? request?.company?.id;
  const stage = request?.status === 'accepted' ? 'add' : request?.status === 'candidate' || request?.status === 'clarification' ? 'confirm' : 'find';
  const looking = flow.busy && (!request || request.status === 'pending' || request.status === 'clarification');
  const unresolved = request?.status !== 'unresolved' ? '' : limitOver ? t("This request reached a daily limit that has since been renewed. Try again.")
    : request.reason === 'research_limit_own' ? t("You have reached today’s limit for company requests. New requests are back at {time}.", { time: dailyResetTime(locale) })
    : request.reason === 'research_limit_free' ? t("Today’s free company requests are used up. They are back at {time}.", { time: dailyResetTime(locale) })
    : request.reason === 'research_limit_free_month' ? t("Free company requests have reached their limit for the last 32 days. Try again later.")
    : request.reason === 'research_limit_day' ? t("Company research has reached today’s limit. Try again after {time}.", { time: dailyResetTime(locale) })
    : request.reason === 'research_limit_month' ? t("Company research has reached Justup’s limit for the last 32 days. Try again in a few days; room returns each day at 00:00 UTC.")
    : request.reason === 'research_interrupted' ? t("The search for this company was interrupted. You can try again now.")
    : request.reason === 'research_unavailable' ? t("Company requests are unavailable right now. Please try again later.")
    : request.inputWebsite ? t('We couldn’t confirm the company on this website. Check the address or try the company’s full name.')
    : t('We couldn’t confidently identify this company. Try its website or full name.');
  const question = request?.status !== 'clarification' ? ''
    : request.reason === 'official_website_needed' ? t("Enter the company’s official website, with https://. Links to application portals don’t work here.")
    : request.reason === 'websites_conflict' ? t("These links lead to different websites. Which one is the company’s official website?")
    : request.clarification || t('Which company did you mean?');
  const added = request?.status === 'accepted' ? t(isBeingAdded(candidate) ? "{company} is being added." : "{company} is in the catalogue.", { company: candidate?.name ?? request.input }) : '';
  const outcome = added || (question ? `${t("A little more to go on.")} ${question}` : unresolved ? `${t("No confirmed match.")} ${unresolved}`
    : request?.status === 'candidate' && candidate ? `${t(listedId ? "Already in our catalogue" : "Company found")}: ${candidate.name}` : '');
  const website = safeSourceUrl(candidate?.websiteUrl);
  const evidence = [...new Set(candidate?.evidenceUrls?.flatMap(value => { const url = safeSourceUrl(value); return url ? [url] : []; }) || [])];
  return <section id="request-page" className="page" hidden={!active}>
    <a className="back" href={pageHref("companies", locale)}>{t("← Company catalogue")}</a>
    <div className="section-heading"><h1>{t("WANTED")}</h1><span className="eyebrow">{t("Request a company")}</span></div>
    <div className="request-layout">
      <aside><p className="request-lead">{t("Your next role could be")}<br />{t("at a company we don’t")}<br />{t("know about. Yet.")}</p>
        <ol className="request-steps"><li id="step-find" className={stage === 'find' ? 'active' : ''}><span>01</span>{" "}{t("Send us a lead")}</li><li id="step-confirm" className={stage === 'confirm' ? 'active' : ''}><span>02</span>{" "}{t("Confirm it’s the one")}</li><li id="step-add" className={stage === 'add' ? 'active' : ''}><span>03</span>{" "}{t("We add it")}</li></ol>
        <p className="request-note">{session?.plusOnSale ? <>{t("Plus members get priority.")}<br /></> : null}{t("Help grow the edition.")}</p>
      </aside>
      <div id="request-content" ref={content}>
        {looking ? null : !request ? <>
          <p id="request-closed" role="status" hidden={!signInClosed}>{t("Sign-in is unavailable right now. Try again later.")}</p>
          <form id="request-form" className="request-form" onSubmit={submit}>
            <label htmlFor="request-query">{t("Company name or website")}</label>
            <div className="query-field">
              <input data-step-focus id="request-query" type="text" required maxLength={LEAD_LIMIT} autoComplete="organization"
                placeholder={t("Name or website")} value={input} readOnly={signInClosed} onChange={event => editLead(event.target.value, scope)} />
              <button className="search-submit" type="submit" disabled={!canSubmit} aria-busy={waiting || undefined}>{t("Find company")}{" "}<span aria-hidden="true">↵</span></button>
            </div>
            <p className="helper">{t("We’ll find the company first. You confirm it before we add it.")}</p>
            <label htmlFor="request-scope">{t("What to include")}{" "}<span className="small-print">{t("(optional)")}</span></label>
            <div className="query-field">
              <input id="request-scope" type="text" maxLength={500}
                value={scope} readOnly={signInClosed} onChange={event => editLead(input, event.target.value)}
                placeholder={t("A particular division or career page")} />
            </div>
          </form>
          {!canSubmit && !signInClosed ? <p className="helper">{t("Company requests are unavailable right now. Please try again later.")}</p> : null}
        </> : request.status === 'pending' ? <button data-step-focus id="refresh-request" className="button outline" onClick={() => act(flow.refresh)}>{t("Check again")}</button>
        : listedId && candidate && status ? <>
          <div className="candidate"><span className="eyebrow">{t("Already in our catalogue")}</span><div className="candidate-heading"><CompanyMark company={candidate} /><h2 data-step-focus tabIndex={-1}>{candidate.name}</h2></div>
            {candidate.description ? <p>{candidate.description}</p> : null}
            <span className={`status ${status.tone}`}>{status.label}</span>
            {status.note ? <p className="status-note">{status.note}</p> : null}
          </div>
          <div className="candidate-actions">{canPrioritize(status) && (session?.access.fullAccess || session?.plusOnSale)
            ? <button className="button dark" id="accept-company" disabled={flow.busy} onClick={() => { if (session?.access.fullAccess) act(flow.accept); else openPage(pageHref('membership', locale)); }}>{t("Yes, request priority ↗")}</button>
            : <button className="button dark" id="open-company" onClick={() => { flow.discard(); openPage(pageHref('company', locale, listedId)); }}>{t("See company coverage ↗")}</button>}
            <button className="text-link" id="reject-company" disabled={flow.busy} onClick={() => act(flow.reject)}>{t("Not this company")}</button></div>
        </> : request.status === 'candidate' && candidate ? <>
          <div className="candidate"><span className="eyebrow">{t("Company found")}</span><div className="candidate-heading"><CompanyMark company={candidate} /><h2 data-step-focus tabIndex={-1}>{candidate.name}</h2></div>
            {candidate.description ? <p>{candidate.description}</p> : null}
            {website ? <a className="text-link" href={website} target="_blank" rel="noopener noreferrer">{t("Check company website ↗")}</a> : null}
            {evidence.length ? <p className="small-print">{t("Sources:")} {evidence.map((url, index) => <span key={url}>{index > 0 ? ' · ' : ''}<a href={url} target="_blank" rel="noopener noreferrer">{new URL(url).hostname} ↗</a></span>)}</p> : null}
          </div>
          <div className="candidate-actions"><button className="button dark" id="accept-company" disabled={flow.busy || request.previewRevision === null} onClick={() => act(flow.accept)}>{t("Yes, that’s the one ↗")}</button><button className="text-link" id="reject-company" disabled={flow.busy} onClick={() => act(flow.reject)}>{t("Not this company")}</button></div>
        </> : request.status === 'clarification' ? <>
          <h2>{t("A little more to go on.")}</h2><p>{question}</p>
          {detailsLimit ? <form id="clarification-form" onSubmit={submitClarification}><label htmlFor="company-clarification">{t("More details")}</label>
            <div className="query-field"><input data-step-focus id="company-clarification" required maxLength={detailsLimit} placeholder={t("Website, industry, or the full name")}
              value={details} onChange={event => editDetails(event.target.value)} />
              <button className="search-submit" type="submit">{t("Continue ↗")}</button></div></form>
            : <button data-step-focus className="button outline" onClick={startOver}>{t("Try another lead")}</button>}
        </> : request.status === 'unresolved' ? <>
          <h2 data-step-focus tabIndex={-1}>{t("No confirmed match.")}</h2><p>{unresolved}</p><button className="button outline" id="new-request" onClick={startOver}>{t("Try another lead")}</button>
        </> : request.status === 'accepted' ? <>
          <p className="success-stamp" aria-hidden="true">{t("On the list.")}</p>
          <h2 data-step-focus tabIndex={-1} className="success-copy">{added}</h2>
          {isBeingAdded(candidate) ? <p>{t("We review requests one by one.")}{" "}{t("For now, only people who requested this company can see it.")}</p> : null}
          {status ? <div className="candidate"><span className={`status ${status.tone}`}>{status.label}</span>
            {request.priority ? <p className="status-note">{request.priority === 'premium' ? `${t("Priority request")} · ${t("Your request gets priority.")}` : t("Standard request")}</p> : null}</div> : null}
          <div className="candidate-actions">{addedId ? <a className="button dark" href={pageHref("company", locale, addedId)}>{t("See the company ↗")}</a> : null}
            <a className="text-link" href={pageHref("companies", locale)} onClick={onTrackRequests}>{t("Track your request")}</a></div>
          {isBeingAdded(candidate) ? <p className="small-print">{t("Jobs will appear once we start checking the company’s career page.")}</p> : null}
        </> : <><h2 data-step-focus tabIndex={-1}>{t("Request unavailable.")}</h2><p>{t("The service returned an unknown request state.")}</p><button className="button outline" onClick={startOver}>{t("Start again")}</button></>}
        <p id="request-status" role="status">{looking ? <span className="looking"><span className="looking-mark" aria-hidden="true"><i></i><i></i><i></i></span>{t("Finding the company…")}</span>
          : flow.error ? notice(flow.error) : <span className="sr-only">{waiting ? t("Waiting for the connection. Your text is kept.") : outcome}</span>}</p>
        {flow.error && request?.status === 'pending' ? <button className="text-link" disabled={flow.busy} onClick={startOver}>{t("Try another lead")}</button> : null}
      </div>
    </div>
    <CompanyRequestUpdates client={client} owner={session?.user?.id} active={active} latest={request} monitoringClock={monitoringClock} onFollowsChanged={onFollowsChanged} onDeleted={requestDeleted} />
  </section>;
}
