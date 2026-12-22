// The report's figures from the current listing sample: metrics, role mix, pay per role, workplace and skills.
// Each renders only from data the report carries; an unavailable or empty sample reads "No recent data".
import { useState, type ReactNode } from 'react';
import type { CompanyReport, CompanyTooFewListings } from '../../api/types.ts';
import { useInterfaceLocale } from '../../i18n/LocaleProvider.tsx';
import type { InterfaceLocale } from '../../i18n/locales.ts';
import { translateCount } from '../../i18n/messages.ts';
import { metadataText, salaryText } from '../search/format.ts';
import { sevenDayComparison } from './listingActivity.ts';
import { occupationDomainLabel } from './occupationDomains.ts';

/** Salary rows shown per currency, most-sampled roles first. */
export const SALARY_ROWS = 7;
/** Role rows shown; the rest stay in the list for screen readers. */
export const ROLE_ROWS = 7;
/** Skills shown in "From the listings". */
const SKILL_CHIPS = 5;
const WORKPLACES = ['remote', 'hybrid', 'onsite'] as const;

type Breakdown = { state: 'unavailable' } | CompanyTooFewListings | { state: 'available'; sampleSize: number };
/** The sample when it is available and holds at least one listing. */
function available<T extends Breakdown>(value: T | undefined): Extract<T, { state: 'available' }> | null {
  return value?.state === 'available' && (value as { sampleSize: number }).sampleSize > 0 ? value as Extract<T, { state: 'available' }> : null;
}
const share = (count: number, total: number) => Math.round(count / total * 100);
/** A missing figure. Set in the text face: an Impact em dash reads as a heavy bar. */
export const NO_FIGURE = <span className="report-none">—</span>;

/** Whether the server left a breakdown out of this report. */
export const hasWithheld = (report: CompanyReport) =>
  [report.hiringRoles, report.experienceMix, report.workplaceMix, report.hiringFootprint, report.reportedSalaries].some(sample => sample?.state === 'too_few');
/** Why the server left a breakdown out, or null when it did not. `limited`: the reader is known to lack the full access that shows it. */
export function useWithheld() {
  const { t, locale } = useInterfaceLocale();
  return (sample: { state: string } | undefined, limited = false): string | null => sample?.state === 'too_few'
    ? t(limited ? 'Fewer than {minimum} recent listings. Full access shows this breakdown.' : 'Fewer than {minimum} recent listings.',
      { minimum: (sample as CompanyTooFewListings).minimum.toLocaleString(locale) }) : null;
}

/** How many listings of a sample state a workplace or an experience. Shares count only those. */
function useStatedLine() {
  const { t, locale } = useInterfaceLocale();
  return (sample: { labelledSampleSize: number; unknownSampleSize: number } | null): string | null => sample?.unknownSampleSize
    ? t('{stated} specified · {unknown} not specified', { stated: sample.labelledSampleSize.toLocaleString(locale), unknown: sample.unknownSampleSize.toLocaleString(locale) }) : null;
}

function Metric({ label, value, note }: { label: string; value: ReactNode; note: string }) {
  return <div className="report-metric"><span className="eyebrow">{label}</span><strong>{value}</strong><span>{note}</span></div>;
}

export function hasMetrics(report: CompanyReport): boolean {
  return Boolean(report.listingActivity || report.reportedSalaries || report.workplaceMix || report.hiringFootprint);
}

export function ReportMetrics({ report }: { report: CompanyReport }) {
  const { t, locale } = useInterfaceLocale();
  const number = (value: number) => value.toLocaleString(locale);
  const statedLine = useStatedLine(), withheld = useWithheld();
  const percent = (value: number) => <>{number(value)}<small>%</small></>;
  const comparison = report.listingActivity ? sevenDayComparison(report.listingActivity) : null;
  // A stale report has stopped counting, so its last 14 days are not a current figure even when covered.
  const fortnight = report.reportState !== 'stale' && comparison && comparison.lastSevenDays !== null && comparison.previousSevenDays !== null
    ? comparison.lastSevenDays + comparison.previousSevenDays : null;
  const salaries = report.reportedSalaries?.state === 'too_few' ? report.reportedSalaries : available(report.reportedSalaries), workplace = available(report.workplaceMix);
  const remote = workplace?.items.find(item => item.mode === 'remote')?.count ?? 0;
  const footprint = report.hiringFootprint?.state === 'observed' ? report.hiringFootprint : null;
  return <section className="report-metrics" aria-label={t('Listing snapshot')}>
    {report.listingActivity ? <Metric label={t('LAST 14 DAYS')} value={fortnight === null ? NO_FIGURE : number(fortnight)}
      note={fortnight === null ? t('new listings observed') : translateCount(locale, fortnight, { one: 'new listing observed', other: 'new listings observed' })} /> : null}
    <Metric label={t('SALARY DISCLOSURE')} value={salaries ? percent(share(salaries.reportedSampleSize, salaries.sampleSize)) : NO_FIGURE}
      note={salaries ? `${number(salaries.reportedSampleSize)} / ${number(salaries.sampleSize)} ${translateCount(locale, salaries.sampleSize, { one: 'listing reports pay', other: 'listings report pay' })}` : t('No recent data')} />
    <Metric label={t('REMOTE ROLES')} value={workplace?.labelledSampleSize ? percent(share(remote, workplace.labelledSampleSize)) : NO_FIGURE}
      note={withheld(report.workplaceMix) ?? statedLine(workplace) ?? t('of recent listings')} />
    <Metric label={t('HIRING IN')} value={footprint ? number(footprint.countries.length) : NO_FIGURE}
      note={footprint ? translateCount(locale, footprint.countries.length, { one: 'country in job listings', other: 'countries in job listings' }) : withheld(report.hiringFootprint) ?? t('countries in job listings')} />
  </section>;
}

