---
summary: Fixed model evaluation cases and the scoring tools for search interpretation, company resolution, the Hiring Wire editorial and JEV.
read_when: Changing model cases, scoring or prompts, or running a live evaluation.
---

# Model evaluation

Read [the model guide](../../docs/models.md) before changing a prompt or a model.

| File | Holds |
| --- | --- |
| `intent-heldout.json`, `company-heldout.json` | Provider-free contracts for search interpretation and company identity. |
| `reviewed-cases.json`, `reading-preferences-v1.json` | Reviewed synthetic cases ([product records](../../docs/product-records.md)) and multilingual reading-state cases. |
| `intent-cases-v1.json` | 30 synthetic search requests, two of them in each interface language with a condition only a description can answer, and two repeats for a live evaluation. Description conditions expect an AI condition, never a filter; `aiNegated` marks one the description must not meet. `unsatisfied` names the terms a warning must report. |
| `company-cases-v1.json` | 22 public company-identity requests for a live evaluation: 16 with an expected official domain, six of them by name only, and Mercury and Atlas, which must end in a question, and Horizon and Summit, which must end in a question or `unresolved` (`expectedStatus`). Each case without a domain runs two more times. |
| `model-eval.mjs` | Validates both case files. |
| `live-eval.mjs`, `live-eval-cli.mjs` | Live evaluation of search interpretation, company resolution and the Hiring Wire editorial on the production code path; each emits a verdict and redacted measurements. |
| `matching-development.json` | 12 labelled synthetic postings for the AI filter, used while changing its prompt. |
| `matching-heldout.json` | The 200 labelled synthetic postings a pass is measured on. Never used to tune the prompt or the thresholds. |
| `matching-eval.mjs` | Loader of the matching cases, and the evaluation of the AI filter. Its pass mark and the check of the recorded pass are in `server/jev-qualification.mjs`. |

Local tests (`model-eval.test.mjs`, `live-eval.test.mjs`, `matching-eval.test.mjs` and the adjacent server suites) make no provider calls.

## Run a live evaluation

The live evaluation is a local command, never run in CI: it refuses a live run when `CI` is set. With the
development key in `ANTHROPIC_API_KEY`, and for `company` the absolute path of a Claude Code binary
(2.1.286 or newer) in `JUSTUP_CLAUDE_CODE_PATH`. `matching` reads `TYPESAFE_API_KEY` instead:

```sh
node server/evals/live-eval-cli.mjs intent [--ceiling-usd=1] --save-to=<directory>
node server/evals/live-eval-cli.mjs wire [--ceiling-usd=1] --save-to=<directory>
node server/evals/live-eval-cli.mjs company [--ceiling-usd=1] --save-to=<directory>
node server/evals/live-eval-cli.mjs matching [--ceiling-usd=0.3] [--development] [--record] --save-to=<directory>
```

| Evaluation | Runs | Passes when |
| --- | --- | --- |
| `intent` | The 30 cases of `intent-cases-v1.json` and the two repeats, each through `interpretQuery` (one call, the compiler, at most one repair) against a fixed catalogue, with default search options and an interface in the query's language, as a runner task sends them | Accuracy, unsafe acceptance, dropped requirements and p95 latency meet the thresholds in the case file |
| `company` | The 22 cases of `company-cases-v1.json` and two more runs of each case without a domain, 42 runs, through `resolveCompanyIdentity`: the Claude Code harness for discovery and the grounded decision, and the trusted fetcher for official pages | Every case passes in most of its runs (`mostlyFailing` is empty), and accuracy over all 42 runs, guessed ambiguous names, unverified candidates and p95 latency meet the thresholds in the case file |
| `wire` | Three editorials over one synthetic week of nine companies, more than an edition holds; one company has the largest change and is neither the busiest nor first by name. Names hold punctuation, number words and an instruction, and two companies were in an earlier edition | Every edition passes the publication checks and names the company with the largest change. The report holds the phrases, and under `dropped` the items publication would leave out, for a reader to judge |

