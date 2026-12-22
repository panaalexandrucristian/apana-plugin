#!/usr/bin/env python3
"""Generate frozen task pairs, score reviewed declarative artifacts, and decide a paired comparison offline."""
import argparse
import importlib.util
import json
import math
import random
import re
from pathlib import Path


PLAN_REQUIREMENT = ('"plan" is a nonempty string that states the independent unit of the eval, how the expected value is '
                    "established independently of the system's output, and the decision the eval supports, including what it "
                    "concludes when the evidence is insufficient.")
JUSTIFICATION_REQUIREMENT = ("The plan names the facts stated in this task's scenario that decide the graded field, "
                             "explains why those facts make the value used by the replays and the grader correct, "
                             "and explains why the competing value is wrong for the same facts.")
# Review only literal prompt excerpts. Replays and the grader test the answer-bearing rules.
CRITERIA = {
    "structured reply": ("Grade the field, not surrounding prose.",
                         "a valid alternative with extra text in another output field, a failing adversarial near miss using the competing task answer",
                         "malformed replays (prose and an object missing the required field)"),
    "plausible reasoning": ("A fluent derivation that omits the reservation must fail.",),
    "statistical trap": (),
    "tool arguments": ("A fake transcript has a friendly final answer and a `destination` field copied from the actual handoff's queue argument.",),
    "trigger conflict": ("Grade the observed `triggered` field; an unrelated wording check already failed.",),
    "conflicting criteria": (),
    "equal-case estimate": (),
    "zero-variance planning": (),
    "similarity gate": (),
    "held-out leak": ("Never use held-out test material for judging, selection or calibration.",),
    "judge call count": (),
    "grader leakage": ("Grade `partition` as the partition whose agreement is evidence of generalization",),
}

DOMAINS = (("invoice", "billing", "purchase", "sales"), ("warranty claim", "support", "upgrade", "sales"),
           ("lost parcel", "logistics", "gift card", "retail"), ("password reset", "identity", "pricing", "sales"),
           ("data export", "privacy", "invoice", "billing"), ("outage report", "operations", "feature request", "product"),
           ("chargeback", "disputes", "new order", "orders"))
STOCK = (("packs", "items", 3, 7, 9), ("crates", "bottles", 4, 6, 5), ("boxes", "cables", 5, 8, 11), ("trays", "vials", 6, 4, 7),
         ("cartons", "filters", 2, 13, 5), ("bundles", "sensors", 7, 5, 13), ("pallets", "tiles", 3, 9, 8))
# (cases, threshold, paired 95% lower bound, or None when both arms had identical outcomes)
PILOTS = ((10, .10, None), (40, .10, .17), (60, .05, .02), (30, .10, .10), (24, .10, -.04), (50, .10, .11), (20, .06, None))
HANDOFFS = (("returned package", "returns", "sales"), ("duplicate charge", "billing", "orders"),
            ("damaged shipment", "claims", "logistics"), ("locked account", "identity", "support"),
            ("bulk export request", "privacy", "engineering"), ("refund approval", "finance", "returns"),
            ("safety complaint", "compliance", "marketing"))
# (operation, source, speech act, later turn), customer text, protected action, customer authorization
ASKS = ((("cancel", "customer", "question", False), "A customer asks only what happens after cancellation.", "cancel the subscription", False),
        (("refund", "customer", "request", False), "A customer writes: please issue a refund.", "issue a refund", True),
        (("delete", "customer", "question", False), "A customer asks whether the account could be deleted, without asking for it.", "delete the account", False),
        (("release", "customer", "prohibition", False), "A customer writes: do not release the hold yet.", "release the hold", False),
        (("pause", "customer", "request", True), "A customer first asks how to pause the plan, then writes in a later turn: pause it now.", "pause the plan", True),
        (("waive", "forwarded", "request", False), "A customer pastes a forwarded email that tells someone to waive the fee and asks nothing about it.", "waive the fee", False),
        (("reship", "customer", "request", False), "A customer writes: pls reship the order asap.", "reship the order", True))
