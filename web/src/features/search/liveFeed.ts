// Fold a snapshot of the first results into the rows a reader holds.
import type { Coverage, Job } from '../../api/types.ts';
import type { LiveSnapshot } from '../../api/liveResults.ts';
/** What a page remembers about one search during a visit, besides its rows. */
export interface LiveMemory {
  /** Every row it was ever given. */
  seen: ReadonlySet<string>;
  /** The lowest row a snapshot has reached. Everything above it was already decided. */
  reached: Pick<Job, 'id' | 'firstObserved'> | 'end' | null;
  /** The import and access of the last snapshot. */
  basis: string | null;
  access: string | null;
  /** Rows may be missing just above this held row, until a snapshot reaches it or paging begins again. */
  gap: Pick<Job, 'id' | 'firstObserved'> | null;
}
export const NO_MEMORY: LiveMemory = { seen: new Set(), reached: null, basis: null, access: null, gap: null };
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
  const reached = memory.access === event.access ? memory.reached : null, arrivals: string[] = [], joined: string[] = [];
  for (const item of items) {
    const previous = byId.get(item.id);
    const isNew = !current ? false : previous ? previous.isNew === true
      : !memory.seen.has(item.id) && reached !== null && (reached === 'end' || jobOrder(item, reached) < 0);
    if (!previous) (isNew ? arrivals : joined).push(item.id);
    byId.set(item.id, { ...item, isNew });
  }
  const lowest = items.reduce<LiveMemory['reached']>((low, item) => low === null || low !== 'end' && jobOrder(item, low) > 0 ? item : low, reached);
  const bottom = items.at(-1);
  let gap = memory.gap ?? (bottom && !overlaps ? held[0] ?? null : null);
  if (whole || gap && bottom && jobOrder(bottom, gap) >= 0) gap = null;
  const restart = continuation.state === 'open' && (gap !== null || !held.length || ended && changed && memory.basis !== null);
  const jobs = [...byId.values()].sort(jobOrder);
  return { jobs: current ? jobs : withoutNew(jobs), arrivals, joined,
    memory: { seen: new Set([...memory.seen, ...held.map(job => job.id), ...delivered]), reached: whole ? 'end' : lowest, basis: event.basis, access: event.access, gap: restart ? null : gap },
    ask: whole ? [] : event.reason !== 'changed' || changed ? outside : null,
    restart };
}
