// The access notice between the column labels and the feed: the gate over the newest matches without full
// access, the free-period notice during a free week or welcome month, and nothing with Plus or access without an end.
// While Plus is not on sale nothing here names a plan, and an account without full access gets one quiet line, unless its
// subscription waits for a payment.
import { useInterfaceLocale } from "../../i18n/LocaleProvider.tsx";
import { accessDate, delayedAccessText } from "../account/accessState.ts";
import { FACTS } from "../../../policies/content.ts";
import { pageHref } from "../../app/useRoute.ts";
import type { HiddenMatches } from "../../api/types.ts";
import { ghostRows, type FeedAccess } from "./access.ts";

interface Props {
  access: FeedAccess;
  hidden: HiddenMatches;
  plusOnSale: boolean;
  onSignIn: () => void;
}
export function AccessNotice({ access, hidden, plusOnSale, onSignIn }: Props) {
  const { t, locale } = useInterfaceLocale();
  if (access.kind === "full") return null;
  if (access.kind === "free-period") {
    const until = accessDate(access.until, locale);
    return (
      <section id="access-notice" className="access-notice free-period-notice" aria-label={t(access.legacy ? "Your welcome month" : "Your free week")}>
        <span className="eyebrow">{t(access.legacy ? "Your welcome month" : "Your free week")}</span>
        <p>{t("You have full access until {date}. After that, you see matches {hours} hours after we first find them.", { date: until, hours: FACTS.visitorDelayHours })}</p>
        {plusOnSale ? <a className="text-link" href={pageHref("membership", locale)}>{t("Explore Plus ↗")}</a> : null}
      </section>
    );
  }
  if (access.kind === "member" && access.ended !== "payment_due" && !plusOnSale) return (
    <section id="access-notice" className="access-notice free-period-notice" aria-label={t("Your access")}>
      <p>{delayedAccessText(access.ended, locale)}</p>
    </section>
  );
  const count = hidden.count ?? 0;
  const heading = count > 0
    ? t(hidden.status === "exact" ? count === 1 ? "{count} recent match hidden" : "{count} recent matches hidden"
      : count === 1 ? "At least {count} recent match hidden" : "At least {count} recent matches hidden", { count: count.toLocaleString(locale) })
    : t(access.kind === "visitor" ? "See what just came in." : "Keep your search fresh.");
  const countStatus = hidden.status === "pending" ? t("Checking recent hidden matches…")
    : hidden.status === "unavailable" ? t("The recent hidden-match count is unavailable.")
    : hidden.status === "lower_bound" && count === 0 ? t("No recent hidden matches confirmed yet.") : null;
  const prompt = (
    <div className="access-notice access-prompt">
      <div className="access-copy">
        <span className="eyebrow">{t("Latest matches")}</span>
        <div role="status"><h2 id="hidden-matches-title">{heading}</h2></div>
        <p>{access.kind === "visitor" ? access.freeWeek ? t("Sign in for a free week of full access. Older matches are available below.")
            : `${t("Sign in to see the newest matches.")} ${t("Older matches are available below.")}`
          : access.ended === "free_period" ? t("Your free period has ended. Subscribe to see the latest matches. Your searches and followed companies stay saved.")
          : access.ended === "payment_due" ? t("Your last payment failed. Update your payment method to get full access back.")
          : access.ended === "paid" ? `${t("Paid access has ended.")} ${t("Your searches and followed companies stay saved. Subscribe to see the latest matches.")}`
          : t("Your searches and followed companies stay saved. Subscribe to see the latest matches.")}</p>
        {countStatus ? <p id="hidden-matches-status" className="small-print" role="status">{countStatus}</p> : null}
      </div>
      <div className="access-actions">
        {access.kind === "visitor" ? <>
          <button type="button" className="button dark" onClick={onSignIn}>{t(access.freeWeek ? "Start your free week ↗" : "Sign in ↗")}</button>
          {access.freeWeek ? <span className="small-print">{t("No card required.")}</span> : null}
        </> : <a className="button dark" href={pageHref("membership", locale)}>{t(access.ended === "payment_due" ? "Manage plan ↗" : "See Plus plans ↗")}</a>}
      </div>
    </div>
  );
  // One tree for every count, so focus and the live heading stay put when the count arrives or changes.
  const layers = ghostRows(count);
  return (
    <section id="access-notice" className={layers ? "access-gate" : undefined} aria-labelledby="hidden-matches-title">
      <div className="access-stack" aria-hidden="true" inert>
        {Array.from({ length: layers }, (_, index) => {
          const depth = 4 - layers + index;
          return (
            <div className="access-ghost" data-depth={depth} key={depth}>
              <span className="ghost-age" />
              <div className="ghost-story">
                <span className="ghost-title" style={{ width: `${[62, 78, 57, 72][depth]}%` }} />
                <span className="ghost-meta" />
                <span className="ghost-pay" />
              </div>
              <div className="ghost-employer"><span className="ghost-mark" /><span className="ghost-name" /></div>
              <span className="ghost-arrow">↗</span>
            </div>
          );
        })}
      </div>
      {prompt}
    </section>
  );
}
