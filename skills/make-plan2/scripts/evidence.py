import os
import re
import subprocess
from concurrent.futures import Future
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from threading import Lock

_sanitizer_path = Path(__file__).resolve().parents[2] / "compact-handoff/scripts/handoff_verify/sanitize.py"
_sanitizer_spec = spec_from_file_location("_make_plan2_sanitize", _sanitizer_path)
_sanitizer = module_from_spec(_sanitizer_spec)
_sanitizer_spec.loader.exec_module(_sanitizer)
sanitize = _sanitizer.sanitize

CONFIG_CREDENTIAL = re.compile(
    r"""(?ix)
    (?<![\w-])(?:api[_-]?key|client[_-]?secret)["']?[ \t]*[:=][ \t]*["']?[^"'\s,}\]]+
    | (?<![\w-])(?:password|passwd|passphrase)["']?[ \t]*[:=][ \t]*
      (?:"[^"\r\n]|'[^'\r\n]|[^"'\s,:=}\]<>])
    | <(?:password|passphrase|api[_-]?key|client[_-]?secret|access[_-]?token)(?:\s+[^<>]*)?>
      \s*[^<\s][^<]*</
    """
)
# A task heading starts with an imperative and an article. An unquoted secret with that
# exact shape is ambiguous. Strip only the label so other credentials still get scanned.
PASSWORD_TASK_HEADING = re.compile(
    r"^[ \t]*(?:#{1,6}[ \t]+)?[Pp]assword[ \t]*:"
    r"(?=[ \t]+(?i:add|change|disable|enable|fix|implement|remove|require|update)"
    r"[ \t]+(?i:a|an|the)[ \t]+[A-Za-z]+\b)",
    re.MULTILINE,
)
# Exempt recognized syntax for the scan only; keep scanning the rest of the text.
PASSWORD_REQUIREMENT = re.compile(
    r"\b(?i:add|declare|define|introduce)[ \t]+`password:[ \t]*(?:String|string|str)`"
    r"[ \t]+(?i:to|in)[ \t]+(?=[A-Za-z_])"
    r"|^[ \t]*[-*][ \t]+password:[ \t]*required,[ \t]+min[ \t]+[1-9]\d*[ \t]+(?:chars|characters)[ \t]*$",
    re.MULTILINE,
)
CODE_EXPRESSIONS = {
    ".js": re.compile(
        r"^[ \t]*(?:const|let|var)[ \t]+token(?=[ \t]*=[ \t]*[A-Za-z_$][\w$]*\.trim\(\);?[ \t]*$)",
        re.MULTILINE,
    ),
    ".kt": re.compile(r"\b(?:val|var)[ \t]+password:[ \t]+String[ \t]*(?=[,)])"),
    ".py": re.compile(r"^[ \t]*(?:async[ \t]+)?def[ \t]+[A-Za-z_]\w*\([ \t]*password:[ \t]+str[ \t]*(?=[,)])",
                      re.MULTILINE),
}
CODE_EXPRESSIONS[".mjs"] = CODE_EXPRESSIONS[".js"]
CODE_EXPRESSIONS[".ts"] = CODE_EXPRESSIONS[".js"]
TRUNCATED = " [truncated]"
SOURCE_BATCH_CHARS = 13_000
SOURCE_BATCH_FILES = 7


def has_credential(value, *, request=False, source_suffix=None):
    if request:
        value = PASSWORD_REQUIREMENT.sub("", PASSWORD_TASK_HEADING.sub("", value))
    if expression := CODE_EXPRESSIONS.get(source_suffix):
        value = expression.sub("", value)
    return bool(CONFIG_CREDENTIAL.search(value) or sanitize(value, ambiguous=False)[1]["redactions"])


GIT_REDIRECTS = {
    "GIT_DIR", "GIT_WORK_TREE", "GIT_IMPLICIT_WORK_TREE", "GIT_COMMON_DIR",
    "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_NAMESPACE", "GIT_GRAFT_FILE", "GIT_SHALLOW_FILE",
}


def git_environment():
    return {**{key: value for key, value in os.environ.items() if not key.startswith("GIT_")}, "LC_ALL": "C"}


def repo_path(value):
    return (isinstance(value, str) and value == value.strip()
            and all(part not in ("", ".", "..") for part in value.split("/"))
            and not any(char in value for char in "\\:\n\r\0"))


