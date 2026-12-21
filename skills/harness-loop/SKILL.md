---
name: harness-loop
description: "Run the Harness² loop in OpenCode on one task and one workspace: k reference rollouts under the owner's harness (AGENTS.md, .opencode/skills, .opencode/scripts), proposers and composers that edit it from the full trajectories, a blind selector, and a reflector that keeps lessons in a per-domain library. The chosen harness is shown as a diff and written to the workspace only on request. It spends model budget, so use it only when the user explicitly asks for /apana:harness-loop."
disable-model-invocation: true
---

# harness-loop

The loop of Harness² (adapted from google-research/harness2; the licence and attribution are in `${CLAUDE_SKILL_DIR}/NOTICE`) for one task: `k` rollouts under the owner's harness, an INV and a DOM proposer for each of them that edit a copy of it from the full trajectories, a rollout of each candidate, a composer for each index that merges all the evidence into a final harness, a rollout of each final, a selector that sees only the anonymous deliverables, and a reflector. Everything is done by `${CLAUDE_SKILL_DIR}/scripts/loop.mjs`, in sessions of the models the owner chose. It spends model budget, so nothing starts until the owner has read the estimate and said go. The loop never edits the workspace; only `apply --write` does, and that has a go-ahead of its own.

## Only in OpenCode

This skill runs only in OpenCode. Run `printenv OPENCODE_SESSION_ID` first: if it prints nothing, the value is empty, so say that this skill runs only in OpenCode and stop, doing nothing else.

## Settings

If `$ARGUMENTS` starts with a line `[harness-loop settings] executor=<ref> improver=<ref> selector=<ref> k=<n>`, the owner chose them: a `<ref>` is `providerID/modelID` or `providerID/modelID#variant`, the executor runs every rollout, the improver the proposers, composers and reflector, the selector the blind choice, and `k` is the number of reference rollouts (2 by default; there is no selector at `k` 1, the lone final is unopposed). Remove that line; the rest of `$ARGUMENTS` may name the workspace folder, the task file and the domain.

Without the line, run `opencode models` (it prints one `providerID/modelID` per line) and ask one `question` for the executor, the improver, the selector, `k`, the workspace folder, the task file (its text is the task, verbatim) and the domain, each with a recommended answer: `k` 2, domain `general`, and for the three models the model of this session unless the owner names another. Even with the line, ask for what is missing: never guess the workspace or the task file. The line is not a go-ahead; that comes after the estimate.

## Steps

Name the run folder yourself, so that you can watch it and resume it: run `date +%Y%m%d-%H%M%S`, then use `<run folder>` = `$XDG_DATA_HOME/opencode/apana/harness-loop/runs/<that time>-<short-slug>` (without `XDG_DATA_HOME`, `~/.local/share/opencode/apana/harness-loop/runs/...`), written out with literal paths. The loop creates it. Write each command as one plain command.

1. **Estimate.** `node ${CLAUDE_SKILL_DIR}/scripts/loop.mjs estimate --k <n> --executor <ref> --improver <ref> --selector <ref> --workspace <workspace> --task <task file>` starts no session and sends no request. Show its output as it is. The counts (at `k` 2: 8 rollouts, 6 improver sessions, 1 selector, 1 reflector, 16 sessions) are the calculated maximum and the cost is not estimated; the output also says what data is sent to which model. Ask the owner whether to go, and wait for the answer. Never run `run` without `--go`, and never pass `--go` before the owner has read the estimate and said go.
2. **Run.** `node ${CLAUDE_SKILL_DIR}/scripts/loop.mjs run --go --workspace <workspace> --task <task file> --executor <ref> --improver <ref> --selector <ref> --k <n> --domain <domain> --run-dir <run folder>` runs the sessions one after another and takes a while: give the command the longest timeout you may. `node ${CLAUDE_SKILL_DIR}/scripts/loop.mjs status --run-dir <run folder>` shows the stage it is at and sends nothing; use it when the owner asks where the run is, not in a loop. Exit 0 is done. Exit 3 is a refusal or a stop, with the reason on standard error: when it says the run can be started again, run the same command again with the same `--run-dir`, which resumes (a finished stage is not repeated and no stage is started twice). Exit 2 is a wrong argument, and nothing was started. Do not add `--keep` unless the owner asks: it leaves the stage sessions on the server.
3. **Report.** Read `<run folder>/report.md` and give the owner: the result (selected, unopposed, fallback or no winner; an unopposed or fallback final was not chosen by a model's judgement, and the report says so), the chosen harness as a diff, the selector's reason, what each edit did, the lesson recorded (or that none was), and the cost and tokens each stage reported (`unavailable` is not zero). Do not call the result an improvement: the loop measures none, and a run is n=1.
4. **Preview.** `node ${CLAUDE_SKILL_DIR}/scripts/loop.mjs apply --run-dir <run folder> --workspace <workspace>` prints the diff of the chosen harness against the workspace and changes nothing. Show it. A run with no winner is refused.
5. **Write.** `apply --write` overwrites the owner's harness files with the chosen harness, and the files it replaces or removes are backed up outside the harness surface. It needs the owner's go-ahead, asked after the preview and apart from every earlier one, and the workspace must not be edited while it runs, by this session, another session or an editor: say so when you ask. Only after an explicit yes run `node ${CLAUDE_SKILL_DIR}/scripts/loop.mjs apply --run-dir <run folder> --workspace <workspace> --write` and report what it printed: the changes and the backup folder. Never run `apply --write` on your own. If it refuses because the workspace changed since the run began, say so and do not work around it.

## What to tell the owner

- The selector sees only the `k` composed finals, never the current harness, so the chosen harness can be worse than the owner's own: the report is a proposal, not a measure of quality.
- A harness here is `AGENTS.md`, `.opencode/skills` and `.opencode/scripts` of the workspace; plugins are not part of it.
- The rollouts have no shell, so they cannot run `.opencode/scripts`.
- The stage sessions also load the owner's global OpenCode instructions.
- The lessons go to a library per domain, `$XDG_DATA_HOME/opencode/apana/harness-loop/library/<domain>/`, and a later run in the same domain reads them.
