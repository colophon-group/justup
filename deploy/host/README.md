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
| `justup-preview.slice` | The shared limits, inside `justup.slice`, which holds the CPU and IO weights | |
| `srv-justup_preview.mount` | The volume image `/var/lib/justup-preview.disk` | |

The services start only when a release is active. A service that keeps failing is retried after growing delays, up
to ten minutes; a deployment or rollback starts it at once.

Every service has its own user (`justup.sysusers.conf`) without capabilities, and cannot see home directories,
Docker or mounted volumes. No unit runs a backup.

Temporary files stay off the root disk: `/tmp` is a small in-memory file system and `/var/tmp`, where SQLite
writes, is a directory on the volume.

## Logs

The services log to the journal namespace `justup` (`justup.journald.conf`), apart from the host's journal and
limited to 128 MB on the root disk. Files rotate daily and are deleted once their first entry is six days old, so
entries go within the seven days the privacy notice names. A deployment is refused when that file differs, is
overridden, or older entries remain. Read the logs as root with `journalctl --namespace=justup`.

## justup-deploy

`justup-deploy` is the only program that changes the installation. It refuses every service and path that is not
Justup's own, and units that name another service. The login `justup-deploy` may run it through `sudo` without
arguments; it reads one request from `SSH_ORIGINAL_COMMAND`:

| Request | Does |
| --- | --- |
| `deploy <build-id>` | Reads `config/` and `justup-release.tar.gz` from standard input, checks every file, switches `current` and restarts Justup's services. |
| `rollback` | Activates the previous release with the configuration it was deployed with. |
| `open <build-id>` | Opens sign-in and search of the running release after new notices ([steps](#new-notices)). |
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

2. Copy the [archive](#get-the-release) to the host and compare it with the `archiveSha256` in the summary of the run
   that built it. Go on only when `sha256sum` prints `OK`: the next step runs a program from the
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

## Configuration

A deployment brings its configuration in a private `config/` directory. `config.mjs` writes it on the operator's
machine from the environment, for one extracted release:

```sh
(umask 022 && mkdir release && tar -xzf justup-release.tar.gz -C release)
node deploy/host/config.mjs write release <private-directory>/config
```

1. Check out the commit of the release: the settings list and the checks come from the checkout.
2. Read the privacy and usage notices in `release/web/assets/` in all languages. When their text is approved, set
   `JUSTUP_NOTICES_SHA256` to the `noticesSha256` the [release build](../release/README.md) printed. Between
   releases it changes only when a notice does.
3. Set the other settings of the [settings list](settings.md) in an otherwise clean environment, by a secret manager:
   a key left in the shell by other work would be taken too. Do not write a secret into a command. Every switch has
   to be stated, also when it is `false`.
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

| File | Read by |
| --- | --- |
| `api.env` | The API; `justup-deploy` reads the origin, the ingress secret and the approved notices. |
| `runner.env`, `runner.json` | The runner. |
| `tunnel.env` | The tunnel connector. |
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
Do not build a release on a machine that holds the deployment key: the build runs the code of npm packages.

```sh
gh run list --workflow release-build.yml --event push --branch main --commit <commit>
gh run view <run-id> --web
gh run download <run-id> --name justup-release --dir <new-directory>
shasum -a 256 <new-directory>/justup-release.tar.gz
```

The run has to be green, and `sourceSha` in its summary has to be the commit you want. The checksum has to be the
`archiveSha256` there, and `buildId` is the build ID to deploy. The host checks every file against it, and refuses a
release built from a commit that is not on `main`.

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
2. Deploy the release. The host keeps sign-in and search of a first release closed.
3. Open it as after [new notices](#new-notices): deploy the site, compare what it serves, send `open`.

The proof covers the notices in the release. The site serves them from its own [deployment](../frontend/README.md), so
deploy the same release there.

## New notices

The site and the host are deployed one after the other. So that nobody is admitted under notices they cannot read, a
release starts with sign-in and search closed when it is the first, when its notices differ from those of the last good
release, or when that one was closed. Only `open` opens them: a deployment or rollback never does. `deploy`, `rollback`
and `status` report `"open": true` or `false`. With unchanged notices an open site stays open, and there is nothing to
do. While `JUSTUP_POLICIES_REVIEWED` is `false`, `open` is refused. To open:

1. Deploy the [site](../frontend/README.md) from the same release, and run
   `node deploy/frontend/site.mjs smoke release <build-id> closed`.
2. Compare what the site serves with the release. The command reads both notices in all languages from the public
   origin and names each one that is missing or has another text:

   ```sh
   node deploy/frontend/site.mjs notices release <build-id>
   ```

3. Only when it succeeds, send the request it prints. The API restarts and sign-in and search open:

   ```sh
   ssh justup-deploy@<host> open <build-id>
   ```

4. Run `node deploy/frontend/site.mjs smoke release <build-id> open`.

A rollback past a [move of the site](../frontend/README.md#moving-the-site) brings the old address back, and
every change is then refused. Go forward with a new release instead.

A rollback has the same steps: `rollback` on the host, `site.mjs rollback <version-id>`, the comparison with the
older extracted release, and `open` with its build ID. The host cannot see whether the comparison was run. An
activation that fails returns to the release before it as that was, open or closed. When an activation was cut off,
`open` is refused until a deployment or rollback is through; if the cut-off release was closed, the next one is too.

`host.test.mjs` checks the units, with `systemd-analyze` where it exists, and runs `test_justup_deploy.py`
against a temporary root.
