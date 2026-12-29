"""What a reviewer's report must hold, how it reads, and the remediation plan it grounds."""

import json
import re

CITE = re.compile(r"^(?P<path>[^\s:][^:\n]*?)(?P<old>@old)?:(?P<line>\d+)(?:-(?P<last>\d+))?(?=$|[\s,;:.)])")
KEYS = ("behaviors", "defects", "hunks", "passing_hunks", "files_without_hunks", "tests", "useful_tests", "classes", "passing_classes",
        "conflicts", "uncovered", "edits", "approach", "network", "checks", "questions")
CATEGORIES = ("defect", "coverage gap", "unverified contract", "preserved", "guaranteed", "ok")
HUNK_CHECKS = ("why", "necessary", "aligned", "right_place", "optimal")
CLASS_CHECKS = ("correct", *HUNK_CHECKS)
VERDICTS = ("useful", "unnecessary", "name overstates")
REACHABILITY = ("reachable", "unreachable test", "unverified contract", "n/a")


class Unusable(ValueError):
    """The report cannot be accepted: nothing in it may be applied or closed."""


def text(value):
    return isinstance(value, str) and bool(value.strip())


def cite(value):
    """(path, side, first, last) of the citation a string starts with, or None."""
    match = CITE.match(value.strip().strip("`")) if isinstance(value, str) else None
    if not match:
        return None
    first = int(match["line"])
    return match["path"], "old" if match["old"] else "new", first, int(match["last"] or first)


def is_yes(answer):
    return isinstance(answer, str) and answer.strip().rstrip(".").lower() == "yes"


def no_reason(answer):
    return isinstance(answer, str) and answer.strip().lower().startswith("no reason")


def in_hunks(path, line, hunks):
    """Whether a new-side line is in a hunk, or is the place next to one where an insertion belongs (as `expect` decides later on the exact edit)."""
    return any(h["path"] == path and (h["newStart"] - 1 <= line <= h["newStart"] + h["newCount"] if h["newCount"]
                                      else h["newStart"] <= line <= h["newStart"] + 1) for h in hunks)


def need_of(reply):
    """The evidence a turn asks for. A malformed item is an unusable turn, not a shorter request."""
    items = reply["need"]
    if reply.keys() != {"need"} or not isinstance(items, list) or not items:
        raise Unusable("a request for evidence is {\"need\": [...]} with at least one item")
    for item in items:
        kind = next((key for key in ("read", "find", "list") if isinstance(item, dict) and text(item.get(key))), None)
        numbers = [item[key] for key in ("from", "to") if key in item] if kind else []
        if (kind is None or item.keys() - {kind, *({"from", "to", "side"} if kind == "read" else {"in"} if kind == "find" else set())}
                or any(type(n) is not int or n < 1 for n in numbers) or item.get("side", "new") not in ("new", "old")
                or not isinstance(item.get("in", ""), str) or (kind == "find" and "\n" in item["find"])):
            raise Unusable(f"not an item of evidence: {json.dumps(item, ensure_ascii=False)[:200]}")
    return items


def blocked_of(reply):
    """An explicit prerequisite blocker: usable, with its question and without verdicts."""
    if reply.keys() != {"blocked", "questions"} or not text(reply["blocked"]) or not reply["questions"]:
        raise Unusable("a blocked review returns only `blocked` and at least one question")
    _questions(reply["questions"])
    return reply


def _rows(report, key, fields=()):
    rows = report[key]
    if not isinstance(rows, list) or any(not isinstance(row, dict) for row in rows):
        raise Unusable(f"{key} must be an array of objects")
    for row in rows:
        for field in fields:
            if not text(row.get(field)):
                raise Unusable(f"{key}: `{field}` is missing in {json.dumps(row, ensure_ascii=False)[:120]}")
    return rows


def _strings(row, key, where):
    value = row.get(key, [])
    if not isinstance(value, list) or not all(map(text, value)):
        raise Unusable(f"{where}: `{key}` must be an array of nonempty strings")
    return value


