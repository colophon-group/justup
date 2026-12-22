---
summary: systemd units that run the job ingest every hour.
read_when: Installing or changing the ingest schedule, its limits or its network access.
---

# Ingest units

| File | Role |
| --- | --- |
| `justup-ingest.service` | One run of `server/ingest.mjs` ([job data](../../docs/job-data.md)) as user `justup-ingest`, in group `justup-preview-state` so it can write the shared database. Oneshot, at most 60 minutes (the run ends itself at its [55-minute deadline](../../docs/job-data.md#deadline)), 256 MiB, half a core at `Nice=10`. |
| `justup-ingest.timer` | Starts the service at minute 30 of every hour. A start that finds a run still going is skipped, which is not a failure. |

The service reads the application from `/srv/justup_preview/current/app`, runs its bundled Node and writes
`/srv/justup_preview/state/preview.sqlite` in shared-state mode. Its `JUSTUP_INGEST_*` settings
come from `/srv/justup_preview/current/config/ingest.env`, which every [deployment](../host/README.md#deploy) brings, if
only with a comment. Without that file systemd does not start it. It runs in
`justup-preview.slice`. The [host files](../host/README.md) define the slice, the `justup-ingest` user and the
`justup-preview-state` group that owns the database directory.

A run stages the sweep in a temporary SQLite file in the unit's private `/var/tmp`, which is on the Justup volume.
It needs about 1.7 KB per posting there: 0.6 GB for 367,000 postings and 1 GB for the maximum of 600,000.

It may reach public addresses and the local DNS stub `127.0.0.53` only: other loopback, link-local and private
ranges are denied, so it cannot reach the API, the runner or other hosts on the private network. System calls are
limited to `@system-service`, and it cannot create namespaces or see other processes. It needs outbound HTTPS to the two source hosts. Its
output goes to the `justup` [log namespace](../host/README.md#logs); a failed run leaves the unit failed until the next one.

## First run

Run the service once before the site opens: `sudo systemctl start justup-ingest.service`. The first run of an empty
store writes the whole window in one transaction and holds the write lock for several seconds. The API and the runner
wait at most 5 seconds for that lock, so a write of theirs could fail meanwhile. Later runs write only what changed.

## Accept a genuine drop

A run fails with `sweep_incomplete` when more than 20% of the listed postings are missing from the source's answer, or
when it finds 30% fewer than the most any run listed within a day
([incomplete answers](../../docs/job-data.md#incomplete-answers)). First check that the source really holds that many
fewer postings, for example after a long outage of the ingest or a planned removal of boards. Then run the ingest once
with the unit's identity and limits and the flag:

```sh
sudo systemd-run --wait --pipe --uid=justup-ingest --gid=justup-ingest --slice=justup-preview.slice \
  -p SupplementaryGroups=justup-preview-state -p UMask=0007 -p MemoryMax=256M -p CPUQuota=50% -p BindPaths=/srv/justup_preview/tmp/ingest:/var/tmp \
  -p WorkingDirectory=/srv/justup_preview/current/app -p EnvironmentFile=/srv/justup_preview/current/config/ingest.env \
  -E JUSTUP_DB_PATH=/srv/justup_preview/state/preview.sqlite -E JUSTUP_SHARED_STATE=true \
  /srv/justup_preview/current/runtime/bin/node --max-semi-space-size=4 server/ingest.mjs --accept-drop
```

If the log line of the refused run shows mostly `redated` postings, do not use the flag: the source changed their first
observation, and the flag would hide them for up to 16 days instead of relisting them.

The flag applies to that run only. Do not add it to the unit.
