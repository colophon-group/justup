import { pageHref } from '../../app/useRoute.ts';
import { useInterfaceLocale } from "../../i18n/LocaleProvider.tsx";
import { dailyResetTime } from "../../i18n/locales.ts";
// A request records a supported identity, never an invented company or crawler start.
import { useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import type { ApiClient } from '../../api/client';
import type { CompanyRequestPrefill, Session } from '../../api/types';
import { CompanyMark } from '../../shared/CompanyMark';
import { coverageLabel, safeSourceUrl, type MonitoringClock } from './presentation';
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
}
export function CompanyRequestPage({ client, session, active, onSignIn, accountEpoch, prefill, onPrefillConsumed, onAccepted, monitoringClock = null }: CompanyRequestPageProps) {
  const { t, locale, notice } = useInterfaceLocale();
  const [input, setInput] = useState('');
  const [scope, setScope] = useState('');
  const [clarification, setClarification] = useState('');
  const previousUser = useRef(session?.user?.id ?? null);
  const inputRef = useRef<HTMLInputElement>(null);
  const focusPrefill = useRef(false);
  const flow = useCompanyRequest(client, active, accountEpoch, onAccepted);
  useLayoutEffect(() => {
    if (!prefill) return;
    focusPrefill.current = true;
    flow.reset();
    setInput(prefill.input);
    setScope(prefill.scope ?? '');
    setClarification('');
    onPrefillConsumed();
  }, [prefill, onPrefillConsumed, flow.reset]);
  useLayoutEffect(() => {
    if (focusPrefill.current && active && !flow.request && !flow.busy && inputRef.current) {
      focusPrefill.current = false;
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
    if (canSubmit && !flow.busy) void flow.resolveLookup(input.trim(), scope.trim() || null);
  }
  function submitClarification(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!request || !clarification.trim() || flow.busy) return;
    const next = `${request.input} — ${clarification.trim()}`; setClarification(''); void flow.resolveLookup(next, scope.trim() || null);
  }
  const stage = request?.status === 'accepted' ? 'recorded' : request?.status === 'candidate' ? 'confirm' : 'find';
  const candidate = request?.candidate;
  const publishedCompanyId = request?.companyId ?? request?.company?.id;
  const website = safeSourceUrl(candidate?.websiteUrl);
  const evidence = [...new Set(candidate?.evidenceUrls?.flatMap(value => { const url = safeSourceUrl(value); return url ? [url] : []; }) || [])];
  return <section id="request-page" className="page" hidden={!active}>
    <a className="back" href={pageHref("companies", locale)}>{t("← Company catalogue")}</a>
    <div className="section-heading"><h1>{t("WANTED")}</h1><span className="eyebrow">{t("Request a company")}</span></div>
    <div className="request-layout">
      <aside><p className="request-lead">{t("Your next role could be")}<br />{t("at a company we don’t")}<br />{t("know about. Yet.")}</p>
        <ol className="request-steps"><li id="step-find" className={stage === 'find' ? 'active' : ''}><span>01</span>{" "}{t("Send us a lead")}</li><li id="step-confirm" className={stage === 'confirm' ? 'active' : ''}><span>02</span>{" "}{t("Confirm it’s the one")}</li><li id="step-add" className={stage === 'recorded' ? 'active' : ''}><span>03</span>{" "}{t("Request recorded")}</li></ol>
        <p className="request-note">{t("Help grow the edition.")}<br />{t("One good lead at a time.")}</p>
      </aside>
      <div id="request-content" aria-busy={flow.busy}>
        {!request ? <>
          <form id="request-form" className="request-form" onSubmit={submit}>
            <label htmlFor="request-query">{t("Company name or website")}</label><div className="query-field"><input ref={inputRef} id="request-query" type="text" required disabled={flow.busy} maxLength={500} autoComplete="organization" placeholder={t("A name. We’ll check the facts.")} value={input} onChange={event => setInput(event.target.value)} /></div>
            <label htmlFor="request-scope">{t("What to include")}{" "}<span className="small-print">{t("(optional)")}</span></label>
            <div className="query-field">
              <input id="request-scope" type="text" disabled={flow.busy} maxLength={500}
                value={scope} onChange={event => setScope(event.target.value)}
                placeholder={t("A particular division or career page")} />
            </div>
            <p className="helper">{t("Give us a lead. You’ll confirm the company before we record your request.")}</p>
            <button className="button dark" type="submit" disabled={flow.busy || !canSubmit}>{t("Find company ↗")}</button>
          </form>
          {!canSubmit ? <p className="helper">{t("Company requests are unavailable right now. Please try again later.")}</p> : null}
        </> : request.status === 'pending' ? <>
          <h2>{t("Checking the lead.")}</h2><p>{t("We’re looking for the right company. You’ll confirm the match before we record it.")}</p>
          <button id="refresh-request" className="button outline" disabled={flow.busy} onClick={() => void flow.refresh()}>{t("Check again")}</button>
          {flow.busy ? <span className="request-progress" role="status">{t("Following your lead…")}</span> : null}
        </> : request.status === 'candidate' && candidate ? <>
          <div className="candidate"><span className="eyebrow">{t("Company found · please confirm")}</span><div className="candidate-heading"><CompanyMark company={candidate} /><h2>{candidate.name}</h2></div>
            {candidate.description ? <p>{candidate.description}</p> : null}
            {website ? <a className="text-link" href={website} target="_blank" rel="noopener noreferrer">{t("Check company website ↗")}</a> : null}
            <p>{coverageLabel(candidate.coverage?.state, locale)}</p>
            {evidence.length ? <p className="small-print">{t("Sources:")} {evidence.map((url, index) => <span key={url}>{index > 0 ? ' · ' : ''}<a href={url} target="_blank" rel="noopener noreferrer">{new URL(url).hostname} ↗</a></span>)}</p> : null}
          </div>
          <div className="candidate-actions"><button className="button dark" id="accept-company" disabled={flow.busy || request.previewRevision === null} onClick={() => void flow.accept()}>{t("Yes, that’s the one ↗")}</button><button className="text-link" id="reject-company" disabled={flow.busy} onClick={() => void flow.reject()}>{t("Not this company")}</button></div>
        </> : request.status === 'clarification' ? <>
          <h2>{t("A little more to go on.")}</h2><p>{request.clarification || t('Which company did you mean?')}</p>
          <form id="clarification-form" onSubmit={submitClarification}><label htmlFor="company-clarification">{t("More details")}</label><div className="query-field"><input id="company-clarification" required disabled={flow.busy} maxLength={500} placeholder={t("Website, industry, or the full name")} value={clarification} onChange={event => setClarification(event.target.value)} /></div><button className="button dark" disabled={flow.busy}>{t("Continue ↗")}</button></form>
        </> : request.status === 'unresolved' ? <>
          <h2>{t("No confirmed match.")}</h2><p>{request.reason === 'research_limit_free' ? t("Today’s free company requests are used up. They are back at {time}.", { time: dailyResetTime(locale) })
            : request.reason === 'research_limit_free_month' ? t("Free company requests have reached their limit for the last 32 days. Try again later.")
            : request.reason === 'research_limit_day' ? t("Company research has reached today’s limit. Try again after {time}.", { time: dailyResetTime(locale) })
            : request.reason === 'research_limit_month' ? t("Company research has reached Justup’s limit for the last 32 days. Try again in a few days; room returns each day at 00:00 UTC.")
            : request.reason === 'research_unavailable' ? t("Company requests are unavailable right now. Please try again later.")
            : t('We couldn’t confidently identify this company. Try its website or full name.')}</p><button className="button outline" id="new-request" onClick={flow.reset}>{t("Try another lead")}</button>
        </> : request.status === 'accepted' ? <>
          <h2>{t("On the record.")}</h2><p>{request.message || t('Your company request is recorded. Career-page collection is not confirmed.')}</p>
          {publishedCompanyId ? <a className="button dark" href={pageHref("company", locale, publishedCompanyId)}>{t("View company ↗")}</a> : <a className="button outline" href={pageHref("companies", locale)}>{t("Company catalogue ↗")}</a>}
        </> : <><h2>{t("Request unavailable.")}</h2><p>{t("The service returned an unknown request state.")}</p><button className="button outline" onClick={flow.reset}>{t("Start again")}</button></>}
        <p id="request-status" role="status">{notice(flow.error) || (!request && flow.busy ? t('Following your lead…') : '')}</p>
        {flow.error && request?.status === 'pending' ? <button className="text-link" disabled={flow.busy} onClick={flow.reset}>{t("Try another lead")}</button> : null}
      </div>
    </div>
    <CompanyRequestUpdates client={client} owner={session?.user?.id} active={active} latest={request} monitoringClock={monitoringClock} />
  </section>;
}
