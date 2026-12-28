import json
import math
import re

from evidence import repo_path


PLAN_VERIFICATION = (
    "If `file_changes` is empty, record the missing evidence or decisions in `open_decisions` and "
    "leave `phases` and `verification` empty. A runnable baseline test does not itself ground a proposed "
    "file change. For grounded proposed file changes, require both `phases` and `verification` to be nonempty."
)

PLAN_FORMAT = """Return a single object with this shape:
{
  "summary": "requirements and verified baseline",
  "approach": "compare viable approaches and choose the smallest complete change",
  "file_changes": [{"path":"repository-relative path","changes":[{
    "requirement":"acceptance criterion", "target":"symbol or location",
    "change":"one behavior and when it applies", "expected_result":"observable result",
    "reason":"why needed", "evidence":{"explanation":"what the source proves","source":[{"path":"...","line":1}]}
  }]}],
  "call_stacks": [{"flow":"behavior","trigger":"entry point","observable_result":"result",
    "current":[{"path":"...","symbol":"...","line":1,"via":"direct call, observer, event, etc."}],
    "proposed":[{"current":0,"via":"changed connection"}, {"path":"...","symbol":"...","line":null,"via":"..."}]
  }],
  "phases": [{"title":"...", "test_first":"baseline failure or regression check", "then":"change"}],
  "network": "affected requests, triggers and response authority, or why none",
  "verification": ["reproducible setup, action and expected result; status planned"],
  "open_decisions": [{"question":"unconfirmed fact or choice", "needed_evidence":"how to resolve it",
    "blocks":"specific dependent work that must wait"}]
}
Use English prose only for changes; no implementation source, even unfenced, patches, or diffs.
Group changes by path. Cite supplied numbered baseline lines in evidence.source. If a change is
grounded directly in the request, use {"requirement":"verbatim excerpt of the confirmed request"} as its
evidence instead. Put source references in evidence.source, and use prose to explain what they prove.
Existing frames must cite a numbered baseline line actually present in the evidence and name the
enclosing symbol. In `proposed`, use `{"current":0}` to reuse the location and connection of frame
0 in this stack's `current` list. Update affected indices when you change the `current` list.
Add `via` only when that connection changes. Use a full frame for a different location.
Explain every edge and don't invent missing frames. Null is for a new proposed
symbol in a changed file. A new or removed flow can leave one side empty. Use no call stacks for
work without a runtime flow. Do not treat proposals or unverified contracts as current facts.
State each behavioral rule and its result once, where the change or blocker is described. Use a
short criterion or symbol name when another section refers to it. Use verification for concrete
actions and assertions; use phases for order instead of copying verification steps. Keep each
source citation and blocker needed to act on the plan.
""" + PLAN_VERIFICATION + """
For proposed changes, plan tests at the project's established levels, through each real entry point
where possible; state preconditions, fixtures, actions and expected results, including relevant edge cases.
"""

FINDINGS_FORMAT = (
    'Use {"findings":[{"issue":"specific defect","evidence":"plan plus source or requirement",'
    '"fix":"concrete correction","confidence":100}]}. Include only corrections for which the evidence '
    'establishes both the defect and the correction. Omit uncertain proposals. Use an empty list if no '
    'correction qualifies. Never invent evidence.'
)
IMPLEMENTATION_SOURCE = re.compile(
    r"^[ \t]*(?:(?:async|suspend|public|private|internal|protected|override|open|inline|"
    r"operator|infix|tailrec|final|export|default)[ \t]+)*(?:def|fun|function)[ \t]+\w+[ \t]*\("
    r"|^[ \t]*(?:const|let|var)[ \t]+[$\w]+[ \t]*=[ \t]*[^\r\n;]+;[ \t]*$"
    r"|^[ \t]*return(?:[ \t]+[^\r\n;]+)?;[ \t]*$",
    re.MULTILINE,
)


def reject_nonfinite(_):
    raise ValueError("JSON numbers must be finite")


def finite_float(value):
    parsed = float(value)
    if not math.isfinite(parsed):
        reject_nonfinite(value)
    return parsed


