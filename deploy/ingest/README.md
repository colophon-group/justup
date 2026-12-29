---
summary: systemd units that run the job ingest every hour.
read_when: Installing or changing the ingest schedule, its limits or its network access.
---

# Ingest units

| File | Role |
| --- | --- |
| `justup-ingest.service` | One run of `server/ingest.mjs` ([job data](../../docs/job-data.md)) as user `justup-ingest`, in group `justup-preview-state` so it can write the shared database. Oneshot, 512 MiB. It waits up to 45 minutes for a [backup](../host/README.md#backups) that is running, and then runs at most 60: it sends [no request after 50](../../docs/job-data.md#deadline), and the rest is for the writes. It gets CPU time after the API and the runner, and at most 40% of a core. |
| `justup-ingest-accept-drop@<postings>.service` | One run that [accepts a genuine drop](#accept-a-genuine-drop). |
| `justup-ingest.timer` | Starts the service at minute 30 of every hour. A start that finds a run still going is skipped, which is not a failure. A deployment, which stops a run, starts none. |

The service reads the application from `/srv/justup_preview/current/app`, runs its bundled Node and writes
`/srv/justup_preview/state/preview.sqlite` in shared-state mode. Its `JUSTUP_INGEST_*` settings
come from `/srv/justup_preview/current/config/ingest.env`, which every [deployment](../host/README.md#deploy) brings, if
only with a comment. Without that file systemd does not start it. It runs in
`justup-preview-background.slice`, together with the backup. The [host files](../host/README.md) define the slice, the `justup-ingest` user and the
`justup-preview-state` group that owns the database directory.

A run stages the sweep in a temporary SQLite file in the unit's private `/var/tmp`, which is on the Justup volume.
It needs about 1.7 KB per posting there: 0.6 GB for 367,000 postings and 1 GB for the maximum of 600,000. The
[backup](../host/README.md#backups) keeps 1 GiB free for it.

It may reach public addresses and the local DNS stub `127.0.0.53` only: other loopback, link-local and private
ranges are denied, so it cannot reach the API, the runner or other hosts on the private network. System calls are
limited to `@system-service`, and it cannot create namespaces or see other processes. It needs outbound HTTPS to the two source hosts. Its
output goes to the `justup` [log namespace](../host/README.md#logs); a failed run leaves the unit failed until the next one.

## Start the first run

A new installation has no listings, and its first run reads the whole source: about 1,500 requests in about half an hour.
It writes the whole window in many [short steps](../../docs/job-data.md#staging-and-writing), and nothing is served until it has ended. If it stops
in the middle, start it again: it writes the rest.
The timer therefore stays off until root starts it, after the first deployment:

```sh
justup-deploy start-ingest
journalctl --namespace=justup -u justup-ingest.service -o cat -f | cat -v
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

It starts `justup-ingest-accept-drop@<postings>.service`, which equals the ingest unit except for `--accept-drop`, waits for
a run in progress, and has no timer. `<postings>` is the number that may go, which `justup-deploy` takes from the `refused` part
of that log line: the larger of `missing + redated` and `expected - distinct + redated`, plus `closedBefore`, which runs that ended early have
already closed. It does not count as lost; a larger loss is refused by the same two rules, so the run does not accept a source that answers
with much less by then. The number holds for this run only, however it ends. `logs ingest` shows how it ended.

If it ends early, wait for the next hourly run. That run completes it when the whole loss is within the two limits. Otherwise it is
refused: then send the request again with the numbers of that refusal.

No number helps when `refused` shows many `malformed` postings, or `distinct` far below the `found` of the line: then the answer itself was unusable or
cut short. Wait for the next run, or see [when the source changes a field](#when-the-source-changes-a-field).

## When the database is nearly full

`/health` shows `storage: {ok: false}` from 1.5 GiB in use, and the [operator mail](../host/README.md#operator-mail) tells it. From 1.75 GiB the run fails with `storage_reserved`: it adds nothing more, so that readers can still
sign in. Old and closed postings still go, and no new or changed ones come in. Listings pause 24 hours after the source's last change. Raising the ceiling (`MAX_PAGES` in `server/store.mjs`) needs a
release and room on the volume.

## When the source changes a field

In the cases below the flag does not help, and every hourly run fails in the same way until the cause is gone. The
site keeps the listings of the last successful run. It pauses them 24 hours after the source's last change that this run
read ([freshness](../../docs/job-data.md#freshness)), so that is the time there is. No listing is lost: the first
successful run brings the site back. Ask the maintainers of Jobseek whether the change was meant. If it was not, they
undo it, and nothing has to be done here.

### `source_field_changed`

Many hits have a value of another type, or location lists of different lengths. `fields` in the log line names the field:
`{"seniority_id":{"type":41800}}`. If the change stays, correct the field in `server/source-contract.mjs`, the code in
`server/ingest.mjs` that reads it, and `server/fixtures/source-documents.json`, then release.

### `source_field_missing`

A field is gone; `fields` names it with `missing`. If it stays away, remove it from the same three files, or read the one
that replaces it, then release. Taking an optional field out also takes its value from the stored postings.

### `sweep_incomplete`, mostly `redated`

`refused` in the log line counts more `redated` than `missing` postings: the source changed when it first saw them. The
flag would hide these postings for up to 16 days instead of listing them again, and `accept-drop` refuses it. Jobseek has to restore the dates. If it
cannot, how to import the new ones needs a decision and a release.

### `sweep_incomplete`, mostly `malformed`

`refused` counts many `malformed` hits, but no field stands out enough for a code of its own. The flag does not help;
`fields` shows the counts per field to ask the maintainers of Jobseek about.
