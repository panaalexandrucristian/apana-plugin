import base64
import concurrent.futures
import copy
import itertools
import json
import os
import signal
import subprocess
import sys
import tempfile
import unittest
from contextlib import nullcontext, redirect_stderr, redirect_stdout
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import BytesIO, StringIO
from pathlib import Path
from threading import Barrier, Event, Lock, Thread
from urllib.error import HTTPError
from unittest.mock import Mock, patch
from urllib.parse import urlsplit

from langgraph.pregel._executor import BackgroundExecutor
from langsmith import get_tracing_context, tracing_context
from langsmith.run_trees import RunTree
from langsmith.utils import tracing_is_enabled

from contracts import check_plan, compact_call_stacks, parse, rows, strings
from evidence import Evidence, git_environment, repo_path
from opencode import CompactionRequired, OpenCode, new_id, same_model
from run import build_graph, cancel_on_interrupt, json_text, main, model_ref


START = {"path": "queue.py", "symbol": "enqueue", "line": 2, "via": "public function"}
PLAN = {
    "summary": "Reject duplicate items in the queue.",
    "approach": "Check for duplicates at the public entry point.",
    "network": "The in-memory queue has no network calls.",
    "file_changes": [{"path": "queue.py", "changes": [{
        "requirement": "Reject duplicates", "target": "enqueue",
        "change": "Reject a value that is already queued.", "expected_result": "Queue size stays the same.",
        "reason": "A second enqueue must not add another copy.",
        "evidence": {"explanation": "The public queue entry point.", "source": [{"path": "queue.py", "line": 2}]},
    }]}],
    "call_stacks": [{"flow": "Enqueue an item", "trigger": "Caller submits an item",
                     "current": [START], "proposed": [{"current": 0}], "observable_result": "Queue size"}],
    "phases": [{"title": "Handle duplicate submissions", "test_first": "Enqueue the same item twice.",
                "then": "Reject the second enqueue."}],
    "verification": ["Start with an empty queue, enqueue the same value twice, expect one stored item."],
    "open_decisions": [],
}
FINDING = {"issue": "Missing rejection evidence", "evidence": "Request requires rejection.",
           "fix": "Check the rejection result as well as the queue size.", "confidence": 100}
EVIDENCE = {"queue.py": {2: "def enqueue(item):", 3: "    append(item)"}}
MODELS = {"executor": model_ref("claude-agent/sonnet#medium"),
           "checker": model_ref("claude-agent/haiku#low"),
           "reviewer": model_ref("claude-agent/opus#xhigh")}
REVISED_VERIFICATION = "Enqueue the same value twice. Expect a rejection and one stored item."
RESOLVED = {"id": 1, "status": "RESOLVED", "evidence": "The request and queue.py:2",
             "action": "Check the rejection outcome", "proof": {"path": ["verification", 0],
             "before": PLAN["verification"][0], "after": REVISED_VERIFICATION}}
DECISION = {"question": "Which rejection result is public?", "needed_evidence": "Caller contract",
            "blocks": "Choose the assertion for the rejection result"}
BLOCKED = {**RESOLVED, "status": "BLOCKED", "decision": DECISION["question"], "action": DECISION["blocks"]}


def fixture_git(root, *args):
    env = {**git_environment(), "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull,
           "GIT_ATTR_NOSYSTEM": "1"}
    return subprocess.run(["git", "-C", str(root), "-c", "commit.gpgSign=false",
                           "-c", f"core.hooksPath={os.devnull}", "-c", f"core.excludesFile={os.devnull}",
                           "-c", f"core.attributesFile={os.devnull}", *args], check=True, env=env,
                          capture_output=True, text=True).stdout.strip()


def init_repo(root, files):
    fixture_git(root, "init", "--quiet")
    for path, contents in files.items():
        file = root / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(contents, encoding="utf-8")
    fixture_git(root, "add", "--force", "--", *files)
    fixture_git(root, "-c", "user.name=Test", "-c", "user.email=test@example.com",
                "commit", "--quiet", "-m", "Queue implementation")
    return fixture_git(root, "rev-parse", "HEAD")


class ScriptedWorker:
    def __init__(self, replies):
        self.handoffs = {}
        self.replies = replies
        self.calls = []
        self.language_calls = []
        self.replays = {}
        self.sessions = []
        self.lock = Lock()
        self.cancelled = Event()

    check_cancelled = OpenCode.check_cancelled

    def check_models(self, target, roles):
        pass

    def isolate(self):
        return nullcontext()

    def interrupt_active(self):
        pass

    def ask(self, role, prompt, model, session, *, continuation=None):
        with self.lock:
            supplied = session
            if continuation is not None:
                self.replays[role] = prompt
            if session in self.handoffs:
                session = None
            if session is not None and continuation is not None:
                prompt = continuation
            if session is None:
                session = f"ses_{role.replace('-', '_')}"
                self.sessions.append(session)
            calls = self.language_calls if role.startswith("english-") else self.calls
            calls.append((role, supplied, session, model, prompt))
        value = self.replies.get(role, {"english": True}) if calls is self.language_calls else self.replies[role]
        value = value(prompt) if callable(value) else value
        return session, value if isinstance(value, str) else json.dumps(value)

    def close(self):
        return []


