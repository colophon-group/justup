// Result pagination is independent of visible-row pacing and accepted search revisions.
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, errorText, isAbortError } from "../../api/client.ts";
import type { ApiClient } from "../../api/client.ts";
import { jobOrder, recheckAfterMs, reconcileLive, withoutNew, RECHECK_MS, type LiveBaseline } from "./liveFeed.ts";
import type { LiveSnapshot } from "../../api/liveResults.ts";
import type { Job, ResultPage, Search, SearchScope } from "../../api/types.ts";
interface Feed {
  key: string;
  jobs: Job[];
  continuation: ResultPage["continuation"];
  ai: ResultPage["ai"];
  hiddenMatches: ResultPage["hiddenMatches"];
  coverage: ResultPage["coverage"];
  bufferVersion: number;
  immediateIds: ReadonlySet<string>;
  arrivalBatch: { sequence: number; count: number } | null;
  received: boolean;
  loading: boolean;
  error: string | null;
}
const emptyFeed = (key: string): Feed => ({
  key,
  jobs: [],
  continuation: { state: "open", cursor: null, retryAfterMs: null },
  ai: { status: "not_required" },
  hiddenMatches: { status: "unavailable", count: null },
  coverage: undefined,
  bufferVersion: 0,
  immediateIds: new Set(),
  arrivalBatch: null,
  received: false,
  loading: false,
  error: null,
});
// The rows and the announcement left once the listings are no longer current.
const aged = (feed: Feed, coverage: ResultPage["coverage"]): Partial<Feed> =>
  coverage?.current === false ? { jobs: withoutNew(feed.jobs), arrivalBatch: null } : {};
