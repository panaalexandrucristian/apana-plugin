import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { utimesSync } from "node:fs";
import { checkPlan } from "../../../skills/make-plan/scripts/check-plan.mjs";
import { collect, CollectError, shellReads } from "../../../skills/make-plan/scripts/files-read.mjs";

process.env.TZ = "UTC";
const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "skills", "make-plan", "scripts", "files-read.mjs");
const temps = [];
after(() => temps.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const temp = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "make-plan-files-read-")));
  temps.push(dir);
  return dir;
};
const NOW = Date.parse("2026-12-07T13:00:00Z");
const ms = (min) => Date.parse("2026-12-07T12:00:00Z") + min * 60000;

// A plan folder and a project, both empty: the collector only reads what the platform stored.
function setup(source) {
  const base = temp();
  const project = join(base, "greet");
  const folder = join(base, "plans", "20261207-120100-greet");
  mkdirSync(project, { recursive: true });
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "00-request.md"), `## Request\nAdd greetAll.\n\n## Owner decisions\nNo functional questions: clear.\n${source ? `\n## Collection source\n${source}\n` : ""}`);
  return { base, project, folder };
}

// ---- Claude Code transcripts -----------------------------------------------------------------------------------------------
const stamp = (min) => new Date(ms(min)).toISOString();
const call = (min, id, name, input, extra) => ({ type: "assistant", ...extra, timestamp: stamp(min), message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] } });
const result = (min, id, toolUseResult, { error = false, content = "ok", ...extra } = {}) => ({ type: "user", ...extra, timestamp: stamp(min), message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: error, content }] }, toolUseResult });
const text = (filePath, startLine, numLines, totalLines) => ({ type: "text", file: { filePath, content: "", startLine, numLines, totalLines } });
const read = (min, id, path, toolUseResult, opts) => [call(min, id, "Read", { file_path: path }, opts), result(min, id, toolUseResult, opts)];
const command = (min) => ({ type: "user", timestamp: stamp(min), message: { role: "user", content: "<command-message>apana:make-plan</command-message>\n<command-name>/apana:make-plan</command-name>\n<command-args>add greetAll</command-args>" } });
const launch = (min, id, description, prompt, agentId) => [call(min, id, "Agent", { description, prompt, subagent_type: "general-purpose" }), result(min, id, { status: "completed", agentId })];
const jsonl = (path, rows) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, rows.flat().map((r) => JSON.stringify(r)).join("\n") + "\n");
};
const agent = (dir, id, toolUseId, description, rows) => {
  writeFileSync(join(dir, `agent-${id}.meta.json`), JSON.stringify({ agentType: "general-purpose", description, toolUseId }));
  jsonl(join(dir, `agent-${id}.jsonl`), rows.flat().map((r) => ({ ...r, isSidechain: true, agentId: id })));
};

function claudeFixture(projects, { project, folder }) {
  const p = (rel) => join(project, rel);
  const run = `Plan run: ${folder}\nStandards helper. Read the project.`;
  const main = [
    read(0, "r-old", p("old.mjs"), text(p("old.mjs"), 1, 3, 3)),
    launch(0, "l-old", "Old helper", run, "a0"),
    command(1),
    call(2, "m-fail", "Bash", { command: `mkdir ${folder}` }),
    result(2, "m-fail", undefined, { error: true, content: "mkdir: File exists" }),
    call(3, "m-ok", "Bash", { command: `mkdir ${folder}` }),
    result(3, "m-ok", { stdout: "", stderr: "" }),
    read(4, "r1", p("src/greet.mjs"), text(p("src/greet.mjs"), 1, 10, 10)),
    call(4, "r1", "Read", { file_path: p("src/greet.mjs") }),
    read(5, "r2", p("test/greet.test.mjs"), text(p("test/greet.test.mjs"), 1, 20, 60)),
    read(6, "r3", p("test/greet.test.mjs"), text(p("test/greet.test.mjs"), 15, 26, 60)),
    read(7, "r4", "/etc/hosts", text("/etc/hosts", 1, 9, 9)),
    read(8, "r5", p("secret.mjs"), "Error: denied", { error: true, content: "<tool_use_error>denied</tool_use_error>" }),
    call(9, "b1", "Bash", { command: `cat ${p("package.json")}` }),
    result(9, "b1", { stdout: "{}" }),
    read(10, "r6", p("test/greet.test.mjs"), text(p("test/greet.test.mjs"), 50, 11, 60)),
    read(11, "r7", p("docs/a.md"), undefined, { content: "     3\tthree\n     4\tfour" }),
    read(12, "r8", p("img.png"), { type: "image", file: { base64: "", type: "image/png" } }),
    read(13, "r9", p("notes.txt"), text(p("notes.txt"), 9, 0, 5)),
    launch(15, "l1", "Standards helper", run, "a1"),
    launch(16, "l2", "Advisor", "Advise on the plan.", "a2"),
    launch(17, "l3", "Reviewer round 1", `Independent review pass: review the current plan.\nPlan run: ${folder}\n`, "rv1"),
    launch(18, "l4", "Reviewer round 1", `Independent review pass: review the current plan.\nPlan run: ${folder}\n`, "rv2"),
    launch(19, "l5", "Draft the approaches", `Quoted earlier brief:\n> Plan run: /elsewhere\nPlan run: ${folder}\n`, "w1"),
    command(30),
    read(31, "r10", p("late.mjs"), text(p("late.mjs"), 1, 2, 2)),
  ];
  const session = join(projects, "-greet", "S1.jsonl");
  jsonl(session, main);
  const agents = join(projects, "-greet", "S1", "subagents");
  mkdirSync(agents, { recursive: true });
  agent(agents, "a0", "l-old", "Old helper", [read(0, "c0", p("old2.mjs"), text(p("old2.mjs"), 1, 1, 1))]);
  agent(agents, "a1", "l1", "Standards helper", [read(15, "c1", p("package.json"), text(p("package.json"), 1, 4, 4))]);
  agent(agents, "a2", "l2", "Advisor", [read(16, "c2", p("advisor.mjs"), text(p("advisor.mjs"), 1, 4, 4))]);
  agent(agents, "rv1", "l3", "Reviewer round 1", [read(17, "c3", p("src/greet.mjs"), text(p("src/greet.mjs"), 1, 5, 10))]);
  agent(agents, "rv2", "l4", "Reviewer round 1", [call(18, "c4", "Bash", { command: "ls" }), result(18, "c4", { stdout: "" })]);
  agent(agents, "w1", "l5", "Draft the approaches", [read(19, "c5", p("src/a`b.mjs"), text(p("src/a`b.mjs"), 1, 2, 2))]);
  return session;
}

