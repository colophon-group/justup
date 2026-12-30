---
summary: systemd units, service users, the configuration files, and justup-deploy, the command that installs, activates and rolls back releases.
read_when: Changing a unit, its limits or users, or installing, configuring, deploying or rolling back on the host.
---

# Host

Justup shares its host with other services. Its processes run in `justup-preview.slice` (half a core, 1 GiB, no
swap) and its files stay on a fixed-size volume at `/srv/justup_preview`.

| Unit | Runs | Network |
| --- | --- | --- |
| `justup-preview-api.service` | The API on `127.0.87.1:8787` | Answers local callers, opens no connections |
| `justup-preview-runner.service` | The task runner, with the provider keys | Public addresses and the local DNS stub |
| `justup-preview-tunnel.service` | `cloudflared`, which forwards the tunnel to the API | Public addresses except the host's own, the API's address and the DNS resolver |
| `justup-ingest.service`, `.timer` | The [job ingest](../ingest/README.md) | Public addresses and the local DNS stub |
| `justup-alert.service`, `.timer` | The [operator mail](#operator-mail) | Public addresses and the local DNS stub |
| `justup-backup.service`, `.timer` | The [backup](#backups) | Public addresses and the local DNS stub |
| `justup-preview.slice` | The shared limits, inside `justup.slice`, which holds the CPU and IO weights | |
| `justup-preview-background.slice` | One CPU limit for the ingest and the backup, inside `justup-preview.slice` and below its half core | |
| `srv-justup_preview.mount` | The volume image `/var/lib/justup-preview.disk` | |

`install` writes the host's own public addresses into `justup-own-addresses.conf` beside each unit with internet access,
because the host answers them itself, also for services that a firewall hides. When the addresses change, a deployment prints a
note. Run `install` again and then deploy or restart the services: a running unit keeps the limits it was started with. When
the `ip` command cannot name the addresses, installing and deploying are refused.

The services start only when a release is active. A service that keeps failing is retried after growing delays, up
to ten minutes; a deployment or rollback starts it at once.

A restart waits for the runner to end its running tasks, usually seconds and at most a minute. Tasks that do not end in
30 seconds go back to the queue for the next runner ([server](../../server/README.md)). After a deployment, new
searches are refused until the new runner is ready, and the reader is told when to try again.

Every service has its own user (`justup.sysusers.conf`) without capabilities, and cannot see home directories,
Docker or mounted volumes.

The database lies in `state/`, which the API, the runner, the ingest and the backup can write. The deletion journal lies in
`journal/`, which only the API can write and only the backup can read besides.

A database becomes live in two ways only: [`create-database`](#install-as-root), once for a new installation, or a finished
[restore](#restore). The file itself says that it is live and which [schema](../../docs/schema.md) it has. Every program
reads both before it opens the file, and none makes a missing one.

Temporary files stay off the root disk: `/tmp` is a small in-memory file system and `/var/tmp`, where SQLite
writes, is a directory on the volume.

### When the database is lost or refused

Do not restart, create or delete anything first:

- A deleted file stays on the volume while the API or the runner has it open. The last restart deletes it.
- A `-wal` file in `state/` can hold the last changes of the lost database. Leave everything in `state/` as it is.
- An empty database in its place has no accounts, and without the deletion journal a backup brings back what people deleted.

`status` prints `live` as `database`, or why the current release refuses the file:

| Cause | The file | What to do |
| --- | --- | --- |
| `database_missing` | is not there | On a new host, [`create-database`](#install-as-root). Otherwise [restore](#restore) a backup |
| `database_journal_left` | is not there, but its deletion journal is | If this site ever ran, do not create a database and do not remove the journal: [restore](#restore) a backup |
| `database_empty` | has 0 bytes | [Restore](#restore) a backup |
| `database_unreadable` | is a link, no regular file, no SQLite database, or not the API's | It may be whole, so restore nothing yet. Look with `ls -l`: it belongs to `justup-preview-api:justup-preview-state` with mode 660. Then look whether the volume is mounted |
| `database_other_release` | has the schema of another release | [Deploy](#deploy) a release with that schema |
| `database_not_live` | is a backup, or its restore was not finished | [Restore](#restore) a backup; a file put here by hand is never used |
| `database_has_old_wal` | lies beside the `-wal`, `-shm` or `-journal` file of another database | Move those files aside and keep them. When a command that [prepares a backup by hand](#when-the-journal-is-lost-everywhere) says it, copy the backup again too. A `-journal` that a lost database left belongs aside with them |

## Logs

The services log to the journal namespace `justup` (`justup.journald.conf`), apart from the host's journal and
limited to 128 MB on the root disk. Files rotate daily and are deleted once their first entry is six days old, so
entries go within the seven days the privacy notice names. A deployment is refused when that file differs, is
overridden, or older entries remain. Read the logs as root with `journalctl --namespace=justup`.

## Operator mail

`alert.mjs` looks at Justup every five minutes, and at once when an ingest run or a backup fails: the services, the
ingest, the backup and their timers, a release activation that was cut off, the sign-in mail, and the health answer of
the public site. It mails the operator through Resend, from the same address as account mail.

- One mail when a problem starts or changes, and one when it has been away for 90 minutes. A problem that comes back
  sooner is still the same. Problems found together share a mail.
- Whatever is still wrong a day after it was told is told again, every day until it ends. That mail lists everything that
  is wrong, with the time each problem was first seen and the latest log line, so there is one such mail a day. A mail that
  was not accepted counts as not sent, and the next look tries again.
- The subject says `New`, `Over` or `Still wrong`, the most serious problem of that kind and how many more are wrong. Those
  that a mail does not describe are named in one line.
  Each problem comes with what readers notice and what to do. `PROBLEMS` in `alert.mjs` holds these texts, in the order of
  seriousness.
- For the ingest: a failed, refused or overdue sweep, until a newer one is accepted, and a host whose timer has run for two
  hours without any run ever starting. When the listings are then paused, that is another mail. Listings that grow old while a run is in progress are judged when it ends.
- For the ingest, an accepted sweep of a source that stands still counts as none once the API calls the listings
  out of date.
- For sign-in: when the site stops offering codes, when sign-in and search are closed (before the first opening once, neither repeated nor counted with what is wrong; once `.was-open` is on the volume, like any other problem and again after each opening), when 80% and when all of the code mails of a day or month are used,
  when Resend refuses mail for its quota, and when the runner gave up a code mail.
- For the check of a person at sign-in: missing keys while sign-in is open and a secret key that Cloudflare does not accept,
  at once, and an answer that does not come, when it is still missing an hour later. New readers then get no code. The log does not say when the check works
  again, so this counts as over a day after the last failure.
- For made-up addresses: when a day has at least ten sign-in codes that nobody used, and they are a third of the code mails or
  more, until the end of the next day. Justup cannot see returned mail, because its key can only send, so a few returned mails among many good ones show
  only on the [Metrics page](https://resend.com/metrics) of Resend, which allows less than 4%.
- For Stripe: what only an operator can settle there, such as a payment that arrived while the account was being deleted
  and has to be refunded. The mail names the Stripe IDs, each once however often the log repeats it, or the
  number of accounts and where to find them, told again at once for another reason and each day while the problem lasts.
- For the log of the database: when the API could not [empty it](#the-database-log-is-not-emptied) for an hour, and when it works again.
- For the [mail about the opening of Plus](../../docs/account-billing.md#the-mail-about-the-opening): when it waits after a restore, when Resend refuses three mails in a row, when it may not finish in time, when the seven days end with readers left, and when an account's mail stays unconfirmed.
- `OPERATOR_EVENTS` in `alert.mjs` lists the events of the last three; one that is written to the log and not in the list reaches nobody. A mail that cannot
  go out today goes out later, also when the log line is deleted by then.
- For what the API says about itself: a deletion journal that cannot be written, a damaged one that lies aside and when
  it is deleted, failing maintenance, and a model provider
  that is off until an operator clears it. The mail names each part that the log names, and a further
  one gives another mail.
- For the [outside check](../outside-check/README.md): when it gave no sign for an hour, because it does not run or its mails are
  refused. Both ask the health address and name themselves there, but not while a mail of their own was refused, so each
  sees when the other cannot mail. The hour counts from when the site answers and the API
  started. Anyone can send that name, which can hide
  a silence and never causes a false mail.
- For space: when the volume has less than 512 MiB free, or the root disk less than 6 GB, and when the database has used
  [three quarters of its allowed size](../ingest/README.md#when-the-database-is-nearly-full).
- For an accepted ingest that left out many postings as unusable, by the [rule of the health answer](../../docs/job-data.md#run-log).
- At most `JUSTUP_ALERT_MAX_DAILY` mails a UTC day, because sign-in codes go out under the same Resend plan. The second
  half of them is kept for problems that were not told that day. The last one says that no more follow. The first mail of
  the next day lists what is wrong then.
- A mail names the unit, the time and the codes and counts of its last structured log line, never other log text.

`justup-deploy` sends mails of its own about every `deploy`, `rollback`, `open` and `close`, also a refused or failed one, because whoever
holds the deployment key can trigger changes. They repeat the audit log: the time, the request, the old and the new
build ID and commit, the verified signer and origin (`main`, or `emergency` with its reason), and the outcome. One mail goes out before the
switch or opening and one after it; `close` acts first. Both run `alert.mjs` and use `alert.env` of the release that proved healthy last, not of the new one.
The first release on a host reports itself. At most six of these mails go out in a UTC day, and refusals get none of the last
two. What a mail could not tell, the next one repeats. A mail that fails does not stop the change; `justup-deploy` prints a
note.

These mails have limits. A release that is running can use the mail key, stop later alert mails and disturb the second mail,
but not take back the first. It becomes the sender for the change after it. The signer and origin come from the statement
that `justup-deploy` verified against `/etc/justup/release-signers`.

What the five-minute look found and told is kept in `/srv/justup_preview/alert/state.json`, so a restart of the host repeats nothing. While
no mail can be sent, every look tries again and `justup-alert.service` is `failed` in `status`; then one mail tells what is
wrong by that time. When the state itself cannot be read or stored, for example on a full volume, a mail lists everything
that is wrong, up to six times a day and at most half as often as the daily limit allows. These mails are not counted in the
lost state, so on the day it breaks the host can send its daily limit and half as many again: 9 mails instead of 6. When the file was lost after
the mails of a day, the count of that day starts again; with the mails about deployments that is 21 at worst, more than the 15 of
the reserve.

A backup problem ends only with a run that succeeded. Another failure is told as a changed problem, and a run that was
stopped, for example for its memory, as stopped. When the newest set that can be restored is more than 27 hours old, that is
a problem too: a set is taken every day, up to three hours later than the day before. Each of these mails says when the last set that can be restored is deleted.

### The database log is not emptied

The API empties `state/preview.sqlite-wal` once a minute. While it cannot, the file grows until the volume is full, and it
keeps text that readers deleted. A stuck reader fills the volume in one to two days. The mail names the reason.

- `busy`: another process holds the database open. As root, list the processes and the unit of each:

  ```sh
  ls -l /srv/justup_preview/state/
  find /proc/[0-9]*/fd -lname '/srv/justup_preview/state/preview.sqlite*' 2>/dev/null | cut -d/ -f3 | sort -u |
    while read -r pid; do echo "$pid $(tr '\0' ' ' < /proc/$pid/cmdline) $(cut -d/ -f3- /proc/$pid/cgroup)"; done
  ```

  The API and the runner are always in the list. A backup, an ingest or an operator command ends by itself; one that is still
  there after an hour is stuck. Stop its unit, or end the process when it has none. When only the API and the runner are
  left, restart the runner, then the API.
- `sqlite_13`: the volume is full. Look at `status` and the sizes in `/srv/justup_preview`. Restarting the API does not help
  until there is room.
- Another number is an [SQLite result code](https://sqlite.org/rescode.html), such as 10 for an error of the disk.

### Codes of a failed backup

| Code | What happened | What to do |
| --- | --- | --- |
| `invalid_settings` | The address or the keys of the bucket, or the public key, are missing or wrong. Copies stay on the host only. | Compare `backup.env` with [the setup](#set-up-the-keys-and-the-bucket). |
| `invalid_signing_key` | The signing key cannot be read. No new set is made, and the journal copy is unsigned. | Install the key again as in [the setup](#set-up-the-keys-and-the-bucket). |
| `journal_copy_failed` | The deletion journal could not be read, does not match the database, or could not be copied. New sets cannot be restored without it. | Look for a mail about the journal, and at the free space. |
| `journal_upload_failed`, `backup_upload_failed` | R2 did not take the journal or the set. It stays on the host and the next run tries again. | Look at the state of Cloudflare, then at the bucket's key. |
| `backup_copy_failed` | The database could not be copied, or the copy did not pass its check. | Look at the free space. If it goes on, treat the database as damaged: keep the last good set and see [Restore](#restore). |
| `backup_no_room` | The new set would not fit, so none was made. | Free space on the volume or make it larger. |
| `unsent_set_deleted` | An old set was deleted for room before it was sent to R2. The new one was made. | Find out why sets are not sent. |
| `backup_expiry_failed` | Old sets could not be deleted, so they stay longer than seven days. | Delete them in `backups/` as root. |

### Which mail comes by which route

| Mail | Sent by | Through | Still arrives when |
| --- | --- | --- | --- |
| Problems on the host, and what to settle in Stripe | `alert.mjs`, every five minutes | Resend | the site's Worker is down |
| A deployment, rollback, opening or closing | `justup-deploy` | Resend | the site's Worker is down |
| The site does not answer or is not ready, listings are old, the build has changed, or the host gives no sign | The [outside check](../outside-check/README.md) | Cloudflare | the host or Resend is down |

When Resend refuses the key or pauses the account, no mail comes from the host and readers get no sign-in codes. When Cloudflare is
down, the outside check is silent, and the host reports the site. No mail at all is no proof that all is well: a dead
host with Cloudflare down tells nobody.

## Backups

`backup.mjs` runs every hour as its own user, which alone can read the backups and their keys. Each run first
copies the deletion journal, checks it against the database and sends it to R2, so a run that is stopped later has sent it.
The first run of a UTC day then copies the database into a new set, copies the journal again and puts it beside: a journal copied before its database can lack a deletion that the
database knows, and the restore refuses such a set. A set counts only when its database opens, passes SQLite's
integrity check and can be restored with its journal.

Only a live database is copied, and the copy is not live. When the file is missing, empty or anything else, the run copies
and sends nothing, fails with the cause, and the operator gets a mail. The earlier sets still go before they are seven days
old, because the privacy notice promises that: restore one before the day that the mail names. A new set whose compressed
file is less than half as large as the one before is kept and sent, and the run ends with `set_much_smaller`, so that
somebody looks whether data is missing while the larger sets are still there.

A backup and an ingest never run at the same time, because beside company research both could need more memory than Justup
has. The backup is due at minute 20 and the ingest at minute 30. Whoever comes second waits for a lock on `state/` and is
the next to get it. A backup waits up to two hours and an ingest 45 minutes, each longer than the other should run; after
that the unit fails and the operator gets a mail. A backup started by hand can wait for an hour.

Backups usually end an hour apart. When every ingest takes its full hour, a backup starts up to 75 minutes after the one
before ended. That can become two hours once, after a copy of the database that ended past minute 20. After three hours
without a new backup the operator gets a mail.

- On the volume, `/srv/justup_preview/backups/<UTC time>/` holds a set, whose database is compressed, and
  `backups/journal/` the latest journal. At most seven sets stay. Each run first
  deletes what is three hours short of seven days, because the next run can start two hours later, and what a killed run left.
- In the R2 bucket `justup-backups`, objects are named `<journal>/sets/<UTC time>.tar.age` and
  `<journal>/journals/<UTC time>.tar.age`. `<journal>` is the identity of the database's deletion journal, so the
  database of a new installation never looks like a newer copy of a lost one.
- Once a day, after the set of the day was sent, the run lists the bucket. It fails with `bucket_set_missing` when that set is
  not there in its full size, with `bucket_keeps_too_long` when an object is older than seven days, which means that the
  lifecycle rule does not work, and with `bucket_not_listed` when the key may not list.
- A day whose set was never sent, because R2 could not be reached, exists only on the host and is lost with it.
- A copy named more than five minutes in the future was made while the clock was ahead. No restore accepts it, and the next
  run deletes it. A clock that jumps ahead by a week makes the next run delete every earlier copy on the host: compare
  `date -u` first when all sets are gone, and use those in the bucket.
- When the journal cannot be copied, the database copy is still kept and sent, the run fails, and the operator gets a mail.
  A later run adds the journal. A set without a journal is kept as long as any other.
- Whatever else fails, a run still tries to copy and send the journal. Without a valid signing key it keeps an unsigned
  copy in `backups/journal-unsigned/`, which never leaves the host. It reports all failures at its end.

A new set needs free space for one and a half times the database, which covers the copy and its compressed file, or for half
of it and 1 GiB for the next sweep, whichever is more, and 256 MiB for the other services. A database of 2 GiB fits
beside the newest set. Up to seven sets stay while they fit. When room is missing, the oldest that
were sent to R2 are deleted first, then the oldest that were not, but never the newest one that can be restored. When one
goes that was never sent, the new set is made, and the run ends with `unsent_set_deleted`, so that the operator gets a mail. If
the new set would not fit even then, nothing is deleted and the run fails with `backup_no_room`. Every run reports `sets`, the number kept, and `roomBeside`, how many earlier sets can stay
when the next one is taken. When that falls below three, a mail asks for a [larger volume](#make-the-volume-larger).

Backups run only after root has said once which database the host holds. Do that after the privacy notice that describes the
backups is live:

```sh
justup-deploy start-backups new-installation   # the first host, or a deliberate fresh start
justup-deploy start-backups restored           # after the restore on a new host
```

The command refuses while no ingest run was accepted: the empty database would be the only set of that day. Until it has
run, the operator gets a daily mail that `justup-backup.timer` is not running.

Every backup has a `manifest.json` with the set's name and the time and SHA-256 of each copied file, signed with a key
that root holds in `/etc/justup/backup-signing.pem` ([`backup-set.mjs`](backup-set.mjs)). `justup-deploy install` creates
that key once and prints its public half as `backupPublicKey`.

### Run a program of a release

**Root never runs a program of a deployed release and never sources its configuration.** Whoever holds the deployment key
decides what is in them, so they run only with the rights of Justup's own users. Root also does nothing inside `state/`
and `journal/`, where a service could have put a link in place of a file.

The steps below that need the release go through these functions. Paste them once into the root shell (`bash`) in which
you work. Each call is a unit of its own without root's rights. The program cannot reach the terminal: it gets input only
from a pipe, and control characters in its output are shown as text.

```sh
state=/srv/justup_preview/state aside=/srv/justup_preview/restore node=/srv/justup_preview/current/runtime/bin/node
run_as() (   # run_as <user> [<option of systemd-run>]... <program> [<argument>]...
  set -o pipefail; user=$1; shift
  [ ! -t 0 ] || exec < /dev/null
  systemd-run --wait --pipe --quiet --collect --expand-environment=no --uid="$user" --gid="$user" --slice=justup-preview.slice \
    -p UMask=0007 -p NoNewPrivileges=yes -p CapabilityBoundingSet= -p ProtectSystem=strict -p ProtectHome=yes -p PrivateDevices=yes \
    -p WorkingDirectory=/srv/justup_preview/current/app "$@" 2>&1 | cat -v
)
as_api() {   # systemd refuses a unit when the directory it shows as /var/tmp is missing, as after `restore-opened`
  [ -d $aside/work ] || { install -d -m 700 $aside && install -d -o justup-preview-api -g justup-preview-api -m 700 $aside/work; } || return
  run_as justup-preview-api -p SupplementaryGroups=justup-preview-state -p PrivateNetwork=yes \
    -p ReadWritePaths="$state /srv/justup_preview/journal" -p BindPaths=$aside/work:/var/tmp \
    -E JUSTUP_DB_PATH=$state/preview.sqlite -E JUSTUP_DELETION_JOURNAL_PATH=/srv/justup_preview/journal/deletion-journal.jsonl -E JUSTUP_SHARED_STATE=true "$@"
}
# A program that needs the internet reaches public addresses only: not this host, a neighbour or the provider's metadata.
public=(-p RestrictAddressFamilies='AF_UNIX AF_INET AF_INET6' -p IPAddressAllow=127.0.0.53/32)
for range in localhost link-local multicast 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10 fc00::/7 $(hostname -I); do
  public+=(-p IPAddressDeny=$range)
done
stopped() {   # whether nothing of Justup can write to state/
  local running
  running=$(systemctl list-units --plain --no-legend --state=active,activating,reloading,deactivating 'justup-ingest-accept-drop@*.service') &&
    [ -z "$running" ] &&
    [ "$(systemctl show --property=ActiveState --value justup-preview-api.service justup-preview-runner.service \
      justup-ingest.service justup-backup.service |
      grep -cE '^(inactive|failed)$')" = 4 ] || { echo 'Refused: Justup runs. Stop it first.' >&2; false; }
}
hand_over() {   # copies for the API's user, which as_api shows it as /var/tmp
  rm -rf $aside/work && install -d -o justup-preview-api -g justup-preview-api -m 700 $aside/work &&
    cp -RP "$@" $aside/work/ && chown -RP justup-preview-api: $aside/work
}
```

### Set up the keys and the bucket

The owner does this once, before the first deployment. The private key and opened backups never lie on a machine or in an
account where agents or other people work, because whoever reads them reads every account.

1. Create the key pair that opens backups, with `age` in the version that [`runtimes.json`](../release/runtimes.json) names.
   Make a passphrase in the password manager first and paste it when asked; an empty one makes `age` invent and show another.
   The private key then exists on the disk only encrypted, and never on the screen:

   ```sh
   umask 077 && set -o pipefail
   age-keygen | age --passphrase --output justup-backup.key.age
   age --decrypt justup-backup.key.age | age-keygen -y
   ```

   Both lines print the same `age1…` key. Only that goes to the host, as `JUSTUP_BACKUP_RECIPIENT`. Keep the file and, apart
   from it, the passphrase in the password manager, and a second copy of both offline: without them no backup off the host can
   be read.
2. Keep the `backupPublicKey` of the installation beside it. It is what proves later that a backup is from this host.
3. Set both rules in the Cloudflare dashboard, under R2, the bucket `justup-backups`, Settings. Both apply to every object,
   so their prefix stays empty:

   | Rule | Value | File that describes it |
   | --- | --- | --- |
   | Object lifecycle rules | Delete uploaded objects after 5 days | [`lifecycle.json`](bucket/lifecycle.json) |
   | Bucket lock rules | Retain objects for 4 days | [`lock.json`](bucket/lock.json) |

   Reload the page and read both back. Objects then cannot be overwritten or deleted for four days and are deleted after
   five. R2 needs up to a day for that, so none reaches seven days. Do not use `wrangler login` for this: that login
   reaches the whole Cloudflare account and stays on the machine, and an R2 key for one bucket cannot change its rules.

4. Create the host's R2 key with the permission `Object Read & Write` for this bucket only.

After the first backup, show on the host that this key can change neither the rules nor a stored object. The requests use
an object of their own and never a backup, and the second one writes the rule that is there already, so a key that is too
broad does no harm. First compare `same` with what the dashboard shows. As root, with
[`run_as`](#run-a-program-of-a-release), the requests run as the backup's user, which has the key anyway:

```sh
run_as justup-backup "${public[@]}" -p EnvironmentFile=/srv/justup_preview/current/config/backup.env /bin/bash -c '
  ask() { printf "%s: " "$1"; shift; printf "user = \"%s:%s\"\n" "$JUSTUP_BACKUP_ACCESS_KEY_ID" "$JUSTUP_BACKUP_SECRET_ACCESS_KEY" |
    curl -sS -w " %{http_code}\n" --config - --aws-sigv4 aws:amz:auto:s3 "$@"; }
  bucket="$JUSTUP_BACKUP_ENDPOINT/justup-backups" object="throwaway/$(date -u +%Y%m%dT%H%M%SZ)"
  same="<LifecycleConfiguration><Rule><ID>delete-after-five-days</ID><Status>Enabled</Status><Filter><Prefix></Prefix></Filter><Expiration><Days>5</Days></Expiration><AbortIncompleteMultipartUpload><DaysAfterInitiation>1</DaysAfterInitiation></AbortIncompleteMultipartUpload></Rule></LifecycleConfiguration>"
  first=$(ask 1 "$bucket?lifecycle"); echo "$first"
  case "$first" in *" 403") ask 2 -X PUT --data-binary "$same" "$bucket?lifecycle";; *) echo "2: left out";; esac
  ask 3 -X PUT --data-binary first "$bucket/$object"
  ask 4 -X PUT --data-binary second "$bucket/$object"
  ask 5 -X DELETE "$bucket/$object"
  ask 6 "$bucket/$object"
  ask 7 -o /dev/null "$bucket?list-type=2"'
```

| Request | Right answer | On another answer |
| --- | --- | --- |
| 1 | 403 with `AccessDenied` | 200: the key can read the rules, so it is too broad. Leave out 2 and make a new key |
| 2 | 403 with `AccessDenied` | 200: the key is too broad. Read both rules back and make a new key |
| 3 | 200 | The key cannot store, so the backup cannot either, and the refusals after it mean nothing |
| 4 and 5 | An error | 200 or 204: the lock rule does not work. Set it again before the next backup |
| 6 | `first 200` | The object was changed: as for 4 and 5 |
| 7 | 200 | The key may not list, so every backup fails with `bucket_not_listed`: make a new key with the permission above |

A 403 with `SignatureDoesNotMatch` means that the request was wrong and says nothing about the key. The lock rules have no
address for this kind of key; 4 and 5 show their effect. Nobody deletes the object: the lock holds it for four days, and
the lifecycle rule deletes it after five.

### Open a backup

Where the owner keeps the private key, in a checkout of this repository. Download the object in the Cloudflare
dashboard, under R2, `justup-backups`. Every step uses a new empty directory:

```sh
umask 077 && mkdir opened opened/set
age --decrypt --identity justup-backup.key.age --output opened/set.tar <downloaded-object>
tar -xf opened/set.tar -C opened/set
node deploy/host/backup-set.mjs opened/set <backupPublicKey>
```

The last command refuses a backup of another host, a changed or exchanged file, one that is seven days old, and a
journal copied before its database. It prints when each file was copied and unpacks
the database beside its compressed file. Deletions after the time of the journal are not
in it, and nothing else shows them: compare that time with the moment the host was lost. For a set of another schema
epoch it names both numbers: use the release that wrote it.

A set is restored with the newest journal. That can be older than the set, because the first run of a day sends a journal
before it copies the database. Such a journal lacks what was deleted meanwhile, and those accounts would come back. So check
the two together, once the journal is opened into `opened/journal` in the same way:

```sh
node deploy/host/backup-set.mjs opened/set <backupPublicKey> opened/journal
```

When it refuses with `journal_older_than_database`, use the journal of the set itself, and run the command again:

```sh
rm -r opened/journal && cp -R opened/set opened/journal
```

### Drill

Before the first readers, and after a change to the backup, the owner opens the newest set and the newest journal as
above, into `opened/set` and `opened/journal`, and starts the API on them. `backup.test.mjs` runs the same commands on
synthetic data:

```sh
(
  set -e
  export JUSTUP_DB_PATH=$PWD/opened/drill/preview.sqlite JUSTUP_ORIGIN=https://drill.example
  export JUSTUP_TRUSTED_INGRESS_SECRET=$(printf 'A%.0s' $(seq 43))
  export JUSTUP_STRIPE_MODE=test JUSTUP_STRIPE_ACCOUNT_ID=acct_drill JUSTUP_STRIPE_PORTAL_CONFIGURATION_ID=bpc_drill
  export JUSTUP_STRIPE_WEBHOOK_SECRET=whsec_$(printf 'A%.0s' $(seq 16))
  rm -rf opened/drill
  mkdir opened/drill
  node deploy/host/backup-set.mjs opened/set <backupPublicKey> opened/journal
  cp opened/journal/deletion-journal.jsonl opened/drill/
  cp opened/set/preview.sqlite opened/drill/restored.sqlite
  node server/main.mjs --prepare-restored-db opened/drill/restored.sqlite --plus-opened-at <plusOpenedAt>
  mv opened/drill/restored.sqlite opened/drill/preview.sqlite
  node server/restored-billing.mjs --skip
  node server/main.mjs &
  curl --retry 10 --retry-delay 1 --retry-connrefused -H "X-Justup-Ingress: $JUSTUP_TRUSTED_INGRESS_SECRET" -H 'X-Justup-Client-IP: 127.0.0.1' \
    http://127.0.0.1:8787/api/v1/health || :
  kill $!
)
```

`<plusOpenedAt>` is when Plus [opened](../../docs/account-billing.md#open-and-close-the-sale), as `2026-01-15T08:00:00Z`, or `never` when it has not opened yet, also when the opening is planned. The billing settings are invented: the API does not
start without any when somebody in the backup has begun to buy, and it asks Stripe for nothing. The drill ends at the first
command that fails, before the API starts, and can be repeated. It has worked when the answer has
`"deletionJournal":{"ok":true}`. The files hold the data of real people: delete `opened` and the downloaded objects at once.

```sh
rm -r opened
```

### Restore

`status` lists the sets on the volume. A restore stops Justup for some minutes. When Justup is not healthy for another reason
than its database, repair that first: a restore that is refused starts the old database again, and when that does not become
healthy, the whole site stays stopped.

```sh
ssh justup-deploy@<host> restore <set> <set> <plus-opened-at>
```

`<plus-opened-at>` says when Plus [opened](../../docs/account-billing.md#open-and-close-the-sale), as `2026-01-15T08:00:00Z`, or is `never`, also when the opening is only planned. A backup
can be older than the opening, so there is no default. A word that is neither, or a time to come, is refused before anything
stops. `never` is refused with `plus_has_opened` when the backup or the present database knows somebody who has begun to buy; the old database then runs again,
unless an earlier restore has not ended; then Justup stays stopped.

`justup-deploy` copies the set and the latest journal to where only root and the restore can reach them and checks the
room, all before it stops anything. The restore then checks signature, age and content, repeats the deletions from the
live journal, ends all sessions and pauses paid access. When the live journal is missing, it takes the newest signed copy
that covers the set and prints when that was made. A copy older than the database of the set, or one that lacks a deletion
the present database knows, is refused, and nothing replaces a live journal. A live journal that lacks such a deletion is an
older copy and refused too. After a refusal the old database runs again, except when the live journal is damaged or an older copy.
When nothing is refused, it moves to `backups/replaced-<UTC time>/`, which the backup deletes within seven days. The next backup takes a set
of the restored database, also when there is one of that day.

The API refuses such a journal too, so Justup then stays stopped. An older copy shows as `live_journal_lacks_known_deletions`.
Put a later copy back or, when there is none, [recover the journal](../../server/README.md#recover-the-journal). Then send
`check-billing`, which starts Justup again.

The same request sent again, after a lost answer for example, is refused: it would take away what was written since. To do
it on purpose, add the time `endedAt` of `lastRestore` in `status`: `restore <set> <set> <plus-opened-at> <time>`.

A refused restore ends with one of these words:

| Word | Why | What to do |
| --- | --- | --- |
| `set_damaged`, `files_differ`, `signature_invalid`, `manifest_missing`, `manifest_version_unknown` | The set is damaged, changed or signed by another host | Restore another set. For the backup of another host, give the `backupPublicKey` of that host |
| `another_set`, `set_without_database` | The set has another name inside, or no database | Restore another set |
| `too_old_or_from_the_future` | It is older than the deletions that a journal keeps | Restore a newer set |
| `database_other_release` | It has the schema of another release | [Deploy](#deploy) a release with that schema, then restore |
| `journal_missing`, `journal_older_than_database`, `journal_does_not_cover_set` | This host has no journal, and no signed copy of it covers the set | Put the latest copy from the bucket into `backups/journal`, or restore another set |
| `journal_copy_lacks_known_deletions` | The present database knows a deletion that the copy lacks | Bring a later copy of the journal |
| `live_journal_damaged` | The journal on this host cannot be read, so every set is refused | Put its latest copy back, or follow [this section](#when-the-journal-is-lost-everywhere) |
| `live_journal_does_not_cover_set` | The journal on this host is older than the set | Put its latest copy back, or restore an earlier set |
| `live_journal_lacks_known_deletions` | The journal on this host is an older copy that lacks deletions the present database knows | Put a later copy back or, when there is none, [recover the journal](../../server/README.md#recover-the-journal), then send `check-billing` |
| `live_journal_of_another_database` | The journal on this host began after the set, or belongs to another installation. It repeats deletions that the set does not know | Restore a set taken after the time that the answer names. Without one, the owner decides what is given up; only then move the journal out of `journal/` as root, keep it, and send the request again |

Services can write in `journal/` and `backups/`, so root puts a journal there only with these commands, which follow no
link, after Justup was [stopped](#stop-justup). The first moves the present one out, the second places a copy, and the third
gives the restore a signed copy with its manifest:

```sh
install -d -m 700 /srv/justup_preview/restore && mv -T /srv/justup_preview/journal/deletion-journal.jsonl /srv/justup_preview/restore/deletion-journal.jsonl
install -T -o justup-preview-api -g justup-backup -m 640 <copy> /srv/justup_preview/journal/deletion-journal.jsonl
rm -rf /srv/justup_preview/backups/journal && cp -RPT <opened copy> /srv/justup_preview/backups/journal && chown -RP justup-backup:justup-backup /srv/justup_preview/backups/journal
```

When the database file is gone while the API or the runner still runs, the first request stops nothing and says so. The same
request again gives the deleted file up.

No restore can tell when this host got a new journal because the old one was [lost](#when-the-journal-is-lost-everywhere).
Never restore a set or a journal from before the new journal: it brings back accounts deleted since. The bucket keeps such
copies for up to five days.

Before the services start, the database is compared with Stripe. Handle everything that `billing` lists in the answer as
[Operate backups](../../server/README.md#operate-backups) says. Without sales the runner has no Stripe key. The restore then
looks for customers of Stripe in the set and in the present database before it stops anything. With none, it ends
without a comparison. When it finds one, it is refused: deploy a configuration with the key first. Neither the API nor the
runner starts on a restored database before the comparison is recorded in it.

With an entry in `unmatchedSubscriptions` the site comes back closed, so that nobody who pays already buys again, and `next`
in the answer says so. Handle the list, then open it as after [new notices](#new-notices).

When the present database is lost, a deployment and a rollback are refused. When it is broken inside, no release becomes healthy
on it, and they end with `activating` true. A restore works in both cases, and starts the release that proved healthy last or
proves the one that is active.

A restore that cannot end leaves Justup stopped, also after a restart of the host, and `restoreUnfinished` in `status` is
true. When Justup does not become healthy at the end of a restore, everything is stopped again. The answer
names the reason, and `logs audit` shows which set and journal are in place and the last deletion the journal knows. Until
the restore has ended, a deployment and a rollback only switch the release and start nothing. A restore that was cut off while
it still copied has stopped nothing: `restoreUnfinished` is true, Justup runs, every request works as usual, and
`deploy`, `rollback` and `check-billing` delete its copies. To end a restore that has stopped Justup:

- Send `check-billing`. It compares again and starts Justup, also when the host restarted in the middle of the restore, and
  deletes the copies of the backup that a restore which was cut off left on the volume. When the new database was not in place
  yet, the old one first gets its log back from `backups/replaced-…`. When Stripe refused the key, deploy
  a configuration with a working one first. The answer `not_restored` can mean that the restore was cut off before it stopped
  anything. The command then starts nothing: when you stopped the API and the runner yourself, start them with
  `systemctl enable --now`.
- When the present database was another one, lost or damaged, nothing shows whether somebody paid after the backup, and a
  host without a key asks: if nobody ever paid, send `skip-billing`. Otherwise deploy a configuration with the key and send
  `check-billing`; people who paid would stay charged without access. `skip-billing` is refused in every other case, also
  after the key was taken out of the configuration, and when the restored database has customers of Stripe. While a restore is
  open, a second one on a host without a key never starts Justup by itself.

**After every restore both model providers are off,** because the spending recorded in the backup is older than what was
spent. New searches, the AI filter, company research and the Hiring Wire stand still until you clear both halts. With any
other reason than the recorded one, `clear-halt` changes nothing and prints the totals of the day and the month. Compare
them with the provider's console first:

```sh
ssh justup-deploy@<host> clear-halt gemini show
ssh justup-deploy@<host> clear-halt gemini restored_database
ssh justup-deploy@<host> clear-halt typesafe show
ssh justup-deploy@<host> clear-halt typesafe restored_database
```

What was spent after the backup is missing from the totals, so the limits of that day and month allow that much more. When
the console shows much more than the totals, wait with clearing until the next day, or the next month. This halt replaces an
earlier one of the same provider that was in the backup.

After losing the host:

1. First download the last two sets and the latest journal from the bucket: they are deleted five days after they were
   sent. [Open](#open-a-backup) and check them. [Install](#install-as-root) Justup on the new host with a release that has the
   [schema epoch](../../docs/schema.md) of the set, which is the release that wrote it if the epoch has changed since. Do
   steps 1, 2, 3 and 5: do not run `create-database`, and keep `/root/justup-release` for now. Do not deploy yet.
2. Copy the opened files to the host and restore them with the `backupPublicKey` of the lost host, as root. The extracted
   release does the work, because none is active, and no service starts. It is refused when a deletion journal is
   on the new host already. It deletes the two directories once the database is in place:

   ```sh
   ssh root@<host> install -d -m 700 /srv/justup_preview/restore
   scp -r opened/set opened/journal root@<host>:/srv/justup_preview/restore/
   ssh root@<host> justup-deploy restore-opened <backupPublicKey> /root/justup-release <build-id> <plus-opened-at>
   ssh root@<host> rm -r /root/justup-release /root/justup-release.tar.gz
   ```

   On a host where a release has already proved healthy, [close the site](#close-the-site) first, and leave out the release and its
   build ID. That restore compares with Stripe and starts Justup by itself.
3. [Deploy](#deploy) the release with its configuration. While the restore is open this starts nothing, and the host keeps
   sign-in and search closed. [Repeat the deletions](#make-up-for-what-came-after-the-last-copies) made after the last copy of the journal. Then send
   `check-billing`, which compares the database with Stripe and starts Justup. Without sales, if nobody ever paid, send
   `skip-billing` instead.
4. Every model provider is halted after a restore. Compare each provider's console with the totals that the first command
   prints, then clear both halts:

   ```sh
   ssh justup-deploy@<host> clear-halt gemini restored_database
   ssh justup-deploy@<host> clear-halt typesafe restored_database
   ```

5. Run `justup-deploy start-ingest` and, when its run is accepted, `justup-deploy start-backups restored`. See
   `systemctl start justup-backup.service` succeed. A set that is several days old can leave the site without listings: more than
   20% of its postings have closed since, so the run fails with `sweep_incomplete`. Then
   [accept the drop](../ingest/README.md#accept-a-genuine-drop), also when one was accepted after the backup. Keep the new `backupPublicKey`: from now on it proves the backups.
6. Delete `opened` and the downloaded objects on the owner's machine.

### Make up for what came after the last copies

After losing the host, what happened after the last copies is missing:

- **Deletions** made after the journal copy are back. `journalCopiedAt` in the answer to `restore-opened` is the time of the
  copy. Look for proven deletions since then as in step 4 of the [next section](#when-the-journal-is-lost-everywhere), add them
  and do its step 5, between the deployment and `check-billing`, while nothing runs. When the restore has started Justup by
  itself, [stop it](#stop-justup) for this, do step 6 too, and start the tunnel after it.
- **Purchases** made after the set are in the list that the comparison with Stripe prints. Handle every entry as
  [Operate backups](../../server/README.md#operate-backups) says. Only then open the site as in
  [First deployment](#first-deployment), step 3.
- **Removals on request** that are newer than the journal copy are lost too. Before the first import, go through these requests
  in the mailbox and [repeat them](../../docs/job-data.md#repeat-removals-after-a-loss).
- **Accounts, searches and company requests** made after the set are gone, and nothing brings them back.

While the site is closed, a deleted account that is back harms nobody: the restore has ended every session, no one can sign
in or search, no page shows an account, and Justup sends readers no mail: within seven days after Plus opened, the
[mail about it](../../server/README.md#continue-the-mail-about-the-opening) is held too. So the site opens only when both lists are
handled and the owner has decided how the people with an account are told that something they deleted may be back and has
to be deleted again.

### When the journal is lost everywhere

Without its journal a set cannot be restored in the usual way, and no command overrides that. The restore below brings
back every account, search and company request that people deleted after the set was taken. Only the owner may
order it, and the site stays closed until step 8. Work as root on the host, in one shell with the
[functions above](#run-a-program-of-a-release):

1. Send [`close`](#close-the-site) first, then [stop Justup](#stop-justup). Even when `close` is refused because the API is not
   healthy, the release stays marked closed.
2. Bring the set to `restore/`. On the same host, take it from the volume:

   ```sh
   : ${aside:?} && install -d -m 700 $aside && rm -f $aside/checked && [ ! -e $aside/set ] &&
     cp -RP /srv/justup_preview/backups/<UTC time> $aside/set
   ```

   When this fails and `$aside/set` is there, it is the set of an earlier restore: delete it with `rm -r $aside/set` and repeat
   the command.

   A new host has no `current`, which the functions need. There, first [create a database](#install-as-root), deploy the release
   and [stop Justup](#stop-justup) again. Move the journal of that empty database out, or step 3 refuses it, and
   copy the opened set to `restore/set` with `scp -r` as [above](#restore):

   ```sh
   install -d -m 700 /srv/justup_preview/restore && rm -f /srv/justup_preview/restore/checked &&
     mv -T /srv/justup_preview/journal/deletion-journal.jsonl /srv/justup_preview/restore/empty-journal.jsonl
   ```

   Check it, as the API's user on a copy. Go on only when the `set` it prints is the one you chose:

   ```sh
   : ${state:?} ${aside:?} && rm -f $aside/checked && hand_over $aside/set &&
     as_api $node deploy/host/backup-set.mjs /var/tmp/set <backupPublicKey> && echo lost > $aside/checked
   ```

   If you stop here, run the [undo](#undo-an-unfinished-restore), which deletes the copies. Otherwise put the present `state/`
   aside as a whole. This begins only while Justup is stopped, after a check that succeeded:

   ```sh
   : ${state:?} ${aside:?} && stopped && [ "$(cat $aside/checked)" = lost ] && rm $aside/checked &&
     mv -T $state $aside/old && install -d -g justup-preview-state -m 2770 $state
   ```

   `old` holds the only copy of the database that was lost: never move or copy anything over a file in it. When this or a later
   step up to 5 fails and cannot be repeated, [undo it](#undo-an-unfinished-restore) before you try again.

3. Place the set's database and start a journal for it. Nothing happens while a database, a `-wal`, a `-shm` or a `-journal` is in
   `state/`, because SQLite would write an old `-wal` or `-journal` into the new database:

   ```sh
   : ${state:?} ${aside:?} && stopped && as_api /bin/sh -euc '
     for file in preview.sqlite preview.sqlite-wal preview.sqlite-shm preview.sqlite-journal; do
       [ ! -e /srv/justup_preview/state/$file ] || { echo "$file is there already"; exit 1; }
     done
     cp /var/tmp/set/preview.sqlite /srv/justup_preview/state/preview.sqlite
     chmod 660 /srv/justup_preview/state/preview.sqlite' &&
     as_api $node server/main.mjs --new-deletion-journal
   ```

   When only the last command failed, repeat only that one. A damaged journal stays where it is: the new one takes over every
   deletion that can still be read in it. The API deletes the damaged file a day later. When the command prints
   `unreadableLines` above 0, it waits up to three days and a mail reminds you daily: look at those lines in
   `/srv/justup_preview/journal/deletion-journal.jsonl.*.old` with `as_api /bin/cat`, then delete that file.

4. Find the deletions again. Only a proven one counts, because step 5 deletes the account and everything in it:

   - a written request in the support mailbox, or
   - a subscription that Justup cancelled for a deletion. In Stripe, open the `customer.subscription.deleted` events since the
     set was taken. `request.idempotency_key` of such an event ends in `/cancel:<subscription>`. Stripe
     [gives out events](https://docs.stripe.com/api/events) for 30 days.

   A subscription that ended is no proof by itself. It also ends when the reader cancelled it, when a renewal stays unpaid, and
   after a full refund or a dispute; the key of a stop by Justup for such a reason ends in `/stop`. Every other account stays. In doubt, do
   not delete: ask the reader.

   For each proven deletion, the journal needs the account's ID. This prints it. Type the address of the request, or the
   `sub_…` or `cus_…` number from Stripe. An account's address has only unaccented letters, so write a domain with others
   in its `xn--` form:

   ```sh
   read -rp 'Address or number: ' known; printf '%s' "$known" | as_api $node --no-warnings -e '
     const { DatabaseSync } = require("node:sqlite"), known = require("node:fs").readFileSync(0, "utf8").trim();
     const db = new DatabaseSync(process.env.JUSTUP_DB_PATH, { readOnly: true });
     console.log(db.prepare(`SELECT a.id, b.customer_id, b.subscription_id FROM auth_accounts a LEFT JOIN justup_billing_accounts b
       ON b.account_id = a.id WHERE a.email = lower(:known) OR b.customer_id = :known OR b.subscription_id = :known`).all({ known }));'
   ```

   `[]` for an address means that the set does not have the account, so there is nothing to add. `[]` for a number means only
   that the set does not have the purchase; the account can still be there. Then type the e-mail address of the customer in
   Stripe. The payer typed it and nobody checked it, so when it finds an account, ask the reader before you add it. When that
   finds nothing either, the account was probably made after the set. Do not guess an ID: note the numbers from Stripe
   for the owner.

   Write each proven deletion into the journal:

   ```sh
   justup-deploy record-deletion <account-id>
   ```

   It refuses an ID that the database does not have or that is recorded already, and works only while Justup is stopped. It
   prints `deletionsToRepeat`: how many deletions step 5 has to repeat. Keep the last number.

   Other deletions cannot be found. The owner decides before the site opens how the people with an account are told that
   something they deleted may be back.

   This prints every deletion that step 5 will repeat, with who added it and the address of its account, and at the end how many of
   them are in the set:

   ```sh
   as_api $node --no-warnings -e '
     const { DatabaseSync } = require("node:sqlite"), db = new DatabaseSync(process.env.JUSTUP_DB_PATH, { readOnly: true }), lines = [];
     for (const line of require("node:fs").readFileSync(process.env.JUSTUP_DELETION_JOURNAL_PATH, "utf8").trim().split("\n").slice(1).map(text => JSON.parse(text))) {
       if (line.kept) { for (const one of lines) one.withdrawn ||= one.id === line.kept; } else { lines.push(line); }
     }
     const names = { account: "email FROM auth_accounts", search: "id FROM justup_searches", company_request: "id FROM justup_company_requests", recovered_draft: "id FROM justup_recovered_drafts" };
     let present = 0;
     for (const { at, kind, id, by, withdrawn } of lines) {
       if (withdrawn) { continue; }
       const removal = !(kind in names);
       const row = removal
         ? !db.prepare("SELECT 1 FROM justup_removals WHERE kind = ? AND id = ?").get(kind, id)
         : db.prepare(`SELECT ${names[kind]} WHERE id = ?`).get(id);
       if (row) { present++; }
       console.log(new Date(at).toISOString(), kind, id, by ?? "justup", row ? row.email ?? (removal ? "to repeat" : "in the set") : (removal ? "ALREADY IN THE SET" : "NOT IN THE SET"));
     }
     console.log("In the set:", present);'
   ```

   Each `operator` line, from this attempt or an undone one, must show the account of its request or number. Withdraw a wrong one
   and add the right one:

   ```sh
   justup-deploy withdraw-deletion <account-id>
   ```

   Lines marked `justup` were recorded by Justup itself, and `withdraw-deletion` refuses them with `recorded_by_justup`. It also
   refuses an ID that is not recorded or no longer in the database. Run the list command again after every change, and go on only
   when it is right.

   When a command says that the journal is damaged, undo and begin again with the check of the set. Move the journal out as
   `begun-…`; `take-over-deletions` then takes every line that can be read and prints how many cannot. Do not run
   `--new-deletion-journal` a second time in this attempt.

5. Prepare a copy, which repeats these deletions, ends all sessions, pauses paid access and halts both model providers, and put it in
   place. In place of `<plusOpenedAt>` write when Plus [opened](../../docs/account-billing.md#open-and-close-the-sale), as
   `2026-01-15T08:00:00Z`, or `never` when it has not opened yet, also when the opening is planned. The set can be older than the
   opening, so nothing else knows it. `plusOpening` in the answer shows the date in the set and the one you wrote. The copy is made by SQLite, because after a killed process the newest changes are only in the `-wal`. When a command
   fails, the ones after it do not run. First prepare it:

   ```sh
   : ${state:?} ${aside:?} && stopped &&
     as_api /bin/rm -f $state/restored.sqlite $state/restored.sqlite-wal $state/restored.sqlite-shm $state/restored.sqlite-journal &&
     as_api $node --no-warnings -e '
       const { DatabaseSync } = require("node:sqlite"), path = process.env.JUSTUP_DB_PATH;
       new DatabaseSync(path, { readOnly: true }).prepare("VACUUM INTO ?").run(path.replace(/preview\.sqlite$/u, "restored.sqlite"));' &&
     as_api /bin/chmod 660 $state/restored.sqlite &&
     as_api $node server/main.mjs --prepare-restored-db $state/restored.sqlite --plus-opened-at <plusOpenedAt>
   ```

   `deletionsRepeated` in the answer must be the number after `In the set:` in step 4. **With another number do not go on:** the
   database in `state/` is unchanged, so look at the lines again and prepare again. When the preparation fails, for example because
   the date is refused, repeat only this step: the undo would put the deletions written in step 4 aside too. With the right number, put the copy in place:

   ```sh
   : ${state:?} ${aside:?} && stopped && as_api /bin/sh -euc '
     cd /srv/justup_preview/state
     [ -f restored.sqlite ]
     rm -f preview.sqlite-wal preview.sqlite-shm preview.sqlite-journal
     mv -T restored.sqlite preview.sqlite' &&
     rm -rf $aside/work/set && { [ ! -d $aside/old ] || mv -T $aside/old $aside/replaced-$(date -u +%Y%m%dT%H%M%SZ); }
   ```

6. Compare the database with Stripe, and handle everything the answer lists as
   [Operate backups](../../server/README.md#operate-backups) says. The API does not start before this has completed. When
   `restoreUnfinished` in `status` is false, the command only compares and starts nothing. When it is true, it ends that
   restore and starts Justup, still closed:

   ```sh
   ssh justup-deploy@<host> check-billing
   ```

   While `restore/old` is there, step 5 has not ended, so do not send it yet; the next command then ends without an answer.
   Without sales the runner has no Stripe key, and the request is refused. If nobody ever paid, record that there is nothing
   to compare:

   ```sh
   : ${state:?} ${aside:?} && [ ! -e $aside/old ] && as_api $node server/restored-billing.mjs --skip
   ```

   When `restoreUnfinished` is true, send `skip-billing` instead of this command; if it answers that nothing has to be
   skipped, send `check-billing`. When the API and the runner do not run after the answer `not_restored`, that restore had
   stopped nothing: then start them yourself.

   Then start the API and the runner with `systemctl enable --now`.
7. Delete the earlier sets in `backups/`, which the new journal does not cover, and take a new one with
   `systemctl start justup-backup.service`. Never restore a set or a journal from before the new journal: it brings back accounts
   deleted since. The bucket keeps such copies for up to five days.
8. [Repeat every removal on request](../../docs/job-data.md#repeat-removals-after-a-loss) that is newer than the set. The new journal
   has none of them. When the owner agrees, run `systemctl enable --now` for the tunnel, `justup-deploy start-ingest` and
   `justup-deploy start-backups restored`, clear the halts of both model providers as after every [restore](#restore), and
   send `open <build-id>` as after [new notices](#new-notices). The first import can need an operator, as [above](#restore).
9. Within seven days of the set's time, delete `/srv/justup_preview/restore` on the host, and the opened and downloaded
   files on the owner's machine.

### Undo an unfinished restore

This is for the steps above; what `justup-deploy` restores, it [undoes or finishes](#restore) itself.
`restore/old` is the `state/` from before, and it has this name only until the new one is ready. Then it is called
`replaced-<UTC time>`, so it never stands in the way of another restore. While `old` is there, a restore was
refused or cut off, and `mv` refuses to begin another: that changes nothing. The undo needs none of the functions, so it also
works in a new shell. It deletes the copies made for the check and puts `old` back, also when `state/` is missing. It
deletes no database and no journal of the host. The unfinished directory stays as `refused-<UTC time>`:

```sh
rm -rf /srv/justup_preview/restore/checked /srv/justup_preview/restore/work/set /srv/justup_preview/restore/work/journal
if [ ! -d /srv/justup_preview/restore/old ]; then
  echo 'Nothing to put back: state/ is untouched, or its restore was completed.'
elif ! {
  running=$(systemctl list-units --plain --no-legend --state=active,activating,reloading,deactivating 'justup-ingest-accept-drop@*.service') &&
    [ -z "$running" ] &&
    [ "$(systemctl show --property=ActiveState --value justup-preview-api.service justup-preview-runner.service \
      justup-ingest.service justup-backup.service |
      grep -cE '^(inactive|failed)$')" = 4 ]
}; then
  echo 'Refused: Justup runs. Stop it first.' >&2; false
else
  { [ ! -e /srv/justup_preview/state ] ||
    mv -T /srv/justup_preview/state /srv/justup_preview/restore/refused-$(date -u +%Y%m%dT%H%M%SZ); } &&
    mv -T /srv/justup_preview/restore/old /srv/justup_preview/state
fi
```

Do not run it once Justup has started on the restored database: `state/` then holds what people have deleted since. After it,
start Justup with the old database as in [Stop Justup](#stop-justup) once its journal is there again, or try again. A new
attempt begins with the check of the set, and with stopping Justup if it was started meanwhile. Without a new attempt,
delete `refused-<UTC time>`, `set` and what the next command moved there from `restore/` within seven days of the set's time.

When step 3 had already printed `"deletionJournal":"new"`, the next attempt refuses that journal, because it may hold deletions
from step 4. Only then, move it out before the next attempt:

```sh
: ${aside:?} && stopped && mv -T /srv/justup_preview/journal/deletion-journal.jsonl $aside/begun-$(date -u +%Y%m%dT%H%M%SZ).jsonl
```

After step 3 of the next attempt, take over the deletions of all these files into the new journal once, and do not look for
them again:

```sh
justup-deploy take-over-deletions
```

It replays the `begun-…` files in order of their names so that a deletion withdrawn in an earlier attempt stays withdrawn,
adds what remains, and prints `added`, `deletionsToRepeat` and any `unreadableLines` by file name. Look at any file with
unreadable lines before going on; step 4's list then shows every deletion that is in the set.

## justup-deploy

`justup-deploy` is the only program that changes the installation. It refuses every service and path that is not
Justup's own, and units that name another service. The login `justup-deploy` may run it through `sudo` without
arguments; it reads one request from `SSH_ORIGINAL_COMMAND`. Requests that can lose data name their target twice:

| Request | Does |
| --- | --- |
| `deploy <build-id>` | Reads `statement.json`, `statement.json.sig`, `config/` and `justup-release.tar.gz` from standard input, verifies the owner's signature against `/etc/justup/release-signers` before unpacking or freeing space, checks every file, switches `current` and restarts Justup's services. |
| `rollback <release>` | Activates the previous release with the configuration it was deployed with after re-verifying its stored statement signature against `/etc/justup/release-signers` and `oldestAllowed` (without the 24-hour age limit). The name is the `slot` that `status` prints for `previous`, because two releases can have one build ID and different configurations. Sent again, it changes nothing. |
| `open <build-id>` | Opens sign-in and search of the running release ([steps](#new-notices)). |
| `close` | [Closes](#close-the-site) them. |
| `logs <service> [<lines>]` | Prints the last 200, or up to 999, log lines of `api`, `runner`, `tunnel`, `ingest`, `alert` or `backup`, or of `audit`. |
| `restore <set> <set> <plus-opened-at> [<time>]` | [Restores](#restore) a backup of this host. `<plus-opened-at>` is when Plus opened, or `never`. The time is needed only to repeat the last restore. |
| `check-billing` | Finishes a restore that has left Justup stopped: compares the database with Stripe and starts the services. With an entry in `unmatchedSubscriptions` the site [comes back closed](#restore). With no restore open it only compares again, and says so. |
| `skip-billing` | The same without a comparison, when the restore could not find out whether anybody paid. Refused otherwise. |
| `accept-drop <stored> <received>` | Starts one [ingest](../ingest/README.md#accept-a-genuine-drop) that may withdraw more listings than usual. Refused unless the last run ended with `sweep_incomplete` and these numbers, and when more of the listings were `redated` than `missing`. |
| `clear-halt <provider> <reason>` | Lets `gemini` or `typesafe` work again after a [halt](../../docs/models.md#spend-limits). With another reason than the recorded one it clears nothing and prints the reason and the ledger's totals. |
| `company <command>` | Works on the [queue of requested companies](../../scripts/company-requests/README.md): `pending [<limit>]`, `published [<limit>]`, `monitoring-requests <company> [<after-request>]`, `record-monitoring <company> <source-company>`, `make-private <company> <source-company> <revision>` and `update <company> <revision> <state> <reason>`. `record-monitoring` reads the approval from standard input. |
| `status` | Prints the releases (including each slot's verified `signer`, `origin` and `signedAt`), `oldestAllowed`, whether sign-in and search are `open`, unit states, backups, the state of the database, the last restore that has ended and free disk. `activating` is true while `current` has not proved healthy: during an activation, or after one that was cut off. `restoreUnfinished` is true from the start of a restore until everything runs again and its copies are deleted. `differsFromInstalled` names the units and host files that a release has in another version than the host; such a release may not run. |

Every request adds a line with the time, its first 200 characters and its outcome to `/srv/justup_preview/audit.log`, also
one that is refused or not understood. Only `logs tunnel` is filtered: it leaves out what follows a `?`, because the addresses
of visitors' requests can be private. The other programs write no addresses, texts or mail addresses in the first place. What works on the database runs as a service user in a
sandbox, without a network except for the comparison with Stripe.

A deployment is refused when the root disk has less than 5 GB free, the volume is not mounted or lacks room, the signed
statement or signature is missing, over 4 KiB, invalid, over 24 hours old, older than the newest accepted statement or
`oldestAllowed`, or does not match the build ID, commit, archive or configuration digests, an unmerged release lacks an
`emergency` statement, the units or host files differ from the installed ones, or the database is not a live one with the schema of the release. An upload that stalls for a minute or takes over
15 minutes ends. A release is healthy when `/api/v1/version` reports its commit and
build ID, the runner is ready and the services are active, within 90 seconds. Otherwise the release before it
runs again; without one, Justup is stopped. If an activation is cut
off, `rollback` returns to the last release that proved healthy. A release signed with `--no-return` raises `oldestAllowed`
to its `signedAt` only after it has proved healthy, so an automatic rollback on a failed activation still works while manual
`rollback` to an older release is refused once it is healthy.

Installed units belong to the newest release. When a unit needs a new file, a release first brings the file, and the
next one the unit that needs it; otherwise the release before cannot run any more. A deployment prints a note when the
running release was made for other units.

A rollback also restores the older secrets and notices. After [replacing a key](#replace-a-key), deploy again
instead. When `JUSTUP_TRUSTED_INGRESS_SECRET` or a notice has changed between the two releases, roll the
[site](../frontend/README.md) back as well, or deploy the older release again with the new secret: the Worker sends the
secret it was deployed with and serves the notices of its own release.

The database is not part of a rollback. `release.json` names the [schema](../../docs/schema.md) of the release, and
`justup-deploy` compares it with the database file. A deployment or a rollback to a release with another schema is refused
before anything is stopped, because nothing converts a database.

Two releases stay on the volume. When there is no room for the new one beside both, the older is deleted first.

## Install as root

Installing puts the units, users, login rule and `justup-deploy` in place and starts only the volume. Repeat steps 2,
3 and 6 when units or host files change. The services stay as they are, running or stopped.

The first installation creates the volume, the file `/var/lib/justup-preview.disk` of 8 GiB on the host's root disk. A
file that is there is never formatted or made smaller; [with a size](#make-the-volume-larger) it is made larger. The installation is refused,
before anything is written, when

- units of another Justup installation are there: [remove it](#remove-an-earlier-installation) first
- something else is mounted at `/srv/justup_preview`, or the image is larger than the size asked for, smaller than 8 GiB or empty
- a user that Justup did not make is in `justup-preview-state` or `justup-backup`, whose members can open the database, the
  deletion journal or its copies. The refusal names both. Find out what the user is for. Remove only one that belongs to
  Justup alone; anything another service shares or nobody can explain stays, and the owner is asked. A deployment and
  `check-network` refuse for the same reason
- less than 5 GB of the root disk would stay free, or less than 8 GB with a volume above 8 GiB.

Look at the host first, as root:

```sh
systemctl --version | head -1
df -h /var/lib
sshd -T -C user=justup-deploy,host=localhost,addr=127.0.0.1 |
  grep -E '^(allow|deny)(users|groups) |^(pubkeyauthentication|authorizedkeysfile) '
```

systemd must be 254 or newer, which the growing restart delays need, and 13.6 GB must be free for the image. A list of
allowed users or groups must let `justup-deploy` in, and key login must be on.

1. On the first installation, install `/etc/justup/release-signers` as root with the allowed release signing public keys
   (one `<principal> <ssh-public-key>` line per key, owned by `root:root`, mode `0644`). It is never part of a release.

   ```sh
   install -d -o root -g root -m 755 /etc/justup
   cat <<'EOF' > /etc/justup/release-signers
   owner@justup ssh-ed25519 <primary public key>
   spare@justup ssh-ed25519 <spare public key>
   EOF
   chmod 644 /etc/justup/release-signers
   ```

2. Copy the [archive](#get-the-release) and the [signed statement](#sign-it) (`statement.json` and `statement.json.sig`) to
   the host. On the first installation, verify the statement signature with `ssh-keygen` and compare the archive with
   `archiveSha256` from `statement.json` by hand before running anything from the archive as root:

   ```sh
   scp justup-release.tar.gz statement.json statement.json.sig root@<host>:/root/
   ssh root@<host>
   ssh-keygen -Y verify -f /etc/justup/release-signers -I <signer> -n justup-release -s /root/statement.json.sig < /root/statement.json
   echo '<archive-sha256>  /root/justup-release.tar.gz' | sha256sum -c
   ```

3. In the same root session, extract the archive into a new directory and run its installer with the build ID and statement
   (`install` verifies the signature against `/etc/justup/release-signers` before writing anything):

   ```sh
   umask 022
   mkdir /root/justup-release
   tar -xzf /root/justup-release.tar.gz -C /root/justup-release
   python3 -I /root/justup-release/host/justup-deploy install /root/justup-release <build-id> /root/statement.json
   ```

4. For a new installation only, create its database and deletion journal. On a host that replaces a lost one,
   [restore](#restore) a backup instead:

   ```sh
   justup-deploy create-database /root/justup-release <build-id>
   ```

   The command is refused when a database, a part of one or a journal is there. If the first deployment fails, the
   database stays for the next one. When that release has another schema, and no ingest has run and nobody has signed in,
   delete the files in `state/` and `journal/` and create the database again with the new release.

5. Give the deployment key one forced command. Root owns the file and its directories; `justup-deploy` can read them. An
   earlier installation can have left them with another owner, or a link in their place. The commands stop at a link, and take over the home directory
   before they look into it:

   ```sh
   home=/home/justup-deploy
   [ ! -L $home ] && install -d -o root -g root -m 755 $home &&
     [ ! -L $home/.ssh ] && install -d -o root -g root -m 755 $home/.ssh &&
     echo 'restrict,command="sudo -n /usr/local/sbin/justup-deploy" ssh-ed25519 <public key>' > /root/authorized_keys.new &&
     install -T -o root -g root -m 644 /root/authorized_keys.new $home/.ssh/authorized_keys && rm /root/authorized_keys.new
   stat -c '%U %a %F' $home $home/.ssh $home/.ssh/authorized_keys
   ```

   The last command has to print `root 755 directory` twice and then `root 644 regular file`. If it does not, stop and find out
   what is there.

6. When a deployed release is healthy, or after a repeated installation, delete what steps 2 and 3 used:
   `rm -r /root/justup-release /root/justup-release.tar.gz /root/statement.json /root/statement.json.sig`.

After the first deployment, check on the host as root:

- `justup-deploy check-network` succeeds. From inside the limits of the API and the tunnel it tries ports that it opens
  itself on the loopback and on the host's own addresses, and looks whether the system bus is visible. It connects to no
  other service. systemd starts a unit also when the kernel cannot enforce its limits, and only
  this shows it.
- `justup-deploy start-ingest` has been run, and the [first run](../ingest/README.md#start-the-first-run) is accepted.
- `justup-deploy start-backups new-installation` has been run after that, `systemctl start justup-backup.service`
  succeeds, both of its objects are in the bucket, and the owner can [open](#open-a-backup) the set. The host's key
  [cannot change](#set-up-the-keys-and-the-bucket) the bucket's rules.
- `systemctl start justup-alert.service` succeeds, so the operator mail can read unit states and the journal in its
  sandbox. The timers that were not started yet have caused its first mails.
  A mail that the log of events for the operator cannot be read means that `journalctl` on this host cannot search it (`--grep`).
- The API and the runner use the volume for `/var/tmp`: the loop prints `/dev/loop` twice, not the root disk.

```sh
for unit in api runner; do
  nsenter -t "$(systemctl show -p MainPID --value justup-preview-$unit)" -m findmnt -n -o SOURCE --target /var/tmp
done
```

During the first import, the backup after it and the first company research, read the memory peaks. The kernel keeps them
for a unit only while it runs, and for the whole slice until the host restarts:

```sh
cd /sys/fs/cgroup/justup.slice/justup-preview.slice
watch -n 5 'grep -H . memory.peak */memory.peak */*/memory.peak'
grep -H oom_kill memory.events */memory.events */*/memory.events
grep -H . */memory.max */*/memory.max
```

`oom_kill` must stay 0. The peak includes file cache, which the kernel gives back when memory is short; `anon` in
`memory.stat` shows what it cannot give back. When the slice is full, the ingest is stopped first and the API last. A
service whose peak comes within a tenth of its `memory.max` needs less work at once or a higher limit in its unit; the
slice stays at 1 GiB, because the rest of the memory belongs to the other services of the host.

Read the CPU limits during the same runs. `nr_throttled` counts the tenths of a second in which a slice had used up its
share; the API waits while that number grows for the outer slice:

```sh
watch -n 5 'grep -H throttled cpu.stat justup-preview-background.slice/cpu.stat'
```

After a service that had failed has run healthily for a day, read its restart count:

```sh
systemctl show -p NRestarts -p ActiveEnterTimestamp justup-preview-api justup-preview-runner justup-preview-tunnel
```

A count that is still above zero means that its next failure starts with a longer delay. `systemctl reset-failed <unit>`
sets it back; a deployment or rollback does so for all three.

### Stop Justup

As root. `disable` keeps it stopped after a restart of the host, and the data stays. The tunnel goes first, so nobody
reaches a site that is half stopped:

```sh
systemctl disable --now justup-preview-tunnel.service
systemctl disable --now justup-ingest.timer justup-backup.timer justup-preview-runner.service justup-preview-api.service
systemctl stop justup-ingest.service 'justup-ingest-accept-drop@*.service' justup-backup.service
```

A deployment starts the services again. So does `systemctl enable --now` for the API, the runner, the
tunnel and the two timers, in this order. A
backup that fails is no reason to stop it: it still deletes the copies that are too old.

While the backup timer is stopped, nothing deletes the copies on the host. Within seven days of the time in its name, delete
each set and each `replaced-` directory in `/srv/justup_preview/backups` by hand.

### Remove an earlier installation

This deletes the earlier database for good, so only the owner may order it. Work as root. Stop its timers and sockets
first, because they can start its services again:

```sh
systemctl list-unit-files --no-legend 'justup*' 'srv-justup*'
systemctl disable --now <each .timer and .socket of the list>
systemctl disable --now <each .service of the list>
systemctl list-units --all --no-legend 'justup*'
```

Go on when the last command shows no active service, then copy what is to be kept from `/srv/justup_preview` off the
host and compare the checksums. This deletes the volume, and stops at the first command that fails, also when a check
itself cannot run:

```sh
bash -eu -c '
  image=/var/lib/justup-preview.disk volume=/srv/justup_preview
  systemctl disable --now srv-justup_preview.mount
  mounts="$(findmnt --noheadings --list --output TARGET)"
  loops="$(losetup --list --noheadings --output BACK-FILE)"
  test -n "$mounts"
  case "$mounts" in *"$volume"*) echo "$volume is still mounted; nothing was deleted" >&2; exit 1;; esac
  case "$loops" in *"$image"*) echo "$image is still in use; nothing was deleted" >&2; exit 1;; esac
  rm "$image"'
```

Delete its unit files, which the installer names when it refuses, and all their `.d` directories from
`/etc/systemd/system`. Then run `systemctl daemon-reload` and `systemctl reset-failed 'justup*'`.

To take this installation away, do the same and also delete the four files outside the volume that `justup-deploy install`
lists: the program, the user list, the log settings and the login rule. `/etc/justup` holds the key that signs backups:
delete it only when no backup of this host is needed any more, and keep its public half until then.

## Configuration

A deployment brings its configuration in a private `config/` directory. `config.mjs` writes it on the operator's
machine from the environment, for one extracted release:

```sh
(umask 022 && mkdir release && tar -xzf justup-release.tar.gz -C release)
env -i PATH="$PATH" HOME="$HOME" <secret manager's run command> node deploy/host/config.mjs write release <private-directory>/config
```

1. Check out the commit of the release: the settings list and the checks come from the checkout.
2. Read the privacy and usage notices in `release/web/assets/` in all languages. When their text is approved, set
   `JUSTUP_NOTICES_SHA256` to the `noticesSha256` the [release build](../release/README.md) printed. Between
   releases it changes only when a notice does.
3. Set the other settings of the [settings list](settings.md) in an otherwise clean environment, by a secret manager:
   a key left in the shell by other work would be taken too, so `env -i` empties it first. Do not write a secret into a
   command. Every switch has to be stated, also when it is `false`. Make each random secret with
   `openssl rand -base64 32 | tr '+/' '-_' | tr -d '='`, piped into the secret manager so that it appears neither on the
   screen nor in the shell's history.
4. Run `write`. It refuses an incomplete, unknown or contradictory setting and names each one. It then tries the
   settings on the code of the API, the runner and the ingest, with an empty database in memory, and refuses notices
   that are not approved in every language. It writes nothing when anything is wrong. Delete the directory if `write`
   is killed: it may be incomplete.

The report includes `payments` (`off`, `test` or `live`), `configDigests` (the SHA-256 of every configuration file, which ops passes to the owner for [signing](#sign-it)), and names the settings that were given, left at their default, or not used because their switch is off, never a
value. Both `write` and `check` refuse `JUSTUP_STRIPE_MODE=test` unless `--allow-test-payments` is passed (for staging), so sandbox payments cannot reach production. The directory has mode 0700 and the files 0600; `justup-deploy` stores them as root, and only `runner.json` can
be read by its service. `check` in place of `write` repeats all of this for existing files, also after a new release:

```sh
node deploy/host/config.mjs check release <private-directory>/config
```

Neither sees the live database, so both accept a `JUSTUP_PLUS_OPENED_AT` that is already past. The API refuses it when no opening date is
stored yet, or when the sale begins with it: set a later one, run `write` and deploy again ([sale](../../docs/account-billing.md#open-and-close-the-sale)).

| File | Read by |
| --- | --- |
| `api.env` | The API; `justup-deploy` reads the origin, the ingress secret and the approved notices. |
| `runner.env`, `runner.json` | The runner. |
| `tunnel.env` | The tunnel connector. |
| `alert.env` | The operator mail. |
| `backup.env` | The backup. |
| `ingest.env` | The ingest. |

`justup-deploy` compares the names once more. The release carries the settings list as `settings.json`, and a
configuration that lacks a setting, or has an unknown or misspelt one, is refused before any service stops. It does
not check values; `write` and `check` do.

To add a setting, add one entry to `settings.mjs` and print the list again with
`node deploy/host/config.mjs guide > deploy/host/settings.md`. `config.test.mjs` fails when the list, the printed
page and what the code reads differ, or when the list names other files than the units load. `write`, `check` and
`justup-deploy` all follow the list, so a new file needs an entry and the unit that loads it, nothing else.

## Deploy

### Get the release

The `Release` workflow (`.github/workflows/release.yml`) builds each commit on `main` without any credential,
keeps the archive for 30 days, and attests `justup-release.tar.gz` in a separate job that runs no repository or
npm code. Do not build a release on a machine that holds the deployment key: its web build runs the code of npm
packages. On GitHub only the job `Build the web files` does; the archive is made by `Build and verify release`,
and `Attest release archive` attests it.

```sh
gh run list --workflow release.yml --event push --branch main --commit <commit>
gh run view <run-id> --web
gh run download <run-id> --name justup-release --dir <new-directory>
shasum -a 256 <new-directory>/justup-release.tar.gz
```

The run has to be green. The checksum has to be the `archiveSha256` in the summary of the job `Build and verify release`,
and `buildId` there is the build ID to deploy. Every job of a run can write a summary, so take it from no other. The host checks every file against it.

GitHub deletes the archive after 30 days and refuses to
[re-run](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs) a workflow after
the same time. Build the commit again with a new run, whose title names the commit, and go on with that run. Its build
ID can be another one.

```sh
gh workflow run release.yml --ref main -f commit=<commit>
gh run list --workflow release.yml --event workflow_dispatch --branch main
```

### Sign it

Every deployment and `install` requires a statement (`statement.json` and `statement.json.sig`) signed by an SSH key listed
in `/etc/justup/release-signers`. Keep the private signing key in an account where coding agents do not run.

Ops hands the owner the downloaded `justup-release.tar.gz` and the JSON report from `config.mjs` (which carries
`configDigests` and no secret values). The owner runs [`sign.mjs`](../release/README.md#signing-a-release):

```sh
node deploy/release/sign.mjs --key <owner-ssh-key> [--last-commit <previous-sha>] \
  justup-release.tar.gz config-report.json <statement-dir>
```

For a normal `main` release, `sign.mjs` verifies GitHub's build-provenance attestation (`gh attestation verify` with
`--repo`, `--signer-workflow`, `--source-ref refs/heads/main`, and `--deny-self-hosted-runners`), refuses any `unmerged`
archive, prints commits merged since the last signed commit, and signs `statement.json` with
`ssh-keygen -Y sign -n justup-release`. Pass `--no-return` for a security fix so `oldestAllowed` advances to `signedAt`
once the release proves healthy. When GitHub is unavailable or an unmerged emergency fix must ship, pass
`--emergency "<reason>"`; `justup-deploy` accepts an `unmerged` archive only with an `emergency` statement, and reports
the verified signer, origin and reason in the operator mail.

### Send it

Put `statement.json`, `statement.json.sig` and the [configuration](#configuration) in `config/` beside `justup-release.tar.gz`.

The build identity and the proof of the notices are not settings; `justup-deploy` takes them from the release and
refuses them in `config/`. It also refuses a release without a proof, with the proof of another release, with
notices other than the approved ones, or with notices that describe Plus while `JUSTUP_STRIPE_MODE` is
`off`, or the other way round. `PLUS` in `web/policies/content.ts` decides what the notices of a release describe. Each release keeps its proof and signed statement beside its configuration, so a
rollback verifies the stored statement against `/etc/justup/release-signers` and returns both. Without a proof the API
keeps sign-in and search closed ([admission](../../docs/processing-admission.md)).

The signed statement and signature must come first in the stream, followed by `config/` and `justup-release.tar.gz`, in a
plain `ustar` archive; extended headers are refused:

```sh
COPYFILE_DISABLE=1 tar --format=ustar -cf - statement.json statement.json.sig config justup-release.tar.gz | ssh justup-deploy@<host> deploy <build-id>
ssh justup-deploy@<host> status
ssh justup-deploy@<host> rollback <release>
```

### First deployment

`justup-deploy` compares the notices also while sign-in and search are closed, so their approval comes first:

1. Read and approve the notices of the release, and set `JUSTUP_NOTICES_SHA256`.
2. Deploy the release. The host keeps sign-in and search of a first release closed, whatever `JUSTUP_POLICIES_REVIEWED` says.
3. Open it as after [new notices](#new-notices): deploy the site, compare what it serves, send `open`.

The proof covers the notices in the release. The site serves them from its own [deployment](../frontend/README.md), so
deploy the same release there.

### New notices

The site and the host are deployed one after the other. So that nobody is admitted under notices they cannot read, a
release starts with sign-in and search closed when it is the first, when its notices differ from those of the release that
proved healthy last, or when that one was closed. Only `open` opens them: a deployment, a rollback or a restore never does.
`deploy`, `rollback` and `status` print `"open": true` or `false`, or `"unknown"` when the API does not answer, does not do
what the release is marked as, or the volume is not mounted. `"unknown"` does not mean closed: send `close` to be sure.
With unchanged notices an open site stays open, and there is nothing to do. While `JUSTUP_POLICIES_REVIEWED` is `false`,
`open` is refused. To open:

1. Deploy the [site](../frontend/README.md#site) from the same release, and run
   `node deploy/frontend/site.mjs smoke <extracted-release> <build-id> closed`.
2. Compare what the site serves with the release. The command reads both notices in all languages from the public
   address and names each one that is missing or has another text:

   ```sh
   node deploy/frontend/site.mjs notices <extracted-release> <build-id>
   ```

3. Only when it succeeds, send the request it prints. The API restarts, and sign-in and search open:

   ```sh
   ssh justup-deploy@<host> open <build-id>
   ```

4. Run `node deploy/frontend/site.mjs smoke <extracted-release> <build-id> open`.

A rollback has the same steps: `rollback <release>` on the host, `site.mjs rollback <version-id>`, the comparison with the
older extracted release, and `open` with its build ID. The host cannot see whether the comparison was run. An activation
that fails returns to the release before it as that was, open or closed. `open` is refused after an activation that was cut
off, until a deployment or rollback is through, and until a [restore](#restore) has ended. If the release that was cut off was
closed, the next one is too. When `open` itself was cut off, send it again.

### Close the site

`close` closes sign-in and search of the current release at once and restarts the API. Listings stay visible, and data stays.
It answers `"open": false` once the running API says so. It also works after an activation that was cut off. While a restore
has not ended nothing runs: `close` makes sure of it, answers `"open": "unknown"` and says in `next` that nothing runs, and
the restore then ends closed. `open` opens them again.

`close` is refused with "another justup-deploy is running" while a deployment, a restore or another request is under way.
Send it again until it is through. When that takes too long, stop the API as root, and send `close` as soon as it is
accepted, because a request under way can start the API again:

```sh
systemctl stop justup-preview-api.service
```

`/srv/justup_preview/.was-open` is there from the moment before sign-in and search open for the first time, and after
`restore-opened`. `close` leaves it, and so does an `open` that fails. `status` prints it as `wasOpen`, `null` while the volume is
not mounted.

`api-network.test.mjs` starts the API under the network limits of its unit on the CI machine and asks it for a sign-in
code. `host.test.mjs` checks the units, with `systemd-analyze` where it exists, and runs `test_justup_deploy.py`
against a temporary root.

## Replace a key

Two keys of a provider work side by side, so in this order nothing stops:

1. Make the new key at the provider, with the same rights as the old one. Leave the old one valid.
2. Put it into the secret manager, [write the configuration](#configuration) for the release that runs, and
   [send both](#send-it). `status` prints the build ID. When GitHub has deleted the archive, build the commit [again](#get-the-release).
3. Check as in the table. When the new key does not work, `rollback` brings the old one back.
4. Send the same a second time. The release before then has the new key too, so a rollback no longer brings the old one back.
5. See that both mails about this second deployment arrive: they are the first ones sent with a new mail key.
6. Only then revoke the old key.

Replace several keys in one configuration: at most six mails about deployments go out in a day, and each deployment takes two.

**Until step 4 has ended, the old key comes back** with a `rollback`, and also when the new release does not become healthy within
90 seconds and `justup-deploy` returns to the release before. That a release is healthy does not show that its keys work: no provider is asked.

The [login key](#the-login-key) of `justup-deploy` is in no configuration and needs no deployment.

**A leaked key is revoked first.** Then expect what the third column says until the first deployment has ended.

| Key | Settings | When the old one is revoked first | Check |
| --- | --- | --- | --- |
| Gemini | `GEMINI_API_KEY` | New searches, company research and the Hiring Wire stop. The next request halts the provider, and the new key does not lift that: see below | A new search on the site gives results |
| TypeSafe | `TYPESAFE_API_KEY` | The same for the AI filter | A search with a condition that no filter covers, such as a four-day week |
| Resend | `JUSTUP_SIGN_IN_RESEND_API_KEY`, `JUSTUP_ALERT_RESEND_API_KEY` | No sign-in codes arrive, and the page does not say so. The outside check uses another route and goes on, but the operator gets no mail from the host, also none about the first deployment; the mails about the second one repeat it | A code arrives, and so do the two mails about the second deployment |
| Stripe, API | `JUSTUP_STRIPE_API_KEY` | Checkout, the customer portal and the checks of subscriptions fail, accounts with a subscription are not deleted, and a restore cannot end | The membership page opens the checkout |
| Stripe, webhook | `JUSTUP_STRIPE_WEBHOOK_SECRET` | Events of Stripe are refused. The checks of subscriptions still find each change, later | Stripe shows the next event as delivered |
| R2 | `JUSTUP_BACKUP_ACCESS_KEY_ID`, `JUSTUP_BACKUP_SECRET_ACCESS_KEY` | Backups stay on the host only, and each hourly run fails with a mail | As root, `systemctl start justup-backup.service` succeeds, and the [requests](#set-up-the-keys-and-the-bucket) show that the key is not too broad |
| Owner's backup key | `JUSTUP_BACKUP_RECIPIENT` | Nobody can revoke it: see below | The owner [opens](#open-a-backup) a journal that was sent after the first deployment, with the new key |
| Signing key | None: `/etc/justup/backup-signing.pem` on the host | It is replaced without a deployment: see below | The owner checks the next set with the new `backupPublicKey` |
| Ingress secret | `JUSTUP_TRUSTED_INGRESS_SECRET` | There is no old one to keep: see below | `node deploy/frontend/site.mjs health` |
| Tunnel | `TUNNEL_TOKEN` | Cloudflare knows one token, so there is no old one to keep: see below | `node deploy/frontend/site.mjs health` |
| Sign-in codes | `JUSTUP_SIGN_IN_CODE_KEY` | A code that was sent before and not entered yet is called wrong; the reader has to ask for a new one. Nobody is signed out. Known browsers pass the person check again at their next sign-in, and the day's counts of codes (per network and mailbox) and of AI spend per mailbox start again | A code arrives and signs in |
| Form requests | `JUSTUP_CSRF_SECRET` | In a page that a signed-in reader had open, the next change is refused, such as saving a search, until the page is loaded again. Nobody is signed out | After a reload, a signed-in reader can change a setting |
| List positions | `JUSTUP_CURSOR_SECRET` | In a list that was open, loading more positions fails until the page is loaded again | A new search loads more positions at its end |
| Free-week key | `JUSTUP_FREE_WEEK_KEY`, `JUSTUP_FREE_WEEK_PREVIOUS_KEY` | No provider knows it, so nothing is revoked: see below | `logs api` has no line `free_week_key_unknown` since the deployment |

**Gemini and TypeSafe.** A refused key halts the provider until an operator clears it, also across deployments, and a mail says so.
Clear it after the deployment; before it, the old key sets the halt again:

```sh
ssh justup-deploy@<host> clear-halt gemini provider_auth
ssh justup-deploy@<host> clear-halt typesafe provider_auth
```

`"cleared": true` means that there was a halt and it is gone. `"reason": null` means that there was none. Another reason stays: read
[what halts a provider](../../docs/models.md) first.

**Stripe, webhook.** Do not make a second endpoint. Roll the secret of the one that is there and let the old secret expire later: Stripe
then signs each event with both. Stripe allows up to seven days. Choose at least a day, so that the old secret outlasts both deployments
and the check between them: with it expired, a release that comes back with the old secret refuses every event.

**Owner's backup key.** The owner makes the new pair as in step 1 of [Set up the keys and the bucket](#set-up-the-keys-and-the-bucket).
Only its public half goes into the configuration. Send that twice: after one deployment, a rollback encrypts to the old key
again. The journal is encrypted to the new key from the next hourly run on, the set from the next day on. What was sent
before stays readable with the old key, and the bucket lock lets nobody delete it for four days. So:

- When the old key has leaked, cut off the access to the bucket first: revoke the R2 key, put a new one into the same
  configuration, and end every session, API token and membership of the Cloudflare account that is not certainly the owner's.
  Whoever has downloaded an object already can read every account in it.
- Keep the old key and its passphrase until the last object encrypted to it is gone from the bucket, which takes up to six
  days after it was sent. Until then a restore after losing the host can need it. Then delete both, also the offline copy.

**Signing key.** The host signs its backups with it, and `restore` accepts only what the present key signed. Work as root
while no restore is open, and start none before the last command has succeeded:

1. Move the old key away, and repeat steps 2 and 3 of the [installation](#install-as-root) with the release that runs. That makes
   a new key and prints its `backupPublicKey`. A volume above 8 GiB needs its size here too:

   ```sh
   mv /etc/justup/backup-signing.pem /etc/justup/backup-signing.old.pem
   python3 -I /root/justup-release/host/justup-deploy install /root/justup-release <build-id> /root/statement.json
   ```

2. The owner keeps the new `backupPublicKey` beside the old one, with the time of the change. The old one still proves the
   sets from before.
3. Take a set that the new key signs. When there is one of today already, delete it first; the set of the day before stays:

   ```sh
   ls /srv/justup_preview/backups
   rm -r /srv/justup_preview/backups/<set of today>
   systemctl start justup-backup.service && rm /etc/justup/backup-signing.old.pem
   ```

`restore` refuses a set from before the change with `signature_invalid`. As root, copy it to
`/srv/justup_preview/restore/set` and use `justup-deploy restore-opened <old backupPublicKey> <plus-opened-at>`. When the old key has leaked, its
signature proves nothing by itself: use only a set that never left the host, or an object that the bucket shows as stored
before the leak.

**Ingress secret.** The API and the site's Worker each know one value, so the site has no search and no sign-in from the moment the
host has the new one until the Worker has it. Have both commands ready. Deploy the host first, because it can return to the
old value by itself, and when that command has succeeded, deploy the [site](../frontend/README.md#site) of the same release at once. Then send both a second time. Until then a rollback of one side needs the other as well.

**Tunnel.** As soon as the token is rotated, the old one opens no new connection. The connector that runs stays connected until it
restarts, so nothing stops yet. Have the archive and the rest of the configuration ready, choose **Rotate token** for the tunnel in the Cloudflare
dashboard, and send both twice directly after each other. Between rotating and the end of the second deployment, a rollback, a restart
of the host or a release that does not become healthy leaves the site without search and sign-in, because the old token comes
back; then send the new configuration again. For a leaked token choose **Also disconnect existing replicas** too: the site then has no
search and no sign-in until the first deployment has ended.

**Sign-in codes, form requests and list positions.** These three are random values of Justup's own, which no provider knows. Make a new one
[as described](#configuration) and send both twice. What the table says happens at the first deployment and passes by itself.

**Free-week key.** It finds the addresses that have had a free week. Put the old value into
`JUSTUP_FREE_WEEK_PREVIOUS_KEY` and a new random one into `JUSTUP_FREE_WEEK_KEY`, then send both twice as above. Without the old value
those addresses can have another week. Keep it for 372 days, and do not change the key again before that: only one previous key is known.

### Release signing keys

`/etc/justup/release-signers` is written by root alone and is never part of a release.

- **Planned rotation:** add the new `<principal> <public-key>` line to `/etc/justup/release-signers`, sign and deploy two
  releases with the new key (so both `current` and `previous` verify under it), then remove the old line.
- **Stolen key:** remove its line from `/etc/justup/release-signers` immediately. Releases signed by that key can no longer
  be deployed or rolled back to; deploy a release signed with the replacement or spare key at once.
- **Lost key:** sign with the spare key listed in `/etc/justup/release-signers` from the start, then rotate out the lost
  key's line.

### The login key

Whoever has the private key that logs in as `justup-deploy` can install any release, and a release reads every secret and every account.
Make a new pair with a passphrase on the operator's machine (`ssh-keygen -t ed25519 -f <new-key>`). Then work as root on the host, and keep that session open until
the end. Replace only the key inside its line, never the whole file: the rest of the line limits what the login can do, and other
lines belong to other keys.

```sh
cd /home/justup-deploy/.ssh && umask 077
old='<middle part of the old .pub file>' new='<middle part of the new .pub file>'
grep -cF "$old" authorized_keys                     # has to print 1
cp authorized_keys /root/authorized_keys.before
sed -i "s|$old|$new|" authorized_keys
diff /root/authorized_keys.before authorized_keys   # one line, and only its key differs
ls -l authorized_keys                               # -rw-r--r-- root root
```

The middle part is the one that begins with `AAAA`. From the operator's machine, the new key has to get the answer of `status`, and the old one
`Permission denied (publickey)`:

```sh
ssh -o ControlPath=none -o IdentitiesOnly=yes -i <new-key> justup-deploy@<host> status
ssh -o ControlPath=none -o IdentitiesOnly=yes -i <old-key> justup-deploy@<host> status
```

Then delete `/root/authorized_keys.before` and the old private key. When the new key is refused, copy the file back with `cat`, which keeps its owner and mode.

**When the old key has leaked,** replace it before anything else. A login that is already open can still finish its request.
Then compare `status` and `logs audit` with what you sent yourself. When a deployment is there that nobody on your side made, [stop
Justup](#stop-justup), and treat every key in the table as leaked.

## When space runs out

`status` prints the free bytes of both disks as `rootFreeBytes` and `volumeFreeBytes`. Neither disk can fill the other: the
volume is a file whose blocks are all taken when it is made.

| Mail | What fails next |
| --- | --- |
| `the root disk` has less than 6 GB | Below 5 GB every deployment, also one that closes the site. `rollback` still works |
| `the volume` has less than 512 MiB | A deployment, a sweep or a backup. With nothing left, the API and the runner cannot store anything |
| `room for backups` is running out | Fewer than three earlier sets stay beside a new one. Older ones are deleted by themselves |

### Close without room for a deployment

`rollback <release>` writes no release, so it closes the site when the release before has the closed configuration. Otherwise
[stop Justup](#stop-justup) as root. That needs no space, and the data stays.

### The root disk

Justup holds little there, and none of it grows: the volume file, at most 128 MB of [logs](#logs), and the programs and units
that `install` places. The cause is almost always another service of the host. Look as root:

```sh
df -h /
du -xh --max-depth=3 / | sort -h | tail -30
journalctl --namespace=justup --disk-usage
```

- **May go:** `/root/justup-release`, `/root/justup-release.tar.gz`, `/root/statement.json` and `/root/statement.json.sig`, once a deployed release is healthy.
- **Never:** `/var/lib/justup-preview.disk`, which holds every account, and `/etc/justup`, which holds the backup signing key and `/etc/justup/release-signers`.
- **Not Justup's:** everything else. Whoever runs the other service decides about it, also about Docker's images and volumes.

### The volume

```sh
df -h /srv/justup_preview
du -xh --max-depth=2 /srv/justup_preview | sort -h | tail -30
```

- **May go**, as root:
  - what lies in `/srv/justup_preview/restore/`, when no restore, no change of the schema and no recovery is going on, and
    `restoreUnfinished` in `status` is false. It holds copies of accounts, so it should not stay anyway
  - single sets in `/srv/justup_preview/backups/`, except the newest one with a `deletion-journal.jsonl`. A set with the file `sent` went to
    the bucket too, which keeps it for five days; one without it exists only here.
  - `replaced-…` directories there, but only after the restore that made them is confirmed: `restoreUnfinished` is false, everything
    that `billing` listed is settled, the site shows what it should, and a backup that ran after the restore has succeeded, with a set
    in `backups/` that is newer than the directory. The backup reads the time of the restore from the directory's name: without it, a set from
    before the restore counts as the one of that day, and no new one is taken. Such a directory holds the database from before the restore, with the
    `-wal` in which its last changes can be. They exist nowhere else.
- **Never:** `state/`, also not the files that end in `-wal` and `-shm`: they are part of the database. `journal/`: without it deleted
  accounts come back in a restore. `backups/journal/`, `releases/`, `tmp/`, `alert/`, `audit.log` and the files whose names begin with a dot.

A deployment deletes the older release by itself when it needs the room. Deleted rows leave free pages inside the database, and it
uses them again, so its file does not become smaller.

### Make the volume larger

**This is final: a volume never becomes smaller,** and what it takes is gone for the other services of the host. So look at
the root disk first, and take the smallest size that helps:

```sh
df -h /
```

Only the owner may order a size above 8 GiB, which is the size of the whole volume and not of what is added. `install`
refuses it, before it writes anything, unless 8 GB of the root disk stay free. Below 5 GB every deployment is refused.

Justup keeps running. The size is in whole GiB, at least 8, and follows the statement path. Repeat steps 2 and 3 of the
[installation](#install-as-root) with the release that runs, here for 10 GiB:

```sh
python3 -I /root/justup-release/host/justup-deploy install /root/justup-release <build-id> /root/statement.json 10
df -h /srv/justup_preview
```

The file grows, and then the file system in it. When that was cut off, also by a restart of the host, run the same command again.
From then on every installation has to name the size: without it, `install` refuses and prints the size to give. After losing
the host, name it for the new one too, so that the backup fits.

## Removing a posting on request

In a root shell with the [functions above](#run-a-program-of-a-release), first find the posting or company. Then remove it
with its ID given twice and the number that `--find` shows. There is no undo:

```sh
removal() { as_api $node server/remove-posting.mjs "$@"; }
cat | removal --find
removal --remove posting-and-address <ID> <ID> <postingsAtAddress>
```

`cat |` passes on what you paste, also for `--keep-out address`. Letters with accents are shown as codes: `ü` is `M-CM-<`.
When the address does not name this one job, use `removal --remove posting-only <ID> <ID>` instead.
[Removal on request](../../docs/job-data.md#removal-on-request) has the steps, the answers, the other forms, what to repeat after a
lost host, and what you can tell the person who asked.

## Delete an account by mail

[Delete an account by mail](../../docs/auth.md#delete-an-account-by-mail) says when this may be done and what each answer
means. In a root shell with the [functions above](#run-a-program-of-a-release), define the command once. It runs the active
release as the user of the API, with the API's settings:

```sh
delete_account() {
  as_api -p MemoryMax=448M \
    -p EnvironmentFile=/srv/justup_preview/current/config/api.env \
    -p EnvironmentFile=/srv/justup_preview/current/identity.env \
    -E JUSTUP_SERVICES_ENABLED=true \
    $node server/delete-account.mjs "$@"
}
```

```sh
cat | delete_account --find
cat | delete_account --delete
```

`cat |` passes on what you paste: press Enter, then Ctrl-D. `--find` takes the address, `--delete` the address and, on
the next line, the account ID. Do not use `echo … |`: the shell would keep the address in its history.

## End a subscription for somebody who has lost the mailbox

The address of an account cannot be changed, so without its mailbox nobody can sign in again or delete the account. Deleting
it by mail needs an answer from that mailbox: see [Delete an account by mail](../../docs/auth.md#delete-an-account-by-mail)
and [The mailbox is lost](../../docs/auth.md#the-mailbox-is-lost) for the five-language reply. When that answer
cannot come, the account stays, but the subscription can end.

**Ask first whether the person is still signed in on any device,** such as a phone or another browser. There they can cancel in Justup themselves,
on the membership page, without a code. Only when they are signed in nowhere, go on.

**Make sure that the person who writes is the one who pays:**

1. Ask for the address of the account, for the date and the amount of the last payment as the bank statement shows them, and for the brand and the last
   four digits of the card. Never ask for the whole number.
2. Find the payment in Stripe and open its customer. The last four digits have to match exactly. A bank can book a payment a few days
   later and in another currency, so a small difference in the date and a converted amount are fine. Exactly one customer may fit.
3. Look on the host, as root with the [functions above](#run-a-program-of-a-release), which customer belongs to the account:

   ```sh
   read -rp 'Address: ' address; printf '%s' "$address" |
     run_as justup-preview-api -p SupplementaryGroups=justup-preview-state -p PrivateNetwork=yes -p ReadWritePaths=$state $node --no-warnings -e '
       const { DatabaseSync } = require("node:sqlite"), address = require("node:fs").readFileSync(0, "utf8").trim().toLowerCase();
       const db = new DatabaseSync("/srv/justup_preview/state/preview.sqlite", { readOnly: true });
       console.log(db.prepare(`SELECT b.customer_id, b.account_id FROM justup_billing_accounts b
         JOIN auth_accounts a ON a.id = b.account_id WHERE a.email = ?`).all(address));'
   ```

   Go on only when it prints the `customer_id` of the customer in Stripe. `[]` means that this address has no account, or one that never had a
   subscription. The address in Stripe is the one typed when paying. It proves nothing.
4. When something does not agree, say only that you could not confirm the payment, not what was wrong. The person can try once more.
   After the second attempt stop, and say that their bank can stop the payments.

Until everything agrees, do not say whether the address has an account or a subscription. When the account has another address than the
one the person wrote, never name it, also not later.

**End it at the end of the paid period:**

1. In Stripe, open the subscription of that customer, choose **Cancel subscription** in its menu, and then the end of the period.
2. At the same time write to the address of the account, in a new message: the subscription ends on this date; whoever did not
   ask for that can turn the renewal back on in Justup, with **Resume renewal** on the membership page.
3. When the last renewal payment failed, there is no paid period left. Justup then ends the subscription and voids its open invoices at
   its next check. Look a few minutes later, and void in Stripe an invoice that is still open.
4. See in Stripe that the subscription shows the end date or is canceled.

**To end it at once, or to refund the last payment in full,** which ends the access at once too, write to the address of the account first: what
will happen, on which date, and that an answer stops it. Wait seven days. Do it only when no objection came, and refund only when
the [terms](../../web/policies/content.ts) say so or you decide to.

Justup learns the change from Stripe at once, or with its [daily check](../../docs/account-billing.md#when-the-state-is-checked); do not change
the database. Do not delete the customer in Stripe: the account still belongs to it. Answer the person that nothing more will be
charged, and until when the access lasts. Say also that the account and its data stay, because you cannot be sure enough to delete them.
