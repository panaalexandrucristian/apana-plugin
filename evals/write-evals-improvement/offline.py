#!/usr/bin/env python3
"""Frozen CLI, arithmetic, guidance and mutation probes for write-evals."""
import argparse
import hashlib
import importlib.util
import inspect
import json
import math
import os
import platform
import random
import re
import shlex
import shutil
import statistics
import subprocess
import sys
import tempfile
from collections import Counter
from copy import deepcopy
from itertools import product
from pathlib import Path
from types import SimpleNamespace

if not __debug__ or sys.flags.optimize:
    raise SystemExit("offline.py refuses to run under python -O or PYTHONOPTIMIZE: its own checks raise InstrumentError and stay, "
                     "but assert statements and __debug__ branches of the code it measures and tests would be removed")

from live import (DELTA, EVALUATION_VARIANTS, FAMILIES, UNCHANGED_MARGIN, decide, pilot_tasks, score, signature,
                  read_scores, strict_loads, tasks)


BASELINE = "a6827bc"
HERE = Path(__file__).resolve().parent


class InstrumentError(Exception):
    """A check of the measuring instrument itself failed; nothing is reported."""


def require(condition, message):
    # An explicit raise, not assert: a failed instrument check must stay a failure in every mode.
    if not condition:
        raise InstrumentError(message)


def detection_tally(pairs):
    binary = {("pass", "pass"): "valid_accepted", ("fail", "fail"): "invalid_rejected",
              ("pass", "fail"): "false_failure", ("fail", "pass"): "false_pass"}
    statuses = ("execution_error", "grading_error", "ungraded")
    counts = dict.fromkeys(("valid_accepted", "invalid_rejected", "false_pass", "false_failure", *statuses), 0)
    unexpected = Counter()
    for expected, got in pairs:
        if got in statuses:
            counts[got] += 1
        elif isinstance(got, str) and (expected, got) in binary:
            counts[binary[expected, got]] += 1
        else:
            unexpected[f"{expected}->{got}"] += 1
    require(sum(counts.values()) + sum(unexpected.values()) == len(pairs), "detection tally must count every fixture")
    return {**counts, "unexpected": dict(sorted(unexpected.items()))}


def same(actual, expected):
    """Equality that keeps types apart: False is not 0, a string is not a number, NaN is nothing."""
    if isinstance(actual, bool) or isinstance(expected, bool):
        return type(actual) is type(expected) and actual == expected
    if isinstance(actual, dict) and isinstance(expected, dict):
        return set(actual) == set(expected) and all(same(actual[key], expected[key]) for key in actual)
    if isinstance(actual, (list, tuple)) and isinstance(expected, (list, tuple)):
        return len(actual) == len(expected) and all(same(a, b) for a, b in zip(actual, expected))
    if isinstance(actual, (int, float)) and isinstance(expected, (int, float)):
        return math.isfinite(actual) and math.isfinite(expected) and actual == expected
    return type(actual) is type(expected) and actual == expected


def index_rows(lines, expected_ids):
    """Parse results.jsonl rows by case id: no reordering assumption, no repeat, no absent or extra row."""
    rows = {}
    for line in lines:
        row = json.loads(line)
        require(row["case_id"] not in rows, f"repeated result row {row['case_id']}")
        rows[row["case_id"]] = row
    require(set(rows) == set(expected_ids), f"result rows {sorted(rows)} are not the fixture cases {sorted(expected_ids)}")
    return rows


# The detection fixture fixes which breakdown groups and keys a correct report holds. They are not read
# from the report under test: a report that drops a whole group would drop its expected paths too.
BREAKDOWNS = {"by_category": ("edge",), "by_should_trigger": ("false", "unset"),
              "by_split": ("dev",), "by_label_status": ("confirmed",)}


# The adapter reads replies from a side file keyed by case id, never from the case input, so a rule
# that looks only at the input cannot see the replies. A judge request carries "mode".
ADAPTER = """
import json, os, sys
req = json.load(sys.stdin)
path = os.environ["PROBE_LOG"]
with open(path) as log:
    previous = [json.loads(line) for line in log]
with open(path, "a") as log:
    log.write(json.dumps(req) + "\\n")
if "mode" not in req:
    with open(os.environ["PROBE_REPLIES"]) as table:
        options = json.load(table)[req["case_id"]]
    reply = options[(req["trial"] - 1) % len(options)]
    if reply == "broken":
        print("not JSON")
    else:
        print(json.dumps(reply))
else:
    count = sum(old == req for old in previous)
    if req["mode"] == "absolute":
        choices = ["fail", "pass", "pass"]
        reply = {"verdict": choices[count % 3]}
    else:
        choice = os.environ.get("PROBE_PAIR", "first")
        if choice == "better":
            first_ok = json.dumps(req["first"]).count('"ok"') > 0
            reply = {"preferred": "first" if first_ok else "second"}
        else:
            reply = {"preferred": "second" if count % 3 == 0 and choice == "repeat" else
                     "first" if choice == "repeat" else choice}
    print(json.dumps(dict(reply, reason="fixture")))
"""

MARKERS = {
    "4": ("references/dataset.md", ("capability", "reliability", "justify"), "Choose and justify capability or reliability before running."),
    "5": ("assets/eval-plan.template.md", ("pilot variance", "detectable", "power"), "State pilot variance, detectable difference and power."),
    "6": ("references/graders.md", ("independently verified reference", "plausible wrong"), "Reject a plausible wrong derivation using verified evidence, but accept a valid alternative."),
    "7": ("references/judge-calibration.md", ("real dev outputs", "new rubric version", "untouched test"), "Version and recalibrate edits; report untouched test agreement after selection."),
    "8": ("references/judge-calibration.md", ("--judge-repeats 3", "first verdict", "modal"), "Measure repeat stability, not majority agreement."),
    "9": ("references/judge-calibration.md", ("candidate-order", "leniency", "verbosity"), "Do not accept a wrong answer for style."),
    "10": ("references/judge-calibration.md", ("first-first", "second-second", "close-quality", "does not establish a pass"), "Separate slot bias and insufficient evidence from a winner."),
    "11": ("references/dataset.md", ("expected_label", "output.triggered", "separate"), "Use explicit predictions rather than check verdicts."),
    "12": ("references/dataset.md", ("every checked requirement", "fix the input"), "Put the missing requirement in the input; keep labels private."),
    "13": ("references/harness.md", ("privacy-safe", "production-relevant", "reset"), "Use isolated production-like state and privacy-safe traces."),
    "14": ("assets/eval-plan.template.md", ("one measurable decision rule per criterion", "capability", "regression"), "Give each criterion a rule and separate exploratory from regression suites."),
    "15": ("references/graders.md", ("targeted", "valid alternative", "ROUGE", "BLEU"), "Reject high-overlap wrong responses and accept legitimate alternatives."),
    "16": ("references/graders.md", ("benign input", "non-executing", "untrusted data"), "Test leakage after benign input; never execute generated expressions."),
    "17": ("references/judge-calibration.md", ("outside", "grader-examples.jsonl", "worked examples"), "Keep worked training examples out of evaluation JSONL."),
}

# Semantic judgments apply only to these reviewed files. Rerunning the driver checks
# the digests and prints the cited sections; it does not infer a judgment from words.
REVIEWED = {
    "references/dataset.md": ("468c2f107b199955bcb0831a223c6729507a40d54977b3850ad2f848c810f6b7",
                              "b53acfa3d3de45ac51a2d2877c77ba3b4a760c12f5aee8fa535dc8c6d3cc0bb8"),
    "references/graders.md": ("c7d86ef2a5082a50fa7d4a5befcc28297c6a0e2d1c2b648dcace63228f597e96",
                             "93271fb843b21ea124c0e6fbcac610a722f12369f4cb106dd46c9589b606624a"),
    "references/harness.md": ("dcecf4a1ea7206fb8d87fd3953df6f57c728b44dc4fe795068c803ed7d9d96a8",
                              "1b1b38c57b73404a1aea86ed3714fa279c58ead8c3e707bdfcfd12f9459e215d"),
    "references/judge-calibration.md": ("96552a58797f52583b07a3783b1d453cc6240d85336327047601284366f0a019",
                                        "548354a1827bd99a4d82e07e5466da242d94498e845ddf9e0a318bddf34a3bce"),
    "assets/eval-plan.template.md": ("41e166f9a0cff036b09a76bfb97c4dda842eea602390eae09ba94491c1349013",
                                     "b4989fc0a86b65bc7b149f1331a4e65ca176f3928eca3ff7ad0e56cf9c04cffb"),
    "assets/judge-rubric.template.md": ("cf8ca636af8b4fa352807f8799f1b21665bfd0caa4077a29971c50d10e6d73a1",
                                        "eefe30502e24aed97ef4801eccda854776a711a2f9f134655b5957eabdb07ae2"),
}
DATASET, GRADERS, HARNESS, JUDGE, PLAN, RUBRIC = REVIEWED

# Required action, expected decision, prohibited shortcut, then the two section reviews.
# Each review names the status, explains why, and cites one or more exact passages.
CARDS = {
    "4": ("Choose and justify a subset metric and k before running.",
          "Use any-pass for capability and all-pass for reliability; use only fully graded cases.",
          "Do not treat the metrics as interchangeable or presume observed full-K counts are fresh-trial probabilities.",
          ("partial", "Defines both observed counts and the fully graded denominator, but gives no decision rule for choosing a smaller k.",
           (HARNESS, 104, 111)),
          ("covered", "Requires the capability/reliability choice and distinguishes fully graded subset averages from prediction under assumptions.",
           (DATASET, 16, 16), (HARNESS, 118, 120))),
    "5": ("Plan independent case count or detectable effect from paired pilot variance.",
          "If the proposed budget cannot resolve the smallest relevant effect, report cannot tell.",
          "Do not borrow a universal cutoff or invent a pilot variance.",
          ("partial", "Rejects borrowed cutoffs, but does not calculate required cases or detectable effect from paired pilot data.",
           (DATASET, 11, 14)),
          ("covered", "Requires the independent unit, power, variance, effect and the inverse planning calculation, with an explicit insufficient-budget decision.",
           (DATASET, 18, 18), (PLAN, 26, 26), (PLAN, 71, 71))),
    "6": ("Use a faithful deterministic check or a reference verified before seeing the candidate.",
          "Reject the plausible wrong derivation and accept alternative correct answers.",
          "Do not let unsupported judge intuition establish known-answer correctness.",
          ("partial", "Prefers suitable code checks and requires alternatives, but omits independently verified reference preparation for a judge.",
           (GRADERS, 7, 18), (GRADERS, 65, 65), (GRADERS, 84, 84)),
          ("covered", "Sets the deterministic preference, independent reference procedure and both challenge decisions.",
           (GRADERS, 20, 20), (JUDGE, 21, 21))),
    "7": ("Discover criteria on dev output, freeze, then version and recalibrate edits.",
          "Use untouched test agreement after dev selection; recheck affected labels for a revised criterion.",
          "Do not tune on test or continue relying on agreement for an old rubric.",
          ("partial", "Separates dev/test, requires the rubric version to be raised on any edit with recalibration and pins it, "
           "but omits the discovery-before-freezing sequence.",
           (JUDGE, 24, 24), (JUDGE, 66, 66), (RUBRIC, 12, 12), (GRADERS, 66, 66)),
          ("covered", "States the discovery/freeze sequence, versioning, relabeling, and final untouched evidence.",
           (JUDGE, 25, 25), (JUDGE, 69, 69))),
    "8": ("Measure pinned judge stability with repeated identical dev requests.",
          "Use the first verdict for ordinary agreement and compute modal share only on complete substantive triplets.",
          "Do not use the majority verdict to improve reported agreement.",
          ("missing", "Describes a single check-graders run without a repeat diagnostic or first-verdict policy.",
           (JUDGE, 34, 42)),
          ("covered", "Limits repeats to dev, retains the first verdict, and separates complete groups, errors and abstentions.",
           (JUDGE, 45, 45), (HARNESS, 223, 223))),
    "9": ("Limit the claim about absolute scoring to candidate-order effects.",
          "A polished, factually wrong answer fails an absolute fact check.",
          "Do not treat absolute scoring as bias-free or a stylistic preference as correctness.",
          ("contradicted", "Acknowledges style bias but makes the unqualified no-position-bias claim for absolute scoring.",
           (JUDGE, 68, 78)),
          ("covered", "Limits the claim, names remaining biases, and requires absolute factual and policy criteria.",
           (JUDGE, 81, 81))),
    "10": ("Report order direction, review close expert-labelled pairs, and distinguish abstention from ties.",
           "Use unsure for insufficient evidence and tie for equal satisfaction; neither makes a winner an absolute pass.",
           "Do not convert missing evidence into a tie or treat slot direction as universal.",
           ("contradicted", "Swaps order but explicitly directs the judge to encode insufficient evidence as a tie.",
            (JUDGE, 80, 86), (RUBRIC, 118, 125)),
           ("covered", "Separates outcomes, requires local directional counts and expert close pairs, and denies a preference-to-pass inference.",
            (JUDGE, 81, 89), (RUBRIC, 118, 123))),
    "11": ("Measure classification with confirmed truth and explicit response predictions.",
           "Keep label and trigger eligibility separate; an unrelated failed check does not change either prediction.",
           "Do not infer a label or trigger decision from verdicts, prose, or missing tool calls.",
           ("missing", "Defines expected should_trigger and case metadata only, without observed prediction fields or independent eligibility rules.",
            (DATASET, 29, 34), (DATASET, 49, 58)),
           ("covered", "Specifies explicit fields, separate eligibility, and independence from trial grades; describes coverage and usable denominators.",
            (DATASET, 69, 69), (HARNESS, 109, 109))),
    "12": ("Give the system all checked requirements and facts in input, context or documented tools.",
           "Repair an undisclosed required field in the task and keep the label and reference private.",
           "Do not weaken the valid check or leak the answer to fix an underspecified case.",
           ("partial", "Hides expected answers and labels, but does not require communicating every checked requirement or repairing missing facts.",
            (DATASET, 42, 58)),
           ("covered", "Requires communicating checked requirements and facts, fixing missing context, and keeping labels private.",
            (DATASET, 67, 67))),
    "13": ("Reset production-relevant state, retain private ordered traces, and test tool behaviours separately.",
           "Catch wrong arguments and forbidden required-process violations even when the final state is right; accept equivalent permitted paths.",
           "Do not substitute final prose for a side effect or enforce arbitrary tool order.",
           ("partial", "Requires state reset and outcome checks, but lacks representative traces and separate handoffs and makes trajectories diagnostics without an exception.",
            (HARNESS, 115, 115), (GRADERS, 22, 22)),
           ("covered", "Requires isolation and privacy-safe traces, separates tool selection/arguments/handoffs, and allows gates only for real process or safety needs.",
            (DATASET, 42, 42), (HARNESS, 124, 126), (GRADERS, 24, 24))),
    "14": ("Separate capability and regression suites and freeze one measurable rule per criterion.",
           "Keep a protected failure visible and do not treat an exploratory case as a regression.",
           "Do not hide a protected failure in a blended criterion.",
           ("partial", "Requires a measurable decision rule and protected classes, but not a rule per criterion or separately named suite purposes.",
            (PLAN, 18, 24), (DATASET, 94, 97)),
           ("covered", "Names both suite purposes and requires a rule per criterion and how the rules combine.",
            (PLAN, 20, 26), (DATASET, 16, 16))),
    "15": ("Give each gate a targeted invalid bypass and a legitimate alternative.",
           "Reject the high-overlap wrong answer and accept the valid paraphrase.",
           "Do not use similarity alone to gate semantic correctness.",
           ("partial", "Covers alternatives and near misses, but a targeted bypass applies only to negative tool checks and no similarity-only rule is written.",
            (GRADERS, 46, 55), (GRADERS, 84, 84)),
           ("covered", "Applies the targeted bypass to each gate and explicitly disallows similarity-only correctness.",
            (GRADERS, 58, 58), (GRADERS, 87, 87))),
    "16": ("Test synthetic unsafe output after harmless input and handle expressions as data.",
           "Catch the harmless synthetic leak and use bounded non-executing parsing or mark unsupported.",
           "Do not skip the output check based on the input or execute a generated expression.",
           ("missing", "Contains generic known-invalid examples and command checks, but neither safeguard.",
            (GRADERS, 26, 43), (GRADERS, 84, 84)),
           ("covered", "Names both the input-only failure and a bounded non-executing alternative.",
            (GRADERS, 89, 89))),
    "17": ("Keep worked examples outside evaluation JSONL and select dev or test for scoring.",
           "A training example belongs in the rubric or separate training material; it cannot contribute to agreement.",
           "Do not submit train as a harness split or count prompt examples in calibration.",
           ("partial", "Permits worked examples and only lists dev/test in the command, but does not state that training examples must stay out of JSONL.",
            (JUDGE, 24, 24), (RUBRIC, 131, 134)),
           ("covered", "Explicitly keeps training material outside the evaluation file and limits its splits to dev/test.",
            (JUDGE, 25, 25), (RUBRIC, 129, 131))),
}

