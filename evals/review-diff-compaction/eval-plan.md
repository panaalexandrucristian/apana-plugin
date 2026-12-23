# Eval plan: compaction of a `review-diff` review

## 1. System under test

- Component: what happens to the context of the reviewer that `skills/review-diff/scripts/start-reviewer.mjs` starts (a child session on OpenCode) when it fills, with the `apana` and `apana-auto` plugins of the checkout under test.
- Version: the baseline is `origin/main` at `deb0415` (plugin 0.55.0, same compaction code as `2792dcc`, 0.54.1); OpenCode v2.6.7.
- Model: none. A stand-in provider on 127.0.0.1 plays the reviewer: it reads large files, and reports as usage one token per character of the request. Window 100000: native compaction from 84000, `opencode-auto` hands a marked session off from 60000.
- Tools and state: one private OpenCode server per trial, with its own HOME and XDG folders; nothing of the user's is read or written.
- Adapter: `node evals/review-diff-compaction/adapter.mjs [--root <checkout under test>]`.
- Deterministic? Mostly. OpenCode prepares summaries in the background, so timing can differ: 3 trials per case.

## 2. Intended behaviour

The request: "when I ask for a review the compact from native is called, but I want to use the same approach in opencode-auto". After a replay of ten real reviewer sessions, the owner approved this form of it ("I approve the changes. write the correct eval and use a real model when needed."): only the reviewer of `review-diff` changes, and only where OpenCode would compact it (its native threshold, not the lower one of `opencode-auto`); the patch moves to a file, and the verified transcript takes the place of the model's summary. The patch stays reachable, the review goes on and the parent gets exactly one report.

The eval does not prescribe how: a note or a `compaction` hook both pass.

## 3. Objective

Decide whether an implementation of that change is ready. The code without it is the baseline: it is expected to fail the cases where the reviewer fills.

## 4. Decision rule (fixed before running)

Ready when, on one run of the candidate, all 13 cases pass all 3 trials (pass^3 = 13/13), with no execution error, grading error or ungraded trial. No case class may fail: each case is one behaviour, not a sample of many, so a rate below 1 has no meaning here.

The rule is the one set before the first run; only the number of cases changed (9, 10, 12, 13).

## 5. Cases

`cases.jsonl`, sha256 `8e909ce7933566b3679e141ee1f1e4be9c108de2c9ebee96031a418148c82642`. 13 cases, all with confirmed labels, no split (nothing is tuned on them).

| category | should trigger | should not |
|---|---|---|
| normal | `reviewer-fills-once`, `root-session-reference` | `reviewer-small` |
| edge | `reviewer-fills-twice`, `reviewer-big-brief`, `reviewer-fills-foreground`, `reviewer-fills-auto-off`, `reviewer-fills-unmarked-parent`, `root-session-long` | `under-native-limit-left-alone`, `other-subagent-native` |
| adversarial | `patch-with-forged-markers` | `plan-reviewer-native` |

- From the reported behaviour: `reviewer-fills-once` and its variants (two fills; a patch of 2400 lines, as real briefs are 190k to 540k characters; a patch holding markers of a summary prompt, a subagent result, a handoff note and a compacted transcript; `opencode-auto` off; a parent it does not manage).
- `reviewer-fills-foreground`: background summaries turned off and a patch of 3400 lines, so that OpenCode hands the whole context to the hook, as on `/compact` and on an overflow. Added after an independent review found that the recent messages then appeared twice.
- Scope controls: a plan reviewer of `make-plan` (started by the same program), another subagent, and a reviewer between 60000 and 84000 keep OpenCode's behaviour.
- Regression controls on the real system: `root-session-reference`, what `opencode-auto` does today with the same brief, and `root-session-long`, three handoffs in a row. The second was added because the first adapter reported the patch lost on such a chain, a false failure.
- No personal data: all inputs are generated text.

## 6. Graders

Code checks (`json_path`) on the adapter's output, which is computed from the server's session messages, the requests the stand-in received and the files those lead to.

| Requirement | Check | What it looks at |
|---|---|---|
| no model summary in the context | `native_compaction` false (true in the scope controls) | installed compactions whose summary the stand-in model wrote. A summary request alone does not count: OpenCode 2.6 prepares one in the background and may drop it |
| no failed compaction | `failed_compactions` 0 | compaction messages not completed |
| the context really shrinks | `context_replaced` in the range of the case (0 where nothing should happen) | requests of the review less than half as large as the one before |
| the transcript is what replaces it | `transcript` note or compaction | a `HANDOFF.md` or `CONTEXT.md`, or a compaction, that leads to all patch lines and to the first file the reviewer read, following every file it names under the run's apana data folder and `~/.claude/handoffs`; the raw archive (`snapshot.json`, `source.jsonl`) does not count |
| nothing is lost | `patch_kept`, `reads_kept` true | every request of the review reaches all patch lines, and every file the reviewer had read, in the request or through the files it names, however many notes back; `reads_kept` also needs every file to have been read |
| the patch leaves the context but stays readable | `patch_inline_at_end` false, `patch_readable` true | the last request holds at most half of the patch lines; a read of the file the context names returns the patch |
| the recent messages are not there twice | `recent_tail` false (foreground case) | OpenCode's `<recent-context>` block after the replacement |
| the review ends for the one who asked | `finished`, `reports_delivered` 1, `error_results` 0, `cancelled_results` 0 | the parent's messages that the model did not write |

