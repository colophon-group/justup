---
summary: CI selection, test runners, the job importer, frontend artifact tools and host tools.
read_when: Changing CI, a test runner, the importer, packaging or a host script.
---

# Scripts

## CI and test runners

| Script | Does |
| --- | --- |
| `ci.py` | `run --event` checks a pull request (branch name, checklist, links, guidebook) and runs the suites its `IMPACT` map selects; `full` runs every suite; `selftest` tests the selector itself. See [development](../docs/development-process.md#how-ci-selects-suites). |
| `test-server.mjs` | Runs every `server/**/*.test.mjs`. |
| `test-web.mjs` | Runs `web/src/**/*.test.ts` with Node type stripping. |
| `test-deployment.mjs` | Runs `deploy/**/*.test.mjs` and `scripts/preview-*.test.mjs`. Needs `npm run build` first. |
| `test-python.py` | Discovers `scripts/test_*.py` and refuses an importer without its `test_import_jobs.py` contracts. |

Each runner logs its duration and the exact files it ran. Playwright serves the built `web/dist`, so a stale
dev server cannot satisfy a browser run.

## Job data

| Script | Does |
| --- | --- |
| `import-jobs.py` | Exports a bounded snapshot from Jobseek's public search or a private feed batch ([job data](../docs/job-data.md)). `--company-ids-file` pins 1–100 source companies. |
| `verify-feed-arrival.py` | Joins a browser observation with feed receipts and two import records to check one arrival interval offline. |
| `company-requests/setup.mjs` | Company setup queue and monitoring receipts ([handoff](company-requests/README.md)). |

## Frontend artifact

`frontend-prepare.mjs` builds an exact committed snapshot in a credential-free temporary directory and
retains the compiled assets and Worker. `frontend-configure.mjs` verifies a retained artifact and writes its
runtime routing configuration. `frontend-smoke.mjs` runs bounded read-only checks against a deployed URL.
See [deploy/frontend](../deploy/frontend/README.md).

## Host tools

The `preview-*` scripts package and operate the server runtime on a single Linux host with the units in
[deploy/justup-preview](../deploy/justup-preview/README.md):

| Script | Does |
| --- | --- |
| `preview-artifact.py` | Builds the immutable backend artifact (server files, pinned Node and Codex) from an exact commit. |
| `preview-host.py` | Plans, installs, stages, switches and guards the host layout; installs weekly coverage artifacts. |
| `preview-run.py`, `preview-queue-run.py`, `preview-model-run.py` | Launch the API, runner and model broker with validated `JUSTUP_*` configuration. |
| `preview-recovery.py` | Deletion-safe SQLite backups, backup status, forward migration and restore preparation ([schema](../docs/schema.md)). |
| `preview-feed.py` | Receives and imports private feed batches and returns durable receipts. |
| `preview-verify.py` | Checks a running candidate's identity, readiness and served policy pages. |
| `preview-failure-drill.py` | Records before/after state for a service crash or safety stop; never injects a failure. |

Their offline tests run in the deployment suite: `PYTHONDONTWRITEBYTECODE=1 python3 scripts/preview-operations.test.py`.

## Other

- `account-test-journey.mjs`: one disposable account through verification, activation and deletion over HTTP
  ([account verification](../docs/account-verification.md)).
- `luna-qualification-review.mjs`: reviewer tool for sealed model answers ([evals](../server/evals/README.md)).
- `justup-incident-watch.py`: local read-only incident poller; tested by `test_incident_watch.py`.
- `hiring-wire/`: [Hiring Wire tools](hiring-wire/README.md).
