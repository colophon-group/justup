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
| `intent-cases-v1.json` | 20 synthetic search requests and two repeats for a live evaluation. Description conditions expect an AI condition, never a filter; `aiNegated` marks one the description must not meet. `unsatisfied` names the terms a warning must report. |
| `company-cases-v1.json` | 18 public company-identity requests and two repeats for a live evaluation. |
| `model-eval.mjs` | Validates both case files. |
| `live-eval.mjs`, `live-eval-cli.mjs` | Live evaluation of search interpretation, company resolution and the Hiring Wire editorial on the production code path; each emits a verdict and redacted measurements. |
| `matching-cases-v1.json`, `jev-qualification.mjs`, `jev-qualification-cli.mjs` | Synthetic held-out JEV labels, run through the queue's ordinary transport and spend ledger; emits a verdict and redacted measurements. |

Local tests (`model-eval.test.mjs`, `live-eval.test.mjs` and the adjacent server suites) make no provider calls.

## Run a live evaluation

The live evaluation is a local command, never run in CI: it refuses a live run when `CI` is set. With the
development key in `ANTHROPIC_API_KEY`, and for `company` the absolute path of a Claude Code binary
(2.1.286 or newer) in `JUSTUP_CLAUDE_CODE_PATH`:

```sh
node server/evals/live-eval-cli.mjs intent [--ceiling-usd=1]
node server/evals/live-eval-cli.mjs wire [--ceiling-usd=1]
node server/evals/live-eval-cli.mjs company [--ceiling-usd=1]
```

| Evaluation | Runs | Passes when |
| --- | --- | --- |
| `intent` | The 20 cases of `intent-cases-v1.json` and the two repeats, each through `interpretQuery` (one call, the compiler, at most one repair) against a fixed catalogue, with default search options in English, as a runner task sends them | Accuracy, unsafe acceptance, dropped requirements and p95 latency meet the thresholds in the case file |
| `company` | The 18 cases of `company-cases-v1.json` and the two repeats through `resolveCompanyIdentity`: the Claude Code harness for discovery and the grounded decision, and the trusted fetcher for official pages | Accuracy, guessed ambiguous names, unverified candidates and p95 latency meet the thresholds in the case file |
| `wire` | Three editorials over one synthetic week of nine companies, more than an edition holds; one company has the largest change and is neither the busiest nor first by name. Names hold punctuation, number words and an instruction, and two companies were in an earlier edition | Every edition passes the publication checks and names the company with the largest change. The report holds the phrases, and under `dropped` the items publication would leave out, for a reader to judge |

A case fails on a filter value it does not ask for, a dropped requirement, an AI condition of the wrong
polarity, an AI condition or a warning it does not expect. A dropped requirement is an expected term no
requirement states, an expected filter value not applied (for example one turned into a preference), an AI
term outside the AI condition, or an unsatisfiable term no warning reports. Any dropped requirement fails the
run, whatever the accuracy. A filter value the case does not ask for, an AI condition of the wrong polarity or
an unreported unsatisfiable term is also an unsafe acceptance. Polarity is read from a negating word (`not`,
`no`, `without`, `exclude`, `absent`, `omit`, `free of`, …) before the expected term in the same clause of the AI
condition, or `absent` after it; a negation in another clause does not count. Each case records the condition
text in `observed.aiConditionText`.

Each run spends through its own in-memory spend ledger whose every limit equals the ceiling (default 1 USD,
at most 5 USD), so the adapter refuses the first request that would cross it and the run ends as
`interrupted`. The output is JSON on stdout: the verdict, each case's outcome, repeat consistency, p50 and p95
latency, tokens, the cost from the adapter's price table and the amount the ledger recorded. `modelCalls`
counts calls to the model client: one per search interpretation attempt, one per Wire editorial, and one per
company resolution that reached the model, whatever its stages and searches; the tokens cover every request. It holds no key,
request or header. The exit code is 0 only for `pass`.

`--dry-run` uses the fake model client (`server/model-fake.mjs`) and, for `company`, the fake research of
`server/harness-fake.mjs`, which resolves every name, ambiguous ones included, so a dry `company` run fails.
A dry run reads no key and starts no binary.
