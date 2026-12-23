// Tests of start-reviewer.mjs with a fake `opencode` that records every call. Node stdlib only; nothing here reaches a real server.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { briefOf, createChild, markdownSection, promptChild, Refused } from "../start-reviewer.mjs";

const SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "start-reviewer.mjs");
const PREFIX = "You are a subagent spawned by another session.\n";
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const PATCH = "diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1 +1 @@\n-old SECRET_MARKER é ü\n+new `fenced` ``` text\n";

const FAKE = `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const [, , , method, path, flag, body] = process.argv;
const log = process.env.FAKE_LOG;
appendFileSync(log, JSON.stringify({ method, path, body: flag === "-d" ? JSON.parse(body) : undefined }) + "\\n");
if (process.env.FAKE_FAIL === method + " " + path) { console.error(process.env.FAKE_FAIL_TEXT ?? "HTTP 500"); process.exit(1); }
const answer = (data) => console.log(JSON.stringify({ data }));
if (method === "GET" && path === "/api/session/ses_parent") answer({ id: "ses_parent", model: { id: "sonnet", providerID: "claude-agent", variant: "xhigh" } });
else if (method === "GET" && path === "/api/session/ses_other") answer({ id: "ses_other" });
else if (method === "GET" && path.endsWith("/message")) {
  if (process.env.FAKE_NO_MESSAGES) { console.error("HTTP 500"); process.exit(1); }
  const sent = readFileSync(log + ".text", "utf8");
  const brief = { type: "user", text: process.env.FAKE_CORRUPT ? sent.slice(0, -1) : sent };
  const users = process.env.FAKE_NO_USER ? [] : process.env.FAKE_OTHER_USERS ? [{ type: "user", text: "an earlier message" }, brief, { type: "user", text: "a later message" }] : [brief];
  answer([{ type: "assistant", content: [] }, ...users]);
} else if (method === "POST" && path === "/api/session") answer({ id: "ses_child" });
else if (method === "POST" && path.endsWith("/prompt")) { writeFileSync(log + ".text", JSON.parse(body).text); answer({ id: "msg_1" }); }
else if (method === "POST") console.log(JSON.stringify({ interrupted: true }));
`;

function workspace() {
  const dir = mkdtempSync(join(tmpdir(), "start-reviewer-"));
  const log = join(dir, "calls.jsonl");
  const fake = join(dir, "fake-opencode.mjs");
  writeFileSync(fake, FAKE);
  chmodSync(fake, 0o755);
  const run = (args, { env = {}, input } = {}) =>
    spawnSync(process.execPath, [SCRIPT, "--opencode", fake, ...args], { encoding: "utf8", input, env: { ...process.env, OPENCODE_SESSION_ID: "ses_parent", FAKE_LOG: log, ...env } });
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);
  const file = (name, content) => {
    const path = join(dir, name);
    writeFileSync(path, content);
    return path;
  };
  return { dir, run, calls, file, log };
}

