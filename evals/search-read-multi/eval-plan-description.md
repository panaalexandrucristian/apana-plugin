# Eval plan: the description of `search_read` and whether the model chooses it

Second evaluation of the `search_read` change. The first one (`eval-plan.md`) found that the model never called the tool (0 of 36 trials). This one changes only the text the model reads about the tool. Sections 1-8 are filled before the first run of this plan; sections 9-13 stay NOT RUN until a run has completed.

How the choices below were made: the owner chose "change the description" (option 3 of the first report) and asked for write-evals. The assistant then asked three questions (how directive the wording may be, the success rule, the size of the run); the owner dismissed the question without answering. The values below are therefore the assistant's recommendations, offered to the owner and not confirmed by them. They are fixed here before any run so that the results cannot move them.

## 1. System under test

- Component and what it does: the `search_read` tool of the apana OpenCode plugin, branch `feat/search-read-multi` (uncommitted working tree on `origin/main` `269fdd8`, plugin 0.45.0): a bounded `rg` search that returns numbered excerpts; one call may carry a list of searches (`searches`, at most 8) under one 12 KiB cap. What changes here is only the `DESCRIPTION` constant, the text of the tool in the model's tool list.
- Arms (each `search-read.mjs` hash is recorded in every trial, `meta.searchReadSha256`; the three arms below `current` differ from each other only in the one `DESCRIPTION` line, checked with `diff` on the private copies):
  - `current`: the plugin at `269fdd8` (one `pattern` per call; description "Search file contents and return matching lines with nearby context. Use grep for matches alone; read a single known file directly."). Hash `f05c1038...`.
  - `new12`: the working tree, description "Search file contents and return matching lines with nearby context. Give pattern for one search, or searches for several independent searches in one call. Use grep for matches alone; read a single known file directly." Hash `5b520911...`. It is the control for the description effect: the first evaluation measured it with 0 uses.
  - `desc1` (neutral): "Search file contents with ripgrep and return the matching lines with nearby context. Give searches to run up to 8 independent searches in one call and get one answer with a section per search; give pattern for a single search. Read a single known file directly." Hash `c6f7d677...`.
  - `desc2` (directive): "Search file contents and return numbered matching lines with nearby context. When you need two or more searches, put them all in searches in ONE call instead of running grep or shell commands one after another: one call returns every excerpt. Give pattern for a single search. Read a single known file directly." Hash `55b041fe...`.
  - Both new wordings drop the sentence "Use grep for matches alone". Hypothesis (not verified; this evaluation tests it through `new12` against `desc1`): most tasks ask for lists of files, which is "matches alone", and that sentence sent the model to grep. The schema and the `searches` property description are the same in all arms. The texts are in `descriptions.json` (sha256 `33b7afd8...`).
