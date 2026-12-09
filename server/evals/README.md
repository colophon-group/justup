---
summary: Fixed model evaluation cases and the scoring tools for search interpretation, company resolution and JEV.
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
| `model-eval.mjs` | Validates both case files and scores search interpretation through the product model client and spend ledger. |
| `matching-cases-v1.json`, `jev-qualification.mjs`, `jev-qualification-cli.mjs` | Synthetic held-out JEV labels, run through the queue's ordinary transport and spend ledger; emits a verdict and redacted measurements. |

Local tests (`model-eval.test.mjs` and the adjacent server suites) use the fake model client and make no provider
calls.
