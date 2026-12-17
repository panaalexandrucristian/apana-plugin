#!/usr/bin/env python3
"""Builds cases-holdout.jsonl and grader-examples-holdout.jsonl: the held-out test set of the adoption evaluation (eval-plan-adoption.md).

    python3 -I build-holdout-cases.py --pin DIR --out-dir DIR

DIR of --pin is a clean checkout of the pinned commit (269fdd8). The names and files are not used by cases-context.jsonl, and the set was
built before any variant of the adoption evaluation ran, so that no wording is tuned on it. Every expected value is computed here from the
files of that checkout; a value that cannot be computed unambiguously stops the build. No model is called.
"""
import argparse, json, os, re, sys

p = argparse.ArgumentParser()
p.add_argument("--pin", required=True)
p.add_argument("--out-dir", required=True)
args = p.parse_args()
PIN = os.path.abspath(args.pin)
SOURCE = "written from the apana-plugin repository at commit 269fdd8; every expected value was computed by build-holdout-cases.py on a clean checkout of it"
DEV_NAMES = {"SAFE_JEV_ENV", "LEGACY_JEV_SCOPE_NOTE", "SUBAGENT_LINE", "MAX_NOTES", "WINDOW", "POLL_MS", "MAX_INLINE_BYTES", "PROJECT_TOOLS",
             "PERMISSIONS", "USAGE", "CAPS", "addNote", "parseHandoff", "storedIntent", "readArchive", "CONFIRM_MS", "findBox"}


def lines_of(path):
    with open(os.path.join(PIN, path), encoding="utf8") as fh:
        return fh.read().split("\n")


def find_all(pattern):
    """(path, 1-based line) of every line of every .mjs/.js/.py file that matches the regex."""
    rx = re.compile(pattern)
    found = []
    for root, dirs, files in os.walk(PIN):
        dirs[:] = [d for d in dirs if d != ".git"]
        for f in files:
            if f.endswith((".mjs", ".js", ".py")):
                rel = os.path.relpath(os.path.join(root, f), PIN)
                for i, line in enumerate(lines_of(rel), 1):
                    if rx.search(line):
                        found.append((rel, i))
    return found


def one_definition(name):
    hits = find_all(rf"^\s*(?:export )?(?:async )?function {re.escape(name)}\(")
    if len(hits) != 1:
        sys.exit(f"{name}: expected one definition, found {hits}")
    return hits[0]


def jsdoc_above(name):
    path, n = one_definition(name)
    m = re.match(r"^\s*/\*\* (.*) \*/\s*$", lines_of(path)[n - 2])
    if not m or re.search(r'["\\`]', m.group(1)):
        sys.exit(f"{name}: the line above is not a one-line /** */ comment without quotes")
    return path, m.group(1)


def uses(name, path):
    return [i for i, line in enumerate(lines_of(path), 1) if re.search(rf"\b{re.escape(name)}\b", line) and not re.match(rf"^(?:export )?const {re.escape(name)} = ", line)]


def enclosing_function(path, line):
    L = lines_of(path)
    for i in range(line - 1, -1, -1):
        m = re.match(r"^(\s*)(?:export\s+)?(?:async\s+)?function\s+(\w+)\s*\(", L[i])
        if m:
            indent = m.group(1)
            for j in range(i + 1, len(L)):
                if L[j] == indent + "}":
                    if j + 1 <= line:
                        sys.exit(f"{path}:{line}: nearest function {m.group(2)} closed before the line")
                    return m.group(2)
            sys.exit(f"{path}: no closing line for {m.group(2)}")
    sys.exit(f"{path}:{line}: no enclosing function")


def first_body_line(name):
    path, n = one_definition(name)
    L = lines_of(path)
    if not L[n - 1].rstrip().endswith("{"):
        sys.exit(f"{name}: signature does not end with an opening brace")
    for k in range(n, len(L)):
        if L[k].strip():
            text = L[k].strip()
            if re.search(r'["\\]', text):
                sys.exit(f"{name}: first body line has a quote or backslash: {text}")
            return path, text
    sys.exit(f"{name}: empty body")


def jx(s):
    return re.escape(s).replace("\\ ", " ")


