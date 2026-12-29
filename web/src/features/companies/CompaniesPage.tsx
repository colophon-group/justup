import { FollowButton, FollowNotice } from "./FollowButton.tsx";
import type { FollowControl } from "./useFollows.ts";
import type { AskToSignIn } from '../../app/useSignedIn.ts';
// Public catalogue pages share bounded continuation with non-JavaScript documents.
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { type ApiClient, errorText, isAbortError } from '../../api/client.ts';
import type { Company, CompanyCataloguePage, CompanyRequestPrefill, Session } from '../../api/types.ts';
import type { PublicBootstrap } from '../../public/bootstrap.ts';
import { openPage, pageHref } from '../../app/useRoute.ts';
import { useInterfaceLocale } from '../../i18n/LocaleProvider.tsx';
import type { MessageKey } from '../../i18n/messages.ts';
import { CompanyMark } from '../../shared/CompanyMark.tsx';
import { useFocusAfterRemoval } from '../../shared/useFocusAfterRemoval.ts';
import { useViewportReveal } from '../../shared/useViewportReveal.ts';
import {
  canPrioritize, catalogueEmptyState, catalogueEndLine, catalogueStatus, companyCountText,
  requestNotes, useMonitoringClock, type CatalogueView, type MonitoringClock,
} from './presentation.ts';
import type { PriorityMode, RequestedCompanies } from './useRequestedCompanies.ts';
export interface CompaniesPageProps {
  follows?: FollowControl | undefined;
  requests: RequestedCompanies;
  monitoringClock?: MonitoringClock | null;
  client: ApiClient; active: boolean; connected?: boolean;
  session?: Session | null;
  initialCompanies?: Company[] | undefined;
  initialCatalogue?: PublicBootstrap['catalogue'];
  onSignIn?: AskToSignIn | undefined;
  onCompanyRequest?: ((prefill: CompanyRequestPrefill) => void) | undefined;
  /** A view another page asks for; taken once. */
  openView?: CatalogueView | null;
  onViewOpened?: (() => void) | undefined;
}
export function CompaniesPage({ client, active, connected = true, session = null, initialCompanies, initialCatalogue, follows, requests, monitoringClock = null, onSignIn, onCompanyRequest, openView = null, onViewOpened }: CompaniesPageProps) {
  const { locale, t, notice } = useInterfaceLocale();
  const owner = session?.user?.id ?? null;
  // Signed out, every view is offered, as in the mockup: a guest follows and has requested nothing.
  const views: CatalogueView[] = !owner ? ['all', 'followed', 'requested']
    : ['all', ...(follows?.available ? ['followed' as const] : []), ...(requests.available ? ['requested' as const] : [])];
  const [chosenView, setView] = useState<CatalogueView>('all');
  const view = views.includes(chosenView) ? chosenView : 'all';
  useEffect(() => {
    if (!openView) return;
    // The link leads to the whole view, so an earlier catalogue search no longer applies.
    setView(openView); setQuery(''); setSearch(previous => ({ query: '', revision: previous.revision + 1 }));
    onViewOpened?.();
  }, [openView, onViewOpened]);
  const [query, setQuery] = useState(initialCatalogue?.query ?? '');
  const [search, setSearch] = useState({ query: initialCatalogue?.query ?? '', revision: 0 });
  const [items, setItems] = useState<Company[]>(initialCompanies ?? []);
  const [nextCursor, setNextCursor] = useState(initialCatalogue?.nextCursor ?? null);
  // A document opened at a continuation link starts mid-list, so its rows are not the whole list.
  const [fromStart, setFromStart] = useState(!initialCatalogue?.cursor);
  const keepFocus = useFocusAfterRemoval();
  const heading = useRef<HTMLHeadingElement>(null);
  const [status, setStatus] = useState<'idle' | 'loading' | 'ready' | 'failed'>(initialCompanies ? 'ready' : 'idle');
  const [paging, setPaging] = useState(false);
  const [error, setError] = useState('');
  // Companies of this view and search on every page, those already unfollowed below included.
  const [total, setTotal] = useState(initialCatalogue?.total ?? 0);
  // The monitoring stat describes the whole public catalogue, so it stays across views and searches.
  const [monitoring, setMonitoring] = useState(initialCatalogue?.monitoring ?? null);
  // The Followed view reads again when a follow is added anywhere (a report, another tab, an accepted request);
  // removals are applied to the shown rows at once. The Requested view reads again with every new request list.
  const followIds = follows?.available ? [...follows.items].sort().join('\n') : '';
  const [followGeneration, setFollowGeneration] = useState(0);
  const seenFollows = useRef(new Set<string>());
  useEffect(() => {
    const ids = followIds ? followIds.split('\n') : [];
    if (ids.some(id => !seenFollows.current.has(id))) setFollowGeneration(value => value + 1);
    seenFollows.current = new Set(ids);
  }, [followIds]);
  const accountPart = view === 'all' ? '' : `${owner ?? 'guest'}/${view === 'followed' ? followGeneration : requests.generation}`;
  const key = `${connected ? 'connected' : 'offline'}:${view}:${accountPart}:${search.query}:${search.revision}`;
  const initialKey = initialCompanies ? `connected:all::${initialCatalogue?.query ?? ''}:0` : null;
  const loaded = useRef<string | null>(initialKey);
  // The key the rows in `items` were read for; until a new read lands they describe the previous view.
  const [itemsKey, setItemsKey] = useState(initialKey);
  const currentKey = useRef(key); currentKey.current = key;
  const ids = useRef(new Set(initialCompanies?.map(company => company.id)));
  // Loaded rows of the Followed view that the reader has unfollowed: they are counted in `total` and not shown.
  const unfollowedRows = useRef(0);
  const pageRequest = useRef<AbortController | null>(null);
  const tail = useRef<HTMLDivElement>(null);
  const queryInput = useRef<HTMLInputElement>(null);
  const followedFilter = useRef<HTMLButtonElement>(null);
  const unfollowed = useRef<string | null>(null);
  const loadPage = useCallback((cursor: string | null, signal: AbortSignal): Promise<Omit<CompanyCataloguePage, 'monitoring'> & { monitoring: number | null }> => {
    if (view === 'all') return client.getCompanyCataloguePage(search.query, cursor, signal);
    if (!owner) return Promise.resolve({ items: [], nextCursor: null, total: 0, monitoring: null });
    return client.getAccountCompanyPage(view, search.query, cursor, signal).then(page => {
      if (page.accountId !== owner) throw new Error('The company directory could not be verified. Please try again shortly.');
      return page;
    });
  }, [client, owner, search.query, view]);
  useEffect(() => {
    pageRequest.current?.abort(); setPaging(false);
    if (!connected) { loaded.current = null; setItems([]); setNextCursor(null); setStatus('idle'); return; }
    if (!active || loaded.current === key) return;
    const controller = new AbortController();
    setItems([]); setNextCursor(null); setFromStart(true); setStatus('loading'); setError('');
    loadPage(null, controller.signal).then(page => {
      if (controller.signal.aborted || currentKey.current !== key) return;
      loaded.current = key; ids.current = new Set(page.items.map(company => company.id));
      setItems(page.items); setItemsKey(key); setNextCursor(page.nextCursor); setTotal(page.total); setMonitoring(current => page.monitoring ?? current); setStatus('ready');
    }).catch(failure => {
      if (!isAbortError(failure) && !controller.signal.aborted) { setError(errorText(failure)); setStatus('failed'); }
    });
    return () => controller.abort();
  }, [active, connected, key, loadPage]);
  useEffect(() => () => pageRequest.current?.abort(), []);
  const more = useCallback(() => {
    if (!nextCursor || paging || error || currentKey.current !== key) return;
    const controller = new AbortController(); pageRequest.current = controller; setPaging(true);
    loadPage(nextCursor, controller.signal).then(page => {
      if (controller.signal.aborted || currentKey.current !== key) return;
      if (page.nextCursor === nextCursor) throw new Error(t('The company directory changed. Reload the directory to continue.'));
      // A company renamed since it was read can come again further down; the row stays where it is.
      const added = page.items.filter(company => !ids.current.has(company.id));
      added.forEach(company => ids.current.add(company.id));
      setItems(previous => [...previous, ...added]); setNextCursor(page.nextCursor); setTotal(page.total + unfollowedRows.current); setMonitoring(current => page.monitoring ?? current);
    }).catch(failure => { if (!isAbortError(failure) && !controller.signal.aborted) setError(errorText(failure)); })
      .finally(() => { if (!controller.signal.aborted && currentKey.current === key) setPaging(false); });
  }, [error, key, loadPage, nextCursor, paging, t]);
  // In the Followed view a company leaves the list as soon as its unfollow is acknowledged.
  const followsKnown = !!follows?.available && !follows.error && (follows.items.size > 0 || !follows.busy);
  const rows = view === 'followed' && followsKnown ? items.filter(company => follows!.items.has(company.id)) : items;
  unfollowedRows.current = items.length - rows.length;
  useEffect(() => {
    const id = unfollowed.current;
    if (id === null || rows.some(company => company.id === id)) return;
    unfollowed.current = null;
    followedFilter.current?.focus({ preventScroll: true });
  }, [rows]);
  const { visible, revealing, initialCount } = useViewportReveal({ items: rows, resetKey: key, tailRef: tail, active,
    loading: status === 'loading' || paging, hasMore: !!nextCursor && !error, onNeedMore: more, prerenderedCount: initialCompanies?.length ?? 0 });
  const monitoringTime = useMonitoringClock(items.map(company => company.setup), monitoringClock);
  function reload(nextQuery = search.query) {
    const criteria = nextQuery.trim();
    const params = new URLSearchParams(); if (criteria) params.set('q', criteria);
    history.replaceState(history.state, '', `${pageHref('companies', locale)}${params.size ? '?' + params : ''}`);
    window.dispatchEvent(new PopStateEvent('popstate'));
    setSearch(previous => ({ query: criteria, revision: previous.revision + 1 }));
  }
  function submit(event: FormEvent<HTMLFormElement>) { event.preventDefault(); reload(query); }
  function browseAll() { setView('all'); setQuery(''); reload(''); queryInput.current?.focus({ preventScroll: true }); }
  // A Requested list read before the request list is read again may be out of date.
  const current = status === 'ready' && itemsKey === key && !(view === 'requested' && requests.refreshing);
  const whole = current && fromStart && !nextCursor && !error;
  const count = current ? total - unfollowedRows.current : null;
  // Without the request list, only a search can tell that the reader has requests the search did not match.
  const hasRequests = !owner ? false : (requests.loaded ? requests.items.size > 0 : !!search.query);
  const empty = whole && !rows.length ? catalogueEmptyState(view, search.query, view === 'followed' ? !!follows?.available && follows.items.size > 0 : hasRequests) : null;
  // Says once how a search or filter ended, not again for each further page or follow.
  const asked = `${view}:${search.query}:${search.revision}`;
  const answered = useRef(asked);
  const [outcome, setOutcome] = useState<{ asked: string; count: number; heading: MessageKey | null } | null>(null);
  useEffect(() => {
    if (!current || answered.current === asked) return;
    answered.current = asked;
    setOutcome({ asked, count: count ?? 0, heading: empty?.heading ?? null });
  }, [current, asked, count, empty?.heading]);
  const outcomeText = outcome?.asked !== asked ? '' : outcome.heading ? t(outcome.heading) : companyCountText(outcome.count, locale);
  const requestHref = pageHref('request', locale);
  const next = new URLSearchParams(); if (search.query) next.set('q', search.query); if (nextCursor) next.set('cursor', nextCursor);
  return <section id="companies-page" className="page" hidden={!active}>
    <div className="intro-grid"><p>{t("Good coverage starts with being clear about it.")}<br />{t("Every company we monitor. On the record.")}</p>
      {monitoring === null ? null : <div className="coverage-stats"><div className="stat"><b>{monitoring.toLocaleString(locale)}</b><span>{t('monitoring')}</span></div></div>}</div>
    <form id="company-search" className="catalogue-search" action={pageHref('companies', locale)} method="get" onSubmit={submit}>
      <label htmlFor="company-query">{t('Find a company')}</label>
      <div className="query-field"><input ref={queryInput} id="company-query" name="q" maxLength={100} type="search" placeholder={t("Company name")} autoComplete="off" value={query} onChange={event => setQuery(event.target.value)} /><button className="search-submit" type="submit">{t("Search")} <span aria-hidden="true">↵</span></button></div>
    </form>
    <div className="section-heading"><h1 ref={heading} tabIndex={-1}>{t('The sources.')}</h1><a className="button dark" href={requestHref}>{t('Request a company +')}</a></div>
    <div className="catalogue-toolbar">
      <div className="status-filters" role="group" aria-label={t('Company filters')}>{views.map(option => <button key={option} ref={option === 'followed' ? followedFilter : undefined} type="button" data-status={option} aria-pressed={option === view} onClick={() => setView(option)}>
        {t(option === 'all' ? 'All companies' : option === 'followed' ? 'Followed' : 'Requested')}{option === 'requested' && requests.loaded && !requests.refreshing && requests.items.size ? ` (${requests.items.size.toLocaleString(locale)})` : null}
      </button>)}</div>
      {count === null ? null : <span id="company-count" className="eyebrow">{companyCountText(count, locale)}</span>}
    </div>
    <p id="company-outcome" className="sr-only" role="status">{outcomeText}</p>
    <FollowNotice follows={follows} />
    {requests.error ? <p role="status" className="follow-notice">{notice(requests.error)}</p> : null}
    <div id="company-list">{empty ? <div className="empty-state">
      <h2>{t(empty.heading)}</h2>
      {empty.body ? <p>{t(empty.body, { query: search.query })}</p> : null}
      {empty.action === 'browse-all' ? <button type="button" className="button dark" onClick={browseAll}>{t('Browse all companies ↗')}</button>
        : empty.action === 'request' ? <a className="button dark" href={requestHref}>{t('Request a company +')}</a>
          : <a className="button dark" href={requestHref} onClick={event => { if (!onCompanyRequest) return; event.preventDefault(); onCompanyRequest({ input: search.query, scope: null }); }}>{t('Request this company +')}</a>}
    </div> : visible.map((company, index) => {
      const state = catalogueStatus(company, locale, monitoringTime);
      const request = view === 'requested' ? requests.items.get(company.id) : undefined;
      const notes = view === 'requested' ? requestNotes(request ?? {}, locale) : state.note ? [state.note] : [];
      return <article key={company.id} className={`company-row list-row${view === 'requested' ? ' request-row' : ''}${index >= initialCount ? ' is-revealed' : ''}`} data-company={company.id}>
        <div className="company-info"><a className="company-name row-link" href={pageHref('company', locale, company.id)}><CompanyMark company={company} /><span>{company.name}</span></a></div>
        <div className="company-industry">{company.industry || company.description || ''}</div>
        <div className="company-state"><span className={`status ${state.tone}`}>{state.label}</span>
          {notes.map(note => <p key={note} className="status-note">{note}</p>)}
          {view !== 'requested' && requests.mode && canPrioritize(state) ? <PriorityControl place="row" company={company} requests={requests} mode={requests.mode} sessionKnown={session !== null} onSignIn={onSignIn} /> : null}</div>
        <div className="company-actions"><FollowButton companyId={company.id} name={company.name} follows={follows} sessionKnown={session !== null} onSignIn={owner ? undefined : onSignIn}
          onUnfollow={id => { if (view === 'followed') unfollowed.current = id; }} />
          <span className="company-open row-arrow" aria-hidden="true">↗</span></div>
      </article>;
    })}</div>
    <div id="company-tail" ref={tail} hidden={!!empty}><div id="company-scroll-status" role="status" aria-live="polite">
      {!connected ? <p>{t('The company catalogue is unavailable until the service reconnects.')}</p> : error ? <p>{notice(error)} <button className="text-link" onClick={event => { keepFocus(event, () => heading.current); reload(); }}>{t('Reload directory')}</button></p>
        : status === 'loading' || paging ? <span className="looking"><span className="looking-mark" aria-hidden="true"><i></i><i></i><i></i></span>{t('Loading more companies…')}</span>
          : status === 'idle' ? <p>{t('The company catalogue is unavailable until the service reconnects.')}</p>
            : visible.length < rows.length || revealing || nextCursor ? null
              : rows.length && whole ? <p><span className="end-mark" aria-hidden="true">—</span>{t(catalogueEndLine(view, search.query))}</p> : null}
      {nextCursor && !error ? <a className="text-link" href={`${pageHref('companies', locale)}?${next}`} onClick={event => { event.preventDefault(); more(); }}>{t('More companies ↗')}</a> : null}
    </div></div>
  </section>;
}
/**
 * "Prioritize ↑" for a company being set up. With full access it asks the server for priority, and shows
 * "Requested ✓" only once the server has recorded it. Without full access it opens the membership page
 * while Plus is on sale; signed out, it opens sign-in. The report of such a company has it in its header and in its pending section.
 * Until the session is known it does nothing.
 */
