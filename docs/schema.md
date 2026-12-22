---
summary: Application database epoch, startup checks and restore preparation.
read_when: Changing durable SQL names, the schema epoch or restoring a database.
---

# Database schema

The application SQLite schema epoch is **8**. `PRAGMA user_version`, `/api/v1/version.schemaVersion` and the
auth-owned restore receipt report this same epoch. `server/schema.mjs` owns the epoch; each feature module
creates its own tables with `CREATE TABLE IF NOT EXISTS` when it is constructed.

There is no migration between epochs. A database of another epoch, or one that lacks `justup_jobs` or
`justup_companies`, is refused.

Ingest runs, accepted search configurations, runner heartbeat messages, source-coverage snapshots and model
catalogues have independent format versions. Their `schemaVersion:1`
values are unrelated to the database epoch.

## Live database

A database becomes live in two ways: `node server/main.mjs --create-database`, once, or a finished
[preparation of a backup](#prepare-a-restored-database). Both set SQLite's `application_id` to `0x4A555354`.
Every other program opens a live database of its own epoch or refuses. No service creates one, so a lost
database is never replaced by an empty one.

`server/database.mjs` checks the first 100 bytes of the file before SQLite opens it. A refusal changes no file and
creates none. The command writes one line, `{"event":"database_refused","error":"<cause>"}`, to stderr and exits
with 1. The first cause that fits is named:

| Cause | When |
|---|---|
| `database_missing` | There is no file at the path |
| `database_empty` | The file has 0 bytes |
| `database_unreadable` | It is a link or no regular file, may not be read, or is no SQLite file |
| `database_other_release` | It has another epoch |
| `database_not_live` | The mark is missing: a backup, or a preparation that did not finish |
| `database_has_old_wal` | Only from the two commands that take a copy: the copy is not live and a `-wal` or `-shm` lies beside it |
| `database_no_journal_note` | Only from the API, after it has opened the database: the database has no note of its deletion journal. [`--new-deletion-journal`](../server/README.md#recover-the-journal) starts one |
| `database_exists` | Only from `--create-database`: the database, its `-wal` or `-shm`, or a deletion journal is there |

`--create-database` reads `JUSTUP_DB_PATH`, `JUSTUP_DELETION_JOURNAL_PATH` and `JUSTUP_SHARED_STATE`, makes the database and its deletion journal,
and prints `{"database":"created","schemaVersion":8}`. It builds the database under another name and links it into
place, so it appears whole or not at all. If it is killed on the way, a journal without a database or a file ending in
`.new` can stay; remove them before running it again. `npm run seed:local` and tests call the same function.

`--prepare-restored-db` and `--new-deletion-journal` also open a database that is not live, when no `-wal` or `-shm`
lies beside it: SQLite would write the log of a lost database into the copy. No command deletes those files. Keep them
aside, because an old `-wal` can hold the newest rows of the lost database, its last chance of recovery. A program that opens the
database calls `openStore` or `connectDatabase` and reports a refusal with `reportRefusal`.

## Prepare a restored database

Restore a backup to a new separate file, then prepare it with
`node server/main.mjs --prepare-restored-db /private/restored.sqlite`. The command checks the epoch, removes the
live mark, revokes every restored session, repeats the deletions made since the backup and sets the mark last. It
refuses the live database path and never activates or overwrites the live database.

Recovery preserves the job store and the spend ledger as of the backup; the next ingest run brings the jobs up to date. A backup understates spend
made after it, so preparation also records a `restored_database` halt for every paid provider (`typesafe`,
`anthropic`). The AI filter, search and Hiring Wire stay off until an operator has compared each provider's
console with the ledger and cleared its halt ([matching](matching.md#provider-client-and-spend-ledger),
[model tasks](models.md#the-claude-adapter)). The command's output lists the halted providers
as `spendHalted`. It reads the deletion journal of the live database
([private deletion and recovery](../server/README.md#private-deletion-and-recovery)).
