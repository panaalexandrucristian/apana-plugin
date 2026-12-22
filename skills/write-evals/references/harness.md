# Harness: adapters, results, trials, model access

> Derived in part from evals-ops of 0xDarkMatter/claude-mods (MIT), see [NOTICE](../NOTICE). The harness is `scripts/eval_harness.py`: Python 3.9 or newer, standard library only, no network call and no provider API of its own.

## 1. Adapters are commands

The system under test, the judge and every `command` check are commands the harness runs. Each one reads one UTF-8 JSON object on stdin, writes exactly one JSON object on stdout and exits 0.

- The command line is parsed with `shlex.split` and run without a shell, one call at a time. Quote it as one argument: `--system 'python3 my_adapter.py --flag'`.
- `--timeout SEC` (default 300) applies to each call. The child runs in its own process group, and the whole group is killed on a timeout.
- The reply is strict JSON in UTF-8: one JSON object, with no `NaN`, `Infinity` or `-Infinity`, no number too large for a float (`1e999`), no unpaired surrogate escape (`"\ud800"`) at any depth, keys included, and no repeated key in any object: `{"verdict": "fail", "verdict": "pass"}` is rejected, not read as a pass. A reply that breaks this is rejected before anything is kept, so it cannot crash the results file. An invalid system reply is an `execution_error`; an invalid judge or `command` reply is a `grading_error` for that check. Either way the next case still runs.
- A non-zero exit, a timeout, a launch failure, output that is not exactly one strict JSON object, or a missing required key is a failed call. The harness keeps only its stage, the exit status or the exception class. It never writes the command line, stdout or stderr of a failed call to any file. To see why an adapter failed, run it by hand on a sample request:

      echo '{"case_id": "x", "trial": 1, "input": {"message": "hi"}, "context": null, "trial_dir": "/tmp"}' | python3 my_adapter.py

- Adapters are trusted. Run only case files and adapters you wrote or reviewed: they execute commands.
- A command that must never guess: on any parse failure the adapter exits non-zero. It does not invent a verdict.

## 2. The contracts

**System adapter** (`--system`), called once per trial.

- stdin: `{"case_id", "trial" (from 1), "input", "context" (null if absent), "trial_dir"}`. It never receives `expected`, `reference`, `checks`, labels or the split.
- stdout: `{"output": any JSON}`, plus optionally `"tool_calls": [{"name": text, "args": object}]`, `"state": any JSON` (the environment after the system acted, for outcome checks) and `"meta": any JSON`. Every `tool_calls` item needs a non-empty `name` and an `args` object (`{}` for none): the harness never invents a missing `args`, and an item without it makes the reply invalid. A negative tool check needs `tool_calls` to be present, `[]` for none.
- Anything else is an `execution_error`.

**Judge adapter, absolute** (`--judge`, for `judge` checks).

- stdin: `{"mode": "absolute", "case_id", "check_id", "criterion", "input", "context", "expected", "reference", "response"}`, where `response` is the system's `output`, `tool_calls` and `state` (no `meta`).
- stdout: `{"verdict": "pass" | "fail" | "unknown", "reason": non-empty text}`. Anything else is a grading error for that check.

**Judge adapter, pairwise** (`compare --judge`).

- stdin: `{"mode": "pairwise", "case_id", "criterion", "input", "context", "expected", "first": response, "second": response}`. The judge is never told which run a response came from.
- stdout: `{"preferred": "first" | "second" | "tie" | "unsure", "reason": non-empty text}`. Use `tie` for equal satisfaction and `unsure` for insufficient evidence.

**Command check** (a `command` check in `cases.jsonl`).

- stdin: `{"case_id", "check_id", "input", "context", "expected", "reference", "response", "args"}`.
- stdout: `{"verdict": "pass" | "fail", "reason": non-empty text}`.

