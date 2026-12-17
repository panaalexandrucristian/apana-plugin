# Eval plan: `<system under test>`

> Template. Derived in part from evals-ops of 0xDarkMatter/claude-mods (MIT), see [NOTICE](../NOTICE). Copy it to `eval-plan.md`. Fill sections 1-8 before the first run (the sanity and calibration evidence of sections 6 and 7 comes from `grader-check.json`, or from `comparison.json` for a pairwise judge). Fill sections 9-13 after a run that completed: the aggregates from its `summary.json`, the failure review from its `results.jsonl`, a comparison from `comparison.json` and `pairs.jsonl`. Delete the guidance in `<angle brackets>`. Write NOT RUN where something was not run.

## 1. System under test

- Component and what it does: `<...>`
- Prompt or version (commit, tag): `<...>`
- Model and settings: `<...>`
- Tools and external state it uses: `<...>`
- Adapter command (`--system`): `<command>`
- Deterministic? `<yes / no: if no, how many trials per case: section 8>`

## 2. Intended behaviour

`<One or two sentences a reviewer can check.>`

## 3. Objective

`<What this eval is for, for example: decide whether prompt change X may ship.>`

## 4. Decision rule (fixed before running)

`<Metric, denominator (graded trials of which split), threshold or comparison, minimum number of graded trials, any case class that must never fail, and how errored and ungraded trials are treated. Say why you chose the numbers. Example: pass rate over graded test-split trials at least X, at least N graded trials, no adversarial failure; errored and ungraded trials are listed and block a claim of success.>`

## 5. Cases

- Sources (with personal data removed, and how): `<production samples / failure replays / written from the spec / reviewed synthetic>`
- Dataset file and version (sha256): `<...>`
- Counts by category x should_trigger x split: `<table>`
- Labels not confirmed (case ids and status): `<from labels_not_confirmed>`
- Personal data check: `<what was removed before saving>`

## 6. Graders

| Requirement | Check (type and why it measures the requirement faithfully) | Known-valid example | Known-invalid example |
|---|---|---|---|
| `<...>` | `<...>` | `<example_id or MISSING>` | `<example_id or MISSING>` |

`check-graders` result (from `grader-check.json`): `<defects, check errors, incomplete examples, cases without known-valid or known-invalid examples, or NOT RUN>`. Cases whose label is `uncertain` or `missing` have no invented example: `<ids>`.

## 7. Judge

`<Write "not applicable: no judge check, no pairwise judging" if there is none. A judge that compares two outputs (pairwise) is a judge: fill this section for it too, with human pair labels and compare --human-labels.>`

- Judge adapter, model (pinned) and its model family: `<...>`; system's family: `<...>`; same family? `<yes / no: if yes, a limitation in section 12>`
- Rubric version and file: `<...>`
- Acceptance rule written before measuring (`--min-per-class`, `--min-class-agreement`) and why: `<...>`
- Human labels (who, blind to the judge? yes/no): per class `<n pass / n fail>`, unsure `<n>`, split `<dev / test>`
- Result per class (from `grader-check.json`; for a pairwise judge from `comparison.json`: judged pairs, consistent, inconsistent, judge errors, agreement with the human pair labels): agreement `<x/y with interval>`, false passes `<n>`, false failures `<n>`, kappa `<value or null>`
- Disagreements read: `<yes / no>`; findings: `<judge error / label error / rubric ambiguity>`
- Status: `<UNVALIDATED / MEETS_TARGETS>`. Acceptance decision by a person, with reasons: `<...>`

## 8. Run settings

- Trials per case: `<K>`. Timeout: `<sec>`. Split: `<dev / test / all>`
- Isolation and state reset: `<what resets external state at the start of a trial>`
- Model access (CLI, account, provider, model, billing verified how): `<...>`
- Adapters written and verified by hand on a sample request before `check-graders`, calibration and `run`: system `<yes / no>`, judge `<yes / no / not applicable>`, `command` checks `<yes / no / not applicable>`
- Runnable harness delivered with the dataset, graders and adapters: `<scripts/eval_harness.py copied to ... with NOTICE, or the exact commands with every path and flag>`
- Estimated model calls (cases x trials x (1 + judge checks), plus compare and check-graders calls): `<n>`; told to the user: `<yes / no>`

## 9. Results (aggregates copied from `summary.json` of a completed run; never filled before a run)

- Run folder and `dataset_sha256`: `<...>`
- Outcomes over all trials: pass `<x/n>`, fail `<x/n>`, execution_error `<x/n>`, grading_error `<x/n>`, ungraded `<x/n>`
- Pass rate over graded trials: `<x/y>`; over all trials: `<x/y>`; excluded from the graded rate: `<...>`
- Single-trial or repeated-trial statement (`trials_note`): `<verbatim>`. With K above 1: pass@K `<x/y>`, pass^K `<x/y>`, cases left out `<ids>`
- Judge: `<NOT_USED / UNVALIDATED>`; passes relying on it: `<n>`
- Coverage warnings: `<...>`

## 10. Decision

`<Met / not met / cannot tell, compared with section 4, and why. "Cannot tell" if the run did not complete, if too few trials were graded, or if the result rests on an UNVALIDATED judge.>`

## 11. Failure review (from `results.jsonl`, which holds each response and each check's reason)

| Case / trial | Outcome | Cause: system defect / grader defect / ambiguous task / wrong label / infrastructure | Action |
|---|---|---|---|
| `<...>` | `<...>` | `<...>` | `<...>` |

`<Every fail, execution_error, grading_error and ungraded trial is listed, plus what you saw reading a sample of passes.>`

## 12. Limitations

- Dataset (size, sources, coverage gaps, unconfirmed labels): `<...>`
- Graders (missing sanity examples, known brittle checks): `<...>`
- Judge (UNVALIDATED, same family, number of labels): `<...>`
- Trials (one trial per case is one sample): `<...>`
- Environment (CLI adds its own prompt and tools, model version, quota): `<...>`

## 13. Changes for the next run

`<Regression cases added (with their why), graders or rubrics fixed, the new dataset version. After changing the dataset, rerun both the baseline and the candidate before using compare.>`
