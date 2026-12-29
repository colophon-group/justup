---
summary: Consolidated application SQLite schema, fingerprint checks, live database states and restore preparation.
read_when: Changing durable SQL names, columns, indexes, triggers, the schema version or restoring a database.
---

# Database schema

Every table, index, trigger and virtual table of the application SQLite database is declared once in [`server/schema.sql`](../server/schema.sql), grouped by owner module. Feature modules neither create nor alter durable tables. Only `TEMP` working tables and the search rebuild swap (`_next`/`_old` tables derived from `tableText()` in `server/schema.mjs`) run DDL at runtime.

[`server/schema.mjs`](../server/schema.mjs) exports:

- `SCHEMA = { version, sha256 }` and `SCHEMA_VERSION` (`PRAGMA user_version`, `/api/v1/version.schemaVersion` and the restore receipt report this version). Every schema change updates both values on that single line so concurrent schema changes conflict in git.
- `applySchema(db)` applies `server/schema.sql` and sets `PRAGMA user_version`.
- `schemaFingerprint(db)` hashes the sorted normalised DDL in `sqlite_schema`, excluding SQLite internals, FTS5 shadow tables (`PRAGMA table_list`) and in-flight search rebuild tables (`justup_job_feed`, `justup_value_sets`, `justup_value_set_members`, `justup_job_titles` with `_next` or `_old` suffixes).
- `checkSchema(db)` refuses a database whose `user_version` or fingerprint differs from this release.
- `TABLES` classifies every table in `server/schema.sql` by personal ownership, standalone deletion kind and retention rationale.

`PRAGMA foreign_keys = ON` and `PRAGMA secure_delete = ON` are set on every SQLite connection opened by `server/database.mjs`.

There is no in-place migration between schema versions before opening. A database of another version (`database_other_release`) or with a different DDL structure under the same version (`database_wrong_schema`) is refused.

Ingest runs, accepted search configurations, runner heartbeat messages, source-coverage snapshots and model catalogues have independent format versions. Their `schemaVersion:1` values are unrelated to the database schema version.

## Live database

