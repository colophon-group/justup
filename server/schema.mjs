// Canonical application SQLite schema: version, fingerprint, DDL loader and table classification.
// Read before changing any durable SQL name, column, constraint, index or trigger.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

// Bump version and sha256 together on every schema change so parallel schema PRs conflict in git.
export const SCHEMA = Object.freeze({ version: 27, sha256: '2fda8ce6dde7149f430ee43d555fdda0793997512050b30b36e4a9ce92fc2e18' });
export const SCHEMA_VERSION = SCHEMA.version;

const SCHEMA_SQL = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
const SEARCH_REBUILD_TABLES = Object.freeze(['justup_job_feed', 'justup_value_sets', 'justup_value_set_members', 'justup_job_titles']);
const TRANSIENT_SEARCH_RE = new RegExp(`^(?:${SEARCH_REBUILD_TABLES.join('|')})_(?:next|old)$`, 'u');

// The same text for the same structure: no comments, quoted names bare, no spaces around ( ) and ,. Values in single quotes stay.
export const normalizedSql = (sql) => sql
  .replace(/'(?:[^']|'')*'|--[^\n]*|\/\*[\s\S]*?\*\//gu, (part) => part[0] === "'" ? part : ' ')
  .replace(/'(?:[^']|'')*'|"([^"]*)"|\s*([(),])\s*|\s+/gu, (part, name, mark) => part[0] === "'" ? part : name ?? mark ?? ' ')
  .trim();

