// The company hiring report. Every section renders only from facts the company and its report supply.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { FollowButton, FollowNotice } from "./FollowButton.tsx";
import type { FollowControl } from "./useFollows.ts";
import type { AskToSignIn } from '../../app/useSignedIn.ts';
import { PriorityControl } from './CompaniesPage.tsx';
import type { RequestedCompanies } from './useRequestedCompanies.ts';
import { pageHref, replaceLocation } from '../../app/useRoute.ts';
import { useInterfaceLocale } from "../../i18n/LocaleProvider.tsx";
import { ApiError, type ApiClient, errorText, isAbortError } from '../../api/client';
import type { PublicDocumentState } from '../../public/metadata.ts';
import type { Company, CompanyReport } from '../../api/types';
import { CompanyMark } from '../../shared/CompanyMark';
import { useFocusAfterRemoval } from '../../shared/useFocusAfterRemoval.ts';
import { canPrioritize, catalogueStatus, coverageLabel, isBeingAdded, listingsUpdated, monitoringLabel, reportDate, useMonitoringClock, type MonitoringClock } from './presentation';
import { HiringOverTime } from './HiringOverTime.tsx';
import { ListingNotes, ReportMetrics, ReportSalaries, RoleMix, hasListingNotes, hasMetrics, hasWithheld, listingsPaused } from './ReportFigures.tsx';
import { CompanyGlobe } from './CompanyGlobe';
import { CompanyPositions } from './CompanyPositions.tsx';

function ReportPending({ beingAdded, children }: { beingAdded: boolean; children: ReactNode }) {
  const { t } = useInterfaceLocale();
  return <section className="report-pending" aria-labelledby="report-pending-title">
    <span className="report-pending-mark" aria-hidden="true">↗</span>
    <div>
      <span className="eyebrow">{t('ON OUR RADAR')}</span>
      <h2 id="report-pending-title">{t('No report yet.')}</h2>
      <p>{beingAdded ? `${t('For now, only people who requested this company can see it.')} ` : ''}{t('Its hiring history starts when we begin checking the career pages.')}</p>
      {children}
    </div>
  </section>;
}

function ReportRecord({ report, pending, failed, onRetry }: { report: CompanyReport | null; pending: boolean; failed: boolean; onRetry: () => void }) {
  const { t, locale } = useInterfaceLocale();
  const keepFocus = useFocusAfterRemoval();
  const section = useRef<HTMLElement>(null);
  const items = report?.sourceChecks.items ?? [];
  const links = items.flatMap(item => item.publicLink ? [item.publicLink.url] : []);
  const checked = items.reduce<string | null>((latest, item) => item.lastVerifiedAt && (!latest || Date.parse(item.lastVerifiedAt) > Date.parse(latest)) ? item.lastVerifiedAt : latest, null);
  return <section className="report-record" ref={section} tabIndex={-1} aria-labelledby="report-record-title">
    <div>
      <span className="eyebrow">{t('ON THE RECORD')}</span>
      <h2 id="report-record-title">{t('Check the sources.')}</h2>
      <p>{t(pending ? 'There is no report for this company yet.' : 'Every figure starts with a company career page.')}</p>
    </div>
    <div className="report-record-sources">
      {links.length ? <div className="tracked-sources">
        {checked ? <p className="last-check">{t('Last checked')}{' '}<time dateTime={checked}>{reportDate(checked, locale)}</time></p> : null}
        <ul className="career-links" aria-label={t('Career pages')}>{links.map((url, index) => {
          const address = new URL(url);
          return <li key={`${url}:${index}`}><a href={url} target="_blank" rel="noopener noreferrer">{address.hostname}{address.pathname === '/' ? '' : address.pathname} <span aria-hidden="true">↗</span></a></li>;
        })}</ul>
      </div> : pending && !checked ? <p className="last-check">{t('Not checked yet')}</p> : null}
      {failed ? <><p role="status">{t('Report unavailable.')}</p>
        <button className="button outline" onClick={event => { keepFocus(event, () => section.current); onRetry(); }}>{t('Try again')}</button></> : null}
      {listingsPaused(report) ? <p className="report-coverage-warning">{t('Updates are delayed. Figures return when listings are up to date again.')}</p> : null}
      <a className="report-request" href={pageHref('request', locale)}>{t('Missing a company?')} <b>{t('Send us a lead')} ↗</b></a>
    </div>
  </section>;
}