describe("the brief", () => {
  it("starts with the line the subagent tool puts first, then joins the parts in the order written, the last one exactly as it was read", () => {
    const { run, file, dir } = workspace();
    const out = join(dir, "brief.md");
    const result = run(["--description", "d", "--dry-run", out, "--text", file("t.md", "Independent review pass.\nLine two.\n"), "--section", "Plan", file("plan.md", "## Phase 1\nbody\n"), "--section", "Patch", file("p.patch", PATCH)]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(out, "utf8"), `${PREFIX}Independent review pass.\nLine two.\n\n## Plan\n\n## Phase 1\nbody\n\n## Patch\n\n${PATCH}`);
  });

  it("puts a blank line between parts that do not end with a newline", () => {
    const { run, file, dir } = workspace();
    const out = join(dir, "brief.md");
    run(["--description", "d", "--dry-run", out, "--text", file("a", "first"), "--text", file("b", "second")]);
    assert.equal(readFileSync(out, "utf8"), `${PREFIX}first\n\nsecond`);
  });

  it("reads --text - from standard input", () => {
    const { run, dir } = workspace();
    const out = join(dir, "brief.md");
    assert.equal(run(["--description", "d", "--dry-run", out, "--text", "-"], { input: "from stdin\n" }).status, 0);
    assert.equal(readFileSync(out, "utf8"), `${PREFIX}from stdin\n`);
  });

  it("skips a missing optional section, includes an existing one, and refuses a missing required one", () => {
    const { run, file, dir, calls } = workspace();
    const out = join(dir, "brief.md");
    const here = file("here.md", "present\n");
    const result = run(["--description", "d", "--dry-run", out, "--text", file("t", "T\n"), "--section-optional", "Gone", join(dir, "nope.md"), "--section-optional", "Here", here]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(out, "utf8"), `${PREFIX}T\n\n## Here\n\npresent\n`);
    assert.deepEqual(JSON.parse(result.stdout).parts.map((part) => [part.heading, part.skipped === true]), [[undefined, false], ["Gone", true], ["Here", false]]);
    const refused = run(["--description", "d", "--section", "Gone", join(dir, "nope.md")]);
    assert.equal(refused.status, 3);
    assert.match(refused.stderr, /cannot read .*nope\.md/);
    assert.deepEqual(calls(), []);
  });

  it("refuses a brief whose every part was skipped, before any call", () => {
    const { run, dir, calls } = workspace();
    const result = run(["--description", "d", "--section-optional", "Gone", join(dir, "nope.md")]);
    assert.equal(result.status, 3);
    assert.match(result.stderr, /nothing to send/);
    assert.deepEqual(calls(), []);
  });

  it("includes the output of a command, and refuses when it fails or prints nothing", () => {
    const { run, dir, calls } = workspace();
    const out = join(dir, "brief.md");
    assert.equal(run(["--description", "d", "--dry-run", out, "--section-cmd", "Patch", "printf 'a\\nb\\n'"]).status, 0);
    assert.equal(readFileSync(out, "utf8"), `${PREFIX}## Patch\n\na\nb\n`);
    const failed = run(["--description", "d", "--section-cmd", "Patch", "echo broken >&2; exit 4"]);
    assert.equal(failed.status, 3);
    assert.match(failed.stderr, /section Patch failed \(exit 4\): broken/);
    const empty = run(["--description", "d", "--section-cmd", "Patch", "true"]);
    assert.equal(empty.status, 3);
    assert.match(empty.stderr, /is empty/);
    assert.deepEqual(calls(), []);
  });

  it("refuses a file that is not UTF-8 or is empty", () => {
    const { run, dir } = workspace();
    const bad = join(dir, "bad");
    writeFileSync(bad, Buffer.from([0xff, 0xfe, 0x41]));
    assert.match(run(["--description", "d", "--section", "Bad", bad]).stderr, /not valid UTF-8/);
    writeFileSync(bad, " \n");
    assert.match(run(["--description", "d", "--section", "Bad", bad]).stderr, /is empty/);
  });
});

describe("--md", () => {
  const MD = ["# Title", "intro", "## Each pass", "pass text", "```", "# not a heading", "```", "### Part A: hunks", "a text", "### Part B: classes", "b text", "## Stop", "stop text", "Folder: ${CLAUDE_SKILL_DIR}", ""].join("\n");

  it("takes a section up to the next heading of any level, so that its subsections are not part of it", () => {
    assert.equal(markdownSection(MD, "## Each pass"), "## Each pass\npass text\n```\n# not a heading\n```\n");
    assert.equal(markdownSection(MD, "### Part A: hunks"), "### Part A: hunks\na text\n");
    assert.equal(markdownSection(MD, "## Stop"), "## Stop\nstop text\nFolder: ${CLAUDE_SKILL_DIR}\n");
  });

  it("does not match a heading inside a code fence, and refuses one that is not there", () => {
    assert.throws(() => markdownSection(MD, "# not a heading"), /heading not found/);
    assert.throws(() => markdownSection(MD, "### Part Z"), /heading not found/);
    assert.throws(() => markdownSection(MD, "Part A"), /not a Markdown heading line/);
  });

  it("goes into the brief with its own heading line, from the file the command names, with the folder of that file for CLAUDE_SKILL_DIR", () => {
    const { run, file, dir } = workspace();
    const out = join(dir, "brief.md");
    const skill = file("SKILL.md", MD);
    assert.equal(run(["--description", "d", "--dry-run", out, "--md", skill, "### Part B: classes", "--md", skill, "### Part A: hunks", "--md", skill, "## Stop"]).status, 0);
    assert.equal(readFileSync(out, "utf8"), `${PREFIX}### Part B: classes\nb text\n\n### Part A: hunks\na text\n\n## Stop\nstop text\nFolder: ${dir}\n`);
  });
});

