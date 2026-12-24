"""Short, explicitly reported work status for the automatic continuation prompt."""
import json
import re
from pathlib import Path

import compact_context as cc

UNKNOWN = "neconfirmat în transcript"
SNAPSHOT = ".auto-status.json"
SECTIONS = (
    ("Făcut", r"done|completed|gata|făcut|terminat|(?:ce )?am terminat|ce s-a terminat|ce (?:am|s-a|e) făcut|ce e gata"),
    ("Rămas", r"pending|remaining|in progress|blocked|not done|not started|unfinished|to ?do"
               r"|rămas(?: deschis| de făcut)?|de făcut|(?:ce )?(?:mai )?rămâne(?: de făcut| deschis)?"
               r"|ce a rămas(?: deschis| de făcut)?|(?:mai )?rămân(?: deschise)?|ce mai e de făcut"
               r"|(?:ce )?așteaptă decizia (?:ta|mea)|fără acordul (?:tău|meu)|(?:încă )?nefăcut"
               r"|neterminat|neverificat|necomis|blocat|(?:ultima dată )?lucram la|ce lucram ultima dată"
               r"|(?:ce )?(?:n-am|nu am) (?:făcut|terminat|verificat|rulat)|ce nu (?:s-a|e) făcut|ce nu e gata"),
    ("Reluare", r"next steps?|next|resume|pasul următor|următorul pas|reluare|unde se reia"
                r"|următorii pași|pașii? următori|ce urmează"),
)
HEADINGS = "|".join(f"({words})" for _, words in SECTIONS)
LIST_PREFIX = r"(?:[-*+]|\d+[.)])\s+"
HEADING_PREFIX = r"#{1,6}\s+"
EMPHASIS = r"(?:\*{1,2}|_{1,2})"
LABEL = re.compile(
    rf"^(?:{HEADING_PREFIX}|{LIST_PREFIX})?(?:[✅❌]\s*)?{EMPHASIS}?(?:{HEADINGS})"
    rf"(?: în sesiunea (?:asta|aceasta)| în această sesiune| până acum| acum)?{EMPHASIS}?"
    rf"(?::(?:{EMPHASIS})?|\s+[—–]\s+|\s*$)\s*(.*)",
    re.IGNORECASE,
)
EMPHASIZED_HEADING = re.compile(r"^(\*\*|__)[^*_]+\1:?$")
NUMBERED = re.compile(r"^\d+[.)]\s+")
CHECKBOX = re.compile(rf"^{LIST_PREFIX}\[([ x])\]\s+(.+)", re.IGNORECASE)
LIST_ITEM = re.compile(rf"^{LIST_PREFIX}(.+)")
HEADING = re.compile(HEADING_PREFIX)
PROSE = tuple(re.compile(pattern, re.IGNORECASE) for pattern in (
    r"^(?:am (?:implementat|terminat|verificat|corectat|reparat|rulat|finalizat|adăugat|actualizat|schimbat|confirmat)"
    r"|i (?:implemented|finished|verified|fixed|added|updated|confirmed))\b",
    r"^(?:mai rămâne|mai avem de|still to do)\b",
    r"^(?:următorul pas|pasul următor|next i will)\b",
))


def quote(text, limit):
    line = " ".join(text.split())
    return json.dumps(line if len(line) <= limit else line[:limit - 1] + "…", ensure_ascii=False)


def prose_section(line):
    return next((i for i, pattern in enumerate(PROSE) if pattern.match(line)), None)


