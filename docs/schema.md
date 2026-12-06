---
summary: Application database epoch, the epoch-1 naming migration and forward recovery.
read_when: Changing durable SQL names, migrating or restoring a database.
---

# Database schema

The application SQLite schema epoch is **2**. `PRAGMA user_version`, the immutable application manifest, `/api/v1/version.schemaVersion` and the auth-owned restore receipt report this same epoch. A new empty database initializes epoch 2. An existing epoch-1 database requires the explicit offline migration below; startup never silently renames it. A populated database with epoch 0, mixed old/new names, unknown old objects, incompatible columns, broken foreign keys or failed integrity checks is rejected.

Import snapshots, accepted search configurations, runner heartbeat messages, source-coverage snapshots, model catalogues and the external JEV approval ledger have independent format versions. Their `schemaVersion:1` values remain unchanged.

## Migrate an epoch-1 database

Stop every writer and keep a deletion-safe backup first, then run the fixed migration primitive:

```sh
JUSTUP_DB_PATH=/absolute/private/application.sqlite node server/main.mjs --migrate-db
```

No migration proceeds while `private-generation.pending` exists. One SQLite transaction validates the old schema, renames tables, replaces the seven explicitly named indexes and commits epoch 2. It preserves rows, row IDs, foreign-key relationships, task leases/retries/payloads/receipts, import history, source first-seen identity and closure tombstones, cursors, matching decisions and SQL spend. JSON and task-kind values are not rewritten. No compatibility views or parallel SQL stores are created. An interrupted transaction leaves either the previous complete schema or the committed new one. SQLite's write lock does not prove that no other process is reading: WAL readers can survive `BEGIN IMMEDIATE` or `BEGIN EXCLUSIVE`, so writers must be stopped first. `scripts/preview-recovery.py migrate` wraps the same primitive for the single-host deployment.

A fresh empty database needs no migration.

## Restore forward; do not downgrade

There is **no epoch-2 to epoch-1 downgrade**. An epoch-1 application is unsupported against epoch-2 data. The host launchers inspect SQLite read-only against the selected artifact before executing application code.

A retained epoch-1 snapshot is only a forward-recovery input. Restore it to a new separate file and prepare it with `node server/main.mjs --prepare-restored-db /private/restored.sqlite --migrate-v1`.

The auth-owned helper migrates the separate epoch-1 file to epoch 2 before revoking every restored session. Without the explicit flag, an epoch-1 snapshot is rejected. Epoch-2 snapshots use ordinary same-epoch preparation without that flag. Preparation never activates or overwrites the live database.

Recovery preserves `job_source_identities` and the complete SQL JEV usage/reservation state. The cumulative JEV ledger and any crash lock remain outside SQLite backups; never restore, replace or relabel that ledger to reset spend. The live private deletion generation is also independent of snapshots and must never be replaced by a backed-up value.

## Exact naming inventory

The reviewed table map changes only the prefix for these 19 names:

| Epoch 1 | Epoch 2 |
| --- | --- |
| `demo_imports` | `justup_imports` |
| `demo_jobs` | `justup_jobs` |
| `demo_tasks` | `justup_tasks` |
| `demo_company_requests` | `justup_company_requests` |
| `demo_company_request_keys` | `justup_company_request_keys` |
| `demo_company_request_tasks` | `justup_company_request_tasks` |
| `demo_company_evidence` | `justup_company_evidence` |
| `demo_searches` | `justup_searches` |
| `demo_search_submissions` | `justup_search_submissions` |
| `demo_search_proposals` | `justup_search_proposals` |
| `demo_search_cursors` | `justup_search_cursors` |
| `demo_search_delegate_cursors` | `justup_search_delegate_cursors` |
| `demo_match_scans` | `justup_match_scans` |
| `demo_match_jobs` | `justup_match_jobs` |
| `demo_match_cursors` | `justup_match_cursors` |
| `demo_match_cache` | `justup_match_cache` |
| `demo_match_cache_links` | `justup_match_cache_links` |
| `demo_jev_usage` | `justup_jev_usage` |
| `demo_jev_reservations` | `justup_jev_reservations` |

The seven explicitly named indexes use the same prefix map: `demo_jobs_order`, `demo_jobs_company`, `demo_tasks_owner`, `demo_tasks_queue`, `demo_company_requests_owner`, `demo_searches_owner` and `demo_match_cache_owner`. Each is recreated transactionally with its original columns and ordering. SQLite manages primary/unique index identity and updates foreign-key references during table rename. No demo-named triggers or stored task-kind values require migration.

Existing stable `auth_*`, `access_*`, `job_source_identities`, `hiring_wire_*` and other `justup_*` names stay unchanged. In particular, preserve `justup_processing_admission` rows and exact locale `policy_scope`, interface locales, aliases, positive and negative follows, viewed records, recovered drafts, Wire cleanup halts, frozen editions, executions and selection recipes.

Product configuration uses `JUSTUP_*`; no `JUSTUP_DEMO_*` aliases are accepted. Historical private `.demo/` storage stays ignored by Git. Legacy names remain only in this migration contract, its fixtures, explicit rejection tests and the external JEV ledger identity.

SQLite semantics: [table rename and references](https://sqlite.org/lang_altertable.html), [transaction locking in WAL mode](https://www.sqlite.org/lang_transaction.html).