const STATEMENTS = (() => {
  const byName = new Map();
  const clean = SCHEMA_SQL.replace(/'(?:[^']|'')*'|--[^\n]*|\/\*[\s\S]*?\*\//gu, (part) => part[0] === "'" ? part : ' ');
  for (const match of clean.matchAll(/CREATE\s+(?:VIRTUAL\s+TABLE|TABLE|UNIQUE\s+INDEX|INDEX)\s+([A-Za-z_][A-Za-z0-9_]*)\b(?:[^';]|'(?:[^']|'')*')*;/gu)) {
    byName.set(match[1], match[0].trim());
  }
  return byName;
})();

/** Canonical DDL statement for a table or index declared in schema.sql. */
export function tableText(name) {
  const sql = STATEMENTS.get(name);
  if (!sql) throw new Error(`Unknown schema object: ${name}`);
  return sql;
}

/** SHA-256 fingerprint over the sorted normalised DDL in sqlite_schema, ignoring SQLite internals, FTS5 shadow tables and in-flight search rebuild tables. */
export function schemaFingerprint(db) {
  const shadows = new Set(db.prepare('PRAGMA table_list').all().filter((row) => row.type === 'shadow').map((row) => row.name));
  const statements = db.prepare("SELECT name, tbl_name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL").all()
    .filter((row) => !shadows.has(row.name) && !shadows.has(row.tbl_name) && !TRANSIENT_SEARCH_RE.test(row.name) && !TRANSIENT_SEARCH_RE.test(row.tbl_name))
    .map((row) => normalizedSql(row.sql))
    .sort();
  return createHash('sha256').update(statements.join('\n')).digest('hex');
}

/** Applies the consolidated schema and stamps PRAGMA user_version on a fresh database. */
export function applySchema(db) {
  const own = !db.isTransaction;
  if (own) db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(SCHEMA_SQL);
    db.exec(`PRAGMA user_version = ${SCHEMA.version}`);
    if (own) db.exec('COMMIT');
  } catch (error) {
    if (own) db.exec('ROLLBACK');
    throw error;
  }
}

/** Refuses a database whose user_version or normalised DDL fingerprint differs from this release. */
export function checkSchema(db) {
  const version = db.prepare('PRAGMA user_version').get().user_version;
  if (version !== SCHEMA.version) throw Object.assign(new Error('The application database was refused: database_other_release.'), { code: 'database_other_release' });
  if (schemaFingerprint(db) !== SCHEMA.sha256) throw Object.assign(new Error('The application database was refused: database_wrong_schema.'), { code: 'database_wrong_schema' });
  return version;
}
export const assertCurrentSchema = checkSchema;

// Classification of every table in schema.sql: whether it holds personal data,
// whether single records can be deleted alone (and under which deletion-journal kind),
// and why non-personal or exception tables exist and expire.
export const TABLES = Object.freeze({
  // store.mjs
  justup_ingest_runs: { person: null, alone: null, why: 'public ingest run log; pruned after 30 days' },
  justup_ingest_writer: { person: null, alone: null, why: 'single-row active ingest sweep token' },
  justup_jobs: { person: null, alone: null, why: 'public imported postings' },
  justup_companies: { person: null, alone: null, why: 'public imported companies' },
  // job-search.mjs
  justup_job_feed: { person: null, alone: null, why: 'public search projection of listed postings' },
  justup_value_sets: { person: null, alone: null, why: 'public distinct filter value lists of listed postings' },
  justup_value_set_members: { person: null, alone: null, why: 'public filter value membership index' },
  justup_job_titles: { person: null, alone: null, why: 'public FTS5 title index of listed postings' },
  justup_search_rules: { person: null, alone: null, why: 'single-row search index rules version and rebuild state' },
  // removals.mjs
  justup_removals: { person: null, alone: null, why: 'public posting, company and address takedown list; kept permanently' },
  // company-identities.mjs
  justup_company_aliases: { person: null, alone: null, why: 'public verified source company domain metadata and aliases' },
  // catalogue.mjs
  justup_catalogue: { person: null, alone: null, why: 'public sorted company catalogue projection' },
  // requested-companies.mjs
  justup_requested_companies: { person: null, alone: null, why: 'shared requested company entry; unpublished rows removed with last request via withdraw' },
  justup_requested_company_handles: { person: null, alone: null, why: 'opaque requester handle without owner column; removed with request via withdraw' },
  // company-progress.mjs
  justup_company_setups: { person: null, alone: null, why: 'public shared company setup progress' },
  // company-monitoring.mjs
  justup_company_monitoring: { person: null, alone: null, why: 'public company career-board monitoring receipts' },
  // owners
  justup_owners: { person: 'owner', alone: null, why: 'parent row of every account, visitor and the fixed Hiring Wire owner' },
  // auth.mjs
  auth_accounts: { person: 'account', alone: 'account', why: 'account identity; cascade from justup_owners, deleted on request' },
  auth_sessions: { person: 'account', alone: null, why: 'cascade from auth_accounts' },
  // terms-acceptance.mjs
  auth_terms_acceptances: { person: 'account', alone: null, why: 'cascade from auth_accounts' },
  // address change & opening-mail.mjs
  auth_address_changes: { person: 'account', alone: null, why: 'cascade from auth_accounts; expires after 14 days' },
  justup_account_mails: { person: 'account', alone: null, why: 'cascade from auth_accounts' },
  // sign-in-codes.mjs
  justup_sign_in_challenges: { person: 'address', alone: null, rule: 'address', why: 'cleared by address on account deletion and cascade from auth_accounts; expires after 10 minutes' },
  justup_sign_in_mail_usage: { person: null, alone: null, why: 'aggregate mail send counts by day and month' },
  justup_sign_in_unused: { person: null, alone: null, why: 'aggregate daily count of unused sign-in codes' },
  justup_sign_in_delivery: { person: null, alone: null, why: 'single-row mail delivery limits and quota state' },
  justup_sign_in_day_usage: { person: null, alone: null, why: 'keyed daily hash of network or mailbox without account; pruned next UTC day' },
  // entitlements.mjs
  access_free_periods: { person: 'account', alone: null, why: 'cascade from auth_accounts' },
  access_subscriptions: { person: 'account', alone: null, why: 'cascade from auth_accounts' },
  access_billing_events: { person: 'account', alone: null, why: 'cascade from auth_accounts' },
  // free-week.mjs
  access_free_week_uses: { person: null, alone: null, why: 'keyed mailbox hash without account; retained 365 days after end on purpose' },
  // plus-sales.mjs
  justup_plus_opening: { person: null, alone: null, why: 'single-row Plus sale opening schedule' },
  // stripe-billing.mjs
  justup_billing_accounts: { person: 'account', alone: null, rule: 'billing', why: 'billing rule; deleted after Stripe termination proof (RESTRICT)' },
  justup_billing_operations: { person: 'account', alone: null, rule: 'billing', why: 'billing rule; deleted after Stripe termination proof (RESTRICT)' },
  justup_billing_charges: { person: 'account', alone: null, rule: 'billing', why: 'billing rule (RESTRICT); orphan dispute rows pruned by age' },
  justup_billing_restore: { person: null, alone: null, why: 'single-row post-restore Stripe reconciliation state' },
  justup_billing_unknown_customers: { person: null, alone: null, why: 'unmatched Stripe customer_id without account; pruned 30 days after last report' },
  justup_billing_scope: { person: null, alone: null, why: 'single-row Stripe merchant account (stripe_account_id) and mode guard' },
  // visitor.mjs
  justup_visitors: { person: 'visitor', alone: null, why: 'temporary visitor identity; deleted on expiry or eviction' },
  justup_retired_visitor_tokens: { person: null, alone: null, why: 'hash of spent visitor cookie without owner; pruned after expiry' },
  justup_workspaces: { person: 'owner', alone: null, why: 'deleted with owner' },
  justup_recovered_drafts: { person: 'owner', alone: 'recovered_draft', why: 'deleted alone or with owner' },
  justup_viewed: { person: 'owner', alone: null, why: 'deleted with owner' },
  // intent.mjs
  justup_searches: { person: 'owner', alone: 'search', why: 'deleted alone or with owner' },
  justup_search_submissions: { person: 'owner', alone: null, why: 'deleted with search or owner' },
  justup_search_proposals: { person: 'owner', alone: null, why: 'deleted with search or owner' },
  justup_intent_cache: { person: 'owner', alone: null, why: 'deleted with first owner; expires after 10 minutes' },
  // reading-preferences.mjs
  justup_company_follows: { person: 'owner', alone: null, why: 'deleted with owner' },
  justup_follow_revisions: { person: 'owner', alone: null, why: 'deleted with owner' },
  justup_preferences: { person: 'owner', alone: null, why: 'deleted with owner' },
  justup_search_options: { person: 'owner', alone: null, why: 'deleted with search or owner' },
  // match-verdicts.mjs & matching.mjs
  justup_match_conditions: { person: null, alone: null, why: 'shared condition hashes without owner; pruned when unlinked' },
  justup_match_decisions: { person: null, alone: null, why: 'shared classifier verdicts without owner; pruned on expiry or when unlinked' },
  justup_match_links: { person: 'owner', alone: null, why: 'deleted with search or owner' },
  justup_match_work: { person: 'owner', alone: null, why: 'deleted with search or owner' },
  // companies.mjs
  justup_company_requests: { person: 'owner', alone: 'company_request', rule: 'company_request', why: 'deleted alone or with owner via withdraw rule (RESTRICT)' },
  justup_company_request_keys: { person: 'owner', alone: null, why: 'cascade from justup_owners' },
  justup_company_evidence: { person: 'owner', alone: null, why: 'cascade from justup_company_requests' },
  justup_company_request_tasks: { person: 'owner', alone: null, why: 'cascade from justup_company_requests' },
  justup_company_request_deletions: { person: 'owner', alone: null, why: 'cascade from justup_owners; pruned after 24 hours' },
  justup_company_host_asks: { person: 'owner', alone: null, why: 'cascade from justup_owners; pruned after 1 hour' },
  // tasks.mjs
  justup_tasks: { person: 'owner', alone: null, why: 'cascade from justup_owners; terminal receipts pruned after 30 days' },
  justup_task_turn: { person: null, alone: null, why: 'queue lane round-robin cursor' },
  // spend-ledger.mjs
  justup_model_spend: { person: 'owner', alone: null, why: 'owner rows cascade from justup_owners; app, share and mailbox rows (owner_id IS NULL) intentionally survive deletion until pruned after 40 days or 00:00 UTC' },
  justup_model_spend_reservations: { person: 'owner', alone: null, why: 'owner_id set to NULL on deletion (ON DELETE SET NULL); settled rows removed' },
  justup_model_spend_halts: { person: null, alone: null, why: 'operator-controlled paid provider halts' },
  // product-records.mjs
  justup_journey_events: { person: 'owner', alone: null, why: 'deleted with owner; pruned after 7 days' },
  justup_model_executions: { person: 'owner', alone: null, why: 'deleted with owner; pruned after 7 days' },
  // evaluation-records.mjs
  justup_evaluation_cases: { person: null, alone: null, why: 'operator-reviewed synthetic or redacted evaluation cases; pruned after 180 days' },
  justup_evaluation_candidates: { person: 'owner', alone: null, why: 'deleted with owner; pruned after 7 days' },
  // hiring-wire.mjs & hiring-wire-integration.mjs
  hiring_wire_editions: { person: null, alone: null, why: 'public weekly Hiring Wire editions' },
  hiring_wire_executions: { person: null, alone: null, why: 'public Hiring Wire editorial execution records' },
  hiring_wire_schedule: { person: null, alone: null, why: 'public Hiring Wire weekly schedule; pruned after 52 weeks' },
  // processing-admission.mjs
  justup_processing_admission: { person: null, alone: null, why: 'single-row API processing admission proof' },
  // deletion-journal.mjs
  justup_deletion_journal: { person: null, alone: null, why: 'single-row journal sync note holding last deleted ID; replaced by next deletion' },
});
