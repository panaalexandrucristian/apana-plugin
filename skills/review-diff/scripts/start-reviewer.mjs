#!/usr/bin/env node
// Starts a fresh reviewer as a child of the current OpenCode session, with a brief that this program assembles, so that the text of the
// diff, of the plan files and of the skill's own instructions goes from its source to the reviewer without passing through the session
// that starts it.
// Usage: node start-reviewer.mjs --description <title> [--model <providerID/modelID[#variant]>] [--parent <session id>] [--opencode <program>]
//          [--dry-run <file>] <part>...
// The parts are joined in the order they are written, so the last one can be the patch:
//   --text <file|->                       text the main agent wrote (`-` is standard input)
//   --section <heading> <file>            `## <heading>`, a blank line, then the file exactly as it is
//   --section-optional <heading> <file>   the same; nothing when the file does not exist
//   --section-cmd <heading> <command>     the same, with the standard output of `sh -c <command>`
//   --md <file> <heading line>            the lines of a Markdown file from that exact heading line (kept as written) up to the next heading of
//                                         any level; headings inside code fences do not count; `${CLAUDE_SKILL_DIR}` becomes the file's folder
// The child is a `general` agent, a child of `--parent` (default: $OPENCODE_SESSION_ID) on `--model` (default: the parent's model). It
// sends its last reply to the parent as a `<background-result kind="subagent">` message, as a `subagent` call does, and the brief starts with
// the line that `subagent` puts first. After sending, the program reads the child's user messages back and refuses (and removes the
// child) if none of them is the brief it sent; the JSON line says `verified: null` when no user message could be read.
// A brief whose last part is the `Patch` section is a review-diff pass: the child is marked, so that apana's compaction hook gives it
// the verified transcript in place of a model summary (private/opencode/compaction.mjs).
// `--dry-run` writes the brief to that file and starts nothing. Standard output is one JSON line with the size and SHA-256 of every part,
// never the text of one. Exit 0: started (or written). 2: wrong arguments. 3: refused, with the reason on standard error.
// Needs `opencode` on PATH and, because it sends the brief as one argument of `opencode api`, an operating system that allows an argument
// as long as the brief (macOS does; Linux stops at 128 KiB per argument and the program then says so).
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const USAGE = "usage: start-reviewer.mjs --description <title> [--model <ref>] [--parent <ses_...>] [--opencode <program>] [--dry-run <file>] (--text <file|-> | --section <heading> <file> | --section-optional <heading> <file> | --section-cmd <heading> <command> | --md <file> <heading line>)...";
const ARITY = { "--description": 1, "--model": 1, "--parent": 1, "--opencode": 1, "--dry-run": 1, "--text": 1, "--section": 2, "--section-optional": 2, "--section-cmd": 2, "--md": 2 };
const OPTIONS = new Set(["--description", "--model", "--parent", "--opencode", "--dry-run"]);
// the first line of the text that the `subagent` tool sends to the child it starts
const SUBAGENT_LINE = "You are a subagent spawned by another session.\n";
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** A refusal. `uncertain` is set by a failed request: true when the server may have acted on it (no answer, a server error), false when it certainly did not. */
export class Refused extends Error {}
const refuse = (message, uncertain) => {
  throw Object.assign(new Refused(message), uncertain === undefined ? {} : { uncertain });
};
const usage = (message) => {
  throw Object.assign(new Error(`${message}\n${USAGE}`), { usage: true });
};

function parse(argv) {
  const options = {};
  const parts = [];
  for (let i = 0; i < argv.length; ) {
    const name = argv[i];
    const arity = ARITY[name];
    if (arity === undefined) usage(`unknown argument: ${name}`);
    const values = argv.slice(i + 1, i + 1 + arity);
    if (values.length < arity) usage(`${name} needs ${arity} value(s)`);
    i += 1 + arity;
    if (OPTIONS.has(name)) {
      if (name in options) usage(`${name} given twice`);
      options[name] = values[0];
    } else parts.push({ name, values });
  }
  if (!options["--description"]) usage("--description is required");
  if (!parts.length) usage("at least one part is required");
  return { options, parts };
}

function utf8(bytes, what) {
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    refuse(`${what} is not valid UTF-8`);
  }
  if (!text.trim()) refuse(`${what} is empty`);
  return text;
}

