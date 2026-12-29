"""review-diff2 with a scripted reviewer: real Git, the real diff-target.mjs and the real graph; no model call."""

import copy
import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
from contextlib import nullcontext, redirect_stderr, redirect_stdout
from io import StringIO
from pathlib import Path
from threading import Event
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parents[1] / "make-plan2/scripts")]

import review_report as reports  # noqa: E402
import review_snapshot  # noqa: E402
import run  # noqa: E402
from contracts import check_plan  # noqa: E402
from review_snapshot import Snapshot, declarations, test_definitions  # noqa: E402

REVIEWER = "claude-agent/opus#xhigh"
REQUEST = "Reject an item that is already queued; add returns false for it."
FILES = {
    "AGENTS.md": "# Rules\n\nTests run with node --test.\n",
    ".gitignore": "vendor/\n",
    "src/queue.js": """export class Queue {
  constructor() {
    this.items = [];
  }

  add(item) {
    this.items.push(item);
    return true;
  }
}
""",
    "src/submit.js": """import { Queue } from "./queue.js";

export function submit(queue, item) {
  if (queue.add(item) === undefined) throw new Error("rejected");
  return "stored";
}
""",
    "src/far.js": "".join(f"export const row{n} = {n};\n" for n in range(1, 40)),
    "test/queue.test.js": """import test from "node:test";
import { Queue } from "../src/queue.js";

test("adds", () => {
  new Queue().add(1);
});
""",
}
GUARD = "    if (this.items.includes(item)) return undefined;\n"
CHANGED = {
    "src/queue.js": FILES["src/queue.js"].replace("  add(item) {\n", "  add(item) {\n" + GUARD),
    "test/queue.test.js": FILES["test/queue.test.js"] + """
test("rejects a duplicate", () => {
  const queue = new Queue();
  queue.add(1);
  queue.add(1);
});
""",
}
EMPTY = {"behaviors": [], "defects": [], "hunks": [], "passing_hunks": [], "files_without_hunks": [], "tests": [], "useful_tests": [], "classes": [],
         "passing_classes": [], "conflicts": [], "uncovered": [], "edits": [], "approach": "", "network": "", "checks": [], "questions": []}
FIX = {"edits": [{"id": "e1", "path": "src/queue.js", "old": "return undefined;", "new": "return false;"}], "undrafted": {}}


