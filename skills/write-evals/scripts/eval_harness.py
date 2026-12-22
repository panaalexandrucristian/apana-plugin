#!/usr/bin/env python3
"""write-evals harness: run eval cases against a system under test, check the graders, compare runs.

Derived in part from the evals-ops skill of 0xDarkMatter/claude-mods at commit
25a03abe26f6c595243a81104e831ab8c597bdbf (MIT); see NOTICE in the skill folder.

Standard library only. This file makes no network call and knows no provider API: the system under
test, the LLM judge and the custom checks are commands (adapters) that read one JSON object on stdin
and write one JSON object on stdout. references/harness.md has the contracts and the recipes that
point an adapter at a Claude, ChatGPT or Google subscription CLI.

    eval_harness.py run           --cases FILE --system CMD --out DIR [--judge CMD] [--trials K]
    eval_harness.py check-graders --cases FILE --examples FILE --out DIR [--judge CMD]
    eval_harness.py compare       --cases FILE --a RUN_DIR --b RUN_DIR --out DIR [--judge CMD --criterion TEXT]

Exit codes: 0 all good, 1 completed but not all good, 2 bad usage or bad input (nothing ran).
Adapters are trusted commands: run only case files and adapters you wrote or reviewed.
"""
import argparse
import datetime
import hashlib
import json
import math
import os
import re
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from collections import Counter
from decimal import Decimal, InvalidOperation
from fractions import Fraction

SCHEMA_RUN = "write-evals.run/v1"
SCHEMA_GRADER = "write-evals.grader-check/v1"
SCHEMA_COMPARE = "write-evals.compare/v1"

# Keys that switch a CLI from the subscription to metered API billing (see references/harness.md).
STRIPPED_ENV = ("ANTHROPIC_API_KEY", "OPENAI_API_KEY", "CODEX_API_KEY", "GEMINI_API_KEY")

OUTCOMES = ("pass", "fail", "execution_error", "grading_error", "ungraded")
CATEGORIES = ("normal", "edge", "adversarial")
LABEL_STATUSES = ("confirmed", "uncertain", "missing")
SPLITS = ("dev", "test")
DETERMINISTIC = ("equals", "contains", "regex", "json_path", "tool_called", "command")
CHECK_TYPES = DETERMINISTIC + ("judge",)
DEFAULT_TIMEOUT = 300.0

CASE_REQUIRED = ("id", "input", "category", "label_status", "checks")
CASE_OPTIONAL = ("context", "expected", "reference", "should_trigger", "expected_label", "split", "source", "why", "notes")
CHECK_FIELDS = {
    "equals": {"value", "any_of", "ignore_case", "field"},
    "contains": {"value", "ignore_case", "field"},
    "regex": {"pattern", "ignore_case", "field"},
    "json_path": {"path", "value", "any_of", "exists", "field"},
    "tool_called": {"name", "args"},
    "command": {"command", "args"},
    "judge": {"criterion"},
}
EXAMPLE_REQUIRED = ("example_id", "case_id", "response", "label", "label_source")
EXAMPLE_OPTIONAL = ("check_id", "split", "note")
LABEL_SOURCES = ("known-valid", "known-invalid", "human", "illustrative")

JUDGE_UNVALIDATED = ("Judge verdicts are UNVALIDATED: they have not been shown to agree with enough human labels "
                     "under a stated rule. They are not authoritative and not ground truth.")
JUDGE_NOT_USED = "No LLM judge verdict was used in this run."
POSITION_STATEMENT = ("Every pair with two responses was sent to the judge in both orders (one primary attempt per order). A pair counts as "
                      "judged only when both orders returned a valid verdict; a pair where either order failed is a judge "
                      "error. A pair with an unsure verdict and no error is an abstention. Errors and abstentions are "
                      "left out of the consistency and winner counts. Pairs whose winner changed with the "
                      "order are reported as inconsistent and are not counted as wins or ties. Judging both orders "
                      "detects position instability and exposes position bias; it does not remove it, and consistent "
                      "verdicts can still be biased.")
SKIP_NO_JUDGE = "no_judge_adapter"
SKIP_DETERMINISTIC_FAILURE = "deterministic_failure"
TRIAL_NOTE_ONE = ("Each case ran 1 trial. For a nondeterministic system one trial is one sample per case, so a case's "
                  "pass or fail is not a reliable per-case pass rate. Aggregates count {n} cases with 1 trial each.")
TRIAL_NOTE_MANY = "Each case ran {k} trials. pass@{k} and pass^{k} count only cases whose {k} trials were all graded."
COMPARE_NOTE_ONE = ("Each case ran 1 trial in each run. For a nondeterministic system one trial is one sample per case, so a "
                    "changed or unchanged outcome, a win, a tie or an inconsistency for one case is not a reliable per-case result. "
                    "Counts are over {n} case-trial pairs, one per case.")
COMPARE_NOTE_MANY = "Each case ran {k} trials in each run; trial t of run A is paired with trial t of run B ({n} case-trial pairs)."


class InputError(Exception):
    """Bad usage or bad input: nothing ran, exit code 2."""


# ---------------------------------------------------------------------------------------------
# small helpers

def now_utc():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def short(value, limit=80):
    text = json.dumps(value, ensure_ascii=False) if not isinstance(value, str) else repr(value)
    return text if len(text) <= limit else text[:limit - 3] + "..."


def rate(numerator, denominator):
    return {"numerator": numerator, "denominator": denominator,
            "value": round(numerator / denominator, 4) if denominator else None}


def fmt_rate(r, uncertainty):
    value = "n/a" if r["value"] is None else f"{r['value']:.4f}"
    text = f"{r['numerator']}/{r['denominator']} ({value})"
    return f"{text}; {fmt_interval(uncertainty)}"


def fmt_interval(evidence):
    interval = evidence["ci95"]
    if interval is None:
        return "95% interval unavailable (no eligible observations)"
    low, high = interval
    return f"95% interval [{low:.4f}, {high:.4f}] ({evidence['method']})"


def wilson(k, n, z=1.96):
    """Wilson 95% interval for k of n, as [low, high]; None when n is 0."""
    if n == 0:
        return None
    p = k / n
    denom = 1 + z * z / n
    centre = (p + z * z / (2 * n)) / denom
    half = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / denom
    return [round(max(0.0, centre - half), 4), round(min(1.0, centre + half), 4)]


def bounded_interval(mean, span, cases, low, high):
    radius = span * math.sqrt(math.log(40) / (2 * cases))
    return [max(low, mean - radius), min(high, mean + radius)]


def case_mean_evidence(rates):
    """Equal-weight mean of per-case rates in [0, 1]; the pooled rate weights a case by its eligible trials."""
    cases = len(rates)
    mean = sum(rates) / cases
    se = math.sqrt(sum((rate - mean) ** 2 for rate in rates) / (cases * (cases - 1))) if cases > 1 else None
    return {"method": "hoeffding", "eligible_cases": cases, "mean": mean, "se": se,
            "ci95": bounded_interval(mean, 1, cases, 0, 1)}


def rate_uncertainty(counts, max_observations):
    """Case-clustered evidence for a pooled rate; each pair is successes, eligible observations."""
    counts = list(counts)
    cases = len(counts)
    numerator = sum(x for x, _ in counts)
    denominator = sum(n for _, n in counts)
    eligible = sum(n > 0 for _, n in counts)
    se, interval, case_mean = None, None, None
    if max_observations == 1:
        method, interval = "wilson", wilson(numerator, denominator)
    else:
        method = "hoeffding"
        if denominator:
            mean = numerator / denominator
            if cases > 1:
                residuals = sum((x - mean * n) ** 2 for x, n in counts)
                se = math.sqrt(cases / (cases - 1) * residuals) / denominator
            # At the population rate, (x - mean*n)/max_observations has range length one.
            interval = bounded_interval(mean, max_observations * cases / denominator, cases, 0, 1)
            case_mean = case_mean_evidence([x / n for x, n in counts if n])
    return {"method": method, "cases": cases, "eligible_cases": eligible,
            "excluded_cases": cases - eligible, "se": se, "ci95": interval, "case_mean": case_mean}


def grouped_rate_uncertainty(rows, case_ids, max_observations, eligible, success):
    counts, totals = Counter(), Counter()
    for row in rows:
        if eligible(row):
            case_id = row["case_id"]
            totals[case_id] += 1
            counts[case_id] += bool(success(row))
    return rate_uncertainty(((counts[c], totals[c]) for c in case_ids), max_observations)


def binomial_upper_tail(k, n, p):
    """P(X >= k), summing away from the mode in the smaller tail."""
    if p == 0:
        return 0.0
    if p == 1:
        return 1.0
    if k <= n * p:
        return 1 - binomial_upper_tail(n - k + 1, n, 1 - p)
    log_combination = math.lgamma(n + 1) - math.lgamma(k + 1) - math.lgamma(n - k + 1)
    term = math.exp(log_combination + k * math.log(p) + (n - k) * math.log1p(-p))
    total = term
    for i in range(k, n):
        term *= (n - i) / (i + 1) * p / (1 - p)
        if total + term == total:
            break
        total += term
    return min(1.0, total)


def exact_binomial_lower(k, n):
    tail = .0125  # Equal-tailed 97.5% interval, used twice in the paired bound.
    if k == 0:
        return 0.0
    if k == n:
        return math.exp(math.log(tail) / n)
    lo, hi = 0.0, 1.0
    while hi - lo > 1e-14:
        mid = (lo + hi) / 2
        if binomial_upper_tail(k, n, mid) < tail:
            lo = mid
        else:
            hi = mid
    return lo


def paired_binary_ci(gains, losses, n):
    if not n:
        return None
    # Subtract opposite endpoints of two exact binomial intervals (Bonferroni).
    return [exact_binomial_lower(gains, n) + exact_binomial_lower(n - losses, n) - 1,
            1 - exact_binomial_lower(n - gains, n) - exact_binomial_lower(losses, n)]


def exact_two_sided_p(losses, gains):
    n = losses + gains
    # One integer division: a one-sided float would round to 0 before the doubling (n = 1075 and more).
    p = min(1.0, 2 * sum(math.comb(n, i) for i in range(min(losses, gains) + 1)) / (1 << n))
    return p if p > 0.0 else f"<{math.nextafter(0.0, 1.0)}"


def cohen_kappa(pairs):
    """Cohen kappa of (rater1, rater2) label pairs; None when it is undefined."""
    n = len(pairs)
    if n == 0:
        return None
    po = sum(1 for a, b in pairs if a == b) / n
    first, second = Counter(a for a, _ in pairs), Counter(b for _, b in pairs)
    pe = sum((first[label] / n) * (second[label] / n) for label in set(first) | set(second))
    if abs(1 - pe) < 1e-12:
        return None
    return round((po - pe) / (1 - pe), 4)


