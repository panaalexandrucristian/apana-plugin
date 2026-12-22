# Judge calibration and bias controls

> Derived in part from evals-ops of 0xDarkMatter/claude-mods (MIT), see [NOTICE](../NOTICE). How to write the rubric is in [graders.md](graders.md); the commands and files are in [harness.md](harness.md).

## 1. When this applies

- **Any `judge` check** (an LLM judge scores one response against a criterion): calibrate it, sections 2-8. Until its rule is met the judge is UNVALIDATED: not authoritative, and its verdicts are not ground truth.
- **Pairwise judging** (a judge picks the better of two outputs): calibrate it too, even when no absolute `judge` check exists. Use `compare` with `--human-labels`, section 10. `check-graders` reads only absolute judge checks and cannot calibrate a pairwise prompt.
- **No judge anywhere:** this page does not apply. Write "not applicable" in plan section 7.

A judge is a measuring instrument made of a language model. It is useful and biased; know its errors before you trust a number it produced.

## 2. Human labels

- **Who labels:** a person who knows the task, such as a domain expert. The engineer who built the system knows what it meant to do and scores it charitably: not the only labeller. Label **blind** to the judge's verdict, because seeing it anchors the label and you then measure compliance, not agreement.
- **One criterion at a time**, across all the examples, so the standard stays fixed. Write the reason in `note`: a label without a reason cannot be audited, and the reasons are what you mine to repair an ambiguous rubric.
- **Allow `unsure`.** Do not force a binary label on a case that is truly ambiguous; the harness excludes `unsure` labels and counts them. Many `unsure` labels are a finding about the rubric.
- **Independent second labeller (a diagnostic):** have a second person label a subset independently and compare the two sets. Frequent disagreement between the two people means the criterion is ambiguous: rewrite it before you label more. This agreement is a diagnostic of ambiguity, not a mathematical upper bound on how well a judge can agree with a person.
- **What to label:** responses that look like the real system's, in both classes and in meaningful numbers, with hard cases near the boundary. Do not label only the responses the judge failed, or you measure one error direction and miss false passes.
- **Privacy:** remove unnecessary personal data from every labelled response before it is saved ([dataset.md](dataset.md)).
- **Known answers:** when a faithful code check is not possible, show the judge a reference independently verified before seeing the candidate. Include plausible wrong derivations and valid alternative answers.

## 3. Splits

Keep training material outside `grader-examples.jsonl`, in the rubric as worked examples or in separate discovery material. The harness file supports dev and test only. Discover criteria on real dev outputs, then freeze the rubric and labels. If you choose a rubric or judge on dev, report agreement on untouched test examples. Never put a dev or test example in the judge prompt. `check-graders --split dev|test` reads one split.

## 4. The acceptance rule, written before you measure

Decide, for this task and this criterion, how much human evidence you need and how much agreement is enough, and write both in plan section 7 before you run the numbers. Pass them to the harness as `--min-per-class N --min-class-agreement X` (both, or neither). The harness compares the exact fraction agreed/n of each class with X, never the rounded value it prints (2/3 is below 0.6667), and a class that meets X exactly meets it. A target that a number cannot hold exactly as written (`0.50000000000000001`, which would become 0.5) is refused with exit 2, so the rule in `grader-check.json` is the rule that was compared.

