// Result pagination is independent of visible-row pacing and accepted search revisions.
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, errorText, isAbortError } from "../../api/client.ts";
import type { ApiClient } from "../../api/client.ts";
import { whenAllowed } from "../../api/tasks.ts";
import { isArrival, jobOrder, newerUnchecked, NO_MEMORY, recheckAfterMs, reconcileLive, uncheckedStatus, withoutNew, RECHECK_MS } from "./liveFeed.ts";
import { SHOWN_ROWS_LIMIT, type LiveSnapshot } from "../../api/liveResults.ts";
import type { Job, ResultPage, Search, SearchScope } from "../../api/types.ts";
interface Feed {
  key: string;
  jobs: Job[];
  continuation: ResultPage["continuation"];
  ai: ResultPage["ai"];
  hiddenMatches: ResultPage["hiddenMatches"];
  // The page has stopped asking for the hidden count.
  hiddenRested: boolean;
  coverage: ResultPage["coverage"];
  bufferVersion: number;
  immediateIds: ReadonlySet<string>;
  // Rows added while the reader is here: new ones, and others that joined later.
  arrivalBatch: { sequence: number; count: number; joined: number } | null;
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
  hiddenRested: false,
  coverage: undefined,
  bufferVersion: 0,
  immediateIds: new Set(),
  arrivalBatch: null,
  received: false,
  loading: false,
  error: null,
});
const QUESTION_RETRY_MS = 5000;
/** How often a search is read while its AI checks go on. It leaves a third of the reader's 30 result pages a minute for scrolling. */
export const CHECKING_MS = 3000;
/** `resume` is set while the question waits for the session to be confirmed. */
interface Question { ids: Set<string>; controller: AbortController; resume: (() => void) | null }
// The rows and the announcement left once the listings are no longer current.
const aged = (feed: Feed, coverage: ResultPage["coverage"]): Partial<Feed> =>
  coverage?.current === false ? { jobs: withoutNew(feed.jobs), arrivalBatch: null } : {};