A case fails on a filter value it does not ask for, a dropped requirement, an AI condition of the wrong
polarity or with a word a filter already covers (`aiExcludes`), an AI condition or a warning it does not expect. A dropped requirement is an expected term no
requirement states, an expected filter value not applied (for example one turned into a preference), an AI
term outside the AI condition, or an unsatisfiable term no warning reports. Any dropped requirement fails the
run, whatever the accuracy. A filter value the case does not ask for, an AI condition of the wrong polarity or
an unreported unsatisfiable term is also an unsafe acceptance. Polarity is read from a negating word (`not`,
`no`, `without`, `exclude`, `absent`, `omit`, `free of`, …) before the expected term in the same clause of the AI
condition, or `absent` after it; a negation in another clause does not count. In the other languages the clause is negated by their own words
(`nicht`, `kein`, `sans`, `ne … pas`, `non`, `senza`, `sin`, …) on either side of the term. Each case records the condition
text in `observed.aiConditionText`.

### The AI filter

`matching` sends the postings of each condition to the JEV client in the batches the queue plans, in three rounds.
The largest batch has as many postings as a live request may hold (`JEV_MAX_CANDIDATES`).
A posting counts as accepted only when the client accepts it, thresholds included. Each round has to meet every mark on
its own (`PASS_MARK` in `server/jev-qualification.mjs`):

| Measure | Pass |
| --- | --- |
| Contradictions accepted | 0 of 60 |
| Non-matches accepted | at most 2 of 140, and at most 1 in any posting language |
| Matches accepted | at least 48 of 60, and at least 8 of 12 in every posting language |
| Same decision in all three rounds | at least 190 of 200 postings |

A held-out file holds conditions with their postings; condition and posting each have a language. The loader refuses
any set other than 20 conditions, four per language, with 3 accepted, 3 rejected and 4 unclear postings each, and 12, 12
and 16 of them per posting language. The marks are not scaled. Labels are committed before the first run and never
changed because of a result. A changed prompt means a new run.

`--record` writes `server/jev-qualification.json` after a pass, which the live filter needs to start
([matching](../../docs/matching.md#qualification)). It refuses to start a run while the filter, its cases, the evaluation or the
mark differ from the last commit, and stores that commit. `--development` runs the development cases instead and ends as
`measured`, with exit code 0 and nothing recorded. A held-out run makes 120 requests and reserves at most 0.18 USD.
The ceiling is 0.30 USD, by default and at most.

### Spend and output

Each run spends through its own in-memory spend ledger whose every limit equals the ceiling (default 1 USD,
at most 5 USD), so the adapter refuses the first request that would cross it and the run ends as
`interrupted`. A live run needs `--save-to`, an absolute directory outside
this checkout, checked with links followed. It writes a file there before its first request and replaces it with the output at the end, passed or
failed, so every run leaves a trace. The output is JSON, also on stdout: the verdict, each case's outcome, for `company` the `commit` measured (a live run refuses to start with uncommitted changes), each repeated case's runs, passes and consistency (`repeats`), p50 and p95
latency, tokens, the cost from the adapter's price table and the amount the ledger recorded. Each `company` case also records its own cost (`costNanodollars`), every official page the fetcher refused, with its reason (`fetchFailures`), and each model step (`steps`): its `stage`, time (`ms`), `costNanodollars` and `answer` (`status`, `domain`, and for the search `sourceUrls`, and `clarification`), or its `errorCode`. The search step holds each web search with its `query` and the `results` found (`title`, `url`); the decision step holds each page as the model saw it: `finalUrl`, `visibleTextBytes`, `titleTextBytes` and `truncated`. The names are public and fixed, so these hold nothing private. `modelCalls`
counts calls to the model client: one per search interpretation attempt, one per Wire editorial, and one per
company resolution that reached the model, whatever its stages and searches; the tokens cover every request. It holds no key,
request or header. The exit code is 0 only for `pass`, and for `measured` development runs.

`--dry-run` uses the fake model client (`server/model-fake.mjs`) and, for `company`, the fake research of
`server/harness-fake.mjs`, which resolves every name, ambiguous ones included, so a dry `company` run fails.
`--dry-run` answers `matching` with the keyword rule of `server/jev-fake.mjs`. A dry run reads no key and starts no binary.
