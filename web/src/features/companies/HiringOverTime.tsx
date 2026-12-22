// The report's market block: new listings in the last 7 days beside the "Hiring over time." chart.
import { useEffect, useId, useMemo, useState } from 'react';
import type { KeyboardEvent, PointerEvent } from 'react';
import type { CompanyListingActivity } from '../../api/types.ts';
import { useInterfaceLocale } from '../../i18n/LocaleProvider.tsx';
import { formattingLocale } from '../../i18n/locales.ts';
import { translateCount } from '../../i18n/messages.ts';
import { activityRangeDays, activityRanges, sevenDayComparison, weeklyTotals, type ActivityRange } from './listingActivity.ts';
import { chartGeometry, chartLayout, chartPoints, pointAt } from './hiringChart.ts';
import { NO_FIGURE } from './ReportFigures.tsx';

/** Without a range the history is under four weeks; the chart then spans four weeks and marks where coverage starts. */
const SHORT_HISTORY_DAYS = 28;

function useNarrow(): boolean {
  // Public HTML and the first client render use the desktop chart; the narrow chart follows after hydration.
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const query = matchMedia('(max-width: 720px)');
    const change = () => setNarrow(query.matches);
    change(); query.addEventListener('change', change);
    return () => query.removeEventListener('change', change);
  }, []);
  return narrow;
}

function Change({ paused, last, change }: { paused: boolean; last: number | null; change: number | null }) {
  const { t, locale } = useInterfaceLocale();
  if (paused || last === null) return <span className="report-change">{t('Comparison paused')}</span>;
  if (change === null) return <span className="report-change">{t('No previous-week baseline')}</span>;
  // The same form as the report's other shares in every language: a locale number and a closed-up "%".
  const percent = `${Math.abs(change).toLocaleString(locale)}%`;
  return <>
    <span className={`report-change${change < 0 ? ' is-down' : ''}`}><span aria-hidden="true">{change > 0 ? '↗' : change < 0 ? '↘' : '→'}</span> {change > 0 ? '+' : change < 0 ? '−' : ''}{percent}</span>
    <span className="report-comparison">{t('vs previous 7 days')}</span>
  </>;
}

