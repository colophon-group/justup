---
summary: systemd units and runtime pins for running the server on a single Linux ARM64 host.
read_when: Changing a unit, a resource limit or the pinned Node and Codex runtimes.
---

# Host files

These files describe how the server runs on one Linux ARM64 host. They are installed by
`scripts/preview-host.py` from an immutable artifact built by `scripts/preview-artifact.py`
([scripts](../../scripts/README.md)). Nothing here provisions a machine or supplies credentials.

| File | Role |
| --- | --- |
| `justup-preview.slice` | Caps the whole runtime: half a CPU, low CPU weight, 1 GiB memory, no swap, 96 tasks. Every service runs inside it. |
| `srv-justup_preview.mount` | A 2 GiB loop filesystem that bounds application files, data, backups and logs. |
| `justup-preview-api.service` | The Node API as a dedicated user, loopback port 8787, loopback networking only, read-only application files. |
| `justup-preview-runner.service` | The task runner under its own user; the only client of the model socket. |
| `justup-preview-model.socket`, `justup-preview-model.service` | The model broker under its own user with no database access, started by socket activation on FD 3. |
| `justup-preview-feed.socket`, `justup-preview-feed@.service` | Per-connection receiver for private job feed batches. |
| `justup-preview-backup.service`, `.timer` | Daily deletion-safe SQLite backup at 03:00 UTC; installed inactive. |
| `justup-preview-guard.service`, `.timer` | Minute guard that stops the units when quota or filesystem checks fail. |
| `runtime.json` | Official Node 24.22.2 and Codex 0.159.2 Linux ARM64 archives with integrity pins. |
| `codex-LICENSE` | Licence of the bundled Codex CLI. |

The API, runner and broker each run as a separate user. Only the API and runner share the SQLite state group;
the broker sees only its own invocation directories. Launchers accept only `JUSTUP_*` configuration and
check the database epoch against the artifact before starting.

The offline tests run with `PYTHONDONTWRITEBYTECODE=1 python3 scripts/preview-operations.test.py` and in the
deployment suite.
