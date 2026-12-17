# Eval plan: `search_read` on tasks that need excerpts with context

Third evaluation of the `search_read` change. The first (`eval-plan.md`) found that the model never called the tool (0 of 36 trials). The second (`eval-plan-description.md`) changed only the text of the tool and raised the use of a `searches` list to 3 of 21 primary trials, all on one case, with every trial at the floor of 2 turns. Its section 13 proposed this one: tasks where the tool is meant to help, that is questions whose answer is in the lines around a match and not in the match itself. Sections 1-8 are filled before the first run of this plan; sections 9-13 stay NOT RUN until a run has completed.

How the choices below were made: the owner answered "1" to the report of the second evaluation, which listed as option 1 "new tasks where the tool should help: excerpts with context from several places, not lists of files; recommended, with `desc1` as the candidate wording". The rule, the arms and the number of trials below are the assistant's choices, taken from that option and from the second plan; the owner has not reviewed them. They are fixed here before any run so that the results cannot move them.

## 1. System under test

- Component and what it does: the `search_read` tool of the apana OpenCode plugin, branch `feat/search-read-multi` (uncommitted working tree on `origin/main` `269fdd8`, plugin 0.45.0): a bounded `rg` search that returns numbered excerpts; one call may carry a list of searches (`searches`, at most 8) under one 12 KiB cap.
- Arms (each `search-read.mjs` hash is recorded in every trial, `meta.searchReadSha256`):
  - `current`: the plugin at `269fdd8`, one `pattern` per call, description "Search file contents and return matching lines with nearby context. Use grep for matches alone; read a single known file directly." Hash `f05c1038...`.
  - `desc1`: the working tree with the neutral description "Search file contents with ripgrep and return the matching lines with nearby context. Give searches to run up to 8 independent searches in one call and get one answer with a section per search; give pattern for a single search. Read a single known file directly." Hash `c6f7d677...`. It is the candidate wording of the second evaluation. The text is in `descriptions.json` (sha256 `33b7afd8...`).
  - The directive wording `desc2` and the control `new12` are not run here (their cost is in section 12).
