import { pageHref } from '../../app/useRoute.ts';
import { useInterfaceLocale } from "../../i18n/LocaleProvider.tsx";
import { formattingLocale } from "../../i18n/locales.ts";
import { useEffect, useRef } from "react";
import type { Job } from "../../api/types.ts";
import { CompanyMark } from "../../shared/CompanyMark.tsx";
import { ageText, formatRowPlaces, salaryText, metadataText, workplaceKind } from "./format.ts";
export function JobRow({
  job,
  animated,
  liveArrival = false,
  reducedMotion,
  viewed,
  onViewed,
  onCompanyPage = false,
}: {
  job: Job;
  animated: boolean;
  liveArrival?: boolean;
  reducedMotion: boolean;
  viewed: boolean;
  onViewed?: ((jobId: string) => void) | undefined;
  /** On the company's own page the row leaves out the employer, and its title sits below the section heading. */
  onCompanyPage?: boolean;
}) {
  const { t, locale } = useInterfaceLocale();
  const row = useRef<HTMLElement>(null),
    animate = useRef(animated && !reducedMotion);
  useEffect(() => {
    if (liveArrival && !reducedMotion) {
      const box = row.current?.getBoundingClientRect();
      if (!box || box.top >= innerHeight || box.bottom <= 0) return;
      const edgeMotion = row.current?.querySelector(".new-edge")?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 180 });
      const motion = row.current?.animate([{ opacity: .35, transform: 'translateY(-4px)' }, { opacity: 1, transform: 'translateY(0)' }], { duration: 220, easing: 'cubic-bezier(.2,.7,.3,1)' });
      return () => { motion?.cancel(); edgeMotion?.cancel(); };
    }
    if (!animate.current) return;
    const motion = row.current?.animate(
      [
        { opacity: 0.2, clipPath: "inset(0 0 85% 0)" },
        { opacity: 1, clipPath: "inset(0)" },
      ],
      { duration: 450, easing: "cubic-bezier(.2,.7,.25,1)" },
    );
    return () => motion?.cancel();
  }, []);
  const posting = useRef<HTMLAnchorElement>(null),
    pay = salaryText(job.salary, locale, { compact: true });
  const places = formatRowPlaces(job.locations, locale),
    workplaces = [...new Map(job.locations.flatMap((location) => location.workplace
      ? [[metadataText(location.workplace, locale), workplaceKind(location.workplace)] as const] : []))];
  const Title = onCompanyPage ? "h3" : "h2";
  return (
    <div className="job-slot">
      <article
        ref={row}
        className={`job list-row clickable-row${onCompanyPage ? " on-company-page" : ""}${viewed ? " viewed" : ""}${job.isNew && !viewed ? " is-new" : ""}`}
        data-job={job.id}
        onFocusCapture={() => { for (const animation of row.current?.getAnimations() ?? []) animation.finish(); }}
        onClick={(event) => {
          if (
            !(event.target instanceof Element) ||
            event.target.closest("a,button")
          )
            return;
          posting.current?.click();
        }}
      >
        {job.isNew && !viewed ? <span className="new-edge" aria-hidden="true" /> : null}
        <div className="job-age">
          {job.isNew && !viewed ? <span className="new-badge">{t("New")}</span> : null}
          <time
            dateTime={job.firstObserved}
            title={t("First observed {date}", { date: new Date(job.firstObserved).toLocaleDateString(formattingLocale(locale)) })}
          >
            {ageText(job.firstObserved, locale)}
          </time>
          <svg viewBox="0 0 20 14" width="14" height="12" fill="none" stroke="currentColor" strokeWidth="1.5"
            role={viewed ? "img" : undefined} aria-label={viewed ? t("Viewed") : undefined} aria-hidden={!viewed}
            style={{ marginLeft: 6, verticalAlign: "middle", visibility: viewed ? "visible" : "hidden" }}>
            <path d="M1 7c3-7 15-7 18 0-3 7-15 7-18 0Z" /><circle cx="10" cy="7" r="2.5" />
          </svg>
        </div>
        <div className="job-story">
          <Title className="job-title">
            <a
              ref={posting}
              className="posting-link row-link"
              href={job.sourceUrl}
              target="_blank"
              rel="noopener noreferrer"
              onClick={() => onViewed?.(job.id)}
              onAuxClick={event => { if (event.button === 1) onViewed?.(job.id); }}
            >
              {job.title}
            </a>
          </Title>
          <div className="job-facts">
            {places.visible ? (
              <span
                className="job-fact"
                title={places.overflow ? places.full : undefined}
                aria-label={places.overflow ? places.full : undefined}
              >
                <ListingIcon kind="location" />
                <span>{places.visible}</span>
              </span>
            ) : null}
            {workplaces.map(([label, kind]) => (
              <span className="job-fact" key={label}>
                {kind ? <ListingIcon kind={kind} /> : null}
                {label}
              </span>
            ))}
            {job.employmentTypes.length ? (
              <span>
                {job.employmentTypes
                  .map((value) => metadataText(value, locale))
                  .join(", ")}
              </span>
            ) : null}
          </div>
          {pay || job.skills.length ? (
            <div className="job-salary">
              {pay ? (
                <span className="job-pay">
                  <ListingIcon kind="salary" />
                  {pay}
                </span>
              ) : null}
              {pay && job.skills.length ? " · " : null}
              {job.skills.length ? <span className="job-skills">{job.skills.join(" · ")}</span> : null}
            </div>
          ) : null}
        </div>
        {onCompanyPage ? null : (
          <div className="job-employer">
            <a
              className="job-company"
              href={pageHref("company", locale, job.company.id)}
            >
              <CompanyMark company={job.company} />
              <span>{job.company.name}</span>
            </a>
            <p className="job-source">{t("Company career page")}</p>
          </div>
        )}
        <a
          className="open-posting row-arrow"
          href={job.sourceUrl}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={t("Open {title} at {company} in a new tab", { title: job.title, company: job.company.name })}
          onClick={() => onViewed?.(job.id)}
          onAuxClick={event => { if (event.button === 1) onViewed?.(job.id); }}
        >
          ↗
        </a>
      </article>
    </div>
  );
}
const iconPaths = {
  location: <><path d="M13.5 6.5c0 4-5.5 8-5.5 8s-5.5-4-5.5-8a5.5 5.5 0 0 1 11 0Z" /><circle cx="8" cy="6.5" r="1.7" /></>,
  remote: <><rect x="2.5" y="2.5" width="11" height="8" rx="1" /><path d="M1 13.5h14M6 10.5v3m4-3v3" /></>,
  hybrid: <path d="M1 7 5 3l4 4M2.5 6v7.5H8M5 13.5v-4m4-7H14v11h-4m1-8h1m-1 3h1m-1 3h1" />,
  onsite: <path d="M3 14V2h10v12M1 14h14M6 5h.5M9.5 5h.5M6 8h.5M9.5 8h.5M7 14v-3h2v3" />,
  salary: <><rect x="1.5" y="3.5" width="13" height="9" rx="1" /><circle cx="8" cy="8" r="2" /><path d="M4 8h.01M12 8h.01" /></>,
};
/** A decorative line icon in front of a listing fact; the fact's text stays the label. */
function ListingIcon({ kind }: { kind: keyof typeof iconPaths }) {
  return (
    <svg className="listing-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      {iconPaths[kind]}
    </svg>
  );
}