const priorityLook = {
  row: { className: 'company-priority', ask: 'Prioritize', done: 'Requested' },
  'report-header': { className: 'button dark', ask: 'Request priority', done: 'Priority requested' },
  'report-pending': { className: 'text-link', ask: 'Request higher priority', done: 'Priority requested' },
} as const satisfies Record<string, { className: string; ask: MessageKey; done: MessageKey }>;
export function PriorityControl({ place, company, requests, mode, sessionKnown, onSignIn }: {
  place: keyof typeof priorityLook; company: Company; requests: RequestedCompanies; mode: PriorityMode; sessionKnown: boolean;
  onSignIn?: AskToSignIn | undefined;
}) {
  const { t, locale } = useInterfaceLocale();
  const requested = mode === 'request' && requests.items.get(company.id)?.priority === 'premium';
  const pending = requests.pending === company.id, look = priorityLook[place];
  return <button type="button" className={look.className} aria-pressed={requested} aria-busy={pending || !sessionKnown || undefined}
    aria-disabled={requested || requests.pending !== null || !sessionKnown || undefined}
    aria-label={place !== 'row' ? undefined : t(requested ? 'Priority already requested for {company}' : 'Request higher priority for {company}', { company: company.name })}
    onClick={() => {
      if (!sessionKnown) return;
      if (mode === 'sign-in') onSignIn?.('Sign in to request priority for this company.', { kind: 'priority', companyId: company.id, name: company.name });
      else if (mode === 'plans') openPage(pageHref('membership', locale));
      else if (!requested && requests.pending === null) void requests.prioritize(company.id);
    }}>{requested ? <>{t(look.done)} <span aria-hidden="true">✓</span></> : <>{t(look.ask)} <span aria-hidden="true">↑</span></>}</button>;
}