def _questions(rows):
    if not isinstance(rows, list) or any(not isinstance(row, dict) or not all(text(row.get(f)) for f in ("id", "question", "needed_evidence", "blocks"))
                                         or row.get("kind") not in ("blocker", "place") for row in rows):
        raise Unusable("each question needs id, kind blocker or place, question, needed_evidence and blocks")
    if len({row["id"] for row in rows}) != len(rows):
        raise Unusable("a question id is used twice")
    return {row["id"]: row for row in rows}


def _once(kind, expected, *groups):
    given = [item for group in groups for item in group]
    problems = [f"{name} {', '.join(sorted(ids))}" for name, ids in (
        ("missing", set(expected) - set(given)), ("unknown", set(given) - set(expected)),
        ("repeated", {item for item in given if given.count(item) > 1})) if ids]
    if problems:
        raise Unusable(f"{kind} coverage: {'; '.join(problems)}")


def check(report, scope):
    """Accept a report only when it covers the scope one to one and every link holds. Returns the citations by where they stand.

    `scope` has the ids that this pass must cover: hunks, bare files, tests and classes, as the snapshot's inventory lists them.
    """
    keys = [key for key in report if key != "no_behavior_change"]
    if set(keys) != set(KEYS):
        raise Unusable(f"report keys: missing {sorted(set(KEYS) - set(keys))}, unknown {sorted(set(keys) - set(KEYS))}")
    order = [keys.index(key) for key in ("behaviors", "hunks", "classes")]
    if order != sorted(order):
        raise Unusable("the parts must come in order: Part C (behaviors), Part A (hunks, tests), Part B (classes)")
    questions = _questions(report["questions"])
    edits = {}
    cites = []

    def cited(value, where, *, required=True):
        found = cite(value)
        if found:
            cites.append((found, where))
        elif required:
            raise Unusable(f"{where}: no `path:line` in {json.dumps(value, ensure_ascii=False)[:120]}")
        return found

    for row in _rows(report, "edits", ("id", "anchor", "requirement", "change", "expected_result", "reason")):
        where = f"edit {row['id']}"
        if row["id"] in edits or not re.fullmatch(r"e\d+", row["id"]):
            raise Unusable(f"{where}: ids are e1, e2, ... and each is used once")
        if (anchor := cited(row["anchor"], where))[1] != "new":
            raise Unusable(f"{where}: the anchor is a line of the new side")
        if not _strings(row, "evidence", where):
            raise Unusable(f"{where}: no evidence")
        for value in row["evidence"]:
            cited(value, where)
        edits[row["id"]] = {**row, "path": anchor[0], "line": anchor[2]}
    for row in edits.values():
        if set(_strings(row, "depends", f"edit {row['id']}")) - edits.keys():
            raise Unusable(f"edit {row['id']}: it depends on an edit that is not in the report")
    if edits and not (text(report["approach"]) and text(report["network"])):
        raise Unusable("a report with edits states its approach and its network effect")
    used, asked = set(), set()

    def links(row, where, *, required):
        ids, question = _strings(row, "edits", where), row.get("question")
        if set(ids) - edits.keys() or (question is not None and question not in questions):
            raise Unusable(f"{where}: it names an edit or a question that is not in the report")
        used.update(ids)
        asked.update([question] if question else [])
        if required and not ids and not question:
            raise Unusable(f"{where}: a finding needs an edit or a question")

    defects = {}
    for row in _rows(report, "defects", ("severity", "at", "sequence", "expected", "actual", "impact", "why_tests_miss", "regression_test")):
        where = f"defect {row.get('id')}"
        if type(row.get("id")) is not int or row["id"] in defects or row["severity"] not in ("high", "medium", "low"):
            raise Unusable(f"{where}: it needs its own integer id and severity high, medium or low")
        cited(row["at"], where)
        for value in _strings(row, "evidence", where):
            cited(value, where)
        links(row, where, required=True)
        defects[row["id"]] = row
    pointed = set()
    behaviors = _rows(report, "behaviors", ("name", "result"))
    if not behaviors and not text(report.get("no_behavior_change")):
        raise Unusable("Part C has no behavior and does not say why the change has none")
    for row in behaviors:
        where = f"behavior {row['name'][:60]}"
        if row.get("category") not in CATEGORIES:
            raise Unusable(f"{where}: category must be one of {', '.join(CATEGORIES)}")
        for step in _strings(row, "trace", where):
            cited(step, where)
        if not row.get("trace"):
            raise Unusable(f"{where}: no trace")
        if row.get("test") is not None:
            cited(row["test"], where)
        elif row["category"] == "ok":
            raise Unusable(f"{where}: `ok` needs the test that would fail; without one it is a coverage gap")
        if row["category"] == "defect":
            if row.get("defect") not in defects:
                raise Unusable(f"{where}: a defect points to its entry in defects")
            pointed.add(row["defect"])
        links(row, where, required=row["category"] in ("coverage gap", "unverified contract"))
    if pointed != defects.keys():
        raise Unusable("every defect needs the behavior it breaks in Part C")

    def judged(key, checks):
        rows = _rows(report, key, ("id", *checks))
        for row in rows:
            where = f"{key} {row['id']}"
            failing = [name for name in checks if (no_reason(row[name]) if name == "why" else not is_yes(row[name]))]
            evidence = _strings(row, "evidence", where)
            for value in evidence:
                cited(value, where)
            if failing and not evidence:
                raise Unusable(f"{where}: `{failing[0]}` is not a plain yes and cites nothing")
            links(row, where, required=bool(failing))
        return [row["id"] for row in rows]

    _once("hunk", scope["hunks"], judged("hunks", HUNK_CHECKS), _strings(report, "passing_hunks", "passing_hunks"))
    _once("file", scope["files"], [row["id"] for row in _rows(report, "files_without_hunks", ("id", "note"))])
    test_rows = _rows(report, "tests", ("id", "verdict"))
    for row in test_rows:
        where = f"test {row['id']}"
        test = scope["tests"].get(row["id"])
        if row["verdict"] not in VERDICTS or row.get("reachability") not in REACHABILITY:
            raise Unusable(f"{where}: verdict is {', '.join(VERDICTS)}; reachability is {', '.join(REACHABILITY)}")
        if row["verdict"] == "useful" or cite(row.get("fails_if")):
            found = cited(row.get("fails_if"), where)
            if test and found[0] == test["path"]:
                raise Unusable(f"{where}: `fails_if` names a change to the test's own file, not to the code under test")
        elif not text(row.get("fails_if")) and not text(row.get("note")):
            raise Unusable(f"{where}: it does not say what rules out a failing change")
        if row["reachability"] in ("reachable", "unreachable test"):
            cited(row.get("contract"), where)
        elif row["reachability"] == "unverified contract" and not text(row.get("contract")):
            raise Unusable(f"{where}: an unverified contract names what is missing")
        if test and test["double"] and row["reachability"] == "n/a" and not text(row.get("note")):
            raise Unusable(f"{where}: it uses a double; say why reachability does not apply")
        links(row, where, required=row["verdict"] != "useful" or row["reachability"] in ("unreachable test", "unverified contract"))
    useful = _rows(report, "useful_tests", ("id", "fails_if"))
    for row in useful:
        found = cited(row["fails_if"], f"test {row['id']}")
        test = scope["tests"].get(row["id"])
        if test and found[0] == test["path"]:
            raise Unusable(f"test {row['id']}: `fails_if` names a change to the test's own file, not to the code under test")
        if test and test["double"]:
            raise Unusable(f"test {row['id']}: it uses a double, so it needs a row with its reachability")
    _once("test", scope["tests"], [row["id"] for row in test_rows], [row["id"] for row in useful])
    _once("class", scope["classes"], judged("classes", CLASS_CHECKS), _strings(report, "passing_classes", "passing_classes"))
    for key in ("conflicts", "uncovered"):
        _strings(report, key, key)
    for row in _rows(report, "checks", ("command", "source")):
        cited(row["source"], f"check {row['command'][:60]}")
    if used != edits.keys():
        raise Unusable(f"no finding names {', '.join(sorted(edits.keys() - used))}")
    return cites


