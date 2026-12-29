"""The reviewed snapshot: its inventory, and exact source served from it with a record of every line shown."""

import hashlib
import json
import os
import re
import shutil
import stat
import subprocess
from functools import cached_property
from pathlib import Path

HERE = Path(__file__).resolve().parent
DIFF_TARGET = HERE.parents[1] / "review-diff/scripts/diff-target.mjs"
LINE_LIMIT = 400
READ_LINES = 400
FIND_LIMIT = 60
LIST_LIMIT = 200
CONTEXT = 12
WHOLE_FILE = 120
NAMES = 24
TREE_FILES = 150
SECRET_NAMES = re.compile(
    r"(?i)^(\.env.*|.*\.env|\.npmrc|\.netrc|_netrc|\.pgpass|id_(rsa|ed25519|ecdsa).*|.*\.(pem|key|p12|pfx|jks|keystore)|.*(secret|credential).*)$")

BRACE = r"(?:@[\w.]+(?:\([^)]*\))?\s+)*(?:(?:public|private|internal|protected|abstract|sealed|open|final|data|annotation|value|inline|expect|actual|static|partial|export|default|declare|pub(?:\([^)]*\))?|companion|inner|const|unsafe)\s+)*"
TYPE = re.compile(rf"^(\s*){BRACE}(?:enum\s+class|class|interface|object|enum|record|@interface|struct|trait|protocol|actor|mixin)\b(?:\s+([A-Za-z_$][\w$]*))?")
GO_TYPE = re.compile(r"^(\s*)type\s+(\w+)\s+(?:struct|interface)\b")
COMPOSABLE = re.compile(r"^(\s*)(?:(?:public|private|internal|inline)\s+)*fun\s+(?:<[^>]+>\s*)?(?:[\w.]+\.)?([A-Z]\w*)\s*\(")
FUNCTION = re.compile(
    rf"^(\s*){BRACE}(?:(?:suspend|override|operator|infix|tailrec|async|func|fun|function\*?|def|fn)\s+)+(?:\([^)]*\)\s*)?(?:<[^>]+>\s*)?(?:[\w$]+\.)?([A-Za-z_$][\w$]*)\s*[(<]"
    r"|^(\s*)(?:export\s+)?(?:const|let|var|val)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|\w+)\s*=>"
    r"|^(\s+)(?:(?:public|private|protected|static|final|async|synchronized|get|set)\s+)*(?:[\w<>\[\],.?]+\s+)?([A-Za-z_$][\w$]*)\s*\([^;]*\)\s*(?:throws [\w, .]+)?\{\s*$")
CONSTANT = re.compile(r"^()(?:(?:export|public|private|internal|static|final)\s+)*(?:const|let|var|val|static)\s+(?:val\s+)?([A-Za-z_$][\w$]*)|^()([A-Z][A-Z0-9_]+)\s*(?::[^=]+)?=")
NOT_NAMES = {"if", "for", "while", "switch", "catch", "return", "function", "constructor", "super", "else", "do", "try", "with", "when"}
LANGUAGES = {
    **dict.fromkeys(("kt", "kts", "java", "scala", "swift", "cs", "groovy", "dart", "php", "rs", "c", "h", "cc", "cpp", "hpp", "m", "mm"), "brace"),
    **dict.fromkeys(("js", "mjs", "cjs", "jsx", "ts", "mts", "cts", "tsx", "vue", "svelte"), "script"),
    "py": "python", "go": "go", "rb": "ruby",
}
# Files that declare no classes or tests. An extension in neither table is reported as not extracted, never as empty.
NO_DECLARATIONS = {"", "md", "txt", "rst", "adoc", "json", "jsonl", "json5", "jsonc", "yml", "yaml", "toml", "ini", "cfg", "conf", "properties", "xml",
                   "html", "css", "scss", "less", "svg", "csv", "tsv", "lock", "sh", "bash", "zsh", "fish", "ps1", "bat", "sql", "gradle", "pro", "editorconfig",
                   "gitignore", "gitattributes", "dockerignore", "snap", "patch", "diff", "graphql", "proto", "tf", "http", "mk", "cmake"}