A database becomes live in two ways: `node server/main.mjs --create-database`, once, or a finished [preparation of a backup](#prepare-a-restored-database). Both set SQLite's `application_id` to `0x4A555354`. Every other program opens a live database of its own schema version and fingerprint, or refuses. No service creates one, so a lost database is never replaced by an empty one.

`server/database.mjs` checks the first 100 bytes of the file before SQLite opens it, and `connectDatabase` checks `PRAGMA user_version`, `schemaFingerprint(db)` and `PRAGMA application_id` immediately after opening. A refusal changes no file and creates none. The command writes one line, `{"event":"database_refused","error":"<cause>"}`, to stderr and exits with 1. The first cause that fits is named:

| Cause | When | What to do |
|---|---|---|
| `database_missing` | There is no file at the path, and no deletion journal beside it | [Restore](../server/README.md#operate-backups). Create a database only on a site that never ran |
| `database_empty` | The file has 0 bytes | As for `database_missing` |
| `database_unreadable` | It is a link or no regular file, may not be read, or is no SQLite file | Check the owner, the mode, whether the path is a link and whether the volume is mounted |
| `database_other_release` | It has another `user_version` | Run the release that wrote it |
| `database_wrong_schema` | It has this release's `user_version`, but its normalised DDL fingerprint differs from `SCHEMA.sha256` | Do not open or modify the file; verify the release and restore a clean backup or recreate an unopened database |
| `database_not_live` | The mark is missing: a backup, or a preparation that did not finish | Move it to a separate path and prepare it there |
| `database_half_prepared` | Only from the two commands that take a copy: a preparation of this copy was cut off | Copy the backup again and prepare the new copy |
| `database_has_old_wal` | A `-wal` lies beside a database that has none of its own, or a `-wal`, `-shm` or `-journal` beside a copy, also one with the live mark | Move those files aside, keep them, and copy the backup again |
| `database_no_journal_note` | Only from the API, after it has opened the database: the database has no note of its deletion journal | [Recover the journal](../server/README.md#recover-the-journal) |
| `database_exists` | Only from `--create-database`: the database, its `-wal`, its `-shm` or its `-journal` is there | Nothing to create. Find out what the files are before moving them |
| `database_journal_left` | There is no file at the path, but its deletion journal is there. Another creation may be running, which places the journal first | Look again after a minute. If this site ever ran, its database is lost: neither create one nor remove the journal, which every restore needs, but restore. Remove the journal only after a first creation that was killed |

`--create-database` reads `JUSTUP_DB_PATH`, `JUSTUP_DELETION_JOURNAL_PATH` and `JUSTUP_SHARED_STATE`, applies `server/schema.sql`, writes the initial search rules and deletion journal, and prints `{"database":"created","schemaVersion":<version>}`. It builds the database under another name and links it into place, so it appears whole or not at all. If it is killed on the way, a journal without a database or a name ending in `.new` can stay. Remove the `.new` name; while it is a second name of the database, the company setup command refuses. `npm run seed:local` and tests call the same function.

`--prepare-restored-db` and `--new-deletion-journal` also open a database that is not live. SQLite would write the log or the `-journal` of a lost database into it, so a copy has to stand alone. A new and a prepared database have no log until a service opens them first, and say so in their header; a `-wal` beside such a file belongs to another database. Once a set that was put in place has been opened, its header says that it uses a log, so `--new-deletion-journal` and `record-deletion` accept its `-wal`; the preparation does not. A `-journal` beside a live database is not refused, because it can be its own, from a write that was cut off: whoever puts a database at this path moves the old `-journal` away first. `--new-deletion-journal` cannot tell a copy that has the live mark and another database's log from the live database, so use it on a copy only in a new, empty folder. No command deletes these files. An old `-wal` can hold the newest rows of the lost database, its last chance of recovery.

A program that opens the database calls `openStore` or `connectDatabase` in `server/database.mjs` and reports a refusal with `reportRefusal`. No other shipped file may use SQLite; a test checks that.

## Free periods

`access_free_periods` stores `(account_id, started_at, ends_at)` without a `kind` column. Every stored free period is an ordinary free week (`access.legacy` is always `false`).

## When a posting was first listed

`justup_jobs.first_listed_at` is the end of the ingest run that first listed the posting, so the time from which a reader with full access could see it. `first_seen_at` is a different time: the source's own discovery. The source can have discovered a posting long before it had a description; such a posting is not stored until it is complete.

A run writes in steps, so a posting of a later run can be visible a little before or after that time, and one written by a run that ended in the middle keeps the time of that run. The time is written once, with the row, and stays through later runs, changed fields, a changed company ID, a closure and a reopening. A posting that leaves and returns keeps it while its row exists. The row is [deleted by age](job-data.md#store), and a posting stored after that is new.

A run that fills an empty store has `justup_ingest_runs.baseline=1`, and all its postings carry its `finished_at`: they were there from the start and are not new that day. When a first run ends in the middle, the run that completes it is the baseline and gives its time to the postings already stored. Its run record outlives them. The mark covers that run only: a posting that it did not list is stored as new by a later one, and after a pause longer than the 14-day window every posting counts as new.

A backup keeps both. Postings first listed after the backup was made get the time of the first run on the restored database.

No response contains these fields.

## Prepare a restored database

The host's [`restore`](../deploy/host/README.md#restore) command puts a backup in place. It prepares a separate copy with `node server/main.mjs --prepare-restored-db /private/restored.sqlite --plus-opened-at 2027-01-15T08:00:00Z`, with the date on which Plus [opened](account-billing.md#open-and-close-the-sale), or `never`. There is no default: a backup can be older than the opening or its last change. The output shows both as `plusOpening:{backup,stated}`, and the API reports `plus_opening_differs` when `JUSTUP_PLUS_OPENED_AT` names another date. Within seven days after the opening, the [mail about it](account-billing.md#the-mail-about-the-opening) is held. The command checks the schema version and fingerprint, the journal and the opening date, marks the copy as being prepared, revokes every restored session, repeats the deletions made since the backup and sets the live mark last. A copy whose preparation was cut off is never prepared again: start from the backup. It refuses the live database path and never activates or overwrites the live database.

Recovery preserves the job store and the spend ledger as of the backup; the next ingest run brings the jobs up to date. A backup understates spend made after it, so preparation also records a `restored_database` halt for every paid provider (`typesafe`, `gemini`). The AI filter, search and Hiring Wire stay off until an operator has compared each provider's console with the ledger and cleared its halt ([matching](matching.md#provider-client-and-spend-ledger), [model tasks](models.md#the-gemini-adapter)). The command's output lists the halted providers as `spendHalted`. It reads the deletion journal of the live database ([private deletion and recovery](../server/README.md#private-deletion-and-recovery)).
