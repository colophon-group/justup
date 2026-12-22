---
summary: systemd units that run the job ingest every hour.
read_when: Installing or changing the ingest schedule, its limits or its network access.
---

# Ingest units

| File | Role |
| --- | --- |
| `justup-ingest.service` | One run of `server/ingest.mjs` ([job data](../../docs/job-data.md)) as user `justup-ingest`, in group `justup-preview-state` so it can write the shared database. Oneshot, at most 512 MiB; Node gets a small space for new objects (`--max-semi-space-size=4`), so that a sweep stays far below that. It waits up to 45 minutes for a [backup](../host/README.md#backups) that is running. The run asks the source for at most 50 minutes and ends itself after 55. It gets CPU time after the API and the runner, and at most 40% of a core. |
| `justup-ingest-accept-drop.service` | One run that [accepts a genuine drop](#accept-a-genuine-drop). |
| `justup-ingest.timer` | Starts the service at minute 30 of every hour. A run that is still going is not started twice, and a deployment, which stops a run, starts none. |

The service reads the application from `/srv/justup_preview/current/app`, runs its bundled Node and writes
`/srv/justup_preview/state/preview.sqlite` in shared-state mode. Its `JUSTUP_INGEST_*` settings
come from `/srv/justup_preview/current/config/ingest.env`, which every [deployment](../host/README.md#deploy) brings, if
only with a comment. Without that file systemd does not start it. It runs in
`justup-preview-background.slice`, together with the backup. The [host files](../host/README.md) define the slice, the `justup-ingest` user and the
`justup-preview-state` group that owns the database directory.

A run stages the sweep in a temporary SQLite file in the unit's private `/var/tmp`, which is on the Justup volume.
It needs about 1.7 KB per posting there: 0.6 GB for 367,000 postings and 1 GB for the maximum of 600,000. The [backup](../host/README.md#backups)
keeps 1 GiB free for it.

It may reach public addresses and the local DNS stub `127.0.0.53` only: other loopback, link-local and private
ranges are denied, so it cannot reach the API, the runner or other hosts on the private network. System calls are
limited to `@system-service`, and it cannot create namespaces or see other processes. It needs outbound HTTPS to the two source hosts. Its
output goes to the `justup` [log namespace](../host/README.md#logs); a failed run leaves the unit failed until the next one.

## Start the first run

A new installation has no listings, and its first run reads the whole source: about 1,500 requests in up to 50 minutes.
The timer therefore stays off until root starts it, after the first deployment:

```sh
justup-deploy start-ingest
journalctl --namespace=justup -u justup-ingest.service -o cat -f
```

The run is accepted when its last line says `"status":"succeeded"`. Do not deploy before that: a deployment stops the
run. From then on the timer runs, also after a deployment and a restart of the host.

## Accept a genuine drop

A run fails with `sweep_incomplete` when more than 20% of the listed postings are missing from the source's answer, or
when it finds 25% fewer than the last day leads to expect
([incomplete answers](../../docs/job-data.md#incomplete-answers)). First check that the source really holds that many
fewer postings, for example after a long outage of the ingest or a planned removal of boards. Then send
this request with the numbers `stored` and `received` of its log line. It is refused unless the last run ended with them:

```sh
ssh justup-deploy@<host> logs ingest 20
ssh justup-deploy@<host> accept-drop <stored> <received>
```

It starts `justup-ingest-accept-drop.service`, which equals the ingest unit except for `--accept-drop`, waits for
a run in progress, and has no timer. The run may lose as many postings as the refused one, by the larger of the two
counts, which `justup-deploy` writes to `/srv/justup_preview/accepted-drop.env` from its log line; a larger loss is refused by either rule. The
file is deleted when the run ends, also when it fails, and without it the unit does not start. When the source answers
with much less by then, the run is refused again. `logs ingest` shows how it ended.

The request is refused when the log line shows more `redated` than `missing` postings: the source changed their first
observation, and the flag would hide them for up to 16 days instead of relisting them.

The flag applies to that run only. Do not add it to the unit.