const claudeExpected = (project) => `# Files read

Project: ${project}
Sessions: S1
From: 2026-12-07 12:01:00 (/apana:make-plan command) to 2026-12-07 12:30:00 (next make-plan start)
Outside the project: 1 reads, not listed
Other subagents: 1, not listed
Coverage: complete

## Main agent
- \`docs/a.md\`: lines 3-4
- \`img.png\`: whole file
- \`notes.txt\`: no lines returned
- \`src/greet.mjs\`: whole file
- \`test/greet.test.mjs\`: lines 1-40, 50-60

## Subagent: Standards helper
- \`package.json\`: whole file

## Subagent: Reviewer round 1 (rv1)
- \`src/greet.mjs\`: lines 1-5

## Subagent: Reviewer round 1 (rv2)
None.

## Subagent: Draft the approaches
- \`\` src/a\`b.mjs \`\`: whole file`;
const body = (out) => out.text.replace(/\n<!-- files-read\.mjs sha256:[0-9a-f]{64} -->\n$/, "");

describe("files-read.mjs in Claude Code", () => {
  it("lists the reads of the main agent and of the plan's subagents, with the parts returned, and nothing else", () => {
    const s = setup("Platform: claude-code\nSession: S1");
    const projects = join(s.base, "projects");
    claudeFixture(projects, s);
    const out = collect({ folder: s.folder, project: s.project, env: { HOME: s.base, CLAUDE_PROJECTS_DIR: projects }, now: NOW });
    assert.equal(body(out), claudeExpected(s.project));
    assert.deepEqual(out.gaps, []);
  });

  it("finds the session from CLAUDE_CODE_SESSION_ID under CLAUDE_CONFIG_DIR when 00-request.md records none", () => {
    const s = setup();
    claudeFixture(join(s.base, "config", "projects"), s);
    const out = collect({ folder: s.folder, project: s.project, env: { HOME: s.base, CLAUDE_CONFIG_DIR: join(s.base, "config"), CLAUDE_CODE_SESSION_ID: "S1" }, now: NOW });
    assert.equal(body(out), claudeExpected(s.project));
  });

  it("refuses to guess when both platforms' session ids are set and nothing is recorded", () => {
    const s = setup();
    assert.throws(() => collect({ folder: s.folder, project: s.project, env: { HOME: s.base, CLAUDE_CODE_SESSION_ID: "S1", OPENCODE_SESSION_ID: "ses_x" }, now: NOW }), CollectError);
  });

  it("follows a recorded continuation by full id and marks missing evidence as incomplete", () => {
    const s = setup("Platform: claude-code\nSession: S1\nSession: S2");
    const projects = join(s.base, "projects");
    const p = (rel) => join(s.project, rel);
    jsonl(join(projects, "-greet", "S1.jsonl"), [command(1), call(2, "m", "Bash", { command: `mkdir ${s.folder}` }), result(2, "m", {}), read(3, "a", p("a.mjs"), text(p("a.mjs"), 1, 1, 1)), launch(4, "l9", "Layers helper", `Plan run: ${s.folder}`, "gone"), call(5, "lost", "Read", { file_path: p("lost.mjs") })]);
    jsonl(join(projects, "-greet", "S2.jsonl"), [read(20, "b", p("b.mjs"), text(p("b.mjs"), 1, 1, 1)), read(21, "u", p("u.bin"), undefined, { content: "binary" })]);
    jsonl(join(projects, "-greet", "S20.jsonl"), [read(22, "c", p("c.mjs"), text(p("c.mjs"), 1, 1, 1))]);
    const out = collect({ folder: s.folder, project: s.project, env: { HOME: s.base, CLAUDE_PROJECTS_DIR: projects }, now: NOW });
    assert.match(out.text, /^Sessions: S1, S2$/m);
    assert.match(out.text, /^- `a\.mjs`: whole file\n- `b\.mjs`: whole file\n- `u\.bin`: extent unavailable$/m);
    assert.doesNotMatch(out.text, /c\.mjs/);
    assert.match(out.text, /^Coverage: incomplete: .*Layers helper.*unavailable/m);
    assert.match(out.text, /lost\.mjs \(lost\) has no recorded result/);
    assert.match(out.text, /u\.bin returned by read u is unavailable/);
    assert.deepEqual(checkPlan(s.folder, "files"), ["05-files-read.md: the file does not exist. Write it."]);
  });
});

// ---- shell commands that print files -----------------------------------------------------------------------------------------
// A project with real files: a shell read is listed only for the lines of the file that reached the agent.
function shellProject() {
  const s = setup("Platform: claude-code\nSession: S1");
  const files = {
    "src/a.mjs": "// Greets one person by name.\nexport function greet(name) {\n  return `Hello, ${name}!`;\n}\n",
    "src/b.mjs": "export const b = 1;\n",
    "data/n.txt": Array.from({ length: 300 }, (_, i) => `name-${String(i + 1).padStart(4, "0")}`).join("\n") + "\n",
  };
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(s.project, rel)), { recursive: true });
    writeFileSync(join(s.project, rel), content);
    utimesSync(join(s.project, rel), new Date(ms(-60)), new Date(ms(-60)));
  }
  const lines = (rel, a, b) => files[rel].split("\n").slice(a - 1, b);
  return { ...s, files, lines };
}
const sr = (s, command, output, cwd = s.project) =>
  shellReads({ command, output, cwd, t: ms(5), env: { HOME: s.base } }).map((r) => [r.path.slice(s.project.length + 1), r.parts]);

