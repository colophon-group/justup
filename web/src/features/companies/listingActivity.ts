import type { CompanyListingActivity } from '../../api/types.ts';
// Chart ranges, 7-day totals and weekly sums, all worked out from the report's daily new-listing counts.
const DAY = 86_400_000;
export type ActivityRange = "4W" | "3M" | "1Y";
const RANGE_DAYS: readonly (readonly [ActivityRange, number])[] = [["4W", 28], ["3M", 90], ["1Y", 365]];
/** The number of days a range spans. */
export function activityRangeDays(range: ActivityRange): number {
  return RANGE_DAYS.find(([name]) => name === range)![1];
}

/** Ranges the history is long enough for, shortest first; none below 28 days. */
export function activityRanges(activity: CompanyListingActivity): ActivityRange[] {
  return RANGE_DAYS.filter(([, days]) => activity.daily.length >= days).map(([range]) => range);
}

function total(days: (number | null)[]): number | null {
  let sum = 0;
  if (days.length !== 7) return null;
  for (const day of days) { if (day === null) return null; sum += day; }
  return sum;
}

/** The last 7 days against the 7 before them; a total is null when a day is uncovered or missing.
 * The change is in whole percent and null without a nonzero previous week. */
export function sevenDayComparison(activity: CompanyListingActivity): {
  lastSevenDays: number | null; previousSevenDays: number | null; percentageChange: number | null;
} {
  const lastSevenDays = total(activity.daily.slice(-7));
  const previousSevenDays = activity.daily.length >= 14 ? total(activity.daily.slice(-14, -7)) : null;
  const percentageChange = lastSevenDays !== null && previousSevenDays
    ? Math.round((lastSevenDays - previousSevenDays) / previousSevenDays * 100) : null;
  return { lastSevenDays, previousSevenDays, percentageChange };
}

/** Whole 7-day blocks ending at `through`, oldest first. */
export function weeklyTotals(activity: CompanyListingActivity): { start: string; end: string; newListings: number | null }[] {
  const end = Date.parse(activity.through), weeks = Math.floor(activity.daily.length / 7);
  return Array.from({ length: weeks }, (_, index) => {
    const offset = weeks - index;
    const days = activity.daily.slice(activity.daily.length - offset * 7, activity.daily.length - (offset - 1) * 7);
    return { start: new Date(end - offset * 7 * DAY).toISOString(), end: new Date(end - (offset - 1) * 7 * DAY).toISOString(), newListings: total(days) };
  });
}
