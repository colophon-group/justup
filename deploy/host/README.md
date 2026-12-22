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
| `justup-preview.slice` | The shared limits, inside `justup.slice`, which holds the CPU and IO weights | |
| `srv-justup_preview.mount` | The volume image `/var/lib/justup-preview.disk` | |

The services start only when a release is active. A service that keeps failing is retried after growing delays, up
to ten minutes; a deployment or rollback starts it at once.

Every service has its own user (`justup.sysusers.conf`) without capabilities, and cannot see home directories,
Docker or mounted volumes. No unit runs a backup or the JEV qualification command.

Temporary files stay off the root disk: `/tmp` is a small in-memory file system and `/var/tmp`, where SQLite
writes, is a directory on the volume.

## Logs

The services log to the journal namespace `justup` (`justup.journald.conf`), apart from the host's journal and
limited to 128 MB on the root disk. Files rotate daily and are deleted once their first entry is six days old, so
entries go within the seven days the privacy notice names. A deployment is refused when that file differs, is
overridden, or older entries remain. Read the logs as root with `journalctl --namespace=justup`.

## Operator mail

`alert.mjs` looks at Justup every five minutes, and at once when an ingest run fails: the services, the ingest and its
timer, a release activation that was cut off, the sign-in mail, and the health answer of the public site. It mails the
operator through Resend, from the same address as account mail.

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
- For space: when the volume has less than 512 MiB free, or the root disk less than 6 GB.
- At most `JUSTUP_ALERT_MAX_DAILY` mails a UTC day, because sign-in codes go out under the same Resend plan. The second
  half of them is kept for problems that were not told that day. The last one says that no more follow. The first mail of
  the next day lists what is wrong then.
- A mail names the unit, the time and the codes and counts of its last structured log line, never other log text.

What it found and told is kept in `/srv/justup_preview/alert/state.json`, so a restart of the host repeats nothing. While
no mail can be sent, every look tries again and `justup-alert.service` is `failed` in `status`; then one mail tells what is
wrong by that time. When the state itself cannot be read or stored, for example on a full volume, a mail lists everything
that is wrong, up to six times a day and at most half as often as the daily limit allows. These mails are not counted in the
lost state, so on the day it breaks the host can send its daily limit and half as many again: 9 mails instead of 6.
Backups are not watched, because no unit makes them.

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
cannot be rolled back: older code refuses the new database. Take a database backup before deploying one.

Two releases stay on the volume. When there is no room for the new one beside both, the older is deleted first.

## Install as root

Installing puts the units, users, login rule and `justup-deploy` in place and starts only the volume. It refuses
to run beside units of another Justup installation. Repeat steps 2 and 3 when units or host files change.

1. Create the volume image once:

   ```sh
   fallocate -l 4G /var/lib/justup-preview.disk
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
  A mail that the log of Stripe events cannot be read means that `journalctl` on this host cannot search it (`--grep`).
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
| `alert.env` | `JUSTUP_ALERT_EMAIL`, the operator's address, `JUSTUP_ALERT_RESEND_API_KEY`, a Resend sending key, and `JUSTUP_ALERT_MAX_DAILY`, how many alert mails may go out in a day: at least 2, and 6 when it is not given. That number and the 3 of the check that runs outside this host must fit into `signInMail.alertReserveDaily` of `runner.json`, and 31 times as many into `alertReserveMonthly`. |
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