describe("files-read.mjs shell reads", () => {
  it("takes the lines that reached the agent, not what the command asked for, and skips a reader that failed", () => {
    const s = shellProject();
    const out = ["cat: illegal option -- A", "usage: cat [-belnstuv] [file ...]", ...s.lines("data/n.txt", 1, 3), "cat: illegal option -- A"].join("\n");
    assert.deepEqual(sr(s, "cat -A src/a.mjs src/b.mjs; head -3 data/n.txt; tail -3 data/n.txt | cat -A", out, s.base), [], "relative paths resolve against the working directory");
    assert.deepEqual(sr(s, `cd ${s.project} && cat -A src/a.mjs src/b.mjs; head -3 data/n.txt; tail -3 data/n.txt | cat -A`, out, s.base), [["data/n.txt", { lines: [[1, 3]], total: 300 }]]);
  });

  it("lists a whole file, numbered or not, and a sed range", () => {
    const s = shellProject();
    const numbered = s.lines("src/a.mjs", 1, 4).map((l, i) => `${String(i + 1).padStart(6)}\t${l}`).join("\n");
    assert.deepEqual(sr(s, "cat -n src/a.mjs", numbered), [["src/a.mjs", { whole: true }]]);
    assert.deepEqual(sr(s, "cat src/a.mjs src/b.mjs", `${s.files["src/a.mjs"]}${s.files["src/b.mjs"]}`), [["src/a.mjs", { whole: true }], ["src/b.mjs", { whole: true }]]);
    assert.deepEqual(sr(s, "sed -n '2,3p' src/a.mjs", s.lines("src/a.mjs", 2, 3).join("\n")), [["src/a.mjs", { lines: [[2, 3]], total: 4 }]]);
    assert.deepEqual(sr(s, "cat data/n.txt", [...s.lines("data/n.txt", 1, 120), "... [output truncated]"].join("\n")), [["data/n.txt", { lines: [[1, 120]], total: 300 }]]);
  });

  it("follows cd through a fallback, ignores redirected output, heredoc bodies and commands that are not readers", () => {
    const s = shellProject();
    assert.deepEqual(sr(s, `cd /no/such/dir 2>/dev/null || cd ${s.project} && cat src/b.mjs`, s.files["src/b.mjs"], s.base), [["src/b.mjs", { whole: true }]]);
    assert.deepEqual(sr(s, "cat src/a.mjs > copy.txt", ""), []);
    assert.deepEqual(sr(s, "python3 - <<'E'\ncat src/a.mjs\nE", s.files["src/a.mjs"]), [], "a heredoc body is not a command");
    assert.deepEqual(sr(s, "node src/a.mjs; wc -l src/b.mjs", s.files["src/b.mjs"]), [], "only readers count");
    assert.deepEqual(sr(s, "cat $F src/*.mjs", s.files["src/b.mjs"]), [], "variables and globs are not resolved");
    assert.deepEqual(sr(s, "tail -c 12 data/n.txt | od -c; grep -n name- data/n.txt | sed -n 300p", "0000000 0 \\n\n300:name-0300"), [], "a grep -n hit is not a read");
  });

  it("reports a file that changed after the command and matches nothing as unavailable", () => {
    const s = shellProject();
    utimesSync(join(s.project, "src/a.mjs"), new Date(ms(10)), new Date(ms(10)));
    assert.deepEqual(sr(s, "cat src/a.mjs", "an older version\nof the file\n"), [["src/a.mjs", { unknown: true, changed: true }]]);
  });

  it("lists shell reads of the main agent and of a plan's subagent from a Claude Code transcript", () => {
    const s = shellProject();
    const projects = join(s.base, "projects");
    const p = (rel) => join(s.project, rel);
    const cwd = { cwd: s.project };
    jsonl(join(projects, "-greet", "S1.jsonl"), [
      command(1),
      call(2, "m", "Bash", { command: `mkdir ${s.folder}` }, cwd), result(2, "m", {}),
      call(3, "b1", "Bash", { command: "cat src/b.mjs" }, cwd), result(3, "b1", { stdout: s.files["src/b.mjs"] }, { content: s.files["src/b.mjs"] }),
      read(3, "r1", p("src/a.mjs"), text(p("src/a.mjs"), 1, 2, 4)),
      call(4, "b2", "Bash", { command: "sed -n '3,4p' src/a.mjs" }, cwd), result(4, "b2", {}, { content: s.lines("src/a.mjs", 3, 4).join("\n") }),
      launch(5, "l1", "Layers helper", `Plan run: ${s.folder}`, "a1"),
    ]);
    const agents = join(projects, "-greet", "S1", "subagents");
    mkdirSync(agents, { recursive: true });
    agent(agents, "a1", "l1", "Layers helper", [call(5, "c1", "Bash", { command: "head -n 5 data/n.txt" }, cwd), result(5, "c1", {}, { content: s.lines("data/n.txt", 1, 5).join("\n") })]);
    const out = collect({ folder: s.folder, project: s.project, env: { HOME: s.base, CLAUDE_PROJECTS_DIR: projects }, now: NOW });
    assert.match(out.text, /^## Main agent\n- `src\/a\.mjs`: whole file\n- `src\/b\.mjs`: whole file\n\n## Subagent: Layers helper\n- `data\/n\.txt`: lines 1-5$/m);
    assert.deepEqual(out.gaps, []);
  });

  it("takes the first write into the folder as its creation when mkdir was refused, and measures numbered reads against the file", () => {
    const s = shellProject();
    const projects = join(s.base, "projects");
    const p = (rel) => join(s.project, rel);
    // like the Read tool, which numbers the empty line after the final newline too
    const numbered = (rel, a, b) => s.lines(rel, a, b).map((l, i) => `${String(a + i).padStart(6)}\t${l}`).join("\n");
    jsonl(join(projects, "-greet", "S1.jsonl"), [
      command(1),
      call(2, "m", "Bash", { command: `mkdir -p ${dirname(s.folder)}` }), result(2, "m", undefined, { error: true, content: "needs approval" }),
      read(2, "r1", p("src/a.mjs"), text(p("src/a.mjs"), 1, 5, 5)),
      call(3, "w0", "Write", { file_path: join(s.folder, "00-request.md"), content: "x" }), result(3, "w0", undefined, { error: true, content: "denied" }),
      call(3, "w1", "Write", { file_path: join(s.base, "elsewhere", "00-request.md"), content: "x" }), result(3, "w1", { type: "create" }),
      call(4, "w2", "Write", { file_path: join(s.folder, "00-request.md"), content: "x" }), result(4, "w2", { type: "create" }),
      launch(5, "l1", "Reviewer round 1", `Plan run: ${s.folder}`, "a1"),
    ]);
    const agents = join(projects, "-greet", "S1", "subagents");
    mkdirSync(agents, { recursive: true });
    agent(agents, "a1", "l1", "Reviewer round 1", [
      read(5, "c1", p("data/n.txt"), undefined, { content: numbered("data/n.txt", 298, 301) }),
      read(5, "c2", p("src/b.mjs"), undefined, { content: numbered("src/b.mjs", 1, 2) }),
    ]);
    const out = collect({ folder: s.folder, project: s.project, env: { HOME: s.base, CLAUDE_PROJECTS_DIR: projects }, now: NOW });
    assert.match(out.text, /^From: 2026-12-07 12:01:00 \(\/apana:make-plan command\) to /m);
    assert.match(out.text, /^## Main agent\n- `src\/a\.mjs`: whole file\n\n## Subagent: Reviewer round 1\n- `data\/n\.txt`: lines 298-300\n- `src\/b\.mjs`: whole file$/m);
    assert.deepEqual(out.gaps, []);
  });
});

// ---- OpenCode database -------------------------------------------------------------------------------------------------------
const BUILD = `
import json, sqlite3, sys
spec = json.load(open(sys.argv[2]))
c = sqlite3.connect(sys.argv[1])
c.executescript("""
create table session_v2 (id text primary key, directory text not null, title text, parent_id text, metadata text, time_created integer not null, model text);
create table session_message (id text primary key, session_id text not null, type text not null, seq integer not null, time_created integer not null, data text not null);
create table session_part (message_id text not null, session_id text not null, ordinal integer not null, type text not null, time_created integer not null, data text not null, primary key (message_id, ordinal));
create table session_inbox (id text primary key, session_id text not null, type text not null, payload text not null, delivery text not null, wake_on_restart integer default 0 not null, enqueued_seq integer not null, time_created integer not null);
""")
for s in spec:
    c.execute("insert into session_v2 (id, directory, title, parent_id, metadata, time_created) values (?,?,?,?,?,?)", (s["id"], s["directory"], s["title"], s.get("parent"), json.dumps(s.get("metadata") or {}), s["created"]))
    for seq, m in enumerate(s["messages"], 1):
        mid = m.get("id") or "%s-m%d" % (s["id"], seq)
        c.execute("insert into session_message values (?,?,?,?,?,?)", (mid, s["id"], m["type"], seq, m["t"], json.dumps(m["data"])))
        for i, part in enumerate(m.get("parts") or []):
            c.execute("insert into session_part values (?,?,?,?,?,?)", (mid, s["id"], i, part["type"], m["t"], json.dumps(part)))
    for n, row in enumerate(s.get("inbox") or [], 1):
        c.execute("insert into session_inbox values (?,?,?,?,?,?,?,?)", (row["id"], s["id"], "user", json.dumps({"text": row["text"]}), "steer", 0, n, n))
c.commit()
`;
const tool = (min, id, name, input, { status = "completed", text: out = "", metadata = {} } = {}) => ({ type: "tool", id, name, state: { status, input, content: [{ type: "text", text: out }], metadata }, time: { created: ms(min) } });
const user = (min, textValue) => ({ type: "user", t: ms(min), data: { time: { created: ms(min) }, text: textValue } });
const inline = (min, ...parts) => ({ type: "assistant", t: ms(min), data: { time: { created: ms(min) }, content: parts } });
const stored = (min, parts, tail = []) => ({ type: "assistant", t: ms(min), data: { time: { created: ms(min) }, content: tail }, parts });
const ocRead = (min, id, path, header, metadata = { truncated: false }, input = { path }) => tool(min, id, "read", input, { text: `${header}\n1: x`, metadata });

function openCodeFixture(base, { project, folder, scripted = false }) {
  const p = (rel) => join(project, rel);
  // a reviewer started by review-diff's start-reviewer.mjs through the shell, not by the subagent tool; the first run was refused (no output, exit 3), the second started the reviewer
  const startReviewer = (min, id, description, out) => tool(min, id, "shell", { command: `node /plugin/skills/review-diff/scripts/start-reviewer.mjs --description "${description}" --text - <<'EOF'\nIndependent review pass: review the current plan.\nPlan run: ${folder}\nEOF` }, { text: out, metadata: { exit: out ? 0 : 3 } });
  const sub = (min, id, description, child, prompt) => tool(min, id, "subagent", { agent: "general", description, prompt }, { metadata: { sessionID: child, status: "running" } });
  const run = `Plan run: ${folder}\nDo the job.`;
  const spec = [
    { id: "ses_A", directory: project, title: "main 1", created: ms(0), metadata: { apana: { next: "ses_B" } }, messages: [
      inline(0, ocRead(0, "o0", p("old.mjs"), `Read file ${p("old.mjs")}, lines 1-3`)),
      user(1, "/apana:make-plan add greetAll"),
      inline(2, tool(2, "mk", "shell", { command: `mkdir ${folder}` }, { metadata: { exit: 0 } })),
      stored(3, [ocRead(3, "o1", p("src/greet.mjs"), `Read file ${p("src/greet.mjs")}, lines 1-10`)]),
      inline(4, sub(4, "s1", "Standards helper", "ses_C", run), sub(5, "s2", "Advisor", "ses_E", "Advise."), sub(6, "s3", "Write approaches", "ses_F", run)),
    ] },
    { id: "ses_B", directory: project, title: "main 2", created: ms(10), messages: [
      user(10, "Read the handoff and continue."),
      stored(11, [ocRead(11, "o2", p("src/greet.mjs"), `Read file ${p("src/greet.mjs")}, lines 30-39`, { truncated: true }, { path: p("src/greet.mjs"), offset: 30, limit: 10 })],
        [tool(12, "o3", "read", { path: p("gone.mjs") }, { status: "error", text: "File not found" }), tool(12, "o4", "read", { path: project }, { text: `Read directory ${project}, entries 1-2\nsrc/\ntest/` })]),
      inline(13, ocRead(13, "o5", "src/rel.mjs", "Read file src/rel.mjs, lines 1-3", { truncated: false }, { path: "src/rel.mjs" })),
      inline(14, sub(14, "s4", "Reviewer round 1", "ses_D1", `Independent review pass: review the current plan.\n${run}`), sub(15, "s5", "Reviewer round 1", "ses_D2", `Independent review pass: review the current plan.\n${run}`)),
      ...(scripted ? [inline(16, startReviewer(16, "r1", "Reviewer round 2", ""), startReviewer(17, "r2", "Reviewer round 2", '{"ok":true,"sessionID":"ses_D3","parent":"ses_B","title":"Reviewer round 2","model":null,"verified":true,"chars":9,"sha256":"x","parts":[]}'))] : []),
    ] },
    { id: "ses_C", parent: "ses_A", directory: project, title: "Standards helper", created: ms(4), messages: [inline(4, ocRead(4, "c1", p("package.json"), `Read file ${p("package.json")}, lines 1-4`))] },
    { id: "ses_E", parent: "ses_A", directory: project, title: "Advisor", created: ms(5), messages: [inline(5, ocRead(5, "c2", p("advisor.mjs"), `Read file ${p("advisor.mjs")}, lines 1-4`))] },
    { id: "ses_F", parent: "ses_A", directory: project, title: "Draft make-plan approaches", created: ms(6), messages: [inline(6, ocRead(6, "c3", p("img.png"), "Image read successfully", {}, { path: p("img.png") }))] },
    { id: "ses_D1", parent: "ses_B", directory: project, title: "Reviewer round 1", created: ms(14), messages: [inline(14, ocRead(14, "c4", p("big.txt"), `Read file ${p("big.txt")}, lines 1-2000`, { truncated: true }))] },
    { id: "ses_D2", parent: "ses_B", directory: project, title: "Reviewer round 1", created: ms(15), messages: [inline(15, tool(15, "c5", "shell", { command: "ls" }, { metadata: { exit: 0 } }))] },
    ...(scripted ? [{ id: "ses_D3", parent: "ses_B", directory: project, title: "Reviewer round 2", created: ms(17), messages: [inline(17, ocRead(17, "c6", p("late.mjs"), `Read file ${p("late.mjs")}, lines 1-5`))] }] : []),
  ];
  const data = join(base, "data");
  mkdirSync(join(data, "opencode"), { recursive: true });
  writeFileSync(join(base, "spec.json"), JSON.stringify(spec));
  writeFileSync(join(base, "build.py"), BUILD);
  execFileSync("python3", ["-B", join(base, "build.py"), join(data, "opencode", "opencode.db"), join(base, "spec.json")]);
  return data;
}

const openCodeExpected = (project) => `# Files read

Project: ${project}
Sessions: ses_A, ses_B
From: 2026-12-07 12:01:00 (/apana:make-plan command) to 2026-12-07 13:00:00 (collection)
Outside the project: 0 reads, not listed
Other subagents: 1, not listed
Coverage: complete

## Main agent
- \`src/greet.mjs\`: whole file
- \`src/rel.mjs\`: whole file

## Subagent: Standards helper
- \`package.json\`: whole file

## Subagent: Write approaches
- \`img.png\`: whole file

## Subagent: Reviewer round 1 (ses_D1)
- \`big.txt\`: lines 1-2000

## Subagent: Reviewer round 1 (ses_D2)
None.`;

describe("files-read.mjs in OpenCode", () => {
  it("walks the handoff chain back to the folder's creation and lists every participant by launch id", () => {
    const s = setup();
    const data = openCodeFixture(s.base, s);
    const out = collect({ folder: s.folder, project: s.project, env: { HOME: s.base, XDG_DATA_HOME: data, OPENCODE_SESSION_ID: "ses_B" }, now: NOW });
    assert.equal(body(out), openCodeExpected(s.project));
  });

  it("lists the reads of a reviewer that start-reviewer.mjs started through the shell, and of none that was refused", () => {
    const s = setup();
    const data = openCodeFixture(s.base, { ...s, scripted: true });
    const out = collect({ folder: s.folder, project: s.project, env: { HOME: s.base, XDG_DATA_HOME: data, OPENCODE_SESSION_ID: "ses_B" }, now: NOW });
    assert.equal(body(out), `${openCodeExpected(s.project)}\n\n## Subagent: Reviewer round 2\n- \`late.mjs\`: whole file`);
    assert.deepEqual(out.gaps, []);
  });

  it("reads the sessions recorded in 00-request.md and keeps a partial read partial", () => {
    const s = setup("Platform: opencode\nSession: ses_B");
    const data = openCodeFixture(s.base, s);
    const out = collect({ folder: s.folder, project: s.project, env: { HOME: s.base, XDG_DATA_HOME: data }, now: NOW });
    assert.match(out.text, /^Sessions: ses_B$/m);
    assert.match(out.text, /^- `src\/greet\.mjs`: lines 30-39$/m);
    assert.match(out.text, /^Coverage: incomplete: the creation of the plan folder was not found/m);
  });

  it("takes a variable name written as the session for no session, and follows the current one", () => {
    const s = setup("Platform: opencode\nSession: $OPENCODE_SESSION_ID");
    const data = openCodeFixture(s.base, s);
    const out = collect({ folder: s.folder, project: s.project, env: { HOME: s.base, XDG_DATA_HOME: data, OPENCODE_SESSION_ID: "ses_B" }, now: NOW });
    assert.equal(body(out), openCodeExpected(s.project));
  });

  it("writes the file from the command line, which the files check accepts, and never replaces an edited list", () => {
    const s = setup();
    const data = openCodeFixture(s.base, s);
    const env = { ...process.env, HOME: s.base, XDG_DATA_HOME: data, OPENCODE_SESSION_ID: "ses_B", CLAUDE_CODE_SESSION_ID: "", TZ: "UTC" };
    const first = spawnSync(process.execPath, [SCRIPT, s.folder, "--project", s.project], { encoding: "utf8", env });
    assert.equal(first.status, 0, first.stdout + first.stderr);
    assert.match(first.stdout, /^OK: wrote 05-files-read\.md \(5 files, 5 sections\)$/m);
    assert.deepEqual(checkPlan(s.folder, "files"), []);
    assert.equal(spawnSync(process.execPath, [SCRIPT, s.folder, "--project", s.project], { encoding: "utf8", env }).status, 0, "an untouched list is regenerated");
    const list = join(s.folder, "05-files-read.md");
    writeFileSync(list, readFileSync(list, "utf8").replace("big.txt", "small.txt"));
    const edited = spawnSync(process.execPath, [SCRIPT, s.folder, "--project", s.project], { encoding: "utf8", env });
    assert.equal(edited.status, 1);
    assert.match(edited.stdout, /edited since; ask the owner/);
    assert.match(readFileSync(list, "utf8"), /small\.txt/);
  });

  it("lists the lines a shell command printed, run in its workdir or in the session's directory", () => {
    const s = shellProject();
    const spec = [{ id: "ses_S", directory: s.project, title: "main", created: ms(0), messages: [
      user(1, "/apana:make-plan add greetAll"),
      inline(2, tool(2, "mk", "shell", { command: `mkdir ${s.folder}` }, { metadata: { exit: 0 } })),
      inline(3, tool(3, "sh1", "shell", { command: "cat a.mjs b.mjs", workdir: join(s.project, "src") }, { text: s.files["src/a.mjs"] + "cat: b.mjs: No such file or directory\n", metadata: { exit: 1 } })),
      stored(4, [tool(4, "sh2", "shell", { command: "tail -n 2 data/n.txt" }, { text: s.lines("data/n.txt", 299, 300).join("\n"), metadata: { exit: 0 } })]),
    ] }];
    const data = join(s.base, "data");
    mkdirSync(join(data, "opencode"), { recursive: true });
    writeFileSync(join(s.base, "spec.json"), JSON.stringify(spec));
    writeFileSync(join(s.base, "build.py"), BUILD);
    execFileSync("python3", ["-B", join(s.base, "build.py"), join(data, "opencode", "opencode.db"), join(s.base, "spec.json")]);
    writeFileSync(join(s.folder, "00-request.md"), "## Request\nx\n\n## Collection source\nPlatform: opencode\nSession: ses_S\n");
    const out = collect({ folder: s.folder, project: s.project, env: { HOME: s.base, XDG_DATA_HOME: data }, now: NOW });
    assert.match(out.text, /^## Main agent\n- `data\/n\.txt`: lines 299-300\n- `src\/a\.mjs`: whole file$/m);
    assert.match(out.text, /^Coverage: complete$/m);
  });

  it("takes the first write into the folder as its creation when no mkdir created it", () => {
    const s = shellProject();
    const spec = [{ id: "ses_W", directory: s.project, title: "main", created: ms(0), messages: [
      user(1, "/apana:make-plan add greetAll"),
      inline(2, ocRead(2, "o1", join(s.project, "src/a.mjs"), `Read file ${join(s.project, "src/a.mjs")}, lines 1-4`)),
      inline(3, tool(3, "mk", "shell", { command: `mkdir -p ${dirname(s.folder)}` }, { status: "error", metadata: { exit: 1 } })),
      inline(4, tool(4, "w0", "write", { path: join(s.folder, "00-request.md"), content: "x" }, { status: "error" }), tool(4, "w1", "write", { path: join(s.folder, "00-request.md"), content: "x" })),
    ] }];
    const data = join(s.base, "data");
    mkdirSync(join(data, "opencode"), { recursive: true });
    writeFileSync(join(s.base, "spec.json"), JSON.stringify(spec));
    writeFileSync(join(s.base, "build.py"), BUILD);
    execFileSync("python3", ["-B", join(s.base, "build.py"), join(data, "opencode", "opencode.db"), join(s.base, "spec.json")]);
    writeFileSync(join(s.folder, "00-request.md"), "## Request\nx\n\n## Collection source\nPlatform: opencode\nSession: ses_W\n");
    const out = collect({ folder: s.folder, project: s.project, env: { HOME: s.base, XDG_DATA_HOME: data }, now: NOW });
    assert.match(out.text, /^From: 2026-12-07 12:01:00 \(\/apana:make-plan command\) to /m);
    assert.match(out.text, /^## Main agent\n- `src\/a\.mjs`: whole file$/m);
    assert.match(out.text, /^Coverage: complete$/m);
  });

  it("exits 1 without writing anything when there is no history to read", () => {
    const s = setup("Platform: opencode\nSession: ses_none");
    const run = spawnSync(process.execPath, [SCRIPT, s.folder, "--project", s.project], { encoding: "utf8", env: { ...process.env, HOME: s.base, XDG_DATA_HOME: join(s.base, "nothing") } });
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.match(run.stdout, /OpenCode history cannot be read/);
    assert.equal(existsSync(join(s.folder, "05-files-read.md")), false);
  });
});

// ---- review waves --------------------------------------------------------------------------------------------------------------
// review-wave.mjs keeps `wave.json` in the plan folder: for each lens, its attempts with the reserved child and prompt ids and the digest of the brief. The
// collector believes only what that index and the stored histories say together; what `start` and `collect` printed in the shell is a diagnostic.
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const briefOf = (folder, lens) => `You are a subagent spawned by another session.\nIndependent review pass: review the current plan.\nPlan run: ${folder}\nLens: ${lens}\n`;
const WAVE_START = (folder) => `node /plugin/skills/make-plan/scripts/review-wave.mjs start ${folder} --round 1 --snapshot /snap --checkout /checkout`;
const WAVE_COLLECT = (folder) => `node /plugin/skills/make-plan/scripts/review-wave.mjs collect ${folder} --round 1 --snapshot /snap`;

/**
 * A wave of round 1, started by ses_B. `attempts`: { lens, n, child, file, kind, brief, outcome, parent, promptID, repairOf }; kind `promoted` (a user row), `inbox` (admitted, not promoted),
 * `other` (a user row with another text), `none` (no child in the database: the launch was refused before admission). `promptID` names the prompt (`msg_<child>` by default).
 * An attempt with `repairOf` is a repair: it names the child that its source attempt used and adds its own prompt (its `brief` is the repair text, whose digest the record carries)
 * and its own turn to that one child row, in order, instead of a row of its own.
 */
function waveFixture(s, { attempts, required, stdout = true, extra = [], ledger = {} }) {
  const lenses = {};
  const children = [];
  const lines = [];
  attempts.forEach(({ lens, n = 1, child, file, kind = "promoted", brief = briefOf(s.folder, lens), outcome = "succeeded", parent = "ses_B", noRead, promptID = `msg_${child}`, repairOf }, i) => {
    const title = `Reviewer round 1 ${lens}`;
    (lenses[lens] ??= { title: lens, obligations: [lens], attempts: [] }).attempts.push({ n, sessionID: child, promptID, ...(repairOf === undefined ? {} : { repairOf }), title, briefSha256: sha256(repairOf === undefined ? briefOf(s.folder, lens) : brief), prompt: kind === "none" ? "failed" : "ok" });
    lines.push(JSON.stringify({ ok: kind !== "none", lens, sessionID: child, title, planRun: s.folder }));
    if (kind === "none") return;
    const stored = kind === "other" ? "a different prompt" : brief;
    const min = 14 + i;
    const messages = kind === "inbox" ? [] : [
      { ...user(min, stored), id: promptID },
      ...(noRead ? [] : [inline(min, ocRead(min, `c_${promptID}`, join(s.project, file), `Read file ${join(s.project, file)}, lines 1-4`))]),
      { type: "idle", t: ms(min), data: { time: { created: ms(min) }, outcome } },
    ];
    if (repairOf !== undefined) {
      children.find((row) => row.id === child).messages.push(...messages);
      return;
    }
    children.push({ id: child, parent, directory: s.project, title, created: ms(min), messages, ...(kind === "inbox" ? { inbox: [{ id: promptID, text: stored }] } : {}) });
  });
  const ids = required ?? Object.keys(lenses);
  writeFileSync(join(s.folder, "wave.json"), JSON.stringify({ version: 1, mode: "wave", rounds: 2, planFolder: s.folder, parent: "ses_B", waves: { 1: { snapshotSha256: "x", parent: "ses_B", required: ids, lenses } }, ...ledger }));
  const out = (...rows) => (stdout ? rows.join("\n") : "");
  const spec = [
    { id: "ses_B", directory: s.project, title: "main", created: ms(0), messages: [
      user(1, "/apana:make-plan add greetAll"),
      inline(2, tool(2, "mk", "shell", { command: `mkdir ${s.folder}` }, { metadata: { exit: 0 } })),
      inline(13, tool(13, "w1", "shell", { command: WAVE_START(s.folder) }, { text: out(...lines, JSON.stringify({ summary: true, round: 1, started: attempts.length })), metadata: { exit: 0 } })),
      inline(30, tool(30, "w2", "shell", { command: WAVE_COLLECT(s.folder) }, { text: out(...lines.map((line) => JSON.stringify({ ...JSON.parse(line), state: "accepted" }))), metadata: { exit: 0 } })),
    ] },
    ...children,
    ...extra,
  ];
  const data = join(s.base, "data");
  mkdirSync(join(data, "opencode"), { recursive: true });
  writeFileSync(join(s.base, "spec.json"), JSON.stringify(spec));
  writeFileSync(join(s.base, "build.py"), BUILD);
  execFileSync("python3", ["-B", join(s.base, "build.py"), join(data, "opencode", "opencode.db"), join(s.base, "spec.json")]);
  return data;
}
const waveEnv = (s, data) => ({ HOME: s.base, XDG_DATA_HOME: data, OPENCODE_SESSION_ID: "ses_B" });
const three = [{ lens: "P1", child: "ses_W1", file: "a.mjs" }, { lens: "P2", child: "ses_W2", file: "b.mjs" }, { lens: "P3", child: "ses_W3", file: "c.mjs" }];
const listed = (text) => [...text.matchAll(/^## Subagent: (.+)$/gm)].map((m) => m[1]);

describe("files-read.mjs and the reviewers of a review wave", () => {
  it("lists each admitted reviewer once, with its reads, and none of a launch that was refused", () => {
    const s = setup();
    const data = waveFixture(s, { attempts: [...three, { lens: "P3", n: 2, child: "ses_W3b", kind: "none" }] });
    const out = collect({ folder: s.folder, project: s.project, env: waveEnv(s, data), now: NOW });
    assert.deepEqual(listed(out.text), ["Reviewer round 1 P1", "Reviewer round 1 P2", "Reviewer round 1 P3"]);
    assert.match(out.text, /^## Subagent: Reviewer round 1 P1\n- `a\.mjs`: whole file$/m);
    assert.match(out.text, /^## Subagent: Reviewer round 1 P3\n- `c\.mjs`: whole file$/m);
    assert.match(out.text, /^Other subagents: 0, not listed$/m);
    assert.match(out.text, /^Coverage: complete$/m);
    // the list names the attempt set that wave.json commits (all four attempts, the refused one too), so a later retry or confirmation attempt outdates it
    const committed = ["1:P1:1:ses_W1:msg_ses_W1", "1:P2:1:ses_W2:msg_ses_W2", "1:P3:1:ses_W3:msg_ses_W3", "1:P3:2:ses_W3b:msg_ses_W3b"].sort().join("\n");
    assert.match(out.text, new RegExp(`^Review waves: 4 reviewer attempts committed \\(sha256 ${sha256(committed)}\\)$`, "m"));
  });

  it("names no attempt set for a run that has no wave record", () => {
    const s = setup();
    const data = waveFixture(s, { attempts: three });
    rmSync(join(s.folder, "wave.json"));
    assert.doesNotMatch(collect({ folder: s.folder, project: s.project, env: waveEnv(s, data), now: NOW }).text, /^Review waves:/m);
  });

  it("reads the database that the operator's route evidence names, not the one of its own environment, and refuses evidence that is broken", () => {
    const s = setup();
    const data = waveFixture(s, { attempts: three });
    const evidence = join(s.base, "route.json");
    writeFileSync(evidence, JSON.stringify({ version: 1, server: "http://127.0.0.1:41234", db: join(data, "opencode", "opencode.db") }));
    const elsewhere = { HOME: s.base, XDG_DATA_HOME: join(s.base, "nothing"), OPENCODE_SESSION_ID: "ses_B" };
    assert.throws(() => collect({ folder: s.folder, project: s.project, env: elsewhere, now: NOW }), CollectError, "without evidence the other environment holds no history");
    const out = collect({ folder: s.folder, project: s.project, env: { ...elsewhere, APANA_WAVE_ROUTE_FILE: evidence }, now: NOW });
    assert.deepEqual(listed(out.text), ["Reviewer round 1 P1", "Reviewer round 1 P2", "Reviewer round 1 P3"]);
    writeFileSync(evidence, "{not json");
    assert.throws(() => collect({ folder: s.folder, project: s.project, env: { ...elsewhere, APANA_WAVE_ROUTE_FILE: evidence }, now: NOW }), /route evidence/);
  });

  it("lists them from the recorded sessions too, and when the stdout of the start was lost", () => {
    const s = setup("Platform: opencode\nSession: ses_B");
    const data = waveFixture(s, { attempts: three, stdout: false });
    const out = collect({ folder: s.folder, project: s.project, env: { HOME: s.base, XDG_DATA_HOME: data }, now: NOW });
    assert.deepEqual(listed(out.text), ["Reviewer round 1 P1", "Reviewer round 1 P2", "Reviewer round 1 P3"]);
    assert.match(out.text, /^Coverage: complete$/m);
  });

  it("lists a reviewer whose report is unusable, whose prompt still waits in the inbox, and the distinct fresh retry of a lens", () => {
    const s = setup();
    const data = waveFixture(s, { attempts: [
      { lens: "P1", child: "ses_W1", file: "a.mjs", outcome: "failed" },
      { lens: "P1", n: 2, child: "ses_W1b", file: "a2.mjs" },
      { lens: "P2", child: "ses_W2", kind: "inbox" },
    ] });
    const out = collect({ folder: s.folder, project: s.project, env: waveEnv(s, data), now: NOW });
    assert.match(out.text, /^## Subagent: Reviewer round 1 P1 \(ses_W1\)\n- `a\.mjs`: whole file$/m);
    assert.match(out.text, /^## Subagent: Reviewer round 1 P1 \(ses_W1b\)\n- `a2\.mjs`: whole file$/m);
    assert.match(out.text, /^## Subagent: Reviewer round 1 P2\nNone\.$/m);
    assert.match(out.text, /^Coverage: complete$/m);
  });

  it("lists one reviewer for a repair that went to the same child, with the reads of both turns, complete coverage, and an attempt set that names both prompts", () => {
    const s = setup();
    const repairText = "### The repair prompt\n\nCorrect the report.\n\n> not a usable report: no verdict line for P1\n";
    const data = waveFixture(s, { attempts: [
      { lens: "P1", child: "ses_W1", file: "a.mjs" },
      { lens: "P1", n: 2, child: "ses_W1", file: "a2.mjs", promptID: "msg_repair_W1", repairOf: 1, brief: repairText },
      { lens: "P2", child: "ses_W2", file: "b.mjs" },
    ] });
    const rows = JSON.parse(execFileSync("python3", ["-B", join(dirname(SCRIPT), "opencode-reads.py"), "--db", join(data, "opencode", "opencode.db"), "--attempt", "ses_W1"], { encoding: "utf8" })).attempts.ses_W1;
    assert.deepEqual(rows.messages.filter((message) => message.type === "user").map((message) => [message.id, message.sha256]), [["msg_ses_W1", sha256(briefOf(s.folder, "P1"))], ["msg_repair_W1", sha256(repairText)]], "one child row holds both prompts, each with its own digest");
    assert.equal(rows.messages.filter((message) => message.type === "idle").length, 2, "and the two turns");
    const out = collect({ folder: s.folder, project: s.project, env: waveEnv(s, data), now: NOW });
    assert.deepEqual(listed(out.text), ["Reviewer round 1 P1", "Reviewer round 1 P2"], "one attributed reviewer for the child, not two");
    assert.match(out.text, /^## Subagent: Reviewer round 1 P1\n- `a\.mjs`: whole file\n- `a2\.mjs`: whole file$/m, "the reads of both turns");
    assert.match(out.text, /^Coverage: complete$/m);
    assert.deepEqual(out.gaps, []);
    const committed = ["1:P1:1:ses_W1:msg_ses_W1", "1:P1:2:ses_W1:msg_repair_W1", "1:P2:1:ses_W2:msg_ses_W2"].sort().join("\n");
    assert.match(out.text, new RegExp(`^Review waves: 3 reviewer attempts committed \\(sha256 ${sha256(committed)}\\)$`, "m"), "the attempt set names both prompts of the child");
  });

  it("takes no reviewer from the stdout of a call alone: a collect call, a start line without durable evidence, a brief that is not the reserved one", () => {
    const s = setup();
    const ghost = { id: "ses_GHOST", parent: "ses_B", directory: s.project, title: "Reviewer round 1 P1", created: ms(20), messages: [inline(20, ocRead(20, "g1", join(s.project, "ghost.mjs"), `Read file ${join(s.project, "ghost.mjs")}, lines 1-4`))] };
    const data = waveFixture(s, { attempts: [...three.slice(0, 2), { lens: "P3", child: "ses_W3", file: "c.mjs", kind: "other" }], extra: [ghost] });
    const mainIn = JSON.parse(readFileSync(join(s.base, "spec.json"), "utf8"));
    mainIn[0].messages.push(inline(31, tool(31, "w3", "shell", { command: WAVE_START(s.folder) }, { text: JSON.stringify({ ok: true, lens: "P1", sessionID: "ses_GHOST", title: "Reviewer round 1 P1", planRun: s.folder }), metadata: { exit: 0 } })));
    writeFileSync(join(s.base, "spec.json"), JSON.stringify(mainIn));
    rmSync(join(data, "opencode", "opencode.db"));
    execFileSync("python3", ["-B", join(s.base, "build.py"), join(data, "opencode", "opencode.db"), join(s.base, "spec.json")]);
    const out = collect({ folder: s.folder, project: s.project, env: waveEnv(s, data), now: NOW });
    assert.deepEqual(listed(out.text), ["Reviewer round 1 P1", "Reviewer round 1 P2"]);
    assert.doesNotMatch(out.text, /ghost\.mjs/);
    assert.match(out.text, /^Coverage: incomplete: missing reviewer attribution: wave round 1 lens P3 attempt 1: the stored prompt is not the brief that was reserved/m);
  });

  it("reports a gap for a required lens that no admitted attempt accounts for, and for a child that belongs to another session", () => {
    const s = setup();
    const data = waveFixture(s, { attempts: [{ lens: "P1", child: "ses_W1", file: "a.mjs" }, { lens: "P2", child: "ses_W2", file: "b.mjs", parent: "ses_other" }, { lens: "P3", child: "ses_W3", kind: "none" }], required: ["P1", "P2", "P3", "P4"] });
    const out = collect({ folder: s.folder, project: s.project, env: waveEnv(s, data), now: NOW });
    assert.deepEqual(listed(out.text), ["Reviewer round 1 P1"]);
    const coverage = out.text.match(/^Coverage: (.*)$/m)[1];
    assert.match(coverage, /^incomplete: /);
    assert.match(coverage, /round 1 lens P2 attempt 1: the child belongs to ses_other, not to ses_B/);
    assert.match(coverage, /round 1 lens P2 has no admitted reviewer attempt/);
    assert.match(coverage, /round 1 lens P3 has no admitted reviewer attempt/);
    assert.match(coverage, /round 1 lens P4 has no admitted reviewer attempt/);
    assert.deepEqual(out.gaps.length, 4);
  });

  it("reports a gap when the session that started the wave is not among the collected ones", () => {
    const s = setup("Platform: opencode\nSession: ses_A");
    const data = waveFixture(s, { attempts: three, extra: [{ id: "ses_A", directory: s.project, title: "main 1", created: ms(0), messages: [user(1, "/apana:make-plan add greetAll"), inline(2, tool(2, "mk", "shell", { command: `mkdir ${s.folder}` }, { metadata: { exit: 0 } }))] }] });
    const out = collect({ folder: s.folder, project: s.project, env: { HOME: s.base, XDG_DATA_HOME: data }, now: NOW });
    assert.deepEqual(listed(out.text), []);
    assert.match(out.text, /^Coverage: incomplete: missing reviewer attribution: the reviewers of the wave of round 1 were started by ses_B, which is not among the collected sessions/m);
  });

  it("reports a wave record that cannot be read, and reads a run without one as before", () => {
    const s = setup();
    const data = waveFixture(s, { attempts: three });
    writeFileSync(join(s.folder, "wave.json"), "{not json");
    const broken = collect({ folder: s.folder, project: s.project, env: waveEnv(s, data), now: NOW });
    assert.deepEqual(listed(broken.text), []);
    assert.match(broken.text, /^Coverage: incomplete: missing reviewer attribution: wave\.json cannot be read/m);
    rmSync(join(s.folder, "wave.json"));
    const none = collect({ folder: s.folder, project: s.project, env: waveEnv(s, data), now: NOW });
    assert.deepEqual(listed(none.text), []);
    assert.match(none.text, /^Coverage: complete$/m);
  });
});