SCRIPT_TEST = re.compile(r"^(\s*)(?:it|test)(?:\.\w+)*\s*(?:\(|`)")
NAMED_TEST = {
    "python": re.compile(r"^(\s*)(?:async\s+)?def\s+(test\w*)\s*\("),
    "go": re.compile(r"^(\s*)func\s+(Test\w+|Fuzz\w+|Benchmark\w+)\s*\("),
    "ruby": re.compile(r"^(\s*)(?:it|test|specify)\s+[\"']|^(\s*)def\s+(test_\w+)"),
}
TEST_MARK = re.compile(r"^\s*(?:@(?:[\w.]+\.)?(?:Test|ParameterizedTest|RepeatedTest|TestFactory|TestTemplate)\b|#\[(?:\w+::)*test\b|\[(?:Fact|Theory|Test|TestMethod|TestCase)\b)")
SWIFT_TEST = re.compile(r"^(\s*)(?:\w+\s+)*func\s+(test\w+)\s*\(")
DOUBLE = re.compile(r"(?i)\b(?:mock|fake|stub|spy|double|sinon|monkeypatch|MagicMock|Mockito|mockk)\w*|\b(?:coEvery|every)\s*\{|\bpatch\(|\w(?:Mock|Fake|Stub|Spy)\b")


class Refused(RuntimeError):
    """The snapshot cannot be taken or verified. `code` is the exit code of diff-target.mjs."""

    def __init__(self, message, code=3):
        super().__init__(message)
        self.code = code


def check_path(path):
    parts = path.split("/")
    if any(part in ("", ".", "..") for part in parts) or any(char in path for char in "\\\0\r\n"):
        raise LookupError("not a path inside the review checkout")
    if any(part.lower() == ".git" or SECRET_NAMES.match(part) for part in parts):
        raise LookupError("sensitive path; use an owner-supplied excerpt instead")


def language(path):
    name = path.rsplit("/", 1)[-1]
    extension = name.rsplit(".", 1)[-1].lower() if "." in name else ""
    return LANGUAGES.get(extension) or ("none" if extension in NO_DECLARATIONS else None)


def node(*args, cwd=None):
    program = shutil.which("node")
    if program is None:
        raise Refused("Node is not on PATH, and neither the snapshot nor the isolated reviewer runs without it. "
                      "Use review-diff, which has a manual route without Node", 127)
    return subprocess.run([program, *map(str, args)], cwd=cwd, capture_output=True, text=True, encoding="utf-8")


def declared(line):
    """The name of the function, type or top-level constant that a line declares, if it is one worth searching for."""
    for pattern in (FUNCTION, TYPE, CONSTANT):
        if match := pattern.match(line):
            name = next((group for group in match.groups() if group and group.strip()), None)
            return name if name and name not in NOT_NAMES and len(name) > 2 and not name.startswith("test") else None
    return None


def indent_of(line):
    return len(line) - len(line.lstrip())


def extent(lines, start):
    """The last line of the block that starts at `start` (1-based), by indentation, with its closing line."""
    base = indent_of(lines[start - 1])
    for number in range(start + 1, len(lines) + 1):
        line = lines[number - 1]
        if not line.strip() or indent_of(line) > base:
            continue
        return number if re.match(r"\s*(?:[)\]}]|end\b)", line) else number - 1
    return len(lines)


def test_definitions(path, lines):
    kind = language(path)
    found = []
    for number, line in enumerate(lines, 1):
        if kind == "script" and SCRIPT_TEST.match(line):
            found.append((number, number))
        elif kind in NAMED_TEST and NAMED_TEST[kind].match(line):
            found.append((number, number))
        elif kind == "brace" and SWIFT_TEST.match(line) and path.endswith(".swift"):
            found.append((number, number))
        elif kind == "brace" and TEST_MARK.match(line):
            # The definition is the first declaration after the annotations; the test starts at its mark.
            body = next((n for n in range(number, min(number + 12, len(lines)) + 1)
                         if re.search(r"\b(?:fun|fn|void|Task|public|def)\b.*\(", lines[n - 1]) and not TEST_MARK.match(lines[n - 1])
                         or re.search(r"@Test\b.*\bfun\b", lines[n - 1])), None)
            if body:
                found.append((number, body))
    return [(first, body, extent(lines, body)) for first, body in dict((b, (f, b)) for f, b in reversed(found)).values()]