class OpenCodeTest(unittest.TestCase):
    def test_continuation_replays_full_material_when_handoff_is_needed(self):
        model = MODELS["executor"]
        for state in ("resumed", "already archived", "native compaction"):
            with self.subTest(state=state):
                worker, _ = self.api_worker([])
                if state == "already archived":
                    worker.handoffs["ses_prior"] = "HANDOFF.md"
                result = ("ses_result", "{}")
                error = CompactionRequired("ses_prior")
                replies = [error, result] if state == "native compaction" else [result]
                with patch.object(worker, "ask_once", side_effect=replies) as ask_once, \
                        patch.object(worker, "save_handoff") as handoff:
                    self.assertEqual(worker.ask("follow-up", "Complete evidence", model, "ses_prior",
                                                continuation="New lines only"), result)
                expected = []
                if state != "already archived":
                    expected.append(("follow-up", "New lines only", model, "ses_prior"))
                if state != "resumed":
                    expected.append(("follow-up", "Complete evidence", model, None))
                self.assertEqual([call.args for call in ask_once.call_args_list], expected)
                self.assertEqual(handoff.call_count, int(state == "native compaction"))

    def test_isolation_distinguishes_token_refresh_from_an_active_account_change(self):
        worker_url = "http://127.0.0.1:43210"
        account = {"integrationID": "fixture-oauth", "id": "cred_original", "active": True,
                   "value": {"type": "oauth", "access": "fixture-old", "refresh": "fixture-refresh", "expires": 100}}
        refreshed = {**account["value"], "access": "fixture-new", "refresh": "fixture-rotated", "expires": 200}
        cases = (
            ("same account", [account], None),
            ("same account after refresh", [{**account, "value": refreshed}], None),
            ("different active account", [dict(account, active=False), dict(account, id="cred_other")],
             "same active OpenCode accounts"),
            ("different active account after refresh", [dict(account, id="cred_other", value=refreshed)],
             "same active OpenCode accounts"),
            ("unverifiable active account", [{"integrationID": "fixture-oauth", "id": "cred_original"}],
             "Cannot verify the active OpenCode accounts"),
        )
        with tempfile.TemporaryDirectory() as profile:
            data = Path(profile) / "opencode"
            data.mkdir()
            (data / "opencode.db").touch()
            for name, entries, error in cases:
                with self.subTest(case=name):
                    worker, _ = self.api_worker([
                        ("GET", "/api/info", 200, {"version": "2.6.7"}),
                        ("GET", "/api/credential", 200, {"data": [account]}),
                        ("GET", "/api/credential", 200, {"data": entries}),
                    ])
                    process = Mock(stdout=iter([f"APANA_WORKER {worker_url}\n"]))
                    with patch.dict(os.environ, {"XDG_DATA_HOME": profile, "OPENCODE_DB": "opencode.db"}), \
                            patch("opencode.subprocess.Popen", return_value=nullcontext(process)):
                        if error is None:
                            with worker.isolate():
                                self.assertEqual(worker.url, worker_url)
                        else:
                            with self.assertRaisesRegex(RuntimeError, error), worker.isolate():
                                self.fail("An unverified worker was admitted")
                    process.stdin.close.assert_called_once()

    def test_defect5_interrupts_during_owned_cleanup_preserve_prior_failures_and_later_workers(self):
        trial = "/api/session/ses_worker"
        wait = "/api/experimental/session/ses_worker/wait"
        prompt = "msg_reserved_1"
        operations = [
            ("POST", trial + "/interrupt", 1, "interrupt"),
            ("POST", wait, 1, "settlement"),
            ("GET", trial + "/inbox", 1, "inbox lookup"),
            ("DELETE", trial + f"/inbox/{prompt}", 1, "inbox cancellation"),
            ("GET", trial + "/inbox", 2, "inbox cancellation readback"),
            ("GET", trial + f"/message/{prompt}", 1, "admission"),
            ("PATCH", trial, 1, "archive"),
            ("GET", trial, 1, "archive"),
        ]
        for method, route, occurrence, stage in operations:
            with self.subTest(method=method, route=route, occurrence=occurrence):
                worker, _ = self.api_worker([])
                worker.sessions.extend(["ses_earlier", "ses_worker", "ses_later"])
                worker.active.add("ses_worker")
                worker.pending_prompts["ses_worker"] = (prompt, stage != "admission")
                interrupted = KeyboardInterrupt("fixture interruption")
                calls = []

                def opener(request, *, timeout):
                    operation = (request.method, urlsplit(request.full_url).path)
                    calls.append(operation)
                    if operation == (method, route) and calls.count(operation) == occurrence:
                        raise interrupted
                    if operation == ("PATCH", "/api/session/ses_earlier"):
                        raise OSError("earlier archive failure")
                    if operation == ("POST", trial + "/interrupt"):
                        envelope = {"interrupted": True}
                    elif operation == ("GET", trial + "/inbox"):
                        queued = stage != "admission" and calls.count(operation) == 1
                        envelope = {"data": [{"id": prompt}] if queued else []}
                    elif operation == ("GET", trial + f"/message/{prompt}"):
                        envelope = {"data": {"type": "user", "id": prompt}}
                    else:
                        envelope = {"data": self.info(archived=7, session=operation[1].rsplit("/", 1)[-1])}
                    reply = BytesIO(json.dumps(envelope).encode())
                    reply.status = 200
                    return reply

                worker.opener.open.side_effect = opener
                with self.assertRaises(KeyboardInterrupt) as raised:
                    worker.close()
                self.assertIs(raised.exception, interrupted)
                self.assertIn(("PATCH", "/api/session/ses_later"), calls)
                self.assertIn(("GET", "/api/session/ses_later"), calls)
                notes = "\n".join(raised.exception.__notes__)
                self.assertIn("earlier archive failure", notes)
                self.assertRegex(notes, rf"ses_worker: .*{stage}")

    def test_defect4_in_flight_session_check_does_not_dispatch_a_prompt_after_cancellation(self):
        route = "/api/session/ses_worker"
        checking, release = Event(), Event()
        results = []

        def finish_session_check(_):
            checking.set()
            self.assertTrue(release.wait(10))
            return {"data": self.info()}

        replies = [
            ("POST", "/api/session", 200, {"data": self.info()}),
            ("GET", route, 200, finish_session_check),
            ("PATCH", route, 204, None),
            ("GET", route, 200, {"data": self.info(archived=7)}),
        ]
        worker, calls = self.api_worker(replies)

        def ask():
            try:
                worker.ask("review", "Review the fixture plan", MODELS["reviewer"])
            except Exception as error:
                results.append(error)

        thread = Thread(target=ask)
        thread.start()
        try:
            self.assertTrue(checking.wait(10))
            worker.cancelled.set()
        finally:
            release.set()
            thread.join(10)
        self.assertFalse(thread.is_alive())
        self.assertEqual(len(results), 1)
        self.assertIn("cancelled", str(results[0]))
        self.assertEqual(worker.close(), [])
        self.assertNotIn(("POST", route + "/prompt"), [(method, path) for method, path, _ in calls])

    def api_worker(self, replies):
        # Exercise the production decoder and request construction without a real provider.
        worker = OpenCode.__new__(OpenCode)
        worker.url = "http://127.0.0.1:8080"
        worker.headers = {"Content-Type": "application/json"}
        worker.directory = "/tmp/make-plan2-test"
        worker.database = None
        worker.parent_connection = None
        worker.sessions, worker.active, worker.last_idle, worker.lock = [], set(), {}, Lock()
        worker.handoffs, worker.step_limits = {}, {}
        worker.cancelled = Event()
        worker.pending_prompts, worker.reserved_sessions, worker.creation_errors = {}, {}, []
        worker.uncertain_wakes = set()
        numbers = iter(range(1, 100))
        ids = patch("opencode.new_id", side_effect=lambda prefix: "ses_worker" if prefix == "ses" else f"msg_reserved_{next(numbers)}")
        ids.start()
        self.addCleanup(ids.stop)
        calls = []
        pending = iter(replies)

        def open_request(request, *, timeout):
            method, path, status, data = next(pending)
            url = urlsplit(request.full_url)
            self.assertEqual((request.method, url.path + (f"?{url.query}" if url.query else "")), (method, path))
            payload = json.loads(request.data) if request.data is not None else None
            calls.append((method, path, payload))
            if isinstance(data, BaseException):
                raise data
            body = b"" if status == 204 else json.dumps(data(payload) if callable(data) else data).encode()
            response = BytesIO(body)
            response.status = status
            return response

        worker.opener = Mock()
        worker.opener.open.side_effect = open_request
        self.addCleanup(lambda: self.assertEqual(list(pending), [], "requests left unconsumed"))
        return worker, calls

    def info(self, *, updated=1, idle=None, outcome=None, archived=None, model=None, session="ses_worker"):
        time = {"created": 1, "updated": updated}
        if idle is not None:
            time["busy"] = idle - 3
            time["idle"] = idle
        if archived is not None:
            time["archived"] = archived
        return {"id": session, "projectID": "global", "agent": "plan", "title": "make-plan2: review", "cost": 0,
                "metadata": {"apana": {"makePlan2": True}},
                "tokens": {"input": int(idle is not None), "output": int(outcome == "succeeded"),
                           "reasoning": 0, "cache": {"read": 0, "write": 0}},
                "location": {"directory": "/tmp/make-plan2-test"},
                "time": time, "permissions": [{"action": "*", "resource": "*", "effect": "deny"}],
                "model": {"variant": "default", **(MODELS["reviewer"] if model is None else model)},
                **({"outcome": outcome} if outcome is not None else {})}

    def receipt(self, user_id, payload, time, *, delivery="queue"):
        return {"data": {"type": "user", "id": user_id, "sessionID": "ses_worker",
                         "time": {"created": time}, "payload": payload, "delivery": delivery}}

    def wake_prompt(self, index=1):
        return ("PATCH", f"/api/session/ses_worker/inbox/msg_reserved_{index}", 204, None)

    def turn(self, start, model, *, before=(), after=(), compaction=False, changed_admission=False,
             only_commentary=False, selected=None, admitted_fields=None, stored_fields=None, prompt_index=1,
             delivery="queue"):
        user = {"type": "user", "id": f"msg_user_{start}", "time": {"created": start}}
        parts = [{"type": "reasoning", "text": "Hidden"}, {"type": "text", "text": '{"findings":[]}'}]
        if model["providerID"] == "openai":
            parts = [{"type": "text", "text": "Commentary", "native": {"phase": "commentary"}},
                     *parts[:1], {"type": "text", "text": '{"find', "native": {"phase": "final_answer"}},
                     {"type": "text", "text": 'ings":[]}', "native": {"phase": "final_answer"}}]
        reply = {"type": "assistant", "id": f"msg_reply_{start}", "agent": "plan", "finish": "stop",
                  "time": {"created": start + 1, "completed": start + 2}, "model": model,
                  "cost": 0, "tokens": {"input": 1, "output": 1, "reasoning": 0, "cache": {"read": 0, "write": 0}},
                 "content": parts[:1] if only_commentary else parts}
        idle = {"type": "idle", "id": f"msg_end_{start}", "time": {"created": start + 3},
                "outcome": "succeeded"}
        history = [*before, user, reply, idle, *after]
        if compaction:
            history.insert(len(before) + 1, {"type": "compaction", "id": f"msg_compact_{start}",
                                           "time": {"created": start + 1}, "status": "completed",
                                           "reason": "auto", "summary": "Verified source."})

        def receipt(payload):
            user["id"] = payload["id"]
            self.assertIn("Write all generated prose in English", payload["text"])
            admitted = {**payload, "text": "Different prompt"} if changed_admission else payload
            user["text"] = admitted["text"]
            user.update(stored_fields or {})
            content = {"text": admitted["text"]}
            content.update(admitted_fields or {})
            return self.receipt(user["id"], content, start, delivery=delivery)

        def messages(_payload):
            page = list(reversed(history[-32:]))
            cursor = {}
            for direction, message in (("previous", page[0]), ("next", page[-1])):
                data = {"id": message["id"], "order": "desc", "direction": direction}
                cursor[direction] = base64.urlsafe_b64encode(json.dumps(data).encode()).decode().rstrip("=")
            return {"data": page, "cursor": cursor}

        route = "/api/session/ses_worker"
        settled = history[-1]["time"]["created"]
        terminal = self.info(updated=settled, idle=settled, outcome="succeeded", model=selected or model)
        requests = [
            ("POST", route + "/prompt", 200, receipt),
            self.wake_prompt(prompt_index),
            ("POST", "/api/experimental/session/ses_worker/wait", 204, None),
            ("GET", route, 200, {"data": terminal}),
            ("GET", route + "/message?limit=32&order=desc", 200, messages),
        ]
        return requests, history

    def test_cleanup_confirms_archive_for_idle_and_interrupted_workers(self):
        route = "/api/session/ses_worker"
        for interrupted, archived in [(None, 8), (False, 8), (True, 8), (OSError("lost ack"), 8), (None, None)]:
            with self.subTest(interrupted=interrupted, archived=archived):
                outcome = "interrupted" if interrupted is True else "succeeded"
                terminal = self.info(updated=archived or 6, idle=6, outcome=outcome, archived=archived)
                replies = [("PATCH", route, 204, None), ("GET", route, 200, {"data": terminal})]
                if interrupted is not None:
                    response = interrupted if isinstance(interrupted, Exception) else {"interrupted": interrupted}
                    replies[:0] = [("POST", route + "/interrupt", 200, response),
                                   ("POST", "/api/experimental/session/ses_worker/wait", 204, None)]
                worker, calls = self.api_worker(replies)
                worker.sessions.append("ses_worker")
                if interrupted is not None:
                    worker.active.add("ses_worker")
                expected = [] if archived else ["ses_worker: archive status was not confirmed"]
                if isinstance(interrupted, Exception):
                    expected = ["ses_worker: interrupt failed: lost ack"]
                self.assertEqual(worker.close(), expected)
                self.assertEqual(worker.active, set())
                self.assertEqual(calls[-2][2], {"archived": True})

    def test_reply_must_be_the_successful_turn_for_this_prompt_with_final_text(self):
        route = "/api/session/ses_worker"
        responses = {"providerID": "openai", "id": "gpt-6.3-astra", "variant": "max"}
        cases = {
            "claude": None, "responses": None, "compaction": "input does not fit", "competing": "No unambiguous",
            "synthetic": "No unambiguous", "repeated": "No unambiguous", "wrong prompt": "different prompt content",
            "unrelated": "No unambiguous", "failed session": "did not finish",
            "different model": "Incomplete", "commentary only": "No final",
            "prior turn in fresh session": "expected history",
        }
        for case, error in cases.items():
            with self.subTest(case=case):
                model = responses if case in ("responses", "commentary only") else MODELS["reviewer"]
                _, earlier = self.turn(3, model)
                earlier[0]["text"] = "Prior turn"
                _, later = self.turn(14, model)
                later[0]["text"] = "Competing turn"
                if case == "synthetic":
                    later[0]["type"] = "synthetic"
                elif case == "repeated":
                    later = later[1:]
                elif case == "unrelated":
                    later = []
                    for start in range(14, 58, 4):
                        _, next_turn = self.turn(start, model)
                        next_turn[0]["text"] = "Another queued prompt"
                        later.extend(next_turn)
                turn, _ = self.turn(8, MODELS["checker"] if case == "different model" else model,
                                    before=earlier if case == "prior turn in fresh session" else (),
                                    after=later if case in ("competing", "synthetic", "repeated", "unrelated") else (),
                                    compaction=case == "compaction", changed_admission=case == "wrong prompt",
                                    only_commentary=case == "commentary only", selected=model)
                if case == "wrong prompt":
                    turn = turn[:1]
                elif case == "failed session":
                    turn[3] = ("GET", route, 200, {"data": self.info(updated=11, idle=11, outcome="failed")})
                replies = [("POST", "/api/session", 200, {"data": self.info(model=model)}),
                           ("GET", route, 200, {"data": self.info(model=model)}), *turn]
                worker, calls = self.api_worker(replies)
                with redirect_stdout(StringIO()), patch.object(worker, "save_handoff") as handoff:
                    if error:
                        with self.assertRaisesRegex(RuntimeError, error):
                            worker.ask("review", "Review this plan", model)
                    else:
                        self.assertEqual(worker.ask("review", "Review this plan", model),
                                         ("ses_worker", '{"findings":[]}'))
                self.assertEqual(worker.active, set())
                self.assertEqual(handoff.call_count, int(case == "compaction"))
                self.assertEqual(calls[0][2], {"id": "ses_worker", "title": "make-plan2: review", "location": self.info()["location"],
                                              "agent": "plan", "model": model,
                                              "metadata": {"apana": {"makePlan2": True}},
                                              "permissions": [{"action": "*", "resource": "*", "effect": "deny"}]})

    def test_resumed_worker_requires_continuity_before_the_new_prompt(self):
        route = "/api/session/ses_worker"
        model = MODELS["reviewer"]
        for intervening in ("none", "compaction", "boundary compaction", "user", "synthetic", "execution", "missing boundary"):
            with self.subTest(intervening=intervening):
                first, history = self.turn(3, model)
                _, foreign = self.turn(7, model)
                foreign[0]["text"] = "Not from the planner"
                if intervening == "user":
                    prior = [*history, *foreign]
                elif intervening == "synthetic":
                    prior = [*history, {**foreign[0], "type": "synthetic"}]
                elif intervening == "execution":
                    prior = [*history, *foreign[1:]]
                elif intervening == "missing boundary":
                    # Malformed transport snapshot: known earlier history is missing.
                    prior = []
                elif intervening == "boundary compaction":
                    prior = [*history, {"type": "compaction", "id": "msg_compaction", "time": {"created": 9},
                                        "status": "completed", "reason": "auto", "summary": "Old input was summarized."}]
                else:
                    prior = history
                second, _ = self.turn(12, model, before=prior, compaction=intervening == "compaction", prompt_index=2)
                last = 10 if intervening in ("user", "execution") else 6
                dispatched = intervening in ("none", "compaction")
                worker, _ = self.api_worker([
                    ("POST", "/api/session", 200, {"data": self.info()}),
                    ("GET", route, 200, {"data": self.info()}), *first,
                    ("GET", route, 200, {"data": self.info(updated=last, idle=last, outcome="succeeded")}),
                    ("GET", route + "/message?limit=32&order=desc", 200, lambda _: {"data": list(reversed(prior))}),
                    *(second if dispatched else []),
                ])
                with redirect_stdout(StringIO()), patch.object(
                        worker, "save_handoff", side_effect=RuntimeError("Verified OpenCode handoff failed")) as handoff:
                    session, _ = worker.ask("review", "Review this plan", model)
                    if intervening == "none":
                        self.assertEqual(worker.ask("clarify", "Clarify the review", model, session),
                                         (session, '{"findings":[]}'))
                    else:
                        compacted = intervening in ("compaction", "boundary compaction")
                        with self.assertRaisesRegex(RuntimeError, "handoff failed" if compacted else "expected history"):
                            worker.ask("clarify", "Clarify the review", model, session)
                        self.assertEqual(handoff.call_count, int(compacted))

    def test_resumed_turn_needs_continuity_prompt_identity_and_final_completion(self):
        route = "/api/session/ses_worker"
        model = MODELS["reviewer"]
        for continuous in (True, False):
            for matched in (True, False):
                for completed in (True, False):
                    with self.subTest(continuous=continuous, matched=matched, completed=completed):
                        first, history = self.turn(3, model)
                        prior = history if continuous else [*history[:-1], {**history[-1], "id": "msg_other_idle"}]
                        second, next_history = self.turn(8, model, before=prior, prompt_index=2,
                                                         stored_fields=None if matched else {"text": "Different input"})
                        if not completed:
                            next_history[-2].pop("finish")
                        worker, _ = self.api_worker([
                            ("POST", "/api/session", 200, {"data": self.info()}),
                            ("GET", route, 200, {"data": self.info()}), *first,
                            ("GET", route, 200, {"data": self.info(idle=6, outcome="succeeded")}),
                            ("GET", route + "/message?limit=32&order=desc", 200,
                             lambda _: {"data": list(reversed(history))}), *second,
                        ])
                        # The failed cases are inconsistent transport snapshots, not native hook behavior.
                        error = ("No unambiguous" if not matched else "expected history" if not continuous
                                 else "Incomplete" if not completed else None)
                        with redirect_stdout(StringIO()):
                            session, _ = worker.ask("review", "Review the plan", model)
                            if error:
                                with self.assertRaisesRegex(RuntimeError, error):
                                    worker.ask("clarify", "Clarify the finding", model, session)
                            else:
                                self.assertEqual(worker.ask("clarify", "Clarify the finding", model, session),
                                                 (session, '{"findings":[]}'))
                        self.assertEqual(worker.last_idle, {session: "msg_end_3" if error else "msg_end_8"})
                        self.assertEqual(worker.pending_prompts, {session: ("msg_reserved_2", True)} if error else {})

    def test_stored_prompt_type_text_and_terminal_outcome_must_agree_with_admission(self):
        route = "/api/session/ses_worker"
        model = MODELS["reviewer"]
        for stored, outcome in (({"type": "synthetic"}, "succeeded"),
                                ({"text": "Different input"}, "succeeded"), ({}, "failed")):
            with self.subTest(stored=stored, outcome=outcome):
                # The receipt and session GET are valid; only the history response is inconsistent.
                turn, history = self.turn(3, model, stored_fields=stored)
                history[-1]["outcome"] = outcome
                worker, _ = self.api_worker([
                    ("POST", "/api/session", 200, {"data": self.info()}),
                    ("GET", route, 200, {"data": self.info()}), *turn,
                ])
                with redirect_stdout(StringIO()), self.assertRaisesRegex(RuntimeError, "No unambiguous"):
                    worker.ask("review", "Review the plan", model)
                self.assertEqual(worker.last_idle, {})
                self.assertEqual(worker.pending_prompts, {"ses_worker": ("msg_reserved_1", True)})

    def test_recovered_turn_uses_only_the_successful_replacement(self):
        route = "/api/session/ses_worker"
        model = MODELS["reviewer"]
        for partial_output in (False, True):
            with self.subTest(partial_output=partial_output):
                turn, history = self.turn(3, model)
                if partial_output:
                    history.insert(1, {**history[1], "id": "msg_partial", "finish": "error",
                                       "error": {"name": "APIError", "message": "Temporary fixture failure"},
                                       "content": [{"type": "text", "text": "Partial output"}]})
                worker, _ = self.api_worker([
                    ("POST", "/api/session", 200, {"data": self.info()}),
                    ("GET", route, 200, {"data": self.info()}), *turn,
                ])
                with redirect_stdout(StringIO()):
                    self.assertEqual(worker.ask("review", "Review the plan", model),
                                     ("ses_worker", '{"findings":[]}'))
                self.assertEqual(worker.last_idle, {"ses_worker": "msg_end_3"})

    def test_wrong_delivery_is_refused_before_wake(self):
        route = "/api/session/ses_worker"
        model = MODELS["reviewer"]
        turn, _ = self.turn(3, model, delivery="steer")
        worker, calls = self.api_worker([
            ("POST", "/api/session", 200, {"data": self.info()}),
            ("GET", route, 200, {"data": self.info()}), turn[0],
        ])
        with redirect_stdout(StringIO()), self.assertRaisesRegex(RuntimeError, "admitted different prompt"):
            worker.ask("review", "Review the plan", model)
        self.assertEqual([method for method, _, _ in calls], ["POST", "GET", "POST"])

    def test_settled_odd_turn_shapes_are_refused(self):
        route = "/api/session/ses_worker"
        model = MODELS["reviewer"]
        for fault in ("idle only", "duplicate ID", "successful earlier attempt", "wrong retry model"):
            with self.subTest(fault=fault):
                turn, history = self.turn(3, model)
                earlier = {**history[1], "id": "msg_earlier", "finish": "error",
                           "error": {"name": "APIError", "message": "Fixture failure"}}
                if fault == "idle only":
                    del history[1]
                else:
                    if fault == "duplicate ID":
                        earlier["id"] = history[1]["id"]
                    elif fault == "successful earlier attempt":
                        earlier["finish"] = "stop"
                    else:
                        earlier["model"] = MODELS["executor"]
                    history.insert(1, earlier)
                worker, _ = self.api_worker([
                    ("POST", "/api/session", 200, {"data": self.info()}),
                    ("GET", route, 200, {"data": self.info()}), *turn,
                ])
                with redirect_stdout(StringIO()), self.assertRaisesRegex(RuntimeError, "No unambiguous"):
                    worker.ask("review", "Review the plan", model)

    def test_sigint_interrupts_waiting_worker_without_waking_uncertain_session(self):
        route = "/api/session/ses_worker"
        model = MODELS["reviewer"]
        turn, _ = self.turn(3, model)
        worker, _ = self.api_worker([
            ("POST", "/api/session", 200, {"data": self.info()}),
            ("GET", route, 200, {"data": self.info()}), *turn[:3],
            ("POST", route + "/interrupt", 204, None),
        ])
        worker.active.add("ses_uncertain")
        worker.uncertain_wakes.add("ses_uncertain")
        waiting, released = Event(), Event()
        transport = worker.opener.open.side_effect
        interrupts = []

        def open_request(request, *, timeout):
            if request.full_url.endswith("/interrupt"):
                interrupts.append(urlsplit(request.full_url).path)
                if interrupts[-1] != route + "/interrupt":
                    raise OSError("the uncertain wake was interrupted")
            reply = transport(request, timeout=timeout)
            if request.full_url.endswith("/wait"):
                waiting.set()
                if not released.wait(3):
                    raise TimeoutError("the worker wait was not interrupted")
                raise OSError("the wait ended after interruption")
            if request.full_url.endswith("/interrupt"):
                released.set()
            return reply

        worker.opener.open.side_effect = open_request
        with redirect_stdout(StringIO()), self.assertRaises(KeyboardInterrupt), cancel_on_interrupt(worker):
            with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
                work = pool.submit(worker.ask, "review", "Review the plan", model)
                self.assertTrue(waiting.wait(3))
                signal.raise_signal(signal.SIGINT)
        self.assertTrue(released.is_set())
        self.assertRegex(str(work.exception()), "ended after interruption")
        self.assertEqual(interrupts, [route + "/interrupt"])

    def test_second_sigint_does_not_repeat_the_handler_and_ignored_sigint_stays_ignored(self):
        chained = Mock()
        worker = ScriptedWorker({})
        previous = signal.signal(signal.SIGINT, chained)
        try:
            with cancel_on_interrupt(worker):
                with self.assertRaises(KeyboardInterrupt):
                    signal.raise_signal(signal.SIGINT)
                try:
                    signal.raise_signal(signal.SIGINT)
                except KeyboardInterrupt:
                    self.fail("the second SIGINT raised another KeyboardInterrupt")
            chained.assert_called_once()
            self.assertIs(signal.getsignal(signal.SIGINT), chained)
            signal.signal(signal.SIGINT, signal.SIG_IGN)
            worker = ScriptedWorker({})
            with cancel_on_interrupt(worker):
                try:
                    signal.raise_signal(signal.SIGINT)
                except KeyboardInterrupt:
                    self.fail("the ignored SIGINT was handled")
                self.assertFalse(worker.cancelled.is_set())
            self.assertEqual(signal.getsignal(signal.SIGINT), signal.SIG_IGN)
        finally:
            signal.signal(signal.SIGINT, previous)

    def test_assistant_must_stop_complete_and_have_no_error(self):
        route = "/api/session/ses_worker"
        model = MODELS["reviewer"]
        for fault in ("length", "missing completion", "assistant error"):
            with self.subTest(fault=fault):
                turn, history = self.turn(3, model)
                reply = history[1]
                # A successful terminal beside an incomplete or errored final record is a transport fault.
                if fault == "length":
                    reply["finish"] = "length"
                elif fault == "missing completion":
                    del reply["time"]["completed"]
                else:
                    reply["error"] = {"name": "APIError", "message": "Fixture response failure"}
                worker, _ = self.api_worker([
                    ("POST", "/api/session", 200, {"data": self.info()}),
                    ("GET", route, 200, {"data": self.info()}), *turn,
                ])
                with redirect_stdout(StringIO()), self.assertRaisesRegex(RuntimeError, "Incomplete or unexpected model"):
                    worker.ask("review", "Review the plan", model)
                self.assertEqual(worker.last_idle, {})

    def test_accepted_turn_clears_pending_prompt_without_an_inbox_lookup_on_close(self):
        route = "/api/session/ses_worker"
        model = MODELS["reviewer"]
        turn, _ = self.turn(3, model)
        worker, calls = self.api_worker([
            ("POST", "/api/session", 200, {"data": self.info()}),
            ("GET", route, 200, {"data": self.info()}), *turn,
            ("PATCH", route, 204, None),
            ("GET", route, 200, {"data": self.info(updated=8, idle=6, outcome="succeeded", archived=8)}),
        ])
        with redirect_stdout(StringIO()):
            self.assertEqual(worker.ask("review", "Review the plan", model),
                             ("ses_worker", '{"findings":[]}'))
        self.assertEqual(worker.pending_prompts, {})
        self.assertEqual(worker.last_idle, {"ses_worker": "msg_end_3"})
        self.assertEqual(worker.close(), [])
        self.assertEqual([(method, path) for method, path, _ in calls if "/inbox" in path], [self.wake_prompt()[:2]])

    def test_default_effort_is_checked_at_selection_and_completion(self):
        route = "/api/session/ses_worker"
        base = {"providerID": "stub", "id": "model"}
        for requested, selected, effective, error in [
                (None, "default", "default", None), (None, "default", None, None),
                (None, "high", None, "session settings"), (None, "default", "high", "model response"),
                ("high", "default", "high", "session settings"), ("high", "high", "default", "model response")]:
            with self.subTest(requested=requested, selected=selected, effective=effective):
                def model(variant):
                    return base if variant is None else {**base, "variant": variant}

                # Another client can change the selected variant after creation.
                replies = [("POST", "/api/session", 200, {"data": self.info(model=model(requested))}),
                           ("GET", route, 200, {"data": self.info(model=model(selected))})]
                if error != "session settings":
                    turn, _ = self.turn(3, model(effective), selected=model(selected))
                    replies.extend(turn)
                worker, _ = self.api_worker(replies)
                with redirect_stdout(StringIO()):
                    if error:
                        with self.assertRaisesRegex(RuntimeError, error):
                            worker.ask("review", "Review this plan", model(requested))
                    else:
                        self.assertEqual(worker.ask("review", "Review this plan", model(requested)),
                                         ("ses_worker", '{"findings":[]}'))
        self.assertTrue(same_model(base, {**base, "variant": "default"}))
        self.assertFalse(same_model(base, {**base, "variant": "high"}))

    def test_wait_timeout_leaves_the_worker_interruptible(self):
        route = "/api/session/ses_worker"
        replies = [("POST", "/api/session", 200, {"data": self.info()}),
                   ("GET", route, 200, {"data": self.info()}),
                   ("POST", route + "/prompt", 200, lambda payload: self.receipt(
                        payload["id"], {"text": payload["text"]}, 3)),
                   self.wake_prompt(),
                   ("POST", "/api/experimental/session/ses_worker/wait", 204, TimeoutError("wait expired")),
                   ("POST", route + "/interrupt", 200, {"interrupted": True}),
                   ("POST", "/api/experimental/session/ses_worker/wait", 204, TimeoutError("cleanup wait expired")),
                   ("PATCH", route, 204, None), ("GET", route, 200,
                    {"data": self.info(updated=8, idle=6, outcome="interrupted", archived=8)}),
                   ("PATCH", "/api/session/ses_other", 204, None), ("GET", "/api/session/ses_other", 200,
                    {"data": self.info(updated=8, archived=8, session="ses_other")})]
        worker, _ = self.api_worker(replies)
        with redirect_stdout(StringIO()), self.assertRaisesRegex(TimeoutError, "wait expired"):
            worker.ask("review", "Review this plan", MODELS["reviewer"])
        worker.sessions.append("ses_other")
        self.assertEqual(worker.close(), ["ses_worker: settlement was not confirmed: cleanup wait expired"])
        self.assertEqual(worker.active, {"ses_worker"})
        wait_timeouts = [call.kwargs["timeout"] for call in worker.opener.open.call_args_list
                         if call.args[0].full_url.endswith("/wait")]
        self.assertEqual(wait_timeouts, [1800, 20])

    def test_stage_rejection_cancellation_and_uncertain_wake(self):
        route = "/api/session/ses_worker"
        inbox = route + "/inbox"
        wait = "/api/experimental/session/ses_worker/wait"
        for case in ("text", "attachment", "cancelled", "lost wake"):
            with self.subTest(case=case):
                admitted = []

                def stage(payload):
                    content = {"text": "Rewritten" if case == "text" else payload["text"]}
                    if case == "attachment":
                        content["agents"] = [{"name": "build"}]
                    receipt = self.receipt(payload["id"], content, 3)
                    admitted.append(receipt["data"])
                    if case == "cancelled":
                        worker.cancelled.set()
                    return receipt

                replies = [
                    ("POST", "/api/session", 200, {"data": self.info()}),
                    ("GET", route, 200, {"data": self.info()}),
                    ("POST", route + "/prompt", 200, stage),
                ]
                if case == "lost wake":
                    replies += [(*self.wake_prompt()[:3], TimeoutError("wake receipt lost")),
                                ("POST", route + "/interrupt", 200, {"interrupted": False}),
                                ("POST", wait, 204, None)]
                replies += [
                    ("GET", inbox, 200, lambda _: {"data": admitted}),
                    ("DELETE", inbox + "/msg_reserved_1", 204, None),
                    ("GET", inbox, 200, {"data": []}),
                    ("PATCH", route, 204, None),
                    ("GET", route, 200, {"data": self.info(archived=9)}),
                ]
                worker, calls = self.api_worker(replies)
                expected = ("wake receipt lost" if case == "lost wake" else "planner cancelled"
                            if case == "cancelled" else "admitted different prompt content")
                with redirect_stdout(StringIO()), self.assertRaisesRegex((RuntimeError, TimeoutError), expected):
                    worker.ask("review", "Review the plan", MODELS["reviewer"])
                self.assertEqual(calls[2][2].get("resume"), False, "admission must not wake the worker")
                if case == "lost wake":
                    self.assertEqual(calls[3], (*self.wake_prompt()[:2], {"delivery": "steer"}))
                    errors = worker.close()
                    self.assertEqual(len(errors), 1)
                    self.assertIn("wake could not be confirmed", errors[0])
                else:
                    self.assertEqual(worker.close(), [])

    def test_text_only_prompt_is_verified_at_admission_and_in_history(self):
        route = "/api/session/ses_worker"
        model = MODELS["reviewer"]
        attachments = {"files": {"data": "dW5leHBlY3RlZA==", "mime": "text/plain", "source": {"type": "inline"}},
                       "skills": {"id": "skill", "name": "skill", "text": "Unexpected instructions"},
                       "agents": {"name": "build"}}
        # A hook can alter admission; a history-only mismatch is an inconsistent transport snapshot.
        for stage in ("admission", "history"):
            for key, attachment in attachments.items():
                for values in ([], [attachment]):
                    with self.subTest(stage=stage, key=key, present=bool(values)):
                        args = {"admitted_fields" if stage == "admission" else "stored_fields": {key: values}}
                        turn, _ = self.turn(3, model, **args)
                        worker, _ = self.api_worker([
                            ("POST", "/api/session", 200, {"data": self.info()}),
                            ("GET", route, 200, {"data": self.info()}),
                            *(turn[:1] if values and stage == "admission" else turn),
                        ])
                        with redirect_stdout(StringIO()):
                            if values:
                                with self.assertRaisesRegex(RuntimeError, "different prompt content|No unambiguous"):
                                    worker.ask("review", "Review the plan", model)
                                self.assertEqual(worker.last_idle, {})
                            else:
                                self.assertEqual(worker.ask("review", "Review the plan", model)[0], "ses_worker")

    def test_uncertain_creation_reconciles_only_the_reserved_worker(self):
        route = "/api/session/ses_worker"
        for lookup in ("owned", "wrong settings", "absent", "unavailable"):
            with self.subTest(lookup=lookup):
                created = OSError("create response lost")
                lookup_reply = {
                    "owned": {"data": self.info()},
                    "wrong settings": {"data": {**self.info(), "agent": "build"}},
                    "absent": FileNotFoundError("session not found"),
                    "unavailable": TimeoutError("lookup timed out"),
                }[lookup]
                replies = [("POST", "/api/session", 200, created), ("GET", route, 200, lookup_reply)]
                if lookup == "owned":
                    replies += [("PATCH", route, 204, None), ("GET", route, 200, {"data": self.info(archived=8)})]
                worker, calls = self.api_worker(replies)
                with self.assertRaisesRegex(OSError, "response lost"):
                    worker.ask("review", "Review the plan", MODELS["reviewer"])
                self.assertEqual(worker.close(), [] if lookup == "owned" else [
                    "ses_worker: session creation could not be reconciled"])
                self.assertEqual(worker.sessions, ["ses_worker"] if lookup == "owned" else [])
                self.assertEqual(calls[0][2]["id"], "ses_worker")

    def test_creation_interruption_is_reconciled_without_swallowing_interrupt(self):
        route = "/api/session/ses_worker"
        for owned in (True, False):
            with self.subTest(owned=owned):
                found = {"data": self.info()} if owned else TimeoutError("lookup timed out")
                replies = [("POST", "/api/session", 200, KeyboardInterrupt()), ("GET", route, 200, found)]
                if owned:
                    replies += [("PATCH", route, 204, None), ("GET", route, 200, {"data": self.info(archived=8)})]
                worker, calls = self.api_worker(replies)
                with self.assertRaises(KeyboardInterrupt):
                    worker.ask("review", "Review the plan", MODELS["reviewer"])
                self.assertEqual(worker.close(), [] if owned else ["ses_worker: session creation could not be reconciled"])
                self.assertEqual([path for method, path, _ in calls if method == "PATCH"], [route] if owned else [])

        worker, _ = self.api_worker([
            ("POST", "/api/session", 200, TimeoutError("creation timed out")),
            ("GET", route, 200, KeyboardInterrupt()),
        ])
        with self.assertRaisesRegex(TimeoutError, "creation timed out"):
            worker.ask("review", "Review the plan", MODELS["reviewer"])
        with self.assertRaises(KeyboardInterrupt) as interrupted:
            worker.close()
        self.assertIn("ses_worker: session creation could not be reconciled", interrupted.exception.__notes__)

    def test_generated_session_and_prompt_ids_are_distinct_even_with_fixed_time(self):
        with patch("opencode.time_ns", return_value=123_000_000):
            ids = [new_id(prefix) for prefix in ("ses", "msg") for _ in range(8)]
        for prefix, generated in (("ses", ids[:8]), ("msg", ids[8:])):
            for identifier in generated:
                self.assertRegex(identifier, rf"^{prefix}_00000000007b[0-9a-f]{{14}}$")
        self.assertEqual(len({identifier.split("_")[1] for identifier in ids}), len(ids))

    def test_cleanup_archives_once_if_creation_was_interrupted_after_adoption(self):
        route = "/api/session/ses_worker"
        worker, calls = self.api_worker([
            ("POST", "/api/session", 200, KeyboardInterrupt()),
            ("GET", route, 200, {"data": self.info()}),
            ("PATCH", route, 204, None), ("GET", route, 200, {"data": self.info(archived=8)}),
        ])
        with self.assertRaises(KeyboardInterrupt):
            worker.ask("review", "Review the plan", MODELS["reviewer"])
        # Model the overlap after appending the accepted session but before deleting its reservation.
        worker.sessions.append("ses_worker")
        self.assertIn("ses_worker", worker.reserved_sessions)
        self.assertEqual(worker.close(), [])
        self.assertEqual(worker.sessions, ["ses_worker"])
        self.assertEqual([path for method, path, _ in calls if method == "PATCH"], [route])

    def test_unknown_resumed_session_is_rejected_without_transport(self):
        worker, calls = self.api_worker([])
        with self.assertRaisesRegex(RuntimeError, "No accepted OpenCode turn to resume.*ses_unknown"):
            worker.ask("review", "Review the plan", MODELS["reviewer"], "ses_unknown")
        self.assertEqual(calls, [])
        worker.opener.open.assert_not_called()

    def test_creation_never_adopts_a_foreign_session(self):
        other = "/api/session/ses_other"
        for mismatch in ({"title": "Foreign"}, {"agent": "build"}, {"location": {"directory": "/different"}},
                         {"permissions": []}, {"model": MODELS["checker"]}, {"id": "ses_elsewhere"}):
            with self.subTest(mismatch=mismatch):
                # The last case is corrupt transport; native idempotent creation uses the requested ID.
                worker, calls = self.api_worker([
                    ("POST", "/api/session", 200, {"data": {**self.info(), **mismatch}}),
                    ("PATCH", other, 204, None), ("GET", other, 200, {"data": self.info(session="ses_other", archived=8)}),
                ])
                worker.sessions.append("ses_other")
                with self.assertRaisesRegex(RuntimeError, "did not confirm ownership"):
                    worker.ask("review", "Review the plan", MODELS["reviewer"])
                self.assertEqual(worker.close(), ["ses_worker: session creation did not confirm ownership"])
                self.assertEqual([path for method, path, _ in calls if method == "PATCH"], [other])

    def test_create_receipt_does_not_override_changed_current_settings(self):
        route = "/api/session/ses_worker"
        for change in ({"id": "ses_elsewhere"}, {"location": {"directory": "/tmp/different-directory"}},
                       {"permissions": []}):
            with self.subTest(change=change):
                worker, calls = self.api_worker([
                    ("POST", "/api/session", 200, {"data": self.info()}),
                    ("GET", route, 200, {"data": {**self.info(), **change}}),
                ])
                with self.assertRaisesRegex(RuntimeError, "Unexpected OpenCode session settings"):
                    worker.ask("review", "Review the plan", MODELS["reviewer"])
                self.assertEqual(worker.sessions, ["ses_worker"])
                self.assertEqual(worker.pending_prompts, {})
                self.assertEqual([path for _, path, _ in calls], ["/api/session", route])

    def test_resume_refuses_changed_agent_revert_and_archival_before_prompt(self):
        route = "/api/session/ses_worker"
        model = MODELS["reviewer"]
        for change, error in [
                ({"revert": {"messageID": "msg_reserved_1"}}, "staged revert"),
                ({"agent": "build"}, "session settings"),
                ({"time": self.info(archived=8)["time"]}, "archived")]:
            with self.subTest(change=change):
                first, _ = self.turn(3, model)
                worker, calls = self.api_worker([
                    ("POST", "/api/session", 200, {"data": self.info()}),
                    ("GET", route, 200, {"data": self.info()}), *first,
                    ("GET", route, 200, {"data": {**self.info(), **change}}),
                    ("PATCH", route, 204, None), ("GET", route, 200, {"data": self.info(archived=8)}),
                ])
                with redirect_stdout(StringIO()):
                    session, _ = worker.ask("review", "Review the plan", model)
                    boundary = worker.last_idle.copy()
                    with self.assertRaisesRegex(RuntimeError, error):
                        worker.ask("clarify", "Clarify the review", model, session)
                self.assertEqual(worker.last_idle, boundary)
                self.assertEqual(worker.close(), [])
                self.assertEqual([path for method, path, _ in calls if method == "PATCH"],
                                 [self.wake_prompt()[1], route])
                self.assertEqual([path for _, path, _ in calls if path.endswith("/prompt")], [route + "/prompt"])

    def test_prompt_receipt_must_confirm_id_session_and_user_type_before_wait(self):
        route = "/api/session/ses_worker"
        for change in ({"id": "msg_unexpected"}, {"sessionID": "ses_elsewhere"}, {"type": "synthetic"}):
            with self.subTest(change=change):
                def receipt(payload):
                    response = self.receipt(payload["id"], {"text": payload["text"]}, 3)
                    response["data"].update(change)
                    return response

                worker, calls = self.api_worker([
                    ("POST", "/api/session", 200, {"data": self.info()}),
                    ("GET", route, 200, {"data": self.info()}), ("POST", route + "/prompt", 200, receipt),
                ])
                with redirect_stdout(StringIO()), self.assertRaisesRegex(RuntimeError, "did not acknowledge the reserved prompt"):
                    worker.ask("review", "Review the plan", MODELS["reviewer"])
                self.assertEqual(calls[-1][:2], ("POST", route + "/prompt"))
                self.assertEqual(worker.last_idle, {})
                self.assertEqual(worker.pending_prompts, {"ses_worker": ("msg_reserved_1", False)})

    def test_cleanup_cancels_only_its_acknowledged_pending_prompt(self):
        route = "/api/session/ses_worker"
        inbox = route + "/inbox"
        wait = "/api/experimental/session/ses_worker/wait"
        admitted = lambda payload: self.receipt(payload["id"], {"text": payload["text"]}, 3)
        planner = self.receipt("msg_reserved_1", {"text": "Review the plan"}, 3)["data"]
        foreign = self.receipt("msg_other", {"text": "Foreign input"}, 4)["data"]
        for initially_idle in (True, False):
            for failure in ("none", "lookup", "cancel", "confirmation", "still pending"):
                with self.subTest(initially_idle=initially_idle, failure=failure):
                    replies = [("POST", "/api/session", 200, {"data": self.info()}),
                                ("GET", route, 200, {"data": self.info()}), ("POST", route + "/prompt", 200, admitted),
                                self.wake_prompt()]
                    if initially_idle:
                        replies += [("POST", wait, 204, None),
                                    ("GET", route, 200, {"data": self.info(idle=6, outcome="failed")}),
                                    ("GET", route + "/message?limit=32&order=desc", 200, {"data": []})]
                    else:
                        replies += [("POST", wait, 204, KeyboardInterrupt()),
                                    ("POST", route + "/interrupt", 200, {"interrupted": True}), ("POST", wait, 204, None)]
                    replies.append(("GET", inbox, 200, OSError("lookup") if failure == "lookup" else {"data": [planner, foreign]}))
                    if failure != "lookup":
                        replies.append(("DELETE", inbox + "/msg_reserved_1", 204,
                                        OSError("cancel") if failure == "cancel" else None))
                    if failure not in ("lookup", "cancel"):
                        remaining = [planner, foreign] if failure == "still pending" else [foreign]
                        replies.append(("GET", inbox, 200, OSError("confirmation") if failure == "confirmation" else {"data": remaining}))
                    replies += [("PATCH", route, 204, None), ("GET", route, 200, {"data": self.info(archived=8)})]
                    worker, calls = self.api_worker(replies)
                    with redirect_stdout(StringIO()), self.assertRaises(RuntimeError if initially_idle else KeyboardInterrupt):
                        worker.ask("review", "Review the plan", MODELS["reviewer"])
                    errors = worker.close()
                    if failure == "none":
                        self.assertEqual(errors, [])
                        self.assertEqual(worker.pending_prompts, {})
                    else:
                        self.assertEqual(len(errors), 1)
                        self.assertIn("cancellation not confirmed", errors[0])
                    self.assertEqual([path for method, path, _ in calls if method == "DELETE"],
                                     [] if failure == "lookup" else [inbox + "/msg_reserved_1"])

    def test_lost_prompt_submission_never_reports_confirmed_cleanup(self):
        route = "/api/session/ses_worker"
        for late in (False, True):
            with self.subTest(late=late):
                projected = ({"data": {"type": "user", "id": "msg_reserved_1",
                                       "time": {"created": 5}, "text": "Late admission"}}
                             if late else FileNotFoundError("prompt not yet visible"))
                worker, calls = self.api_worker([
                    ("POST", "/api/session", 200, {"data": self.info()}),
                    ("GET", route, 200, {"data": self.info()}),
                     ("POST", route + "/prompt", 200, TimeoutError("submission timed out")),
                    ("GET", route + "/inbox", 200, {"data": []}),
                    ("GET", route + "/message/msg_reserved_1", 200, projected),
                    ("PATCH", route, 204, None), ("GET", route, 200, {"data": self.info(archived=8)}),
                ])
                with redirect_stdout(StringIO()), self.assertRaisesRegex(TimeoutError, "submission timed out"):
                    worker.ask("review", "Review the plan", MODELS["reviewer"])
                status = "admitted, submission did not finish" if late else "admission could not be confirmed"
                self.assertEqual(worker.close(), [f"ses_worker: prompt msg_reserved_1: {status}; cleanup remains unconfirmed"])
                self.assertEqual([body["id"] for _, path, body in calls if path.endswith("/prompt")], ["msg_reserved_1"])

    def test_cleanup_clears_an_acknowledged_promoted_prompt_without_deleting_inbox_entries(self):
        route = "/api/session/ses_worker"
        foreign = self.receipt("msg_other", {"text": "Other input"}, 4)["data"]
        for entries in ([], [foreign]):
            with self.subTest(entries=entries):
                turn, _ = self.turn(3, MODELS["reviewer"])
                worker, calls = self.api_worker([
                    ("POST", "/api/session", 200, {"data": self.info()}),
                     ("GET", route, 200, {"data": self.info()}), *turn[:3],
                     ("GET", route, 200, {"data": self.info(updated=6, idle=6, outcome="failed")}),
                     turn[-1],
                    ("GET", route + "/inbox", 200, {"data": entries}),
                    ("PATCH", route, 204, None),
                    ("GET", route, 200, {"data": self.info(updated=8, idle=6, outcome="failed", archived=8)}),
                ])
                with redirect_stdout(StringIO()), self.assertRaisesRegex(RuntimeError, "did not finish"):
                    worker.ask("review", "Review the plan", MODELS["reviewer"])
                self.assertEqual(worker.pending_prompts, {"ses_worker": ("msg_reserved_1", True)})
                self.assertEqual(worker.close(), [])
                self.assertEqual(worker.pending_prompts, {})
                self.assertNotIn("DELETE", [method for method, _, _ in calls])

    def test_cleanup_cancels_visible_unacknowledged_prompt_but_retains_uncertainty(self):
        route = "/api/session/ses_worker"
        inbox = route + "/inbox"
        message = route + "/message/msg_reserved_1"
        missing = HTTPError(f"http://127.0.0.1:8080{message}", 404, "Not Found", None, None)
        self.addCleanup(missing.close)
        foreign = self.receipt("msg_other", {"text": "Other input"}, 4)["data"]
        queued = []

        def lose_receipt(payload):
            queued.append(self.receipt(payload["id"], {"text": payload["text"]}, 3)["data"])
            queued.append(foreign)
            raise TimeoutError("submission timed out")

        worker, calls = self.api_worker([
            ("POST", "/api/session", 200, {"data": self.info()}),
            ("GET", route, 200, {"data": self.info()}),
             ("POST", route + "/prompt", 200, lose_receipt),
            ("GET", inbox, 200, {"data": queued}),
            ("DELETE", inbox + "/msg_reserved_1", 204, None),
            ("GET", inbox, 200, {"data": [foreign]}),
            ("GET", message, 404, missing),
            # The queued prompt never ran, so there is no terminal idle time or outcome to preserve.
            ("PATCH", route, 204, None), ("GET", route, 200, {"data": self.info(updated=8, archived=8)}),
        ])
        with redirect_stdout(StringIO()), self.assertRaisesRegex(TimeoutError, "submission timed out"):
            worker.ask("review", "Review the plan", MODELS["reviewer"])
        self.assertEqual(worker.close(), [
            "ses_worker: prompt msg_reserved_1: admission could not be confirmed; cleanup remains unconfirmed",
        ])
        self.assertEqual(worker.pending_prompts, {"ses_worker": ("msg_reserved_1", False)})
        self.assertEqual([path for method, path, _ in calls if method == "DELETE"], [inbox + "/msg_reserved_1"])

    def test_service_stays_on_its_registered_loopback_origin(self):
        requests = []

        class Redirect(BaseHTTPRequestHandler):
            def do_GET(handler):
                requests.append((
                    handler.path, handler.headers.get("Authorization"),
                    handler.headers.get("Content-Type"),
                ))
                handler.send_response(302 if handler.path == "/start" else 204)
                handler.send_header("Location", f"http://127.0.0.1:{handler.server.server_port}/target")
                handler.end_headers()

            def log_message(self, *_):
                pass

        tmp = self.enterContext(tempfile.TemporaryDirectory())
        server = self.enterContext(ThreadingHTTPServer(("127.0.0.1", 0), Redirect))
        thread = Thread(target=server.serve_forever)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)
        origin = f"http://127.0.0.1:{server.server_port}"
        state = Path(tmp) / "opencode"
        state.mkdir()
        registration = state / "service.json"
        with patch.dict(os.environ, {"XDG_STATE_HOME": tmp, "http_proxy": origin, "no_proxy": ""}):
            for url in ("https://localhost", "http://example.invalid", "http://a@localhost",
                        "http://localhost/path", "http://localhost?q=1", "http://localhost#fragment"):
                with self.subTest(url=url):
                    registration.write_text(json.dumps({"url": url}))
                    with self.assertRaisesRegex(ValueError, "local OpenCode service"):
                        OpenCode(state)
            for url in ("http://localhost", "http://[::1]", origin):
                registration.write_text(json.dumps({"url": url, "password": "fixture"}))
                worker = OpenCode(state)
                self.assertEqual(worker.url, url)
            with self.assertRaises(HTTPError) as error:
                worker.request("GET", "/start")
            error.exception.close()
            self.assertEqual(error.exception.code, 302)
        self.assertEqual(requests, [("/start", "Basic b3BlbmNvZGU6Zml4dHVyZQ==", "application/json")])

    def test_invalid_interrupt_and_archive_transport_do_not_skip_the_next_worker(self):
        route = "/api/session/ses_worker"
        other = "/api/session/ses_other"
        for reply, method in (({}, "PATCH"), ({"interrupted": "true"}, "GET"), ({"interrupted": 1}, "GET"), (None, "GET")):
            with self.subTest(reply=reply, failed_archive_call=method):
                replies = [("POST", route + "/interrupt", 204 if reply is None else 200, reply),
                           ("POST", "/api/experimental/session/ses_worker/wait", 204, None),
                           ("PATCH", route, 204, OSError("archive failed") if method == "PATCH" else None)]
                if method == "GET":
                    replies.append(("GET", route, 200, OSError("verification failed")))
                replies += [("PATCH", other, 204, None),
                            ("GET", other, 200, {"data": self.info(archived=8, session="ses_other")})]
                worker, _ = self.api_worker(replies)
                worker.sessions.extend(["ses_worker", "ses_other"])
                worker.active.add("ses_worker")
                self.assertEqual(worker.close(), [
                    "ses_worker: interrupt failed: Invalid OpenCode interrupt response",
                    "ses_worker: archive failed" if method == "PATCH" else "ses_worker: verification failed",
                ])
                self.assertEqual(worker.active, set())