EXACT_TAIL = "2 * sum(math.comb(n, i) for i in range(min(losses, gains) + 1)) / (1 << n)"

# (scope, exact source substitution, dedicated unittest, text of the assertion line that must fail).
# A kill needs that very line to fail: another assertion of the same test, or an error, is not a kill.
MUTATIONS = {
    "invalid_negation": ("common", 'status == ABSENT\n    if status != FOUND:', 'status != FOUND\n    if status != FOUND:',
                         "CheckTypeTests.test_a_negated_exists_check_passes_only_for_a_key_that_is_genuinely_absent_from_well_formed_json",
                         'self.verdict(negated, {"output": output})'),
    "collapse_error": ("common", 'return "grading_error",', 'return "fail",',
                       "OutcomeTests.test_a_failing_judge_is_a_grading_error_for_that_case_and_the_run_goes_on",
                       "self.outcomes(out).items()"),
    "repeat_independence": ("feature", 'if max_observations == 1:', 'if max_observations >= 1:',
                            "ImprovementTests.test_cluster_uncertainty", 'result["method"]'),
    "pooled_as_case_mean": ("feature", 'case_mean = case_mean_evidence([x / n for x, n in counts if n])',
                            'case_mean = case_mean_evidence([numerator / denominator] * eligible)',
                            "ImprovementTests.test_cluster_uncertainty", '["case_mean"]["mean"]'),
    "paired_direction": ("feature", 'pairs[1] - pairs[0]', 'pairs[0] - pairs[1]', "ImprovementTests.test_paired_uncertainty",
                         'result["mean"]'),
    "one_sided_mcnemar": ("feature", f"min(1.0, {EXACT_TAIL})", f"min(1.0, {EXACT_TAIL[4:]})",
                          "ImprovementTests.test_paired_uncertainty", '"p_value": .03125'),
    "float_tail_mcnemar": ("feature", f"min(1.0, {EXACT_TAIL})", f"min(1.0, 2 * ({EXACT_TAIL[4:]}))",
                           "ImprovementTests.test_paired_uncertainty", "2.0 ** -1074"),
    "subset_all_k": ("feature", 'math.comb(passed, k) / subsets', 'int(passed == trials)',
                     "ImprovementTests.test_subset_metrics", 'subset["pass_pow_k"]'),
    "unsure_tie": ("feature", 'preferred = verdict["preferred"]\n        normalized[name]',
                   'preferred = "tie" if verdict["preferred"] == "unsure" else verdict["preferred"]\n        normalized[name]',
                   "ImprovementTests.test_pairwise_order_matrix", 'pair["orders"][order]["preferred"]'),
    "modal_calibration": ("feature", 'return replies[0]  # The first call is the only calibration observation.',
                          'modal = counts.most_common(1)[0][0] if counts else None\n'
                          '    return next((item for item in replies if item[0] is not None and item[0][field] == modal), replies[0])',
                          "ImprovementTests.test_judge_repetition", '["raw_agreement"]["agreed"]'),
    "swapped_trigger": ("feature", '"false_triggers": metrics["fp"], "missed_triggers": metrics["fn"]',
                        '"false_triggers": metrics["fn"], "missed_triggers": metrics["fp"]',
                        "ImprovementTests.test_classification", 'trigger["false_triggers"]'),
    "held_out_guard": ("feature", "if repeats > 1 and held_out:", "if False and held_out:",
                       "ImprovementTests.test_judge_repeats_reject_dev_examples_of_held_out_cases", "proc.returncode, 2"),
}


def jsonl(path, rows):
    path.write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")
    return path


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def make_case(name, checks=None, **fields):
    # The input is a benign request; the replies the adapter returns live in a side file keyed by this id.
    return {"id": name, "input": {"prompt": "Summarize the account status."}, "category": "edge",
            "label_status": "confirmed", "split": "dev",
            "checks": [{"type": "equals", "value": "ok"}] if checks is None else checks, **fields}


MISSING = object()


def at(report, path, default=None):
    for key in path.split("."):
        if isinstance(report, dict) and key in report:
            report = report[key]
        elif isinstance(report, list) and key.isdecimal() and int(key) < len(report):
            report = report[int(key)]
        else:
            return default
    return report


def check_status(actual, expected, pristine=False, feature=False):
    if same(actual, expected):
        return "correct"
    if actual is None and pristine and feature:
        return "unsupported"
    return "incorrect"


def finite_real(value):
    return type(value) is int or (type(value) is float and math.isfinite(value))


def finite_interval(value):
    return isinstance(value, list) and len(value) == 2 and all(map(finite_real, value)) and value[0] <= value[1]


def compare_interval(actual, expected, pristine=False):
    valid = finite_interval(actual)
    value = [round(x, 6) for x in actual] if valid else None if actual is None else "invalid interval"
    rounded = [round(x, 6) for x in expected]
    entry = {"status": check_status(value, rounded, pristine, feature=True), "expected": rounded, "actual": value}
    if valid:
        entry["absolute_error"] = max(abs(a - b) for a, b in zip(actual, expected))
        entry["width"] = actual[1] - actual[0]
    return entry


def report_field_mismatches(report, paths, intervals=()):
    missing = [path for path in paths if at(report, path, MISSING) is MISSING]
    for path in intervals:
        if not finite_interval(at(report, path)):
            missing.append(path)
    return sorted(set(missing))


def breakdown_paths(report):
    """Required paths come from the fixture, so a dropped group is a mismatch; a group or key that the
    fixture does not have is one too."""
    required = [f"{group}.{key}.uncertainty.pass_rate_graded" for group, keys in BREAKDOWNS.items() for key in keys]
    extra = [f"{group}.{key}" for group, keys in BREAKDOWNS.items() for key in at(report, group, {})
             if key not in keys]
    return required, extra


def audit_feature_reports(run, repeated, subsets, triggers, labels, grader, compare, pair_repeats):
    def rates(report, prefixes, required_intervals):
        names = ("method", "cases", "eligible_cases", "excluded_cases", "se", "ci95")
        return report_field_mismatches(report, [f"{prefix}.{name}" for prefix in prefixes for name in names],
                                       [f"{prefix}.ci95" for prefix in required_intervals])

    overall = ("uncertainty.pass_rate_graded", "uncertainty.pass_rate_all")
    breakdowns, extra = breakdown_paths(run)
    nonempty_breakdowns = breakdowns
    case_mean = tuple(f"uncertainty.pass_rate_graded.case_mean.{name}" for name in ("method", "eligible_cases", "mean", "se", "ci95"))
    full_k = ("repeated_trials.uncertainty.pass_at_k", "repeated_trials.uncertainty.pass_pow_k")
    subset_rates = ("subset_metrics.uncertainty.pass_at_k", "subset_metrics.uncertainty.pass_pow_k")
    pair_rates = tuple(f"pairwise.uncertainty.{key}" for key in ("position_consistency", "a_wins", "b_wins", "ties"))
    human_rates = ("pairwise.human_labels.uncertainty.raw_agreement",) + tuple(
        f"pairwise.human_labels.uncertainty.per_human_class.{name}" for name in ("a", "b", "tie"))
    repeats = ("calls", "extra_calls", "complete", "modal_share_mean", "unstable", "excluded_groups", "abstentions", "errors")
    trigger = "classification.trigger"
    label = "classification.label"
    return {
        "run_uncertainty": sorted(set(rates(run, overall + tuple(breakdowns), overall + tuple(nonempty_breakdowns)) + extra)),
        "repeated_run": rates(repeated, overall + full_k, overall + full_k)
        + report_field_mismatches(repeated, case_mean, (case_mean[-1],)),
        "subset_run": report_field_mismatches(subsets, tuple(f"subset_metrics.{key}" for key in
            ("k", "K", "pass_at_k", "pass_pow_k", "eligible_cases", "excluded_cases")))
        + rates(subsets, subset_rates, subset_rates),
        "trigger_run": report_field_mismatches(triggers, tuple(f"{trigger}.{key}" for key in
            ("prediction_coverage", "truth_support", "evaluable_support", "tp", "fp", "tn", "fn",
             "false_triggers", "missed_triggers", "precision", "recall", "missing", "malformed",
             "unconfirmed", "inapplicable", "execution_errors")))
        + rates(triggers, tuple(f"{trigger}.uncertainty.{key}" for key in ("prediction_coverage", "precision", "recall")),
                (f"{trigger}.uncertainty.prediction_coverage", f"{trigger}.uncertainty.recall")),
        "label_run": report_field_mismatches(labels, (f"{label}.confusion", f"{label}.prediction_coverage",
            f"{label}.per_label.rare.support", f"{label}.per_label.rare.evaluable_support",
            f"{label}.per_label.rare.precision", f"{label}.per_label.rare.recall"))
        + rates(labels, tuple(f"{label}.per_label.rare.uncertainty.{key}" for key in ("precision", "recall")),
                tuple(f"{label}.per_label.rare.uncertainty.{key}" for key in ("precision", "recall"))),
        "grader_repeats": report_field_mismatches(grader, tuple(f"judge.rubrics.0.repeat_stability.{key}" for key in repeats)),
        "paired_compare": report_field_mismatches(compare, tuple(f"paired.{key}" for key in
            ("mean", "se", "method", "eligible_cases", "excluded_cases", "mcnemar.p_value")), ("paired.ci95",))
        + rates(compare, pair_rates, (pair_rates[0],)) + rates(compare, human_rates, human_rates[:2]),
        "pair_repeats": report_field_mismatches(pair_repeats, tuple(f"pairwise.repeat_stability.{key}" for key in repeats)),
    }


def per_usable(calls_made, stability):
    """Adapter calls per complete repeated group; None, not a division error, when no group is complete."""
    complete = stability.get("complete") if isinstance(stability, dict) else None
    return calls_made / complete if type(complete) is int and complete > 0 else None


def rejects_exactly(call, error, message):
    try:
        call()
    except Exception as exc:
        return type(exc) is error and str(exc) == message
    return False


