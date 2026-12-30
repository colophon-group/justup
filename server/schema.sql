-- Canonical Justup application SQLite schema.
-- Plain SQL only: no interpolation, no IF NOT EXISTS, no growing-list CHECKs.
-- Every table, index, trigger and virtual table of the database is declared here, grouped by owner module.

-- store.mjs

CREATE TABLE justup_ingest_runs (
  id INTEGER PRIMARY KEY,
  generation TEXT UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('succeeded','failed')),
  started_at INTEGER NOT NULL,
  finished_at INTEGER NOT NULL,
  newest_source_at INTEGER,
  found INTEGER,
  seen INTEGER NOT NULL DEFAULT 0,
  new INTEGER NOT NULL DEFAULT 0,
  updated INTEGER NOT NULL DEFAULT 0,
  closed INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  -- Companies without a known official host whose lookup failed; the next run asks again.
  companies_unread INTEGER NOT NULL DEFAULT 0,
  -- Distinct place IDs of the run that the table of places does not have.
  unknown_places INTEGER NOT NULL DEFAULT 0,
  -- How long the source's search took to answer, in milliseconds.
  answer_ms_median INTEGER,
  answer_ms_max INTEGER,
  -- 1 for a run whose large loss an operator accepted. Runs before it no longer count for the loss of a day.
  drop_accepted INTEGER NOT NULL DEFAULT 0 CHECK (drop_accepted IN (0,1)),
  -- 1 for the run that filled an empty store: its postings were there from the start, not new that day.
  baseline INTEGER NOT NULL DEFAULT 0 CHECK (baseline IN (0,1)),
  -- How many of its postings no longer count for the loss of a day: a later sweep deleted them by age.
  expired INTEGER NOT NULL DEFAULT 0,
  -- Postings the source sent and an operator had removed.
  removed INTEGER NOT NULL DEFAULT 0,
  CHECK ((status = 'succeeded') = (generation IS NOT NULL AND error IS NULL))
) STRICT;

CREATE INDEX justup_ingest_runs_succeeded ON justup_ingest_runs(id) WHERE status = 'succeeded';

-- The sweep that is writing. A later one takes over, and the earlier one stops at its next step.
CREATE TABLE justup_ingest_writer (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  token TEXT NOT NULL
) STRICT;

CREATE TABLE justup_jobs (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  first_seen_at INTEGER NOT NULL,
  active INTEGER NOT NULL CHECK (active IN (0,1)),
  reserved INTEGER NOT NULL CHECK (reserved IN (0,1)),
  -- 1 while the last sweep that wrote returned the posting; only such a job is shown.
  listed INTEGER NOT NULL CHECK (listed IN (0,1)),
  closed_observed_at INTEGER,
  -- When Justup first listed the posting: finished_at of that run.
  first_listed_at INTEGER NOT NULL,
  data_json TEXT NOT NULL,
  CHECK (listed = 0 OR (active = 1 AND reserved = 0))
) STRICT;

CREATE INDEX justup_jobs_order ON justup_jobs(first_seen_at DESC, id);
CREATE INDEX justup_jobs_listed ON justup_jobs(first_seen_at DESC, id) WHERE listed = 1;
CREATE INDEX justup_jobs_company ON justup_jobs(company_id, first_seen_at DESC, id);

CREATE TABLE justup_companies (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT,
  newest_posting_at INTEGER NOT NULL
) STRICT;

-- job-search.mjs

-- One narrow row for each listed posting, stored in feed order.
CREATE TABLE justup_job_feed (
  first_seen_at INTEGER NOT NULL,
  id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  company_id TEXT NOT NULL,
  location_set INTEGER NOT NULL,
  language_set INTEGER NOT NULL,
  workplace_set INTEGER NOT NULL,
  employment_set INTEGER NOT NULL,
  seniority_set INTEGER NOT NULL,
  title_fold TEXT NOT NULL,
  evidence_key TEXT NOT NULL,
  PRIMARY KEY (first_seen_at DESC, id)
) STRICT, WITHOUT ROWID;

