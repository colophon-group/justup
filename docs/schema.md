---
summary: Application database epoch, startup checks and restore preparation.
read_when: Changing durable SQL names, the schema epoch or restoring a database.
---

# Database schema

The application SQLite schema epoch is **2**. `PRAGMA user_version`, `/api/v1/version.schemaVersion` and the
auth-owned restore receipt report this same epoch. `server/schema.mjs` owns the epoch; each feature module
creates its own tables with `CREATE TABLE IF NOT EXISTS` when it is constructed.

A new empty database initializes epoch 2. Startup rejects a populated database with any other epoch, or one
that lacks `justup_jobs` or `job_source_identities`. There is no migration between epochs.

Ingest runs, accepted search configurations, runner heartbeat messages, source-coverage snapshots and model
catalogues have independent format versions. Their `schemaVersion:1`
values are unrelated to the database epoch.

## Prepare a restored database

Restore a backup to a new separate file, then prepare it with
`node server/main.mjs --prepare-restored-db /private/restored.sqlite`. The command checks the epoch and
revokes every restored session. It refuses the live database path and never activates or overwrites the live
database.

Recovery preserves `job_source_identities` and the spend ledger as of the backup. A backup from earlier in the
month understates the month's provider spend, so check the provider's usage before reopening the AI filter
([matching](matching.md#provider-client-and-spend-ledger)). The live private deletion generation is also independent of snapshots and must never be replaced
by a backed-up value.
