// Fold a snapshot of the first results into the rows a reader holds.
import type { Job } from '../../api/types.ts';
import type { LiveSnapshot } from '../../api/liveResults.ts';
/** What a page remembers about one search during a visit, besides its rows. */
export interface LiveMemory {
  /** Every row it was ever given. */
  seen: ReadonlySet<string>;
  /** When the newest posting the reader could see was first observed, at the first snapshot; null if there was none. */
  newest: string | null | undefined;
  /** The AI filter was still checking at some snapshot of this basis. */
  checking: boolean;
  /** The import and access of the last snapshot. */
  basis: string | null;
}
export const NO_MEMORY: LiveMemory = { seen: new Set(), newest: undefined, checking: false, basis: null };
// Decoded timestamps are UTC; preserve fractional precision beyond Date's milliseconds.
const timestampOrder = (value: string) => value.slice(0, 19) + (value.match(/\.(\d+)(?:Z|\+00:00)$/)?.[1] ?? '').padEnd(9, '0');
export const jobOrder = (a: Pick<Job, 'id' | 'firstObserved'>, b: Pick<Job, 'id' | 'firstObserved'>): number => {
  const first = timestampOrder(a.firstObserved), second = timestampOrder(b.firstObserved);
  return first > second ? -1 : first < second ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
};
/** Whether a row came in while the reader was here: not one that was only checked, listed again or moved up. */
export const isArrival = (job: Pick<Job, 'id' | 'firstObserved'>, { seen, newest }: LiveMemory): boolean =>
  !seen.has(job.id) && newest !== undefined && (newest === null || Date.parse(job.firstObserved) > Date.parse(newest));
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
  const { items, continuation } = event.page, whole = continuation.state === 'exhausted';
  const delivered = new Set(items.map(item => item.id)), byId = new Map(held.map(job => [job.id, job]));
  const changed = memory.basis !== event.basis, overlaps = items.some(item => byId.has(item.id));
  const outside = held.filter(job => !delivered.has(job.id)).map(job => job.id);
  if (whole) for (const id of outside) byId.delete(id);
  const newest = memory.newest === undefined ? event.newestVisible : memory.newest, arrivals: string[] = [], joined: string[] = [];
  // The snapshot shows rows accepted late only among the first ones. Deeper ones come by paging again once checking stops.
  const matching = event.page.ai.status === 'matching', checking = memory.checking && !changed;
  for (const item of items) {
    const previous = byId.get(item.id);
    const isNew = previous ? previous.isNew === true : isArrival(item, { ...memory, newest });
    if (!previous) (isNew ? arrivals : joined).push(item.id);
    byId.set(item.id, { ...item, isNew });
  }
  return { jobs: [...byId.values()].sort(jobOrder), arrivals, joined,
    memory: { seen: new Set([...memory.seen, ...held.map(job => job.id), ...delivered]), newest, checking: matching, basis: event.basis },
    ask: whole ? [] : event.reason !== 'changed' || changed ? outside : null,
    restart: continuation.state === 'open' && (held.length > 0 && items.length > 0 && !overlaps || ended && changed && memory.basis !== null
      || checking && !matching && outside.length > 0) };
}
