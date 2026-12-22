import { openPage, pageHref } from '../../app/useRoute.ts';
import { useInterfaceLocale } from "../../i18n/LocaleProvider.tsx";
// A request records a supported identity, never an invented company or crawler start.
import { useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import type { ApiClient } from '../../api/client';
import type { CompanyRequestPrefill, Session } from '../../api/types';
import { CompanyMark } from '../../shared/CompanyMark';
import { canPrioritize, catalogueStatus, safeSourceUrl, useMonitoringClock, type MonitoringClock } from './presentation';
import { useCompanyRequest } from './useCompanyRequest';
import { CompanyRequestUpdates } from './CompanyRequestUpdates.tsx';

export interface CompanyRequestPageProps {
  onAccepted?: (() => void) | undefined;
  client: ApiClient;
  session: Session | null;
  active: boolean;
  monitoringClock?: MonitoringClock | null;
  onSignIn: (reason?: string) => void;
  accountEpoch: number;
  prefill: CompanyRequestPrefill | null;
  onPrefillConsumed: () => void;
  /** Opens the catalogue's Requested view. */
  onTrackRequests: () => void;
}
export function CompanyRequestPage({ client, session, active, onSignIn, accountEpoch, prefill, onPrefillConsumed, onTrackRequests, onAccepted, monitoringClock = null }: CompanyRequestPageProps) {
  const { t, locale, notice } = useInterfaceLocale();
  const [input, setInput] = useState('');
  const [scope, setScope] = useState('');
  const [clarification, setClarification] = useState('');
  const previousUser = useRef(session?.user?.id ?? null);
  const inputRef = useRef<HTMLInputElement>(null);
  // The lead field takes focus when it comes back: with a prefill, after an error, or for another company.
  const focusLead = useRef(false);
  const flow = useCompanyRequest(client, active, accountEpoch, onAccepted);
  useLayoutEffect(() => {
    if (!prefill) return;
    focusLead.current = true;
    flow.reset();
    setInput(prefill.input);
    setScope(prefill.scope ?? '');
    setClarification('');
    onPrefillConsumed();
  }, [prefill, onPrefillConsumed, flow.reset]);
  useLayoutEffect(() => {
    if (focusLead.current && active && !flow.request && !flow.busy && inputRef.current) {
      focusLead.current = false;
      inputRef.current.focus();
    }
  }, [active, flow.request, flow.busy, prefill]);
  useLayoutEffect(() => {
    const user = session?.user?.id ?? null;
    if (previousUser.current && previousUser.current !== user) { setInput(''); setScope(''); setClarification(''); }
    previousUser.current = user;
  }, [session?.user?.id, accountEpoch]);
  const request = flow.request;
  const canSubmit = !session?.user || session.capabilities.companyRequests === true;
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!session?.user) { onSignIn('Sign in to request a company. Your lead stays here.'); return; }
    if (!canSubmit || flow.busy) return;
    focusLead.current = true;
    void flow.resolveLookup(input.trim(), scope.trim() || null);
  }
  function submitClarification(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!request || !clarification.trim() || flow.busy) return;
    const next = `${request.input} — ${clarification.trim()}`; setClarification(''); void flow.resolveLookup(next, scope.trim() || null);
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
  const looking = flow.busy && (!request || request.status === 'pending');
  const website = safeSourceUrl(candidate?.websiteUrl);
  const evidence = [...new Set(candidate?.evidenceUrls?.flatMap(value => { const url = safeSourceUrl(value); return url ? [url] : []; }) || [])];
  return <section id="request-page" className="page" hidden={!active}>
    <a className="back" href={pageHref("companies", locale)}>{t("← Company catalogue")}</a>
    <div className="section-heading"><h1>{t("WANTED")}</h1><span className="eyebrow">{t("Request a company")}</span></div>
    <div className="request-layout">
      <aside><p className="request-lead">{t("Your next role could be")}<br />{t("at a company we don’t")}<br />{t("know about. Yet.")}</p>
        <ol className="request-steps"><li id="step-find" className={stage === 'find' ? 'active' : ''}><span>01</span>{" "}{t("Send us a lead")}</li><li id="step-confirm" className={stage === 'confirm' ? 'active' : ''}><span>02</span>{" "}{t("Confirm it’s the one")}</li><li id="step-add" className={stage === 'add' ? 'active' : ''}><span>03</span>{" "}{t("We start adding it")}</li></ol>
        <p className="request-note">{t("Plus members get priority.")}<br />{t("Help grow the edition.")}</p>
      </aside>
      <div id="request-content" aria-busy={flow.busy}>
        {looking ? <span className="looking" role="status"><span className="looking-mark" aria-hidden="true"><i></i><i></i><i></i></span>{t("Finding the company…")}</span>
        : !request ? <>
          <form id="request-form" className="request-form" onSubmit={submit}>
            <label htmlFor="request-query">{t("Company name or website")}</label>
            <div className="query-field">
              <input ref={inputRef} id="request-query" type="text" required maxLength={300} autoComplete="organization"
                placeholder={t("Name or website")} value={input} onChange={event => setInput(event.target.value)} />
              <button className="search-submit" type="submit" disabled={!canSubmit}>{t("Find company")}{" "}<span aria-hidden="true">↵</span></button>
            </div>
            <p className="helper">{t("We’ll find the company first. You confirm it before we add it.")}</p>
            <label htmlFor="request-scope">{t("What to include")}{" "}<span className="small-print">{t("(optional)")}</span></label>
            <div className="query-field">
              <input id="request-scope" type="text" maxLength={500}
                value={scope} onChange={event => setScope(event.target.value)}
                placeholder={t("A particular division or career page")} />
            </div>
          </form>
          {!canSubmit ? <p className="helper">{t("Company requests are unavailable right now. Please try again later.")}</p> : null}
        </> : request.status === 'pending' ? <button id="refresh-request" className="button outline" onClick={() => void flow.refresh()}>{t("Check again")}</button>
        : listedId && candidate && status ? <>
          <div className="candidate"><span className="eyebrow">{t("Already in our catalogue")}</span><div className="candidate-heading"><CompanyMark company={candidate} /><h2>{candidate.name}</h2></div>
            {candidate.description ? <p>{candidate.description}</p> : null}
            <span className={`status ${status.tone}`}>{status.label}</span>
            {status.note ? <p className="status-note">{status.note}</p> : null}
          </div>
          <div className="candidate-actions">{canPrioritize(status)
            ? <button className="button dark" id="accept-company" disabled={flow.busy} onClick={() => { if (session?.access.fullAccess) void flow.accept(); else openPage(pageHref('membership', locale)); }}>{t("Yes, request priority ↗")}</button>
            : <button className="button dark" id="open-company" onClick={() => { flow.discard(); openPage(pageHref('company', locale, listedId)); }}>{t("See company coverage ↗")}</button>}
            <button className="text-link" id="reject-company" disabled={flow.busy} onClick={() => void flow.reject()}>{t("Not this company")}</button></div>
        </> : request.status === 'candidate' && candidate ? <>
          <div className="candidate"><span className="eyebrow">{t("Company found")}</span><div className="candidate-heading"><CompanyMark company={candidate} /><h2>{candidate.name}</h2></div>
            {candidate.description ? <p>{candidate.description}</p> : null}
            {website ? <a className="text-link" href={website} target="_blank" rel="noopener noreferrer">{t("Check company website ↗")}</a> : null}
            {evidence.length ? <p className="small-print">{t("Sources:")} {evidence.map((url, index) => <span key={url}>{index > 0 ? ' · ' : ''}<a href={url} target="_blank" rel="noopener noreferrer">{new URL(url).hostname} ↗</a></span>)}</p> : null}
          </div>
          <div className="candidate-actions"><button className="button dark" id="accept-company" disabled={flow.busy || request.previewRevision === null} onClick={() => void flow.accept()}>{t("Yes, that’s the one ↗")}</button><button className="text-link" id="reject-company" disabled={flow.busy} onClick={() => void flow.reject()}>{t("Not this company")}</button></div>
        </> : request.status === 'clarification' ? <>
          <h2>{t("A little more to go on.")}</h2><p>{request.clarification || t('Which company did you mean?')}</p>
          <form id="clarification-form" onSubmit={submitClarification}><label htmlFor="company-clarification">{t("More details")}</label><div className="query-field"><input id="company-clarification" required disabled={flow.busy} maxLength={500} placeholder={t("Website, industry, or the full name")} value={clarification} onChange={event => setClarification(event.target.value)} /><button className="search-submit" type="submit" disabled={flow.busy}>{t("Continue ↗")}</button></div></form>
        </> : request.status === 'unresolved' ? <>
          <h2>{t("No confirmed match.")}</h2><p>{request.reason === 'research_limit_day' ? t("Company research has reached today’s limit. Try again after 00:00 UTC.")
            : request.reason === 'research_limit_month' ? t("Company research has reached Justup’s limit for the last 32 days. Try again in a few days; room returns each day at 00:00 UTC.")
            : request.reason === 'research_unavailable' ? t("Company requests are unavailable right now. Please try again later.")
            : t('We couldn’t confidently identify this company. Try its website or full name.')}</p><button className="button outline" id="new-request" onClick={flow.reset}>{t("Try another lead")}</button>
        </> : request.status === 'accepted' ? <>
          <p className="success-stamp" aria-hidden="true">{t("On the list.")}</p>
          <h2 className="success-copy">{t("{company} is in the catalogue.", { company: candidate?.name ?? request.input })}</h2>
          {status?.tone === 'configuring' ? <p>{t("Its company profile is ready. Next, we’ll start checking its career page for jobs.")}</p> : null}
          {status ? <div className="candidate"><span className={`status ${status.tone}`}>{status.label}</span>
            {request.priority ? <p className="status-note">{request.priority === 'premium' ? `${t("Plus priority")} · ${t("Your request gets priority.")}` : t("Standard request")}</p> : null}</div> : null}
          <div className="candidate-actions">{addedId ? <a className="button dark" href={pageHref("company", locale, addedId)}>{t("See the company ↗")}</a> : null}
            <a className="text-link" href={pageHref("companies", locale)} onClick={onTrackRequests}>{t("Track your request")}</a></div>
          {status?.tone === 'configuring' ? <p className="small-print">{t("Jobs will appear once we start checking the company’s career page.")}</p> : null}
        </> : <><h2>{t("Request unavailable.")}</h2><p>{t("The service returned an unknown request state.")}</p><button className="button outline" onClick={flow.reset}>{t("Start again")}</button></>}
        <p id="request-status" role="status">{notice(flow.error)}</p>
        {flow.error && request?.status === 'pending' ? <button className="text-link" disabled={flow.busy} onClick={flow.reset}>{t("Try another lead")}</button> : null}
      </div>
    </div>
    <CompanyRequestUpdates client={client} owner={session?.user?.id} active={active} latest={request} monitoringClock={monitoringClock} />
  </section>;
}