export function useFeed(
  client: ApiClient,
  search: Search | undefined,
  active: boolean,
  scope: SearchScope = "account",
  ownerKey = "",
  beforeUpdate: () => void = () => {},
) {
  const key =
    search?.status === "ready" ? `${ownerKey}:${scope}:${search.id}:${search.revision}` : "";
  const [feed, setFeed] = useState(() => emptyFeed(key));
  const generation = useRef(0),
    inFlight = useRef(false),
    initialized = useRef(false),
    controller = useRef<AbortController | null>(null);
  const baseline = useRef<LiveBaseline | null>(null);
  const before = useRef(beforeUpdate); before.current = beforeUpdate;
  const seenIds = useRef(new Set<string>()),
    seenCursors = useRef(new Set<string>());
  const hiddenChecks = useRef(0), liveConnected = useRef(false);
  const interrupted = useRef<{ cursor: string | null; replace: boolean; metadataOnly: boolean } | null>(null);
  const feedRef = useRef(feed), publishedFeed = useRef(feed);
  // Canonical HTTP and SSE writes share one publication barrier. True arrivals
  // accumulate only until their rows commit, independently of later Viewed state.
  const deferredCommit = useRef(false), pendingArrivals = useRef(new Set<string>()), arrivalSequence = useRef(0);
  const updateFeed = useCallback((change: (current: Feed) => Feed, render = true) => {
    let updated = change(feedRef.current);
    if (render && !deferredCommit.current) {
      const currentIds = new Set(updated.jobs.map(job => job.id));
      const arrivals = [...pendingArrivals.current].filter(id => currentIds.has(id));
      if (arrivals.length) updated = { ...updated, arrivalBatch: { sequence: ++arrivalSequence.current, count: arrivals.length } };
      pendingArrivals.current.clear();
      feedRef.current = updated;
      if (updated !== publishedFeed.current) { publishedFeed.current = updated; setFeed(updated); }
    } else feedRef.current = updated;
  }, []);
  const background = useRef(false);
  const changeDue = useRef<number | null>(null);
  const expectChange = (asOf: string | undefined, coverage: ResultPage["coverage"]) => {
    const wait = recheckAfterMs(asOf, coverage);
    changeDue.current = wait === null ? null : Date.now() + wait;
  };
  const load = useCallback(
    async (cursor: string | null, replace = false, metadataOnly = false) => {
      if (!search || !key) return;
      if (inFlight.current) {
        // A background read gives way to the reader's own.
        if (metadataOnly || !background.current) return;
        generation.current++;
        controller.current?.abort();
      }
      if (!cursor && !metadataOnly) seenCursors.current.clear();
      let recoverCursor = false;
      const epoch = generation.current,
        request = new AbortController();
      controller.current = request;
      inFlight.current = true;
      background.current = metadataOnly;
      initialized.current = true;
      if (!metadataOnly) updateFeed((current) =>
        current.key === key
          ? { ...current, loading: true, error: null }
          : { ...emptyFeed(key), loading: true },
      );
      try {
        const page = await client.getResults(
          search.id,
          search.revision,
          cursor,
          request.signal,
          scope,
        );
        if (epoch !== generation.current || request.signal.aborted) return;
        if (page.searchId !== search.id || page.revision !== search.revision)
          throw new Error("The service returned an unreadable response. Please retry.");
        // The first page after an update replaces the old rows: some may have been withdrawn.
        const previous = feedRef.current.coverage;
        const recovered = cursor === null && (previous?.stale === true || previous?.current === false && page.coverage?.current !== false);
        expectChange(page.asOf, page.coverage);
        const unavailable =
          page.coverage?.stale === true ||
          page.coverage?.state === "import_unavailable";
        if (unavailable) {
          seenIds.current.clear();
          seenCursors.current.clear();
          updateFeed((current) =>
            current.key === key
              ? {
                  ...current,
                  received: true,
                  jobs: [],
                  arrivalBatch: null,
                  hiddenMatches: { status: "unavailable", count: null },
                  coverage: page.coverage,
                  bufferVersion: current.bufferVersion + 1,
                  continuation: {
                    ...page.continuation,
                    state: "paused",
                    cursor: null,
                  },
                  ai: page.ai,
                  loading: false,
                  error: null,
                }
              : current,
          );
          return;
        }
        if (metadataOnly && !recovered) {
          if (!deferredCommit.current) before.current();
          updateFeed(current => current.key === key ? { ...current, received: true, ...aged(current, page.coverage),
            hiddenMatches: page.hiddenMatches, coverage: page.coverage, loading: false, error: null } : current);
          return;
        }
        if (recovered) { baseline.current = null; seenIds.current.clear(); seenCursors.current.clear(); }
        const next = page.continuation.cursor;
        if (
          next &&
          page.continuation.state !== "pending" &&
          (next === cursor || seenCursors.current.has(next))
        )
          throw new Error("The service returned an unreadable response. Please retry.");
        if (next && next !== cursor) seenCursors.current.add(next);
        const fresh = page.items.filter((job) => {
          if (baseline.current?.complete && !baseline.current.accepted.has(job.id)) return false;
          if (!replace && seenIds.current.has(job.id)) return false;
          seenIds.current.add(job.id);
          return true;
        });
        if (replace) seenIds.current = new Set(fresh.map(job => job.id));
        if (!deferredCommit.current) before.current();
        updateFeed((current) =>
          current.key === key
            ? {
                ...current,
                received: true,
                jobs: [...(replace || recovered ? [] : page.coverage?.current === false ? withoutNew(current.jobs) : current.jobs), ...fresh.map(job => ({ ...job, isNew: page.coverage?.current !== false && (current.jobs.find(existing => existing.id === job.id)?.isNew ?? false) }))].sort(jobOrder),
                ...(page.coverage?.current === false ? { arrivalBatch: null } : {}),
                continuation: page.continuation,
                ai: page.ai,
                hiddenMatches: page.hiddenMatches,
                coverage: page.coverage,
                loading: false,
                error: null,
              }
            : current,
        );
      } catch (error) {
        if (epoch === generation.current && !isAbortError(error)) hiddenChecks.current = 30;
        if (epoch === generation.current && cursor && error instanceof ApiError && error.code === 'stale_cursor') {
          recoverCursor = true; return;
        }
        if (isAbortError(error) && epoch === generation.current && !request.signal.aborted) interrupted.current = { cursor, replace, metadataOnly };
        if (epoch === generation.current && !isAbortError(error)) {
          if (!deferredCommit.current) before.current();
          updateFeed((current) =>
            current.key === key
              ? { ...current, loading: false, hiddenMatches: { status: "unavailable", count: null }, error: errorText(error) }
              : current,
          );
        }
      } finally {
        if (epoch === generation.current) {
          inFlight.current = false;
          controller.current = null;
          if (recoverCursor) void load(null);
        }
      }
    },
    [client, key, scope, search?.id, search?.revision, updateFeed],
  );
  useEffect(() => {
    generation.current++;
    controller.current?.abort();
    inFlight.current = false;
    initialized.current = false;
    hiddenChecks.current = 0;
    interrupted.current = null;
    seenIds.current.clear();
    seenCursors.current.clear();
    baseline.current = null;
    changeDue.current = null;
    deferredCommit.current = false; pendingArrivals.current.clear(); arrivalSequence.current = 0;
    updateFeed(() => emptyFeed(key));
    if (active && key) void load(null);
    return () => {
      generation.current++;
      controller.current?.abort();
      inFlight.current = false;
    };
  }, [key, load, updateFeed]);
  useEffect(() => {
    if (active && key && !initialized.current) void load(null);
  }, [active, key, load]);
  useEffect(() => client.onSessionResumed(() => {
    if (!active || !interrupted.current) return;
    const pending = interrupted.current; interrupted.current = null;
    // Metadata resumes only through the existing bounded timer. A reconnect
    // cannot turn it into pagination or admit an uncounted extra read.
    if (pending.metadataOnly) return;
    deferredCommit.current = false;
    void load(pending.cursor, pending.replace);
  }), [client, active, load]);
  // Hidden matching can outlive visible pagination. Canonical reads schedule
  // that work; SSE snapshots alone do not. Bound retries because insufficient
  // evidence can leave a lower bound permanently unfinished.
  useEffect(() => {
    if (!active || !key || feed.key !== key || feed.loading || feed.error ||
        feed.continuation.state !== "exhausted" ||
        !["pending", "lower_bound"].includes(feed.hiddenMatches.status)) return;
    const timer = window.setInterval(() => {
      if (client.isSessionSuspended() || inFlight.current || document.hidden || document.querySelector("dialog[open]") || liveConnected.current && hiddenChecks.current > 0 ||
          !["pending", "lower_bound"].includes(feedRef.current.hiddenMatches.status)) return;
      if (hiddenChecks.current >= 30) { window.clearInterval(timer); return; }
      hiddenChecks.current++;
      void load(null, false, true);
    }, 2000);
    return () => window.clearInterval(timer);
  }, [active, key, feed.key, feed.loading, feed.error, feed.continuation.state, feed.hiddenMatches.status, load]);
  // A connected stream reports a change itself. Without one, the page reads again
  // when the server said the listings change state, and each minute while they are
  // not current, so that it follows the next update without a reload.
  useEffect(() => {
    if (!active || !key) return;
    const timer = window.setInterval(() => {
      if (changeDue.current === null || Date.now() < changeDue.current || liveConnected.current || inFlight.current
          || client.isSessionSuspended() || document.hidden || document.querySelector("dialog[open]")) return;
      changeDue.current = Date.now() + RECHECK_MS;
      void load(null, false, true);
    }, 5000);
    return () => window.clearInterval(timer);
  }, [active, key, client, load]);
  const next = useCallback(() => {
    const value = feedRef.current;
    if (
      value.key !== key ||
      value.error ||
      ["exhausted", "paused", "failed"].includes(value.continuation.state)
    )
      return;
    void load(value.continuation.cursor);
  // Re-arm viewport continuation after cursor recovery even when publication
  // coalesces loading transitions and the loaded rows stay identical.
  }, [key, load, feed.continuation.cursor]);
  const publishDeferred = () => {
    deferredCommit.current = false;
    if (feedRef.current === publishedFeed.current) return;
    before.current(); updateFeed(current => current);
  };
  const retry = () => {
    hiddenChecks.current = 0;
    publishDeferred();
    const value = feedRef.current;
    if (value.key === key) void load(value.continuation.cursor);
  };
  const setLiveConnected = useCallback((connected: boolean) => { liveConnected.current = connected; }, []);
  return {
    feed: feed.key === key ? feed : emptyFeed(key),
    next,
    retry,
    setLiveConnected,
    defer: () => { deferredCommit.current = true; },
    receive: (event: LiveSnapshot, deferred = false) => {
      const current = feedRef.current;
      if (current.key !== key) return;
      expectChange(event.asOf, event.page.coverage);
      const reconciled = reconcileLive(current.jobs, event, baseline.current);
      deferredCommit.current = deferred;
      if (!deferred) before.current();
      generation.current++; controller.current?.abort(); inFlight.current = false;
      baseline.current = reconciled.baseline;
      seenIds.current = new Set(reconciled.jobs.map(job => job.id));
      const unavailable = event.page.coverage?.stale === true || event.page.coverage?.state === 'import_unavailable';
      for (const id of reconciled.arrivals) pendingArrivals.current.add(id);
      if (event.page.coverage?.current === false) pendingArrivals.current.clear();
      const currentIds = new Set(reconciled.jobs.map(job => job.id));
      pendingArrivals.current = new Set([...pendingArrivals.current].filter(id => currentIds.has(id)));
      const immediateIds = new Set([...current.immediateIds, ...reconciled.arrivals].filter(id => currentIds.has(id)));
      const snapshotContinuation = event.page.continuation;
      // The stream carries a bounded prefix. Keep an exhausted client exhausted
      // when the whole scan has settled and every retained result is loaded.
      const allMatchesLoaded = !unavailable && snapshotContinuation.state === 'open' && event.reconciliation.complete &&
        ['not_required', 'complete', 'insufficient_evidence'].includes(event.page.ai.status) &&
        event.reconciliation.retainedItemIds.every(id => currentIds.has(id));
      const continuation: Feed['continuation'] = allMatchesLoaded || snapshotContinuation.state === 'exhausted'
        ? { state: 'exhausted', cursor: null, retryAfterMs: null }
        : { ...snapshotContinuation, cursor: current.continuation.cursor };
      const updated = { ...current, received: true, loading: false, ...aged(current, event.page.coverage), jobs: unavailable ? [] : reconciled.jobs, immediateIds,
        continuation, ai: event.page.ai, coverage: event.page.coverage,
        hiddenMatches: unavailable ? { status: 'unavailable' as const, count: null } : event.page.hiddenMatches, error: null };
      updateFeed(() => updated, !deferred);
    },
    flush: publishDeferred,
    invalidate: () => {
      deferredCommit.current = false; pendingArrivals.current.clear();
      generation.current++; controller.current?.abort(); inFlight.current = false;
      updateFeed(() => ({ ...emptyFeed(key), continuation: { state: 'paused', cursor: null, retryAfterMs: null } }));
    },
    refresh: (replace = false) => {
      hiddenChecks.current = 0;
      publishDeferred();
      generation.current++;
      controller.current?.abort();
      inFlight.current = false;
      void load(null, replace);
    },
  };
}