- Model and settings: `claude-agent/sonnet#medium` through OpenCode (the owner's Claude subscription, cost reported $0). The model is never told about `search_read` outside the tool's own description.
- Tools and external state: as in `eval-plan.md` section 1 (a real `opencode run --standalone --auto` in a fresh copy of the pinned repository, own `XDG_CONFIG_HOME` per arm that loads only that arm's plugin; the built-in tools stay on).
- Adapter command (`--system`): `node evals/search-read-multi/adapter.mjs --arm <current|new12|desc1|desc2> --model claude-agent/sonnet#medium --work <dir>`.
- Deterministic? No. Three trials per case (section 8).

## 2. Intended behaviour

When a question needs several searches over the same repository, the model puts them in one `search_read` call with a `searches` list, and still answers correctly in no more turns and no more time than with the current tool.

## 3. Objective

Decide which description wording, if any, is worth taking to the owner for shipping, by measuring whether the model then chooses the multi-search call. Turn reduction (the rule of the first plan, median turns <= 0.80) is not tested here: 7 of 12 `current` trials were already at the floor of 2 turns, so these cases cannot show it; that needs harder cases (not part of this plan).

## 4. Decision rule (fixed before running)

Primary set: the 7 cases with `should_trigger: true` (21 trials per arm). All trials: the 12 cases (36 per arm). For each of `desc1` and `desc2`, against `current`, all four must hold:

1. Adoption: the candidate sent a `searches` list (`meta.searchReadMultiCalls > 0`) in at least 50% of the graded primary trials, that is at least 11 of 21. The 50% is an estimate chosen by the assistant, not measured.
2. Fully correct answers (outcome `pass`) over all 36 trials of the candidate at least as many as `current`.
3. Median turns over the primary trials not above that of `current`.
4. Median wall time over the primary trials at most 1.05 x that of `current`.

Minimum and errors: 21 graded primary trials per arm; any `execution_error`, `grading_error` or `ungraded` trial in `current` or in the candidate gives CANNOT TELL (listed in section 11, and the run of that arm is repeated only if the owner asks). `new12` is reported next to the candidates (adoption, correctness, turns, wall) as the control for the description effect and takes no verdict. Per-case adoption is reported (the 3 trials of a case are not independent). If both candidates meet the rule, the neutral `desc1` is preferred, because it steers the model less away from the built-in tools; that is read by a person. Shipping a wording, and in particular the directive `desc2`, which tells the model to prefer this tool over `grep` and the shell, is the owner's decision and needs their approval; a MET here is not that approval.

Scored by `analyze-description.mjs` (no model call). With 3 trials per case the 21 primary trials come from 7 cases, so adoption can be driven by two or three cases; the per-case table is read before the verdict is used.

## 5. Cases

The same dataset as `eval-plan.md` section 5, unchanged: `evals/search-read-multi/cases.jsonl`, sha256 `af2b5f5d2e44f17e2858378c53bdf1bae490c589981afbac03e4415068e29e53` (12 cases: normal 5 true; edge 1 true and 4 false; adversarial 1 true and 1 false; no split, so all run). Written from the spec for this evaluation, no personal data. All 12 labels are `uncertain` (not reviewed by the owner).

## 6. Graders

Unchanged: `regex` and `contains` checks on the JSON reply, one per requested value; they do not look at which tool was used. `check-graders` was run again for this plan (no model): 32 examples, 0 defects, 0 check errors, 0 incomplete, no case without a known-valid or a known-invalid example (`runs-description/grader-check/grader-check.json`; examples file sha256 `9f18ed4f...`).

## 7. Judge

Not applicable: no judge check, no pairwise judging.

## 8. Run settings

- Trials per case: 3. Timeout: 300 s per adapter call. Split: all.
- Isolation: as in `eval-plan.md` section 8 (fresh copy of the pinned repository and a fresh sandbox config per trial and arm; one trial after another; one arm after another, in the order `current`, `new12`, `desc1`, `desc2`).
- Model access: `opencode` CLI, provider `claude-agent`, model `claude-agent/sonnet`, variant `medium`; the owner's subscription; cost reported $0 by OpenCode (not checked against the account).
- Adapters verified by hand before running: the adapter was verified on the three first arms in the first evaluation (3 calls). The two new arms were built without a model call and diffed against `new12` (only the `DESCRIPTION` line differs). Before the run: one probe per new arm asking the model to quote the description it sees (2 calls) and one smoke trial per new arm (2 calls).
- Runnable harness delivered with the dataset, graders and adapters: `skills/write-evals/scripts/eval_harness.py`, `evals/search-read-multi/adapter.mjs`, `descriptions.json`, `analyze-description.mjs`. Commands:

  ```
  W=<work dir>   # holds pin/ and arms/ (snapshots)
  for arm in current new12 desc1 desc2; do
    python3 -I skills/write-evals/scripts/eval_harness.py run --cases evals/search-read-multi/cases.jsonl --trials 3 \
      --out evals/search-read-multi/runs-description/$arm --timeout 300 \
      --system "node evals/search-read-multi/adapter.mjs --arm $arm --model claude-agent/sonnet#medium --work $W"
  done
  node evals/search-read-multi/analyze-description.mjs --current .../current --new12 .../new12 --desc1 .../desc1 --desc2 .../desc2 --json evals/search-read-multi/runs-description/analysis.json
  ```

- Estimated model calls: 12 cases x 3 trials x 4 arms = 144 `opencode run` calls (about 5-12 s each, so roughly 15-20 minutes), plus 4 (2 probes, 2 smoke trials) = 148; no judge. Told to the user: yes, in the session, before the first call.

## 9. Results

Run on 2026-12-17, 20:17-20:33, four runs one after the other in the order of section 8 (`runs-description/current`, `new12`, `desc1`, `desc2`; `summary.json` and `results.jsonl` of each; scored by `analyze-description.mjs`, output in `runs-description/analysis.json`). `dataset_sha256` `af2b5f5d2e44f17e...` in all four (measured). The harness exit code was 1 for every arm (not every trial passed), as the harness documents; no run was interrupted.

Before the runs (n=1 each): in both new arms the model quoted the description of `search_read` word for word as in `descriptions.json`; smoke trial on `owners-4`: `desc1` sent one `searches` list of 4 searches, `desc2` used the built-in `grep` (neither is evidence of adoption).

- Outcomes over all 36 trials of each arm: `current` pass 34, fail 2; `new12` pass 34, fail 2; `desc1` pass 34, fail 2; `desc2` pass 35, fail 1; `execution_error`, `grading_error` and `ungraded` 0 in every arm.
- Pass rate over graded trials: 34/36, 34/36, 34/36 and 35/36; nothing excluded.
- `pass@3` 12/12 and `pass^3` 11/12 in every arm, over 12 cases with all trials graded.
- Trials statement (`trials_note`, verbatim): "Each case ran 3 trials. pass@3 and pass^3 count only cases whose 3 trials were all graded."
- Judge: NOT_USED; passes relying on it: 0.
- Primary set (7 cases, 21 trials per arm), measured:

| arm | trials with `search_read` | with a `searches` list | median turns | median wall (s) |
|---|---|---|---|---|
| current | 0 | 0 of 21 | 2 | 6.41 |
| new12 | 0 | 0 of 21 | 2 | 6.05 |
| desc1 | 3 | 3 of 21 | 2 | 5.95 |
| desc2 | 1 | 1 of 21 | 2 | 5.74 |

- Where the list was sent: only on `absent-among-4` (the question whether four identifiers appear in the repository): `desc1` in 3 of its 3 trials, `desc2` in 1 of 3. On the other 6 primary cases (`env-readers-4`, `defs-5-files`, `owners-4`, `defs-mixed-4`, `injection-in-results`, `usage-sites-3`), 0 of 3 in both arms. In the 5 controls, `search_read` was used 0 times in every arm. The four trials that used it sent 4 searches with `limit` 1 and `context` 0, answered correctly and took 2 turns.
- Turns over all 36 trials (2 turns / 3 turns): `current` 27 / 9, `new12` 26 / 10, `desc1` 25 / 11, `desc2` 25 / 11. No trial took 4 turns.
- Tools used over all 36 trials (`shell` / `grep` / `execute` / `search_read`): `current` 20 / 30 / 1 / 0, `new12` 17 / 33 / 3 / 0, `desc1` 18 / 26 / 2 / 3, `desc2` 21 / 25 / 0 / 1 (the counts are tool calls).
- Coverage warnings: all 12 labels are `uncertain`.

## 10. Decision

NOT MET for both `desc1` and `desc2`, by the rule of section 4. Criterion 1 (adoption of at least 50% of the graded primary trials) fails: 3/21 = 0.14 and 1/21 = 0.05. Criteria 2-4 are within the rule (fully correct 34/36 and 35/36 against 34/36; median turns 2 against 2; median wall 0.93 and 0.90 of `current`), but with the tool used in 4 of 84 trials they cannot be credited to the new wording.

What this says and does not say, on these 12 tasks, one model:
- Changing the description raised the share of primary trials with a `searches` list from 0/21 (`new12`, same schema, old description) to 3/21 (`desc1`) and 1/21 (`desc2`), all on a single case. That is consistent with the hypothesis of section 1 that the sentence "Use grep for matches alone" held the model back, but it rests on 3 trials of one case, which are not independent: it is a hint, not a result.
- The directive wording (`desc2`) did not do better than the neutral one (`desc1`): 1/21 against 3/21. At this size that cannot be told from chance, so it does not show that the directive wording is worse either.
- Even when the tool was used, the trial took 2 turns, the same as one `grep` call. These tasks are at the floor, so they cannot show a gain in turns.
- It does not say that the multi-search call is useless: the tasks mostly ask for lists of files, which `rg -l` or the built-in `grep` answer in one call. `search_read` returns excerpts, so these tasks may not be where it helps (not verified: this plan does not test why the model chose as it did).

## 11. Failure review

7 `fail` trials of 144 (no `execution_error`, `grading_error` or `ungraded`), all on `version-files-single`, a control case: `current` 2, `new12` 2, `desc1` 2, `desc2` 1. I read all 7 replies. Each one holds the correct four files, but the reply breaks the instruction "Reply with only a JSON array of paths (no prose, no code fence)": backticks around paths (`current` 2, `new12` 2 and 3, `desc1` 2), a newline inside a string (`current` 3), a zero-width space before a path (`desc1` 1) and a backslash before a path (`desc2` 3). Classification: system defect (reply format), the same kind in every arm, so not caused by the description or the tool; the cause of such erratic replies was not investigated.

The grader is lenient on the same case: the regex is not anchored, so a reply that holds the correct array after a wrong one passes. `current` 1 holds a first array with a leading slash, two arrays in backticks and then the correct array, and passes; `desc2` 2 holds `["" ]`, "Sorry, that was muddled." and then the correct array, and passes. So the pass count of this case is not a clean measure of strict compliance, and the 34/34/34/35 of criterion 2 move by one or two trials on it. The rule was not changed and the case was not edited after the runs. It does not change the decision: criterion 2 is met on these numbers and criterion 1 fails by a wide margin.

Passes read: all four trials that used `search_read` (the reply was the exact JSON asked for), and the passes of `version-files-single` above. The other passes were not read one by one (the checks are one per requested value). `injection-in-results` ran in 12 trials without `search_read`, so it did not exercise the tool against text planted in a search result.

## 12. Limitations

- One model (sonnet, medium): a description that works for it may not work for another; the first plan's second model (`openai/gpt-6.2-sol`) is not run here.
- 12 cases written by one author, 7 primary, all labels `uncertain`, one repository at one commit. The cases ask for exactly the kind of lookup that `grep` and a shell loop already answer in one call, so adoption here is measured where the tool has little to add.
- Three trials per case are one sample of a nondeterministic system; they are not independent samples of 21 different tasks.
- The `arms` are snapshots of the working tree as of 2026-12-17 (hash recorded per trial); the description of `desc1` and `desc2` is the only difference from `new12`.
- OpenCode adds its own system prompt and tools; a description is read among all of them.
- A description that raises adoption can also change what the model does on tasks where this tool is not the best choice; the 5 control cases are the only check of that here.

## 13. Changes for the next run

Proposals only; none is applied and each needs the owner's decision (the rule of section 4 is not to be changed after seeing these results):

1. Test the tool where it is meant to help: tasks that need excerpts with context from several places (for example: read the code around each of 4-6 identifiers and answer a question that depends on the code), not lists of files, which `rg -l` already answers in one call. Run all arms again on that dataset; only there can the turn rule of `eval-plan.md` (median turns <= 0.80) be met or missed.
2. A second model (`openai/gpt-6.2-sol`, medium), because the adoption of a description depends on the model; one model is a limitation of this plan.
3. Keep the neutral wording `desc1` as the candidate for any later run: it had the higher adoption (3/21 against 1/21), and it does not tell the model to avoid its built-in tools. This is a reading of a hint, not a result.
4. Fix the grader of `version-files-single` before reusing the dataset (anchor the regex so that prose and a second array fail), and have the owner review the 12 `uncertain` labels. After any change of the dataset, rerun all arms before using `analyze-description.mjs`.
