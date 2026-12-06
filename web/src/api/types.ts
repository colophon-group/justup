import type { InterfaceLocale } from "../i18n/locales.ts";
// Public API models. Decode network data before placing it into application state.
export interface User {
  id: string;
  username: string;
}
export interface Coverage {
  state?: string;
  kind?: string;
  description?: string;
  verifiedAt?: string | null;
  stale?: boolean;
}
export interface SessionPolicies {
  reviewed: boolean;
  version: string | null;
  privacyUrl: string | null;
  usageUrl: string | null;
  locale: InterfaceLocale;
  reviewedLocale: InterfaceLocale | null;
  fallback: boolean;
}
export interface RegistrationAcceptance {
  usageVersion: string;
  locale: InterfaceLocale;
  adultAndCapable: true;
}
export interface Session {
  user: User | null;
  serverTime?: string;
  expiresAt?: string | null;
  visitor: { expiresAt: string } | null;
  csrfToken: string;
  access: {
    kind: string;
    fullAccess: boolean;
    /** True when a free period is the Jobseek welcome month rather than the standard free week. */
    legacy: boolean;
    billingEnabled: boolean;
    until?: string | null;
    description?: string;
  };
  capabilities: Record<string, boolean>;
  authentication: {
    method: string;
    loginEnabled: boolean;
    registrationEnabled: boolean;
    requiresInvitation: boolean;
    reason: string | null;
  };
  policies: SessionPolicies;
}
export type SearchScope = "account" | "visitor";
export interface SavedWorkspaceState {
  activeSearchId: string | null;
  drafts: Record<string, string>;
}
export interface WorkspaceSnapshot {
  revision: number;
  state: SavedWorkspaceState;
  viewed: { jobId: string; firstViewedAt: string }[];
  recoveredDrafts: { id: string; text: string; createdAt: string }[];
}
export interface Requirement {
  id?: string;
  text: string;
  handling: string;
  reason?: string;
}
export interface CompanyRequestPrefill {
  input: string;
  scope: string | null;
}
export interface Warning {
  code?: string;
  message: string;
  companyRequestPrefill?: CompanyRequestPrefill;
}
export interface FollowSnapshot {
  accountId: string;
  revision: number;
  items: { companyId: string; followedAt: string }[];
  invalidatedSearchIds: string[];
}
export interface SearchOptions {
  followedOnly: boolean;
  postingLanguages: string[];
}
export interface SearchOptionsCatalogue {
  postingLanguages: { id: string; name: string }[];
  emptySelection: "any";
  selectionOperator: "or";
  queryCombination: "intersection";
}
export interface Search {
  id: string;
  revision: number;
  query: string;
  title: string;
  status: string;
  description?: string;
  requirements: Requirement[];
  warnings: Warning[];
  options?: SearchOptions;
  draft?: { query: string; taskId: string | null; status?: string };
  proposal?: SearchProposal;
}
export interface SearchProposal {
  proposalId: string;
  searchId: string;
  expectedRevision: number;
  query: string;
  title: string;
  requirements: Requirement[];
  warnings: Warning[];
  message?: string;
}
export interface Salary {
  min: number | null;
  max: number | null;
  currency: string | null;
  period: string | null;
}
export interface Company {
  id: string;
  name: string;
  logoUrl?: string | null;
  description?: string;
  industry?: string;
  coverage?: Coverage;
  websiteUrl?: string;
  domain?: string;
  evidenceUrls?: string[];
  lastSuccessfulCheckAt?: string;
  setup?: CompanySetup;
}
export type CompanySetup =
  | { state: "queued" | "in_progress" | "blocked"; updatedAt: string | null }
  | { state: "monitoring"; updatedAt: string; verifiedAt: string; expiresAt: string };
// Public report projection. Historical analytics and private source identities stay out of hydration.
export type CompanyRoleSample = { state: "unavailable" } | {
  state: "available";
  sampleSize: number;
  labelledSampleSize: number;
  unknownSampleSize: number;
  items: { id: string; name: string; count: number }[];
};
export type CompanySalarySample = { state: "unavailable" } | {
  state: "available";
  sampleSize: number;
  reportedSampleSize: number;
  groupedSampleSize: number;
  incompleteSampleSize: number;
  unknownSampleSize: number;
  groups: { currency: string; period: string; sampleSize: number; min: number | null; max: number | null }[];
};
export interface CompanyHiringFootprint {
  state: "observed" | "unknown";
  source: "jobseek_direct_country_locations_v1";
  sampleSize: number;
  knownSampleSize: number;
  unknownSampleSize: number;
  countries: { code: string; count: number }[];
}
export interface CompanyHiringHistory {
  state: "available" | "partial" | "unavailable";
  scopeCount: number;
  points: {
    start: string;
    end: string;
    state: "complete" | "partial" | "unknown";
    newListings: number | null;
    observedListings: number;
    completeScopeCount: number;
    scopeCount: number;
  }[];
}
type CompanyListingMix<Item> =
  | { state: "unavailable" }
  | { state: "available"; sampleSize: number; labelledSampleSize: number; unknownSampleSize: number; items: Item[] };
