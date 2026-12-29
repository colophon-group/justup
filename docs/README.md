---
summary: Index of every Justup guide.
read_when: You want the guide that owns a topic.
---

# Guidebook

Start with the [product](product.md) and the [architecture](architecture.md). Directory READMEs describe the
code in their directory: [web](../web/README.md), [server](../server/README.md),
[scripts](../scripts/README.md), [browser test runtime](../tests/assembled/README.md),
[release build](../deploy/release/README.md), [host](../deploy/host/README.md) and its
[settings](../deploy/host/settings.md),
[frontend boundary](../deploy/frontend/README.md),
[outside check](../deploy/outside-check/README.md), [ingest units](../deploy/ingest/README.md) and
[Stripe catalogue](../deploy/stripe/README.md).

## Overview

| Guide | Covers |
| --- | --- |
| [Product](product.md) | What Justup does and the rules every result follows. |
| [Architecture](architecture.md) | Code layout, processes, and how a job and a search flow through them. |
| [Development](development-process.md) | Branches, issues, the PR checklist, tests, docs and CI selection. |

## Features

| Guide | Covers |
| --- | --- |
| [API](api.md) | HTTP rules, routes and response shapes. |
| [Accounts](auth.md) | Email-code sign-in, accounts, sessions, code limits and deletion. |
| [Account billing](account-billing.md) | Stripe test-mode checkout and paid-access reconciliation. |
| [Processing admission](processing-admission.md) | Policy approval per language and the shared processing gate. |
| [Visitor search](visitor-search.md) | Signed-out searches, hidden-match counts and sign-in handoff. |
| [Reading preferences](reading-preferences.md) | Follows, posting-language options and interface language. |
| [Live results](live-results.md) | Server-Sent Events for result arrivals and reconnects. |
| [Motion](motion-design.md) | Result reveal, new-row marking and reduced motion. |
| [Model tasks](models.md) | The Claude adapter for search and Hiring Wire, the Claude Code harness for company lookup, and their spend limits. |
| [Residual matching](matching.md) | The JEV filter that runs after ordinary filters. |
| [Job data](job-data.md) | The hourly job ingest from Jobseek and when jobs are shown. |
| [Places](places.md) | The table of countries, regions, cities and metro areas, and how a place name is understood. |
| [Source coverage](source-coverage.md) | Approved career-page links from coverage snapshots. |
| [Company reports](company-hiring-reports.md) | Public company hiring reports and samples. |
| [Product records](product-records.md) | Private journey metadata and reviewed evaluation cases. |
| [Schema](schema.md) | Database epoch and restore preparation. |
| [Hiring Wire](hiring-wire.md) | Weekly company news editions. |
| [Hiring Wire integration](hiring-wire-integration.md) | Wire through the API and shared runner. |