describe("starting the reviewer", () => {
  it("creates a general child of the parent on the parent's model, sends the brief unchanged, reads it back and prints no text of it", () => {
    const { run, file, calls } = workspace();
    const result = run(["--description", "Diff review pass 1", "--text", file("t", "Intro\n"), "--section", "Patch", file("p.patch", PATCH)]);
    assert.equal(result.status, 0, result.stderr);
    const brief = `${PREFIX}Intro\n\n## Patch\n\n${PATCH}`;
    assert.deepEqual(calls(), [
      { method: "GET", path: "/api/session/ses_parent" },
      { method: "POST", path: "/api/session", body: { parentID: "ses_parent", agent: "general", title: "Diff review pass 1", model: { id: "sonnet", providerID: "claude-agent", variant: "xhigh" }, metadata: { apana: { review: "diff" } } } },
      { method: "POST", path: "/api/session/ses_child/prompt", body: { text: brief } },
      { method: "GET", path: "/api/session/ses_child/message" },
    ]);
    const summary = JSON.parse(result.stdout);
    assert.equal(summary.sessionID, "ses_child");
    assert.equal(summary.model, "claude-agent/sonnet#xhigh");
    assert.equal(summary.verified, true);
    assert.equal(summary.chars, brief.length);
    assert.equal(summary.sha256, sha256(brief));
    assert.deepEqual(summary.parts.map((part) => part.sha256), [sha256("Intro\n"), sha256(PATCH)]);
    assert.equal(summary.parts[1].bytes, Buffer.byteLength(PATCH));
    assert.equal(summary.parts[1].lines, 6);
    assert.equal(result.stdout.includes("SECRET_MARKER"), false, "the text of a part is never printed");
    assert.equal(result.stderr, "");
  });

  it("marks the child only when the brief ends with the patch: a plan reviewer keeps OpenCode's own compaction", () => {
    for (const parts of [["--section", "The plan"], ["--section", "Patch"]]) {
      const { run, file, calls } = workspace();
      run(["--description", "d", ...parts, file("p", "x\n"), "--text", file("t", "after\n")]);
      assert.equal("metadata" in calls()[1].body, false, parts[1]);
    }
  });

  it("uses --model, with and without a variant, instead of the parent's", () => {
    const first = workspace();
    first.run(["--description", "d", "--model", "remote/vendor/r#high", "--text", first.file("t", "x\n")]);
    assert.deepEqual(first.calls()[1].body.model, { providerID: "remote", id: "vendor/r", variant: "high" });
    const second = workspace();
    second.run(["--description", "d", "--model", "local/r", "--text", second.file("t", "x\n")]);
    assert.deepEqual(second.calls()[1].body.model, { providerID: "local", id: "r" });
    assert.equal(workspace().run(["--description", "d", "--model", "noslash", "--text", "-"], { input: "x" }).status, 2);
  });

  it("takes the parent from --parent or from OPENCODE_SESSION_ID, and refuses to start without one", () => {
    const { run, file, calls } = workspace();
    run(["--description", "d", "--parent", "ses_other", "--text", file("t", "x\n")]);
    assert.equal(calls()[0].path, "/api/session/ses_other");
    assert.equal(calls()[1].body.parentID, "ses_other");
    const none = workspace();
    const refused = none.run(["--description", "d", "--text", none.file("t", "x\n")], { env: { OPENCODE_SESSION_ID: "" } });
    assert.equal(refused.status, 3);
    assert.match(refused.stderr, /no parent session/);
    assert.deepEqual(none.calls(), []);
  });

  it("removes the child it created when the brief cannot be sent, and says it failed", () => {
    const { run, file, calls } = workspace();
    const result = run(["--description", "d", "--text", file("t", "x\n")], { env: { FAKE_FAIL: "POST /api/session/ses_child/prompt" } });
    assert.equal(result.status, 3);
    assert.match(result.stderr, /api POST \/api\/session\/ses_child\/prompt failed/);
    assert.deepEqual(
      calls().map(({ method, path }) => `${method} ${path}`),
      ["GET /api/session/ses_parent", "POST /api/session", "POST /api/session/ses_child/prompt", "POST /api/session/ses_child/interrupt", "DELETE /api/session/ses_child"],
    );
    assert.equal(result.stdout, "");
  });

  it("removes the child and refuses when none of the user messages of its session is the brief", () => {
    const { run, file, calls } = workspace();
    const result = run(["--description", "d", "--text", file("t", "x\n")], { env: { FAKE_CORRUPT: "1" } });
    assert.equal(result.status, 3);
    assert.match(result.stderr, /no user message of session ses_child is the brief that was sent; the session was removed/);
    assert.deepEqual(calls().slice(-2).map(({ method, path }) => `${method} ${path}`), ["POST /api/session/ses_child/interrupt", "DELETE /api/session/ses_child"]);
    assert.equal(result.stdout, "");
  });

  it("does not say the session was removed when it could not be deleted", () => {
    const { run, file } = workspace();
    const result = run(["--description", "d", "--text", file("t", "x\n")], { env: { FAKE_CORRUPT: "1", FAKE_FAIL: "DELETE /api/session/ses_child" } });
    assert.equal(result.status, 3);
    assert.match(result.stderr, /could not be removed: delete it/);
    assert.doesNotMatch(result.stderr, /the session was removed/);
    assert.equal(result.stdout, "");
  });

  it("starts the reviewer and says verified null when the child's messages cannot be read", () => {
    const { run, file } = workspace();
    const result = run(["--description", "d", "--text", file("t", "x\n")], { env: { FAKE_NO_MESSAGES: "1" } });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).verified, null);
  });

  it("finds the brief among several user messages of the child, and refuses when none of them is", () => {
    const { run, file } = workspace();
    const found = run(["--description", "d", "--text", file("t", "x\n")], { env: { FAKE_OTHER_USERS: "1" } });
    assert.equal(found.status, 0, found.stderr);
    assert.equal(JSON.parse(found.stdout).verified, true, "an earlier and a later user message do not hide the brief");
    const missing = run(["--description", "d", "--text", file("t", "x\n")], { env: { FAKE_OTHER_USERS: "1", FAKE_CORRUPT: "1" } });
    assert.equal(missing.status, 3);
    assert.match(missing.stderr, /no user message of session ses_child is the brief that was sent; the session was removed/);
  });

  it("says verified null when the messages can be read but none of them is a user message", () => {
    const { run, file } = workspace();
    const result = run(["--description", "d", "--text", file("t", "x\n")], { env: { FAKE_NO_USER: "1" } });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).verified, null);
  });

  it("starts nothing when a part is refused", () => {
    const { run, file, calls, dir } = workspace();
    const result = run(["--description", "d", "--text", file("t", "x\n"), "--section", "Plan", join(dir, "missing.md")]);
    assert.equal(result.status, 3);
    assert.deepEqual(calls(), []);
  });

  it("refuses wrong arguments with exit 2", () => {
    const { run } = workspace();
    for (const args of [[], ["--description", "d"], ["--text", "-"], ["--description", "d", "--bogus"], ["--description", "d", "--section", "only heading"], ["--description", "d", "--description", "e", "--text", "-"]]) {
      const result = run(args, { input: "x" });
      assert.equal(result.status, 2, args.join(" "));
      assert.match(result.stderr, /^.+\nusage: start-reviewer\.mjs/);
    }
  });

  it("says when opencode is not installed", () => {
    const { dir, file } = workspace();
    const result = spawnSync(process.execPath, [SCRIPT, "--opencode", join(dir, "absent"), "--description", "d", "--text", file("t", "x\n")], { encoding: "utf8", env: { ...process.env, OPENCODE_SESSION_ID: "ses_parent" } });
    assert.equal(result.status, 3);
    assert.match(result.stderr, /not found on PATH/);
  });
});

