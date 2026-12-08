---
name: make-plan
description: "Write an implementation plan that is grounded before it is drafted: ask the user the functional questions only they can answer (plain wording, one batch, a recommended answer for each), answer every technical question yourself from the code, the project's documentation, git history and primary web sources, draft at least two approaches, compare each with pros and cons and keep exactly one, and write a TDD plan in phases (unit tests and an end-to-end test, on a device for Android) that changes only what is strictly necessary, moves files with git mv, has no assumptions and no open questions, and is saved with every step in files outside the repository that are never committed; then review it in rounds with a fresh reviewer. Use when the user runs /apana:make-plan or asks for a plan before implementing a change."
argument-hint: [what to plan]
allowed-tools: Bash(git log *) Bash(git show *) Bash(mkdir *) Bash(date *) Bash(node *files-read.mjs *) Bash(node *check-plan.mjs *)
---

The main agent coordinates and writes the plan. Helpers research, and a fresh reviewer challenges each round. A plan is the only thing this skill produces: it never edits application code, never runs a build or the plan's tests, never carries the plan out, and never stages or commits anything.

## Settings

If `$ARGUMENTS` starts with a line `[make-plan settings] writer=<ref> reviewer=<ref> rounds=<n>`, the user chose them in the terminal: a `<ref>` is `providerID/modelID` or `providerID/modelID#variant`, and `rounds` is the number of review rounds. Remove that line, and the rest of `$ARGUMENTS` is the request. Without that line, start every subagent on the platform's configured model and use 2 review rounds. Pass `reviewer` as the `model` of each reviewer subagent and `writer` as the `model` of the subagent that drafts the approaches (Part 3); with no setting, pass no `model`.

If the request is empty, ask one question in one message, "What should I plan?", and stop until the next prompt.

## Where everything is saved

Create one folder per invocation outside every repository, so that nothing in it can be staged: `~/.claude/plans/make-plan/<YYYYMMDD-HHMMSS>-<short-slug>/` (the adapter note below names the folder where this differs). Take the time from `date +%Y%m%d-%H%M%S`, never from your own guess, and create the folder in three separate plain commands with literal paths, no variables, `$(...)`, `;` or `&&`: `date +%Y%m%d-%H%M%S`, then `mkdir -p <the make-plan folder above>` (only the parent, so a first run works), then `mkdir <the make-plan folder>/<time>-<slug>` without `-p`. If that name is taken, add a suffix `-2`, `-3`; never write into a plan folder that already exists. Write each file when its step ends; keep every step:

| File | Content and fixed format |
| --- | --- |
| `00-request.md` | `## Request` (verbatim) and `## Owner decisions` (the answers of the user, verbatim, or `No functional questions: <why the repository already answers them>`), then `## Collection source` with the lines `Platform: claude-code` and `Session: ${CLAUDE_SESSION_ID}`, the conversation whose reads `05-files-read.md` lists. On resuming this plan in another session, add a `Session: <full id>` line for it before reading more project files |
| `01-research.md` | `## Standards`, `## Best practices`, `## Precedents`, `## Layers`, `## How this project tests`; at least three lines with evidence (`file:line`, commit hash or URL) |
| `02-approaches.md` | `## Approach A`, `## Approach B`, ... (or `## Only one approach` with what rules out every other, plus the one approach). Each has a `Files:` line, `### Phase N` sections that each have a `Test first:` line and a `Then:` line, and an `End-to-end:` line |
| `03-comparison.md` | one `## Approach X` section per approach with `Pros:` and `Cons:`, then `## Choice` with the line `Chosen: Approach X` and why each other loses |
| `04-review-round-<n>.md` | the reviewer's complete report, word for word, starting with its `## Review report`, with its `## Proposed plan edits` and `## Questions for the owner`, then your `## Applied edits` (what you applied to `plan.md`, or `None`) |
| `plan.md` | the final plan: the line `Approach chosen: X (comparison in 03-comparison.md)`, `## Phase N` sections with `Test first:` and `Then:`, `## End-to-end`, `Criterion: ... Check: ... Status: planned, not run` lines, and `## Decision needed from the user`; no question, no assumption, no rejected approach |
| `05-files-read.md` | written by `files-read.mjs`, never by hand: the project files that you and each subagent of this plan opened with the read tool or printed with `cat`, `nl`, `head`, `tail`, `sed`, `awk`, `less`, `more` or `bat` in a shell command, and the lines or pages that reached the agent (other shell output, search hits and failed reads are not listed), with a `Coverage:` line that says what evidence is missing |

### Check every step

