import type { InterfaceLocale } from "../i18n/locales.ts";
// Public API models. Decode network data before placing it into application state.
export interface User {
  id: string;
  email: string;
}
export interface Coverage {
  state?: string;
  kind?: string;
  description?: string;
  /** When the listings last changed at the source, as the last successful ingest read it. */
  verifiedAt?: string | null;
  /** False once the listings are too old to be called live or new. */
  current?: boolean;
  /** Results are paused until the next update. */
  stale?: boolean;
  /** When `current` or `stale` changes unless the listings are updated first. */
  changesAt?: string | null;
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
export interface TermsAcceptance {
  usageVersion: string;
  locale: InterfaceLocale;
  adultAndCapable: true;
}
export interface AddressChange {
  changedAt: string;
  undoUntil: string;
}
export interface AddressChangedDetails {
  changedAt: string;
  undoUntil: string;
  closedAt: string | null;
}
export interface AccountClosedDetails {
  closedAt: string;
  deleteAt: string;
}
export type ApiErrorDetails = AddressChangedDetails | AccountClosedDetails;
export interface AddressChangeResult {
  session: Session;
  hasStripeCustomer: boolean;
}
export interface AddressUndoResult {
  session: Session;
  undone: true;
  wasClosed: boolean;
}
export type DeletionCodeTarget = 'previous' | 'current';
export interface DeletionCodeResponse {
  requested: true;
  target: DeletionCodeTarget | null;
}
export type DeleteAccountResult =
  | { closed: false }
  | { closed: true; closedAt: string; deleteAt: string };
export interface Session {
  user: User | null;
  serverTime?: string;
  expiresAt?: string | null;
  addressChange: AddressChange | null;
  visitor: { id: string; expiresAt: string } | null;
  csrfToken: string;
  access: {
    kind: string;
    fullAccess: boolean;
    /** True when a free period is the Jobseek welcome month rather than the standard free week. */
    legacy: boolean;
    billingEnabled: boolean;
    /** Null on a free account means that its access has no end. */
    until?: string | null;
    /** The plan of a running subscription. */
    plan?: BillingPlan | null;
    /** On a running subscription: no renewal follows the current period, or the one that is being billed. */
    renewalStopped?: boolean;
    /** True while a cancellation the reader asked for has not reached Stripe. The server keeps trying. */
    cancelling?: boolean;
    /** Present while the payment for the next period is being taken: the end of that period, null until it is known. */
    billedUntil?: string | null;
    /** True in a free period when a subscription exists too and waits for a payment. */
    paymentDue?: boolean;
    /** On an `expired` account: the grant that ended last. */
    ended?: 'free_period' | 'paid';
    /** True while a subscription exists that deleting the account would end, paid or not. */
    subscribed?: boolean;
    description?: string;
  };
  /**
   * Whether Plus can be bought now. Prices, plans and links to them show only then. `capabilities.billing` is
   * something else: whether a Stripe action can run at this moment.
   */
  plusOnSale: boolean;
  capabilities: Record<string, boolean>;
  authentication: {
    method: string;
    loginEnabled: boolean;
    /** Whether a sign-in code can be requested now. */
    codesEnabled: boolean;
    /** When codes are sent again after the mail limit is used up. */
    codesResumeAt: string | null;
    /**
     * How a browser shows that a person asks for a sign-in code. `required` is false where somebody has signed in before;
     * the server still asks for the check when that was with another address.
     */
    personCheck: { siteKey: string; action: string; required: boolean } | null;
    /** The code this browser has requested and not used; the address is shortened, or null for a previous-mailbox deletion code. */
    pendingCode: { purpose: 'sign_in' | 'delete_account' | 'change_address'; email: string | null; target?: 'previous'; expiresAt: string } | null;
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
export type LocalizedPlaceNames = Partial<Record<Exclude<InterfaceLocale, "en">, string>>;
export interface Place {
  id?: string | null;
  name: string | null;
  names?: LocalizedPlaceNames;
  region?: string | null;
  country?: string | null;
  countryCode?: string | null;
}
export interface JobLocation extends Place {
  workplace?: string;
}
export interface CompanyRequestPrefill {
  input: string;
  scope: string | null;
}
export interface Warning {
  code?: string;
  message: string;
  companyRequestPrefill?: CompanyRequestPrefill;
  input?: string;
  text?: string;
  places?: Place[];
  total?: number;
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
  places?: Place[];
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
  places?: Place[];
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
export type CompanyRoleSample = CompanyTooFewListings | { state: "unavailable" } | {
  state: "available";
  sampleSize: number;
  labelledSampleSize: number;
  unknownSampleSize: number;
  items: { id: string; name: string; count: number }[];
};
/** The server left out what it knows for this reader: the sample has fewer listings than `minimum`. Full access shows it. */
export interface CompanyTooFewListings { state: "too_few"; sampleSize: number; minimum: number }
export type CompanySalarySample = (CompanyTooFewListings & { reportedSampleSize: number }) | { state: "unavailable" } | {
  state: "available";
  sampleSize: number;
  reportedSampleSize: number;
  groupedSampleSize: number;
  incompleteSampleSize: number;
  unknownSampleSize: number;
  groups: { currency: string; period: string; sampleSize: number; min: number | null; max: number | null }[];
};
export type CompanyHiringFootprint = CompanyTooFewListings | {
  state: "observed" | "unknown";
  source: "geonames_place_countries_v1";
  sampleSize: number;
  knownSampleSize: number;
  unknownSampleSize: number;
  countries: { code: string; count: number }[];
};
type CompanyListingMix<Item> =
  | CompanyTooFewListings
  | { state: "unavailable" }
  | { state: "available"; sampleSize: number; labelledSampleSize: number; unknownSampleSize: number; items: Item[] };
export type CompanyExperienceMix = CompanyListingMix<{ min: number | null; max: number | null; count: number }>;
export type CompanyWorkplaceMix = CompanyListingMix<{ mode: "onsite" | "remote" | "hybrid"; count: number }>;
/** The server's call: current or pending (no report yet, no numeric fields). `freshness` says whether listings are paused. */
export type CompanyReportState = "current" | "pending";
export interface CompanyListingActivity {
  /** UTC midnight that starts the first covered day of the company's history. */
  coveredFrom: string;
  /** Exclusive end of the last day: the UTC midnight that starts the report day. */
  through: string;
  /** New listings per UTC day, oldest first, ending the day before `through`; null is a day without coverage.
   * Covers the last min(371, days from coveredFrom to through) days. */
  daily: (number | null)[];
}
/** Annual pay ranges per role, one block per currency, never converted. */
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
  /** Jobseek technology ids and names, keyed by id like hiringRoles. */
  items: { id: string; name: string; count: number }[];
};

export interface CompanyReport {
  companyId: string;
  asOf: string;
  // Current-sample fields are projected atomically; source-only reports can omit them.
  provenance?: {
    source: "jobseek_public";
    importVerifiedAt: string | null;
    importGeneration: string | null;
    sampleObservedFrom: string | null;
    sampleObservedThrough: string | null;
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
  /** Required whenever fileNumber, listingActivity, roleSalaries or skills is present. */
  reportState?: CompanyReportState;
  /** "Company file / 007": assigned once when the company enters the catalogue, stable, never reused,
   * not a list position. 1 to 999999. */
  fileNumber?: number;
  /** The source of the "Hiring over time." chart. Absent for a pending report and before the first covered day. */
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
  /** Matching companies across all pages of this view and search. */
  total: number;
  /** Public companies currently monitored across the whole catalogue. */
  monitoring: number;
}
/** The signed-in account's own catalogue rows: companies it follows or has requested. */
export type AccountCatalogueView = "followed" | "requested";
export interface AccountCompanyPage extends CompanyCataloguePage {
  accountId: string;
  view: AccountCatalogueView;
}
export interface Job {
  id: string;
  title: string;
  company: Company;
  sourceUrl: string;
  firstObserved: string;
  /** A place without a name still has its workplace. */
  locations: JobLocation[];
  employmentTypes: string[];
  salary: Salary | null;
  /** Technology names from the source, three at most; never translated. */
  skills: string[];
  isNew?: boolean;
}
export type ContinuationState =
  "open" | "pending" | "paused" | "exhausted" | "failed";
export type HiddenMatches =
  | { status: "exact" | "lower_bound"; count: number }
  | { status: "pending" | "unavailable"; count: null };
export interface ResultPage {
  /** The server's time of the read. */
  asOf?: string;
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
    /** Positions above the end of this page are not checked yet. */
    newerUnchecked?: boolean;
    pending?: number;
    failed?: number;
    insufficientEvidence?: number;
  };
  hiddenMatches: HiddenMatches;
  coverage?: Coverage;
}
export type CompanyRequestReason = "research_limit_own" | "research_limit_free" | "research_limit_free_month" | "research_limit_day" | "research_limit_month" | "research_unavailable" | "research_interrupted" | "official_website_needed" | "websites_conflict";
export interface CompanyRequest {
  id: string;
  input: string;
  /** The website a lookup of this input starts from by itself, when the input or its latest answer is one. */
  inputWebsite?: string;
  status: "pending" | "candidate" | "clarification" | "unresolved" | "accepted";
  candidate: Company | null;
  previewRevision: number | null;
  clarification?: string | null;
  message?: string;
  /** Why research ended unresolved without a model answer, or what the server asks about the links in the lead. */
  reason?: CompanyRequestReason;
  /** When that research ended. */
  reasonAt?: string;
  companyId?: string;
  company?: Company;
  taskId?: string | null;
  scope?: string;
  setup?: CompanySetup;
  /** The grant recorded when an accepted request was confirmed: "premium" for a priority request. */
  priority?: "premium" | "standard";
  monitoringStartedAt?: string;
  createdAt?: string;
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
  /** When the status last changed; for a failed task, when it failed. */
  updatedAt: string;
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
  /** The edition's editorial phrase in every interface language. */
  headlines: Readonly<Record<InterfaceLocale, string>>;
  activity: {
    current: number;
    previous: number;
    change: number;
    percentageChange: number | null;
    /** New listings per UTC day of the current week, oldest first; seven entries summing to `current`. */
    daily: readonly number[];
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

export type BillingPlan = "weekly" | "monthly";
/** What a subscriber can do with the renewal. */
export type RenewalChange = "cancel" | "resume";
/** A billing operation (`docs/account-billing.md`). A ready checkout carries its hosted Checkout URL. */
export interface BillingOperation {
  id: string;
  kind: "checkout" | "portal" | "reconcile" | "cancel_renewal" | "resume_renewal" | "terminate";
  status: "pending" | "ready" | "failed";
  url: string | null;
  retryAfterMs: number | null;
  error: { code: string; retryable: boolean } | null;
}
