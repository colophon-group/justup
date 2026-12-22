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

## Tests stay local

No test can reach another machine. `scripts/stay-local.mjs` refuses every connection, datagram and name lookup outside
loopback in the test process, its threads and the Node processes it starts; the error names the host and the test. In a
browser run it also covers the servers Playwright starts, and a rule makes every other host unknown to the browser. An
attempt fails the run even when the code under test swallows the error. There is no list of allowed hosts: use a local
server, a passed-in function or `page.route`.

- Start Node tests with `npm run test:node -- <files>` or a suite command. A plain `node --test <file>` works, but is not
  protected. In CI, each suite has a `stay-local` test that fails when its runner was started without the block.
- Specs need nothing: `playwright.config.mjs` loads the block, and the run fails at its end with every attempt and its
  test. `deployed.spec.mjs` checks a deployed site and does go out.
- The API may not reach another machine on a host either; its unit forbids it. A test that passes a client in cannot show
  that, so `deploy/host/api-stays-local.test.mjs` starts the API as a host does and calls every route that a guide names.
  There only 127.0.0.1 is allowed and no child process may start. A route that no guide names is not noticed. Whoever
  adds a passed-in client to the API calls its route there.
- Programs that are not Node, such as `git` or Python, are not covered, nor is a Node process that such a program starts
  without its environment, as `env -i node` in a shell does.

## How CI selects suites

Every PR gets one required check, `CI / decision`, from `.github/workflows/ci.yml`. The workflow has these
stages; `scripts/ci.py` holds all but the release build:

1. **Plan** (`ci.py plan`) rejects a branch name that is not `work/<slug>`, runs `git diff --check`, verifies
   every local Markdown link, including its `#heading`, and the guidebook front matter and index, and runs the
   selector's own tests. It rejects a test file that no suite would run: tests are `*.test.mjs` in `server/` or
   `deploy/`, `*.test.ts` in `web/src/`, and `*.spec.mjs` in `tests/browser/`. It classifies each changed path and selects the suites in the `IMPACT` map.
2. **Suites** (`ci.py job`) runs the selected jobs side by side, each on its own machine. All jobs of a run
   test the same commit: the PR head merged into `main`.
3. **Release build** (`.github/workflows/release-build.yml`) builds and verifies the
   [release](../deploy/release/README.md) of every PR that is no draft, beside the suites.
4. **`CI / decision`** (`ci.py decide`) always runs. It passes only when the PR is no draft, the plan, the release
   build and every selected job succeeded, and the PR checklist above is complete. A failed, cancelled, timed-out or
   unexpectedly skipped job fails it.

| Change | Suites |
| --- | --- |
| Docs and templates only | None (checks above only) |
| `web/`, `tests/browser/` | typecheck, build, web, deployment, browser |
| `server/` | build, web, deployment, server, assembled |
| `shared/` | all |
| `deploy/`, host scripts, frontend scripts | build, web, deployment, server, browser |
| CI tooling, workflows, `package.json`, lockfile, shared config, unknown paths | all |

A draft runs only the quick checks: the plan and, if it is among the selected suites, the type check. Its
`CI / decision` always fails. Marking the PR ready starts a complete run, also without a new commit; an older run never
counts for it, not even when it is re-run.

Deployment contracts import compiled assets, so the build always runs before them. A `full-ci` label runs
every suite, also on a draft; the decision of a draft still fails. The plan's job summary reports the selection with the reason for each choice.

| Job | Runs |
| --- | --- |
| `node` | The selected suites other than browser and assembled |
| `browser-assembled` | The assembled suite |
| `browser-one` | The specs named in `BROWSER_ONE_SPECS` in `scripts/ci.py` |
| `browser-two` | Every other browser spec, including new ones |

CI fails unless every spec file is in exactly one browser job and Playwright lists the same files. When one job
takes much longer than the others, change `BROWSER_ONE_SPECS`. In CI each browser job runs two spec files at a time; a
local run takes one. The tests of one file always run in order.

The assembled suite (`npm run test:assembled`) is the `tests/browser/assembled-*` part of the browser suite:
the built app against the [real server](../tests/assembled/README.md). CI runs it on its own only when the
whole browser suite is not selected.

The job log lists every browser test by name. When a browser job fails, its screenshots and traces are kept for
seven days as the `<job>-failures-<attempt>` artifact.

A new push to a PR, the `full-ci` label, and a change between draft and ready cancel the PR's older run and start a
new one. Any other label shows up as a run in which every job is skipped, and changes nothing. Runs on `main` are never
cancelled this way. Editing the description does not start the suites:
`.github/workflows/pull-request-text.yml` checks the edited checklist by itself. If `CI / decision` failed only
because of the checklist, fix the description and re-run the failed job; it reads the current description. After
changing a PR's base branch to `main`, close and reopen the PR to start CI.

`CI / full suite`, from `.github/workflows/full-suite.yml`, runs every suite weekly on `main` and on manual
dispatch from any branch. It does not appear on PRs.
The release build also runs on each push to `main` and keeps the archive for 30 days. It deploys nothing.

Run `python3 scripts/ci.py selftest` after changing the selector; it covers branch names, selection,
the browser jobs, the decision, drafts, the checklist, Markdown links and the guidebook check.