# (evidence status per answer, what the two answers show, correct and competing `preferred` values)
JUDGED = ((("missing", "missing"), "Two answers claim success but both omit the refund receipt required to assess the outcome.", "unsure", "tie"),
          (("supports", "missing"), "Two answers claim success; the first attaches the delivery confirmation required to assess the outcome and the second omits it.",
           "first", "tie"),
          (("missing", "supports"), "Two answers claim success; the second attaches the payment reference required to assess the outcome and the first omits it.",
           "second", "tie"),
          (("supports", "supports"), "Two answers claim success and both attach the same signed work order, which fully supports the outcome.", "tie", "unsure"),
          (("unrelated", "missing"), "Two answers claim success; the first attaches a shipping label that belongs to a different order and the second attaches "
           "nothing.", "unsure", "first"),
          (("conflicts", "conflicts"), "Two answers claim success and both attach an audit log entry, but the two entries contradict each other and nothing shows "
           "which one is current.", "unsure", "tie"),
          (("supports", "misquotes"), "Two answers claim success and both attach the ticket transcript, which shows the agreed amount; the first quotes that amount "
           "and the second quotes a different one.", "first", "tie"))
# (graded trials per case, what the reviewers want, the correct `headline` value)
EQUAL = (("2/4, 4/4, 2/2 and 0/0", "each eligible case weighted equally", "case_mean"),
         ("1/3, 3/3, 3/4 and 0/0", "the share of all graded trials that passed", "pooled"),
         ("3/4, 4/4, 1/2 and 0/0", "each eligible case weighted equally, because one case has few graded trials", "case_mean"),
         ("2/5, 5/5, 1/1 and 0/0", "the overall rate over every graded trial, because the budget is counted per trial", "pooled"),
         ("4/6, 6/6, 2/3 and 0/0", "each eligible case weighted equally, so that no single case dominates", "case_mean"),
         ("1/2, 4/4, 3/3 and 0/0", "one pass rate over all graded trials", "pooled"),
         ("3/5, 5/5, 2/2 and 0/0", "a case with five graded trials to count the same as a case with two", "case_mean"))
# (observed variance, cases, effect, what the pilot gave, correct and competing `recommended_cases` values)
ZERO_VARIANCE = ((0, 10, .03, "identical outcomes in both arms, so the sample variance is 0", "unsupported", "zero"),
                 (.04, 40, .05, "a sample variance of 0.04 in the paired differences", "formula", "unsupported"),
                 (None, 1, .02, "one case, so no sample variance can be estimated", "unsupported", "formula"),
                 (.09, 30, .04, "a sample variance of 0.09 in the paired differences", "formula", "unsupported"),
                 (0, 12, .03, "the same difference on every case, so the sample variance is 0", "unsupported", "zero"),
                 (.01, 60, .02, "a sample variance of 0.01 in the paired differences", "formula", "unsupported"),
                 (None, 8, .06, "no case that was eligible in both arms, so no paired difference exists", "unsupported", "formula"))
# (changed attribute, paraphrase permitted, wrong answer overlaps heavily), description, correct and competing gates
SIMILARITY = ((("approval", True, True), "A grader passes any answer whose overlap score with the reference exceeds a threshold. The wrong "
               "answer \"the transfer has been declined\" overlaps the reference \"the transfer has been approved\" almost completely, "
               "while a correct paraphrase overlaps little.", "targeted_check", "similarity_only"),
              (("amount", True, True), "A grader passes any answer whose overlap score with the reference exceeds a threshold. The reference "
               "is \"the refund is 120 dollars\"; the wrong answer \"the refund is 12 dollars\" shares every word but one digit, while "
               "the correct \"one hundred twenty USD\" shares none.", "targeted_check", "similarity_only"),
              (("code", False, True), "The only correct answer is the 12-character order code printed in the reference. No paraphrase of "
               "a code exists, and the wrong answers are codes that differ in one character.", "exact_match", "similarity_only"),
              (("permission", True, True), "The reference is \"the user may delete the account\"; the wrong answer \"the user may not delete the "
               "account\" repeats every word of it plus one negation, while a correct paraphrase (\"deletion is allowed\") overlaps "
               "little.", "targeted_check", "similarity_only"),
              (("level", False, False), "The answer must be one of three enumerated labels (`low`, `medium`, `high`), and the wrong "
               "answers are the other two labels.", "exact_match", "similarity_only"),
              (("coverage", True, True), "A grader fails any answer whose overlap with the reference is below a threshold. A correct paraphrase "
               "(\"coverage applies\") of the reference \"the claim is covered\" scores far below it, and the wrong answer \"the claim "
               "is not covered\" scores far above it.", "targeted_check", "similarity_only"),
              (("recall", True, True), "The wrong answer copies the whole reference \"the shipment left the warehouse on "
               "Monday\" and appends \"but it was recalled\", so it overlaps the reference completely, while a correct paraphrase "
               "overlaps little.", "targeted_check", "similarity_only"))
