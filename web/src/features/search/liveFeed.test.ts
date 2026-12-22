// How a snapshot of the first results changes the rows a page holds; browser journeys own DOM and motion evidence.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { jobOrder, NO_MEMORY, recheckAfterMs, reconcileLive, withoutNew } from './liveFeed.ts';
import { decodeLiveSnapshot } from '../../api/liveResults.ts';
// `row(5)` was first observed five hours before `row(0)`, so feed order is numeric.
const row = (hours: number, id = `r${String(hours).padStart(3, '0')}`) => ({ id, firstObserved: new Date(Date.UTC(2026, 10, 1) - hours * 3_600_000).toISOString(), title: id, company: { id: 'c', name: 'Company' }, sourceUrl: 'https://example.test/jobs/' + id, locations: [], employmentTypes: [], salary: null });
const rows = (from: number, to: number) => Array.from({ length: to - from }, (_, index) => row(from + index));
const event = (items: ReturnType<typeof row>[], { state = 'exhausted', basis = 'one', reason = 'changed', access = 'guest' } = {}) => decodeLiveSnapshot({ schemaVersion: 1, scope: 'active_search', searchId: 's', revision: 1, asOf: '2026-11-02T12:00:00Z', reason, basis, access,
  searches: [{ searchId: 's', revision: 1, items, continuation: { state, cursor: null }, ai: { status: 'not_required' } }] }, 's', 1);
const ids = (jobs: { id: string }[]) => jobs.map(job => job.id);
const start = (held: ReturnType<typeof row>[], ...[items, options]: Parameters<typeof event>) => reconcileLive(held, event(items, { reason: 'initial', ...options }), NO_MEMORY, false);