def sha256_text(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def command_identity(text):
    """What is kept of a command: the executable name and a hash of the argument list, never the arguments."""
    argv = shlex.split(text)
    return {"executable": os.path.basename(argv[0]), "argv_sha256": sha256_text(json.dumps(argv))}


def parse_command(text, flag):
    try:
        argv = shlex.split(text)
    except ValueError as exc:
        raise InputError(f"{flag}: cannot parse the command ({exc})")
    if not argv:
        raise InputError(f"{flag}: the command is empty")
    return argv


def write_json(path, obj):
    with open(path, "w", encoding="utf-8") as handle:
        json.dump(obj, handle, indent=2, ensure_ascii=False)
        handle.write("\n")


def prepare_out(path):
    if os.path.exists(path):
        if not os.path.isdir(path):
            raise InputError(f"--out {path} exists and is not a folder")
        if os.listdir(path):
            raise InputError(f"--out {path} is not empty: use a new or empty folder")
    else:
        os.makedirs(path)
    return path


def sanitized_env():
    removed = [name for name in STRIPPED_ENV if name in os.environ]
    return {k: v for k, v in os.environ.items() if k not in STRIPPED_ENV}, removed


class Context:
    """What every adapter call needs: timeout, the cleaned environment, the judge command."""

    def __init__(self, timeout, judge_argv=None, judge_missing="error"):
        self.timeout = timeout
        self.env, self.env_removed = sanitized_env()
        self.judge_argv = judge_argv
        self.judge_missing = judge_missing  # "error" in a run, "skip" in check-graders


# ---------------------------------------------------------------------------------------------
# strict JSON: the one reader of adapter replies, JSONL files and JSON text found inside a response

class NotStrictJson(ValueError):
    """The text is well-formed JSON that the contract refuses; str(exc) says why."""


def reject_constant(name):
    raise NotStrictJson("a number is not finite")


def reject_duplicate_keys(pairs):
    """Python keeps the last value of a repeated key and drops the others silently, so a contradictory object
    such as {"verdict": "fail", "verdict": "pass"} would read as a pass. It is refused instead."""
    keys = [key for key, _ in pairs]
    if len(set(keys)) != len(keys):
        raise NotStrictJson("an object has a duplicate key")
    return dict(pairs)


def strict_problem(value):
    """None when every number is finite and every text (object keys too) encodes as UTF-8; else why not."""
    stack = [value]
    while stack:
        item = stack.pop()
        if isinstance(item, float) and not math.isfinite(item):
            return "a number is not finite"
        if isinstance(item, int):
            try:
                float(item)
            except OverflowError:
                return "a number is not finite"
        if isinstance(item, str):
            try:
                item.encode("utf-8")
            except UnicodeEncodeError:
                return "a text holds an unpaired surrogate, so it is not UTF-8"
        elif isinstance(item, list):
            stack.extend(item)
        elif isinstance(item, dict):
            for key, child in item.items():
                stack.append(key)
                stack.append(child)
    return None


def strict_loads(text):
    """json.loads for text that must be strict JSON. Raises NotStrictJson for NaN, Infinity, -Infinity, a number
    too large for a float (1e999), an object with a repeated key and a text with an unpaired surrogate, at any
    depth and in object keys too. Other malformed JSON raises ValueError or RecursionError as json.loads does."""
    value = json.loads(text, parse_constant=reject_constant, object_pairs_hook=reject_duplicate_keys)
    problem = strict_problem(value)
    if problem:
        raise NotStrictJson(problem)
    return value


# ---------------------------------------------------------------------------------------------
# reading and validating files

def read_jsonl(path):
    try:
        with open(path, "rb") as handle:
            raw = handle.read()
    except OSError as exc:
        raise InputError(f"cannot read {path}: {exc.strerror or type(exc).__name__}")
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        raise InputError(f"{path} is not valid UTF-8")
    rows = []
    for number, line in enumerate(text.split("\n"), 1):
        if not line.strip():
            continue
        try:
            obj = strict_loads(line)
        except NotStrictJson as exc:
            raise InputError(f"{path}:{number}: not strict JSON: {exc}")
        except (ValueError, RecursionError):
            raise InputError(f"{path}:{number}: not valid JSON (comment lines are not allowed)")
        if not isinstance(obj, dict):
            raise InputError(f"{path}:{number}: the line is not a JSON object")
        rows.append((number, obj))
    return rows, hashlib.sha256(raw).hexdigest()


def need_text(value, where, name):
    if not isinstance(value, str) or not value.strip():
        raise InputError(f"{where}: {name} must be a non-empty string")


def validate_check(raw, index, where):
    if not isinstance(raw, dict):
        raise InputError(f"{where}: a check must be a JSON object")
    kind = raw.get("type")
    if kind not in CHECK_TYPES:
        raise InputError(f"{where}: unknown check type {kind!r} (use one of {', '.join(CHECK_TYPES)})")
    unknown = sorted(set(raw) - CHECK_FIELDS[kind] - {"type", "id", "negate"})
    if unknown:
        raise InputError(f"{where}: field(s) {', '.join(unknown)} do not belong to a {kind} check")
    check = dict(raw)
    check["id"] = raw.get("id", f"{index}-{kind}")
    need_text(check["id"], where, "id")
    if "negate" in raw:
        if kind == "judge":
            raise InputError(f"{where}: negate is only for deterministic checks")
        if not isinstance(raw["negate"], bool):
            raise InputError(f"{where}: negate must be true or false")
    if "ignore_case" in raw and not isinstance(raw["ignore_case"], bool):
        raise InputError(f"{where}: ignore_case must be true or false")
    if "field" in raw:
        need_text(raw["field"], where, "field")
        if "" in raw["field"].split("."):
            raise InputError(f"{where}: field has an empty segment")
    if kind == "equals":
        if ("value" in raw) == ("any_of" in raw):
            raise InputError(f"{where}: an equals check needs exactly one of value or any_of")
    elif kind == "contains":
        need_text(raw.get("value"), where, "value")
    elif kind == "regex":
        need_text(raw.get("pattern"), where, "pattern")
    elif kind == "json_path":
        need_text(raw.get("path"), where, "path")
        if "" in raw["path"].split("."):
            raise InputError(f"{where}: path has an empty segment")
        if sum(key in raw for key in ("value", "any_of", "exists")) != 1:
            raise InputError(f"{where}: a json_path check needs exactly one of value, any_of or exists")
        if "exists" in raw and raw["exists"] is not True:
            raise InputError(f"{where}: exists must be true (use negate for 'must not exist')")
    elif kind == "tool_called":
        if "name" in raw:
            need_text(raw["name"], where, "name")
        if "args" in raw and not isinstance(raw["args"], dict):
            raise InputError(f"{where}: args must be an object")
    elif kind == "command":
        need_text(raw.get("command"), where, "command")
        parse_command(raw["command"], where)
    elif kind == "judge":
        need_text(raw.get("criterion"), where, "criterion")
    if kind != "judge" and "any_of" in raw and (not isinstance(raw["any_of"], list) or not raw["any_of"]):
        raise InputError(f"{where}: any_of must be a non-empty list")
    return check


def validate_case(raw, where):
    unknown = sorted(set(raw) - set(CASE_REQUIRED) - set(CASE_OPTIONAL))
    if unknown:
        raise InputError(f"{where}: unknown field(s) {', '.join(unknown)}")
    for key in CASE_REQUIRED:
        if key not in raw:
            raise InputError(f"{where}: missing required field {key!r}")
    need_text(raw["id"], where, "id")
    if raw["category"] not in CATEGORIES:
        raise InputError(f"{where}: category must be one of {', '.join(CATEGORIES)}")
    if raw["label_status"] not in LABEL_STATUSES:
        raise InputError(f"{where}: label_status must be one of {', '.join(LABEL_STATUSES)}")
    if raw.get("split") is not None and raw["split"] not in SPLITS:
        raise InputError(f"{where}: split must be one of {', '.join(SPLITS)}")
    trigger = raw.get("should_trigger")
    if trigger is not None and not isinstance(trigger, bool):
        raise InputError(f"{where}: should_trigger must be true, false or null")
    if "expected_label" in raw:
        need_text(raw["expected_label"], where, "expected_label")
    for key in ("expected", "source", "why", "notes"):
        if raw.get(key) is not None and not isinstance(raw[key], str):
            raise InputError(f"{where}: {key} must be text")
    if not isinstance(raw["checks"], list):
        raise InputError(f"{where}: checks must be a list (it may be empty)")
    checks, seen = [], set()
    for index, item in enumerate(raw["checks"], 1):
        check = validate_check(item, index, f"{where} check {index}")
        if check["id"] in seen:
            raise InputError(f"{where}: duplicate check id {check['id']!r}")
        seen.add(check["id"])
        checks.append(check)
    return {"id": raw["id"], "input": raw["input"], "context": raw.get("context"), "category": raw["category"],
            "label_status": raw["label_status"], "should_trigger": trigger, "split": raw.get("split"),
            "expected": raw.get("expected"), "reference": raw.get("reference"), "checks": checks,
            "expected_label": raw.get("expected_label")}


def load_cases(path, split=None):
    """Returns (all cases, selected cases, sha256 of the file). Raises InputError before anything runs."""
    rows, digest = read_jsonl(path)
    if not rows:
        raise InputError(f"{path}: the file has no cases")
    cases, seen = [], set()
    for number, raw in rows:
        case = validate_case(raw, f"{path}:{number}")
        if case["id"] in seen:
            raise InputError(f"{path}:{number}: duplicate case id {case['id']!r}")
        seen.add(case["id"])
        cases.append(case)
    selected = cases if split is None else [c for c in cases if c["split"] == split]
    if not selected:
        raise InputError(f"no cases left after --split {split} (a case without a split field is never selected by --split)")
    return cases, selected, digest


# ---------------------------------------------------------------------------------------------
# calling adapters

def kill_group(proc):
    try:
        if hasattr(os, "killpg"):
            os.killpg(proc.pid, signal.SIGKILL)
        else:
            proc.kill()
    except OSError:
        try:
            proc.kill()
        except OSError:
            pass
    try:
        proc.communicate(timeout=5)
    except Exception:  # the child is already gone or cannot be reaped; nothing more to do
        pass


def call_adapter(argv, payload, timeout, env):
    """Run one adapter command with one JSON object on stdin.

    Returns {"ok", "data", "reason", "duration_ms"}. No shell is used, the child gets its own process
    group, and a timeout kills the whole group. The reply must be strict JSON and valid UTF-8: NaN,
    Infinity, a number too large for a float, an object with a repeated key and an unpaired surrogate are
    rejected, at any depth, before anything is kept. The command line, stdout and stderr of a failed call are never kept: the reason
    names only the stage, the exit status or the exception class."""
    started = time.monotonic()

    def done(ok, data=None, reason=None):
        return {"ok": ok, "data": data, "reason": reason, "duration_ms": int((time.monotonic() - started) * 1000)}

    try:
        proc = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                env=env, start_new_session=True)
    except OSError as exc:
        return done(False, reason=f"launch failed: {type(exc).__name__}")
    try:
        out, _ = proc.communicate(json.dumps(payload, ensure_ascii=False).encode("utf-8"), timeout=timeout)
    except subprocess.TimeoutExpired:
        kill_group(proc)
        return done(False, reason=f"timed out after {timeout:g} s")
    if proc.returncode != 0:
        return done(False, reason=f"exited with status {proc.returncode}")
    try:
        data = strict_loads(out.decode("utf-8"))
    except NotStrictJson as exc:
        return done(False, reason=f"stdout is not strict JSON: {exc}")
    except (UnicodeDecodeError, ValueError, RecursionError):
        return done(False, reason="stdout is not one valid JSON document")
    if not isinstance(data, dict):
        return done(False, reason="stdout is not a JSON object")
    return done(True, data)