-- One row for each distinct list of values some listed posting carries.
CREATE TABLE justup_value_sets (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,
  values_json TEXT NOT NULL,
  name TEXT,
  UNIQUE (kind, values_json)
) STRICT;

-- Every filter value that matches a set; observed is 0 for a value no posting of the set carries itself.
CREATE TABLE justup_value_set_members (
  kind TEXT NOT NULL,
  value TEXT NOT NULL,
  set_id INTEGER NOT NULL REFERENCES justup_value_sets(id) ON DELETE CASCADE,
  observed INTEGER NOT NULL CHECK (observed IN (0,1)),
  PRIMARY KEY (kind, value, set_id)
) STRICT, WITHOUT ROWID;

CREATE INDEX justup_value_set_members_set ON justup_value_set_members(set_id);

CREATE VIRTUAL TABLE justup_job_titles USING fts5(title, content='', contentless_delete=1, tokenize='trigram case_sensitive 1');

CREATE TABLE justup_search_rules (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  version TEXT NOT NULL,
  building TEXT,
  merged_on INTEGER
) STRICT;

-- removals.mjs

CREATE TABLE justup_removals (
  kind TEXT NOT NULL CHECK (kind IN ('posting','company','address')),
  id TEXT NOT NULL,
  removed_at INTEGER NOT NULL,
  PRIMARY KEY (kind, id)
) STRICT, WITHOUT ROWID;

-- company-identities.mjs

CREATE TABLE justup_company_aliases (
  source_company_id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  official_domain TEXT NOT NULL,
  verified_at INTEGER NOT NULL
) STRICT;

CREATE INDEX justup_company_aliases_domain ON justup_company_aliases(official_domain);
CREATE INDEX justup_company_aliases_public ON justup_company_aliases(company_id);

-- catalogue.mjs

CREATE TABLE justup_catalogue (
  position INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  name_fold TEXT NOT NULL,
  hosts TEXT NOT NULL
) STRICT;

CREATE INDEX justup_catalogue_name ON justup_catalogue(name_fold);

-- requested-companies.mjs

CREATE TABLE justup_requested_companies (
  id TEXT PRIMARY KEY,
  domain TEXT NOT NULL,
  data_json TEXT NOT NULL,
  catalogue_id TEXT,
  published_at INTEGER,
  CHECK ((catalogue_id IS NULL) = (published_at IS NULL))
) STRICT;

CREATE INDEX justup_requested_companies_domain ON justup_requested_companies(domain);
CREATE INDEX justup_requested_companies_catalogue ON justup_requested_companies(catalogue_id);

CREATE TABLE justup_requested_company_handles (
  handle TEXT PRIMARY KEY,
  company_id TEXT NOT NULL
) STRICT;

CREATE INDEX justup_requested_company_handles_company ON justup_requested_company_handles(company_id);

-- company-progress.mjs

