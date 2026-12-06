import { FollowButton, FollowNotice } from "./FollowButton.tsx";
import type { FollowControl } from "./useFollows.ts";
import { pageHref } from '../../app/useRoute.ts';
import { useInterfaceLocale } from "../../i18n/LocaleProvider.tsx";
// Reports render only supplied company facts and evidence, never fabricated analytics.
import { useEffect, useState } from 'react';
import { ApiError, type ApiClient, errorText, isAbortError } from '../../api/client';
import type { PublicDocumentState } from '../../public/metadata.ts';
import type { Company, CompanyReport } from '../../api/types';
import { CompanyMark } from '../../shared/CompanyMark';
import { companyCoverageLabel, monitoringLabel, useMonitoringClock, type MonitoringClock } from './presentation';
import { CompanyReportSamples } from './CompanyReportSamples';
import { CompanyGlobe } from './CompanyGlobe';
import { CompanyPositions } from './CompanyPositions.tsx';

export interface CompanyPageProps { follows?: FollowControl | undefined; client: ApiClient; id: string; fullAccess?: boolean; positionsReady?: boolean; monitoringClock?: MonitoringClock | null; initialCompany?: Company | undefined; initialReport?: CompanyReport | undefined; onDocumentState?: ((id: string, state: PublicDocumentState) => void) | undefined }
export function CompanyPage({ client, id, fullAccess = false, positionsReady = false, monitoringClock = null, initialCompany, initialReport, onDocumentState, follows }: CompanyPageProps) {
  const { t, locale, notice } = useInterfaceLocale();
  const [company, setCompany] = useState<Company | null>(initialCompany ?? null);
  const [report, setReport] = useState<CompanyReport | null>(initialReport ?? null);
  const [reportError, setReportError] = useState(false);
  const [reportRetry, setReportRetry] = useState(0);
  const [error, setError] = useState<{ message: string; missing: boolean } | null>(null);
  useEffect(() => {
    if (initialReport?.companyId === id && reportRetry === 0) return;
    const controller = new AbortController(); setReport(null); setReportError(false);
    client.getCompanyReport(id, controller.signal).then(report => {
      if (!controller.signal.aborted) setReport(report);
    }).catch(failure => { if (!isAbortError(failure) && !controller.signal.aborted) setReportError(true); });
    return () => controller.abort();
  }, [client, id, initialReport, reportRetry]);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (initialCompany?.id === id && retry === 0) return;
    const controller = new AbortController(); setCompany(null); setError(null);
    client.getCompany(id, controller.signal).then(result => { if (!controller.signal.aborted) setCompany(result); }).catch(failure => { if (!isAbortError(failure) && !controller.signal.aborted) setError({ message: errorText(failure), missing: failure instanceof ApiError && failure.status === 404 }); });
    return () => controller.abort();
  }, [client, id, retry, initialCompany]);
  useEffect(() => {
    onDocumentState?.(id, { outcome: error ? error.missing ? 'not-found' : 'unavailable' : company ? 'ready' : 'pending', company: company ?? undefined });
  }, [id, company, error, onDocumentState]);
  const monitoringTime = useMonitoringClock([company?.setup], monitoringClock);
  if (error) return <section id="company-page" className="page"><a className="back" href={pageHref("jobs", locale)}>{t("← Back to search")}</a><h1>{t(error.missing ? 'Page not found.' : 'Report unavailable.')}</h1>{!error.missing ? <p role="status">{notice(error.message)}</p> : null}{!error.missing ? <button className="button outline" onClick={() => setRetry(value => value + 1)}>{t("Try again")}</button> : null}</section>;
  if (!company) return <section id="company-page" className="page"><p role="status">{t("Opening the company report…")}</p></section>;
  const companyReport = report?.companyId === id ? report : null;
  return <section id="company-page" className="page">
    <a className="back" href={pageHref("jobs", locale)}>{t("← Back to search")}</a>
    <div className="section-heading"><h1>{company.name}</h1><span className="eyebrow">{t("Hiring report")}</span></div>
    <div className="detail-actions report-subtitle"><CompanyMark company={company} /><FollowButton companyId={company.id} name={company.name} follows={follows} /></div>
    <FollowNotice follows={follows} />
    {company.description ? <p className="detail-description">{company.description}</p> : null}
    <div className="report-facts"><p>{companyCoverageLabel(company, locale, monitoringTime)}</p>
      {company.setup?.updatedAt ? <p>{monitoringLabel(company.setup, locale, monitoringTime)}</p> : null}</div>
    <CompanyGlobe key={id} footprint={companyReport?.hiringFootprint} />
    {companyReport ? <CompanyReportSamples report={companyReport} /> : null}
    {positionsReady ? <CompanyPositions key={`${id}:${fullAccess}`} client={client} companyId={id} /> : null}
    {reportError ? <section className="report-retry"><p role="status">{t("Report unavailable.")}</p><button className="button outline" onClick={() => setReportRetry(value => value + 1)}>{t("Try again")}</button></section> : null}
  </section>;
}
