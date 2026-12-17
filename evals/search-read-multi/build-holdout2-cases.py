#!/usr/bin/env python3
"""Builds cases-holdout2.jsonl and grader-examples-holdout2.jsonl: the second held-out test set of the adoption evaluation
(eval-plan-adoption.md, amendment of section 4).

    python3 -I build-holdout2-cases.py --pin DIR --out-dir DIR

DIR of --pin is a clean checkout of the pinned commit (269fdd8). The first held-out set (cases-holdout.jsonl) was read after `ag1` failed
on it, so it joined the dev pool; this set replaces it and was built before any later variant ran. Its names are used by neither
cases-context.jsonl nor cases-holdout.jsonl, and two of its three primary prompts give bare names without files or search patterns.
Every expected value is computed here from the files of that checkout; a value that cannot be computed unambiguously stops the build.
No model is called.
"""
import argparse, json, os, re, sys

p = argparse.ArgumentParser()
p.add_argument("--pin", required=True)
p.add_argument("--out-dir", required=True)
args = p.parse_args()
PIN = os.path.abspath(args.pin)
SOURCE = "written from the apana-plugin repository at commit 269fdd8; every expected value was computed by build-holdout2-cases.py on a clean checkout of it"
USED_NAMES = {
    # cases-context.jsonl
    "SAFE_JEV_ENV", "LEGACY_JEV_SCOPE_NOTE", "SUBAGENT_LINE", "MAX_NOTES", "WINDOW", "POLL_MS", "MAX_INLINE_BYTES", "PROJECT_TOOLS",
    "PERMISSIONS", "USAGE", "CAPS", "addNote", "parseHandoff", "storedIntent", "readArchive", "CONFIRM_MS", "findBox",
    # cases-holdout.jsonl
    "backup", "exec", "generatedIntact", "handleNudgeHook", "LIST_TIMEOUT_MS", "MAX_RESULTS", "DEFAULT_TOP", "UNKNOWN_WINDOW_INLINE_BYTES",
    "chooseShell", "globalFiles", "literal", "MIN_NAME", "EDITS_REFUSED", "SHOW_CHARS", "markdownSection",
}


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


def one_declaration(name):
    hits = find_all(rf"^(?:export )?const {re.escape(name)} = ")
    if len(hits) != 1:
        sys.exit(f"{name}: expected one declaration, found {hits}")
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
    clash = set(names) & USED_NAMES
    if clash:
        sys.exit(f"names also used by the dev pool: {clash}")
    return names


# ---- primary 1: the doc comment above a function, bare names --------------------------------------------------------------------------
h1 = fresh(["reminderText", "clopperPearson", "unquote", "recommendedContext"])
doc = {n: jsdoc_above(n)[1] for n in h1}
assert len({jsdoc_above(n)[0] for n in h1}) == 4, "four different files"
add_case("ho2-jsdoc-above-4", "normal", True,
         "What does the doc comment say that sits on the line right before the definition of each of these functions: reminderText, clopperPearson, unquote, recommendedContext? Each is defined once and its doc comment is one line, /** TEXT */. Answer with TEXT only, exactly. Reply with only a JSON object (no prose, no code fence): " + J({n: "..." for n in h1}),
         [str_check(f"{n}-doc", n, doc[n]) for n in h1], "; ".join(f"{n}: {doc[n]}" for n in h1),
         "Bare names: the model must locate four definitions and read the line above each.", "Computed with build-holdout2-cases.py (the line above the definition).")
add_example("ho2-jsdoc-above-4", "valid", J(doc), "the exact answer", 1)
add_example("ho2-jsdoc-above-4", "invalid", J({**doc, "unquote": doc["reminderText"]}), "the comment of another function", 1)
add_example("ho2-jsdoc-above-4", "invalid", J({**doc, "clopperPearson": "/** " + doc["clopperPearson"] + " */"}), "the comment markers kept", 2)

# ---- primary 2: the first line of a function body, bare names ---------------------------------------------------------------------------
h2 = fresh(["sidebarLabel", "loopReset", "artifactDigest", "pathState"])
body = {n: first_body_line(n)[1] for n in h2}
assert len({first_body_line(n)[0] for n in h2}) == 4, "four different files"
assert len(set(body.values())) == 4
add_case("ho2-first-body-line-4", "normal", True,
         "Show me how each of these functions begins: sidebarLabel, loopReset, artifactDigest and pathState. Each is defined once; give the first non-blank line inside its body, without the spaces at the start and end. Reply with only a JSON object (no prose, no code fence): " + J({n: "..." for n in h2}),
         [str_check(f"{n}-first-line", n, body[n]) for n in h2], "; ".join(f"{n}: {body[n]}" for n in h2),
         "Bare names: the answer is the line after each of four definitions in four files.", "Computed with build-holdout2-cases.py: the first non-blank line after the signature line.")
