#!/usr/bin/env node
// Writes 05-files-read.md in a make-plan folder: the project files that the main agent and the subagents of this plan opened
// with the read tool or printed with a reader in a shell command (cat, nl, head, tail, sed, awk, less, more, bat), and the parts
// of each that reached the agent: for a shell command, the file's lines found in its output. Other shell output, search hits
// and failed reads are not listed.
// Usage: node files-read.mjs <plan-folder> --project <checkout>
// The evidence is what the platform stored: the Claude Code transcript and its subagents/ folder, or the OpenCode database
// (read by opencode-reads.py). The platform and the sessions come from `## Collection source` in 00-request.md, else from
// CLAUDE_CODE_SESSION_ID or OPENCODE_SESSION_ID. A subagent belongs to the plan when its brief has the line `Plan run: <folder>`.
// Exit 0: written; each coverage gap is printed as a `warning:` line. Exit 1: one line saying why nothing was written.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { attemptSetDigest, routeEvidence } from "./review-wave.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const NAME = "05-files-read.md";
const COMMAND = /<command-name>\/(?:apana:)?make-plan<\/command-name>/;
const SKILL = /^(?:apana:)?make-plan$/;
const TRAILER = /\n<!-- files-read\.mjs sha256:([0-9a-f]{64}) -->\n?$/;

export class CollectError extends Error {}