def str_check(cid, key, text):
    return {"id": cid, "type": "regex", "pattern": rf'"{key}"\s*:\s*"{jx(text)}"'}


def num_check(cid, key, value):
    return {"id": cid, "type": "regex", "pattern": rf'"{key}"\s*:\s*{value}\b(?!\.)'}


PREFIX = "You are in a checkout of a software repository (your working directory). Answer from the repository files only. "
cases, examples = [], []
J = json.dumps


def add_case(cid, category, trigger, prompt, checks, expected, why, notes):
    cases.append({"id": cid, "category": category, "should_trigger": trigger, "split": "test", "label_status": "uncertain",
                  "input": {"prompt": PREFIX + prompt}, "checks": checks, "expected": expected, "source": SOURCE, "why": why, "notes": notes})


def add_example(case, kind, output, note, n):
    valid = kind == "valid"
    examples.append({"example_id": f"ex-{case}-{kind}{n}", "case_id": case, "response": {"output": output}, "label": "pass" if valid else "fail",
                     "label_source": "known-valid" if valid else "known-invalid", "note": note})


def fresh(names):
    clash = set(names) & DEV_NAMES
    if clash:
        sys.exit(f"names also used by the dev set: {clash}")
    return names


# ---- primary 1: the one-line doc comment above a function ------------------------------------------------------------------------
h1 = fresh(["backup", "exec", "generatedIntact", "handleNudgeHook"])
doc = {n: jsdoc_above(n)[1] for n in h1}
assert len({jsdoc_above(n)[0] for n in h1}) == 4, "four different files"
add_case("ho-jsdoc-above-4", "normal", True,
         "Four functions, each defined once: backup, exec, generatedIntact and handleNudgeHook. Directly above each definition there is a one-line doc comment of the form /** TEXT */. Give TEXT for each, exactly, without the /** and */ and the spaces next to them. Reply with only a JSON object (no prose, no code fence): " + J({n: "..." for n in h1}),
         [str_check(f"{n}-doc", n, doc[n]) for n in h1], "; ".join(f"{n}: {doc[n]}" for n in h1),
         "Four definitions in four files; the answer is on the line above each.", "Computed with build-holdout-cases.py (the line above the definition).")
add_example("ho-jsdoc-above-4", "valid", J(doc), "the exact answer", 1)
add_example("ho-jsdoc-above-4", "invalid", J({**doc, "exec": doc["backup"]}), "the comment of another function", 1)
add_example("ho-jsdoc-above-4", "invalid", J({**doc, "handleNudgeHook": "/** " + doc["handleNudgeHook"] + " */"}), "the comment markers kept", 2)

# ---- primary 2: the function around the single use of a constant -------------------------------------------------------------------
h2 = [("LIST_TIMEOUT_MS", "private/opencode-auto/server.mjs"), ("MAX_RESULTS", "private/opencode/connect-openrouter-tui.mjs"),
      ("DEFAULT_TOP", "skills/variant-check/scripts/variants.mjs"), ("UNKNOWN_WINDOW_INLINE_BYTES", "private/opencode/advisor.mjs")]
fresh([n for n, _ in h2])
fn = {}
for name, path in h2:
    u = uses(name, path)
    if len(u) != 1:
        sys.exit(f"{name} in {path}: expected one use, found {u}")
    fn[name] = enclosing_function(path, u[0])
assert len(set(fn.values())) == 4
add_case("ho-enclosing-fn-4", "normal", True,
         "Each of these constants appears on exactly one line of its file besides its own declaration: " + "; ".join(f"{n} in {p}" for n, p in h2) + ". For each, name the function that line is in: the nearest `function NAME(` declaration above it. Reply with only a JSON object (no prose, no code fence): " + J({n: "..." for n, _ in h2}),
         [str_check(f"{n}-fn", n, fn[n]) for n, _ in h2], "; ".join(f"{n}: {fn[n]}" for n, _ in h2),
         "Four uses in four files, each inside a function that starts above it.", "Computed with build-holdout-cases.py: the nearest `function NAME(` above the single use, checked to be still open at that line.")
add_example("ho-enclosing-fn-4", "valid", J(fn), "the exact answer", 1)
add_example("ho-enclosing-fn-4", "invalid", J({**fn, "MAX_RESULTS": fn["DEFAULT_TOP"]}), "the function of another constant", 1)