add_example("ho2-first-body-line-4", "valid", J(body), "the exact answer", 1)
add_example("ho2-first-body-line-4", "invalid", J({**body, "loopReset": body["pathState"]}), "the first line of another function", 1)

# ---- primary 3: the function around the single use of a constant, bare names -------------------------------------------------------------
h3 = fresh(["ADAPTER_SKILLS", "GO_MIN", "HANDOVER_TIMEOUT_MS", "MEANING"])
fn = {}
for name in h3:
    path, _ = one_declaration(name)
    u = uses(name, path)
    if len(u) != 1:
        sys.exit(f"{name} in {path}: expected one use, found {u}")
    fn[name] = enclosing_function(path, u[0])
assert len({one_declaration(n)[0] for n in h3}) == 4, "four different files"
assert len(set(fn.values())) == 4
add_case("ho2-enclosing-fn-4", "normal", True,
         "The constants ADAPTER_SKILLS, GO_MIN, HANDOVER_TIMEOUT_MS and MEANING are each declared once, and each is used on just one other line of the file that declares it. Which function is each of those lines in? Give the name from the nearest `function NAME(` line above the use. Reply with only a JSON object (no prose, no code fence): " + J({n: "..." for n in h3}),
         [str_check(f"{n}-fn", n, fn[n]) for n in h3], "; ".join(f"{n}: {fn[n]}" for n in h3),
         "Bare names: four declarations to locate, one use each, inside a function that starts above it.", "Computed with build-holdout2-cases.py: the nearest `function NAME(` above the single use, checked to be still open at that line.")
add_example("ho2-enclosing-fn-4", "valid", J(fn), "the exact answer", 1)
add_example("ho2-enclosing-fn-4", "invalid", J({**fn, "GO_MIN": fn["MEANING"]}), "the function of another constant", 1)

# ---- controls ----------------------------------------------------------------------------------------------------------------------------
vals = {}
for n, path in [("TIMEOUT_MS", "private/opencode/compaction.mjs"), ("RETRY_MS", "private/opencode-auto/tui.mjs"), ("RECOMMENDED_ROUNDS", "private/opencode/make-plan-tui.mjs")]:
    fresh([n])
    hits = [h for h in find_all(rf"^const {n} = ") if h[0] == path]
    m = len(hits) == 1 and re.match(rf"^const {n} = ([0-9_]+);", lines_of(path)[hits[0][1] - 1])
    if not m:
        sys.exit(f"{n} in {path}: not one numeric declaration line {hits}")
    vals[n] = (path, int(m.group(1).replace("_", "")))
add_case("ho2-control-values-3", "edge", False,
         "What number is each of these constants set to? Each is declared on a single line as `const NAME = NUMBER;`: " + "; ".join(f"{n} in {p}" for n, (p, _) in vals.items()) + ". Write the numbers without underscores. Reply with only a JSON object (no prose, no code fence) of numbers: " + J({n: 0 for n in vals}),
         [num_check(f"{n}-value", n, v) for n, (_, v) in vals.items()], "; ".join(f"{n}: {v}" for n, (_, v) in vals.items()),
         "Control: the declaration lines hold the answer.", "Computed with build-holdout2-cases.py (the declaration lines).")
add_example("ho2-control-values-3", "valid", J({n: v for n, (_, v) in vals.items()}), "the exact answer", 1)
add_example("ho2-control-values-3", "invalid", J({**{n: v for n, (_, v) in vals.items()}, "RETRY_MS": vals["RETRY_MS"][1] * 10}), "a digit too many", 1)

fresh(["KEPT_SKILLS"])
ks = one_declaration("KEPT_SKILLS")
add_case("ho2-control-locate-const", "edge", False,
         "Which file declares the constant KEPT_SKILLS, and on which line? Give the path relative to the repository root, without a leading ./ , and the 1-based line number. Reply with only a JSON object (no prose, no code fence): {\"file\": \"...\", \"line\": 0}",
         [str_check("file", "file", ks[0]), num_check("line", "line", ks[1])], f"{ks[0]} line {ks[1]}", "Control: one search, no context.", "Computed with build-holdout2-cases.py.")
add_example("ho2-control-locate-const", "valid", J({"file": ks[0], "line": ks[1]}), "the exact answer", 1)
add_example("ho2-control-locate-const", "invalid", J({"file": ks[0], "line": ks[1] + 1}), "the line after the declaration", 1)

os.makedirs(args.out_dir, exist_ok=True)
with open(os.path.join(args.out_dir, "cases-holdout2.jsonl"), "w", encoding="utf8") as fh:
    for c in cases:
        fh.write(json.dumps(c, ensure_ascii=False) + "\n")
with open(os.path.join(args.out_dir, "grader-examples-holdout2.jsonl"), "w", encoding="utf8") as fh:
    for e in examples:
        fh.write(json.dumps(e, ensure_ascii=False) + "\n")
print(len(cases), "cases", len(examples), "examples")
for c in cases:
    print(c["id"], c["should_trigger"], "|", c["expected"][:240])