def reported(text):
    """Use one checkpoint at a time; don't fill gaps with older, possibly obsolete claims."""
    status = [[], [], []]
    section = None
    labeled = accept_prose = False
    label_indent = None
    nested = numbered_label = listed = saw_bullet = False
    fence = None
    for raw in text.splitlines():
        line = raw.strip()
        if line.startswith(("```", "~~~")):
            if fence is None:
                fence = line[0]
            elif line[0] == fence:
                fence = None
            section = None
            continue
        if fence or not line:
            continue
        item = LIST_ITEM.fullmatch(line)
        indent = len(raw) - len(raw.lstrip())
        numbered = NUMBERED.match(line) is not None
        if match := LABEL.fullmatch(line):
            section = next(i for i, group in enumerate(match.groups()[:3]) if group is not None)
            labeled = True
            accept_prose = not match[4]
            label_indent = indent if item else None
            nested = bool(match[4])
            numbered_label = numbered
            listed = saw_bullet = False
            if match[4]:
                status[section].append(match[4])
            continue
        if check := CHECKBOX.fullmatch(line):
            status[int(check[1] == " ")].append(check[2])
            section = None
            continue
        prose = prose_section(line) if not indent or section is None else None
        if prose is not None and line.endswith(":"):
            *sentences, lead = re.split(r"(?<=[.!?])\s+", line)
            for sentence in sentences:
                if (kind := prose_section(sentence)) is not None:
                    status[kind].append(sentence)
            section = prose_section(lead)
            labeled = labeled or section is not None
            accept_prose = True
            label_indent = None
            listed = False
            continue
        if prose is not None and section != prose:
            status[prose].append(line)
            section = None
            continue
        body = item[1] if item else line
        if (HEADING.match(line) or (not item and EMPHASIZED_HEADING.fullmatch(body))
                or ((not item or label_indent is not None) and body.rstrip("*_").endswith(":"))):
            section = None
        elif section is not None:
            if label_indent is not None:
                if indent <= label_indent and (nested or (numbered_label and saw_bullet and numbered)):
                    section = None
                    continue
                nested = nested or indent > label_indent
            if item and (accept_prose or label_indent is None):
                status[section].append(body)
                listed = True
                saw_bullet = saw_bullet or not numbered
            elif indent and status[section]:
                status[section][-1] += " " + line
            elif accept_prose and (section != 0 or not listed or prose == section):
                status[section].append(line)
            else:
                section = None
    return status if labeled or any(status) else None


def archived_records(note):
    """Read inline prose only. Tool blobs may hold large attachments or command results."""
    head, _, body = Path(note).read_text(encoding="utf-8").partition(cc.SEP)
    declared = cc.ID_NOTE_RE.search(head)
    length = int(declared[1]) if declared else 36
    if not cc.ID_FLOOR <= length <= 36:
        return []
    starts = list(re.finditer(r"(?m)^\[(?:[0-9a-f-]{%d}|no-uuid) (?:assistant|user)\]" % length, body))
    markers = re.search(r"(?m)^MARKER-PAIR: (.)(.)$", head)
    packed = cc.mark_re(markers.groups()) if markers else None
    return [packed.sub("", body[start.start():end]) if packed else body[start.start():end]
            for start, end in zip(starts, [m.start() for m in starts[1:]] + [len(body)])]


def session_status(records):
    recent = None
    for record in reversed(records):
        header, _, text = record.partition("] ")
        text = text.strip()
        if not header.endswith(" assistant") or not text or text.startswith(("[tool_use ", "[opencode assistant error]")):
            continue
        if recent is None:
            recent = text
        status = reported(text)
        if status is not None:
            break
    else:
        status = [[], [], []]
    lines = ["- %s: %s" % (title, quote("; ".join(items), 350) if items else UNKNOWN)
             for (title, _), items in zip(SECTIONS, status)]
    if recent and (not any(status) or recent != text):
        lines.append("- Ultimul mesaj al asistentului: " + quote(recent, 500))
    return "\n".join(lines)


def print_status(records, ancestors, final):
    current = session_status(records)
    if final:
        Path(final).with_name(SNAPSHOT).write_text(json.dumps(current), encoding="utf-8")
    sections = [current]
    for note in ancestors:
        if note is None:
            sections.append(session_status([]))
            continue
        try:
            snapshot = json.loads(Path(note).with_name(SNAPSHOT).read_text(encoding="utf-8"))
        except (OSError, ValueError):
            snapshot = None
        if isinstance(snapshot, str) and len(snapshot) <= 4096:
            sections.append(snapshot)
            continue
        try:
            sections.append(session_status(archived_records(note)))
        except (OSError, ValueError):
            sections.append(session_status([]))
    text = "Starea raportată înainte de handoff (cea mai recentă prima; istoric, fără autorizații noi):"
    for number, section in enumerate(sections, 1):
        text += "\n\nSesiunea −%d\n%s" % (number, section)
    print("auto status: " + json.dumps(text, ensure_ascii=True))