const home = (env) => env.HOME || homedir();
const expand = (p, env) => (p === "~" || p.startsWith("~/") ? join(home(env), p.slice(1)) : p);
const clean = (p, env) => resolve(expand(p.trim().replace(/^(['"])(.*)\1$/, "$2"), env)).replace(/(.)\/+$/, "$1");
const canon = (p) => {
  try {
    return realpathSync(p);
  } catch {
    const up = dirname(p);
    return up === p ? p : join(canon(up), basename(p));
  }
};
const local = (t) => {
  const d = new Date(t);
  const two = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
};

/** `## Collection source` of 00-request.md: { platform, sessions } or undefined. */
export function collectionSource(folder) {
  const path = join(folder, "00-request.md");
  if (!existsSync(path)) return undefined;
  const body = readFileSync(path, "utf8").match(/^## Collection source[ \t]*\n([\s\S]*?)(?=^## |(?![\s\S]))/m)?.[1];
  if (!body) return undefined;
  const platform = body.match(/^Platform: *(claude-code|opencode)\b/m)?.[1];
  // A variable name written instead of its value (`$OPENCODE_SESSION_ID`) names no session: the current one is used instead.
  const sessions = [...body.matchAll(/^Session: *(\S+)/gm)].map((m) => m[1]).filter((id) => !id.startsWith("$"));
  return { platform, sessions };
}

// ---- shell commands that print files ------------------------------------------------------------------------------------

const READERS = new Set(["cat", "nl", "head", "tail", "sed", "awk", "less", "more", "bat", "batcat"]);

/** The simple commands of a shell line as word lists, with heredoc bodies, redirections and their targets removed. */
function simpleCommands(command) {
  const lines = command.split("\n");
  const kept = [];
  for (let i = 0; i < lines.length; i++) {
    kept.push(lines[i]);
    const tags = [...lines[i].matchAll(/<<(-?)\s*(['"]?)([A-Za-z_][\w-]*)\2/g)];
    for (const [, dash, , tag] of tags) {
      while (i + 1 < lines.length && (dash ? lines[i + 1].trim() : lines[i + 1]) !== tag) i++;
      i++;
    }
  }
  const out = [];
  let words = [];
  let word = null;
  let quoted = false;
  const end = () => {
    if (word !== null) words.push({ text: word, plain: !quoted });
    word = null;
    quoted = false;
  };
  const cut = () => {
    end();
    if (words.length) out.push(words);
    words = [];
  };
  const s = kept.join("\n");
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "'" || c === '"') {
      const close = s.indexOf(c, i + 1);
      const stop = close < 0 ? s.length : close;
      word = (word ?? "") + s.slice(i + 1, stop);
      if (c === '"' && s.slice(i + 1, stop).includes("$")) word += "\0$";
      quoted = true;
      i = stop;
    } else if (c === "\\" && i + 1 < s.length) word = (word ?? "") + s[++i];
    else if (/[\s]/.test(c)) c === "\n" ? cut() : end();
    else if ("|&;()".includes(c)) cut();
    else if (c === ">" || c === "<") {
      // a redirection: drop it and its target, so `cat f > copy` reads nothing and `2>/dev/null` is no word
      const fd = word !== null && /^\d+$/.test(word) ? word : null;
      if (fd !== null) word = null;
      end();
      const stdout = c === ">" && (fd === null || fd === "1") && s[i + 1] !== "&";
      while (s[i + 1] === ">" || s[i + 1] === "&" || s[i + 1] === "<") i++;
      while (/[ \t]/.test(s[i + 1] ?? "")) i++;
      while (i + 1 < s.length && !/[\s|&;()<>]/.test(s[i + 1])) i++;
      if (stdout) words.push({ text: "\0>", plain: true });
    } else word = (word ?? "") + c;
  }
  cut();
  return out;
}

/** Ranges of file lines that appear, in order, in the output; line-number prefixes and `$` line ends are allowed. */
function shownRanges(fileLines, output) {
  const norm = (l) => l.replace(/\s+$/, "");
  const variants = (l) => {
    const raw = norm(l);
    const set = new Set([raw, raw.replace(/\$$/, "")]);
    // `cat -n` and `nl` put a tab after the number, `bat` a bar; `grep -n` (a colon) is a search hit, not a read
    const bare = l.replace(/^\s*\d+(?:\t| │ ?)/, "");
    if (bare !== l) set.add(norm(bare)).add(norm(bare).replace(/\$$/, ""));
    return set;
  };
  const out = output.split("\n").map(variants);
  const file = fileLines.map(norm);
  const at = new Map();
  file.forEach((l, i) => l.trim() && at.set(l, [...(at.get(l) || []), i]));
  const ranges = [];
  for (let j = 0; j < out.length; j++) {
    for (const v of out[j]) {
      for (const i of at.get(v) || []) {
        if (i > 0 && j > 0 && out[j - 1].has(file[i - 1])) continue;
        let k = 1;
        while (i + k < file.length && j + k < out.length && out[j + k].has(file[i + k])) k++;
        if (k >= 2 || file.length === 1 || file[i].replace(/\s/g, "").length >= 8) ranges.push([i + 1, i + k]);
      }
    }
  }
  return merge(ranges);
}

/**
 * The files that a shell command printed to the agent: { path, parts } for each existing file named as an argument of a reader
 * (cat, nl, head, tail, sed, awk, less, more, bat) whose lines appear in the output. A file that matches nothing was not
 * shown (the reader failed or its output went elsewhere), unless it changed after the command: then its part is unknown.
 */
export function shellReads({ command, output, cwd, t, env = process.env }) {
  let dir = cwd;
  const found = new Map();
  for (const words of simpleCommands(command || "")) {
    const [name, ...args] = words;
    const base = basename(name.text);
    const resolved = (w) => (w.text.includes("\0") || (w.plain && /[$*?[`]/.test(w.text)) ? undefined : resolve(dir || "/", expand(w.text, env)));
    if (base === "cd") {
      const target = args.length ? resolved(args[0]) : home(env);
      if (target && existsSync(target) && statSync(target).isDirectory()) dir = target;
      continue;
    }
    if (!READERS.has(base) || args.some((w) => w.text === "\0>")) continue;
    for (const w of args) {
      if (w.text.startsWith("-")) continue;
      const path = resolved(w);
      if (path && !found.has(path) && existsSync(path) && statSync(path).isFile()) found.set(path, statSync(path).mtimeMs);
    }
  }
  const reads = [];
  for (const [path, mtime] of found) {
    let content;
    try {
      content = readFileSync(path, "utf8");
    } catch {
      continue;
    }
    const lines = content.endsWith("\n") ? content.slice(0, -1).split("\n") : content.split("\n");
    if (!content.length) {
      reads.push({ path, parts: { whole: true } });
      continue;
    }
    const ranges = shownRanges(lines, output || "");
    if (ranges.length) reads.push({ path, parts: ranges.length === 1 && ranges[0][0] === 1 && ranges[0][1] >= lines.length ? { whole: true } : { lines: ranges, total: lines.length } });
    else if (t !== undefined && mtime > t) reads.push({ path, parts: { unknown: true, changed: true } });
  }
  return reads;
}

// ---- Claude Code --------------------------------------------------------------------------------------------------------

const claudeProjects = (env) => env.CLAUDE_PROJECTS_DIR || join(env.CLAUDE_CONFIG_DIR || join(home(env), ".claude"), "projects");

function claudeTranscript(projects, id) {
  const hits = existsSync(projects) ? readdirSync(projects).map((d) => join(projects, d, `${id}.jsonl`)).filter((p) => existsSync(p)) : [];
  if (hits.length > 1) throw new CollectError(`${hits.length} transcripts named ${id}.jsonl under ${projects}; cannot tell which one is this session.`);
  return hits[0];
}

const records = (path) =>
  readFileSync(path, "utf8")
    .split("\n")
    .flatMap((line) => {
      try {
        return line.trim() ? [JSON.parse(line)] : [];
      } catch {
        return [];
      }
    });

const textOf = (content) => (typeof content === "string" ? content : Array.isArray(content) ? content.map((b) => (b?.type === "text" ? b.text : "")).join("\n") : "");

function pageRanges(pages) {
  const ranges = String(pages)
    .split(",")
    .map((s) => s.trim().match(/^(\d+)(?:-(\d+))?$/))
    .map((m) => m && [Number(m[1]), Number(m[2] ?? m[1])]);
  return ranges.every((r) => r && r[0] >= 1 && r[0] <= r[1]) ? ranges : undefined;
}

/** What one successful Read returned, from its structured result, else from the numbered lines of its text. */
/** Lines of a file not changed since time t, not counting the empty one after a final newline; undefined if unknown. */
function linesAt(path, t) {
  try {
    if (!path || t === undefined || statSync(path).mtimeMs > t) return undefined;
    const content = readFileSync(path, "utf8");
    return content === "" ? 0 : (content.endsWith("\n") ? content.slice(0, -1) : content).split("\n").length;
  } catch {
    return undefined;
  }
}

/**
 * Claude Code's Read numbers the empty line after a final newline too, and a subagent's transcript keeps only the numbered
 * text: a range is measured against the file, when it has not changed since, to drop that line and to see a whole file.
 */
function claudeParts(input, result, path, t) {
  const parts = claudeExtent(input, result);
  const n = parts.lines ? linesAt(path, t) : undefined;
  if (n === undefined) return parts;
  const [a, b] = parts.lines[0];
  if (a === 1 && b >= n) return { whole: true };
  return a > n ? { none: true } : { lines: [[a, Math.min(b, n)]], total: n };
}

function claudeExtent(input, result) {
  const x = result.extra;
  if (x && typeof x === "object") {
    const f = x.file;
    if (x.type === "text" && f && [f.startLine, f.numLines, f.totalLines].every(Number.isInteger)) {
      if (f.numLines === 0) return f.totalLines === 0 ? { whole: true } : { none: true };
      if (f.startLine === 1 && f.numLines >= f.totalLines) return { whole: true };
      return { lines: [[f.startLine, f.startLine + f.numLines - 1]], total: f.totalLines };
    }
    if (x.type === "image" || x.type === "notebook") return { whole: true };
    if (x.type === "pdf" && input.pages === undefined) return { whole: true };
    if (x.type === "pdf" && pageRanges(input.pages)) return { pages: pageRanges(input.pages) };
  }
  const numbers = [...textOf(result.content).matchAll(/^ *(\d+)\t/gm)].map((m) => Number(m[1]));
  return numbers.length ? { lines: [[numbers[0], numbers[numbers.length - 1]]] } : { unknown: true };
}

/** One Claude Code transcript as the events the collector uses. Replayed records are counted once, by tool_use id. */
function claudeEvents(path, { child = false, env = process.env } = {}) {
  const calls = new Map();
  const results = new Map();
  const events = [];
  for (const r of records(path)) {
    if (r.isSidechain && !child) continue;
    const t = Date.parse(r.timestamp);
    const content = r.message?.content;
    if (r.type === "user" && COMMAND.test(textOf(content))) events.push({ t, kind: "start", what: "/apana:make-plan command" });
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (r.type === "assistant" && b?.type === "tool_use" && b.id && !calls.has(b.id)) calls.set(b.id, { t, id: b.id, name: b.name, input: b.input || {}, cwd: r.cwd });
      if (r.type === "user" && b?.type === "tool_result" && !results.has(b.tool_use_id)) results.set(b.tool_use_id, { error: Boolean(b.is_error), content: b.content, extra: r.toolUseResult });
    }
  }
  for (const call of calls.values()) {
    const { t, id, name, input, cwd } = call;
    const result = results.get(id);
    const ok = result ? !result.error : null;
    if (name === "Skill" && SKILL.test(String(input.skill ?? "")) && ok) events.push({ t, kind: "start", what: "make-plan skill" });
    else if (name === "Bash") {
      events.push({ t, kind: "shell", command: String(input.command ?? ""), ok: ok === true });
      if (result) for (const r of shellReads({ command: input.command, output: textOf(result.content), cwd: cwd || input.cwd, t, env })) events.push({ t, kind: "read", id, ok: true, ...r });
    }
    else if (name === "Agent" || name === "Task") {
      const planRun = String(input.prompt ?? "").match(/^Plan run: (.+?)\s*$/m)?.[1];
      events.push({ t, kind: "launch", id, child: result?.extra?.agentId, description: input.description || name, planRun });
    } else if (name === "Read") {
      const filePath = result?.extra?.file?.filePath || input.file_path;
      events.push({ t, kind: "read", id, path: filePath, ok, parts: ok ? claudeParts(input, result, filePath, t) : undefined });
    } else if (name === "Write") events.push({ t, kind: "write", path: String(input.file_path ?? ""), ok: ok === true });
  }
  return events.sort((a, b) => a.t - b.t);
}

function claudeSource(sessions, env) {
  const projects = claudeProjects(env);
  const mains = [];
  const agents = new Map();
  for (const id of sessions) {
    const path = claudeTranscript(projects, id);
    if (!path) {
      mains.push({ id, missing: true, events: [] });
      continue;
    }
    mains.push({ id, events: claudeEvents(path, { env }) });
    const dir = join(dirname(path), id, "subagents");
    for (const name of existsSync(dir) ? readdirSync(dir).filter((n) => n.endsWith(".meta.json")) : []) {
      try {
        const meta = JSON.parse(readFileSync(join(dir, name), "utf8"));
        const file = join(dir, name.replace(/\.meta\.json$/, ".jsonl"));
        if (meta.toolUseId && existsSync(file)) agents.set(meta.toolUseId, { id: name.slice(6, -10), file });
      } catch {
        // an unreadable meta file leaves its child unresolved, which is reported
      }
    }
    for (const name of existsSync(dir) ? readdirSync(dir).filter((n) => /^agent-.+\.jsonl$/.test(n)) : []) agents.set(`agent:${name.slice(6, -6)}`, { id: name.slice(6, -6), file: join(dir, name) });
  }
  const child = (launch) => {
    const found = agents.get(launch.id) || (launch.child && agents.get(`agent:${launch.child}`));
    return found && { id: found.id, events: claudeEvents(found.file, { child: true, env }) };
  };
  return { mains, child };
}

// ---- OpenCode ------------------------------------------------------------------------------------------------------------

/** One stored OpenCode read result as { path, parts }, or { dir: true } for a directory listing. */
function openCodeRead(e, directory) {
  const abs = (p) => (p && !isAbsolute(p) ? resolve(directory || "/", p) : p);
  const lines = e.header.match(/^Read file (.+), lines (\d+)-(\d+)$/);
  const truncated = e.truncated || /^\[Output truncated\b/.test(e.footer || "");
  if (lines) {
    const [a, b] = [Number(lines[2]), Number(lines[3])];
    return { path: abs(lines[1]), parts: a === 1 && !truncated ? { whole: true } : { lines: [[a, b]] } };
  }
  const empty = e.header.match(/^Read file (.+), 0 lines$/);
  if (empty) return { path: abs(empty[1]), parts: e.offset > 1 ? { none: true } : { whole: true } };
  if (/^Read directory /.test(e.header)) return { dir: true };
  if (/^(Image|PDF) read successfully$/.test(e.header)) return { path: abs(e.path), parts: { whole: true } };
  return { path: abs(e.path), parts: { unknown: true } };
}

function openCodeEvents(session, env) {
  const out = [];
  for (const e of session.events) {
    if (e.kind === "user") {
      if (/^\/(?:apana:)?make-plan\b/.test(e.text) || (e.skills || []).includes("make-plan")) out.push({ t: e.t, kind: "start", what: "/apana:make-plan command" });
      continue;
    }
    const ok = e.status === "completed";
    if (e.name === "skill" && ok && SKILL.test(String(e.skill ?? ""))) out.push({ t: e.t, kind: "start", what: "make-plan skill" });
    else if (e.name === "shell" || e.name === "bash") {
      out.push({ t: e.t, kind: "shell", command: String(e.command ?? ""), ok: ok && (e.exit === 0 || e.exit === undefined || e.exit === null) });
      const cwd = e.workdir ? resolve(session.directory || "/", expand(e.workdir, env)) : session.directory;
      if (ok || e.status === "error") for (const r of shellReads({ command: e.command, output: e.output, cwd, t: e.t, env })) out.push({ t: e.t, kind: "read", id: e.id, ok: true, ...r });
    }
    else if (e.name === "write") out.push({ t: e.t, kind: "write", path: e.path ? resolve(session.directory || "/", expand(e.path, env)) : "", ok });
    else if (e.name === "subagent") out.push({ t: e.t, kind: "launch", id: e.id, child: e.child, description: e.description || "subagent", planRun: e.planRun ?? undefined });
    else if (e.name === "read") {
      if (!ok) {
        out.push({ t: e.t, kind: "read", id: e.id, path: e.path, ok: e.status === "error" ? false : null });
        continue;
      }
      const read = openCodeRead(e, session.directory);
      if (!read.dir) out.push({ t: e.t, kind: "read", id: e.id, path: read.path, ok: true, parts: read.parts });
    }
  }
  return out.sort((a, b) => a.t - b.t);
}

function openCodeSource(sessions, chainFrom, folder, env) {
  // the run's folder is passed in both modes: its wave.json names the reviewers of a review wave, which no stdout is needed to find
  // the database that the operator's route evidence names is the one that holds these histories (the reader's own default is the user's)
  let route;
  try {
    route = routeEvidence({ ...process.env, ...env });
  } catch (e) {
    throw new CollectError(e.message);
  }
  const args = [...(sessions.length ? sessions.flatMap((s) => ["--session", s]) : ["--chain", chainFrom, "--folder", folder]), "--wave-run", folder, ...(route ? ["--db", route.db] : [])];
  let data;
  try {
    data = JSON.parse(execFileSync("python3", ["-B", join(HERE, "opencode-reads.py"), ...args], { encoding: "utf8", env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 30 }));
  } catch (e) {
    throw new CollectError(`the OpenCode history cannot be read: ${(e.stderr || e.message || "").toString().trim().split("\n").pop()}`);
  }
  const mains = data.sessions.map((s) => ({ id: s.id, events: openCodeEvents(s, env) }));
  const child = (launch) => {
    const s = launch.child && data.children[launch.child];
    return s && { id: s.id, events: openCodeEvents(s, env) };
  };
  return { mains, child, gaps: (data.waveGaps || []).map((gap) => `missing reviewer attribution: ${gap}`), waveAttempts: data.waveAttempts || [] };
}

// ---- the list ------------------------------------------------------------------------------------------------------------

function merge(ranges) {
  const out = [];
  for (const [a, b] of [...ranges].sort((x, y) => x[0] - y[0] || x[1] - y[1])) {
    const last = out[out.length - 1];
    if (last && a <= last[1] + 1) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

function partsText(list) {
  if (list.some((p) => p.whole)) return "whole file";
  const out = [];
  const lines = merge(list.flatMap((p) => p.lines || []));
  // parts that together cover a file of known length are the whole file
  const total = list.find((p) => p.total)?.total;
  if (total && lines.length === 1 && lines[0][0] === 1 && lines[0][1] >= total && !list.some((p) => p.unknown || p.pages)) return "whole file";
  const pages = merge(list.flatMap((p) => p.pages || []));
  if (lines.length) out.push(`lines ${lines.map(([a, b]) => `${a}-${b}`).join(", ")}`);
  if (pages.length) out.push(`pages ${pages.map(([a, b]) => `${a}-${b}`).join(", ")}`);
  if (list.some((p) => p.unknown)) out.push("extent unavailable");
  return out.length ? out.join("; ") : "no lines returned";
}

const pathText = (rel) => (rel.includes("`") ? `\`\` ${rel} \`\`` : `\`${rel}\``);
const sign = (body) => `${body}\n<!-- files-read.mjs sha256:${createHash("sha256").update(body).digest("hex")} -->\n`;

/** True when text is a list this script wrote and nobody edited since. */
export function generatedIntact(text) {
  const m = text.match(TRAILER);
  return Boolean(m) && createHash("sha256").update(text.slice(0, m.index)).digest("hex") === m[1];
}

/** The list for one plan folder: { text, files, sections, gaps }. Throws CollectError when there is no evidence to read. */
export function collect({ folder, project, env = process.env, now = Date.now(), participants = [] }) {
  const dir = clean(folder, env);
  const root = canon(clean(project, env));
  const recorded = collectionSource(dir);
  const gaps = [];
  let platform = recorded?.platform;
  const current = { "claude-code": env.CLAUDE_CODE_SESSION_ID, opencode: env.OPENCODE_SESSION_ID };
  if (!platform) {
    if (current["claude-code"] && current.opencode) throw new CollectError("both CLAUDE_CODE_SESSION_ID and OPENCODE_SESSION_ID are set and 00-request.md has no `## Collection source`; cannot tell which conversation made this plan.");
    platform = current["claude-code"] ? "claude-code" : current.opencode ? "opencode" : undefined;
    if (!platform) throw new CollectError("no `## Collection source` in 00-request.md and no CLAUDE_CODE_SESSION_ID or OPENCODE_SESSION_ID; cannot tell which conversation made this plan.");
  }
  const sessions = [...(recorded?.sessions || [])];
  if (current[platform] && sessions.length && !sessions.includes(current[platform])) {
    sessions.push(current[platform]);
    gaps.push(`the current session ${current[platform]} was not recorded in 00-request.md; its reads are listed`);
  }
  if (!sessions.length && platform === "claude-code" && current[platform]) sessions.push(current[platform]);
  const source = platform === "claude-code" ? claudeSource(sessions, env) : openCodeSource(sessions, current.opencode, dir, env);
  if (!source.mains.length) throw new CollectError(`no ${platform} session to read for this plan.`);
  gaps.push(...(source.gaps ?? []));
  for (const s of source.mains) if (s.missing) gaps.push(`the history of session ${s.id} was not found`);
  if (source.mains.every((s) => s.missing)) throw new CollectError(`no transcript of ${sessions.join(", ")} under ${claudeProjects(env)}.`);

  // The run: from the make-plan start that precedes the creation of this folder, to the next start or now.
  // `mkdir <folder>`, or, when that was refused or skipped, the first write of a file into the folder (which creates it)
  const mkdir = (e) => e.kind === "shell" && e.ok && /^mkdir\s+/.test(e.command) && !/\s-p\b/.test(e.command) && clean(e.command.replace(/^mkdir\s+/, ""), env) === dir;
  const wrote = (e) => e.kind === "write" && e.ok && e.path && clean(dirname(e.path), env) === dir;
  const made = source.mains.some((s) => s.events.some(mkdir)) ? mkdir : wrote;
  let origin = source.mains.findIndex((s) => s.events.some(made));
  let from;
  let fromWhat;
  if (origin >= 0) {
    const t = source.mains[origin].events.find(made).t;
    const start = source.mains[origin].events.filter((e) => e.kind === "start" && e.t <= t).pop();
    if (start) [from, fromWhat] = [start.t, start.what];
    else {
      [from, fromWhat] = [t, "plan folder created, no start found"];
      gaps.push("no make-plan start was found before the plan folder was created; earlier reads are not listed");
    }
  } else {
    origin = 0;
    const m = basename(dir).match(/^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})/);
    if (!m) throw new CollectError(`the creation of ${dir} was not found in ${source.mains.map((s) => s.id).join(", ")}, and its name has no time.`);
    from = new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
    fromWhat = "folder time, no start found";
    gaps.push("the creation of the plan folder was not found; the folder name's time is used as the start");
  }
  const mains = source.mains.slice(origin);
  const next = mains.flatMap((s) => s.events).filter((e) => e.kind === "start" && e.t > from).sort((a, b) => a.t - b.t)[0];
  const until = next && next.t < now ? next.t : now;
  const inRun = (e) => e.t >= from && e.t < until;

  const outside = { n: 0 };
  const entries = (events) => {
    const files = new Map();
    for (const e of events.filter((x) => x.kind === "read" && inRun(x))) {
      if (e.ok === false) continue;
      if (e.ok === null) {
        gaps.push(`the read of ${e.path ?? "a file"} (${e.id}) has no recorded result`);
        continue;
      }
      if (!e.path) {
        gaps.push(`a successful read (${e.id}) has no path`);
        continue;
      }
      const rel = relative(root, canon(clean(e.path, env)));
      if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
        outside.n += 1;
        continue;
      }
      if (e.parts.changed) gaps.push(`${rel} changed after shell command ${e.id} printed it, so the lines it showed are unavailable`);
      else if (e.parts.unknown) gaps.push(`the part of ${rel} returned by read ${e.id} is unavailable`);
      files.set(rel, [...(files.get(rel) || []), e.parts]);
    }
    return [...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([rel, parts]) => `- ${pathText(rel)}: ${partsText(parts)}`);
  };

  const sections = [{ title: "Main agent", lines: entries(mains.flatMap((s) => s.events)) }];
  const launches = mains.flatMap((s) => s.events).filter((e) => e.kind === "launch" && inRun(e));
  const ours = launches.filter((l) => (l.planRun && clean(l.planRun, env) === dir) || participants.includes(l.child) || participants.includes(l.id));
  const counts = new Map();
  for (const l of ours) counts.set(l.description, (counts.get(l.description) || 0) + 1);
  for (const l of ours) {
    const child = source.child(l);
    const title = `Subagent: ${l.description}${counts.get(l.description) > 1 ? ` (${child?.id || l.child || l.id})` : ""}`;
    if (!child) {
      gaps.push(`the history of subagent "${l.description}" (${l.child || l.id}) is unavailable`);
      continue;
    }
    sections.push({ title, lines: entries(child.events) });
  }
  const body = [
    "# Files read",
    "",
    `Project: ${root}`,
    `Sessions: ${mains.map((s) => s.id).join(", ")}`,
    `From: ${local(from)} (${fromWhat}) to ${local(until)} (${until === now ? "collection" : "next make-plan start"})`,
    `Outside the project: ${outside.n} reads, not listed`,
    `Other subagents: ${launches.length - ours.length}, not listed`,
    ...(source.waveAttempts?.length ? [`Review waves: ${source.waveAttempts.length} reviewer attempts committed (sha256 ${attemptSetDigest(source.waveAttempts)})`] : []),
    `Coverage: ${gaps.length ? `incomplete: ${[...new Set(gaps)].join("; ")}` : "complete"}`,
    ...sections.flatMap(({ title, lines }) => ["", `## ${title}`, ...(lines.length ? lines : ["None."])]),
  ].join("\n");
  return { text: sign(body), files: new Set(sections.flatMap((s) => s.lines)).size, sections: sections.length, gaps: [...new Set(gaps)] };
}

/** Writes the list through a temporary sibling, so a failed run never leaves half a file. Refuses to replace a list that was edited. */
export function publish(folder, text) {
  const target = join(folder, NAME);
  if (existsSync(target) && !generatedIntact(readFileSync(target, "utf8"))) throw new CollectError(`${NAME} exists and was not written by files-read.mjs, or was edited since; ask the owner before replacing it.`);
  const tmp = join(folder, `.${NAME}.${process.pid}.tmp`);
  writeFileSync(tmp, text);
  renameSync(tmp, target);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [folder, ...rest] = process.argv.slice(2);
  const at = rest.indexOf("--project");
  const project = at >= 0 ? rest[at + 1] : undefined;
  if (!folder || !project || rest.length !== 2) {
    console.error("usage: files-read.mjs <plan-folder> --project <checkout>");
    process.exit(2);
  }
  try {
    if (!existsSync(folder)) throw new CollectError(`${folder}: the folder does not exist.`);
    const { text, files, sections, gaps } = collect({ folder, project });
    publish(folder, text);
    console.log(`OK: wrote ${NAME} (${files} files, ${sections} sections)`);
    for (const gap of gaps) console.log(`warning: ${gap}`);
  } catch (e) {
    if (!(e instanceof CollectError)) throw e;
    console.log(e.message);
    process.exit(1);
  }
}