export interface CompanyPageProps { follows?: FollowControl | undefined; requests: RequestedCompanies; viewed: ReadonlySet<string>; onViewed?: ((jobId: string) => void) | undefined; client: ApiClient; id: string; fullAccess?: boolean; positionsReady?: boolean; monitoringClock?: MonitoringClock | null; initialCompany?: Company | undefined; initialReport?: CompanyReport | undefined; onDocumentState?: ((id: string, state: PublicDocumentState) => void) | undefined;
  /** Signed out, Follow is shown and opens sign-in. */
  onSignIn?: AskToSignIn | undefined; signedIn?: boolean;
  /** False until the first session answer. */
  sessionKnown: boolean }
export function CompanyPage({ client, id, fullAccess = false, positionsReady = false, monitoringClock = null, initialCompany, initialReport, onDocumentState, follows, requests, viewed, onViewed, onSignIn, signedIn = false, sessionKnown }: CompanyPageProps) {
  const { t, locale, notice } = useInterfaceLocale();
  const [company, setCompany] = useState<Company | null>(initialCompany ?? null);
  const [report, setReport] = useState<CompanyReport | null>(initialReport ?? null);
  // Public HTML starts idle: only a browser that is reading the report says so.
  const [reportRead, setReportRead] = useState<'idle' | 'loading' | 'failed'>('idle');
  const [reportRetry, setReportRetry] = useState(0);
  const [error, setError] = useState<{ message: string; missing: boolean } | null>(null);
  useEffect(() => {
    // The public page carries the report of a reader without full access.
    if (!fullAccess && initialReport?.companyId === id && reportRetry === 0) { setReport(initialReport); setReportRead('idle'); return; }
    const controller = new AbortController(); setReportRead('loading');
    // With full access a report that is complete stays on the page while it is read again.
    setReport(shown => fullAccess && shown?.companyId === id && !hasWithheld(shown) ? shown : null);
    client.getCompanyReport(id, controller.signal).then(report => {
      if (!controller.signal.aborted) { setReport(report); setReportRead('idle'); }
    }).catch(failure => { if (!isAbortError(failure) && !controller.signal.aborted) setReportRead('failed'); });
    return () => controller.abort();
  }, [client, id, fullAccess, initialReport, reportRetry]);
  const keepFocus = useFocusAfterRemoval();
  const [retry, setRetry] = useState(0);
  const localeRef = useRef(locale);
  localeRef.current = locale;
  useEffect(() => {
    if (initialCompany?.id === id && retry === 0) return;
    const controller = new AbortController(); setCompany(null); setError(null);
    client.getCompany(id, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      if (result.id === id) setCompany(result);
      else replaceLocation(pageHref('company', localeRef.current, result.id) + location.hash);
    }).catch(failure => { if (!isAbortError(failure) && !controller.signal.aborted) setError({ message: errorText(failure), missing: failure instanceof ApiError && failure.status === 404 }); });
    return () => controller.abort();
  }, [client, id, retry, initialCompany]);
  useEffect(() => {
    onDocumentState?.(id, { outcome: error ? error.missing ? 'not-found' : 'unavailable' : company ? 'ready' : 'pending', company: company ?? undefined });
  }, [id, company, error, onDocumentState]);
  const monitoringTime = useMonitoringClock([company?.setup], monitoringClock);
  if (error) return <section id="company-page" className="page empty-state"><a className="back" href={pageHref("jobs", locale)}>{t("← Back to search")}</a><h1>{t(error.missing ? 'Page not found.' : 'Report unavailable.')}</h1>{!error.missing ? <p role="status">{notice(error.message)}</p> : null}{!error.missing ? <button className="button outline" onClick={event => { keepFocus(event, () => document.getElementById('main')); setRetry(value => value + 1); }}>{t("Try again")}</button> : null}</section>;
  if (!company) return <section id="company-page" className="page empty-state"><p role="status">{t("Opening the company report…")}</p></section>;
  const companyReport = report?.companyId === id ? report : null;
  // The public report and positions do not know a company that is still being added.
  const beingAdded = isBeingAdded(company);
  const limited = sessionKnown && !fullAccess;
  const pending = beingAdded || companyReport?.reportState === 'pending';
  const priority = (place: 'report-header' | 'report-pending') => pending && requests.mode && canPrioritize(catalogueStatus(company, locale, monitoringTime))
    ? <PriorityControl place={place} company={company} requests={requests} mode={requests.mode} sessionKnown={sessionKnown} onSignIn={onSignIn} /> : null;
  const updated = listingsUpdated(company, locale);
  const coveredFrom = companyReport?.listingActivity?.coveredFrom;
  return <section id="company-page" className="page">
    <a className="back" href={pageHref("jobs", locale)}>{t("← Back to search")}</a>
    <header className="report-masthead">
      <div className="report-identity">
        <span className="eyebrow">{t('THE HIRING REPORT')}</span>
        <h1>{company.name}</h1>
        <div className="company-subtitle"><CompanyMark company={company} />{company.industry ? <span>{company.industry}</span> : null}</div>
        {company.description ? <p className="report-description">{company.description}</p> : null}
        <div className="report-facts"><p>{coverageLabel(company.coverage?.state, locale)}</p>
          {updated ? <p>{updated}</p> : null}
          {company.setup?.updatedAt ? <p>{monitoringLabel(company.setup, locale, monitoringTime)}</p> : null}</div>
      </div>
      <div className="report-identity-aside">
        {companyReport?.fileNumber ? <span className="report-edition">{t('Company file')} / {String(companyReport.fileNumber).padStart(3, '0')}</span> : null}
        <div className="report-header-actions">
          <FollowButton companyId={company.id} name={company.name} follows={follows} sessionKnown={sessionKnown}
            onSignIn={signedIn ? undefined : onSignIn} />
          {priority('report-header')}
          {positionsReady && !pending ? <a className="button dark" href="#positions">{t('See positions')} <span aria-hidden="true">↗</span></a> : null}
        </div>
        {pending ? <span className="report-since">{t('No report yet')}</span>
          : coveredFrom ? <span className="report-since">{t('On record since')}{' '}<time dateTime={coveredFrom}>{reportDate(coveredFrom, locale)}</time></span> : null}
      </div>
    </header>
    <FollowNotice follows={follows} />
    {pending && requests.error ? <p role="status" className="follow-notice">{notice(requests.error)}</p> : null}
    {reportRead === 'loading' && !companyReport ? <p className="report-loading" role="status"><span className="looking"><span className="looking-mark" aria-hidden="true"><i></i><i></i><i></i></span>{t('Opening the company report…')}</span></p> : null}
    {pending ? <ReportPending beingAdded={beingAdded}>{priority('report-pending')}</ReportPending> : <>
      {companyReport?.listingActivity ? <HiringOverTime activity={companyReport.listingActivity} paused={listingsPaused(companyReport)} /> : null}
      {companyReport && hasMetrics(companyReport) ? <ReportMetrics report={companyReport} /> : null}
      {companyReport?.hiringRoles || companyReport?.roleSalaries ? <div className="report-analysis-grid">
        <RoleMix report={companyReport} limited={limited} />
        <ReportSalaries report={companyReport} />
      </div> : null}
      {companyReport ? <div className="report-bottom-grid">
        <CompanyGlobe key={id} footprint={companyReport.hiringFootprint} limited={limited} paused={listingsPaused(companyReport)} />
        {hasListingNotes(companyReport) ? <ListingNotes report={companyReport} limited={limited} /> : null}
      </div> : null}
    </>}
    {positionsReady && !beingAdded ? <CompanyPositions key={`${id}:${fullAccess}`} client={client} companyId={id} fullAccess={fullAccess} viewed={viewed} onViewed={onViewed} /> : null}
    <ReportRecord report={companyReport} pending={pending} failed={reportRead === 'failed' && !companyReport && !beingAdded} onRetry={() => setReportRetry(value => value + 1)} />
  </section>;
}