def declarations(path, lines):
    """New-side type declarations and composables as (line, name, parents), in source order."""
    kind = language(path)
    if kind in (None, "none"):
        return []
    found, open_types, composable = [], [], False
    for number, line in enumerate(lines, 1):
        if not line.strip() or line.lstrip().startswith(("//", "*", "/*", "#")):
            continue
        match = (GO_TYPE if kind == "go" else TYPE).match(line)
        if kind == "ruby":
            match = re.match(r"^(\s*)(?:class|module)\s+([\w:]+)", line)
        name = match and (match.group(2) or ("Companion" if "companion" in line else None))
        if not name and composable and (match := COMPOSABLE.match(line)):
            name = match.group(2)
        if re.match(r"\s*@Composable\b", line):
            composable = True
            if match := COMPOSABLE.match(re.sub(r"@Composable\s+", "", line)):
                name, composable = match.group(2), False
        elif not line.lstrip().startswith("@"):
            composable = False
        depth = indent_of(line)
        # `) : Base() {` closes a parameter list, not the type it belongs to.
        while open_types and depth <= open_types[-1][0] and not line.lstrip().startswith(")"):
            open_types.pop()
        if name:
            found.append((number, name, [parent for _, parent in open_types]))
            open_types.append((depth, name))
    return found


