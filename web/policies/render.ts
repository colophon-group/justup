// One static document layout for all aligned notice translations, with Plus or without it.
import { CONTACT, en, enWithoutPlus, FACTS, LOCALE_NAMES, mailboxProvider, PLUS, POLICY_DATE, POLICY_LOCALES, policySections, policyVersion, postalAddress } from "./content.ts";
import type { PolicyCopy, PolicyKind, PolicyLocale, WithoutPlusCopy } from "./content.ts";
import { de, deWithoutPlus } from "./de.ts";
import { fr, frWithoutPlus } from "./fr.ts";
import { it, itWithoutPlus } from "./it.ts";
import { es, esWithoutPlus } from "./es.ts";

const COPY: Record<PolicyLocale, PolicyCopy> = { en, de, fr, it, es };
const WITHOUT_PLUS: Record<PolicyLocale, WithoutPlusCopy> = { en: enWithoutPlus, de: deWithoutPlus, fr: frWithoutPlus, it: itWithoutPlus, es: esWithoutPlus };
export function policyCopy(locale: PolicyLocale, plus: boolean): PolicyCopy {
  return plus ? COPY[locale] : { ...COPY[locale], ...WITHOUT_PLUS[locale] };
}
const contentsLabel: Record<PolicyLocale, string> = {
  en: "On this page", de: "Auf dieser Seite", fr: "Sur cette page", it: "In questa pagina", es: "En esta página",
};
export function policyPath(kind: PolicyKind, locale: PolicyLocale): string {
  return `/${kind}${locale === "en" ? "" : `.${locale}`}.html`;
}
// Public page owner’s route contract: English root; explicit prefixes preserve other locales.
export function policySearchPath(locale: PolicyLocale): string {
  return `${locale === "en" ? "/" : `/${locale}/`}#jobs`;
}
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!);
}
const dateLocale: Record<PolicyLocale, string> = { en: "en-GB", de: "de", fr: "fr", it: "it", es: "es" };
export function effectiveDate(locale: PolicyLocale, date: string | null): string {
  if (!date) return "—";
  const written = new Date(`${date}T00:00:00Z`).toLocaleDateString(dateLocale[locale], { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  return locale === "fr" ? written.replace(/^1 /, "1er ") : written;
}
function paragraph(value: string, locale: PolicyLocale, date: string | null): string {
  // Copy is plain text. Only known shared facts may be interpolated; only the common email and the one web address are linked.
  return value.split(/(\{\{[^}]+\}\})/).map(part => {
    if (!part.startsWith("{{")) return escapeHtml(part);
    const key = part.slice(2, -2);
    const facts: Record<string, string | number> = { ...FACTS, address: postalAddress(locale), mailboxProvider: mailboxProvider(locale), effectiveDate: effectiveDate(locale, date) };
    if (!Object.hasOwn(facts, key)) throw new Error(`Unknown policy fact: ${key}`);
    const fact = String(facts[key]);
    const target = key === "email" ? `mailto:${CONTACT}` : key === "turnstileNotice" ? fact : null;
    return target === null ? escapeHtml(fact) : `<a href="${escapeHtml(target)}">${escapeHtml(fact)}</a>`;
  }).join("");
}
export function renderPolicy(kind: PolicyKind, locale: PolicyLocale, plus: boolean = PLUS, date: string | null = POLICY_DATE): string {
  const copy = policyCopy(locale, plus), parts = policySections(kind, plus), version = policyVersion(plus, date), approved = date !== null;
  const text = (key: keyof PolicyCopy) => escapeHtml(copy[key]);
  const other = kind === "privacy" ? "usage" : "privacy";
  const sections = parts.map(([id, heading, paragraphs], index) => `      <section class="policy-section" aria-labelledby="${id}">
        <h2 id="${id}"><span class="section-number" aria-hidden="true">${String(index + 1).padStart(2, "0")}</span>${text(heading)}</h2>
${paragraphs.map(key => `        <p data-copy="${key}">${paragraph(copy[key], locale, date)}</p>`).join("\n")}
      </section>`).join("\n");
  const languages = POLICY_LOCALES.map(language => `<a href="${policyPath(kind, language)}" lang="${language}" hreflang="${language}"${language === locale ? ' aria-current="page"' : ""}>${LOCALE_NAMES[language]}</a>`).join("");
  const contents = parts.map(([id, heading], index) => `<li><a href="#${id}"><span class="section-number" aria-hidden="true">${String(index + 1).padStart(2, "0")}</span><span>${text(heading)}</span></a></li>`).join("\n");
  return `<!doctype html>
<html lang="${locale}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="justup-policy-status" content="${approved ? "approved" : "draft"}">
  <meta name="justup-policy-version" content="${version}">
  <meta name="justup-policy-plus" content="${plus}">
  <meta name="justup-policy-reviewed" content="${approved}">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self'; style-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'">
  <title>${text(`${kind}.title`)} — Justup</title>
  <meta name="description" content="${text(`${kind}.description`)}">
  <link rel="icon" type="image/svg+xml" href="/justup-icon.svg">
  <link rel="preload" href="/fonts/anton-latin.woff2" as="font" type="font/woff2" crossorigin>
  <link rel="stylesheet" href="/policies.css">
</head>
<body data-policy="${kind}" data-policy-status="${approved ? "approved" : "draft"}" data-policy-version="${version}" data-policy-reviewed="${approved}">
  <a class="skip-link" href="#main">${text(`${kind}.skip`)}</a>
  <div class="policy-paper">
    <header class="policy-header">
      <a class="policy-brand" href="${policySearchPath(locale)}" aria-label="${text("brand.label")}"><img src="/justup-wordmark.svg" alt="" width="606" height="198"></a>
      <nav aria-label="${text("nav.label")}"><a href="${policyPath("privacy", locale)}"${kind === "privacy" ? ' aria-current="page"' : ""}>${text("nav.privacy")}</a><a href="${policyPath("usage", locale)}"${kind === "usage" ? ' aria-current="page"' : ""}>${text("nav.usage")}</a><a href="${policySearchPath(locale)}">${text("nav.back")} ↗</a></nav>
    </header>
    <nav class="policy-languages" aria-label="${text("nav.languages")}">${languages}</nav>
    <main id="main" tabindex="-1">
      <p class="eyebrow">${text("eyebrow")}</p>
      <h1>${text(`${kind}.title`)}.</h1>
      <div class="policy-reading-layout">
        <aside class="policy-contents" aria-labelledby="contents-title">
          <h2 id="contents-title">${escapeHtml(contentsLabel[locale])}</h2>
          <nav aria-labelledby="contents-title"><ol>${contents}</ol></nav>
        </aside>
        <article class="policy-document" aria-label="${text(`${kind}.title`)}">
      <aside class="policy-status" aria-labelledby="review-status">
        <h2 id="review-status">${text("status.title")}</h2>
        <p>${text("status.body")}</p>
        <p>${text("status.version")}: <strong>${version}</strong>. ${paragraph(copy["status.date"], locale, date)}</p>
      </aside>
${sections}
        </article>
      </div>
    </main>
    <footer><a href="${policyPath(other, locale)}">${text(`footer.${other}`)} ↗</a><a href="${policySearchPath(locale)}">${text("nav.back")} ↗</a></footer>
  </div>
</body>
</html>
`;
}
/** Every notice by path: the set and date of this build, unless a caller names others. */
export function policyDocuments({ plus = PLUS, date = POLICY_DATE }: { plus?: boolean; date?: string | null } = {}): ReadonlyMap<string, string> {
  return new Map(POLICY_LOCALES.flatMap(locale => (["privacy", "usage"] as const).map(kind => [policyPath(kind, locale), renderPolicy(kind, locale, plus, date)])));
}
