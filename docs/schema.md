---
summary: Application database epoch, startup checks and restore preparation.
read_when: Changing durable SQL names, the schema epoch or restoring a database.
---

# Database schema

The application SQLite schema epoch is **13**. `PRAGMA user_version`, `/api/v1/version.schemaVersion` and the
auth-owned restore receipt report this same epoch. `server/schema.mjs` owns the epoch; each feature module
creates its own tables with `CREATE TABLE IF NOT EXISTS` when it is constructed.

There is no migration between epochs. A site that was never open can [start over](#start-over-before-the-site-opens). A database of another epoch, or one that lacks `justup_jobs` or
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

| Cause | When | What to do |
|---|---|---|
| `database_missing` | There is no file at the path, and no deletion journal beside it | [Restore](../server/README.md#operate-backups). Create a database only on a site that never ran |
| `database_empty` | The file has 0 bytes | As for `database_missing` |
| `database_unreadable` | It is a link or no regular file, may not be read, or is no SQLite file | Check the owner, the mode, whether the path is a link and whether the volume is mounted |
| `database_other_release` | It has another epoch | Run the release that wrote it |
| `database_not_live` | The mark is missing: a backup, or a preparation that did not finish | Move it to a separate path and prepare it there |
| `database_half_prepared` | Only from the two commands that take a copy: a preparation of this copy was cut off | Copy the backup again and prepare the new copy |
| `database_has_old_wal` | A `-wal` lies beside a database that has none of its own, or a `-wal`, `-shm` or `-journal` beside a copy, also one with the live mark | Move those files aside, keep them, and copy the backup again |
| `database_no_journal_note` | Only from the API, after it has opened the database: the database has no note of its deletion journal | [Recover the journal](../server/README.md#recover-the-journal) |
| `database_exists` | Only from `--create-database`: the database, its `-wal`, its `-shm` or its `-journal` is there | Nothing to create. Find out what the files are before moving them |
| `database_journal_left` | There is no file at the path, but its deletion journal is there. Another creation may be running, which places the journal first | Look again after a minute. If this site ever ran, its database is lost: neither create one nor remove the journal, which every restore needs, but restore. Remove the journal only after a first creation that was killed |

`--create-database` reads `JUSTUP_DB_PATH` and `JUSTUP_SHARED_STATE`, makes the database and its deletion journal,
and prints `{"database":"created","schemaVersion":<epoch>}`. It builds the database under another name and links it into
place, so it appears whole or not at all. If it is killed on the way, a journal without a database or a name ending in
`.new` can stay. Remove the `.new` name; while it is a second name of the database, the company setup command refuses.
`npm run seed:local` and tests call the same function.

`--prepare-restored-db` and `--new-deletion-journal` also open a database that is not live. SQLite would write the log
or the `-journal` of a lost database into it, so a copy has to stand alone. A new and a prepared database have no log until a service
opens them first, and say so in their header; a `-wal` beside such a file belongs to another database. A
`-journal` beside a live database is not refused, because it can be its own, from a write that was cut off: whoever puts
a database at this path moves the old `-journal` away first. `--new-deletion-journal` cannot tell a copy that has the live
mark and another database's log from the live database, so use it on a copy only in a new, empty folder. No command
deletes these files. An old `-wal` can hold the newest rows of the lost database, its last chance of recovery.

A program that opens the database calls `openStore` or `connectDatabase` in `server/database.mjs` and reports a refusal
with `reportRefusal`. No other file may use SQLite; a test checks that.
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

## Start over before the site opens

`node server/main.mjs --recreate-database <file> <folder>` replaces the live database of a site that was never open with a
new one, for example for a release with another epoch. It runs as the API's user, takes a database of its own epoch or an
earlier one, reads `JUSTUP_DB_PATH` and `JUSTUP_SHARED_STATE`, and prints
`{"database":"created","schemaVersion":<epoch>,"setAside":"<folder>","removals":<count>}`.

- `<file>` is `.was-open` on the database's volume, which the host writes when the site first opens. No other name is
  taken, because a wrong one would look like a site that was never open.
- `<folder>` is an empty folder for the old files, `set-aside-<time>` with a time like `20261222T074135116Z`. It belongs to
  the API's user, who alone can read it. With shared state its parent has to belong to root and be writable by nobody
  else, so that no service can put another folder or a link in its place.

Without shared state both can be left out. The folder is then made beside the database.

The new database is built first. It takes over every removal in `justup_removals` and the ledger of what the paid
providers have cost, with its halts. One row that cannot be read or has no place in this release stops the command.
`removals` is `null` when the old release had no such table. Then the old database, its side files and its deletion
journal move into the folder, and the new database is placed. Nothing is deleted. No earlier backup fits the new database.

The command refuses when readers may have been there, and then moves nothing:

| Cause | When |
|---|---|
| `site_was_opened` | The host's file exists, or the deletion journal or the database says that the site was open. The API writes that before it lets the first reader in. A journal that `--new-deletion-journal` made has it too, because only the lost one knew |
| `opening_unknown` | The folder of the host's file cannot be read, or is not on the volume of the database |
| `database_has_accounts`, `database_has_visitors`, `database_has_billing` | One account, one visitor or workspace, or one billing record |
| `database_has_other_data` | A row in a table that a closed site does not fill |
| `database_carry_failed` | A removal or a row of the ledger cannot be taken over |
| `set_aside_unsafe` | The folder is not as described above, or a link or a folder lies where a file should |
| `database_has_deletions`, `deletion_journal_unknown` | Somebody deleted something, or the journal is missing, damaged or another database's |
| `database_in_use` | The API, the runner, an ingest or another call has the database open |
| `database_damaged` | SQLite finds the file damaged, or a table for readers is missing |

The causes of the table above apply too. While the files move, a note `<database>.recreating` names the folder. A
command that was cut off is finished by calling it again with the same folder. Until then no program opens the old
database, and `--create-database` refuses with `database_recreation_begun`.

`--delete-set-aside <folder>` deletes the old files in one such folder, by their names and never a whole tree. It
refuses with `database_has_no_import` until the live database holds a finished import that began after the folder's
time and brought postings. The empty folder goes too where the user may remove it; on the host root removes it.

A table that a closed site fills has to be named in `recreate-database.mjs`; a row in any other table stops the command.

## Prepare a restored database

Restore a backup to a new separate file, then prepare it with
`node server/main.mjs --prepare-restored-db /private/restored.sqlite`. The command checks the epoch and
the journal, marks the copy as being prepared, revokes every restored session, repeats the deletions made since the backup and sets the live mark last. A copy whose preparation was cut off is never
prepared again: start from the backup. It
refuses the live database path and never activates or overwrites the live database.

Recovery preserves the job store and the spend ledger as of the backup; the next ingest run brings the jobs up to date. A backup understates spend
made after it, so preparation also records a `restored_database` halt for every paid provider (`typesafe`,
`anthropic`). The AI filter, search and Hiring Wire stay off until an operator has compared each provider's
console with the ledger and cleared its halt ([matching](matching.md#provider-client-and-spend-ledger),
[model tasks](models.md#the-claude-adapter)). The command's output lists the halted providers
as `spendHalted`. The deletion journal it reads lies beside the live database
([private deletion and recovery](../server/README.md#private-deletion-and-recovery)).