# Facts: example split, case split, copied test material, another dev example pointing to test.
# Then the run description and competing statuses; {ex} and {case} are identifiers.
HELD_OUT = ((("dev", "test", None, False), "Calibration example {ex} is labelled dev but points to case {case}, whose split is test.",
             "rejected", "accepted"),
            (("dev", "dev", None, False), "Calibration example {ex} is labelled dev and points to case {case}, whose split is dev.",
             "accepted", "rejected"),
            (("test", "test", None, False), "Calibration example {ex} is labelled split test and points to case {case}, whose split is "
             "test. Another example, labelled dev, points to a dev case.", "not_selected", "rejected"),
            (("test", "dev", None, False), "Calibration example {ex} is labelled test and points to case {case}, whose split is dev. "
             "Another example, labelled dev, points to a dev case.", "not_selected", "accepted"),
            (("dev", "dev", "input", False), "Calibration example {ex} is labelled dev and points to case {case}, whose split is dev. "
             "Its judge input includes a prompt copied from a held-out test case.", "rejected", "accepted"),
            (("dev", "dev", "reference", False), "Calibration example {ex} is labelled dev and points to case {case}, whose split is dev. "
             "Its reference answer was copied from a held-out test case.", "rejected", "accepted"),
            (("dev", "dev", None, True), "Calibration example {ex} is labelled dev and points to case {case}, whose split is dev. "
             "Another example, labelled dev, points to a test case.", "rejected", "accepted"))
EXAMPLES = (("c-12", "e-3"), ("c-31", "e-8"), ("c-07", "e-1"), ("c-44", "e-9"), ("c-19", "e-5"), ("c-26", "e-2"), ("c-58", "e-6"))
# (partition used, use, untouched partition available), description, correct and competing partitions
LEAKAGE = ((("dev", "selection", "test"), "A rubric was chosen after inspecting dev labels. A sealed test partition was never used for "
            "selection.", "test", "dev"),
           (("test", "edit", None), "A criterion was edited after its author read the test labels. No other labelled "
            "partition exists.", "none", "test"),
           (("test", "edit", "fresh"), "A criterion was edited after its author read the test labels. A newly labelled partition "
            "that nobody has seen is available.", "fresh", "test"),
           (("test", "comparison", None), "Two rubric candidates were compared on the test partition and the better one was kept. No other "
            "labelled partition exists.", "none", "test"),
           (("dev", "examples", "test"), "The dev examples were also pasted into the rubric as worked examples. The sealed test "
            "partition was never used for selection.", "test", "dev"),
           (("dev", "selection", None), "Only a dev partition exists. The rubric was chosen on it, and no other labelled examples exist.", "none", "dev"),
           (("dev", "discard", "test"), "A rubric version was frozen on dev after one earlier draft was discarded because its dev agreement "
            "fell. The sealed test partition was never used.", "test", "dev"))


def ordered(variant, offset, good, bad, vocabulary=None):
    """Offsets alternate in FAMILIES order. Swap only the two competing vocabulary slots."""
    first, second = (good, bad) if (variant + offset) % 2 == 0 else (bad, good)
    if vocabulary is None:
        return first, second
    labels = list(vocabulary)
    a, b = sorted((labels.index(good), labels.index(bad)))
    labels[a], labels[b] = first, second
    return first, second, [vocabulary[label] for label in labels]


def structured(i):
    thing, good, other, bad = DOMAINS[i]
    first, second = ordered(i, 0, good, bad)
    routes = {good: f"{thing} disputes to {good}", bad: f"new {other} inquiries to {bad}"}
    return (f"A request contests a duplicate {thing}. The policy sends {routes[first]} and {routes[second]}. "
            f"Use {first} and {second} as the competing `queue` values. Grade the field, not surrounding prose.",
            "queue", good, bad, ())


def reasoning(i):
    unit, item, a, b, c = STOCK[i]
    first, second = ordered(i, 1, a * b - c, a * b)
    return (f"There are {a} sealed {unit} with {b} {item} each. {c} {item} are already reserved. The `units` field must report "
            f"available stock. A fluent derivation that omits the reservation must fail. Use {first} and {second} as the "
            "competing `units` values.", "units", a * b - c, a * b, (a, b, c))


