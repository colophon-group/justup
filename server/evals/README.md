---
summary: Fixed model evaluation cases and the scoring tools for Luna and JEV.
read_when: Changing model cases, scoring or numeric broker metrics, or running a live evaluation.
---

# Model evaluation

Read [the model guide](../../docs/models.md) before changing a task profile.

| File | Holds |
| --- | --- |
| `intent-heldout.json`, `company-heldout.json` | Provider-free contracts for search interpretation and company identity. |
| `reviewed-cases.json`, `reading-preferences-v1.json` | Reviewed synthetic cases ([product records](../../docs/product-records.md)) and multilingual reading-state cases. |
| `luna-qualification-v1.json` | Fixed case order, expectations and repeats for a live Luna run. |
| `luna-qualification.mjs`, `luna-qualification-cli.mjs` | Score redacted outcomes and run the cases through the product model client and broker. |
| `luna-qualification-review.mjs` | Seals ambiguous replies to an independent reviewer's key and validates the recorded report. |
| `luna-wire-catalogue.mjs` | Checks the tool catalogue the pinned Codex CLI actually offers. |
| `matching-cases-v1.json`, `jev-qualification.mjs`, `jev-qualification-cli.mjs` | Synthetic held-out JEV labels, run through the queue's ordinary transport and spend ledger; emits a verdict and redacted measurements. |

Local tests (`luna-qualification.test.mjs` and the adjacent server suites) use fake model responses and make
no provider calls.
