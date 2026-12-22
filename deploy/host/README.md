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
| `justup-preview.slice` | The shared limits | |
| `srv-justup_preview.mount` | The volume image `/var/lib/justup-preview.disk` | |

Every service has its own user (`justup.sysusers.conf`) without capabilities, and cannot see home directories,
Docker or mounted volumes. No unit runs the company research broker, a backup or the JEV qualification command.

## justup-deploy

`justup-deploy` is the only program that changes the installation. It refuses every service and path that is not
Justup's own, and units that name another service. The login `justup-deploy` may run it through `sudo` without
arguments; it reads one request from `SSH_ORIGINAL_COMMAND`:

| Request | Does |
| --- | --- |
| `deploy <build-id>` | Reads `config/` and `justup-release.tar.gz` from standard input, checks every file, switches `current` and restarts Justup's services. |
| `rollback` | Activates the previous release with the configuration it was deployed with. |
| `status` | Prints the releases, unit states and free disk. |

A deployment is refused when the root disk has less than 5 GB free, the volume is not mounted or lacks room, or
the units differ from the installed ones. A release is healthy when `/api/v1/version` reports its commit and
build ID, the runner is ready and the services are active, within 90 seconds. Otherwise the release before it
runs again; without one, Justup is stopped. The database is not part of a rollback.

Two releases stay on the volume. When there is no room for the new one beside both, the older is deleted first.

## Install as root

Installing puts the units, users, login rule and `justup-deploy` in place and starts only the volume. It refuses
to run beside units of another Justup installation. Repeat steps 2 and 3 when units or host files change.

1. Create the volume image once:

   ```sh
   fallocate -l 2G /var/lib/justup-preview.disk
   chmod 600 /var/lib/justup-preview.disk
   mkfs.ext4 -q /var/lib/justup-preview.disk
   ```

2. Extract a [release](../release/README.md) into a new directory that only root can write, under `umask 022`.
3. Run its installer with the build ID:

   ```sh
   python3 -I <release>/host/justup-deploy install <release> <build-id>
   ```

4. Give the deployment key one forced command, in `/home/justup-deploy/.ssh/authorized_keys`. Root owns the
   file and its directories; `justup-deploy` can read them.

   ```text
   restrict,command="sudo -n /usr/local/sbin/justup-deploy" ssh-ed25519 <public key>
   ```

## Deploy

Put these files in a private `config/` directory beside `justup-release.tar.gz`:

| File | Holds |
| --- | --- |
| `api.env` | API settings ([server](../../server/README.md)), including `JUSTUP_TRUSTED_INGRESS_SECRET`. |
| `runner.env` | Provider keys and limits of the runner. |
| `runner.json` | The runner configuration. `dbPath` is `/srv/justup_preview/state/preview.sqlite` and `sharedState` is `true`. |
| `tunnel.env` | `TUNNEL_TOKEN`, the connector token of the tunnel. |
| `ingest.env` | Optional `JUSTUP_INGEST_*` settings. |

The build identity is not a setting; `justup-deploy` takes it from the release. Configuration goes first in the
stream:

```sh
COPYFILE_DISABLE=1 tar -cf - config justup-release.tar.gz | ssh justup-deploy@<host> deploy <build-id>
ssh justup-deploy@<host> status
ssh justup-deploy@<host> rollback
```

`host.test.mjs` checks the units, with `systemd-analyze` where it exists, and runs `test_justup_deploy.py`
against a temporary root.