CREATE TABLE justup_company_setups (
  company_id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  state TEXT NOT NULL CHECK (state IN ('queued','in_progress','blocked')),
  reason TEXT NOT NULL CHECK (reason IN ('operator_handoff_pending','source_validation_pending','source_evidence_unavailable')),
  next_action TEXT NOT NULL CHECK (next_action IN ('await_setup','await_validation','retry_later')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

-- company-monitoring.mjs

CREATE TABLE justup_company_monitoring (
  board_id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  source_company_id TEXT NOT NULL,
  scope_revision TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  observed_at INTEGER NOT NULL,
  verified_at INTEGER,
  expires_at INTEGER,
  CHECK ((verified_at IS NULL AND expires_at IS NULL)
    OR (verified_at IS NOT NULL AND expires_at IS NOT NULL AND verified_at <= observed_at AND observed_at < expires_at))
) STRICT;

CREATE INDEX justup_company_monitoring_company ON justup_company_monitoring(company_id);

-- owners

CREATE TABLE justup_owners (
  id TEXT PRIMARY KEY
) STRICT;

INSERT INTO justup_owners (id) VALUES ('__hiring_wire__');

-- auth.mjs

CREATE TABLE auth_accounts (
  id TEXT PRIMARY KEY REFERENCES justup_owners(id) ON DELETE CASCADE,
  email TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  browser_secret BLOB NOT NULL DEFAULT (randomblob(16)),
  browsers_known_from INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE TABLE auth_sessions (
  token_hash BLOB PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES auth_accounts(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;

CREATE INDEX auth_sessions_account ON auth_sessions(account_id);
CREATE INDEX auth_sessions_expiry ON auth_sessions(expires_at);

-- terms-acceptance.mjs

CREATE TABLE auth_terms_acceptances (
  account_id TEXT NOT NULL REFERENCES auth_accounts(id) ON DELETE CASCADE,
  accepted_at INTEGER NOT NULL,
  usage_version TEXT NOT NULL CHECK (length(usage_version) BETWEEN 1 AND 100),
  locale TEXT NOT NULL,
  reviewed_locale TEXT NOT NULL,
  adult_and_capable INTEGER NOT NULL CHECK (adult_and_capable = 1),
  policy_scope_json TEXT NOT NULL CHECK (length(policy_scope_json) <= 4096),
  PRIMARY KEY (account_id, usage_version)
) STRICT;

-- address change & opening-mail.mjs

CREATE TABLE auth_address_changes (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL UNIQUE REFERENCES auth_accounts(id) ON DELETE CASCADE,
  old_email TEXT NOT NULL UNIQUE,
  changed_at INTEGER NOT NULL,
  undo_until INTEGER NOT NULL,
  closed_at INTEGER
) STRICT;

CREATE TABLE justup_account_mails (
  mail_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES auth_accounts(id) ON DELETE CASCADE,
  email TEXT,
  kind TEXT NOT NULL,
  locale TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  about_at INTEGER,
  sent_at INTEGER
) STRICT;

CREATE INDEX justup_account_mails_account ON justup_account_mails(account_id);

-- sign-in-codes.mjs

CREATE TABLE justup_sign_in_challenges (
  token_hash TEXT PRIMARY KEY,
  mail_id TEXT NOT NULL UNIQUE,
  purpose TEXT NOT NULL CHECK (purpose IN ('sign_in','delete_account','change_address')),
  account_id TEXT REFERENCES auth_accounts(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  locale TEXT NOT NULL,
  acceptance_json TEXT,
  state TEXT NOT NULL CHECK (state IN ('queued','sending','sent','failed')),
  code_hash BLOB,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;

CREATE INDEX justup_sign_in_challenges_state ON justup_sign_in_challenges(state, created_at);
CREATE INDEX justup_sign_in_challenges_account ON justup_sign_in_challenges(account_id);
CREATE INDEX justup_sign_in_challenges_email ON justup_sign_in_challenges(email);

CREATE TABLE justup_sign_in_mail_usage (
  period TEXT PRIMARY KEY,
  sends INTEGER NOT NULL
) STRICT;

CREATE TABLE justup_sign_in_unused (
  day TEXT PRIMARY KEY,
  codes INTEGER NOT NULL
) STRICT;

CREATE TABLE justup_sign_in_delivery (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  key_sha256 TEXT NOT NULL,
  daily INTEGER NOT NULL,
  monthly INTEGER NOT NULL,
  quota TEXT,
  quota_until INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE TABLE justup_sign_in_day_usage (
  day TEXT NOT NULL,
  subject_hash BLOB NOT NULL,
  requests INTEGER NOT NULL,
  PRIMARY KEY (day, subject_hash)
) STRICT;

-- entitlements.mjs

CREATE TABLE access_free_periods (
  account_id TEXT PRIMARY KEY REFERENCES auth_accounts(id) ON DELETE CASCADE,
  started_at INTEGER NOT NULL,
  ends_at INTEGER NOT NULL CHECK (ends_at > started_at)
) STRICT;

CREATE TABLE access_subscriptions (
  subscription_hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES auth_accounts(id) ON DELETE CASCADE,
  state_version INTEGER NOT NULL CHECK (state_version > 0),
  status TEXT NOT NULL CHECK (status IN ('unknown','active','cancelled','past_due','ended')),
  plan TEXT CHECK (plan IN ('weekly','monthly')),
  paid_through_at INTEGER,
  reconcile_pending INTEGER NOT NULL CHECK (reconcile_pending IN (0,1))
) STRICT;

CREATE INDEX access_subscriptions_account ON access_subscriptions(account_id);

CREATE TABLE access_billing_events (
  event_hash TEXT PRIMARY KEY,
  canonical_hash TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES auth_accounts(id) ON DELETE CASCADE,
  subscription_hash TEXT NOT NULL,
  applied_version INTEGER NOT NULL,
  received_at INTEGER NOT NULL
) STRICT;

CREATE INDEX access_billing_events_account ON access_billing_events(account_id);

-- free-week.mjs

CREATE TABLE access_free_week_uses (
  address_hash BLOB PRIMARY KEY CHECK (length(address_hash) = 32),
  key_id TEXT NOT NULL,
  ends_at INTEGER NOT NULL
) STRICT, WITHOUT ROWID;

-- plus-sales.mjs

CREATE TABLE justup_plus_opening (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  opens_at INTEGER NOT NULL,
  on_sale INTEGER NOT NULL CHECK (on_sale IN (0,1)),
  selling INTEGER NOT NULL DEFAULT 0 CHECK (selling IN (0,1)),
  mail_held INTEGER NOT NULL DEFAULT 0 CHECK (mail_held IN (0,1))
) STRICT;

-- stripe-billing.mjs

CREATE TABLE justup_billing_accounts (
  account_id TEXT PRIMARY KEY REFERENCES auth_accounts(id) ON DELETE RESTRICT,
  billing_reference TEXT NOT NULL UNIQUE,
  customer_id TEXT UNIQUE,
  subscription_id TEXT UNIQUE,
  settled_invoice_id TEXT,
  locale TEXT NOT NULL,
  policy_key TEXT NOT NULL,
  closing_revision INTEGER NOT NULL DEFAULT 0,
  termination_revision INTEGER,
  termination_verified_at INTEGER,
  current_checkout_operation_id TEXT,
  next_check_at INTEGER,
  check_failures INTEGER NOT NULL DEFAULT 0,
  period_ends_at INTEGER,
  renewal_stopped INTEGER NOT NULL DEFAULT 0,
  cancel_requested INTEGER NOT NULL DEFAULT 0,
  cancel_subscription_id TEXT
) STRICT;

CREATE INDEX justup_billing_accounts_check ON justup_billing_accounts(next_check_at);

CREATE TABLE justup_billing_operations (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES auth_accounts(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL,
  request_key TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  plan TEXT,
  locale TEXT NOT NULL,
  policy_key TEXT NOT NULL,
  session_hash TEXT,
  configuration_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER,
  status TEXT NOT NULL,
  resource_kind TEXT,
  resource_id TEXT,
  url TEXT,
  error_code TEXT,
  task_id TEXT,
  attempt INTEGER NOT NULL DEFAULT 0,
  UNIQUE (account_id, kind, request_key)
) STRICT;

CREATE TABLE justup_billing_charges (
  charge_id TEXT PRIMARY KEY,
  account_id TEXT REFERENCES auth_accounts(id) ON DELETE RESTRICT,
  subscription_id TEXT,
  recorded_at INTEGER NOT NULL,
  read_at INTEGER NOT NULL,
  dispute_reported INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE INDEX justup_billing_charges_account ON justup_billing_charges(account_id);

CREATE TABLE justup_billing_restore (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  state TEXT NOT NULL CHECK (state IN ('pending','checked','skipped')),
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE justup_billing_unknown_customers (
  customer_id TEXT PRIMARY KEY,
  reported_at INTEGER NOT NULL
) STRICT;

CREATE TABLE justup_billing_scope (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  mode TEXT NOT NULL CHECK (mode IN ('test','live')),
  stripe_account_id TEXT NOT NULL
) STRICT;

-- visitor.mjs

CREATE TABLE justup_visitors (
  id TEXT PRIMARY KEY REFERENCES justup_owners(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  submissions INTEGER NOT NULL DEFAULT 0,
  handed_to TEXT,
  handed_at INTEGER,
  interface_locale TEXT NOT NULL DEFAULT 'en'
) STRICT;

CREATE INDEX justup_visitors_expiry ON justup_visitors(expires_at);
CREATE INDEX justup_visitors_handed_to ON justup_visitors(handed_to) WHERE handed_to IS NOT NULL;

CREATE TABLE justup_retired_visitor_tokens (
  token_hash TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
) STRICT;

CREATE INDEX justup_retired_visitor_tokens_expiry ON justup_retired_visitor_tokens(expires_at);

CREATE TABLE justup_workspaces (
  owner_id TEXT PRIMARY KEY REFERENCES justup_owners(id) ON DELETE CASCADE,
  state_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE TABLE justup_recovered_drafts (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES justup_owners(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;

CREATE INDEX justup_recovered_drafts_owner ON justup_recovered_drafts(owner_id);

CREATE TABLE justup_viewed (
  owner_id TEXT NOT NULL REFERENCES justup_owners(id) ON DELETE CASCADE,
  job_id TEXT NOT NULL,
  first_viewed_at INTEGER NOT NULL,
  PRIMARY KEY (owner_id, job_id)
) STRICT;

-- intent.mjs

CREATE TABLE justup_searches (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES justup_owners(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL DEFAULT 0,
  accepted_json TEXT,
  draft_json TEXT,
  task_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (owner_id, id)
) STRICT;

CREATE TABLE justup_search_submissions (
  owner_id TEXT NOT NULL,
  request_key TEXT NOT NULL,
  search_id TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  task_id TEXT NOT NULL,
  PRIMARY KEY (owner_id, request_key),
  FOREIGN KEY (owner_id, search_id) REFERENCES justup_searches(owner_id, id) ON UPDATE CASCADE ON DELETE CASCADE
) STRICT;

CREATE INDEX justup_search_submissions_search ON justup_search_submissions(owner_id, search_id);

CREATE TABLE justup_search_proposals (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  search_id TEXT NOT NULL,
  expected_revision INTEGER NOT NULL,
  task_id TEXT NOT NULL,
  proposal_json TEXT NOT NULL,
  FOREIGN KEY (owner_id, search_id) REFERENCES justup_searches(owner_id, id) ON UPDATE CASCADE ON DELETE CASCADE
) STRICT;

CREATE INDEX justup_search_proposals_owner ON justup_search_proposals(owner_id, search_id);

CREATE TABLE justup_intent_cache (
  key TEXT PRIMARY KEY,
  output_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  first_owner_id TEXT NOT NULL REFERENCES justup_owners(id) ON DELETE CASCADE
) STRICT;

CREATE INDEX justup_intent_cache_owner ON justup_intent_cache(first_owner_id);

-- reading-preferences.mjs

CREATE TABLE justup_company_follows (
  owner_id TEXT NOT NULL REFERENCES justup_owners(id) ON DELETE CASCADE,
  company_id TEXT NOT NULL,
  followed INTEGER NOT NULL CHECK (followed IN (0,1)),
  followed_at INTEGER NOT NULL,
  PRIMARY KEY (owner_id, company_id)
) STRICT;

CREATE TABLE justup_follow_revisions (
  owner_id TEXT PRIMARY KEY REFERENCES justup_owners(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL
) STRICT;

CREATE TABLE justup_preferences (
  owner_id TEXT PRIMARY KEY REFERENCES justup_owners(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  interface_locale TEXT
) STRICT;

CREATE TABLE justup_search_options (
  owner_id TEXT NOT NULL,
  search_id TEXT NOT NULL,
  options_json TEXT NOT NULL,
  PRIMARY KEY (owner_id, search_id),
  FOREIGN KEY (owner_id, search_id) REFERENCES justup_searches(owner_id, id) ON UPDATE CASCADE ON DELETE CASCADE
) STRICT;

-- match-verdicts.mjs & matching.mjs

-- One number for each condition and classifier version, never reused. No owner here.
CREATE TABLE justup_match_conditions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  hash TEXT NOT NULL UNIQUE,
  changes INTEGER NOT NULL DEFAULT 0,
  removals INTEGER NOT NULL DEFAULT 0
) STRICT;

-- Stored in feed order, so a walk down the feed reads neighbouring verdicts.
CREATE TABLE justup_match_decisions (
  condition_id INTEGER NOT NULL,
  first_seen_at INTEGER NOT NULL,
  job_id TEXT NOT NULL,
  evidence_key TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('accepted','rejected','insufficient_evidence')),
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (condition_id, first_seen_at DESC, job_id)
) STRICT, WITHOUT ROWID;

CREATE INDEX justup_match_decisions_shown ON justup_match_decisions(condition_id, decision, first_seen_at DESC, job_id) WHERE decision <> 'rejected';
CREATE INDEX justup_match_decisions_expiry ON justup_match_decisions(expires_at);

-- Which searches use a condition. Verdicts of a condition without a link are deleted.
CREATE TABLE justup_match_links (
  owner_id TEXT NOT NULL,
  search_id TEXT NOT NULL,
  condition_id INTEGER NOT NULL,
  used_at INTEGER NOT NULL,
  PRIMARY KEY (owner_id, search_id, condition_id),
  FOREIGN KEY (owner_id, search_id) REFERENCES justup_searches(owner_id, id) ON UPDATE CASCADE ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

CREATE INDEX justup_match_links_condition ON justup_match_links(condition_id);

-- Scheduling only. Losing a row costs nothing but a restart from the newest posting.
CREATE TABLE justup_match_work (
  owner_id TEXT NOT NULL,
  search_id TEXT NOT NULL,
  cohort TEXT NOT NULL CHECK (cohort IN ('visible','hidden')),
  revision INTEGER NOT NULL,
  condition_id INTEGER NOT NULL,
  generation TEXT NOT NULL,
  delivered_at INTEGER,
  delivered_id TEXT,
  read_at INTEGER NOT NULL,
  task_id TEXT,
  pause_code TEXT,
  retry_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (owner_id, search_id, cohort),
  FOREIGN KEY (owner_id, search_id) REFERENCES justup_searches(owner_id, id) ON UPDATE CASCADE ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

-- companies.mjs

CREATE TABLE justup_company_requests (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES justup_owners(id) ON DELETE RESTRICT,
  input_text TEXT NOT NULL,
  domain TEXT,
  career_url TEXT,
  scope TEXT,
  fingerprint TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','candidate','clarification','unresolved','accepted')),
  candidate_json TEXT,
  preview_revision INTEGER NOT NULL,
  clarification TEXT,
  task_id TEXT,
  created_at INTEGER NOT NULL,
  accept_key TEXT,
  acceptance_priority TEXT NOT NULL DEFAULT 'standard' CHECK (acceptance_priority IN ('premium','standard')),
  monitoring_boards_json TEXT,
  monitoring_started_at INTEGER,
  reason TEXT,
  UNIQUE (owner_id, fingerprint),
  UNIQUE (owner_id, id)
) STRICT;

CREATE TABLE justup_company_request_keys (
  owner_id TEXT NOT NULL REFERENCES justup_owners(id) ON DELETE CASCADE,
  request_key TEXT NOT NULL,
  input_json TEXT NOT NULL,
  request_id TEXT NOT NULL,
  PRIMARY KEY (owner_id, request_key)
) STRICT;

CREATE TABLE justup_company_evidence (
  request_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  preview_revision INTEGER NOT NULL,
  provenance_json TEXT NOT NULL,
  FOREIGN KEY (owner_id, request_id) REFERENCES justup_company_requests(owner_id, id) ON DELETE CASCADE
) STRICT;

CREATE INDEX justup_company_evidence_owner ON justup_company_evidence(owner_id, request_id);

CREATE TABLE justup_company_request_tasks (
  owner_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  PRIMARY KEY (owner_id, request_id, task_id),
  FOREIGN KEY (owner_id, request_id) REFERENCES justup_company_requests(owner_id, id) ON DELETE CASCADE
) STRICT;

CREATE TABLE justup_company_request_deletions (
  owner_id TEXT NOT NULL REFERENCES justup_owners(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
) STRICT;

CREATE INDEX justup_company_request_deletions_owner ON justup_company_request_deletions(owner_id, created_at);

CREATE TABLE justup_company_host_asks (
  owner_id TEXT NOT NULL REFERENCES justup_owners(id) ON DELETE CASCADE,
  network_key TEXT,
  host TEXT NOT NULL,
  asked_at INTEGER NOT NULL
) STRICT;

CREATE INDEX justup_company_host_asks_owner ON justup_company_host_asks(owner_id, host, asked_at);
CREATE INDEX justup_company_host_asks_network ON justup_company_host_asks(network_key, host, asked_at);

-- tasks.mjs

CREATE TABLE justup_tasks (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES justup_owners(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  request_key TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  output_json TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending','running','succeeded','warning','failed','cancelled')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  lease_until INTEGER,
  lease_token TEXT,
  worker_id TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  error_code TEXT,
  lane TEXT NOT NULL,
  network_key TEXT,
  access TEXT,
  UNIQUE (owner_id, kind, request_key)
) STRICT;

CREATE INDEX justup_tasks_owner ON justup_tasks(owner_id);
CREATE INDEX justup_tasks_queue ON justup_tasks(status, created_at);
CREATE INDEX justup_tasks_age ON justup_tasks(status, updated_at);

CREATE TABLE justup_task_turn (
  place TEXT PRIMARY KEY CHECK (place IN ('reader','background','billing')),
  slot INTEGER NOT NULL CHECK (slot >= 0),
  position INTEGER NOT NULL CHECK (position >= 0)
) STRICT;

-- spend-ledger.mjs

CREATE TABLE justup_model_spend (
  provider TEXT NOT NULL,
  day INTEGER NOT NULL,
  scope TEXT NOT NULL,
  scope_key TEXT NOT NULL DEFAULT '',
  owner_id TEXT REFERENCES justup_owners(id) ON DELETE CASCADE,
  workload TEXT NOT NULL,
  calls INTEGER NOT NULL,
  reserved_nano INTEGER NOT NULL,
  settled_nano INTEGER NOT NULL,
  CHECK ((scope IN ('visitor','account')) = (owner_id IS NOT NULL)),
  CHECK ((scope = 'mailbox') = (scope_key <> ''))
) STRICT;

CREATE UNIQUE INDEX justup_model_spend_key ON justup_model_spend(provider, day, scope, scope_key, coalesce(owner_id, ''), workload);
CREATE INDEX justup_model_spend_owner ON justup_model_spend(owner_id);

CREATE TABLE justup_model_spend_reservations (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  day INTEGER NOT NULL,
  workload TEXT NOT NULL,
  scope TEXT,
  owner_id TEXT REFERENCES justup_owners(id) ON DELETE SET NULL,
  amount_nano INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  tier TEXT CHECK (tier IN ('open','trial')),
  mailbox_key TEXT
) STRICT;

CREATE INDEX justup_model_spend_reservations_owner ON justup_model_spend_reservations(owner_id);

CREATE TABLE justup_model_spend_halts (
  provider TEXT PRIMARY KEY,
  reason TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;

-- product-records.mjs

CREATE TABLE justup_journey_events (
  owner_id TEXT NOT NULL REFERENCES justup_owners(id) ON DELETE CASCADE,
  event_key TEXT NOT NULL,
  event TEXT NOT NULL,
  at INTEGER NOT NULL,
  segment TEXT NOT NULL,
  locale TEXT NOT NULL,
  outcome TEXT NOT NULL,
  value INTEGER,
  reference_id TEXT,
  PRIMARY KEY (owner_id, event_key)
) STRICT;

CREATE INDEX justup_journey_events_time ON justup_journey_events(at);

CREATE TABLE justup_model_executions (
  owner_id TEXT NOT NULL REFERENCES justup_owners(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  kind TEXT NOT NULL,
  at INTEGER NOT NULL,
  model TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  tool_version TEXT NOT NULL,
  outcome TEXT NOT NULL,
  duration_ms INTEGER NOT NULL,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cost_nanodollars INTEGER,
  compilation_failures INTEGER NOT NULL,
  repairs INTEGER NOT NULL,
  evaluated INTEGER,
  cache_hits INTEGER,
  insufficient INTEGER,
  PRIMARY KEY (owner_id, task_id, attempt)
) STRICT;

-- evaluation-records.mjs

CREATE TABLE justup_evaluation_cases (
  id TEXT NOT NULL,
  version INTEGER NOT NULL,
  task TEXT NOT NULL,
  split TEXT NOT NULL,
  status TEXT NOT NULL,
  case_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (id, version)
) STRICT;

CREATE TABLE justup_evaluation_candidates (
  owner_id TEXT NOT NULL REFERENCES justup_owners(id) ON DELETE CASCADE,
  reference_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  task TEXT NOT NULL,
  reason TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (owner_id, reference_id, revision, reason)
) STRICT;

-- hiring-wire.mjs & hiring-wire-integration.mjs

CREATE TABLE hiring_wire_editions (
  period_id TEXT PRIMARY KEY,
  period_end TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('pending','published')),
  created_at INTEGER NOT NULL,
  published_at INTEGER,
  snapshot_json TEXT,
  snapshot_sha256 TEXT,
  facts_json TEXT,
  prior_json TEXT,
  selection_json TEXT,
  execution_json TEXT,
  public_json TEXT,
  publication_outcome TEXT NOT NULL,
  editorial_calls INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE TABLE hiring_wire_executions (
  id TEXT PRIMARY KEY,
  period_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  outcome TEXT NOT NULL CHECK (outcome IN ('running','published','failed')),
  error_code TEXT
) STRICT;

CREATE TRIGGER hiring_wire_published_immutable BEFORE UPDATE ON hiring_wire_editions WHEN OLD.status = 'published'
  BEGIN SELECT RAISE(ABORT,'Published Hiring Wire editions are immutable'); END;

CREATE TRIGGER hiring_wire_period_immutable BEFORE UPDATE ON hiring_wire_editions WHEN NEW.period_id IS NOT OLD.period_id OR NEW.period_end IS NOT OLD.period_end
  BEGIN SELECT RAISE(ABORT,'Hiring Wire periods are immutable'); END;

CREATE TRIGGER hiring_wire_snapshot_immutable BEFORE UPDATE ON hiring_wire_editions
  WHEN OLD.snapshot_json IS NOT NULL AND (NEW.snapshot_json IS NOT OLD.snapshot_json OR NEW.snapshot_sha256 IS NOT OLD.snapshot_sha256 OR NEW.facts_json IS NOT OLD.facts_json OR NEW.prior_json IS NOT OLD.prior_json OR NEW.period_end IS NOT OLD.period_end)
  BEGIN SELECT RAISE(ABORT,'Hiring Wire snapshots are immutable'); END;

CREATE TABLE hiring_wire_schedule (
  period_end TEXT PRIMARY KEY,
  task_id TEXT,
  attempts INTEGER NOT NULL CHECK (attempts BETWEEN 0 AND 3),
  next_attempt INTEGER NOT NULL,
  outcome TEXT NOT NULL
) STRICT;

-- processing-admission.mjs

CREATE TABLE justup_processing_admission (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
  source_commit TEXT,
  build_identity TEXT,
  policy_version TEXT,
  checked_at INTEGER NOT NULL,
  policy_scope TEXT
) STRICT;

-- deletion-journal.mjs

CREATE TABLE justup_deletion_journal (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  journal_id TEXT NOT NULL,
  seen_at INTEGER NOT NULL,
  last_at INTEGER,
  last_id TEXT
) STRICT;
