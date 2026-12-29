#!/usr/bin/env python3
"""The token usage of one whole review, one row per model request, from the databases that OpenCode wrote.

  usage.py --db <opencode.db> --session <coordinator session> [--run <run folder of review-diff2>]

A request is an assistant message. Its input is `input + cache.read + cache.write`, so each input token counts once per request, cached or not.
The coordinator's session and all its descendants are read from --db (review-diff starts its reviewers there); the isolated reviewers of
review-diff2 from the workers.db files of --run. `complete` is false when a request or reviewer archive is missing, or when the rows
of a session do not add up to OpenCode's totals. Title requests are not messages; OpenCode does not record them here.
"""

import argparse
import json
import sqlite3
from contextlib import closing
from pathlib import Path


def requests_of(database, roots):
    rows, gaps = [], []
    with closing(sqlite3.connect(f"file:{database}?mode=ro", uri=True, timeout=10)) as db:
        sessions, queue = [], list(roots)
        while queue:
            session = queue.pop(0)
            sessions.append(session)
            queue += [row[0] for row in db.execute("SELECT id FROM session_v2 WHERE parent_id = ? ORDER BY time_created", (session,))]
        for session in sessions:
            found = db.execute("SELECT title, tokens_input + tokens_cache_read + tokens_cache_write, tokens_output + tokens_reasoning FROM session_v2 WHERE id = ?",
                               (session,)).fetchone()
            if found is None:
                gaps.append(f"{session}: not in {database}")
                continue
            total = [0, 0]
            for (data,) in db.execute("SELECT data FROM session_message WHERE session_id = ? AND type = 'assistant' ORDER BY seq", (session,)):
                message = json.loads(data)
                model = "{providerID}/{id}".format(**message["model"]) + (f"#{message['model']['variant']}" if message["model"].get("variant") else "")
                if not (tokens := message.get("tokens")):
                    gaps.append(f"{session}: a request without usage ({message.get('finish')})")
                    continue
                row = {"session": session, "title": found[0], "model": model, "fresh": tokens["input"], "cached": tokens["cache"]["read"],
                       "cache_write": tokens["cache"]["write"], "input": tokens["input"] + tokens["cache"]["read"] + tokens["cache"]["write"],
                       "output": tokens["output"] + tokens["reasoning"], "reasoning": tokens["reasoning"], "finish": message.get("finish"),
                       "started": message["time"]["created"], "ended": message["time"].get("completed")}
                total = [total[0] + row["input"], total[1] + row["output"]]
                rows.append(row)
            if total != list(found[1:]):
                gaps.append(f"{session}: the messages add up to {total}, OpenCode's totals are {list(found[1:])}")
    return rows, gaps


def usage(database, session, run=None):
    rows, gaps = requests_of(database, [session])
    for row in rows:
        row["role"] = "coordinator" if row["session"] == session else "reviewer"
    if run:
        run = Path(run)
        expected = set(json.loads((run / "review.json").read_text())["sessions"])
        archived = set()
        for workers in sorted(run.glob("*/workers.db")):
            with closing(sqlite3.connect(f"file:{workers}?mode=ro", uri=True, timeout=10)) as db:
                found = [row[0] for row in db.execute("SELECT id FROM session_v2 WHERE parent_id IS NULL ORDER BY time_created")]
            more, missing = requests_of(workers, found)
            gaps += [f"{id}: duplicate reviewer archive" for id in sorted(archived.intersection(found))]
            archived.update(found)
            rows += [{**row, "role": "reviewer"} for row in more]
            gaps += missing
        gaps += [f"{id}: missing reviewer archive" for id in sorted(expected - archived)]
        gaps += [f"{id}: unexpected reviewer archive" for id in sorted(archived - expected)]
        if (result := run / "result.json").exists():
            gaps += json.loads(result.read_text()).get("archive_errors", [])
    rows.sort(key=lambda row: row["started"])

    def total(key, role=None):
        return sum(row[key] for row in rows if role in (None, row["role"]))

    counts = ("input", "fresh", "cached", "cache_write", "output", "reasoning")
    return {"complete": bool(rows) and not gaps, "gaps": gaps, **{key: total(key) for key in counts},
            "by_role": {role: {"requests": sum(row["role"] == role for row in rows),
                               **{key: total(key, role) for key in counts}} for role in ("coordinator", "reviewer")},
            "largest_input": max((row["input"] for row in rows), default=0), "largest_output": max((row["output"] for row in rows), default=0),
            "requests": rows}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--db", required=True)
    parser.add_argument("--session", required=True)
    parser.add_argument("--run")
    args = parser.parse_args()
    print(json.dumps(usage(args.db, args.session, args.run), indent=1))