def validate_response(obj):
    """Check a system reply. Returns (response, None) or (None, why it is invalid)."""
    if "output" not in obj:
        return None, 'the reply has no "output" key'
    response = {"output": obj["output"]}
    if "tool_calls" in obj:
        calls = obj["tool_calls"]
        if not isinstance(calls, list):
            return None, '"tool_calls" is not a list'
        cleaned = []
        for call in calls:
            if (not isinstance(call, dict) or not isinstance(call.get("name"), str) or not call["name"].strip()
                    or not isinstance(call.get("args"), dict)):
                return None, '"tool_calls" items must be {"name": text, "args": object}, with both keys present'
            cleaned.append({"name": call["name"], "args": call["args"]})
        response["tool_calls"] = cleaned
    if "state" in obj:
        response["state"] = obj["state"]
    if "meta" in obj:
        response["meta"] = obj["meta"]
    return response, None


def response_for_judge(response):
    """What a judge sees of a response: no meta, nothing about which system or run produced it."""
    return {key: response[key] for key in ("output", "tool_calls", "state") if key in response}


# ---------------------------------------------------------------------------------------------
# checks

def json_equal(a, b):
    """JSON equality: a bool is not a number, and the text "7734" is not the number 7734."""
    if isinstance(a, bool) or isinstance(b, bool):
        return isinstance(a, bool) and isinstance(b, bool) and a == b
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        return a == b
    if isinstance(a, str) and isinstance(b, str):
        return a == b
    if isinstance(a, list) and isinstance(b, list):
        return len(a) == len(b) and all(json_equal(x, y) for x, y in zip(a, b))
    if isinstance(a, dict) and isinstance(b, dict):
        return set(a) == set(b) and all(json_equal(a[key], b[key]) for key in a)
    return a is None and b is None


def values_equal(target, option, ignore_case):
    if isinstance(target, str) and isinstance(option, str):
        left, right = target.strip(), option.strip()
        return left.casefold() == right.casefold() if ignore_case else left == right
    return json_equal(target, option)


FOUND, ABSENT, INVALID = "found", "absent", "invalid"


def resolve(value, segments):
    """Walk a dotted path. A string met before the path ends is parsed as strict JSON (strict_loads).

    Returns (status, value or reason). FOUND: the value. ABSENT: the evidence is well formed and the key or
    index is genuinely not there (a key missing from an object, an index past the end of a list). INVALID:
    the evidence cannot answer the question (text that is not strict JSON, null or another scalar, a list met
    with a key that is not a number). Only ABSENT may be negated into a pass; INVALID never is."""
    for segment in segments:
        if isinstance(value, str):
            try:
                value = strict_loads(value)
            except NotStrictJson as exc:
                return INVALID, f"a text on the path is not strict JSON: {exc}"
            except (ValueError, RecursionError):
                return INVALID, "a text on the path is not valid JSON"
        if isinstance(value, dict):
            if segment not in value:
                return ABSENT, f"no key {segment!r}"
            value = value[segment]
        elif isinstance(value, list):
            if not re.fullmatch(r"[0-9]+", segment):
                return INVALID, f"a list cannot be indexed with {segment!r}"
            if int(segment) >= len(value):
                return ABSENT, f"no index {segment!r}"
            value = value[int(segment)]
        else:
            return INVALID, f"cannot step into {type(value).__name__} with {segment!r}"
    return FOUND, value


def field_check(check, response):
    """equals, contains, regex, json_path. Returns (verdict, reason, negatable)."""
    kind = check["type"]
    segments = check.get("field", "output").split(".")
    if kind == "json_path":
        segments = segments + check["path"].split(".")
    where = ".".join(segments)
    if segments[0] not in response:
        return "error", f"the adapter reply has no {segments[0]!r}, so {where} cannot be checked", False
    status, target = resolve(response, segments)
    if kind == "json_path" and "exists" in check:
        if status == FOUND:
            return "pass", f"{where} exists", True
        # only a key or index that is genuinely absent from well-formed JSON may be negated into a pass
        return "fail", f"{where} not found: {target}", status == ABSENT
    if status != FOUND:
        return "fail", f"{where} not found: {target}", False  # missing evidence is never turned into a pass by negate
    ignore_case = check.get("ignore_case", False)
    if kind in ("equals", "json_path"):
        options = check["any_of"] if "any_of" in check else [check["value"]]
        hit = any(values_equal(target, option, ignore_case) for option in options)
        verb = "equals" if hit else "does not equal"
        return ("pass" if hit else "fail"), f"{where} {short(target)} {verb} {short(options if 'any_of' in check else options[0])}", True
    if not isinstance(target, str):
        return "fail", f"{where} is not text", False
    if kind == "contains":
        value = check["value"]
        hit = value.casefold() in target.casefold() if ignore_case else value in target
        return ("pass" if hit else "fail"), f"{where} {'contains' if hit else 'does not contain'} {short(value)}", True
    try:
        hit = re.search(check["pattern"], target, re.IGNORECASE if ignore_case else 0) is not None
    except re.error as exc:
        return "error", f"invalid regex {short(check['pattern'])}: {exc}", False
    return ("pass" if hit else "fail"), f"{where} {'matches' if hit else 'does not match'} {short(check['pattern'])}", True


def tool_check(check, response):
    calls = response.get("tool_calls")
    if calls is None:
        return ("error", "the adapter reply has no tool_calls: a tool check needs an explicit list (use [] for no calls)", False)
    name, wanted = check.get("name"), check.get("args", {})
    matching = [c for c in calls if (name is None or c["name"] == name)
                and all(key in c["args"] and json_equal(c["args"][key], value) for key, value in wanted.items())]
    label = (name or "any tool") + (f" with {short(wanted)}" if wanted else "")
    if matching:
        return "pass", f"a call to {label} was made", True
    return "fail", f"no call to {label} (calls made: {short([c['name'] for c in calls])})", True


def command_check(check, case, response, ctx):
    payload = {"case_id": case["id"], "check_id": check["id"], "input": case["input"], "context": case["context"],
               "expected": case["expected"], "reference": case["reference"], "response": response,
               "args": check.get("args")}
    result = call_adapter(shlex.split(check["command"]), payload, ctx.timeout, ctx.env)
    if not result["ok"]:
        return "error", f"command check failed: {result['reason']}", False
    data = result["data"]
    if data.get("verdict") not in ("pass", "fail") or not isinstance(data.get("reason"), str) or not data["reason"].strip():
        return "error", 'command check must reply {"verdict": "pass"|"fail", "reason": non-empty text}', False
    return data["verdict"], data["reason"], True


def eval_deterministic(check, case, response, ctx):
    kind = check["type"]
    try:
        if kind == "tool_called":
            verdict, reason, negatable = tool_check(check, response)
        elif kind == "command":
            verdict, reason, negatable = command_check(check, case, response, ctx)
        else:
            verdict, reason, negatable = field_check(check, response)
    except Exception as exc:  # one broken check must not stop the run
        verdict, reason, negatable = "error", f"internal error: {type(exc).__name__}: {exc}", False
    if check.get("negate") and negatable and verdict in ("pass", "fail"):
        verdict, reason = ("fail" if verdict == "pass" else "pass"), "negated: " + reason
    return {"id": check["id"], "type": kind, "verdict": verdict, "reason": reason}


def judge_result(check, verdict, reason, skipped_because=None):
    result = {"id": check["id"], "type": "judge", "verdict": verdict, "reason": reason, "judge_status": "UNVALIDATED"}
    if skipped_because:
        result["skipped_because"] = skipped_because
    return result


def call_judge_absolute(ctx, case, check, response):
    """One absolute judge call. Returns ({"verdict", "reason"}, None) or (None, why it failed)."""
    payload = {"mode": "absolute", "case_id": case["id"], "check_id": check["id"], "criterion": check["criterion"],
               "input": case["input"], "context": case["context"], "expected": case["expected"],
               "reference": case["reference"], "response": response_for_judge(response)}
    result = call_adapter(ctx.judge_argv, payload, ctx.timeout, ctx.env)
    if not result["ok"]:
        return None, f"judge adapter failed: {result['reason']}"
    data = result["data"]
    if data.get("verdict") not in ("pass", "fail", "unknown") or not isinstance(data.get("reason"), str) or not data["reason"].strip():
        return None, 'judge reply must be {"verdict": "pass"|"fail"|"unknown", "reason": non-empty text}'
    return {"verdict": data["verdict"], "reason": data["reason"]}, None


def call_judge_pairwise(ctx, case, criterion, first, second):
    payload = {"mode": "pairwise", "case_id": case["id"], "criterion": criterion, "input": case["input"],
               "context": case["context"], "expected": case["expected"],
               "first": response_for_judge(first), "second": response_for_judge(second)}
    result = call_adapter(ctx.judge_argv, payload, ctx.timeout, ctx.env)
    if not result["ok"]:
        return None, f"judge adapter failed: {result['reason']}"
    data = result["data"]
    if data.get("preferred") not in ("first", "second", "tie", "unsure") or not isinstance(data.get("reason"), str) or not data["reason"].strip():
        return None, 'judge reply must be {"preferred": "first"|"second"|"tie"|"unsure", "reason": non-empty text}'
    return {"preferred": data["preferred"], "reason": data["reason"]}, None


def repeated_judgment(call, repeats, groups, identity, field, abstention):
    replies = [call() for _ in range(repeats)]
    counts = Counter(reply[field] for reply, _ in replies if reply is not None and reply[field] != abstention)
    errors = sum(reply is None for reply, _ in replies)
    substantive = sum(counts.values())
    groups.append({"id": identity, "errors": errors, "abstentions": repeats - substantive - errors,
                   "modal_share": max(counts.values()) / repeats if substantive == repeats else None})
    return replies[0]  # The first call is the only calibration observation.


def repeat_stability(groups, repeats, not_attempted):
    shares = [group["modal_share"] for group in groups if group["modal_share"] is not None]
    return {"repeats": repeats, "groups_attempted": len(groups), "calls": repeats * len(groups),
            "extra_calls": (repeats - 1) * len(groups), "complete": len(shares), "not_attempted": not_attempted,
            "incomplete": len(groups) - len(shares),
            "modal_share_mean": sum(shares) / len(shares) if shares else None,
            "unstable": [g["id"] for g in groups if g["modal_share"] is not None and g["modal_share"] < 1],
            "excluded_groups": [g["id"] for g in groups if g["modal_share"] is None],
            "abstentions": sum(g["abstentions"] for g in groups), "errors": sum(g["errors"] for g in groups)}


def run_checks(case, response, ctx):
    """Deterministic checks first; a failed one means the judge is not called (it saves quota)."""
    results = [None] * len(case["checks"])
    for index, check in enumerate(case["checks"]):
        if check["type"] != "judge":
            results[index] = eval_deterministic(check, case, response, ctx)
    deterministic_failed = any(r is not None and r["verdict"] == "fail" for r in results)
    for index, check in enumerate(case["checks"]):
        if check["type"] != "judge":
            continue
        if deterministic_failed:
            results[index] = judge_result(check, "skipped", "skipped: a deterministic check failed, so the judge was not called",
                                          SKIP_DETERMINISTIC_FAILURE)
        elif ctx.judge_argv is None:
            if ctx.judge_missing == "skip":
                results[index] = judge_result(check, "skipped", "skipped: no judge adapter was given", SKIP_NO_JUDGE)
            else:
                results[index] = judge_result(check, "error", "no judge adapter was given (--judge), so this check cannot be graded")
        else:
            verdict, why = call_judge_absolute(ctx, case, check, response)
            results[index] = judge_result(check, "error", why) if verdict is None else judge_result(check, verdict["verdict"], verdict["reason"])
    return results