describe("the pieces the make-plan wave shares", () => {
  it("briefOf returns the brief and the summary that the serial command writes, from parts in the command's own shape", () => {
    const { file, dir } = workspace();
    const parts = [
      { name: "--text", values: [file("t", "Intro\n")] },
      { name: "--section", values: ["Patch", file("p.patch", PATCH)] },
    ];
    const { brief, summary } = briefOf(parts);
    assert.equal(brief, `${PREFIX}Intro\n\n## Patch\n\n${PATCH}`);
    assert.equal(summary.chars, brief.length);
    assert.equal(summary.sha256, sha256(brief));
    assert.deepEqual(summary.parts.map((part) => part.sha256), [sha256("Intro\n"), sha256(PATCH)]);
    assert.throws(() => briefOf([{ name: "--section", values: ["Gone", join(dir, "nope.md")] }]), Refused);
  });

  it("createChild and promptChild make exactly one POST each, with the reserved ids, and return the server's receipt without reading anything back", () => {
    const { dir, calls } = workspace();
    const program = join(dir, "fake-opencode.mjs");
    process.env.FAKE_LOG = join(dir, "calls.jsonl");
    try {
      const child = createChild(program, { parent: "ses_parent", title: "Reviewer round 1 P1", model: { providerID: "p", id: "m", variant: "high" }, id: "ses_reserved" });
      assert.equal(child.id, "ses_child");
      const prompt = promptChild(program, { sessionID: "ses_child", text: "brief", id: "msg_reserved" });
      assert.equal(prompt.id, "msg_1");
    } finally {
      delete process.env.FAKE_LOG;
    }
    assert.deepEqual(calls(), [
      { method: "POST", path: "/api/session", body: { id: "ses_reserved", parentID: "ses_parent", agent: "general", title: "Reviewer round 1 P1", model: { providerID: "p", id: "m", variant: "high" } } },
      { method: "POST", path: "/api/session/ses_child/prompt", body: { id: "msg_reserved", text: "brief" } },
    ]);
  });

  it("a failed POST says whether the server answered with a client error (definitive) or not (uncertain)", () => {
    const { dir } = workspace();
    const program = join(dir, "fake-opencode.mjs");
    process.env.FAKE_LOG = join(dir, "calls.jsonl");
    try {
      process.env.FAKE_FAIL = "POST /api/session";
      assert.throws(() => createChild(program, { parent: "ses_parent", title: "t" }), (error) => error instanceof Refused && error.uncertain === true);
      process.env.FAKE_FAIL = "POST /api/session"; process.env.FAKE_FAIL_TEXT = "HTTP 409";
      assert.throws(() => createChild(program, { parent: "ses_parent", title: "t" }), (error) => error instanceof Refused && error.uncertain === false);
      assert.throws(() => createChild(join(dir, "absent"), { parent: "ses_parent", title: "t" }), (error) => error instanceof Refused && error.uncertain === false && /not found on PATH/.test(error.message));
    } finally {
      delete process.env.FAKE_FAIL;
      delete process.env.FAKE_FAIL_TEXT;
      delete process.env.FAKE_LOG;
    }
  });
});
