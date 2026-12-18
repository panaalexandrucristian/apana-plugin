#!/usr/bin/env python3
"""opencode-reads.py: the evidence files-read.mjs needs from the OpenCode database, as one JSON object on stdout.

  opencode-reads.py --session ID [--session ID ...]        these main sessions, in this order
  opencode-reads.py --chain ID --folder PATH                 ID and the sessions before it in its handoff chain (each session whose
                                                             metadata.apana.next names the next one), back to the one that ran
                                                             `mkdir PATH` or wrote a file into PATH, oldest first
  ... --wave-run PATH                                        with --session or --chain: also the reviewers of the review waves recorded in PATH/wave.json
                                                             (each admitted attempt as a subagent launch of the wave's parent), and "waveGaps"
  opencode-reads.py --attempt ID [--attempt ID ...]          review-wave.mjs collect: for each child, its row, its admitted-but-unpromoted prompts and its
                                                             messages in order, as {"attempts": {id: {exists, parent, directory, model, inbox, messages}}}

Output: {"sessions": [...], "children": {id: session}}. A session is {id, directory, title, parent, created, events}; the events,
in transcript order, are the user messages (time, start of the text, attached skills) and the tool calls read, shell, subagent,
skill and write with what they returned (a shell call keeps its workdir and the output the agent saw). "children" holds every session that a subagent call of a main session started, and every reviewer that a shell call of `start-reviewer.mjs` started (it counts as a subagent call, with the title the program printed).
Stored parts and the inline tail are read with compact-handoff's opencode_source.message_rows; the database is opened read-only
(opencode_source.connect) and read in one transaction. Exit 1 with one line on stderr when it cannot be read. Stdlib only."""
import hashlib
import json
import os
import re
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "compact-handoff", "scripts"))
import opencode_source as oc   # noqa: E402

PLAN_RUN = re.compile(r"^Plan run: (.+?)\s*$", re.M)
TEXT_HEAD = 300


def first_text(state):
    content = state.get("content")
    if isinstance(content, list) and content and isinstance(content[0], dict):
        return content[0].get("text") or ""
    return content if isinstance(content, str) else ""


def tool_event(part, default_time):
    state = part.get("state") if isinstance(part.get("state"), dict) else {}
    meta = state.get("metadata") if isinstance(state.get("metadata"), dict) else {}
    inp = state.get("input") if isinstance(state.get("input"), dict) else {}
    name = part.get("name")
    ev = {"kind": "tool", "name": name, "id": part.get("id"), "t": (part.get("time") or {}).get("created") or default_time,
          "status": state.get("status")}
    if name == "read":
        text = first_text(state)
        lines = text.split("\n") if text else [""]
        ev.update(path=inp.get("path") or inp.get("filePath"), offset=inp.get("offset"), limit=inp.get("limit"),
                  header=lines[0], footer=lines[-1], truncated=meta.get("truncated") is True)
    elif name in ("shell", "bash"):
        ev.update(command=inp.get("command"), workdir=inp.get("workdir"), exit=meta.get("exit"), output=first_text(state) or state.get("output") or "")
    elif name == "subagent":
        prompt = inp.get("prompt") if isinstance(inp.get("prompt"), str) else ""
        found = PLAN_RUN.search(prompt)
        ev.update(child=meta.get("sessionID"), description=inp.get("description"), planRun=found.group(1) if found else None)
    elif name == "skill":
        ev.update(skill=inp.get("id") or inp.get("name"))
    elif name == "write":
        ev.update(path=inp.get("path") or inp.get("filePath"))
    else:
        return None
    return ev


def reviewer_launch(ev):
    """A reviewer that review-diff's start-reviewer.mjs started is a child like one that the subagent tool started: the program
    prints one JSON line with the id of the session it made, and its brief, with the `Plan run:` line, is in the command."""
    command = ev.get("command")
    if ev.get("name") not in ("shell", "bash") or not isinstance(command, str) or "start-reviewer.mjs" not in command:
        return None
    for line in str(ev.get("output") or "").splitlines():
        try:
            found = json.loads(line)
        except ValueError:
            continue
        if isinstance(found, dict) and found.get("ok") is True and isinstance(found.get("sessionID"), str):
            run = PLAN_RUN.search(command)
            return {"kind": "tool", "name": "subagent", "id": ev["id"], "t": ev["t"], "status": ev["status"], "child": found["sessionID"],
                    "description": found.get("title"), "planRun": run.group(1) if run else None}
    return None


