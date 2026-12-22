---
summary: systemd units that run the job ingest every hour.
read_when: Installing or changing the ingest schedule, its limits or its network access.
---

# Ingest units

| File | Role |
| --- | --- |
| `justup-ingest.service` | One run of `server/ingest.mjs` ([job data](../../docs/job-data.md)) as user `justup-ingest`, in group `justup-preview-state` so it can write the shared database. Oneshot, at most 45 minutes (the run ends itself at its 40-minute deadline), 512 MiB, half a core at `Nice=10`. |
| `justup-ingest-accept-drop.service` | One run that [accepts a genuine drop](#accept-a-genuine-drop). |
| `justup-ingest.timer` | Starts the service 5 minutes after boot and then 1 hour after the previous run ended, so runs never overlap. |

The service reads the application from `/srv/justup_preview/current/app`, runs its bundled Node and writes
`/srv/justup_preview/state/preview.sqlite` in shared-state mode. Its `JUSTUP_INGEST_*` settings
come from `/srv/justup_preview/current/config/ingest.env`, which every [deployment](../host/README.md#deploy) brings, if
only with a comment. Without that file systemd does not start it. It runs in
`justup-preview.slice`. The [host files](../host/README.md) define the slice, the `justup-ingest` user and the
`justup-preview-state` group that owns the database directory.

A run stages the sweep in a temporary SQLite file in the unit's private `/var/tmp`, which is on the Justup volume.
It needs about 1.1 KB per posting there, plus the descriptions fetched by the run.

It may reach public addresses and the local DNS stub `127.0.0.53` only: other loopback, link-local and private
ranges are denied, so it cannot reach the API, the runner or other hosts on the private network. System calls are
limited to `@system-service`, and it cannot create namespaces or see other processes. It needs outbound HTTPS to the three source hosts. Its
output goes to the `justup` [log namespace](../host/README.md#logs); a failed run leaves the unit failed until the next one.

## Accept a genuine drop

A run fails with `sweep_incomplete` when more than 20% of the listed postings are missing from the source's answer
([incomplete answers](../../docs/job-data.md#incomplete-answers)). First check that the source really holds that many
fewer postings, for example after a long outage of the ingest or a planned removal of boards. Then send this request,
which is refused unless the last run ended this way:

```sh
ssh justup-deploy@<host> accept-drop justup-ingest justup-ingest
```

It starts `justup-ingest-accept-drop.service`, which equals the ingest unit except for the flag `--accept-drop`, waits for
a run in progress, and has no timer. `logs ingest` shows how the run ended.

If the log line of the refused run shows mostly `redated` postings, do not use the flag: the source changed their first
observation, and the flag would hide them for up to 16 days instead of relisting them.

The flag applies to that run only. Do not add it to the hourly unit.