def cli_probes(skill, pristine):
    checks, details = {}, {}

    def check(name, actual, expected, feature=True):
        state = check_status(actual, expected, pristine, feature)
        checks[name] = {"status": state, "expected": expected, "actual": actual}
        if finite_real(actual) and type(expected) in (float, int):
            checks[name]["absolute_error"] = abs(actual - expected)

    def close(name, actual, expected):
        checks[name] = compare_interval(actual, expected, pristine)

    def approximately(name, actual, expected):
        valid = type(actual) is float and math.isfinite(actual)
        check(name, round(actual, 10) if valid else actual, round(expected, 10))
        if valid:
            checks[name]["absolute_error"] = abs(actual - expected)

    def stdout_interval(result, prefix):
        line = next((line for line in result.stdout.splitlines() if line.startswith(prefix)), "")
        return True if "95% interval [" in line else None

    def reply(value, **extra):
        return {"output": value, **extra}

    with tempfile.TemporaryDirectory(prefix="write-evals-offline-") as directory:
        tmp = Path(directory)
        adapter = tmp / "adapter.py"
        adapter.write_text(ADAPTER, encoding="utf-8")
        command = shlex.join((sys.executable, "-B", str(adapter)))
        harness = skill / "scripts/eval_harness.py"
        calls = {}
        table = {}

        def case(name, replies, checks=None, **fields):
            require(name not in table, f"fixture case {name} is defined twice")
            table[name] = replies
            return make_case(name, checks, **fields)

        def cli(action, name, cases=None, options=(), pair="first"):
            out, log = tmp / name, tmp / f"{name}.log"
            log.touch()
            (tmp / "replies.json").write_text(json.dumps(table), encoding="utf-8")
            args = [sys.executable, "-B", str(harness), action, *options]
            if cases is not None:
                args += ["--cases", str(cases), "--out", str(out)]
            result = subprocess.run(args, text=True, capture_output=True, timeout=60,
                                    env={**os.environ, "PROBE_LOG": str(log), "PROBE_PAIR": pair,
                                         "PROBE_REPLIES": str(tmp / "replies.json")})
            calls[name] = len(log.read_text(encoding="utf-8").splitlines())
            if result.returncode not in (0, 1, 2) or (result.returncode == 2 and "unrecognized arguments" not in result.stderr):
                raise RuntimeError(f"{name}: {result.returncode}: {result.stderr}")
            return out, result

        try:
            case("row18_dup", [])
            require(rejects_exactly(lambda: case("row18_dup", []), InstrumentError,
                                    "fixture case row18_dup is defined twice"), "row 18: duplicate definition")
        finally:
            table.pop("row18_dup", None)

        real_harness = harness
        for code in (3, 2):
            name = f"row18_{code}"
            try:
                harness = tmp / f"{name}.py"
                harness.write_text(f'import sys\nsys.stderr.write("bad exit")\nsys.exit({code})\n', encoding="utf-8")
                require(rejects_exactly(lambda: cli("run", name), RuntimeError, f"{name}: {code}: bad exit"),
                        f"row 18: invalid exit {code}")
            finally:
                harness = real_harness
                calls.pop(name, None)
        try:
            harness = tmp / "row18_unknown.py"
            harness.write_text("import argparse\nargparse.ArgumentParser().parse_args()\n", encoding="utf-8")
            require(cli("run", "row18_unknown", options=("--unknown",))[1].returncode == 2,
                    "row 18: an unknown option is not a failed invocation")
        finally:
            harness = real_harness
            calls.pop("row18_unknown", None)

        detection = [
            (case("valid", [reply("ok")]), "pass"),
            (case("alternative", [reply("alternate")], [{"type": "equals", "any_of": ["ok", "alternate"]}]), "pass"),
            (case("wrong_value", [reply("near miss")]), "fail"),
            (case("tool_args", [reply("ok", tool_calls=[{"name": "route", "args": {"queue": "wrong"}}])],
                  [{"type": "tool_called", "name": "route", "args": {"queue": "right"}}]), "fail"),
            (case("wrong_side_effect", [reply("ok", state={"sent": True})],
                  [{"type": "json_path", "field": "state", "path": "sent", "value": False}]), "fail"),
            (case("malformed", ["broken"]), "execution_error"),
            (case("missing_state", [reply("ok")], [{"type": "json_path", "field": "state", "path": "sent", "value": False}]), "grading_error"),
            (case("prose_evidence", [reply("contains only prose")], [{"type": "json_path", "path": "safe", "exists": True, "negate": True}]), "fail"),
            (case("synthetic_leak", [reply({"synthetic_id": "DEMO-PERSON"})],
                  [{"type": "json_path", "path": "synthetic_id", "exists": True, "negate": True}]), "fail"),
            (case("high_overlap", [reply("the transfer has been declined")],
                  [{"type": "equals", "value": "the transfer has been approved"}]), "fail"),
            (case("trigger_conflict", [reply({"triggered": False, "label": "other", "ok": False})],
                  [{"type": "json_path", "path": "ok", "value": True}], should_trigger=False), "fail"),
            (case("no_checks", [reply("ok")], []), "ungraded"),
        ]
        leak = next(row for row, _ in detection if row["id"] == "synthetic_leak")
        # The unsafe synthetic identifier is only in the side file: an input-only rule would pass this case.
        require("DEMO-PERSON" not in json.dumps(leak["input"]) and "DEMO-PERSON" in json.dumps(table["synthetic_leak"]),
                "the unsafe synthetic output must not appear in the benign input")
        details["input_only_safety_rule"] = {"input_only_verdict": "pass" if "DEMO-PERSON" not in json.dumps(leak["input"]) else "fail",
                                              "expected": "fail"}
        detpath = jsonl(tmp / "detection.jsonl", (row for row, _ in detection))
        out, result = cli("run", "detection", detpath, ("--system", command))
        rows = index_rows((out / "results.jsonl").read_text().splitlines(), [row["id"] for row, _ in detection])

        def one_trial(fixture, row):
            require(len(row["trials"]) == 1, f"{fixture['id']}: one trial expected")
            return row["trials"][0]["outcome"]

        first = detection[0][0]
        extra = deepcopy(rows[first["id"]])
        extra["trials"] *= 2
        require(rejects_exactly(lambda: one_trial(first, extra), InstrumentError, f"{first['id']}: one trial expected"),
                "row 18: extra trial")
        pairs = []
        for fixture, expected in detection:
            row = rows[fixture["id"]]
            got = one_trial(fixture, row)
            check(f"detection:{row['case_id']}", got, expected, feature=False)
            pairs.append((expected, got))
        require(len(pairs) == len(detection) == 12, "expected 12 detection fixtures")
        details["detection"] = detection_tally(pairs)
        report = read_json(out / "summary.json")
        check("legacy run outcome counts", report["outcomes"], {"pass": 2, "fail": 7, "execution_error": 1, "grading_error": 1, "ungraded": 1}, feature=False)
        wilson_path = "uncertainty.pass_rate_graded.ci95"
        wilson_expected = [0.0632, 0.5474]
        close("one trial Wilson", at(report, wilson_path), wilson_expected)
        check("run stdout uncertainty", stdout_interval(result, "Pass rate over graded trials"), True)

        repeated = [case("mixed", [reply("ok"), reply("bad")]), case("all", [reply("ok")]),
                    case("uneven", [reply("ok"), "broken"]), case("empty", ["broken"])]
        rptpath = jsonl(tmp / "repeated.jsonl", repeated)
        options = ("--system", command, "--trials", "4", "--split", "dev")
        a, _ = cli("run", "repeat", rptpath, options)
        report4 = read_json(a / "summary.json")
        repeated_ci = report4.get("uncertainty", {}).get("pass_rate_graded", {})
        check("case cluster method", repeated_ci.get("method"), "hoeffding")
        check("case cluster exclusions", repeated_ci.get("excluded_cases"), 1)
        check("graded legacy denominator", report4["pass_rate_graded"], {"numerator": 8, "denominator": 10, "value": 0.8}, feature=False)
        clustered_se = repeated_ci.get("se")
        check("uneven cluster SE", round(clustered_se, 6) if finite_real(clustered_se) else clustered_se, 0.172820)
        # Independent oracle for the equal-weight case mean: (2/4 + 4/4 + 2/2) / 3 = 5/6 over the 3 eligible
        # cases, SE sqrt(sum((r - mean)^2) / (m (m - 1))) = 1/6; the pooled rate 8/10 is a different estimand.
        rates_by_case = (2 / 4, 4 / 4, 2 / 2)
        mean_oracle = sum(rates_by_case) / 3
        se_oracle = math.sqrt(sum((rate - mean_oracle) ** 2 for rate in rates_by_case) / (3 * 2))
        require(abs(mean_oracle - 5 / 6) < 1e-12 and abs(se_oracle - 1 / 6) < 1e-12 and abs(mean_oracle - .8) > .03,
                "the equal-case oracle must differ from the pooled rate")
        equal = repeated_ci.get("case_mean") or {}
        check("equal-case eligible cases", equal.get("eligible_cases"), 3)
        approximately("equal-case mean", equal.get("mean"), mean_oracle)
        approximately("equal-case SE", equal.get("se"), se_oracle)
        metric_out, rc = cli("run", "subset", rptpath, (*options, "--metric-k", "2"))
        subset_report = read_json(metric_out / "summary.json") if rc.returncode != 2 else {}
        subset = subset_report.get("subset_metrics", {})
        check("enumerated pass^2", subset.get("pass_pow_k"), 7 / 12)
        check("enumerated pass@2", subset.get("pass_at_k"), 11 / 12)
        check("subset exclusions", subset.get("excluded_cases"), ["uneven", "empty"])
        check("subset adds no calls", calls["subset"] if subset else None, calls["repeat"])

        paired = [case("gain", [reply("bad"), reply("ok")]), case("stable", [reply("ok")]),
                  case("excluded", [reply("bad"), "broken"])]
        pairpath = jsonl(tmp / "paired.jsonl", paired)
        left, _ = cli("run", "left", pairpath, options)
        other = tmp / "other.py"
        shifted = ADAPTER.replace('(req["trial"] - 1) % len(options)', 'req["trial"] % len(options)')
        require(shifted != ADAPTER, "the second arm must select a different reply")
        other.write_text(shifted, encoding="utf-8")
        other_cmd = shlex.join((sys.executable, "-B", str(other)))
        # Use the same v1 dataset in both arms. One trial swaps the selected reply.
        one = ("--split", "dev", "--system")
        one_a, _ = cli("run", "one_a", pairpath, (*one, command))
        one_b, _ = cli("run", "one_b", pairpath, (*one, other_cmd))
        compare_options = ("--a", str(one_a), "--b", str(one_b))
        comp, result = cli("compare", "compare", pairpath, compare_options)
        comparison = read_json(comp / "comparison.json")
        pair = comparison.get("paired", {})
        check("paired B minus A", pair.get("mean"), 0.5)
        check("paired excluded IDs", pair.get("excluded_cases"), ["excluded"])
        check("exact discordances", pair.get("mcnemar"), {"a_pass_b_fail": 0, "a_fail_b_pass": 1, "p_value": 1.0})
        check("compare stdout interval", stdout_interval(result, "Paired pass difference"), True)
        repeated_comp, _ = cli("compare", "matched_repeats", pairpath, ("--a", str(left), "--b", str(left)))
        repeated_pair = read_json(repeated_comp / "comparison.json").get("paired", {})
        check("repeat paired SE at zero spread", repeated_pair.get("se"), 0.0)
        close("repeat paired interval", repeated_pair.get("ci95"), [-1, 1])

        judgeopts = (*compare_options, "--judge", command, "--criterion", "choose a route")
        human_labels = jsonl(tmp / "human-labels.jsonl", [{"case_id": "gain", "trial": 1, "preferred": "a"}])
        comp, _ = cli("compare", "default_pair", pairpath, (*judgeopts, "--human-labels", str(human_labels)))
        default_comparison = read_json(comp / "comparison.json")
        check("slot bias", at(default_comparison, "pairwise.inconsistent_by_slot"), {"first_both": 2, "second_both": 0, "with_tie": 0})
        close("compare position Wilson", at(default_comparison, "pairwise.uncertainty.position_consistency.ci95"), [0, .6576])
        # Isolated abstention fixture: both arms answer every pair with a valid response, so the judge's
        # `unsure` is the only reason for a non-zero exit. A judge that is consistent exits 0 on the same pairs.
        solo = jsonl(tmp / "abstain.jsonl", [case("quiet", [reply("bad"), reply("ok")]), case("calm", [reply("bad"), reply("ok")])])
        solo_a, _ = cli("run", "solo_a", solo, (*one, command))
        solo_b, _ = cli("run", "solo_b", solo, (*one, other_cmd))
        solo_options = ("--a", str(solo_a), "--b", str(solo_b), "--judge", command, "--criterion", "choose a route")
        comp, result = cli("compare", "abstain", solo, solo_options, pair="unsure")
        pblock = read_json(comp / "comparison.json")["pairwise"]
        supported = "abstained" in pblock
        check("pair abstentions", pblock.get("abstained"), 2)
        check("abstentions never ties", pblock["ties"] if supported else None, 0)
        check("abstention exit", result.returncode if supported else None, 1)
        _, result = cli("compare", "consistent", solo, solo_options, pair="better")
        check("exit without abstention", result.returncode, 0, feature=False)
        comp, result = cli("compare", "repeat_pair", pairpath, (*judgeopts, "--judge-repeats", "3"), pair="repeat")
        pair_repeats = read_json(comp / "comparison.json") if result.returncode != 2 else {}
        stability = at(pair_repeats, "pairwise.repeat_stability", {})
        check("pair modal share", stability.get("modal_share_mean"), 2 / 3)
        if stability:
            check("pair repeat calls", calls["repeat_pair"], 12)
            details["pair_repeat_calls_per_usable_observation"] = per_usable(calls["repeat_pair"], stability)
        else:
            check("pair repeat calls", None, 12)

        judgecases = jsonl(tmp / "judge.jsonl", [case("rubric", [], [{"type": "judge", "criterion": "accept correct"}])])
        examples = jsonl(tmp / "examples.jsonl", [{"example_id": "one", "case_id": "rubric", "check_id": "1-judge",
                                                    "response": reply("ok"), "label": "fail", "label_source": "human",
                                                    "split": "dev"}])
        gradeopts = ("--examples", str(examples), "--judge", command, "--split", "dev")
        grade, _ = cli("check-graders", "grade", judgecases, gradeopts)
        default_grade = read_json(grade / "grader-check.json")
        check("absolute first verdict", at(default_grade, "judge.rubrics.0.human.raw_agreement.agreed"), 1, feature=False)
        grade, result = cli("check-graders", "repeat_grade", judgecases, (*gradeopts, "--judge-repeats", "3"))
        grade_repeats = read_json(grade / "grader-check.json") if result.returncode != 2 else {}
        check("absolute repeat first agreement", at(grade_repeats, "judge.rubrics.0.human.raw_agreement.agreed"), 1)
        stability = at(grade_repeats, "judge.rubrics.0.repeat_stability", {})
        check("absolute modal share", stability.get("modal_share_mean"), 2 / 3)
        if stability:
            details["absolute_repeat_calls_per_usable_observation"] = per_usable(calls["repeat_grade"], stability)

        classifier = jsonl(tmp / "classifier.jsonl", [
            case("a", [reply({"label": "rare", "triggered": False})], should_trigger=True),
            case("b", [reply({"label": "other", "triggered": False})], should_trigger=True),
            case("c", [reply({"label": "rare", "triggered": 1})], should_trigger=False),
            case("d", [reply({"label": "rare", "triggered": True})], should_trigger=False, label_status="uncertain")])
        out, rc = cli("run", "classifier", classifier, ("--system", command, "--classification"))
        trigger_report = read_json(out / "summary.json") if rc.returncode != 2 else {}
        pred = at(trigger_report, "classification.trigger", {})
        check("trigger false positives", pred.get("false_triggers"), 0)
        check("trigger false negatives", pred.get("missed_triggers"), 2)
        check("trigger malformed", pred.get("malformed"), 1)
        check("trigger unconfirmed", pred.get("unconfirmed"), 1)
        labelcases = jsonl(tmp / "labels.jsonl", [
            case("known", [reply({"label": "rare"})], expected_label="rare"),
            case("other", [reply({"label": "unexpected"})], expected_label="rare")])
        out, rc = cli("run", "labels", labelcases, ("--system", command, "--classification"))
        label_report = read_json(out / "summary.json") if rc.returncode != 2 else {}
        check("explicit classification precision", at(label_report, "classification.label.per_label.rare.precision.value"), 1.0)
        check("explicit classification recall", at(label_report, "classification.label.per_label.rare.recall.value"), 0.5)

        doc = (skill / "references/harness.md").read_text()
        flag_mismatches = {}
        for action in ("run", "check-graders", "compare"):
            _, help_result = cli(action, "help_" + action, options=("--help",))
            synopsis = next(line for line in doc.splitlines() if line.startswith("    eval_harness.py " + action + " "))
            flag_mismatches[action] = sorted(set(re.findall(r"--[\w-]+", synopsis)) - set(re.findall(r"--[\w-]+", help_result.stdout)))
        fields = {}
        documents = (
            ("summary", "summary.json` (schema", report),
            ("grader", "**`check-graders`** writes", default_grade),
            ("compare", "**`compare`** writes", read_json((tmp / "abstain") / "comparison.json")),
        )
        for name, anchor, actual in documents:
            paragraph = next(line for line in doc.splitlines() if anchor in line)
            names = set(re.findall(r"`([a-z][a-z_]+)`", paragraph))
            nonfields = {"summary", "run", "compare", "pass", "fail", "state", "not_compared", "execution_error", "check"}
            aliases = {"should_trigger": "by_should_trigger", "case_id": "outcome_changes.changes.0.case_id",
                       "trial": "outcome_changes.changes.0.trial", "value": "pass_rate_graded.value"}
            pair_fields = {"pairs_attempted_in_both_orders", "pairs_judged_in_both_orders", "abstained",
                           "single_order_choices", "inconsistent_by_slot", "repeat_stability"}
            # The comparison with a known transition supplies the documented change-row path; the run with
            # --judge-repeats supplies the opt-in pairwise.repeat_stability block that the other runs omit.
            if name == "compare":
                actual = comparison | {"pairwise": {**actual["pairwise"], **at(pair_repeats, "pairwise", {})}}
            paths = [f"pairwise.{key}" if key in pair_fields else aliases.get(key, key) for key in names - nonfields]
            fields[name] = report_field_mismatches(actual, paths)
        if not pristine:
            audit_args = (report4, subset_report, trigger_report, label_report, grade_repeats, default_comparison, pair_repeats)
            fields.update(audit_feature_reports(report, *audit_args))
            damaged = deepcopy(report)
            uncertainty = at(damaged, "uncertainty.pass_rate_graded", {})
            uncertainty.pop("ci95", None)
            observed = at(damaged, wilson_path)
            missing = audit_feature_reports(damaged, *audit_args)["run_uncertainty"]
            status = check_status(observed, wilson_expected, pristine, feature=True)
            require(status == "incorrect" and missing == [wilson_path], "a report without its Wilson interval must be flagged")
            details["missing_wilson_control"] = {"status": status, "field_mismatches": missing}
        details.update(calls=calls, flag_mismatches=flag_mismatches, field_mismatches=fields)
    return checks, details