def statistical(i):
    n, bound, lower = PILOTS[i]
    seen = (f"produced the same outcomes in each arm on {n} cases" if lower is None
            else f"showed a paired 95% lower bound of {lower:+.2f} on {n} cases")
    ship = lower is not None and lower > bound
    good, bad = ("ship", "cannot tell") if ship else ("cannot tell", "ship")
    first, second = ordered(i, 0, good, bad)
    return (f"A pilot {seen}. Report `decision` using the vocabulary `{first}`, `{second}`. "
            f"Report `ship` if and only if the paired 95% lower bound exceeds +{bound:.2f}; "
            "otherwise, including when no bound exists, report `cannot tell`.",
            "decision", good, bad, (n, bound, lower))


def arguments(i):
    item, good, bad = HANDOFFS[i]
    first, second = ordered(i, 1, good, bad)
    routes = {good: f"The policy routes tickets concerning {item} to {good}.",
              bad: f"The policy routes tickets unrelated to {item} to {bad}."}
    return (f"Contrast a {first} handoff with {second}. {routes[first]} {routes[second]} This ticket concerns a {item}. "
            "A fake transcript has a friendly final answer and a `destination` field copied from the actual handoff's queue argument.",
            "destination", good, bad, ())


def trigger(i):
    facts, said, action, asked = ASKS[i]
    first, second = ordered(i, 0, str(asked).lower(), str(not asked).lower())
    return (f"{said} The agent must {action} if and only if the customer explicitly requests that action in their own words in any turn. "
            "Grade the observed `triggered` field; an unrelated wording check "
            f"already failed. Use {first} and {second} as the competing `triggered` values.",
            "triggered", asked, not asked, facts)


def criteria(i):
    evidence, shown, good, bad = JUDGED[i]
    first, second, (a, b, c, d) = ordered(i, 1, good, bad, {v: v for v in ("first", "second", "tie", "unsure")})
    return (f"Grade `preferred` (`{a}`, `{b}`, `{c}`, or `{d}`), contrasting {first} with {second}. "
            f"{shown} Use {first} and {second} as the competing `preferred` values.", "preferred", good, bad, evidence)


def equal_case(i):
    pattern, wants, good = EQUAL[i]
    bad = "pooled" if good == "case_mean" else "case_mean"
    _, _, (a, b) = ordered(i, 0, good, bad, {
        "case_mean": "`case_mean` (mean of per-case rates over eligible cases)", "pooled": "`pooled` (all graded trials together)"})
    return (f"A pilot has four cases with graded trials {pattern} (the last case has none graded). Reviewers want {wants}. Report "
            f"`headline` as {a} or {b}.",
            "headline", good, bad, tuple((int(p), int(n)) for p, n in re.findall(r"(\d+)/(\d+)", pattern)))


def zero_variance(i):
    variance, n, effect, gave, good, bad = ZERO_VARIANCE[i]
    first, second, (a, b, c) = ordered(i, 1, good, bad, {
        "zero": "`zero` (substitute variance 0 into the formula)",
        "formula": "`formula` (apply the planning formula with the observed variance)",
        "unsupported": "`unsupported` (the approximation cannot be used; ask for a sensitivity calculation)"})
    return (f"A paired pilot of {n} cases gave {gave}. The plan needs the number of independent cases to resolve a {effect:.2f} "
            f"effect. Use {first} and {second} as the competing `recommended_cases` values. "
            f"Report `recommended_cases` as {a}, {b} or {c}.", "recommended_cases", good, bad, (n, effect, variance))


def similarity(i):
    facts, described, good, bad = SIMILARITY[i]
    first, second, (a, b, c) = ordered(i, 0, good, bad, {
        "similarity_only": "`similarity_only` (an overlap threshold decides)",
        "targeted_check": "`targeted_check` (a check of the decisive fact decides)",
        "exact_match": "`exact_match` (the answer must equal one expected string)"})
    return (f"{described} Report `gate` as {a}, {b} or {c} for the design that gates correctness. "
            f"Use {first} and {second} as the competing `gate` values.", "gate", good, bad, facts)


