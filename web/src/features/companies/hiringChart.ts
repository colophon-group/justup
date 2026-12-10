// Geometry of the "Hiring over time." chart: a 7-day line over daily bars, worked out from the daily series.
import type { CompanyListingActivity } from '../../api/types.ts';

const DAY = 86_400_000;

export interface ChartPoint {
  /** UTC midnight that starts the day. */
  day: string;
  /** New listings that day; null before coverage starts or on an uncovered day. */
  daily: number | null;
  /** New listings in the 7 days ending that day; null unless all 7 are covered. */
  weekly: number | null;
  /** False for the days before the series starts, when nobody was watching yet. */
  watched: boolean;
}

/** One point per day for the last `days` days before `through`, oldest first. */
export function chartPoints(activity: CompanyListingActivity, days: number): ChartPoint[] {
  const end = Date.parse(activity.through), length = activity.daily.length;
  return Array.from({ length: days }, (_, offset) => {
    const index = length - days + offset;
    const window = index >= 6 ? activity.daily.slice(index - 6, index + 1) : [];
    const weekly = window.length === 7 && window.every(value => value !== null)
      ? window.reduce<number>((sum, value) => sum + value!, 0) : null;
    return { day: new Date(end - (days - offset) * DAY).toISOString(), daily: index >= 0 ? activity.daily[index] ?? null : null, weekly, watched: index >= 0 };
  });
}

export interface ChartLayout { width: number; height: number; left: number; right: number; top: number; bottom: number; barTop: number; barBottom: number }
/** The desktop chart is 1080 units wide; below 720px it is drawn 560 wide so its type stays legible. */
export function chartLayout(narrow: boolean): ChartLayout {
  return { width: narrow ? 560 : 1080, height: 302, left: 10, right: narrow ? 42 : 57, top: 17, bottom: 222, barTop: 249, barBottom: 276 };
}

export interface ChartGeometry {
  x: (index: number) => number;
  y: (value: number) => number;
  line: string;
  area: string;
  bars: { x: number; y: number; width: number; height: number }[];
  /** Horizontal rules and their values, from zero up. */
  grid: { y: number; value: number }[];
  /** Indexes of the four dated ticks: first, a third, two thirds and last. */
  ticks: number[];
  /** The last point on the line, circled. */
  latest: number | null;
  /** Where "Before we started watching" sits: the middle of the days before the series starts, when there are more than four. */
  gap: number | null;
}

const fixed = (value: number) => Number(value.toFixed(2));

export function chartGeometry(points: readonly ChartPoint[], layout: ChartLayout): ChartGeometry {
  const { width, left, right, top, bottom, barTop, barBottom } = layout;
  const span = Math.max(1, points.length - 1);
  const values = points.flatMap(point => point.weekly === null ? [] : [point.weekly]);
  const tick = Math.max(5, Math.ceil(Math.max(10, ...values) / 4 / 5) * 5), ceiling = tick * 4;
  const x = (index: number) => fixed(left + index / span * (width - left - right));
  const y = (value: number) => fixed(bottom - value / ceiling * (bottom - top));
  const segments: [number, number][][] = [];
  let segment: [number, number][] = [];
  points.forEach((point, index) => {
    if (point.weekly === null) { if (segment.length) segments.push(segment); segment = []; return; }
    segment.push([x(index), y(point.weekly)]);
  });
  if (segment.length) segments.push(segment);
  const line = segments.map(part => part.map(([px, py], index) => `${index ? 'L' : 'M'}${px},${py}`).join(' ')).join(' ');
  const area = segments.map(part => `M${part[0]![0]},${bottom} ${part.map(([px, py]) => `L${px},${py}`).join(' ')} L${part.at(-1)![0]},${bottom} Z`).join(' ');
  const highest = Math.max(1, ...points.map(point => point.daily ?? 0));
  const barWidth = fixed(Math.max(1, (width - left - right) / points.length * .6));
  const bars = points.flatMap((point, index) => {
    if (point.daily === null) return [];
    const height = fixed(Math.max(1, point.daily / highest * (barBottom - barTop)));
    return [{ x: fixed(x(index) - barWidth / 2), y: fixed(barBottom - height), width: barWidth, height }];
  });
  const unwatched = points.filter(point => !point.watched).length;
  const last = points.reduce((found, point, index) => point.weekly === null ? found : index, -1);
  return {
    x, y, line, area, bars,
    grid: Array.from({ length: 5 }, (_, step) => ({ y: y(tick * step), value: tick * step })),
    ticks: [0, Math.round(span / 3), Math.round(span * 2 / 3), span],
    latest: last >= 0 ? last : null,
    gap: unwatched > 4 ? Math.floor(unwatched / 2) : null,
  };
}

/** The point under a horizontal position given as a share of the chart's rendered width. */
export function pointAt(share: number, count: number, layout: ChartLayout): number {
  const units = share * layout.width - layout.left;
  return Math.max(0, Math.min(count - 1, Math.round(units / (layout.width - layout.left - layout.right) * (count - 1))));
}