**Environment.** Every adapter and command check gets the parent environment without `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `CODEX_API_KEY` and `GEMINI_API_KEY` (section 9). The system adapter also gets `WRITE_EVALS_TRIAL_DIR`.

## 3. Outcomes of a trial

| Outcome | Meaning |
|---|---|
| `pass` | every check that ran passed |
| `fail` | a valid check showed the response is wrong |
| `execution_error` | the system adapter failed or replied invalidly; no check ran |
| `grading_error` | a check could not be evaluated (bad regex, missing `tool_calls`, a judge or command that failed, a judge check without `--judge`) and no check failed |
| `ungraded` | the case has no checks, or a judge answered `unknown` |

When more than one applies the first of `execution_error`, `fail`, `grading_error`, `ungraded` wins, so a valid failure is never hidden by an error elsewhere in the same trial, and each check's own verdict is kept in `checks`. An exception inside the harness for one trial becomes `execution_error` or `grading_error` with `internal error: <type>: <message>`, and the run goes on with the next case. A failing case never stops the run, and an `ungraded` or errored trial is never counted as a pass.

## 4. Commands and files

    eval_harness.py run --cases FILE --system CMD --out DIR [--judge CMD] [--trials K] [--metric-k k] [--classification] [--split dev|test] [--timeout SEC]
    eval_harness.py check-graders --cases FILE --examples FILE --out DIR [--judge CMD] [--split dev|test] [--judge-repeats 3] [--min-per-class N --min-class-agreement X] [--timeout SEC]
    eval_harness.py compare --cases FILE --a RUN_DIR --b RUN_DIR --out DIR [--judge CMD --criterion TEXT] [--judge-repeats 3] [--human-labels FILE] [--timeout SEC]

`--out` must be a new or empty folder. All input is checked before anything runs; invalid input exits 2 and writes nothing.

**`run`** writes `results.jsonl` (one line per case, as soon as its trials finish) and, only when the run completes, `summary.json`. A folder without `summary.json` is a run that did not complete: report it as not run.

- A `results.jsonl` line: `case_id`, `category`, `should_trigger`, `split`, `label_status`, `trials` (each: `trial`, `outcome`, `reason`, `response`, `error`, `duration_ms`, `checks` with `id`, `type`, `verdict`, `reason`, and on judge checks `judge_status` and, when skipped, `skipped_because`), `pass_count`, `graded_count` (pass plus fail), `all_graded`, `pass_at_k`, `pass_pow_k` (null unless there are repeated trials and all of them were graded).
- `summary.json` (schema `write-evals.run/v1`): the dataset's `dataset_sha256`, the split, `trials_per_case`, `cases_total`, `trials_total`, the five `outcomes` (they add up to `trials_total`), `pass_rate_graded` (pass over pass plus fail), `pass_rate_all` (pass over every trial), `excluded_from_graded_rate`, breakdowns by category, `should_trigger`, split and label status, `repeated_trials`, `trials_note`, the `judge` block, `checks_by_type`, `labels_not_confirmed`, `coverage_warnings` and the names (never the values) in `api_key_env_removed`. Every rate is `{numerator, denominator, value}`, and `value` is null when the denominator is 0. The command lines are not stored: only the executable name and a hash of the arguments.
- Sibling `uncertainty` entries use `method`, `cases`, `eligible_cases`, `excluded_cases`, `se` (where applicable) and `ci95`. Opt-in blocks are `subset_metrics` (section 7) and `classification` (section 6).

**`check-graders`** writes `grader-check.json`: counts, `grader_defects`, `check_errors` (every individual check that errored, also when another check failed), `incomplete_grading`, the cases lacking a known-valid or known-invalid example, and a `judge` block with one entry per rubric. See [graders.md](graders.md) and [judge-calibration.md](judge-calibration.md). Without `--judge` the judge checks of a whole-case example are skipped and no judge label is compared: a whole-case example that then has no failing completed check is listed in `incomplete_grading`, never as a pass or a defect.

**`compare`** writes `comparison.json` and, with `--judge`, `pairs.jsonl` (for every pair, each order's raw verdict and reason or its error). It needs two completed runs of the same dataset (same `dataset_sha256`, split and trial count). Before comparing it proves that each run's `results.jsonl` holds exactly the case-trial pairs its `summary.json` and the dataset call for, with the summary's outcome counts: a duplicate, missing, malformed or unexpected pair, or an empty or truncated file, makes it exit 2, so two equally truncated runs are never compared. A recorded `execution_error` may have no response (that pair is `not_compared`); every other trial needs one. It lists changed outcomes by `case_id` and trial, and the unchanged count, and stores a `trials_note`. The `paired` block does not require a judge. With a judge, `pairs_attempted_in_both_orders` and `pairs_judged_in_both_orders` distinguish attempts from valid double replies. Only conclusive double replies enter the consistency denominator. `abstained` pairs do not enter it. `single_order_choices` counts every valid primary reply (the first reply of an order; the extra `--judge-repeats` replies feed only `repeat_stability`), even if the other order failed; `inconsistent_by_slot` counts conclusive inconsistencies by raw slot choice.

## 5. Exit codes

| Command | 0 | 1 | 2 |
|---|---|---|---|
| `run` | every trial passed and no pass relied on an UNVALIDATED judge | the run completed in any other way | bad usage or input, nothing ran |
| `check-graders` | no defect, no check error, no incomplete example, a known-valid and a known-invalid example (graded to a pass or a fail) for every case with checks, and every judge rubric meets its stated targets | anything else | bad usage or input |
| `compare` | with a judge: every pair judged consistently, none missing, no judge error; without a judge: the comparison was written | an incomplete, erroring, abstained or inconsistent comparison | bad usage or input, or runs that cannot be compared |

An interrupted `run` exits 130 and has no `summary.json`. Exit 0 is not the objective: it never means the decision rule was met. Compare the numbers in `summary.json` with the decision rule yourself.

## 6. Report from the result files

Each file answers one kind of question. A folder without `summary.json` is a run that did not complete: report it as not run, and take no number from what it printed.

| Question | File |
|---|---|
| the aggregate result of a completed run (rates, outcomes, judge status, labels, coverage) | `summary.json` |
| individual outputs, check verdicts and reasons, the failure review (plan section 11) | `results.jsonl` |
| sanity and calibration evidence (defects, check errors, incomplete examples, rubric agreement) | `grader-check.json` |
| a comparison of two runs | `comparison.json` and `pairs.jsonl` |

From `summary.json`:

- Give each rate as x/y, its 95% interval and method where available, and what was excluded (`excluded_from_graded_rate`). If `pass_rate_graded` has a null value, say nothing was graded.
- Say which labels were not confirmed (`labels_not_confirmed`) and which coverage warnings the harness raised.
- Say the judge status. The summary always says UNVALIDATED when a judge was used, and the judge's verdicts are not ground truth: report how many passes rely on it.
- Repeat `trials_note` (`summary.json` and, for a comparison, `comparison.json` each carry one). With one trial per case it says that each case ran one trial and that a case's pass or fail is not a reliable per-case pass rate, and it gives the number of cases the aggregate counts. Do not print a per-case pass rate from one trial.
- Distinguish the offline demonstration from a live evaluation, and mark what you could not run as NOT RUN.

From `results.jsonl`: read every `fail`, `execution_error`, `grading_error` and `ungraded` trial with its response and its checks, and a sample of the passes, then classify each as [graders.md](graders.md) section 7 says. `summary.json` has the counts, not the responses, so it cannot hold the failure review.

**Uncertainty.** One binary observation per independent eligible case uses approximate Wilson intervals. With repeats, keep the pooled rate (it weights a case by its eligible trials) and treat each independent case as a cluster. `case_mean` is the separate equal-weight estimate: the mean of the per-case rates over the m cases with at least one eligible trial (a case with none is left out of m), with `se` `sqrt(sum((rᵢ−mean)^2)/(m(m−1)))` (m ≥ 2) and the Hoeffding radius `sqrt(log(40)/(2m))`, clipped to [0, 1]. The two agree when every case has the same number of eligible trials; report the one that matches the claim (share of graded trials, or the typical case). For C selected cases, successes xᵢ, eligible trials nᵢ ≤ K, and rate R, `se` is `sqrt(C/(C−1) * sum((xᵢ−R*nᵢ)^2))/sum(nᵢ)` (C ≥ 2, positive denominator). Include zero-eligible cases in C for the chosen stratum. The conservative Hoeffding radius is `K*sqrt(C*log(40)/2)/sum(nᵢ)`, clipped to the parameter range. These bounds assume independent case draws; a curated suite is a description of its own cases, and a wide interval can mean cannot tell. Miller (arXiv:2411.00640) motivates case-level inference; the interval choices are the harness's.

**Paired comparison.** `paired` gives mean B−A across per-case pass fractions with every trial graded in both arms, SE and a 95% interval. Keep the listed exclusions. At K=1 subtract opposite endpoints of exact 97.5% Clopper–Pearson gain and loss intervals (95% Bonferroni bound); `mcnemar` is an auxiliary exact equality test, not the decision rule, and when its positive probability rounds to zero, `mcnemar.p_value` reports the string `"<5e-324"` (below the smallest positive float). For K>1 use a Hoeffding bound for per-case differences in [−1, 1]. Missing paired evidence does not establish a tie.

**Classification.** `classification` scores confirmed `expected_label` and `should_trigger` separately against explicit structured `output.label` and `output.triggered`. Report truth and evaluable supports, confusion, precision and recall, prediction coverage, and missing, malformed, unconfirmed, inapplicable and execution-error counts. Precision and recall use evaluable predictions only; zero denominators are null. False and missed triggers are observed mistakes among these predictions. An unrelated grade does not affect the diagnostic.

## 7. Repeated trials: pass@k and pass^k

A nondeterministic system can answer differently each time, so one run per case is one sample. Run `--trials K`. With K above 1 the harness reports, per case, the passes over its graded trials, and across cases:

- **pass@K**: the share of cases where at least one of the K trials passed (can this ever work).
- **pass^K**: the share of cases where all K trials passed (does it work every time, which is what a user meets).

Always name the k (pass@3, pass^3) and give the numerator and denominator. The observed pass@K and pass^K are measured over the cases whose K trials were all graded, and `excluded_cases` lists the others: an errored trial is not a failed one. They are counts, not probabilities, and one usable trial left after errors is still one sample, not a reliable per-case rate. pass@k flatters: if every independent trial passed with probability 0.25, the chance that at least one of k = 4 trials passes is 1 - 0.75^4 = 0.68359375 (calculated), and it keeps rising with k. A pass@k of 0 for large k usually means a broken task, not a weak system: check the case with a known-valid response ([graders.md](graders.md)).

`--metric-k k` (1 ≤ k ≤ K) uses every k-trial subset of each fully graded case, with no added calls. For c passes, the per-case fractions are `1−C(K−c,k)/C(K,k)` for any pass and `C(c,k)/C(K,k)` for all pass. Report the mean across eligible cases with its interval, k, K and exclusions. These are exact subset averages; interpreting them as success probabilities for fresh trials assumes conditional independence and matching trial settings (τ-bench, arXiv:2406.12045, §3).

## 8. Isolation and state

Each trial gets a fresh, empty folder (`trial_dir`, also `WRITE_EVALS_TRIAL_DIR`), deleted after the trial. The working directory does not change, so relative adapter paths keep working. The harness cannot reset anything outside that folder. For a system that changes state (a database, an account, a shared file), the adapter must reset that state when it starts, and must return the state afterwards in `state`, so that a `json_path` check on `state` verifies the outcome. Without a reset, trials contaminate each other and a pass can be luck.

Start from production-relevant state. Keep privacy-safe ordered traces in `meta` or store a controlled durable reference; avoid exposing credentials or private inputs.

## 9. Model access, billing and quota

Use only a CLI that is signed in with the user's own Claude, ChatGPT or Google subscription. The harness has no provider code, so a model enters through an adapter you write in the project. Never use an API key, a paid eval platform or the discontinued OpenAI Evals API, and follow the user's own rules about which CLIs may be started.

**The wrapper.** A judge adapter script reads the request, fills a rubric prompt, runs a CLI that prints text, takes the final answer out of the CLI's envelope, and prints the contract's JSON only if that answer is exactly one valid reply. It handles both judge modes. A system adapter is the same without the rubric and the verdict step. The skeleton was exercised against fake CLI responses in `scripts/test_eval_harness.py` (valid and malformed replies) and was not run against a live model. Pass the CLI after `--`, for example `--judge 'python3 judge_adapter.py --rubric rubric.txt --envelope-field result -- <cli command>'`:

    import argparse, json, re, subprocess, sys

    MODES = {"absolute": ("verdict", ("pass", "fail", "unknown")),
             "pairwise": ("preferred", ("first", "second", "tie", "unsure"))}
    TOKEN = re.compile(r"\{(criterion|input|context|expected|reference|response|first|second)\}")


    def build_prompt(rubric, request):
        # one pass over the rubric, so text inside a field is never read as another token
        def fill(match):
            value = request.get(match.group(1))
            return value if match.group(1) == "criterion" else json.dumps(value, ensure_ascii=False, indent=2)
        return TOKEN.sub(fill, rubric)


    def one_value_per_key(pairs):
        # json.loads keeps the last value of a repeated key and hides the first: {"verdict": "fail", "verdict": "pass"}
        if len({key for key, _ in pairs}) != len(pairs):
            raise ValueError("a key is repeated")
        return dict(pairs)


    def final_answer(stdout, envelope_field):
        if envelope_field is None:  # codex and opencode print the final message as plain text
            return stdout
        envelope = json.loads(stdout, object_pairs_hook=one_value_per_key)  # claude --output-format json: "result"; gemini: "response"
        answer = envelope.get(envelope_field) if isinstance(envelope, dict) else None
        if not isinstance(answer, str):
            raise ValueError("no text in the CLI envelope")
        return answer


    def parse_reply(answer, key, allowed):
        text = answer.strip()
        fenced = re.fullmatch(r"```(?:json)?\s*(.*?)\s*```", text, re.S)
        reply = json.loads(fenced.group(1) if fenced else text, object_pairs_hook=one_value_per_key)  # the whole answer is one JSON object: no prose, no second object, no repeated key
        if not isinstance(reply, dict) or set(reply) != {"reason", key}:  # a nested or extra field is not a reply
            raise ValueError("not exactly a reason and a " + key)
        if reply[key] not in allowed or not isinstance(reply["reason"], str) or not reply["reason"].strip():
            raise ValueError("bad verdict or empty reason")
        return {key: reply[key], "reason": reply["reason"]}


    def main():
        split = sys.argv.index("--")
        parser = argparse.ArgumentParser()
        parser.add_argument("--rubric", required=True)
        parser.add_argument("--envelope-field")
        options, cli = parser.parse_args(sys.argv[1:split]), sys.argv[split + 1:]
        request = json.load(sys.stdin)
        key, allowed = MODES[request["mode"]]
        with open(options.rubric, encoding="utf-8") as handle:
            prompt = build_prompt(handle.read(), request)
        done = subprocess.run(cli, input=prompt, capture_output=True, text=True, timeout=250)
        if done.returncode != 0:
            raise RuntimeError("the CLI failed")
        print(json.dumps(parse_reply(final_answer(done.stdout, options.envelope_field), key, allowed)))


    try:
        main()
    except Exception:
        sys.exit(1)  # never guess a verdict: the harness records a failed call, not a verdict

The rubric file is the prompt of [the rubric template](../assets/judge-rubric.template.md), absolute or pairwise, with its RULES and train-split EXAMPLES written out and the tokens `{criterion}`, `{input}`, `{context}`, `{expected}`, `{reference}` and `{response}` (absolute) or `{criterion}`, `{input}`, `{context}`, `{expected}`, `{first}` and `{second}` (pairwise) left in place. The wrapper fills them from the request, so the judge sees the actual criterion, the case's context and its expected and reference text. The answer must be the JSON object alone (a single Markdown code fence around it is accepted): prose that merely contains a verdict, two objects, a verdict nested in another object, an object with a repeated key (`{"reason": "r", "verdict": "fail", "verdict": "pass"}`), a missing or blank `reason` or an extra field is rejected and the wrapper exits 1. Use `--envelope-field result` for `claude -p ... --output-format json`, `--envelope-field response` for Gemini, and omit it for plain-text CLIs. A CLI that takes the prompt as an argument instead of stdin needs `cli + [prompt]` instead of `input=prompt`. One adapter command uses one rubric file: criteria that need different worked examples need their own adapter command and case file.

**Recipes.** Check each installed CLI's `--help` and its sign-in before use, and never require one in particular.

| CLI | Command | Where the text is |
|---|---|---|
| OpenCode | `opencode run -m <provider>/<model> '<prompt>'` ([CLI docs](https://opencode.ai/docs/cli/)); the model is any you signed in to; add `--archived` to keep scripted sessions out of the session list | stdout: the reply (the `> build · <model>` banner goes to stderr); `--format json` prints one JSON event per line and the reply is `part.text` of the event with `"type":"text"` |
| Codex | `codex exec --ephemeral --skip-git-repo-check -` with the prompt on stdin ([non-interactive mode](https://developers.openai.com/codex/noninteractive)) | stdout: only the final message |
| Claude Code | `claude -p '<prompt>' --output-format json` ([headless](https://code.claude.com/docs/en/headless)); never `--bare`, which does not use the subscription login | the `result` field |
| Gemini CLI | `gemini -p '<prompt>' --output-format json` ([headless](https://google-gemini.github.io/gemini-cli/docs/cli/headless.html)) | the `response` field |

Run on 2026-12-17 with the prompt `Reply with exactly the one word: OK`, one call each: OpenCode 2.5.1 (`claude-agent/haiku`) and Codex 0.171.0 each printed `OK` and a newline on stdout, with their banners on stderr. That is one call per CLI, not a guarantee for other models or versions. The Claude Code and Gemini CLI rows come from their documentation (Claude Code and Gemini CLI headless pages, linked above) and were not run, so run each once with a harmless prompt before relying on its output field.

If a CLI is forbidden by the user's own rules, use another route. An agent CLI adds its own system prompt, tools and project files. When the CLI is not the system under test, say so as a limitation, and give a judge no tools where the CLI lets you.

**Before the first live call, verify** and write down in plan section 8: the account you are logged in to, the provider and the exact model, that your subscription covers this use, the quota, and whether a paid-credit fallback is switched on. If you cannot verify the billing, do not run that live path: the offline example and every offline step stay usable.

**What the sources say** (pages read on 2026-12-17; check them again):

- Claude Code: with `ANTHROPIC_API_KEY` set, Claude Code uses the key and bills API usage, not the subscription; decline any API-credit option to stay inside the plan ([Pro or Max plan article](https://support.claude.com/en/articles/11145838-using-claude-code-with-your-pro-or-max-plan)).
- Codex: ChatGPT plans include the Codex CLI and `codex exec`; API-key sessions use separate API pricing, not the ChatGPT allowance; on Plus and Pro, use beyond the included limit can automatically use credits you already have ([pricing](https://developers.openai.com/codex/pricing)). `CODEX_API_KEY` makes `codex exec` use an API key.
- Gemini CLI: the free tier with a Google login allows 1000 model requests per user per day and 60 per minute; a Gemini API key can be free-tier (unpaid) or pay-per-token, so confirm which ([quota and pricing](https://google-gemini.github.io/gemini-cli/docs/quota-and-pricing.html)). Do not rely on a free tier you have not checked.

The harness removes the four key variables above from every adapter as a precaution against an accidental metered route. That is not proof that a call is covered by the subscription (credits and other providers exist), it prints their names (never the values) in `api_key_env_removed`, and it offers no switch to keep them: a system under test that needs a paid key is outside this skill's cost rule.

**Count the calls before you start and tell the user.** Upper bound: cases x trials x (1 system call + judge checks per case), plus 2 per pair in `compare`, plus in `check-graders` 1 per label of a judge check and, for a label without `check_id`, 1 per judge check of its case (`unsure` labels make no call). Dev-only `--judge-repeats 3` with a judge triples only the labels of a judge check and the two orders of each compared pair; a whole-case label is not repeated. Use explicit dev examples or two dev runs. `repeat_stability` reports attempts, extra calls, complete triplets, mean modal share, unstable and excluded groups, abstentions and errors. Only the first judgment counts for the ordinary result. A deterministic failure skips the judge, so the real number is lower. One adapter call can make several provider requests (an agent CLI), so distinguish adapter calls from provider requests, and stop at the included limits.

## 10. Try it offline

The toy example has seven cases, a stand-in system and a stand-in judge. It runs with no model, no network and no credentials. The demo `run` command is in [SKILL.md](../SKILL.md), section Commands. The `check-graders` demo:

    python3 -B ${CLAUDE_SKILL_DIR}/scripts/eval_harness.py check-graders --cases ${CLAUDE_SKILL_DIR}/assets/cases.example.jsonl --examples ${CLAUDE_SKILL_DIR}/assets/grader-examples.example.jsonl --judge 'python3 -B ${CLAUDE_SKILL_DIR}/scripts/example_judge.py' --out "$(mktemp -d)/graders"

Expected from `run`: 5 pass, 1 fail (`french-order-005`, a documented gap of the stand-in system), 1 ungraded (`unlabeled-007`, no label), pass rate 5/6 over graded trials, judge UNVALIDATED, exit 1. Expected from `check-graders`: 29 examples, 28 used and 1 unsure excluded; no defect, no check error and no incomplete example; every case with checks has a known-valid and a known-invalid example; its three synthetic illustrative labels give one disagreement (`ex-polite-3`: the stand-in judge rejects a valid paraphrase), with the rubric UNVALIDATED; exit 1. Without `--judge`, the two `thanks-002` examples that need the courtesy judge (`ex-thanks-valid`, `ex-thanks-invalid-curt`) are reported as incomplete grading, not as passes or defects. These labels are demonstrations, not human evidence about any LLM.
