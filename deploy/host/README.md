---
summary: systemd units, service users and justup-deploy, the command that installs, activates and rolls back releases.
read_when: Changing a unit, its limits or users, or installing, deploying or rolling back on the host.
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
| `srv-justup_preview.mount` | The volume image `/var/lib/justup-preview.disk` | |

The services start only when a release is active. A service that keeps failing is retried after growing delays, up
to ten minutes; a deployment or rollback starts it at once.

Every service has its own user (`justup.sysusers.conf`) without capabilities, and cannot see home directories,
Docker or mounted volumes. No unit runs the JEV qualification
command.

Temporary files stay off the root disk: `/tmp` is a small in-memory file system and `/var/tmp`, where SQLite
writes, is a directory on the volume.

## Logs

The services log to the journal namespace `justup` (`justup.journald.conf`), apart from the host's journal and
limited to 128 MB on the root disk. Files rotate daily and are deleted once their first entry is six days old, so
entries go within the seven days the privacy notice names. A deployment is refused when that file differs, is
overridden, or older entries remain. Read the logs as root with `journalctl --namespace=justup`.

## Operator mail

`alert.mjs` looks at Justup every five minutes, and at once when an ingest run or a backup fails: the services, the ingest, the
backup and their timers, a release activation that was cut off, and the health answer of the public site. It mails the operator through
Resend, from the same address as account mail.

- One mail when a problem starts or changes, and one when it ends. Problems found together share a mail.
- For the ingest: one mail at the first failed, refused or overdue sweep, one reminder when the last accepted sweep is
  12 hours old, and one when a newer sweep is accepted.
- A mail names the unit, the time and the codes and counts of its last structured log line, never other log text.

What it found is kept in `/srv/justup_preview/alert/state.json`, so a restart of the host repeats nothing. A mail that
cannot be sent stays there and is tried again at the next look; until then `justup-alert.service` is `failed` in
`status`. A backup problem ends only with a run that succeeded.

## Backups

`backup.mjs` runs every hour as its own user, which alone can read the backups and their keys. Each run copies the
deletion journal, checks it against the database and sends it to R2. The first run of a UTC day also copies the database
into a new set and then puts the journal beside it: a journal copied before its database can lack a deletion that the
database knows, and the restore refuses such a set. A set counts only when its database opens, passes SQLite's
integrity check and can be restored with its journal.

- On the volume, `/srv/justup_preview/backups/<UTC time>/` holds a set and `backups/journal/` the latest journal. Seven
  sets stay. Each run first deletes what would reach seven days before the next one, and what a killed run left.
- In the R2 bucket `justup-backups`, every object has the time it was sent in its name: `sets/<UTC time>.tar.gz.age` and
  `journals/<UTC time>.tar.gz.age`.
- When the journal cannot be copied, the database copy is still kept and sent, the run fails, and the operator gets a mail.
  A later run adds the journal. A set without a journal is kept as long as any other.

A backup needs free space for two copies of the database and 256 MB more.

Every backup has a `manifest.json` with the set's name and the time and SHA-256 of each copied file, signed with a key
that root holds in `/etc/justup/backup-signing.pem` ([`backup-set.mjs`](backup-set.mjs)). `justup-deploy install` creates
that key once and prints its public half as `backupPublicKey`.

### Set up the keys and the bucket

The owner does this once, before the first deployment, on their own machine:

1. Create the key pair that opens backups with `age-keygen -o justup-backup.key`. Only the printed `age1…` key goes to the
   host, as `JUSTUP_BACKUP_RECIPIENT`. Keep the file in the password manager and a second copy offline: without it no
   backup off the host can be read.