def events(conn, sid):
    out = []
    for _mid, typ, msg, _size in oc.message_rows(conn, sid):
        if not isinstance(msg, dict):
            continue
        t = (msg.get("time") or {}).get("created")
        if typ == "user":
            skills = [s.get("id") for s in msg.get("skills") or [] if isinstance(s, dict)]
            out.append({"kind": "user", "t": t, "text": (msg.get("text") or "")[:TEXT_HEAD], "skills": skills})
        elif typ == "assistant":
            for part in msg.get("content") or []:
                if isinstance(part, dict) and part.get("type") == "tool":
                    ev = tool_event(part, t)
                    if ev:
                        out.append(ev)
                        launched = reviewer_launch(ev)
                        if launched:
                            out.append(launched)
    return out


def session(conn, sid):
    row = conn.execute("select id, directory, title, parent_id, time_created from session_v2 where id = ?", (sid,)).fetchone()
    if not row:
        raise oc.OpenCodeError("no session %s in the OpenCode database" % sid)
    return {"id": row[0], "directory": row[1], "title": row[2], "parent": row[3], "created": row[4], "events": events(conn, sid)}


def digest(text):
    return hashlib.sha256(text.encode("utf-8", "surrogatepass")).hexdigest()


def inbox_text(payload):
    try:
        found = json.loads(payload)
    except (TypeError, ValueError):
        return None
    return found.get("text") if isinstance(found, dict) and isinstance(found.get("text"), str) else None


def message_facts(mid, typ, msg):
    """What a review wave needs of one stored message and nothing else: the digest of a user prompt, the finish, error and text parts of an
    assistant reply (a part's phase is its `native.phase`), the outcome of an idle event. The brief itself is never returned, only its digest."""
    out = {"id": mid, "type": typ}
    if not isinstance(msg, dict):
        return out
    if typ in ("user", "synthetic"):
        text = msg.get("text") if isinstance(msg.get("text"), str) else ""
        out.update(sha256=digest(text), chars=len(text))
    elif typ == "assistant":
        times = msg.get("time") if isinstance(msg.get("time"), dict) else {}
        parts = [p for p in msg.get("content") or [] if isinstance(p, dict)]
        out.update(finish=msg.get("finish"), error=msg.get("error"), completed=times.get("completed"),
                   texts=[{"text": p.get("text") if isinstance(p.get("text"), str) else "", "phase": (p.get("native") or {}).get("phase") if isinstance(p.get("native"), dict) else None}
                          for p in parts if p.get("type") == "text"],
                   tools=sum(1 for p in parts if p.get("type") == "tool"))
    elif typ == "idle":
        out.update(outcome=msg.get("outcome"), error=msg.get("error"))
    return out


def attempt(conn, sid):
    """The stored facts of one child of a review wave: its row, the prompts admitted and not yet promoted (`session_inbox`) and its messages in order."""
    row = conn.execute("select id, parent_id, directory, model from session_v2 where id = ?", (sid,)).fetchone()
    if not row:
        return {"exists": False}
    try:
        model = json.loads(row[3]) if row[3] else None
    except ValueError:
        model = None
    inbox = []
    if "session_inbox" in oc.tables(conn):
        for rid, payload in conn.execute("select id, payload from session_inbox where session_id = ? order by enqueued_seq", (sid,)):
            text = inbox_text(payload)
            inbox.append({"id": rid, "sha256": digest(text) if text is not None else None})
    messages = [message_facts(mid, typ, msg) for mid, typ, msg, _size in oc.message_rows(conn, sid)]
    return {"exists": True, "parent": row[1], "directory": row[2], "model": model, "inbox": inbox, "messages": messages}