def decide_outcome(results):
    """The first of fail, grading_error, ungraded that applies, else pass."""
    active = [r for r in results if r["verdict"] != "skipped"]
    if not results:
        return "ungraded", "the case has no checks"
    failed = [r for r in active if r["verdict"] == "fail"]
    if failed:
        return "fail", "; ".join(f"check {r['id']} failed: {r['reason']}" for r in failed)
    errors = [r for r in active if r["verdict"] == "error"]
    if errors:
        return "grading_error", "; ".join(f"check {r['id']} errored: {r['reason']}" for r in errors)
    unknown = [r for r in active if r["verdict"] == "unknown"]
    if unknown:
        return "ungraded", "; ".join(f"judge check {r['id']} answered unknown: {r['reason']}" for r in unknown)
    if not active:
        return "ungraded", "every check was skipped"
    return "pass", f"all {len(active)} checks passed"


# ---------------------------------------------------------------------------------------------
# run

def run_trial(case, trial_no, system_argv, ctx):
    started = time.monotonic()
    record = {"trial": trial_no, "outcome": None, "reason": None, "response": None, "error": None,
              "duration_ms": 0, "checks": []}
    trial_dir = tempfile.mkdtemp(prefix="write-evals-trial-")
    try:
        env = dict(ctx.env)
        env["WRITE_EVALS_TRIAL_DIR"] = trial_dir
        payload = {"case_id": case["id"], "trial": trial_no, "input": case["input"], "context": case["context"],
                   "trial_dir": trial_dir}
        result = call_adapter(system_argv, payload, ctx.timeout, env)
        response, why = (None, result["reason"]) if not result["ok"] else validate_response(result["data"])
        if response is None:
            stage = "system adapter failed" if not result["ok"] else "invalid system reply"
            record.update(outcome="execution_error", reason=f"{stage}: {why}", error=f"{stage}: {why}")
        else:
            record["response"] = response
            try:
                checks = run_checks(case, response, ctx)
                outcome, reason = decide_outcome(checks)
                record.update(outcome=outcome, reason=reason, checks=checks)
                if outcome == "grading_error":
                    record["error"] = reason
            except Exception as exc:  # a bug while grading one trial must not stop the run
                text = f"internal error: {type(exc).__name__}: {exc}"
                record.update(outcome="grading_error", reason=text, error=text)
    except Exception as exc:  # a bug while calling the system for one trial must not stop the run
        text = f"internal error: {type(exc).__name__}: {exc}"
        record.update(outcome="execution_error", reason=text, error=text)
    finally:
        shutil.rmtree(trial_dir, ignore_errors=True)
    record["duration_ms"] = int((time.monotonic() - started) * 1000)
    return record


def case_record(case, trials, k):
    passed = sum(1 for t in trials if t["outcome"] == "pass")
    graded = sum(1 for t in trials if t["outcome"] in ("pass", "fail"))
    all_graded = graded == k
    repeated = k > 1 and all_graded
    return {"case_id": case["id"], "category": case["category"], "should_trigger": case["should_trigger"],
            "split": case["split"], "label_status": case["label_status"], "trials": trials,
            "pass_count": passed, "graded_count": graded, "all_graded": all_graded,
            "pass_at_k": (passed >= 1) if repeated else None, "pass_pow_k": (passed == k) if repeated else None}


def zero_outcomes():
    return {name: 0 for name in OUTCOMES}


def breakdown(records, key_of, k):
    groups, counts = {}, {}
    for record in records:
        key = key_of(record)
        group = groups.setdefault(key, {"cases": 0, "trials": 0, "outcomes": zero_outcomes()})
        counts.setdefault(key, []).append((record["pass_count"], record["graded_count"]))
        group["cases"] += 1
        for trial in record["trials"]:
            group["trials"] += 1
            group["outcomes"][trial["outcome"]] += 1
    for key, group in groups.items():
        out = group["outcomes"]
        group["pass_rate_graded"] = rate(out["pass"], out["pass"] + out["fail"])
        group["uncertainty"] = {"pass_rate_graded": rate_uncertainty(counts[key], k)}
    return groups


def coverage_warnings(cases):
    warnings = []
    present = {c["category"] for c in cases}
    for category in ("edge", "adversarial"):
        if category not in present:
            warnings.append(f"no {category} case in the selected cases")
    values = {c["should_trigger"] for c in cases if c["should_trigger"] is not None}
    if len(values) == 1:
        warnings.append(f"should_trigger is set on some cases but only to {str(values.pop()).lower()}: "
                        "add the opposite polarity or explain why it does not apply")
    return warnings


def summarize_run(args, cases, records, digest, started, system_text, judge_text, ctx):
    k = args.trials
    trials = [t for r in records for t in r["trials"]]
    outcomes = zero_outcomes()
    for trial in trials:
        outcomes[trial["outcome"]] += 1
    graded = outcomes["pass"] + outcomes["fail"]
    judge_checks = sum(1 for c in cases for ch in c["checks"] if ch["type"] == "judge")
    by_type = {}
    for trial in trials:
        for check in trial["checks"]:
            counts = by_type.setdefault(check["type"], {v: 0 for v in ("pass", "fail", "error", "unknown", "skipped")})
            counts[check["verdict"]] += 1
    judged = [t for t in trials if any(c["type"] == "judge" and c["verdict"] in ("pass", "fail", "unknown") for c in t["checks"])]
    relying = [t for t in trials if t["outcome"] == "pass" and any(c["type"] == "judge" for c in t["checks"])]
    reasons = []
    if ctx.judge_argv is not None and judge_checks:
        status, statement = "UNVALIDATED", JUDGE_UNVALIDATED
        reasons.append("this harness never validates a judge during a run; calibration is a separate human-labelled step")
    else:
        status, statement = "NOT_USED", JUDGE_NOT_USED
        if judge_checks:
            reasons.append("the cases have judge checks but no --judge adapter was given, so those trials are grading_error")
        elif ctx.judge_argv is not None:
            reasons.append("a --judge adapter was given but no selected case has a judge check")
    repeated = None
    if k > 1:
        eligible = [r for r in records if r["all_graded"]]
        repeated = {"k": k, "cases_all_graded": len(eligible),
                    "pass_at_k": dict(name=f"pass@{k}", **rate(sum(1 for r in eligible if r["pass_at_k"]), len(eligible))),
                    "pass_pow_k": dict(name=f"pass^{k}", **rate(sum(1 for r in eligible if r["pass_pow_k"]), len(eligible))),
                    "excluded_cases": [r["case_id"] for r in records if not r["all_graded"]],
                    "uncertainty": {name: rate_uncertainty(((r[name], 1) for r in eligible), 1)
                                    for name in ("pass_at_k", "pass_pow_k")}}
    note = TRIAL_NOTE_ONE.format(n=len(cases)) if k == 1 else TRIAL_NOTE_MANY.format(k=k)
    return {
        "schema": SCHEMA_RUN, "status": "complete", "started_at": started, "finished_at": now_utc(),
        "dataset_path": os.path.abspath(args.cases), "dataset_sha256": digest, "split": args.split or "all",
        "system_command": command_identity(system_text), "judge_command": command_identity(judge_text) if judge_text else None,
        "trials_per_case": k, "timeout_s": args.timeout, "cases_total": len(cases), "trials_total": len(trials),
        "outcomes": outcomes,
        "pass_rate_graded": rate(outcomes["pass"], graded),
        "pass_rate_all": rate(outcomes["pass"], len(trials)),
        "uncertainty": {
            "pass_rate_graded": rate_uncertainty(((r["pass_count"], r["graded_count"]) for r in records), k),
            "pass_rate_all": rate_uncertainty(((r["pass_count"], len(r["trials"])) for r in records), k),
        },
        "excluded_from_graded_rate": {n: outcomes[n] for n in ("execution_error", "grading_error", "ungraded")},
        "by_category": breakdown(records, lambda r: r["category"], k),
        "by_should_trigger": breakdown(records, lambda r: "unset" if r["should_trigger"] is None else str(r["should_trigger"]).lower(), k),
        "by_split": breakdown(records, lambda r: r["split"] or "unset", k),
        "by_label_status": breakdown(records, lambda r: r["label_status"], k),
        "repeated_trials": repeated, "trials_note": note,
        "judge": {"used": status == "UNVALIDATED", "status": status, "authoritative": False, "reasons": reasons,
                  "statement": statement, "judge_checks_in_cases": judge_checks, "trials_using_judge": len(judged),
                  "passes_relying_on_unvalidated_judge": len(relying) if status == "UNVALIDATED" else 0},
        "checks_by_type": by_type,
        "labels_not_confirmed": [{"case_id": c["id"], "label_status": c["label_status"]} for c in cases if c["label_status"] != "confirmed"],
        "coverage_warnings": coverage_warnings(cases),
        "api_key_env_removed": ctx.env_removed,
    }


def print_run_report(summary, records):
    k = summary["trials_per_case"]
    print(f"write-evals run: {summary['cases_total']} cases, {k} trial(s) each, {summary['trials_total']} trials, split: {summary['split']}")
    for record in records:
        if k == 1:
            trial = record["trials"][0]
            detail = "" if trial["outcome"] == "pass" else f"  [{trial['reason']}]"
            print(f"  {record['case_id']}: {trial['outcome']}{detail}")
        else:
            names = ", ".join(t["outcome"] for t in record["trials"])
            tail = (f"; pass@{k} {'yes' if record['pass_at_k'] else 'no'}, pass^{k} {'yes' if record['pass_pow_k'] else 'no'}"
                    if record["all_graded"] else "; not all trials graded")
            print(f"  {record['case_id']}: {record['pass_count']}/{record['graded_count']} graded trials passed ({names}){tail}")
    total = summary["trials_total"]
    print("Outcomes over all trials: " + ", ".join(f"{n} {summary['outcomes'][n]}/{total}" for n in OUTCOMES))
    uncertainty = summary["uncertainty"]
    print(f"Pass rate over graded trials (pass + fail): {fmt_rate(summary['pass_rate_graded'], uncertainty['pass_rate_graded'])}; "
          f"excluded: {summary['excluded_from_graded_rate']}")
    case_mean = uncertainty["pass_rate_graded"]["case_mean"]
    if case_mean:
        print(f"Mean of per-case pass rates over graded trials: {case_mean['mean']:.4f} over {case_mean['eligible_cases']} cases "
              f"with a graded trial; {fmt_interval(case_mean)}")
    print(f"Pass rate over all trials: {fmt_rate(summary['pass_rate_all'], uncertainty['pass_rate_all'])}")
    if summary["repeated_trials"]:
        rep = summary["repeated_trials"]
        print(f"pass@{k} {fmt_rate(rep['pass_at_k'], rep['uncertainty']['pass_at_k'])} and "
              f"pass^{k} {fmt_rate(rep['pass_pow_k'], rep['uncertainty']['pass_pow_k'])} over {rep['cases_all_graded']} cases with all trials graded; "
              f"left out: {rep['excluded_cases'] or 'none'}")
    if "subset_metrics" in summary:
        subset = summary["subset_metrics"]
        for key, label in (("pass_at_k", "pass@"), ("pass_pow_k", "pass^")):
            estimate = "n/a" if subset[key] is None else f"{subset[key]:.4f}"
            print(f"Subset {label}{subset['k']}: {estimate}; {fmt_interval(subset['uncertainty'][key])}; "
                  f"{subset['eligible_cases']} cases, {len(subset['excluded_cases'])} excluded")
    if "classification" in summary:
        classification = summary["classification"]
        for label, scores in classification["label"]["per_label"].items():
            print(f"Label {label!r}: {fmt_precision_recall(scores)}")
        trigger = classification["trigger"]
        print(f"Trigger: {fmt_precision_recall(trigger)}; false {trigger['false_triggers']}, missed {trigger['missed_triggers']}")
    print(summary["trials_note"])
    judge = summary["judge"]
    print(f"Judge: {judge['status']}. {judge['statement']}")
    if judge["status"] == "UNVALIDATED":
        print(f"  {judge['passes_relying_on_unvalidated_judge']} passing trials rely on this judge.")
    if summary["labels_not_confirmed"]:
        print("Labels not confirmed: " + ", ".join(f"{x['case_id']} ({x['label_status']})" for x in summary["labels_not_confirmed"]))
    for warning in summary["coverage_warnings"]:
        print(f"Coverage warning: {warning}")
    if summary["api_key_env_removed"]:
        print("Removed from the adapters' environment: " + ", ".join(summary["api_key_env_removed"]) + " (names only)")
    print("Exit 0 means every trial passed and no pass relied on an UNVALIDATED judge. It does not mean the decision rule was met.")


