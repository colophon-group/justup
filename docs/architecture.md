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
- **Database:** one SQLite file. The schema epoch lives in `server/schema.mjs` ([schema](schema.md)).
- **Edge:** a Cloudflare Worker serves the compiled assets, renders public pages and forwards `/api/v1` to
  the API ([deploy/frontend](../deploy/frontend/README.md)).
- **Tooling:** Python 3 and Node scripts in `scripts/`.

## Directory map

| Path | Holds |
| --- | --- |
| `web/src/` | Browser app: `app/` layout and routes, `api/` validated client and SSE, `features/` (search, account, companies, news), `i18n/`, `public/` server rendering and Worker entry, `shared/`, `styles/`. See [web](../web/README.md). |
| `web/policies/` | Privacy and Terms notice content and their static generator. |
| `server/` | API, runner, model adapters and domain modules, each with an adjacent `*.test.mjs`. Entry `main.mjs`, feature composition `composition.mjs`. See [server](../server/README.md). |
| `server/data/` | The table of places, the list kept by hand beside it, and the ordinary words that are also places ([places](places.md)). |
| `shared/` | Modules that both the server and the browser import ([shared modules](../shared/README.md)). |
| `server/evals/` | Model evaluation cases and scoring ([evals](../server/evals/README.md)). |
| `server/model-schemas/` | JSON schemas for model output. |
| `scripts/` | CI selector, test runners, frontend artifact tools ([scripts](../scripts/README.md)). |
| `deploy/release/` | Release build, its format and the pinned runtimes ([release](../deploy/release/README.md)). |
| `deploy/host/` | systemd units, service users and the deployment command ([host](../deploy/host/README.md)). |
| `deploy/frontend/` | Worker boundary and artifact checks. |
| `deploy/outside-check/` | Scheduled Worker that mails the operator when the site fails ([outside check](../deploy/outside-check/README.md)). |
| `deploy/ingest/` | systemd service and hourly timer for the job ingest ([units](../deploy/ingest/README.md)). |
| `deploy/stripe/` | Command that compares a Stripe account with the billing catalogue and creates what is missing ([Stripe catalogue](../deploy/stripe/README.md)). |
| `tests/browser/` | Playwright specs and API fixtures. |
| `tests/assembled/` | Runtime for browser journeys over the real API and SQLite ([assembled](../tests/assembled/README.md)). |

## Processes

```mermaid
flowchart LR
    source["Jobseek public search and descriptions"] --> ingest["Ingest (hourly timer)"]
    ingest --> store[(SQLite)]
    browser["Browser"] --> edge["Worker: assets, SSR, /api/v1 forwarding"]
    edge --> api["Node API"]
    api <--> store
    store <--> runner["Task runner"]
    runner -. optional .-> claude["Claude API"]
    runner -. "child process" .-> claudecode["Claude Code (company research)"]
    claudecode -.-> claude
    runner -. "evidence fetch" .-> sites["Official company websites"]
    runner -. optional .-> jev["JEV relevance model"]
    runner -. optional .-> email["Resend email"]
    runner -. optional .-> stripe["Stripe test mode"]
    stripe -. "signed webhook" .-> edge
```

| Process | Role |
| --- | --- |
| Ingest (`server/ingest.mjs`) | Run hourly by a systemd timer. Sweeps Jobseek's public search for the 14-day window, records closures and writes the differences in short steps ([job data](job-data.md)). |
| API (`server/main.mjs`) | Serves `/api/v1` on a loopback address, port 8787: sessions, access checks, searches, companies, public reads and SSE ([API](api.md)). Holds no provider API keys, only the Stripe webhook signing secret for `POST /api/v1/billing/stripe/webhook`, and runs no inference. |
| Runner (`server/runner.mjs`, bootstrapped by `server/runner-adapter.mjs`) | Leases up to three tasks at a time from SQLite across separate reader, background and billing places, rechecks the owner's access, calls the Claude API (search, Hiring Wire), reads job descriptions for the AI filter, calls Claude Code (company research) or an optional provider, and commits the accepted result. A started company lookup finishes without preemption; Hiring Wire shares the background place with company research and yields when company research waits, returning to the queue without using an attempt. It alone holds the provider keys ([models](models.md)). |
| Claude Code (`server/harness-claude-code.mjs`) | A child process of the runner, started per company research stage with a fresh home and an empty read-only working directory. It may search the web; it never fetches pages. The runner fetches official pages itself ([models](models.md#resolve-a-company)). |
| Worker (`deploy/frontend/worker.mjs`) | Serves static assets, server-renders public pages per language and forwards API requests with an ingress secret and the client address. |

All optional providers (Claude, JEV, Resend, Stripe) are off unless configured. Search and Hiring Wire need
`JUSTUP_SERVICES_ENABLED=true` and a configured Claude client within its spend limits; company lookup needs
a configured Claude Code binary and the same key and limits. A missing dependency shows as an
unavailable capability in `/session`, never as an empty result.

The local run (`npm run local`, [README](../README.md#run-it-locally)) composes the same API and runner in
one process from `server/local-runtime.mjs`, with a Vite dev server in place of the Worker. It builds its
configuration in code, so it reads no environment variable and no provider key, and it turns services on
without any provider. The runner receives its providers from the caller instead of its configuration:

- the fake model client of `server/model-fake.mjs` for search and Hiring Wire, answering with the canned
  interpreter of `server/local-providers.mjs` behind the real Claude adapter and spend ledger;
- fake company research from `server/harness-fake.mjs` in place of Claude Code: a fake harness whose
  discovery finds the typed name on an `example.com` host and an evidence fetcher that serves that host a
  page naming the company, so every request resolves through the real resolution checks and spend ledger;
- the fake JEV client of `server/jev-fake.mjs` for the AI filter, behind the ordinary spend ledger;
- a mail client that prints sign-in and deletion codes to the console in place of Resend.

Billing is off: there is no Stripe configuration, and the seeded paid account's month is a billing event
written to the entitlement ledger. The deployed runner cannot select these stand-ins: its configuration
accepts only the live Claude, Claude Code and JEV clients and requires the Resend key, and the deployed API requires the ingress
secret. `server/local-seed.mjs` fills the local store with synthetic data through the import, Wire
publication and HTTP API.

## How a job reaches a reader

1. Every hour the ingest sweeps Jobseek's public search for postings first seen in the last 14 days, looks up
   open postings the sweep missed and commits the run in one SQLite transaction ([job data](job-data.md)).
2. The API shows a posting while it is active, unreserved, first seen within 14 days and returned by the last
   successful run. From 3 hours after the source's last change in that run nothing is called live or new, and from 24 hours results pause
   ([freshness](job-data.md#freshness)). Access applies on every page read: visitors and limited accounts see 48 hours to 14 days.

## How a search returns results

1. The browser submits the text. The API checks ownership and policy admission, records the search and a
   task, and returns `202` with the task.
2. The runner leases the task and sends the text, the prior configuration and the filter capabilities to
   Claude through `server/anthropic.mjs` ([models](models.md)). The compiler validates the model output and
   allows one bounded repair.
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
- **Account data deletion** records each requested deletion in a journal outside the database, and preparing a
  restored backup repeats them ([server](../server/README.md#private-deletion-and-recovery)).
- **Processing admission** gates every private write and model call on reviewed policy metadata for the
  request language ([processing admission](processing-admission.md)).