export type CompanyExperienceMix = CompanyListingMix<{ min: number | null; max: number | null; count: number }>;
export type CompanyWorkplaceMix = CompanyListingMix<{ mode: "onsite" | "remote" | "hybrid"; count: number }>;
/** current: monitored and up to date; pending: no report yet; stale: the latest day is not covered. */
export type CompanyReportState = "current" | "pending" | "stale";
/** Chart ranges in days: 7D 7, 4W 28, 3M 90, 1Y 365. */
export type CompanyActivityRange = "7D" | "4W" | "3M" | "1Y";
export interface CompanyListingActivity {
  /** Exclusive end of the last day: the UTC midnight that starts the report day. */
  through: string;
  /** New listings per UTC day, oldest first, ending the day before `through`; null is an uncovered day. 7 to 371 days. */
  daily: (number | null)[];
  /** Ranges the series is long enough for, shortest first. */
  ranges: CompanyActivityRange[];
  /** Sum of the last 7 days; null if any of them is uncovered. */
  lastSevenDays: number | null;
  /** Sum of the 7 days before those; null if any is uncovered or missing. */
  previousSevenDays: number | null;
  /** Change against the previous 7 days, one decimal; null without a nonzero baseline. */
  percentageChange: number | null;
}
/** Annual base pay ranges per role, one block per currency, never converted. */
export type CompanyRoleSalaries = { state: "unavailable" } | {
  state: "available";
  period: "year";
  currencies: {
    currency: string;
    sampleSize: number;
    roles: { id: string; sampleSize: number; min: number; max: number }[];
  }[];
};
export type CompanySkills = { state: "unavailable" } | {
  state: "available";
  sampleSize: number;
  items: { name: string; count: number }[];
};

export interface CompanyReport {
  companyId: string;
  asOf: string;
  monitoringSince?: string | null;
  hiringHistory?: CompanyHiringHistory;
  // Current-sample fields are projected atomically; source-only reports can omit them.
  provenance?: {
    source: "jobseek_public";
    importVerifiedAt: string | null;
    importGeneration: string | null;
    sampleObservedFrom: string | null;
    sampleObservedThrough: string | null;
    history?: {
      source: "jobseek_public_coverage";
      sourceVersion: "jobseek-coverage-v1" | "jobseek-coverage-v2";
      snapshotId: string;
      asOf: string;
      generatedAt: string;
      publishedAt: string;
      sha256: string;
    };
  };
  scope?: {
    kind: "eligible_public_listing_sample";
    firstObservedFrom: string;
    firstObservedThrough: string;
    completeCompanyCoverage: false;
  };
  freshness?: { listings: "fresh" | "unavailable" };
  hiringRoles?: CompanyRoleSample;
  reportedSalaries?: CompanySalarySample;
  experienceMix?: CompanyExperienceMix;
  workplaceMix?: CompanyWorkplaceMix;
  hiringFootprint?: CompanyHiringFootprint;
  /** Required whenever listingActivity, roleSalaries or skills is present. */
  reportState?: CompanyReportState;
  /** The company's number in the catalogue ("Company file / 007"). */
  fileNumber?: number;
  /** Absent for a pending report and before 7 days of history exist. */
  listingActivity?: CompanyListingActivity;
  /** Role ids refer to hiringRoles items. */
  roleSalaries?: CompanyRoleSalaries;
  skills?: CompanySkills;
  sourceChecks: {
    state: "available" | "partial" | "unavailable";
    items: {
      publicLink: { url: string; status: "approved"; provenance: "employer-careers" | "ats-careers" | "reviewed-redirect"; approvedAt: string } | null;
      trackedSince: string;
      lastVerifiedAt: string | null;
    }[];
  };
}
export interface CompanyCataloguePage {
  items: Company[];
  nextCursor: string | null;
}
export interface Job {
  id: string;
  title: string;
  company: Company;
  sourceUrl: string;
  firstObserved: string;
  locations: { name: string; workplace?: string }[];
  employmentTypes: string[];
  salary: Salary | null;
  viewed?: boolean;
  isNew?: boolean;
}
export type ContinuationState =
  "open" | "pending" | "paused" | "exhausted" | "failed";
export type HiddenMatches =
  | { status: "exact" | "lower_bound"; count: number }
  | { status: "pending" | "unavailable"; count: null };
export interface ResultPage {
  searchId: string;
  revision: number;
  items: Job[];
  continuation: {
    state: ContinuationState;
    cursor: string | null;
    retryAfterMs: number | null;
  };
  ai: {
    status: string;
    pending?: number;
    failed?: number;
    insufficientEvidence?: number;
  };
  hiddenMatches: HiddenMatches;
  coverage?: Coverage;
}
export interface CompanyRequest {
  id: string;
  input: string;
  status: "pending" | "candidate" | "clarification" | "unresolved" | "accepted";
  candidate: Company | null;
  previewRevision: number | null;
  clarification?: string | null;
  message?: string;
  reason?: string;
  companyId?: string;
  company?: Company;
  taskId?: string | null;
  scope?: string;
  setup?: CompanySetup;
  monitoringStartedAt?: string;
}
export interface CompanyPositionsPage {
  items: Job[];
  continuation: { state: "open" | "paused" | "exhausted"; cursor: string | null };
}
export type TaskResult =
  | { search: Search }
  | { proposal: SearchProposal }
  | { request: CompanyRequest };
export interface Task {
  id: string;
  kind: string;
  status: "pending" | "running" | "succeeded" | "warning" | "failed";
  result: TaskResult | null;
  error: { code: string; message: string; retryable: boolean } | null;
}
export interface SearchSubmission {
  search: Search;
  task?: Task;
}
export interface RequestSubmission {
  request: CompanyRequest;
  task?: Task;
}

export interface HiringWireItem {
  company: { id: string; name: string; url: string };
  headline: string;
  activity: {
    current: number;
    previous: number;
    change: number;
    percentageChange: number | null;
  };
  scope: "Comparable career pages";
}
export interface HiringWireEdition {
  id: string;
  title: "Hiring Wire";
  period: { start: string; end: string; previousStart: string };
  snapshotAt: string;
  publishedAt: string;
  expiresAt: string;
  methodology: string;
  items: HiringWireItem[];
}
export type HiringWire =
  | { state: "unavailable"; edition: null }
  | { state: "published"; edition: HiringWireEdition };