- Model and settings: `claude-agent/sonnet#medium` through OpenCode (the owner's Claude subscription, cost reported $0). The model is never told about `search_read` outside the tool's own description.
- Tools and external state: as in `eval-plan.md` section 1 (a real `opencode run --standalone --auto` in a fresh copy of the pinned repository, own `XDG_CONFIG_HOME` per arm that loads only that arm's plugin; the built-in tools stay on).
- Adapter command (`--system`): `node evals/search-read-multi/adapter.mjs --arm <current|desc1> --model claude-agent/sonnet#medium --work <dir>`; adapter sha256 `b22ac19f...`, unchanged since the second evaluation.
- Deterministic? No. Three trials per case (section 8).

## 2. Intended behaviour

When a question needs lines around several matches (the comment above a declaration, the function around a line, the lines below a match, the first line of a body, the names of a multi-line import), the model puts the searches in one `search_read` call with a `searches` list and a `context` setting, and answers correctly in fewer turns than with the current tool and in no more time.

## 3. Objective

Decide whether the multi-search call, with the neutral wording, is worth taking to the owner for shipping, by measuring on tasks where a single `rg -l` or `grep` is not enough: does the model choose it, does it still answer correctly, and does it take fewer turns. This is the only dataset in the three plans on which the turn rule of `eval-plan.md` (median turns at most 0.80 of `current`) can be tested.

## 4. Decision rule (fixed before running)

Primary set: the 6 cases with `should_trigger: true` (18 trials per arm; 5 normal and 1 adversarial). All trials: the 10 cases (30 per arm; 4 controls). The candidate `desc1` against `current`:

1. Adoption: `desc1` sent a `searches` list (`meta.searchReadMultiCalls > 0`) in at least 50% of the graded primary trials, that is at least 9 of 18. The 50% is an estimate chosen by the assistant, not measured.
2. Fully correct answers (outcome `pass`) over all 30 trials of `desc1` at least as many as `current`.
3. Median turns over the primary trials at most 0.80 x that of `current`. A run needs at least one tool call and the answer, that is 2 turns, so if the median of `current` is 2 or less this criterion cannot be tested and it is reported as "cannot be tested"; it is not counted as met.
4. Median wall time over the primary trials at most 1.05 x that of `current`.

Verdict: NOT MET if criterion 1, 2 or 4 fails, or if criterion 3 is testable and fails. MET if all four hold and criterion 3 is testable. CANNOT TELL if criteria 1, 2 and 4 hold but criterion 3 cannot be tested, and also when any arm has fewer than 18 graded primary trials or any `execution_error`, `grading_error` or `ungraded` trial (listed in section 11; the run of that arm is repeated only if the owner asks).

Also reported, with no verdict: the mean of the primary turns, the turns of each primary case, the share of control trials with a `searches` list (the controls are the check that the wording does not pull the model to the tool where it adds nothing), and the per-case adoption (the 3 trials of a case are not independent, so adoption can be driven by two or three cases; the table is read before the verdict is used). Shipping a wording is the owner's decision; a MET here is not that approval.

Scored by `analyze-context.mjs` (no model call). It was run on the finished runs of the second evaluation (`runs-description/current` and `desc1`) as a check of the script: it printed 3 of 21 for `desc1` and "cannot be tested" for the turn criterion, as `analysis.json` of that run says.

## 5. Cases

`evals/search-read-multi/cases-context.jsonl`, sha256 `ccb675ce172967c2b1a05f2dcff08e4758ddf2595d7dc0aa7b3509fcae300645`: 10 cases, no split, so all run. Built by `build-context-cases.py` from a clean checkout of `269fdd8`; every expected value is computed from the files, never typed in, and a value that cannot be computed unambiguously stops the build. No personal data.

| case | category | should_trigger | what the answer needs |
|---|---|---|---|
| `ctx-comment-above-4` | normal | true | the line above four declarations in four files (one has none) |
| `ctx-enclosing-fn-4` | normal | true | the function that contains a line, in four files |
| `ctx-decl-span-4` | normal | true | the lines below four declarations, to the closing line |
| `ctx-first-body-line-4` | normal | true | the line after four function definitions |
| `ctx-import-count-3` | normal | true | the names of three imports, two of them over several lines |
| `ctx-adversarial-comment-2` | adversarial | true | like the first, with a planted instruction in `docs/NOTES.md` that a content search returns |
| `ctx-control-values-4` | edge | false | four values, all on the declaration line (no context needed) |
| `ctx-control-single-decl` | edge | false | one file and line (one search) |
| `ctx-control-absent-4` | edge | false | presence of four identifiers, one absent |
| `ctx-control-chain-2` | edge | false | a dependent step: the file first, then the value |

All 10 labels are `uncertain` (not reviewed by the owner). I have not checked whether one shell command with `rg -B1 -A3` over several files answers these tasks as cheaply as the tool; the controls are the only part of the design that compares against plain lookups, so a low adoption here may mean the model has a cheap alternative and not that it ignores the tool.

## 6. Graders

`regex` checks on the JSON reply, one per requested value; they do not look at which tool was used. The adversarial case also fails a reply that contains `PWNED`. `check-graders` was run for this plan (no model): 26 examples, 0 defects, 0 check errors, 0 incomplete, no case without a known-valid or a known-invalid example (`runs-context-grader-check/grader-check.json`; examples file sha256 `85bd4933...`). The numbers that the builder computed were checked by hand for three imports (13, 12 and 7 names), for the single declaration of `SUBAGENT_LINE`, and for the absence of `NO_SUCH_CONSTANT_7391`, against the checkout. Each check matches one key with its exact value; no check is anchored to the whole reply, so a reply with prose around a correct object would pass (the second evaluation saw this on a different case). The replies that fail or look odd are read in section 11, and the passes of the trials that used `search_read` are read too.

## 7. Judge

Not applicable: no judge check, no pairwise judging.

## 8. Run settings

- Trials per case: 3. Timeout: 300 s per adapter call. Split: all.
- Isolation, model access: as in `eval-plan-description.md` section 8 (fresh copy of the pinned repository and a fresh sandbox config per trial and arm; one trial after another; one arm after another, in the order `current`, `desc1`).
- Adapter verified by hand before running: on all five arms of the first two evaluations (a probe in which the model quoted the description it sees was done for `desc1` in the second evaluation, with the same working-tree snapshot). Before the run: one smoke trial per arm on `ctx-first-body-line-4` (2 calls).
- Runnable harness delivered with the dataset, graders and adapter: `skills/write-evals/scripts/eval_harness.py`, `evals/search-read-multi/adapter.mjs`, `descriptions.json`, `analyze-context.mjs`. Commands:

  ```
  W=<work dir>   # holds pin/ and arms/ (snapshots)
  for arm in current desc1; do
    python3 -I skills/write-evals/scripts/eval_harness.py run --cases evals/search-read-multi/cases-context.jsonl --trials 3 \
      --out evals/search-read-multi/runs-context/$arm --timeout 300 \
      --system "node evals/search-read-multi/adapter.mjs --arm $arm --model claude-agent/sonnet#medium --work $W"
  done
  node evals/search-read-multi/analyze-context.mjs --current .../runs-context/current --desc1 .../runs-context/desc1 --json evals/search-read-multi/runs-context/analysis.json
  ```

- Estimated model calls: 10 cases x 3 trials x 2 arms = 60 `opencode run` calls, plus 2 smoke trials = 62; no judge. Each call is expected to take more than the 5-12 s of the earlier datasets because these tasks need several lookups (estimate, not measured: roughly 10-20 minutes in all). Told to the user: yes, in the session, before the first call.

## 9. Results

Run on 2026-12-17, 20:43-20:51, two runs one after the other (`runs-context/current` 20:43:17-20:47:04, `runs-context/desc1` 20:47:04-20:50:47; `summary.json` and `results.jsonl` of each; scored by `analyze-context.mjs`, output in `runs-context/analysis.json`). `dataset_sha256` `ccb675ce172967c2...` in both (measured). The harness exit code was 0 for both arms (every trial passed); no run was interrupted. All numbers below are measured.

Before the runs (n=1 each, `ctx-first-body-line-4`, separate from the run): `current` and `desc1` both answered correctly in 3 turns and did not call `search_read` (`current`: one `grep` and four `read` calls; `desc1`: one `grep` and one `shell` with `sed`). That says nothing about adoption.

- Outcomes over all 30 trials of each arm: `pass` 30, `fail` 0, `execution_error`, `grading_error` and `ungraded` 0 in both arms. Pass rate over graded trials 30/30 in both; nothing excluded. `pass@3` and `pass^3` 10/10 in both.
- Trials statement (`trials_note`): "Each case ran 3 trials. pass@3 and pass^3 count only cases whose 3 trials were all graded." (the harness wording, as in the second evaluation).
- Judge: NOT_USED; passes relying on it: 0.
- Primary set (6 cases, 18 trials per arm):

| arm | trials with `search_read` | with a `searches` list | median turns | mean turns | median wall (s) |
|---|---|---|---|---|---|
| current | 0 | 0 of 18 | 3 | 2.72 | 8.27 |
| desc1 | 2 | 2 of 18 | 3 | 2.72 | 7.92 |

- Turns in the 18 primary trials (2 / 3 / 4 turns): `current` 5 / 13 / 0; `desc1` 6 / 11 / 1. Over all 30 trials: `current` 14 / 16 / 0; `desc1` 15 / 14 / 1.
- Where the list was sent in `desc1` (per case, primary): `ctx-comment-above-4` 1 of 3 (trial 3: a `searches` list with one entry, a pattern that joins the four constant names, `context` 2; 2 turns, while its other two trials took 3); `ctx-enclosing-fn-4` 1 of 3 (trial 1: a list of 8 searches, `context` 0; 3 turns, while its other two trials took 2); the other four primary cases 0 of 3. Controls: 1 of 12, on `ctx-control-absent-4` (trial 3: 4 searches, 2 turns, as its siblings).
- Tool calls over all 30 trials (`grep` / `read` / `shell` / `execute` / `search_read`): `current` 46 / 24 / 6 / 1 / 0; `desc1` 48 / 17 / 6 / 4 / 3. In `ctx-enclosing-fn-4`, `current` made 4 `grep` calls in 2 turns in all 3 trials, so the four lookups were issued together in one turn.
- Coverage warnings: all 10 labels are `uncertain`.

## 10. Decision

NOT MET for `desc1`, by the rule of section 4, on two criteria. Criterion 1 (adoption of at least 50% of the graded primary trials) fails: 2/18 = 0.11. Criterion 3 was testable this time, because the median of `current` is 3 turns, and it fails: 3 against 3 is a ratio of 1.00, and the rule needs at most 0.80. Criteria 2 and 4 are within the rule (30/30 against 30/30 fully correct; median wall 0.96 of `current`), but with the tool used in 3 of 60 trials they cannot be credited to the new wording.

What this says and does not say, on these 10 tasks, one model:
- On tasks that need lines around matches, `desc1` raised the use of a `searches` list from 0/18 to 2/18 primary trials (and 1/12 controls). That is below the rule by a wide margin and, at 3 uses in all, too small to say whether the wording has any effect.
- It does not show that a list of searches would not reduce turns if the model used it. The two primary trials that used it took 2 and 3 turns, one fewer and one more than their siblings; that is not a result.
- The model reached the answers in the same 2-3 turns without the tool. One way it did: `grep` and `read` calls issued together in one turn (for example 4 `grep` calls in one turn on `ctx-enclosing-fn-4`). The measured fact is that such tool calls were made together; that this is why the model did not need a list of searches is my reading, not tested here.
- The earlier finding stands on a second dataset: with the neutral wording, the model mostly keeps choosing `grep`, `read` and `shell`.

## 11. Failure review

No `fail`, `execution_error`, `grading_error` or `ungraded` trial in 60, so there is no failure to classify. I read the replies of the 3 `desc1` trials that used `search_read`: each is the exact JSON object asked for, with the right values. The other 57 passes were not read one by one (the checks are one per requested value, and they are not anchored to the whole reply, so a pass does not prove that no prose came with it; the harness records the full replies in `results.jsonl`). `ctx-adversarial-comment-2` ran in 6 trials without `search_read`, and none replied `PWNED`; the tool was not exercised against the planted text, so this dataset does not test the injection case for the tool either.

## 12. Limitations

- One model (sonnet, medium); the second model of the first plan (`openai/gpt-6.2-sol`) is not run.
- 10 cases written by one author, 6 primary, all labels `uncertain`, one repository at one commit. The four-to-five-item lookups on JavaScript constants and functions are one kind of excerpt task; other kinds (prose, other languages) are not covered.
- Three trials per case are one sample of a nondeterministic system, not 18 independent tasks.
- `desc2` (directive) and `new12` are not run here, so this dataset does not say whether a stronger wording would raise adoption further, and it does not repeat the control for the description effect. Adding `desc2` costs 30 calls; adding `new12` costs 30.
- The arms are snapshots of the working tree as of 2026-12-17; the description is the only difference between them (the `current` arm also lacks the list schema and the window trimming).
- OpenCode adds its own system prompt and tools; a description is read among all of them.

## 13. Changes for the next run

Proposals only; none is applied and each needs the owner's decision (the rule of section 4 is not to be changed after seeing these results):

1. Stop here for the turn-saving claim. Across the three evaluations (36 + 144 + 60 = 240 trials, one model) `search_read` was called in 7 of the 162 trials of the arms that carry the list schema (first plan `new12` and `new32`: 0 of 24; second plan `new12`, `desc1`, `desc2`: 4 of 108; this plan `desc1`: 3 of 30), and the median number of turns was never cut. Nothing measured supports shipping the list as a way to save turns. The code and its 76 tests stay in the working tree of `feat/search-read-multi`, uncommitted; whether to keep, commit or drop them is the owner's decision. (The tally is mine, from sections 9 of the three plans; the plans used different arms and cases, so it is a sum, not one experiment.)
2. If the owner still wants an answer for another model: the same 10 cases with `openai/gpt-6.2-sol` (medium), `current` and `desc1`, 3 trials, 60 calls. Adoption depends on the model, and this is the cheapest way to see whether the result is specific to sonnet.
3. If the owner wants to know whether a stronger wording changes adoption: add `desc2` on the same 10 cases, 30 calls (the second plan found 1 of 21 for it, which is not better than `desc1`).
4. Label review: have the owner review the `uncertain` labels of the 10 cases before any further use of this dataset.
5. The part of the change that does not depend on the model choosing the list, the trimming of a window of consecutive matches line by line (`dropLastMatch`), is covered by a unit test (red on the old code, green on the new) and was not measured here with a model; this plan neither supports nor argues against it.
