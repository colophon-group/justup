---
summary: systemd units, service users, the configuration files, and justup-deploy, the command that installs, activates and rolls back releases.
read_when: Changing a unit, its limits or users, or installing, configuring, deploying or rolling back on the host.
---

# Host

Justup shares its host with other services. Its processes run in `justup-preview.slice` (half a core, 1 GiB, no
swap) and its files stay on a fixed-size volume at `/srv/justup_preview`.

| Unit | Runs | Network |
| --- | --- | --- |
| `justup-preview-api.service` | The API on `127.0.0.1:8787` | Loopback only |
| `justup-preview-runner.service` | The task runner, with the provider keys | Public addresses and the local DNS stub |
| `justup-preview-tunnel.service` | `cloudflared`, which forwards the tunnel to the API | Public addresses and loopback |
| `justup-ingest.service`, `.timer` | The [job ingest](../ingest/README.md) | Public addresses and the local DNS stub |
| `justup-alert.service`, `.timer` | The [operator mail](#operator-mail) | Public addresses and the local DNS stub |
| `justup-backup.service`, `.timer` | The [backup](#backups) | Public addresses and the local DNS stub |
| `justup-preview.slice` | The shared limits, inside `justup.slice`, which holds the CPU and IO weights | |
| `justup-preview-background.slice` | One CPU limit for the ingest and the backup, inside `justup-preview.slice` and below its half core | |
| `srv-justup_preview.mount` | The volume image `/var/lib/justup-preview.disk` | |

The services start only when a release is active. A service that keeps failing is retried after growing delays, up
to ten minutes; a deployment or rollback starts it at once.

Every service has its own user (`justup.sysusers.conf`) without capabilities, and cannot see home directories,
Docker or mounted volumes.

Temporary files stay off the root disk: `/tmp` is a small in-memory file system and `/var/tmp`, where SQLite
writes, is a directory on the volume.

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
  sooner is still the same and is not told again. Problems found together share a mail.
- For the ingest: one mail at the first failed, refused or overdue sweep, one reminder when the listings are 12 hours
  old, and one after a newer sweep is accepted. Listings that grow old while a run is in progress are judged when it ends.
- For the ingest, an accepted sweep of a source that stands still counts as none once the API calls the listings
  out of date.
- For sign-in: when the site stops offering codes, when 80% and when all of the code mails of a day or month are used,
  when Resend refuses mail for its quota, and when the runner gave up a code mail.
- For Stripe: what only an operator can settle there, such as a payment that arrived while the account was being deleted
  and has to be refunded. The mail names the Stripe IDs, or the number of accounts and where to find them. `BILLING_EVENTS`
  in `alert.mjs` lists the events; one that is written to the log and not in the list reaches nobody. A mail that cannot
  go out today goes out later, also when the log line is deleted by then.
- For what the API says about itself: a deletion journal that cannot be written, failing maintenance, and a model provider
  that is off until an operator clears it. The log names the part.
- For space: when the volume has less than 512 MiB free, or the root disk less than 6 GB, and when the database has used
  [three quarters of its allowed size](../ingest/README.md#when-the-database-is-nearly-full).
- At most `JUSTUP_ALERT_MAX_DAILY` mails a UTC day, because sign-in codes go out under the same Resend plan. The second
  half of them is kept for problems that were not told that day. The last one says that no more follow. The first mail of
  the next day lists what is wrong then.
- A mail names the unit, the time and the codes and counts of its last structured log line, never other log text.

What it found and told is kept in `/srv/justup_preview/alert/state.json`, so a restart of the host repeats nothing. While
no mail can be sent, every look tries again and `justup-alert.service` is `failed` in `status`; then one mail tells what is
wrong by that time. When the state itself cannot be read or stored, for example on a full volume, a mail lists everything
that is wrong, up to six times a day and at most half as often as the daily limit allows. These mails are not counted in the
lost state, so on the day it breaks the host can send its daily limit and half as many again: 9 mails instead of 6.

A backup problem ends only with a run that succeeded. Another failure is told as a changed problem, and a run that was
stopped, for example for its memory, as stopped. While the problem lasts, a daily mail says when the last set that can be
restored is deleted.

## Backups

`backup.mjs` runs every hour as its own user, which alone can read the backups and their keys. Each run first
copies the deletion journal, checks it against the database and sends it to R2, so a run that is stopped later has sent it.
The first run of a UTC day then copies the database into a new set, copies the journal again and puts it beside: a journal copied before its database can lack a deletion that the
database knows, and the restore refuses such a set. A set counts only when its database opens, passes SQLite's
integrity check and can be restored with its journal.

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
  empty database of a new host never looks like a newer copy of the lost one.
- When the journal cannot be copied, the database copy is still kept and sent, the run fails, and the operator gets a mail.
  A later run adds the journal. A set without a journal is kept as long as any other.
- Whatever else fails, a run still tries to copy and send the journal. Without a valid signing key it keeps an unsigned
  copy in `backups/journal-unsigned/`, which never leaves the host. It reports all failures at its end.

A new set needs free space for twice the database, which covers the copy and its compressed file, and 1.25 GiB more:
1 GiB for the next sweep and the rest for the other services. When that is missing, the oldest sets are deleted first,
but never the newest one that can be restored. If the new set would not fit even then, nothing is deleted and the run
fails with `backup_no_room`. Every run reports `sets`, the number kept, and `roomBeside`, how many earlier sets can stay
when the next one is taken. When that falls below three, a mail asks for a decision: a larger volume or fewer sets.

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
decides what is in them, so they run only with the rights of Justup's own users. Root also does nothing inside `state/`,
where a service could have put a link in place of a file.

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
as_api() {
  run_as justup-preview-api -p SupplementaryGroups=justup-preview-state -p PrivateNetwork=yes \
    -p ReadWritePaths="$state" -p BindPaths=$aside/work:/var/tmp \
    -E JUSTUP_DB_PATH=$state/preview.sqlite -E JUSTUP_SHARED_STATE=true "$@"
}
# A program that needs the internet reaches public addresses only: not this host, a neighbour or the provider's metadata.
public=(-p RestrictAddressFamilies='AF_UNIX AF_INET AF_INET6' -p IPAddressAllow=127.0.0.53/32)
for range in localhost link-local multicast 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10 fc00::/7 $(hostname -I); do
  public+=(-p IPAddressDeny=$range)
done
stopped() {   # whether nothing of Justup can write to state/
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
  ask 6 "$bucket/$object"'
```

| Request | Right answer | On another answer |
| --- | --- | --- |
| 1 | 403 with `AccessDenied` | 200: the key can read the rules, so it is too broad, and 2 is left out. Make a new key |
| 2 | 403 with `AccessDenied` | 200: the key is too broad. Read both rules back and make a new key |
| 3 | 200 | The key cannot store, so the backup cannot either, and the refusals after it mean nothing |
| 4 and 5 | An error | 200 or 204: the lock rule does not work. Set it again before the next backup |
| 6 | `first 200` | The object was changed: as for 4 and 5 |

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
  export JUSTUP_STRIPE_TEST_BILLING_ENABLED=true JUSTUP_STRIPE_TEST_ACCOUNT_ID=acct_drill JUSTUP_STRIPE_TEST_PORTAL_CONFIGURATION_ID=bpc_drill
  export JUSTUP_STRIPE_TEST_WEBHOOK_SECRET=whsec_$(printf 'A%.0s' $(seq 16))
  export JUSTUP_STRIPE_TEST_OFFERS='{"weekly":{"priceId":"price_week","currency":"usd","amount":300},"monthly":{"priceId":"price_month","currency":"usd","amount":1000}}'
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

`<plusOpenedAt>` is when Plus opened, as in [step 4 of a restore](#restore). The billing settings are invented: the API does not
start without any when somebody in the backup has begun to buy, and it asks Stripe for nothing. The drill ends at the first
command that fails, before the API starts, and can be repeated. It has worked when the answer has
`"deletionJournal":{"ok":true}`. The files hold the data of real people: delete `opened` and the downloaded objects at once.

```sh
rm -r opened
```

### Restore

On the host, everything a restore puts aside goes into `/srv/justup_preview/restore`, which only root can enter: the opened
set, its copies and the replaced database. Work as root in one shell with the
[functions above](#run-a-program-of-a-release).

1. After losing the host, first download the last two sets and the latest journal from the bucket: they are deleted five
   days after they were sent. [Open](#open-a-backup) and check them. Install Justup, deploy a release with the
   [schema epoch](../../docs/schema.md) of the set, which is the release that wrote it if the epoch has changed since, and
   do not run `start-backups` yet. The deployment opens the site with an empty database, and an account that somebody makes
   there is lost with the restore: [stop Justup](#stop-justup) directly after it.
2. On the same host, [stop Justup](#stop-justup) with its three commands before anything else, because the backup's program could
   exchange files while root copies them, and a deletion made after your copy of the live journal would come back.
3. Bring the set to `restore/`. On the same host, take it from the volume:

   ```sh
   : ${aside:?} && install -d -m 700 $aside && rm -f $aside/checked && [ ! -e $aside/set ] &&
     cp -RP /srv/justup_preview/backups/<UTC time> $aside/set
   ```

   When this fails and `$aside/set` is there, it is the set of an earlier restore: delete it with `rm -r $aside/set` and repeat
   the command. After losing the host, copy the opened files instead:

   ```sh
   ssh root@<host> 'install -d -m 700 /srv/justup_preview/restore && rm -f /srv/justup_preview/restore/checked'
   scp -r opened/set opened/journal root@<host>:/srv/justup_preview/restore/
   ```

4. Check the set, as the API's user on copies. On the same host, this takes the live journal, and never one of an earlier
   attempt:

   ```sh
   : ${state:?} ${aside:?} && rm -rf $aside/checked $aside/journal && install -d -m 700 $aside/journal &&
     cp -RP $state/deletion-journal.jsonl $aside/journal/ && hand_over $aside/set $aside/journal &&
     as_api $node deploy/host/backup-set.mjs /var/tmp/set <backupPublicKey> && echo live > $aside/checked
   ```

   After losing the host, check the set together with the journal from the bucket. When the check refuses with
   `journal_older_than_database`, use the journal of the set itself, as [above](#open-a-backup):

   ```sh
   : ${state:?} ${aside:?} && rm -f $aside/checked && hand_over $aside/set $aside/journal &&
     as_api $node deploy/host/backup-set.mjs /var/tmp/set <backupPublicKey> /var/tmp/journal && echo bucket > $aside/checked
   ```

   Go on only when the check succeeds and the `set` it prints is the one you chose. If you stop here, run the
   [undo](#undo-an-unfinished-restore), which deletes the copies. Otherwise put the present `state/` aside as a whole, and prepare
   the set in a new one. In place of `<plusOpenedAt>` write when Plus [opened](../../docs/account-billing.md#open-and-close-the-sale), as
   `2026-01-15T08:00:00Z`, or `never` when it has not opened yet, also when the opening is planned. The set can be older than the
   opening, so nothing else knows it. `plusOpening` in the answer shows the date in the set and the one you wrote:

   ```sh
   : ${state:?} ${aside:?} && stopped && case $(cat $aside/checked) in
     live) as_api /usr/bin/cmp $state/deletion-journal.jsonl /var/tmp/journal/deletion-journal.jsonl;;
     bucket) as_api /bin/sh -c '
       id() { sed -n "1s/^{\"journal\":\"\([0-9a-f-]\{36\}\)\",\"since\":[0-9]*}\$/\1/p" "$1"; }
       live=/srv/justup_preview/state/deletion-journal.jsonl used=$(id /var/tmp/journal/deletion-journal.jsonl)
       [ -n "$used" ] || { echo "Refused: the copy of the journal cannot be read."; exit 1; }
       [ -e $live ] || exit 0
       [ -n "$(id $live)" ] || { echo "Refused: the journal of this host is damaged."; exit 1; }
       [ "$(id $live)" != "$used" ] || { echo "Refused: this host has the newer journal of this database: use the check for the same host."; exit 1; }';;
     *) false;;
   esac && rm $aside/checked && mv -T $state $aside/old && install -d -g justup-preview-state -m 2770 $state && as_api /bin/sh -euc '
     cp /var/tmp/journal/deletion-journal.jsonl /srv/justup_preview/state/deletion-journal.jsonl
     cp /var/tmp/set/preview.sqlite /srv/justup_preview/state/restored.sqlite
     chmod 640 /srv/justup_preview/state/deletion-journal.jsonl
     chmod 660 /srv/justup_preview/state/restored.sqlite
     ../runtime/bin/node server/main.mjs --prepare-restored-db /srv/justup_preview/state/restored.sqlite --plus-opened-at <plusOpenedAt>
     mv -T /srv/justup_preview/state/restored.sqlite /srv/justup_preview/state/preview.sqlite' &&
     rm -rf $aside/work/set $aside/work/journal && mv -T $aside/old $aside/replaced-$(date -u +%Y%m%dT%H%M%SZ)
   ```

   It begins only while Justup is stopped, after a check that succeeded, and on the same host only while the live journal is still
   the one that was checked. With the journal from the bucket it refuses on a host that was restored before: that host's own
   journal also has what was deleted since. When that one is damaged, even if its first line can still be read,
   [recover it](../../server/README.md#recover-the-journal) first.

   It cannot tell when this host got a new journal because the old one was [lost](#when-the-journal-is-lost-everywhere). Never
   restore a set or a journal from before the new journal: it brings back accounts deleted since. The bucket keeps such copies for
   up to five days.

   Go on only when all of it succeeds. Otherwise [undo it](#undo-an-unfinished-restore) before you try again or start Justup.
5. Compare the database with Stripe, as the runner's user with its settings. The API does not start before this has
   completed. While `restore/old` is there, the restore before it is unfinished, and both commands of this step end at once without
   an answer. Handle everything it lists as [Operate backups](../../server/README.md#operate-backups) says:

   ```sh
   : ${state:?} ${aside:?} && [ ! -e $aside/old ] && run_as justup-preview-runner \
     -p SupplementaryGroups=justup-preview-state -p ReadWritePaths=$state -p BindPaths=/srv/justup_preview/tmp/runner:/var/tmp "${public[@]}" \
     -p EnvironmentFile=/srv/justup_preview/current/config/runner.env -p EnvironmentFile=/srv/justup_preview/current/identity.env \
     $node server/restored-billing.mjs --check
   ```

   Without sales the runner has no Stripe key, and the command says so. If nobody ever paid, record that there is nothing to
   compare, as the API's user. If somebody did, deploy a configuration with the key instead: people who paid after the
   backup would stay charged without access.

   ```sh
   : ${state:?} ${aside:?} && [ ! -e $aside/old ] && as_api $node server/restored-billing.mjs --skip
   ```

   Then run `systemctl enable --now` for the API, the runner and, last, the tunnel, and `justup-deploy start-ingest`.

   After a set that is some days old, the first import can end with `sweep_incomplete` every hour, because the source has closed
   many of the restored postings. Then [accept the drop](../ingest/README.md#accept-a-genuine-drop), also when one was accepted after the backup.
6. On the same host, first move the set of the day, if there is one, out of `backups/`: while it is there, the restored database
   is copied only on the next UTC day. No backup runs before the second command:

   ```sh
   mv -T /srv/justup_preview/backups/<set of the day> /srv/justup_preview/restore/<set of the day>
   justup-deploy start-backups restored &&
     systemctl start justup-backup.service
   ```

   Go on when the last command succeeds.
7. Within seven days of the set's time, delete `/srv/justup_preview/restore` on the host, and `opened` and the downloaded
   objects on the owner's machine.

### Undo an unfinished restore

`restore/old` is the `state/` from before, and it has this name only until the new one is ready. Then it is called
`replaced-<UTC time>`, so it never stands in the way of another restore. While `old` is there, a restore was
refused or cut off, and `mv` refuses to begin another: that changes nothing. The undo needs none of the functions, so it also
works in a new shell. It deletes the copies made for the check and puts `old` back, also when `state/` is missing. It
deletes no database and no journal of the host. The unfinished directory stays as `refused-<UTC time>`:

```sh
rm -rf /srv/justup_preview/restore/checked /srv/justup_preview/restore/work/set /srv/justup_preview/restore/work/journal
if [ ! -d /srv/justup_preview/restore/old ]; then
  echo 'Nothing to put back: state/ is untouched, or its restore was completed.'
elif [ "$(systemctl show --property=ActiveState --value justup-preview-api.service justup-preview-runner.service \
    justup-ingest.service justup-backup.service |
    grep -cE '^(inactive|failed)$')" != 4 ]; then
  echo 'Refused: Justup runs. Stop it first.' >&2; false
else
  { [ ! -e /srv/justup_preview/state ] ||
    mv -T /srv/justup_preview/state /srv/justup_preview/restore/refused-$(date -u +%Y%m%dT%H%M%SZ); } &&
    mv -T /srv/justup_preview/restore/old /srv/justup_preview/state
fi
```

Do not run it once Justup has started on the restored database: `state/` then holds what people have deleted since. After it,
start Justup with the old database as in [Stop Justup](#stop-justup), or try again. A new attempt begins with the check of the
set, and with stopping Justup if it was started meanwhile. Without a new attempt, delete `refused-<UTC time>`, `set` and `journal`
in `restore/` within seven days of the set's time.

### When the journal is lost everywhere

Without its journal a set cannot be restored in the usual way, and no command overrides that. The restore below brings
back every account, search and company request that people deleted after the set was taken. Only the owner may
order it, and the site stays closed until step 7. Work as root on the host, in one shell with the
[functions above](#run-a-program-of-a-release):

1. [Stop Justup](#stop-justup).
2. Put the set into `/srv/justup_preview/restore/set` as in step 3 [above](#restore), and check it. Go on only when the `set` it
   prints is the one you chose:

   ```sh
   : ${state:?} ${aside:?} && rm -f $aside/checked && hand_over $aside/set &&
     as_api $node deploy/host/backup-set.mjs /var/tmp/set <backupPublicKey> && echo lost > $aside/checked
   ```

   Put the present `state/` aside as a whole. Then place the set's database in a new one and start a journal for it:

   ```sh
   : ${state:?} ${aside:?} && stopped && [ "$(cat $aside/checked)" = lost ] && rm $aside/checked &&
     mv -T $state $aside/old && install -d -g justup-preview-state -m 2770 $state && as_api /bin/sh -euc '
     cp /var/tmp/set/preview.sqlite /srv/justup_preview/state/preview.sqlite
     chmod 660 /srv/justup_preview/state/preview.sqlite
     ../runtime/bin/node server/main.mjs --new-deletion-journal'
   ```

   When this fails, [undo it](#undo-an-unfinished-restore) before you try again. The same undo works until step 4 has
   succeeded.

3. Find the deletions again. Stripe lists the subscriptions that ended since the set was taken, and the support mailbox
   holds written requests. For each one, append a line to the journal with the time in
   milliseconds and the ID from the table `auth_accounts`, as the API's user:

   ```sh
   echo '{"at":<time>,"kind":"account","id":"<id>"}' | as_api /bin/sh -c 'cat >> /srv/justup_preview/state/deletion-journal.jsonl'
   ```

   Other deletions cannot be found. The owner decides before the site opens how the people with an account are told that
   something they deleted may be back.

4. Prepare a copy, which repeats these deletions, ends all sessions and pauses paid access, and put it in place. `<plusOpenedAt>` is
   when Plus opened, as in step 4 [above](#restore):

   ```sh
   : ${state:?} ${aside:?} && stopped && as_api /bin/sh -euc '
     rm -f /srv/justup_preview/state/restored.sqlite /srv/justup_preview/state/restored.sqlite-wal /srv/justup_preview/state/restored.sqlite-shm
     cp /srv/justup_preview/state/preview.sqlite /srv/justup_preview/state/restored.sqlite
     chmod 660 /srv/justup_preview/state/restored.sqlite
     ../runtime/bin/node server/main.mjs --prepare-restored-db /srv/justup_preview/state/restored.sqlite --plus-opened-at <plusOpenedAt>
     rm -f /srv/justup_preview/state/preview.sqlite-wal /srv/justup_preview/state/preview.sqlite-shm
     mv -T /srv/justup_preview/state/restored.sqlite /srv/justup_preview/state/preview.sqlite' &&
     rm -rf $aside/work/set && { [ ! -d $aside/old ] || mv -T $aside/old $aside/replaced-$(date -u +%Y%m%dT%H%M%SZ); }
   ```

   When this fails, for example because the date is refused, repeat only this step. The undo would put the deletions written in
   step 3 aside too: they would then be only in `refused-<UTC time>`.

5. Compare the database with Stripe as in step 5 [above](#restore), and handle everything it lists, or record with `--skip`
   that nobody ever paid. Then start the API and the runner with `systemctl enable --now`.
6. Delete the earlier sets in `backups/`, which the new journal does not cover, and take a new one with
   `systemctl start justup-backup.service`. Never restore a set or a journal from before the new journal: it brings back accounts
   deleted since. The bucket keeps such copies for up to five days.
7. When the owner agrees, run `systemctl enable --now` for the tunnel, `justup-deploy start-ingest` and
   `justup-deploy start-backups restored`. The first import can need an operator, as after step 5 [above](#restore).
8. Within seven days of the set's time, delete `/srv/justup_preview/restore` on the host, and the opened and downloaded
   files on the owner's machine.

## justup-deploy

`justup-deploy` is the only program that changes the installation. It refuses every service and path that is not
Justup's own, and units that name another service. The login `justup-deploy` may run it through `sudo` without
arguments; it reads one request from `SSH_ORIGINAL_COMMAND`:

| Request | Does |
| --- | --- |
| `deploy <build-id>` | Reads `config/` and `justup-release.tar.gz` from standard input, checks every file, switches `current` and restarts Justup's services. |
| `rollback` | Activates the previous release with the configuration it was deployed with. |
| `status` | Prints the releases, unit states and free disk. `activating` is true while `current` has not proved healthy: during an activation, or after one that was cut off. |

A deployment is refused when the root disk has less than 5 GB free, the volume is not mounted or lacks room, or
the units or host files differ from the installed ones. An upload that stalls for a minute or takes over
15 minutes ends. A release is healthy when `/api/v1/version` reports its commit and
build ID, the runner is ready and the services are active, within 90 seconds. Otherwise the release before it
runs again; without one, Justup is stopped. If an activation is cut
off, `rollback` returns to the last release that proved healthy.

A rollback also restores the older secrets and notices. After replacing a leaked or revoked secret, deploy again
instead. When `JUSTUP_TRUSTED_INGRESS_SECRET` or a notice has changed between the two releases, roll the
[site](../frontend/README.md) back as well, or deploy the older release again with the new secret: the Worker sends the
secret it was deployed with and serves the notices of its own release.

The database is not part of a rollback. A release that raises `SCHEMA_VERSION` ([schema](../../docs/schema.md))
cannot be rolled back: older code refuses the new database. Take a database backup before deploying one, as
root. The set of the day stays aside until the new one has succeeded:

```sh
install -d -m 700 /srv/justup_preview/restore
mv -T /srv/justup_preview/backups/<set of the day> /srv/justup_preview/restore/<set of the day>
systemctl start justup-backup.service && rm -r /srv/justup_preview/restore/<set of the day>
```

When the backup fails, move the set back.

Two releases stay on the volume. When there is no room for the new one beside both, the older is deleted first.

## Install as root

Installing puts the units, users, login rule and `justup-deploy` in place and starts only the volume. Repeat steps 1
and 2 when units or host files change.

The first installation creates the volume, the file `/var/lib/justup-preview.disk` of 8 GiB on the host's root disk. It
never formats or resizes a file that is there. It is refused, before anything is written, when

- units of another Justup installation are there: [remove it](#remove-an-earlier-installation) first
- something is mounted at `/srv/justup_preview`, or the image has another size
- less than 5 GB of the root disk would stay free.

Look at the host first, as root:

```sh
systemctl --version | head -1
df -h /var/lib
sshd -T -C user=justup-deploy,host=localhost,addr=127.0.0.1 |
  grep -E '^(allow|deny)(users|groups) |^(pubkeyauthentication|authorizedkeysfile) '
```

systemd must be 254 or newer, which the growing restart delays need, and 13.6 GB must be free for the image. A list of
allowed users or groups must let `justup-deploy` in, and key login must be on.

1. Copy the [archive](#get-the-release) to the host and compare it with the `archiveSha256` in the summary of the job
   `Build and verify release` that built it, not of another job of the run. Go on only when `sha256sum` prints `OK`: the next step runs a program from the
   archive as root.

   ```sh
   scp justup-release.tar.gz root@<host>:/root/justup-release.tar.gz
   ssh root@<host>
   echo '<archive-sha256>  /root/justup-release.tar.gz' | sha256sum -c
   ```

2. In the same root session, extract it into a new directory and run its installer with the build ID:

   ```sh
   umask 022
   mkdir /root/justup-release
   tar -xzf /root/justup-release.tar.gz -C /root/justup-release
   python3 -I /root/justup-release/host/justup-deploy install /root/justup-release <build-id>
   rm -r /root/justup-release /root/justup-release.tar.gz
   ```

3. Install Claude Code, which the runner starts for company research. Its terms do not allow redistribution, so it
   is not in the release archive. `justup-deploy` accepts only the version, size and SHA-256 in its `CLAUDE`
   constant:

   ```sh
   curl -fsSL -o /srv/justup_preview/claude.download \
     https://downloads.claude.ai/claude-code-releases/2.1.352/linux-arm64/claude
   justup-deploy install-claude /srv/justup_preview/claude.download
   rm /srv/justup_preview/claude.download
   ```

   The program is owned by root with mode 0755, on the volume, which the runner sees read-only and may execute from.
   When `runner.json` has `harness` and the program is missing or older than 2.1.286, the runner does not start and
   the deployment is rejected.

4. Give the deployment key one forced command. Root owns the file and its directories; `justup-deploy` can read them. An
   earlier installation can have left them with another owner, or a link in their place. The first line stops at a link:

   ```sh
   home=/home/justup-deploy
   [ ! -L $home ] && [ ! -L $home/.ssh ] && install -d -o root -g root -m 755 $home $home/.ssh &&
     echo 'restrict,command="sudo -n /usr/local/sbin/justup-deploy" ssh-ed25519 <public key>' > /root/authorized_keys.new &&
     install -T -o root -g root -m 644 /root/authorized_keys.new $home/.ssh/authorized_keys && rm /root/authorized_keys.new
   stat -c '%U %a %F' $home $home/.ssh $home/.ssh/authorized_keys
   ```

   The last command has to print `root 755 directory` twice and then `root 644 regular file`. If it does not, stop and find out
   what is there.

To change the Claude Code version, verify the signature of that version's `manifest.json` as its
[setup guide](https://code.claude.com/docs/en/setup) describes, copy the `linux-arm64` checksum and size into
`CLAUDE` and the version into step 3, install the release, then repeat step 3.

After the first deployment, check on the host as root:

- `justup-deploy start-ingest` has been run, and the [first run](../ingest/README.md#start-the-first-run) is accepted.
- `justup-deploy start-backups new-installation` has been run after that, `systemctl start justup-backup.service`
  succeeds, both of its objects are in the bucket, and the owner can [open](#open-a-backup) the set. The host's key
  [cannot change](#set-up-the-keys-and-the-bucket) the bucket's rules.
- `systemctl start justup-alert.service` succeeds, so the operator mail can read unit states and the journal in its
  sandbox. The timers that were not started yet have caused its first mails.
  A mail that the log of Stripe events cannot be read means that `journalctl` on this host cannot search it (`--grep`).
- The API and the runner use the volume for `/var/tmp`: the first loop prints `/dev/loop` twice, not the root disk.
- With `harness` configured, the runner can execute Claude Code but not change it: the last command prints
  `root 755`, a version, and `read-only`.

```sh
for unit in api runner; do
  nsenter -t "$(systemctl show -p MainPID --value justup-preview-$unit)" -m findmnt -n -o SOURCE --target /var/tmp
done
nsenter -t "$(systemctl show -p MainPID --value justup-preview-runner)" -m \
  setpriv --reuid=justup-preview-runner --regid=justup-preview-runner --clear-groups \
  env -i HOME=/tmp PATH=/usr/bin:/bin sh -c 'cd /tmp; p=/srv/justup_preview/claude; stat -c "%U %a" $p/claude;
    $p/claude --version; findmnt -n -o OPTIONS --target $p | grep -qw ro && echo read-only'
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
systemctl stop justup-ingest.service justup-backup.service
```

A deployment starts the services again. So does `systemctl enable --now` for the API, the runner, the
tunnel and the two timers, in this order. A
backup that fails is no reason to stop it: the copies that exist are deleted within seven days.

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

Delete its unit files, which the installer names when it refuses, and their `.d` directories from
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

The report names the settings that were given, left at their default, or not used because their switch is off, never a
value. The directory has mode 0700 and the files 0600; `justup-deploy` stores them as root, and only `runner.json` can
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

The `Release build` workflow builds each commit on `main` without any credential and keeps the archive for 30 days.
Do not build a release on a machine that holds the deployment key: its web build runs the code of npm packages.
On GitHub only the job `Build the web files` does; the archive is made by the job `Build and verify release`.

```sh
gh run list --workflow release-build.yml --event push --branch main --commit <commit>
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
gh workflow run release-build.yml --ref main -f commit=<commit>
gh run list --workflow release-build.yml --event workflow_dispatch --branch main
```

### Send it

Put the [configuration](#configuration) in `config/` beside `justup-release.tar.gz`.

The build identity and the proof of the notices are not settings; `justup-deploy` takes them from the release and
refuses them in `config/`. It also refuses a release without a proof, with the proof of another release, or with
notices other than the approved ones. Each release keeps its proof beside its configuration, so a rollback returns
both. Without a proof the API keeps sign-in and search closed ([admission](../../docs/processing-admission.md)).

Configuration goes first in the stream, which is a plain `ustar` archive; extended headers are refused:

```sh
COPYFILE_DISABLE=1 tar --format=ustar -cf - config justup-release.tar.gz | ssh justup-deploy@<host> deploy <build-id>
ssh justup-deploy@<host> status
ssh justup-deploy@<host> rollback
```

### First deployment

`justup-deploy` compares the notices also while sign-in and search are closed, so their approval comes first:

1. Read and approve the notices of the release, and set `JUSTUP_NOTICES_SHA256`.
2. Write two configurations into two directories. They differ only in `JUSTUP_POLICIES_REVIEWED`: `false` in the
   closed one, `true` in the open one.
3. Deploy the release with the closed configuration, then the [site](../frontend/README.md) of the same release. The
   API answers, and sign-in and search stay closed.
4. Check on the site that it serves the approved notices in all five languages.
5. Open by deploying the same build again with the open configuration. A `rollback` right after it closes again.
6. Run the [smoke test](../../scripts/README.md) after opening.

The proof covers the notices in the release. The site serves them from its own [deployment](../frontend/README.md), so
deploy the same release there.

`host.test.mjs` checks the units, with `systemd-analyze` where it exists, and runs `test_justup_deploy.py`
against a temporary root.
