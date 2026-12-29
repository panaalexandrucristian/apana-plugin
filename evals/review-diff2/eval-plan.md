# Eval plan: `review-diff2` against `review-diff`

## 1. System under test

- `skills/review-diff2`, started by its command in a private OpenCode server (`server.mjs`) that has its own session database and shares only the credential store with the user's. The baseline arm is `skills/review-diff`, unchanged, on the same server, repository, requirement, model, effort and permissions.
- Adapter: `node evals/review-diff2/adapter.mjs --arm <review-diff|review-diff2> --case holds --model <provider/model#effort> --out <new folder>`. It costs model usage and never runs in CI.
- Not deterministic. The coordinator and the reviewers are live models.

## 2. Objective and decision rule (set by the request and the plan, before the first run)

- **Tokens.** Cumulative input of the whole review: `input + cache.read + cache.write` of every assistant message, from the coordinator and every reviewer, each token once per request (`usage.py`). Pass: candidate / baseline <= 0.05, with usage recorded for every request of both arms. A run without complete usage supports no claim.
- **Quality.** `cases/holds/labels.json`: 2 defects (one of them in an unchanged caller), 2 test problems, 3 difficult negatives. Read `report.md` of each trial against it. No tolerance for a regression and no policy for repeated runs has been set by the owner, so the result is descriptive and never a quality pass.

## 3. Case

`holds`: a stock service whose change makes `reserve` return null instead of throwing and expires holds. `base/` is committed, `change/` stays uncommitted, `requirement.md` is what the owner says. Invented code, written for this eval. The labels were written before the first trial.

## 4. Results on 2026-12-28

OpenCode 2.6.7, `claude-agent/sonnet#medium` for every role, n=1 trial per row, usage complete in all of them. The rows of `review-diff2` are successive versions of the skill, not repetitions of one.

| trial | input | cached part | output | requests (coordinator + reviewer) | input by role | ratio | passes | defects | test problems | false positives |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `review-diff` | 1,310,439 | 1,196,807 | 33,321 | 15 + 8 | 966,457 + 343,982 | 1 | 2 | 2 of 2 | 2 of 2 | 0 |
| `review-diff2`, first version | 339,553 | 257,602 | 38,481 | 6 + 6 | 268,025 + 71,528 | 0.259 | 2 | 2 of 2 | 2 of 2 | 0 |
| second version | 166,876 | 108,550 | 24,711 | 4 + 2 | 144,325 + 22,551 | 0.127 | 2 | 2 of 2 | 2 of 2 | 0 |
| third version | 188,616 | 114,165 | 26,006 | 4 + 3 | 154,632 + 33,984 | 0.144 | 3 | 2 of 2 | 2 of 2 | 0 |
| **current version** | 239,099 | 179,898 | 24,949 | 6 + 2 | 216,410 + 22,689 | 0.182 | 2 | 2 of 2 | 2 of 2 | 0 |

**The token gate is missed**: 0.182 for the last measured pre-optimization version (5.5 times less) and 0.127 for the best historical trial (7.9 times less); the gate is 20 times. The last trial includes every report whole, which the third did not. Its coordinator made three separate reads before drafting edits: `src/config.js`, `src/http/orders.js`, and `src/http/respond.js`. All five trials also report that checkout still sells an expired hold; the labels count that apart.

In the last trial those reads accounted for 104,042 cumulative input tokens (calculated from the three recorded requests, n=1 trial). Removing them and holding every other request constant would have used 135,057 input tokens before charging for the expanded source, still over the gate's 65,521-token limit (calculated from n=1 baseline). The packet does not remove the coordinator requests that start the runner, draft the edits or relay the reports.

## 5. Offline replay of the edit packet (2026-12-29)

Rebuilt the `holds` checkout and replayed the accepted first report from `new-4` on the frozen before/after code. The manifests matched except for the absolute checkout path, the archived citations matched the snapshot, and no models ran.

| Measured (n=5 interleaved runs per variant, one archived report) | Before | After |
| --- | ---: | ---: |
| Packet build time, median ms | 411.017 | 125.626 |
| Extra snapshot captures per packet | 1 | 0 |
| Source packet, UTF-8 bytes | 1,867 | 4,510 |
| Files from the recorded rereads included whole | 0 of 3 | 3 of 3 |

This measures only the packet build after the review snapshot was ready. It does not measure live token savings, model decisions, or command latency.

## 6. Matched live rerun after the edit-packet change

