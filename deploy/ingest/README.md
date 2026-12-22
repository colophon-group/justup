---
summary: systemd units that run the job ingest every hour.
read_when: Installing or changing the ingest schedule, its limits or its network access.
---

# Ingest units

| File | Role |
| --- | --- |
| `justup-ingest.service` | One run of `server/ingest.mjs` ([job data](../../docs/job-data.md)) as user `justup-ingest`, in group `justup-preview-state` so it can write the shared database. Oneshot, at most 45 minutes (the run ends itself at its 40-minute deadline), 512 MiB, half a core at `Nice=10`. |
| `justup-ingest.timer` | Starts the service 5 minutes after boot and then 1 hour after the previous run ended, so runs never overlap. |

The service reads the application from `/srv/justup_preview/current/app`, runs its bundled Node and writes
`/srv/justup_preview/state/preview.sqlite` in shared-state mode. Optional `JUSTUP_INGEST_*` and
`JUSTUP_DB_PATH` overrides go in `/srv/justup_preview/config/ingest.env`. It runs in `justup-preview.slice`. The
host provides the slice, the `justup-ingest` user and the `justup-preview-state` group that owns the database
directory; this repository does not install them.

A run stages the sweep in a temporary SQLite file in the unit's private `/var/tmp`, on the host's root file system
rather than in the state directory. It needs about 1.1 KB per posting there, plus the descriptions fetched by the run.

It may reach public addresses and the local DNS stub `127.0.0.53` only: other loopback, link-local and private
ranges are denied, so it cannot reach the API, the runner or other hosts on the private network. System calls are
limited to `@system-service`, and it cannot create namespaces or see other processes. It needs outbound HTTPS to the three source hosts. Its
output goes to the journal; a failed run leaves the unit failed until the next one.