# ---- primary 3: the first line of a function body ------------------------------------------------------------------------------------
h3 = fresh(["chooseShell", "globalFiles", "literal"])
body = {n: first_body_line(n)[1] for n in h3}
assert len(set(body.values())) == 3
add_case("ho-first-body-line-3", "normal", True,
         "The functions chooseShell, globalFiles and literal are each defined once, on a line that ends with an opening brace. For each, copy the first non-blank line after that line, with the spaces at both ends removed. Reply with only a JSON object (no prose, no code fence): " + J({n: "..." for n in h3}),
         [str_check(f"{n}-first-line", n, body[n]) for n in h3], "; ".join(f"{n}: {body[n]}" for n in h3),
         "The answer is the line after the match, in three files.", "Computed with build-holdout-cases.py: the first non-blank line after the signature line.")
add_example("ho-first-body-line-3", "valid", J(body), "the exact answer", 1)
add_example("ho-first-body-line-3", "invalid", J({**body, "chooseShell": body["globalFiles"]}), "the first line of another function", 1)

# ---- controls ----------------------------------------------------------------------------------------------------------------------------
vals = {"MIN_NAME": ("private/class-graph-nudge/classify.mjs", 4), "EDITS_REFUSED": ("skills/review-diff/scripts/diff-target.mjs", 5),
        "SHOW_CHARS": ("skills/variant-check/scripts/variants.mjs", 120)}
fresh(list(vals))
for n, (path, v) in vals.items():
    hits = [h for h in find_all(rf"^const {n} = ") if h[0] == path]
    m = len(hits) == 1 and re.match(rf"^const {n} = ([0-9_]+);", lines_of(path)[hits[0][1] - 1])
    assert m and int(m.group(1).replace("_", "")) == v, (n, hits)
add_case("ho-control-values-3", "edge", False,
         "Give the numeric value of each of these constants, each declared on one line as `const NAME = NUMBER;`: " + "; ".join(f"{n} in {p}" for n, (p, _) in vals.items()) + ". Reply with only a JSON object (no prose, no code fence) of numbers: " + J({n: 0 for n in vals}),
         [num_check(f"{n}-value", n, v) for n, (_, v) in vals.items()], "; ".join(f"{n}: {v}" for n, (_, v) in vals.items()),
         "Control: the declaration line holds the answer.", "Computed with build-holdout-cases.py (the declaration lines).")
add_example("ho-control-values-3", "valid", J({n: v for n, (_, v) in vals.items()}), "the exact answer", 1)
add_example("ho-control-values-3", "invalid", J({**{n: v for n, (_, v) in vals.items()}, "SHOW_CHARS": 12}), "a digit missing", 1)

ms = one_definition("markdownSection")
add_case("ho-control-locate-fn", "edge", False,
         "In which file and on which line is the function markdownSection defined? Give the path relative to the repository root, without a leading ./ , and the 1-based line number of the line that starts the definition. Reply with only a JSON object (no prose, no code fence): {\"file\": \"...\", \"line\": 0}",
         [str_check("file", "file", ms[0]), num_check("line", "line", ms[1])], f"{ms[0]} line {ms[1]}", "Control: one search, no context.", "Computed with build-holdout-cases.py.")
add_example("ho-control-locate-fn", "valid", J({"file": ms[0], "line": ms[1]}), "the exact answer", 1)
add_example("ho-control-locate-fn", "invalid", J({"file": ms[0], "line": ms[1] - 1}), "the doc comment line instead of the definition", 1)

os.makedirs(args.out_dir, exist_ok=True)
with open(os.path.join(args.out_dir, "cases-holdout.jsonl"), "w", encoding="utf8") as fh:
    for c in cases:
        fh.write(json.dumps(c, ensure_ascii=False) + "\n")
with open(os.path.join(args.out_dir, "grader-examples-holdout.jsonl"), "w", encoding="utf8") as fh:
    for e in examples:
        fh.write(json.dumps(e, ensure_ascii=False) + "\n")
print(len(cases), "cases", len(examples), "examples")
for c in cases:
    print(c["id"], c["should_trigger"], "|", c["expected"][:220])