def against(report, cites):
    """The new-side lines that the report cites for something it finds wrong or doubts, not for what it confirms."""
    calm = {f"behavior {row['name'][:60]}" for row in report["behaviors"] if row["category"] in ("ok", "preserved", "guaranteed")}
    calm |= {f"test {row['id']}" for row in report["useful_tests"]} | {f"check {row['command'][:60]}" for row in report["checks"]}
    return {(path, line) for (path, side, first, last), where in cites if side == "new" and where not in calm for line in range(first, last + 1)}


def findings(report, label):
    """Every open point of a report as {issue, evidence, fix}: the released findings shape, in the reviewer's words."""
    edits = {row["id"]: row for row in report["edits"]}
    questions = {row["id"]: row for row in report["questions"]}

    def fix(row):
        parts = [f"{e} at {edits[e]['anchor']}: {edits[e]['change']}" for e in row.get("edits") or []]
        if row.get("question"):
            parts.append(f"Owner question {row['question']}: {questions[row['question']]['question']}")
        return " ".join(parts)

    out, asked = [], set()

    def add(issue, evidence, row, action=None):
        out.append({"issue": issue, "evidence": evidence, "fix": action or fix(row)})
        asked.update([row["question"]] if row.get("question") else [])

    for row in report["defects"]:
        add(f"Defect {row['id']} ({row['severity']}) at {row['at']}: expected {row['expected']} Actual: {row['actual']} Impact: {row['impact']}",
            f"Trigger: {row['sequence']} Lines: {', '.join([row['at'], *row['evidence']])}. Why the tests miss it: {row['why_tests_miss']}", row)
    for row in report["behaviors"]:
        if row["category"] in ("coverage gap", "unverified contract"):
            add(f"{row['category'].capitalize()}: {row['name']}", " ".join([*row["trace"], row.get("note") or ""]).strip(), row)
    for key, checks in (("hunks", HUNK_CHECKS), ("classes", CLASS_CHECKS)):
        for row in report[key]:
            failing = [f"{name}: {row[name]}" for name in checks if (no_reason(row[name]) if name == "why" else not is_yes(row[name]))]
            if failing or row.get("edits") or row.get("question"):
                add(f"{label(row['id'])}: {' '.join(failing) or 'an action is proposed'}", ", ".join(row["evidence"]) or label(row["id"]), row)
    for row in report["tests"]:
        if row["verdict"] != "useful" or row["reachability"] in ("unreachable test", "unverified contract") or row.get("edits") or row.get("question"):
            add(f"Test {label(row['id'])}: {row['verdict']}, reachability {row['reachability']}. {row.get('note') or ''}".strip(),
                " ".join(filter(text, (row.get("fails_if"), row.get("contract")))) or label(row["id"]), row)
    for row in report["questions"]:
        if row["id"] not in asked:
            out.append({"issue": f"Open question: {row['question']}", "evidence": row["needed_evidence"], "fix": f"Resolve it before: {row['blocks']}"})
    for value in report["uncovered"]:
        out.append({"issue": f"Not reviewed: {value}", "evidence": "The reviewer listed it as uncovered.", "fix": "Review it in a new pass."})
    for value in report["conflicts"]:
        out.append({"issue": f"Conflicting proposals: {value}", "evidence": "The reviewer listed the conflict.", "fix": "Decide which proposal stands."})
    return out