def admission(facts, att, parent):
    """Whether the stored history proves that this attempt of a review wave was admitted: (state, reason). `admitted`: the child's row names the parent
    and holds the reserved prompt (a `user` message or an inbox row with the reserved id) whose digest is the reserved brief's. `contradicts`: the child
    belongs to another session or holds something else under the reserved id. `absent`: nothing proves it, as after a launch that was refused."""
    if not facts.get("exists"):
        return "absent", None
    if facts.get("parent") != parent:
        return "contradicts", "the child belongs to %s, not to %s" % (facts.get("parent"), parent)
    want = att.get("briefSha256")
    for message in facts.get("messages") or []:
        if message.get("id") == att.get("promptID"):
            ok = message.get("type") == "user" and message.get("sha256") == want
            return ("admitted", None) if ok else ("contradicts", "the stored prompt is not the brief that was reserved")
    for row in facts.get("inbox") or []:
        if row.get("id") == att.get("promptID"):
            return ("admitted", None) if row.get("sha256") == want else ("contradicts", "the admitted prompt is not the brief that was reserved")
    return "absent", None


def wave_launches(conn, folder):
    """The reviewers of the review waves that FOLDER/wave.json (review-wave.mjs) records, as ([{round, parent, events}], gaps, committed). The record names the
    reserved child and prompt of each attempt, and this reads the same transaction as the sessions to see which of them OpenCode admitted: each admitted
    attempt becomes one `subagent` launch of the wave's parent, whether or not its report was usable and whether or not the shell kept the output of the
    start. What `start` and `collect` printed is never read here, so it cannot add a reviewer. A required lens with no admitted attempt is a gap. `committed`:
    every attempt the record holds (admitted or not) as {round, lens, n, sessionID, promptID}, which the list names so that a later attempt outdates it."""
    path = os.path.join(folder, "wave.json")
    if not os.path.exists(path):
        return [], [], []
    try:
        with open(path, encoding="utf-8") as f:
            ledger = json.load(f)
        if not isinstance(ledger, dict) or ledger.get("mode") != "wave" or not isinstance(ledger.get("waves"), dict):
            raise ValueError("it is not a review wave record")
    except (OSError, ValueError) as e:
        return [], ["wave.json cannot be read (%s), so the reviewers of a wave are not listed" % e], []
    found, gaps, seen, committed = [], [], set(), []
    for round_, wave in sorted(ledger["waves"].items(), key=lambda item: (len(item[0]), item[0])):
        parent = wave.get("parent") or ledger.get("parent")
        lenses = wave.get("lenses") if isinstance(wave.get("lenses"), dict) else {}
        events = []
        required = wave.get("required") or list(lenses)
        for lens in required + [name for name in lenses if name not in required]:
            admitted = False
            for att in (lenses.get(lens) or {}).get("attempts") or []:
                sid = att.get("sessionID")
                if not isinstance(sid, str):
                    continue
                committed.append({"round": round_, "lens": lens, "n": att.get("n"), "sessionID": sid, "promptID": att.get("promptID")})
                state, reason = admission(attempt(conn, sid), att, parent)
                if state == "contradicts":
                    gaps.append("wave round %s lens %s attempt %s: %s (its reads are not listed)" % (round_, lens, att.get("n"), reason))
                if state != "admitted":
                    continue
                admitted = True
                if sid in seen:
                    continue
                seen.add(sid)
                created = conn.execute("select time_created from session_v2 where id = ?", (sid,)).fetchone()[0]
                events.append({"kind": "tool", "name": "subagent", "id": "wave:%s" % sid, "t": created, "status": "completed", "child": sid,
                               "description": att.get("title") or "Reviewer", "planRun": folder})
            if not admitted and lens in required:
                gaps.append("wave round %s lens %s has no admitted reviewer attempt in the OpenCode history" % (round_, lens))
        found.append({"round": round_, "parent": parent, "events": events})
    return found, gaps, committed


def made_folder(evs, folder):
    """`mkdir FOLDER`, or a completed write of a file directly in it (which creates it when mkdir was refused)."""
    return any((e.get("name") in ("shell", "bash") and isinstance(e.get("command"), str)
                and e["command"].strip().replace("'", "").replace('"', "") == "mkdir " + folder)
               or (e.get("name") == "write" and e.get("status") == "completed" and isinstance(e.get("path"), str)
                   and os.path.dirname(os.path.normpath(e["path"])) == os.path.normpath(folder)) for e in evs)