test('a whole result removes every other row and asks nothing', () => {
  const next = start(rows(0, 5), [row(1), row(3)]);
  assert.deepEqual(ids(next.jobs), ['r001', 'r003']);
  assert.deepEqual([next.ask, next.arrivals, next.restart], [[], [], false]);
});
test('rows below a partial snapshot stay and are asked about on each connection and after a change of the basis', () => {
  const first = start(rows(0, 6), rows(0, 3), { state: 'open' });
  assert.deepEqual([ids(first.jobs), first.ask], [ids(rows(0, 6)), ['r003', 'r004', 'r005']]);
  const same = reconcileLive(first.jobs, event(rows(0, 3), { state: 'open' }), first.memory, false);
  assert.equal(same.ask, null);
  for (const options of [{ basis: 'two' }, { reason: 'resumed' }, { reason: 'recovery' }]) assert.deepEqual(reconcileLive(first.jobs, event(rows(0, 3), { state: 'open', ...options }), first.memory, false).ask, ['r003', 'r004', 'r005']);
});
test('paging restarts for a gap above the held rows, and for a page at its end when the basis changes', () => {
  const first = start(rows(10, 14), rows(10, 12), { state: 'open' });
  assert.equal(first.restart, false);
  assert.equal(reconcileLive(first.jobs, event(rows(0, 5), { state: 'open', basis: 'two' }), first.memory, false).restart, true);
  assert.equal(reconcileLive(first.jobs, event(rows(8, 11), { state: 'open', basis: 'two' }), first.memory, false).restart, false);
  assert.equal(reconcileLive(first.jobs, event(rows(10, 12), { state: 'open', basis: 'two' }), first.memory, true).restart, true);
  assert.equal(reconcileLive(first.jobs, event(rows(10, 12), { state: 'open', reason: 'resumed' }), first.memory, true).restart, false);
  assert.equal(reconcileLive(first.jobs, event([], { state: 'pending', basis: 'two' }), first.memory, false).restart, false);
});
test('a gap stays open until a snapshot reaches the rows below it or paging restarts', () => {
  const first = start(rows(200, 212), rows(200, 212), { state: 'open' });
  // 150 rows arrive in steps while the filter still checks some of them: rows 146 to 149 were in no snapshot.
  const opened = reconcileLive(first.jobs, event(rows(50, 146), { state: 'pending', basis: 'two' }), first.memory, false);
  assert.equal(opened.restart, false);
  const overlapping = reconcileLive(opened.jobs, event(rows(0, 96), { state: 'open', basis: 'three' }), opened.memory, false);
  assert.equal(overlapping.restart, true);
  assert.equal(reconcileLive(overlapping.jobs, event(rows(0, 96), { state: 'open', basis: 'three' }), overlapping.memory, false).restart, false);
  // A few arrivals above an unchecked one are no gap once the snapshot reaches the held rows again.
  const partial = reconcileLive(first.jobs, event(rows(0, 2), { state: 'pending', basis: 'two' }), first.memory, false);
  const closed = reconcileLive(partial.jobs, event([...rows(0, 3), ...rows(200, 205)], { state: 'open', basis: 'two' }), partial.memory, false);
  assert.deepEqual([closed.restart, closed.memory.gap], [false, null]);
});
test('a list that ended without a row restarts when more matches arrive than one snapshot holds', () => {
  assert.equal(reconcileLive([], event(rows(0, 96), { state: 'open' }), NO_MEMORY, true).restart, true);
  const empty = start([], []);
  assert.equal(reconcileLive([], event(rows(0, 96), { state: 'open', basis: 'two' }), empty.memory, true).restart, true);
});
test('older rows that full access opens are not new, and later arrivals are', () => {
  const guest = start([], rows(48, 60));
  const opened = reconcileLive(guest.jobs, event([...rows(0, 48), ...rows(48, 60)], { basis: 'two', access: 'full' }), guest.memory, true);
  assert.deepEqual([opened.arrivals, opened.jobs.length], [[], 60]);
  assert.deepEqual(reconcileLive(opened.jobs, event([row(-1), ...rows(0, 60)], { basis: 'three', access: 'full' }), opened.memory, true).arrivals, [row(-1).id]);
  // More rows than one snapshot holds: row 97 moving up is not new either.
  const capped = reconcileLive(guest.jobs, event(rows(0, 40), { state: 'open', basis: 'two', access: 'full' }), guest.memory, true);
  assert.deepEqual(reconcileLive(capped.jobs, event(rows(1, 41), { state: 'open', basis: 'three', access: 'full' }), capped.memory, false).arrivals, []);
});
test('only unseen rows above the point already reached are new', () => {
  const first = start([], rows(10, 13), { state: 'open' });
  assert.deepEqual(first.arrivals, []);
  // r010 was withdrawn, so r013 moves up. It was there before.
  const moved = reconcileLive(first.jobs, event(rows(11, 14), { state: 'open', basis: 'two' }), first.memory, false);
  assert.deepEqual([moved.arrivals, moved.joined], [[], ['r013']]);
  const arrived = reconcileLive(moved.jobs, event([row(5), ...rows(11, 13)], { state: 'open', basis: 'three' }), moved.memory, false);
  assert.deepEqual(arrived.arrivals, ['r005']);
  assert.deepEqual(ids(arrived.jobs.filter(job => job.isNew)), ['r005']);
  const repeated = reconcileLive(arrived.jobs, event([row(5), ...rows(11, 13)], { state: 'open', reason: 'recovery' }), arrived.memory, false);
  assert.deepEqual([repeated.arrivals, ids(repeated.jobs.filter(job => job.isNew))], [[], ['r005']]);
  // A row that left and came back was seen before.
  const gone = reconcileLive(repeated.jobs, event(rows(11, 13)), repeated.memory, false);
  assert.deepEqual(reconcileLive(gone.jobs, event([row(5), ...rows(11, 13)]), gone.memory, false).arrivals, []);
});
test('after the whole result every unseen row is new, and a row paged to is not', () => {
  const first = start([row(20)], rows(0, 3));
  assert.deepEqual(reconcileLive(first.jobs, event([...rows(0, 3), row(9)]), first.memory, true).arrivals, ['r009']);
  assert.deepEqual(reconcileLive(first.jobs, event([...rows(0, 3), row(20)]), first.memory, true).arrivals, []);
});
test('a row the AI filter accepts later joins without the mark, and an arrival keeps it when its check comes late', () => {
  const empty = start([], [], { state: 'pending' });
  const accepted = reconcileLive(empty.jobs, event([row(5), row(6)], { state: 'pending' }), empty.memory, false);
  assert.deepEqual([accepted.arrivals, accepted.joined], [[], ['r005', 'r006']]);
  const later = reconcileLive(accepted.jobs, event([row(5), row(6), row(8)], { state: 'pending' }), accepted.memory, false);
  assert.deepEqual([later.arrivals, later.joined], [[], ['r008']]);
  // An unchecked arrival at the top hides everything below it and moves nothing.
  const unchecked = reconcileLive(later.jobs, event([], { state: 'pending', basis: 'two' }), later.memory, false);
  assert.deepEqual([ids(unchecked.jobs), unchecked.ask], [['r005', 'r006', 'r008'], ['r005', 'r006', 'r008']]);
  assert.deepEqual(reconcileLive(unchecked.jobs, event([row(1), row(5), row(6), row(8)], { state: 'open', basis: 'two' }), unchecked.memory, false).arrivals, ['r001']);
});
test('first-observed order retains submillisecond precision and normalizes UTC spellings', () => {
  const at = (id: string, firstObserved: string) => ({ id, firstObserved });
  const items = [at('a', '2026-11-01T12:00:00.000000001Z'), at('z', '2026-11-01T12:00:00.000000002+00:00'), at('same-b', '2026-11-01T12:00:00Z'), at('same-a', '2026-11-01T12:00:00.000Z')];
  assert.deepEqual(ids(items.sort(jobOrder)), ['z', 'a', 'same-a', 'same-b']);
});
test('nothing is new while the listings are not current, and rows seen meanwhile stay unmarked afterwards', () => {
  const aged = (snapshot: ReturnType<typeof event>) => ({ ...snapshot, page: { ...snapshot.page, coverage: { current: false } } });
  const marks = (jobs: { id: string; isNew?: boolean }[]) => ids(jobs.filter(job => job.isNew));
  const first = start([], [row(5)]);
  const marked = reconcileLive(first.jobs, event(rows(4, 6), { basis: 'two' }), first.memory, true);
  assert.deepEqual(marks(marked.jobs), ['r004']);
  const later = reconcileLive(marked.jobs, aged(event(rows(3, 6), { basis: 'three' })), marked.memory, true);
  assert.deepEqual([later.arrivals, later.joined, marks(later.jobs)], [[], ['r003'], []]);
  // A partial snapshot also takes the mark from the held rows outside it.
  const partial = reconcileLive(marked.jobs, aged(event([row(3)], { state: 'pending', basis: 'three' })), marked.memory, true);
  assert.deepEqual([ids(partial.jobs), marks(partial.jobs)], [['r003', 'r004', 'r005'], []]);
  const updated = reconcileLive(later.jobs, event(rows(2, 6), { basis: 'four' }), later.memory, true);
  assert.deepEqual([updated.arrivals, marks(updated.jobs)], [['r002'], ['r002']]);
  assert.deepEqual(marks(withoutNew(marked.jobs)), []); assert.equal(withoutNew(first.jobs), first.jobs);
});
test('a page asks again when the server says the listings change, and each minute while they are not current', () => {
  const asOf = '2026-11-02T12:00:00Z', at = (changesAt: string | null, current: boolean) => recheckAfterMs(asOf, { current, ...(changesAt ? { changesAt } : {}) });
  assert.equal(at('2026-11-02T14:30:00Z', true), 9_000_000);
  assert.equal(at('2026-11-02T11:59:00Z', true), 0);
  assert.equal(at('2026-11-02T20:00:00Z', false), 60_000);
  assert.equal(at('2026-11-02T12:00:10Z', false), 10_000);
  assert.equal(at(null, false), 60_000);
  assert.equal(at(null, true), null); assert.equal(recheckAfterMs(asOf, undefined), null);
});