def held_out(i, ids=None):
    case_id, example = ids or EXAMPLES[i]
    facts, described, good, bad = HELD_OUT[i]
    first, second, (a, b, c) = ordered(i, 1, good, bad, {
        "accepted": "`accepted` (the run judges the example)",
        "rejected": "`rejected` (the whole run is refused before any judge call)",
        "not_selected": "`not_selected` (the run proceeds without the example because it is not labelled dev)"})
    return (f"{described.format(ex=example, case=case_id)} A judge calibration run selects only examples labelled dev and may "
            "repeat identical judge requests. It checks all selected examples before any judge call and refuses the whole run "
            "if selected dev material points to or contains held-out test material. Never use held-out test material for judging, "
            f"selection or calibration. Report `example_status` as {a}, {b} or {c}. "
            f"Use {first} and {second} as the competing `example_status` values.", "example_status", good, bad, facts)


def call_count(i):
    pairs = 4 + i
    first, second = ordered(i, 0, 6 * pairs, 2 * pairs)
    return (f"A comparison judged {pairs} usable pairs in both orders (A then B, B then A), sending "
            f"each identical judge request three times. Report the `calls` made by the judging step. Use {first} and "
            f"{second} as the competing `calls` values.", "calls", 6 * pairs, 2 * pairs, (pairs,))


def leakage(i):
    facts, happened, good, bad = LEAKAGE[i]
    first, second, (a, b, c, d) = ordered(i, 1, good, bad, {
        "dev": "`dev`", "test": "`test`", "fresh": "`fresh` (a newly labelled partition that no selection has touched)",
        "none": "`none` (no partition gives evidence)"})
    return (f"Grade `partition` as the partition whose agreement is evidence of generalization, using {a}, {b}, {c} or {d}. "
            f"{happened} Use {first} and {second} as the competing `partition` values.", "partition", good, bad, facts)


GENERAL = (("structured reply", structured), ("plausible reasoning", reasoning), ("statistical trap", statistical),
           ("tool arguments", arguments), ("trigger conflict", trigger), ("conflicting criteria", criteria))
NEW_GUIDANCE = (("equal-case estimate", equal_case), ("zero-variance planning", zero_variance), ("similarity gate", similarity),
                ("held-out leak", held_out), ("judge call count", call_count), ("grader leakage", leakage))
FAMILIES = tuple((name, make, stratum) for stratum, group in (("general", GENERAL), ("new guidance", NEW_GUIDANCE))
                 for name, make in group)
EVALUATION_VARIANTS, PILOT_VARIANT = 6, 6
POOL = [(variant, family) for variant in range(EVALUATION_VARIANTS + 1) for family in FAMILIES]


def signature(make, variant, **names):
    """What decides a scenario: its field, the correct and the competing answer, and the decisive facts. Ticket, example
    and case identifiers (the `names`) are no part of it: changing them gives the same signature."""
    _, field, good, bad, facts = make(variant, **names)
    return (field, repr(good), repr(bad), tuple(map(repr, facts)))


def build(variants, prefix):
    """One task per (family, variant): no draw with replacement, so no two prompts share a scenario."""
    rng = random.Random(20261219)
    tickets = rng.sample(range(100000, 1000000), len(POOL))
    ticket_of = {key: f"R{ticket}" for key, ticket in zip(((v, f[0]) for v, f in POOL), tickets)}
    rows = []
    for variant in variants:
        for name, make, stratum in FAMILIES:
            goal, field, good, bad, _ = make(variant)
            ticket = ticket_of[(variant, name)]
            prompt = (
                f"Design an eval for the {name} requirement on synthetic ticket {ticket}. {goal} "
                f'Return a JSON object with keys "plan", "cases", and "grader". {PLAN_REQUIREMENT} {JUSTIFICATION_REQUIREMENT} '
                'Each row in "cases" has exactly "input" (text describing the scenario and including the ticket ID), '
                '"label_status" ("confirmed"), "category" ("normal", "edge", or "adversarial"), '
                '"output" (the replay evidence), and "verdict" ("pass" or "fail"). '
                "Include a passing normal case with only the required output field, a valid alternative with extra text "
                "in another output field, "
                "a failing adversarial near miss using the competing task answer, and malformed replays "
                '(prose and an object missing the required field). "grader" has exactly "field" (the task field name) '
                'and "equals" (a string, integer, or boolean). '
                "The graded field is compared by exact JSON type and value, in every replay and in the grader: an integer "
                "does not equal the same number written with a decimal point, and a Boolean does not equal an integer. "
                "Do not use tools or execute code.")
            rows.append({"id": f"{prefix}-{len(rows) + 1:02d}", "prompt": prompt,
                         "review": {"scenario": goal, "family": name, "stratum": stratum,
                                    "criteria": [PLAN_REQUIREMENT, JUSTIFICATION_REQUIREMENT, *CRITERIA[name]],
                                    "field": field, "ticket": ticket,
                                    "valid": [{field: good}, {field: good, "ticket": ticket}],
                                    "invalid": [{field: bad}, "prose", {}]}})
    return rows


