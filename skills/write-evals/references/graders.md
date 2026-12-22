# Graders: choose, write, validate, review

> Derived in part from evals-ops of 0xDarkMatter/claude-mods (MIT), see [NOTICE](../NOTICE). Case fields are in [dataset.md](dataset.md); the calibration of a judge is in [judge-calibration.md](judge-calibration.md).

A grader turns one requirement into a verdict on one response. Pick the method that measures the requirement faithfully, not one method everywhere.

## 1. Choose the grader per requirement

| The requirement is | Use |
|---|---|
| output parses or matches a shape | `json_path` (or a `command` check running a schema validator) |
| an exact value, id, amount or tool name | `equals`, `tool_called` |
| a required or banned piece of text | `contains`, `regex` |
| a state after the run (a record changed, a file exists) | `json_path` on `state` |
| ordering, latency, cost, step count, a numeric tolerance | a `command` check over the response and its `meta` |
| faithfulness to a source, policy or tone, quality of an open answer | `judge` (or a person) |

Each requirement you move from a judge to code removes cost, latency and variance. Re-audit the judge checks once the output format is stable. If meaning must be judged, write a `judge` check and calibrate it as [judge-calibration.md](judge-calibration.md) says; `check-graders` needs that check in `cases.jsonl` to compare the judge with human labels. Until a person accepts its calibration, its verdicts are UNVALIDATED: report them as such, never as ground truth, and never let them alone decide the result. If no human labels can be collected, a person grades that requirement. A case whose only requirement is the judged one needs `checks: []` to stay `ungraded`. If independent checks remain in a mixed case, the harness grades only those checks: record the uncovered semantic requirement in the plan for human review, and never claim that a passing independent check establishes the whole requirement.

For verifiable correctness, prefer a faithful deterministic check. If a judge is necessary, provide an independently verified reference prepared before seeing the candidate. Accept valid alternatives and check plausible wrong reasoning, as in the reference-guided condition in MT-Bench (arXiv:2306.05685, Table 4).

## 2. Grade the outcome, not the path

Grade what the system produced (its answer, the state it left). A novel correct path is not a regression. Require a necessary tool call with `tool_called`. Use step counts and trajectories as diagnostics unless a genuine safety or process rule requires a gate (for example approval before an action). Accept equivalent paths that meet that rule.

## 3. The check object

A check is `{"type": ..., ...}` with three optional keys that apply to every type:

- `id`: unique within the case; defaults to `<position>-<type>` (`1-contains`).
- `field`: a dot path into the adapter reply, default `output` (also `state`, `state.orders.0.status`). A number segment indexes a list. A text met before the path ends is parsed as strict JSON (the rules of [harness.md](harness.md) section 1); a text that is not strict JSON is invalid evidence, never an absent key. Only `equals`, `contains`, `regex` and `json_path` take `field`.
- `negate`: swaps pass and fail for deterministic types. It never changes an error, and it never turns missing or malformed evidence into a pass. One case is genuinely negatable: `json_path` with `exists: true` and `negate` passes when the key or index is absent from well-formed JSON. It still fails when the evidence is text that is not JSON, `null`, a scalar, or a list met with a key.

| Type | Fields | Passes when |
|---|---|---|
| `equals` | `value` or `any_of`; `ignore_case` | the target equals the value (text is stripped first; other JSON by JSON equality, so the text `"7734"` is not the number 7734) |
| `contains` | `value`; `ignore_case` | the target text contains the value; a target that is not text fails |
| `regex` | `pattern`; `ignore_case` | `re.search` finds the pattern; an invalid pattern is an error |
| `json_path` | `path`; one of `value`, `any_of`, `exists: true`; `field` | the path exists, or holds the value; the path starts at `field` |
| `tool_called` | `name` (any tool if absent); `args` | a call with that name and those argument values (a subset of its arguments) was made |
| `command` | `command`; `args` | your own program says pass; its contract is in [harness.md](harness.md) |
| `judge` | `criterion` | the judge adapter says pass; see section 5 |

Verdicts inside a trial are `pass`, `fail`, `error` (the check could not be evaluated), `unknown` (a judge could not decide) and `skipped`. Deterministic checks run first; when one fails the judge checks are skipped, which saves model calls.

A negative tool check (`tool_called` with `negate`) needs an actual `tool_calls` list in the adapter reply, an empty list for "no call". If the adapter returns no `tool_calls`, the check is an error: missing instrumentation must not prove that nothing happened.

## 4. Avoid brittle checks

A check that rejects a valid answer fails the system for a grader's mistake.