def subset_metrics(records, trials, k):
    eligible = [r["pass_count"] for r in records if r["all_graded"]]
    subsets = Fraction(math.comb(trials, k))
    scores = {
        "pass_at_k": [1 - math.comb(trials - passed, k) / subsets for passed in eligible],
        "pass_pow_k": [math.comb(passed, k) / subsets for passed in eligible],
    }
    count = len(eligible)
    uncertainty = {}
    for name, wins in scores.items():
        if k == trials:
            uncertainty[name] = rate_uncertainty(((int(value), 1) for value in wins), 1)
        else:
            scaled = ((float(value) * trials, trials) for value in wins)
            uncertainty[name] = rate_uncertainty(scaled, trials)
    return {"k": k, "K": trials, "eligible_cases": count,
            "excluded_cases": [r["case_id"] for r in records if not r["all_graded"]],
            **{name: float(sum(wins) / count) if count else None for name, wins in scores.items()},
            "uncertainty": uncertainty}


def classification_metrics(cases, records, k, truth_field, output_field, is_valid):
    support, counts, confusion = Counter(), Counter(), Counter()
    observed, coverage, selected = [], [], []
    for case, record in zip(cases, records):
        truth = case[truth_field]
        if truth is None:
            counts["inapplicable"] += k
            continue
        if case["label_status"] != "confirmed":
            counts["unconfirmed"] += k
            continue
        case_id = case["id"]
        selected.append(case_id)
        support[truth] += k
        usable = 0
        for trial in record["trials"]:
            response = trial["response"]
            if response is None:
                counts["execution_errors"] += 1
                continue
            output = response["output"]
            if not isinstance(output, dict):
                counts["malformed"] += 1
            elif output_field not in output:
                counts["missing"] += 1
            elif not is_valid(output[output_field]):
                counts["malformed"] += 1
            else:
                prediction = output[output_field]
                confusion[truth, prediction] += 1
                observed.append({"case_id": case_id, "truth": truth, "prediction": prediction})
                usable += 1
        coverage.append((usable, k))
    report = {name: counts[name] for name in ("inapplicable", "unconfirmed", "execution_errors", "missing", "malformed")}
    report.update(truth_support=sum(support.values()), evaluable_support=len(observed),
                  prediction_coverage=rate(len(observed), sum(support.values())),
                  uncertainty={"prediction_coverage": rate_uncertainty(coverage, k)})

    def class_metrics(label):
        tp = confusion[label, label]
        predicted = sum(n for (_, actual), n in confusion.items() if actual == label)
        evaluable = sum(n for (expected, _), n in confusion.items() if expected == label)
        return {"support": support[label], "evaluable_support": evaluable,
                "tp": tp, "fp": predicted - tp, "fn": evaluable - tp,
                "precision": rate(tp, predicted), "recall": rate(tp, evaluable),
                "uncertainty": {
                    "precision": grouped_rate_uncertainty(observed, selected, k, lambda r: r["prediction"] == label,
                                                          lambda r: r["truth"] == label),
                    "recall": grouped_rate_uncertainty(observed, selected, k, lambda r: r["truth"] == label,
                                                       lambda r: r["prediction"] == label),
                }}

    if truth_field == "should_trigger":
        metrics = class_metrics(True)
        report["uncertainty"].update(metrics.pop("uncertainty"))
        for key in ("tp", "fp", "fn", "precision", "recall"):
            report[key] = metrics[key]
        report.update({"tn": confusion[False, False],
                       "false_triggers": metrics["fp"], "missed_triggers": metrics["fn"]})
    else:
        labels = sorted(set(support) | {predicted for _, predicted in confusion})
        report["per_label"] = {label: class_metrics(label) for label in labels}
        report["confusion"] = [{"expected": expected, "observed": predicted, "count": n}
                               for (expected, predicted), n in sorted(confusion.items())]
    return report


def fmt_precision_recall(scores):
    evidence = scores["uncertainty"]
    return ", ".join(f"{key} {fmt_rate(scores[key], evidence[key])}" for key in ("precision", "recall"))


def cmd_run(args):
    if args.trials < 1:
        raise InputError("--trials must be a positive integer")
    if args.metric_k is not None and not 1 <= args.metric_k <= args.trials:
        raise InputError("--metric-k must be between 1 and --trials")
    system_argv = parse_command(args.system, "--system")
    judge_argv = parse_command(args.judge, "--judge") if args.judge else None
    _, cases, digest = load_cases(args.cases, args.split)
    prepare_out(args.out)
    ctx = Context(args.timeout, judge_argv, "error")
    started = now_utc()
    records = []
    try:
        with open(os.path.join(args.out, "results.jsonl"), "w", encoding="utf-8") as handle:
            for case in cases:
                trials = [run_trial(case, n, system_argv, ctx) for n in range(1, args.trials + 1)]
                record = case_record(case, trials, args.trials)
                handle.write(json.dumps(record, ensure_ascii=False) + "\n")
                handle.flush()
                records.append(record)
    except KeyboardInterrupt:
        print("interrupted: the run did not complete, so no summary.json was written", file=sys.stderr)
        return 130
    summary = summarize_run(args, cases, records, digest, started, args.system, args.judge, ctx)
    if args.metric_k is not None:
        summary["subset_metrics"] = subset_metrics(records, args.trials, args.metric_k)
    if args.classification:
        summary["classification"] = {
            "label": classification_metrics(cases, records, args.trials, "expected_label", "label",
                                            lambda value: isinstance(value, str) and bool(value.strip())),
            "trigger": classification_metrics(cases, records, args.trials, "should_trigger", "triggered",
                                              lambda value: isinstance(value, bool)),
        }
    write_json(os.path.join(args.out, "summary.json"), summary)
    print_run_report(summary, records)
    all_passed = summary["outcomes"]["pass"] == summary["trials_total"]
    return 0 if all_passed and summary["judge"]["passes_relying_on_unvalidated_judge"] == 0 else 1


# ---------------------------------------------------------------------------------------------
# check-graders

def load_examples(path, cases):
    rows, digest = read_jsonl(path)
    if not rows:
        raise InputError(f"{path}: the file has no examples")
    by_id = {c["id"]: c for c in cases}
    examples, seen = [], set()
    for number, raw in rows:
        where = f"{path}:{number}"
        unknown = sorted(set(raw) - set(EXAMPLE_REQUIRED) - set(EXAMPLE_OPTIONAL))
        if unknown:
            raise InputError(f"{where}: unknown field(s) {', '.join(unknown)}")
        for key in EXAMPLE_REQUIRED:
            if key not in raw:
                raise InputError(f"{where}: missing required field {key!r}")
        need_text(raw["example_id"], where, "example_id")
        if raw["example_id"] in seen:
            raise InputError(f"{where}: duplicate example_id {raw['example_id']!r}")
        seen.add(raw["example_id"])
        case = by_id.get(raw["case_id"]) if isinstance(raw["case_id"], str) else None
        if case is None:
            raise InputError(f"{where}: case_id {raw['case_id']!r} is not in the cases file")
        check = None
        if raw.get("check_id") is not None:
            check = next((c for c in case["checks"] if c["id"] == raw["check_id"]), None)
            if check is None:
                raise InputError(f"{where}: case {case['id']!r} has no check {raw['check_id']!r}")
        if raw["label"] not in ("pass", "fail", "unsure"):
            raise InputError(f"{where}: label must be pass, fail or unsure")
        source = raw["label_source"]
        if source not in LABEL_SOURCES:
            raise InputError(f"{where}: label_source must be one of {', '.join(LABEL_SOURCES)}")
        if (source, raw["label"]) in (("known-valid", "fail"), ("known-valid", "unsure"), ("known-invalid", "pass"), ("known-invalid", "unsure")):
            raise InputError(f"{where}: a {source} example must be labelled {'pass' if source == 'known-valid' else 'fail'}")
        if check is not None and check["type"] == "judge" and source not in ("human", "illustrative"):
            raise InputError(f"{where}: a judge check is calibrated only with human or illustrative labels")
        if raw.get("split") is not None and raw["split"] not in SPLITS:
            raise InputError(f"{where}: split must be one of {', '.join(SPLITS)}")
        if not isinstance(raw["response"], dict):
            raise InputError(f"{where}: response must be an object with an output")
        response, why = validate_response(raw["response"])
        if response is None:
            raise InputError(f"{where}: response: {why}")
        examples.append({"example_id": raw["example_id"], "case": case, "check": check, "response": response,
                         "label": raw["label"], "source": source, "split": raw.get("split"), "note": raw.get("note")})
    return examples, digest


def calibration_block(records):
    """Class-aware agreement between human labels and judge verdicts (both pass or fail)."""
    classes = {}
    for label in ("pass", "fail"):
        n = sum(1 for r in records if r["human"] == label)
        agreed = sum(1 for r in records if r["human"] == label and r["judge"] == label)
        classes[label] = {"n": n, "agreed": agreed, "agreement": round(agreed / n, 4) if n else None, "ci95": wilson(agreed, n)}
    total, agreed_all = len(records), sum(1 for r in records if r["human"] == r["judge"])
    return {
        "labels_used": total,
        "confusion": [{"human": h, "judge": j, "count": sum(1 for r in records if r["human"] == h and r["judge"] == j)}
                      for h in ("pass", "fail") for j in ("pass", "fail")],
        "per_human_class": classes,
        "false_passes": sum(1 for r in records if r["human"] == "fail" and r["judge"] == "pass"),
        "false_failures": sum(1 for r in records if r["human"] == "pass" and r["judge"] == "fail"),
        "raw_agreement": {"agreed": agreed_all, "n": total, "value": round(agreed_all / total, 4) if total else None, "ci95": wilson(agreed_all, total)},
        "cohen_kappa": cohen_kappa([(r["human"], r["judge"]) for r in records]),
        "disagreements": [{"example_id": r["example_id"], "case_id": r["case_id"], "check_id": r["check_id"], "human": r["human"],
                           "judge": r["judge"], "judge_reason": r["judge_reason"], "note": r["note"]}
                          for r in records if r["human"] != r["judge"]],
    }


def below_target(cls, target):
    """True when agreed/n is below the target. Exact: the unrounded fraction against the target as written
    (0.6667 is the decimal 6667/10000, so 2/3 is below it). The rounded 'agreement' field is for display only."""
    return Fraction(cls["agreed"], cls["n"]) < Fraction(repr(float(target)))


