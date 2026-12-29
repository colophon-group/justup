// The scoped feed uses the same freshness and access rules as the main feed.
import {useEffect, useRef, useState} from 'react';
import {ApiError, isAbortError, type ApiClient} from '../../api/client.ts';
import type {CompanyPositionsPage} from '../../api/types.ts';
import {useInterfaceLocale} from '../../i18n/LocaleProvider.tsx';
import {JobRow} from '../search/JobRow.tsx';
import {useFocusAfterRemoval} from '../../shared/useFocusAfterRemoval.ts';

export function CompanyPositions({client, companyId, fullAccess, viewed, onViewed}: {client:ApiClient; companyId:string; fullAccess:boolean; viewed:ReadonlySet<string>; onViewed?:((jobId:string) => void) | undefined}) {
  const {t} = useInterfaceLocale();
  const keepFocus = useFocusAfterRemoval();
  const [request, setRequest] = useState<{cursor:string | null}>();
  const [page, setPage] = useState<CompanyPositionsPage>();
  const [state, setState] = useState<'idle' | 'loading' | 'ready' | 'failed'>('idle');
  const section = useRef<HTMLElement>(null);
  const interrupted = useRef(false);

  useEffect(() => {
    const open = () => {
      if (location.hash !== '#positions') return;
      setRequest(previous => previous ?? {cursor:null});
      section.current?.focus();
    };
    open();
    window.addEventListener('hashchange', open);
    window.addEventListener('popstate', open);
    return () => {
      window.removeEventListener('hashchange', open);
      window.removeEventListener('popstate', open);
    };
  }, []);
  // A session check cancels a read under way; the same page is read again once the session is confirmed.
  useEffect(() => client.onSessionResumed(() => {
    if (interrupted.current) setRequest(previous => previous && {...previous});
  }), [client]);
  useEffect(() => {
    if (!request) return;
    const controller = new AbortController();
    interrupted.current = false;
    setState('loading');
    client.getCompanyPositions(companyId,request.cursor,controller.signal).then(result => {
      if (controller.signal.aborted) return;
      if (request.cursor && result.continuation.state === 'open' && result.continuation.cursor === request.cursor)
        throw new Error('Position continuation did not advance.');
      setPage(previous => {
        if (!previous || (!request.cursor && result.continuation.state !== 'paused')) return result;
        const known = new Set(previous.items.map(item => item.id));
        return {...result, items:[...previous.items,...result.items.filter(item => !known.has(item.id))]};
      });
      setState('ready');
    }).catch(error => {
      if (controller.signal.aborted) return;
      if (isAbortError(error)) {interrupted.current = true;return;}
      const code = error instanceof ApiError ? error.code : null, status = error instanceof ApiError ? error.status : null;
      // Rows already shown stay until others replace them, unless this reader may no longer see them.
      // The cursor of a company goes stale only when the reader's access changes.
      if (code === 'stale_cursor' || status === 401 || status === 403) setPage(undefined);
      // The list starts again after a cursor that no longer fits.
      if (request.cursor && (code === 'stale_cursor' || code === 'invalid_cursor')) {setRequest({cursor:null});return;}
      setState('failed');
    });
    return () => controller.abort();
  }, [client,companyId,request]);

  const unavailable = state === 'failed' || page?.continuation.state === 'paused';
  return <section id="positions" ref={section} tabIndex={-1} aria-labelledby="positions-title" aria-busy={state === 'loading'}>
    <h2 id="positions-title">{t('Positions')}</h2>
    {page?.items.length ? <div className="position-rows">{page.items.map(item =>
      <JobRow key={item.id} job={item} onCompanyPage viewed={viewed.has(item.id)} onViewed={onViewed} animated={false} reducedMotion />)}</div> : null}
    {unavailable ? <><p role="status">{t('Positions are temporarily unavailable.')}</p>
      <button className="text-link" onClick={event => {keepFocus(event,() => section.current);setRequest(previous => ({cursor:previous?.cursor ?? null}));}}>{t('Try again')}</button></> : null}
    {state === 'ready' && page?.continuation.state === 'exhausted' && !page.items.length
      ? <p>{t(fullAccess ? 'No positions in the last 14 days.' : 'No positions first seen 2–14 days ago.')}</p> : null}
    {state === 'idle' ? <button className="text-link" onClick={event => {
      keepFocus(event,() => section.current);
      history.replaceState(history.state,'','#positions');
      setRequest({cursor:null});
    }}>{t('View positions')}</button> : null}
    {page?.continuation.state === 'open' && !unavailable ? <button className="text-link" disabled={state === 'loading'}
      onClick={event => {keepFocus(event,() => section.current);setRequest({cursor:page.continuation.cursor});}}>{t('More positions')}</button> : null}
  </section>;
}