def table(columns, rows):
    clean = [[str(cell).replace("|", "\\|").replace("\n", " ") for cell in row] for row in rows]
    return "\n".join([f"| {' | '.join(columns)} |", f"| {' | '.join('---' for _ in columns)} |", *(f"| {' | '.join(row)} |" for row in clean)])


def markdown(report, label, verified):
    """The report as the owner reads it. Labels replace ids; the reviewer's words are not changed, shortened or added to."""
    if "blocked" in report:
        return "\n\n".join(["## Review report", verified, f"The reviewer stopped without verdicts: {report['blocked']}", _ask(report["questions"])])

    def action(row):
        return ", ".join([*(row.get("edits") or []), *([row["question"]] if row.get("question") else [])]) or "none"

    def joined(row, *keys):
        return " ".join(filter(text, (row.get(key) for key in keys)))

    out = ["## Review report", verified]
    out.append("### Confirmed defects\n\n" + ("\n".join(
        f"{row['id']}. **{row['severity']}** `{row['at']}` {row['sequence']} Expected: {row['expected']} Actual: {row['actual']} "
        f"Impact: {row['impact']} Why the tests miss it: {row['why_tests_miss']} Regression test: {row['regression_test']} "
        f"Evidence: {', '.join(row['evidence'])}. Action: {action(row)}" for row in report["defects"]) or "None."))
    out.append("### Part C: changed behavior\n\n" + (table(
        ("behavior", "trace → observable result", "test that would fail", "category", "note", "action"),
        [(row["name"], " → ".join([*row["trace"], row["result"]]), row.get("test") or "none", row["category"],
          joined(row, "note"), f"see #{row['defect']}" if row["category"] == "defect" else action(row)) for row in report["behaviors"]])
        if report["behaviors"] else f"No changed behavior: {report['no_behavior_change']}"))
    part = ["### Part A: changed hunks"]
    if report["hunks"]:
        part.append(table(("hunk", *(name.replace("_", " ") for name in HUNK_CHECKS), "evidence", "action"),
                          [(f"`{label(row['id'])}`", *(row[name] for name in HUNK_CHECKS), ", ".join(row["evidence"]), action(row)) for row in report["hunks"]]))
    if report["passing_hunks"]:
        part.append("Passing hunks: " + "; ".join(f"`{label(item)}`" for item in report["passing_hunks"]))
    if report["files_without_hunks"]:
        part.append("Without hunks: " + "; ".join(f"`{label(row['id'])}`: {row['note']}" for row in report["files_without_hunks"]))
    if report["tests"]:
        part.append(table(("test", "hunks", "reachability", "contract evidence", "change that fails it", "verdict", "note", "action"),
                          [(f"`{label(row['id'])}`", "; ".join(f"`{item}`" for item in label(row["id"], hunks=True)), row["reachability"], row.get("contract") or "n/a",
                            row.get("fails_if") or "none", row["verdict"], joined(row, "note"), action(row)) for row in report["tests"]]))
    if report["useful_tests"]:
        part.append("Useful tests: " + "; ".join(f"`{label(row['id'])}` -> {row['fails_if']}" for row in report["useful_tests"]))
    if not report["tests"] and not report["useful_tests"]:
        part.append("No added or changed tests.")
    out.append("\n\n".join(part))
    part = ["### Part B: new classes and files"]
    if report["classes"]:
        part.append(table(("class", *(name.replace("_", " ") for name in CLASS_CHECKS), "evidence", "action"),
                          [(f"`{label(row['id'])}`", *(row[name] for name in CLASS_CHECKS), ", ".join(row["evidence"]), action(row)) for row in report["classes"]]))
    if report["passing_classes"]:
        part.append("Passing classes/files: " + "; ".join(f"`{label(item)}`" for item in report["passing_classes"]))
    if len(part) == 1:
        part.append("The diff adds no file, declaration or nested type.")
    out.append("\n\n".join(part))
    if report["conflicts"]:
        out.append("### Conflicting proposals\n\n" + "\n".join(f"- {item}" for item in report["conflicts"]))
    out.append("### Not reached\n\n" + ("\n".join(f"- {item}" for item in report["uncovered"]) or "Nothing was reported as uncovered."))
    out.append("## Proposed code edits\n\n" + (
        f"{edits_text(report['edits'])}\n\nApproach: {report['approach']}\n\nNetwork: {report['network']}" if report["edits"] else "None"))
    out.append(_ask(report["questions"]))
    return "\n\n".join(out)