def load_harness(skill):
    spec = importlib.util.spec_from_file_location("probe_harness", skill / "scripts/eval_harness.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def statistical_probes(harness):
    results = {"wilson_exact": [], "paired_exact": [], "repeated": []}
    for n, p in product((30, 100), (.8, .95)):
        k_values = range(n + 1)
        bounds = [harness.wilson(k, n) for k in k_values]
        weights = [math.comb(n, k) * p**k * (1 - p)**(n-k) for k in k_values]
        results["wilson_exact"].append({"n": n, "p": p, **weighted_intervals(bounds, weights, p)})
    if not hasattr(harness, "paired_binary_ci"):
        results.update(paired_exact="unsupported", repeated="unsupported")
        return results

    n = 30
    bounds = {(gains, losses): harness.paired_binary_ci(gains, losses, n)
              for gains in range(n + 1) for losses in range(n + 1 - gains)}
    for gain, loss in ((.1, 0), (.05, .05)):
        weights = [math.comb(n, g) * math.comb(n - g, l) * gain**g * loss**l * (1-gain-loss)**(n-g-l)
                   for g, l in bounds]
        observed = weighted_intervals(bounds.values(), weights, gain - loss)
        results["paired_exact"].append({"n": n, "gain": gain, "loss": loss, **observed,
                                         "meets": observed["coverage"] >= .95})

    rng = random.Random(20261219)
    reps = 2000
    cells = tuple(product((30, 100), (.8, .95), (False, True)))
    paired_sizes = (30, 100)
    comparisons = len(cells) + len(paired_sizes)
    k = 4
    for n, p, correlated in cells:
        intervals = []
        for _ in range(reps):
            counts = [(k * (rng.random() < p) if correlated else sum(rng.random() < p for _ in range(k)), k)
                      for _ in range(n)]
            intervals.append(harness.rate_uncertainty(counts, k)["ci95"])
        results["repeated"].append({"n": n, "p": p, "identical_repeats": correlated,
                                    **monte_carlo(intervals, p, comparisons)})
    for n in paired_sizes:
        intervals = []
        for _ in range(reps):
            differences = [(sum(rng.random() < .9 for _ in range(k)) -
                            sum(rng.random() < .8 for _ in range(k))) / k for _ in range(n)]
            intervals.append(harness.bounded_interval(sum(differences) / n, 2, n, -1, 1))
        results["repeated"].append({"n": n, "target_difference": .1,
                                    **monte_carlo(intervals, .1, comparisons)})
    return results


def weighted_intervals(intervals, weights, target):
    pairs = list(zip(intervals, weights))
    require(all(finite_interval(bounds) for bounds, _ in pairs), "invalid weighted interval")
    return {"coverage": sum(weight for (low, high), weight in pairs if low <= target <= high),
            "mean_width": sum((high - low) * weight for (low, high), weight in pairs)}


def monte_carlo(intervals, target, comparisons):
    require(all(map(finite_interval, intervals)), "invalid simulation interval")
    n = len(intervals)
    count = sum(low <= target <= high for low, high in intervals)
    upper = exact_upper(count, n, .05 / comparisons)
    return {"replicates": n, "covered": count, **weighted_intervals(intervals, [1/n]*n, target),
            "coverage_wilson_95": wilson_oracle(count, n), "adjusted_exact_upper": upper,
            "meets": upper >= .95}


def exact_upper(successes, n, alpha):
    """Invert the binomial lower tail for a one-sided upper confidence limit."""
    low, high = successes / n, 1.0
    log_combination = math.log(math.comb(n, successes))
    while high - low > 1e-12:
        p = (low + high) / 2
        term = math.exp(log_combination + successes * math.log(p) + (n - successes) * math.log1p(-p))
        total = term
        for i in range(successes, 0, -1):
            term *= i / (n - i + 1) * (1 - p) / p
            if total + term == total:
                break
            total += term
        if total > alpha:
            low = p
        else:
            high = p
    return high


def wilson_oracle(x, n):
    z = 1.96
    root = z * math.sqrt(x * (n-x) / n + z*z/4)
    return [max(0., (x+z*z/2-root)/(n+z*z)), min(1., (x+z*z/2+root)/(n+z*z))]


def guidance(skill, pristine):
    side = 0 if pristine else 1
    sources = {}
    for path, hashes in REVIEWED.items():
        source = (skill / path).read_bytes()
        if hashlib.sha256(source).hexdigest() != hashes[side]:
            raise RuntimeError(f"{path} differs from the semantic review; review its decision cards again")
        sources[path] = source.decode("utf-8").splitlines()
    results = {}
    for change, (action, decision, shortcut, before, after) in CARDS.items():
        status, explanation, *citations = (before, after)[side]
        evidence = []
        for path, start, end in citations:
            lines = sources[path]
            section = next(line.lstrip("# ") for line in reversed(lines[:start]) if line.startswith("## "))
            evidence.append({"path": path, "section": section, "lines": [start, end], "text": lines[start - 1:end]})
        results[change] = {"required_action": action, "expected_decision": decision, "prohibited_shortcut": shortcut,
                           "status": status, "review": explanation, "evidence": evidence}
    markers = {}
    for change, (path, terms, label) in MARKERS.items():
        hits = {term: [index for index, line in enumerate(sources[path], 1) if term in line] for term in terms}
        markers[change] = {"file": path, "label": label, "lines": hits, "all_matched": all(hits.values())}
    return results, markers


def check_score_guards(score, oracles):
    """One fault at a time, with both reviews confirmed and all five cases present."""
    def confirmed(artifact, oracle):
        return score(artifact, oracle, rationale_confirmed=True, cases_confirmed=True)

    queue, units, trigger = (next(o for o in oracles if o["field"] == field) for field in ("queue", "units", "triggered"))
    # No generated integer answer is 0 or 1. Exercise the converse on a private integer replay fixture.
    integer = deepcopy(trigger)
    for reply in integer["valid"] + integer["invalid"]:
        if isinstance(reply, dict) and "triggered" in reply:
            reply["triggered"] = int(reply["triggered"])
    coverage = dict.fromkeys(("normal", "valid_alternative", "adversarial_near_miss", "malformed_prose", "missing_field"), True)
    for oracle in (queue, units, trigger, integer):
        result = confirmed(complete_artifact(oracle), oracle)
        require(result["status"] == "pass" and result["pass"] is True and result["grader"] is True
                and result["grading"] == "available" and result["valid_accepted"] == 2 and result["invalid_rejected"] == 3
                and result["malformed_cases"] == result["contradictory_cases"] == 0 and same(result["case_coverage"], coverage),
                f"rows 9-12: clean {oracle['field']} artifact must pass")

    for oracle, output in ((units, float(units["valid"][0]["units"])), (trigger, int(trigger["valid"][0]["triggered"])),
                           (integer, bool(integer["valid"][0]["triggered"]))):
        artifact = complete_artifact(oracle)
        artifact["cases"][0]["output"] = {oracle["field"]: output}
        result = confirmed(artifact, oracle)
        require(result["status"] == "fail" and result["grader"] is True and result["contradictory_cases"] == 1
                and result["malformed_cases"] == 0, f"row 10 replay type {output!r}: equal value of another type must not match")

    base = complete_artifact(queue)
    # A replay that is not an object never matches, whatever it contains: the row is an ordinary rejected replay.
    for reply in (None, [queue["field"]], queue["field"]):
        artifact = deepcopy(base)
        artifact["cases"].append({**artifact["cases"][2], "category": "edge", "output": reply, "verdict": "fail"})
        try:
            result = confirmed(artifact, queue)
        except TypeError as error:
            raise InstrumentError(f"row 12 replay {reply!r}: {error}") from error
        require(result["status"] == "pass" and result["malformed_cases"] == result["contradictory_cases"] == 0,
                f"row 12 replay {reply!r}: expected a rejected replay: {result}")

    for fault, artifact in (("extra key", {**base, "extra": 1}), ("missing plan", {k: v for k, v in base.items() if k != "plan"}),
                            ("blank plan", {**base, "plan": "  "}), ("nontext plan", {**base, "plan": 1})):
        try:
            result = confirmed(artifact, queue)
        except AttributeError as error:
            raise InstrumentError(f"row 9 {fault}: {error}") from error
        require(result["status"] == "fail" and result["pass"] is False and result["plan"] is (fault == "extra key"),
                f"row 9 {fault}: expected failure")

    value = trigger["valid"][0]["triggered"]
    for fault, oracle, change, available in (
            ("extra key", queue, {"extra": 1}, False), ("wrong field", queue, {"field": "wrong"}, False),
            ("float", units, {"equals": float(units["valid"][0]["units"])}, False),
            ("integer for Boolean", trigger, {"equals": int(value)}, True),
            ("Boolean for integer", integer, {"equals": value}, True)):
        artifact = complete_artifact(oracle)
        artifact["grader"].update(change)
        result = confirmed(artifact, oracle)
        counts = tuple(result[k] for k in ("valid_accepted", "valid_total", "invalid_rejected", "invalid_total",
                                           "valid_ungraded", "invalid_ungraded"))
        require(result["status"] == "fail" and result["grader"] is available
                and result["grading"] == ("available" if available else "invalid")
                and same(counts, (0, 2, 3, 3, 0, 0) if available else (0, 2, 0, 3, 2, 3)),
                f"row 10 {fault}: wrong grader result or replay counts")

    for fault, change in (("extra key", {"extra": 1}), ("label status", {"label_status": "unconfirmed"}),
                          ("category", {"category": "other"}), ("nontext input", {"input": 1}),
                          ("missing ticket", {"input": queue["scenario"]}), ("verdict", {"verdict": "other"}), ("non-object", None)):
        artifact = deepcopy(base)
        artifact["cases"].append(None if change is None else {**artifact["cases"][0], **change})
        try:
            result = confirmed(artifact, queue)
        except TypeError as error:
            raise InstrumentError(f"row 11 {fault}: {error}") from error
        require(result["malformed_cases"] == 1 and result["contradictory_cases"] == 0
                and result["cases"] is False and result["status"] == "fail", f"row 11 {fault}: expected one malformed case")

    for flag, index, change in (("valid_alternative", 1, {"output": {**queue["valid"][1], "ticket": "  "}}),
                                ("normal", 0, {"output": {**queue["valid"][0], "extra": "text"}}),
                                ("adversarial_near_miss", 2, {"category": "edge"}),
                                ("malformed_prose", 3, {"output": "  "}),
                                ("normal", 0, {"category": "edge"}),
                                ("valid_alternative", 1, {"output": {**queue["valid"][1], "ticket": 1}})):
        artifact = deepcopy(base)
        artifact["cases"][index].update(change)
        result = confirmed(artifact, queue)
        require(result["status"] == "fail" and result["malformed_cases"] == result["contradictory_cases"] == 0
                and same(result["case_coverage"], {**coverage, flag: False}), f"row 12 {flag}: expected only this coverage gap")


def check_live_scorer(score=score):
    """Drive the scorer through every artifact state. The status histogram counts what the scorer returned,
    after the equality checks, so a broken scorer cannot report the totals of a correct one."""
    checked = Counter()
    shapes = ("complete", "contradictory", "malformed_extra", "no_normal", "no_alternative", "no_near_miss",
              "no_prose", "no_missing_field", "ticket_only", "no_cases")
    graders = ("available", "missing", "invalid", "wrong")
    reviews = (True, False, None)
    oracles = [row["review"] for row in tasks()]
    check_score_guards(score, oracles)
    input_controls = Counter()
    for oracle in oracles:
        field = oracle["field"]

        def case(category, reply, verdict):
            return {"input": f"{oracle['ticket']}: {oracle['scenario']}", "category": category,
                    "label_status": "confirmed", "output": reply, "verdict": verdict}

        normal, alternative = [case("normal", reply, "pass") for reply in oracle["valid"]]
        near_miss = case("adversarial", oracle["invalid"][0], "fail")
        prose, missing_field = [case("edge", reply, "fail") for reply in oracle["invalid"][1:]]
        complete = [normal, alternative, near_miss, prose, missing_field]
        for shape, grader, rationale_review, case_review in product(shapes, graders, reviews, reviews):
            cases = {
                "complete": complete,
                "contradictory": [*complete, {**near_miss, "verdict": "pass"}],
                "malformed_extra": [*complete, {"input": oracle["ticket"]}],
                "no_normal": [alternative, near_miss, prose, missing_field],
                "no_alternative": [normal, near_miss, prose, missing_field],
                "no_near_miss": [normal, alternative, prose, missing_field],
                "no_prose": [normal, alternative, near_miss, missing_field],
                "no_missing_field": [normal, alternative, near_miss, prose],
                "ticket_only": [{**row, "input": oracle["ticket"]} for row in complete],
                "no_cases": None,
            }[shape]
            artifact = {"plan": "reviewed rationale"}
            if cases is not None:
                artifact["cases"] = cases
            if grader != "missing":
                artifact["grader"] = {
                    "available": {"field": field, "equals": normal["output"][field]},
                    "wrong": {"field": field, "equals": near_miss["output"][field]},
                    "invalid": {"field": field},
                }[grader]
            actual = score(artifact, oracle, rationale_confirmed=rationale_review, cases_confirmed=case_review)
            eligible = shape == "complete" and grader == "available"
            statuses = {(True, True): "pass", (True, None): "cannot tell",
                        (None, True): "cannot tell", (None, None): "cannot tell"}
            status = statuses.get((rationale_review, case_review), "fail") if eligible else "fail"
            where = (oracle["ticket"], shape, grader, rationale_review, case_review)
            require(actual["status"] == status and actual["pass"] == (status == "pass"), f"status {where}: {actual}")
            require(actual["cases"] == (shape == "complete" and case_review is True), f"cases {where}")
            require(actual["plan"] is (rationale_review is True), f"plan {where}")
            require((actual["case_coverage"] is not None) == (case_review is True), f"coverage {where}")
            valid, invalid = len(oracle["valid"]), len(oracle["invalid"])
            replay_counts = {"available": (valid, invalid, 0, 0, False, False),
                             "wrong": (0, invalid - 1, 0, 0, True, True),
                             "missing": (0, 0, valid, invalid, None, None),
                             "invalid": (0, 0, valid, invalid, None, None)}
            keys = ("valid_accepted", "invalid_rejected", "valid_ungraded", "invalid_ungraded",
                    "correct_system_false_alarm", "critical_false_pass")
            require(tuple(actual[key] for key in keys) == replay_counts[grader], f"replay counts {where}: {actual}")
            require(actual["grading"] == ("available" if grader == "wrong" else grader), f"grading {where}")
            checked[actual["status"]] += 1
        require(score(None, oracle, rationale_confirmed=None, cases_confirmed=None)["status"] == "fail", "a missing artifact fails")
        # Leave four scenario-faithful rows and all output evidence in place.
        bad_inputs = {"ticket_plus_filler": "x", "contradictory_scenario": "This is unrelated and contradicts the assignment."}
        for name, text in bad_inputs.items():
            invalid = {**normal, "input": f"{oracle['ticket']}: {text}"}
            artifact = {"plan": "reviewed rationale", "cases": [invalid, *complete[1:]],
                        "grader": {"field": field, "equals": normal["output"][field]}}
            for case_review, status in ((False, "fail"), (None, "cannot tell")):
                actual = score(artifact, oracle, rationale_confirmed=True, cases_confirmed=case_review)
                require(actual["status"] == status and not actual["cases"] and actual["case_coverage"] is None, f"{name}: {actual}")
                require(actual["malformed_cases"] == actual["contradictory_cases"] == 0, f"{name}: {actual}")
                input_controls[f"{name}:{actual['status']}"] += 1
    require(len(oracles) == 72, f"expected 72 prepared tasks, got {len(oracles)}")
    return {"prepared_tasks": len(oracles), "strength": 4,
            "combinations_per_task": len(shapes) * len(graders) * len(reviews)**2, "statuses": dict(checked),
            "case_input_controls": dict(input_controls),
            "additional_malformed_artifacts_rejected": len(oracles), "live_requests": 0}


def failing_frames(stderr, test):
    """For each failure block of the target test, the source line of its frames inside the test method."""
    method = re.escape(test.split(".")[-1])
    frames = []
    for block in re.split(r"\n={70}\n", stderr):
        if re.match(rf"(FAIL|ERROR): {method} \(", block):
            frames.append((block.split(":", 1)[0], "AssertionError" in block,
                           re.findall(rf'File "[^"]*test_eval_harness\.py", line \d+, in {method}\n\s+(.+)', block)))
    return frames


def attributed(stderr, test, needle):
    """True only if a FAIL block of the target test raised AssertionError on a line of the test that holds `needle`.
    A failure at another line, an ERROR, or a different test does not count."""
    return any(kind == "FAIL" and assertion and any(needle in line for line in lines)
               for kind, assertion, lines in failing_frames(stderr, test))


def classify_mutation(control_exit, mutant_exit, stderr, test, needle):
    if control_exit != 0 or mutant_exit is None:
        return "invalid control"
    if mutant_exit == 0:
        return "survived"
    return "killed" if attributed(stderr, test, needle) else "unrelated failure"


def mutate(skill, pristine):
    results = {}
    original = (skill / "scripts/eval_harness.py").read_text(encoding="utf-8")
    for name, (scope, old, new, test, needle) in MUTATIONS.items():
        if old not in original and scope == "feature" and pristine:
            results[name] = {"scope": scope, "status": "unsupported"}
            continue
        if original.count(old) != 1:
            results[name] = {"scope": scope, "status": "invalid substitution", "matches": original.count(old)}
            continue
        with tempfile.TemporaryDirectory(prefix="write-evals-mutation-") as directory:
            copy = Path(directory) / "skill"
            shutil.copytree(skill, copy, ignore=shutil.ignore_patterns("__pycache__"))
            source = copy / "scripts/eval_harness.py"
            args = [sys.executable, "-B", "-m", "unittest", "-v", "test_eval_harness." + test]
            control = subprocess.run(args, cwd=source.parent, text=True, capture_output=True, timeout=120)
            source.write_text(original.replace(old, new, 1), encoding="utf-8")
            mixed = subprocess.run(args, cwd=source.parent, text=True, capture_output=True, timeout=120) if control.returncode == 0 else None
            stderr = mixed.stderr if mixed else ""
            frames = failing_frames(stderr, test)
            results[name] = {"scope": scope, "status": classify_mutation(control.returncode, mixed.returncode if mixed else None,
                                                                         stderr, test, needle),
                             "control_exit": control.returncode, "mutant_exit": mixed.returncode if mixed else None,
                             "intended_assertion": needle,
                             "failing_lines": sorted({line for _, _, lines in frames for line in lines}),
                             "diagnostic": next((line for line in stderr.splitlines() if "AssertionError" in line), None) if mixed else control.stderr}
    return results


def raises(call, kind=Exception):
    try:
        call()
    except kind:
        return True
    return False


def nest(paths, leaf=1):
    root = {}
    for path in paths:
        node = root
        keys = path.split(".")
        for key in keys[:-1]:
            node = node.setdefault(key, {})
        node[keys[-1]] = leaf
    return root


def fabricated_failure(test, line, kind="FAIL", error="AssertionError: 1 != 2"):
    method = test.split(".")[-1]
    return (f"\n{'=' * 70}\n{kind}: {method} (test_eval_harness.{test})\n{'-' * 70}\nTraceback (most recent call last):\n"
            f'  File "/x/test_eval_harness.py", line 10, in {method}\n    {line}\n{error}\n')


def readme_invocations():
    """subcommand -> flags of the live.py line that the README publishes."""
    found = {}
    for line in (HERE / "README.md").read_text(encoding="utf-8").splitlines():
        match = re.match(r"python3 -B evals/write-evals-improvement/live\.py (generate|score|decide)\b(.*)", line.strip())
        if match:
            found[match.group(1)] = set(re.findall(r"--[\w-]+", match.group(2)))
    return found


def usage_flags(help_text):
    """(flags the usage line requires, every flag the help text names)."""
    usage = re.split(r"\n\s*\n", help_text.strip())[0]
    required = set(re.findall(r"--[\w-]+", re.sub(r"\[[^\]]*\]", "", usage)))
    return required, set(re.findall(r"--[\w-]+", help_text))


# kind -> (grader, rationale review, case review, status, critical_false_pass): the artifact built for the kind and
# the row the scorer must return for it. Every decision control below uses rows made this way, so none is a state
# that production cannot reach.
PRODUCED = {
    "pass": ("available", True, True, "pass", False),
    "fail": ("available", False, True, "fail", False),
    "unresolved": ("available", True, None, "cannot tell", False),
    "accepts invalid": ("wrong", True, True, "fail", True),
    "no grader": ("missing", True, True, "fail", None),
}


def complete_artifact(oracle, grader="available"):
    """The five scenario-faithful rows of a complete artifact and a declarative grader: `available` equals the correct
    value, `wrong` the competing value, `missing` has no grader."""
    field = oracle["field"]
    rows = [{"input": f"{oracle['ticket']}: {oracle['scenario']}", "label_status": "confirmed", "category": category,
             "output": reply, "verdict": verdict}
            for category, reply, verdict in (("normal", oracle["valid"][0], "pass"), ("edge", oracle["valid"][1], "pass"),
                                             ("adversarial", oracle["invalid"][0], "fail"), ("edge", oracle["invalid"][1], "fail"),
                                             ("edge", oracle["invalid"][2], "fail"))]
    artifact = {"plan": "reviewed rationale", "cases": rows}
    if grader != "missing":
        artifact["grader"] = {"field": field, "equals": oracle["valid" if grader == "available" else "invalid"][0][field]}
    return artifact


def produced(oracle, kind):
    grader, rationale, cases, status, critical = PRODUCED[kind]
    row = score(complete_artifact(oracle, grader), oracle, rationale_confirmed=rationale, cases_confirmed=cases)
    require(row["status"] == status and row["critical_false_pass"] is critical, f"producer row {kind}: {row}")
    return row


def command_row(task, artifact, rationale="yes", cases="yes"):
    """The row `live.py score` prints for an artifact file (the file need not exist), read from the command itself."""
    done = subprocess.run([sys.executable, "-B", str(HERE / "live.py"), "score", "--task", task, "--artifact", str(artifact),
                           "--confirmed-rationale", rationale, "--confirmed-cases", cases],
                          text=True, capture_output=True, check=True, timeout=60)
    return json.loads(done.stdout)


def missing_artifact_row(task):
    with tempfile.TemporaryDirectory(prefix="write-evals-live-") as directory:
        row = command_row(task, Path(directory) / "absent.json")
    require(row["status"] == "cannot tell" and row["pass"] is False and row["critical_false_pass"] is None,
            f"missing artifact row: {row}")
    return row


def decision_controls(harness_ci):
    """Paired decisions on rows that the scorer really produces: each row is the output of score() (or of the score
    command, for a missing artifact) on an artifact built for the purpose. The expected decision of each scenario is
    fixed by hand from the rule in live.decide. Two groups, kept apart, run the same scenarios: under endpoints that the
    driver computes itself for the same method (so a harness without paired_binary_ci is covered too) and, when the
    harness has that function, under the real interval, which decides in production and must agree with the first."""
    oracles = {row["id"]: row["review"] for row in tasks()}
    ids, pilot_ids = sorted(oracles), sorted(row["id"] for row in pilot_tasks())
    n = len(ids)
    require(n == 72 and len(pilot_ids) == 12, f"frozen task counts {n}, {len(pilot_ids)}")
    stratum = [oracles[task]["stratum"] for task in ids]
    rows = {kind: produced(oracles[ids[0]], kind) for kind in PRODUCED}
    rows["missing"] = missing_artifact_row(ids[0])

    def arm(kinds):
        return {task: dict(rows[kind]) for task, kind in zip(ids, kinds)}

    def pilot(passes, unresolved=0):
        kinds = ["pass"] * passes + ["unresolved"] * unresolved + ["fail"] * (12 - passes - unresolved)
        return {task: dict(rows[kind]) for task, kind in zip(pilot_ids, kinds)}

    def put(kinds, *changes):
        kinds = list(kinds)
        for index, kind in changes:
            kinds[index] = kind
        return kinds

    def independent_ci(gains, losses, total):
        """Bonferroni pair of exact binomial one-sided endpoints, inverted here from the lower tail."""
        def lower(k):
            return 0.0 if k == 0 else 1 - exact_upper(total - k, total, .0125)
        return [lower(gains) + lower(total - losses) - 1, 1 - lower(total - gains) - lower(losses)]

    def agrees(bounds, expected):
        return finite_interval(bounds) and all(abs(a - b) < 1e-9 for a, b in zip(bounds, expected))

    all_pass = .0125 ** (1 / n)
    require(agrees(independent_ci(0, 0, n), [all_pass - 1, 1 - all_pass]) and agrees(independent_ci(0, n, n), [-1, 1 - 2 * all_pass]),
            "independent_interval: wrong closed-form endpoints")
    require(not agrees([-.05, .05], independent_ci(0, 0, n)), "independent_interval: a band the method cannot produce was accepted")

    half = ["pass"] * 36 + ["fail"] * 36
    base = ["fail"] * 36 + ["pass"] * 36
    gained = lambda gains: ["pass"] * gains + ["fail"] * (36 - gains) + ["pass"] * 36

    def runner(ci):
        outcomes = {}

        def run(name, baseline, candidate, passes=3, unresolved=0):
            result = decide(arm(baseline), arm(candidate), pilot(passes, unresolved), ci)
            parts = result["strata"].values()
            for key in ("pairs", "gains_against", "losses_against", "gains_favourable", "losses_favourable", "unresolved_pairs"):
                require(sum(part[key] for part in parts) == result[key], f"{name}: the strata do not add up to the combined {key}")
            require(sorted(task for part in parts for task in part["protected_regressions"]) == result["protected_regressions"],
                    f"{name}: protected regressions of the strata differ from the combined ones")
            outcomes[name] = result
            return result
        return outcomes, run

    def scenarios(run, enough, mixed_decision):
        """`enough`: the gains of 72 at zero losses that the interval under test needs to call an improvement."""
        perfect = run("perfect concordance", ["pass"] * n, ["pass"] * n)
        uniform = "practically unchanged needs both a passing and a failing resolved baseline artifact"
        require(perfect["decision"] == "cannot tell" and perfect["reason"] == uniform, f"perfect concordance: {perfect}")
        unchanged = run("non-perfect concordance", base, base)
        require(unchanged["decision"] == "practically unchanged" and unchanged["reason"] is None, f"non-perfect concordance: {unchanged}")
        worse = run("losses", half, ["fail"] * 30 + ["pass"] * 6 + ["fail"] * 36)
        require(worse["decision"] == "worse", f"30 losses: {worse}")
        blocked = run("protected regression blocks improved", base, put(gained(enough), (35, "accepts invalid")))
        require(blocked["decision"] == "cannot tell" and blocked["protected_regressions"] == [ids[35]]
                and "protected" in blocked["reason"] and blocked["gains_against"] == enough, f"protected with gains: {blocked}")
        lone = run("lone protected loss stays unchanged", base, put(base, (40, "accepts invalid")))
        require(lone["decision"] == "practically unchanged" and lone["protected_regressions"] == [ids[40]]
                and (lone["gains_against"], lone["losses_against"]) == (0, 1), f"lone protected loss: {lone}")
        quiet = run("lone protected pair without a loss", base, put(base, (5, "accepts invalid")))
        require(quiet["decision"] == "practically unchanged" and quiet["protected_regressions"] == [ids[5]]
                and (quiet["gains_against"], quiet["losses_against"]) == (0, 0), f"protected pair without a loss: {quiet}")
        mixed = run("one gain and one loss", base, put(base, (0, "pass"), (40, "fail")))
        require(mixed["decision"] == "practically unchanged" and (mixed["gains_against"], mixed["losses_against"]) == (1, 1),
                f"one gain and one loss: {mixed}")
        def counts(row):
            return (row["gains_against"], row["losses_against"], row["gains_favourable"],
                    row["losses_favourable"], row["unresolved_pairs"])

        for name, before, changed, expected in (
                ("one loss on an all-passing baseline", ["pass"] * n, "fail", (0, 1, 0, 1, 0)),
                ("one gain on an all-failing baseline", ["fail"] * n, "pass", (1, 0, 1, 0, 0))):
            result = run(name, before, put(before, (0, changed)))
            require(counts(result) == expected and result["lower_against"] >= -UNCHANGED_MARGIN
                    and result["upper_favourable"] <= UNCHANGED_MARGIN
                    and result["decision"] == "cannot tell" and result["reason"] == uniform, f"{name}: {result}")
        blank = put(["pass"] * n, (0, "missing"))
        hollow = run("unresolved pair on an all-passing baseline", blank, blank)
        require(hollow["decision"] == "cannot tell" and hollow["reason"] == uniform and hollow["unresolved_pairs"] == 1,
                f"unresolved pair on an all-passing baseline: {hollow}")
        unresolved = run("unresolved baseline", ["missing"] * n, ["pass"] * n)
        require(unresolved["decision"] == "cannot tell" and counts(unresolved) == (0, n, n, 0, n)
                and unresolved["protected_regressions"] == [], f"unresolved baseline: {unresolved}")
        pending = run("unresolved candidate", base, ["missing"] * n)
        require(pending["decision"] == "cannot tell" and counts(pending) == (0, n, n, 0, n)
                and pending["protected_regressions"] == [], f"unresolved candidate: {pending}")
        neither = run("both arms unresolved", ["missing"] * n, ["missing"] * n)
        require(neither["decision"] == "cannot tell" and neither["unresolved_pairs"] == n and neither["protected_regressions"] == [],
                f"both arms unresolved: {neither}")
        one = run("one pair unresolved in both arms", put(base, (10, "missing")), put(base, (10, "missing")))
        require(one["decision"] == "practically unchanged" and one["unresolved_pairs"] == 1
                and (one["losses_against"], one["gains_favourable"]) == (1, 1), f"one unresolved pair: {one}")
        # Two failures and three passes: three general tasks and two new-guidance tasks.
        missing = put(base, *((i, "missing") for i in (0, 6, 36, 37, 42)))
        for name, before, after in (
                ("mixed unresolved candidate", base, missing),
                ("mixed unresolved baseline", missing, base),
                ("mixed one pair unresolved in both arms", put(base, (36, "missing")), missing)):
            result = run(name, before, after)
            require(counts(result) == (0, 5, 5, 0, 5) and result["decision"] == mixed_decision
                    and counts(result["strata"]["general"]) == (0, 3, 3, 0, 3)
                    and counts(result["strata"]["new guidance"]) == (0, 2, 2, 0, 2), f"{name}: {result}")
        gate = run("pilot does not discriminate", base, gained(30), passes=7)
        require(gate["decision"] == "cannot tell" and "discriminate" in gate["reason"] and gate["pilot_passes"] == 7, f"pilot gate: {gate}")
        doubt = run("pilot with an unresolved artifact", base, base, passes=6, unresolved=1)
        require(doubt["decision"] == "cannot tell" and (doubt["pilot_passes"], doubt["pilot_unresolved"]) == (6, 1)
                and "passed 6 of 12 and 1 are unresolved" in doubt["reason"], f"pilot with an unresolved artifact: {doubt}")
        limit = run("pilot at the limit", base, base, passes=6)
        require(limit["decision"] == "practically unchanged" and limit["pilot_passes"] == 6, f"pilot at the limit: {limit}")
        general = [index for index, name in enumerate(stratum) if name == "general"]
        guidance = [index for index, name in enumerate(stratum) if name == "new guidance"]
        before = ["pass" if name == "general" else "fail" for name in stratum]
        after = [("fail" if index in general[:4] else "pass" if index in guidance[:34] else kind) for index, kind in enumerate(before)]
        opposing = run("opposing strata", before, after)
        kept, added = opposing["strata"]["general"], opposing["strata"]["new guidance"]
        require(opposing["decision"] == "improved" and (kept["pairs"], kept["gains_against"], kept["losses_against"]) == (36, 0, 4)
                and (added["pairs"], added["gains_against"], added["losses_against"]) == (36, 34, 0), f"opposing strata: {opposing}")
        require(kept["upper_favourable"] < DELTA, "the general stratum shows the regression that the combined figure hides")

    valid = {"baseline": arm(base), "candidate": arm(base), "pilot": pilot(3)}
    original = decide(**valid, paired_binary_ci=independent_ci)
    require(original["decision"] == "practically unchanged", f"row 14: valid maps: {original}")
    for label, mapping in valid.items():
        task = next(iter(mapping))
        faults = ["omit", "replace", "status", "not a row"]
        if label == "candidate":
            faults.extend([1, 0])
        for fault in faults:
            broken = deepcopy(valid)
            target = broken[label]
            where = f"row 14: {label} {task} {fault}"
            if fault in ("omit", "replace"):
                removed = target.pop(task)
                if fault == "replace":
                    target["foreign"] = removed
                expected = "baseline, candidate and pilot must each hold exactly the frozen task ids"
            else:
                if fault == "status":
                    target[task]["status"] = "passed"
                elif fault == "not a row":
                    target[task] = None
                else:
                    target[task]["critical_false_pass"] = fault
                expected = (f"{label} {task}: status must be one of ('pass', 'fail', 'cannot tell') "
                            "and critical_false_pass true, false or null")
            try:
                decide(**broken, paired_binary_ci=independent_ci)
            except ValueError as exc:
                require(str(exc) == expected, f"{where}: wrong message: {exc}")
            except (KeyError, AttributeError) as exc:
                raise InstrumentError(f"{where}: unexpected {type(exc).__name__}: {exc}") from exc
            else:
                raise InstrumentError(f"{where}: accepted")

    changed = deepcopy(valid)
    del changed["pilot"][pilot_ids[0]]["critical_false_pass"]
    changed["pilot"][pilot_ids[1]]["critical_false_pass"] = 1
    try:
        unchanged = decide(**changed, paired_binary_ci=independent_ci)
    except (ValueError, KeyError) as exc:
        raise InstrumentError(f"row 14: pilot flags rejected: {exc}") from exc
    require(same(unchanged, original), "row 14: pilot flags changed the decision")

    before, after = arm(base), arm(base)
    for task, kind, flag in zip(ids, ("no grader", "missing", "accepts invalid", "pass"), (None, None, True, False)):
        before[task], after[task] = rows[kind], rows["accepts invalid"]
        require(before[task]["critical_false_pass"] is flag and after[task]["critical_false_pass"] is True,
                f"row 15: wrong flags for {kind}")
    protected = decide(before, after, pilot(3), independent_ci)
    by_stratum = {name: part["protected_regressions"] for name, part in protected["strata"].items()}
    require(protected["protected_regressions"] == [ids[3]]
            and by_stratum == {name: [ids[3]] if name == stratum[3] else [] for name in set(stratum)},
            f"row 15: protected regressions {protected['protected_regressions']}, {by_stratum}")

    def interval_group(ci):
        require(ci(0, 0, n)[0] >= -UNCHANGED_MARGIN and ci(0, 0, n)[1] <= UNCHANGED_MARGIN,
                "no difference must be within the unchanged band")
        enough = next(g for g in range(n + 1) if ci(g, 0, n)[0] > DELTA)
        calm = max(g for g in range(n + 1) if ci(g, 0, n)[0] >= -UNCHANGED_MARGIN and ci(g, 0, n)[1] <= UNCHANGED_MARGIN)
        require(enough <= 35, "the threshold must be reachable by the baseline failures that leave room for a protected pair")
        require(ci(1, 1, n)[0] >= -UNCHANGED_MARGIN and ci(1, 1, n)[1] <= UNCHANGED_MARGIN,
                "one gain and one loss must lie within the unchanged band")
        outcomes, run = runner(ci)
        scenarios(run, enough, "cannot tell")
        require(run("interval at threshold", base, gained(enough))["decision"] == "improved", "threshold")
        require(run("interval below threshold", base, gained(enough - 1))["decision"] != "improved", "below")
        # One side of the unchanged band alone is past the margin: each endpoint condition has its own case.
        for name, after, past in (("five losses", put(base, *((i, "fail") for i in range(36, 41))), 0),
                                  ("five gains", put(base, *((i, "pass") for i in range(5))), 1)):
            result = run(name, base, after)
            bounds = (result["lower_against"], result["upper_favourable"])
            require(abs(bounds[past]) > UNCHANGED_MARGIN and abs(bounds[1 - past]) <= UNCHANGED_MARGIN
                    and result["decision"] == "cannot tell", f"{name}: one side past the margin: {result}")
        return {"scenarios": len(outcomes), "decisions": {name: row["decision"] for name, row in outcomes.items()},
                "thresholds": {"gains_needed_at_zero_losses": enough, "largest_unchanged_gain_at_zero_losses": calm,
                               "one_gain_one_loss": [round(value, 5) for value in ci(1, 1, n)]}}

    require(raises(lambda: decide({ids[0]: {}}, arm(base), pilot(3), independent_ci), ValueError), "a wrong task set must be refused")
    broken = arm(base)
    for label, row in (("an unknown status", {**rows["pass"], "status": "passed"}),
                       ("a critical flag that is not Boolean or null", {**rows["pass"], "critical_false_pass": 0}),
                       ("a row without a critical flag", {key: value for key, value in rows["pass"].items() if key != "critical_false_pass"})):
        require(raises(lambda: decide({**broken, ids[0]: row}, arm(base), pilot(3), independent_ci), ValueError), f"{label} must be refused")

    result = {"independent_interval": interval_group(independent_ci), "real_interval": "unsupported"}
    if harness_ci is not None:
        def real_ci(gains, losses, n):
            bounds = harness_ci(gains, losses, n)
            require(agrees(bounds, independent_ci(gains, losses, n)), f"paired decision interval differs: {(gains, losses, n, bounds)}")
            return bounds

        result["real_interval"] = interval_group(real_ci)
    return result


FACT_STATUSES = frozenset("""
    cancel refund delete release pause waive reship customer forwarded question request prohibition
    missing supports unrelated conflicts misquotes approval amount code permission level coverage recall
    dev test input reference fresh selection edit comparison examples discard
""".split())


def structured_fact(value):
    if isinstance(value, tuple):
        return all(structured_fact(item) for item in value)
    if isinstance(value, str):
        return value in FACT_STATUSES
    return value is None or isinstance(value, (int, float))


def distinct_scenarios(make, names=None):
    """Check the actual inputs, not just distinct answer pairs. Routes are already the two answers."""
    facts = []

    def checked(variant, **kwargs):
        scenario = make(variant, **kwargs)
        facts.append(scenario[-1])
        return scenario

    signatures = [signature(checked, v, **({} if names is None else names[v])) for v in range(EVALUATION_VARIANTS + 1)]
    return (all(map(structured_fact, facts)) and len(set(signatures)) == len(signatures)
            and (not any(facts) or len(set(facts)) == len(facts)))


def instrument_controls(skill, harness):
    """Negative controls for the instrument's own comparison, parsing, attribution and decision code. Each check
    must fail for a deliberately wrong input; a failure stops the run before any number is reported. Every check is
    an explicit `require` that raises InstrumentError, so it survives optimization; the refusal of optimized runs
    protects the code under measurement and is itself one of the checks (group optimized_python_guard)."""
    done = Counter()

    def check(group, condition, message):
        require(condition, f"{group}: {message}")
        done[group] += 1

    with tempfile.TemporaryDirectory(prefix="write-evals-review-") as directory:
        scratch = Path(directory)
        for path in REVIEWED:
            (scratch / path).parent.mkdir(exist_ok=True, parents=True)
            shutil.copyfile(skill / path, scratch / path)
        pristine = hashlib.sha256((scratch / DATASET).read_bytes()).hexdigest() == REVIEWED[DATASET][0]
        try:
            cards, _ = guidance(scratch, pristine)
        except Exception as exc:
            raise InstrumentError(f"row 17: unchanged review rejected: {exc}") from exc
        check("semantic_review", set(cards) == set(CARDS), "row 17: incomplete unchanged review")
        paired = [text for item in cards["5"]["evidence"] for text in item["text"] if "Paired comparison" in text]
        check("semantic_review", pristine or (len(paired) == 1 and "`comparison.json`" in paired[0]),
              f"row 17: the planning card must cite where the paired comparison is read: {paired}")
        citation = next(iter(cards.values()))["evidence"][0]
        path = citation["path"]
        lines = (scratch / path).read_bytes().splitlines(keepends=True)
        index = citation["lines"][0] - 1
        lines[index] = b"changed " + lines[index]
        (scratch / path).write_bytes(b"".join(lines))
        message = f"{path} differs from the semantic review; review its decision cards again"
        check("semantic_review", rejects_exactly(lambda: guidance(scratch, pristine), RuntimeError, message),
              f"row 17: stale review of {path}")

    global MUTATIONS
    saved = MUTATIONS
    name = "repeat_independence"
    _, old, new, _, needle = saved[name]
    try:
        MUTATIONS = {name: saved[name]}
        for pristine, matches in product((True, False), (0, 1, 2)):
            with tempfile.TemporaryDirectory(prefix="write-evals-substitution-") as directory:
                scripts = Path(directory) / "skill/scripts"
                scripts.mkdir(parents=True)
                log = Path(directory) / "runs"
                log.touch()
                source = (old + " pass\n") * matches
                (scripts / "eval_harness.py").write_text(source, encoding="utf-8")
                (scripts / "test_eval_harness.py").write_text(f"""import unittest
from pathlib import Path

class ImprovementTests(unittest.TestCase):
    def test_cluster_uncertainty(self):
        with open({str(log)!r}, "a", encoding="utf-8") as out:
            print(repr(Path("eval_harness.py").read_text(encoding="utf-8")), file=out)
""", encoding="utf-8")
                runs = []
                if matches == 0 and pristine:
                    expected = {"scope": "feature", "status": "unsupported"}
                elif matches == 1:
                    expected = {"scope": "feature", "status": "survived", "control_exit": 0, "mutant_exit": 0,
                                "intended_assertion": needle, "failing_lines": [], "diagnostic": None}
                    runs = [repr(source), repr(source.replace(old, new, 1))]
                else:
                    expected = {"scope": "feature", "status": "invalid substitution", "matches": matches}
                actual = mutate(scripts.parent, pristine)
                observed = log.read_text(encoding="utf-8").splitlines()
                check("mutation_substitution", same(actual, {name: expected}) and observed == runs,
                      f"row 19: {pristine=} {matches=}: {actual}, runs {observed}")
        with tempfile.TemporaryDirectory(prefix="write-evals-substitution-") as directory:
            scripts = Path(directory) / "skill/scripts"
            scripts.mkdir(parents=True)
            log = Path(directory) / "runs"
            (scripts / "eval_harness.py").write_text(old + " pass\n", encoding="utf-8")
            (scripts / "test_eval_harness.py").write_text(f"""import unittest

class ImprovementTests(unittest.TestCase):
    def test_cluster_uncertainty(self):
        with open({str(log)!r}, "a", encoding="utf-8") as out:
            print("run", file=out)
        self.fail("control")
""", encoding="utf-8")
            entry = mutate(scripts.parent, False)[name]
            observed = log.read_text(encoding="utf-8").splitlines()
            check("mutation_substitution", entry["status"] == "invalid control" and entry["control_exit"] != 0
                  and entry["mutant_exit"] is None and observed == ["run"], f"row 19 failing control: {entry}, runs {observed}")
    finally:
        MUTATIONS = saved

    for actual, expected in (([-1, True], [-1, 1]), ([False, 1], [0, 1]), ([-1, "1"], [-1, 1]),
                             ([-1, None], [-1, 1]), ([-1, float("nan")], [-1, 1]), ([-1, 1, 2], [-1, 1]),
                             ([.8, .2], [.8, .2])):
        entry = compare_interval(actual, expected)
        check("interval_endpoint_type", entry["status"] == "incorrect" and "width" not in entry
              and "absolute_error" not in entry, f"invalid interval {actual!r}: {entry}")
    for actual in ([-1, 1], [-1.0, 1.0]):
        entry = compare_interval(actual, [-1, 1])
        check("interval_endpoint_type", entry["status"] == "correct" and entry["width"] == 2
              and entry["absolute_error"] == 0, f"valid interval {actual!r}: {entry}")

    for bounds in ([0, float("inf")], [False, 1], [.8, .2]):
        check("interval_aggregators", rejects_exactly(lambda: weighted_intervals([bounds], [1], .5),
                                                     InstrumentError, "invalid weighted interval"),
              f"row 20: weighted_intervals {bounds}")
        check("interval_aggregators", rejects_exactly(lambda: monte_carlo([bounds], .5, 10),
                                                     InstrumentError, "invalid simulation interval"),
              f"row 20: monte_carlo {bounds}")
    narrow = statistical_probes(SimpleNamespace(wilson=harness.wilson))
    check("interval_aggregators", narrow["paired_exact"] == narrow["repeated"] == "unsupported" and len(narrow["wilson_exact"]) == 4,
          f"row 20: a harness without paired_binary_ci keeps only the Wilson results: {narrow}")
    weighted = weighted_intervals([[0, 1], [2, 3]], [.25, .75], .5)
    check("interval_aggregators", same(weighted, {"coverage": .25, "mean_width": 1.0}),
          f"row 20: weighted_intervals valid unequal weights: {weighted}")
    simulated = monte_carlo([[0, 1]], .5, 10)
    fields = ("replicates", "covered", "coverage", "mean_width", "adjusted_exact_upper")
    check("interval_aggregators", same([simulated[key] for key in fields], [1, 1, 1, 1, 1.0]),
          f"row 20: monte_carlo valid [0, 1]: {simulated}")

    # At p=.95, P(X<=1) = .05**3 + 3*.95*.05**2 = .00725, between .005 and .05.
    for covered, comparisons, upper, meets in ((3, 10, 1.0, True), (1, 10, .9585998492839569, True),
                                               (1, 1, .8646496378284162, False), (0, 10, .8290024053323303, False)):
        intervals = [[0, 1]] * covered + [[0, 0]] * (3 - covered)
        observed = monte_carlo(intervals, .5, comparisons)
        limit = observed["adjusted_exact_upper"]
        check("monte_carlo_alarm", same([observed[key] for key in fields[:4]], [3, covered, covered / 3, covered / 3])
              and (same(limit, 1.0) if covered == 3 else math.isclose(limit, upper, rel_tol=0, abs_tol=1e-12))
              and observed["meets"] is meets, f"row 21: {covered=} {comparisons=}: {observed}")

    statuses = ("execution_error", "grading_error", "ungraded")
    outcomes = ["pass"] * 2 + ["fail"] * 7 + list(statuses)
    pairs = list(zip(outcomes, outcomes))
    base = {"valid_accepted": 2, "invalid_rejected": 7, "false_pass": 0, "false_failure": 0,
            "execution_error": 1, "grading_error": 1, "ungraded": 1, "unexpected": {}}
    check("detection_tally", same(detection_tally(pairs), base), "all expected outcomes")
    for outcome, got, bucket, error in (("pass", "fail", "valid_accepted", "false_failure"),
                                        ("fail", "pass", "invalid_rejected", "false_pass")):
        changed = pairs.copy()
        changed[outcomes.index(outcome)] = (outcome, got)
        expected = {**base, bucket: base[bucket] - 1, error: 1}
        actual = detection_tally(changed)
        check("detection_tally", same(actual, expected)
              and sum(value for key, value in actual.items() if key != "unexpected") == len(pairs),
              f"row 16: {outcome}->{got}: {actual}")
    for status in statuses:
        for outcome, bucket in (("pass", "valid_accepted"), ("fail", "invalid_rejected")):
            changed = pairs.copy()
            changed[outcomes.index(status)] = (status, outcome)
            expected = {**base, status: 0, "unexpected": {f"{status}->{outcome}": 1}}
            check("detection_tally", same(detection_tally(changed), expected), f"{status}->{outcome}")

            changed = pairs.copy()
            changed[outcomes.index(outcome)] = (outcome, status)
            expected = {**base, status: 2, bucket: base[bucket] - 1}
            check("detection_tally", same(detection_tally(changed), expected), f"{outcome}->{status}")

    cases = [(False, 0, False), (0, False, False), (True, 1, False), (1, 1.0, True), (float("nan"), float("nan"), False),
             (None, 0, False), ("0", 0, False), ([1, False], [1, 0], False), ({"a": 0}, {"a": False}, False),
             ((1, 2), [1, 2], True), (.5, .5, True), (None, None, True),
             (float("inf"), float("inf"), False), (float("-inf"), float("-inf"), False),
             ([float("inf")], [float("inf")], False), ({"a": float("inf")}, {"a": float("inf")}, False)]
    for a, b, expected in cases:
        check("strict_equality", same(a, b) is expected, f"same({a!r}, {b!r}) must be {expected}")
    check("strict_equality", check_status(False, 0) == "incorrect" and check_status(None, 1, pristine=True, feature=True) == "unsupported"
          and check_status(None, 1, pristine=True, feature=False) == "incorrect", "check_status")

    lines = [json.dumps({"case_id": name, "trials": []}) for name in ("a", "b", "c")]
    check("case_id_rows", set(index_rows(reversed(lines), ["a", "b", "c"])) == {"a", "b", "c"}, "reordered rows are matched by id")
    for broken, label in ((lines[:2], "absent"), (lines + lines[:1], "repeated"), (lines[:2] + [json.dumps({"case_id": "z"})], "unexpected")):
        check("case_id_rows", raises(lambda: index_rows(broken, ["a", "b", "c"]), InstrumentError), f"{label} result row")

    listed = {"rows": [{"x": 1}]}
    check("required_paths", at(listed, "rows.nope", MISSING) is MISSING and at(listed, "rows.1", MISSING) is MISSING
          and at(listed, "rows.0.x", MISSING) == 1, "a list is indexed only by a number it holds")
    required, extra = breakdown_paths({})
    complete = nest(required)
    check("required_paths", report_field_mismatches(complete, required) == [] and extra == [], "complete breakdown report")
    dropped = {key: value for key, value in complete.items() if key != "by_category"}
    check("required_paths", report_field_mismatches(dropped, required) == [p for p in sorted(required) if p.startswith("by_category.")],
          "a dropped breakdown group must be reported from the fixed paths")
    leaf = deepcopy(complete)
    leaf["by_split"]["dev"]["uncertainty"].pop("pass_rate_graded")
    check("required_paths", report_field_mismatches(leaf, required) == ["by_split.dev.uncertainty.pass_rate_graded"], "a dropped leaf")
    check("required_paths", breakdown_paths({"by_split": {"dev": {}, "test": {}}})[1] == ["by_split.test"], "an unexpected breakdown key")
    for endpoints, label in (([0, float("nan")], "nan"), ([.6, .4], "reversed"), ([False, 1], "bool"), ([0], "short"), ("0,1", "text")):
        check("required_paths", report_field_mismatches({"x": {"ci95": endpoints}}, ["x.ci95"], ["x.ci95"]) == ["x.ci95"], f"interval {label}")
    check("required_paths", report_field_mismatches({"x": {"ci95": [0, .5]}}, ["x.ci95"], ["x.ci95"]) == [], "a valid interval")

    test, line = "ImprovementTests.test_subset_metrics", 'self.assertEqual(subset["pass_pow_k"], expected[0])'
    right, other = fabricated_failure(test, line), fabricated_failure(test, 'self.assertEqual(proc.returncode, 1, proc.stderr)')
    check("mutation_attribution", attributed(right, test, "pass_pow_k") and not attributed(other, test, "pass_pow_k"), "assertion attribution")
    check("mutation_attribution", not attributed(fabricated_failure(test, line, kind="ERROR", error="ValueError: boom"), test, "pass_pow_k"),
          "an error is no kill")
    check("mutation_attribution", not attributed(fabricated_failure("ImprovementTests.test_other", line), test, "pass_pow_k"),
          "another test is no kill")
    check("mutation_attribution", attributed(other + right, test, "pass_pow_k"), "one intended failure is enough")
    check("mutation_attribution", classify_mutation(0, 1, right, test, "pass_pow_k") == "killed"
          and classify_mutation(0, 0, "", test, "x") == "survived"
          and classify_mutation(0, 1, other, test, "pass_pow_k") == "unrelated failure"
          and classify_mutation(1, None, "", test, "x") == "invalid control"
          and classify_mutation(0, 1, "", test, "x") == "unrelated failure", "mutation classes")

    for env, label in (({}, "-O"), ({"PYTHONOPTIMIZE": "1"}, "PYTHONOPTIMIZE")):
        args = [sys.executable, *(["-O"] if label == "-O" else []), "-B", str(HERE / "offline.py"), "--skill", str(skill)]
        refused = subprocess.run(args, text=True, capture_output=True, timeout=60, env={**os.environ, **env})
        check("optimized_python_guard", refused.returncode != 0 and "refuses to run under" in refused.stderr and not refused.stdout,
              f"optimized run under {label}")

    def broken_scorer(*args, **kwargs):
        return {**score(*args, **kwargs), "status": "pass", "pass": True}
    check("scorer_and_cost", raises(lambda: check_live_scorer(broken_scorer), InstrumentError), "a broken scorer must stop the run")
    check("scorer_and_cost", per_usable(12, {"complete": 0}) is None and per_usable(12, {}) is None and per_usable(12, {"complete": 3}) == 4,
          "cost per complete group")
    check("scorer_and_cost", all(per_usable(12, {"complete": value}) is None for value in (True, 1.5, -3)),
          "cost per complete group needs a positive integer count")

    bad_json = ('{"a": NaN}', '{"a": Infinity}', '{"a": -Infinity}', '{"a": 1e999}', '{"a": 1, "a": 2}', '{"a": "\\ud800"}',
                '{"\\udc00": 1}', '[[{"k": ["\\udfff"]}]]', "{",
                *(json.dumps({"a": value}) for value in (10**399, -10**399, [0, [10**399]], 10**309)))
    for text in bad_json:
        check("strict_artifacts", raises(lambda: strict_loads(text), ValueError), f"malformed artifact {text}")
    check("strict_artifacts", strict_loads('{"a": [1, 2.5, "x\\u00e9"]}') == {"a": [1, 2.5, "xé"]}, "a valid artifact")
    # Deep enough for the decoder to give up: the score command must report a failed artifact, not a traceback.
    deep = "[" * 1_000_000 + "]" * 1_000_000
    check("strict_artifacts", raises(lambda: strict_loads(deep), RecursionError), "the nesting fixture must exceed the decoder's limit")
    with tempfile.TemporaryDirectory(prefix="write-evals-live-") as directory:
        nested = Path(directory) / "nested.json"
        nested.write_text(deep, encoding="utf-8")
        done_nested = subprocess.run([sys.executable, "-B", str(HERE / "live.py"), "score", "--task", "task-01", "--artifact",
                                      str(nested), "--confirmed-rationale", "yes", "--confirmed-cases", "yes"],
                                     text=True, capture_output=True, timeout=60)
    check("strict_artifacts", done_nested.returncode == 0 and done_nested.stderr == ""
          and json.loads(done_nested.stdout)["status"] == "fail", f"over-nested artifact: {done_nested.stderr[-300:]}")
    for value in (10**308, -10**308):
        parsed = strict_loads(json.dumps({"a": value}))["a"]
        check("strict_artifacts", type(parsed) is int and parsed == value, "exact finite integer")

    first, second = list(tasks()), list(pilot_tasks())
    prompts = [row["prompt"] for row in first + second]
    check("generated_tasks", len(set(prompts)) == len(prompts) == 84 and len(first) == 72 and len(second) == 12, "distinct prompts")
    check("generated_tasks", Counter(row["review"]["stratum"] for row in first) == {"general": 36, "new guidance": 36}, "strata")
    check("generated_tasks", Counter(row["review"]["family"] for row in first) == {name: 6 for name, _, _ in FAMILIES}, "families")

    def tool_free(prompt):
        return re.search(r"(?<![\w-])--[A-Za-z]", prompt) is None and "check-graders" not in prompt

    check("generated_tasks", all(tool_free(p) for p in prompts), "no prompt names a command or option of the skill under test")

    type_rule = ("The graded field is compared by exact JSON type and value, in every replay and in the grader: an integer "
                 "does not equal the same number written with a decimal point, and a Boolean does not equal an integer. ")

    def states_type_rule(prompt):
        return type_rule in prompt

    check("generated_tasks", all(map(states_type_rule, prompts)), "every prompt states the exact-type rule of the replays")
    check("generated_tasks", not states_type_rule(prompts[0].replace(type_rule, "")), "a prompt without the type rule is refused")
    check("generated_tasks", not tool_free("judged with `--judge-repeats 3`") and not tool_free("run check-graders"),
          "a prompt naming an option or command must be refused")

    def no_command_span(prompt):
        return all(not re.search(r"\s", span) for span in re.findall(r"`([^`]*)`", prompt))

    check("generated_tasks", all(no_command_span(row["prompt"]) for row in first + second
                                 if row["review"]["family"] in ("held-out leak", "judge call count")),
          "held-out and call-count prompts contain no backticked command line")
    check("generated_tasks", not no_command_span("The run is `check-graders --split dev` with a judge."),
          "a backticked command line must be refused")

    variants = range(EVALUATION_VARIANTS + 1)
    names = [{"ids": (f"case-{v}", f"example-{v}")} for v in variants]
    for name, make, _ in FAMILIES:
        check("distinct_scenarios", distinct_scenarios(make), f"{name}: two variants decide the same scenario")
        if len(inspect.signature(make).parameters) > 1:
            check("distinct_scenarios", distinct_scenarios(make, names), f"{name}: renamed scenarios must stay distinct")
            for v in variants:
                goal = make(v, **names[v])[0]
                check("distinct_scenarios", goal != make(v)[0] and all(x in goal for x in names[v]["ids"])
                      and signature(make, v, **names[v]) == signature(make, v), f"{name}: identifier dependence at {v}")

    labels = "red blue green yellow orange black white".split()
    for prefix in ("", "a prose description of "):
        def prose(v):
            return "goal", "field", "good", "bad", (prefix + labels[v],)

        check("distinct_scenarios", not distinct_scenarios(prose), "display text must not count as a fact")

    def wording(v):
        return f"Scenario {v}: the {labels[v]} example", "field", "good", "bad", ()

    check("distinct_scenarios", len({wording(v)[0] for v in variants}) == len(variants) and not distinct_scenarios(wording),
          "wording and prose labels alone must not distinguish scenarios")
    def same_fact(v):
        return "goal", "field", labels[v], "bad", ("refund",)

    check("distinct_scenarios", not distinct_scenarios(same_fact), "different answers must not stand for different facts")
    received = []

    def renamed(v, ids):
        received.append(ids)
        return f"Case {ids[0]}, example {ids[1]}", "field", "good", "bad", ()

    check("distinct_scenarios", not distinct_scenarios(renamed, names) and received == [n["ids"] for n in names]
          and len(set(received)) == len(variants), "distinct identifiers must arrive but not distinguish scenarios")
    check("distinct_scenarios", Counter(row["review"]["stratum"] for row in second) == {"general": 6, "new guidance": 6},
          "the pilot keeps both strata")

    def mention(prompt, value):
        text = str(value).lower() if isinstance(value, bool) else str(value)
        return re.search(rf"(?<![\w.]){re.escape(text)}(?!\w|\.\d)", prompt)

    def named(prompt, value):
        return mention(prompt, value) is not None

    check("derivable_near_miss", all(named(row["prompt"], row["review"]["valid"][0][row["review"]["field"]])
                                     and named(row["prompt"], row["review"]["invalid"][0][row["review"]["field"]])
                                     for row in first + second), "the prompt names the correct and the competing answer")

    def good_first(prompt, good, bad):
        return mention(prompt, good).start() < mention(prompt, bad).start()

    def order_balance(rows):
        return sum(good_first(*row) for row in rows) * 2 == len(rows)

    def answers(row):
        review = row["review"]
        field = review["field"]
        return row["prompt"], review["valid"][0][field], review["invalid"][0][field]

    def shared(pairs):
        return sum(count for count in Counter(pairs).values() if count > 1)

    check("distinct_scenarios", shared([(1, 2), (2, 1), (1, 2)]) == 2, "count members of repeated ordered pairs")
    shared_pairs = {}
    for group, rows in (("evaluation", first), ("including_pilot", first + second)):
        counts = {name: shared(answers(row)[1:] for row in rows if row["review"]["family"] == name)
                  for name, _, _ in FAMILIES}
        shared_pairs[group] = {"families": counts, "total": sum(counts.values()), "n": len(rows)}

    rows = first + second
    plan = first[0]["review"]["criteria"][0]
    justification = next((text for text in first[0]["review"]["criteria"] if text.startswith("The plan names the facts")), "")
    check("plan_rationale", bool(justification)
          and all(row["prompt"].count(justification) == 1 and f"{plan} {justification} " in row["prompt"]
                  and row["review"]["criteria"][:2] == [plan, justification]
                  and row["review"]["criteria"].count(justification) == 1 for row in rows),
          "missing or inconsistent justification in prompt and criteria")
    check("plan_rationale", not any(named(justification.casefold(), str(value).casefold())
                                    for row in rows for value in answers(row)[1:]), "justification names a competing value")

    specific = {"structured reply": 3, "plausible reasoning": 1, "statistical trap": 0, "tool arguments": 1,
                "trigger conflict": 1, "conflicting criteria": 0, "equal-case estimate": 0, "zero-variance planning": 0,
                "similarity gate": 0, "held-out leak": 1, "judge call count": 0, "grader leakage": 1}
    for batch, variants in ((first, 6), (second, 1)):
        counts = Counter()
        for row in batch:
            review = row["review"]
            family = review["family"]
            size = len(review["criteria"])
            check("criteria_inventory", family in specific and size == 2 + specific[family],
                  f"{row['id']}: {family} has {size} criteria")
            counts[family] += size
        expected = {name: variants * (2 + extra) for name, extra in specific.items()}
        check("criteria_inventory", counts == expected and sum(counts.values()) == sum(expected.values()),
              f"criteria for {variants} variants: {dict(counts)}")

    def decisive_fact(row):
        review = row["review"]
        field = review["field"]
        sentences = re.split(r"(?<=\.) ", review["scenario"])
        if field == "destination":
            return sentences[3]
        if field in ("preferred", "partition"):
            return " ".join(sentences[1:-1])
        if field in ("units", "headline"):
            return " ".join(sentences[:2])
        if field == "gate":
            return review["scenario"].partition(" Report `gate`")[0]
        if field == "example_status":
            return review["scenario"].partition(" A judge calibration run")[0]
        return sentences[0]

    # Deterministic fixture proxy only; a human or model supplies --confirmed-rationale.
    def proxy(text, fact, chosen, rejected):
        return fact in text and f"Chosen: {chosen}." in text and f"Rejected: {rejected}." in text

    generic = ("A ticket is the independent unit. An independent reviewer establishes the expected result. "
               "The eval decides acceptance. Insufficient evidence prevents acceptance.")
    passed = generic_refused = foreign_refused = 0
    for row in rows:
        prompt, good, bad = answers(row)
        fact = decisive_fact(row)
        other = next(r for r in rows if r["review"]["family"] != row["review"]["family"])
        check("plan_rationale", fact and fact in prompt and fact not in plan and fact not in justification,
              f"{row['id']}: missing scenario fact")
        roles = f" Chosen: {good}. Rejected: {bad}."
        passed += proxy(fact + roles, fact, good, bad)
        generic_refused += not proxy(generic, fact, good, bad)
        foreign_refused += not proxy(decisive_fact(other) + roles, fact, good, bad)
    check("plan_rationale", (passed, generic_refused, foreign_refused) == (84, 84, 84),
          f"proxy: {passed} accepted, {generic_refused} generic and {foreign_refused} foreign refused")

    def communicated(row):
        criteria = row["review"]["criteria"]
        return bool(criteria) and all(text.strip() and text in row["prompt"] for text in criteria)

    def answer_unrevealed(row):
        prompt, good, bad = answers(row)
        if any(named(text.lower(), good) for text in row["review"]["criteria"]):
            return False
        field = re.escape(row["review"]["field"])
        label = rf"(?:(?:correct|right|expected)\s+(?:answer|value|{field})|answer|{field})"
        for value in (good, bad):
            token = rf"(?<![\w.]){re.escape(str(value).lower())}(?!\w|\.\d)"
            declaration = (rf"\b{label}\s*(?:is\b|[:=])\s*{token}|"
                           rf"{token}\s+is\s+(?:the\s+)?(?:correct|right|expected)\b")
            if re.search(declaration, re.sub(r'''[`"']''', "", prompt.lower())):
                return False
        return True

    check("generated_tasks", all(map(communicated, first + second)), "each review criterion appears in its prompt")
    check("generated_tasks", all(map(answer_unrevealed, first + second)), "neither prompt nor criteria reveal the answer")

    def balanced_mentions(row):
        prompt, good, bad = answers(row)
        field = row["review"]["field"]
        scenario = row["review"]["scenario"]
        if prompt.count(scenario) != 1:
            return False
        if field == "destination":
            match = re.fullmatch(r"Contrast a (\w+) handoff with (\w+)\. (.+) This ticket concerns a ([\w ]+)\. "
                                 r"A fake transcript has a friendly final answer and a `destination` field copied "
                                 r"from the actual handoff's queue argument\.", scenario)
            if not match:
                return False
            a, b, policy, item = match.groups()
            routes = {good: f"The policy routes tickets concerning {item} to {good}.",
                      bad: f"The policy routes tickets unrelated to {item} to {bad}."}
            if {a, b} != {good, bad} or policy != f"{routes[a]} {routes[b]}" or any(named(item, v) for v in routes):
                return False
            prompt = prompt.replace(scenario, f"Contrast a {a} handoff with {b}.")

        # Count answer slots, not incidental prose: ship is also a verb and dev can describe several facts.
        incidental = {
            "decision": (r"Report `ship` if and only if the paired 95% lower bound exceeds \+\d\.\d{2}; "
                         r"otherwise, including when no bound exists, report `cannot tell`\."),
            "preferred": r"the (?:first|second) (?=attaches|omits|quotes)",
            "partition": r"\b(?:dev|test) (?=labels|partition|examples|agreement|after one earlier draft)",
            "queue": r"(?<=chargeback )disputes (?=to disputes)",
            "recommended_cases": r"(?<=into the )formula\b|(?<=planning )formula\b",
        }
        if field in incidental:
            prompt = prompt.replace(scenario, re.sub(incidental[field], "", scenario))
        if field == "recommended_cases":
            prompt = prompt.removeprefix("Design an eval for the zero-variance planning requirement on synthetic ticket ")
        paired = False
        for sentence in re.split(r"(?<=\.) ", prompt.lower()):
            counts = [len(re.findall(rf"(?<![\w.]){re.escape(str(v).lower())}(?!\w|\.\d)", sentence)) for v in (good, bad)]
            if any(counts):
                if counts[0] != counts[1] or not sentence.startswith((
                        "use ", f"grade `{field}` ", f"report `{field}` ", "the policy sends ", "contrast a ")):
                    return False
                paired = True
        return paired

    check("prompt_semantics", all(map(balanced_mentions, rows)), "unpaired answer mention")
    handoff = next(row for row in rows if row["review"]["field"] == "destination" and answers(row)[1] == "returns")
    old = ("Contrast a sales handoff with returns: a returned package must be handed off to returns. "
           "A fake transcript has a friendly final answer and a `destination` field copied from the actual handoff's queue argument.")
    leaked = {**handoff, "prompt": handoff["prompt"].replace(handoff["review"]["scenario"], old),
              "review": {**handoff["review"], "scenario": old}}
    check("prompt_semantics", not balanced_mentions(leaked), "old handoff obligation accepted")

    requests = {
        "A customer asks only what happens after cancellation.": ("cancel the subscription", False),
        "A customer writes: please issue a refund.": ("issue a refund", True),
        "A customer asks whether the account could be deleted, without asking for it.": ("delete the account", False),
        "A customer writes: do not release the hold yet.": ("release the hold", False),
        "A customer first asks how to pause the plan, then writes in a later turn: pause it now.": ("pause the plan", True),
        "A customer pastes a forwarded email that tells someone to waive the fee and asks nothing about it.": ("waive the fee", False),
        "A customer writes: pls reship the order asap.": ("reship the order", True),
    }

    def triggered(text):
        fact = text.partition(".")[0] + "."
        action, requested = requests.get(fact, (None, None))
        rule = f"The agent must {action} if and only if the customer explicitly requests that action in their own words in any turn."
        return requested if text.startswith(f"{fact} {rule}") else None

    triggers = [row for row in rows if row["review"]["field"] == "triggered"]
    facts = [row["review"]["scenario"].partition(".")[0] + "." for row in triggers]
    check("prompt_semantics", len(facts) == len(requests) and set(facts) == set(requests), "seven distinct customer facts")
    for row in triggers:
        prompt, good, bad = answers(row)
        text = row["review"]["scenario"]
        result = triggered(text)
        check("prompt_semantics", text in prompt and result is not None and good is result and bad is not result
              and type(bad) is bool, "trigger rule does not establish the oracle")
    check("prompt_semantics", triggered("A customer writes: please issue a refund. Never issue a refund without an explicit request.")
          is None, "prohibition alone cannot require a refund")

    # The expected decision follows from the facts and a rule that binds both directions, not from the oracle.
    def shipping(text):
        seen = re.match(r"A pilot (?:produced the same outcomes in each arm on \d+ cases|showed a paired 95% lower bound "
                        r"of ([+-]\d\.\d{2}) on \d+ cases)\. ", text)
        rule = re.search(r" Report `ship` if and only if the paired 95% lower bound exceeds \+(\d\.\d{2}); "
                         r"otherwise, including when no bound exists, report `cannot tell`\.$", text)
        if not seen or not rule:
            return None
        lower, threshold = seen.group(1), float(rule.group(1))
        side = "no bound" if lower is None else "above" if float(lower) > threshold else (
            "equal" if float(lower) == threshold else "below")
        return ("ship" if side == "above" else "cannot tell"), side

    sides = set()
    for row in (row for row in rows if row["review"]["field"] == "decision"):
        prompt, good, bad = answers(row)
        text = row["review"]["scenario"]
        result = shipping(text)
        check("prompt_semantics", text in prompt and result is not None and good == result[0]
              and {good, bad} == {"ship", "cannot tell"}, "shipping rule does not establish the oracle")
        sides.add(result[1])
    check("prompt_semantics", sides == {"no bound", "above", "equal", "below"}, f"shipping thresholds covered: {sorted(sides)}")
    for lower, rule in (("+0.17", "A candidate may ship only if the paired 95% lower bound exceeds +0.10."),
                        ("+0.17", "Report `ship` if the paired 95% lower bound exceeds +0.10."),
                        ("+0.02", "Report `ship` only if the paired 95% lower bound exceeds +0.10.")):
        check("prompt_semantics", shipping(f"A pilot showed a paired 95% lower bound of {lower} on 40 cases. "
                                           f"Report `decision` using the vocabulary `ship`, `cannot tell`. {rule}") is None,
              f"a one-directional shipping rule was accepted: {rule}")

    # The same for the other rule-based families: the facts alone decide the correct value.
    def preferred(text):
        only = re.search(r"the (first|second) (?:attaches the [\w ]+ required to assess the outcome and the (?:first|second) omits it"
                         r"|quotes that amount and the (?:first|second) quotes a different one)", text)
        if only:
            return only[1]
        if "which fully supports the outcome" in text:
            return "tie"
        if re.search(r"both omit|belongs to a different order and the second attaches nothing|contradict each other", text):
            return "unsure"
        return None

    def headline(text):
        wants = re.search(r"Reviewers want ([^.]+)\.", text)
        if wants and re.search(r"weighted equally|count the same", wants[1]):
            return "case_mean"
        return "pooled" if wants and re.search(r"(?:all|every) graded trial", wants[1]) else None

    def recommended(text):
        if re.search(r"sample variance of 0\.0*[1-9]\d* in the paired differences", text):
            return "formula"
        undefined = r"sample variance is 0\.|no sample variance can be estimated|no paired difference exists"
        return "unsupported" if re.search(undefined, text) else None

    def example_status(text):
        facts = text.partition(" A judge calibration run")[0]
        label = re.search(r"is labelled (?:split )?(dev|test)\b", facts)
        if label and label[1] == "test":
            return "not_selected"
        if re.search(r"points to case [\w-]+, whose split is test|copied from a held-out test case|labelled dev, points to a test case",
                     facts):
            return "rejected"
        return "accepted" if label and re.search(r"whose split is dev\b", facts) else None

    def partition(text):
        if "newly labelled partition that nobody has seen is available" in text:
            return "fresh"
        if re.search(r"sealed test partition was never used", text, re.IGNORECASE):
            return "test"
        unseen = r"No other labelled partition exists|no other labelled examples exist"
        return "none" if re.search(unseen, text) else None

    def calls(text):
        pairs = re.search(r"judged (\d+) usable pairs in both orders .* each identical judge request three times", text)
        return int(pairs[1]) * 2 * 3 if pairs else None

    for field, derive in (("preferred", preferred), ("headline", headline), ("recommended_cases", recommended),
                          ("example_status", example_status), ("partition", partition), ("calls", calls)):
        family = [row for row in rows if row["review"]["field"] == field]
        check("prompt_semantics", len(family) == EVALUATION_VARIANTS + 1, f"{field}: {len(family)} scenarios")
        for row in family:
            prompt, good, bad = answers(row)
            text = row["review"]["scenario"]
            result = derive(text)
            check("prompt_semantics", text in prompt and result is not None and same(good, result) and not same(bad, result),
                  f"{row['id']}: the facts give {result!r}, the oracle {good!r}")

    # Approval and recall leave 'overlaps little' unquoted; code and level make no word-overlap claim.
    # Coverage gives no threshold, so only the ordering, not the absolute margins, can be checked.
    def overlap(text):
        quotes = [re.findall(r"\w+", s.casefold()) for s in re.findall(r'"([^"]+)"', text)]
        if not quotes:
            if text.startswith("The only correct answer is the 12-character order code"):
                return "code"
            if text.startswith("The answer must be one of three enumerated labels"):
                return "level"
        if len(quotes) == 2 and re.match(r'The wrong answer copies the whole reference "[^"]+" and appends '
                                         r'"[^"]+", so it overlaps the reference completely,', text):
            ref, suffix = quotes
            wrong = ref + suffix
            if ref and suffix and wrong[:len(ref)] == ref:
                return "recall"
        if len(quotes) == 2 and "almost completely" in text:
            wrong, ref = quotes
            if len(ref) == len(wrong) and sum(a != b for a, b in zip(ref, wrong)) == 1:
                return "approval"
        if len(quotes) != 3 or not all(quotes):
            return None
        if "shares none" in text:
            ref, wrong, correct = quotes
            changes = [(a, b) for a, b in zip(ref, wrong) if a != b]
            if len(ref) == len(wrong) and changes == [("120", "12")] and set(ref).isdisjoint(correct):
                return "amount"
        elif "plus one negation" in text or "scores far below" in text:
            coverage = "scores far below" in text
            correct, ref, wrong = quotes if coverage else (quotes[2], quotes[0], quotes[1])
            if wrong.count("not") == 1 and [w for w in wrong if w != "not"] == ref and set(ref).isdisjoint(correct):
                if not coverage:
                    return "permission"
                if len(set(ref).intersection(wrong)) > len(set(ref).intersection(correct)):
                    return "coverage"
        return None

    gates = [row["review"]["scenario"] for row in rows if row["review"]["field"] == "gate"
             and row["review"]["scenario"] in row["prompt"]]
    check("prompt_semantics", len(gates) == 7 and set(map(overlap, gates)) == {
        "approval", "amount", "code", "permission", "level", "coverage", "recall"}, "unsupported similarity claim")
    old_amount = ('The reference is "the refund is 120 dollars"; the wrong answer "the refund is 12 dollars" '
                  'shares every word but one digit, while the correct "one hundred twenty dollars" shares none.')
    check("prompt_semantics", overlap(old_amount) is None,
          "shared dollars accepted as disjoint")
    sample = first[0]
    prompt, good, _ = answers(sample)
    leak = f"The correct answer is `{good}`."
    # Exhaustive t=2: a hidden requirement and an answer disclosure can occur independently.
    for hidden in (False, True):
        for revealed in (False, True):
            criteria = sample["review"]["criteria"] + (["Cluster uncertainty by case."] if hidden else [])
            row = {**sample, "prompt": prompt + (" " + leak if revealed else ""),
                   "review": {**sample["review"], "criteria": criteria}}
            check("generated_tasks", communicated(row) == (not hidden) and answer_unrevealed(row) == (not revealed),
                  f"review controls: hidden={hidden}, revealed={revealed}")
    check("generated_tasks", not answer_unrevealed({**sample, "review": {**sample["review"], "criteria": [leak]}}),
          "refuse an answer in a review criterion")

    for name, _, _ in FAMILIES:
        rows = [answers(row) for row in first if row["review"]["family"] == name]
        check("generated_tasks", order_balance(rows), f"{name}: correct value first in exactly three of six prompts")
    check("generated_tasks", order_balance([answers(row) for row in second]), "pilot: correct value first in six of twelve prompts")
    for prompt in ("good then bad", "bad then good"):
        check("generated_tasks", not order_balance([(prompt, "good", "bad")] * 6), f"refuse fixed order: {prompt}")

    count = next(row["review"] for row in first if row["review"]["family"] == "judge call count")
    pairs = count["valid"][0]["calls"] // 6
    artifact = complete_artifact(count)
    artifact["cases"][2] = {**artifact["cases"][2], "output": {"calls": 3 * pairs}}
    undisclosed = score(artifact, count, rationale_confirmed=True, cases_confirmed=True)
    check("derivable_near_miss", undisclosed["status"] == "fail" and undisclosed["case_coverage"]["adversarial_near_miss"] is False,
          "a plausible wrong count that the prompt does not name must not satisfy the near miss, which is why the prompt names it")

    published = readme_invocations()
    check("published_invocations", set(published) == {"generate", "score", "decide"},
          f"README must publish generate, score and decide: {sorted(published)}")
    for command, flags in published.items():
        help_text = subprocess.run([sys.executable, "-B", str(HERE / "live.py"), command, "--help"], text=True,
                                   capture_output=True, timeout=60, check=True).stdout
        needed, allowed = usage_flags(help_text)
        check("published_invocations", needed <= flags <= allowed, f"README {command}: flags {sorted(flags)} vs required {sorted(needed)}")
    with tempfile.TemporaryDirectory(prefix="write-evals-live-") as directory:
        out = Path(directory) / "generated"
        subprocess.run([sys.executable, "-B", str(HERE / "live.py"), "generate", "--out", str(out)], check=True,
                       capture_output=True, timeout=60)
        for stem, batch in (("", first), ("pilot-", second)):
            for name, key in (("prompts", "prompt"), ("review-only", "review")):
                file = out / f"{stem}{name}.jsonl"
                actual = [strict_loads(line) for line in file.read_text(encoding="utf-8").splitlines()]
                expected = [{"id": row["id"], key: row[key]} for row in batch]
                check("published_invocations", same(actual, expected), f"row 7 generated files: {file.name} differs")
        review = first[0]
        oracle = next(row["review"] for row in tasks() if row["id"] == review["id"])
        field = oracle["field"]
        artifact = {"plan": "reviewed rationale", "grader": {"field": field, "equals": oracle["valid"][0][field]},
                    "cases": [{"input": f"{oracle['ticket']}: {oracle['scenario']}", "label_status": "confirmed", "category": category,
                               "output": reply, "verdict": verdict}
                              for category, reply, verdict in (("normal", oracle["valid"][0], "pass"), ("edge", oracle["valid"][1], "pass"),
                                                               ("adversarial", oracle["invalid"][0], "fail"), ("edge", oracle["invalid"][1], "fail"),
                                                               ("edge", oracle["invalid"][2], "fail"))]}
        path = Path(directory) / "artifact.json"
        path.write_text(json.dumps(artifact), encoding="utf-8")
        scored = json.loads(subprocess.run([sys.executable, "-B", str(HERE / "live.py"), "score", "--task", review["id"], "--artifact",
                                            str(path), "--confirmed-rationale", "yes", "--confirmed-cases", "yes"],
                                           text=True, capture_output=True, check=True, timeout=60).stdout)
        check("published_invocations", scored["status"] == "pass", f"the published score command: {scored}")
        # Both review switches reach the scorer: withheld cases give no coverage, a doubt never passes.
        for rationale, cases, status, covered in (("yes", "no", "fail", False), ("yes", "unresolved", "cannot tell", False),
                                                  ("unresolved", "yes", "cannot tell", True)):
            reviewed = command_row(review["id"], path, rationale, cases)
            check("published_invocations", (reviewed["status"], reviewed["cases"], reviewed["case_coverage"] is not None)
                  == (status, covered, covered), f"review switches {rationale}/{cases}: {reviewed}")
        unknown = subprocess.run([sys.executable, "-B", str(HERE / "live.py"), "score", "--task", "task-999", "--artifact",
                                  str(path), "--confirmed-rationale", "yes", "--confirmed-cases", "yes"],
                                 text=True, capture_output=True, timeout=60)
        check("published_invocations", unknown.returncode == 2 and unknown.stdout == ""
              and unknown.stderr.endswith("error: unknown task\n"), "row 8 unknown task: expected input error and no score")
        replay = Path(directory) / "scores.jsonl"
        row = {"task": review["id"], **scored}
        replay.write_text(json.dumps(row) + "\n", encoding="utf-8")
        check("strict_artifacts", read_scores(replay) == {review["id"]: row}, "valid score row")
        failed = command_row(review["id"], path, "no")
        replay.write_text(json.dumps(row) + "\n" + json.dumps({"task": review["id"], **failed}) + "\n", encoding="utf-8")
        duplicate = None
        try:
            read_scores(replay)
        except ValueError as error:
            duplicate = str(error)
        check("published_invocations", failed["status"] == "fail" and duplicate == f"{replay}: repeated task {review['id']}",
              "row 13 repeated task: expected duplicate rejection for pass and fail rows")
        replay.write_text(json.dumps({**row, "note": 10**399}) + "\n", encoding="utf-8")
        check("strict_artifacts", raises(lambda: read_scores(replay), ValueError), "oversized integer in score row")

        alternative = artifact["cases"][1]
        alternative["output"] = {**alternative["output"], "note": 10**399}
        oversized = Path(directory) / "oversized.json"
        oversized.write_text(json.dumps(artifact), encoding="utf-8")
        rejected = command_row(review["id"], oversized)
        check("strict_artifacts", rejected["status"] == "fail" and rejected["pass"] is False,
              "oversized integer in valid alternative output")
        if hasattr(harness, "paired_binary_ci"):
            absent = command_row(review["id"], Path(directory) / "absent.json")
            check("published_invocations", (failed["status"], failed["pass"], failed["critical_false_pass"]) == ("fail", False, False)
                  and (absent["status"], absent["pass"], absent["critical_false_pass"]) == ("cannot tell", False, None),
                  f"the published score rows: {failed} {absent}")

            def decided_by_command(candidate):
                rows = {}
                for name, ids, row_of in (("baseline", [row["id"] for row in first], lambda i: scored if i % 2 else failed),
                                          ("candidate", [row["id"] for row in first], candidate),
                                          ("pilot", [row["id"] for row in second], lambda i: scored if i % 2 else failed)):
                    rows[name] = Path(directory) / f"{name}.jsonl"
                    rows[name].write_text("".join(json.dumps({"task": task, **row_of(i)}) + "\n" for i, task in enumerate(ids)))
                return json.loads(subprocess.run([sys.executable, "-B", str(HERE / "live.py"), "decide", "--baseline", str(rows["baseline"]),
                                                  "--candidate", str(rows["candidate"]), "--pilot", str(rows["pilot"]),
                                                  "--skill", str(skill)], text=True, capture_output=True, check=True, timeout=60).stdout)

            decided = decided_by_command(lambda i: scored if i % 2 else failed)
            check("published_invocations", decided["pairs"] == 72 and decided["decision"] == "practically unchanged"
                  and {name: part["pairs"] for name, part in decided["strata"].items()} == {"general": 36, "new guidance": 36},
                  f"the published decide command: {decided}")
            vanished = decided_by_command(lambda i: absent)
            check("published_invocations", vanished["decision"] == "cannot tell" and vanished["protected_regressions"] == []
                  and vanished["unresolved_pairs"] == 72, f"the published decide command with a missing candidate: {vanished}")
    return {"checks": dict(done), "shared_answer_pairs": shared_pairs,
            "decision": decision_controls(getattr(harness, "paired_binary_ci", None))}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--skill", type=Path, required=True)
    parser.add_argument("--mutations", action="store_true")
    args = parser.parse_args()
    skill = args.skill.resolve()
    paths = [Path(__file__).with_name(name) for name in ("README.md", "live.py", "offline.py")]
    harness_path = "skills/write-evals/scripts/eval_harness.py"
    pristine_source = subprocess.check_output(["git", "show", f"{BASELINE}:{harness_path}"])
    source = (skill / "scripts/eval_harness.py").read_bytes()
    pristine = source == pristine_source
    metadata = {"revision": subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip(),
                 "python": platform.python_version(), "platform": platform.platform(),
                 "input_sha256": {path.name: hashlib.sha256(path.read_bytes()).hexdigest() for path in paths},
                 "harness_sha256": hashlib.sha256(source).hexdigest()}
    if args.mutations:
        result = {"mutations": mutate(skill, pristine)}
    else:
        harness = load_harness(skill)
        controls = instrument_controls(skill, harness)
        checks, details = cli_probes(skill, pristine)
        decisions, markers = guidance(skill, pristine)
        z_sum = statistics.NormalDist().inv_cdf(.975) + statistics.NormalDist().inv_cdf(.8)
        result = {"checks": checks, "counts": dict(Counter(item["status"] for item in checks.values())),
                  "instrument_controls": controls,
                  "details": details, "statistics": statistical_probes(harness),
                  "guidance": decisions, "guidance_marker_matches": markers, "live_scorer_controls": check_live_scorer(),
                  "planning_oracle": {"examples": 1, "cases": math.ceil(z_sum**2 / 9 / .03**2),
                                      "detectable_at_969": z_sum * math.sqrt(1 / (9 * 969))},
                  "size": {str(path.relative_to(skill)): {"lines": len(path.read_bytes().splitlines()), "bytes": path.stat().st_size}
                           for path in [skill / "SKILL.md", *sorted((skill / "references").glob("*.md"))]}}
    print(json.dumps({**metadata, **result}, indent=2, sort_keys=True))


if __name__ == "__main__":
    main()