def git(root, *args):
    env = {**{k: v for k, v in os.environ.items() if not k.startswith("GIT_")}, "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull}
    return subprocess.run(["git", "-C", str(root), "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgSign=false", *args],
                          check=True, env=env, capture_output=True, text=True).stdout.strip()


def write(root, files):
    for path, contents in files.items():
        file = root / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(contents, encoding="utf-8")


def listed(prompt):
    """The ids of the inventory in a brief, by section: the reviewer's own view of its scope."""
    block = prompt.split("## Inventory", 1)[1].split("\n## ", 1)[0]
    return {kind: re.findall(rf"^({kind}\d+) ", block, re.MULTILINE) for kind in "hftc"}


def passing(prompt, **changes):
    """A report with no finding that covers what the brief lists."""
    ids = listed(prompt)
    report = {**copy.deepcopy(EMPTY),
              "behaviors": [{"name": "Reject a duplicate", "result": "the item is stored once", "trace": ["src/queue.js:7 add: returns before the push"],
                             "test": "test/queue.test.js:8", "category": "ok", "note": "", "defect": None, "edits": [], "question": None}],
              "passing_hunks": ids["h"], "files_without_hunks": [{"id": item, "note": "mode"} for item in ids["f"]],
              "useful_tests": [{"id": item, "fails_if": "src/queue.js:7 without the guard"} for item in ids["t"]],
              "passing_classes": ids["c"]}
    return {**report, **changes}


def finding(prompt, **changes):
    """The guard returns undefined, so submit throws: one defect, its edit in the hunk and a test edit."""
    base = passing(prompt)
    base["behaviors"][0].update(category="defect", defect=1, trace=["src/submit.js:4 submit: calls add", "src/queue.js:7 add: returns undefined"])
    return {**base, "defects": [{
        "id": 1, "severity": "high", "at": "src/queue.js:7", "sequence": "Submit the same item twice.", "expected": "add returns false.",
        "actual": "add returns undefined.", "impact": "submit throws.", "why_tests_miss": "The test asserts nothing.", "evidence": ["src/submit.js:4"],
        "regression_test": "Queue one item twice and expect false.", "edits": ["e1"], "question": None}],
        "edits": [{"id": "e1", "anchor": "src/queue.js:7", "requirement": "add returns false", "change": "Return false.", "expected_result": "submit returns stored.",
                   "reason": "The requirement names the value.", "evidence": ["src/submit.js:4", "src/queue.js@old:7"], "depends": []}],
        "approach": "Change the returned value in place.", "network": "No request is involved.", "checks": [{"command": "node --test", "source": "AGENTS.md:3"}], **changes}


def asked(prompt, **changes):
    """No edit, one question for the owner."""
    base = passing(prompt)
    base["behaviors"][0].update(category="unverified contract", question="q1")
    return {**base, "questions": [{"id": "q1", "kind": "blocker", "question": "Must submit report a duplicate?", "needed_evidence": "The owner's answer",
                                   "blocks": "the verdict on submit"}], **changes}


class Reviewer:
    """Stands in for the isolated OpenCode worker. `replies` is one entry per turn: JSON, text or a function of the prompt."""

    def __init__(self, replies):
        self.replies, self.turns, self.sessions, self.handoffs = list(replies), [], [], {}
        self.cancelled = Event()
        self.models = None

    def __call__(self, directory):
        self.sessions = []
        return self

    def isolate(self):
        return nullcontext()

    def interrupt_active(self):
        pass

    def close(self):
        return []

    def check_models(self, target, roles):
        self.models = target, roles

    def request(self, method, route):
        return {"model": {"providerID": "openai", "id": "gpt", "variant": "low", "extra": 1}}

    def ask(self, role, prompt, model, session=None):
        return self.ask_once(role, prompt, model, session)

    def ask_once(self, role, prompt, model, session):
        if session is None:
            session = f"ses_{len(self.turns) + 1}"
            self.sessions.append(session)
        self.turns.append((role, session, prompt, model))
        reply = self.replies.pop(0)
        reply = reply(prompt) if callable(reply) else reply
        return session, reply if isinstance(reply, str) else json.dumps(reply)


class ReviewTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.base = Path(folder.name).resolve()
        self.repo = self.base / "repo"
        self.repo.mkdir()
        git(self.repo, "init", "--quiet", "-b", "main")
        write(self.repo, FILES)
        git(self.repo, "add", "-A")
        git(self.repo, "commit", "--quiet", "-m", "Queue")
        self.head = git(self.repo, "rev-parse", "HEAD")
        environment = patch.dict(os.environ, {"XDG_DATA_HOME": str(self.base / "data")})
        environment.start()
        self.addCleanup(environment.stop)
        os.environ.pop("OPENCODE_SESSION_ID", None)

    def change(self, files=CHANGED):
        write(self.repo, files)

    def call(self, worker, *args, stdin=""):
        """The real command line, with the worker replaced. Returns (exit code, output)."""
        out, err = StringIO(), StringIO()
        with patch.object(run, "ReviewWorker", worker), patch.object(sys, "argv", ["run.py", *map(str, args)]), \
                patch.object(sys, "stdin", StringIO(stdin)), redirect_stdout(out), redirect_stderr(err):
            try:
                code = run.main()
            except SystemExit as error:
                code = error.code
        self.output = out.getvalue() + err.getvalue()
        return code, self.output

    def start(self, worker, *target, options=(), requirement=REQUEST):
        given = ["--requirement", "-"] if requirement else []
        code, output = self.call(worker, "start", "--repo", self.repo, "--reviewer", REVIEWER, *given, *options, *(target or ["uncommitted"]), stdin=requirement or "")
        self.assertNotEqual(code, 2, output)
        self.run = Path(re.search(r"^ARCHIVE (.*)/review\.json$", output, re.MULTILINE)[1])
        return code, output

    def resume(self, worker, *options, edits=None):
        return self.call(worker, "resume", self.run, *options, *(["--edits", "-"] if edits else []), stdin=json.dumps(edits) if edits else "")

    def review(self):
        return json.loads((self.run / "review.json").read_text())

    def result(self):
        file = self.run / "result.json"
        return json.loads(file.read_text()) if file.exists() else None

    def source(self, path="src/queue.js"):
        return (self.repo / path).read_text()

    def assertUntouched(self):
        self.assertEqual(self.source(), CHANGED["src/queue.js"])
        self.assertEqual(git(self.repo, "rev-parse", "HEAD"), self.head)
        self.assertEqual(git(self.repo, "diff", "--cached"), "")


class OutcomeTest(ReviewTest):
    KEYS = {"baseline", "models", "status", "sessions", "archive_errors"}

    def test_a_review_with_fixes_publishes_the_make_plan2_format_and_keeps_the_whole_report(self):
        self.change()
        worker = Reviewer([finding])
        code, output = self.start(worker)
        result, review = self.result(), self.review()
        self.assertEqual(code, 0, output)
        self.assertEqual(set(result), self.KEYS | {"plan", "findings", "remediation", "version"})
        self.assertEqual((result["status"], result["plan"], result["version"], result["remediation"]), ("REVISE", "plan.json", 1, []))
        self.assertEqual(result["baseline"], self.head)
        self.assertEqual(result["models"], {"reviewer": {"providerID": "claude-agent", "id": "opus", "variant": "xhigh"}})
        self.assertEqual(set(result["findings"][0]), {"issue", "evidence", "fix"})
        plan = json.loads((self.run / "plan.json").read_text())
        check_plan(plan, {"src/queue.js": {7: GUARD.rstrip()}, "src/submit.js": {4: "x"}})
        self.assertEqual([change["change"] for change in plan["file_changes"][0]["changes"]], ["Return false."])
        # Round trip: every record of the reviewer is in the archive as it was given, and the raw answer is beside it.
        self.assertEqual(review["passes"][0]["report"], finding(worker.turns[0][2]))
        self.assertEqual(json.loads(json.loads((self.run / "review-1-0.json").read_text())["response"]), review["passes"][0]["report"])
        self.assertIn("NEXT edits", output)
        resume_command = next(line for line in output.splitlines() if line.startswith("uv ") and " resume " in line)
        self.assertNotIn("--check", resume_command)
        self.assertIn("Regression test of defect 1 (e1): Queue one item twice and expect false.", output)
        self.assertIn(GUARD, output)
        # The whole report waits until there is nothing left to apply; until then it can be asked for.
        self.assertNotIn("# Pass 1, full", output)
        code, output = self.call(worker, "report", self.run)
        self.assertIn("# Pass 1, full", output)
        self.assertIn("Submit the same item twice.", output)
        self.assertUntouched()

    def test_a_clean_review_keeps_its_verdict_and_gates_only_the_publication(self):
        self.change()
        code, output = self.start(Reviewer([passing]))
        self.assertEqual(code, 0, output)
        self.assertIsNone(self.result())
        self.assertFalse((self.run / "plan.json").exists())
        review = self.review()
        self.assertEqual((review["verdict"], review["publication"]["status"], review["open"]), ("APPROVE", "APPROVE", []))
        self.assertIn("owner decision", review["publication"]["conflict"])
        self.assertIn("VERDICT APPROVE (not published", output)
        self.assertIn("NEXT none", output)

    def test_edit_packet_reuses_snapshot_and_includes_one_hop_of_cited_source(self):
        helper = 'export const shape = "verified helper";\nimport "./deep.js";\n'
        caller = FILES["src/submit.js"] + 'import "./shape.js";\nimport "./large.js";\n'
        write(self.repo, {"src/submit.js": caller, "src/shape.js": helper,
                          "src/deep.js": 'export const deep = "not in the packet";\n',
                          "src/large.js": "const long = 0;\n" + "\n" * 130})
        git(self.repo, "add", "-A")
        git(self.repo, "commit", "-m", "Context for submit")
        self.change()
        with patch.object(run, "Snapshot", wraps=Snapshot) as snapshot, patch.object(run, "anchors", wraps=run.anchors) as render:
            code, output = self.start(Reviewer([finding]))
        self.assertEqual(code, 0, output)
        self.assertEqual(snapshot.call_count, 1)
        self.assertIn(GUARD, output)
        self.assertIn(caller.rstrip("\n"), output)
        self.assertIn(helper.rstrip("\n"), output)
        self.assertNotIn('const deep = "not in the packet"', output)
        self.assertIn("not printed: src/large.js", output)
        self.assertIn(f"uv run --no-project --script {run.HERE / 'run.py'} resume", output)
        with patch.object(run, "RELATED_CHARS", 0):
            limited = run.anchors(*render.call_args.args)
        self.assertIn(GUARD, limited)
        self.assertNotIn(helper.rstrip("\n"), limited)
        self.assertIn("not printed: src/submit.js, src/shape.js, src/large.js", limited)
        self.assertIn(f"report {self.run}", output)

    def test_a_revision_without_a_change_or_a_decision_is_gated_the_same_way(self):
        self.change()
        self.start(Reviewer([lambda p: passing(p, uncovered=["the retry path"])]))
        self.assertIsNone(self.result())
        self.assertEqual(self.review()["verdict"], "REVISE")
        self.assertIn("proposes no change", self.review()["publication"]["conflict"])

    def test_questions_become_open_decisions_and_an_answer_starts_a_new_full_pass(self):
        self.change()
        worker = Reviewer([asked, passing])
        code, output = self.start(worker)
        self.assertEqual((code, self.result()["status"]), (0, "REVISE"))
        plan = json.loads((self.run / "plan.json").read_text())
        self.assertEqual((plan["file_changes"], len(plan["open_decisions"])), ([], 1))
        self.assertIn("NEXT owner", output)
        self.resume(worker, "--decision", "submit may return stored for a duplicate")
        review = self.review()
        self.assertEqual([item["kind"] for item in review["passes"]], ["full", "full"])
        self.assertIn("- submit may return stored for a duplicate", worker.turns[1][2])
        self.assertNotEqual(worker.turns[0][1], worker.turns[1][1])
        self.assertEqual(review["verdict"], "APPROVE")
        # The earlier plan stays in the archive and is no longer the current result: this outcome has no published form.
        self.assertIsNone(self.result())
        self.assertTrue((self.run / "result-2.json").exists())

    def test_a_missing_prerequisite_is_a_blocked_result_with_the_question(self):
        self.change()
        blocked = {"blocked": "The request contradicts the plan.", "questions": [
            {"id": "q1", "kind": "blocker", "question": "Which one holds?", "needed_evidence": "The owner", "blocks": "all verdicts"}]}
        code, output = self.start(Reviewer([blocked]))
        result = self.result()
        self.assertEqual((code, set(result), result["status"]), (1, self.KEYS | {"error"}, "BLOCKED"))
        self.assertIn("Which one holds?", output)
        self.assertEqual(self.review()["pending"]["action"], "owner")

    def test_the_reviewer_uses_the_model_of_the_session_when_none_is_named(self):
        self.change()
        worker = Reviewer([passing])
        os.environ["OPENCODE_SESSION_ID"] = "ses_owner"
        self.call(worker, "start", "--repo", self.repo, "--requirement", "-", "uncommitted", stdin=REQUEST)
        self.assertEqual(worker.turns[0][3], {"providerID": "openai", "id": "gpt", "variant": "low"})


class InputTest(ReviewTest):
    def test_wrong_input_starts_nothing(self):
        self.change()
        worker = Reviewer([])
        cases = [
            (["uncommitted"], "", "requirement is not in the target"),
            (["--requirement", "-", "uncommitted"], "password = hunter2hunter2", "possible credential"),
            (["--requirement", "-", "commit"], REQUEST, "the target is one of"),
            (["--requirement", "-", "--plan", "relative", "uncommitted"], REQUEST, "00-request.md"),
        ]
        for options, stdin, message in cases:
            with self.subTest(message=message):
                code, output = self.call(worker, "start", "--repo", self.repo, "--reviewer", REVIEWER, *options, stdin=stdin)
                self.assertEqual(code, 2, output)
                self.assertIn(message, output)
        self.assertEqual(worker.turns, [])

    def test_a_refused_snapshot_is_not_replaced_by_a_manual_one(self):
        code, output = self.call(Reviewer([]), "start", "--repo", self.repo, "--reviewer", REVIEWER, "commit", self.head)
        self.assertEqual(code, 1)
        self.assertIn("root", output)

    def test_without_node_the_other_skill_is_named(self):
        self.change()
        with patch.object(review_snapshot.shutil, "which", return_value=None):
            code, output = self.call(Reviewer([]), "start", "--repo", self.repo, "--reviewer", REVIEWER, "--requirement", "-", "uncommitted", stdin=REQUEST)
        self.assertEqual(code, 1)
        self.assertIn("Use review-diff", output)

    def test_the_plan_of_this_session_reaches_the_reviewer_and_several_are_a_question(self):
        self.change()
        os.environ["OPENCODE_SESSION_ID"] = "ses_owner"
        plans = self.base / "data/opencode/apana/plans/make-plan"
        write(plans, {"a/00-request.md": "Session: ses_owner\nPLAN REQUEST", "a/01-research.md": "PLAN RESEARCH", "b/00-request.md": "Session: ses_owner_other\nNO"})
        worker = Reviewer([passing])
        self.start(worker)
        prompt = worker.turns[0][2]
        self.assertTrue("PLAN REQUEST" in prompt and "PLAN RESEARCH" in prompt and "\nNO" not in prompt)
        write(plans, {"c/00-request.md": "Session: ses_owner\n"})
        code, output = self.call(Reviewer([]), "start", "--repo", self.repo, "--requirement", "-", "uncommitted", stdin=REQUEST)
        self.assertEqual(code, 2)
        self.assertIn("Several plans", output)

    def test_a_ref_covers_committed_uncommitted_and_untracked_changes_since_the_merge_base(self):
        git(self.repo, "switch", "--quiet", "-c", "work")
        self.change()
        git(self.repo, "commit", "--quiet", "-am", "Guard")
        write(self.repo, {"src/submit.js": FILES["src/submit.js"] + "\n// later\n", "src/extra.js": "export class Extra {}\n"})
        worker = Reviewer([passing])
        self.start(worker, "ref", "main")
        self.assertEqual([file["path"] for file in self.review()["passes"][0]["inventory"]["changed"]],
                         ["src/queue.js", "src/submit.js", "test/queue.test.js", "src/extra.js"])
        self.assertIn("A src/extra.js (untracked)", worker.turns[0][2])

    def test_a_commit_brings_its_message_and_is_read_at_its_own_revision(self):
        self.change()
        git(self.repo, "commit", "--quiet", "-am", "Reject duplicates\n\nadd returns false.")
        commit = git(self.repo, "rev-parse", "HEAD")
        write(self.repo, {"src/queue.js": "later content\n"})
        git(self.repo, "commit", "--quiet", "-am", "Later")
        worker = Reviewer([{"need": [{"read": "src/queue.js"}]}, lambda p: passing(worker.turns[0][2])])
        self.start(worker, "commit", commit, requirement=None)
        self.assertIn("add returns false.", worker.turns[0][2])
        self.assertIn(GUARD.rstrip(), worker.turns[1][2])
        self.assertNotIn("later content", worker.turns[1][2])

    def test_a_pull_request_brings_its_text_is_bound_to_its_commits_and_a_fix_leaves_the_comparison_to_the_owner(self):
        git(self.repo, "switch", "--quiet", "-c", "feature")
        self.change()
        git(self.repo, "commit", "--quiet", "-am", "Guard")
        commit = git(self.repo, "rev-parse", "HEAD")
        git(self.repo, "remote", "add", "origin", "https://github.com/o/r.git")
        view = json.dumps({"title": "Reject duplicates", "body": "add returns false.", "headRefOid": commit, "baseRefOid": self.head, "baseRefName": "main"})
        write(self.base, {"bin/view": view, "bin/diff": git(self.repo, "diff", self.head, commit) + "\n",
                          "bin/gh": f"#!/bin/sh\ncat '{self.base}/bin/'\"$2\"\n"})
        (self.base / "bin/gh").chmod(0o755)
        os.environ["PATH"] = f"{self.base}/bin:{os.environ['PATH']}"
        worker = Reviewer([finding])
        code, output = self.start(worker, "pr", "7", requirement=None)
        self.assertEqual(code, 0, output)
        self.assertIn("Reject duplicates\n\nadd returns false.", worker.turns[0][2])
        self.assertEqual((self.review()["passes"][0]["snapshot"]["new"], self.result()["baseline"]), (commit, commit))
        code, output = self.resume(worker, "--check", "true", edits=FIX)
        self.assertEqual((code, len(worker.turns), self.review()["verdict"]), (0, 1, "REVISE"), output)
        self.assertIn("pr 7 no longer shows them faithfully", output)

    def test_a_target_on_another_branch_names_the_worktree_and_reviews_nothing(self):
        git(self.repo, "switch", "--quiet", "-c", "other")
        self.change()
        git(self.repo, "commit", "--quiet", "-am", "Guard")
        commit = git(self.repo, "rev-parse", "HEAD")
        git(self.repo, "switch", "--quiet", "main")
        worker = Reviewer([])
        code, output = self.call(worker, "start", "--repo", self.repo, "--reviewer", REVIEWER, "commit", commit)
        self.assertEqual((code, worker.turns), (1, []))
        self.assertIn("sibling worktree", output)


class EvidenceTest(ReviewTest):
    def test_the_brief_holds_the_changed_lines_and_the_caller_outside_the_diff(self):
        self.change()
        worker = Reviewer([passing])
        self.start(worker)
        prompt = worker.turns[0][2]
        for line in ("+7     if (this.items.includes(item)) return undefined;", "4   if (queue.add(item) === undefined) throw new Error(\"rejected\");",
                     "3 Tests run with node --test."):
            self.assertIn(line, prompt)
        self.assertNotIn("row39", prompt)
        self.assertLess(prompt.index("Part C first"), prompt.index("Part A: every hunk"))

    def test_requested_evidence_is_exact_and_says_where_it_comes_from(self):
        self.change()
        write(self.repo, {"vendor/lib.js": "export const LIMIT = 3;\n", "vendor/.env": "KEY=1\n"})
        need = [{"read": "src/far.js", "from": 20, "to": 21}, {"read": "src/queue.js", "from": 7, "to": 7, "side": "old"},
                {"read": "vendor/lib.js"}, {"find": "row39"}, {"find": "LIMIT", "in": "vendor"}, {"list": "."}, {"list": "src"},
                {"read": "src/none.js"}, {"read": "../x"}, {"read": "vendor/.env"}, {"read": ".git/config"}, {"list": ".git"}]
        worker = Reviewer([{"need": need}, lambda p: passing(worker.turns[0][2])])
        code, output = self.start(worker)
        served = worker.turns[1][2]
        self.assertEqual(code, 0, output)
        self.assertEqual(worker.turns[0][1], worker.turns[1][1])
        for text in ("### src/far.js (unchanged", "20 export const row20 = 20;\n21 export const row21 = 21;", "### src/queue.js@old (before the change",
                      "7     this.items.push(item);", "### vendor/lib.js: UNAVAILABLE", "src/far.js:39 export const row39", "submit.js",
                      "### src/none.js: UNAVAILABLE", "### ../x: UNAVAILABLE", "### vendor/.env: UNAVAILABLE",
                      "### .git/config: UNAVAILABLE", "### .git: UNAVAILABLE"):
            self.assertIn(text, served)
        for text in ("export const LIMIT = 3;", "KEY=1", "\nvendor/", "[core]"):
            self.assertNotIn(text, served)
        self.assertEqual(self.review()["passes"][0]["requests"], [need])

    def test_a_sensitive_changed_path_blocks_before_any_model_turn(self):
        write(self.repo, {".env.local": "PRIVATE_VALUE\n"})
        worker = Reviewer([passing])
        code, output = self.call(worker, "start", "--repo", self.repo, "--reviewer", REVIEWER,
                                 "--requirement", "-", "uncommitted", stdin=REQUEST)
        self.assertEqual((code, worker.turns), (1, []))
        self.assertIn("sensitive path", output)
        self.assertNotIn("PRIVATE_VALUE", output)

    def test_a_sensitive_baseline_path_never_appears_in_evidence(self):
        write(self.repo, {"src/.env.local": "ROW_MARKER=private\n"})
        git(self.repo, "add", "src/.env.local")
        git(self.repo, "commit", "-m", "Local synthetic configuration")
        self.change()
        need = [{"find": "ROW_MARKER"}, {"list": "src"}, {"read": "src/.env.local", "side": "old"}, {"read": "src/.env.local"}]
        worker = Reviewer([{"need": need}, lambda p: passing(worker.turns[0][2])])
        code, output = self.start(worker)
        self.assertEqual(code, 0, output)
        opening, served = (turn[2] for turn in worker.turns)
        self.assertNotIn(".env.local", opening)
        self.assertNotIn("\n.env.local", served)
        self.assertNotIn("ROW_MARKER=private", served)
        self.assertEqual(served.count("### src/.env.local: UNAVAILABLE"), 2)

    def test_a_checkout_that_changes_during_the_review_credits_nothing(self):
        self.change()

        def moved(prompt):
            write(self.repo, {"src/queue.js": "changed\n"})
            return finding(worker.turns[0][2])

        worker = Reviewer([{"need": [{"read": "src/far.js"}]}, moved])
        code, output = self.start(worker)
        self.assertEqual((code, self.result()["status"]), (1, "BLOCKED"))
        self.assertIn("Nothing from this pass is credited", output)
        self.assertEqual((self.review()["passes"][0]["report"], self.review()["pending"]), (None, None))

    def test_a_citation_that_was_not_shown_is_served_once_and_then_refused(self):
        self.change()

        def unseen(prompt):
            report = passing(worker.turns[0][2])
            report["behaviors"][0]["trace"].append("src/far.js:30 row30: the limit")
            return report

        worker = Reviewer([unseen, unseen])
        code, output = self.start(worker)
        self.assertEqual(code, 0, output)
        self.assertIn("30 export const row30 = 30;", worker.turns[1][2])
        self.assertEqual(len(self.review()["passes"]), 1)

        def missing(prompt):
            report = passing(prompt if "## Inventory" in prompt else first[-1])
            first.append(prompt)
            report["behaviors"][0]["trace"].append("src/far.js:900 row900: the limit")
            return report

        first = []
        worker = Reviewer([lambda p: (first.append(p), missing(p))[1], lambda p: missing(first[0]), lambda p: (first.insert(0, p), missing(p))[1], lambda p: missing(first[0])])
        code, output = self.start(worker)
        self.assertEqual(code, 1, output)
        self.assertIn("src/far.js:900", output)

    def test_a_large_hunk_is_not_credited_until_it_is_shown(self):
        big = "".join(f"export const big{n} = {n}; // {'x' * 300}\n" for n in range(1, 420))
        self.change({"src/big.js": big})
        with patch.object(run, "CHANGED_CHARS", 5000):
            worker = Reviewer([lambda p: {**passing(p), "behaviors": [], "no_behavior_change": "constants"},
                               lambda p: {**passing(worker.turns[0][2]), "behaviors": [], "no_behavior_change": "constants"}] * 2)
            code, output = self.start(worker)
        self.assertIn("## Hunks not shown yet", worker.turns[0][2])
        self.assertIn("400 export const big400", worker.turns[1][2])
        self.assertEqual(code, 1, "419 lines do not fit in one read of 400")
        self.assertIn("src/big.js:1 add", output)

    def test_a_handed_off_reviewer_gets_all_the_evidence_again(self):
        self.change()

        def handed(prompt):
            worker.handoffs[worker.turns[0][1]] = "/note"
            return {"need": [{"read": "src/far.js", "from": 5, "to": 5}]}

        worker = Reviewer([handed, passing])
        self.start(worker)
        self.assertNotEqual(worker.turns[0][1], worker.turns[1][1])
        self.assertIn("## Inventory", worker.turns[1][2])
        self.assertIn("5 export const row5 = 5;", worker.turns[1][2])
        self.assertEqual(self.review()["handoffs"], ["/note"])


class ReportTest(ReviewTest):
    def rejects(self, change, message):
        self.change()
        snapshot = Snapshot(self.repo, ["uncommitted"])
        scope = run.scope_of(snapshot, None)
        prompt = run.opening({"requirement": REQUEST, "decisions": [], "plan_inputs": {}, "briefing": [],
                              "passes": [{"kind": "full", "checks": [], "delta": None}]}, snapshot, scope)
        reports.check(finding(prompt), scope)
        report = finding(prompt)
        change(report)
        with self.assertRaisesRegex(reports.Unusable, message):
            reports.check(report, scope)

    def test_coverage_is_one_to_one(self):
        self.rejects(lambda r: r["passing_hunks"].pop(), "hunk coverage: missing h2")
        self.rejects(lambda r: r["passing_hunks"].append("h1"), "hunk coverage: repeated h1")
        self.rejects(lambda r: r["passing_hunks"].append("h9"), "hunk coverage: unknown h9")
        self.rejects(lambda r: r["useful_tests"].clear(), "test coverage: missing t1")

    def test_a_verdict_needs_its_evidence_and_its_action(self):
        self.rejects(lambda r: r["behaviors"][0].update(trace=["somewhere"]), "no `path:line`")
        self.rejects(lambda r: r["behaviors"][0].update(category="coverage gap"), "needs an edit or a question")
        self.rejects(lambda r: r["behaviors"][0].update(category="ok", test=None), "needs the test that would fail")
        self.rejects(lambda r: r["defects"][0].update(edits=[]), "needs an edit or a question")
        self.rejects(lambda r: r["useful_tests"][0].update(fails_if="test/queue.test.js:8 the test"), "test's own file")
        self.rejects(lambda r: r["edits"][0].update(evidence=[]), "no evidence")
        self.rejects(lambda r: r["edits"].append({**r["edits"][0], "id": "e2"}), "no finding names e2")
        self.rejects(lambda r: r["edits"][0].update(depends=["e7"]), "depends on an edit")
        self.rejects(lambda r: r["behaviors"].clear(), "Part C has no behavior")
        self.rejects(lambda r: r["checks"][0].update(source="the README"), "no `path:line`")

    def test_behaviors_come_before_hunks_and_classes(self):
        def reorder(report):
            report["behaviors"] = report.pop("behaviors")
        self.rejects(reorder, "Part C")

    def test_a_test_with_a_double_needs_its_reachability(self):
        doubled = {**CHANGED, "test/queue.test.js": CHANGED["test/queue.test.js"].replace("  const queue = new Queue();", "  const queue = { add: mock.fn() };")}
        self.change(doubled)
        snapshot = Snapshot(self.repo, ["uncommitted"])
        self.assertTrue(snapshot.tests[0]["double"])
        scope = run.scope_of(snapshot, None)
        report = {**copy.deepcopy(EMPTY), "no_behavior_change": "x", "passing_hunks": list(scope["hunks"]),
                  "useful_tests": [{"id": "t1", "fails_if": "src/queue.js:7 x"}]}
        with self.assertRaisesRegex(reports.Unusable, "uses a double"):
            reports.check(report, scope)

    def test_an_unusable_report_gets_one_fresh_retry_and_then_the_labelled_inline_review(self):
        self.change()
        worker = Reviewer(["not json", lambda p: finding(p, passing_hunks=[]), finding])
        code, output = self.start(worker)
        review = self.review()
        self.assertEqual((code, len(worker.turns), len(review["passes"])), (1, 2, 1))
        self.assertNotEqual(worker.turns[0][1], worker.turns[1][1])
        self.assertEqual(worker.turns[0][2], worker.turns[1][2])
        self.assertEqual([item["outcome"][:8] for item in review["passes"][0]["launches"]], ["unusable", "unusable"])
        self.assertIn("NEXT inline", output)
        self.assertUntouched()
        self.assertEqual(self.resume(worker, "--check", "true", edits=FIX)[0], 2)
        self.assertUntouched()
        report = self.base / "inline.json"
        report.write_text(json.dumps(finding(worker.turns[0][2])))
        code, output = self.resume(worker, "--inline-report", report)
        self.assertEqual((code, len(worker.turns)), (0, 2), output)
        self.assertIn("Not independently reviewed", output)
        self.assertEqual(len(self.review()["passes"]), 1)
        self.assertIn("NEXT edits", output)


class FixTest(ReviewTest):
    def begin(self, *replies):
        self.change()
        self.worker = Reviewer([finding, *replies])
        self.start(self.worker)

    def test_an_accepted_fix_is_verified_checked_and_reviewed_by_a_fresh_reviewer(self):
        self.begin(passing)
        code, output = self.resume(self.worker, "--check", f"echo checked > '{self.base}/ran'", "--check", "true", edits=FIX)
        self.assertEqual(code, 0, output)
        self.assertEqual(self.source(), CHANGED["src/queue.js"].replace("undefined", "false"))
        self.assertEqual((self.base / "ran").read_text(), "checked\n")
        self.assertEqual([output.count(f"# Pass {number}, full") for number in (1, 2)], [1, 1])
        review, result = self.review(), self.result()
        self.assertIsNone(review["publication"]["conflict"])
        self.assertEqual((review["verdict"], len(review["passes"]), review["open"], len(review["closed"])), ("APPROVE", 2, [], 1))
        fixes = review["passes"][0]["fixes"]
        self.assertEqual((fixes["accepted"], [row.split(":")[0] for row in fixes["verified"]]), (["e1"], ["right after the edits, exit 0", "after the checks, exit 0"]))
        self.assertNotEqual(self.worker.turns[0][1], self.worker.turns[1][1])
        self.assertIn("return false;", self.worker.turns[1][2])
        for carried in ("add returns undefined.", "REVISE", "Submit the same item twice."):
            self.assertNotIn(carried, self.worker.turns[1][2], "an earlier verdict reached the fresh reviewer")
        # The plan that was carried out is what an approved review publishes, as make-plan2 does.
        self.assertEqual((result["status"], result["findings"], result["version"]), ("APPROVE", [], 2))
        self.assertEqual(json.loads((self.run / "plan.json").read_text())["open_decisions"], [])
        self.assertEqual(git(self.repo, "diff", "--cached"), "")
        self.assertEqual(git(self.repo, "rev-parse", "HEAD"), self.head)

    def test_reviewer_check_is_not_in_the_resume_template_or_run_by_the_runner(self):
        self.change()
        marker = self.base / "reviewer-command-ran"
        command = f"touch '{marker}'"
        worker = Reviewer([lambda prompt: finding(prompt, checks=[{"command": command, "source": "AGENTS.md:3"}]), passing])
        code, output = self.start(worker)
        self.assertEqual(code, 0, output)
        self.assertIn("commands you independently select from trusted, unchanged baseline", output)
        self.assertNotIn(marker.name, output)
        self.assertEqual(self.review()["passes"][0]["report"]["checks"][0]["command"], command)

        code, output = self.resume(worker, "--check", "printf coordinator-check", edits=FIX)
        self.assertEqual(code, 0, output)
        self.assertEqual(self.review()["checks"][0]["run"][0]["tail"], "coordinator-check")
        self.assertFalse(marker.exists())

    def test_a_confirmed_fix_closes_while_other_findings_stay_and_a_doubted_one_does_not(self):
        for evidence, left in (("src/submit.js:4", ["Unverified contract: Submit"]), ("src/queue.js:7", ["Defect 1 (high)", "Unverified contract: Submit"])):
            with self.subTest(evidence):
                write(self.repo, FILES)

                def elsewhere(prompt):
                    report = asked(prompt)
                    row = report["behaviors"][0]
                    # The first behavior still traces the fixed line and is right.
                    report["behaviors"] = [{**row, "category": "ok", "question": None}, {**row, "name": "Submit", "trace": [f"{evidence} submit: calls add"], "test": None}]
                    return report

                self.begin(elsewhere)
                code, output = self.resume(self.worker, "--check", "true", edits=FIX)
                self.assertEqual(code, 0, output)
                issues = [item["issue"] for item in self.review()["open"]]
                self.assertEqual([issue[:len(start)] for issue, start in zip(issues, left, strict=True)], left)

    def test_each_fix_is_judged_by_its_own_lines(self):
        def two(prompt):
            report = finding(prompt)
            report["edits"].append({**report["edits"][0], "id": "e2", "anchor": "test/queue.test.js:11", "change": "Assert the second result."})
            return {**report, "useful_tests": [], "tests": [{"id": "t1", "verdict": "name overstates", "fails_if": "src/queue.js:7 without the guard",
                                                             "reachability": "n/a", "contract": "n/a", "note": "It asserts nothing.", "edits": ["e2"], "question": None}]}

        def doubt(prompt):
            report = asked(prompt)
            report["behaviors"][0]["trace"] = ["src/queue.js:7 add: returns false"]
            return report

        self.change()
        self.worker = Reviewer([two, doubt])
        self.start(self.worker)
        second = {"id": "e2", "path": "test/queue.test.js", "old": "  queue.add(1);\n  queue.add(1);\n", "new": "  queue.add(1);\n  assert.equal(queue.add(1), false);\n"}
        code, output = self.resume(self.worker, "--check", "true", edits={"edits": [*FIX["edits"], second]})
        self.assertEqual(code, 0, output)
        self.assertEqual([item["edits"] for item in self.review()["closed"]], [["e2"]])
        self.assertEqual([(item["status"], item["pass"]) for item in self.review()["open"]], [("applied", 1), ("open", 2)])

    def test_a_refused_edit_writes_nothing(self):
        self.begin()
        for edits, reason in (({"edits": [{**FIX["edits"][0], "old": "this.items"}]}, "refused"),
                              ({"edits": [{**FIX["edits"][0], "old": "this.items = [];", "new": "this.items = [1];"}]}, "refused")):
            code, output = self.resume(self.worker, "--check", "true", edits=edits)
            self.assertEqual(code, 0, output)
            self.assertIn(reason, output)
            self.assertUntouched()
            review = self.review()
            self.assertEqual((review["verdict"], review["open"][0]["status"], len(review["passes"])), ("REVISE", "open", 1))
            self.assertEqual(self.result()["status"], "REVISE", "the published plan does not depend on which command prints it")
            review["pending"] = {"action": "edits", "ids": ["e1"]}
            (self.run / "review.json").write_text(json.dumps(review))

    def test_a_deletion_up_to_the_end_of_the_file_is_inside_its_hunk(self):
        self.begin(passing)
        added = CHANGED["test/queue.test.js"].removeprefix(FILES["test/queue.test.js"])
        self.worker.replies[0] = lambda p: {**passing(p), "behaviors": [], "no_behavior_change": "the added test is gone"}
        code, output = self.resume(self.worker, "--check", "true", edits={"edits": [{"id": "e1", "path": "test/queue.test.js", "old": added, "new": ""}]})
        self.assertEqual(code, 0, output)
        self.assertEqual(self.source("test/queue.test.js"), FILES["test/queue.test.js"])

    def test_only_the_reviewers_specifications_are_applied_and_none_is_dropped_silently(self):
        self.begin()
        for edits, message in (({"edits": [{**FIX["edits"][0], "id": "e2"}]}, "e2 is not a specification"), ({"edits": []}, "for each of: e1"),
                               ({"edits": [{"id": "e1", "path": "src/queue.js"}]}, "exactly id, path, old and new")):
            code, output = self.resume(self.worker, "--check", "true", edits=edits)
            self.assertEqual(code, 2, output)
            self.assertIn(message, output)
        code, output = self.resume(self.worker, edits=FIX)
        self.assertEqual(code, 2)
        self.assertIn("--check", output)
        self.assertUntouched()
        self.assertEqual(self.review()["pending"]["action"], "edits")
        code, output = self.resume(self.worker, edits={"edits": [], "undrafted": {"e1": "Two values fit."}})
        self.assertEqual(code, 0, output)
        self.assertIn("Two values fit.", output)
        self.assertEqual(self.review()["open"][0]["status"], "open")

    def test_a_state_that_changed_or_cannot_be_verified_before_the_edit_stops_it(self):
        self.begin()
        write(self.repo, {"src/submit.js": "changed\n"})
        code, output = self.resume(self.worker, "--check", "true", edits=FIX)
        self.assertEqual((code, self.result()["status"]), (1, "BLOCKED"))
        self.assertIn("Nothing was applied", output)
        self.assertEqual(self.source(), CHANGED["src/queue.js"])
        self.assertEqual(len(self.worker.turns), 1)
        for exit_code in (3, 4):
            with self.subTest(exit=exit_code):
                write(self.repo, FILES)
                self.begin()
                with patch.object(Snapshot, "script", return_value=(exit_code, "expect: cannot tell")):
                    code, output = self.resume(self.worker, "--check", "true", edits=FIX)
                self.assertEqual(code, 1)
                self.assertIn(f"exit {exit_code}", output)
                self.assertUntouched()

    def test_a_failed_or_missing_check_stays_open_and_reaches_the_next_reviewer(self):
        self.begin(passing)
        code, output = self.resume(self.worker, "--check", "echo BROKEN; exit 3", "--missing-check", "npm run build", "--targeted", "one line", edits=FIX)
        review = self.review()
        self.assertEqual((code, review["verdict"]), (0, "REVISE"), output)
        self.assertEqual({item.get("check") for item in review["open"]}, {"echo BROKEN; exit 3", "npm run build"})
        self.assertIn("BROKEN", self.worker.turns[1][2])
        self.assertEqual(review["passes"][1]["kind"], "full", "a failed check rules out a targeted confirmation")
        self.assertEqual(self.result()["status"], "REVISE")

    def test_a_check_that_changes_the_checkout_stops_the_review(self):
        self.begin()
        code, output = self.resume(self.worker, "--check", "echo generated > generated.txt", edits=FIX)
        self.assertEqual(code, 1)
        self.assertIn("after the checks", output)
        self.assertEqual(len(self.worker.turns), 1)
        self.assertEqual(self.review()["open"][0]["status"], "applied")

    def test_a_targeted_confirmation_covers_the_touched_lines_and_leaves_the_rest_open(self):
        def two(prompt):
            report = finding(prompt)
            report["behaviors"].append({**report["behaviors"][0], "name": "Submit", "category": "coverage gap", "defect": None, "question": "q1", "test": None})
            return {**report, "questions": [{"id": "q1", "kind": "blocker", "question": "Test submit too?", "needed_evidence": "The owner", "blocks": "the gap"}]}

        self.change()
        self.worker = Reviewer([two, passing])
        self.start(self.worker)
        code, output = self.resume(self.worker, "--check", "true", "--targeted", "One returned value; add has one caller.", edits=FIX)
        review = self.review()
        self.assertEqual((code, review["passes"][1]["kind"]), (0, "targeted"), output)
        self.assertEqual([row["id"] for row in review["passes"][1]["inventory"]["hunks"]], ["h1"])
        prompt = self.worker.turns[1][2]
        self.assertIn("## Applied edits", prompt)
        self.assertIn('edit e1 "src/queue.js": ok', prompt)
        self.assertEqual([(item["status"], item["issue"]) for item in review["open"]], [("open", "Coverage gap: Submit")])
        self.assertEqual(review["verdict"], "REVISE")

    def test_an_approved_change_outside_the_hunks_needs_a_verified_state_and_a_full_pass(self):
        def outside(prompt):
            report = finding(prompt)
            report["edits"][0].update(anchor="src/submit.js:4")
            return report

        self.change()
        worker = Reviewer([outside, passing])
        code, output = self.start(worker)
        self.assertIn("NEXT owner", output)
        plan = json.loads((self.run / "plan.json").read_text())
        self.assertEqual((plan["file_changes"], len(plan["open_decisions"])), ([], 1))
        self.assertEqual(self.call(worker, "verify", self.run)[0], 0)
        write(self.repo, {"src/submit.js": FILES["src/submit.js"].replace("=== undefined", "=== false")})
        self.assertEqual(self.call(worker, "verify", self.run)[0], 4)
        self.assertEqual(self.resume(worker, "--decision", "yes")[0], 1, "an unannounced change is not reviewed")

        write(self.repo, {"src/submit.js": FILES["src/submit.js"]})
        worker = Reviewer([outside, passing])
        self.start(worker)
        write(self.repo, {"src/submit.js": FILES["src/submit.js"].replace("=== undefined", "=== false")})
        code, output = self.resume(worker, "--approved-change", "Yes, fix submit.", "--check", "true")
        review = self.review()
        self.assertEqual((code, review["passes"][1]["kind"], review["verdict"]), (0, "full", "APPROVE"), output)
        self.assertIn("Yes, fix submit.", worker.turns[1][2])

    def test_the_fifth_pass_ends_the_review_with_what_is_open(self):
        self.change()
        worker = Reviewer([asked] * 5)
        self.start(worker)
        for number in range(2, 6):
            code, output = self.resume(worker, "--decision", f"answer {number}")
            self.assertEqual(code, 0, output)
        self.assertEqual(len(self.review()["passes"]), 5)
        self.assertIn("NEXT none", output)
        self.assertIn("OPEN", output)
        self.assertEqual(self.review()["verdict"], "REVISE")
        self.assertEqual(self.resume(worker, "--decision", "more")[0], 2)

    def test_a_fixed_commit_is_followed_up_only_when_the_comparison_is_faithful(self):
        self.change()
        git(self.repo, "commit", "--quiet", "-am", "Reject duplicates")
        commit = git(self.repo, "rev-parse", "HEAD")
        self.worker = Reviewer([finding, passing])
        self.start(self.worker, "commit", commit)
        code, output = self.resume(self.worker, "--check", "true", edits=FIX)
        self.assertEqual((code, self.review()["passes"][1]["snapshot"]["target"]), (0, ["ref", f"{commit}^"]), output)

        write(self.repo, {"src/queue.js": CHANGED["src/queue.js"], "unrelated.txt": "x\n"})
        self.worker = Reviewer([finding, passing])
        self.start(self.worker, "commit", commit)
        code, output = self.resume(self.worker, "--check", "true", edits=FIX)
        self.assertEqual((code, len(self.worker.turns), self.review()["verdict"]), (0, 1, "REVISE"), output)
        self.assertIn("not independently reviewed", output)
        self.assertIn("NEXT review", output)
        self.assertEqual(self.resume(self.worker)[0], 2)
        code, output = self.resume(self.worker, "--target", "uncommitted")
        self.assertEqual((code, len(self.worker.turns)), (0, 2), output)

    def test_a_reviewer_that_never_answered_can_start_again_on_the_same_state(self):
        self.change()

        def broken(prompt):
            raise RuntimeError("provider failed")

        worker = Reviewer([broken, passing])
        code, output = self.start(worker)
        self.assertEqual((code, self.result()["status"], self.review()["pending"]["action"]), (1, "BLOCKED", "review"))
        self.assertIn("provider failed", output)
        code, output = self.resume(worker)
        self.assertEqual((code, len(self.review()["passes"]), self.review()["verdict"]), (0, 1, "APPROVE"), output)


class InventoryTest(unittest.TestCase):
    def test_declarations_and_tests_of_the_supported_languages(self):
        cases = {
            "a.kt": ("@Composable\nfun Screen(x: Int) {\n}\ndata class A(\n  val x: Int,\n) {\n  companion object {\n  }\n}\nfun helper() {}\n",
                     [(2, "Screen", []), (4, "A", []), (7, "Companion", ["A"])]),
            "a.py": ("class A:\n    class B:\n        pass\ndef f():\n    pass\n", [(1, "A", []), (2, "B", ["A"])]),
            "a.go": ("type A struct {\n}\nfunc f() {}\n", [(1, "A", [])]),
            "a.ts": ("export interface A {\n}\nexport default class B extends A {\n}\nconst x = 1;\n", [(1, "A", []), (3, "B", [])]),
        }
        for path, (source, expected) in cases.items():
            with self.subTest(path):
                self.assertEqual(declarations(path, source.splitlines()), expected)
        tests = {
            "a.kt": ("  @Test\n  fun `a name`() = runTest {\n    x()\n  }\n", [(1, 2, 4)]),
            "a.py": ("def test_a():\n    pass\n\nx = 1\n", [(1, 1, 3)]),
            "a.mjs": ("describe('x', () => {\n  it('a', () => {\n    y();\n  });\n});\n", [(2, 2, 4)]),
            "a.rs": ("#[test]\nfn a() {\n}\n", [(1, 2, 3)]),
        }
        for path, (source, expected) in tests.items():
            with self.subTest(path):
                self.assertEqual(test_definitions(path, source.splitlines()), expected)
        self.assertIsNone(review_snapshot.language("a.unknown"))


if __name__ == "__main__":
    unittest.main()