def unique_object(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("JSON objects cannot contain duplicate keys")
    return result


def parse(text):
    text = text.strip()
    if text.startswith("```json\n") and text.endswith("\n```"):
        text = text[len("```json\n"):-len("\n```")]
    result = json.loads(text, object_pairs_hook=unique_object, parse_constant=reject_nonfinite,
                        parse_float=finite_float)
    if not isinstance(result, dict):
        raise ValueError("Expected a JSON object")
    json.dumps(result, ensure_ascii=False).encode("utf-8")
    return result


def text(value):
    return isinstance(value, str) and bool(value.strip())


def rows(obj, key, *fields, allow_empty=False):
    items = obj.get(key)
    if (not isinstance(items, list) or (not items and not allow_empty)
            or any(not isinstance(item, dict) or any(not text(item.get(field)) for field in fields)
                   for item in items)):
        raise ValueError(f"{key} must contain objects with nonempty {', '.join(fields)} text")
    return items


def check_findings(report):
    if report.keys() != {"findings"}:
        raise ValueError("Return only findings")
    findings = rows(report, "findings", "issue", "evidence", "fix", allow_empty=True)
    for finding in findings:
        if (set(finding) != {"issue", "evidence", "fix", "confidence"}
                or type(finding["confidence"]) is not int or finding["confidence"] != 100):
            raise ValueError("Use only issue, evidence, fix and integer confidence 100 per finding. "
                             "Omit unsupported corrections; do not simply raise their scores.")


def strings(obj, key, *, allow_empty=False):
    items = obj.get(key)
    if not isinstance(items, list) or (not items and not allow_empty) or not all(map(text, items)):
        raise ValueError(f"{key} must be an array of nonempty strings")
    return items


def exact_ids(items, count):
    if len(items) != count or any(type(item.get("id")) is not int for item in items) or (
            {item["id"] for item in items} != set(range(1, count + 1))):
        raise ValueError(f"Return one entry for each ID from 1 to {count}")


def plan_fields(obj, *descriptions, structured=()):
    if obj.keys() != set(descriptions).union(structured):
        raise ValueError(f"Unexpected or missing plan fields; expected {', '.join((*descriptions, *structured))}")
    for field in descriptions:
        prose(obj[field], field)


def prose(value, field, *, quote=False):
    if not text(value) or "```" in value or any(
            line.lstrip().startswith(("~~~", "diff --git ", "@@", "--- ", "+++ "))
            for line in value.splitlines()):
        raise ValueError(f"{field} must be nonempty prose without code fences or diffs")
    if not quote and IMPLEMENTATION_SOURCE.search(value):
        raise ValueError(f"{field} must be functional prose without implementation source")


def supplied_line(evidence, path, line):
    return repo_path(path) and type(line) is int and line in evidence.get(path, {})


class PlanValidationError(ValueError):
    def __init__(self, reason, detail):
        super().__init__(f"{reason}: {detail}")
        self.reason = reason


class MissingPlanSource(PlanValidationError):
    def __init__(self, missing):
        reason, path, line = missing[0]
        super().__init__(reason, f"{path}:{line}")
        self.references = {(path, line) for _, path, line in missing}


def check_plan(plan, evidence, *, request=""):
    missing = []

    def require_line(reason, path, line):
        if not repo_path(path) or type(line) is not int or line < 1:
            raise PlanValidationError(reason, f"{path}:{line}")
        if not supplied_line(evidence, path, line):
            missing.append((reason, path, line))

    plan_fields(plan, "summary", "approach", "network",
                structured=("open_decisions", "file_changes", "phases", "verification", "call_stacks"))
    decisions = rows(plan, "open_decisions", "question", "needed_evidence", "blocks", allow_empty=True)
    for decision in decisions:
        plan_fields(decision, "question", "needed_evidence", "blocks")
    changes = rows(plan, "file_changes", "path", allow_empty=bool(decisions))
    changed = set()
    for entry in changes:
        plan_fields(entry, structured=("path", "changes"))
        path = entry["path"]
        if not repo_path(path) or path in changed:
            raise PlanValidationError("Use one object per repository-relative path", path)
        changed.add(path)
        for change in rows(entry, "changes"):
            plan_fields(change, "requirement", "target", "change", "expected_result", "reason",
                        structured=("evidence",))
            basis = change["evidence"]
            if not isinstance(basis, dict):
                raise ValueError("Change evidence must identify supplied source or an explicit requirement")
            if basis.keys() == {"requirement"}:
                prose(basis["requirement"], "evidence requirement", quote=True)
                if basis["requirement"].strip() not in request:
                    raise ValueError("Change evidence must quote an explicit requirement from the request")
                continue
            plan_fields(basis, "explanation", structured=("source",))
            for cite in rows(basis, "source"):
                plan_fields(cite, structured=("path", "line"))
                require_line("Change evidence must cite a supplied baseline line", cite["path"], cite["line"])
    phases = rows(plan, "phases", allow_empty=not changes)
    verification = strings(plan, "verification", allow_empty=not changes)
    if not changes and (phases or verification):
        raise ValueError("A plan with no grounded changes must leave phases and verification empty")
    for phase in phases:
        plan_fields(phase, "title", "test_first", "then")
    for step in verification:
        prose(step, "verification")
    for stack in rows(plan, "call_stacks", "flow", "trigger", "observable_result", allow_empty=True):
        plan_fields(stack, "flow", "trigger", "observable_result", structured=("current", "proposed"))
        current = rows(stack, "current", allow_empty=True)
        proposed = rows(stack, "proposed", allow_empty=True)
        if not (current or proposed):
            raise PlanValidationError("Missing frames", stack["flow"])
        for key, frames in (("current", current), ("proposed", proposed)):
            for frame in frames:
                if key == "proposed" and "current" in frame:
                    index = frame["current"]
                    if type(index) is not int or not 0 <= index < len(current):
                        raise ValueError("A proposed frame reference must identify a current frame in the same stack")
                    descriptions = ("via",) if "via" in frame else ()
                    plan_fields(frame, *descriptions, structured=("current",))
                    continue
                plan_fields(frame, "symbol", "via", structured=("path", "line"))
                path, line = frame["path"], frame["line"]
                if line is None and key == "proposed" and repo_path(path) and path in changed:
                    continue
                require_line("Frame must cite a supplied baseline line", path, line)
    if missing:
        raise MissingPlanSource(missing)


def compact_call_stacks(plan):
    for stack in plan["call_stacks"]:
        locations = {(frame["path"], frame["symbol"], frame["line"]): index
                     for index, frame in enumerate(stack["current"])}
        for index, frame in enumerate(stack["proposed"]):
            if "current" not in frame:
                existing = locations.get((frame["path"], frame["symbol"], frame["line"]))
                if existing is not None:
                    reuse = {"current": existing}
                    if frame["via"] != stack["current"][existing]["via"]:
                        reuse["via"] = frame["via"]
                    stack["proposed"][index] = reuse