A script checks each file against this format. After writing a file, run `node ${CLAUDE_SKILL_DIR}/scripts/check-plan.mjs <plan folder> <step>` with the step `request`, `research`, `approaches`, `comparison`, `review --round <n>` or `plan`, as separate plain commands with literal paths. It prints one line per problem and exits 1 on any. On a failure, redo that step only (read the line, fix the file, or restart the missing helper or reviewer), then rerun the check; after the third failed attempt of a step, stop retrying, keep the file as it is and put the unresolved lines under `Still open` in the final message. Never edit a file just to satisfy the script: a line that asks for evidence needs the evidence, and a report that is too short needs the reviewer's full report. After the last review round, run `node ${CLAUDE_SKILL_DIR}/scripts/files-read.mjs <plan folder> --project <checkout path>` as one plain command with literal paths, then the step `files`; run it again after any later fix that opens more project files. If its list says `Coverage: incomplete`, the plan still finishes: repeat the missing evidence and its `warning:` lines in the final message. After `plan.md` and the list, run `node ${CLAUDE_SKILL_DIR}/scripts/check-plan.mjs <plan folder> all --rounds <n>`, which also checks every chosen round's file and that `plan.md` keeps the approach `03-comparison.md` chose. Its `warning:` lines are not failures; repeat them in the final message.

Tell the user the folder path at the end. Do not copy these files into the repository and do not offer to commit them.

## Part 1: the request and the functional questions

Separate two kinds of question in the request:

- **Technical questions** (how the code works, which pattern the project uses, what a library recommends, which test setup exists, whether a path is free) are never asked. Answer them yourself in Part 2. If one cannot be answered from the repository, its documentation, git history or a primary source, say what you searched and treat the answer as unknown: it becomes a research step or a verification step of the plan, never a guess written as a fact.
- **Functional questions** (what the feature must do, what the user sees, what happens in a limit case, what is out of scope) belong to the user. Ask them only if the repository, the ticket or the branch name do not already answer them. Ask all of them once, in one message, before Part 2 starts, then stop and wait. Write each in plain words a person who has not read the code can answer, with the two or three possible answers listed and a recommended one marked. No jargon, no class or file names. If the request is already clear functionally, ask nothing and say so in `00-request.md`.

The finished plan contains no question and no assumption. An unanswered functional point is listed in `plan.md` under `Decision needed from the user`, with the question in the same plain wording and the phases that wait for it, never a guess.

## Part 2: research before drafting