function experienceLabel(min: number | null, max: number | null, locale: InterfaceLocale, t: ReturnType<typeof useInterfaceLocale>['t']): string {
  const plain = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
  const years = new Intl.NumberFormat(locale, { style: 'unit', unit: 'year', unitDisplay: 'long', maximumFractionDigits: 1 });
  if (min === null) return t('Up to {amount}', { amount: years.format(max!) });
  if (max === null) return t('From {amount}', { amount: years.format(min) });
  return min === max ? years.format(min) : `${plain.format(min)}–${years.format(max)}`;
}

/** A role family in the interface language; a family without a label keeps the server's English name. */
function roleName(role: { id: string; name: string }, t: ReturnType<typeof useInterfaceLocale>['t']): string {
  const label = occupationDomainLabel(role.id);
  return label ? t(label) : role.name;
}

export function RoleMix({ report, limited }: { report: CompanyReport; limited: boolean }) {
  const { t, locale } = useInterfaceLocale();
  const number = (value: number) => value.toLocaleString(locale);
  const roles = available(report.hiringRoles), experience = available(report.experienceMix);
  const ranked = roles ? [...roles.items].sort((a, b) => b.count - a.count) : [];
  const highest = ranked[0]?.count ?? 1;
  const experienceLine = useStatedLine()(experience), withheld = useWithheld();
  return <section className="report-roles report-section" aria-labelledby="report-roles-title">
    <div className="report-section-heading"><span className="eyebrow">{t('THE ROLE MIX')}</span><span className="report-period">{t('First seen 2–14 days ago')}</span></div>
    <h2 id="report-roles-title">{t('Where the demand is.')}</h2>
    {ranked.length ? <ol className="report-role-list">{ranked.map((role, index) => <li key={role.id} className={index < ROLE_ROWS ? 'report-role-row' : 'report-role-row sr-only'}>
      <span className="report-rank" aria-hidden="true">{String(index + 1).padStart(2, '0')}</span>
      <div><span>{roleName(role, t)}</span><i style={{ width: `${role.count / highest * 100}%` }} aria-hidden="true" /></div>
      <b>{number(role.count)}</b>
    </li>)}</ol> : <p className="report-empty">{withheld(report.hiringRoles, limited) ?? t('No recent data')}</p>}
    {roles && roles.unknownSampleSize ? <p className="report-coverage">{t('{labelled} labelled · {unknown} unlabelled', { labelled: number(roles.labelledSampleSize), unknown: number(roles.unknownSampleSize) })}</p> : null}
    {report.experienceMix ? <div className="report-levels">
      <span className="eyebrow">{t('EXPERIENCE MIX')}</span>
      <ul>{experience?.items.length ? [...experience.items].sort((a, b) => b.count - a.count).map(item => <li key={JSON.stringify([item.min, item.max])}>
        <b>{experienceLabel(item.min, item.max, locale, t)}</b> {number(share(item.count, experience.labelledSampleSize))}%
      </li>) : <li>{experience ? NO_FIGURE : withheld(report.experienceMix, limited && report.hiringRoles?.state !== 'too_few') ?? t('No recent data')}</li>}</ul>
      {experienceLine ? <p className="report-coverage">{experienceLine}</p> : null}
    </div> : null}
  </section>;
}

