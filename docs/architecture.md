---
summary: How the Justup code is organised, which processes run, and how a job and a search flow through them.
read_when: You need a first picture of the code before changing a feature.
---

# Architecture

## Stack

- **Web:** React 19 and strict TypeScript, built by Vite. No router or state library; routing is in
  `web/src/app/useRoute.ts`.
- **Server:** plain Node 24 ES modules (`.mjs`) with built-in `node:http`, `node:crypto` and `node:sqlite`.
  No framework and no runtime npm packages.
- **Database:** one SQLite file. Schema epoch and migration live in `server/schema.mjs`
  ([schema](schema.md)).
- **Edge:** a Cloudflare Worker serves the compiled assets, renders public pages and forwards `/api/v1` to
  the API ([deploy/frontend](../deploy/frontend/README.md)).
- **Tooling:** Python 3 and Node scripts in `scripts/`.

## Directory map

| Path | Holds |
| --- | --- |
| `web/src/` | Browser app: `app/` layout and routes, `api/` validated client and SSE, `features/` (search, account, companies, news), `i18n/`, `public/` server rendering and Worker entry, `shared/`, `styles/`. See [web](../web/README.md). |
| `web/policies/` | Privacy and Usage notice content and their static generator. |
| `server/` | API, runner, model broker and domain modules, each with an adjacent `*.test.mjs`. Entry `main.mjs`, feature composition `composition.mjs`. See [server](../server/README.md). |
| `server/evals/` | Model evaluation cases and scoring ([evals](../server/evals/README.md)). |
| `server/model-schemas/` | JSON schemas for model output. |
| `scripts/` | CI selector, test runners, job importer, packaging and host tools ([scripts](../scripts/README.md)). |
| `deploy/frontend/` | Worker boundary and artifact checks. |
| `deploy/justup-preview/` | systemd units and runtime pins for a single Linux host ([host files](../deploy/justup-preview/README.md)). |
| `tests/browser/` | Playwright specs and API fixtures. |
| `tests/assembled/` | Runtime for browser journeys over the real API and SQLite ([assembled](../tests/assembled/README.md)). |

## Processes

```mermaid
flowchart LR
    source["Jobseek public search or feed batch"] --> importer["scripts/import-jobs.py"]
    importer --> snapshot["Private JSON snapshot"]
    snapshot --> store[(SQLite)]
    browser["Browser"] --> edge["Worker: assets, SSR, /api/v1 forwarding"]
    edge --> api["Node API"]
    api <--> store
    store <--> runner["Task runner"]
    runner -. "Unix socket" .-> broker["Model broker"]
    broker -.-> codex["Codex CLI"]
    runner -. optional .-> jev["JEV relevance model"]
    runner -. optional .-> email["Resend email"]
    runner -. optional .-> stripe["Stripe test mode"]
    stripe -. "signed webhook" .-> edge
```

| Process | Role |
| --- | --- |
| API (`server/main.mjs`) | Serves `/api/v1` on loopback port 8787: sessions, access checks, searches, companies, public reads and SSE ([API](api.md)). Holds no provider API keys, only the Stripe webhook signing secret for `POST /api/v1/billing/stripe/webhook`, and runs no inference. |
| Runner (`server/runner.mjs`, bootstrapped by `server/runner-adapter.mjs`) | Leases one task at a time from SQLite, rechecks the owner's access, calls the model broker or an optional provider, and commits the accepted result. |
| Model broker (`server/model-broker.mjs`) | Separate user with no database access. Runs the pinned Codex CLI for search interpretation and company lookup, under fixed tool and output budgets ([models](models.md)). Only the runner can reach its socket. |
| Worker (`deploy/frontend/worker.mjs`) | Serves static assets, server-renders public pages per language and forwards API requests with an ingress secret and the client address. |

All optional providers (JEV, Resend, Stripe) are off unless configured, and model features are off unless
`JUSTUP_SERVICES_ENABLED=true` and the broker reports a current attestation. A missing dependency shows as an
unavailable capability in `/session`, never as an empty result.

## How a job reaches a reader

1. `scripts/import-jobs.py` reads Jobseek's public search or a private feed batch and writes a bounded JSON
   snapshot ([job data](job-data.md)).
2. `node server/main.mjs --import snapshot.json` commits it into SQLite atomically as a new import
   generation.
3. The API applies freshness (14 days from first observation, verification within 24 hours) and access
   (visitors and limited accounts see 48 hours to 14 days) on every page read.

## How a search returns results

1. The browser submits the text. The API checks ownership and policy admission, records the search and a
   task, and returns `202` with the task.
2. The runner leases the task and sends the text, the prior configuration and the filter capabilities to the
   broker. The compiler validates the model output and allows one bounded repair.
3. The accepted configuration becomes a new search revision. Primary filters run over eligible postings;
   an optional residual condition is evaluated by JEV after them ([matching](matching.md)).
4. The browser reads result pages by revision and cursor, and receives later arrivals over SSE
   ([live results](live-results.md)).

Company requests use the same path: a known company resolves without a model call; an unknown one becomes
a lookup task whose candidate the user must confirm.

## Cross-cutting rules

- **Ownership** comes from the session or visitor cookie, never from a request body.
- **Mutations** require the exact allowed `Origin`, a CSRF token, bounded JSON and rate limits, checked
  centrally in `server/http.mjs`.
- **Tasks** are idempotent by request key, leased with time limits, and recover interrupted work without
  committing twice.
- **Private deletion** goes through one barrier that rotates a generation file so old backups cannot restore
  deleted rows ([server](../server/README.md#private-deletion-and-recovery)).
- **Processing admission** gates every private write and model call on reviewed policy metadata for the
  request language ([processing admission](processing-admission.md)).
