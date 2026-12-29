---
summary: CI selection, test runners, company setup tools and frontend artifact tools.
read_when: Changing CI, a test runner, company setup tooling or frontend packaging.
---

# Scripts

## CI and test runners

| Script | Does |
| --- | --- |
| `ci.py` | `plan` checks a pull request (branch name, links, guidebook) and selects jobs from its `IMPACT` map; `job` runs one of them; `decide` accepts or rejects the results; `text` checks the pull request checklist; `full` runs every suite; `selftest` tests the selector itself. See [development](../docs/development-process.md#how-ci-selects-suites). |
| `test-node.mjs` | Runs the named Node test files; the three suites below start through it. |
| `stay-local.mjs` | Loaded into every test process, refuses connections and name lookups to other machines. `stay-local-proof.mjs` is what each suite checks to show it. See [development](../docs/development-process.md#tests-stay-local). |
| `test-server.mjs` | Runs every `server/**/*.test.mjs`. |
| `test-web.mjs` | Runs `web/src/**/*.test.ts` with Node type stripping. |
| `test-deployment.mjs` | Runs `deploy/**/*.test.mjs`. Needs `npm run build` first. |

Each runner logs its duration and the exact files it ran. Playwright serves the built `web/dist`, so a stale
dev server cannot satisfy a browser run.

## Company setup

| Script | Does |
| --- | --- |
| `company-requests/setup.mjs` | Company setup queue, monitoring and publication of requested companies ([handoff](company-requests/README.md)). |

Jobs arrive through the scheduled ingest in `server/ingest.mjs` ([job data](../docs/job-data.md)).

## Frontend artifact

`frontend-prepare.mjs` builds an exact committed snapshot in a credential-free temporary directory and
keeps the compiled assets and Worker; the [release build](../deploy/release/README.md) runs it.
`frontend-configure.mjs` verifies a web build and writes its
runtime routing configuration. `frontend-smoke.mjs` runs bounded read-only checks against a deployed URL.
See [deploy/frontend](../deploy/frontend/README.md).

## Other

- `hiring-wire/`: [Hiring Wire tools](hiring-wire/README.md).
- `mockup-translations.mjs`: regenerates `web/src/i18n/mockup-translations.json`, the approved design's
  translation table that the interface copy is checked against ([interface copy](../web/README.md#interface-copy)).
- `language-catalogue.mjs`: regenerates the posting-language catalogue from the IANA Language Subtag Registry
  and the Library of Congress ISO 639-2 table ([sources and licences](../web/src/features/search/languages.md)).
- `places.mjs`: writes the table of places, `server/data/places.tsv`, from an export of Jobseek's location tables
  ([places](../docs/places.md)).