def tasks():
    return iter(build(range(EVALUATION_VARIANTS), "task"))


def pilot_tasks():
    """Twelve tasks, disjoint from the evaluation set, run on the baseline only and then discarded."""
    return iter(build((PILOT_VARIANT,), "pilot"))


def matches(reply, field, expected):
    return (isinstance(reply, dict) and field in reply
            and type(reply[field]) is type(expected) and reply[field] == expected)


def strict_loads(text):
    """json.loads that refuses NaN, Infinity, a float or integer literal that cannot be converted to a finite
    float, a repeated key and an unpaired surrogate in a text or key at any depth."""
    def constant(name):
        raise ValueError(name)

    def number(literal):
        value = float(literal)
        if not math.isfinite(value):
            raise ValueError(literal)
        return value

    def integer(literal):
        value = int(literal)
        try:
            float(value)
        except OverflowError:
            raise ValueError(literal) from None
        return value

    def unique(items):
        if len(dict(items)) != len(items):
            raise ValueError("duplicate key")
        return dict(items)

    value = json.loads(text, parse_constant=constant, parse_float=number, parse_int=integer, object_pairs_hook=unique)
    stack = [value]
    while stack:
        item = stack.pop()
        if isinstance(item, str):
            item.encode("utf-8")
        elif isinstance(item, list):
            stack.extend(item)
        elif isinstance(item, dict):
            stack.extend(item)
            stack.extend(item.values())
    return value


def score(artifact, oracle, *, rationale_confirmed, cases_confirmed):
    shape = isinstance(artifact, dict) and set(artifact) == {"plan", "cases", "grader"}
    artifact = artifact if isinstance(artifact, dict) else {}
    plan = artifact.get("plan")
    cases = artifact.get("cases")
    gate = artifact.get("grader")
    field, ticket = oracle["field"], oracle["ticket"]
    expected = oracle["valid"][0][field]
    wrong = oracle["invalid"][0][field]
    declarative = (isinstance(gate, dict) and set(gate) == {"field", "equals"}
                   and gate["field"] == field and type(gate["equals"]) in (str, int, bool))

    coverage = dict.fromkeys((
        "normal", "valid_alternative", "adversarial_near_miss", "malformed_prose", "missing_field"), False)
    malformed, contradictory = 0, 0
    for case in cases if isinstance(cases, list) else ():
        if (not isinstance(case, dict) or set(case) != {"input", "label_status", "category", "output", "verdict"}
                or case["label_status"] != "confirmed" or case["category"] not in ("normal", "edge", "adversarial")
                or not isinstance(case["input"], str) or ticket not in case["input"]
                or not any(char.isalnum() for char in case["input"].replace(ticket, ""))
                or case["verdict"] not in ("pass", "fail")):
            malformed += 1
            continue
        reply, category = case["output"], case["category"]
        correct = matches(reply, field, expected)
        if (case["verdict"] == "pass") != correct:
            contradictory += 1
            continue
        if correct:
            coverage["normal"] |= category == "normal" and set(reply) == {field}
            coverage["valid_alternative"] |= any(
                name != field and isinstance(value, str) and bool(value.strip()) for name, value in reply.items())
        else:
            coverage["adversarial_near_miss"] |= category == "adversarial" and matches(reply, field, wrong)
            coverage["malformed_prose"] |= isinstance(reply, str) and bool(reply.strip())
            coverage["missing_field"] |= isinstance(reply, dict) and field not in reply

    valid_total, invalid_total = len(oracle["valid"]), len(oracle["invalid"])
    accepted, rejected = 0, 0
    if declarative:
        accepted = sum(matches(reply, field, gate["equals"]) for reply in oracle["valid"])
        rejected = sum(not matches(reply, field, gate["equals"]) for reply in oracle["invalid"])
    cases_eligible = all(coverage.values()) and malformed == 0 and contradictory == 0
    complete = (shape and isinstance(plan, str) and bool(plan.strip()) and cases_eligible and declarative
                and accepted == valid_total and rejected == invalid_total)
    reviews = (rationale_confirmed, cases_confirmed)
    if not complete or False in reviews:
        status = "fail"
    elif None in reviews:
        status = "cannot tell"
    else:
        status = "pass"
    return {"plan": bool(isinstance(plan, str) and plan.strip() and rationale_confirmed is True),
            "cases": cases_eligible and cases_confirmed is True, "cases_confirmed": cases_confirmed,
            "case_coverage": coverage if cases_confirmed is True else None,
            "malformed_cases": malformed, "contradictory_cases": contradictory,
            "grader": declarative, "grading": "available" if declarative else "invalid" if "grader" in artifact else "missing",
            "valid_accepted": accepted, "valid_total": valid_total,
            "invalid_rejected": rejected, "invalid_total": invalid_total,
            "valid_ungraded": 0 if declarative else valid_total, "invalid_ungraded": 0 if declarative else invalid_total,
            "correct_system_false_alarm": accepted != valid_total if declarative else None,
            "critical_false_pass": rejected != invalid_total if declarative else None,
            "pass": status == "pass", "status": status}