class PlanningGraphTest(unittest.TestCase):
    def invoke_graph(self, graph):
        with patch.dict(os.environ, {"LANGSMITH_TRACING": "true"}), tracing_context(enabled=True):
            with patch("langsmith.Client.create_run") as create, patch("langsmith.Client.update_run") as update:
                with tracing_context(enabled=False, parent=False):
                    state = graph.invoke({"reviewer": None, "answers": [], "exchanges": 0})
                create.assert_not_called()
                update.assert_not_called()
        return state

    def queue_fixture(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        repo = root / "repo"
        repo.mkdir()
        commit = init_repo(repo, {"queue.py": "# queue\ndef enqueue(item):\n    append(item)\n"})
        return root, Evidence(repo, commit, ["queue.py"])

    def queue_replies(self, overrides):
        return {
            "split": {"investigations": [{"question": "Trace enqueue", "references": ["enqueue"]}]},
            "investigate-1": {"findings": ["Queue uses append"], "missing_source": []},
            "draft": PLAN, "consistency-1-1": {"findings": []}, "review-1-0": {"findings": []},
            **overrides,
        }

    def run_queue_cli(self, root, source, worker, *, seeds=(), make_worker=None,
                      request_text="Reject duplicate queue submissions", check_only=False):
        argv = ["run.py", "--repo", str(source.repo)]
        if check_only:
            argv.append("--check-models-only")
        else:
            request = root / "request.md"
            request.write_text(request_text)
            argv.extend(["--request", str(request), "--ref", source.commit])
        for path in seeds:
            argv.extend(["--source", path])
        stdout = StringIO()
        with patch("sys.argv", argv), patch.dict(os.environ, {"XDG_DATA_HOME": str(root)}):
            with patch("run.OpenCode", return_value=worker, side_effect=make_worker), redirect_stdout(stdout):
                status = main()
        output, = (root / "opencode/apana/plans/make-plan2").glob("run-*")
        result = json.loads((output / "result.json").read_text())
        self.assertIn(f"{result['status']} {output / 'result.json'}", stdout.getvalue().splitlines())
        return status, output, result

    def test_draft_recovers_citations_with_or_without_a_format_retry(self):
        root, source = self.queue_fixture()
        queue = source.repo / "queue.py"
        baseline = init_repo(source.repo, {
            "queue.py": queue.read_text() + "# spacer\n" * 50 + "# committed queue policy\n",
            "storage.py": "# spacer\n" * 50 + "def persist(item):\n    append(item)\n",
        })
        queue.write_text(queue.read_text().replace("committed queue policy", "uncommitted queue policy"))
        plan = copy.deepcopy(PLAN)
        change = plan["file_changes"][0]["changes"][0]
        change["evidence"]["source"].append({"path": "queue.py", "line": 54})
        plan["call_stacks"][0]["current"].append(
            {"path": "storage.py", "line": 51, "symbol": "persist", "via": "direct call"})
        malformed = copy.deepcopy(plan)
        malformed["file_changes"][0]["changes"][0]["evidence"]["unexpected"] = True

        def verify_sources(prompt):
            self.assertIn("54: # committed queue policy", prompt)
            self.assertIn("51: def persist(item):", prompt)
            self.assertNotIn("uncommitted queue policy", prompt)

        def recover(prompt):
            verify_sources(prompt)
            return plan

        def review(prompt):
            verify_sources(prompt)
            return {"findings": []}

        source = Evidence(source.repo, baseline, [])
        for attempts, draft_replies in (
            (2, {"draft": plan, "draft-retry": recover}),
            (3, {"draft": malformed, "draft-retry": plan, "draft-source-retry": recover}),
        ):
            with self.subTest(attempts=attempts):
                data = root / str(attempts)
                data.mkdir()
                worker = ScriptedWorker(self.queue_replies({**draft_replies, "review-1-0": review}))
                status, output, result = self.run_queue_cli(data, source, worker)
                self.assertEqual((status, result["status"]), (0, "APPROVE"), result.get("error"))
                self.assertEqual(json.loads((output / result["plan"]).read_text()), plan)
                verify_sources((output / "evidence.md").read_text())
                draft_calls = [call for call in worker.calls if call[0].startswith("draft")]
                self.assertEqual([call[0] for call in draft_calls], list(draft_replies))
                self.assertEqual([call[1] for call in draft_calls], [None] + ["ses_draft"] * (attempts - 1))
                self.assertEqual([call[0] for call in worker.language_calls], ["english-split"])

    def test_draft_retry_does_not_read_unavailable_citations(self):
        for path, line in (("settings.ini", 1), (".env", 1), ("queue.py", 999), ("local.py", 1)):
            with self.subTest(path=path, line=line):
                root, source = self.queue_fixture()
                repo = source.repo
                baseline = init_repo(repo, {
                    "settings.ini": "Do not send settings blob\npassword = 'q1'\n",
                    ".env": "Do not send excluded blob\n",
                })
                (repo / "local.py").write_text("Do not send untracked blob\n")
                rejected = copy.deepcopy(PLAN)
                rejected["file_changes"][0]["changes"][0]["evidence"]["source"].append({"path": path, "line": line})

                source = Evidence(repo, baseline, [])
                worker = ScriptedWorker(self.queue_replies({"draft": rejected, "draft-retry": rejected}))
                status, output, result = self.run_queue_cli(root, source, worker)
                self.assertEqual((status, result["status"]), (1, "BLOCKED"))
                self.assertIn("supplied baseline line", result["error"])
                self.assertNotIn("plan", result)
                self.assertEqual([call[0] for call in worker.calls][-2:], ["draft", "draft-retry"])
                self.assertIn("record the missing evidence and dependent work in `open_decisions`", worker.calls[-1][-1])
                self.assertNotIn("Do not send", (output / "evidence.md").read_text())
                for call in worker.calls:
                    self.assertNotIn("Do not send", call[-1])

    def test_defect1_explicit_short_credentials_block_request_and_withhold_committed_blobs(self):
        assignments = ["password = 'q1'", '"passwd": "q2"', "passphrase=q3", "password: q1",
                       "password: [q2]", "<password>\nq3\n</password>",
                       "Passphrase: apana demo phrase here", "Password: violet mango river sun",
                       "## Password: violet mango river sun", "Password: add violet mango river",
                       "PASSWORD: add a reset link", "Passphrase: add a reset link",
                       'Password: "add a reset link"', "Password: add a reset link; passphrase=q3"]
        root, source = self.queue_fixture()
        safe = "password_hint = 'q4'\npassphrase_required = True\n"
        baseline = init_repo(source.repo, {
            "queue.py": "# queue\ndef enqueue(item):\n    append(item)\n",
            "safe.conf": safe,
            **{f"settings-{index}.conf": value for index, value in enumerate(assignments)},
        })
        request = root / "request.md"
        argv = ["run.py", "--repo", str(source.repo), "--request", str(request)]
        for index, value in enumerate(assignments):
            data = root / f"request-check-{index}"
            data.mkdir()
            with self.subTest(request=value), patch("sys.argv", argv), \
                    patch.dict(os.environ, {"XDG_DATA_HOME": str(data)}), \
                    patch("run.OpenCode", side_effect=OSError("unexpected worker")) as factory, \
                    redirect_stderr(StringIO()) as stderr, redirect_stdout(StringIO()):
                request.write_text(value)
                with self.assertRaises(SystemExit):
                    main()
                self.assertIn("possible credential", stderr.getvalue())
                factory.assert_not_called()
                self.assertFalse((data / "opencode/apana/plans/make-plan2").exists())
        artifacts = root / "artifacts"
        artifacts.mkdir()
        source = Evidence(source.repo, baseline, ["queue.py", "safe.conf", *(
            f"settings-{index}.conf" for index in range(len(assignments)))])
        worker = ScriptedWorker(self.queue_replies({}))
        status, output, _ = self.run_queue_cli(artifacts, source, worker, seeds=source.seeds)
        self.assertEqual(status, 0)
        materials = [file.read_text() for file in output.iterdir() if file.is_file()]
        materials.extend(call[-1] for call in worker.calls + worker.language_calls)
        for value in assignments:
            with self.subTest(blob=value):
                self.assertFalse(any(value in material for material in materials))
        self.assertIn("password_hint", (output / "evidence.md").read_text())

    def test_password_feature_heading_reaches_first_worker(self):
        for request in ("Password: add a reset link", "## Password: implement a reset link",
                        "Password: require a minimum length", "### Password: Update the reset flow"):
            with self.subTest(request=request):
                root, source = self.queue_fixture()
                worker = ScriptedWorker(self.queue_replies({}))
                self.run_queue_cli(root, source, worker, request_text=request)
                self.assertEqual(worker.calls[0][0], "split")
                self.assertIn(request, worker.calls[0][-1])

    def test_password_requirements_and_source_expressions_reach_the_worker(self):
        requests = ("Add `password: String` to LoginRequest", "- password: required, min 8 chars")
        for request in requests:
            with self.subTest(request=request):
                root, source = self.queue_fixture()
                credential_shaped_identifier = "ghp_" + "FAKE" * 6
                baseline = init_repo(source.repo, {
                    "queue.py": "# queue\ndef enqueue(item):\n    append(item)\n",
                    "auth.ts": "const token = raw.trim();\n",
                    "search-read.mjs": "  const token = raw.trim();\n",
                    "LoginRequest.kt": "data class LoginRequest(val password: String)\n",
                    "login.py": "def login(password: str):\n    return verify(password)\n",
                    "mixed.ts": "const token = raw.trim();\nconst password = 'q1';\n",
                    "mixed.mjs": f"const token = {credential_shaped_identifier}.trim();\n",
                    "config.yaml": "password: String\n",
                })
                source = Evidence(source.repo, baseline, [
                    "auth.ts", "search-read.mjs", "LoginRequest.kt", "login.py", "mixed.ts", "mixed.mjs", "config.yaml",
                ])
                worker = ScriptedWorker(self.queue_replies({}))
                _, output, _ = self.run_queue_cli(root, source, worker, seeds=source.seeds, request_text=request)
                self.assertIn(request, worker.calls[0][-1])
                draft = next(call[-1] for call in worker.calls if call[0] == "draft")
                for material in (draft, (output / "evidence.md").read_text()):
                    self.assertIn("1: const token = raw.trim();", material)
                    self.assertIn("### search-read.mjs\n1:   const token = raw.trim();", material)
                    self.assertIn("1: data class LoginRequest(val password: String)", material)
                    self.assertIn("1: def login(password: str):", material)
                    self.assertIn("### mixed.ts\nWithheld", material)
                    self.assertIn("### mixed.mjs\nWithheld", material)
                    self.assertIn("### config.yaml\nWithheld", material)
                    self.assertNotIn("'q1'", material)
                    self.assertNotIn(credential_shaped_identifier, material)

    def test_password_requirement_does_not_exempt_separate_credentials(self):
        for value in ("Add `password: String` to LoginRequest. password: q1",
                      "- password: required, min 8 chars\npassword: String",
                      "- password: required, min 8 chars and private value q1",
                      "`password: String`", "- password: required"):
            with self.subTest(value=value):
                root, source = self.queue_fixture()
                with redirect_stderr(StringIO()) as stderr, self.assertRaises(SystemExit):
                    self.run_queue_cli(root, source, None, request_text=value,
                                       make_worker=AssertionError("credential reached worker factory"))
                self.assertIn("possible credential", stderr.getvalue())

    def test_withheld_source_is_reported_without_bytes_or_followup(self):
        root, source = self.queue_fixture()
        marker = "demo-passphrase-never-sent"
        baseline = init_repo(source.repo, {
            "queue.py": "# queue\ndef enqueue(item):\n    append(item)\n",
            "hint.conf": f"password: {marker}\n",
            "followup.conf": f"passphrase: {marker}\n",
        })
        source = Evidence(source.repo, baseline, ["hint.conf"])
        worker = ScriptedWorker(self.queue_replies({"investigate-1": {
            "findings": ["Queue uses append"],
            "missing_source": [{"reference": "followup.conf", "reason": "Check the dependent configuration."}],
        }}))
        status, output, _ = self.run_queue_cli(root, source, worker, seeds=source.seeds)
        self.assertEqual(status, 0)
        self.assertFalse(any(call[0] == "follow-up-1" for call in worker.calls))
        draft = next(call[-1] for call in worker.calls if call[0] == "draft")
        for material in (draft, (output / "evidence.md").read_text()):
            for path in ("hint.conf", "followup.conf"):
                self.assertIn(f"### {path}\nWithheld", material)
            self.assertNotIn(marker, material)

    def test_withheld_sources_do_not_fill_the_numbered_source_budget(self):
        root, source = self.queue_fixture()
        withheld = {f"settings-{index}.conf": "password: fixture-secret\n" for index in range(8)}
        readable = {f"source-{index}.py": f"entry_{index} = True\n" for index in range(7)}
        baseline = init_repo(source.repo, {**withheld, **readable})
        source = Evidence(source.repo, baseline, [*withheld, *readable])
        snippets = source.search([])
        self.assertEqual(list(path for path, lines in snippets.items() if not lines), list(withheld)[:7])
        for index, path in enumerate(readable):
            self.assertEqual(snippets[path], {1: f"entry_{index} = True"})

    def test_defect2_unprovable_location_catalog_never_reaches_session_admission(self):
        private = "FIXTURE_CATALOG_SECRET"
        for problem in ("unavailable", "wrong location"):
            with self.subTest(problem=problem):
                root, source = self.queue_fixture()
                state = root / "state/opencode"
                state.mkdir(parents=True)
                (state / "service.json").write_text(json.dumps({"url": "http://127.0.0.1:8080"}))
                calls = []

                def opener(request, *, timeout):
                    route = urlsplit(request.full_url).path
                    calls.append((request.method, route))
                    if problem == "unavailable" or route != "/api/model":
                        raise OSError(private)
                    reply = BytesIO(json.dumps({"location": {"directory": str(root)}, "data": [
                        {**MODELS["executor"], "id": "sonnet", "modelID": "actual-sonnet", "enabled": True,
                         "package": "fixture-package", "settings": {"apiKey": private},
                         "variants": [{"id": "medium"}]},
                    ]}).encode())
                    reply.status = 200
                    return reply

                with patch.object(OpenCode, "isolate", return_value=nullcontext()), \
                        patch("opencode.build_opener", return_value=Mock(open=opener)), \
                        patch.dict(os.environ, {"XDG_STATE_HOME": str(state.parent)}):
                    status, _, result = self.run_queue_cli(root, source, None, make_worker=OpenCode)
                self.assertEqual(status, 1)
                self.assertEqual(calls, [("GET", "/api/model")])
                self.assertEqual(result["sessions"], [])
                self.assertIn("executor model", result["error"])
                self.assertNotIn(private, json_text(result))

    def test_model_preflight_rejects_bad_catalogs_at_their_own_guard(self):
        ref = MODELS["executor"]
        private = "FIXTURE_CATALOG_SECRET"
        model = {**ref, "modelID": "actual-sonnet", "enabled": True, "package": "fixture",
                 "settings": {"apiKey": private}, "variants": [{"id": ref["variant"]}]}
        cases = {
            "duplicate": ([model, model], None, "Cannot verify"),
            "malformed identity": ([{**model, "id": 123}], None, "Cannot verify"),
            "disabled": ([{**model, "enabled": False}], None, "unavailable"),
            "missing package": ([{**model, "package": None}], None, "Cannot verify"),
            "unknown effort": ([{**model, "variants": [{"id": "different"}]}], None, "unavailable"),
            "wrong provider": ([model], {"id": "another-provider"}, "Cannot verify"),
            "different settings": ([model], {"id": ref["providerID"]}, "differs between"),
        }
        for fault, (models, provider, reason) in cases.items():
            with self.subTest(fault=fault):
                root, source = self.queue_fixture()
                safe = {"id": ref["providerID"]}
                checks = [("GET", "/api/model", models)]
                if provider is not None:
                    checks.append(("GET", f"/api/provider/{ref['providerID']}", provider))
                if fault == "different settings":
                    different = {**model, "settings": {"apiKey": "different"}}
                    checks += [("GET", "/api/model", [different]), ("GET", f"/api/provider/{ref['providerID']}", safe)]
                worker = ScriptedWorker({})
                worker.directory = str(root / "workers")
                worker.step_limits = {}
                pending = iter(checks)

                def request(method, route, **kwargs):
                    expected_method, expected_route, reply = next(pending)
                    self.assertEqual((method, route), (expected_method, expected_route))
                    return reply

                worker.request = Mock(side_effect=request)
                worker.check_models = OpenCode.check_models.__get__(worker)
                with patch("run.model_ref", return_value=ref):
                    _, _, result = self.run_queue_cli(root, source, worker)
                self.assertEqual(result["status"], "BLOCKED")
                self.assertIn("executor model", result["error"])
                self.assertIn(reason, result["error"])
                self.assertEqual(worker.request.call_count, len(checks))
                self.assertFalse(worker.calls)
                self.assertFalse(result["sessions"])
                self.assertNotIn(private, json_text(result))

    def test_model_preflight_names_differences_without_leaking_values_or_substituting_a_provider(self):
        ref = MODELS["executor"]
        private = "FIXTURE_CATALOG_SECRET"
        builtin = {**ref, "modelID": "actual-sonnet", "enabled": True,
                   "package": "aisdk:@opencode/claude-agent", "limit": {"context": 200_000},
                   "variants": [{"id": ref["variant"], "settings": {"effort": 1}}]}
        replacement = {**builtin, "package": "aisdk:fixture-provider-3928ba47-82dd-4f89-8f4c-f0cbfa8f3375"}
        provider = {"id": ref["providerID"]}
        for model, target_provider, fields in (
            (replacement, provider, "model.package"),
            ({**builtin, "variants": [{"id": ref["variant"], "settings": {"effort": True}}]},
             provider, "model.variant"),
            ({**builtin, "limit": {"context": 100_000}}, {**provider, "headers": {"authorization": private}},
             "model.limit, provider.headers"),
        ):
            with self.subTest(fields=fields):
                root, source = self.queue_fixture()
                worker = ScriptedWorker({})
                worker.directory = str(root / "workers")
                worker.step_limits = {}
                worker.request = Mock(side_effect=[[model], target_provider, [builtin], provider])
                worker.check_models = OpenCode.check_models.__get__(worker)
                with patch("run.model_ref", return_value=ref):
                    status, output, result = self.run_queue_cli(root, source, worker)
                self.assertEqual((status, result["status"]), (1, "BLOCKED"))
                self.assertIn(f"differs in: {fields}.", result["error"])
                if fields == "model.package":
                    self.assertIn("A configured plugin may be replacing the provider", result["error"])
                for value in (private, builtin["package"], replacement["package"]):
                    self.assertNotIn(value, json_text(result))
                self.assertEqual(result["sessions"], [])
                self.assertFalse(worker.calls)
                self.assertFalse((output / "evidence.md").exists())

    def test_model_preflight_reports_each_affected_selection_before_dispatch(self):
        models = [MODELS["executor"], MODELS["reviewer"]]
        builtin = [{**ref, "modelID": ref["id"], "enabled": True, "package": "fixture",
                    "family": "builtin", "limit": {"context": 256_000, "output": 0},
                    "variants": [{"id": ref["variant"]}]} for ref in models]
        replacement = [{**model, "package": "replacement-fixture", "family": "replacement",
                        "limit": {"context": 224_000, "output": 0}} for model in builtin]
        worker_provider = {"id": models[0]["providerID"]}
        private = "FIXTURE_PRIVATE_PROVIDER_BODY"
        target_provider = {**worker_provider, "body": {"private-option": private}}
        for check_only in (False, True):
            with self.subTest(check_only=check_only):
                root, source = self.queue_fixture()
                worker = ScriptedWorker({})
                worker.directory = str(root / "workers")
                worker.step_limits = {}
                worker.request = Mock(side_effect=[replacement, target_provider, builtin, worker_provider])
                worker.check_models = OpenCode.check_models.__get__(worker)
                with patch("run.model_ref", side_effect=[models[0], models[0], models[1]]):
                    status, output, result = self.run_queue_cli(root, source, worker, check_only=check_only)
                self.assertEqual((status, result["status"]), (1, "BLOCKED"))
                for role, selection in (("executor", "sonnet#medium"), ("checker", "sonnet#medium"),
                                        ("reviewer", "opus#xhigh")):
                    self.assertIn(f"{role} = claude-agent/{selection}", result["error"])
                self.assertEqual(result["error"].count("model.package, model.family, model.limit, provider.body"), 3)
                self.assertIn("Choose", result["error"])
                self.assertNotIn(private, json_text(result))
                self.assertNotIn("replacement-fixture", json_text(result))
                self.assertEqual(worker.request.call_count, 4)
                self.assertEqual(result["sessions"], [])
                self.assertFalse(worker.calls)
                self.assertFalse((output / "plan.json").exists())
                self.assertFalse((output / "evidence.md").exists())

    def test_check_models_only_does_not_read_a_request_or_build_a_plan(self):
        root, source = self.queue_fixture()
        worker = ScriptedWorker({})
        worker.check_models = Mock()
        with patch("run.build_graph", side_effect=AssertionError("planner graph started")), \
                patch("run.Evidence", side_effect=AssertionError("baseline read")):
            status, output, result = self.run_queue_cli(root, source, worker, check_only=True)
        self.assertEqual((status, result["status"]), (0, "READY"))
        worker.check_models.assert_called_once_with(source.repo, result["models"])
        self.assertEqual(result["sessions"], [])
        self.assertFalse(worker.calls)
        self.assertFalse((root / "request.md").exists())
        self.assertFalse((output / "plan.json").exists())
        self.assertFalse((output / "evidence.md").exists())

    def test_model_preflight_rechecks_empty_catalogs_in_both_locations(self):
        ref = MODELS["executor"]
        model = {**ref, "modelID": "actual-sonnet", "enabled": True, "package": "fixture",
                 "variants": [{"id": ref["variant"]}]}
        root, source = self.queue_fixture()
        worker = ScriptedWorker(self.queue_replies({}))
        worker.directory = str(root / "workers")
        worker.step_limits = {}
        worker.request = Mock(side_effect=[[], [model], {"id": ref["providerID"]}] * 2)
        worker.check_models = OpenCode.check_models.__get__(worker)
        with patch("run.model_ref", return_value=ref):
            _, _, result = self.run_queue_cli(root, source, worker)
        self.assertEqual(result["status"], "APPROVE")
        self.assertEqual(worker.calls[0][0], "split")
        locations = [call.kwargs["location"] for call in worker.request.call_args_list if call.args[1] == "/api/model"]
        self.assertEqual(locations, [str(source.repo)] * 2 + [worker.directory] * 2)

    def test_model_preflight_dispatches_exact_selections_after_cold_catalog_publication(self):
        refs = {role: model_ref(selection) for role, selection in {
            "executor": "openai/gpt-6.2-sol#xhigh",
            "checker": "claude-agent/sonnet#low",
            "reviewer": "claude-agent/opus#xhigh",
        }.items()}
        models = [{**ref, "modelID": ref["id"], "enabled": True, "package": "fixture",
                   "variants": [{"id": ref["variant"]}]} for ref in refs.values()]
        other_model = {**models[1], "id": "haiku", "modelID": "haiku"}
        root, source = self.queue_fixture()
        worker = ScriptedWorker(self.queue_replies({}))
        worker.directory = str(root / "workers")
        worker.step_limits = {}
        worker.check_models = OpenCode.check_models.__get__(worker)
        now = 0
        real_wait = worker.cancelled.wait

        def wait(seconds=None):
            nonlocal now
            if seconds is None:
                return real_wait()
            now += seconds
            return False

        def request(method, route, *, location, **kwargs):
            self.assertEqual(method, "GET")
            if route == "/api/model":
                # The presence of an unrelated model does not establish that the exact selection is ready.
                if location == worker.directory and now < 9.5:
                    return [models[0], other_model]
                return models
            self.assertTrue(route.startswith("/api/provider/"))
            return {"id": route.rsplit("/", 1)[-1]}

        worker.request = request
        with patch("opencode.monotonic", lambda: now), patch.object(worker.cancelled, "wait", wait), \
                patch("run.model_ref", side_effect=refs.values()):
            status, _, result = self.run_queue_cli(root, source, worker)
        self.assertEqual(status, 0, result.get("error"))
        self.assertEqual(result["status"], "APPROVE")
        self.assertEqual(result["models"], refs)
        self.assertGreaterEqual(now, 9.5)
        self.assertLess(now, 10)
        dispatched = {role: model for role, _, _, model, _ in worker.calls}
        self.assertEqual(dispatched["split"], refs["executor"])
        self.assertEqual(dispatched["consistency-1-1"], refs["checker"])
        self.assertEqual(dispatched["review-1-0"], refs["reviewer"])

    def test_model_preflight_caps_a_slow_read_at_the_catalog_deadline(self):
        root, source = self.queue_fixture()
        worker = ScriptedWorker({})
        worker.directory = str(root / "workers")
        worker.check_models = OpenCode.check_models.__get__(worker)
        now = 0
        read_timeouts = []
        real_wait = worker.cancelled.wait

        def wait(seconds=None):
            nonlocal now
            if seconds is None:
                return real_wait()
            now += seconds
            return False

        def request(method, route, *, location, timeout=20, **kwargs):
            nonlocal now
            self.assertEqual((method, route, location), ("GET", "/api/model", str(source.repo)))
            read_timeouts.append(timeout)
            now += min(timeout, 10)
            if timeout < 10:
                raise TimeoutError("FIXTURE_TRANSPORT_DETAIL")
            return []

        worker.request = request
        with patch("opencode.monotonic", lambda: now), patch.object(worker.cancelled, "wait", wait):
            status, _, result = self.run_queue_cli(root, source, worker)
        self.assertEqual(status, 1)
        self.assertEqual(result["status"], "BLOCKED")
        self.assertIn("Cannot verify the executor model and effort in the target project", result["error"])
        self.assertNotIn("FIXTURE_TRANSPORT_DETAIL", result["error"])
        self.assertAlmostEqual(now, 65)
        self.assertGreater(read_timeouts[-1], 0)
        self.assertLess(read_timeouts[-1], 10)
        self.assertFalse(worker.calls)
        self.assertFalse(result["sessions"])

    def test_model_preflight_cancellation_during_catalog_wait_blocks_dispatch(self):
        root, source = self.queue_fixture()
        worker = ScriptedWorker({})
        worker.directory = str(root / "workers")
        worker.check_models = OpenCode.check_models.__get__(worker)
        worker.request = Mock(return_value=[])
        real_wait = worker.cancelled.wait

        def wait(seconds=None):
            if seconds is None:
                return real_wait()
            worker.cancelled.set()
            return True

        with patch.object(worker.cancelled, "wait", wait):
            status, _, result = self.run_queue_cli(root, source, worker)
        self.assertEqual(status, 1)
        self.assertEqual(result["status"], "BLOCKED")
        self.assertEqual(result["error"], "OpenCode planner cancelled")
        worker.request.assert_called_once()
        self.assertFalse(worker.calls)
        self.assertFalse(result["sessions"])

    def test_defect3_only_proves_the_reviewed_element(self):
        root, source = self.queue_fixture()
        old, new = "Observe the existing result.", "Observe the rejection result."
        for case in ("line", "duplicate", "addition", "displaced", "removal-restored"):
            with self.subTest(case=case), tempfile.TemporaryDirectory(dir=root) as output:
                original, revised = copy.deepcopy(PLAN), copy.deepcopy(PLAN)
                if case == "line":
                    path = ["call_stacks", 0, "current", 0, "line"]
                    before, after = 2, 3
                    revised["call_stacks"][0]["current"][0]["line"] = after
                elif case == "addition":
                    path = ["verification"]
                    before, after = PLAN["verification"], [*PLAN["verification"], new]
                    revised["verification"] = after
                elif case == "removal-restored":
                    path = ["verification"]
                    before, after = [old, new], [new]
                    original["verification"], revised["verification"] = before, after
                else:
                    path = ["verification", 0]
                    before, after = old, new
                    other = old if case == "duplicate" else "Observe the successful insertion."
                    original["verification"], revised["verification"] = [old, other], [new, other]
                proof = {"path": path, "before": before, "after": after}
                remediation = {"plan": revised, "resolutions": [{**RESOLVED, "proof": proof}]}

                worker = ScriptedWorker(self.queue_replies({
                    "draft": original, "review-1-0": {"findings": [FINDING]},
                    "remediate": remediation, "remediate-retry": remediation,
                    "review-2-0": {"findings": []},
                }))
                state = self.invoke_graph(build_graph("Reject duplicates", source, Path(output), worker, MODELS))
                self.assertEqual(state["verdict"], "APPROVE")
                self.assertEqual(state["plan"], revised)
                first = next(call for call in worker.calls if call[0] == "review-1-0")
                second = next(call for call in worker.calls if call[0] == "review-2-0")
                self.assertNotEqual(first[2], second[2])

    def test_defect4_parallel_cancellation_precedes_executor_shutdown(self):
        for signum in (signal.SIGINT, signal.SIGTERM):
            with self.subTest(signal=signum):
                self.check_parallel_cancellation(signum)

    def check_parallel_cancellation(self, signum):
        root, source = self.queue_fixture()
        both_started, release = [Event(), Event()], Event()
        interrupted = KeyboardInterrupt("fixture cancellation")
        wait, executor_exit = concurrent.futures.wait, BackgroundExecutor.__exit__
        worker = ScriptedWorker(self.queue_replies({
            "split": {"investigations": [
                {"question": "Trace submit", "references": ["enqueue"]},
                {"question": "Trace storage", "references": ["append"]},
            ]},
        }))

        def finish_branch(index):
            both_started[index].set()
            self.assertTrue(release.wait(10))
            return {"findings": ["Queue uses append"], "missing_source": []}

        worker.replies.update({f"investigate-{index + 1}": lambda _, i=index: finish_branch(i)
                               for index in range(len(both_started))})
        cleaned = []
        worker.close = lambda: cleaned.extend(worker.sessions) or []

        def wait_or_cancel(futures, **kwargs):
            if kwargs.get("return_when") == concurrent.futures.FIRST_COMPLETED and len(futures) == 2:
                self.assertTrue(all(branch.wait(10) for branch in both_started))
                signal.raise_signal(signum)
            return wait(futures, **kwargs)

        def release_on_unwind(executor, kind, value, traceback):
            if kind is KeyboardInterrupt:
                release.set()
                self.assertTrue(worker.cancelled.is_set())
            return executor_exit(executor, kind, value, traceback)

        def interrupt(_signum, _frame):
            raise interrupted

        old = signal.signal(signum, interrupt)
        try:
            with patch("concurrent.futures.wait", wait_or_cancel), \
                    patch.object(BackgroundExecutor, "__exit__", release_on_unwind):
                with self.assertRaises(KeyboardInterrupt) as raised:
                    self.run_queue_cli(root, source, worker)
            self.assertIs(signal.getsignal(signum), interrupt)
        finally:
            signal.signal(signum, old)
        self.assertIs(raised.exception, interrupted)
        self.assertEqual(set(cleaned), {"ses_split", "ses_english_split", "ses_investigate_1", "ses_investigate_2"})
        self.assertEqual([call[0] for call in worker.language_calls], ["english-split"])
        output, = (root / "opencode/apana/plans/make-plan2").glob("run-*")
        self.assertFalse((output / "plan.json").exists())
        self.assertEqual(json.loads((output / "result.json").read_text())["status"], "BLOCKED")

    def test_watcher_startup_interrupt_releases_thread_and_restores_handler(self):
        for launched in (False, True):
            with self.subTest(launched=launched):
                root, source = self.queue_fixture()
                worker = ScriptedWorker(self.queue_replies({}))
                worker.close = Mock(return_value=[])
                interrupted = KeyboardInterrupt("fixture startup cancellation")
                watchers = []
                class InterruptedStartup(Thread):
                    def start(self):
                        if launched:
                            super().start()
                            watchers.append(self)
                        raise interrupted

                previous = signal.getsignal(signal.SIGINT)
                try:
                    with patch("run.Thread", InterruptedStartup), self.assertRaises(KeyboardInterrupt) as raised:
                        self.run_queue_cli(root, source, worker)
                    self.assertIs(raised.exception, interrupted)
                    self.assertIs(signal.getsignal(signal.SIGINT), previous)
                    worker.close.assert_called_once_with()
                    self.assertFalse(worker.calls)
                    for watcher in watchers:
                        self.assertFalse(watcher.is_alive(), "startup interruption left the watcher waiting")
                finally:
                    worker.cancelled.set()
                    for watcher in watchers:
                        watcher.join(1)

    def test_default_sigterm_writes_blocked_result(self):
        root, source = self.queue_fixture()
        request = root / "request.md"
        request.write_text("Reject duplicate queue submissions")
        code = """
import os
import signal
from unittest.mock import patch
from test_run import ScriptedWorker
from run import main

def terminate(*args):
    assert previous == signal.SIG_DFL
    os.kill(os.getpid(), signal.SIGTERM)

previous = signal.getsignal(signal.SIGTERM)
worker = ScriptedWorker({})
worker.check_models = terminate
worker.sessions.append("ses_before_cancel")
with patch("run.OpenCode", return_value=worker):
    main()
"""
        result = subprocess.run([sys.executable, "-B", "-c", code, "--repo", str(source.repo),
                                 "--request", str(request)], cwd=Path(__file__).parent,
                                env={**os.environ, "XDG_DATA_HOME": str(root)}, capture_output=True, timeout=15)
        self.assertNotEqual(result.returncode, 0)
        self.assertNotEqual(result.returncode, -signal.SIGTERM)
        output, = (root / "opencode/apana/plans/make-plan2").glob("run-*")
        recorded = json.loads((output / "result.json").read_text())
        self.assertEqual(recorded["status"], "BLOCKED")
        self.assertEqual(recorded["sessions"], ["ses_before_cancel"])
        self.assertEqual(recorded["archive_errors"], [])
        self.assertFalse((output / "plan.json").exists())

    def test_defect6_artifacts_are_atomic_on_write_close_and_interrupt(self):
        for artifact in ("plan.json", "result.json"):
            for kind in ("write", "close", "interrupt"):
                with self.subTest(artifact=artifact, kind=kind):
                    root, source = self.queue_fixture()
                    worker = ScriptedWorker(self.queue_replies({}))
                    real_open = Path.open

                    def fail_write(path, mode="r", *args, **kwargs):
                        stream = real_open(path, mode, *args, **kwargs)
                        if mode not in ("w", "x") or (
                                path.name != artifact and not path.name.startswith(f".{artifact}.")):
                            return stream

                        class FaultyStream:
                            def __enter__(self):
                                stream.__enter__()
                                return self

                            def write(self, complete):
                                if kind == "close":
                                    return stream.write(complete)
                                stream.write("{")
                                if kind == "interrupt":
                                    raise KeyboardInterrupt("fixture write interruption")
                                raise OSError("fixture write failure")

                            def __exit__(self, *exc):
                                stream.__exit__(*exc)
                                if kind == "close":
                                    raise OSError("fixture close failure")

                        return FaultyStream()

                    with patch.object(Path, "open", fail_write):
                        if kind == "interrupt":
                            with self.assertRaises(KeyboardInterrupt):
                                self.run_queue_cli(root, source, worker)
                        elif artifact == "result.json":
                            with self.assertRaisesRegex(OSError, f"fixture {kind} failure"):
                                self.run_queue_cli(root, source, worker)
                        else:
                            status, _, result = self.run_queue_cli(root, source, worker)
                            self.assertEqual(status, 1)
                            self.assertNotIn("plan", result)
                            self.assertIn(f"fixture {kind} failure", result["error"])
                    output, = (root / "opencode/apana/plans/make-plan2").glob("run-*")
                    self.assertFalse((output / artifact).exists())
                    self.assertEqual(list(output.glob(f".{artifact}.*")), [])
                    if artifact == "plan.json":
                        result = json.loads((output / "result.json").read_text())
                        self.assertEqual(result["status"], "BLOCKED")
                        self.assertNotIn("plan", result)
                    else:
                        self.assertEqual(json.loads((output / "plan.json").read_text()), PLAN)

    def test_artifact_publish_does_not_remove_a_colliding_temporary_file(self):
        root, source = self.queue_fixture()
        worker = ScriptedWorker(self.queue_replies({}))
        real_open = Path.open

        def reserve_first(path, mode="r", *args, **kwargs):
            if mode == "x" and path.name.startswith(".plan.json."):
                with real_open(path, "x", encoding="utf-8") as other:
                    other.write("unrelated writer")
            return real_open(path, mode, *args, **kwargs)

        with patch.object(Path, "open", reserve_first):
            status, output, result = self.run_queue_cli(root, source, worker)
        self.assertEqual(status, 1)
        self.assertEqual(result["status"], "BLOCKED")
        self.assertFalse((output / "plan.json").exists())
        temporary, = output.glob(".plan.json.*")
        self.assertEqual(temporary.read_text(), "unrelated writer")

    def test_defect7_exhausted_validation_has_safe_stage_specific_result(self):
        for stage, reason in (("parse", "JSON"), ("citation", "supplied baseline line")):
            with self.subTest(stage=stage):
                root, source = self.queue_fixture()
                private = "FIXTURE_WORKER_CONTENT"
                if stage == "parse":
                    invalid = "{" + private
                else:
                    invalid = copy.deepcopy(PLAN)
                    invalid["file_changes"][0]["changes"][0]["evidence"]["source"][0]["path"] = private + ".py"
                worker = ScriptedWorker(self.queue_replies({
                    "draft": invalid, "draft-retry": invalid,
                }))
                status, output, result = self.run_queue_cli(root, source, worker)
                self.assertEqual(status, 1)
                self.assertEqual(result["status"], "BLOCKED")
                self.assertNotIn("plan", result)
                self.assertFalse((output / "plan.json").exists())
                self.assertIn(reason, result["error"])
                self.assertNotIn(private, result["error"])
                if stage != "parse":
                    self.assertNotIn("did not return valid JSON", result["error"])

    def test_defect8_long_source_lines_are_marked_partial_in_evidence_and_worker_material(self):
        root, source = self.queue_fixture()
        boundary = "#" + "x" * 239
        short = "append(item)"
        tail = "if not already queued"
        baseline = init_repo(source.repo, {"queue.py":
            f"# {'x' * 240} {tail}\n{boundary}\n{short}\n"})
        worker = ScriptedWorker(self.queue_replies({}))
        status, output, _ = self.run_queue_cli(root, Evidence(source.repo, baseline, []), worker, seeds=["queue.py"])
        self.assertEqual(status, 0)
        materials = [(output / "evidence.md").read_text()]
        for stage in ("investigate-1", "draft", "consistency-1-1", "review-1-0"):
            prompt = next(call[-1] for call in worker.calls if call[0] == stage)
            materials.append(prompt)
            with self.subTest(stage=stage):
                self.assertIn("missing suffix", prompt)
        for material in materials:
            self.assertRegex(material, r"(?m)^1: .*\[truncated\]$")
            self.assertIn(f"\n2: {boundary}\n3: {short}", material)
            self.assertNotIn(tail, material)

    def test_defect9_git_root_preserves_trailing_path_characters(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        for suffix in (" ", "\t", "\r", "\n"):
            with self.subTest(suffix=suffix):
                repo = root / f"repository{suffix}"
                repo.mkdir()
                head = init_repo(repo, {"readme.txt": "Pinned baseline\n"})
                evidence = Evidence(repo, None, [])
                self.assertEqual(evidence.commit, head)
                self.assertEqual(evidence.search(["Pinned"]), {"readme.txt": {1: "Pinned baseline"}})
                child = repo / "child"
                child.mkdir()
                with self.assertRaisesRegex(ValueError, "must name the repository root"):
                    Evidence(child, None, [])

    def test_defect10_empty_or_blank_explicit_ref_never_falls_back_to_default(self):
        root, source = self.queue_fixture()
        unborn, plain = root / "unborn", root / "plain"
        unborn.mkdir()
        plain.mkdir()
        fixture_git(unborn, "init", "--quiet")
        request = root / "request.md"
        request.write_text("Use the requested baseline.")
        for repo, default in ((source.repo, source.commit), (unborn, ""), (plain, "")):
            self.assertEqual(Evidence(repo, None, []).commit, default)
            for ref in ("", " \t "):
                with self.subTest(repo=repo.name, ref=ref), \
                        patch("sys.argv", ["run.py", "--repo", str(repo), "--request", str(request), "--ref", ref]), \
                        patch.dict(os.environ, {"XDG_DATA_HOME": str(root)}), \
                        patch("run.OpenCode", side_effect=OSError("unexpected worker")) as factory, \
                        redirect_stdout(StringIO()):
                    with self.assertRaisesRegex(ValueError, "baseline.*(empty|blank)"):
                        main()
                    factory.assert_not_called()

    def test_sanitizer_is_loaded_from_the_bundle_even_with_a_competing_package(self):
        with tempfile.TemporaryDirectory() as tmp:
            ambient = Path(tmp) / "handoff_verify"
            ambient.mkdir()
            (ambient / "__init__.py").write_text("raise AssertionError('ambient package was imported')\n")
            scripts = Path(__file__).resolve().parent
            check = (
                "import sys; from evidence import sanitize; "
                "assert sanitize('PASSWORD=\"fixture-only-marker\"', ambiguous=False)[1]['redactions']; "
                "assert 'handoff_verify' not in sys.modules"
            )
            result = subprocess.run([sys.executable, "-B", "-c", check], cwd=scripts,
                                    env={**os.environ, "PYTHONPATH": tmp}, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)

    def test_evidence_uses_committed_content_despite_dirty_worktree(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            baseline = init_repo(root, {"queue.py": "def enqueue(item):\n    append(item)\n"})
            (root / "queue.py").write_text("def enqueue(item):\n    reject(item)\n")
            source = Evidence(root, baseline, [])
            self.assertEqual(source.search(["append"])["queue.py"][2], "    append(item)")
            self.assertEqual(source.search(["reject"]), {})

    def test_git_overrides_cannot_redirect_evidence_or_fixture_commits(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            local, foreign = root / "local", root / "foreign"
            local.mkdir()
            foreign.mkdir()
            head = init_repo(foreign, {"foreign.py": "# Foreign source\n"})
            index = fixture_git(foreign, "ls-files", "--stage")
            with patch.dict(os.environ, {"GIT_DIR": str(foreign / ".git")}):
                local_head = init_repo(local, {"local.py": "# Intended source\n"})
                with self.assertRaisesRegex(ValueError, "inherited overrides: GIT_DIR"):
                    Evidence(local, None, [])
            self.assertEqual(fixture_git(foreign, "rev-parse", "HEAD"), head)
            self.assertEqual(fixture_git(foreign, "ls-files", "--stage"), index)
            self.assertEqual(Evidence(local, local_head, []).paths, ["local.py"])

    def test_evidence_uses_original_blob_even_with_local_git_replacements(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            baseline = init_repo(root, {"queue.py": "# original queue source\n"})
            newer = init_repo(root, {"queue.py": "# replacement marker\n"})
            fixture_git(root, "replace", fixture_git(root, "rev-parse", f"{baseline}:queue.py"),
                        fixture_git(root, "rev-parse", f"{newer}:queue.py"))
            self.assertEqual(fixture_git(root, "show", f"{baseline}:queue.py"), "# replacement marker")
            source = Evidence(root, baseline, [])
            self.assertEqual(source.commit, baseline)
            self.assertEqual(source.search(["original"]), {"queue.py": {1: "# original queue source"}})
            self.assertEqual(source.search(["replacement"]), {})

    def test_evidence_uses_physical_lines_and_exact_basenames(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            baseline = init_repo(root, {"src/queue.py": "def enqueue(item):\n\n    return item\n",
                                        "no-final.txt": "one\rhere", "blank.txt": "\n", "empty.txt": ""})
            evidence = Evidence(root, baseline, ["no-final.txt", "blank.txt", "empty.txt"]).search(["queue.py"])
            self.assertEqual(evidence, {"src/queue.py": {1: "def enqueue(item):", 2: "", 3: "    return item"},
                                        "no-final.txt": {1: r"one\rhere"}, "blank.txt": {1: ""}})
            future = copy.deepcopy(PLAN)
            future["file_changes"][0]["path"] = "src/queue.py"
            future["file_changes"][0]["changes"][0]["evidence"]["source"] = [{"path": "src/queue.py", "line": 1}]
            future["call_stacks"][0]["current"][0].update(path="src/queue.py", line=4)
            future["call_stacks"][0]["proposed"][0] = {**START, "path": "src/queue.py", "line": 1}
            with self.assertRaisesRegex(ValueError, "supplied baseline line"):
                check_plan(future, evidence)

    def test_sensitive_blobs_never_reach_evidence_or_worker_prompts(self):
        with tempfile.TemporaryDirectory() as tmp, tempfile.TemporaryDirectory() as out:
            root = Path(tmp).resolve()
            marker = "fixture-only-never-send-0101"
            netrc = {".netrc", "nested/_NETRC", ".authinfo", "nested/.AuthInfo"}
            encoded = base64.b64encode(f"fixture:{marker}".encode()).decode()
            stores = {".pgpass": f"enqueue.example.invalid:5432:fixture:test:{marker}\n",
                       "nested/PgPass.Conf": f"enqueue.example.invalid:5432:fixture:test:{marker}\n",
                       "nested/.M2/Settings.XML": f"<settings><password>{marker}</password></settings>",
                       "nested/.Docker/Config.JSON": json.dumps({"auths": {"enqueue.example.invalid": {"auth": encoded}}})}
            sources = {
                "queue.py": "# queue\n" + "\n" * 36 + "def enqueue(item): pass\n",
                "src/append.py": "def append(item): pass\n",
                "production.env": f"# enqueue\nPASSWORD={marker}\n",
                ".npmrc": f"# enqueue\n_authToken={marker}\n",
                "settings.py": f"# enqueue\nPASSWORD = 'first-part\n{marker}'\n",
                "settings.json": json.dumps({"feature": "enqueue", "apiKey": marker}),
                "application.xml": f"<server><id>enqueue</id><password>\n{marker}\n</password></server>",
                "control.json": json.dumps({"feature": "enqueue", "apiKeyRequired": False}),
                **{path: f"machine enqueue.example.invalid login fixture password {marker}\n" for path in netrc},
                **stores,
            }
            baseline = init_repo(root, sources)
            self.assertEqual(set(fixture_git(root, "ls-tree", "-r", "--name-only", baseline).splitlines()), set(sources))
            source = Evidence(root, baseline, [])
            compact_plan = copy.deepcopy(PLAN)
            compact_plan["file_changes"][0]["changes"][0]["evidence"]["source"][0]["line"] = 38
            compact_plan["call_stacks"][0]["current"][0]["line"] = 38
            worker = ScriptedWorker({
                "split": {"investigations": [{"question": "Trace enqueue", "references": ["enqueue"]}]},
                "investigate-1": {"findings": ["The queue has a public entry point"], "missing_source": []},
                "draft": compact_plan, "consistency-1-1": {"findings": []}, "review-1-0": {"findings": []},
            })
            state = self.invoke_graph(build_graph("Reject duplicate queue submissions", source, Path(out), worker, MODELS))
            self.assertEqual(state["verdict"], "APPROVE")
            self.assertEqual(set(state["evidence"]),
                             {"queue.py", "control.json", "settings.py", "settings.json", "application.xml"})
            for path in ("settings.py", "settings.json", "application.xml"):
                self.assertEqual(state["evidence"][path], {})
            self.assertTrue({"production.env", ".npmrc", *netrc, *stores}.isdisjoint(source.paths))
            self.assertEqual(source.search(["enqueue.example.invalid", ".netrc", "_NETRC", ".authinfo"]), {})
            for path in {*netrc, *stores}:
                with self.assertRaisesRegex(ValueError, "Source paths unavailable"):
                    Evidence(root, baseline, [path])
            for text in [(Path(out) / "evidence.md").read_text(), *(call[-1] for call in worker.calls + worker.language_calls)]:
                self.assertNotIn(marker, text)
                self.assertNotIn(encoded, text)
                for path in {*netrc, *stores}:
                    self.assertNotIn(path, text)
            self.assertIn("38: def enqueue(item): pass", (Path(out) / "evidence.md").read_text())

    def test_committed_content_search_ignores_local_color_and_dirty_attributes(self):
        for condition in ("color", "attributes"):
            with self.subTest(condition=condition), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp).resolve()
                baseline = init_repo(root, {"queue.py": "# pinned discovery marker\n",
                                            "binary.bin": "pinned discovery marker\0binary\n"})
                if condition == "color":
                    fixture_git(root, "config", "--local", "color.grep", "always")
                else:
                    (root / ".gitattributes").write_text("queue.py -diff\n")
                source = Evidence(root, baseline, [])
                self.assertEqual(source.search(["pinned discovery marker", "binary.bin"]),
                                 {"queue.py": {1: "# pinned discovery marker"}})

    def test_greenfield_discovery_uses_stable_locale_and_rejects_broken_git(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            with patch.dict(os.environ, {"LC_ALL": "fr_FR.UTF-8"}):
                with patch("evidence.subprocess.run", wraps=subprocess.run) as git:
                    self.assertEqual(Evidence(root, None, []).commit, "")
                    self.assertEqual(git.call_args.kwargs["env"]["LC_ALL"], "C")
            with patch.dict(os.environ, {"GIT_DIR": str(root / "absent")}):
                with self.assertRaisesRegex(ValueError, "Cannot open Git"):
                    Evidence(root, None, [])
            for ref in ("HEAD", None):
                with self.subTest(ref=ref):
                    if ref is None:
                        (root / ".git").mkdir()
                    with self.assertRaisesRegex(ValueError, "Cannot open Git"):
                        Evidence(root, ref, [])

    def test_greenfield_mount_point_diagnostic_keeps_baseline_and_metadata_guards(self):
        failure = subprocess.CompletedProcess([], 128, b"", (
            b"fatal: not a git repository (or any parent up to mount point /Volumes/work)\n"
            b"Stopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).\n"))
        with tempfile.TemporaryDirectory() as tmp, patch("evidence.subprocess.run", return_value=failure):
            root = Path(tmp).resolve()
            self.assertEqual(Evidence(root, None, []).commit, "")
            with self.assertRaisesRegex(ValueError, "Cannot open Git"):
                Evidence(root, "HEAD", [])
            (root / ".git").mkdir()
            with self.assertRaisesRegex(ValueError, "Cannot open Git"):
                Evidence(root, None, [])

    def test_git_discovery_refuses_an_unknown_failure_without_metadata(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        failure = subprocess.CompletedProcess([], 128, b"", b"fatal: unable to inspect directory\n")
        with patch("evidence.subprocess.run", return_value=failure) as git:
            with self.assertRaisesRegex(ValueError, "Cannot open Git repository"):
                Evidence(root, None, [])
        self.assertEqual(git.call_args.args[0][-2:], ["rev-parse", "--show-toplevel"])
        git.assert_called_once()

    def test_git_tree_and_search_report_failures_instead_of_returning_empty_evidence(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        commit = init_repo(root, {"queue.py": "queue\n"})
        run_git = subprocess.run
        for command in ("ls-tree", "grep"):
            with self.subTest(command=command):
                def git_result(argv, **kwargs):
                    if argv[4] == command:
                        return subprocess.CompletedProcess(argv, 128, "", "fixture object read failed\n")
                    return run_git(argv, **kwargs)

                with patch("evidence.subprocess.run", side_effect=git_result):
                    if command == "grep":
                        evidence = Evidence(root, commit, [])
                    with self.assertRaisesRegex(RuntimeError, f"git {command} failed: fixture object read failed"):
                        if command == "ls-tree":
                            Evidence(root, commit, [])
                        else:
                            evidence.search(["queue"])

    def test_tree_includes_blobs_and_symlink_text_but_excludes_gitlinks(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        first = init_repo(root, {"ordinary.txt": "File contents\n"})
        (root / "link.txt").symlink_to("ordinary.txt")
        fixture_git(root, "add", "link.txt")
        fixture_git(root, "update-index", "--add", "--cacheinfo", f"160000,{first},linked-project")
        fixture_git(root, "-c", "user.name=Test", "-c", "user.email=test@example.com",
                    "commit", "--quiet", "-m", "Add links")
        evidence = Evidence(root, None, [])
        self.assertEqual(evidence.catalog(""), "link.txt\nordinary.txt")
        self.assertEqual(evidence.search(["link.txt", "ordinary.txt"]),
                         {"link.txt": {1: "ordinary.txt"}, "ordinary.txt": {1: "File contents"}})
        with self.assertRaisesRegex(ValueError, "Source paths unavailable.*linked-project"):
            Evidence(root, None, ["linked-project"])

    def test_repository_relative_path_grammar(self):
        self.assertTrue(repo_path("src/nested/queue.py"))
        for invalid in (None, 42, "", " queue.py", "queue.py ", "/queue.py", "src//queue.py",
                        "src/", "src/./queue.py", "src/../queue.py", r"src\queue.py",
                        "src:queue.py", "src/a\nb.py", "src/a\rb.py", "src/a\0b.py"):
            with self.subTest(invalid=invalid):
                self.assertFalse(repo_path(invalid))

    def test_dependency_and_metadata_paths_are_never_catalogued_or_selected(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        allowed = "src/vendor-helper.py"
        excluded = ["src/VeNdOr/queue.py", "node_modules/queue.py", "src/.idea/queue.py"]
        commit = init_repo(root, dict.fromkeys([allowed, *excluded], "catalog marker\n"))
        # Git cannot stage .git components through its ordinary index. Test that entry at the
        # same transport boundary as a tree listing and a search hit, without creating it.
        metadata = "nested/.git/queue.py"
        blob = fixture_git(root, "rev-parse", f"{commit}:{allowed}")
        run_git = subprocess.run

        def git_result(argv, **kwargs):
            self.assertNotIn(f"{commit}:{metadata}", argv, "metadata must not be read as a blob")
            result = run_git(argv, **kwargs)
            if argv[4] == "ls-tree":
                result.stdout += f"100644 blob {blob}\t{metadata}\0"
            elif argv[4] == "grep":
                result.stdout += f"{commit}:{metadata}\0"
            return result

        with patch("evidence.subprocess.run", side_effect=git_result):
            evidence = Evidence(root, commit, [])
            self.assertEqual(evidence.catalog("queue"), allowed)
            self.assertEqual(evidence.search(["catalog marker"]), {allowed: {1: "catalog marker"}})
            for path in [*excluded, metadata]:
                with self.subTest(path=path), self.assertRaisesRegex(ValueError, "Source paths unavailable"):
                    Evidence(root, commit, [path])

    def test_path_filters_apply_to_harmless_blobs_before_reading_contents(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        blocked_and_controls = [
            (".npmrc", "sample.npmrc"), (".netrc", "sample.netrc"),
            ("nested/_NETRC", "nested/netrc.example"), (".authinfo", "sample.authinfo"),
            (".pgpass", "sample.pgpass"), ("pgpass.conf", "sample.pgpass.conf"),
            (".docker/config.json", ".docker/config.example.json"),
            (".m2/settings.xml", ".m2/settings.example.xml"),
            (".ENV.example", "environment.example"), ("id_rsa.pub", "rsa.pub"),
            ("id_ed25519.pub", "ed25519.pub"),
            ("app-secrets.txt", "app-settings.txt"), ("app-credentials.txt", "app-profiles.txt"),
            ("app-keystore.txt", "app-storage.txt"),
            *((f"app.{ext}", f"app.{ext}.example") for ext in
              ("env", "lock", "pem", "key", "p12", "pfx", "jks")),
            ("api-key=fixture-only.txt", "api-key-guide.txt"),
        ]
        files = {path: f"marker {i:02} fixture\n" for i, pair in enumerate(blocked_and_controls) for path in pair}
        commit = init_repo(root, files)
        evidence = Evidence(root, commit, [])
        self.assertCountEqual(evidence.catalog("").splitlines(), [safe for _, safe in blocked_and_controls])
        for i, (blocked, safe) in enumerate(blocked_and_controls):
            with self.subTest(blocked=blocked):
                with self.assertRaisesRegex(ValueError, "Source paths unavailable"):
                    Evidence(root, commit, [blocked])
                with patch("evidence.subprocess.run", wraps=subprocess.run) as git:
                    self.assertEqual(evidence.search([f"marker {i:02} fixture"]), {safe: {1: files[safe].strip()}})
                    read_specs = [call.args[0][-1] for call in git.call_args_list if call.args[0][4] == "show"]
                    self.assertEqual(read_specs, [f"{commit}:{safe}"])

    def test_duplicate_seed_is_catalogued_and_read_once(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        commit = init_repo(root, {"queue.py": "queue source\n", "other.py": "other source\n"})
        (root / "untracked.py").write_text("Not part of the baseline\n")
        with self.assertRaisesRegex(ValueError, "Source paths unavailable at baseline: untracked.py"):
            Evidence(root, commit, ["queue.py", "untracked.py"])
        evidence = Evidence(root, commit, ["queue.py", "queue.py"])
        self.assertEqual(evidence.seeds, ["queue.py"])
        self.assertEqual(evidence.catalog("").splitlines(), ["queue.py", "other.py"])
        with patch("evidence.subprocess.run", wraps=subprocess.run) as git:
            self.assertEqual(evidence.search([]), {"queue.py": {1: "queue source"}})
            self.assertEqual([call.args[0][-1] for call in git.call_args_list if call.args[0][4] == "show"],
                             [f"{commit}:queue.py"])

    def test_catalog_promotes_seeds_and_camel_case_matches_with_bounded_ranked_paths(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        neutral = [f"file{i:03}.txt" for i in range(125)]
        seed, match = "src/zzzz-low-ranked-fixture.txt", "src/QueueHandler.py"
        commit = init_repo(root, dict.fromkeys([*reversed(neutral), "z.py", seed, match], "fixture\n"))
        evidence = Evidence(root, commit, [seed])
        self.assertEqual(evidence.catalog("QUEUE handler").splitlines(), [seed, match, "z.py", *neutral[:118]])

    def test_search_deduplicates_and_bounds_literal_git_terms(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        commit = init_repo(root, {"queue.py": "queue source\n"})
        evidence = Evidence(root, commit, [])
        terms = ["  queue ", "queue", "", "  ", "row\nrow", "row\rrow", "row\0row",
                 "item+*", "-literal", "delta", "echo", "foxtrot", "golf", "hotel", "india", "juliet"]
        with patch("evidence.subprocess.run", wraps=subprocess.run) as git:
            self.assertEqual(evidence.search(terms), {"queue.py": {1: "queue source"}})
        lookups = [call.args[0][4:] for call in git.call_args_list if call.args[0][4] == "grep"]
        self.assertEqual(lookups, [
            ["grep", "--no-color", "-a", "-l", "-z", "-F", "-i", "-e", term, commit, "--"]
            for term in ("queue", "item+*", "-literal", "delta", "echo", "foxtrot", "golf", "hotel")
        ])

    def test_search_prefers_full_path_basename_and_stem_to_content_only(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        files = {"src/full.py": "full-path candidate\n", "src/basename.py": "basename candidate\n",
                 "src/another.py": "stem candidate\n"}
        # More hits beat the earlier content-only path; path matches beat all content hits.
        files.update({f"{name}.txt": "SRC/FULL.PY BASENAME.PY ANOTHER\n" for name in "bcde"})
        files["a.txt"] = "ANOTHER\n"
        commit = init_repo(root, files)
        selected = Evidence(root, commit, []).search(["SRC/FULL.PY", "BASENAME.PY", "ANOTHER"])
        self.assertEqual(list(selected), ["src/full.py", "src/another.py", "src/basename.py",
                                          "b.txt", "c.txt", "d.txt", "e.txt"])

    def test_concurrent_lookups_share_exact_hits_and_misses_without_consuming_evidence(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        commit = init_repo(root, {"queue.py": "common token\n", "adapter.py": "other token\n"})
        evidence = Evidence(root, commit, [])
        batches = [[" common token ", "missing token"], ["common token", "other token", "missing token"]]
        distinct = Barrier(2, timeout=10)
        lookup = evidence._lookup

        def coordinated(term, allowed):
            if term != "common token":
                distinct.wait()
            return lookup(term, allowed)

        with patch.object(evidence, "_lookup", side_effect=coordinated), \
                patch.object(evidence, "git", wraps=evidence.git) as git, concurrent.futures.ThreadPoolExecutor() as pool:
            first, second = pool.map(evidence.search, batches)
            self.assertEqual(evidence.search(["missing token", "common token"]), first)
        terms = [call.args[8] for call in git.call_args_list if call.args[0] == "grep"]
        self.assertCountEqual(terms, ["common token", "other token", "missing token"])
        self.assertEqual(first, {"queue.py": {1: "common token"}})
        self.assertEqual(second, {**first, "adapter.py": {1: "other token"}})

    def test_file_qualified_literals_scope_anchors_and_keep_source_eligibility(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        padding = "# header\n" * 40
        commit = init_repo(root, {
            "src/queue.py": padding + "def reserve_item():\n",
            "other/queue.py": padding + "def reserve_item():\n",
            "config.py": "timeout = 3\n",
            "nested/config.py": "timeout = 5\n",
            "elsewhere.py": padding + "def reserve_item():\nrequest: ReserveItem\n",
            "withheld.py": 'password = "fixture-private-value"\n' + padding + "def reserve_item():\n",
            ".env": "def reserve_item():\n",
        })
        evidence = Evidence(root, commit, [])
        self.assertEqual(set(evidence.search(["src/queue.py: `def reserve_item`"])), {"src/queue.py"})
        self.assertEqual(evidence.search(["src/queue.py: def reserve_item"])["src/queue.py"][41],
                         "def reserve_item():")
        self.assertEqual(evidence.search(["src/queue.py: missing_literal"]), {})
        self.assertEqual(set(evidence.search(["queue.py: reserve_item"])), {"other/queue.py", "src/queue.py"})
        self.assertEqual(evidence.search(["config.py: timeout"]), {"config.py": {1: "timeout = 3"}})
        self.assertEqual(evidence.search(["withheld.py: reserve_item"]), {"withheld.py": {}})
        self.assertEqual(evidence.search([".env: reserve_item"]), {})
        self.assertEqual(set(evidence.search(["request: ReserveItem"])), {"elsewhere.py"})

    def test_blob_size_boundary_is_checked_before_reading(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        sizes = {"below.txt": 399_999, "at.txt": 400_000, "above.txt": 400_001}
        files = {path: "size marker\n" + ("x\n" * ((size - 12) // 2)) + ("x" if size % 2 else "")
                 for path, size in sizes.items()}
        commit = init_repo(root, files)
        for path, size in sizes.items():
            self.assertEqual(int(fixture_git(root, "cat-file", "-s", f"{commit}:{path}")), size)
        evidence = Evidence(root, commit, [])
        with patch("evidence.subprocess.run", wraps=subprocess.run) as git:
            selected = evidence.search(["size marker"])
        self.assertEqual({path: lines[1] for path, lines in selected.items()},
                         {"at.txt": "size marker", "below.txt": "size marker"})
        self.assertEqual([call.args[0][-1] for call in git.call_args_list if call.args[0][4] == "show"],
                         [f"{commit}:at.txt", f"{commit}:below.txt"])

    def test_single_character_hits_and_anchor_limit_bound_excerpt_windows(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        sparse = ["a"] * 100
        sparse[39], sparse[79] = "z", "later marker"
        many = ["x"] * 100
        for i in [*range(19, 49), 79]:
            many[i] = "anchor"
        commit = init_repo(root, {"sparse.txt": "\n".join(sparse), "many.txt": "\n".join(many)})
        evidence = Evidence(root, commit, [])
        self.assertEqual(list(evidence.search(["z"])["sparse.txt"]), list(range(1, 18)))
        self.assertEqual(list(evidence.search(["z", "later marker"])["sparse.txt"]),
                         [*range(1, 18), *range(70, 97)])
        self.assertEqual(list(evidence.search(["anchor"])["many.txt"]), list(range(1, 66)))

    def test_excerpt_overlap_and_per_file_total_and_file_count_budgets(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        overlap = ["x" * 90] * 40
        overlap[11] = overlap[17] = "overlap" + "x" * 83
        per_file = ["x" * 230] * 100
        per_file[10] = "per file" + "x" * 222
        per_file[16] = "x" * 240
        per_file[17] = "short"
        per_file[49:76] = ["short"] * 27
        per_file[59] = "per file"
        files = {"overlap.txt": "\n".join(overlap), "budget.txt": "\n".join(per_file)}
        files.update({f"total{i}.txt": "\n".join(["total" + "x" * 235] * lines)
                      for i, lines in enumerate((16, 16, 16, 3))})
        files.update({f"total{i}.txt": "total" for i in range(4, 8)})
        files.update({f"tiny{i}.txt": "tiny" for i in range(9)})
        commit = init_repo(root, files)
        evidence = Evidence(root, commit, [])
        # Overlap must not charge the same line twice. A line costing more than the remaining
        # file budget stops its window; the next anchor is skipped even though its lines are short.
        self.assertEqual(list(evidence.search(["overlap"])["overlap.txt"]), list(range(1, 35)))
        self.assertEqual(list(evidence.search(["per file"])["budget.txt"]), list(range(1, 17)))
        total = evidence.search(["total"])
        # Exactly 250 units left permits one more file. The short line drops it below the threshold.
        self.assertEqual([(path, list(lines)) for path, lines in total.items()],
                         [(f"total{i}.txt", list(range(1, length + 1)))
                          for i, length in enumerate((16, 16, 16, 3, 1))])
        self.assertEqual(list(evidence.search(["tiny"])), [f"tiny{i}.txt" for i in range(7)])

    def test_baseline_requires_repo_root_and_a_resolvable_commit_when_present(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        fixture_git(root, "init", "--quiet")
        unborn = Evidence(root, None, [])
        self.assertEqual((unborn.commit, unborn.paths, unborn.search(["source"])), ("", [], {}))
        init_repo(root, {"src/queue.py": "# queue\n"})
        with self.assertRaisesRegex(ValueError, "repository root"):
            Evidence(root / "src", None, [])
        with self.assertRaisesRegex(ValueError, "Cannot resolve baseline missing"):
            Evidence(root, "missing", [])
        fixture_git(root, "symbolic-ref", "HEAD", "refs/heads/unborn")
        with self.assertRaisesRegex(ValueError, "Cannot resolve baseline HEAD"):
            Evidence(root, None, [])

    def test_git_rejects_each_redirect_and_filters_other_git_variables(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        commit = init_repo(root, {"queue.py": "# queue\n"})
        for key in ("GIT_DIR", "GIT_WORK_TREE", "GIT_IMPLICIT_WORK_TREE", "GIT_COMMON_DIR",
                    "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES",
                    "GIT_NAMESPACE", "GIT_GRAFT_FILE", "GIT_SHALLOW_FILE"):
            with self.subTest(key=key), patch.dict(os.environ, {key: "fixture"}):
                with self.assertRaisesRegex(ValueError, f"inherited overrides: {key}$"):
                    Evidence(root, None, [])
        with patch.dict(os.environ, {"GIT_CONFIG_COUNT": "1"}), patch("evidence.subprocess.run", wraps=subprocess.run) as git:
            self.assertEqual(Evidence(root, None, []).commit, commit)
            for call in git.call_args_list:
                self.assertNotIn("GIT_CONFIG_COUNT", call.kwargs["env"])

    def test_cli_rejects_sensitive_requests_and_invalid_roles_before_workers_or_output(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            request = root / "request.md"
            data = root / "data"
            argv = ["run.py", "--repo", tmp, "--request", str(request)]
            marker = "fixture-only-quoted-marker"
            for requirement, flags, expected in [
                (f'Fix enqueue. PASSWORD="{marker}"', [], "contains a possible credential"),
                (json.dumps({"apiKey": marker}), [], "contains a possible credential"),
                (f"<settings><password>{marker}</password></settings>", [], "contains a possible credential"),
                (f'API-key = "{marker}"', [], "contains a possible credential"),
                (" \n", [], "--request is empty"),
                *(("Fix enqueue.", [f"--{role}", ref], "Use provider/model[#variant]")
                  for role in ("executor", "checker", "reviewer")
                  for ref in ("/m", "p/", "p/m#", "a b/model", "a/model id", "a/model#high effort", "a/model#high#other")),
            ]:
                request.write_text(requirement)
                errors = StringIO()
                with self.subTest(role=flags[0] if flags else expected), patch("sys.argv", argv + flags):
                    with patch.dict(os.environ, {"XDG_DATA_HOME": str(data)}), patch("run.OpenCode") as worker:
                        with redirect_stderr(errors), self.assertRaises(SystemExit) as stopped:
                            main()
                self.assertEqual(stopped.exception.code, 2)
                self.assertIn(expected, errors.getvalue())
                self.assertNotIn(marker, errors.getvalue())
                worker.assert_not_called()
                self.assertFalse(data.exists())

    def test_cli_writes_blocked_when_service_missing_and_refuses_output_inside_repo(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        repo = root / "repo"
        repo.mkdir()
        inside = repo / "data"
        link = root / "data-link"
        link.symlink_to(inside)
        request = root / "request.md"
        request.write_text("Add queue retries.")
        argv = ["run.py", "--repo", str(repo), "--request", str(request)]
        for data in (inside, link):
            with self.subTest(data=data), patch("sys.argv", argv):
                with patch.dict(os.environ, {"XDG_DATA_HOME": str(data)}), patch("run.OpenCode") as worker:
                    errors = StringIO()
                    with redirect_stderr(errors), self.assertRaises(SystemExit) as stopped:
                        main()
                    self.assertEqual(stopped.exception.code, 2)
                    self.assertIn("outside", errors.getvalue())
                    worker.assert_not_called()
                    self.assertFalse(inside.exists())
        with patch("sys.argv", argv), patch.dict(os.environ, {
                "XDG_DATA_HOME": str(root), "XDG_STATE_HOME": str(root / "empty-state")}):
            with redirect_stdout(StringIO()):
                self.assertEqual(main(), 1)
        output, = (root / "opencode/apana/plans/make-plan2").glob("run-*")
        result = json.loads((output / "result.json").read_text())
        self.assertEqual(result["status"], "BLOCKED")
        self.assertIn("service.json", result["error"])
        self.assertFalse((output / "plan.json").exists())

    def test_ambient_tracing_is_disabled_for_graph_and_parallel_investigations(self):
        for fails in (False, True):
            with self.subTest(fails=fails), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp).resolve()
                repo = root / "repo"
                repo.mkdir()
                init_repo(repo, {"queue.py": "# source marker\ndef enqueue(item):\n    append(item)\n"})
                request = root / "request.md"
                request.write_text("Reject duplicate queue submissions")

                def investigate(prompt):
                    self.assertIn("source marker", prompt)
                    self.assertFalse(tracing_is_enabled())
                    self.assertIsNone(get_tracing_context()["parent"])
                    return {"findings": ["Queue uses append"], "missing_source": []}

                worker = ScriptedWorker({
                    "split": {"investigations": [
                        {"question": "Trace enqueue", "references": ["enqueue"]},
                        {"question": "Check append", "references": ["append"]},
                    ]},
                    "investigate-1": investigate, "investigate-2": investigate,
                    "draft": "invalid" if fails else PLAN, "draft-retry": "invalid",
                    "consistency-1-1": {"findings": []}, "review-1-0": {"findings": []},
                })
                argv = ["run.py", "--repo", str(repo), "--request", str(request)]
                with patch("sys.argv", argv), patch.dict(os.environ, {"LANGSMITH_TRACING": "true", "XDG_DATA_HOME": tmp}):
                    with patch("run.OpenCode", return_value=worker), redirect_stdout(StringIO()):
                        with patch("langsmith.Client.create_run") as create, patch("langsmith.Client.update_run") as update:
                            parent = RunTree(name="ambient", run_type="chain")
                            with tracing_context(enabled=True, parent=parent):
                                self.assertEqual(main(), int(fails))
                                self.assertTrue(tracing_is_enabled())
                                self.assertIs(get_tracing_context()["parent"], parent)
                            create.assert_not_called()
                            update.assert_not_called()
                output, = (root / "opencode/apana/plans/make-plan2").glob("run-*")
                self.assertEqual((output / "plan.json").exists(), not fails)
                self.assertEqual(json.loads((output / "result.json").read_text())["status"],
                                 "BLOCKED" if fails else "APPROVE")

    def test_cli_plans_future_files_with_and_without_existing_source_hints(self):
        for has_existing in (False, True):
            with self.subTest(has_existing=has_existing), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp).resolve()
                repo = root / "repo"
                repo.mkdir()
                baseline = None
                hints = []
                if has_existing:
                    baseline = init_repo(repo, {"queue.py": "def enqueue(item): return item\n"})
                    hints = ["--source", "queue.py"]
                    init_repo(repo, {"queue.py": "def newer(item): return item\n"})
                    hints += ["--ref", baseline]
                request = root / "request.md"
                request.write_text("Add src/retry.py for queue retries.")
                plan = {
                    "summary": "Add the retry module.", "approach": "Put retries in the requested module.",
                    "network": "No network behavior specified.", "call_stacks": [], "open_decisions": [],
                    "file_changes": [{"path": "src/retry.py", "changes": [{
                        "requirement": "Add queue retry support.", "target": "retry module",
                        "change": "Provide an entry point for retrying queue operations.",
                        "expected_result": "Queue operations can be retried through the new module.",
                        "reason": "The request requires retry support.",
                        "evidence": {"requirement": "Add src/retry.py for queue retries."},
                    }]}],
                    "phases": [{"title": "Expose queue retries", "test_first": "Exercise retry of an operation.",
                                "then": "Add the retry entry point."}],
                    "verification": ["Invoke the retry entry point and verify that it retries the operation."],
                }
                worker = ScriptedWorker({
                    "split": {"investigations": [{"question": "Check existing code", "references": []}]},
                    "investigate-1": {"findings": ["Request confirms the new module"], "missing_source": []},
                    "draft": plan, "consistency-1-1": {"findings": []}, "review-1-0": {"findings": []},
                })
                argv = ["run.py", "--repo", str(repo), "--request", str(request), *hints]
                models = {"executor": {"providerID": "executor", "id": "family/model"},
                          "checker": {"providerID": "checker", "id": "checker", "variant": "low"},
                          "reviewer": {"providerID": "reviewer", "id": "reviewer", "variant": "max"}}
                if has_existing:
                    argv += ["--executor", "executor/family/model", "--checker", "checker/checker#low",
                             "--reviewer", "reviewer/reviewer#max"]
                else:
                    models = {**MODELS, "checker": MODELS["executor"]}
                data = root / "data"
                with patch("sys.argv", argv), patch.dict(os.environ, {"XDG_DATA_HOME": str(data)}):
                    with patch("run.OpenCode", return_value=worker), redirect_stdout(StringIO()):
                        self.assertEqual(main(), 0)
                    with patch("sys.argv", [*argv, "--source", "src/retry.py"]):
                        with self.assertRaisesRegex(ValueError, "Source paths unavailable"):
                            main()
                output, = (data / "opencode/apana/plans/make-plan2").glob("run-*")
                result = json.loads((output / "result.json").read_text())
                self.assertEqual(result["status"], "APPROVE")
                self.assertEqual(result["baseline"], baseline)
                self.assertEqual(result["version"], 1)
                self.assertEqual(json.loads((output / "plan.json").read_text()), plan)
                saved = (output / "evidence.md").read_text()
                self.assertIn("def enqueue(item)" if has_existing else "New project; no commit", saved)
                self.assertNotIn("def newer(item)", saved)
                self.assertEqual(result["models"], models)
                for role, _, _, model, _ in worker.calls:
                    model_role = "checker" if role.startswith("consistency") else "reviewer" if role.startswith("review") else "executor"
                    self.assertEqual(model, models[model_role])
                for case, evidence in {
                    "missing-path": {"explanation": "Absent path.", "source": [{"path": "missing.py", "line": 1}]},
                    "missing-line": {"explanation": "Absent line.", "source": [{"path": "queue.py", "line": 2}]},
                    "invented-requirement": {"requirement": "The missing file missing.py:1 requires retries."},
                    "unfenced-code": plan["file_changes"][0]["changes"][0]["evidence"],
                }.items():
                    with self.subTest(case=case):
                        invalid = copy.deepcopy(plan)
                        invalid["file_changes"][0]["changes"][0]["evidence"] = evidence
                        if case == "unfenced-code":
                            invalid["phases"][0]["then"] = "return queue.enqueue(item);"
                        blocked = ScriptedWorker({**worker.replies, "draft": invalid, "draft-retry": invalid})
                        blocked_data = root / f"invalid-{case}"
                        with patch("sys.argv", argv), patch.dict(os.environ, {"XDG_DATA_HOME": str(blocked_data)}):
                            with patch("run.OpenCode", return_value=blocked), redirect_stdout(StringIO()):
                                self.assertEqual(main(), 1)
                        failed, = (blocked_data / "opencode/apana/plans/make-plan2").glob("run-*")
                        self.assertFalse((failed / "plan.json").exists())
                        self.assertEqual(json.loads((failed / "result.json").read_text())["status"], "BLOCKED")
                        self.assertEqual([call[0] for call in blocked.calls][-2:], ["draft", "draft-retry"])

    def test_investigations_join_and_one_remediation_is_rechecked(self):
        second_finding = {**FINDING, "issue": "Missing successful enqueue case", "fix": "Check a new item succeeds."}
        verification = [REVISED_VERIFICATION, second_finding["fix"]]
        second_resolution = {**RESOLVED, "id": 2, "action": second_finding["fix"],
                             "proof": {"path": ["verification"], "before": PLAN["verification"], "after": verification}}
        resolutions = [RESOLVED, second_resolution]
        revised = {**PLAN, "verification": verification}

        def verify_draft(prompt):
            self.assertIn("Independent investigation complete", prompt)
            self.assertIn("Recovered append edge from src/storage.py:1", prompt)
            self.assertIn("1: def append(item): pass", prompt)
            return PLAN

        def verify_unchanged(prompt):
            self.assertIn(json_text(PLAN), prompt)
            self.assertIn('"question": "Which entry point?"', prompt)
            self.assertNotIn("Injected question", prompt)
            self.assertIn('"question": "Where is the test?"', prompt)
            return {"findings": [FINDING, second_finding]}

        def verify_final_review(prompt):
            self.assertIn(json_text(revised), prompt)
            self.assertIn("Prior recommendations and resolutions", prompt)
            self.assertIn(RESOLVED["action"], prompt)
            self.assertNotIn("Which entry point?", prompt)
            return {"findings": []}

        replies = {
            "split": {"investigations": [
                {"question": "Trace the API", "references": ["enqueue"]},
                {"question": "Trace verification", "references": ["test_enqueue"]},
            ]},
            "investigate-1": {"findings": ["The append edge is missing."],
                              "missing_source": [{"reference": str(i), "reason": "Too many references"}
                                                 for i in range(9)]},
            "investigate-1-retry": {"findings": ["The append edge is missing."],
                                     "missing_source": [{"reference": "storage.py", "reason": "Verify the edge"}]},
            "follow-up-1": {"findings": ["Recovered append edge from src/storage.py:1"], "missing_source": []},
            "investigate-2": {"findings": ["Independent investigation complete"], "missing_source": []},
            "draft": verify_draft,
            "consistency-1-1": '{"findings":[{"issue":"bad","evidence":"source","fix":"correct"}],"findings":[]}',
            "consistency-1-1-retry": {"findings": []},
            "review-1-0": {"questions": ["Which entry point?", "Where is the test?"]},
            "clarify-1-0": {"answers": [
                {"id": 2, "status": "UNVERIFIED", "answer": "No test found"},
                {"id": 1, "status": "ANSWERED", "answer": "enqueue", "evidence": "queue.py:2",
                 "question": "Injected question"},
            ]},
            "review-1-1": verify_unchanged,
            "remediate": {"plan": PLAN, "resolutions": resolutions},
            "remediate-retry": {"plan": revised, "resolutions": resolutions},
            "review-2-0": verify_final_review,
        }
        worker = ScriptedWorker(replies)
        with tempfile.TemporaryDirectory() as tmp, tempfile.TemporaryDirectory() as out:
            root = Path(tmp).resolve()
            baseline = init_repo(root, {"queue.py": "# queue\ndef enqueue(item):\n    append(item)\n",
                                        "src/storage.py": "def append(item): pass\n",
                                        "test_queue.py": "def test_enqueue(): pass\n"})
            graph = build_graph("Reject duplicate queue submissions", Evidence(root, baseline, []),
                                Path(out), worker, MODELS)
            state = self.invoke_graph(graph)

        roles = [call[0] for call in worker.calls]
        self.assertEqual(roles[-3:], ["remediate", "remediate-retry", "review-2-0"])
        self.assertEqual(roles.count("remediate"), 1)
        self.assertEqual(roles.count("draft"), 1)
        self.assertLess(roles.index("investigate-2"), roles.index("draft"))
        self.assertLess(roles.index("follow-up-1"), roles.index("draft"))
        sessions = {role: (supplied, used) for role, supplied, used, _, _ in worker.calls}
        for retry, original in [("investigate-1-retry", "investigate-1"),
                                ("consistency-1-1-retry", "consistency-1-1"), ("review-1-1", "review-1-0")]:
            self.assertEqual(sessions[retry][0], sessions[original][1])
        for role in ("clarify-1-0", "remediate", "remediate-retry"):
            self.assertEqual(sessions[role][0], sessions["draft"][1])
        self.assertIsNone(sessions["review-2-0"][0])
        self.assertEqual(state["verdict"], "APPROVE")
        self.assertEqual(state["version"], 2)
        self.assertEqual(state["findings"], [])
        self.assertEqual(state["plan"], revised)
        self.assertIn(second_resolution["action"], worker.calls[-1][-1])
        for role, _, _, model, _ in worker.calls:
            expected = role.split("-")[0]
            expected = {"review": "reviewer", "consistency": "checker"}.get(expected, "executor")
            self.assertEqual(model, MODELS[expected], role)

    def test_cli_retains_an_approved_plan_and_exits_nonzero_on_archive_error(self):
        root, source = self.queue_fixture()
        worker = ScriptedWorker(self.queue_replies({}))
        error = "ses_draft: archive status was not confirmed"
        with patch.object(worker, "close", return_value=[error]) as close:
            status, out, result = self.run_queue_cli(root, source, worker)
        close.assert_called_once_with()
        self.assertEqual(status, 1)
        self.assertEqual(result["status"], "APPROVE")
        self.assertEqual(result["archive_errors"], [error])
        self.assertEqual(result["plan"], "plan.json")
        self.assertEqual(json.loads((out / result["plan"]).read_text()), PLAN)

    def test_cli_keeps_the_valid_draft_when_the_checker_fails(self):
        root, source = self.queue_fixture()

        def fail(_):
            raise RuntimeError("fixture checker unavailable")

        worker = ScriptedWorker(self.queue_replies({"consistency-1-1": fail}))
        status, out, result = self.run_queue_cli(root, source, worker)
        self.assertEqual(status, 0)
        self.assertEqual((result["status"], result["version"], result["review_complete"]), ("REVISE", 1, False))
        self.assertEqual(result["error"], "fixture checker unavailable")
        self.assertEqual(result["findings"], [])
        self.assertEqual(result["remediation"], [])
        self.assertEqual(json.loads((out / result["plan"]).read_text()), PLAN)
        self.assertEqual([call[0] for call in worker.calls], ["split", "investigate-1", "draft", "consistency-1-1"])

    def test_cli_keeps_the_reviewed_plan_when_remediation_proof_path_is_invalid(self):
        root, source = self.queue_fixture()
        revised = {**PLAN, "verification": [REVISED_VERIFICATION]}
        invalid = {**RESOLVED, "proof": {**RESOLVED["proof"], "path": ["verification", 1]}}
        rejected = {"plan": revised, "resolutions": [invalid]}
        worker = ScriptedWorker(self.queue_replies({
            "review-1-0": {"findings": [FINDING]}, "remediate": rejected, "remediate-retry": rejected,
        }))
        status, out, result = self.run_queue_cli(root, source, worker)
        self.assertEqual(status, 0)
        self.assertEqual((result["status"], result["version"]), ("REVISE", 1))
        self.assertNotIn("review_complete", result)
        self.assertEqual(result["error"],
                         "remediate failed response validation: RESOLVED proof path must identify an existing plan element")
        self.assertEqual(result["findings"], [FINDING])
        self.assertEqual(result["remediation"], [])
        self.assertEqual(json.loads((out / result["plan"]).read_text()), PLAN)
        self.assertEqual([call[0] for call in worker.calls][-3:], ["review-1-0", "remediate", "remediate-retry"])

    def test_cli_reports_both_errors_when_the_review_fails_and_the_plan_cannot_be_published(self):
        root, source = self.queue_fixture()
        invalid = {"status": "APPROVE"}
        worker = ScriptedWorker(self.queue_replies({"review-1-0": invalid, "review-1-0-retry": invalid}))
        replace = Path.replace

        def fail_plan_publish(path, target):
            if target.name == "plan.json":
                raise OSError("fixture: cannot replace plan.json")
            return replace(path, target)

        with patch.object(Path, "replace", fail_plan_publish):
            status, out, result = self.run_queue_cli(root, source, worker)
        self.assertEqual((status, result["status"]), (1, "BLOCKED"))
        self.assertEqual(result["error"], "review-1-0 failed response validation: Return only findings")
        self.assertEqual(result["publication_error"], "fixture: cannot replace plan.json")
        self.assertNotIn("plan", result)
        self.assertFalse((out / "plan.json").exists())

    def test_cli_keeps_the_latest_validated_correction_or_remediation_when_review_cannot_finish(self):
        corrected = {**PLAN, "network": "Enqueue does not use a network connection."}
        revised = {**corrected, "verification": [REVISED_VERIFICATION]}
        valid_correction = {"consistency-1-1": {"findings": [FINDING]}, "correct-1-1": corrected}
        invalid_answers = {"answers": []}
        for expected, overrides, version, ledger, failed_stage in (
            (corrected, {"review-1-0": {"status": "APPROVE"}, "review-1-0-retry": {"status": "APPROVE"}},
             1, [], "review-1-0"),
            (revised, {"review-1-0": {"findings": [FINDING]}, "remediate": {"plan": revised, "resolutions": [RESOLVED]},
                       "review-2-0": {"questions": ["Where is the public rejection result specified?"]},
                       "clarify-2-0": invalid_answers, "clarify-2-0-retry": invalid_answers},
             2, [{"finding": FINDING, "resolution": RESOLVED}], "clarify-2-0"),
        ):
            with self.subTest(failed_stage=failed_stage):
                root, source = self.queue_fixture()
                worker = ScriptedWorker(self.queue_replies({**valid_correction, **overrides}))
                status, out, result = self.run_queue_cli(root, source, worker)
                self.assertEqual(status, 0)
                self.assertEqual((result["status"], result["version"], result["review_complete"]),
                                 ("REVISE", version, False))
                self.assertIn(f"{failed_stage} failed response validation", result["error"])
                self.assertEqual(result["findings"], [])
                self.assertEqual(result["remediation"], ledger)
                self.assertEqual(json.loads((out / result["plan"]).read_text()), expected)
                self.assertEqual([call[0] for call in worker.calls][-2:], [failed_stage, f"{failed_stage}-retry"])

    def test_cli_does_not_deliver_a_valid_draft_when_cancelled_after_drafting(self):
        root, source = self.queue_fixture()

        def cancel(_):
            raise KeyboardInterrupt

        worker = ScriptedWorker(self.queue_replies({"review-1-0": cancel}))
        with self.assertRaises(KeyboardInterrupt):
            self.run_queue_cli(root, source, worker)
        out, = (root / "opencode/apana/plans/make-plan2").glob("run-*")
        result = json.loads((out / "result.json").read_text())
        self.assertEqual(result["status"], "BLOCKED")
        self.assertNotIn("plan", result)
        self.assertFalse((out / "plan.json").exists())

    def test_cli_finishes_on_third_independent_review(self):
        revised = {**PLAN, "verification": [REVISED_VERIFICATION]}
        second = {**FINDING, "issue": "Missing successful enqueue case", "fix": "Check a new item succeeds."}
        final = {**revised, "verification": [REVISED_VERIFICATION, second["fix"]]}
        second_resolution = {**RESOLVED, "action": second["fix"], "proof": {
            "path": ["verification"], "before": revised["verification"], "after": final["verification"],
        }}
        third = {**FINDING, "issue": "Missing queue contents check", "fix": "Check the actual queued value."}
        for findings in ([], [third]):
            with self.subTest(findings=findings):
                root, source = self.queue_fixture()
                worker = ScriptedWorker(self.queue_replies({
                    "review-1-0": {"questions": ["Where is the queue entry point?"]},
                    "clarify-1-0": {"answers": [
                        {"id": 1, "status": "ANSWERED", "answer": "It is enqueue.", "evidence": "queue.py:2"},
                    ]},
                    "review-1-1": {"findings": [FINDING]},
                    "remediate": {"plan": revised, "resolutions": [RESOLVED]},
                    "review-2-0": {"findings": [second]},
                    "remediate-2": {"plan": final, "resolutions": [second_resolution]},
                    "review-3-0": {"findings": findings},
                }))
                status, out, result = self.run_queue_cli(root, source, worker)
                self.assertEqual(status, 0, result.get("error"))
                self.assertEqual(result["status"], "REVISE" if findings else "APPROVE")
                self.assertEqual(result["version"], 3)
                self.assertEqual(result["findings"], findings)
                self.assertEqual(result["remediation"], [
                    {"finding": FINDING, "resolution": RESOLVED}, {"finding": second, "resolution": second_resolution},
                ])
                self.assertEqual(json.loads((out / result["plan"]).read_text()), final)
                roles = {call[0]: call for call in worker.calls}
                self.assertEqual([role for role in roles if role.startswith(("review-", "remediate"))], [
                    "review-1-0", "review-1-1", "remediate", "review-2-0", "remediate-2", "review-3-0",
                ])
                self.assertEqual(roles["review-1-1"][1], roles["review-1-0"][2])
                self.assertTrue(all(roles[f"review-{version}-0"][1] is None for version in (1, 2, 3)))

    def test_language_decision_requires_exact_object_and_boolean_true(self):
        root, source = self.queue_fixture()
        for invalid in ({"english": True, "extra": False}, {}, {"english": 1}, {"english": "true"}):
            with self.subTest(invalid=invalid), tempfile.TemporaryDirectory(dir=root) as out:
                replies = self.queue_replies({"english-split": invalid, "english-split-retry": invalid})
                worker = ScriptedWorker({**replies, "split-retry": replies["split"]})
                with self.assertRaises(ValueError):
                    self.invoke_graph(build_graph("Reject duplicate queue submissions", source, Path(out), worker, MODELS))
                split, retry = worker.calls
                self.assertEqual(split[:2], ("split", None))
                self.assertEqual(retry[:3], ("split-retry", split[2], split[2]))
                self.assertIn("Generated prose must be verified as English", retry[-1])
                self.assertEqual([call[0] for call in worker.language_calls], ["english-split", "english-split-retry"])

    def test_split_retries_invalid_group_and_reference_counts_before_fanout(self):
        root, source = self.queue_fixture()
        group = {"question": "Trace enqueue", "references": ["queue.py"] * 8}
        report = {"findings": ["Queue uses append"], "missing_source": []}
        for bad, count, why in (([], 1, "investigations must contain"), ([group] * 6, 5, "at most five"),
                                ([{**group, "references": ["queue.py"] * 9}], 5, "at most eight")):
            with self.subTest(why=why), tempfile.TemporaryDirectory(dir=root) as out:
                assignments = [group] + [{**group, "references": []}] * (count - 1)
                worker = ScriptedWorker(self.queue_replies({
                    "split": {"investigations": bad},
                    "split-retry": {"investigations": assignments},
                    **{f"investigate-{i}": report for i in range(1, count + 1)},
                }))
                graph = build_graph("Reject duplicate queue submissions", source, Path(out), worker, MODELS)
                self.assertEqual(self.invoke_graph(graph)["verdict"], "APPROVE")
                split, retry = worker.calls[:2]
                self.assertEqual(retry[:3], ("split-retry", split[2], split[2]))
                self.assertIn(why, retry[-1])
                self.assertCountEqual([call[0] for call in worker.calls[2:] if call[0].startswith("investigate-")],
                                      [f"investigate-{i}" for i in range(1, count + 1)])

    def test_draft_orders_reports_paths_and_lines_despite_out_of_order_investigation(self):
        root, _ = self.queue_fixture()
        source = Mock(spec=Evidence, commit="fixture")
        source.catalog.return_value = ""
        planned_reports = {
            "first": {"findings": ["First investigation"], "missing_source": []},
            "second": {"findings": ["Second investigation"], "missing_source": []},
            "earlier": {"findings": ["Already collected investigation"], "missing_source": []},
        }
        source.search.side_effect = lambda refs: {
            "first": {"z.py": {9: "last file"}, "queue.py": {3: "append(item)", 2: "def enqueue(item):"}},
            "second": {"queue.py": {1: "queue header"}, "a.py": {1: "first file"}},
        }[refs[0]]
        second_finished = Event()

        def finish_first(_):
            self.assertTrue(second_finished.wait(10), "the second investigation never produced its graph update")
            return planned_reports["first"]

        worker = ScriptedWorker(self.queue_replies({
            "split": {"investigations": [{"question": name, "references": [name]} for name in ("first", "second")]},
            "investigate-1": finish_first, "investigate-2": planned_reports["second"],
        }))
        graph = build_graph("Reject duplicate queue submissions", source, root, worker, MODELS)
        # A pre-collected higher-numbered report ensures the draft receives unsorted reducer input
        # even when LangGraph itself reduces parallel results in scheduling order.
        starting_state = {"reviewer": None, "answers": [], "exchanges": 0, "reports": [
            {"number": 3, "report": planned_reports["earlier"], "source": {"a.py": {4: "already collected"}}},
        ]}
        completed = []
        with tracing_context(enabled=False, parent=False):
            for update in graph.stream(starting_state, stream_mode="updates"):
                if "investigate" in update:
                    number = update["investigate"]["reports"][0]["number"]
                    completed.append(number)
                    if number == 2:
                        second_finished.set()
        self.assertEqual(completed, [2, 1])
        draft = next(call[-1] for call in worker.calls if call[0] == "draft")
        evidence = ("### a.py\n1: first file\n4: already collected\n\n"
                    "### queue.py\n1: queue header\n2: def enqueue(item):\n3: append(item)\n\n### z.py\n9: last file")
        self.assertEqual(draft.split("## Investigation reports\n")[0].split("## Source\n")[1].strip(), evidence)
        self.assertEqual(json.loads(draft.split("## Investigation reports\n")[1]),
                         [planned_reports[name] for name in ("first", "second", "earlier")])
        self.assertTrue((root / "evidence.md").read_text().endswith(evidence))

    def test_extra_source_lookup_and_followup_require_new_numbered_lines(self):
        root, _ = self.queue_fixture()
        for additional in (None, {"queue.py": dict(EVIDENCE["queue.py"])}, {"new.py": {}},
                           {"queue.py": {**EVIDENCE["queue.py"], 4: "    return result"}}):
            with self.subTest(additional=additional), tempfile.TemporaryDirectory(dir=root) as out:
                source = Mock(spec=Evidence, commit="fixture")
                source.catalog.return_value = "queue.py"
                source.search.side_effect = [EVIDENCE] if additional is None else [EVIDENCE, additional]
                missing = [] if additional is None else [{"reference": "return", "reason": "Find the result"}]
                worker = ScriptedWorker(self.queue_replies({
                    "investigate-1": {"findings": ["Queue uses append"], "missing_source": missing},
                    "follow-up-1": {"findings": ["A returned result appears on line four."], "missing_source": []},
                }))
                graph = build_graph("Reject duplicate queue submissions", source, Path(out), worker, MODELS)
                state = self.invoke_graph(graph)
                self.assertEqual([call.args[0] for call in source.search.call_args_list],
                                 [["enqueue"]] if additional is None else [["enqueue"], ["return"]])
                followups = [call[-1] for call in worker.calls if call[0] == "follow-up-1"]
                if additional and 4 in additional.get("queue.py", {}):
                    self.assertEqual(len(followups), 1)
                    self.assertEqual(followups[0].split("## Additional source\n")[1],
                                     "### queue.py\n4:     return result")
                    self.assertEqual(state["evidence"], additional)
                else:
                    self.assertEqual(followups, [])
                    self.assertEqual(state["evidence"], {**EVIDENCE, **(additional or {})})
                    if missing:
                        draft = next(call[-1] for call in worker.calls if call[0] == "draft")
                        self.assertIn('"missing_source": [', draft)
                        self.assertIn('"reason": "Find the result"', draft)

    def test_investigates_successive_file_batches_until_evidence_is_sufficient(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        baseline = init_repo(root, {
            "queue.py": "# queue\ndef enqueue(item):\n    append(item)\n",
            "storage.py": "def append(item):\n    adapter.send(item)\n",
            "adapter.py": "# adapter\ndef send(item):\n    pass\n",
        })
        source = Evidence(root, baseline, [])
        worker = ScriptedWorker(self.queue_replies({
            "investigate-1": {"findings": ["Queue uses append."],
                              "missing_source": [{"reference": "storage.py", "reason": "Trace append."}]},
            "follow-up-1": {"findings": ["Append calls the adapter."],
                            "missing_source": [{"reference": "adapter.py", "reason": "Trace send."}]},
            "follow-up-1-2": {"findings": ["Verified the final send operation."], "missing_source": []},
        }))
        graph = build_graph("Reject duplicate queue submissions", source, root, worker, MODELS)
        state = self.invoke_graph(graph)
        calls = {call[0]: call[-1] for call in worker.calls}
        self.assertNotIn("### adapter.py", calls["investigate-1"])
        self.assertNotIn("### adapter.py", calls["follow-up-1"])
        self.assertIn("### storage.py", calls["follow-up-1"])
        self.assertIn("### adapter.py", calls["follow-up-1-2"].split("## Additional source\n")[1])
        self.assertEqual(set(state["evidence"]), {"queue.py", "storage.py", "adapter.py"})
        draft = next(call[-1] for call in worker.calls if call[0] == "draft")
        self.assertIn("Verified the final send operation.", draft)
        self.assertIn("2: def send(item):", draft)

    def test_followup_sends_delta_and_retries_with_complete_evidence(self):
        root, _ = self.queue_fixture()
        source = Mock(spec=Evidence, commit="fixture")
        source.catalog.return_value = "queue.py"
        source.search.side_effect = [
            {**EVIDENCE, "withheld.py": {}},
            {**EVIDENCE, "withheld.py": {}, "late.py": {}, "adapter.py": {2: "new source"}},
            {"withheld.py": {}, "late.py": {}, "adapter.py": {2: "new source"}},
        ]
        gap = {"reference": "adapter.py: unknown", "reason": "The contract is still missing"}
        worker = ScriptedWorker(self.queue_replies({
            "investigate-1": {"findings": ["Queue uses append."], "missing_source": [gap]},
            "follow-up-1": "invalid JSON",
            "follow-up-1-retry": {"findings": ["Found the adapter."], "missing_source": [gap]},
        }))
        state = self.invoke_graph(build_graph("Reject duplicate queue submissions", source, root, worker, MODELS))
        calls = {call[0]: call for call in worker.calls}
        first = calls["investigate-1"]
        followup = calls["follow-up-1"]
        retry = calls["follow-up-1-retry"]
        self.assertEqual(first[2], followup[1])
        self.assertEqual(followup[2], retry[1])
        self.assertNotIn("### queue.py", followup[-1])
        self.assertNotIn("### withheld.py", followup[-1])
        self.assertIn("### late.py\nWithheld:", followup[-1])
        self.assertIn("### adapter.py\n2: new source", followup[-1])
        for prompt in (worker.replays["follow-up-1"], retry[-1]):
            self.assertIn("### queue.py", prompt)
            self.assertIn("### withheld.py\nWithheld:", prompt)
            self.assertIn("### late.py\nWithheld:", prompt)
            self.assertIn("### adapter.py\n2: new source", prompt)
        self.assertEqual(state["reports"][0]["report"]["missing_source"], [gap])
        self.assertNotIn("follow-up-1-2", calls)
        self.assertEqual([call[0] for call in worker.language_calls], ["english-split"])

    def test_consistency_corrects_once_and_leaves_the_verdict_to_review(self):
        root, source = self.queue_fixture()
        corrected = {**PLAN, "verification": [REVISED_VERIFICATION]}
        finding = FINDING
        worker = ScriptedWorker(self.queue_replies({
            "consistency-1-1": {"findings": [finding]}, "correct-1-1": corrected,
        }))
        status, out, result = self.run_queue_cli(root, source, worker)
        check, correct, review = worker.calls[3:]
        self.assertEqual([call[0] for call in (check, correct, review)],
                         ["consistency-1-1", "correct-1-1", "review-1-0"])
        self.assertIn(json_text(PLAN), check[-1])
        self.assertIn(json_text([finding]), correct[-1])
        self.assertNotIn("## Source", correct[-1])
        self.assertIn("## Source\n### queue.py", worker.replays["correct-1-1"])
        self.assertIn("## Source\n### queue.py", review[-1])
        self.assertIn("before correction", review[-1])
        self.assertIn(json_text(corrected), review[-1])
        self.assertEqual((status, result["status"]), (0, "APPROVE"))
        self.assertEqual(json.loads((out / result["plan"]).read_text()), corrected)
        language = {call[0]: call[-1] for call in worker.language_calls}
        self.assertEqual(set(language), {"english-split", "english-consistency-1-1", "english-correct-1-1"})
        self.assertEqual(json.loads(language["english-correct-1-1"].split("## Response to check\n")[1]),
                         corrected)

    def test_changed_plan_prose_is_checked_and_negative_verdict_is_not_cached(self):
        root, _ = self.queue_fixture()
        source = Mock(spec=Evidence, commit="fixture")
        source.catalog.return_value = "queue.py"
        source.search.return_value = EVIDENCE
        candidate = {**PLAN, "verification": ["Verificați rezultatul."]}
        worker = ScriptedWorker(self.queue_replies({
            "consistency-1-1": {"findings": [FINDING]},
            "correct-1-1": candidate, "correct-1-1-retry": candidate,
            "english-correct-1-1": {"english": False}, "english-correct-1-1-retry": {"english": False},
        }))
        with self.assertRaisesRegex(ValueError, "Generated prose must be verified as English"):
            self.invoke_graph(build_graph("Reject duplicate queue submissions", source, root, worker, MODELS))
        checked = [call for call in worker.language_calls if call[0].startswith("english-correct")]
        self.assertEqual([call[3] for call in checked], [MODELS["checker"], MODELS["checker"]])
        for call in checked:
            self.assertEqual(json.loads(call[-1].split("## Response to check\n")[1]),
                             candidate)

    def test_consistency_and_review_reject_invalid_confidence_and_status(self):
        root, source = self.queue_fixture()
        corrected = {**PLAN, "verification": [REVISED_VERIFICATION]}
        finding = FINDING
        missing = {key: value for key, value in finding.items() if key != "confidence"}
        invalid = [missing, *({**finding, "confidence": value} for value in (99, 100.0, "100", True)),
                   {**finding, "status": "APPROVE"}]
        for stage, item in itertools.product(("consistency-1-1", "review-1-0"), invalid):
            with self.subTest(stage=stage, item=item), tempfile.TemporaryDirectory(dir=root) as out:
                worker = ScriptedWorker(self.queue_replies({
                    stage: {"findings": [item, finding]}, f"{stage}-retry": {"findings": [finding]},
                    "correct-1-1": corrected,
                    "remediate": {"plan": corrected, "resolutions": [RESOLVED]},
                    "review-2-0": {"findings": []},
                }))
                graph = build_graph("Reject duplicate queue submissions", source, Path(out), worker, MODELS)
                self.assertEqual(self.invoke_graph(graph)["plan"], corrected)
                calls = {call[0]: call for call in worker.calls}
                check, retry = calls[stage], calls[f"{stage}-retry"]
                self.assertEqual(check[2], retry[1])
                self.assertIn("integer confidence 100", retry[-1])
                next_stage = "correct-1-1" if stage == "consistency-1-1" else "remediate"
                self.assertIn(json_text([finding]), calls[next_stage][-1])

    def test_unchanged_consistency_candidate_still_goes_to_independent_review(self):
        root, source = self.queue_fixture()
        finding = FINDING
        worker = ScriptedWorker(self.queue_replies({
            "consistency-1-1": {"findings": [finding]}, "correct-1-1": PLAN,
            "review-1-0": {"findings": [FINDING]},
            "remediate": {"plan": {**PLAN, "verification": [REVISED_VERIFICATION]}, "resolutions": [RESOLVED]},
            "review-2-0": {"findings": []},
        }))
        status, _, result = self.run_queue_cli(root, source, worker)
        self.assertEqual((status, result["status"]), (0, "APPROVE"))
        self.assertEqual([call[0] for call in worker.calls[3:]],
                         ["consistency-1-1", "correct-1-1", "review-1-0", "remediate", "review-2-0"])
        self.assertIn(json_text([finding]), worker.calls[-3][-1])
        self.assertNotIn("## Consistency findings", worker.calls[-1][-1])

    def test_review_retries_mixed_envelope_and_requires_findings_after_two_exchanges(self):
        root, source = self.queue_fixture()
        answer = {"answers": [{"id": 1, "status": "UNVERIFIED", "answer": "No supporting source."}]}
        worker = ScriptedWorker(self.queue_replies({
            "review-1-0": {"questions": ["Where is the entry point?"], "findings": []},
            "review-1-0-retry": {"questions": ["Where is the entry point?"]}, "clarify-1-0": answer,
            "review-1-1": {"questions": ["Where is the test?"]}, "clarify-1-1": answer,
            "review-1-2": {"questions": ["Is another exchange allowed?"]}, "review-1-2-retry": {"findings": []},
        }))
        graph = build_graph("Reject duplicate queue submissions", source, root, worker, MODELS)
        self.assertEqual(self.invoke_graph(graph)["verdict"], "APPROVE")
        rounds = worker.calls[4:]
        self.assertEqual([call[0] for call in rounds], [
            "review-1-0", "review-1-0-retry", "clarify-1-0", "review-1-1",
            "clarify-1-1", "review-1-2", "review-1-2-retry",
        ])
        for i in (1, 6):
            self.assertIn("The response did not pass validation: Return only findings", rounds[i][-1])
            self.assertEqual(rounds[i][1], rounds[0][2])
        self.assertIn("Return findings now; clarification is complete", rounds[-1][-1])

    def test_clarification_status_and_evidence_are_validated_independently(self):
        root, source = self.queue_fixture()
        for invalid in ({"status": "ANSWERED"}, {"status": "ANSWERED", "evidence": " "},
                        {"status": "OTHER", "evidence": "queue.py:2"}):
            with self.subTest(invalid=invalid), tempfile.TemporaryDirectory(dir=root) as out:
                supported = {"id": 1, "status": "ANSWERED", "answer": "enqueue", "evidence": "queue.py:2"}
                broken = {**invalid, "id": 1, "answer": "enqueue"}
                worker = ScriptedWorker(self.queue_replies({
                    "review-1-0": {"questions": ["Which entry point?"]}, "review-1-1": {"findings": []},
                    "clarify-1-0": {"answers": [broken]}, "clarify-1-0-retry": {"answers": [supported]},
                }))
                graph = build_graph("Reject duplicate queue submissions", source, Path(out), worker, MODELS)
                state = self.invoke_graph(graph)
                self.assertEqual(state["answers"], [{**supported, "question": "Which entry point?"}])
                ask, retry, review = worker.calls[-3:]
                self.assertEqual((ask[0], retry[0], review[0]), ("clarify-1-0", "clarify-1-0-retry", "review-1-1"))
                self.assertEqual(ask[2], retry[1])
                self.assertIn("Use ANSWERED with evidence or UNVERIFIED", retry[-1])

    def test_answer_and_resolution_id_sets_must_be_exact_before_accepting_reordered_entries(self):
        root, source = self.queue_fixture()
        questions = ["Which entry point?", "Which test?"]
        second = {**FINDING, "issue": "Missing success evidence"}
        revised = {**PLAN, "verification": [REVISED_VERIFICATION]}
        cases = ([1], [1, 1], [1, 2, 2], [0, 2], [1, 3], [1.0, 2], [True, 2])
        for role, key in (("clarify-1-0", "answers"), ("remediate", "resolutions")):
            for ids in cases:
                with self.subTest(role=role, ids=ids), tempfile.TemporaryDirectory(dir=root) as out:
                    def response(values):
                        if role == "clarify-1-0":
                            return {key: [{"id": value, "status": "UNVERIFIED", "answer": "Not established."}
                                          for value in values]}
                        return {"plan": revised, key: [
                            {**RESOLVED, "id": value, "status": "DISAGREED"} for value in values
                        ]}

                    onward = ({"review-1-0": {"questions": questions}, "review-1-1": {"findings": []}}
                              if role == "clarify-1-0" else {
                                  "review-1-0": {"findings": [FINDING, second]},
                                  "review-2-0": {"findings": []},
                              })
                    worker = ScriptedWorker(self.queue_replies({
                        **onward, role: response(ids), f"{role}-retry": response([2, 1]),
                    }))
                    graph = build_graph("Reject duplicate queue submissions", source, Path(out), worker, MODELS)
                    state = self.invoke_graph(graph)
                    self.assertEqual(state["verdict"], "APPROVE")
                    calls = {call[0]: call for call in worker.calls}
                    self.assertEqual(calls[role][2], calls[f"{role}-retry"][1])
                    self.assertIn("Return one entry for each ID from 1 to 2", calls[f"{role}-retry"][-1])
                    if key == "answers":
                        self.assertEqual([item["question"] for item in state[key]], list(reversed(questions)))
                    else:
                        self.assertEqual([(entry["resolution"]["id"], entry["finding"]) for entry in state["remediation"]],
                                         [(1, FINDING), (2, second)])

    def test_remediation_retries_invalid_status_and_plan_before_second_review(self):
        root, source = self.queue_fixture()
        revised = {**PLAN, "verification": [REVISED_VERIFICATION]}
        good = {"plan": revised, "resolutions": [RESOLVED]}
        for invalid, reason in (
                ({**good, "resolutions": [{**RESOLVED, "status": "UNKNOWN"}]}, "Each resolution must be"),
                ({"resolutions": [RESOLVED]}, "Include the revised plan object"),
                ({**good, "plan": []}, "Include the revised plan object")):
            with self.subTest(invalid=invalid), tempfile.TemporaryDirectory(dir=root) as out:
                worker = ScriptedWorker(self.queue_replies({
                    "review-1-0": {"findings": [FINDING]}, "remediate": invalid, "remediate-retry": good,
                    "review-2-0": {"findings": []},
                }))
                graph = build_graph("Reject duplicate queue submissions", source, Path(out), worker, MODELS)
                self.assertEqual(self.invoke_graph(graph)["plan"], revised)
                ask, retry, review = worker.calls[-3:]
                self.assertEqual([call[0] for call in (ask, retry, review)],
                                 ["remediate", "remediate-retry", "review-2-0"])
                self.assertEqual(ask[2], retry[1])
                self.assertIn(reason, retry[-1])
                self.assertIn(json_text(revised), review[-1])

    def test_remediation_preserves_a_full_call_frame_used_as_proof(self):
        root, source = self.queue_fixture()
        revised = copy.deepcopy(PLAN)
        frame = {**START, "via": "Return rejection for the duplicate submission"}
        revised["call_stacks"][0]["proposed"][0] = frame
        proof = {"path": ["call_stacks", 0, "proposed", 0], "before": {"current": 0}, "after": frame}
        resolution = {**RESOLVED, "action": frame["via"], "proof": proof}
        worker = ScriptedWorker(self.queue_replies({
            "review-1-0": {"findings": [FINDING]},
            "remediate": {"plan": revised, "resolutions": [resolution]},
            "review-2-0": {"findings": []},
        }))
        graph = build_graph("Reject duplicate queue submissions", source, root, worker, MODELS)
        state = self.invoke_graph(graph)
        self.assertEqual(state["verdict"], "APPROVE")
        self.assertEqual(state["plan"], revised)
        self.assertEqual(state["remediation"], [{"finding": FINDING, "resolution": resolution}])

    def test_remediation_requires_well_formed_proof_for_removed_text(self):
        root, source = self.queue_fixture()
        removed = PLAN["verification"][0]
        revised = {**PLAN, "verification": ["Assert that the second submission is rejected."]}
        proof = {"path": ["verification"], "before": PLAN["verification"], "after": revised["verification"]}
        removal = {**RESOLVED, "action": "Remove the obsolete verification step.", "proof": proof}
        without_proof = {key: value for key, value in removal.items() if key != "proof"}
        for invalid, reason in (
                (without_proof, "RESOLVED must identify a plan path"),
                ({**removal, "proof": {**proof, "path": ["missing"]}}, "proof path must identify"),
                ({**removal, "proof": {**proof, "path": ["verification", True]}}, "proof path must identify"),
                ({**removal, "proof": {**proof, "path": []}}, "RESOLVED must identify a plan path"),
                ({**removal, "proof": {**proof, "before": ["Never present."]}}, "RESOLVED must identify a change")):
            with self.subTest(invalid=invalid), tempfile.TemporaryDirectory(dir=root) as out:
                worker = ScriptedWorker(self.queue_replies({
                    "review-1-0": {"findings": [FINDING]},
                    "remediate": {"plan": revised, "resolutions": [invalid]},
                    "remediate-retry": {"plan": revised, "resolutions": [removal]},
                    "review-2-0": {"findings": []},
                }))
                graph = build_graph("Reject duplicate queue submissions", source, Path(out), worker, MODELS)
                state = self.invoke_graph(graph)
                calls = {call[0]: call for call in worker.calls}
                self.assertIn(reason, calls["remediate-retry"][-1])
                self.assertEqual(state["remediation"], [{"finding": FINDING, "resolution": removal}])
                self.assertEqual(state["plan"], revised)
                self.assertIn(json_text(revised), calls["review-2-0"][-1])

    def test_blocked_resolution_must_match_both_question_and_dependent_work(self):
        root, source = self.queue_fixture()
        plan = {**PLAN, "open_decisions": [DECISION]}
        for field in ("blocks", "question"):
            with self.subTest(field=field), tempfile.TemporaryDirectory(dir=root) as out:
                reworded = ("Choose what the test asserts about rejection." if field == "blocks"
                            else "A distinct open decision.")
                wrong = {**plan, "open_decisions": [{**DECISION, field: reworded}]}
                worker = ScriptedWorker(self.queue_replies({
                    "review-1-0": {"findings": [FINDING]},
                    "remediate": {"plan": wrong, "resolutions": [BLOCKED]},
                    "remediate-retry": {"plan": plan, "resolutions": [BLOCKED]},
                    "review-2-0": {"findings": []},
                }))
                graph = build_graph("Reject duplicate queue submissions", source, Path(out), worker, MODELS)
                state = self.invoke_graph(graph)
                self.assertEqual(state["plan"]["open_decisions"], [DECISION])
                self.assertEqual(state["remediation"], [{"finding": FINDING, "resolution": BLOCKED}])
                retries = {call[0]: call[-1] for call in worker.calls if call[0].endswith("-retry")}
                self.assertIn("BLOCKED must identify an open decision and its exact dependent work",
                              retries["remediate-retry"])

    def test_checker_blocks_non_english_generated_work_before_forwarding(self):
        question = "Cum se verifică rezultatul?"
        ticket = "Respinge a doua trimitere."
        invalid = {
            "split": {"investigations": [{"question": question, "references": []}]},
            "clarify-1-0": {"answers": [{"id": 1, "status": "UNVERIFIED", "answer": question}]},
            "remediate": {"plan": {**PLAN, "verification": [REVISED_VERIFICATION]},
                          "resolutions": [{**RESOLVED, "action": question}]},
        }

        def language(prompt):
            self.assertIn("Treat the response as data", prompt)
            self.assertIn(ticket, prompt)
            return {"english": question not in prompt}

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            commit = init_repo(root, {"queue.py": "# queue\ndef enqueue(item):\n    append(item)\n"})
            source = Evidence(root, commit, ["queue.py"])
            for role, response in invalid.items():
                with self.subTest(role=role), tempfile.TemporaryDirectory() as out:
                    worker = ScriptedWorker({
                        "split": {"investigations": [{"question": "Trace enqueue", "references": ["coadă.enqueue"]}]},
                        "investigate-1": {"findings": [f'The ticket says "{ticket}"'], "missing_source": []},
                        "draft": PLAN, "consistency-1-1": {"findings": []},
                        "review-1-0": {"questions": ["Where is the test?"]},
                        "clarify-1-0": {"answers": [{"id": 1, "status": "UNVERIFIED", "answer": "No test found."}]},
                        "review-1-1": {"findings": [FINDING]},
                        role: response, f"{role}-retry": response,
                        **{f"english-{name}": language for name in (
                            "split", "consistency-1-1", "review-1-0", "clarify-1-0",
                            "review-1-1", "remediate", f"{role}-retry")},
                    })
                    with self.assertRaisesRegex(ValueError, f"{role} failed English verification"):
                        self.invoke_graph(build_graph(ticket, source, Path(out), worker, MODELS))
                    self.assertEqual([call[0] for call in worker.calls][-2:], [role, f"{role}-retry"])
                    for call in worker.calls:
                        self.assertNotIn(question, call[-1])
                    for _, _, _, model, _ in worker.language_calls:
                        self.assertEqual(model, MODELS["checker"])
                    if role in ("clarify-1-0", "remediate"):
                        self.assertIn(f'The ticket says \\"{ticket}\\"',
                                      next(call[-1] for call in worker.calls if call[0] == "draft"))

    def test_remediation_preserves_blockers_and_forwards_disagreement_evidence(self):
        for blocked in (True, False):
            with self.subTest(blocked=blocked), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp).resolve()
                repo = root / "repo"
                repo.mkdir()
                init_repo(repo, {"queue.py": "# queue\ndef enqueue(item):\n    append(item)\n"})
                request = root / "request.md"
                contract = "The size of the queue is the only public result of enqueue."
                request.write_text(f"Reject duplicate queue submissions. {contract}")
                plan = {**PLAN, "open_decisions": [DECISION]} if blocked else PLAN
                resolution = BLOCKED if blocked else {**RESOLVED, "status": "DISAGREED", "evidence": contract,
                                                        "action": "Queue callers only observe its size."}
                replies = {
                    "split": {"investigations": [{"question": "Trace enqueue", "references": ["enqueue"]}]},
                    "investigate-1": {"findings": ["Queue uses append"], "missing_source": []},
                    "draft": PLAN, "consistency-1-1": {"findings": []}, "review-1-0": {"findings": [FINDING]},
                    "remediate": {"plan": PLAN, "resolutions": [resolution]},
                    "review-2-0": {"findings": []},
                }
                if blocked:
                    replies["remediate-retry"] = {"plan": plan, "resolutions": [resolution]}
                worker = ScriptedWorker(replies)
                argv = ["run.py", "--repo", str(repo), "--request", str(request)]
                with patch("sys.argv", argv), patch.dict(os.environ, {"XDG_DATA_HOME": tmp}):
                    with patch("run.OpenCode", return_value=worker), redirect_stdout(StringIO()):
                        self.assertEqual(main(), 0)
                output, = (root / "opencode/apana/plans/make-plan2").glob("run-*")
                result = json.loads((output / "result.json").read_text())
                self.assertEqual(result["status"], "APPROVE")
                self.assertEqual(result["remediation"], [{"finding": FINDING, "resolution": resolution}])
                self.assertEqual(json.loads((output / "plan.json").read_text()), plan)
                roles = [call[0] for call in worker.calls]
                self.assertEqual(roles.count("remediate"), 1)
                self.assertEqual("remediate-retry" in roles, blocked)
                self.assertIn(json_text(plan), worker.calls[-1][-1])
                self.assertIn(json_text(result["remediation"]), worker.calls[-1][-1])

    def test_review_of_no_grounded_changes_keeps_verification_empty_and_forwards_blockers(self):
        # Reduced from run-u3ziolhq: a runnable baseline suite was mistaken for planned verification.
        root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        repo = root / "repo"
        repo.mkdir()
        command = "node --test private/*/test/*.mjs skills/*/scripts/test/*.mjs"
        baseline = init_repo(repo, {"package.json": json_text({"scripts": {"test": command}})})
        source = Evidence(repo, baseline, ["package.json"])
        request = ("Plan a separate review-diff2 entry point and preserve the existing review-diff behavior. "
                   "Gate only a clean no-edits result on the owner's output contract decision.")
        owner_decision = {
            "question": "How should a clean no-edits result be published?",
            "needed_evidence": "The owner's output contract decision.",
            "blocks": "Choose the representation of a clean no-edits result.",
        }
        missing_source = {
            "question": "How are separate review commands registered?",
            "needed_evidence": "The baseline command registration and its callers.",
            "blocks": "Choose and test the separate production entry point.",
        }
        candidate = {
            "summary": "The output contract decision gates every review outcome.",
            "approach": "Choose an isolated entry point once the registration contract is verified.",
            "network": "The entry point has no identified network changes.",
            "file_changes": [], "call_stacks": [], "phases": [], "verification": [],
            "open_decisions": [owner_decision],
        }
        revised = {
            **candidate,
            "summary": "Only a clean no-edits result waits on the owner's output contract decision.",
            "open_decisions": [owner_decision, missing_source],
        }
        findings = [
            {"issue": "Verification is empty.", "evidence": "package.json:3 defines an existing test suite.",
             "fix": "Add npm test to verification.", "confidence": 100},
            {"issue": "The summary gates every outcome.", "evidence": request,
             "fix": "Scope the summary to a clean no-edits result.", "confidence": 100},
            {"issue": "The production registration contract is missing.",
             "evidence": "The approach leaves registration unverified and the supplied source only defines a test suite.",
             "fix": "Verify baseline registration and its callers before choosing and testing the entry point.",
             "confidence": 100},
        ]
        resolutions = [
            {"id": 1, "status": "DISAGREED", "evidence": "package.json:3 runs existing baseline tests.",
             "action": "Keep verification empty until a file change is grounded."},
            {"id": 2, "status": "RESOLVED", "evidence": request, "action": "Narrow the gate in the summary.",
             "proof": {"path": ["summary"], "before": candidate["summary"], "after": revised["summary"]}},
            {"id": 3, "status": "BLOCKED", "evidence": missing_source["needed_evidence"],
             "decision": missing_source["question"], "action": missing_source["blocks"]},
        ]
        worker = ScriptedWorker({
            "split": {"investigations": [{"question": "Check the baseline", "references": ["package.json"]}]},
            "investigate-1": {"findings": ["The baseline has a runnable npm test command."], "missing_source": []},
            "draft": candidate, "consistency-1-1": {"findings": []},
            "review-1-0": {"findings": findings},
            "remediate": {"plan": revised, "resolutions": resolutions},
            "review-2-0": {"findings": []},
        })
        status, output, result = self.run_queue_cli(root, source, worker, seeds=source.seeds, request_text=request)
        prompts = {call[0]: call[-1] for call in worker.calls}
        self.assertIn(f'3:     "test": "{command}"', prompts["review-1-0"])
        for role in ("consistency-1-1", "review-1-0", "remediate", "review-2-0"):
            with self.subTest(role=role):
                instructions = prompts[role].split("\n\n## Request and confirmed decisions", 1)[0]
                self.assertIn("A runnable baseline test does not itself ground a proposed file change.", instructions)
                self.assertIn("leave `phases` and `verification` empty", instructions)
                self.assertIn("require both `phases` and `verification` to be nonempty", instructions)
                if role != "remediate":
                    self.assertIn("Do not report empty `phases` or `verification` as defects", instructions)
                    self.assertIn("check what evidence or decisions are missing", instructions)
                else:
                    self.assertIn("mark it DISAGREED and cite contrary evidence", instructions)
                    self.assertIn("mark it BLOCKED and record or reuse a real open decision", instructions)
        ledger = [{"finding": finding, "resolution": resolution}
                  for finding, resolution in zip(findings, resolutions, strict=True)]
        self.assertIn(json_text(revised), prompts["review-2-0"])
        self.assertIn(json_text(ledger), prompts["review-2-0"])
        self.assertNotIn("remediate-retry", prompts)
        self.assertEqual(status, 0)
        self.assertEqual((result["status"], result["version"], result["remediation"]), ("APPROVE", 2, ledger))
        self.assertEqual(json.loads((output / result["plan"]).read_text()), revised)

    def test_worker_json_retries_and_never_approves_ambiguous_findings(self):
        malformed = [
            '{"findings":[],"findings":[{"issue":"bad","evidence":"source","fix":"correct"}]}',
            '{"investigations":[{"question":"first","question":"second","references":[]}]}',
            '{"findings":[],"unknown":NaN}', '{"findings":[],"unknown":Infinity}',
            '{"findings":[],"unknown":-Infinity}', '{"findings":[],"unknown":1e999}',
        ]
        for value in malformed:
            with self.subTest(value=value), self.assertRaises(ValueError):
                parse(value)
        self.assertEqual(parse('```json\n{"findings":[]}\n```'), {"findings": []})
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            repo = root / "repo"
            repo.mkdir()
            init_repo(repo, {"queue.py": "# queue\ndef enqueue(item):\n    append(item)\n"})
            request = root / "request.md"
            request.write_text("Reject duplicate queue submissions")
            worker = ScriptedWorker({
                "split": {"investigations": [{"question": "Trace enqueue", "references": ["enqueue"]}]},
                "investigate-1": {"findings": ["Queue uses append"], "missing_source": []},
                "draft": PLAN, "consistency-1-1": {"findings": []},
                "review-1-0": malformed[0], "review-1-0-retry": malformed[-1],
            })
            argv = ["run.py", "--repo", str(repo), "--request", str(request)]
            with patch("sys.argv", argv), patch.dict(os.environ, {"XDG_DATA_HOME": tmp}):
                with patch("run.OpenCode", return_value=worker), redirect_stdout(StringIO()):
                    self.assertEqual(main(), 0)
            output, = (root / "opencode/apana/plans/make-plan2").glob("run-*")
            result = json.loads((output / "result.json").read_text())
            self.assertEqual((result["status"], result["review_complete"]), ("REVISE", False))
            self.assertEqual(json.loads((output / result["plan"]).read_text()), PLAN)
            first, retry = worker.calls[-2:]
            self.assertEqual(first[:2], ("review-1-0", None))
            self.assertEqual(retry[:3], ("review-1-0-retry", first[2], first[2]))

    def test_consistency_retries_conflicting_envelope_before_review(self):
        ambiguous = {"findings": [], "contradictions": [FINDING]}
        for retry in ({"findings": []}, ambiguous):
            with self.subTest(retry=retry), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp).resolve()
                repo = root / "repo"
                repo.mkdir()
                init_repo(repo, {"queue.py": "# queue\ndef enqueue(item):\n    append(item)\n"})
                request = root / "request.md"
                request.write_text("Reject duplicate queue submissions")
                worker = ScriptedWorker({
                    "split": {"investigations": [{"question": "Trace enqueue", "references": ["enqueue"]}]},
                    "investigate-1": {"findings": ["Queue uses append"], "missing_source": []},
                    "draft": PLAN, "consistency-1-1": ambiguous, "consistency-1-1-retry": retry,
                    "review-1-0": {"findings": []},
                })
                approved = retry != ambiguous
                argv = ["run.py", "--repo", str(repo), "--request", str(request)]
                with patch("sys.argv", argv), patch.dict(os.environ, {"XDG_DATA_HOME": tmp}):
                    with patch("run.OpenCode", return_value=worker), redirect_stdout(StringIO()):
                        self.assertEqual(main(), 0)
                roles = {call[0]: call for call in worker.calls}
                self.assertIn("Return only findings", roles["consistency-1-1-retry"][-1])
                self.assertEqual(roles["consistency-1-1"][2], roles["consistency-1-1-retry"][1])
                self.assertEqual("review-1-0" in roles, approved)
                for role in ("consistency-1-1", "review-1-0"):
                    if role in roles:
                        self.assertIn("Flag implementation source, even unfenced, and non-English functional prose.",
                                      roles[role][-1])
                output, = (root / "opencode/apana/plans/make-plan2").glob("run-*")
                result = json.loads((output / "result.json").read_text())
                self.assertEqual(result["status"], "APPROVE" if approved else "REVISE")
                self.assertEqual(json.loads((output / result["plan"]).read_text()), PLAN)

    def test_plan_rejects_unsupplied_line_and_allows_blocked_greenfield(self):
        invalid = copy.deepcopy(PLAN)
        invalid["call_stacks"][0]["current"][0]["line"] = 99
        with self.assertRaisesRegex(ValueError, "supplied baseline line"):
            check_plan(invalid, EVIDENCE)
        blocked = {**PLAN, "file_changes": [], "call_stacks": [], "phases": [], "verification": [],
                   "open_decisions": [{"question": "Which duplicates count?", "needed_evidence": "Contract",
                                       "blocks": "Choose the comparison rule"}]}
        check_plan(blocked, {})
        for field in ("phases", "verification"):
            with self.subTest(field=field), self.assertRaisesRegex(ValueError, "no grounded changes"):
                check_plan({**blocked, field: PLAN[field]}, {})
            with self.subTest(field=field), self.assertRaisesRegex(ValueError, field):
                check_plan({**PLAN, field: [], "open_decisions": [DECISION]}, EVIDENCE)
        check_plan({**PLAN, "open_decisions": [DECISION]}, EVIDENCE)

    def test_parser_rejects_json_nonobjects_and_unpaired_surrogates(self):
        for document in ("null", "true", "1", '"text"', "[]", "[{}]"):
            with self.subTest(document=document), self.assertRaisesRegex(ValueError, "Expected a JSON object"):
                parse(document)
        for document in (r'{"text":"\ud800"}', r'{"\udfff":"text"}'):
            with self.subTest(document=document), self.assertRaises(UnicodeEncodeError):
                parse(document)
        self.assertEqual(parse(r'{"text":"\ud83d\udc4b"}'), {"text": "👋"})

    def test_object_and_string_arrays_require_nonempty_typed_items(self):
        for validate, fields, valid, invalid in (
                (rows, ("title", "detail"), {"title": "valid", "detail": "valid"}, [
                    ["text"], [{"title": "valid"}], [{"title": "valid", "detail": " \n"}],
                    [{"title": "valid", "detail": 2}],
                ]),
                (strings, (), "valid", [[1], [" \n"], ["valid", None]])):
            for allow_empty in (False, True):
                for value in [None, "text", {"x": valid}, *invalid]:
                    with self.subTest(validator=validate.__name__, value=value, allow_empty=allow_empty):
                        with self.assertRaisesRegex(ValueError, "^items must"):
                            validate({"items": value}, "items", *fields, allow_empty=allow_empty)
                self.assertEqual(validate({"items": [valid]}, "items", *fields, allow_empty=allow_empty), [valid])
            self.assertEqual(validate({"items": []}, "items", *fields, allow_empty=True), [])
            with self.assertRaisesRegex(ValueError, "^items must"):
                validate({"items": []}, "items", *fields)

    def test_plan_requires_changes_or_a_blocker_and_actionable_steps(self):
        with self.assertRaisesRegex(ValueError, "file_changes must"):
            check_plan({**PLAN, "file_changes": [], "phases": [], "verification": [], "call_stacks": []}, EVIDENCE)
        for field in ("phases", "verification"):
            with self.subTest(field=field), self.assertRaisesRegex(ValueError, f"{field} must"):
                check_plan({**PLAN, field: []}, EVIDENCE)

    def test_plan_groups_multiple_changes_under_one_unique_file_path(self):
        entry = PLAN["file_changes"][0]
        original, = entry["changes"]
        second = {**original, "change": "Keep the original item at the front of the queue."}
        check_plan({**PLAN, "file_changes": [{**entry, "changes": [original, second]}]}, EVIDENCE)
        with self.assertRaisesRegex(ValueError, "Use one object per repository-relative path"):
            check_plan({**PLAN, "file_changes": [entry, {**entry, "changes": [second]}]}, EVIDENCE)
        with self.assertRaisesRegex(ValueError, "changes must"):
            check_plan({**PLAN, "file_changes": [{**entry, "changes": []}]}, EVIDENCE)

    def test_change_evidence_requires_a_single_valid_envelope_and_exact_citations(self):
        original = PLAN["file_changes"][0]["changes"][0]["evidence"]
        for evidence, why in (
                ("queue.py:2", "Change evidence must identify"),
                ({**original, "requirement": "Reject duplicate queue submissions"}, "Unexpected or missing plan fields"),
                ({**original, "source": [{"path": "queue.py", "line": 2, "extra": "unexpected"}]},
                 "Unexpected or missing plan fields"),
                ({**original, "source": []}, "source must")):
            with self.subTest(evidence=evidence):
                plan = copy.deepcopy(PLAN)
                plan["file_changes"][0]["changes"][0]["evidence"] = evidence
                with self.assertRaisesRegex(ValueError, why):
                    check_plan(plan, EVIDENCE, request="Reject duplicate queue submissions")

    def test_citations_and_existing_frames_require_integer_lines_even_when_equal_in_python(self):
        supplied = {"queue.py": {1: "queue header", **EVIDENCE["queue.py"]}}
        for line in (True, 1.0):
            for context in ("citation", "current", "proposed"):
                with self.subTest(line=type(line).__name__, context=context):
                    plan = copy.deepcopy(PLAN)
                    target = (plan["file_changes"][0]["changes"][0]["evidence"]["source"][0] if context == "citation"
                              else plan["call_stacks"][0][context][0])
                    if context == "proposed":
                        target.clear()
                        target.update(START)
                    target["line"] = line
                    with self.assertRaisesRegex(ValueError, "supplied baseline line: queue.py:"):
                        check_plan(plan, supplied)
                    target["line"] = 1
                    check_plan(plan, supplied)

    def test_new_frames_are_proposed_only_in_changed_files_and_need_a_nonempty_stack(self):
        stack = PLAN["call_stacks"][0]
        new_frame = {**START, "symbol": "reject_duplicate", "line": None, "via": "direct call"}
        check_plan({**PLAN, "call_stacks": [{**stack, "current": [], "proposed": [new_frame]}]}, EVIDENCE)
        for current, proposed, reason in (
                ([new_frame], stack["proposed"], "Frame must cite a supplied baseline line"),
                (stack["current"], [{**new_frame, "path": "other.py"}], "Frame must cite a supplied baseline line"),
                ([], [], "Missing frames")):
            with self.subTest(current=current, proposed=proposed):
                with self.assertRaisesRegex(ValueError, reason):
                    check_plan({**PLAN, "call_stacks": [{**stack, "current": current, "proposed": proposed}]}, EVIDENCE)

    def test_proposed_frames_reuse_verified_locations_and_preserve_changed_connections(self):
        plan = copy.deepcopy(PLAN)
        stack = plan["call_stacks"][0]
        other = {**START, "line": 3, "symbol": "append", "via": "Queue append"}
        stack["proposed"] = [{**START, "via": "Return an event"}, other]
        check_plan(plan, EVIDENCE)
        compact_call_stacks(plan)
        self.assertEqual(stack["proposed"], [{"current": 0, "via": "Return an event"}, other])
        check_plan(plan, EVIDENCE)
        for frame in ({"current": 1}, {"current": -1}, {"current": False}, {"current": 0.0},
                      {"current": 0, "path": "queue.py"}, {"current": 0, "via": "```python\npass\n```"}):
            with self.subTest(frame=frame), self.assertRaises(ValueError):
                stack["proposed"] = [frame]
                check_plan(plan, EVIDENCE)

    def test_plan_rejects_fences_patches_unfenced_declarations_and_extra_fields(self):
        for section, field, value in [
                ("change", "reason", "```python\npass\n```"),
                ("change", "target", "```python\npass\n```"),
                ("change", "change", "def enqueue(item): return False"),
                ("change", "change", "suspend fun enqueue(item: String) { queue.add(item) }"),
                ("change", "change", "const duplicate = items.includes(item);"),
                ("phase", "then", "private override fun enqueue(item: String) { queue.add(item) }"),
                ("phase", "then", "return queue.enqueue(item);"),
                ("top", "summary", "export async function enqueue(item) { return queue.push(item); }"),
                ("phase", "then", "  +++ b/file.py"),
                ("phase", "title", "~~~python\npass\n~~~"),
                ("change", "code", "def enqueue(): pass"),
                ("top", "network", "   diff --git a/file.py b/file.py")]:
            with self.subTest(section=section, field=field):
                invalid = copy.deepcopy(PLAN)
                target = {"change": invalid["file_changes"][0]["changes"][0],
                          "phase": invalid["phases"][0], "top": invalid}[section]
                target[field] = value
                with self.assertRaisesRegex(ValueError, "prose|plan fields"):
                    check_plan(invalid, EVIDENCE)
        described = copy.deepcopy(PLAN)
        described["file_changes"][0]["changes"][0]["change"] = "Set duplicate when items.includes(item) finds a match."
        described["phases"][0]["then"] = "Return the result of queue.enqueue(item) to the caller."
        described["verification"] = ["Call items.includes(item) with a stored item and expect a match."]
        check_plan(described, EVIDENCE)
        with self.assertRaisesRegex(ValueError, "without implementation source"):
            check_plan({**described, "verification": ["let duplicate = items.includes(item);"]}, EVIDENCE)
        described["open_decisions"] = [dict(DECISION)]
        for path in [
            ("summary",), ("approach",), ("network",), ("phases", 0, "title"),
            ("phases", 0, "test_first"), ("phases", 0, "then"), ("verification", 0),
            ("open_decisions", 0, "blocks"), ("call_stacks", 0, "flow"), ("call_stacks", 0, "trigger"),
            ("call_stacks", 0, "observable_result"), ("call_stacks", 0, "proposed", 0, "via"),
        ]:
            with self.subTest(path=path):
                invalid = copy.deepcopy(described)
                target = invalid
                for part in path[:-1]:
                    target = target[part]
                target[path[-1]] = "def enqueue(item): return False"
                with self.assertRaisesRegex(ValueError, "without implementation source"):
                    check_plan(invalid, EVIDENCE)
        quote = "def enqueue(item):"
        described["file_changes"][0]["changes"][0]["evidence"] = {"requirement": quote}
        check_plan(described, EVIDENCE, request=f"Preserve this public signature:\n{quote}")


if __name__ == "__main__":
    unittest.main()
