import { safePublicCompanyURL } from '../../api/publicCompanyUrls.ts';
import { formattingLocale, type InterfaceLocale } from "../../i18n/locales.ts";
import { translate, translateCount, type MessageKey } from "../../i18n/messages.ts";
import type { AccountCatalogueView, Company, CompanySetup } from '../../api/types.ts';
import {useEffect,useState} from 'react';
// Company evidence is displayed without inferring locations, history or source ownership.
export function coverageLabel(state: string | undefined, locale: InterfaceLocale = 'en'): string {
  if (state === 'imported_snapshot') return translate(locale, 'In the company catalogue');
  if (state === 'requested') return translate(locale, 'Identity requested · collection not confirmed');
  if (state === 'monitoring') return translate(locale, 'Monitoring');
  if (state === 'being_added') return translate(locale, 'Being added');
  return translate(locale, 'Coverage not reported');
}
/** When the listings of an imported company were last read; in UTC, so public HTML and every browser show the same text. */
export function listingsUpdated(company: Company, locale: InterfaceLocale): string | null {
  const { state, verifiedAt } = company.coverage ?? {};
  if (state !== 'imported_snapshot' || !verifiedAt) return null;
  const at = new Date(verifiedAt);
  const day = new Intl.DateTimeFormat(formattingLocale(locale), { day: 'numeric', month: 'short', timeZone: 'UTC' }).format(at);
  return translate(locale, 'Listings updated {time}', { time: `${day}, ${at.toISOString().slice(11, 16)} UTC` });
}
export function monitoringLabel(setup: CompanySetup, locale: InterfaceLocale, at: number | null): string {
  switch (setup.state) {
    case 'monitoring':
      return translate(locale, at !== null && Date.parse(setup.expiresAt) > at ? 'Monitoring' : 'Monitoring evidence unavailable');
    case 'queued': return translate(locale, 'Monitoring setup pending');
    case 'in_progress': return translate(locale, 'Setting up monitoring');
    case 'blocked': return translate(locale, 'Monitoring evidence unavailable');
  }
}
export function companyCoverageLabel(company: Company, locale: InterfaceLocale, at: number | null): string {
  if (company.coverage?.state === 'requested' && company.setup?.state === 'monitoring'
      && at !== null && Date.parse(company.setup.expiresAt) > at) return translate(locale, 'In the company catalogue');
  return coverageLabel(company.coverage?.state, locale);
}
/** Requested, not monitored yet: only its requesters see it, and the server says nothing else about it. */
export const isBeingAdded = (company: Company | null | undefined): boolean => company?.coverage?.state === 'being_added';
/** Which list the catalogue shows: every company, or the signed-in account's own. */
export type CatalogueView = 'all' | AccountCatalogueView;
/** The mockup's three status shapes; `recorded` is a catalogue entry with no monitoring claim. */
export type StatusTone = 'monitoring' | 'configuring' | 'attention' | 'recorded';
export interface CatalogueStatus { tone: StatusTone; label: string; note: string | null }
/**
 * A catalogue row's status and the note under it. A shared setup record (one with an update time) decides the
 * status; without one, the company's coverage state does. The note is left out where the mockup's wording would
 * be false for this company, such as "Jobs not available yet" for a company with imported listings.
 */
export function catalogueStatus(company: Company, locale: InterfaceLocale, at: number | null): CatalogueStatus {
  const requested = company.coverage?.state === 'requested';
  const status = (tone: StatusTone, label: MessageKey, note: MessageKey | null): CatalogueStatus =>
    ({ tone, label: translate(locale, label), note: note === null ? null : translate(locale, note) });
  if (isBeingAdded(company)) return status('configuring', 'Being added', 'Jobs not available yet');
  const setup = company.setup;
  if (setup?.updatedAt) {
    const current = setup.state === 'monitoring' && at !== null && Date.parse(setup.expiresAt) > at;
    if (current) return status('monitoring', 'Monitoring', 'Company career pages');
    if (setup.state === 'queued') return status('configuring', 'Monitoring setup pending', requested ? 'Jobs not available yet' : null);
    if (setup.state === 'in_progress') return status('configuring', 'Setting up monitoring', requested ? 'Jobs not available yet' : null);
    // The import goes on without a monitoring record; updates are paused only when it brings nothing new.
    const lapsed = status('attention', 'Monitoring evidence unavailable', requested ? 'Jobs not available yet' : 'Updates paused');
    return { ...lapsed, note: listingsUpdated(company, locale) ?? lapsed.note };
  }
  switch (company.coverage?.state) {
    case 'monitoring': return status('monitoring', 'Monitoring', 'Company career pages');
    case 'requested': return status('configuring', 'Identity requested · collection not confirmed', 'Jobs not available yet');
    case 'imported_snapshot': return { ...status('recorded', 'In the company catalogue', null), note: listingsUpdated(company, locale) };
    default: return status('recorded', 'Coverage not reported', null);
  }
}
/** Priority can be requested only for a company that is still being set up, as in the mockup. */
export const canPrioritize = (status: CatalogueStatus) => status.tone === 'configuring';
/**
 * Figures over the loaded rows are shown only when those rows are the whole list: the first page was loaded and
 * no further page exists. A partial list would understate them.
 */
