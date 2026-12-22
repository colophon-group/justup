// Fold a snapshot of the first results into the rows a reader holds.
import type { Coverage, Job, ResultPage } from '../../api/types.ts';
import type { LiveSnapshot } from '../../api/liveResults.ts';
/** What a page remembers about one search during a visit, besides its rows. */
export interface LiveMemory {
  /** Every row it was ever given. */
  seen: ReadonlySet<string>;
  /** When the newest posting the reader could see was first observed, at the first snapshot; null if there was none. */
  newest: string | null | undefined;
  /** The AI filter's status at the last snapshot of this basis while postings were unchecked, or null. */
  unchecked: string | null;
  /** The import and access of the last snapshot. */
  basis: string | null;
  access: string | null;
  /** Rows may be missing just above this held row, until a snapshot reaches it or paging begins again. */
  gap: Pick<Job, 'id' | 'firstObserved'> | null;
}
export const NO_MEMORY: LiveMemory = { seen: new Set(), newest: undefined, unchecked: null, basis: null, access: null, gap: null };
// Decoded timestamps are UTC; preserve fractional precision beyond Date's milliseconds.
const timestampOrder = (value: string) => value.slice(0, 19) + (value.match(/\.(\d+)(?:Z|\+00:00)$/)?.[1] ?? '').padEnd(9, '0');
export const jobOrder = (a: Pick<Job, 'id' | 'firstObserved'>, b: Pick<Job, 'id' | 'firstObserved'>): number => {
  const first = timestampOrder(a.firstObserved), second = timestampOrder(b.firstObserved);
  return first > second ? -1 : first < second ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
};
/** Nothing is called new while the listings themselves are not current. */
export const withoutNew = (jobs: Job[]): Job[] => jobs.some(job => job.isNew) ? jobs.map(job => ({ ...job, isNew: false })) : jobs;
/** How long a page waits before it asks whether the state of the listings changed. */
export const RECHECK_MS = 60_000;
export function recheckAfterMs(asOf: string | undefined, coverage: Coverage | undefined): number | null {
  if (!coverage) return null;
  const change = coverage.changesAt && asOf ? Math.max(0, Date.parse(coverage.changesAt) - Date.parse(asOf)) : null;
  return coverage.current === false ? Math.min(RECHECK_MS, change ?? RECHECK_MS) : change;
}
/** Whether a row came in while the reader was here: not one that was only checked, listed again or moved up. */
export const isArrival = (job: Pick<Job, 'id' | 'firstObserved'>, { seen, newest }: LiveMemory): boolean =>
  !seen.has(job.id) && newest !== undefined && (newest === null || Date.parse(job.firstObserved) > Date.parse(newest));
/** The status while the AI filter has postings left to check: `matching` at work, `waiting` until somebody reads on, or why it stopped; null once it has none. */
export const uncheckedStatus = (status: string) => ['not_required', 'complete', 'insufficient_evidence'].includes(status) ? null : status;
/** Whether postings above the last held row are unchecked. A snapshot or page that ends above it says nothing about the rows between, so what was known of them stays. */
export const newerUnchecked = (jobs: Job[], page: ResultPage, before: boolean): boolean => {
  const bottom = page.items.at(-1), last = jobs.at(-1);
  return page.ai.newerUnchecked === true || before && page.continuation.state === 'open' && uncheckedStatus(page.ai.status) !== null
    && bottom !== undefined && last !== undefined && jobOrder(bottom, last) < 0;
};
/** `ended`: the page had shown the last result. */
export function reconcileLive(held: Job[], event: LiveSnapshot, memory: LiveMemory, ended: boolean): {
  jobs: Job[]; memory: LiveMemory;
  /** Rows added that are new, and those that only joined later. */
  arrivals: string[]; joined: string[];
  /** Held rows to ask the server about; null leaves a running question as it is. */
  ask: string[] | null;
  /** Paging must begin again at the first result, because rows may be missing between those held. */
  restart: boolean;
} {
  const { items, continuation } = event.page, current = event.page.coverage?.current !== false, whole = continuation.state === 'exhausted';
  const delivered = new Set(items.map(item => item.id)), byId = new Map(held.map(job => [job.id, job]));
  const changed = memory.basis !== event.basis, overlaps = items.some(item => byId.has(item.id));
  const outside = held.filter(job => !delivered.has(job.id)).map(job => job.id);
  if (whole) for (const id of outside) byId.delete(id);
  // More access shows older postings. They were there before, so none of them is new.
  const newest = memory.newest === undefined || memory.access !== event.access ? event.newestVisible : memory.newest, arrivals: string[] = [], joined: string[] = [];
  // The snapshot shows rows accepted late only among the first ones. Deeper ones come by paging again once checking stops.
  const unchecked = uncheckedStatus(event.page.ai.status), stopped = !changed && memory.unchecked !== null && memory.unchecked !== unchecked && unchecked !== 'matching' && unchecked !== 'waiting';
  for (const item of items) {
    const previous = byId.get(item.id);
    const isNew = current && (previous ? previous.isNew === true : isArrival(item, { ...memory, newest }));
    if (!previous) (isNew ? arrivals : joined).push(item.id);
    byId.set(item.id, { ...item, isNew });
  }
  const bottom = items.at(-1);
  let gap = memory.gap ?? (bottom && !overlaps ? held[0] ?? null : null);
  if (whole || gap && bottom && jobOrder(bottom, gap) >= 0) gap = null;
  const restart = continuation.state === 'open' && (gap !== null || !held.length || ended && changed && memory.basis !== null
    || stopped && outside.length > 0);
  const jobs = [...byId.values()].sort(jobOrder);
  return { jobs: current ? jobs : withoutNew(jobs), arrivals, joined,
    memory: { seen: new Set([...memory.seen, ...held.map(job => job.id), ...delivered]), newest, unchecked, basis: event.basis, access: event.access, gap: restart ? null : gap },
    ask: whole ? [] : event.reason !== 'changed' || changed ? outside : null,
    restart };
}