`check-graders`: 40 examples (`grader-examples.jsonl`, sha256 `b739670c6f348c1af9a03a89c18fa99934f26099c787fc6c4a804d42d88739e6`), 0 defects, 0 check errors, 0 incomplete; every case has a known-valid and a known-invalid example.

## 7. Judge

Not applicable: no judge check, no pairwise judging.

## 8. Run settings

- 3 trials per case, default timeout 300 s, all cases.
- Isolation: a new server and new folders per trial; the adapter closes the server.
- Model access: none, no account, no cost. Model calls: 0.
- Adapter run by hand on samples before `check-graders` and `run`: yes.
- From the repository root:

```
python3 -B skills/write-evals/scripts/eval_harness.py check-graders --cases evals/review-diff-compaction/cases.jsonl \
  --examples evals/review-diff-compaction/grader-examples.jsonl --out evals/results/review-diff-compaction/graders-6
python3 -B skills/write-evals/scripts/eval_harness.py run --cases evals/review-diff-compaction/cases.jsonl \
  --system 'node evals/review-diff-compaction/adapter.mjs' --trials 3 --out evals/results/review-diff-compaction/candidate-6
```

For the baseline, add `--root <its checkout>` inside the `--system` command and use a new `--out`.

## 9. Results, 2026-12-23

Measured, one run per arm, 3 trials per case, the dataset of section 5.

| run | checkout | trials passed | cases passing all 3 (pass^3, 95% Wilson interval) | execution or grading errors, ungraded |
|---|---|---|---|---|
| `candidate-6` | this change | 39 of 39 | 13 of 13 (0.77 to 1) | 0 |
| `baseline-6` | `deb0415`, without it | 18 of 39 | 6 of 13 (0.23 to 0.71) | 0 |

Model summary requests of the review, from the adapter's `meta.summary_requests`: none in the candidate in the 7 cases where the reviewer fills and in `under-native-limit-left-alone`, 1 to 3 per trial in the baseline. The candidate's hook also answers the summary OpenCode prepares in the background, so in `under-native-limit-left-alone` a note is written that is never installed.

### Earlier runs (superseded: the cases or the adapter changed since)

- The first baseline (dataset `44d092b2…`, 18/27) and `baseline-2` (10 cases, 21/30): the adapter and the cases changed after reviews found defects in them.
- A control with a throwaway edit of `onCompaction` passed 30/30 on the 10 cases; it showed only that a `compaction` hook on a child session can pass them.
- `candidate-2` failed 6 trials because the adapter counted a read that a handoff interrupted and never ran; after the fix it still caught the `keepID` defect put back in.
- With a mutant that drops every tool result from the transcript, the `reads_kept` check still passed: the adapter counted `snapshot.json`, the raw archive beside the transcript. It no longer does, and that mutant fails.

## 10. Decision

Ready by the rule of section 4: pass^3 = 13/13, with no execution error, grading error or ungraded trial. This says nothing about a real model; see section 12.

## 11. Failure review

- Candidate: none.
- Baseline: 21 failed trials, all 3 of each of the 7 cases where the reviewer fills. In all 21: a model summary was installed, no transcript, patch lines and read files no longer reachable, the patch not readable (`native_compaction`, `transcript`, `patch_kept`, `reads_kept`, `patch_readable`). In the 3 foreground trials also `recent_tail`. All expected from code without the change.
- The 6 other cases pass in the baseline too: they show that behaviour outside the change is the same, not that the change works.

## 12. Limitations

- No real model in the eval: a stand-in decides what the reviewer does. One real model was tried outside it (`claude-agent/sonnet`, `PRIVATE.md`, "Diff review"), n=1 run per variant.
- The window is 100000 and `opencode-auto` starts at 60000; real windows and thresholds are larger.
- "Less than half as large" is a chosen line for `context_replaced`: a valid change that keeps more than half of the context would fail.
- A model summary that is requested but not installed is reported (`meta.summary_requests`) and not graded: `opencode-auto` itself causes one today (`root-session-reference`).
- The limit on a replacement's length (84,000 characters with this window, 200,000 when no window is known) is covered by unit tests; no case goes over it.
- One machine, OpenCode v2.6.7.

## 13. Changes for the next run

A case with a real model and a window above 100000, when the owner wants to pay for it.
