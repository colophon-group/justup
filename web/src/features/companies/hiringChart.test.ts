import test from 'node:test';
import assert from 'node:assert/strict';
import { chartGeometry, chartLayout, chartPoints, pointAt } from './hiringChart.ts';
import type { CompanyListingActivity } from '../../api/types.ts';

const through = '2026-11-01T00:00:00.000Z';
const activity = (daily: (number | null)[]): CompanyListingActivity =>
  ({ coveredFrom: new Date(Date.parse(through) - daily.length * 86_400_000).toISOString(), through, daily });

test('each point is a day before the report day with its count and the 7 days ending on it', () => {
  const points = chartPoints(activity([1, 2, 3, 4, 5, 6, 7, 8, null, 1]), 10);
  assert.equal(points.length, 10);
  assert.equal(points[0]!.day, '2026-10-22T00:00:00.000Z');
  assert.equal(points.at(-1)!.day, '2026-10-31T00:00:00.000Z');
  assert.deepEqual(points.map(point => point.daily), [1, 2, 3, 4, 5, 6, 7, 8, null, 1]);
  // Six days precede the first full week; a week with an uncovered day has no total.
  assert.deepEqual(points.map(point => point.weekly), [null, null, null, null, null, null, 28, 35, null, null]);
});

test('a range longer than the history starts with days before coverage', () => {
  const points = chartPoints(activity(Array(10).fill(2)), 28);
  assert.equal(points.length, 28);
  assert.ok(points.slice(0, 18).every(point => point.daily === null && point.weekly === null));
  assert.deepEqual(points.slice(-4).map(point => point.weekly), [14, 14, 14, 14]);
  const geometry = chartGeometry(points, chartLayout(false));
  // Eighteen days precede the series, so the label sits in the middle of them, not of the days before the line.
  assert.equal(geometry.gap, 9);
  assert.ok(geometry.bars.every(bar => bar.x > geometry.x(17)));
  assert.equal(geometry.latest, 27);
});

test('only days before the series starts, more than four of them, are labelled as unwatched', () => {
  const gap = (length: number, days: number) => chartGeometry(chartPoints(activity(Array(length).fill(3)), days), chartLayout(false)).gap;
  // A history that fills the range has no unwatched days, even though its line starts on day 7.
  assert.equal(gap(28, 28), null);
  assert.equal(gap(90, 90), null);
  assert.equal(gap(365, 365), null);
  // Four unwatched days are too few to label; one is never labelled.
  assert.equal(gap(24, 28), null);
  assert.equal(gap(27, 28), null);
  assert.equal(gap(23, 28), 2);
});

test('geometry scales the axis in steps of at least five and draws only covered days', () => {
  const layout = chartLayout(false);
  const geometry = chartGeometry(chartPoints(activity([...Array(20).fill(6), null, 6, 6]), 23), layout);
  // Highest 7-day total is 42: steps of 15 up to 60.
  assert.deepEqual(geometry.grid.map(rule => rule.value), [0, 15, 30, 45, 60]);
  assert.equal(geometry.grid[0]!.y, layout.bottom);
  assert.equal(geometry.grid[4]!.y, layout.top);
  assert.equal(geometry.bars.length, 22);
  assert.equal(geometry.line.match(/M/g)?.length, 1);
  assert.deepEqual(geometry.ticks, [0, 7, 15, 22]);
  assert.equal(geometry.x(0), layout.left);
  assert.equal(geometry.x(22), layout.width - layout.right);
  assert.doesNotMatch(geometry.line + geometry.area, /NaN|Infinity/);
  assert.equal(chartGeometry(chartPoints(activity(Array(14).fill(0)), 14), layout).grid.at(-1)!.value, 20);
});

test('the narrow chart is drawn 560 units wide and pointer positions map to the nearest day', () => {
  const narrow = chartLayout(true), wide = chartLayout(false);
  assert.equal(narrow.width, 560); assert.equal(wide.width, 1080);
  assert.equal(pointAt(0, 90, wide), 0);
  assert.equal(pointAt(1, 90, wide), 89);
  assert.equal(pointAt(wide.left / wide.width, 90, wide), 0);
  assert.equal(pointAt((wide.width - wide.right) / wide.width, 90, wide), 89);
  assert.equal(pointAt(-1, 90, narrow), 0);
});
