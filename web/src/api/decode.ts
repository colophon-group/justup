import { safePublicCompanyURL, safePublicCompanyDomain } from './publicCompanyUrls.ts';
import { parseInterfaceLocale } from "../i18n/locales.ts";
import { isKnownCountryCode } from '../../../shared/geonames-country-codes.mjs';
import { isWireHeadlines } from '../../../shared/hiring-wire-phrase.mjs';
// Validate public response shapes at the network boundary; ignore unrequested private fields.
import type {
  AddressChange,
  AddressChangeResult,
  AddressUndoResult,
  ApiErrorDetails,
  BillingOperation,
  AccountCatalogueView,
  AccountCompanyPage,
  DeleteAccountResult,
  DeletionCodeResponse,
  FollowSnapshot,
  Company,
  CompanyCataloguePage,
  CompanyExperienceMix,
  CompanyHiringFootprint,
  CompanyListingActivity,
  CompanyReport,
  CompanyRoleSalaries,
  CompanyRoleSample,
  CompanySalarySample,
  CompanySkills,
  CompanyTooFewListings,
  CompanyRequest,
  CompanyRequestReason,
  CompanyPositionsPage,
  CompanySetup,
  CompanyRequestPrefill,
  CompanyWorkplaceMix,
  Coverage,
  HiringWire,
  HiringWireItem,
  Job,
  JobLocation,
  LocalizedPlaceNames,
  Place,
  RequestSubmission,
  Requirement,
  ResultPage,
  Salary,
  Search,
  SearchProposal,
  SearchOptions,
  SearchOptionsCatalogue,
  SearchSubmission,
  Session,
  SessionPolicies,
  Task,
  TaskResult,
  Warning,
  WorkspaceSnapshot,
} from "./types.ts";
export class ContractError extends Error {
  constructor(detail: string) {
    super(
      `The service returned an invalid ${detail}. Please retry or reconnect.`,
    );
    this.name = "ContractError";
  }
}
const fail = (label: string): never => {
  throw new ContractError(label);
};
export function record(
  value: unknown,
  label = "response",
): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : fail(label);
}
const text = (value: unknown, label: string): string =>
  typeof value === "string" ? value : fail(label);
const flag = (value: unknown, label: string): boolean =>
  typeof value === "boolean" ? value : fail(label);
const count = (value: unknown, label: string): number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : fail(label);
const amount = (value: unknown): number | null =>
  value === null || value === undefined
    ? null
    : typeof value === "number" && Number.isFinite(value) && value >= 0
      ? value
      : fail("salary");
const nullableText = (value: unknown, label: string): string | null =>
  value == null ? null : text(value, label);
function list<T>(
  value: unknown,
  decode: (entry: unknown) => T,
  label: string,
): T[] {
  return Array.isArray(value) ? value.map(decode) : fail(label);
}
// An unknown reason from a newer server reads as no reason: the page then shows the general text.
const REQUEST_REASONS: readonly CompanyRequestReason[] = ["research_limit_own", "research_limit_free", "research_limit_free_month", "research_limit_day", "research_limit_month", "research_unavailable", "research_interrupted", "official_website_needed", "websites_conflict"];
function requestReason(value: unknown): { reason?: CompanyRequestReason } {
  const reason = REQUEST_REASONS.find(known => known === value);
  return reason ? { reason } : {};
}
function optionalText(
  object: Record<string, unknown>,
  key: string,
): Record<string, string> {
  return object[key] == null ? {} : { [key]: text(object[key], key) };
}
export function safeSourceURL(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return ["https:", "http:"].includes(url.protocol) &&
      !url.username &&
      !url.password
      ? url.href
      : null;
  } catch {
    return null;
  }
}
function date(value: unknown): string {
  const result = text(value, "timestamp");
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|\+00:00)$/.test(
    result,
  ) &&
    Number.isFinite(Date.parse(result)) &&
    new Date(result).toISOString().slice(0, 19) === result.slice(0, 19)
    ? result
    : fail("timestamp");
}

