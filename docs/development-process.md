---
summary: Branches, issues, the pull request checklist, test practice and how CI selects suites.
read_when: Filing an issue, opening or reviewing a pull request, or changing CI.
---

# Development

## Branches and pull requests

`main` is the only long-lived branch. Every change starts on a short-lived branch from `main` and enters it
through a pull request (PR). Nobody pushes to `main` directly.

- Name the branch `work/<slug>`: short lowercase words joined by hyphens that describe the work, for example
  `work/search-keep-valid-results`. CI rejects other names, including contributor or tool prefixes.
- A maintainer reviews the PR. It merges only after review and a green `CI / decision` check on the current
  head.
- Write commit subjects in the imperative: `Keep valid search results after model failure`.
- Do not add AI-assistant attribution to commits, PR descriptions, issues or code.

## Issues

Open one issue per piece of work with the [work-item template](../.github/ISSUE_TEMPLATE/work.md). Title it
`<Area>: <desired outcome>`, for example `Search: keep results after a failed interpretation`. Search open
and closed issues first. Keep motivation and decisions in the issue; keep the PR description to what changed
and how it was verified.

If you find a separate problem while working, file an issue for it and keep the current change focused.

## Pull request checklist

Every PR completes the [template](../.github/PULL_REQUEST_TEMPLATE.md). For each item, check the box and
replace the placeholder with one short `Applied: evidence` or `N/A: reason` line. CI checks that every item
is present, checked and filled in; the reviewer judges whether the explanation is true. "N/A: not needed" is
not a reason.

| ID | Guideline | Question |
| --- | --- | --- |
| Q1 | Focus and maintainability | Is the change cohesive, readable and placed at a clear ownership boundary without duplication? |
| Q2 | Contracts and failure behaviour | Are inputs, outputs, errors, retries, concurrency and repeated requests handled where relevant? |
| Q3 | Verification | Does the PR name the tests and checks that prove the change, including a failure or edge path? |
| Q4 | Security and privacy | Are authorization, secrets, dependency trust, personal data and retention handled where touched? |
| Q5 | Data and deployment safety | Are schema and data changes compatible with the running version, observable and recoverable? |
| Q6 | User experience | Are accessibility, language, loading, empty and error states handled where users see a change? |
| Q7 | Current-state code and docs | Do code, comments, tests and docs describe what exists now, with obsolete paths removed? |
| Q8 | Transform before adding | Does the change reshape the existing path instead of adding a parallel version beside it? |
| Q9 | Dependency budget | Is a new package avoided where a small existing solution suffices? If added, is the reason stated? |
| Q10 | Clear navigation | Can a new reader follow the change, and do touched files and directories have short summaries? |
| T1 | Meaningful tests | New behaviour asserts an observable contract; a bug fix adds a test that fails before the fix. |
| T2 | Right level | The cheapest level that proves the contract: unit beside the module, named suites for integration and browser journeys. |
| T3 | Trustworthy tests | Deterministic data, fixed clocks, isolated state, no real network calls by default, no weakened assertions. |
| T4 | AI behaviour | Prompt, model, schema or routing changes run the relevant cases in `server/evals/` and report the result. |

## Writing tests

- Put pure logic tests beside their module. Put API, database, runner and browser journeys in named suites.
- Use small fixtures with only the facts the test needs, table-driven cases for one invariant, and names that
  state the input and the expected outcome.
- Browser tests use selectors based on visible labels and roles and assert outcomes, not sleeps or
  page snapshots. Keep the browser set to critical journeys.
- A removed test must follow removed behaviour or be replaced at a better level. Fix or delete a flaky test;
  do not retry it into passing.

## Writing docs

- Guides describe the code as it is. Change the owning guide in the same PR as the behaviour.
- A guide in `docs/` starts with `summary` and `read_when` front matter and is linked from the
  [guidebook](README.md); CI checks both.
- A directory README orients readers in that directory. A source file with a non-obvious purpose gets a
  short header comment.
- Keep motivation, history and decisions in issues and commits, not in guides.

## How CI selects suites

Every PR gets one required check, `CI / decision`, from `.github/workflows/ci.yml`. It runs
`scripts/ci.py run`, which:

1. Rejects a branch name that is not `work/<slug>`.
2. Validates the PR checklist above.
3. Runs `git diff --check`, verifies every local Markdown link, including its `#heading`, and the guidebook
   front matter and index.
4. Classifies each changed path and runs the suites the `IMPACT` map in `scripts/ci.py` selects.

| Change | Suites |
| --- | --- |
| Docs and templates only | None (checks above only) |
| `web/`, `tests/browser/` | typecheck, build, web, deployment, browser |
| `server/` | build, web, deployment, server, assembled |
| `deploy/`, host scripts, frontend scripts | build, deployment, server, browser |
| CI tooling, workflows, `package.json`, lockfile, shared config, unknown paths | all |

Deployment contracts import compiled assets, so the build always runs before them. A `full-ci` label runs
every suite. The selection is reported in the job summary with the reason for each choice.

The assembled suite (`npm run test:assembled`) is the `tests/browser/assembled-*` part of the browser suite:
the built app against the [real server](../tests/assembled/README.md). CI runs it on its own only when the
whole browser suite is not selected.

The job log lists every browser test by name. When a run fails, its screenshots and traces are kept for seven
days as the `browser-failures-<attempt>` artifact.

`CI / full suite`, from `.github/workflows/full-suite.yml`, runs every suite weekly on `main` and on manual
dispatch from any branch. It does not appear on PRs.
`.github/workflows/release-build.yml` builds and verifies the [release](../deploy/release/README.md) on PRs
and pushes to `main`. It uploads and deploys nothing.

Run `python3 scripts/ci.py selftest` after changing the selector; it covers branch names, selection,
the checklist, Markdown links and the guidebook check.
