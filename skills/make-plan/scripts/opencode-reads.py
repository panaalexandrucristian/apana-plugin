#!/usr/bin/env python3
"""opencode-reads.py: the evidence files-read.mjs needs from the OpenCode database, as one JSON object on stdout.

  opencode-reads.py --session ID [--session ID ...]        these main sessions, in this order
  opencode-reads.py --chain ID --folder PATH                 ID and the sessions before it in its handoff chain (each session whose
                                                             metadata.apana.next names the next one), back to the one that ran
                                                             `mkdir PATH` or wrote a file into PATH, oldest first

Output: {"sessions": [...], "children": {id: session}}. A session is {id, directory, title, parent, created, events}; the events,
in transcript order, are the user messages (time, start of the text, attached skills) and the tool calls read, shell, subagent,
skill and write with what they returned (a shell call keeps its workdir and the output the agent saw). "children" holds every session that a subagent call of a main session started, and every reviewer that a shell call of `start-reviewer.mjs` started (it counts as a subagent call, with the title the program printed).
Stored parts and the inline tail are read with compact-handoff's opencode_source.message_rows; the database is opened read-only
(opencode_source.connect) and read in one transaction. Exit 1 with one line on stderr when it cannot be read. Stdlib only."""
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
    sessions, last, folder, db = [], None, None, oc.default_db()
    args = iter(argv)
    for a in args:
        if a == "--session": sessions.append(next(args, None))
        elif a == "--chain": last = next(args, None)
        elif a == "--folder": folder = next(args, None)
        elif a == "--db": db = next(args, None)
        else:
            print("unknown argument %s" % a, file=sys.stderr)
            return 2
    if not sessions and not last or None in sessions:
        print("usage: opencode-reads.py --session ID [...] | --chain ID --folder PATH", file=sys.stderr)
        return 2
    if not os.path.exists(db):
        print("no OpenCode database at %s" % db, file=sys.stderr)
        return 1
    try:
        conn = oc.connect(db)
        try:
            conn.execute("begin")
            mains = [session(conn, s) for s in sessions] if sessions else chain(conn, last, folder)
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
    json.dump({"sessions": mains, "children": children}, sys.stdout, ensure_ascii=False)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
