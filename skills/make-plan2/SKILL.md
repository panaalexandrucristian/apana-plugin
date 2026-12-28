---
name: make-plan2
description: Run the LangGraph implementation planner in OpenCode.
argument-hint: "[programming task]"
disable-model-invocation: true
---

# make-plan2

Use `/apana:make-plan2` in OpenCode to plan a programming task. The workflow produces an English `plan.json` with one entry per file and one prose change per verifiable behavior. It never implements the plan.

1. Use the programming task from `$ARGUMENTS` or the current conversation. Preserve its acceptance criteria, scope, and confirmed decisions. If there is no task, ask what to plan. If a functional choice must be made before useful planning can proceed, ask only for that choice; record other unconfirmed matters as explicit blockers in the plan.
2. Save the request outside the project. Include the ticket and any verified contract excerpts it depends on; a link or recollection alone is not evidence. Remove credentials before saving excerpts. If the runner refuses the request, report the reason without quoting sensitive material. Use the repository root and the requested baseline with `--ref`; by default the runner uses `HEAD`. It reads committed files. For a new project with no commit history it can plan from the request and supplied evidence alone.
3. Run this command with absolute paths:

   ```sh
   uv run --no-project --script "${CLAUDE_SKILL_DIR}/scripts/run.py" --repo "/path/to/project" --request "/path/to/request.md" --executor "claude-agent/sonnet#medium" --checker "claude-agent/sonnet#medium" --reviewer "claude-agent/opus#xhigh"
   ```

    The command requires `uv`, Git, npm, and the local OpenCode service (2.4.2, 2.5.1, or 2.6.7). npm obtains the pinned Node, matching OpenCode server, and Claude Agent SDK packages if they are missing from its cache. The example shows the defaults. Set each role independently with `provider/model[#effort]`, including in slash command arguments (e.g. `/apana:make-plan2 --checker claude-agent/haiku#low Add cancellation`). Pass those choices through as flags; do not put them in the task text. Omit effort to use the model's default. The executor splits, investigates, drafts, clarifies and applies fixes; the checker checks consistency; the reviewer gives the verdict. Use repeatable `--source` flags only for eligible repository-relative files at the committed baseline. Keep new, unavailable or excluded paths in the request only; omit `--source` on a new project.
4. Parse `result.json` from the printed run directory. If it is missing or unreadable, report a runner failure. Link to the result and link to `plan.json` only if the parsed result identifies it as the published plan. Report the actual verdict, or say review was incomplete when `review_complete` is `false`. Report any errors, review findings and unresolved `open_decisions`; their dependent work must wait even if the reviewer approved the plan. If `evidence.md` reports withheld files, name them and link to the evidence. Link any verified worker handoffs listed in `result.json`. Approval is of the plan; its implementation and tests are still planned.

Workers run outside the target project in a private OpenCode instance that excludes configured plugins and retains built-in providers and policies. It reuses the service's credential store (`XDG_DATA_HOME` and `OPENCODE_DB`) and archives workers in `workers.db` beside the result without importing legacy credentials into the archive. Before sending the task, the runner compares active account identities so a token refresh does not block the run. It also checks that each role resolves to the same selection in the target project and the private instance. Runtime routing that changes a selected model or effort is rejected. Report the failure; never substitute a selection or retry through the ordinary service.

A provider supplied or replaced by a configured plugin is not available as the same provider in the isolated worker. This includes a local plugin that replaces `claude-agent`. When the catalogs disagree, preflight reports the affected roles with their requested selections and the differing field names, without catalog values. Choose an explicit provider, model and effort that resolve identically in both instances before retrying.

To check the selections separately, run the command with `--check-models-only` instead of `--request`, and omit `--ref` and `--source`. Keep `--repo` and the desired role flags. This runs the same preflight without opening a planning session or sending a task. `result.json` reports `READY` if the selections pass or `BLOCKED` with the diagnostic if they do not.

The runner splits investigation by affected behavior and investigates in parallel. In each investigation, an executor session evaluates the available evidence after each batch, asks for another batch if necessary, and repeats before drafting. If a lookup adds no new eligible lines, the requested evidence stays unresolved; the draft records gaps that affect dependent work as blockers. Every version passes structural validation before an independent review.

The draft receives **one consistency check**, which returns findings without a status. The executor verifies the evidence for each proposed correction and makes one correction pass if needed. The draft then goes to **up to three independent review rounds**. Both the checker and the independent reviewer propose only changes directly supported by evidence and specify integer `confidence: 100` on each finding. A confidence label does not replace evidence. Review clarifications stay within the same round and do not edit the plan. Before the final review round, a `REVISE` triggers remediation followed by fresh independent review. The final review's `APPROVE` or `REVISE` is published with the reviewed plan and its findings. Validation retries stay within their original round.

Once a plan passes response and English validation, a later planning or review error still delivers the last validated version in `plan.json` and reports the error in `result.json`. The command exits zero for `APPROVE` or `REVISE` with a published plan, including when review reaches its round limit or fails; worker archiving failures still exit nonzero. `REVISE` with `review_complete: false` means the delivered version did not receive an independent verdict. `findings` refers only to the delivered version; earlier findings with accepted resolutions are in `remediation`. Validation does not resolve open decisions or turn missing evidence into proof.

If preflight or drafting fails before the first valid plan, the run is `BLOCKED` without a plan. The runner also reports `BLOCKED` if it cannot write `plan.json`. A refused request, explicit cancellation, or `--check-models-only` run does not publish a plan.

At the end of a worker step, the runner uses the default `opencode-auto` limit: 200,000 tokens or 15,000 below the model's default OpenCode compaction ceiling, whichever is lower. At the limit, `compact-handoff` writes a verified transcript outside the project; the completed response is kept and the next step uses a new worker. If OpenCode tries to compact first, the runner saves the handoff and replays the affected step in a new worker with the same model and complete planning inputs. A failed handoff or native compaction on a fresh worker ends the workflow and reports the error.