// A public edition carries comparable weekly facts, never inferred history or free-form links.
export function decodeHiringWire(value: unknown): HiringWire {
  const envelope = record(value, "company news");
  if (envelope.state === "unavailable" && envelope.edition === null)
    return { state: "unavailable", edition: null };
  if (envelope.state !== "published") fail("company news state");
  const edition = record(envelope.edition, "company news edition");
  try {
    if (new TextEncoder().encode(JSON.stringify(edition)).byteLength > 16_384) fail("company news edition size");
  } catch { return fail("company news edition size"); }
  const bounded = (value: unknown, label: string, maximum: number) => {
    const result = text(value, label);
    return result.trim() && result.length <= maximum && !/[\u0000-\u001f\u007f<>]/u.test(result)
      ? result : fail(label);
  };
  const identifier = (value: unknown) => {
    const result = text(value, "news company identity");
    return /^[A-Za-z0-9_.:-]{1,128}$/u.test(result) ? result : fail("news company identity");
  };
  const homepage = (value: unknown) => {
    const result = bounded(value, "news company URL", 2048);
    if (/[\u0000-\u0020\u007f\\?#]/u.test(result) || /%(?:0[0-9a-f]|1[0-9a-f]|7f)/iu.test(result)
      || /^https:\/\/[^/]*@/iu.test(result)) fail("news company URL");
    let url: URL;
    try { url = new URL(result); } catch { return fail("news company URL"); }
    return url.protocol === "https:" && !url.username && !url.password && !url.port
      && !url.search && !url.hash && url.href === result && url.hostname.length <= 253
      && /^[a-z0-9.-]+\.[a-z]{2,}$/u.test(url.hostname)
      && !/(?:^|\.)(?:localhost|local|localdomain|internal|invalid|test|home|lan|private|corp|intranet|arpa|onion)$/u.test(url.hostname)
      && url.hostname.split(".").every(part => part.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(part))
      ? result : fail("news company URL");
  };
  const period = record(edition.period, "news comparison period");
  const start = date(period.start), end = date(period.end), previousStart = date(period.previousStart);
  const snapshotAt = date(edition.snapshotAt), publishedAt = date(edition.publishedAt), expiresAt = date(edition.expiresAt);
  const week = 7 * 86_400_000;
  if (Date.parse(end) - Date.parse(start) !== week || Date.parse(start) - Date.parse(previousStart) !== week
    || new Date(end).getUTCDay() !== 1 || Date.parse(end) % 86_400_000 !== 0
    || snapshotAt !== end || Date.parse(publishedAt) < Date.parse(end)
    || Date.parse(expiresAt) - Date.parse(end) !== 2 * week || Date.parse(publishedAt) >= Date.parse(expiresAt)
    || edition.id !== end.slice(0, 10) || edition.title !== "Hiring Wire") fail("news comparison period");
  if (!Array.isArray(edition.items) || edition.items.length < 1 || edition.items.length > 6) fail("company news items");
  const seen = new Set<string>();
  const items = list(edition.items, value => {
    const item = record(value, "company news item"), company = record(item.company, "news company");
    const id = identifier(company.id);
    if (seen.has(id)) fail("duplicate news company");
    seen.add(id);
    const activity = record(item.activity, "listing activity");
    const current = count(activity.current, "listing activity"), previous = count(activity.previous, "listing activity");
    const change = current - previous;
    const percentageChange = previous === 0 ? null : Math.round(change / previous * 1000) / 10;
    if (current + previous === 0 || activity.change !== change || activity.percentageChange !== percentageChange
      || item.scope !== "Comparable career pages") fail("listing comparison");
    const daily = Array.isArray(activity.daily) && activity.daily.length === 7
      ? activity.daily.map(value => count(value, "daily listing activity")) : fail("daily listing activity");
    if (daily.reduce((sum, value) => sum + value, 0) !== current) fail("daily listing activity");
    return {
      company: { id, name: bounded(company.name, "news company name", 200), url: homepage(company.url) },
      headlines: isWireHeadlines(item.headlines) ? { ...item.headlines } : fail("news headlines"),
      activity: { current, previous, change, percentageChange, daily },
      scope: "Comparable career pages",
    } satisfies HiringWireItem;
  }, "company news items");
  return { state: "published", edition: {
    id: text(edition.id, "news edition identity"), title: "Hiring Wire", period: { start, end, previousStart },
    snapshotAt, publishedAt, expiresAt, methodology: bounded(edition.methodology, "news methodology", 1000), items,
  } };
}
export function decodeCoverage(value: unknown): Coverage {
  const o = record(value, "coverage");
  return {
    ...optionalText(o, "state"),
    ...optionalText(o, "kind"),
    ...optionalText(o, "description"),
    ...(o.verifiedAt === undefined
      ? {}
      : { verifiedAt: o.verifiedAt === null ? null : date(o.verifiedAt) }),
    ...(o.current == null ? {} : { current: flag(o.current, "coverage status") }),
    ...(o.stale == null ? {} : { stale: flag(o.stale, "coverage status") }),
    ...(o.changesAt == null ? {} : { changesAt: date(o.changesAt) }),
  };
}
// Career links need explicit report approval; syntactically safe legacy URLs are insufficient.
export function decodeCompanyReport(value: unknown, expectedCompanyId: string): CompanyReport {
  const o = record(value, "company report");
  const companyId = text(o.companyId, "company report identity");
  if (companyId !== expectedCompanyId) fail("company report identity");
  const asOf = date(o.asOf), checks = record(o.sourceChecks, "source checks");
  if (!["available", "partial", "unavailable"].includes(String(checks.state))) fail("source check state");
  const entries: unknown[] = Array.isArray(checks.items) && checks.items.length <= 2000 ? checks.items : fail("source checks");
  const items: CompanyReport["sourceChecks"]["items"] = entries.map(value => {
    const item = record(value, "source check");
    const trackedSince = date(item.trackedSince);
    const lastVerifiedAt = item.lastVerifiedAt === null ? null : date(item.lastVerifiedAt);
    if (Date.parse(trackedSince) > Date.parse(asOf) || (lastVerifiedAt && Date.parse(lastVerifiedAt) > Date.parse(asOf))) fail("source check timestamp");
    if (item.publicLink === null) return { publicLink: null, trackedSince, lastVerifiedAt };
    const link = record(item.publicLink, "approved career link");
    const url = safePublicCompanyURL(link.url), approvedAt = date(link.approvedAt);
    if (!url || url !== link.url || url.length > 2048 || /[^\u0021-\u007e]|%/u.test(url) || new URL(url).search || new URL(url).hash
      || link.status !== "approved" || !["employer-careers", "ats-careers", "reviewed-redirect"].includes(String(link.provenance))
      || Date.parse(approvedAt) > Date.parse(asOf)) return fail("approved career link");
    return { publicLink: { url, status: "approved", provenance: link.provenance as NonNullable<CompanyReport["sourceChecks"]["items"][number]["publicLink"]>["provenance"], approvedAt }, trackedSince, lastVerifiedAt };
  });
  const linked = items.filter(item => item.publicLink !== null).length;
  const state = linked === 0 ? "unavailable" : linked === items.length ? "available" : "partial";
  if (checks.state !== state) fail("source check state");
  const samples = decodeCompanySamples(o, asOf);
  return { companyId, asOf, sourceChecks: { state, items }, ...samples,
    ...decodeCompanyListingMixes(o, samples.hiringRoles),
    ...(o.hiringFootprint === undefined ? {} : {
      hiringFootprint: decodeHiringFootprint(o.hiringFootprint, samples.hiringRoles),
    }),
    ...decodeReportLayoutFields(o, asOf, samples),
  };
}
// The report layout's own elements: variant, file number, daily activity, pay per role and skills.
// The server decides the variant; a pending report carries no numeric report field.
const LAYOUT_FIELDS = ["fileNumber", "listingActivity", "roleSalaries", "skills"] as const;
const NUMERIC_FIELDS = ["hiringRoles", "reportedSalaries", "experienceMix", "workplaceMix", "hiringFootprint",
  "listingActivity", "roleSalaries", "skills"] as const;
function decodeReportLayoutFields(
  o: Record<string, unknown>, asOf: string,
  samples: Pick<CompanyReport, "hiringRoles" | "reportedSalaries">,
): Pick<CompanyReport, "reportState" | "fileNumber" | "listingActivity" | "roleSalaries" | "skills"> {
  if (o.reportState === undefined) {
    if (LAYOUT_FIELDS.some(key => o[key] !== undefined)) fail("company report state");
    return {};
  }
  const reportState = o.reportState;
  if (reportState !== "current" && reportState !== "pending") return fail("company report state");
  if (reportState === "pending" && NUMERIC_FIELDS.some(key => o[key] !== undefined)) fail("pending company report");
  const result: Pick<CompanyReport, "reportState" | "fileNumber" | "listingActivity" | "roleSalaries" | "skills"> = { reportState };
  if (o.fileNumber !== undefined) {
    const fileNumber = count(o.fileNumber, "company file number");
    if (fileNumber < 1 || fileNumber > 999_999) fail("company file number");
    result.fileNumber = fileNumber;
  }
  if (o.listingActivity !== undefined) result.listingActivity = decodeListingActivity(o.listingActivity, asOf);
  if (o.roleSalaries !== undefined) result.roleSalaries = decodeRoleSalaries(o.roleSalaries, samples);
  if (o.skills !== undefined) result.skills = decodeSkills(o.skills, samples.hiringRoles);
  return result;
}
// One year plus the six days the first point of a 7-day line needs.
const ACTIVITY_MAX_DAYS = 371;
function decodeListingActivity(value: unknown, asOf: string): CompanyListingActivity {
  const activity = record(value, "listing activity");
  const DAY = 86_400_000, coveredFrom = date(activity.coveredFrom), through = date(activity.through);
  const start = Date.parse(coveredFrom), end = Date.parse(through);
  if (start % DAY !== 0 || end % DAY !== 0 || start >= end || end > Date.parse(asOf) || Date.parse(asOf) - end >= DAY)
    fail("listing activity period");
  const length = Math.min(ACTIVITY_MAX_DAYS, (end - start) / DAY);
  const entries: unknown[] = Array.isArray(activity.daily) && activity.daily.length === length ? activity.daily : fail("daily listings");
  const daily = entries.map(entry => {
    if (entry === null) return null;
    const result = count(entry, "daily listings");
    return result <= 100_000 ? result : fail("daily listings");
  });
  return { coveredFrom, through, daily };
}
type AvailableSalaries = Extract<NonNullable<CompanyReport["reportedSalaries"]>, { state: "available" }>;
function decodeRoleSalaries(
  value: unknown, samples: Pick<CompanyReport, "hiringRoles" | "reportedSalaries">,
): CompanyRoleSalaries {
  const pay = record(value, "salaries by role"), roles = samples.hiringRoles;
  // Pay per role and skills are breakdowns too, so neither can stand beside withheld roles or pay.
  if (!roles || roles.state === "too_few" || !samples.reportedSalaries || samples.reportedSalaries.state === "too_few" || pay.state !== roles.state) return fail("salaries by role sample");
  if (roles.state === "unavailable") return { state: "unavailable" };
  // decodeCompanySamples gives the role and salary samples the same state.
  const salaries = samples.reportedSalaries as AvailableSalaries;
  if (pay.period !== "year") fail("salaries by role period");
  const roleLimits = new Map(roles.items.map(item => [item.id, item.count] as const));
  const annual = new Map(salaries.groups.filter(group => group.period === "year").map(group => [group.currency, group] as const));
  const perRole = new Map<string, number>(), seen = new Set<string>();
  const entries: unknown[] = Array.isArray(pay.currencies) && pay.currencies.length <= annual.size ? pay.currencies : fail("salary currencies");
  const currencies = entries.map(value => {
    const block = record(value, "salary currency"), currency = text(block.currency, "salary currency");
    const sampleSize = sampleCount(block.sampleSize, "salary currency sample"), group = annual.get(currency);
    if (!/^[A-Z]{3}$/u.test(currency) || seen.has(currency) || !group || !sampleSize || sampleSize > group.sampleSize) fail("salary currency");
    seen.add(currency);
    const ids = new Set<string>();
    const rows: unknown[] = Array.isArray(block.roles) && block.roles.length <= roleLimits.size ? block.roles : fail("salary roles");
    const decoded = rows.map(value => {
      const row = record(value, "salary role"), id = text(row.id, "salary role identity");
      const rowSample = sampleCount(row.sampleSize, "salary role sample");
      const min = reportAmount(row.min), max = reportAmount(row.max);
      const used = (perRole.get(id) ?? 0) + rowSample;
      // A listing with both bounds sets both group bounds, so the group always contains the role's range.
      if (!roleLimits.has(id) || ids.has(id) || !rowSample || used > (roleLimits.get(id) ?? 0)
          || min === null || max === null || min > max
          || group?.min == null || group.max == null || min < group.min || max > group.max) return fail("salary role");
      ids.add(id); perRole.set(id, used);
      return { id, sampleSize: rowSample, min, max };
    });
    if (decoded.reduce((sum, row) => sum + row.sampleSize, 0) > sampleSize) fail("salary role denominator");
    return { currency, sampleSize, roles: decoded };
  });
  return { state: "available", period: "year", currencies };
}
function decodeSkills(value: unknown, roles: CompanyReport["hiringRoles"]): CompanySkills {
  const skills = record(value, "skills sample");
  if (!roles || roles.state === "too_few" || skills.state !== roles.state) return fail("skills sample");
  if (roles.state === "unavailable") return { state: "unavailable" };
  const sampleSize = sampleCount(skills.sampleSize, "skills sample size");
  if (sampleSize !== roles.sampleSize) fail("skills sample size");
  const entries: unknown[] = Array.isArray(skills.items) && skills.items.length <= 20 ? skills.items : fail("skills");
  const seen = new Set<string>();
  const items = entries.map(value => {
    const item = record(value, "skill"), id = reportText(item.id, "skill identity", 100);
    const name = reportText(item.name, "skill name", 100), count = sampleCount(item.count, "skill count");
    if (seen.has(id) || !count || count > sampleSize) fail("skill");
    seen.add(id);
    return { id, name, count };
  });
  return { state: "available", sampleSize, items };
}
// A sweep holds at most 600,000 jobs (MAX_SWEEP_JOBS in server/store.mjs),
// independently of the historical source-check contract's 2,000 scopes.
const COMPANY_SAMPLE_LIMIT = 600_000;
function sampleCount(value: unknown, label: string): number {
  const result = count(value, label);
  return result <= COMPANY_SAMPLE_LIMIT ? result : fail(label);
}
// The server's answer in place of a breakdown of few listings. Each section is judged by itself, over the one sample of the report.
function decodeTooFew(value: Record<string, unknown>, expectedSampleSize = value.sampleSize): CompanyTooFewListings {
  const sampleSize = sampleCount(value.sampleSize, "withheld sample size"), minimum = sampleCount(value.minimum, "withheld sample minimum");
  if (value.state !== "too_few" || !sampleSize || sampleSize >= minimum || sampleSize !== expectedSampleSize) fail("withheld sample");
  return { state: "too_few", sampleSize, minimum };
}
function decodeListingMix<Item extends { count: number }>(
  value: unknown, roles: NonNullable<CompanyReport["hiringRoles"]>, maxItems: number,
  entry: (value: Record<string, unknown>, count: number) => Item,
  key: (item: Item) => string,
  allowOverlap: boolean,
): CompanyTooFewListings | { state: "unavailable" } |
  { state: "available"; sampleSize: number; labelledSampleSize: number; unknownSampleSize: number; items: Item[] } {
  const mix = record(value, "company listing mix");
  if (roles.state === "unavailable" ? mix.state !== "unavailable" : mix.state !== "available" && mix.state !== "too_few") fail("company listing mix freshness");
  if (roles.state === "unavailable") return { state: "unavailable" };
  if (mix.state === "too_few") return decodeTooFew(mix, roles.sampleSize);
  const sampleSize = sampleCount(mix.sampleSize, "listing mix sample size");
  const labelledSampleSize = sampleCount(mix.labelledSampleSize, "labelled listing mix sample");
  const unknownSampleSize = sampleCount(mix.unknownSampleSize, "unlabelled listing mix sample");
  if (sampleSize !== roles.sampleSize || labelledSampleSize + unknownSampleSize !== sampleSize) fail("listing mix denominator");
  const entries: unknown[] = Array.isArray(mix.items) && mix.items.length <= maxItems ? mix.items : fail("listing mix entries");
  const seen = new Set<string>();
  const items = entries.map(value => {
    const row = record(value, "listing mix entry");
    const count = sampleCount(row.count, "listing mix count");
    if (!count || count > labelledSampleSize) fail("listing mix count");
    const item = entry(row, count), id = key(item);
    if (seen.has(id)) fail("duplicate listing mix entry");
    seen.add(id);
    return item;
  });
  const count = items.reduce((sum, item) => sum + item.count, 0);
  if (allowOverlap ? count < labelledSampleSize : count !== labelledSampleSize) fail("listing mix group denominator");
  return { state: "available", sampleSize, labelledSampleSize, unknownSampleSize, items };
}
function experienceYears(value: unknown): number | null {
  return value === null ? null : typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 99
    ? value : fail("experience years");
}
function decodeCompanyListingMixes(o: Record<string, unknown>, roles: CompanyReport["hiringRoles"]):
  Pick<CompanyReport, "experienceMix" | "workplaceMix"> {
  if (o.experienceMix === undefined && o.workplaceMix === undefined) return {};
  if (!roles) return fail("listing mixes without company sample");
  const experienceMix: CompanyExperienceMix = decodeListingMix(o.experienceMix, roles, COMPANY_SAMPLE_LIMIT, (row, count) => {
    const min = experienceYears(row.min), max = experienceYears(row.max);
    if (max === 99 || min === null && max === null || min !== null && max !== null && min > max) fail("experience sample bounds");
    return { min, max, count };
  }, item => JSON.stringify([item.min, item.max]), false);
  const workplaceMix: CompanyWorkplaceMix = decodeListingMix(o.workplaceMix, roles, 3, (row, count) => {
    const mode = row.mode;
    if (mode !== "onsite" && mode !== "remote" && mode !== "hybrid") return fail("workplace sample mode");
    return { mode, count };
  }, item => item.mode, true);
  return { experienceMix, workplaceMix };
}
function decodeHiringFootprint(value: unknown, roles: CompanyReport["hiringRoles"]): CompanyHiringFootprint {
  const footprint = record(value, "hiring footprint");
  if (roles && roles.state !== "unavailable" && footprint.state === "too_few") return decodeTooFew(footprint, roles.sampleSize);
  const source = "geonames_place_countries_v1";
  const sampleSize = sampleCount(footprint.sampleSize, "country sample size");
  const knownSampleSize = sampleCount(footprint.knownSampleSize, "known country sample size");
  const unknownSampleSize = sampleCount(footprint.unknownSampleSize, "unknown country sample size");
  const state = knownSampleSize > 0 ? "observed" : "unknown";
  if (!roles || footprint.source !== source || footprint.state !== state
      || sampleSize !== (roles.state === "unavailable" ? 0 : roles.sampleSize)
      || knownSampleSize + unknownSampleSize !== sampleSize) fail("hiring footprint evidence");
  const entries: unknown[] = Array.isArray(footprint.countries) && footprint.countries.length <= 249
    ? footprint.countries : fail("country sample");
  const seen = new Set<string>();
  const countries = entries.map(value => {
    const item = record(value, "country sample"), code = text(item.code, "country code");
    const count = sampleCount(item.count, "country listing count");
    if (!isKnownCountryCode(code) || seen.has(code) || count === 0 || count > knownSampleSize) fail("country sample");
    seen.add(code);
    return { code, count };
  });
  // A listing may appear in several countries, but every mapped listing must appear at least once.
  if (countries.reduce((sum, item) => sum + item.count, 0) < knownSampleSize) fail("country sample denominator");
  return { state, source, sampleSize, knownSampleSize, unknownSampleSize, countries };
}
function reportText(value: unknown, label: string, max: number): string {
  const result = text(value, label);
  return result.trim() === result && result.length > 0 && result.length <= max
    && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(result) ? result : fail(label);
}
function reportAmount(value: unknown): number | null {
  return value === null ? null : typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fail("reported salary bound");
}
function decodeCompanySamples(o: Record<string, unknown>, asOf: string): Pick<CompanyReport, "provenance" | "scope" | "freshness" | "hiringRoles" | "reportedSalaries"> {
  const keys = ["provenance", "scope", "freshness", "hiringRoles", "reportedSalaries"] as const;
  if (keys.every(key => o[key] === undefined)) return {};
  if (keys.some(key => o[key] === undefined)) fail("company sample evidence");
  const provenance = record(o.provenance, "company sample provenance"), scope = record(o.scope, "company sample scope");
  const freshness = record(o.freshness, "company sample freshness");
  if (provenance.source !== "jobseek_public" || scope.kind !== "eligible_public_listing_sample" || scope.completeCompanyCoverage !== false
      || !["fresh", "unavailable"].includes(String(freshness.listings))) fail("company sample evidence");
  const importVerifiedAt = provenance.importVerifiedAt === null ? null : date(provenance.importVerifiedAt);
  const importGeneration = provenance.importGeneration === null ? null : reportText(provenance.importGeneration, "company sample generation", 128);
  const sampleObservedFrom = provenance.sampleObservedFrom === null ? null : date(provenance.sampleObservedFrom);
  const sampleObservedThrough = provenance.sampleObservedThrough === null ? null : date(provenance.sampleObservedThrough);
  const firstObservedFrom = date(scope.firstObservedFrom), firstObservedThrough = date(scope.firstObservedThrough);
  const at = Date.parse(asOf), day = 86_400_000;
  if (Date.parse(firstObservedFrom) !== at - 14 * day || Date.parse(firstObservedThrough) !== at - 2 * day
      || (sampleObservedFrom === null) !== (sampleObservedThrough === null)
      || (sampleObservedFrom && sampleObservedThrough && Date.parse(sampleObservedFrom) > Date.parse(sampleObservedThrough))) fail("company sample timestamps");
  const roles = record(o.hiringRoles, "company role sample"), salaries = record(o.reportedSalaries, "company salary sample");
  const common = {
    provenance: { source: "jobseek_public" as const, importVerifiedAt, importGeneration, sampleObservedFrom, sampleObservedThrough },
    scope: { kind: "eligible_public_listing_sample" as const, firstObservedFrom, firstObservedThrough, completeCompanyCoverage: false as const },
  };
  if (freshness.listings === "unavailable") {
    if (roles.state !== "unavailable" || salaries.state !== "unavailable") fail("company sample freshness");
    // Unavailable evidence can never supply a numeric claim, even if a response contains stale numbers.
    return { ...common, freshness: { listings: "unavailable" }, hiringRoles: { state: "unavailable" }, reportedSalaries: { state: "unavailable" } };
  }
  const sampled = [roles, salaries].every(({ state }) => state === "available" || state === "too_few");
  if (!sampled || !importGeneration || !importVerifiedAt
      || Date.parse(importVerifiedAt) > at || (sampleObservedThrough && Date.parse(sampleObservedThrough) > at)) fail("company sample freshness");
  const sampleSize = sampleCount(roles.sampleSize, "company sample size");
  if (sampleCount(salaries.sampleSize, "salary sample size") !== sampleSize || (sampleSize === 0) !== (sampleObservedFrom === null)) fail("company sample denominator");
  return { ...common, freshness: { listings: "fresh" }, hiringRoles: decodeRoleSample(roles, sampleSize), reportedSalaries: decodeSalarySample(salaries, sampleSize) };
}
function decodeRoleSample(roles: Record<string, unknown>, sampleSize: number): CompanyRoleSample {
  if (roles.state === "too_few") return decodeTooFew(roles, sampleSize);
  const labelledSampleSize = sampleCount(roles.labelledSampleSize, "labelled role sample"), unknownSampleSize = sampleCount(roles.unknownSampleSize, "unlabelled role sample");
  if (labelledSampleSize + unknownSampleSize !== sampleSize) fail("company sample denominator");
  const roleEntries: unknown[] = Array.isArray(roles.items) && roles.items.length <= sampleSize ? roles.items : fail("company role sample");
  const roleIds = new Set<string>();
  const items = roleEntries.map(value => {
    const item = record(value, "company role sample"), id = reportText(item.id, "occupation identity", 100);
    const name = reportText(item.name, "occupation name", 200), count = sampleCount(item.count, "occupation sample count");
    if (!count || roleIds.has(id)) fail("company role sample");
    roleIds.add(id); return { id, name, count };
  });
  if (items.reduce((sum, item) => sum + item.count, 0) !== labelledSampleSize) fail("company role sample denominator");
  return { state: "available", sampleSize, labelledSampleSize, unknownSampleSize, items };
}
function decodeSalarySample(salaries: Record<string, unknown>, sampleSize: number): CompanySalarySample {
  const reportedSampleSize = sampleCount(salaries.reportedSampleSize, "reported salary sample");
  if (salaries.state === "too_few") return reportedSampleSize > 0 && reportedSampleSize <= sampleSize
    ? { ...decodeTooFew(salaries, sampleSize), reportedSampleSize } : fail("company salary sample denominator");
  const groupedSampleSize = sampleCount(salaries.groupedSampleSize, "grouped salary sample");
  const incompleteSampleSize = sampleCount(salaries.incompleteSampleSize, "incomplete salary sample"), unknownSampleSize = sampleCount(salaries.unknownSampleSize, "unreported salary sample");
  if (reportedSampleSize + unknownSampleSize !== sampleSize || groupedSampleSize + incompleteSampleSize !== reportedSampleSize) fail("company salary sample denominator");
  const salaryEntries: unknown[] = Array.isArray(salaries.groups) && salaries.groups.length <= groupedSampleSize ? salaries.groups : fail("company salary groups");
  const units = new Set<string>();
  const groups = salaryEntries.map(value => {
    const item = record(value, "company salary group"), currency = reportText(item.currency, "salary currency", 10), period = reportText(item.period, "salary period", 30);
    const sampleSize = sampleCount(item.sampleSize, "salary group sample"), min = reportAmount(item.min), max = reportAmount(item.max), unit = JSON.stringify([currency, period]);
    if (!sampleSize || units.has(unit) || min !== null && max !== null && min > max) fail("company salary group");
    units.add(unit); return { currency, period, sampleSize, min, max };
  });
  if (groups.reduce((sum, item) => sum + item.sampleSize, 0) !== groupedSampleSize) fail("company salary group denominator");
  return { state: "available", sampleSize, reportedSampleSize, groupedSampleSize, incompleteSampleSize, unknownSampleSize, groups };
}
function decodeCompanySetup(value: unknown): CompanySetup {
  const o = record(value, "company setup");
  if (o.state === "queued" || o.state === "in_progress" || o.state === "blocked")
    return {state:o.state, updatedAt:o.updatedAt === null ? null : date(o.updatedAt)};
  if (o.state !== "monitoring") return fail("company setup state");
  const updatedAt = date(o.updatedAt), verifiedAt = date(o.verifiedAt), expiresAt = date(o.expiresAt);
  if (Date.parse(verifiedAt) > Date.parse(updatedAt) || Date.parse(updatedAt) >= Date.parse(expiresAt))
    return fail("monitoring times");
  return {state:o.state, updatedAt, verifiedAt, expiresAt};
}
export function decodeCompany(value: unknown): Company {
  const o = record(value, "company");
  const domain = safePublicCompanyDomain(o.domain), websiteUrl = safePublicCompanyURL(o.websiteUrl);
  return {
    id: text(o.id, "company identity"),
    name: text(o.name, "company name"),
    ...optionalText(o, "description"),
    ...optionalText(o, "industry"),
    ...(domain ? { domain } : {}),
    ...(websiteUrl ? { websiteUrl } : {}),
    ...(o.logoUrl == null ? {} : { logoUrl: safePublicCompanyURL(o.logoUrl) }),
    ...(o.coverage == null ? {} : { coverage: decodeCoverage(o.coverage) }),
    // Raw legacy sources never establish approved career-page links. Only the approved
    // report sourceChecks contract may supply those; do not retain them in hydration data.
    ...(Array.isArray(o.evidenceUrls) ? { evidenceUrls: o.evidenceUrls.map(safePublicCompanyURL).filter((url): url is string => url !== null) } : {}),
    ...optionalText(o, "lastSuccessfulCheckAt"),
    ...(o.setup == null ? {} : {setup:decodeCompanySetup(o.setup)}),
  };
}
// Optional compiler hints cannot invalidate an otherwise usable warning.
function decodePrefill(value: unknown): CompanyRequestPrefill | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const o = value as Record<string, unknown>;
  const valid = (v: unknown): v is string =>
    typeof v === "string" &&
    v.trim().length > 0 &&
    v.length <= 200 &&
    !/[\u0000-\u001f\u007f-\u009f]/u.test(v);
  if (!valid(o.input) || (o.scope !== null && !valid(o.scope))) return;
  return {
    input: o.input.trim(),
    scope: o.scope === null ? null : o.scope.trim(),
  };
}
const PLACE_LOCALES = ["de", "fr", "it", "es"] as const;
function decodePlaceNames(value: unknown): LocalizedPlaceNames {
  const o = record(value, "location names");
  const result: LocalizedPlaceNames = {};
  for (const [locale, entry] of Object.entries(o)) {
    const label = text(entry, "location name");
    if ((PLACE_LOCALES as readonly string[]).includes(locale)) {
      result[locale as (typeof PLACE_LOCALES)[number]] = label;
    }
  }
  return result;
}
function decodePlace(value: unknown): Place {
  const l = record(value, "location");
  let countryCode: string | null | undefined;
  if (l.countryCode !== undefined) {
    if (l.countryCode === null) countryCode = null;
    else {
      const code = text(l.countryCode, "country code");
      if (!isKnownCountryCode(code)) fail("country code");
      countryCode = code;
    }
  }
  return {
    ...(l.id === undefined ? {} : { id: nullableText(l.id, "location identity") }),
    name: nullableText(l.name, "location name"),
    ...(l.names == null ? {} : { names: decodePlaceNames(l.names) }),
    ...(l.region === undefined ? {} : { region: nullableText(l.region, "location region") }),
    ...(l.country === undefined ? {} : { country: nullableText(l.country, "location country") }),
    ...(countryCode === undefined ? {} : { countryCode }),
  };
}
function decodeLocation(value: unknown): JobLocation {
  const l = record(value, "location");
  return {
    ...decodePlace(l),
    ...optionalText(l, "workplace"),
  };
}
function decodeAmbiguousPlace(o: Record<string, unknown>): Pick<Warning, "input" | "text" | "places" | "total"> {
  if (!Array.isArray(o.places) || o.places.length < 1 || o.places.length > 64) return {};
  let places: Place[];
  try {
    places = o.places.map(decodePlace);
  } catch {
    return {};
  }
  const total = typeof o.total === "number" && Number.isSafeInteger(o.total) && o.total >= places.length ? o.total : places.length;
  const bounded = (v: unknown): string | undefined =>
    typeof v === "string" && v.trim().length > 0 && v.length <= 4000 && !/[\u0000-\u001f\u007f]/u.test(v) ? v : undefined;
  const input = bounded(o.input), textValue = bounded(o.text);
  if (!input && !textValue) return {};
  return {
    places,
    total,
    ...(input ? { input } : {}),
    ...(textValue ? { text: textValue } : {}),
  };
}
const decodeWarning = (value: unknown): Warning => {
  if (typeof value === "string") return { message: value };
  const o = record(value, "warning");
  const prefill =
    o.code === "company_not_found"
      ? decodePrefill(o.companyRequestPrefill)
      : undefined;
  const ambiguous =
    o.code === "ambiguous_place" ? decodeAmbiguousPlace(o) : {};
  return {
    message: text(o.message, "warning"),
    ...optionalText(o, "code"),
    ...(prefill ? { companyRequestPrefill: prefill } : {}),
    ...ambiguous,
  };
};
const decodeRequirement = (value: unknown): Requirement => {
  const o = record(value, "requirement");
  return {
    text: text(o.text, "requirement text"),
    handling: text(o.handling, "requirement handling"),
    ...optionalText(o, "id"),
    ...optionalText(o, "reason"),
  };
};
// Retain actual imported identifiers: validation must never translate or shorten them.
function languageId(value: unknown): string {
  const id = text(value, "posting language");
  try { if (id.length <= 200 && Intl.getCanonicalLocales(id).length === 1) return id; } catch { /* Invalid BCP 47. */ }
  return fail("posting language");
}
export function decodeSearchOptions(value: unknown): SearchOptions {
  const o = record(value, "search options"), postingLanguages = list(o.postingLanguages, languageId, "posting languages");
  if (new Set(postingLanguages).size !== postingLanguages.length) fail("unique posting languages");
  return { followedOnly: flag(o.followedOnly, "followed company scope"), postingLanguages };
}
export function decodeSearchOptionsCatalogue(value: unknown): SearchOptionsCatalogue {
  const o = record(value, "search options catalogue");
  if (o.emptySelection !== "any" || o.selectionOperator !== "or" || o.queryCombination !== "intersection") fail("search option semantics");
  const postingLanguages = list(o.postingLanguages, value => {
    const item = record(value, "posting language option"), name = text(item.name, "posting language name");
    if (!name.trim() || name.length > 400) fail("posting language name");
    return { id: languageId(item.id), name };
  }, "posting language options");
  if (new Set(postingLanguages.map(item => item.id)).size !== postingLanguages.length) fail("unique posting language options");
  return { postingLanguages, emptySelection: "any", selectionOperator: "or", queryCombination: "intersection" };
}
export function decodeSearch(value: unknown): Search {
  const o = record(value, "search");
  return {
    id: text(o.id, "search identity"),
    revision: count(o.revision, "search revision"),
    query: text(o.query, "search text"),
    title: text(o.title, "search title"),
    status: text(o.status, "search status"),
    ...optionalText(o, "description"),
    ...(o.places === undefined ? {} : { places: list(o.places, decodePlace, "search places") }),
    ...(o.options === undefined ? {} : { options: decodeSearchOptions(o.options) }),
    requirements: list(o.requirements ?? [], decodeRequirement, "requirements"),
    warnings: list(o.warnings ?? [], decodeWarning, "warnings"),
    ...(o.draft == null ? {} : { draft: (() => {
      const draft = record(o.draft, "pending search text");
      return { query: text(draft.query, "pending search text"), taskId: nullableText(draft.taskId, "pending task"), ...optionalText(draft, "status") };
    })() }),
    ...(o.proposal == null ? {} : { proposal: decodeProposal(o.proposal) }),
  };
}
export function decodeWorkspace(value: unknown): WorkspaceSnapshot {
  const o = record(value, "saved workspace"), state = record(o.state, "workspace state");
  const bounded = (value: unknown, label: string, maximum: number) => {
    const result = text(value, label);
    return result.length <= maximum && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(result) ? result : fail(label);
  };
  const drafts = Object.entries(record(state.drafts, "workspace drafts"));
  if (drafts.length > 100 || new TextEncoder().encode(JSON.stringify(state)).length > 60_000) fail("workspace drafts");
  const recovered = list(o.recoveredDrafts, value => {
    const item = record(value, "saved draft");
    return { id: bounded(item.id, "saved draft identity", 128), text: bounded(item.text, "saved draft text", 4000), createdAt: date(item.createdAt) };
  }, "saved drafts");
  if (recovered.length > 100 || new Set(recovered.map(draft => draft.id)).size !== recovered.length) fail("saved drafts");
  const viewed = list(o.viewed, value => {
    const item = record(value, "viewed position");
    return { jobId: bounded(item.jobId, "viewed position identity", 128), firstViewedAt: date(item.firstViewedAt) };
  }, "viewed positions");
  if (viewed.length > 1000) fail("viewed positions");
  return {
    revision: count(o.revision, "workspace revision"),
    state: {
      activeSearchId: state.activeSearchId === null ? null : bounded(state.activeSearchId, "active search", 128),
      drafts: Object.fromEntries(drafts.map(([id, value]) => {
        if (!id || id.length > 128 || ["__proto__", "constructor", "prototype"].includes(id)) fail("draft identity");
        return [id, bounded(value, "draft text", 4000)];
      })),
    },
    viewed,
    recoveredDrafts: recovered,
  };
}
function decodeProposal(value: unknown): SearchProposal {
  const o = record(value, "search proposal");
  return {
    proposalId: text(o.proposalId, "proposal identity"),
    searchId: text(o.searchId, "proposal search"),
    expectedRevision: count(o.expectedRevision, "proposal revision"),
    query: text(o.query, "proposed text"),
    title: text(o.title, "proposed title"),
    ...(o.places === undefined ? {} : { places: list(o.places, decodePlace, "search places") }),
    requirements: list(o.requirements ?? [], decodeRequirement, "requirements"),
    warnings: list(o.warnings ?? [], decodeWarning, "warnings"),
    ...optionalText(o, "message"),
  };
}
export function decodePolicies(value: unknown): SessionPolicies {
  const data = record(value, 'policies');
  const reviewed = flag(data.reviewed, 'policy review');
  const locale = parseInterfaceLocale(data.locale);
  const reviewedLocale = data.reviewedLocale == null ? null : parseInterfaceLocale(data.reviewedLocale);
  const fallback = flag(data.fallback, 'policy fallback');
  if ((locale === null) || (data.reviewedLocale != null && reviewedLocale === null)
    || (reviewed && (!locale || !reviewedLocale || fallback !== (locale !== reviewedLocale)))
    || (!reviewed && (reviewedLocale !== null || fallback))) fail('policy locale approval');
  const version = nullableText(data.version, 'policy version');
  const privacyUrl = nullableText(data.privacyUrl, 'privacy URL');
  const usageUrl = nullableText(data.usageUrl, 'usage URL');
  if (reviewed && (!version || !/^[A-Za-z0-9_.:-]{1,100}$/u.test(version) || !privacyUrl || !usageUrl)) fail('policy approval');
  return {reviewed, version, privacyUrl, usageUrl, locale: locale!, reviewedLocale, fallback};
}
/** Only an HTTPS URL without credentials is ever followed out of the app. */
function hostedUrl(value: unknown): string | null {
  if (value === null) return null;
  try {
    const url = new URL(text(value, "hosted page"));
    if (url.protocol === "https:" && !url.username && !url.password) return url.href;
  } catch { /* Reported below. */ }
  return fail("hosted page");
}
export function decodeBillingOperation(value: unknown): BillingOperation {
  const o = record(record(value, "billing operation").operation, "billing operation");
  const kinds = ["checkout", "portal", "reconcile", "cancel_renewal", "resume_renewal", "terminate"] as const, statuses = ["pending", "ready", "failed"] as const;
  const kind = kinds.find(entry => entry === o.kind) ?? fail("billing operation kind");
  const status = statuses.find(entry => entry === o.status) ?? fail("billing operation status");
  const error = o.error == null ? null : record(o.error, "billing error");
  return {
    id: text(o.id, "billing operation identity"), kind, status,
    url: hostedUrl(o.url ?? null),
    retryAfterMs: o.retryAfterMs == null ? null : count(o.retryAfterMs, "retry delay"),
    error: error === null ? null : { code: text(error.code, "billing error"), retryable: flag(error.retryable, "billing error") },
  };
}
function decodePersonCheck(value: Record<string, unknown>) {
  return { siteKey: text(value.siteKey, "person check key"), action: text(value.action, "person check action"), required: flag(value.required, "person check need") };
}
function decodeAddressChange(value: Record<string, unknown>): AddressChange {
  const changedAt = date(value.changedAt), undoUntil = date(value.undoUntil);
  if (Date.parse(undoUntil) <= Date.parse(changedAt)) fail("address change");
  return { changedAt, undoUntil };
}
function decodePendingCode(value: Record<string, unknown>) {
  const purpose = value.purpose === 'sign_in' ? 'sign_in' as const
    : value.purpose === 'delete_account' ? 'delete_account' as const
    : value.purpose === 'change_address' ? 'change_address' as const
    : fail("code purpose");
  if (purpose === 'delete_account' && value.email === null) {
    if (value.target !== 'previous') fail("code address");
    return { purpose, email: null, target: 'previous' as const, expiresAt: date(value.expiresAt) };
  }
  if (value.target !== undefined) fail("code target");
  return { purpose, email: text(value.email, "code address"), expiresAt: date(value.expiresAt) };
}
/** Structured error metadata attached to known conflict responses; malformed optional fields are ignored. */
export function decodeErrorDetails(code: string, failure: Record<string, unknown>): ApiErrorDetails | undefined {
  try {
    if (code === "address_changed") {
      const changedAt = date(failure.changedAt), undoUntil = date(failure.undoUntil);
      const closedAt = failure.closedAt == null ? null : date(failure.closedAt);
      if (Date.parse(undoUntil) <= Date.parse(changedAt)) return undefined;
      return { changedAt, undoUntil, closedAt };
    }
    if (code === "account_closed") {
      const closedAt = date(failure.closedAt), deleteAt = date(failure.deleteAt ?? failure.undoUntil);
      return { closedAt, deleteAt };
    }
  } catch { /* Fall back to the plain error message when details are absent or malformed. */ }
  return undefined;
}
export function decodeAddressChangeResult(value: unknown): AddressChangeResult {
  const o = record(value, "address change");
  return { session: decodeSession(o), hasStripeCustomer: flag(o.hasStripeCustomer, "billing customer") };
}
export function decodeAddressUndoResult(value: unknown): AddressUndoResult {
  const o = record(value, "address undo");
  if (o.undone !== true) fail("address undo");
  return { session: decodeSession(o), undone: true, wasClosed: flag(o.wasClosed, "account closing state") };
}
export function decodeDeletionCodeResponse(value: unknown): DeletionCodeResponse {
  const o = record(value, "deletion code");
  if (o.requested !== undefined && o.requested !== true) fail("deletion code");
  const target = o.target === undefined ? null
    : o.target === 'previous' || o.target === 'current' ? o.target
    : fail("deletion code target");
  return { requested: true, target };
}
export function decodeDeleteAccountResult(value: unknown): DeleteAccountResult {
  const o = record(value, "account deletion");
  if (o.closed === true) return { closed: true, closedAt: date(o.closedAt), deleteAt: date(o.deleteAt) };
  if (o.closed === undefined || o.closed === false) return { closed: false };
  return fail("account deletion");
}
export const decodeOthersLoggedOut = (value: unknown): boolean => flag(record(value, "sign-out").othersLoggedOut, "sign-out");
export function decodeSession(value: unknown): Session {
  const o = record(value, "session"),
    access = record(o.access, "access"),
    auth = record(o.authentication, "authentication"),
    policies = record(o.policies, "policies"),
    capabilities = record(o.capabilities, "capabilities");
  const user = o.user === null ? null : record(o.user, "account");
  return {
    ...(o.serverTime === undefined ? {} : { serverTime: date(o.serverTime) }),
    ...(o.expiresAt === undefined ? {} : { expiresAt: o.expiresAt === null ? null : date(o.expiresAt) }),
    addressChange: o.addressChange == null ? null : decodeAddressChange(record(o.addressChange, "address change")),
    user:
      user === null
        ? null
        : {
            id: text(user.id, "account identity"),
            email: text(user.email, "account email"),
          },
    visitor: o.visitor == null ? null : {
      id: text(record(o.visitor, "visitor session").id, "visitor identity"),
      expiresAt: date(record(o.visitor, "visitor session").expiresAt),
    },
    csrfToken: text(o.csrfToken, "session token"),
    access: {
      kind: text(access.kind, "access kind"),
      fullAccess: flag(access.fullAccess, "access status"),
      legacy: access.legacy === undefined ? false : flag(access.legacy, "welcome period"),
      billingEnabled: flag(access.billingEnabled, "billing status"),
      ...(access.until === undefined ? {} : { until: access.until === null ? null : date(access.until) }),
      ...(access.plan === undefined ? {} : { plan: access.plan === null || access.plan === 'weekly' || access.plan === 'monthly' ? access.plan : fail('plan') }),
      ...(access.renewalStopped === undefined ? {} : { renewalStopped: flag(access.renewalStopped, 'renewal') }),
      ...(access.cancelling === undefined ? {} : { cancelling: flag(access.cancelling, 'cancellation') }),
      ...(access.billedUntil === undefined ? {} : { billedUntil: access.billedUntil === null ? null : date(access.billedUntil) }),
      ...(access.paymentDue === undefined ? {} : { paymentDue: flag(access.paymentDue, "payment status") }),
      ...(access.ended === undefined ? {} : { ended: access.ended === 'paid' ? 'paid' as const : access.ended === 'free_period' ? 'free_period' as const : fail('access ending') }),
      ...optionalText(access, "description"),
      ...(access.subscribed === undefined ? {} : { subscribed: flag(access.subscribed, "subscription status") }),
    },
    plusOnSale: flag(o.plusOnSale, "Plus availability"),
    capabilities: Object.fromEntries(
      Object.entries(capabilities).map(([key, value]) => [
        key,
        flag(value, "capability"),
      ]),
    ),
    authentication: {
      method: text(auth.method, "authentication method"),
      loginEnabled: flag(auth.loginEnabled, "login availability"),
      codesEnabled: flag(auth.codesEnabled, "sign-in code availability"),
      codesResumeAt: auth.codesResumeAt === null ? null : date(auth.codesResumeAt),
      reason: nullableText(auth.reason, "authentication reason"),
      personCheck: auth.personCheck === null ? null : decodePersonCheck(record(auth.personCheck, "person check")),
      pendingCode: auth.pendingCode === null ? null : decodePendingCode(record(auth.pendingCode, "pending code")),
    },
    policies: decodePolicies(policies),
  };
}
export function decodeSalary(value: unknown): Salary | null {
  if (value == null) return null;
  const o = record(value, "salary");
  const min = amount(o.min),
    max = amount(o.max);
  if (min !== null && max !== null && min > max) fail("salary bounds");
  return {
    min,
    max,
    currency: nullableText(o.currency, "currency"),
    period: nullableText(o.period, "pay period"),
  };
}
export function decodeJob(value: unknown): Job {
  const o = record(value, "position");
  return {
    id: text(o.id, "position identity"),
    title: text(o.title, "position title"),
    company: decodeCompany(o.company),
    sourceUrl: safeSourceURL(o.sourceUrl) ?? fail("position source URL"),
    firstObserved: date(o.firstObserved),
    locations: list(o.locations ?? [], decodeLocation, "locations"),
    employmentTypes: list(
      o.employmentTypes ?? [],
      (v) => text(v, "employment type"),
      "employment types",
    ),
    salary: decodeSalary(o.salary),
    skills: list(o.skills ?? [], (v) => text(v, "skill"), "skills"),
    ...(o.isNew == null ? {} : { isNew: flag(o.isNew, "arrival state") }),
  };
}
// One posting that cannot be read is left out, so that it does not take the others with it. The ingest stores and
// counts what this decoder reads (server/source-contract.test.mjs), so this happens only through a defect. When none
// can be read, as in a tab older than the service, the page fails: it must not look like an empty result.
function decodeJobs(value: unknown, label: string): Job[] {
  const unread: { id: unknown; error: ContractError }[] = [];
  const jobs = list(value, entry => {
    try { return [decodeJob(entry)]; } catch (error) {
      if (!(error instanceof ContractError)) throw error;
      unread.push({ id: (entry as { id?: unknown } | null)?.id, error });
      return [];
    }
  }, label).flat();
  if (unread[0] && !jobs.length) throw unread[0].error;
  for (const { id, error } of unread) console.error("Left out a position that cannot be read", id, error.message);
  return jobs;
}
export function decodeResults(value: unknown): ResultPage {
  const o = record(value, "results"),
    c = record(o.continuation, "continuation"),
    state = text(c.state, "continuation state");
  if (!["open", "pending", "paused", "exhausted", "failed"].includes(state))
    fail("continuation state");
  const ai = record(o.ai ?? { status: "unavailable" }, "matching state");
  return {
    ...(o.asOf == null ? {} : { asOf: date(o.asOf) }),
    ...(o.coverage == null ? {} : { coverage: decodeCoverage(o.coverage) }),
    searchId: text(o.searchId, "result search"),
    revision: count(o.revision, "result revision"),
    items: decodeJobs(o.items, "position list"),
    continuation: {
      state: state as ResultPage["continuation"]["state"],
      cursor: nullableText(c.cursor, "result cursor"),
      retryAfterMs:
        c.retryAfterMs == null ? null : count(c.retryAfterMs, "retry interval"),
    },
    ai: {
      status: text(ai.status, "matching status"),
      ...(ai.newerUnchecked == null ? {} : { newerUnchecked: flag(ai.newerUnchecked, "unchecked state") }),
      ...(ai.pending == null
        ? {}
        : { pending: count(ai.pending, "pending count") }),
      ...(ai.failed == null
        ? {}
        : { failed: count(ai.failed, "failed count") }),
      ...(ai.insufficientEvidence == null
        ? {}
        : {
            insufficientEvidence: count(
              ai.insufficientEvidence,
              "insufficient-evidence count",
            ),
          }),
    },
    hiddenMatches: (() => {
      if (o.hiddenMatches === undefined)
        return { status: "unavailable", count: null } as const;
      const h = record(o.hiddenMatches, "hidden matches");
      if (h.status === "exact" || h.status === "lower_bound")
        return { status: h.status, count: count(h.count, "hidden count") };
      if ((h.status === "pending" || h.status === "unavailable") && h.count === null)
        return { status: h.status, count: null };
      return fail("hidden matches");
    })(),
  };
}
export function decodeCompanyPositions(value: unknown, companyId: string): CompanyPositionsPage {
  const o = record(value, "company positions"), continuation = record(o.continuation, "position continuation");
  if (continuation.state !== "open" && continuation.state !== "paused" && continuation.state !== "exhausted")
    return fail("position continuation state");
  const cursor = nullableText(continuation.cursor, "position cursor");
  if ((continuation.state === "open" && !cursor) || (continuation.state === "exhausted" && cursor !== null))
    return fail("position cursor");
  const items = decodeJobs(o.items, "company positions");
  if (items.length > 12 || items.some(item => item.company.id !== companyId)) return fail("company position scope");
  return {items, continuation:{state:continuation.state, cursor}};
}
function requestPriority(value: unknown): Pick<CompanyRequest, "priority"> {
  if (value == null) return {};
  if (value !== "premium" && value !== "standard") return fail("request priority");
  return { priority: value };
}
export function decodeCompanyRequest(value: unknown): CompanyRequest {
  const o = record(value, "company request"),
    status = text(o.status, "request status");
  const companyId = nullableText(o.companyId, "published company identity");
  if (companyId !== null && (!companyId || companyId.length > 128 || /[\x00-\x1f\x7f/\\]/u.test(companyId))) {
    fail("published company identity");
  }
  if (
    ![
      "pending",
      "candidate",
      "clarification",
      "unresolved",
      "accepted",
    ].includes(status)
  )
    fail("request status");
  return {
    id: text(o.id, "request identity"),
    input: text(o.input, "request input"),
    ...optionalText(o, "inputWebsite"),
    status: status as CompanyRequest["status"],
    candidate: o.candidate == null ? null : decodeCompany(o.candidate),
    previewRevision:
      o.previewRevision == null
        ? null
        : count(o.previewRevision, "preview revision"),
    ...optionalText(o, "clarification"),
    ...requestReason(o.reason),
    ...(o.reasonAt == null ? {} : { reasonAt: date(o.reasonAt) }),
    ...optionalText(o, "message"),
    ...optionalText(o, "scope"),
    ...(o.setup == null || status !== "accepted" ? {} : {setup:decodeCompanySetup(o.setup), ...requestPriority(record(o.setup, "company setup").priority)}),
    ...(o.monitoringStartedAt == null || status !== "accepted" ? {} : {monitoringStartedAt:date(o.monitoringStartedAt)}),
    ...(o.taskId == null ? {} : { taskId: text(o.taskId, "request task") }),
    ...(o.createdAt == null ? {} : { createdAt: date(o.createdAt) }),
    ...(companyId === null ? {} : { companyId }),
    ...(o.company == null ? {} : { company: decodeCompany(o.company) }),
  };
}
export function decodeTask(value: unknown): Task {
  const o = record(value, "task"),
    status = text(o.status, "task status");
  if (
    !["pending", "running", "succeeded", "warning", "failed", "cancelled"].includes(status)
  )
    fail("task status");
  let result: TaskResult | null = null;
  if (o.result != null) {
    const r = record(o.result, "task result");
    const tags = ["search", "proposal", "request"].filter((key) => key in r);
    if (tags.length !== 1) fail("task result tag");
    result =
      "search" in r
        ? { search: decodeSearch(r.search) }
        : "proposal" in r
          ? { proposal: decodeProposal(r.proposal) }
          : { request: decodeCompanyRequest(r.request) };
  }
  // Another change of the same search ended this check: it was cancelled, or its result belongs to a past revision.
  if (status === "cancelled" || (status === "succeeded" || status === "warning") && o.result == null && o.error == null)
    return { id: text(o.id, "task identity"), kind: text(o.kind, "task kind"), status: "failed", updatedAt: date(o.updatedAt), result: null,
      error: { code: "task_superseded", message: "Your earlier check was interrupted. Submit this text when you want to try again.", retryable: true } };
  const error = o.error == null ? null : record(o.error, "task failure");
  if (
    (status === "succeeded" || status === "warning") &&
    error !== null
  )
    fail("task completion");
  if (status === "failed" && (result !== null || error === null))
    fail("task failure");
  if (
    (status === "pending" || status === "running") &&
    (result !== null || error !== null)
  )
    fail("pending task");
  return {
    id: text(o.id, "task identity"),
    kind: text(o.kind, "task kind"),
    status: status as Task["status"],
    updatedAt: date(o.updatedAt),
    result,
    error:
      error === null
        ? null
        : {
            code: text(error.code, "task error code"),
            message: text(error.message, "task error"),
            retryable: flag(error.retryable, "task retry state"),
          },
  };
}
export function decodeSearchSubmission(value: unknown): SearchSubmission {
  const o = record(value, "search submission");
  return {
    search: decodeSearch(o.search),
    ...(o.task == null ? {} : { task: decodeTask(o.task) }),
  };
}
export function decodeRequestSubmission(value: unknown): RequestSubmission {
  const o = record(value, "request submission");
  return {
    request: decodeCompanyRequest(o.request),
    ...(o.task == null ? {} : { task: decodeTask(o.task) }),
  };
}
export const decodeSearchList = (value: unknown): Search[] =>
  list(record(value).items, decodeSearch, "search list");