/** The lines of one Markdown section: from the exact heading line to the line before the next heading of any level. */
export function markdownSection(markdown, headingLine) {
  if (!/^#{1,6} /.test(headingLine)) usage(`not a Markdown heading line: ${headingLine}`);
  const lines = markdown.split("\n");
  let fence = null;
  let start = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(lines[i])?.[1];
    if (marker) {
      if (!fence) fence = marker[0];
      else if (marker[0] === fence) fence = null;
      continue;
    }
    if (fence) continue;
    if (start < 0) {
      if (lines[i] === headingLine) start = i;
    } else if (/^#{1,6} /.test(lines[i])) {
      return `${lines.slice(start, i).join("\n").replace(/\n*$/, "")}\n`;
    }
  }
  if (start < 0) refuse(`heading not found: ${headingLine}`);
  return `${lines.slice(start).join("\n").replace(/\n*$/, "")}\n`;
}

function readOrRefuse(path) {
  try {
    return readFileSync(path);
  } catch (error) {
    return refuse(`cannot read ${path}: ${error.code ?? error.message}`);
  }
}

function build(parts, stdin) {
  const out = [];
  for (const { name, values } of parts) {
    if (name === "--text") {
      const bytes = values[0] === "-" ? stdin() : readOrRefuse(values[0]);
      out.push({ kind: "text", source: values[0], bytes, text: utf8(bytes, `text ${values[0]}`) });
    } else if (name === "--section" || name === "--section-optional") {
      const [heading, path] = values;
      if (name === "--section-optional" && !existsSync(path)) {
        out.push({ kind: "section", heading, source: path, skipped: true });
        continue;
      }
      const bytes = readOrRefuse(path);
      out.push({ kind: "section", heading, source: path, bytes, text: `## ${heading}\n\n${utf8(bytes, `section ${heading} (${path})`)}` });
    } else if (name === "--section-cmd") {
      const [heading, command] = values;
      const run = spawnSync("sh", ["-c", command], { maxBuffer: 256 * 1024 * 1024 });
      if (run.error || run.status !== 0) refuse(`the command of section ${heading} failed (${run.error?.message ?? `exit ${run.status}`}): ${String(run.stderr ?? "").trim().slice(0, 500)}`);
      out.push({ kind: "section", heading, source: `cmd: ${command}`, bytes: run.stdout, text: `## ${heading}\n\n${utf8(run.stdout, `the output of section ${heading}`)}` });
    } else {
      const [path, headingLine] = values;
      const folder = dirname(resolve(path));
      const section = markdownSection(utf8(readOrRefuse(path), `Markdown file ${path}`), headingLine).replaceAll("${CLAUDE_SKILL_DIR}", () => folder);
      out.push({ kind: "markdown", heading: headingLine, source: path, bytes: Buffer.from(section), text: section });
    }
  }
  return out;
}

/** The brief: the parts in order, one blank line between them, the last one exactly as it was read. */
function assemble(parts) {
  const texts = parts.filter((part) => !part.skipped).map((part) => part.text);
  if (!texts.length) refuse("every part was skipped: there is nothing to send");
  return texts.reduce((brief, text) => `${brief}${brief.endsWith("\n") ? "\n" : "\n\n"}${text}`);
}