export function HiringOverTime({ activity, paused }: { activity: CompanyListingActivity; paused: boolean }) {
  const { t, locale } = useInterfaceLocale();
  const id = useId();
  const ranges = activityRanges(activity);
  const [chosen, setChosen] = useState<ActivityRange | null>(null);
  const range = chosen && ranges.includes(chosen) ? chosen : ranges.includes('3M') ? '3M' : ranges.at(-1) ?? null;
  const days = range ? activityRangeDays(range) : SHORT_HISTORY_DAYS;
  const narrow = useNarrow();
  const layout = useMemo(() => chartLayout(narrow), [narrow]);
  const points = useMemo(() => chartPoints(activity, days), [activity, days]);
  const geometry = useMemo(() => chartGeometry(points, layout), [points, layout]);
  const [selected, setSelected] = useState<number | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const { lastSevenDays, percentageChange } = sevenDayComparison(activity);
  const number = (value: number) => value.toLocaleString(locale);
  const dayFormat = new Intl.DateTimeFormat(formattingLocale(locale), { day: 'numeric', month: 'short', timeZone: 'UTC' });
  const fullDate = new Intl.DateTimeFormat(formattingLocale(locale), { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  const shown = selected ?? points.length - 1;
  const point = points[shown]!;
  const weeks = weeklyTotals(activity).slice(-Math.ceil(days / 7));

  function show(index: number, spoken: boolean) {
    const next = Math.max(0, Math.min(points.length - 1, index));
    setSelected(next);
    if (spoken) {
      const target = points[next]!;
      setAnnouncement(`${fullDate.format(new Date(target.day))}: ${target.weekly === null ? t('No coverage') : `${number(target.weekly)} ${translateCount(locale, target.weekly, 'new / 7 days')}`}`);
    }
  }
  function key(event: KeyboardEvent<SVGSVGElement>) {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const target = { ArrowLeft: shown - 1, ArrowRight: shown + 1, Home: 0, End: points.length - 1 }[event.key];
    if (target === undefined) return;
    event.preventDefault(); show(target, true);
  }
  function move(event: PointerEvent<SVGSVGElement>) {
    const bounds = event.currentTarget.getBoundingClientRect();
    if (bounds.width) show(pointAt((event.clientX - bounds.left) / bounds.width, points.length, layout), false);
  }
  const figure = paused && selected === null ? null : point.weekly;
  const crosshair = selected !== null && point.weekly !== null;

  return <section className="report-market" aria-labelledby={`${id}-title`}>
    <div className="report-quote">
      <div className="report-quote-main">
        <span className="eyebrow">{t('NEW LISTINGS / LAST 7 DAYS')}</span>
        <div className="report-quote-line">
          <strong>{paused || lastSevenDays === null ? NO_FIGURE : number(lastSevenDays)}</strong>
          <div className="report-delta"><Change paused={paused} last={lastSevenDays} change={percentageChange} /></div>
        </div>
        <p>{t(paused ? 'Updates delayed' : 'New at the source.')}</p>
      </div>
      {ranges.length ? <div className="report-ranges" role="group" aria-label={t('History range')}>
        {ranges.map(name => <button key={name} type="button" aria-pressed={name === range} onClick={() => { setChosen(name); setSelected(null); }}>{name}</button>)}
      </div> : null}
    </div>
    <div className="report-chart-paper">
      <div className="report-chart-heading">
        <h2 id={`${id}-title`}>{t('Hiring over time.')}</h2>
        <div className="report-chart-readout">
          <span>{dayFormat.format(new Date(point.day))}</span>
          <strong>{figure === null ? '—' : number(figure)}</strong>
          <span>{figure === null ? t('new / 7 days') : translateCount(locale, figure, 'new / 7 days')}</span>
        </div>
      </div>
      <div className="report-chart">
        <svg viewBox={`0 0 ${layout.width} ${layout.height}`} tabIndex={0} role="group" aria-label={t('New listing history. Use arrow keys to inspect dates.')}
          aria-keyshortcuts="ArrowLeft ArrowRight Home End" data-range={range ?? 'short'}
          onKeyDown={key} onPointerMove={move} onPointerLeave={() => setSelected(null)} onBlur={() => setSelected(null)}>
          <defs><linearGradient id={`${id}-fill`} x1="0" x2="0" y1="0" y2="1">
            <stop offset="0" className="report-fill-top" /><stop offset="1" className="report-fill-bottom" />
          </linearGradient></defs>
          {geometry.grid.map(({ y, value }) => <g key={value}>
            <line x1={layout.left} x2={layout.width - layout.right} y1={y} y2={y} className="report-chart-grid" />
            <text x={layout.width - layout.right + 13} y={y + 4} className="report-axis">{number(value)}</text>
          </g>)}
          {geometry.gap !== null ? <text x={geometry.x(geometry.gap)} y="130" textAnchor="middle" className="report-gap-label">{t('Before we started watching')}</text> : null}
          <path d={geometry.area} fill={`url(#${id}-fill)`} />
          <path d={geometry.line} className="report-line" />
          {geometry.latest !== null ? <circle cx={geometry.x(geometry.latest)} cy={geometry.y(points[geometry.latest]!.weekly!)} r="4" className="report-latest" /> : null}
          {geometry.bars.map(bar => <rect key={bar.x} {...bar} className="report-volume-bar" />)}
          {geometry.ticks.map((index, order) => <text key={order} x={geometry.x(index)} y={layout.height - 5} className="report-axis"
            textAnchor={order === 0 ? 'start' : order === 3 ? 'end' : 'middle'}>{dayFormat.format(new Date(points[index]!.day))}</text>)}
          {crosshair ? <g className="report-crosshair">
            <line x1={geometry.x(shown)} x2={geometry.x(shown)} y1={layout.top} y2={layout.barBottom} />
            <circle cx={geometry.x(shown)} cy={geometry.y(point.weekly!)} r="4" />
          </g> : null}
        </svg>
      </div>
      <div className="report-chart-caption"><span>{t('Line: 7-day listing volume')}</span><span>{t('Bars: new listings per day')}</span></div>
      {/* A table cannot shrink to the visually hidden box itself, so a wrapper hides it. */}
      <div className="sr-only"><table>
        <caption>{t('New listings per week')}</caption>
        <thead><tr><th scope="col">{t('Week')}</th><th scope="col">{t('New listings')}</th></tr></thead>
        <tbody>{weeks.map(week => <tr key={week.start}>
          <th scope="row">{fullDate.format(new Date(week.start))} – {fullDate.format(new Date(Date.parse(week.end) - 86_400_000))}</th>
          <td>{week.newListings === null ? t('Incomplete coverage') : number(week.newListings)}</td>
        </tr>)}</tbody>
      </table></div>
      <p className="sr-only" aria-live="polite">{announcement}</p>
    </div>
  </section>;
}