def source_path(path):
    parts = path.lower().split("/")
    name = parts[-1]
    return (repo_path(path) and not {"vendor", "node_modules", ".git", ".idea"}.intersection(parts)
            and name not in (".npmrc", ".netrc", "_netrc", ".authinfo", ".pgpass", "pgpass.conf")
            and parts[-2:] not in ([".docker", "config.json"], [".m2", "settings.xml"])
            and not name.startswith((".env", "id_rsa", "id_ed25519"))
            and not any(word in name for word in ("secret", "credential", "keystore"))
            and not name.endswith((".env", ".lock", ".pem", ".key", ".p12", ".pfx", ".jks"))
            and not has_credential(path))


def excerpt_line(line):
    content = line.removesuffix("\r").replace("\r", r"\r")
    if len(content) > 240:
        return content[:240 - len(TRUNCATED)] + TRUNCATED
    return content


class Evidence:
    def __init__(self, repo, ref, seeds):
        self.repo = repo
        if ref is not None and not ref.strip():
            raise ValueError("The explicit baseline ref must not be empty or blank")
        if overrides := GIT_REDIRECTS.intersection(os.environ):
            raise ValueError(f"Cannot open Git repository with inherited overrides: {', '.join(sorted(overrides))}")
        self.env = git_environment()
        inside = self.git("rev-parse", "--show-toplevel", accepted=(0, 128), binary=True)
        if inside.returncode == 0:
            if os.fsencode(repo) != inside.stdout.removesuffix(b"\n"):
                raise ValueError("--repo must name the repository root")
            revision = "HEAD" if ref is None else ref
            commit = self.git("rev-parse", "--verify", "--end-of-options", f"{revision}^{{commit}}",
                              accepted=(0, 128))
            if commit.returncode and (ref is not None or self.git("rev-list", "--all", "-1").stdout.strip()):
                raise ValueError(f"Cannot resolve baseline {revision}")
            self.commit = commit.stdout.strip()
        else:
            diagnostic = os.fsdecode(inside.stderr).strip()
            no_repo = diagnostic == "fatal: not a git repository (or any of the parent directories): .git"
            at_mount = (diagnostic.startswith("fatal: not a git repository (or any parent up to mount point ")
                        and diagnostic.endswith(")\nStopping at filesystem boundary "
                                                "(GIT_DISCOVERY_ACROSS_FILESYSTEM not set)."))
            if ref is not None or os.path.lexists(repo / ".git") or not (no_repo or at_mount):
                raise ValueError(f"Cannot open Git repository at {repo}")
            self.commit = ""
        listing = self.git("ls-tree", "-r", "-z", self.commit).stdout if self.commit else ""
        entries = [item.split("\t", 1) for item in listing.split("\0") if item]
        self.paths = sorted(path for meta, path in entries if meta.split()[1] == "blob" and source_path(path))
        if missing := set(seeds) - set(self.paths):
            raise ValueError(f"Source paths unavailable at baseline: {', '.join(sorted(missing))}")
        self.seeds = list(dict.fromkeys(seeds))
        self.lookup_lock = Lock()
        self.lookups = {}

    def git(self, *args, accepted=(0,), binary=False):
        encoding = {} if binary else {"encoding": "utf-8", "errors": "replace"}
        result = subprocess.run(["git", "--no-replace-objects", "-C", str(self.repo), *args], **encoding,
                                capture_output=True, timeout=30, env=self.env)
        if result.returncode not in accepted:
            raise RuntimeError(f"git {args[0]} failed: {result.stderr.strip()}")
        return result

    def catalog(self, request):
        words = set(re.findall(r"[a-z0-9]+", request.lower()))
        ranked = sorted(self.paths, key=lambda path: (
            -len(words.intersection(re.findall(r"[a-z0-9]+", re.sub(
                r"([a-z])([A-Z])", r"\1 \2", path.rsplit("/", 1)[-1]).lower()))), len(path), path
        ))
        return "\n".join(dict.fromkeys([*self.seeds, *ranked[:120]]))

    def _read_lines(self, path):
        spec = f"{self.commit}:{path}"
        if int(self.git("cat-file", "-s", spec).stdout) > 400_000:
            return None
        raw = self.git("show", spec, binary=True).stdout.decode("utf-8", errors="replace")
        if not raw or "\0" in raw:
            return None
        # Withhold the whole blob so multiline secrets cannot leak or shift source line numbers.
        if has_credential(raw, source_suffix=Path(path).suffix.lower()):
            return []
        return raw.removesuffix("\n").split("\n")

    def cited_lines(self, references):
        allowed = set(self.paths)
        by_path = {}
        for path, number in sorted(references):
            if path in allowed:
                by_path.setdefault(path, []).append(number)
        snippets = {}
        remaining = SOURCE_BATCH_CHARS
        for path in list(by_path)[:SOURCE_BATCH_FILES]:
            lines = self._read_lines(path)
            if not lines:
                continue
            for number in by_path[path]:
                if 1 <= number <= len(lines):
                    content = excerpt_line(lines[number - 1])
                    remaining -= len(content) + 10
                    if remaining < 0:
                        return snippets
                    snippets.setdefault(path, {})[number] = content
        return snippets

    def _lookup(self, term, allowed):
        file, separator, literal = term.partition(": ")
        literal = literal.strip()
        if separator and literal and repo_path(file):
            folded_file = file.casefold()
            scoped = {path: 10 for path in allowed if path.casefold() == folded_file}
            if not scoped:
                scoped = {path: 10 for path in allowed if path.rsplit("/", 1)[-1].casefold() == folded_file}
            if scoped:
                if literal.startswith("`") and literal.endswith("`") and literal.count("`") == 2:
                    literal = literal[1:-1]
                return scoped, scoped, literal

        folded = term.casefold()
        scores = {}
        for path in allowed:
            name = path.rsplit("/", 1)[-1]
            if folded in (path.casefold(), name.casefold(), name.split(".")[0].casefold()):
                scores[path] = 10
        matches = self.git("grep", "--no-color", "-a", "-l", "-z", "-F", "-i", "-e", term, self.commit, "--",
                            accepted=(0, 1)).stdout
        for hit in matches.split("\0"):
            path = hit.removeprefix(self.commit + ":")
            if path in allowed:
                scores[path] = scores.get(path, 0) + 1
        return scores, None, term

    def search(self, terms):
        if not self.commit:
            return {}
        terms = list(dict.fromkeys(term.strip() for term in terms
                                   if term.strip() and not any(char in term for char in "\n\r\0")))[:8]
        paths = {path: 0 for path in self.seeds}
        unscoped = set(self.seeds)
        allowed = set(self.paths)
        anchors = []
        for term in terms:
            # Cache the literal lookup, not the batch ranking or an assignment's delivery.
            with self.lookup_lock:
                lookup = self.lookups.get(term)
                needs_lookup = lookup is None
                if needs_lookup:
                    lookup = self.lookups[term] = Future()
            if needs_lookup:
                try:
                    lookup.set_result(self._lookup(term, allowed))
                except BaseException as error:
                    lookup.set_exception(error)
                    with self.lookup_lock:
                        del self.lookups[term]
                    raise
            scores, scoped, literal = lookup.result()
            for path, score in scores.items():
                paths[path] = paths.get(path, 0) + score
            if scoped is None:
                unscoped.update(scores)
            if literal and (scoped is not None or len(literal) > 1):
                anchors.append((scoped, literal.casefold()))

        snippets = {}
        remaining = SOURCE_BATCH_CHARS
        files = 0
        withheld = 0
        seeds = set(self.seeds)
        for path in sorted(allowed.intersection(paths), key=lambda path: (-paths[path], len(path), path)):
            budget_spent = remaining < 250 or files == SOURCE_BATCH_FILES
            if budget_spent and path not in seeds:
                continue
            lines = self._read_lines(path)
            if lines is None:
                continue
            if not lines:
                if withheld < SOURCE_BATCH_FILES:
                    snippets[path] = {}
                    withheld += 1
                continue
            if budget_spent:
                continue
            literals = [literal for scoped, literal in anchors if scoped is None or path in scoped]
            matches = [i for i, line in enumerate(lines) if any(literal in line.casefold() for literal in literals)]
            if not matches and path not in unscoped:
                continue
            path_budget = min(remaining, 4_000)
            excerpt = {}
            for anchor in dict.fromkeys([*matches[:30], 0]):
                for i in range(max(0, anchor - 10), min(anchor + 17, len(lines))):
                    if i + 1 in excerpt:
                        continue
                    content = excerpt_line(lines[i])
                    cost = len(content) + 10
                    if path_budget < cost:
                        break
                    excerpt[i + 1] = content
                    path_budget -= cost
                    remaining -= cost
                if path_budget < 250:
                    break
            snippets[path] = dict(sorted(excerpt.items()))
            files += 1
        return snippets


def source_text(snippets):
    numbered = "\n\n".join(f"### {path}\n" + "\n".join(
        f"{line}: {text}" for line, text in lines.items()) if lines else
        f"### {path}\nWithheld: the committed file may contain a credential. "
        "Leave claims that require its contents unresolved." for path, lines in snippets.items())
    if any(text.endswith(TRUNCATED) for lines in snippets.values() for text in lines.values()):
        return ("Lines marked [truncated] are partial. Do not rely on a missing suffix; "
                "leave any claim that requires it unresolved.\n\n" + numbered)
    return numbered