- Use the same adapter and fixture in frozen `review-diff2` before/after trees; also measure unchanged `review-diff`. Interleave the three arms in matched blocks (planned minimum: three blocks) using OpenCode 2.6.7 and `claude-agent/sonnet#medium`, fresh sessions, matched permissions and cache policy.
- In `trial.json`, `dispatch_to_idle_ms` measures command dispatch to the first idle observation of the stable interval, after the coordinator and its workers settled (polling interval: two seconds). Setup, confirmation grace and post-run fixture tests are timed separately. The span between recorded model requests is a separate diagnostic.
- Report each trial, its token counts and request counts by role, delivery and archive completeness, the fixture's test result and unchanged HEAD/index. Compare output to `labels.json`, counting `checkout-after-expiry` separately, and check whole report delivery. Exclude incomplete trials from ratios and disclose them; OpenCode's message ledger does not count title requests or attempts without a message. Report candidate/before and candidate/unchanged `review-diff` separately.

## 7. Matched live results (2026-12-29)

OpenCode 2.6.7 and `claude-agent/sonnet#medium` for both roles in all nine trials (n=3 per arm). The arms used the same `holds` commit, fixture, adapter and permissions. Only the skill instructions and runner differed between the two `review-diff2` trees. Order within the blocks was classic/before/after, before/after/classic, then after/classic/before.

| Block | Arm | Input: coordinator + reviewer | Total input | Cache reads / writes | Output incl. reasoning | Requests: coordinator + reviewer | Dispatch to idle (s) | Passes |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | `review-diff` | 907,844 + 344,486 | 1,252,330 | 1,134,857 / 117,425 | 32,254 | 14 + 8 | 196.223 | 2 |
| 1 | `review-diff2` before | 111,502 + 22,809 | 134,311 | 75,653 / 58,648 | 24,679 | 3 + 2 | 186.126 | 2 |
| 1 | `review-diff2` after | 113,513 + 22,624 | 136,137 | 76,824 / 59,303 | 23,984 | 3 + 2 | 178.129 | 2 |
| 2 | `review-diff` | 804,028 + 342,487 | 1,146,515 | 1,036,630 / 109,839 | 31,606 | 13 + 8 | 188.204 | 2 |
| 2 | `review-diff2` before | 111,544 + 22,654 | 134,198 | 75,720 / 58,468 | 24,982 | 3 + 2 | 184.141 | 2 |
| 2 | `review-diff2` after | 158,701 + 34,204 | 192,905 | 117,933 / 74,958 | 34,666 | 4 + 3 | 258.298 | 3 |
| 3 | `review-diff` | 967,107 + 304,156 | 1,271,263 | 1,156,339 / 114,876 | 35,062 | 15 + 7 | 212.155 | 2 |
| 3 | `review-diff2` before | 111,254 + 22,617 | 133,871 | 75,636 / 58,225 | 23,803 | 3 + 2 | 174.124 | 2 |
| 3 | `review-diff2` after | 113,641 + 22,813 | 136,454 | 76,772 / 59,672 | 25,620 | 3 + 2 | 186.137 | 2 |

- **Gate missed.** Input ratios to `review-diff` were 0.109, 0.168 and 0.107 (calculated n=3 matched blocks, median 0.109, about 9.2× lower input). No block reached 0.05. Median input was 1,252,330 (classic), 134,198 (before) and 136,454 (after), calculated n=3 per arm.
- **The packet did not reduce live input.** Compared with the before arm, input increased by 1.4%, 43.7% and 1.9% across the three matched blocks. Neither arm had separate coordinator source reads in any of its three trials: the reads seen in the historical `new-4` run did not recur in the live comparison. In block 2 the candidate's second pass proposed strengthening the successful-order test, adding a coordinator request and a third reviewer pass. The candidate needed more input even in the two blocks with the same number of requests.
- **Timing:** median dispatch-to-idle was 196.223 s (classic), 184.141 s (before) and 186.137 s (after), calculated n=3 per arm. The candidate beat the classic arm in two blocks and was slower in one; it beat the before arm in one block and was slower in two. The offline packet-build gain did not produce an end-to-end speedup against the before arm here.
- **Quality and completion:** all nine trials had complete recorded usage, passed fixture tests, and left HEAD and index unchanged. In each trial the report caught both labeled defects, both labeled test problems and neither labeled false positive. All nine called out checkout-after-expiry, scored separately. The related reorder behavior was also discussed; one trial in each arm called it a defect, outside the labeled score. An extra check of each resulting checkout confirmed that a reservation still fails just before expiry and succeeds at expiry; subscriptions still need approval to fix outside the diff. This is a descriptive check on one fixture.
- **Report delivery:** all archived reports reached the coordinator's output whole in all six `review-diff2` trials. For `review-diff`, comparing the six child reports with the delivered text showed two direct copies, two preserved in blockquotes, and two with heading levels adjusted (n=3 trials; report text otherwise preserved).

## 8. Limits

The matched run covers one fixture and one model/effort. Large and clean diffs, targeted follow-ups, owner answers and an existing long conversation are unmeasured. `review-diff` stays the default because the token gate was missed and no general quality rule has been agreed.
