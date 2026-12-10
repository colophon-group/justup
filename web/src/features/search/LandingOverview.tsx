import { pageHref } from '../../app/useRoute.ts';
import { useInterfaceLocale } from "../../i18n/LocaleProvider.tsx";
const features = [
  [
    "No sponsored listings.",
    "Employers can’t pay to move a job up. Matching results are always ordered newest first.",
  ],
  [
    "Last 14 days. Always.",
    "Each job shows when we first found it. After 14 days, it leaves the site. New matches arrive as we find them.",
  ],
  [
    "See what we monitor.",
    "See which companies we check, when we last checked them and the career pages we track. Request any company we’re missing.",
  ],
  [
    "No agencies. No reposts.",
    "Jobs come from employers’ own career pages. No recruitment agency listings or reposts from job aggregators or social media.",
  ],
] as const;

export function LandingOverview() {
  const { t, locale } = useInterfaceLocale();
  return (
    <section
      className="landing-overview"
      id="landing-overview"
      aria-labelledby="landing-overview-title"
    >
      <div className="landing-overview-lead">
        <span className="eyebrow">{t("THE JUSTUP WAY")}</span>
        <h2 id="landing-overview-title">{t("Beat the")}<br />{" "}{t("endless scroll.")}</h2>
      </div>
      <div className="landing-features">
        {features.map(([title, description], index) => (
          <article className="landing-feature" key={title}>
            <span className="feature-number" aria-hidden="true">
              0{index + 1}
            </span>
            <div>
              <h3>{t(title)}</h3>
              <p>{t(description)}</p>
              {index === 2 ? (
                <a className="coverage-proof" href={pageHref("companies", locale)}>
                  <span className="coverage-label">{t("See monitored companies")}</span>
                  <span aria-hidden="true">↗</span>
                </a>
              ) : null}
            </div>
          </article>
        ))}
      </div>
    </section>
  );
}