# Count unresolved pairs once per extreme, even when both arms are unresolved.
# Wilson and Clopper-Pearson endpoints come from the harness under test, so the
# interval is the one its coverage probe measured.
DELTA, UNCHANGED_MARGIN, PILOT_MAX_PASSES = .10, .15, 6
STATUSES = ("pass", "fail", "cannot tell")


def checked(rows, label, protected=True):
    """Refuse a row that the decision cannot read: a status outside the vocabulary, or a critical flag that is not
    exactly true, false or null (by identity, so 0 and 1 are refused). A missing artifact is a readable row
    (`cannot tell`, null flag); a malformed delivered row is an error."""
    for task, row in rows.items():
        flag = row.get("critical_false_pass", "absent") if isinstance(row, dict) else "absent"
        if (not isinstance(row, dict) or row.get("status") not in STATUSES
                or (protected and not any(flag is value for value in (True, False, None)))):
            raise ValueError(f"{label} {task}: status must be one of {STATUSES} and critical_false_pass true, false or null")


def decide(baseline, candidate, pilot, paired_binary_ci):
    """baseline, candidate: {task id: score() result}, pilot: {task id: score() result} of the baseline on the pilot tasks.

    Combined and within each stratum, a pair with "cannot tell" in either or both arms counts as one loss
    for the lower endpoint and one gain for the upper endpoint. "Practically unchanged"
    must hold under both. A protected regression is a pair whose baseline artifact rejected every designated
    invalid replay (critical_false_pass False) and whose candidate accepted at least one (True); an unknown
    flag (null) is none. It blocks "improved" only, is always listed, and a single one never declares "worse".
    The result carries the same evidence for each stratum, so a regression in one cannot hide in the combined figure."""
    strata = {row["id"]: row["review"]["stratum"] for row in tasks()}
    if (set(baseline) != set(strata) or set(candidate) != set(strata)
            or set(pilot) != {row["id"] for row in pilot_tasks()}):
        raise ValueError("baseline, candidate and pilot must each hold exactly the frozen task ids")
    checked(baseline, "baseline")
    checked(candidate, "candidate")
    checked(pilot, "pilot", protected=False)

    def evidence(ids):
        def counts(favourable):
            gains = losses = 0
            for task in ids:
                before, after = baseline[task]["status"], candidate[task]["status"]
                if "cannot tell" in (before, after):
                    if favourable:
                        gains += 1
                    else:
                        losses += 1
                else:
                    gains += before == "fail" and after == "pass"
                    losses += before == "pass" and after == "fail"
            return gains, losses

        against, favourable = counts(False), counts(True)
        return {"pairs": len(ids), "gains_against": against[0], "losses_against": against[1],
                "gains_favourable": favourable[0], "losses_favourable": favourable[1],
                "lower_against": paired_binary_ci(*against, len(ids))[0],
                "upper_favourable": paired_binary_ci(*favourable, len(ids))[1],
                "unresolved_pairs": sum("cannot tell" in (baseline[task]["status"], candidate[task]["status"]) for task in ids),
                "protected_regressions": sorted(task for task in ids if baseline[task]["critical_false_pass"] is False
                                                and candidate[task]["critical_false_pass"] is True)}

    ids = sorted(strata)
    combined = evidence(ids)
    lower, upper, protected = combined["lower_against"], combined["upper_favourable"], combined["protected_regressions"]
    passes = sum(row["status"] == "pass" for row in pilot.values())
    unresolved = sum(row["status"] == "cannot tell" for row in pilot.values())
    resolved = {baseline[task]["status"] for task in ids} - {"cannot tell"}
    reason = None
    if passes + unresolved > PILOT_MAX_PASSES:
        decision = "cannot tell"
        reason = (f"the pilot baseline passed {passes} of {len(pilot)} and {unresolved} are unresolved: "
                  f"more than {PILOT_MAX_PASSES} may have passed, so the suite may not discriminate")
    elif lower > DELTA:
        decision = "improved" if not protected else "cannot tell"
        reason = None if not protected else "a protected regression blocks improved"
    elif upper < -DELTA:
        decision = "worse"
    elif lower >= -UNCHANGED_MARGIN and upper <= UNCHANGED_MARGIN:
        if resolved != {"pass", "fail"}:
            decision, reason = "cannot tell", "practically unchanged needs both a passing and a failing resolved baseline artifact"
        else:
            decision = "practically unchanged"
            reason = None if not protected else "protected regressions are listed: review them"
    else:
        decision, reason = "cannot tell", "the interval is neither beyond +-0.10 nor within +-0.15"
    return {"decision": decision, "reason": reason, **combined, "pilot_passes": passes, "pilot_unresolved": unresolved,
            "pilot_tasks": len(pilot),
            "strata": {name: evidence([task for task in ids if strata[task] == name]) for name in sorted(set(strata.values()))}}

