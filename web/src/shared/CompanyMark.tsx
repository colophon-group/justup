import { safePublicCompanyURL } from "../api/publicCompanyUrls.ts";
import type { Company } from "../api/types.ts";
/** The company's logo, or its initial in ink or light, chosen once per company so it never changes. */
export function CompanyMark({ company }: { company: Company }) {
  const source = safePublicCompanyURL(company.logoUrl);
  if (source) return <img className="mark company-logo" src={source} alt="" loading="lazy" referrerPolicy="no-referrer" />;
  // Not the host's locale: the server and the browser must render the same letter.
  const initial = Array.from(company.name.trim())[0] ?? "";
  return (
    <span className={`mark${lightMark(company.id) ? " light" : ""}`} aria-hidden="true">
      {initial.toUpperCase()}
    </span>
  );
}
function lightMark(id: string): boolean {
  let hash = 0;
  for (const character of id) hash = (hash * 31 + character.codePointAt(0)!) >>> 0;
  return hash % 3 === 0;
}