Once the request is clear, run the checks that `review-plan` runs first, to ground the plan, not to challenge one. Read the sections `Git history required`, `Agents before the review` (all four helpers and `Dating a precedent`) and `Web lookup` of `${CLAUDE_SKILL_DIR}/../review-plan/SKILL.md` and follow them with these changes: there is no plan yet, so each helper gets the request (with the owner's answers verbatim), the checkout path and the technologies the request names; start the four helpers in one message, in parallel; and the Precedents helper looks for the most recently introduced implementation of each responsibility the request involves. Give the helpers the descriptions `Standards helper`, `Practices helper`, `Precedents helper`, `Layers helper` and start each brief with the line `Plan run: <absolute plan folder>`, so that `05-files-read.md` lists their reads under their role. If delegation is unavailable, do the four jobs yourself.

The helpers' output is context, not evidence: before it goes into a plan, read the cited files and confirm the history yourself. Also find in the repository how this project tests (unit tests and end-to-end checks) and how an end-to-end check runs here: for an Android project, on an emulator or device, and the repository's own skill or script for it if one exists. Write all of it in `01-research.md`. If no end-to-end check can run, the plan says so as a gap, names what is needed and invents none.

## Part 3: at least two approaches

Draft at least two genuinely different approaches (a different place, mechanism or reuse of an existing abstraction, not two phrasings of one idea). If research shows that only one approach is possible, say what excludes every other and give the nearest alternative that the evidence rules out; do not invent a second one to fill a quota. Write each as a complete phased plan in `02-approaches.md`, by the rules below. A subagent that drafts them gets the description `Approaches writer` and starts its brief with the line `Plan run: <absolute plan folder>`.

### What every approach contains

- **Minimal change.** Touch only what the request needs: no refactor, cleanup, rename, dependency or formatting change it does not require. For each file the approach changes, one line on why that file is strictly necessary.
- **Moves keep their history.** When a file changes place or name, use `git mv`, in a phase of its own that changes nothing else except the paths and imports it forces, so that Git shows a rename and not a deleted and a new file (Git detects a rename from similarity, 50% by default, and a move mixed with large edits loses it). The next phase edits the content. Check with `git diff --stat -M` or `git status` at the end of the move phase, and say in the plan what to do if Git shows a delete and an add.
- **TDD.** In every phase the test comes first: the test, how it is run, and the failure it must show before the change; then the smallest change that makes it pass. A phase that changes behaviour without a failing test first is invalid.
- **Tests.** Each phase has unit tests. The plan also has an end-to-end test of the requirement as the user would see it (on Android, installed and run on an emulator or device), with the scenario, the observable result, the pass and fail condition and how its output is inspected. Name the exact command or skill that runs each test. "Run the tests" is not a check. For each acceptance criterion that crosses a component boundary, name the real entry point, the input that exercises the affected branch, the observable result, and the defect that would make the test fail. Stub external dependencies behind the code being verified. When an external contract is unverified, name the source needed and the exact criterion it blocks; keep independently verifiable criteria separate.
- **Phases.** Each phase is small, ends with its tests passing and can be reviewed alone. Give the order and what each phase needs from earlier ones.
- **Hard to undo.** A step that deletes, overwrites, migrates, pushes, publishes or releases is marked as needing the user's go-ahead. Committing is never a step of the plan unless the request asks for it.
- **No assumptions, no questions.** Every file, function, API, version and command the plan names has a `file:line` or a URL that shows it exists. Where that evidence is missing the plan has a verification step before the step that depends on it.

## Part 4: compare and keep one

Check every approach against the research: each claim in it holds (read the cited code), each step is necessary, it follows the project's written standard or the most recently introduced comparable implementation, and it sits in the right layer. Write for each approach, in `03-comparison.md`, a list of pros and a list of cons, each point with its evidence. Then compare them on the same points (size of the change, risk, test cost, fit with the project, what is hard to undo) and choose one. Say plainly why each rejected approach loses. On a tie in the evidence, choose the approach that changes fewer files and say it was the tie-break.

Write `plan.md` with the chosen approach only. It starts with the requirement (including the owner's answers), then states in one line which approach was chosen and that the comparison is in `03-comparison.md`; the rejected approaches and their pros and cons are not repeated in it. After the phases it has the acceptance criteria, each in one line: "Criterion: in situation X we observe Y; passes if Z. Entry point: where the test starts; fails if: the defect it catches (for a criterion that crosses a component boundary). Check: command. Status: planned, not run", and then `Decision needed from the user` (`None` when everything is answered).

## Part 5: review rounds

Run as many rounds as `rounds` says (2 without a setting). Each round, start a fresh reviewer subagent, never a fork and never a resumed child, with the `reviewer` model if one was set. Give it the description `Reviewer round <n>` and start its brief with `Independent review pass: review the current plan.` and on the next line `Plan run: <absolute plan folder>`; give it `plan.md` verbatim, the request and the owner's answers verbatim, the checkout path, and the helper reports of `01-research.md` verbatim, as leads and not as evidence. Do not give it the conversation, your reasoning, the rejected approaches or an earlier reviewer's report. Tell it not to edit any file, run a build or tests, ask the user or start a subagent, and to follow `Each pass`, `Part A`, `Part B`, `Part C`, `Web lookup` and `Report` of `${CLAUDE_SKILL_DIR}/../review-plan/SKILL.md`, returning the three headings that skill defines (`## Review report`, `## Proposed plan edits`, `## Questions for the owner`). Save its report in `04-review-round-<n>.md` as the complete text it returned, copied word for word: a one-line summary, or a note that the report was returned in the session, is not a report and leaves the round unrecorded, apply the proposed edits to `plan.md` exactly as `Where fixes go` in `review-plan` says, and re-read the plan. Then add `## Applied edits` to the round's file and run that round's review check. A question for the owner that the repository can answer is answered by you from the repository, and the plan is fixed; only a functional question is passed on to the user, at the end, in plain words.

Never skip or shorten the rounds because the change is small or you are confident in the plan: the size of the change is not a reason, and a plan you wrote and checked yourself is not a review. Only the two cases below allow it.

Stop early when a round changes nothing, that is, its `## Applied edits` says `None`: then put `## Stop early: no further rounds` after it. A round that applied any edit never ends the series early. Stopping is not approval: say what is still open.

If delegation is unavailable, or a reviewer does not return a usable report after one retry, run the review yourself and begin the final message with `Not independently reviewed: <reason>.`

## Final message

Say the folder path and the path of `plan.md`, which approach was kept and why in two sentences, what each review round changed, what is still open (including every `Decision needed from the user`, and the missing evidence when `05-files-read.md` says `Coverage: incomplete`), and that nothing was run, staged or committed. If the user wants the plan challenged further, `/apana:review-plan <path to plan.md>` does it.
