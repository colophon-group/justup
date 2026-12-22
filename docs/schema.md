---
summary: Application database epoch, startup checks and restore preparation.
read_when: Changing durable SQL names, the schema epoch or restoring a database.
---

# Database schema

The application SQLite schema epoch is **8**. `PRAGMA user_version`, `/api/v1/version.schemaVersion` and the
auth-owned restore receipt report this same epoch. `server/schema.mjs` owns the epoch; each feature module
creates its own tables with `CREATE TABLE IF NOT EXISTS` when it is constructed.

A new empty database initializes epoch 8. Startup rejects a populated database with any other epoch, or one
that lacks `justup_jobs` or `justup_companies`. There is no migration between epochs.

Ingest runs, accepted search configurations, runner heartbeat messages, source-coverage snapshots and model
catalogues have independent format versions. Their `schemaVersion:1`
values are unrelated to the database epoch.

## Prepare a restored database

The host's [`restore`](../deploy/host/README.md#restore) command puts a backup in place. It prepares a separate copy with
`node server/main.mjs --prepare-restored-db /private/restored.sqlite`, which checks the epoch, repeats
the deletions made since the backup and revokes every restored session. It refuses the live database path and never activates or overwrites the live
database.

Recovery preserves the job store and the spend ledger as of the backup; the next ingest run brings the jobs up to date. A backup understates spend
made after it, so preparation also records a `restored_database` halt for every paid provider (`typesafe`,
`anthropic`). The AI filter, search and Hiring Wire stay off until an operator has compared each provider's
console with the ledger and cleared its halt ([matching](matching.md#provider-client-and-spend-ledger),
[model tasks](models.md#the-claude-adapter)). The command's output lists the halted providers
as `spendHalted`. It reads the deletion journal of the live database
([private deletion and recovery](../server/README.md#private-deletion-and-recovery)).