export function useFeed(
  client: ApiClient,
  search: Search | undefined,
  active: boolean,
  scope: SearchScope = "account",
  beforeUpdate: () => void = () => {},
) {
  const key =
    search?.status === "ready" ? `${scope}:${search.id}:${search.revision}` : "";
  const [feed, setFeed] = useState(() => emptyFeed(key));
  const generation = useRef(0),
    inFlight = useRef(false),
    initialized = useRef(false),
    controller = useRef<AbortController | null>(null);
  const memory = useRef(NO_MEMORY);
  // The held rows the server is being asked about, without those a later snapshot delivered.
  const question = useRef<Question | null>(null);
  const before = useRef(beforeUpdate); before.current = beforeUpdate;
  const seenIds = useRef(new Set<string>()),
    seenCursors = useRef(new Set<string>());
  // Hidden count checks since the count last changed.
  const hiddenChecks = useRef(0), liveConnected = useRef(false);
  const askHiddenAgain = () => {
    hiddenChecks.current = 0;
    if (feedRef.current.hiddenRested) updateFeed((current) => ({ ...current, hiddenRested: false }), false);
  };
  const noteHidden = (next: Feed["hiddenMatches"]) => {
    const { status, count } = feedRef.current.hiddenMatches;
    if (next.status !== status || next.count !== count) askHiddenAgain();
  };
  const interrupted = useRef<{ cursor: string | null; replace: boolean; metadataOnly: boolean } | null>(null);
  const feedRef = useRef(feed), publishedFeed = useRef(feed);
  // Canonical HTTP and SSE writes share one publication barrier. True arrivals
  // accumulate only until their rows commit, independently of later Viewed state.
  const deferredCommit = useRef(false), pendingArrivals = useRef(new Set<string>()), pendingJoined = useRef(new Set<string>()), arrivalSequence = useRef(0);
  const updateFeed = useCallback((change: (current: Feed) => Feed, render = true) => {
    let updated = change(feedRef.current);
    if (render && !deferredCommit.current) {
      const currentIds = new Set(updated.jobs.map(job => job.id));
      const committed = (pending: Set<string>) => [...pending].filter(id => currentIds.has(id)).length;
      const count = committed(pendingArrivals.current), joined = committed(pendingJoined.current);
      if (count || joined) updated = { ...updated, arrivalBatch: { sequence: ++arrivalSequence.current, count, joined } };
      pendingArrivals.current.clear(); pendingJoined.current.clear();
      feedRef.current = updated;
      if (updated !== publishedFeed.current) { publishedFeed.current = updated; setFeed(updated); }
    } else feedRef.current = updated;
  }, []);
  // The last page held rows the reader already has: larger pages pass them sooner.
  const skipping = useRef(false);
  // While the AI filter still had rows to check, rows it accepts are additions the reader did not page to.
  const awaitsMore = (current: Feed) => current.received && current.continuation.state === "pending";
  const ask = useCallback((ids: string[]) => {
    question.current?.controller.abort(); question.current = null;
    if (!search || !ids.length) return;
    const asked: Question = { ids: new Set(ids), controller: new AbortController(), resume: null }; question.current = asked;
    const run = async () => {
      while (asked.ids.size) {
        const part = [...asked.ids].slice(0, SHOWN_ROWS_LIMIT);
        const matching = await client.getMatchingRows(search.id, search.revision, part, asked.controller.signal, scope);
        if (question.current !== asked) return;
        const gone = new Set(part.filter(id => asked.ids.has(id) && !matching.has(id)));
        for (const id of part) asked.ids.delete(id);
        if (!gone.size) continue;
        for (const id of gone) seenIds.current.delete(id);
        if (!deferredCommit.current) before.current();
        updateFeed(current => current.key === key ? { ...current, jobs: current.jobs.filter(job => !gone.has(job.id)),
          immediateIds: new Set([...current.immediateIds].filter(id => !gone.has(id))) } : current);
      }
    };
    // A failed question removes nothing. It is repeated once, and the next connection asks again.
    const attempt = async (repeats: number): Promise<void> => {
      try { await run(); } catch (error) {
        if (question.current !== asked) return;
        // A session check cancelled it. It is asked again as soon as the session is confirmed.
        if (isAbortError(error)) { asked.resume = () => { asked.resume = null; void attempt(repeats); }; return; }
        if (repeats) {
          await new Promise(resolve => window.setTimeout(resolve, QUESTION_RETRY_MS));
          if (question.current === asked) await attempt(repeats - 1);
          return;
        }
      }
      if (question.current === asked) question.current = null;
    };
    void attempt(1);
  }, [client, key, scope, search?.id, search?.revision, updateFeed]);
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
        // Over the limit the rows and the place stay, and the page goes on looking after the wait.
        const page = await whenAllowed(() => client.getResults(
          search.id,
          search.revision,
          cursor,
          request.signal,
          scope,
          (cursor ? skipping.current : !replace && feedRef.current.jobs.length > 0) ? 50 : 12,
        ), request.signal);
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
        noteHidden(page.hiddenMatches);
        if (metadataOnly && !recovered) {
          if (!deferredCommit.current) before.current();
          updateFeed(current => current.key === key ? { ...current, received: true, ...aged(current, page.coverage),
            hiddenMatches: page.hiddenMatches, coverage: page.coverage, loading: false, error: null } : current);
          return;
        }
        if (recovered) { memory.current = NO_MEMORY; seenIds.current.clear(); seenCursors.current.clear(); }
        const next = page.continuation.cursor;
        if (
          next &&
          !["pending", "paused"].includes(page.continuation.state) &&
          (next === cursor || seenCursors.current.has(next))
        )
          throw new Error("The service returned an unreadable response. Please retry.");
        if (next && next !== cursor) seenCursors.current.add(next);
        skipping.current = !replace && page.items.some(job => seenIds.current.has(job.id));
        for (const job of page.items) question.current?.ids.delete(job.id);
        const fresh = page.items.filter((job) => {
          if (!replace && seenIds.current.has(job.id)) return false;
          seenIds.current.add(job.id);
          return true;
        });
        if (replace) seenIds.current = new Set(fresh.map(job => job.id));
        // Nothing is called new on listings that are not current, nor on the list that replaces them.
        const isCurrent = page.coverage?.current !== false;
        const arrived = new Set(isCurrent && !recovered ? fresh.filter(job => isArrival(job, memory.current)).map(job => job.id) : []);
        for (const id of arrived) pendingArrivals.current.add(id);
        if (!recovered && awaitsMore(feedRef.current)) for (const job of fresh) if (!arrived.has(job.id)) pendingJoined.current.add(job.id);
        memory.current = { ...memory.current, seen: new Set([...memory.current.seen, ...fresh.map(job => job.id)]) };
        if (!deferredCommit.current) before.current();
        updateFeed((current) => {
          if (current.key !== key) return current;
          const kept = replace || recovered ? [] : isCurrent ? current.jobs : withoutNew(current.jobs);
          const jobs = [...kept, ...fresh.map(job => ({ ...job, isNew: isCurrent && (current.jobs.find(existing => existing.id === job.id)?.isNew ?? arrived.has(job.id)) }))].sort(jobOrder);
          return { ...current, received: true, jobs, ...(isCurrent ? {} : { arrivalBatch: null }), continuation: page.continuation,
            ai: { ...page.ai, newerUnchecked: newerUnchecked(jobs, page, current.ai.newerUnchecked === true) },
            hiddenMatches: page.hiddenMatches, coverage: page.coverage, loading: false, error: null };
        });
      } catch (error) {
        if (epoch === generation.current && !isAbortError(error)) hiddenChecks.current = 30;
        if (epoch === generation.current && cursor && error instanceof ApiError && ['stale_cursor', 'invalid_cursor'].includes(error.code)) {
          // The reader's access changed: rows it opens were there before, until the next snapshot says what is newer.
          memory.current = { ...memory.current, newest: undefined };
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
    memory.current = NO_MEMORY;
    changeDue.current = null;
    question.current?.controller.abort(); question.current = null;
    deferredCommit.current = false; pendingArrivals.current.clear(); pendingJoined.current.clear(); arrivalSequence.current = 0;
    updateFeed(() => emptyFeed(key));
    if (active && key) void load(null);
    return () => {
      generation.current++;
      controller.current?.abort();
      question.current?.controller.abort(); question.current = null;
      inFlight.current = false;
    };
  }, [key, load, updateFeed]);
  useEffect(() => {
    if (active && key && !initialized.current) void load(null);
  }, [active, key, load]);
  useEffect(() => client.onSessionResumed(() => question.current?.resume?.()), [client]);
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
  // that work; SSE snapshots alone do not. Stop after 30 checks without a change,
  // because insufficient evidence can leave a lower bound permanently unfinished.
  useEffect(() => {
    if (!active || !key || feed.key !== key || feed.loading || feed.error ||
        feed.continuation.state !== "exhausted" ||
        !["pending", "lower_bound"].includes(feed.hiddenMatches.status)) return;
    const timer = window.setInterval(() => {
      if (client.isSessionSuspended() || inFlight.current || document.hidden || document.querySelector("dialog[open]")) return;
      const { status } = feedRef.current.hiddenMatches;
      // The server checks hidden postings only while the count is read, and a live snapshot is no read. So the page asks
      // until the first one has a verdict; from then on a connected stream brings each change of the count.
      if (!["pending", "lower_bound"].includes(status) || status === "lower_bound" && liveConnected.current && hiddenChecks.current > 0) return;
      if (hiddenChecks.current >= 30) { window.clearInterval(timer); updateFeed((current) => ({ ...current, hiddenRested: true })); return; }
      hiddenChecks.current++;
      void load(null, false, true);
    }, CHECKING_MS);
    return () => window.clearInterval(timer);
  }, [active, key, feed.key, feed.loading, feed.error, feed.continuation.state, feed.hiddenMatches.status, load, updateFeed]);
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
    askHiddenAgain();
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
      const unavailable = event.page.coverage?.stale === true || event.page.coverage?.state === 'import_unavailable';
      const ended = current.continuation.state === 'exhausted', snapshot = event.page.continuation;
      const reconciled = unavailable ? { jobs: [], arrivals: [], joined: [], memory: memory.current, ask: [], restart: false }
        : reconcileLive(current.jobs, event, memory.current, ended);
      deferredCommit.current = deferred;
      if (!unavailable) noteHidden(event.page.hiddenMatches);
      if (!deferred) before.current();
      generation.current++; controller.current?.abort(); inFlight.current = false;
      memory.current = reconciled.memory;
      if (reconciled.ask) ask(reconciled.ask);
      else for (const job of event.page.items) question.current?.ids.delete(job.id);
      seenIds.current = new Set(reconciled.jobs.map(job => job.id));
      for (const id of reconciled.arrivals) pendingArrivals.current.add(id);
      // A row checked late joins above the last one shown even while more rows follow below.
      const last = uncheckedStatus(current.ai.status) !== null ? current.jobs.at(-1) : undefined;
      for (const job of event.page.items) if (reconciled.joined.includes(job.id) && (awaitsMore(current) || last && jobOrder(job, last) < 0)) pendingJoined.current.add(job.id);
      if (event.page.coverage?.current === false) pendingArrivals.current.clear();
      const currentIds = new Set(reconciled.jobs.map(job => job.id));
      const immediateIds = new Set([...current.immediateIds, ...reconciled.arrivals].filter(id => currentIds.has(id)));
      // The stream carries only the first results, so paging keeps its own place and end below them.
      const continuation: Feed['continuation'] = snapshot.state === 'exhausted' || snapshot.state === 'open' && ended && !reconciled.restart
        ? { state: 'exhausted', cursor: null, retryAfterMs: null }
        : { ...snapshot, cursor: unavailable || reconciled.restart ? null : current.continuation.cursor };
      const updated = { ...current, received: true, loading: false, ...aged(current, event.page.coverage), jobs: reconciled.jobs, immediateIds,
        continuation, ai: { ...event.page.ai, newerUnchecked: newerUnchecked(reconciled.jobs, event.page, current.ai.newerUnchecked === true) }, coverage: event.page.coverage,
        hiddenMatches: unavailable ? { status: 'unavailable' as const, count: null } : event.page.hiddenMatches, error: null };
      updateFeed(() => updated, !deferred);
    },
    flush: publishDeferred,
    invalidate: () => {
      deferredCommit.current = false; pendingArrivals.current.clear(); pendingJoined.current.clear();
      question.current?.controller.abort(); question.current = null;
      generation.current++; controller.current?.abort(); inFlight.current = false;
      updateFeed(() => ({ ...emptyFeed(key), continuation: { state: 'paused', cursor: null, retryAfterMs: null } }));
    },
    refresh: (replace = false) => {
      askHiddenAgain();
      publishDeferred();
      generation.current++;
      controller.current?.abort();
      inFlight.current = false;
      // Withdrawn rows leave with the replaced list, or with the answer about the held ones.
      if (!replace) ask(feedRef.current.jobs.map(job => job.id));
      void load(null, replace);
    },
  };
}
