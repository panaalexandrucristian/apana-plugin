# Eval plan: a variant in which the model uses `search_read` as intended

Fourth evaluation of the `search_read` change. The first three (`eval-plan.md`, `eval-plan-description.md`, `eval-plan-context.md`) found that with the tool description alone the model almost never sends a `searches` list (7 of 162 trials of the list-schema arms). The owner then set the goal: "use write-evals until you reach a variant that uses the new tool properly". This plan is the search for that variant: it tunes the guidance the model gets on a dev set, and a variant counts only if it then passes the same rule on a held-out set that was built before any variant ran. Sections 1-8 are filled before the first run of this plan; sections 9-13 stay NOT RUN until a run has completed.

The rule, the arms, the sets and the trial counts below are the assistant's choices (the owner set the goal, not these numbers); they are fixed here before any run so that results cannot move them.

## 1. System under test

- Component: the `search_read` tool of the apana OpenCode plugin, branch `feat/search-read-multi` (uncommitted working tree on `origin/main` `269fdd8`, plugin 0.45.0): one call may carry `searches` (at most 8) that share one 12 KiB cap, and returns numbered excerpts with context.
- What varies: the guidance the model gets about when to call it. A variant is an entry of `variants.json` with any of: `description` (the tool description, patched into a private copy of `search-read.mjs`), `agents` (a note written as the global `AGENTS.md` of the arm's OpenCode config folder, the way `opencode-shell-guard` writes its note into the real `~/.config/opencode/AGENTS.md`), `guidance` (text pushed into `system` by a context hook). The adapter rebuilds an arm's snapshot when its variant changes and records the `search-read.mjs` hash in every trial (`meta.searchReadSha256`).
- Found before this plan (probes, n=1 each, 2026-12-17, `claude-agent/sonnet#medium`): text that a plugin pushes into `system` through `ctx.session.hook("context")` did not reach the model (the hook was called with a 4-entry `system` array; the model, asked to quote any text containing a phrase of the note, answered ABSENT). The same note written as the global `AGENTS.md` of the sandbox did reach it (the model quoted it and named the file). So `guidance` is not used for this provider; `agents` is.
- Arms: `current` (the plugin at `269fdd8`, hash `f05c1038...`) and the candidate variants `ag1`, `ag2`, ... of `variants.json`. The first candidate, written before any run: `ag1` = the `desc1` description (third evaluation) and an `AGENTS.md` note that says when to send one call with `searches` and when to use grep, glob or read instead (text in `variants.json`, sha256 `42e9dd65...` at the time of writing).
- Model and settings: `claude-agent/sonnet#medium` through OpenCode (the owner's Claude subscription). A variant that passes on it is then run once more on `openai/gpt-6.2-sol` (the model of the owner's real sessions), section 4.
- Tools and external state: a real `opencode run --standalone --auto` in a fresh copy of the pinned repository per trial, own `XDG_CONFIG_HOME` per arm that loads only that arm's plugin and, for an `agents` variant, its `AGENTS.md`; the built-in tools stay on.
- Adapter command (`--system`): `node evals/search-read-multi/adapter.mjs --arm <arm> --model <model> --work <dir>`; adapter sha256 `8a8e0417...` at the time of writing. It now also records the size of every `searches` list and the input and output tokens summed from `step_finish` events.
- Deterministic? No. Three trials per case.

## 2. Intended behaviour

When a step needs the lines around matches for two or more independent names or files, the model sends them as one `search_read` call with a `searches` list (at least 2 entries) and answers from its excerpts, correctly, in fewer tool calls and turns than with the current tool. When a plain lookup is enough (the controls), it does not take more turns or calls than with the current tool.

## 3. Objective

Find a variant of the guidance under which the model uses the list as intended, measured on held-out cases, so that the owner can decide whether to ship the list together with that guidance. A variant that does not pass the held-out set is not proposed.

## 4. Decision rule (fixed before running)

Scored by `analyze-adoption.mjs` (no model call; checked on the finished runs of the third evaluation, where it reproduced the list sizes recorded there: 1 and 8 entries in two primary trials, 4 in one control trial). Candidate against `current`, same model, same case file:

1. Adoption: a `searches` list with at least 2 entries in at least 50% of the graded primary trials (`should_trigger: true`).
2. Fully correct answers (`pass`) over all trials at least as many as `current`.
3. Median turns over the primary trials at most 0.80 of `current`; if the median of `current` is 2 or less it cannot be tested (a tool call and the answer are 2 turns), reported as such, not counted as met.
4. Median tool calls over the primary trials at most 0.80 of `current`.
5. Median wall time over the primary trials at most 1.05 of `current`.
6. Controls (`should_trigger: false`): median turns and median tool calls each at most those of `current`.

Verdict per run pair: NOT MET if any criterion fails; MET if all six hold and criterion 3 is testable; CANNOT TELL if criterion 3 cannot be tested or a run has fewer graded trials than required or any `execution_error`, `grading_error` or `ungraded` trial.

Protocol:

- Dev (tuning): `cases-context.jsonl` (10 cases: 6 primary, 4 controls; 3 trials: 18 and 12 graded trials required). `current` is rerun once in this round, before the first candidate, so that wall time is compared within the round. Each candidate runs once on dev. After a NOT MET I read its primary trials and write the next variant from what they show; at most 5 candidates (`ag1`..`ag5`) before I stop and report.
- Held-out test: `cases-holdout.jsonl` (5 cases: 3 primary, 2 controls; 3 trials: 9 and 6 graded trials required), built by `build-holdout-cases.py` before any candidate ran, with names and files that the dev set does not use (the builder stops if one is shared). Only a candidate that is MET on dev runs on it, against a run of `current` on the same set. The goal counts as reached only with MET on the held-out set.
- Second model: the variant that is MET on the held-out set runs on the held-out set with `openai/gpt-6.2-sol` too, against `current` on that model. Its verdict is reported; it does not undo the sonnet result, but a NOT MET there is a limitation the owner must see before shipping.
- End to end (no verdict, reported): the real-session replay of the third report (`real-session.mjs`, handoff DSE-50540, review of two commits) with the passing variant, 3 trials against the 3 trials of `current` already run, counting `search_read` calls, list sizes, tool calls, turns and wall time.

The 50% and 0.80 thresholds are the ones of the earlier plans (estimates, not measured); 0.80 of a median of 3 calls means at most 2.

### Amendment 1 (2026-12-17 21:45, after `ag1` failed the held-out set, before any later variant ran)

`ag1` was MET on dev and NOT MET on the held-out set (section 9). Its held-out trials were then read (section 11), so `cases-holdout.jsonl` can no longer test a variant written from what they showed. From here on:

- Dev pool: `cases-context.jsonl` and `cases-holdout.jsonl` together (15 cases: 9 primary, 6 controls; 3 trials: 27 and 18 graded trials required). `current` is not rerun: its two runs of this round (`runs-adoption/dev-current` at 21:30, `runs-adoption/test-current` at 21:37) are the reference. Scored with `analyze-adoption.mjs --current dev-current,test-current --cand agN=dev-agN,test-agN --primary 27 --controls 18` (the analyzer now joins comma-separated runs of one arm; on one folder it prints what it printed before, checked on `ag1`).
- Held-out set 2: `cases-holdout2.jsonl` (5 cases: 3 primary, 2 controls; 9 and 6 graded trials), sha256 `17575325...`, built by `build-holdout2-cases.py` (sha256 `147ab47a...`) at 21:43, before `ag2` was written into `variants.json`. Its names are used by neither earlier set (the builder stops if one is), its three primary prompts are worded differently from both earlier sets, and they give bare names: no file and no search pattern, the situation in which `ag1` fell back to grep and read. `check-graders`: 11 examples, 0 defects, 0 check errors, every case has a known-valid and a known-invalid example (`runs-holdout2-grader-check/`). Hand-checked against the checkout: `HANDOVER_TIMEOUT_MS` is used on line 150 of `skills/opencode-setup/scripts/setup.mjs`, inside `run` (line 115), and the first line of `sidebarLabel` is `if (!info || info.parentID) return null;`.
- A candidate that is MET on the dev pool runs on held-out set 2 against a new run of `current` on it. The goal counts as reached only with MET there. The rule (criteria 1-6) does not change. The candidate limit stays at 5 (`ag1` counts as one).
- Post hoc, reported next to criterion 2 and not part of the verdict: the number of passes whose whole reply is one JSON object ("strict"). The checks are not anchored, so a reply that gives a wrong object and then a corrected one passes (section 11).

## 5. Cases

- Dev: `cases-context.jsonl`, sha256 `ccb675ce172967c2b1a05f2dcff08e4758ddf2595d7dc0aa7b3509fcae300645`, the set of `eval-plan-context.md` section 5 (no change).
- Held-out: `cases-holdout.jsonl`, split `test`, built by `build-holdout-cases.py` from the pinned checkout; every expected value is computed from the files, never typed in. Hand-checked against the checkout: the doc comment above `backup` and the enclosing functions of `MAX_RESULTS` (`setupConnectOpenRouterTui`, the nearest `function` above line 33) and `LIST_TIMEOUT_MS` (`skillsArgs`).

| case | category | should_trigger | what the answer needs |
|---|---|---|---|
| `ho-jsdoc-above-4` | normal | true | the one-line doc comment above four function definitions in four files |
| `ho-enclosing-fn-4` | normal | true | the function that contains the single use of four constants in four files |
| `ho-first-body-line-3` | normal | true | the line after three function definitions in three files |
| `ho-control-values-3` | edge | false | three values, on the declaration lines |
| `ho-control-locate-fn` | edge | false | one file and line |

- All labels `uncertain` (not reviewed by the owner). No personal data.

## 6. Graders

`regex` checks on the JSON reply, one per requested value; they do not look at which tool was used (the tool use is scored by `analyze-adoption.mjs` from the recorded tool calls). Dev: `check-graders` of the third evaluation, 26 examples, 0 defects (`runs-context-grader-check/grader-check.json`). Held-out: `check-graders` run for this plan, 11 examples (each case has a known-valid and a known-invalid one), 0 defects, 0 check errors, 0 incomplete (`runs-holdout-grader-check/grader-check.json`). The checks are not anchored to the whole reply, so prose around a correct object would pass; the replies of the trials that used `search_read` are read in section 11.

## 7. Judge

Not applicable: no judge check, no pairwise judging.

## 8. Run settings

- Trials per case: 3. Timeout: 300 s per adapter call. Split: all.
- Isolation: fresh copy of the pinned repository per trial (planted files only in that copy), a fresh sandbox config per arm; trials one after another; arms one after another.
- Adapter verified by hand on this round's changes: the `ag1` snapshot loads (`search-read.mjs` imports, hash `c6f7d677...`, the same as `desc1` because only the `AGENTS.md` differs), and the probe above showed the model sees its note. Before each candidate's dev run: one smoke trial on `ctx-comment-above-4`.
- Runnable harness: `skills/write-evals/scripts/eval_harness.py` of this repository, with `adapter.mjs`, `variants.json`, `analyze-adoption.mjs` and the two case files. Commands (W = the work dir that holds `pin/` and `arms/`):

  ```
  python3 -I skills/write-evals/scripts/eval_harness.py run --cases evals/search-read-multi/cases-context.jsonl --trials 3 --timeout 300 \
    --out evals/search-read-multi/runs-adoption/dev-<arm> \
    --system "node evals/search-read-multi/adapter.mjs --arm <arm> --model claude-agent/sonnet#medium --work $W"
  node evals/search-read-multi/analyze-adoption.mjs --current .../dev-current --cand ag1=.../dev-ag1 --json .../dev-analysis-ag1.json
  # held-out: --cases cases-holdout.jsonl, --out .../test-<arm>, analyze with --primary 9 --controls 6
  ```

- Estimated model calls: dev `current` 30, each candidate 30 plus 1 smoke (at most 5 candidates: up to 155), held-out 15 + 15, second model 15 + 15, end to end 3. Worst case about 233 calls on the owner's subscriptions; the expected path is far shorter. Told to the user: yes, in the session.

## 9. Results

On `claude-agent/sonnet#medium` unless a line names another model; 3 trials per case, 0 execution errors, 0 grading errors, 0 ungraded in every run (measured).

- Smoke `ag1`, n=1, `ctx-comment-above-4`: one `search_read` call with 4 searches, 2 turns, correct.
- Dev, `current` (21:30) vs `ag1` (21:34), `cases-context.jsonl`: `ag1` MET. A list in 12/18 primary trials; median turns 2 vs 3, tool calls 1.5 vs 3, wall 5.9 vs 8.2 s, input tokens 70k vs 103k; 30/30 vs 30/30 pass (strict 28 vs 30); controls 2 turns and 1 call in both (`runs-adoption/dev-analysis-ag1.json`).
- Held-out set 1, `current` (21:37) vs `ag1` (21:39), `cases-holdout.jsonl`: `ag1` NOT MET. A list in 0/9 primary trials; turns 3 vs 3, calls 4 vs 4, wall 8.6 vs 9.2 s; 15/15 vs 15/15 (strict 15 vs 15); controls equal (`runs-adoption/test-analysis-ag1.json`).
- `ag1` on the joined dev pool of Amendment 1: NOT MET, a list in 12/27 primary trials (0.44), turns 3 vs 3 (`runs-adoption/dev2-analysis-ag1.json`).
- Smoke `ag2`, n=1, `ho-jsdoc-above-4`: before the tool change 2 calls (the first refused, see section 13), 3 turns; after it 1 call with 4 searches, 2 turns, correct.
- `ag2` on the dev pool (21:47-21:52; `runs-adoption/dev-ag2`, `runs-adoption/test-ag2`), against the two `current` runs: MET. A list in 22/27 primary trials (0.81); median turns 2 vs 3, tool calls 1 vs 3, wall 6.3 vs 8.6 s, input tokens 71k vs 103k; 45/45 vs 45/45 pass (strict 45 vs 45); controls 2 turns and 1 call in both (`runs-adoption/dev2-analysis-ag2.json`).
- Held-out set 2, `current` (21:52) vs `ag2` (21:54), `cases-holdout2.jsonl`: `ag2` MET. A list in 6/9 primary trials (0.67); median turns 2 vs 3, tool calls 1 vs 5, wall 7.0 vs 10.8 s, input tokens 72k vs 105k; 14/15 vs 14/15 pass (strict 14 vs 14); controls 2 turns and 1 call in both (`runs-adoption/ho2-analysis-ag2.json`). The goal of section 3 is reached on `claude-agent/sonnet#medium`.
- Smoke `ag2` on `openai/gpt-6.2-sol#xhigh` (the variant of the owner's real sessions), n=1, `ho2-jsdoc-above-4`: one call with 4 searches, 2 turns, correct, 8.7 s.
- Second model, held-out set 2 on `openai/gpt-6.2-sol#xhigh`, `current` (21:57) vs `ag2` (22:00): `ag2` NOT MET on criterion 3 only. A list in 9/9 primary trials (1.00); median turns 3 vs 3 (1.00, need <= 0.80); tool calls 2 vs 5 (0.40); wall 9.1 vs 10.1 s (0.90); input tokens 70k vs 67k; 15/15 vs 15/15 pass (strict 15 vs 15); controls median turns 2 vs 2.5 and calls 1 vs 2.5 (`runs-adoption/ho2sol-analysis-ag2.json`). By section 4 this does not undo the sonnet result; it is a limitation (section 12).
- End to end (no verdict; `real-session.mjs`, handoff DSE-50540, review of two commits on a read-only copy of the dgapp2 worktree at `2acd1d0819`, the owner's real `AGENTS.md` with the `ag2` note appended, checked in the sandbox config; outputs outside the repository, in the session scratchpad, because they hold dgapp2 code): `ag2` 3 sessions (22:02-22:06) against the 3 `current` and 3 `new12` sessions of the third report. `search_read` calls: 0 in all 9 sessions. Tool calls 10, 10, 11 (`ag2`) vs 10, 11, 11 (`current`); turns 6, 6, 7 vs 9, 7, 7; wall 77.6, 72.2, 58.7 s vs 66.1, 109.2, 77.6 s (medians 72 vs 78 s; the ranges overlap, n=3). Every session: exit 0, no timeout, original worktree untouched, the copy clean afterwards, 0 calls on the original path, 0 forbidden commands. In every `ag2` session the calls were 6 reads of the handoff chunks, then 4 or 5 shell commands: first `git show` or `git diff` of the two commits, then commands that each chain 2 to 9 parts: `rg` searches (one of them with all the removed or changed symbols in one alternation), `sed -n` ranges and `cat` of several files. The ranges come from the line numbers of the diff, so the model already searched and read several places in one call, without `search_read`. The answers were not graded.

## 10. Decision

- Goal of section 3, by the rule fixed in section 4: reached on `claude-agent/sonnet#medium`. `ag2` (the `ag2` description and `AGENTS.md` note of `variants.json`, sha256 `841554cc...`, with the tool change of section 13, `search-read.mjs` sha256 `4b5030ce...`) is MET on the dev pool and on held-out set 2, which was built before `ag2` was written.
- Second model: NOT MET on `openai/gpt-6.2-sol#xhigh`, on criterion 3 only (median turns 3 vs 3); it sent a list in every primary trial and cut tool calls from 5 to 2.
- End to end: no use of `search_read` in a real review session on sonnet, with or without the note; calls, turns and wall time within the noise of n=3.
- What ships is the owner's decision. Nothing is committed, the version is unchanged, the note is not in the real `AGENTS.md`.

## 11. Failure review

`ag1`, dev (every trial read, tool calls and replies; the `search_read` result of the one self-corrected trial read from the exported session):

- The 15 `search_read` calls all carried a list (2 to 8 searches) and every excerpt held the lines the answer needed.
- `ctx-comment-above-4` trial 3: the excerpts were right, but the 4th section showed line 26, the comment of `LEGACY_JEV_SCOPE_NOTE`, as context after `MAX_NOTES`. The model first answered "none" for `LEGACY_JEV_SCOPE_NOTE`, then wrote a correction and a second object in the same reply. The unanchored check passed it; a reader taking the first object would not. A model misreading, not a tool error.
- `ctx-import-count-3` trial 3: correct numbers, with the counting written before the object (prose around JSON).
- The primary trials without a list used grep, then read or shell; all correct.

`ag1`, held-out set 1 (every trial read): no `search_read` call in 15 trials. Every primary trial began with grep to find the definitions or uses (the prompts give bare names, or names with files but no search pattern), then read the lines near them with read, `sed` in shell, or more grep. The dev prompts that drew a list gave a ready pattern (`const NAME =`) or a file per name. The last sentence of the `ag1` note, "read when you already know the file and the lines", allows exactly that two-step path once grep has given the lines.

`ag2`, dev pool (tool calls of all 45 trials read; the sessions of the 3 `ctx-decl-span-4` trials exported and read):

- 25 trials sent a list (2 to 8 searches); 5 of them also gave a property next to `searches` (`context`, `path` or `include`), which the tool change of section 13 now accepts.
- `ctx-decl-span-4`, all 3 trials: the first call asked for `context` 15 or 12 in every search, above the schema's maximum of 10, and was refused; the model sent the same list again with `context: 10` and answered correctly. One turn lost in each (3 turns instead of 2).
- Without a list: `ctx-import-count-3` 3/3 (3 greps, then 2 reads), `ctx-first-body-line-4` 1/3 (grep, then shell), `ho-first-body-line-3` 1/3 (grep, then 3 reads), and the controls `values`, `single-decl` and `chain` (grep). All correct.

Held-out set 2 (tool calls and replies of all 30 trials read; the session of `ag2` `ho2-first-body-line-4` trial 2 exported and read):

- The one failure is the same in both arms, trial 2 of `ho2-enclosing-fn-4`: `"HANDOVER_TIMEOUT_MS": "updatePlugin"` instead of `run`. The label is right: the use is on line 150 of `skills/opencode-setup/scripts/setup.mjs`, inside `export function run(` (line 115); line 142 only calls `updatePlugin(`. Both arms answered this case with grep alone (5 or 6 calls); no `search_read` was involved. A model error.
- `ag2` sent no list in `ho2-enclosing-fn-4` (3/3 grep), the case that asks for the function above a use, not for lines next to a definition.
- `ag2` `ho2-first-body-line-4` trial 2: one call with 4 searches whose patterns matched calls as well as definitions (`sidebarLabel\s*[=(:]`), each with `limit: 5`. For `sidebarLabel` the 5 matches were all calls in `private/opencode-auto/test/tui.test.mjs`, which sorts before `tui.mjs`, so the definition was cut (`partial: matches`). The model then grepped and read the two missing definitions: 4 turns, correct. The tool did what it was asked; the pattern and the limit were the model's.
- `current` called `search_read` once (trial 2 of `ho2-jsdoc-above-4`, without a list, after a grep).

Held-out set 2 on `openai/gpt-6.2-sol#xhigh` (tool calls of all 30 trials read; the `ag2` sessions of trial 2 of `ho2-first-body-line-4` and `ho2-enclosing-fn-4` exported and read):

- `ag2` used `search_read` in every primary trial and grep in none of them; 17 `search_read` calls and 4 greps in total, against 28 greps and 26 reads for `current`.
- Why the primary median stays at 3 turns: `ho2-jsdoc-above-4` took 2 turns (one list); the other two cases took a second `search_read`. In `ho2-first-body-line-4` the first list searched the bare names (`\bsidebarLabel\b`, `context` 3 or 4, `limit` 4, 5 or the default), so the matches shown were calls and prose and the `sidebarLabel` definition was cut (seen in trial 2's session); the second call, in all 3 trials, searched `function sidebarLabel` alone. In `ho2-enclosing-fn-4` the first list found the uses and the second listed the `function NAME(` lines of the three files it had found (3 searches, `context: 0`); the second step needs the files from the first, so 3 turns is the least for this case with any tool, and `current` also took 3.
- `current` took 3 turns in every primary trial but one, with 5 calls (grep, then 4 reads, or 5 greps); its controls took 2.5 turns and 2.5 calls (median), `ag2`'s 2 and 1.

## 12. Limitations

- The cases are built for the list: every primary case asks for the lines near 3 or 4 independent names. In the one real task tried (a review of two commits) the model used `search_read` 0 times in 3 sessions with the `ag2` note; it already batched searches and reads in shell, with line numbers from the diff. How often real work looks like the cases is not measured.
- Small samples: 3 trials per case; held-out set 2 has 3 primary cases (9 trials) and 2 controls (6 trials); all cases come from one repository (apana-plugin at `269fdd8`). Held-out set 1 was spent on `ag1` and read before `ag2` was written (Amendment 1); held-out set 2 was used once, for `ag2`.
- Labels are `uncertain`: computed from the files by the builders and checked by `check-graders` (0 defects); 2 to 3 values per set were checked by hand, the rest were not reviewed by the owner.
- Second model: NOT MET on `openai/gpt-6.2-sol#xhigh` (turns 3 vs 3), the model of the owner's real sessions; there the gain was in tool calls (2 vs 5), not turns.
- `ag2` combines guidance (description and `AGENTS.md` note) with a tool change (defaults next to `searches`); their effects were not measured apart. Properties next to `searches` appeared in 5 of 25 list trials on the dev pool and 1 of 6 on held-out set 2 on sonnet, and in 1 of 11 on held-out set 2 on sol; each would have cost a refused call and a turn without the change.
- The checks are not anchored to the whole reply; the strict count (reply is one JSON object) is post hoc and matched the pass count for `ag2` in every run.
- Wall time comes from one machine, with other sessions of the owner possibly running; the `current` reference of the dev pool ran 13 to 17 minutes before `ag2`. The wall-time criterion held in every run, with margin (0.65 to 0.90).
- Only OpenCode was tested; the note's cost in tokens per session was not measured separately (its text is 776 characters, the `ag2` description 303).

## 13. Changes for the next run

## 13. Changes for the next run

- `ag2` (written after section 11, `variants.json` sha256 `841554cc...`): the description drops "Read a single known file directly" and says that finding a line and reading the lines near it take one call; the `AGENTS.md` note names the grep-then-read path and says to call `search_read` instead, that the files need not be known first, one search per name, and that a search can fetch another needed line (such as a file's function declarations); grep or glob only when names, line numbers or counts are the whole answer.
- `ag2` also carries a change to the tool, found in its first smoke trial (n=1, `ho-jsdoc-above-4`): the model sent `context: 2` next to `searches`, the tool refused the call (`invalid property "context" next to searches`), and the model repeated it without, one turn lost. Now any property next to `searches` other than `pattern` is the default for every search that does not set its own (`validateArgs` in `private/opencode/search-read.mjs`, the schema text of `searches` says so). Test first: "applies the properties given next to searches to every search that does not set its own" failed on the old code and passes; the rejection list now holds an invalid default (`context: 11`, `path: ""`) instead of the two valid ones; `search-read.test.mjs` 77/77 pass. The adapter now rebuilds a non-`current` arm when `search-read.mjs` of the working tree changes (its stamp holds the file's hash), so `ag2` runs the new code (`search-read.mjs` hash `4b5030ce...`). Smoke again, same case: one call with 4 searches and `context: 2` next to them, 2 turns, correct.
- Not run, for a later round if the owner wants one (each needs a new held-out set built before the variant is written): (a) `context` above the schema maximum of 10 cost a refused call and a turn in all 3 `ctx-decl-span-4` trials of `ag2`; clamping it to 10, or a higher maximum, is a tool change to make test-first. (b) The note could say to search a definition by its declaration form (`function NAME`), not by the bare name, so that `limit` does not spend the matches on calls (`ho2-first-body-line-4` on both models). (c) An end-to-end task in which the model does not already have the line numbers from a diff.
