import { translateCount, type MessageKey } from "../../i18n/messages.ts";
import { useInterfaceLocale } from "../../i18n/LocaleProvider.tsx";
import { dailyResetTime, formattingLocale } from "../../i18n/locales.ts";
import { useDailyResetPassed } from "../../i18n/useDailyResetPassed.ts";
import type { LiveUnavailable } from "../../api/liveResults.ts";
import { useLiveResults } from "./useLiveResults.ts";
import { useReadingAnchor } from "./useReadingAnchor.ts";
import { useEffect, useRef, useState, type SyntheticEvent } from "react";
import type { ApiClient } from "../../api/client.ts";
import type { Search, Session } from "../../api/types.ts";
import { useFocusAfterRemoval } from "../../shared/useFocusAfterRemoval.ts";
import { useViewportReveal } from "../../shared/useViewportReveal.ts";
import { JobRow } from "./JobRow.tsx";
import { uncheckedStatus } from "./liveFeed.ts";
import { CHECKING_MS, useFeed } from "./useFeed.ts";
import { AccessNotice } from "./AccessNotice.tsx";
import { feedAccess } from "./access.ts";
import { pageHref } from "../../app/useRoute.ts";
const SPEND_LIMITS = [
  "own_checks_used",
  "free_checks_used",
  "visitor_checks_used",
  "free_checks_used_month",
  "visitor_checks_used_month",
  "budget_exhausted",
  "budget_exhausted_month",
] as const;
type SpendLimit = (typeof SPEND_LIMITS)[number];
interface Props {
  client: ApiClient;
  search: Search;
  active: boolean;
  paused: boolean;
  reducedMotion: boolean;
  session: Session | null;
  followsNothing: boolean;
  onSignIn: (reason?: string) => void;
  viewed: ReadonlySet<string>;
  onLiveInvalidated: (reason: LiveUnavailable) => void;
  onViewed?: ((jobId: string) => void) | undefined;
}
export function ResultFeed({
  client,
  search,
  active,
  paused,
  reducedMotion,
  session,
  followsNothing,
  onSignIn,
  viewed,
  onViewed,
  onLiveInvalidated,
}: Props) {
  const { t, locale, notice } = useInterfaceLocale();
  const capture = useReadingAnchor();
  const keepFocus = useFocusAfterRemoval();
  const statusRef = useRef<HTMLDivElement>(null);
  // A new loading text or a new button appears in the same place.
  const tryAgain = (event: SyntheticEvent) => { keepFocus(event, () => statusRef.current); retry(); };
  const scope = session?.user ? "account" : "visitor";
  const { feed, next, retry, refresh, receive, defer, flush, invalidate, setLiveConnected } = useFeed(client, search, active && !paused, scope, capture),
    tailRef = useRef<HTMLDivElement>(null);
  const stream = useLiveResults({ client, key: `${feed.key}:${locale}`, searchId: search.id, revision: search.revision, scope, locale, active: active && !paused,
    enabled: active && !paused && session?.capabilities.sse === true, receive, defer, flush,
    unavailable: (reason: LiveUnavailable) => {
      if (reason === 'authority_lost' || reason === 'search_changed') invalidate();
      if (reason !== 'reconnect') onLiveInvalidated(reason);
    }, reconnected: () => onLiveInvalidated('reconnect') });
  useEffect(() => { setLiveConnected(stream.status === 'live'); }, [stream.status, setLiveConnected]);
  const access = feedAccess(session), limitedAccess = access.kind === "visitor" || access.kind === "member";
  // While Plus is not on sale, signing in is the only way to the latest matches, and an account has none to offer.
  const plusOnSale = session?.plusOnSale === true;
  const latestNote = (onSale: MessageKey) => plusOnSale || access.kind === "visitor"
    ? <span className="end-note">{t(plusOnSale ? onSale : "Sign in to see the newest matches.")}</span> : null;
  const newJobs = feed.jobs.filter(job => job.isNew && !viewed.has(job.id));
  const canContinue =
    !feed.error &&
    ["open", "pending"].includes(feed.continuation.state);
  const { visible, initialCount } = useViewportReveal({
    admitFirstPage: true,
    items: feed.jobs,
    itemKey: job => job.id,
    immediateIds: feed.immediateIds,
    resetKey: `${feed.key}:${feed.bufferVersion}`,
    tailRef,
    active: active && !paused,
    loading: feed.loading,
    hasMore: canContinue,
    onNeedMore: next,
    delayMs:
      feed.continuation.retryAfterMs ??
      (feed.continuation.state === "pending" ? CHECKING_MS : 450),
  });
  const buffered = feed.jobs.length > visible.length;
  // Why the AI filter stopped with postings left to check. The page asks again in the background, and the text stays the same meanwhile.
  const pauseReason = ["pending", "paused"].includes(feed.continuation.state) ? uncheckedStatus(feed.ai.status) : null;
  const checksPaused = pauseReason !== null && pauseReason !== "matching" && pauseReason !== "waiting";
  const spendLimit: SpendLimit | null = SPEND_LIMITS.find(code => code === feed.ai.status) ?? null;
  const dailySpendLimit = spendLimit !== null && !spendLimit.endsWith("_month");
  const [limitSince, setLimitSince] = useState<{ limit: SpendLimit; at: number } | null>(null);
  useEffect(() => {
    if (!dailySpendLimit || !spendLimit) { setLimitSince(null); return; }
    setLimitSince(previous => previous?.limit === spendLimit ? previous : { limit: spendLimit, at: Date.now() });
  }, [dailySpendLimit, spendLimit, feed.key]);
  const resetPassed = useDailyResetPassed(dailySpendLimit ? limitSince?.at ?? Date.now() : null);
  const activeLimit = resetPassed ? null : spendLimit;
  const spendLimitText = (limit: SpendLimit) =>
    limit === "own_checks_used" ? t("You have reached today’s limit for AI filter checks. Checks are back at {time}.", { time: dailyResetTime(locale) })
    : limit === "free_checks_used" ? t("Today’s free AI filter checks are used up. They are back at {time}.", { time: dailyResetTime(locale) })
    : limit === "visitor_checks_used" ? t("The AI filter has reached today’s limit for searches without an account. It is back at {time}.", { time: dailyResetTime(locale) })
    : limit === "visitor_checks_used_month" ? t("The AI filter has reached its 32-day limit for searches without an account. Try again later.")
    : limit === "free_checks_used_month" ? t("Free AI filter checks have reached their limit for the last 32 days. Try again later.")
    : limit === "budget_exhausted" ? t("The AI filter has reached today’s limit. It is back at {time}.", { time: dailyResetTime(locale) })
    : t("The AI filter has reached its limit for the last 32 days. Try again in a few days.");
  const followedOnly = search.options?.followedOnly === true;
  // Without a stream the reader checks by hand, and a check replaces the list.
  const streams = session?.capabilities.sse === true && stream.status !== "full";
  // From the server: once listings are not current, the page says when they were updated and calls nothing live or new.
  const current = feed.coverage?.current !== false, live = current && streams && (stream.supply === "steady" || stream.supply === "back");
  const updated = !current && feed.coverage?.verifiedAt
    ? t("Listings updated {time}", { time: new Intl.DateTimeFormat(formattingLocale(locale), { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(new Date(feed.coverage.verifiedAt)) }) : null;
  // `ended`: a second line follows. Its part on live updates changes with the connection and is not announced.
  let status, ended = false;
  if (feed.error)
    status = (
      <>
        {notice(feed.error)}{" "}
        <button className="text-link" id="retry-results" onClick={tryAgain}>{t("Retry")}</button>
      </>
    );
  else if (buffered || !checksPaused && (feed.loading || feed.continuation.state === "pending"))
    status = (
      <span className="looking">
        <span className="looking-mark" aria-hidden="true">
          <i />
          <i />
          <i />
        </span>{t("Looking for more matches…")}</span>
    );
  else if (
    checksPaused ||
    feed.continuation.state === "paused" ||
    feed.continuation.state === "failed"
  )
    status = (
      <>
        {feed.coverage?.stale || feed.coverage?.state === "import_unavailable"
          ? (feed.coverage.description ? notice(feed.coverage.description) : "") || t("Listings are out of date. Results return with the next update.")
          : feed.continuation.state === "failed"
            ? t("Requirement checks failed. These positions are not included.")
            : activeLimit ? spendLimitText(activeLimit)
            : t("Search paused. There may be more matches.")}
        {!activeLimit || dailySpendLimit ? <>{" "}<button className="text-link" id="resume-results" onClick={tryAgain}>{t("Check again")}</button></> : null}
      </>
    );
  else if (feed.continuation.state === "exhausted") {
    if (feed.ai.status === "insufficient_evidence")
      status = t("Some positions lacked enough evidence to confirm a match.");
    else if (feed.jobs.length && limitedAccess)
      status = <>{t("No more older matches.")}{latestNote("The latest matches stay hidden until you have full access.")}</>;
    else if (feed.jobs.length) {
      status = <><span className="end-mark" aria-hidden="true">—</span>{t("You’ve reached the back page.")}</>;
      ended = true;
    }
    else if (followedOnly && followsNothing)
      status = <>{t("Follow a company to start your edition.")}<span className="end-note"><a className="text-link" href={pageHref("companies", locale)}>{t("Browse companies ↗")}</a></span></>;
    else if (followedOnly && !limitedAccess)
      status = <>{t("No matches from your followed companies.")}<span className="end-note">{t("Try changing your search or turn off the followed-company limit.")}</span></>;
    else if (limitedAccess)
      status = <>{t("No older matches.")}{latestNote("Full access includes the latest eligible matches.")}</>;
    else status = <>{t("No matches for this search.")}<span className="end-note">{t("Try changing your search, or ask us to add a company.")}</span></>;
  } else
    status = (
      <>
        {t("There may be more matches.")}{" "}
        <button className="text-link" id="resume-results" onClick={tryAgain}>{t("Check again")}</button>
      </>
    );
  // Counts of finished checks. While checks are pending they change with every read, outside the announced part.
  const outcome = <>
    {feed.ai.failed ? (
      <span className="end-note">
        {translateCount(locale, feed.ai.failed, {one: "{count} check failed. This position is not included.", other: "{count} checks failed. These positions are not included."})}
      </span>
    ) : null}
    {feed.ai.insufficientEvidence ? (
      <span className="end-note">
        {translateCount(locale, feed.ai.insufficientEvidence, {one: "{count} position lacks enough evidence to confirm a match.", other: "{count} positions lack enough evidence to confirm a match."})}
      </span>
    ) : null}
  </>;
  return (
    <>
      <p id="live-status" className="small-print">
        {!current ? updated : streams ? t(stream.status === "live" ? "Live results connected." : stream.status === "connecting" ? "Connecting live results…" : "Live results paused. Check again to reconnect.") : t("Check the latest results without changing your search.")}{" "}
        <button className="text-link" id="refresh-results" disabled={feed.loading || paused} onClick={() => { capture(); refresh(!streams); stream.reconnect(); }}>{t("Check for new positions")}</button>
      </p>
      <p id="live-supply" className="sr-only" role="status">{!current ? "" : stream.supply === "lost" ? t("Live results paused. Check again to reconnect.") : stream.supply === "back" ? t("Live results connected.") : ""}</p>
      <p id="live-arrivals" className="sr-only" role="status" aria-live="polite">{feed.arrivalBatch ? <span key={feed.arrivalBatch.sequence}>{[feed.arrivalBatch.count ? translateCount(locale, feed.arrivalBatch.count, { one: "{count} new matching position added.", other: "{count} new matching positions added." }) : "",
        feed.arrivalBatch.joined ? translateCount(locale, feed.arrivalBatch.joined, { one: "{count} more matching position added.", other: "{count} more matching positions added." }) : ""].filter(Boolean).join(" ")}</span> : ''}</p>
      <div className="new-results-slot">{newJobs.length ? <button id="new-results" className="text-link" onClick={() => {
        const row = document.querySelector<HTMLElement>(`#feed [data-job="${CSS.escape(newJobs[0]!.id)}"]`);
        row?.scrollIntoView({ behavior: reducedMotion ? 'instant' : 'smooth', block: 'start' });
        row?.querySelector<HTMLElement>('.posting-link')?.focus({ preventScroll: true });
      }}>{t("{count} new ↑", { count: newJobs.length })}</button> : null}</div>
      <div id="search-results">
        <div className="section-heading feed-heading">
          <h1>{t(feed.received && current ? "Just in." : "Positions")}</h1>
          <span className="eyebrow">{t("Last 14 days")}</span>
          <span className="feed-order">{t("Newest first")}</span>
        </div>
        <div className="column-labels" aria-hidden="true">
          <span>{t("First seen")}</span>
          <span>{t("Position")}</span>
          <span>{t("Employer / source")}</span>
          <span>{t("Open")}</span>
        </div>
        {feed.received ? <AccessNotice access={access} hidden={feed.hiddenMatches} current={current} asking={feed.continuation.state === "exhausted" && !feed.hiddenRested} checking={feed.continuation.state === "pending" || !!feed.ai.pending} plusOnSale={plusOnSale} onSignIn={() => onSignIn()} /> : null}
        {feed.ai.newerUnchecked ? <p id="newer-unchecked" className="small-print" role="status">
          {activeLimit
            ? `${t("These are the matches so far. Newer positions are not all checked yet.")} ${spendLimitText(activeLimit)}`
            : t(feed.ai.status === "matching" ? "These are the matches so far. Newer positions are still being checked."
              : "These are the matches so far. Newer positions are not all checked yet.")}
        </p> : null}
        <div id="feed">
          {visible.map((job, index) => (
            <JobRow
              key={job.id}
              job={job}
              viewed={viewed.has(job.id)}
              onViewed={onViewed}
              animated={!feed.immediateIds.has(job.id) && index >= initialCount}
              liveArrival={current && feed.immediateIds.has(job.id)}
              reducedMotion={reducedMotion}
            />
          ))}
        </div>
        <div id="feed-tail" ref={tailRef}>
          <div id="feed-status" ref={statusRef} tabIndex={-1}>
            <div role="status">{status}</div>
            <div className={ended ? "end-note" : undefined}><span role="status">{ended ? t("No more matches in the last 14 days.") : null}</span>{ended && live ? ` ${t("Live updates stay on.")}` : null}</div>
            <div role="status">{feed.ai.pending ? null : outcome}</div>
            {feed.ai.pending ? (
              <span className="end-note">
                {translateCount(locale, feed.ai.pending, {one: "{count} position still awaiting requirement checks.", other: "{count} positions still awaiting requirement checks."})}
              </span>
            ) : null}
            {feed.ai.pending ? outcome : null}
          </div>
        </div>
      </div>
    </>
  );
}