def edits_text(rows):
    return "\n".join(
        f"- `{row['id']}` at `{row['anchor']}` ({row['requirement']}): {row['change']} Result: {row['expected_result']} Reason: {row['reason']} "
        f"Evidence: {', '.join(row['evidence'])}.{' Depends on ' + ', '.join(row['depends']) + '.' if row['depends'] else ''}" for row in rows)


def _ask(questions):
    return "## Questions for the owner\n\n" + ("\n".join(
        f"- `{row['id']}` ({row['kind']}): {row['question']} Evidence needed: {row['needed_evidence']} Blocks: {row['blocks']}" for row in questions) or "None")


def decisions(report, outside):
    """The owner's open decisions: the reviewer's questions, and the approval that an edit outside the hunks needs."""
    out = [{key: row[key] for key in ("question", "needed_evidence", "blocks")} for row in report["questions"]]
    for row in outside:
        out.append({"question": f"May {row['id']} at {row['anchor']}, outside the reviewed hunks, be carried out? {row['change']}",
                    "needed_evidence": "The owner's approval of a change outside the reviewed hunks.",
                    "blocks": f"Applying {row['id']} and closing the finding that names it."})
    return out


def plan_of(report, *, reviewed, cited, outside, extra_decisions=()):
    """The report's grounded fixes in the shape of a make-plan2 `plan.json`. Nothing is added that the reviewer did not state."""
    inside = [row for row in report["edits"] if row["id"] not in {item["id"] for item in outside}]
    by_path = {}
    for row in inside:
        path, _, line, _ = cite(row["anchor"])
        source = [{"path": path, "line": line}]
        for value in row["evidence"]:
            at, side, first, _ = cite(value)
            if side == "new" and {"path": at, "line": first} not in source:
                source.append({"path": at, "line": first})
        by_path.setdefault(path, []).append({
            "requirement": row["requirement"], "target": row["anchor"], "change": row["change"], "expected_result": row["expected_result"],
            "reason": row["reason"], "evidence": {"explanation": f"The lines of the reviewed snapshot that the reviewer cites for {row['id']}: {', '.join(row['evidence'])}.",
                                                  "source": source}})
    kept = {row["id"] for row in inside}
    phases, verification = [], []
    for row in report["defects"]:
        if set(row["edits"]) & kept:
            phases.append({"title": f"Fix defect {row['id']} at {row['at']}", "test_first": row["regression_test"],
                           "then": f"Apply {', '.join(e for e in row['edits'] if e in kept)}."})
            verification.append(f"Planned: {row['regression_test']} Expected: {row['expected']}")
    rest = [row for row in inside if not any(row["id"] in defect["edits"] for defect in report["defects"])]
    if rest:
        paths = ", ".join(dict.fromkeys(cite(row["anchor"])[0] for row in rest))
        phases.append({"title": "Apply the other proposed edits", "test_first": f"Run the tests that cover {paths} before the edits.",
                       "then": f"Apply {', '.join(row['id'] for row in rest)}, then run the same tests again."})
        verification += [f"Planned: after {row['id']}, check at {row['anchor']}: {row['expected_result']}" for row in rest]
    stacks = []
    for row in report["behaviors"]:
        frames = [frame_of(step) for step in row["trace"]] if row["category"] == "defect" else []
        if frames and all(frames) and all(frame["line"] in cited.get(frame["path"], {}) for frame in frames):
            stacks.append({"flow": row["name"], "trigger": row["trace"][0], "observable_result": row["result"], "current": frames, "proposed": []})
    return {"summary": f"Remediation proposed by an independent review of {reviewed}. Line numbers are those of that reviewed state.",
            "approach": report["approach"] or "No change is grounded; the open decisions come first.",
            "file_changes": [{"path": path, "changes": changes} for path, changes in by_path.items()], "call_stacks": stacks if by_path else [],
            "phases": phases, "network": report["network"] or "No change is proposed, so no request is affected.",
            "verification": verification, "open_decisions": [*decisions(report, outside), *extra_decisions]}


def frame_of(step):
    found = cite(step)
    match = found and found[1] == "new" and re.match(r"^\S.*?:\d+(?:-\d+)?\s+([^:]+):\s+(.+)$", step.strip(), re.DOTALL)
    return {"path": found[0], "symbol": match[1].strip(), "line": found[2], "via": match[2].strip()} if match else None
