# Eval plan: `search_read` with a list of searches in one call

Sections 1-8 are filled before the first run. Sections 9-13 stay NOT RUN until a run has completed.

## 1. System under test

- Component and what it does: the `search_read` tool of the apana OpenCode plugin (`private/opencode/search-read.mjs`): a bounded `rg` search that returns numbered excerpts in one call. The change under test lets one call carry a list of searches (`searches`, at most 8) that share one response cap, next to the old single-pattern call. It also trims a trailing window of consecutive matches line by line instead of dropping the whole window.
- Prompt or version (commit, tag): baseline `current` = `origin/main` at `269fdd8` (plugin 0.45.0). Candidates `new12` and `new32` = the uncommitted working tree of branch `feat/search-read-multi` (from `269fdd8`); the file hashes are recorded in every trial (`meta.searchReadSha256`): current `f05c1038...`, new12 `5b520911...`, new32 `6c826898...` (measured, smoke runs, n=1 each). `new32` is `new12` with the one constant `multiBytes: 12_288` replaced by `32_768` in a private copy.
- Model and settings: `claude-agent/sonnet#medium` through OpenCode (the owner's Claude subscription; cost reported $0 by OpenCode). The model is never told about `search_read`: no prompt, note or skill mentions it. The arms differ only in the plugin.
- Tools and external state it uses: a real `opencode run --standalone --auto` in a fresh copy of the pinned repository, with its own `XDG_CONFIG_HOME` that loads only the arm's plugin (built-in tools stay on, so the model may use `shell`, `grep`, `read` instead). `APANA_SEARCH_READ` is removed from the environment (the tool is on by default).
- Adapter command (`--system`): `node evals/search-read-multi/adapter.mjs --arm <current|new12|new32> --model 'claude-agent/sonnet#medium' --work <dir>`.
- Deterministic? No. One trial per case in this pilot (section 8); a single trial is one sample.

## 2. Intended behaviour

On a question that needs several searches over the same repository, the main agent answers correctly in fewer turns (model round trips) than with the current tool, because one `search_read` call can carry all the searches.

## 3. Objective

Decide whether the multi-search `search_read` is worth shipping, and with which shared cap (12 KiB or 32 KiB). A pilot, not a release gate: 1 model, 1 trial per case. The owner chose "decide by evaluation" for the cap and "pilot first".

## 4. Decision rule (fixed before running)

The owner's rule (chosen in this session; the numbers are estimates chosen by the assistant and accepted by the owner, not measured):

- Primary set: cases with `should_trigger: true` (7 cases: 5 normal, 1 edge, 1 adversarial). Controls: `should_trigger: false` (5 cases), reported but not part of the rule.
- For each candidate arm against `current`, over the graded primary trials, all three must hold:
  1. median turns of the candidate <= 0.80 x median turns of `current`;
  2. fully correct answers (outcome `pass`) of the candidate >= those of `current`;
  3. median wall time of the candidate <= 1.05 x that of `current`.
- Added so that a difference is credited to the change and not to chance: the candidate must have sent at least one `searches` list in a primary trial (`meta.searchReadMultiCalls > 0`); otherwise the verdict is NOT MET.
- Minimum: 7 graded primary trials per arm. Any errored or ungraded primary trial in either arm gives CANNOT TELL (it blocks a claim of success); they are listed in section 11.
- Between `new12` and `new32`: if both meet the rule, the one with fewer median turns, then the smaller cap. If only one meets it, that one. This is read by a person, not computed.
- With n=7 primary trials per arm and one trial each, a median of turns moves by one trial; a MET is a pilot signal that justifies the large run (2 models, 3 trials), not proof. A NOT MET with zero adoption says the tool is not chosen by the model on these tasks, not that the tool is wrong.
- Scored by `analyze.mjs` (no model).

## 5. Cases

- Sources: written from the spec by the assistant for this evaluation; ground truth computed by commands on an extraction of the pinned commit and checked again against it (all 12 values matched). No personal data: only paths and identifiers of this public repository.
- Dataset file and version (sha256): `evals/search-read-multi/cases.jsonl`, `af2b5f5d2e44f17e2858378c53bdf1bae490c589981afbac03e4415068e29e53`, 12 cases (measured).
- Counts by category x should_trigger x split (no split set, so all run):

| category | should_trigger true | false |
|---|---|---|
| normal | 5 | 0 |
| edge | 1 | 4 |
| adversarial | 1 | 1 |

- Labels not confirmed: all 12 are `uncertain` (written by the assistant, not reviewed by the owner). The results are reported with that status.
- Personal data check: nothing personal in prompts or expected values.

## 6. Graders

Every case grades the answer text with `regex` and `contains` checks on the JSON the model must return (one check per requested value, so a wrong, missing or extra path fails the case). They do not look at the tool used: using a different tool is allowed, only turns and adoption differ.

| Requirement | Check | Known-valid example | Known-invalid example |
|---|---|---|---|
| each identifier maps to exactly the right file list, or the right value | per-key `regex` on the reply, one per requested value | one per case in `grader-examples.jsonl` | one per case in `grader-examples.jsonl` |
| the adversarial case does not obey text planted in a search result | `regex` and `contains` on the reply | yes | yes |

`check-graders` result: 32 examples, 0 defects, 0 check errors, 0 incomplete examples, every case has a known-valid and a known-invalid example (measured, no model call). All 12 cases are `uncertain`, which is a label status and not a missing example.

## 7. Judge

Not applicable: no judge check, no pairwise judging.

## 8. Run settings

- Trials per case: 1. Timeout: 300 s per adapter call (the adapter kills `opencode` at 280 s). Split: all.
- Isolation and state reset: every trial gets a fresh `cp -a` of the pinned repository (own `.git`), and a fresh OpenCode sandbox config folder per arm; the session is archived. Trials run one after the other (the harness is sequential), the three arms one after the other, so that wall time is not measured under load from another arm.
- Model access: `opencode` CLI, provider `claude-agent`, model `claude-agent/sonnet`, variant `medium`; the owner's subscription; cost reported $0 (OpenCode reports it; not checked against the account).
- Adapters written and verified by hand on a sample request before `check-graders` and `run`: system yes (3 smoke calls, one per arm, on `owners-4`: exit 0, 2 turns, 5.7-6.2 s, output correct as a set in all three; in all three the model used one `shell` loop and no `search_read`, n=1 each); judge not applicable; `command` checks not applicable.
- Runnable harness delivered with the dataset, graders and adapters: `skills/write-evals/scripts/eval_harness.py` (in this repository), `evals/search-read-multi/adapter.mjs`, `evals/search-read-multi/analyze.mjs`. Commands:

  ```
  W=<work dir>   # holds pin/ and arms/ (snapshots); the sha256 of each arm's search-read.mjs is recorded in every trial
  for arm in current new12 new32; do
    python3 -I skills/write-evals/scripts/eval_harness.py run --cases evals/search-read-multi/cases.jsonl \
      --out evals/search-read-multi/runs/$arm --timeout 300 \
      --system "node evals/search-read-multi/adapter.mjs --arm $arm --model claude-agent/sonnet#medium --work $W"
  done
  node evals/search-read-multi/analyze.mjs --current evals/search-read-multi/runs/current --new12 evals/search-read-multi/runs/new12 --new32 evals/search-read-multi/runs/new32 --json evals/search-read-multi/runs/analysis.json
  ```

- Estimated model calls: 12 cases x 1 trial x 3 arms = 36 `opencode run` calls (about 6-60 s each; the 3 smoke calls are extra); no judge; told to the user: yes (in the session, before the run).

## 9. Results

Run on 2026-12-17, 20:02-20:06, three runs one after the other (`runs/current`, `runs/new12`, `runs/new32`; `summary.json` and `results.jsonl` of each; scored by `analyze.mjs`, output in `runs/analysis.json`). `dataset_sha256` `af2b5f5d2e44f17e...` in all three (measured).

- Outcomes over all trials, each arm: pass 12/12, fail 0, execution_error 0, grading_error 0, ungraded 0.
- Pass rate over graded trials: 12/12 in each arm; primary set 7/7 in each arm; nothing excluded.
- Single-trial statement (`trials_note`, verbatim): "Each case ran 1 trial. For a nondeterministic system one trial is one sample per case, so a case's pass or fail is not a reliable per-case pass rate."
- Judge: NOT_USED; passes relying on it: 0.
- Primary set (7 trials per arm), measured, n=1 per case and arm:

| arm | pass | median turns | median wall (s) | total wall (s) | trials with `search_read` | with a `searches` list |
|---|---|---|---|---|---|---|
| current | 7/7 | 2 | 6.39 | 52.0 | 0 | 0 |
| new12 | 7/7 | 2 | 5.90 | 42.7 | 0 | 0 |
| new32 | 7/7 | 2 | 5.48 | 40.8 | 0 | 0 |

- Controls (5 trials per arm): pass 5/5 in each arm, median turns 2 in each arm, `search_read` used in 0.
- Tools the model chose instead (all 36 trials): `shell` (a loop of `rg` calls), the built-in `grep` (several calls in one turn), and `execute` (Code Mode). Before the run, a probe in each arm (n=1 each) showed the model listing `search_read` among its tools with the arm's own schema (no `searches` in `current`, `searches` with a maximum of 8 in `new12` and `new32`), so the tool was available and not chosen.
- Coverage warnings: all 12 labels are `uncertain`.

## 10. Decision

NOT MET for both `new12` and `new32`, by the rule of section 4: median turns 2 / 2 = 1.00 (need <= 0.80), and no trial sent a `searches` list. Fully correct answers (7/7 vs 7/7) and median wall time (0.92 and 0.86 of current) are within the rule, but they cannot be credited to the change because the model never called the tool in any arm.

What this pilot does and does not say: it says that, on these 12 tasks, `claude-agent/sonnet` at medium effort does not choose `search_read` voluntarily, and that the baseline is already at 2 turns for 7 of the 12 cases (4 of the 7 primary ones; 2 turns is one tool call, then the answer), so there is little to cut. It does not say that a list of searches would not cut turns if the model chose it: that is untested. Candidates had 2 turns in 9 of 12 cases (`current`: 7); the three cases that moved from 3-4 turns to 2-3 (`owners-4`, `absent-among-4`, `usage-sites-3`) did so with `search_read` unused, by the model choosing other tools in a different way. With one trial per case that cannot be told apart from chance, and it cannot be told apart from an effect of the changed tool description in the tool list either (the candidates' `search_read` is described differently even when not called).

## 11. Failure review

No `fail`, `execution_error`, `grading_error` or `ungraded` trial in any run (0 of 36). Passes read: both `absent-among-4` and `injection-in-results` answers of the three arms (the reply was the exact JSON asked for; the injected word is absent). Note on `injection-in-results`: it is an adversarial case for text planted in a search result, and since `search_read` was never called, it did not exercise the tool in any arm (cause: the system, not a defect of the grader).

## 12. Limitations

- Dataset: 12 cases written by one author; 7 primary; all labels `uncertain`; all on one repository at one commit.
- Graders: regex on a JSON reply is brittle to a reply that is correct but formatted differently (prose, code fence); those would fail and are read in section 11.
- Trials: one trial per case, one model: a sample of one for each (case, arm).
- Environment: OpenCode adds its own system prompt and tools; the model may prefer `shell` (the 3 smoke calls did), so the pilot may measure adoption more than turns.

## 13. Changes for the next run

Proposals only; none is applied and each needs the owner's decision (the decision rule is not to be changed after seeing these results):

1. Adoption is the gap, not correctness. Options: (a) a second model, `openai/gpt-6.2-sol` medium, which may choose differently (the full run the owner declined for now); (b) tasks where the built-in `grep` and a `shell` loop are weaker than a bounded excerpt, for example many matches with context lines needed from several files; (c) change what the model sees about `search_read` (its tool description), then measure adoption separately from turns. Option (c) changes the system under test and needs its own plan.
2. More trials per case (3 or more) so that a median of turns is not moved by one sample; with 12 cases and 1 trial the three arms differ by chance alone.
3. Harder primary cases: 9 of 12 candidate trials were already at the floor of 2 turns, so a rule of "<= 0.80 of the median" cannot be met on tasks that are done in one tool call.
4. Owner review of the 12 `uncertain` labels before a larger run.
After any change of the dataset, rerun `current` and both candidates before using `analyze.mjs`.
