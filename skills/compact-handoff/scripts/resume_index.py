"""Find bounded source ranges in a verified handoff and its ancestors."""
import json
import os
import re
from pathlib import Path

from read_handoff import text_lines

TRANSCRIPT = "----- transcript (compact) -----\n"
RECORD = re.compile(r"^\[[0-9a-f-]{36} ([a-z_]+)\] (.*)")
MARKER = re.compile(r"^[^\w\s]R[0-9]+\|")
METADATA = ("[opencode ", "[tool_", "<background-result")
MAX_RANGE_BYTES = 6000
MAX_RANGES = 8
MAX_INLINE_BYTES = 3200


def recent_dialogue(entries, latest):
    """Keep the request and nearby whole turns; tool details stay in the archive."""
    picked = {}
    remaining = MAX_INLINE_BYTES
    for role, start, end, body in dict.fromkeys([latest, *reversed(entries[-6:])]):
        excerpt = f"[{role}, HANDOFF.md:{start}-{end}]\n{body.strip()}\n\n"
        size = len(excerpt.encode("utf-8"))
        if size <= remaining:
            picked[start] = excerpt
            remaining -= size
        elif start == latest[1]:
            return ""
    return "".join(picked[start] for start in sorted(picked)).strip()


def words(text):
    return set(re.findall(r"\w{3,}", text.casefold()))


def auto_kickoff(body):
    return (body.startswith(("Citește ", "Reia ultima sarcină din extrasul istoric.")) and
            "Sesiunea precedentă a fost oprită automat" in body)


def sections(path):
    with path.open(encoding="utf-8", newline="") as file:
        lines = text_lines(file.read())
    header = lines.index("---\n")
    start = lines.index(TRANSCRIPT, header) + 1
    result = []
    current = None
    for index in range(start, len(lines)):
        line = lines[index]
        record = RECORD.match(line)
        if record or MARKER.match(line):
            current = None
        if record and record[1] in ("user", "assistant") and not record[2].startswith(METADATA):
            current = (record[1], index)
            result.append((current, []))
        if current:
            result[-1][1].append(record[2] + "\n" if record else line)
    entries = [(role, start + 1, start + len(body), "".join(body)) for (role, start), body in result]
    return header, lines, [entry for entry in entries if entry[0] != "user" or not auto_kickoff(entry[3])]


def resume_index(note, query="", *, resume=False, linked=(), inline=False):
    """Return locations only. A missing or unsuitable index leaves the original prompt usable."""
    note = Path(note)
    if note.is_symlink():
        return None
    root = note.parent
    header, lines, current = sections(note)
    latest = next((entry for entry in reversed(current) if entry[0] == "user"), None)
    if not query.strip() and latest:
        query = latest[3]
    keywords = words(query)
    if not keywords:
        return None

    def usable(entry):
        _, start, end, body = entry
        return end - start < 100 and len(body.encode("utf-8")) <= MAX_RANGE_BYTES

    def location(path, entry):
        _, start, end, _ = entry
        return [os.path.relpath(path.resolve(), root.resolve()), start, end]

    required = []
    excerpt = ""
    if resume:
        if not latest or not usable(latest) or header > 400:
            return None
        excerpt = recent_dialogue(current, latest) if inline else ""
        recent_reply = next((entry for entry in reversed(current) if entry[0] == "assistant"), None)
        start = min(latest[1], recent_reply[1]) if recent_reply else latest[1]
        # A contiguous suffix preserves the order of tool calls, results and interruptions.
        if len(lines) - start < 100 and len("".join(lines[start - 1:]).encode("utf-8")) <= MAX_RANGE_BYTES:
            required.append([note.name, start, len(lines)])
        elif excerpt:
            required.append([note.name, latest[1], latest[2]])
        else:
            return None

    ranked = []
    parents = root / "parents"
    ancestors = [] if parents.is_symlink() else sorted(parents.glob("*/HANDOFF.md"))
    for path in dict.fromkeys([note, *ancestors, *linked]):
        if path.is_symlink() or path.parent.is_symlink() or not path.is_file():
            continue
        entries = current if path == note else sections(path)[2]
        for entry in entries:
            if not usable(entry):
                continue
            score = len(keywords & words(entry[3]))
            ref = location(path, entry)
            if score and not (required and path == note and entry[1] >= required[0][1]):
                ranked.append((score, path == note, entry[1], ref))
    if not ranked and not required:
        return None
    result = {"header": header, "required": required,
              "matches": [ref for _, _, _, ref in sorted(ranked, reverse=True)[:MAX_RANGES]]}
    if excerpt:
        result["excerpt"] = excerpt
    return result


def print_index(note, query="", *, resume=False, linked=(), inline=False):
    try:
        index = resume_index(note, query, resume=resume, linked=linked, inline=inline)
    except (OSError, UnicodeError, ValueError):
        return  # Keep the existing full-note path for older or unreadable archives.
    if index:
        print("resume index:", json.dumps(index))
