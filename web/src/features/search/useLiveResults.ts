// Own one resumable stream per admitted active search; old callbacks cannot cross scopes.
import { useEffect, useRef, useState } from 'react';
import { ApiError, type ApiClient } from '../../api/client.ts';
import { decodeLiveSnapshot, decodeLiveUnavailable, validEventId, type LiveSnapshot, type LiveUnavailable } from '../../api/liveResults.ts';
import type { InterfaceLocale } from '../../i18n/locales.ts';
import type { SearchScope } from '../../api/types.ts';
// A connection that lasted this long was a good one, and the next loss is repaired at once again.
const STEADY_MS = 30_000;
export function useLiveResults({ client, key, searchId, revision, scope, locale, active, enabled, receive, defer, flush, unavailable, reconnected }:
  { client: ApiClient; key: string; searchId: string; revision: number; scope: SearchScope; locale: InterfaceLocale; active: boolean; enabled: boolean;
    receive: (event: LiveSnapshot, deferred: boolean) => void; defer: () => void; flush: () => void; unavailable: (reason: LiveUnavailable) => void;
    /** Results arrive again after a connection was lost without notice, as when the server restarts. */
    reconnected: () => void }) {
  const currentScope = useRef('');
  const scopeKey = `${key}:${active}:${enabled}`; currentScope.current = scopeKey;
  const callbacks = useRef({ receive, defer, flush, unavailable, reconnected }); callbacks.current = { receive, defer, flush, unavailable, reconnected };
  const resume = useRef({ key: '', id: null as string | null, recent: new Set<string>(), failures: 0, refusals: 0, drops: 0, blocked: false, dropped: false, retry: 0 });
  const [retry, setRetry] = useState(0), [status, setStatus] = useState<'connecting' | 'live' | 'paused' | 'full'>('connecting');
  // What the page says beside the status line, which may change every second: `steady` from the first snapshot through
  // reconnects that succeed, `lost` when they keep failing or the server refuses, `back` when results arrive after that.
  const [supply, setSupply] = useState<'none' | 'steady' | 'lost' | 'back'>('none');
  // A planned reconnect or a pause made by the page itself keeps `live`; only a failed attempt changes it.
  const setConnecting = () => setStatus(value => value === 'full' || value === 'live' ? value : 'connecting');
  // Every place for a stream is taken. The page is then an ordinary list, and the retries behind it say nothing.
  const setPaused = () => setStatus(value => value === 'full' ? value : 'paused');
  useEffect(() => {
    if (resume.current.key !== key) {
      resume.current = { key, id: null, recent: new Set(), failures: 0, refusals: 0, drops: 0, blocked: false, dropped: false, retry };
      setStatus(value => value === 'full' ? value : 'connecting'); setSupply('none');
    }
    const state = resume.current;
    if (state.retry !== retry) { state.retry = retry; state.failures = 0; state.refusals = 0; state.drops = 0; state.blocked = false; }
    let disposed = false, connection: AbortController | null = null, timer: ReturnType<typeof setTimeout> | undefined;
    let gesture = false, settling: ReturnType<typeof setTimeout> | undefined;
    const apply = (event: LiveSnapshot) => {
      const deferred = gesture || settling !== undefined;
      // Fold every canonical frame in order; only its DOM commit is deferred.
      callbacks.current.receive(event, deferred);
    };
    const settle = () => {
      if (!canPublish()) return;
      callbacks.current.defer();
      clearTimeout(settling);
      // A session check may have come and gone meanwhile, so whatever was held back is shown now.
      settling = setTimeout(() => { settling = undefined; if (!gesture && canPublish()) callbacks.current.flush(); }, 120);
    };
    const beginGesture = () => { if (!canPublish()) return; gesture = true; callbacks.current.defer(); };
    const endGesture = () => { gesture = false; settle(); };
    const canPublish = () => !disposed && currentScope.current === scopeKey && active && !client.isSessionSuspended() && !document.hidden && !document.querySelector('dialog[open]');
    const allowed = () => canPublish() && enabled && !state.blocked;
    const stop = () => { connection?.abort(); connection = null; clearTimeout(timer); timer = undefined; };
    const connect = () => {
      if (!allowed() || connection || timer) return;
      const request = new AbortController(); connection = request; setConnecting();
      let full = false, announced = false, liveSince: number | null = null;
      void client.streamResults(scope, searchId, revision, locale, resume.current.id, request.signal, frame => {
        if (request.signal.aborted || connection !== request || !allowed()) return;
        if (frame.event === 'snapshot') {
          if (!validEventId(frame.id)) throw new Error('Invalid live event identity');
          const event = decodeLiveSnapshot(JSON.parse(frame.data), searchId, revision);
          if (resume.current.recent.has(frame.id)) return;
          resume.current.id = frame.id; resume.current.recent.add(frame.id);
          while (resume.current.recent.size > 64) resume.current.recent.delete(resume.current.recent.values().next().value!);
          state.failures = 0; state.refusals = 0; liveSince ??= Date.now(); setStatus('live'); setSupply(value => value === 'lost' || value === 'back' ? 'back' : 'steady'); apply(event);
          if (state.dropped) { state.dropped = false; callbacks.current.reconnected(); }
        } else if (frame.event === 'unavailable') {
          const reason = decodeLiveUnavailable(JSON.parse(frame.data));
          announced = true;
          if (reason !== 'reconnect') { state.blocked = true; setStatus('paused'); }
          callbacks.current.unavailable(reason); request.abort();
        } else throw new Error('Unknown live event');
      }).catch(error => {
        // The page ended this one itself after an `unavailable` frame.
        if (request.signal.aborted) return;
        if (!disposed && connection === request && currentScope.current === scopeKey) {
          full = error instanceof ApiError && error.status === 429;
          setStatus(full ? 'full' : 'paused');
          if (error instanceof ApiError && [401, 403, 404, 409].includes(error.status)) {
            state.blocked = true; callbacks.current.unavailable(error.status === 401 ? 'authority_lost' : [404, 409].includes(error.status) ? 'search_changed' : 'dependency_unavailable');
          }
        }
      }).finally(() => {
        if (connection !== request) return;
        connection = null;
        if (full) setSupply('none'); else if (state.blocked || state.failures >= 2) setSupply('lost');
        if (!announced) state.dropped = true;
        if (!allowed()) return;
        // A line that delivers and breaks again and again is asked less often: every opening costs the server a page.
        if (liveSince !== null) state.drops = Date.now() - liveSince >= STEADY_MS ? 1 : Math.min(state.drops + 1, 8);
        // A full service and a lost connection are counted apart. Places become free again,
        // so a full one is asked once a minute in the end; lost connections stop the retries.
        const attempt = full ? ++state.refusals : ++state.failures;
        if (attempt > 8 && !full) { state.blocked = true; setPaused(); return; }
        timer = setTimeout(() => { timer = undefined; connect(); }, attempt > 8 ? 60_000 : Math.max(attempt, state.drops) * 1000);
      });
    };
    const update = () => {
      if (!canPublish()) { gesture = false; callbacks.current.defer(); }
      if (canPublish() && !gesture && settling === undefined) callbacks.current.flush();
      if (allowed()) connect(); else { stop(); if (canPublish()) setPaused(); }
    };
    const interruptedGesture = () => { gesture = false; settle(); };
    const suspended = client.onSessionSuspended(update), resumed = client.onSessionResumed(update);
    document.addEventListener('visibilitychange', update); document.addEventListener('toggle', update, true);
    // Dialog changes also cover browsers that omit the native dialog toggle event.
    const observer = new MutationObserver(update); observer.observe(document.body, { attributes: true, attributeFilter: ['open'], subtree: true });
    document.addEventListener('pointerdown', beginGesture, true); document.addEventListener('pointerup', endGesture, true); document.addEventListener('pointercancel', endGesture, true);
    document.addEventListener('touchstart', beginGesture, { passive: true }); document.addEventListener('touchend', endGesture); document.addEventListener('touchcancel', endGesture);
    window.addEventListener('scroll', settle, { passive: true });
    window.addEventListener('blur', interruptedGesture);
    window.addEventListener('pointerup', endGesture); window.addEventListener('pointercancel', endGesture);
    update();
    return () => {
      clearTimeout(settling);
      document.removeEventListener('pointerdown', beginGesture, true); document.removeEventListener('pointerup', endGesture, true); document.removeEventListener('pointercancel', endGesture, true);
      document.removeEventListener('touchstart', beginGesture); document.removeEventListener('touchend', endGesture); document.removeEventListener('touchcancel', endGesture); window.removeEventListener('scroll', settle); window.removeEventListener('blur', interruptedGesture);
      window.removeEventListener('pointerup', endGesture); window.removeEventListener('pointercancel', endGesture);
      disposed = true; stop(); suspended(); resumed(); observer.disconnect(); document.removeEventListener('visibilitychange', update); document.removeEventListener('toggle', update, true); };
  }, [client, key, searchId, revision, scope, locale, active, enabled, retry]);
  return { status, supply, reconnect: () => setRetry(value => value + 1) };
}