def chain(conn, last, folder):
    """last and its predecessors, oldest first, stopping at the session that created the folder."""
    out, seen, sid = [], set(), last
    while sid:
        if sid in seen:
            raise oc.OpenCodeError("the handoff chain of %s has a cycle at %s" % (last, sid))
        seen.add(sid)
        s = session(conn, sid)
        out.append(s)
        if folder and made_folder(s["events"], folder):
            break
        before = [r[0] for r in conn.execute("select id from session_v2 where json_extract(metadata, '$.apana.next') = ?", (sid,))]
        if len(before) > 1:
            raise oc.OpenCodeError("%d sessions hand off to %s (%s); cannot tell which one is this plan's" % (len(before), sid, ", ".join(before)))
        sid = before[0] if before else None
    return list(reversed(out))


def main(argv):
    sessions, attempts, last, folder, wave_run, db, parent = [], [], None, None, None, oc.default_db(), None
    args = iter(argv)
    for a in args:
        if a == "--parent": parent = next(args, None)
        elif a == "--session": sessions.append(next(args, None))
        elif a == "--attempt": attempts.append(next(args, None))
        elif a == "--chain": last = next(args, None)
        elif a == "--folder": folder = next(args, None)
        elif a == "--wave-run": wave_run = next(args, None)
        elif a == "--db": db = next(args, None)
        else:
            print("unknown argument %s" % a, file=sys.stderr)
            return 2
    if parent is not None and (not parent or sessions or last or attempts or wave_run):
        print("usage: opencode-reads.py --parent ID [--db PATH] (alone)", file=sys.stderr)
        return 2
    if parent is None and (not sessions and not last and not attempts or None in sessions or None in attempts or (wave_run is not None and not wave_run)):
        print("usage: opencode-reads.py --session ID [...] [--wave-run PATH] | --chain ID --folder PATH [--wave-run PATH] | --attempt CHILD_ID [...] | --parent ID", file=sys.stderr)
        return 2
    if not os.path.exists(db):
        print("no OpenCode database at %s" % db, file=sys.stderr)
        return 1
    try:
        conn = oc.connect(db)
        try:
            conn.execute("begin")
            if parent is not None:
                row = conn.execute("select directory, model from session_v2 where id = ?", (parent,)).fetchone()
                conn.execute("rollback")
                model = None
                if row and row[1]:
                    try:
                        model = json.loads(row[1])
                    except ValueError:
                        model = None
                json.dump({"parent": {"exists": bool(row), "directory": row[0] if row else None, "model": model}}, sys.stdout, ensure_ascii=False)
                return 0
            if attempts and not sessions and not last:
                found = {sid: attempt(conn, sid) for sid in attempts}
                conn.execute("rollback")
                json.dump({"attempts": found}, sys.stdout, ensure_ascii=False)
                return 0
            mains = [session(conn, s) for s in sessions] if sessions else chain(conn, last, folder)
            wave_gaps, wave_attempts = [], []
            if wave_run:
                waves, wave_gaps, wave_attempts = wave_launches(conn, wave_run)
                for wave in waves:
                    owner = next((s for s in mains if s["id"] == wave["parent"]), None)
                    if owner:
                        owner["events"].extend(wave["events"])
                    else:
                        wave_gaps.append("the reviewers of the wave of round %s were started by %s, which is not among the collected sessions" % (wave["round"], wave["parent"]))
            children = {}
            for s in mains:
                for e in s["events"]:
                    child = e.get("child") if e.get("name") == "subagent" else None
                    if isinstance(child, str) and child not in children:
                        try:
                            children[child] = session(conn, child)
                        except oc.OpenCodeError:
                            pass   # files-read.mjs reports the missing history
            conn.execute("rollback")
        finally:
            conn.close()
    except oc.OpenCodeError as e:
        print(str(e), file=sys.stderr)
        return 1
    json.dump({"sessions": mains, "children": children, **({"waveGaps": wave_gaps, "waveAttempts": wave_attempts} if wave_run else {})}, sys.stdout, ensure_ascii=False)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
