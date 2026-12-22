// How a snapshot of the first results changes the rows a page holds; browser journeys own DOM and motion evidence.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isArrival, jobOrder, NO_MEMORY, reconcileLive } from './liveFeed.ts';
import { decodeLiveSnapshot } from '../../api/liveResults.ts';
// `row(5)` was first observed five hours before `row(0)`, so feed order is numeric.
const row = (hours: number, id = `r${String(hours).padStart(3, '0')}`) => ({ id, firstObserved: new Date(Date.UTC(2026, 10, 1) - hours * 3_600_000).toISOString(), title: id, company: { id: 'c', name: 'Company' }, sourceUrl: 'https://example.test/jobs/' + id, locations: [], employmentTypes: [], salary: null });
const rows = (from: number, to: number) => Array.from({ length: to - from }, (_, index) => row(from + index));
const event = (items: ReturnType<typeof row>[], { state = 'exhausted', basis = 'one', reason = 'changed', status = state === 'pending' ? 'matching' : 'not_required', newestVisible = items[0]?.firstObserved ?? null as string | null } = {}) => decodeLiveSnapshot({ schemaVersion: 1, scope: 'active_search', searchId: 's', revision: 1, asOf: '2026-11-02T12:00:00Z', reason, basis, newestVisible,
  searches: [{ searchId: 's', revision: 1, items, continuation: { state, cursor: null }, ai: { status } }] }, 's', 1);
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
test('paging restarts once when checking ends or pauses, if the reader is below the snapshot', () => {
  const checking = { state: 'open', status: 'matching' }, first = start(rows(0, 6), rows(0, 3), checking);
  assert.equal(first.restart, false);
  for (const status of ['complete', 'insufficient_evidence', 'budget_exhausted']) {
    const stopped = reconcileLive(first.jobs, event(rows(0, 3), { state: 'open', status }), first.memory, false);
    assert.equal(stopped.restart, true, status);
    assert.equal(reconcileLive(stopped.jobs, event(rows(0, 3), { state: 'open', status }), stopped.memory, false).restart, false);
    const again = reconcileLive(stopped.jobs, event(rows(0, 3), checking), stopped.memory, false);
    assert.deepEqual([again.restart, reconcileLive(again.jobs, event(rows(0, 3), { state: 'open', status }), again.memory, false).restart], [false, true]);
  }
  assert.equal(reconcileLive(first.jobs, event(rows(0, 3), checking), first.memory, false).restart, false, 'not after each batch');
  assert.equal(reconcileLive(rows(0, 3), event(rows(0, 3), { state: 'open', status: 'complete' }), first.memory, false).restart, false, 'the snapshot holds every row shown');
  assert.equal(reconcileLive(first.jobs, event(rows(0, 3), { state: 'open', status: 'complete', basis: 'two' }), first.memory, false).restart, false, 'another import');
});
test('only unseen rows observed after the newest one of the first snapshot are new', () => {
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
  // A row that left and came back was seen before; one listed again was observed before.
  const gone = reconcileLive(repeated.jobs, event(rows(11, 13)), repeated.memory, false);
  assert.deepEqual(reconcileLive(gone.jobs, event([row(5), ...rows(11, 13)]), gone.memory, false).arrivals, []);
  assert.deepEqual(reconcileLive(gone.jobs, event([...rows(11, 13), row(20)]), gone.memory, false).arrivals, []);
});
test('a row of a time later than the newest one is new whether a snapshot or a page brings it', () => {
  const { memory } = start([], [], { newestVisible: row(10).firstObserved });
  assert.deepEqual([row(9), row(10), row(11)].map(job => isArrival(job, memory)), [true, false, false]);
  assert.equal(isArrival(row(9), NO_MEMORY), false, 'before the first snapshot nothing is new');
  assert.equal(isArrival(row(9), start([], [], { newestVisible: null }).memory), true, 'the reader could see no posting');
  // A digit below a millisecond is not a later time: the server compares milliseconds.
  assert.equal(isArrival({ id: 'a', firstObserved: '2026-11-01T12:00:00.123456Z' }, { ...memory, newest: '2026-11-01T12:00:00.123Z' }), false);
});
test('a row the AI filter accepts later joins without the mark, and an arrival keeps it when its check comes late', () => {
  const empty = start([], [], { state: 'pending', newestVisible: row(3).firstObserved });
  const accepted = reconcileLive(empty.jobs, event([row(5), row(6)], { state: 'pending' }), empty.memory, false);
  assert.deepEqual([accepted.arrivals, accepted.joined], [[], ['r005', 'r006']]);
  const later = reconcileLive(accepted.jobs, event([row(4), row(5), row(6), row(8)], { state: 'pending' }), accepted.memory, false);
  assert.deepEqual([later.arrivals, later.joined], [[], ['r004', 'r008']]);
  // Known rows stay in the snapshot while an arrival above them is unchecked.
  const unchecked = reconcileLive(later.jobs, event([row(4), row(5), row(6), row(8)], { state: 'pending', basis: 'two' }), later.memory, false);
  assert.deepEqual([ids(unchecked.jobs), unchecked.ask], [['r004', 'r005', 'r006', 'r008'], []]);
  assert.deepEqual(reconcileLive(unchecked.jobs, event([row(1), row(4), row(5), row(6), row(8)], { basis: 'two' }), unchecked.memory, false).arrivals, ['r001']);
});
test('first-observed order retains submillisecond precision and normalizes UTC spellings', () => {
  const at = (id: string, firstObserved: string) => ({ id, firstObserved });
  const items = [at('a', '2026-11-01T12:00:00.000000001Z'), at('z', '2026-11-01T12:00:00.000000002+00:00'), at('same-b', '2026-11-01T12:00:00Z'), at('same-a', '2026-11-01T12:00:00.000Z')];
  assert.deepEqual(ids(items.sort(jobOrder)), ['z', 'a', 'same-a', 'same-b']);
});
