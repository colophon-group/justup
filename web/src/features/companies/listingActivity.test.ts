import test from 'node:test';
import assert from 'node:assert/strict';
import { activityRanges, sevenDayComparison, weeklyTotals } from './listingActivity.ts';
import type { CompanyListingActivity } from '../../api/types.ts';

const through = '2026-11-01T00:00:00.000Z';
const activity = (daily: (number | null)[]): CompanyListingActivity =>
  ({ coveredFrom: new Date(Date.parse(through) - daily.length * 86_400_000).toISOString(), through, daily });

test('ranges follow the length of the history and start at four weeks', () => {
  assert.deepEqual(activityRanges(activity(Array(27).fill(1))), []);
  assert.deepEqual(activityRanges(activity(Array(28).fill(1))), ['4W']);
  assert.deepEqual(activityRanges(activity(Array(90).fill(1))), ['4W', '3M']);
  assert.deepEqual(activityRanges(activity(Array(364).fill(1))), ['4W', '3M']);
  assert.deepEqual(activityRanges(activity(Array(371).fill(1))), ['4W', '3M', '1Y']);
});

test('the 7-day comparison needs every day covered and rounds to whole percent', () => {
  assert.deepEqual(sevenDayComparison(activity([...Array(7).fill(3), ...Array(7).fill(4)])),
    { lastSevenDays: 28, previousSevenDays: 21, percentageChange: 33 });
  assert.deepEqual(sevenDayComparison(activity(Array(10).fill(1))),
    { lastSevenDays: 7, previousSevenDays: null, percentageChange: null });
  assert.deepEqual(sevenDayComparison(activity([...Array(7).fill(0), ...Array(7).fill(2)])),
    { lastSevenDays: 14, previousSevenDays: 0, percentageChange: null });
  assert.deepEqual(sevenDayComparison(activity([...Array(13).fill(2), null])),
    { lastSevenDays: null, previousSevenDays: 14, percentageChange: null });
  assert.equal(sevenDayComparison(activity([...Array(7).fill(1), 0, 0, 0, 0, 0, 0, 0])).percentageChange, -100);
});

test('weekly totals are whole weeks ending at the report day, oldest first', () => {
  const weeks = weeklyTotals(activity([9, ...Array(7).fill(1), 2, null, 2, 2, 2, 2, 2]));
  assert.deepEqual(weeks, [
    { start: '2026-10-18T00:00:00.000Z', end: '2026-10-25T00:00:00.000Z', newListings: 7 },
    { start: '2026-10-25T00:00:00.000Z', end: '2026-11-01T00:00:00.000Z', newListings: null },
  ]);
  assert.deepEqual(weeklyTotals(activity(Array(6).fill(1))), []);
});