export function ReportSalaries({ report }: { report: CompanyReport }) {
  const { t, locale } = useInterfaceLocale();
  const [chosen, setChosen] = useState<string | null>(null);
  const pay = report.roleSalaries;
  if (!pay) return null;
  const number = (value: number) => value.toLocaleString(locale);
  // Pay per role follows the role sample: without listings in it there is no sample to report ranges from.
  const sampled = pay.state === 'available' && available(report.hiringRoles) !== null;
  const currencies = pay.state === 'available' ? [...pay.currencies].sort((a, b) => b.sampleSize - a.sampleSize) : [];
  const active = currencies.find(block => block.currency === chosen) ?? currencies[0];
  const names = new Map(report.hiringRoles?.state === 'available' ? report.hiringRoles.items.map(role => [role.id, roleName(role, t)] as const) : []);
  const rows = active ? [...active.roles].sort((a, b) => b.sampleSize - a.sampleSize).slice(0, SALARY_ROWS) : [];
  const lowest = Math.min(...rows.map(row => row.min)), span = Math.max(1, Math.max(...rows.map(row => row.max)) - lowest);
  return <section className="report-pay report-section" aria-labelledby="report-pay-title">
    <div className="report-section-heading"><span className="eyebrow">{t('REPORTED SALARIES')}</span><span className="report-period">{t('Annual pay ranges')}</span></div>
    <h2 id="report-pay-title">{t('The pay on paper.')}</h2>
    {active ? <>
      <div className="report-currencies" role="group" aria-label={t('Salary currency')}>
        {currencies.map(block => <button key={block.currency} type="button" aria-pressed={block === active} onClick={() => setChosen(block.currency)}>{block.currency}</button>)}
      </div>
      <p className="report-pay-sample"><strong>{number(active.sampleSize)}</strong> <span>{translateCount(locale, active.sampleSize, { one: 'salary disclosure', other: 'salary disclosures' })}</span></p>
      <ul className="report-pay-rows">{rows.map(row => <li key={row.id} className="report-pay-row">
        <div><span>{names.get(row.id) ?? row.id}</span><b>{salaryText({ min: row.min, max: row.max, currency: active.currency, period: 'year' }, locale, { compact: true })}</b></div>
        <div className="report-pay-track" aria-hidden="true"><i style={{ left: `${(row.min - lowest) / span * 100}%`, width: `${Math.max(2, (row.max - row.min) / span * 100)}%` }} /></div>
      </li>)}</ul>
    </> : <p className="report-empty">{t(sampled ? 'No reported salary ranges yet.' : 'No recent data')}</p>}
    <p className="report-salary-note">{t('Published ranges only. No estimates.')}</p>
  </section>;
}

export function hasListingNotes(report: CompanyReport): boolean {
  return Boolean(report.workplaceMix || report.skills);
}

export function ListingNotes({ report, limited }: { report: CompanyReport; limited: boolean }) {
  const { t, locale } = useInterfaceLocale();
  const number = (value: number) => value.toLocaleString(locale);
  const workplace = available(report.workplaceMix), skills = available(report.skills);
  const counts = new Map(workplace?.items.map(item => [item.mode, item.count] as const));
  const workplaceLine = useStatedLine()(workplace), withheld = useWithheld();
  const topSkills = skills ? [...skills.items].sort((a, b) => b.count - a.count).slice(0, SKILL_CHIPS) : [];
  return <section className="report-notebook report-section" aria-labelledby="report-notebook-title">
    <span className="eyebrow">{t('FROM THE LISTINGS')}</span>
    <h2 id="report-notebook-title">{t('Worth a closer look.')}</h2>
    {report.workplaceMix ? <div className="report-notebook-row">
      <span>{t('Workplace mix')}</span>
      {workplace?.labelledSampleSize ? <>
        <div className="report-workplace-bar" aria-hidden="true">{WORKPLACES.map(mode => <i key={mode} data-workplace={mode} style={{ flexGrow: counts.get(mode) ?? 0 }} />)}</div>
        <ul className="report-workplace-key">{WORKPLACES.map(mode => <li key={mode}><i data-workplace={mode} aria-hidden="true" />
          {metadataText(mode, locale)} <b>{number(share(counts.get(mode) ?? 0, workplace.labelledSampleSize))}%</b></li>)}</ul>
        <p className="report-coverage">{t('A listing can report more than one workplace mode.')}</p>
      </> : <p>{workplace ? NO_FIGURE : withheld(report.workplaceMix, limited) ?? t('No recent data')}</p>}
      {workplaceLine ? <p className="report-coverage">{workplaceLine}</p> : null}
    </div> : null}
    {report.skills ? <div className="report-notebook-row">
      <span>{t('Skills in demand')}</span>
      {topSkills.length ? <ul className="report-skills">{topSkills.map(skill => <li key={skill.id}>{skill.name} <b>{number(skill.count)}</b></li>)}</ul> : <p>{t('No recent data')}</p>}
    </div> : null}
    <p className="report-source-scope">{t('Based on observed job listings.')}</p>
  </section>;
}
