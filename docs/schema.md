---
summary: Application database epoch, startup checks and restore preparation.
read_when: Changing durable SQL names, the schema epoch or restoring a database.
---

# Database schema

The application SQLite schema epoch is `SCHEMA_VERSION` in `server/schema.mjs`. `PRAGMA user_version`, `/api/v1/version.schemaVersion` and the
auth-owned restore receipt report this same epoch. Each feature module
creates its own tables with `CREATE TABLE IF NOT EXISTS` when it is constructed.

A new empty database is created at this epoch. Startup rejects a populated database with any other epoch, or one
that lacks `justup_jobs` or `justup_companies`. There is no migration between epochs.

Ingest runs, accepted search configurations, runner heartbeat messages, source-coverage snapshots and model
catalogues have independent format versions. Their `schemaVersion:1`
values are unrelated to the database epoch.

## When a posting was first listed

`justup_jobs.first_listed_at` is the end of the ingest run that first listed the posting, so the time from which a
reader with full access could see it. `first_seen_at` is a different time: the source's own discovery. The source
can have discovered a posting long before it had a description; such a posting is not stored until it is complete.

A run writes in steps, so a posting of a later run can be visible a little before or after that time, and one written by a run that ended in the middle
keeps the time of that run. The time is written once, with the row, and stays through later runs, changed fields, a changed company ID, a
closure and a reopening. A posting that leaves and returns keeps it while its row exists. The row is
[deleted by age](job-data.md#store), and a posting stored after that is new.

A run that fills an empty store has `justup_ingest_runs.baseline=1`, and all its postings carry its `finished_at`:
they were there from the start and are not new that day. When a first run ends in the middle, the run that completes it is
the baseline and gives its time to the postings already stored. Its run record outlives them. The mark covers that run
only: a posting that it did not list is stored as new by a later one, and after a pause longer than the 14-day window every
posting counts as new.

A backup keeps both. Postings first listed after the backup was made get the time of the first run on the restored
database.

No response contains these fields.

## Prepare a restored database

Restore a backup to a new separate file, then prepare it with
`node server/main.mjs --prepare-restored-db /private/restored.sqlite --plus-opened-at 2027-01-15T08:00:00Z`, with the date on which
Plus [opened](account-billing.md#open-and-close-the-sale), or `never`. There is no default: a backup can be older than the opening or its last
change. The output shows both as `plusOpening:{backup,stated}`, and the API reports `plus_opening_differs` when `JUSTUP_PLUS_OPENED_AT` names another date. The command checks the epoch, repeats
the deletions made since the backup and revokes every restored session. It refuses the live database path and never activates or overwrites the live
database.

Recovery preserves the job store and the spend ledger as of the backup; the next ingest run brings the jobs up to date. A backup understates spend
made after it, so preparation also records a `restored_database` halt for every paid provider (`typesafe`,
`anthropic`). The AI filter, search and Hiring Wire stay off until an operator has compared each provider's
console with the ledger and cleared its halt ([matching](matching.md#provider-client-and-spend-ledger),
[model tasks](models.md#the-claude-adapter)). The command's output lists the halted providers
as `spendHalted`. The deletion journal it reads lies beside the live database
([private deletion and recovery](../server/README.md#private-deletion-and-recovery)).