export const decodeRequestList = (value: unknown): CompanyRequest[] =>
  list(record(value).items, decodeCompanyRequest, "request list");

// Public catalogue pages have bounded source-owned continuation and totals over all pages.
export function decodeCompanyCataloguePage(value: unknown): CompanyCataloguePage {
  const o = record(value, 'company catalogue');
  if (!Array.isArray(o.items) || o.items.length > 50) return fail('bounded company catalogue');
  const items = list(o.items, decodeCompany, 'company catalogue');
  if (new Set(items.map(item => item.id)).size !== items.length) return fail('unique company catalogue');
  const nextCursor = o.nextCursor === null ? null : text(o.nextCursor, 'company catalogue continuation');
  if (nextCursor && (nextCursor.length > 4096 || !items.length)) return fail('bounded company catalogue continuation');
  const total = count(o.total, 'company catalogue total'), monitoring = count(o.monitoring, 'monitored company total');
  if (total < items.length) return fail('company catalogue total');
  return { items, nextCursor, total, monitoring };
}

// Account catalogue pages name their owner and view; the caller binds both to its own request.
export function decodeAccountCompanyPage(value: unknown, view: AccountCatalogueView): AccountCompanyPage {
  const o = record(value, 'account company catalogue');
  if (o.view !== view) return fail('account company catalogue view');
  const accountId = text(o.accountId, 'account company catalogue owner');
  if (!accountId || accountId.length > 128) return fail('account company catalogue owner');
  return { accountId, view, ...decodeCompanyCataloguePage(o) };
}

// Follow snapshots carry their owner and compare-and-set revision, never client identity.
export function decodeFollows(value: unknown): FollowSnapshot {
  const o = record(value, "company follows");
  const bounded = (value: unknown, label: string, maximum: number) => {
    const result = text(value, label);
    return result.length > 0 && result.length <= maximum ? result : fail(label);
  };
  const items = list(o.items, value => {
    const item = record(value, "company follow");
    return { companyId: bounded(item.companyId, "company identity", 128), followedAt: date(item.followedAt) };
  }, "company follows");
  const invalidatedSearchIds = list(o.invalidatedSearchIds, value => bounded(value, "search identity", 128), "invalidated searches");
  if (new Set(items.map(item => item.companyId)).size !== items.length || new Set(invalidatedSearchIds).size !== invalidatedSearchIds.length) fail("company follows");
  return { accountId: bounded(o.accountId, "follow owner", 128), revision: count(o.revision, "follow revision"), items, invalidatedSearchIds };
}