2. Keep the `backupPublicKey` of the installation beside it. It is what proves later that a backup is from this host.
3. Set both rules of the bucket, with the owner's own Cloudflare login, and read them back. Objects cannot be overwritten
   or deleted for four days and are deleted after five. R2 needs up to a day for that, so none reaches seven days.

   ```sh
   cd deploy/frontend/wrangler && npm ci
   npx wrangler r2 bucket lifecycle set justup-backups --file ../../host/bucket/lifecycle.json
   npx wrangler r2 bucket lock set justup-backups --file ../../host/bucket/lock.json
   npx wrangler r2 bucket lifecycle list justup-backups
   npx wrangler r2 bucket lock list justup-backups
   ```

4. Create the host's R2 key with the permission `Object Read & Write` for this bucket only. After the first backup, show
   on the host as root that this key can change neither the rules nor a stored object:

   ```sh
   . /srv/justup_preview/current/config/backup.env
   ask() { printf 'user = "%s:%s"\n' "$JUSTUP_BACKUP_ACCESS_KEY_ID" "$JUSTUP_BACKUP_SECRET_ACCESS_KEY" |
     curl -sS -w '%{http_code}\n' --config - --aws-sigv4 aws:amz:auto:s3 "$@"; }
   ask "$JUSTUP_BACKUP_ENDPOINT/justup-backups?list-type=2"
   ask -X PUT --data-binary '<LifecycleConfiguration/>' "$JUSTUP_BACKUP_ENDPOINT/justup-backups?lifecycle"
   ask -X DELETE "$JUSTUP_BACKUP_ENDPOINT/justup-backups/<a listed name>"
   ask "$JUSTUP_BACKUP_ENDPOINT/justup-backups?list-type=2"
   ```

   The second request must print 403. The third must print an error, and the last must still list the object. The lock
   rules have no address that accepts this kind of key.

### Open a backup

On the owner's machine, in a checkout of this repository. Every step uses a new empty directory:

```sh
umask 077 && mkdir opened opened/set
age --decrypt --identity <private-key-file> --output opened/set.tar.gz <downloaded-object>
tar -xzf opened/set.tar.gz -C opened/set
node deploy/host/backup-set.mjs opened/set <backupPublicKey>
```

The last command refuses a backup of another host, a changed or exchanged file, one that is seven days old, and a
journal copied before its database. It prints when each file was copied. Deletions after the time of the journal are not
in it, and nothing else shows them: compare that time with the moment the host was lost.