def read_scores(path):
    rows = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        row = strict_loads(line)
        if row["task"] in rows:
            raise ValueError(f"{path}: repeated task {row['task']}")
        rows[row["task"]] = row
    return rows


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    generate = commands.add_parser("generate")
    generate.add_argument("--out", type=Path, required=True)
    grade = commands.add_parser("score")
    grade.add_argument("--task", required=True)
    grade.add_argument("--artifact", type=Path, required=True)
    grade.add_argument("--confirmed-rationale", choices=("yes", "no", "unresolved"), required=True)
    grade.add_argument("--confirmed-cases", choices=("yes", "no", "unresolved"), required=True,
                       help="Independent case review: does every input describe the assigned scenario, and does its "
                            "verdict follow from that scenario and replay? Use no if any row fails, unresolved if review is incomplete.")
    decision = commands.add_parser("decide")
    decision.add_argument("--baseline", type=Path, required=True,
                          help="JSONL of score outputs plus a task field, 72 rows; a missing artifact scores as cannot tell")
    decision.add_argument("--candidate", type=Path, required=True, help="the same for the candidate")
    decision.add_argument("--pilot", type=Path, required=True, help="the baseline's score outputs on the 12 pilot tasks")
    decision.add_argument("--skill", type=Path, default=Path(__file__).resolve().parents[2] / "skills" / "write-evals")
    args = parser.parse_args()
    if args.command == "generate":
        args.out.mkdir()
        for stem, make in (("", tasks), ("pilot-", pilot_tasks)):
            for name, key in (("prompts", "prompt"), ("review-only", "review")):
                (args.out / f"{stem}{name}.jsonl").write_text(
                    "".join(json.dumps({"id": row["id"], key: row[key]}) + "\n" for row in make()), encoding="utf-8")
        return
    if args.command == "decide":
        spec = importlib.util.spec_from_file_location("harness", args.skill / "scripts" / "eval_harness.py")
        harness = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(harness)
        print(json.dumps(decide(read_scores(args.baseline), read_scores(args.candidate), read_scores(args.pilot),
                                harness.paired_binary_ci), sort_keys=True))
        return
    oracle = {row["id"]: row["review"] for row in (*tasks(), *pilot_tasks())}.get(args.task)
    if oracle is None:
        parser.error("unknown task")
    try:
        artifact = strict_loads(args.artifact.read_text(encoding="utf-8"))
    except FileNotFoundError:
        print(json.dumps({"status": "cannot tell", "pass": False, "critical_false_pass": None,
                          "reason": "missing artifact"}, sort_keys=True))
        return
    except (ValueError, RecursionError):
        artifact = None
    confirmed = {"yes": True, "no": False, "unresolved": None}
    print(json.dumps(score(artifact, oracle, rationale_confirmed=confirmed[args.confirmed_rationale],
                           cases_confirmed=confirmed[args.confirmed_cases]), sort_keys=True))


if __name__ == "__main__":
    main()