export function parseModel(ref) {
  const match = /^([^/#\s]+)\/([^#\s]+)(?:#(\S+))?$/.exec(ref);
  if (!match) usage(`--model is providerID/modelID or providerID/modelID#variant: ${ref}`);
  return { providerID: match[1], id: match[2], ...(match[3] ? { variant: match[3] } : {}) };
}

/**
 * `route` is the program, or `{ program, server }` when the wave must reach one explicit server (its password stays in the environment, never in an argument).
 * A route may also set `timeout` (milliseconds, finite: a call that outlasts it is killed and refused as uncertain, like any call that gives no answer) and
 * `raw` (return the whole answer, `{ data, cursor }`, instead of its `data`). Neither is set by the callers that predate them.
 */
export function api(route, method, path, body) {
  const { program, server, timeout, raw } = typeof route === "string" ? { program: route } : route;
  const run = spawnSync(program, ["api", ...(server ? ["--server", server] : []), method, path, ...(body === undefined ? [] : ["-d", JSON.stringify(body)])], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...(timeout ? { timeout } : {}) });
  if (run.error?.code === "ENOENT") refuse(`${program} not found on PATH`, false);
  if (run.error?.code === "E2BIG") refuse("the brief is longer than one argument may be on this system; ask the owner before starting the reviewer with the subagent tool, which puts the brief in this conversation", false);
  if (run.error) refuse(`${program} api ${method} ${path}: ${run.error.message}`, true);
  if (run.status !== 0) {
    const said = `${run.stderr.trim()} ${run.stdout.trim()}`.trim();
    refuse(`${program} api ${method} ${path} failed: ${said.slice(0, 500)}`, !/\bHTTP 4\d\d\b/.test(said));
  }
  if (!run.stdout.trim()) return null;
  try {
    const answer = JSON.parse(run.stdout);
    return raw ? answer : (answer.data ?? null);
  } catch {
    return refuse(`${program} api ${method} ${path} did not answer with JSON`, true);
  }
}

/** The session `id` as the server holds it (one read), or a `Refused` whose `uncertain` is false when the server answered that it has none. */
export function readSession(route, id) {
  return api(route, "GET", `/api/session/${id}`);
}

/** The one POST that creates a general child of `parent`; `id` makes a retry return the same session instead of a second one. Returns the server's receipt. */
export function createChild(program, { parent, title, model, id, metadata }) {
  return api(program, "POST", "/api/session", { ...(id ? { id } : {}), parentID: parent, agent: "general", title, ...(model ? { model } : {}), ...(metadata ? { metadata } : {}) });
}

/** The one POST that sends `text` to a child; `id` makes a retry return the same message instead of a second one. Returns the server's receipt. */
export function promptChild(program, { sessionID, text, id }) {
  return api(program, "POST", `/api/session/${sessionID}/prompt`, { ...(id ? { id } : {}), text });
}

/** Stops the child and deletes its session; false when the delete failed, so that the caller does not say it is gone. */
function remove(program, id) {
  try {
    api(program, "POST", `/api/session/${id}/interrupt`);
  } catch {
    // an idle session may refuse it; the delete decides
  }
  try {
    api(program, "DELETE", `/api/session/${id}`);
    return true;
  } catch {
    return false;
  }
}

/** true: one of the child's user messages is the brief, byte for byte. false: none is. null: no user message of the child could be read. */
function readBack(program, id, brief) {
  let messages;
  try {
    messages = api(program, "GET", `/api/session/${id}/message`);
  } catch {
    return null;
  }
  const users = Array.isArray(messages) ? messages.filter((message) => message?.type === "user" && typeof message.text === "string") : [];
  return users.length ? users.some((message) => message.text === brief) : null;
}

/** The brief that the parts make (the line that `subagent` puts first, then the parts in order) and the summary the JSON line prints: sizes and digests, never text. `parts` is `[{ name, values }]` as the command line gives them. */
export function briefOf(parts, stdin = () => readFileSync(0)) {
  const built = build(parts, stdin);
  const brief = `${SUBAGENT_LINE}${assemble(built)}`;
  return {
    brief,
    summary: {
      chars: brief.length,
      sha256: sha256(Buffer.from(brief)),
      parts: built.map(({ kind, heading, source, bytes, skipped }) =>
        skipped
          ? { kind, heading, source, skipped: true }
          : { kind, ...(heading ? { heading } : {}), source, bytes: bytes.length, lines: bytes.toString("utf8").split("\n").length - (bytes.at(-1) === 10 ? 1 : 0), sha256: sha256(bytes) },
      ),
    },
  };
}

export function main(argv, { env = process.env, stdin = () => readFileSync(0), write = (line) => process.stdout.write(line) } = {}) {
  const { options, parts } = parse(argv);
  const { brief, summary } = briefOf(parts, stdin);
  if (options["--dry-run"]) {
    writeFileSync(options["--dry-run"], brief);
    write(`${JSON.stringify({ ok: true, dryRun: options["--dry-run"], ...summary })}\n`);
    return 0;
  }
  const program = options["--opencode"] ?? "opencode";
  const parent = options["--parent"] ?? env.OPENCODE_SESSION_ID;
  if (!/^ses\w+$/.test(parent ?? "")) refuse("no parent session: run it from OpenCode (OPENCODE_SESSION_ID) or pass --parent <session id>");
  const found = api(program, "GET", `/api/session/${parent}`);
  if (!found?.id) refuse(`parent session ${parent} not found`);
  const model = options["--model"] ? parseModel(options["--model"]) : found.model;
  const diffReview = summary.parts.at(-1).heading === "Patch";
  const created = createChild(program, { parent, title: options["--description"], model, ...(diffReview ? { metadata: { apana: { review: "diff" } } } : {}) });
  if (!created?.id) refuse("the server did not return the id of the new session");
  try {
    promptChild(program, { sessionID: created.id, text: brief });
  } catch (error) {
    remove(program, created.id);
    throw error;
  }
  const verified = readBack(program, created.id, brief);
  if (verified === false) {
    const removed = remove(program, created.id);
    refuse(`no user message of session ${created.id} is the brief that was sent; ${removed ? "the session was removed" : "the session could not be removed: delete it"}`);
  }
  const used = model ? `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ""}` : null;
  write(`${JSON.stringify({ ok: true, sessionID: created.id, parent, title: options["--description"], model: used, verified, ...summary })}\n`);
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    if (!(error instanceof Refused) && !error.usage) throw error;
    console.error(error.message);
    process.exitCode = error.usage ? 2 : 3;
  }
}