class Snapshot:
    def __init__(self, checkout, target):
        self.target = list(target)
        done = node(HERE / "snapshot.mjs", checkout, *self.target)
        if done.returncode:
            raise Refused(done.stderr.strip().removeprefix("snapshot: ") or "the snapshot failed", done.returncode)
        data = json.loads(done.stdout)
        self.data = data
        self.root = Path(data["root"])
        self.digest, self.base, self.new, self.head = data["digest"], data["base"], data["new"], data["head"]
        self.files, self.states = data["files"], data["states"]
        for file in self.files:
            for path in (file["path"], file["oldPath"]):
                if path is not None:
                    try:
                        check_path(path)
                    except LookupError as error:
                        raise Refused(f"{path}: {error}. Remove it from the review target before starting.") from error
        self.by_path = {file["path"]: file for file in self.files}
        self.served = {"new": {}, "old": {}}
        self.cache = {}
        self.hunks = []
        for file in self.files:
            for hunk in file["hunks"]:
                self.hunks.append({**hunk, "id": f"h{len(self.hunks) + 1}", "path": file["path"]})
        self.bare = [{"id": f"f{n}", "path": file["path"], "file": file}
                     for n, file in enumerate((f for f in self.files if not f["hunks"]), 1)]
        self.unextracted = []
        self.classes = self._classes()
        self.tests = self._tests()

    # ---- verification ----

    def script(self, *args):
        done = node(DIFF_TARGET, "-C", self.root, *args)
        return done.returncode, (done.stdout + done.stderr).strip()

    def verify(self, digest=None):
        """0 only when the checkout still matches the reviewed snapshot."""
        return self.script("verify", digest or self.digest, *self.target)

    # ---- exact source ----

    def git(self, *args, accepted=(0,)):
        done = subprocess.run(["git", "--no-replace-objects", "-C", str(self.root), *args], capture_output=True)
        if done.returncode not in accepted:
            raise Refused(f"git {args[0]}: {done.stderr.decode('utf-8', 'replace').strip()[:200]}")
        return done

    def _blob(self, revision, path):
        done = self.git("cat-file", "blob", f"{revision}:{path}", accepted=(0, 128))
        return done.stdout if done.returncode == 0 else None

    @cached_property
    def paths(self):
        """Names in the snapshot eligible for search and listing."""
        tracked = self.git("ls-tree", "-r", "--name-only", "-z", self.new or self.head).stdout
        names = set(tracked.decode("utf-8", "replace").split("\0")[:-1])
        if not self.new:
            names.update(path for path, state in self.states.items() if state != "absent")
            names.difference_update(path for path, state in self.states.items() if state == "absent")
        allowed = set()
        for path in names:
            try:
                check_path(path)
            except LookupError:
                continue
            allowed.add(path)
        return allowed

    def _raw(self, path, side):
        check_path(path)
        file = self.by_path.get(path)
        if side == "old":
            old = (file or {}).get("oldPath") or path
            check_path(old)
            raw = self._blob(self.base, old)
            if raw is None:
                raise LookupError(f"not in the version before the change ({self.base[:8]})")
            return raw, f"before the change, {self.base[:8]}"
        if self.new:
            raw = self._blob(self.new, path)
            if raw is not None:
                return raw, f"reviewed commit {self.new[:8]}"
            if file and file["status"] == "D":
                raise LookupError("the change deletes this file; read it with side old")
            raise LookupError("not in the reviewed snapshot")
        if state := self.states.get(path):
            if state == "absent":
                raise LookupError("the change deletes this file; read it with side old")
            full = self.root / path
            if full.parent.resolve() != self.root.resolve() / Path(path).parent:
                raise LookupError("a directory link leaves the reviewed path")
            linked = stat.S_ISLNK(full.lstat().st_mode)
            raw = os.fsencode(os.readlink(full)) if linked else full.read_bytes()
            if not state.endswith(f"sha256:{hashlib.sha256(raw).hexdigest()}"):
                raise Refused(f"{path} no longer matches the snapshot", 4)
            return raw, "reviewed working tree"
        # A tracked file the manifest does not list equals HEAD in the snapshot, so HEAD's blob is the reviewed content.
        raw = self._blob(self.head, path)
        if raw is not None:
            return raw, f"unchanged, {self.head[:8]}"
        raise LookupError("not in the reviewed snapshot")

    def lines(self, path, side="new"):
        if (path, side) not in self.cache:
            raw, origin = self._raw(path, side)
            if b"\0" in raw[:8000]:
                raise LookupError("binary")
            text = raw.decode("utf-8", "replace")
            self.cache[path, side] = (text.removesuffix("\n").split("\n") if text else [], origin)
        return self.cache[path, side]

    def _show(self, path, side, number, content):
        # A cut line is not credited: a citation of it comes back as a request for the rest.
        if len(content) <= LINE_LIMIT:
            self.served[side].setdefault(path, {})[number] = content
            return content
        return f"{content[:LINE_LIMIT]} [cut, {len(content)} characters: read this line alone for all of it]"

    def read(self, path, first=1, last=None, side="new"):
        lines, origin = self.lines(path, side)
        first = max(1, first)
        last = min(len(lines), last if last is not None else first + READ_LINES - 1, first + READ_LINES - 1)
        note = f"lines {first}-{last} of {len(lines)}" if lines else "empty file"
        if first == last:
            self.served[side].setdefault(path, {})[first] = lines[first - 1]
            body = [f"{first} {lines[first - 1]}"]
        else:
            body = [f"{n} {self._show(path, side, n, lines[n - 1])}" for n in range(first, last + 1)]
        return "\n".join([f"### {path}{'@old' if side == 'old' else ''} ({origin}; {note})", *body])

    def find(self, literal, where=None):
        where = (where or "").removesuffix("/")
        if where not in ("", "."):
            check_path(where)
        spec = ["--", f":(literal){where}"] if where not in ("", ".") else ["--"]
        flags = ["-n", "-I", "-F", "--no-color", "--full-name", "-z"]
        done = self.git("grep", *flags, *([] if self.new else ["--untracked"]), "-e", literal, *([self.new] if self.new else []), *spec, accepted=(0, 1))
        rows = [row.split("\0", 2) for row in done.stdout.decode("utf-8", "replace").splitlines()]
        prefix = f"{self.new}:" if self.new else ""
        hits = []
        for name, number, _ in (row for row in rows if len(row) == 3):
            path = name.removeprefix(prefix)
            if path not in self.paths:
                continue
            lines = self._new(path)
            index = int(number)
            if 1 <= index <= len(lines) and literal in lines[index - 1]:
                hits.append((path, index, lines[index - 1]))
        return hits

    def found(self, literal, where=None):
        hits = self.find(literal, where)
        head = f"### find {json.dumps(literal)}{f' in {where}' if where else ''}: {len(hits)} lines in the reviewed state"
        if len(hits) > FIND_LIMIT:
            head += f", the first {FIND_LIMIT} shown; narrow it with `in`"
        return "\n".join([head, *(f"{path}:{n} {self._show(path, 'new', n, content)}" for path, n, content in hits[:FIND_LIMIT])])

    def listed(self, folder):
        folder = folder.removesuffix("/")
        if folder in ("", "."):
            prefix = ""
        else:
            check_path(folder)
            prefix = f"{folder}/"
        entries = set()
        for path in self.paths:
            if path.startswith(prefix):
                first, slash, _ = path[len(prefix):].partition("/")
                entries.add(first + slash)
        if prefix and not entries:
            raise LookupError("no such folder in the reviewed snapshot")
        cut = f", the first {LIST_LIMIT} shown" if len(entries) > LIST_LIMIT else ""
        return f"### list {folder or '.'}: {len(entries)} entries{cut}\n" + "\n".join(sorted(entries)[:LIST_LIMIT])

    def answer(self, item):
        """One requested item of evidence, or an explicit statement that it is unavailable."""
        try:
            if "read" in item:
                return self.read(item["read"], item.get("from", 1), item.get("to"), item.get("side", "new"))
            if "find" in item:
                return self.found(item["find"], item.get("in"))
            return self.listed(item["list"])
        except LookupError as error:
            name = item.get("read") or item.get("in") or item.get("list")
            return f"### {name}: UNAVAILABLE: {error}. Leave what depends on it unverified."

    # ---- the inventory of Part A and Part B ----

    def _new(self, path):
        try:
            return self.lines(path)[0]
        except LookupError:
            return []

    def _old(self, file):
        if file["status"] == "A":
            return []
        try:
            return self.lines(file["path"], "old")[0]
        except LookupError:
            return []

    def _classes(self):
        rows = []
        for file in self.files:
            path = file["path"]
            if file["status"] == "A":
                rows.append({"label": path, "path": path, "line": 1, "kind": "file"})
            if file["status"] == "D" or file["binary"] or not file["hunks"]:
                continue
            if language(path) is None:
                self.unextracted.append(path)
                continue
            added = {n for h in file["hunks"] for n in range(h["newStart"], h["newStart"] + h["newCount"])}
            known = {(name, tuple(parents)) for _, name, parents in declarations(path, self._old(file))}
            for number, name, parents in declarations(path, self._new(path)):
                if number in added and (name, tuple(parents)) not in known:
                    rows.append({"label": f"{path}:{number} {'.'.join([*parents, name])}", "path": path, "line": number,
                                 "kind": "nested" if parents else "declaration"})
        return [{**row, "id": f"c{n}"} for n, row in enumerate(rows, 1)]

    def _tests(self):
        rows = []
        for file in self.files:
            path = file["path"]
            if file["status"] == "D" or not file["hunks"] or language(path) in (None, "none"):
                continue
            lines = self._new(path)
            definitions = test_definitions(path, lines)
            setup = any(DOUBLE.search(line) for n, line in enumerate(lines, 1) if not any(a <= n <= c for a, _, c in definitions))
            for first, body, last in definitions:
                touched = [h["id"] for h in self.hunks if h["path"] == path and (
                    h["newStart"] <= last and h["newStart"] + h["newCount"] - 1 >= first if h["newCount"]
                    else first <= h["newStart"] < last)]
                if touched:
                    double = setup or any(DOUBLE.search(line) for line in lines[first - 1:last])
                    rows.append({"label": f"{path}:{body} {lines[body - 1].strip()[:120]}", "path": path, "line": body, "last": last,
                                 "hunks": touched, "double": double})
        return [{**row, "id": f"t{n}"} for n, row in enumerate(rows, 1)]

    # ---- the evidence every reviewer starts from ----

    def changed(self, file, budget):
        """The changed lines of a file in their context, with old lines beside the new ones; None when it does not fit."""
        path = file["path"]
        new = self._new(path) if file["status"] != "D" else []
        old = self._old(file)
        hunks = [h for h in self.hunks if h["path"] == path]
        if len(new) <= WHOLE_FILE:
            shown = set(range(1, len(new) + 1))
        else:
            shown = {n for h in hunks for n in range(max(1, h["newStart"] - CONTEXT), min(len(new), h["newStart"] + h["newCount"] + CONTEXT) + 1)}
        at = {}
        for h in hunks:
            at.setdefault(h["newStart"] if h["newCount"] else h["newStart"] + 1, []).append(h)
        out, pending, previous = [], [], 0
        for number in sorted(shown | set(at)):
            if previous and number > previous + 1:
                out.append("...")
            for h in at.get(number, ()):
                out.append(f"[{h['id']} {h['kind']}]")
                for n in range(h["oldStart"], h["oldStart"] + h["oldCount"]) if h["oldCount"] else ():
                    pending.append(("old", n, old[n - 1]))
                    out.append((f"-{n} ", pending[-1]))
            if number <= len(new):
                mark = "+" if any(h["newCount"] and h["newStart"] <= number < h["newStart"] + h["newCount"] for h in hunks) else " "
                pending.append(("new", number, new[number - 1]))
                out.append((f"{mark}{number} ", pending[-1]))
            previous = number
        size = sum(len(row) + 1 if isinstance(row, str) else len(row[0]) + min(len(row[1][2]), LINE_LIMIT) + 1 for row in out)
        if size > budget:
            return None
        text = "\n".join(row if isinstance(row, str) else row[0] + self._show(path, *row[1]) for row in out)
        # An unchanged line that was shown is also the old line it equals.
        kept = {n for h in hunks for n in range(h["newStart"], h["newStart"] + h["newCount"])}
        for number in sorted(shown - kept):
            before = number - sum(h["newCount"] - h["oldCount"] for h in hunks if h["newStart"] < number)
            if before in range(1, len(old) + 1) and old[before - 1] == new[number - 1] and number in self.served["new"].get(path, {}):
                self.served["old"].setdefault(path, {})[before] = old[before - 1]
        renamed = f", renamed from {file['oldPath']}" if file["oldPath"] else ""
        return f"### {path} ({file['status']}{renamed}; {len(new)} lines)\n{text}"

    def names(self, hunks):
        """What callers and tests refer to: the functions and types the hunks declare or sit in, then the other members of those types."""
        found, members = {}, {}
        for h in hunks:
            for side, start, count in (("new", h["newStart"], h["newCount"]), ("old", h["oldStart"], h["oldCount"])):
                file = self.by_path[h["path"]]
                lines = self._new(h["path"]) if side == "new" and file["status"] != "D" else self._old(file)
                if not count or language(h["path"]) in (None, "none"):
                    continue
                rows = list(range(start, min(start + count, len(lines) + 1)))
                depth = min((indent_of(lines[n - 1]) for n in rows if lines[n - 1].strip()), default=0)
                for n in range(rows[0] - 1 if rows else 0, 0, -1):
                    line = lines[n - 1]
                    if line.strip() and indent_of(line) < depth:
                        depth = indent_of(line)
                        rows.append(n)
                for n in rows:
                    if name := declared(lines[n - 1]):
                        found.setdefault(name)
                    if TYPE.match(lines[n - 1]):
                        for inner in lines[n:extent(lines, n)]:
                            if name := declared(inner):
                                members.setdefault(name)
        return [*found, *(name for name in members if name not in found)]

    def imported(self, hunks):
        """The files that the changed files name by a relative path."""
        found = {}
        for path in dict.fromkeys(h["path"] for h in hunks):
            for value in re.findall(r"""["'](\.{1,2}/[^"'\s]+)["']""", "\n".join(self._new(path))):
                full = os.path.normpath(os.path.join(os.path.dirname(path), value))
                extension = os.path.splitext(path)[1]
                for name in (full, f"{full}{extension}", f"{full}/index{extension}"):
                    if name in self.paths and name not in self.by_path and self._blob(self.new or self.head, name) is not None:
                        found.setdefault(name)
                        break
        return list(found)

    def tree(self):
        """The names of the reviewed files, or of the folders around the change when there are many."""
        folders = {}
        for name in sorted(self.paths):
            folder, _, base = name.rpartition("/")
            folders.setdefault(folder, []).append(base)
        if sum(map(len, folders.values())) > TREE_FILES:
            near = {file["path"].rpartition("/")[0] for file in self.files}
            folders = {folder: found for folder, found in folders.items() if folder in near and len(found) <= TREE_FILES}
        return "\n".join(f"{folder or '.'}/: {' '.join(found)}" for folder, found in folders.items()) or "too many to list; use list"

    def related(self, hunks, budget):
        """Unchanged callers, producers and tests that name what the hunks change: small files whole, excerpts of the others, then plain references."""
        changed = {(h["path"], n) for h in self.hunks for n in range(h["newStart"], h["newStart"] + h["newCount"])}
        places, notes = {}, []
        for name in self.names(hunks)[:NAMES]:
            hits = [(p, n) for p, n, content in self.find(name) if re.search(rf"(?<![\w$]){re.escape(name)}(?![\w$])", content)]
            outside = [hit for hit in hits if hit not in changed]
            if len(outside) > FIND_LIMIT:
                notes.append(f"`{name}`: {len(outside)} places, not listed; use find with `in`")
                continue
            for path, number in outside:
                places.setdefault(path, set()).add(number)
            notes.append(f"`{name}`: {', '.join(f'{path}:{number}' for path, number in outside)}" if outside else f"`{name}`: no other place names it")
        for path in self.imported(hunks):
            places.setdefault(path, set())
        parts, left = [], []
        for path in sorted(places, key=lambda p: (language(p) in (None, "none"), -len(places[p]), p)):
            lines = self._new(path)
            seen = self.served["new"].get(path, {})
            shown = range(1, len(lines) + 1) if len(lines) <= WHOLE_FILE else {n for hit in places[path] for n in range(max(1, hit - 8), min(len(lines), hit + 8) + 1)}
            rows = sorted(set(shown) - seen.keys())
            size = sum(min(len(lines[n - 1]), LINE_LIMIT) + 6 for n in rows)
            if not rows:
                continue
            if size > budget or language(path) in (None, "none"):
                left.append(path)
                continue
            budget -= size
            body = []
            for index, n in enumerate(rows):
                if index and n != rows[index - 1] + 1:
                    body.append("...")
                body.append(f"{n} {self._show(path, 'new', n, lines[n - 1])}")
            parts.append(f"### {path} ({len(lines)} lines)\n" + "\n".join(body))
        text = "Where else the names occur that the changed lines declare or sit in:\n" + "\n".join(f"- {note}" for note in notes or ["none found"])
        if left:
            text += f"\nNot shown below: {', '.join(left)}"
        return "\n\n".join([text, *parts])

    def standards(self, budget):
        """The project's own instructions that apply to the changed files."""
        folders = {""}
        for file in self.files:
            parts = file["path"].split("/")[:-1]
            folders.update("/".join(parts[:n]) for n in range(1, len(parts) + 1))
        out = []
        for folder in sorted(folders):
            for name in ("AGENTS.md", "CLAUDE.md", "CONTRIBUTING.md"):
                path = f"{folder}/{name}" if folder else name
                if (path, "new") not in self.cache and not (self._blob(self.new or self.head, path) or path in self.states):
                    continue
                lines = self._new(path)
                size = sum(len(line) + 5 for line in lines)
                if not lines:
                    continue
                if size <= budget:
                    budget -= size
                    out.append(self.read(path, 1, len(lines)))
                else:
                    heads = [f"{n} {line}" for n, line in enumerate(lines, 1) if line.startswith("#")]
                    out.append(f"### {path} ({len(lines)} lines; headings only, read what applies)\n" + "\n".join(heads))
        return "\n\n".join(out) or "No AGENTS.md, CLAUDE.md or CONTRIBUTING.md applies to the changed files."

    def shown(self, hunk):
        """Whether every changed line of the hunk was served: a hunk nobody was shown cannot be credited."""
        new, old = self.served["new"].get(hunk["path"], {}), self.served["old"].get(hunk["path"], {})
        return (all(n in new for n in range(hunk["newStart"], hunk["newStart"] + hunk["newCount"]))
                and all(n in old for n in range(hunk["oldStart"], hunk["oldStart"] + hunk["oldCount"])))