def rubric_status(rubric, rule):
    reasons = []
    human = rubric["human"]
    if rule is None:
        reasons.append("no acceptance rule given (pass --min-per-class and --min-class-agreement, chosen for this task)")
    if rubric["judge_errors"]:
        reasons.append(f"the judge failed on {rubric['judge_errors']} labelled example(s)")
    if rubric["labels_without_judge"]:
        reasons.append("no judge adapter was given, so no label was compared")
    if human["labels_used"] == 0:
        reasons.append("no human labels (illustrative labels do not count)")
    else:
        for label in ("pass", "fail"):
            n = human["per_human_class"][label]["n"]
            if n == 0:
                reasons.append(f"no human {label} labels: only one class is labelled")
            elif rule and n < rule["min_per_class"]:
                reasons.append(f"only {n} human {label} labels, the rule needs {rule['min_per_class']}")
            elif rule and below_target(human["per_human_class"][label], rule["min_class_agreement"]):
                cls = human["per_human_class"][label]
                reasons.append(f"agreement on human {label} labels is {cls['agreed']}/{cls['n']} = {cls['agreed'] / cls['n']:.6f}, "
                               f"below {rule['min_class_agreement']}")
    if reasons:
        return "UNVALIDATED", reasons, JUDGE_UNVALIDATED
    return ("MEETS_TARGETS", [], f"Both classes met the stated numerical targets on {human['labels_used']} human labels. "
            "This is not validation: read every disagreement, assess the uncertainty and write the acceptance decision in "
            "the evaluation plan. Judge verdicts are still estimates, not ground truth.")


def cmd_check_graders(args):
    repeats = args.judge_repeats
    if repeats > 1 and (args.split != "dev" or not args.judge):
        raise InputError("--judge-repeats 3 requires --split dev and --judge")
    if (args.min_per_class is None) != (args.min_class_agreement is None):
        raise InputError("--min-per-class and --min-class-agreement go together: give both or neither")
    rule = None
    if args.min_per_class is not None:
        if args.min_per_class < 1 or not 0 < args.min_class_agreement <= 1:
            raise InputError("--min-per-class must be at least 1 and --min-class-agreement in (0, 1]")
        rule = {"min_per_class": args.min_per_class, "min_class_agreement": args.min_class_agreement}
    judge_argv = parse_command(args.judge, "--judge") if args.judge else None
    cases, _, digest = load_cases(args.cases)
    examples, examples_digest = load_examples(args.examples, cases)
    selected = [e for e in examples if args.split is None or e["split"] == args.split]
    if not selected:
        raise InputError(f"no examples left after --split {args.split}")
    held_out = sorted(e["example_id"] for e in selected if e["case"]["split"] == "test")
    if repeats > 1 and held_out:
        # the example's own split selects it, but the judge would see the held-out case's input and reference three times
        raise InputError(f"--judge-repeats 3 is for dev material only; example(s) {', '.join(held_out)} reference test-split cases")
    prepare_out(args.out)
    ctx = Context(args.timeout, judge_argv, "skip")
    rubrics = {}
    for case in cases:
        for check in case["checks"]:
            if check["type"] == "judge":
                key = sha256_text(check["criterion"])
                rubric = rubrics.setdefault(key, {
                    "rubric_id": key[:12], "rubric_sha256": key, "criterion": check["criterion"], "used_in": [],
                    "excluded_unsure": 0, "judge_unknown": 0, "judge_errors": 0, "labels_without_judge": 0,
                    "records": {"human": [], "illustrative": []}})
                rubric["used_in"].append({"case_id": case["id"], "check_id": check["id"]})
                if repeats > 1:
                    rubric.setdefault("repeat_groups", [])
    defects, check_errors, incomplete, excluded_unsure, used = [], [], [], 0, 0
    have_valid, have_invalid = set(), set()
    for ex in selected:
        case, check = ex["case"], ex["check"]
        if check is not None and check["type"] == "judge":
            rubric = rubrics[sha256_text(check["criterion"])]
            if ex["label"] == "unsure":
                rubric["excluded_unsure"] += 1
                continue
            used += 1
            if judge_argv is None:
                rubric["labels_without_judge"] += 1
                continue
            if repeats > 1:
                verdict, why = repeated_judgment(lambda: call_judge_absolute(ctx, case, check, ex["response"]),
                                                 repeats, rubric["repeat_groups"], ex["example_id"], "verdict", "unknown")
            else:
                verdict, why = call_judge_absolute(ctx, case, check, ex["response"])
            if verdict is None:
                rubric["judge_errors"] += 1
            elif verdict["verdict"] == "unknown":
                rubric["judge_unknown"] += 1
            else:
                rubric["records"][ex["source"]].append({
                    "example_id": ex["example_id"], "case_id": case["id"], "check_id": check["id"], "human": ex["label"],
                    "judge": verdict["verdict"], "judge_reason": verdict["reason"], "note": ex["note"]})
            continue
        if ex["label"] == "unsure":
            excluded_unsure += 1
            continue
        used += 1
        if check is not None:
            results = [eval_deterministic(check, case, ex["response"], ctx)]
            got, reason = results[0]["verdict"], results[0]["reason"]
        else:
            results = run_checks(case, ex["response"], ctx)
            got, reason = decide_outcome(results)
        where = {"example_id": ex["example_id"], "case_id": case["id"], "check_id": check["id"] if check else None}
        # every check that errored is kept, also when another check failed and so decided the whole-case verdict
        for r in results:
            if r["verdict"] == "error":
                check_errors.append({**where, "check_id": r["id"], "reason": f"check {r['id']} could not be evaluated: {r['reason']}"})
        # a whole-case verdict that is only "pass" because the judge was never asked says nothing about the judge check
        unjudged = [r["id"] for r in results if r.get("skipped_because") == SKIP_NO_JUDGE]
        if unjudged and got in ("pass", "ungraded"):
            incomplete.append({**where, "label": ex["label"], "label_source": ex["source"], "note": ex["note"], "judge_checks_not_run": unjudged,
                               "reason": "judge check(s) " + ", ".join(unjudged) + " were not run (no --judge adapter) and no completed check "
                                         "failed, so this example is neither a pass nor a grader defect"})
            continue
        if got == "ungraded":
            check_errors.append({**where, "reason": f"could not be graded (ungraded): {reason}"})
        if got in ("pass", "fail"):
            if check is None and ex["source"] == "known-valid":
                have_valid.add(case["id"])
            if check is None and ex["source"] == "known-invalid":
                have_invalid.add(case["id"])
        if got in ("pass", "fail") and got != ex["label"]:
            defects.append({**where, "label": ex["label"], "got": got, "label_source": ex["source"], "note": ex["note"],
                            "checks": [{"id": r["id"], "verdict": r["verdict"], "reason": r["reason"]} for r in results]})
    with_checks = [c for c in cases if c["checks"]]
    judge_block = None
    if rubrics:
        rubric_list = []
        for rubric in rubrics.values():
            records = rubric.pop("records")
            rubric["human"], rubric["illustrative"] = calibration_block(records["human"]), calibration_block(records["illustrative"])
            rubric["status"], rubric["reasons"], rubric["statement"] = rubric_status(rubric, rule)
            if repeats > 1:
                rubric["repeat_stability"] = repeat_stability(rubric.pop("repeat_groups"), repeats, rubric["excluded_unsure"])
            rubric_list.append(rubric)
        all_meet = all(r["status"] == "MEETS_TARGETS" for r in rubric_list)
        judge_block = {"identity": command_identity(args.judge) if args.judge else None, "split": args.split or "all", "rule": rule,
                       "rubrics": rubric_list, "status": "MEETS_TARGETS" if all_meet else "UNVALIDATED", "authoritative": False,
                       "statement": JUDGE_UNVALIDATED if not all_meet else "Every rubric met the stated numerical targets. This is not validation: read the disagreements and record the acceptance decision. Not ground truth."}
    report = {
        "schema": SCHEMA_GRADER, "dataset_path": os.path.abspath(args.cases), "dataset_sha256": digest,
        "examples_path": os.path.abspath(args.examples), "examples_sha256": examples_digest, "split": args.split or "all",
        "examples_total": len(examples), "examples_in_split": len(selected), "examples_used": used,
        "excluded_unsure": excluded_unsure + sum(r["excluded_unsure"] for r in rubrics.values()),
        "grader_defects": defects, "check_errors": check_errors, "incomplete_grading": incomplete,
        "cases_without_known_valid": [c["id"] for c in with_checks if c["id"] not in have_valid],
        "cases_without_known_invalid": [c["id"] for c in with_checks if c["id"] not in have_invalid],
        "judge": judge_block, "api_key_env_removed": ctx.env_removed,
    }
    write_json(os.path.join(args.out, "grader-check.json"), report)
    print(f"write-evals check-graders: {len(selected)} examples ({used} used, {report['excluded_unsure']} unsure excluded)")
    print(f"Grader defects: {len(defects)}. Check errors: {len(check_errors)}. Incomplete grading (judge not run): {len(incomplete)}.")
    for d in defects:
        print(f"  DEFECT {d['example_id']} ({d['case_id']}/{d['check_id'] or 'whole case'}): labelled {d['label']}, grader gave {d['got']}")
    for e in check_errors:
        print(f"  ERROR {e['example_id']}: {e['reason']}")
    for i in incomplete:
        print(f"  INCOMPLETE {i['example_id']} ({i['case_id']}): labelled {i['label']}; {i['reason']}")
    print(f"Cases without a known-valid example: {report['cases_without_known_valid'] or 'none'}")
    print(f"Cases without a known-invalid example: {report['cases_without_known_invalid'] or 'none'}")
    if judge_block:
        for r in judge_block["rubrics"]:
            h, i = r["human"], r["illustrative"]
            print(f"Rubric {r['rubric_id']}: {r['status']}. human labels {h['labels_used']}, illustrative labels {i['labels_used']} "
                  f"({len(i['disagreements'])} disagreement(s)), unsure {r['excluded_unsure']}, judge unknown {r['judge_unknown']}, judge errors {r['judge_errors']}")
            for reason in r["reasons"]:
                print(f"  - {reason}")
        print(judge_block["statement"])
    clean = (not defects and not check_errors and not incomplete
             and not report["cases_without_known_valid"] and not report["cases_without_known_invalid"])
    return 0 if clean and (judge_block is None or judge_block["status"] == "MEETS_TARGETS") else 1


# ---------------------------------------------------------------------------------------------
# compare

def is_count(value):
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


def load_run_summary(directory):
    """The completed summary of a run, with the fields compare relies on checked."""
    summary_path = os.path.join(directory, "summary.json")
    if not os.path.isfile(summary_path):
        raise InputError(f"{directory}: no summary.json, so the run did not complete")
    try:
        with open(summary_path, encoding="utf-8") as handle:
            summary = json.load(handle)
    except (OSError, ValueError, RecursionError):
        raise InputError(f"{directory}: summary.json cannot be read")
    if not isinstance(summary, dict) or summary.get("schema") != SCHEMA_RUN or summary.get("status") != "complete":
        raise InputError(f"{directory}: summary.json is not a complete write-evals run")
    outcomes = summary.get("outcomes")
    valid = (isinstance(summary.get("dataset_sha256"), str) and summary.get("split") in ("all",) + SPLITS
             and is_count(summary.get("trials_per_case")) and summary["trials_per_case"] >= 1
             and is_count(summary.get("cases_total")) and is_count(summary.get("trials_total"))
             and isinstance(outcomes, dict) and set(outcomes) == set(OUTCOMES) and all(is_count(v) for v in outcomes.values()))
    if not valid:
        raise InputError(f"{directory}: summary.json is missing a field compare needs or holds an invalid one "
                         "(dataset_sha256, split, trials_per_case, cases_total, trials_total, outcomes)")
    return summary