The restore itself is in [Operate backups](../../server/README.md#operate-backups). On the host, everything it puts aside goes
into `/srv/justup_preview/restore`, which only root can enter (`install -d -m 700 /srv/justup_preview/restore`): the opened
set, its copies and the replaced database. When the site runs again, and within seven days of the oldest copy, delete
that directory and `opened` on the owner's machine.

### When the journal is lost everywhere

Without its journal a set cannot be restored in the usual way, and no command overrides that. The restore below brings
back every account, search and company request that people deleted after the set was taken. Only the owner may
order it, and the site stays closed until step 7. Work as root on the host:

1. Close the site and stop everything that writes. `disable` keeps it stopped after a restart of the host:

   ```sh
   systemctl disable --now justup-preview-tunnel.service justup-ingest.timer justup-backup.timer \
     justup-preview-runner.service justup-preview-api.service
   systemctl stop justup-ingest.service justup-backup.service
   ```

2. Put the set into `/srv/justup_preview/restore/set` and check it. Put the present database and journal aside. Then
   place the set's database and start a journal for it:

   ```sh
   cd /srv/justup_preview/current/app
   state=/srv/justup_preview/state aside=/srv/justup_preview/restore
   ../runtime/bin/node deploy/host/backup-set.mjs $aside/set <backupPublicKey>
   install -d -m 700 $aside/old
   for file in preview.sqlite preview.sqlite-wal preview.sqlite-shm deletion-journal.jsonl; do
     [ ! -e $state/$file ] || mv $state/$file $aside/old/
   done
   install -o justup-preview-api -g justup-preview-state -m 660 $aside/set/preview.sqlite $state/preview.sqlite
   as_api() { runuser -u justup-preview-api -- env JUSTUP_DB_PATH=$state/preview.sqlite \
     JUSTUP_SHARED_STATE=true ../runtime/bin/node server/main.mjs "$@"; }
   as_api --new-deletion-journal
   ```

3. Find the deletions again. Stripe lists the subscriptions that ended since the set was taken, and the support mailbox
   holds written requests. For each one, append a line to `$state/deletion-journal.jsonl` with the time in
   milliseconds and the ID from the table `auth_accounts`: `{"at":<time>,"kind":"account","id":"<id>"}`. Other
   deletions cannot be found. The owner decides before the site opens how the people with an account are told that
   something they deleted may be back.

4. Prepare a copy, which repeats these deletions, ends all sessions and pauses paid access, and put it in place:

   ```sh
   install -o justup-preview-api -g justup-preview-state -m 660 $state/preview.sqlite $state/restored.sqlite
   as_api --prepare-restored-db $state/restored.sqlite
   rm -f $state/preview.sqlite-wal $state/preview.sqlite-shm
   mv $state/restored.sqlite $state/preview.sqlite
   ```

5. Start the API and the runner with `systemctl enable --now`, and do the Stripe steps of
   [Operate backups](../../server/README.md#operate-backups).
6. Delete the earlier sets in `backups/`, which the new journal does not cover, and take a new one with
   `systemctl start justup-backup.service`.
7. When the owner agrees, run `systemctl enable --now` for the tunnel, `justup-ingest.timer` and `justup-backup.timer`.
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

A rollback also restores the older secrets. After replacing a leaked or revoked secret, deploy again instead.

The database is not part of a rollback. A release that raises `SCHEMA_VERSION` ([schema](../../docs/schema.md))
cannot be rolled back: older code refuses the new database. Take a database backup before deploying one: delete the
set of the day, if there is one, and start `justup-backup.service`.

Two releases stay on the volume. When there is no room for the new one beside both, the older is deleted first.

## Install as root

Installing puts the units, users, login rule and `justup-deploy` in place and starts only the volume. It refuses
to run beside units of another Justup installation. Repeat steps 2 and 3 when units or host files change.

1. Create the volume image once:

   ```sh
   fallocate -l 8G /var/lib/justup-preview.disk
   chmod 600 /var/lib/justup-preview.disk
   mkfs.ext4 -q /var/lib/justup-preview.disk
   ```

2. Copy the archive to the host and compare it with the SHA-256 the [release build](../release/README.md) printed
   on the operator's machine. Go on only when `sha256sum` prints `OK`: the next step runs a program from the
   archive as root.

   ```sh
   scp justup-release.tar.gz root@<host>:/root/justup-release.tar.gz
   ssh root@<host>
   echo '<archive-sha256>  /root/justup-release.tar.gz' | sha256sum -c
   ```

3. In the same root session, extract it into a new directory and run its installer with the build ID:

   ```sh
   umask 022
   mkdir /root/justup-release
   tar -xzf /root/justup-release.tar.gz -C /root/justup-release
   python3 -I /root/justup-release/host/justup-deploy install /root/justup-release <build-id>
   rm -r /root/justup-release /root/justup-release.tar.gz
   ```

4. Install Claude Code, which the runner starts for company research. Its terms do not allow redistribution, so it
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

5. Give the deployment key one forced command, in `/home/justup-deploy/.ssh/authorized_keys`. Root owns the
   file and its directories; `justup-deploy` can read them.

   ```text
   restrict,command="sudo -n /usr/local/sbin/justup-deploy" ssh-ed25519 <public key>
   ```

To change the Claude Code version, verify the signature of that version's `manifest.json` as its
[setup guide](https://code.claude.com/docs/en/setup) describes, copy the `linux-arm64` checksum and size into
`CLAUDE` and the version into step 4, install the release, then repeat step 4.

After the first deployment, check on the host as root:

- `systemctl start justup-alert.service` succeeds, so the operator mail can read unit states and the journal in its
  sandbox. Its first mail arrives with the first real problem.
- `systemctl start justup-backup.service` succeeds, both of its objects are in the bucket, and the owner can
  [open](#open-a-backup) the set. The host's key [cannot change](#set-up-the-keys-and-the-bucket) the bucket's rules.
- systemd is version 254 or newer, which the growing restart delays need.
- The API and the runner use the volume for `/var/tmp`: the first loop prints `/dev/loop` twice, not the root disk.
- With `harness` configured, the runner can execute Claude Code but not change it: the last command prints
  `root 755`, a version, and `read-only`.

```sh
systemctl --version | head -1
for unit in api runner; do
  nsenter -t "$(systemctl show -p MainPID --value justup-preview-$unit)" -m findmnt -n -o SOURCE --target /var/tmp
done
nsenter -t "$(systemctl show -p MainPID --value justup-preview-runner)" -m \
  setpriv --reuid=justup-preview-runner --regid=justup-preview-runner --clear-groups \
  env -i HOME=/tmp PATH=/usr/bin:/bin sh -c 'cd /tmp; p=/srv/justup_preview/claude; stat -c "%U %a" $p/claude;
    $p/claude --version; findmnt -n -o OPTIONS --target $p | grep -qw ro && echo read-only'
```

After a service that had failed has run healthily for a day, read its restart count:

```sh
systemctl show -p NRestarts -p ActiveEnterTimestamp justup-preview-api justup-preview-runner justup-preview-tunnel
```

A count that is still above zero means that its next failure starts with a longer delay. `systemctl reset-failed <unit>`
sets it back; a deployment or rollback does so for all three.

## Deploy

The archive an operator builds from a commit on `main` is the authoritative build, and its build ID is the one to
deploy. Build it only when the `Release build` check of that commit is green. CI uploads no archive, because
artifacts of this public repository would publish the bundled third-party programs; its run shows that the commit
builds. The host checks every file against the build ID, so what the operator built is what runs.

Put these files in a private `config/` directory beside `justup-release.tar.gz`:

| File | Holds |
| --- | --- |
| `api.env` | API settings ([server](../../server/README.md)), including `JUSTUP_TRUSTED_INGRESS_SECRET`. |
| `runner.env` | Provider keys and limits of the runner. |
| `runner.json` | The runner configuration. `dbPath` is `/srv/justup_preview/state/preview.sqlite` and `sharedState` is `true`. Without `harness`, company research is off. With it, the value is `{"client":"claude-code","executable":"/srv/justup_preview/claude/claude"}`. |
| `tunnel.env` | `TUNNEL_TOKEN`, the connector token of the tunnel. |
| `alert.env` | `JUSTUP_ALERT_EMAIL`, the operator's address, and `JUSTUP_ALERT_RESEND_API_KEY`, a Resend sending key. |
| `backup.env` | `JUSTUP_BACKUP_RECIPIENT`, the public `age1…` key of the [owner's pair](#set-up-the-keys-and-the-bucket); `JUSTUP_BACKUP_ENDPOINT`, `https://<account-id>.r2.cloudflarestorage.com`; `JUSTUP_BACKUP_ACCESS_KEY_ID` and `JUSTUP_BACKUP_SECRET_ACCESS_KEY`, limited to the bucket. |
| `ingest.env` | `JUSTUP_INGEST_*` settings. A file with only a comment keeps the defaults. |

The build identity is not a setting; `justup-deploy` takes it from the release. Configuration goes first in the
stream, which is a plain `ustar` archive; extended headers are refused:

```sh
COPYFILE_DISABLE=1 tar --format=ustar -cf - config justup-release.tar.gz | ssh justup-deploy@<host> deploy <build-id>
ssh justup-deploy@<host> status
ssh justup-deploy@<host> rollback
```

`host.test.mjs` checks the units, with `systemd-analyze` where it exists, and runs `test_justup_deploy.py`
against a temporary root.