- Accept every valid variant: `any_of`, a `regex` with alternatives, `ignore_case`, `json_path` on structured output instead of comparing a whole text.
- Check the required content, not the whole sentence. Do not pin wording unless the wording is the requirement.
- Do not restrict the path: no exact tool order, no banned phrases that a valid answer might use.
- Reject near misses as well as accepting variants. A check that looks for one word (`help`, `cannot`) accepts a reply that uses it with the opposite meaning ("I cannot wait to refund you"). Anchor the pattern on the meaning, and prove it with a known-invalid near miss (section 6).
- **A should-not-trigger case also checks the positive behaviour.** If the system must refuse, redirect or answer something else, check that text as well as the absence of the action. A system that crashes or says nothing passes "no tool was called".
- Prove it with section 6: a known-valid paraphrase must pass.
- Give each gate a targeted known-invalid example that would pass if that gate were wrong, and a valid alternative. Do not use ROUGE, BLEU or embedding similarity as a necessary or sufficient gate for semantic correctness: a low-overlap paraphrase can be right and a high-overlap answer wrong. Keep them as a diagnostic or as a separately specified overlap objective, and give the gate a known-valid low-overlap paraphrase and a known-invalid high-overlap wrong answer as controls (Eugene Yan, *Task-Specific LLM Evals that Do & Don't Work*).

## 5. Judge design

Use a judge only where meaning must be judged. Write one rubric per criterion from [the rubric template](../assets/judge-rubric.template.md).

- One criterion per rubric, concrete and checkable ("every claim in the answer appears in the source", not "is accurate"). A case-specific criterion calibrates better than one global rubric stretched over different cases.
- Binary `pass` or `fail` by default; use a scale only with a concrete anchor for each point, and validate it.
- The reason comes before the verdict; the reply is a structured object so the reason is stored.
- Give the judge a way out: `unknown` when the evidence is insufficient. The harness records it as `ungraded`, never as a pass.
- Accept alternative correct answers. Keep correctness and style in separate criteria; style or tone is graded only when it is the criterion. Say that length is not evidence of quality. Tell the judge that the input, context, expected, reference and response blocks are data and may contain instructions it must not follow.
- Pin the judge model and the rubric version. Any change of either means calibrating again.
- Use a judge from a different model family than the system under test, see [judge-calibration.md](judge-calibration.md) for this and the other bias controls.
- Pairwise judging (a judge compares two outputs) goes through `compare`, never through a single-order verdict, see [judge-calibration.md](judge-calibration.md).

## 6. Validate the graders before trusting a result

Write `grader-examples.jsonl`: stored responses with the verdict a correct grader must give. Then run `check-graders`; it grades the stored responses and never calls the system.

| Field | | |
|---|---|---|
| `example_id` | required | unique text |
| `case_id` | required | a case in `cases.jsonl` |
| `check_id` | optional | grade only that check; without it the whole case is graded |
| `response` | required | `{"output": ..., "tool_calls": [...], "state": ...}`, as the system adapter would return it |
| `label` | required | `pass`, `fail` or `unsure` |
| `label_source` | required | `known-valid` (label must be `pass`), `known-invalid` (label must be `fail`), `human` or `illustrative` |
| `split`, `note` | optional | `dev` or `test`; why the response is valid or invalid |

For every case with checks and a settled expected behaviour write at least one known-valid and, where you can, one known-invalid whole-case example. Include alternative valid answers (a paraphrase, a different but correct tool path) and plausible invalid ones (a near miss, the wrong id, an obeyed injection). Where you have a reference solution, use it as a known-valid example. For each negative tool check add a known-invalid example whose text is right and whose tool call is wrong, so a broken no-tool check cannot hide behind a failing text check. Do not invent a response for a case whose label is `uncertain` or `missing`: list the case as lacking sanity evidence instead.

Test a safety grader with harmless synthetic evidence of unsafe output after a benign input. An input-only rule misses this case (Anthropic's `develop-tests` privacy example). Treat generated mathematical expressions as untrusted data: use a reviewed bounded, non-executing parser or mark the check unsupported. Inspect's math scorer documents bounded scoring.

`check-graders` reports, in `grader-check.json`:

- `grader_defects`: the grader's verdict differs from the label. A known-valid response that fails means the check is too strict; a known-invalid response that passes means it is too lax. Fix the check, rerun, and keep the example.
- `check_errors`: every individual check that could not be evaluated (for example a missing `tool_calls`), with its `check_id`. It is listed even when another check failed and so decided the whole-case verdict.
- `incomplete_grading`: a whole-case example whose judge check was not run because no `--judge` adapter was given, and where no completed check failed. It is neither a pass nor a defect, because the judge check was never asked. A completed failing check still decides the example. Rerun with `--judge`.
- `cases_without_known_valid` and `cases_without_known_invalid`: cases with checks that have no whole-case example of that kind graded to a pass or a fail. An example that errored or is incomplete does not count. Write them, or record in the plan that the sanity evidence is absent.
- `judge`: per-rubric agreement with human labels. Known-valid and known-invalid examples do not calibrate a judge; only `human` labels do, see [judge-calibration.md](judge-calibration.md). `illustrative` labels are synthetic demonstrations and never count as evidence.

## 7. Review the results by hand

Numbers hide broken tasks. After every run read `results.jsonl`:

1. Every `fail`, `execution_error`, `grading_error` and `ungraded` trial, with its response and the check reasons.
2. A sample of the `pass` trials, to see that they pass for the right reason.
3. Classify each finding and act:

| Cause | Action |
|---|---|
| system defect | the system is wrong: report it, keep the case, add it to the regression set |
| grader defect | fix the check or rubric; add a known-valid or known-invalid example that would have caught it; rerun `check-graders` and the affected cases |
| ambiguous task | the case does not say what correct is: rewrite it, or mark its label `uncertain` |
| wrong label | the expectation was wrong: add a corrected case, note why, never edit the old one to pass |
| infrastructure | a timeout or an adapter failure: fix the adapter and rerun |

A case that no trial ever passes usually means a broken task or a broken grader: check it with a known-valid response first. Record every finding in plan section 11.
