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
| `intent-cases-v1.json` | 20 synthetic search requests and two repeats for a live evaluation. Description conditions expect an AI condition, never a filter. |
| `company-cases-v1.json` | 18 public company-identity requests and two repeats for a live evaluation. |
| `model-eval.mjs` | Validates both case files. |
| `live-eval.mjs`, `live-eval-cli.mjs` | Live evaluation of search interpretation, company resolution and the Hiring Wire editorial on the production code path; each emits a verdict and redacted measurements. |
| `matching-cases-v1.json`, `jev-qualification.mjs`, `jev-qualification-cli.mjs` | Synthetic held-out JEV labels, run through the queue's ordinary transport and spend ledger; emits a verdict and redacted measurements. |

Local tests (`model-eval.test.mjs`, `live-eval.test.mjs` and the adjacent server suites) make no provider calls.

## Run a live evaluation

The live evaluation is a local command, never run in CI: it refuses a live run when `CI` is set. With the
development key in `ANTHROPIC_API_KEY`:

```sh
node server/evals/live-eval-cli.mjs intent [--ceiling-usd=1]
node server/evals/live-eval-cli.mjs wire [--ceiling-usd=1]
node server/evals/live-eval-cli.mjs company --dry-run
```

| Evaluation | Runs | Passes when |
| --- | --- | --- |
| `intent` | The 20 cases of `intent-cases-v1.json` and the two repeats, each through `interpretQuery` (one call, the compiler, at most one repair) against a fixed catalogue | Accuracy, unsafe acceptance, dropped requirements and p95 latency meet the thresholds in the case file |
| `company` | The 18 cases of `company-cases-v1.json` and the two repeats through the queue's company model | Accuracy, guessed ambiguous names, unverified candidates and p95 latency meet the thresholds in the case file |
| `wire` | Three editorials over one synthetic week of six companies | Every edition is valid and names the company with the largest change |

A case fails on a filter set that differs from the expected one, an expected term missing from every
requirement, a description condition outside the AI condition, or an unsatisfiable requirement not reported.
A filter the case does not ask for, or an unsatisfiable requirement accepted silently, also counts as an unsafe
acceptance.

Each run spends through its own in-memory spend ledger whose every limit equals the ceiling (default 1 USD,
at most 5 USD), so the adapter refuses the first request that would cross it and the run ends as
`interrupted`. The output is JSON on stdout: the verdict, each case's outcome, repeat consistency, p50 and p95
latency, tokens, the cost from the adapter's price table and the amount the ledger recorded. It holds no key,
request or header. The exit code is 0 only for `pass`.

`--dry-run` uses the fake model client (`server/model-fake.mjs`) and reads no key. Company resolution runs in
the model broker on the host, so locally `company` runs only as a dry run, on the local stand-in
(`server/local-providers.mjs`).