def load_run_trials(directory, summary, cases, name):
    """Read results.jsonl and prove that it holds exactly the case-trial pairs that the completed summary and the
    dataset call for: no duplicate, no missing, no unexpected or malformed pair, and outcome counts equal to the
    summary. A recorded execution_error may have no response; every other trial must have one."""
    selected = [c for c in cases if summary["split"] == "all" or c["split"] == summary["split"]]
    k = summary["trials_per_case"]
    expected = {(c["id"], n) for c in selected for n in range(1, k + 1)}
    who = f"run {name} ({directory})"
    if summary["cases_total"] != len(selected) or summary["trials_total"] != len(expected):
        raise InputError(f"{who}: summary.json counts {summary['cases_total']} cases and {summary['trials_total']} trials, but the "
                         f"dataset and split {summary['split']} call for {len(selected)} cases and {len(expected)} trials")
    rows, _ = read_jsonl(os.path.join(directory, "results.jsonl"))
    trials, counted = {}, Counter()
    for number, record in rows:
        where = f"{who}: results.jsonl:{number}"
        if not isinstance(record.get("case_id"), str) or not isinstance(record.get("trials"), list):
            raise InputError(f"{where}: not a case record (case_id text and a trials list)")
        for trial in record["trials"]:
            if (not isinstance(trial, dict) or not isinstance(trial.get("trial"), int) or isinstance(trial.get("trial"), bool)
                    or trial.get("outcome") not in OUTCOMES):
                raise InputError(f"{where}: a trial of {record['case_id']} is malformed (a whole number 'trial' and a known 'outcome')")
            key = (record["case_id"], trial["trial"])
            if key in trials:
                raise InputError(f"{where}: duplicate trial {key[1]} of case {key[0]}")
            if key not in expected:
                raise InputError(f"{where}: trial {key[1]} of case {key[0]} is not part of the dataset selection of this run")
            response = trial.get("response")
            if response is None:
                if trial["outcome"] != "execution_error":
                    raise InputError(f"{where}: trial {key[1]} of case {key[0]} is {trial['outcome']} but has no response")
            elif not isinstance(response, dict) or validate_response(response)[0] is None:
                raise InputError(f"{where}: the response of trial {key[1]} of case {key[0]} is malformed")
            trials[key] = {"outcome": trial["outcome"], "response": response}
            counted[trial["outcome"]] += 1
    missing = sorted(expected - set(trials))
    if missing:
        raise InputError(f"{who}: results.jsonl lacks {len(missing)} of the {len(expected)} case-trial pairs the summary and the dataset "
                         f"call for (first: {missing[0][0]} trial {missing[0][1]}): the results are truncated or edited")
    if any(counted[outcome] != summary["outcomes"][outcome] for outcome in OUTCOMES):
        raise InputError(f"{who}: the outcomes in results.jsonl do not match the outcomes in summary.json")
    return trials


def load_human_pair_labels(path):
    rows, _ = read_jsonl(path)
    labels = {}
    for number, raw in rows:
        where = f"{path}:{number}"
        unknown = sorted(set(raw) - {"case_id", "trial", "preferred", "note"})
        if unknown or not isinstance(raw.get("case_id"), str) or not isinstance(raw.get("trial"), int) or isinstance(raw.get("trial"), bool):
            raise InputError(f"{where}: a label is {{case_id, trial, preferred, note?}}")
        if raw.get("preferred") not in ("a", "b", "tie", "unsure"):
            raise InputError(f"{where}: preferred must be a, b, tie or unsure")
        key = (raw["case_id"], raw["trial"])
        if key in labels:
            raise InputError(f"{where}: duplicate label for {key[0]} trial {key[1]}")
        labels[key] = {"preferred": raw["preferred"], "note": raw.get("note")}
    return labels


def judge_pair(ctx, case, criterion, a_resp, b_resp, repeat_groups=None, trial=None):
    """Judge one pair in both orders. Returns the pair record.

    Both orders are always attempted, so a failure of the first one does not hide the second. Each order keeps its
    own valid verdict or its own error. The pair is a judge_error when either order failed."""
    orders, normalized, errors = {}, {}, []
    for name, first, second, mapping in (("ab", a_resp, b_resp, {"first": "A", "second": "B"}),
                                         ("ba", b_resp, a_resp, {"first": "B", "second": "A"})):
        if repeat_groups is None:
            verdict, why = call_judge_pairwise(ctx, case, criterion, first, second)
        else:
            identity = {"case_id": case["id"], "trial": trial, "order": name}
            verdict, why = repeated_judgment(lambda: call_judge_pairwise(ctx, case, criterion, first, second),
                                             3, repeat_groups, identity, "preferred", "unsure")
        if verdict is None:
            orders[name] = {"error": why}
            errors.append(f"order {name.upper()}: {why}")
            continue
        preferred = verdict["preferred"]
        normalized[name] = mapping.get(preferred, preferred)
        orders[name] = {"preferred": preferred, "winner": None if preferred == "unsure" else normalized[name],
                        "reason": verdict["reason"]}
    if errors:
        return {"status": "judge_error", "winner": None, "reason": "; ".join(errors), "orders": orders}
    elif "unsure" in normalized.values():
        return {"status": "abstained", "winner": None, "reason": "one or both orders had insufficient evidence", "orders": orders}
    if normalized["ab"] == normalized["ba"]:
        return {"status": "consistent", "winner": normalized["ab"], "reason": None, "orders": orders}
    return {"status": "inconsistent", "winner": None, "reason": f"order AB chose {normalized['ab']}, order BA chose {normalized['ba']}", "orders": orders}


def paired_evidence(a_trials, b_trials, k):
    by_case = {}
    for (case_id, trial), a_record in a_trials.items():
        b_record = b_trials[(case_id, trial)]
        by_case.setdefault(case_id, []).append((a_record["outcome"], b_record["outcome"]))
    scores, excluded = {}, []
    for case_id, outcomes in sorted(by_case.items()):
        if any(outcome not in ("pass", "fail") for pair in outcomes for outcome in pair):
            excluded.append(case_id)
        else:
            pairs = [sum(outcome == "pass" for outcome in arm) for arm in zip(*outcomes)]
            scores[case_id] = (pairs[1] - pairs[0]) / k
    n = len(scores)
    mean = sum(scores.values()) / n if n else None
    se = math.sqrt(sum((value - mean) ** 2 for value in scores.values()) / (n * (n - 1))) if n >= 2 else None
    paired = {"direction": "B minus A", "eligible_cases": n, "excluded_cases": excluded, "mean": mean, "se": se}
    if k == 1:
        losses = sum(score == -1 for score in scores.values())
        gains = sum(score == 1 for score in scores.values())
        p_value = exact_two_sided_p(losses, gains) if n else None
        paired.update(method="clopper_pearson_bonferroni", ci95=paired_binary_ci(gains, losses, n),
                      mcnemar={"a_pass_b_fail": losses, "a_fail_b_pass": gains, "p_value": p_value})
    else:
        paired.update(method="hoeffding", ci95=bounded_interval(mean, 2, n, -1, 1) if n else None)
    return paired