- Report each class separately: how often the judge agrees with the human `pass` labels, and how often with the human `fail` labels. One pooled number hides the dangerous error. On a set that is 90% pass, a judge that always says pass agrees 90% of the time and is worthless.
- Choose N and X for the cost of each error: a false pass ships a bug, a false fail wastes a review. They need not be equal.
- Sample size sets how much you can say. [Hamel's guide to LLM judges](https://hamel.dev/blog/posts/llm-judge/) treats the judge as a binary classifier validated on train, dev and test splits of expert labels, reports the true positive and true negative rates separately, says to aim for about 100 examples per failure mode, warns that below 60 examples the confidence intervals are often too wide, and suggests 30 to 50 examples of each label in each of the dev and test sets when possible. Those are sample-size guidance, not a universal cutoff: pick a number for your task, give your reason, and always report n and the interval.

## 5. Run it

Each line of `grader-examples.jsonl` has the human's label on a stored response, `label_source: "human"`, and the `check_id` of the judge check:

    {"example_id": "p-17", "case_id": "thanks-002", "check_id": "polite", "response": {"output": "Glad I could help!"}, "label": "pass", "label_source": "human", "split": "dev", "note": "friendly and acknowledges the thanks"}

    python3 ${CLAUDE_SKILL_DIR}/scripts/eval_harness.py check-graders --cases cases.jsonl --examples grader-examples.jsonl --judge '<judge adapter>' --split dev --min-per-class N --min-class-agreement X --out results/calibration-dev

Labels are grouped per rubric (the exact criterion text), so one rubric's labels never validate another. A rubric with no labels is listed and stays UNVALIDATED. `illustrative` labels (synthetic demonstrations, like the shipped example) are reported apart and never count towards a target.

On dev only, use `--judge-repeats 3` with a pinned model, rubric and sampling settings to measure stability. The first verdict still decides agreement and status. Repeats report modal share among complete substantive triplets, unstable IDs or orders, and excluded errors and abstentions. Shi et al. (arXiv:2406.07791) study repeatability of identical ordered pairs; applying the diagnostic to absolute grading is an adaptation.

## 6. Read the report, then every disagreement

For each rubric `grader-check.json` gives, for the human labels: the confusion counts, the agreement and Wilson 95% interval per human class, false passes (human `fail`, judge `pass`) and false failures (human `pass`, judge `fail`), raw agreement, Cohen's kappa (null when undefined, for example with one class), the judge's `unknown` replies and errors (kept out of the agreement), and each disagreement with its ids, both verdicts and the judge's reason.

Read every disagreement and classify it:

| It is | Do |
|---|---|
| a judge error | add a worked example from separate training material or sharpen the criterion; recalibrate |
| a label error | correct the label, note why |
| rubric ambiguity or a product decision nobody made | decide it, write it into the criterion as an example, and relabel the affected examples |

Never settle a disagreement by majority vote without reading the reasons: the minority is sometimes right, and that case improves the rubric most.

## 7. The status words

- **UNVALIDATED** (the default): no acceptance rule, no human labels, only one class labelled, too few labels in a class, agreement below the rule, or judge errors. Every reason is listed. Report the judge as UNVALIDATED and not authoritative.
- **MEETS_TARGETS**: both classes reached the stated numbers on that rubric's human labels. It is not validation. Read the disagreements, state the uncertainty (the intervals), and write the acceptance decision in plan section 7 yourself.
- A `run` always labels a judge UNVALIDATED: the harness never promotes a judge on its own, whatever a calibration file says. The decision to rely on a judge is a documented human decision in the plan.

## 8. Calibrate again

Edits after freezing create a new rubric version: revisit affected labels, recalibrate, and use untouched test evidence after dev-based selection. EvalGen (arXiv:2404.12272) describes criteria drift. Whenever the judge model or its version changes, or the system's outputs change a lot, old evidence no longer applies. Pin the judge model; do not compare scores made by different judges. Keep a few earlier labelled examples in each new labelling session: if the same person now labels them differently, the standard is drifting.

## 9. Bias controls

- **Self-preference.** A judge tends to prefer outputs of its own model family. Use a judge from a different model family than the system under test. If that is impossible, state it as a limitation in plan section 12 and lean on human review. Record the judge model and family beside every score.
- **Position bias (pairwise only).** A judge tends to prefer the first or the second slot. Section 10.
- **Verbosity and format.** Tell the judge that length is not evidence of quality and that style is not the criterion. Check your labelled examples: if the judge's errors cluster on long or short answers, fix the rubric.
- **Anchoring and sycophancy.** A judge shown a reference penalises correct answers that differ from it, and a judge asked to confirm tends to confirm. Say that alternative correct answers are acceptable, and phrase the criterion neutrally.
- **Scale drift.** Prefer binary verdicts against explicit criteria; they are easier to calibrate and more stable across model versions.

## 10. Pairwise judging

Use it to compare two outputs (baseline and candidate). Absolute scoring avoids candidate-order effects; leniency, verbosity and other biases can remain. Check factual and policy requirements against absolute criteria. A pairwise winner does not establish a pass.

`compare` sends every pair with two responses at least once in each order, maps the primary replies back to run A and run B, and reports:

- **consistent** pairs (the same winner, or a tie, in both orders), counted as A wins, B wins or ties;
- **inconsistent** pairs, listed apart and never counted as a win or a tie, so an unstable judge cannot look like a draw;
- **abstained** pairs: one or both orders answered `unsure` and neither errored. Old rubrics may have encoded insufficient evidence as a tie. Use `tie` for equal satisfaction and `unsure` for insufficient evidence;
- **judge errors**: both orders are always attempted, and if either order fails the pair is a judge error, kept with each order's own verdict or error and left out of every denominator below;
- **position consistency**, the share of conclusive pairs with the same decision after swapping, and the raw first-slot and second-slot choices. Count first-first, second-second and tie-related inconsistencies separately to see the direction on this dataset. Include expert-reviewed close-quality pairs and report those outcomes separately (Wang et al., arXiv:2305.17926; Shi et al., arXiv:2406.07791).

Judging both orders detects position instability; it does not remove it, and consistent verdicts can still be biased. The study of position bias at [arXiv 2406.07791](https://arxiv.org/html/2406.07791v7) finds that a high position consistency does not guarantee fairness: a judge can be consistent and still prefer the first or the last slot. Calibrate a pairwise judge with `compare --human-labels labels.jsonl`, one line per pair: `{"case_id": ..., "trial": 1, "preferred": "a" | "b" | "tie" | "unsure"}`. An inconsistent pair or a judge abstention on a clear human label counts as a disagreement. Human `unsure` and unusable pairs do not enter agreement. It stays UNVALIDATED until a person has reviewed enough task-specific evidence.