export function catalogueCount(items: readonly Company[], whole: boolean): number | null {
  return whole ? items.length : null;
}
export function monitoringCount(items: readonly Company[], whole: boolean, at: number | null): number | null {
  return whole ? items.filter(company => catalogueStatus(company, 'en', at).tone === 'monitoring').length : null;
}
export function companyCountText(count: number, locale: InterfaceLocale): string {
  return translateCount(locale, count, { one: '{count} company', other: '{count} companies' });
}
export interface CatalogueEmptyState { heading: MessageKey; body: MessageKey | null; action: 'request-query' | 'request' | 'browse-all' }
/** The mockup's empty list for each view: an empty search, no follows yet, or no requests yet. */
export function catalogueEmptyState(view: CatalogueView, query: string, hasMembers: boolean): CatalogueEmptyState {
  if (view === 'followed') return hasMembers
    ? { heading: 'No followed companies match.', body: 'Try another name, or browse all companies.', action: 'browse-all' }
    : { heading: 'Your companies start here.', body: 'Follow companies to find them here.', action: 'browse-all' };
  if (view === 'requested') return hasMembers
    ? { heading: 'No requested companies match.', body: 'Try another name to find your request.', action: 'request' }
    : { heading: 'Every edition needs its sources.', body: 'Request a company and track its progress here.', action: 'request' };
  return query ? { heading: 'Not in our edition. Yet.', body: 'We don’t monitor a company matching “{query}”.', action: 'request-query' }
    : { heading: 'Not in our edition. Yet.', body: null, action: 'request' };
}
/** The line under the last row once the list is complete. */
export function catalogueEndLine(view: CatalogueView, query: string): MessageKey {
  if (query) return 'All matching companies.';
  return view === 'followed' ? 'All your followed companies.' : view === 'requested' ? 'All your requested companies.' : 'All companies in our catalogue.';
}
/** The request note in the Requested view: its priority grant, then the day it was made. */
export function requestNotes(request: { priority?: 'premium' | 'standard' | undefined; createdAt?: string | undefined }, locale: InterfaceLocale): string[] {
  const notes: string[] = [];
  if (request.priority) notes.push(translate(locale, request.priority === 'premium' ? 'Priority request' : 'Standard request'));
  const created = request.createdAt ? new Date(request.createdAt) : null;
  if (created && Number.isFinite(created.getTime()))
    notes.push(translate(locale, 'Requested {date}', { date: new Intl.DateTimeFormat(formattingLocale(locale), { day: 'numeric', month: 'short', timeZone: 'UTC' }).format(created) }));
  return notes;
}
export type MonitoringClock = { serverTime: number; monotonic: number };
function clockTime(serverTime: number, monotonic: number) {
  return serverTime + Math.max(0, performance.now() - monotonic);
}
export function useMonitoringClock(setups: readonly (CompanySetup | undefined)[], clock: MonitoringClock | null) {
  const [,tick] = useState(0);
  const {serverTime,monotonic} = clock ?? {};
  const at = serverTime === undefined || monotonic === undefined ? null : clockTime(serverTime,monotonic);
  const next = setups.reduce((expiry, setup) => {
    if (setup?.state !== 'monitoring' || at === null) return expiry;
    const end = Date.parse(setup.expiresAt);
    return end > at ? Math.min(expiry,end) : expiry;
  },Infinity);
  useEffect(() => {
    if (serverTime === undefined || monotonic === undefined || !Number.isFinite(next)) return;
    let timer: ReturnType<typeof setTimeout>;
    const check = () => {
      const remaining = next - clockTime(serverTime,monotonic);
      if (remaining <= 0) tick(value => value + 1);
      else timer = setTimeout(check, Math.ceil(remaining));
    };
    check();
    return () => clearTimeout(timer);
  },[next,serverTime,monotonic]);
  return at;
}
export function safeSourceUrl(value: string | undefined): string | null {
  return safePublicCompanyURL(value);
}
export function reportDate(value: string, locale: InterfaceLocale = 'en'): string {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? new Intl.DateTimeFormat(formattingLocale(locale), { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }).format(date) : translate(locale, 'Not reported');
}