def cmd_compare(args):
    if args.judge and not args.criterion:
        raise InputError("--judge needs --criterion TEXT (the one criterion the pairs are judged on)")
    if (args.criterion or args.human_labels) and not args.judge:
        raise InputError("--criterion and --human-labels are for pairwise judging: give --judge too")
    judge_argv = parse_command(args.judge, "--judge") if args.judge else None
    cases, _, digest = load_cases(args.cases)
    by_id = {c["id"]: c for c in cases}
    a_summary, b_summary = load_run_summary(args.a), load_run_summary(args.b)
    for name, summary in (("A", a_summary), ("B", b_summary)):
        if summary["dataset_sha256"] != digest:
            raise InputError(f"run {name} used a different dataset than --cases (sha256 differs): rebaseline both runs on the same dataset")
    for key in ("split", "trials_per_case"):
        if a_summary[key] != b_summary[key]:
            raise InputError(f"the runs differ in {key}: {a_summary[key]} vs {b_summary[key]}")
    if args.judge_repeats > 1 and (a_summary["split"] != "dev" or not judge_argv):
        raise InputError("--judge-repeats 3 requires --judge and two --split dev runs")
    # both runs are proved to hold exactly the pairs of this dataset and split, so they cover the same cases and trials
    a_trials = load_run_trials(args.a, a_summary, cases, "A")
    b_trials = load_run_trials(args.b, b_summary, cases, "B")
    labels = load_human_pair_labels(args.human_labels) if args.human_labels else None
    prepare_out(args.out)
    ctx = Context(args.timeout, judge_argv, "error")
    keys = sorted(a_trials)
    changes = [{"case_id": c, "trial": t, "a": a_trials[(c, t)]["outcome"], "b": b_trials[(c, t)]["outcome"],
                "change": f"{a_trials[(c, t)]['outcome']}->{b_trials[(c, t)]['outcome']}"}
               for c, t in keys if a_trials[(c, t)]["outcome"] != b_trials[(c, t)]["outcome"]]
    k = a_summary["trials_per_case"]
    note = COMPARE_NOTE_ONE.format(n=len(keys)) if k == 1 else COMPARE_NOTE_MANY.format(k=k, n=len(keys))
    report = {"schema": SCHEMA_COMPARE, "dataset_sha256": digest, "split": a_summary["split"], "trials_per_case": k, "trials_note": note,
              "a_dir": os.path.abspath(args.a), "b_dir": os.path.abspath(args.b),
              "outcome_changes": {"pairs_total": len(keys), "changed": len(changes), "unchanged": len(keys) - len(changes),
                                  "by_change": dict(Counter(c["change"] for c in changes)), "changes": changes},
              "paired": paired_evidence(a_trials, b_trials, k), "pairwise": None, "api_key_env_removed": ctx.env_removed}
    print(f"write-evals compare: {len(keys)} case-trial pairs, {len(changes)} changed outcome, {len(keys) - len(changes)} unchanged")
    for change in changes:
        print(f"  {change['case_id']} trial {change['trial']}: {change['change']}")
    print(note)
    paired = report["paired"]
    mean = "n/a" if paired["mean"] is None else f"{paired['mean']:.4f}"
    print(f"Paired pass difference (B minus A): {mean}; {fmt_interval(paired)}; "
          f"{paired['eligible_cases']} cases, {len(paired['excluded_cases'])} excluded")
    if "mcnemar" in paired:
        print(f"  Exact McNemar p-value: {paired['mcnemar']['p_value']}")
    exit_code = 0
    if judge_argv:
        pairs, single, slots = [], Counter(), Counter()
        repeat_groups = [] if args.judge_repeats > 1 else None
        for case_id, trial in keys:
            a_resp, b_resp = a_trials[(case_id, trial)]["response"], b_trials[(case_id, trial)]["response"]
            if a_resp is None or b_resp is None:
                missing = " and ".join(n for n, r in (("A", a_resp), ("B", b_resp)) if r is None)
                pair = {"status": "not_compared", "winner": None, "reason": f"no response from run {missing}", "orders": {}}
            else:
                pair = judge_pair(ctx, by_id[case_id], args.criterion, a_resp, b_resp, repeat_groups, trial)
            pair.update(case_id=case_id, trial=trial)
            for order in pair["orders"].values():
                if "preferred" in order:  # every valid single-order verdict counts, also from a pair whose other order failed
                    single[order["preferred"]] += 1
            if pair["status"] == "inconsistent":
                picks = {order["preferred"] for order in pair["orders"].values()}
                slot = picks.pop() + "_both" if len(picks) == 1 else "with_tie"
                slots[slot] += 1
            pairs.append(pair)
        with open(os.path.join(args.out, "pairs.jsonl"), "w", encoding="utf-8") as handle:
            for pair in pairs:
                handle.write(json.dumps(pair, ensure_ascii=False) + "\n")
        count = Counter(p["status"] for p in pairs)
        consistent = [p for p in pairs if p["status"] == "consistent"]
        wins = Counter(p["winner"] for p in consistent)
        valid = count["consistent"] + count["inconsistent"]
        case_ids = sorted({case_id for case_id, _ in keys})
        uncertainty = {
            name: grouped_rate_uncertainty(pairs, case_ids, k, lambda p: p["status"] == "consistent",
                                           lambda p: p["winner"] == winner)
            for name, winner in (("a_wins", "A"), ("b_wins", "B"), ("ties", "tie"))
        }
        uncertainty["position_consistency"] = grouped_rate_uncertainty(
            pairs, case_ids, k, lambda p: p["status"] in ("consistent", "inconsistent"),
            lambda p: p["status"] == "consistent")
        pairwise = {
            "criterion": args.criterion, "judge": command_identity(args.judge), "pairs_total": len(pairs),
            "pairs_attempted_in_both_orders": len(pairs) - count["not_compared"],
            "pairs_judged_in_both_orders": valid + count["abstained"],
            "not_compared": count["not_compared"], "judge_errors": count["judge_error"], "consistent": count["consistent"],
            "inconsistent": count["inconsistent"], "abstained": count["abstained"],
            "inconsistent_by_slot": {name: slots[name] for name in ("first_both", "second_both", "with_tie")},
            "consistent_pairs": [{"case_id": p["case_id"], "trial": p["trial"], "winner": p["winner"]} for p in consistent],
            "inconsistent_pairs": [{"case_id": p["case_id"], "trial": p["trial"]} for p in pairs if p["status"] == "inconsistent"],
            "a_wins": wins["A"], "b_wins": wins["B"], "ties": wins["tie"],
            "rates_over_consistent_pairs": {"a_wins": rate(wins["A"], len(consistent)), "b_wins": rate(wins["B"], len(consistent)), "ties": rate(wins["tie"], len(consistent))},
            "position_consistency": rate(count["consistent"], valid),
            "uncertainty": uncertainty,
            "single_order_choices": {name: single[name] for name in ("first", "second", "tie", "unsure")},
            "statement": POSITION_STATEMENT, "judge_status": "UNVALIDATED", "authoritative": False, "judge_statement": JUDGE_UNVALIDATED,
            "human_labels": None}
        if repeat_groups is not None:
            pairwise["repeat_stability"] = repeat_stability(repeat_groups, args.judge_repeats, 2 * count["not_compared"])
        if labels is not None:
            pairwise["human_labels"] = human_pair_agreement(pairs, labels, case_ids, k)
        report["pairwise"] = pairwise
        print(f"Pairs: {len(pairs)}; consistent {count['consistent']}, inconsistent {count['inconsistent']}, "
              f"abstained {count['abstained']}, not compared {count['not_compared']}, judge errors {count['judge_error']}")
        print(f"Attempted in both orders: {pairwise['pairs_attempted_in_both_orders']} pairs. "
              f"Judged in both orders: {pairwise['pairs_judged_in_both_orders']} pairs; "
              f"{valid} conclusive pairs enter the consistency count.")
        rates = pairwise["rates_over_consistent_pairs"]
        print(f"A wins {fmt_rate(rates['a_wins'], uncertainty['a_wins'])}, "
              f"B wins {fmt_rate(rates['b_wins'], uncertainty['b_wins'])}, "
              f"ties {fmt_rate(rates['ties'], uncertainty['ties'])} (over consistent pairs)")
        print(f"Position consistency: {fmt_rate(pairwise['position_consistency'], uncertainty['position_consistency'])}")
        print(POSITION_STATEMENT)
        print(f"Judge: UNVALIDATED. {JUDGE_UNVALIDATED}")
        if labels is not None:
            hl = pairwise["human_labels"]
            print(f"Human labels: {hl['labels_used']} used, {hl['excluded']['unsure']} unsure, {hl['excluded']['unmatched']} unmatched, "
                  f"{hl['excluded']['unusable']} unusable; {len(hl['disagreements'])} disagreement(s). Still UNVALIDATED.")
            raw = hl["raw_agreement"]
            print(f"Human agreement: {raw['agreed']}/{raw['n']}; {fmt_interval(hl['uncertainty']['raw_agreement'])}")
        exit_code = 0 if count["consistent"] == len(pairs) else 1
    write_json(os.path.join(args.out, "comparison.json"), report)
    return exit_code


def human_pair_agreement(pairs, labels, case_ids, k):
    """Compare human pair labels with the judge on the same recorded pairs. Never promotes the judge."""
    by_key = {(p["case_id"], p["trial"]): p for p in pairs}
    excluded = {"unsure": 0, "unmatched": 0, "unusable": 0}
    records = []
    for (case_id, trial), label in sorted(labels.items()):
        pair = by_key.get((case_id, trial))
        if pair is None:
            excluded["unmatched"] += 1
        elif label["preferred"] == "unsure":
            excluded["unsure"] += 1
        elif pair["status"] not in ("consistent", "inconsistent", "abstained"):
            excluded["unusable"] += 1
        else:
            judge = pair["winner"].lower() if pair["status"] == "consistent" else pair["status"]
            records.append({"case_id": case_id, "trial": trial, "human": label["preferred"], "judge": judge, "note": label["note"]})
    classes, class_uncertainty = {}, {}
    for name in ("a", "b", "tie"):
        n = sum(1 for r in records if r["human"] == name)
        agreed = sum(1 for r in records if r["human"] == name and r["judge"] == name)
        evidence = grouped_rate_uncertainty(records, case_ids, k, lambda r: r["human"] == name,
                                            lambda r: r["judge"] == name)
        class_uncertainty[name] = evidence
        classes[name] = {"n": n, "agreed": agreed, "agreement": round(agreed / n, 4) if n else None, "ci95": evidence["ci95"]}
    agreed_all = sum(1 for r in records if r["human"] == r["judge"])
    judge_labels = ["a", "b", "tie", "inconsistent"]
    abstentions = sum(r["judge"] == "abstained" for r in records)
    if abstentions:
        judge_labels.append("abstained")
    return {"labels_used": len(records), "excluded": excluded, "abstained_disagreements": abstentions,
            "confusion": [{"human": h, "judge": j, "count": sum(1 for r in records if r["human"] == h and r["judge"] == j)}
                          for h in ("a", "b", "tie") for j in judge_labels],
            "per_human_class": classes, "raw_agreement": {"agreed": agreed_all, "n": len(records), "value": round(agreed_all / len(records), 4) if records else None},
            "uncertainty": {"per_human_class": class_uncertainty, "raw_agreement": grouped_rate_uncertainty(
                records, case_ids, k, lambda r: True, lambda r: r["human"] == r["judge"])},
            "disagreements": [r for r in records if r["human"] != r["judge"]],
            "status": "UNVALIDATED", "note": "A pairwise judge stays UNVALIDATED until a person reviews adequate task-specific human evidence."}


# ---------------------------------------------------------------------------------------------
# command line

def positive_float(text):
    try:
        value = float(text)
    except ValueError:
        raise argparse.ArgumentTypeError(f"{text!r} is not a number")
    if not math.isfinite(value) or value <= 0:
        raise argparse.ArgumentTypeError("must be a positive, finite number of seconds")
    return value


def agreement_target(text):
    """A finite decimal that a float holds exactly as written. The agreement of a class is compared with the
    target exactly (below_target), so a target that a float would silently change, such as
    0.50000000000000001 (read as 0.5), is refused instead of being recorded as another number."""
    try:
        written, value = Decimal(text), float(text)
    except (InvalidOperation, ValueError):
        raise argparse.ArgumentTypeError(f"{text!r} is not a number")
    if not written.is_finite() or not math.isfinite(value):
        raise argparse.ArgumentTypeError(f"{text!r} is not a finite number")
    if Decimal(repr(value)) != written:
        raise argparse.ArgumentTypeError(f"{text!r} would be read as {value!r}: write a target with fewer digits")
    return value


def build_parser():
    parser = argparse.ArgumentParser(prog="eval_harness.py", description=__doc__.split("\n\n")[0] + " Standard library only; adapters are commands.",
                                     epilog="Exit codes: 0 all good, 1 completed but not all good, 2 bad usage or input (nothing ran).")
    sub = parser.add_subparsers(dest="command", required=True)

    def common(p, need_cases=True):
        if need_cases:
            p.add_argument("--cases", required=True, metavar="FILE", help="cases.jsonl (strict JSONL, one case per line)")
        p.add_argument("--out", required=True, metavar="DIR", help="a new or empty output folder")
        p.add_argument("--timeout", type=positive_float, default=DEFAULT_TIMEOUT, metavar="SEC", help="per adapter call (default 300)")

    run = sub.add_parser("run", help="run the cases against the system and grade them")
    common(run)
    run.add_argument("--system", required=True, metavar="CMD", help="system adapter command (JSON on stdin, JSON on stdout)")
    run.add_argument("--judge", metavar="CMD", help="judge adapter command, needed only for judge checks")
    run.add_argument("--trials", type=int, default=1, metavar="K", help="trials per case (default 1)")
    run.add_argument("--metric-k", type=int, metavar="k", help="subset pass@k and pass^k for 1 <= k <= --trials")
    run.add_argument("--classification", action="store_true", help="score explicit label and trigger predictions")
    run.add_argument("--split", choices=SPLITS, help="run only cases with this split")
    run.set_defaults(func=cmd_run)

    grade = sub.add_parser("check-graders", help="check graders against known-valid, known-invalid and human-labelled examples")
    common(grade)
    grade.add_argument("--examples", required=True, metavar="FILE", help="grader-examples.jsonl")
    grade.add_argument("--judge", metavar="CMD", help="judge adapter command, needed to compare a judge with the labels")
    grade.add_argument("--split", choices=SPLITS, help="use only examples with this split")
    grade.add_argument("--judge-repeats", type=int, choices=(3,), default=1,
                       help="three identical judgments per dev judge-check label; a whole-case label is judged once")
    grade.add_argument("--min-per-class", type=int, metavar="N", help="acceptance rule: human labels needed in each class")
    grade.add_argument("--min-class-agreement", type=agreement_target, metavar="X",
                       help="acceptance rule: agreement needed in each class (0-1, compared exactly as written)")
    grade.set_defaults(func=cmd_check_graders)

    compare = sub.add_parser("compare", help="compare two completed runs, optionally with a pairwise judge in both orders")
    common(compare)
    compare.add_argument("--a", required=True, metavar="RUN_DIR", help="first run folder")
    compare.add_argument("--b", required=True, metavar="RUN_DIR", help="second run folder")
    compare.add_argument("--judge", metavar="CMD", help="pairwise judge adapter command")
    compare.add_argument("--criterion", metavar="TEXT", help="the one criterion the judge compares on")
    compare.add_argument("--human-labels", metavar="FILE", help='human pair labels: {"case_id", "trial", "preferred": a|b|tie|unsure}')
    compare.add_argument("--judge-repeats", type=int, choices=(3,), default=1, help="three identical judgments per order on dev runs")
    compare.set_defaults(func=cmd_compare)
    return parser


def main(argv=None):
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return args.func(args)
    except InputError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
