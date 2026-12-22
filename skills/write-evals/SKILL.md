---
name: write-evals
description: "Writes evals for an AI model, LLM feature or agent: an eval plan (system under test, objective, measurable decision rule), a JSONL case set (normal, edge and adversarial cases, should-trigger and should-not-trigger), code checks and LLM-judge rubrics, and runs them with a bundled standard-library harness that keeps pass, fail, execution error, grading error and ungraded apart, with denominators. Checks the graders against known-valid and known-invalid answers, keeps an LLM judge UNVALIDATED until it is compared with human labels, and judges pairwise in both orders. Model calls go through the user's own Claude, ChatGPT or Google subscription CLIs, never a paid eval platform. Use when asked to write, design, run, review or fix evals, an eval set, a golden dataset, a grader, an LLM-as-judge or a judge rubric for a prompt, model, LLM feature or agent. Romanian: \"scrie evals pentru un model\", \"set de evaluare pentru un feature LLM\", \"calibrează judecătorul LLM\", \"scrie un grader\". Not for ordinary unit tests of deterministic code."
---

# write-evals

An eval that cannot fail, or that counts what never ran as passed, is worse than no eval. This skill makes the agent produce an eval that is checkable, runnable and honest about what it measured. Derived in part from the evals-ops skill of 0xDarkMatter/claude-mods (MIT), see [NOTICE](NOTICE).

## What you produce

| Artifact | Made from |
|---|---|
| `eval-plan.md` | [assets/eval-plan.template.md](assets/eval-plan.template.md) |
| `cases.jsonl` | [references/dataset.md](references/dataset.md) |
| `grader-examples.jsonl` | [references/graders.md](references/graders.md) |
| a system adapter, a judge adapter only if a judge is used, and the program of every `command` check | [references/harness.md](references/harness.md) |
| the runnable harness: `scripts/eval_harness.py` copied into the project with `NOTICE` (it needs only Python 3.9 or newer), or the exact `python3 ${CLAUDE_SKILL_DIR}/scripts/eval_harness.py ...` commands with every path and flag, so the user can rerun everything | [references/harness.md](references/harness.md) |
| a results folder per run | the harness, [references/harness.md](references/harness.md) |

## Workflow

1. **Plan.** Copy the plan template and fill its sections 1-4 (system under test, intended behaviour, objective, measurable decision rule) before writing any case.
2. **Cases.** Write `cases.jsonl` as [references/dataset.md](references/dataset.md) says: real sources, normal, edge and adversarial cases, both should-trigger and should-not-trigger where the system decides whether to act, a `label_status` on every case, personal data removed.
3. **Graders.** Choose one check per requirement as [references/graders.md](references/graders.md) says. Use a code check when it measures the requirement faithfully, a judge only where meaning must be judged. Write each judge rubric from [assets/judge-rubric.template.md](assets/judge-rubric.template.md).
4. **Write and verify the adapters.** Write the judge adapter (if a judge is used, for a check or for pairwise comparison), the program of every `command` check and the system adapter as [references/harness.md](references/harness.md) says, through a CLI the user is signed in to. Run each by hand on a sample request and check its reply against the contract: the harness never repairs a reply. `check-graders` and calibration need the judge adapter and the `command` programs first; only `run` needs the system adapter. Tell the user the number of model calls before the first live call.
5. **Validate the graders.** Write `grader-examples.jsonl`: for every case whose expected behaviour is settled, a known-valid response and, where you can, a known-invalid one (a reference solution, a real output a person judged). Do not invent an example for a case whose `label_status` is `uncertain` or `missing`: list it as lacking sanity evidence. Run `check-graders` and read `grader-check.json`. Fix every grader defect, and read every check error and every incomplete example, before trusting a result.
6. **Calibrate (a judge check exists, or a judge compares outputs pairwise).** Follow [references/judge-calibration.md](references/judge-calibration.md). Until its rule is met the judge is UNVALIDATED. Pairwise judging needs calibration even when no absolute judge check exists: `compare` judges both orders, and `compare --human-labels` is its calibration.
7. **Run.** `run` the cases. A run that did not finish has no `summary.json`: report it as not run.
8. **Review.** Read `results.jsonl`: every failed, errored and ungraded trial with its response and check reasons, and a sample of passes. Classify each as system defect, grader defect, ambiguous task, wrong label or infrastructure, as [references/graders.md](references/graders.md) says. Fix graders and cases. Never edit a case to make it pass.
9. **Report and iterate.** Fill plan sections 9-13: the aggregates from the `summary.json` of a completed run, the failure review from `results.jsonl`. Take sanity and calibration evidence from `grader-check.json` and comparisons from `comparison.json` and `pairs.jsonl`. Compare the result with the decision rule: met, not met or cannot tell. State the limitations. Hand over the dataset, graders, adapters and the runnable harness or its exact invocation together. Add each discovered failure as a regression case and rerun both runs on the new dataset, see [references/dataset.md](references/dataset.md).

## Hard rules

- Never report an eval that did not run, or a case without a verdict, as passed. Report aggregates only from the `summary.json` of a completed run (`grader-check.json` and `comparison.json` for graders and comparisons); read individual outputs and grades from `results.jsonl`.
- Give every rate as x/y with its 95% interval where available, and say what was excluded and why.
- With one trial per case, repeat the harness's single-trial statement. A single trial is not a per-case pass rate.
- Never invent an expected output or a label. Mark it `uncertain` or `missing` and say so in the report.
- An LLM judge is UNVALIDATED until its calibration rule is met and its disagreements are read. Its verdicts are never ground truth.
- Use a judge from a different model family than the system under test; if you cannot, state that as a limitation.
- Use only CLIs signed in with the user's own Claude, ChatGPT or Google subscription. No paid eval platform, no API key, no discontinued OpenAI Evals API. Follow the user's own rules about which CLIs may be started.
- Run the harness only on case files and adapters you wrote or reviewed: it executes the adapter commands and the command checks.

## Commands

All three work with Python 3.9 or newer and need nothing installed. Exit codes and file formats are in [references/harness.md](references/harness.md).

    python3 ${CLAUDE_SKILL_DIR}/scripts/eval_harness.py run --cases cases.jsonl --system '<adapter command>' [--judge '<adapter command>'] [--trials K] [--split dev|test] --out results/run1
    python3 ${CLAUDE_SKILL_DIR}/scripts/eval_harness.py check-graders --cases cases.jsonl --examples grader-examples.jsonl [--judge '<adapter command>'] [--min-per-class N --min-class-agreement X] --out results/graders1
    python3 ${CLAUDE_SKILL_DIR}/scripts/eval_harness.py compare --cases cases.jsonl --a results/run1 --b results/run2 --out results/compare1 [--judge '<adapter command>' --criterion '<text>']

Try the harness offline first, on the bundled toy example (a stand-in system and a stand-in judge, no model, no network):

    python3 -B ${CLAUDE_SKILL_DIR}/scripts/eval_harness.py run --cases ${CLAUDE_SKILL_DIR}/assets/cases.example.jsonl --system 'python3 -B ${CLAUDE_SKILL_DIR}/scripts/example_system.py' --judge 'python3 -B ${CLAUDE_SKILL_DIR}/scripts/example_judge.py' --out "$(mktemp -d)/demo"

That run is a demonstration of the harness, not an evaluation of any model. Exit code 0 means every trial passed and no pass relied on an UNVALIDATED judge; it never means the decision rule was met.

## Bundled files

| File | What it is |
|---|---|
| [references/dataset.md](references/dataset.md) | objective, case sources and categories, case fields, labels, split, privacy, versions, regression |
| [references/graders.md](references/graders.md) | grader choice, check types, judge design, validating graders, reviewing failures |
| [references/judge-calibration.md](references/judge-calibration.md) | human labels, acceptance rule, disagreements, bias controls |
| [references/harness.md](references/harness.md) | adapter contracts, results files, exit codes, trials, CLI recipes, billing |
| [assets/eval-plan.template.md](assets/eval-plan.template.md) | the plan and results record to fill |
| [assets/judge-rubric.template.md](assets/judge-rubric.template.md) | one rubric per criterion, with a pairwise variant |
| `assets/cases.example.jsonl`, `assets/grader-examples.example.jsonl` | a worked toy example for the stand-in adapters |
| `scripts/eval_harness.py` | the harness: `run`, `check-graders`, `compare` |
| `scripts/example_system.py`, `scripts/example_judge.py` | offline stand-ins, not models |
| `scripts/test_eval_harness.py` | the tests: `npm run test:write-evals` |
