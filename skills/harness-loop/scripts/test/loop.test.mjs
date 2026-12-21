// Tests of loop.mjs, the command line of harness-loop (estimate, run, status, apply) and of lib/apply.mjs, against support/fake-opencode.mjs: a fake `opencode` that answers like a server and,
// with control.roles, acts like each role (a proposer writes a harness, a rollout writes a deliverable, the selector chooses, the reflector writes verdicts). Every complete run is a child
// process that starts when this file is loaded, so that the scenarios run side by side. Node stdlib only; nothing here reaches a real server or a model.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Refused } from "../../../review-diff/scripts/start-reviewer.mjs";
import { install, preview } from "../lib/apply.mjs";
import { Ledger } from "../lib/ledger.mjs";
import { digest } from "../lib/tree.mjs";
import { resolveServer } from "../loop.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const LOOP = join(HERE, "..", "loop.mjs");
const SUPPORT = join(HERE, "support");
const SERVER = "http://127.0.0.1:4096";
const TASK = "Write answer.txt with the number of rows in src/data.txt.\n";
const WORKSPACE = {
  "AGENTS.md": ["# Rules\nBase rule line.\n"],
  "src/data.txt": ["row\nrow\n"],
  ".opencode/skills/base-skill/SKILL.md": ["---\nname: base-skill\ndescription: when to load it\n---\nbody\n"],
  ".opencode/scripts/helper.sh": ["#!/bin/sh\necho helper\n", 0o755],
};
const STAGES = ["base1", "base2", "inv1", "dom1", "inv2", "dom2", "cand-inv1", "cand-dom1", "cand-inv2", "cand-dom2", "agg1", "agg2", "final1", "final2", "selector", "reflector"];
const DENY = { action: "*", resource: "*", effect: "deny" };
const allow = (action, resource = "*") => ({ action, resource, effect: "allow" });

const made = [];
after(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const scratch = (name) => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), `harness-loop-loop-${name}-`));
  made.push(dir);
  return dir;
};
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const refused = (pattern) => (error) => error instanceof Refused && pattern.test(error.message);

/** A fake server in its own folder: `program` is the `opencode` that loop.mjs is told to use (APANA_OPENCODE). */
function fake(dir) {
  mkdirSync(dir, { recursive: true });
  const program = join(dir, "opencode");
  writeFileSync(program, `#!/bin/sh\nFAKE_DIR='${dir}' exec '${process.execPath}' '${join(SUPPORT, "fake-opencode.mjs")}' "$@"\n`);
  chmodSync(program, 0o755);
  const lines = (name) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);
  return {
    dir,
    program,
    control: (value) => writeFileSync(join(dir, "control.json"), JSON.stringify(value)),
    sessions: () => (existsSync(join(dir, "state.json")) ? readJson(join(dir, "state.json")).sessions : {}),
    calls: () => lines("calls.jsonl"),
    /** the calls that went to a server, without `service status` */
    api: () => lines("calls.jsonl").filter((call) => call.path.startsWith("/")),
    seen: () => lines("seen.jsonl"),
  };
}
function world(name, { control = {}, files = WORKSPACE, task = TASK } = {}) {
  const root = scratch(name);
  const w = { root, workspace: join(root, "workspace"), task: join(root, "task.md"), xdg: join(root, "xdg"), runDir: join(root, "runs", "r1"), server: fake(join(root, "server")) };
  for (const [path, [content, mode = 0o644]] of Object.entries(files)) {
    mkdirSync(dirname(join(w.workspace, path)), { recursive: true });
    writeFileSync(join(w.workspace, path), content);
    chmodSync(join(w.workspace, path), mode);
  }
  writeFileSync(w.task, task);
  w.server.control({ roles: true, serviceUrl: SERVER, ...control });
  return w;
}
/** The library entries that earlier runs of a domain left. */
function libraryEntry(w, text, domain = "general") {
  const dir = join(w.xdg, "opencode", "apana", "harness-loop", "library", domain, "entries");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "20260101T000000Z-earlier.md"), text);
}
const libraryEntries = (w, domain = "general") => {
  try {
    return readdirSync(join(w.xdg, "opencode", "apana", "harness-loop", "library", domain, "entries"));
  } catch {
    return [];
  }
};
/** `--name value` for each option, `--name` for a `true`, nothing for false or undefined. */
const cli = (command, options) => [command, ...Object.entries(options).flatMap(([name, value]) => (value === undefined || value === false ? [] : value === true ? [`--${name}`] : [`--${name}`, String(value)]))];
const runArgs = (w, over = {}) => cli("run", { go: true, workspace: w.workspace, task: w.task, executor: "stub/exec", improver: "stub/imp#high", selector: "stub/sel", k: 2, server: SERVER, "run-dir": w.runDir, ...over });
const loop = (w, args, { env = {}, timeout = 300_000 } = {}) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, [LOOP, ...args], { env: { ...process.env, APANA_OPENCODE: w.server.program, XDG_DATA_HOME: w.xdg, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const timer = setTimeout(() => child.kill("SIGKILL"), timeout);
    child.on("close", (status, signal) => {
      clearTimeout(timer);
      resolve({ status, signal, stdout, stderr });
    });
  });
const started = (fn) => {
  const promise = fn();
  promise.catch(() => {}); // a failure is reported by the tests that await it
  return promise;
};
/** Every file below `dir` with its size, mode, modification time and content hash: two equal listings are two untouched folders. */
function listing(dir) {
  const out = [];
  const visit = (path) => {
    for (const name of readdirSync(path).sort()) {
      const full = join(path, name);
      const stat = statSync(full);
      if (stat.isDirectory()) visit(full);
      else out.push(`${full.slice(dir.length)}:${stat.size}:${stat.mode}:${stat.mtimeMs}:${createHash("sha256").update(readFileSync(full)).digest("hex")}`);
    }
  };
  visit(dir);
  return out;
}
const postsOf = (calls) => calls.filter((call) => call.method === "POST" && call.path === "/api/session");
const promptsOf = (calls) => calls.filter((call) => call.method === "POST" && /^\/api\/session\/[^/]+\/prompt$/.test(call.path));
const stagesOf = (w) => readJson(join(w.runDir, "ledger.json")).stages;
const seenAs = (w, title) => w.server.seen().find((entry) => entry.title === title);

// ---- the scenarios: each is one or more runs of loop.mjs, started now ----

const MAIN = started(async () => {
  const w = world("main", { control: { roles: true, serviceUrl: SERVER } });
  libraryEntry(w, "# Lesson from run earlier\n\nEARLIER_LESSON_TEXT\n");
  const before = { workspace: digest(w.workspace) };
  const result = await loop(w, runArgs(w));
  return { w, result, before, after: { workspace: digest(w.workspace) } };
});
const RESUME = started(async () => {
  const w = world("resume");
  w.server.control({ roles: true, serviceUrl: SERVER, kill: [{ match: "^POST /api/session$", when: "after", nth: 3 }] });
  const killed = await loop(w, runArgs(w));
  const state = { run: listing(w.runDir), calls: w.server.calls().length };
  state.result = await loop(w, cli("status", { "run-dir": w.runDir }));
  state.runAfter = listing(w.runDir);
  state.callsAfter = w.server.calls().length;
  const tried = {};
  for (const [name, over] of Object.entries({ route: { server: "http://127.0.0.1:4097" }, nonlocal: { server: "http://example.com:4096" }, executor: { executor: "stub/other" } })) {
    tried[name] = { result: await loop(w, runArgs(w, over)), calls: w.server.calls().length };
  }
  const resumed = await loop(w, runArgs(w));
  return { w, killed, state, tried, resumed };
});
const SELECTOR_KILL = started(async () => {
  const w = world("selkill");
  w.server.control({ roles: true, serviceUrl: SERVER, kill: [{ match: "^POST /api/session/[^/]+/prompt$", when: "after", nth: 15 }] });
  const killed = await loop(w, runArgs(w));
  const stage = stagesOf(w).find((entry) => entry.name === "selector");
  const during = { state: stage.state, folder: existsSync(stage.directory) };
  const resumed = await loop(w, runArgs(w));
  return { w, killed, during, resumed, directory: stage.directory };
});
const STALE_SELECTOR = started(async () => {
  const w = world("stale");
  const stale = join(realpathSync(tmpdir()), `hl-${createHash("sha256").update(w.runDir).digest("hex").slice(0, 12)}`, "work");
  mkdirSync(join(stale, "context"), { recursive: true });
  writeFileSync(join(stale, "context", "left-by-a-crash.md"), "STALE_EVIDENCE\n");
  return { w, result: await loop(w, runArgs(w)) };
});
const KEEP = started(async () => {
  const w = world("keep");
  return { w, result: await loop(w, runArgs(w, { k: 1, keep: true })) };
});
const DEFAULT_ROUTE = started(async () => {
  const w = world("default");
  return { w, result: await loop(w, runArgs(w, { k: 1, server: undefined })) };
});
const ONE_ELIGIBLE = started(async () => {
  const w = world("one", { control: { roles: true, serviceUrl: SERVER, outcomes: { final1: "failed" } } });
  return { w, result: await loop(w, runArgs(w)) };
});
const ZERO_ELIGIBLE = started(async () => {
  const w = world("zero", { control: { roles: true, serviceUrl: SERVER, outcomes: { final1: "failed", final2: "interrupted" } } });
  return { w, result: await loop(w, runArgs(w)) };
});
const K_ONE = started(async () => {
  const w = world("kone");
  return { w, result: await loop(w, runArgs(w, { k: 1 })) };
});
const LEAK = started(async () => {
  const w = world("leak", { control: { roles: true, serviceUrl: SERVER, leak: true } });
  return { w, result: await loop(w, runArgs(w)) };
});
const TASK_LINE = started(async () => {
  const w = world("taskline", { control: { roles: true, serviceUrl: SERVER, leak: true, harnessLine: TASK.trim() } });
  return { w, result: await loop(w, runArgs(w)) };
});
const NO_USAGE = started(async () => {
  const w = world("nousage", { control: { roles: true, serviceUrl: SERVER, noUsage: true } });
  return { w, result: await loop(w, runArgs(w, { k: 1 })) };
});
const BLOCKED = started(async () => {
  const w = world("blocked", { control: { roles: true, serviceUrl: SERVER, fail: { "^POST /api/session/[^/]+/prompt$": "boom: the server went away" } } });
  return { w, result: await loop(w, runArgs(w, { k: 1 })) };
});
const BAD_EDIT = started(async () => {
  const w = world("badedit", { control: { roles: true, serviceUrl: SERVER, badEdit: ["dom1"], noEdit: ["inv1"] } });
  return { w, result: await loop(w, runArgs(w, { k: 1 })) };
});
const REFLECTIONS = Object.fromEntries(
  ["missing", "duplicate", "word", "stranger", "nolesson"].map((mode) => [
    mode,
    started(async () => {
      const w = world(`reflect-${mode}`, { control: { roles: true, serviceUrl: SERVER, reflection: mode } });
      return { w, result: await loop(w, runArgs(w, { k: 1 })) };
    }),
  ]),
);
/** a lesson from one run reaches a later proposer of the same domain, not one of another domain; the third run starts from the same library folder */
const LESSON = started(async () => {
  const first = world("lesson1");
  const one = await loop(first, runArgs(first, { k: 1, domain: "legal" }));
  const second = world("lesson2");
  second.xdg = first.xdg;
  second.runDir = join(second.root, "runs", "r2");
  const two = await loop(second, runArgs(second, { k: 1, domain: "legal" }));
  const third = world("lesson3");
  third.xdg = first.xdg;
  third.runDir = join(third.root, "runs", "r3");
  const other = await loop(third, runArgs(third, { k: 1, domain: "medical" }));
  return { first, one, second, two, third, other };
});
/** the finished runs that apply is tried on: copies of MAIN's run folder and workspace */
function disposable({ w }) {
  const root = scratch("apply");
  const workspace = join(root, "workspace");
  const runDir = join(root, "runs", "r1");
  cpSync(w.workspace, workspace, { recursive: true });
  cpSync(w.runDir, runDir, { recursive: true });
  const ledger = readJson(join(runDir, "ledger.json"));
  ledger.settings.workspace = realpathSync(workspace);
  writeFileSync(join(runDir, "ledger.json"), JSON.stringify(ledger, null, 2));
  return { root, workspace: realpathSync(workspace), runDir, w: { ...w, workspace: realpathSync(workspace), runDir, root } };
}
/** the chosen harness of a disposable run replaced by `files` ({ path: [content, mode] }), with the digest that selection.json records */
function setChosen(run, files) {
  const chosen = join(run.runDir, "chosen");
  rmSync(chosen, { recursive: true, force: true });
  mkdirSync(chosen, { recursive: true });
  for (const [path, [content, mode = 0o644]] of Object.entries(files)) {
    mkdirSync(dirname(join(chosen, path)), { recursive: true });
    writeFileSync(join(chosen, path), content);
    chmodSync(join(chosen, path), mode);
  }
  const selection = readJson(join(run.runDir, "selection.json"));
  selection.chosenDigest = digest(chosen);
  writeFileSync(join(run.runDir, "selection.json"), JSON.stringify(selection, null, 2));
}
const applyCli = (run, write = false, over = {}) => loop(run.w, cli("apply", { "run-dir": run.runDir, workspace: run.workspace, write, ...over }));

describe("estimate", () => {
  it("prints the calculated counts of one run at k=2, says that the cost is not estimated, and starts no session", async () => {
    const w = world("estimate");
    const { status, stdout } = await loop(w, ["estimate", "--k", "2"]);
    assert.equal(status, 0);
    for (const line of ["rollouts 8 (calculated)", "improver 6 (calculated)", "selector 1 (calculated)", "reflector 1 (calculated)", "sessions 16 (calculated)"]) assert.ok(stdout.split("\n").includes(line), `missing: ${line}\n${stdout}`);
    assert.match(stdout, /cost: not estimated/);
    assert.match(stdout, /k=2/);
    assert.deepEqual(w.server.calls(), [], "no call of any kind: no session, no server read");
  });

  it("uses k=2 when k is not given, and at k=1 counts 4 rollouts, 3 improver sessions, no selector and one reflector: 8 sessions", async () => {
    const w = world("estimate1");
    assert.match((await loop(w, ["estimate"])).stdout, /^sessions 16 \(calculated\)$/m);
    const { stdout } = await loop(w, ["estimate", "--k", "1"]);
    for (const line of ["rollouts 4 (calculated)", "improver 3 (calculated)", "reflector 1 (calculated)", "sessions 8 (calculated)"]) assert.ok(stdout.split("\n").includes(line), `missing: ${line}\n${stdout}`);
    assert.match(stdout, /^selector 0 \(calculated/m);
    assert.deepEqual(w.server.calls(), []);
  });

  it("says which model each role runs on and what is sent to it when the models, the workspace and the task are given", async () => {
    const w = world("estimate2");
    const { status, stdout } = await loop(w, cli("estimate", { k: 2, executor: "stub/exec", improver: "stub/imp#high", selector: "stub/sel", workspace: w.workspace, task: w.task }));
    assert.equal(status, 0, stdout);
    assert.match(stdout, /executor: stub\/exec/);
    assert.match(stdout, /improver: stub\/imp#high/);
    assert.match(stdout, /selector: stub\/sel/);
    assert.match(stdout, /data sent/i);
    assert.match(stdout, /harness surface: 3 files/);
    assert.match(stdout, new RegExp(`task: ${TASK.length} bytes`));
    assert.deepEqual(w.server.calls(), []);
  });

  it("refuses a k that is not a positive safe integer, with no call", async () => {
    const w = world("estimate3");
    for (const k of ["0", "-1", "1.5", "abc", "2x", "1e1", "", "9007199254740993", "9007199254740991"]) {
      const { status, stderr } = await loop(w, ["estimate", "--k", k]);
      assert.equal(status, 3, `k=${JSON.stringify(k)}`);
      assert.match(stderr, /k/);
    }
    assert.deepEqual(w.server.calls(), []);
  });
});

describe("run: what is refused before anything is sent", () => {
  it("refuses a run without --go with exit 3, starts no session, makes no call and creates no folder", async () => {
    const w = world("nogo");
    const { status, stderr } = await loop(w, runArgs(w, { go: false }));
    assert.equal(status, 3);
    assert.match(stderr, /--go/);
    assert.deepEqual(w.server.calls(), []);
    assert.ok(!existsSync(w.runDir));
    assert.equal((await loop(w, ["run"])).status, 3, "the go-ahead is asked for before anything else");
    assert.deepEqual(w.server.calls(), []);
  });

  it("refuses a k that is not a positive safe integer before it creates a run folder or sends a request", async () => {
    const w = world("kbad");
    for (const k of ["0", "-1", "1.5", "abc", "2x", "1e1", "9007199254740991"]) {
      const { status, stderr } = await loop(w, runArgs(w, { k }));
      assert.equal(status, 3, `k=${k}: ${stderr}`);
      assert.match(stderr, /\bk\b/);
    }
    assert.deepEqual(w.server.calls(), []);
    assert.ok(!existsSync(w.runDir));
  });

  it("refuses a missing argument and an unknown flag as a usage error (exit 2) without a call", async () => {
    const w = world("usage");
    assert.equal((await loop(w, runArgs(w, { task: undefined }))).status, 2);
    assert.equal((await loop(w, runArgs(w, { executor: undefined }))).status, 2);
    assert.equal((await loop(w, [...runArgs(w), "--nonsense"])).status, 2);
    assert.equal((await loop(w, ["nonsense"])).status, 2);
    assert.equal((await loop(w, ["status"])).status, 2);
    assert.equal((await loop(w, runArgs(w, { executor: "no-slash" }))).status, 3);
    assert.deepEqual(w.server.calls(), []);
  });

  it("accepts a loopback endpoint (127.x, localhost, ::1), and refuses any other host, credentials, a path and a look-alike, naming the endpoint", () => {
    const { program } = world("endpoint").server;
    for (const [given, wanted] of [["http://127.0.0.1:4096", "http://127.0.0.1:4096"], ["http://localhost:4096", "http://localhost:4096"], ["http://[::1]:4096", "http://[::1]:4096"], ["http://127.1.2.3:80", "http://127.1.2.3"], ["https://127.0.0.1:8443/", "https://127.0.0.1:8443"]]) {
      assert.equal(resolveServer({ program, server: given }), wanted, given);
    }
    for (const bad of ["http://example.com:4096", "http://10.0.0.5:4096", "http://0.0.0.0:4096", "http://127.0.0.1.evil.com:4096", "http://127.0.0.1@evil.com:4096", "http://user:pw@127.0.0.1:4096", "ftp://127.0.0.1", "not a url", "http://127.0.0.1:4096/api", "http://127.0.0.1:4096?x=1", ""]) {
      assert.throws(() => resolveServer({ program, server: bad }), refused(/loopback|URL|server/i), bad);
    }
  });

  it("resolves the default endpoint with `service status`, validates it, and refuses one that cannot be established or is not loopback", () => {
    const w = world("default-endpoint");
    assert.equal(resolveServer({ program: w.server.program }), SERVER);
    assert.deepEqual(w.server.calls().map((call) => `${call.method} ${call.path}`), ["SERVICE status"]);
    w.server.control({ serviceUrl: "http://192.168.1.9:4096" });
    assert.throws(() => resolveServer({ program: w.server.program }), refused(/loopback/));
    w.server.control({ serviceUrl: "http://127.0.0.1:4096\nhttp://127.0.0.1:4097" });
    assert.throws(() => resolveServer({ program: w.server.program }), refused(/cannot be established/));
    w.server.control({});
    assert.throws(() => resolveServer({ program: w.server.program }), refused(/cannot be established.*--server/));
    assert.deepEqual(w.server.api(), [], "no request reached any server");
    assert.throws(() => resolveServer({ program: join(w.root, "no-such-opencode") }), refused(/not found|cannot be established/));
  });

  it("sends no request to a nonlocal --server, and none when the default endpoint is unresolved or nonlocal", async () => {
    const w = world("nonlocal");
    const nonlocal = await loop(w, runArgs(w, { server: "http://example.com:4096" }));
    assert.equal(nonlocal.status, 3);
    assert.match(nonlocal.stderr, /loopback/);
    assert.deepEqual(w.server.calls(), [], "nothing was sent anywhere");
    w.server.control({ roles: true });
    const unresolved = await loop(w, runArgs(w, { server: undefined }));
    assert.equal(unresolved.status, 3);
    assert.match(unresolved.stderr, /cannot be established/);
    w.server.control({ roles: true, serviceUrl: "http://10.1.2.3:4096" });
    const elsewhere = await loop(w, runArgs(w, { server: undefined }));
    assert.equal(elsewhere.status, 3);
    assert.match(elsewhere.stderr, /loopback/);
    assert.deepEqual(w.server.api(), [], "no API call, only the question to `service status`");
    assert.ok(!existsSync(w.runDir));
  });

  it("refuses a host that lacks what the loop calls before it creates a run folder or a session", async () => {
    const w = world("host", { control: { roles: true, serviceUrl: SERVER, openapi: { paths: { "/api/session": { post: { operationId: "session.create", requestBody: { content: { "application/json": { schema: { properties: { id: {}, title: {} } } } } } } } }, components: { schemas: {} } } } });
    const { status, stderr } = await loop(w, runArgs(w));
    assert.equal(status, 3);
    assert.match(stderr, /session\.create has no agent|lacks/);
    assert.deepEqual(w.server.api().map((call) => `${call.method} ${call.path}`), ["GET /openapi.json"], "one read of the schema, no session");
    assert.ok(!existsSync(w.runDir));
  });
});

describe("a complete run at k=2 on the fake server", () => {
  it("exits 0 and creates exactly 16 sessions in the order of the plan: base, proposers, candidate rollouts, composers, final rollouts, selector, reflector", async () => {
    const { w, result } = await MAIN;
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const posts = postsOf(w.server.calls());
    assert.equal(posts.length, 16);
    const stages = stagesOf(w);
    assert.deepEqual(stages.map((stage) => stage.name), STAGES);
    assert.deepEqual(posts.map((call) => call.body.id), stages.map((stage) => stage.sessionId), "the sessions were created in the order of the stages, each with its preallocated id");
    assert.equal(new Set(posts.map((call) => call.body.id)).size, 16);
    assert.equal(promptsOf(w.server.calls()).length, 16, "one prompt for each session");
    assert.deepEqual(posts.map((call) => call.body.title), STAGES.map((name) => (name === "selector" ? "Review" : name)));
    for (const post of posts) assert.ok(!("parentID" in post.body));
  });

  it("gives each role its model: the executor on rollouts, the improver (with its variant) on proposers, composers and the reflector, the selector on the selector", async () => {
    const { w } = await MAIN;
    const models = Object.fromEntries(postsOf(w.server.calls()).map((call, i) => [STAGES[i], call.body.model]));
    const exec = { providerID: "stub", id: "exec" };
    const imp = { providerID: "stub", id: "imp", variant: "high" };
    const sel = { providerID: "stub", id: "sel" };
    for (const name of ["base1", "base2", "cand-inv1", "cand-dom1", "cand-inv2", "cand-dom2", "final1", "final2"]) assert.deepEqual(models[name], exec, name);
    for (const name of ["inv1", "dom1", "inv2", "dom2", "agg1", "agg2", "reflector"]) assert.deepEqual(models[name], imp, name);
    assert.deepEqual(models.selector, sel);
  });

  it("creates the sessions with the permission rules that the real server was shown to enforce: deny everything first, then only the role's own allows", async () => {
    const { w } = await MAIN;
    const rules = Object.fromEntries(postsOf(w.server.calls()).map((call, i) => [STAGES[i], call.body.permissions]));
    for (const name of ["base1", "base2", "cand-inv1", "cand-dom1", "cand-inv2", "cand-dom2", "final1", "final2"]) assert.deepEqual(rules[name], [DENY, allow("read"), allow("glob"), allow("grep"), allow("edit"), allow("skill", "base-skill")], name);
    for (const name of ["inv1", "dom1", "inv2", "dom2", "agg1", "agg2"]) assert.deepEqual(rules[name], [DENY, allow("read"), allow("edit", "context/harness/*")], name);
    for (const name of ["selector", "reflector"]) assert.deepEqual(rules[name], [DENY, allow("read")], name);
  });

  it("puts each session at its own folder under the run folder, apart from the selector's, which is neutral and outside it", async () => {
    const { w } = await MAIN;
    const dirs = Object.fromEntries(postsOf(w.server.calls()).map((call, i) => [STAGES[i], call.body.location.directory]));
    for (const name of STAGES.filter((stage) => stage !== "selector")) assert.equal(dirs[name], join(w.runDir, "stages", name), name);
    assert.ok(!dirs.selector.startsWith(w.runDir) && !dirs.selector.includes("stages"), dirs.selector);
    assert.equal(dirs.selector.split("/").at(-1), "work");
    assert.ok(!existsSync(dirs.selector) && !existsSync(dirname(dirs.selector)), "the selector's folder is removed afterwards");
  });

  it("uses the harness that each rollout was assigned and the task as its prompt, and no base rollout ever holds a candidate's text", async () => {
    const { w } = await MAIN;
    const base = "# Rules\nBase rule line.\n";
    const assigned = { base1: base, base2: base, "cand-inv1": "inv1", "cand-dom1": "dom1", "cand-inv2": "inv2", "cand-dom2": "dom2", final1: "agg1", final2: "agg2" };
    for (const [name, wanted] of Object.entries(assigned)) {
      const entry = seenAs(w, name);
      assert.equal(entry.role, "rollout", name);
      assert.equal(entry.text, TASK, `${name}: the prompt is the task, verbatim`);
      assert.equal(entry.files["AGENTS.md"], wanted === base ? base : `HARNESS_MARKER_TEXT written by ${wanted}\n`, name);
      assert.equal(entry.files["src/data.txt"], "row\nrow\n");
      assert.equal(entry.files[".opencode/skills/base-skill/SKILL.md"].includes("base-skill"), true, `${name}: a skill of the harness is in the sandbox`);
    }
    for (const name of ["base1", "base2"]) assert.ok(!JSON.stringify(seenAs(w, name)).includes("HARNESS_MARKER_TEXT"), `${name} never held a candidate marker`);
    const answers = ["base1", "base2", "cand-inv1", "cand-dom1", "cand-inv2", "cand-dom2", "final1", "final2"].map((name) => readFileSync(join(w.runDir, "stages", name, "answer.txt"), "utf8"));
    assert.equal(new Set(answers).size, 8, "each rollout delivered something of its own");
  });

  it("gives the selector a brief of anonymous ids and deliverables only: no stage name, no path of the run folder, no harness text, no map", async () => {
    const { w } = await MAIN;
    const entry = seenAs(w, "Review");
    assert.equal(entry.role, "selector");
    assert.deepEqual(Object.keys(entry.files).sort(), ["context/candidates/A.md", "context/candidates/B.md", "context/task.md"]);
    assert.equal(entry.files["context/task.md"], TASK);
    assert.match(entry.text, /Choose exactly one of: A, B\./);
    const everything = JSON.stringify(entry);
    for (const leaked of ["agg1", "agg2", "final1", "final2", "base1", "cand-", "inv1", "dom1", w.runDir, "stages", "HARNESS_MARKER", "Base rule line", "idMap"]) assert.ok(!everything.includes(leaked), `the selector's request holds ${leaked}`);
    assert.match(entry.files["context/candidates/A.md"], /deliverable \d/);
    assert.match(entry.files["context/candidates/A.md"], /\[redacted\]/, "the answer that named its own folder is redacted");
    assert.match(entry.files["context/candidates/A.md"], /answer\.txt/);
    assert.deepEqual(entry.permissions, [DENY, allow("read")]);
    const selection = readJson(join(w.runDir, "selection.json"));
    assert.deepEqual(Object.keys(selection.idMap).sort(), ["A", "B"]);
    assert.deepEqual(Object.values(selection.idMap).sort(), ["final1", "final2"]);
    assert.equal(selection.chosenId, "B");
    assert.equal(selection.chosenLabel, selection.idMap.B);
    assert.equal(selection.why, "the second is closer to the request");
    assert.equal(selection.status, "selected");
    assert.equal(selection.fallback, false);
  });

  it("gives a proposer the task, the library, the base trajectories and its own copy of the surface, and no deliverable and no candidate", async () => {
    const { w } = await MAIN;
    for (const name of ["inv1", "dom1", "inv2", "dom2"]) {
      const entry = seenAs(w, name);
      assert.equal(entry.role, name.slice(0, 3));
      assert.deepEqual(Object.keys(entry.files).sort(), ["context/base/base1.md", "context/base/base2.md", "context/harness/.opencode/scripts/helper.sh", "context/harness/.opencode/skills/base-skill/SKILL.md", "context/harness/AGENTS.md", "context/library.md", "context/task.md"], name);
      assert.equal(entry.files["context/task.md"], TASK);
      assert.equal(entry.files["context/harness/AGENTS.md"], "# Rules\nBase rule line.\n");
      assert.match(entry.files["context/library.md"], /EARLIER_LESSON_TEXT/);
      assert.match(entry.files["context/base/base1.md"], /\(base1\)/);
      assert.ok(!entry.files["context/base/base1.md"].includes("(base2)") && entry.files["context/base/base2.md"].includes("(base2)"), "one trajectory in each file");
      assert.match(entry.files["context/base/base1.md"], /## idle: succeeded/);
      assert.ok(!JSON.stringify(entry.files).includes("answer.txt\ndeliverable") && !JSON.stringify(entry.files).includes("HARNESS_MARKER"), `${name}: no deliverable and no other candidate`);
      assert.deepEqual(entry.permissions, [DENY, allow("read"), allow("edit", "context/harness/*")]);
    }
  });

  it("gives each composer all the evidence, the same for both: the base trajectories, the four candidates' diffs and trajectories, the library and the surface", async () => {
    const { w } = await MAIN;
    const [one, two] = ["agg1", "agg2"].map((name) => seenAs(w, name));
    assert.equal(one.role, "composer");
    assert.deepEqual(Object.keys(one.files).sort(), [
      "context/base/base1.md",
      "context/base/base2.md",
      ...["dom1", "dom2", "inv1", "inv2"].flatMap((name) => [`context/candidates/${name}/harness.diff`, `context/candidates/${name}/trajectory.md`]),
      "context/harness/.opencode/scripts/helper.sh",
      "context/harness/.opencode/skills/base-skill/SKILL.md",
      "context/harness/AGENTS.md",
      "context/library.md",
      "context/task.md",
    ]);
    assert.deepEqual(one.files, two.files, "both composers see the same evidence");
    for (const name of ["inv1", "dom1", "inv2", "dom2"]) {
      const diff = one.files[`context/candidates/${name}/harness.diff`];
      assert.match(diff, new RegExp(`\\+HARNESS_MARKER_TEXT written by ${name}\\n`));
      assert.ok(!["inv1", "dom1", "inv2", "dom2"].filter((other) => other !== name).some((other) => diff.includes(`written by ${other}`)), `${name}'s diff is its own`);
      assert.match(diff, /-Base rule line\./);
      const history = one.files[`context/candidates/${name}/trajectory.md`];
      assert.ok(history.includes(`(cand-${name})`) && !history.includes("(base1)"), `${name}'s trajectory is the rollout of its own harness`);
    }
    assert.match(one.files["context/library.md"], /EARLIER_LESSON_TEXT/);
  });

  it("gives the reflector every identified edit with its trajectories, the finals' deliverables, and the selection outcome", async () => {
    const { w } = await MAIN;
    const entry = seenAs(w, "reflector");
    assert.equal(entry.role, "reflector");
    const names = Object.keys(entry.files).sort();
    for (const path of ["context/task.md", "context/library.md", "context/edits.md", "context/selection.md", "context/base/base1.md", "context/base/base2.md", ...["inv1", "dom1", "inv2", "dom2"].flatMap((n) => [`context/candidates/${n}/harness.diff`, `context/candidates/${n}/trajectory.md`]), ...["final1", "final2"].flatMap((n) => [`context/finals/${n}/harness.diff`, `context/finals/${n}/trajectory.md`, `context/finals/${n}/deliverable.diff`])]) assert.ok(names.includes(path), `missing ${path}`);
    assert.deepEqual([...entry.files["context/edits.md"].matchAll(/^## (e\d+)$/gm)].map((match) => match[1]), ["e1", "e2", "e3", "e4"]);
    for (const [i, name] of ["inv1", "dom1", "inv2", "dom2"].entries()) assert.match(entry.files["context/edits.md"], new RegExp(`## e${i + 1}\\n[^]*?candidate: ${name}\\ncomponent: AGENTS\\.md`));
    assert.match(entry.files["context/finals/final1/deliverable.diff"], /\+deliverable \d/);
    const selection = readJson(join(w.runDir, "selection.json"));
    assert.match(entry.files["context/selection.md"], new RegExp(`${selection.chosenLabel} was submitted`));
    assert.match(entry.files["context/selection.md"], /the second is closer to the request/);
    assert.ok(!entry.files["context/selection.md"].includes('"A"'), "the id map stays in selection.json");
    assert.deepEqual(entry.permissions, [DENY, allow("read")]);
  });

  it("writes report.md, selection.json and ledger.json: the chosen harness as a diff against the workspace, the selector's reason, the lessons, and each stage's cost and tokens", async () => {
    const { w } = await MAIN;
    for (const file of ["report.md", "selection.json", "ledger.json"]) assert.ok(existsSync(join(w.runDir, file)), file);
    const report = readFileSync(join(w.runDir, "report.md"), "utf8");
    const selection = readJson(join(w.runDir, "selection.json"));
    const chosenStage = selection.chosenLabel.replace("final", "agg");
    assert.match(report, /^# Harness loop report: r1$/m);
    assert.match(report, new RegExp(`Selected: ${selection.chosenLabel}`));
    assert.match(report, /the second is closer to the request/);
    assert.match(report, new RegExp(`\\+HARNESS_MARKER_TEXT written by ${chosenStage}\\n`));
    assert.match(report, /-Base rule line\./);
    assert.match(report, /\| e1 \| inv1 \| AGENTS\.md \| helped \|/);
    assert.match(report, /\| e4 \| dom2 \| AGENTS\.md \| confounded \|/);
    assert.match(report, /Lesson recorded: .*entries\/.*-r1\.md/);
    for (const name of STAGES) assert.match(report, new RegExp(`\\| ${name} \\| (rollout|improver|selector|reflector) \\| succeeded \\| 0\\.01 \\| 10 \\| 5 \\|`), name);
    assert.match(report, /Calculated maximum at k=2: rollouts 8, improver 6, selector 1, reflector 1, sessions 16/);
    assert.match(report, /Admitted: rollouts 8, improver 6, selector 1, reflector 1, sessions 16/);
    assert.match(report, /Not counted: the polls of the server .* and the requests OpenCode made to the providers/);
    assert.match(report, /total cost 0\.16/);
    assert.equal(selection.chosenStage, chosenStage);
    assert.equal(readFileSync(join(w.runDir, "chosen", "AGENTS.md"), "utf8"), `HARNESS_MARKER_TEXT written by ${chosenStage}\n`);
  });

  it("holds the ledger identity at the end (8 rollouts, 6 improver sessions, the selector and the reflector done), lists every stage as done and leaves no lock", async () => {
    const { w, result } = await MAIN;
    const json = readJson(join(w.runDir, "ledger.json"));
    new Ledger({ k: json.k, stages: json.stages }).assertIdentity();
    assert.ok(json.stages.every((stage) => stage.state === "done" && stage.removed === true));
    assert.ok(!existsSync(join(w.runDir, "ledger.lock")));
    assert.match(result.stdout, /sessions admitted 16 of at most 16/);
    assert.match(result.stdout, /report: .*report\.md/);
  });

  it("leaves the workspace byte-identical, reaches only the one server it was given, and removes every session after saving its trajectory", async () => {
    const { w, before, after: afterRun } = await MAIN;
    assert.equal(afterRun.workspace, before.workspace);
    const calls = w.server.api();
    assert.ok(calls.every((call) => call.server === SERVER), "every API call carries the validated endpoint");
    assert.deepEqual(w.server.sessions(), {}, "no session is left on the server");
    assert.equal(calls.filter((call) => call.method === "DELETE").length, 16);
    for (const name of STAGES) assert.ok(existsSync(join(w.runDir, "outputs", `${name}.trajectory.md`)), `${name}: its trajectory was saved before the session was removed`);
  });
});

describe("a run that is killed and started again", () => {
  it("is killed by the fake after its third session, and status says that it is incomplete without touching the folder or calling the server", async () => {
    const { killed, state } = await RESUME;
    assert.equal(killed.signal, "SIGKILL");
    assert.equal(state.result.status, 0, state.result.stderr);
    assert.match(state.result.stdout, /^state: incomplete$/m);
    assert.match(state.result.stdout, /^lock: process \d+ on .*, no longer running \(the next run takes the lock over\)$/m);
    assert.match(state.result.stdout, /^stages: 3 admitted of at most 16 \(done 2, skipped 0\)$/m);
    assert.match(state.result.stdout, /^ {2}base1 rollout done succeeded$/m);
    assert.match(state.result.stdout, /^ {2}inv1 improver reserved$/m);
    assert.deepEqual(state.runAfter, state.run);
    assert.equal(state.callsAfter, state.calls);
  });

  it("refuses a changed route, a nonlocal route and a changed model before it contacts the server", async () => {
    const { tried, state } = await RESUME;
    const afterKill = { calls: state.calls };
    assert.equal(tried.route.result.status, 3);
    assert.match(tried.route.result.stderr, /changed invocation settings.*server/);
    assert.equal(tried.nonlocal.result.status, 3);
    assert.match(tried.nonlocal.result.stderr, /loopback/);
    assert.equal(tried.executor.result.status, 3);
    assert.match(tried.executor.result.stderr, /changed invocation settings.*executor/);
    for (const name of ["route", "nonlocal", "executor"]) assert.equal(tried[name].calls, afterKill.calls, `${name}: no call was made`);
  });

  it("creates only the 13 missing sessions when it is started again: each stage has one session and one prompt on the server, and the ledger identity holds", async () => {
    const { w, resumed } = await RESUME;
    assert.equal(resumed.status, 0, resumed.stderr);
    const posts = postsOf(w.server.calls());
    assert.equal(posts.length, 16, "3 before the kill and 13 after, none twice");
    assert.equal(new Set(posts.map((call) => call.body.id)).size, 16);
    const prompts = promptsOf(w.server.calls());
    assert.equal(prompts.length, 16);
    assert.equal(new Set(prompts.map((call) => call.body.id)).size, 16);
    const json = readJson(join(w.runDir, "ledger.json"));
    assert.deepEqual(json.stages.map((stage) => stage.name), STAGES);
    new Ledger({ k: 2, stages: json.stages }).assertIdentity();
    assert.ok(existsSync(join(w.runDir, "report.md")));
    assert.ok(!existsSync(join(w.runDir, "ledger.lock")));
  });
});

describe("a run that is killed while the selector works", () => {
  it("keeps the selector's folder until the selector is done, so the run that is started again waits for that one session in it, sends no second prompt, and then removes the folder", async () => {
    const { w, killed, during, resumed, directory } = await SELECTOR_KILL;
    assert.equal(killed.signal, "SIGKILL");
    assert.deepEqual(during, { state: "prompting", folder: true });
    assert.equal(resumed.status, 0, resumed.stderr);
    assert.equal(postsOf(w.server.calls()).length, 16);
    assert.equal(promptsOf(w.server.calls()).length, 16, "the selector's prompt was admitted once and not sent again");
    assert.deepEqual(Object.keys(seenAs(w, "Review").files).sort(), ["context/candidates/A.md", "context/candidates/B.md", "context/task.md"], "the session read its folder, which was still there");
    assert.ok(!existsSync(dirname(directory)));
    assert.equal(readJson(join(w.runDir, "selection.json")).status, "selected");
    new Ledger({ k: 2, stages: stagesOf(w) }).assertIdentity();
  });
});

describe("a selector folder that an earlier crash left behind", () => {
  it("is emptied before the selector reads it: the selector sees its own evidence and nothing else", async () => {
    const { w, result } = await STALE_SELECTOR;
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(Object.keys(seenAs(w, "Review").files).sort(), ["context/candidates/A.md", "context/candidates/B.md", "context/task.md"]);
    assert.ok(!JSON.stringify(seenAs(w, "Review")).includes("STALE_EVIDENCE"));
  });
});

describe("a run that is started again when it is finished, or by another name for its folder", () => {
  it("creates no session, sends no prompt and leaves the report, the selection and the chosen harness as they were, also when the folder is named through a link", async () => {
    const { w, result } = await K_ONE;
    assert.equal(result.status, 0, result.stderr);
    const files = ["report.md", "selection.json", "ledger.json"].map((name) => readFileSync(join(w.runDir, name), "utf8"));
    const chosen = readFileSync(join(w.runDir, "chosen", "AGENTS.md"), "utf8");
    const posts = postsOf(w.server.calls()).length;
    const prompts = promptsOf(w.server.calls()).length;
    const link = join(w.root, "link");
    symlinkSync(join(w.root, "runs"), link);
    for (const dir of [w.runDir, join(link, "r1")]) {
      const again = await loop(w, runArgs(w, { k: 1, "run-dir": dir }));
      assert.equal(again.status, 0, again.stderr);
      assert.match(again.stdout, /run r1: finished/);
      assert.equal(postsOf(w.server.calls()).length, posts);
      assert.equal(promptsOf(w.server.calls()).length, prompts);
    }
    assert.deepEqual(["report.md", "selection.json", "ledger.json"].map((name) => readFileSync(join(w.runDir, name), "utf8")), files);
    assert.equal(readFileSync(join(w.runDir, "chosen", "AGENTS.md"), "utf8"), chosen);
    assert.ok(!existsSync(join(w.runDir, "ledger.lock")));
  });
});

describe("what the selection does with two, one and no eligible final, and at k=1", () => {
  it("with one eligible final, skips the selector (15 sessions), marks the final as unopposed and not selected by a model, and drops the failed one with its reason", async () => {
    const { w, result } = await ONE_ELIGIBLE;
    assert.equal(result.status, 0, result.stderr);
    assert.equal(postsOf(w.server.calls()).length, 15);
    const json = readJson(join(w.runDir, "ledger.json"));
    assert.deepEqual(json.stages.find((stage) => stage.name === "selector"), { name: "selector", role: "selector", state: "skipped", reason: "one eligible final: unopposed, not selected by a model" });
    new Ledger({ k: 2, stages: json.stages }).assertIdentity();
    const selection = readJson(join(w.runDir, "selection.json"));
    assert.equal(selection.status, "unopposed");
    assert.equal(selection.noncompetitive, true);
    assert.equal(selection.chosenLabel, "final2");
    assert.deepEqual(selection.dropped, [{ label: "final1", reason: "the session ended failed" }]);
    const report = readFileSync(join(w.runDir, "report.md"), "utf8");
    assert.match(report, /Unopposed: final2/);
    assert.match(report, /not selected by a model/);
    assert.match(report, /final1 \(the session ended failed\)/);
    assert.match(report, /\| selector \| selector \| skipped/);
    assert.match((await loop(w, cli("apply", { "run-dir": w.runDir, workspace: w.workspace }))).stdout, /modify AGENTS\.md/);
  });

  it("with no eligible final, records no winner, skips the selector, still reflects on the edit evidence without naming a winner, and makes apply refuse", async () => {
    const { w, result } = await ZERO_ELIGIBLE;
    assert.equal(result.status, 0, result.stderr);
    assert.equal(postsOf(w.server.calls()).length, 15);
    const selection = readJson(join(w.runDir, "selection.json"));
    assert.equal(selection.noWinner, true);
    assert.equal(selection.chosenLabel, null);
    assert.equal(selection.chosenDigest, null);
    assert.deepEqual(selection.dropped.map((entry) => entry.label), ["final1", "final2"]);
    assert.ok(!existsSync(join(w.runDir, "chosen")));
    const json = readJson(join(w.runDir, "ledger.json"));
    assert.equal(json.stages.find((stage) => stage.name === "selector").state, "skipped");
    assert.equal(json.stages.find((stage) => stage.name === "reflector").state, "done");
    new Ledger({ k: 2, stages: json.stages }).assertIdentity();
    const entry = seenAs(w, "reflector");
    assert.match(entry.files["context/selection.md"], /no selection/i);
    assert.ok(!/was submitted/.test(entry.files["context/selection.md"]));
    assert.match(readFileSync(join(w.runDir, "report.md"), "utf8"), /No winner/);
    for (const write of [false, true]) {
      const refusedApply = await loop(w, cli("apply", { "run-dir": w.runDir, workspace: w.workspace, write }));
      assert.equal(refusedApply.status, 3, `write=${write}`);
      assert.match(refusedApply.stderr, /no winner/);
    }
  });

  it("at k=1 runs 8 sessions with no selector, delivers the lone final as unopposed and still reflects", async () => {
    const { w, result } = await K_ONE;
    assert.equal(result.status, 0, result.stderr);
    const posts = postsOf(w.server.calls());
    assert.equal(posts.length, 8);
    assert.deepEqual(posts.map((call) => call.body.title), ["base1", "inv1", "dom1", "cand-inv1", "cand-dom1", "agg1", "final1", "reflector"]);
    const json = readJson(join(w.runDir, "ledger.json"));
    assert.equal(json.stages.find((stage) => stage.name === "selector").state, "skipped");
    new Ledger({ k: 1, stages: json.stages }).assertIdentity();
    const selection = readJson(join(w.runDir, "selection.json"));
    assert.equal(selection.status, "unopposed");
    assert.equal(selection.chosenLabel, "final1");
    assert.match(readFileSync(join(w.runDir, "report.md"), "utf8"), /Calculated maximum at k=1: rollouts 4, improver 3, selector 0, reflector 1, sessions 8/);
  });

  it("does not send a final that holds a known harness marker to the selector: the sorted fallback is kept, flagged as a fallback, with the reason", async () => {
    const { w, result } = await LEAK;
    assert.equal(result.status, 0, result.stderr);
    assert.equal(postsOf(w.server.calls()).length, 15, "no selector session");
    assert.ok(!w.server.seen().some((entry) => entry.role === "selector"));
    const selection = readJson(join(w.runDir, "selection.json"));
    assert.equal(selection.fallback, true);
    assert.equal(selection.status, "selected");
    assert.equal(selection.chosenLabel, "final1");
    assert.match(selection.error, /identifying marker/);
    const report = readFileSync(join(w.runDir, "report.md"), "utf8");
    assert.match(report, /Fallback: final1/);
    assert.match(report, /not a judgement/);
    new Ledger({ k: 2, stages: readJson(join(w.runDir, "ledger.json")).stages }).assertIdentity();
  });

  it("does not take a harness line that only repeats the task for an identifying marker: the selector still runs", async () => {
    const { w, result } = await TASK_LINE;
    assert.equal(result.status, 0, result.stderr);
    assert.equal(postsOf(w.server.calls()).length, 16);
    assert.ok(w.server.seen().some((entry) => entry.role === "selector"));
    const selection = readJson(join(w.runDir, "selection.json"));
    assert.equal(selection.fallback, false);
    assert.equal(selection.chosenId, "B");
  });

  it("takes the base harness for a proposal that was thrown away (a file outside the surface), keeps the 16-session shape, and says so in the edits it identifies", async () => {
    const { w, result } = await BAD_EDIT;
    assert.equal(result.status, 0, result.stderr);
    assert.equal(postsOf(w.server.calls()).length, 7, "k=1 without a selector and without a reflector: 8 less the reflector");
    assert.equal(seenAs(w, "cand-dom1").files["AGENTS.md"], "# Rules\nBase rule line.\n", "the rejected proposal ran under the current harness");
    assert.equal(seenAs(w, "cand-inv1").files["AGENTS.md"], "# Rules\nBase rule line.\n", "a proposer that kept the base proposed nothing");
    assert.match(seenAs(w, "agg1").files["context/candidates/dom1/harness.diff"], /proposal thrown away/);
    assert.equal(seenAs(w, "agg1").files["context/candidates/inv1/harness.diff"], "", "no edit, no diff");
    assert.match(readFileSync(join(w.runDir, "report.md"), "utf8"), /dom1: proposal thrown away: .*notes\.txt is outside the harness surface/);
    assert.equal(seenAs(w, "reflector"), undefined, "no edit was identified, so the reflector did not run");
    assert.deepEqual(readJson(join(w.runDir, "ledger.json")).stages.find((stage) => stage.name === "reflector"), { name: "reflector", role: "reflector", state: "skipped", reason: "no edit was proposed: there is nothing to record" });
    new Ledger({ k: 1, stages: readJson(join(w.runDir, "ledger.json")).stages }).assertIdentity();
    assert.match(readFileSync(join(w.runDir, "report.md"), "utf8"), /No edit was identified/);
  });
});

describe("the reflector and the library", () => {
  for (const mode of ["missing", "duplicate", "word", "stranger"]) {
    it(`a reflection with ${{ missing: "a missing verdict", duplicate: "a duplicate verdict", word: "a verdict that is not one of the four words", stranger: "a verdict for an edit that was not identified" }[mode]} publishes no lesson and is not reported as successful`, async () => {
      const { w, result } = await REFLECTIONS[mode];
      assert.equal(result.status, 3, result.stdout + result.stderr);
      assert.match(result.stdout + result.stderr, /reflection is invalid/);
      assert.deepEqual(libraryEntries(w), []);
      const report = readFileSync(join(w.runDir, "report.md"), "utf8");
      assert.match(report, /Reflection: invalid/);
      assert.ok(!/Lesson recorded/.test(report));
      new Ledger({ k: 1, stages: readJson(join(w.runDir, "ledger.json")).stages }).assertIdentity();
    });
  }

  it("keeps every verdict in the report when no lesson transfers (NO_ENTRY) and writes no library entry", async () => {
    const { w, result } = await REFLECTIONS.nolesson;
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(libraryEntries(w), []);
    const report = readFileSync(join(w.runDir, "report.md"), "utf8");
    assert.match(report, /\| e1 \| inv1 \| AGENTS\.md \| helped \|/);
    assert.match(report, /\| e2 \| dom1 \| AGENTS\.md \| hurt \|/);
    assert.match(report, /No lesson was recorded/);
  });

  it("records one lesson with the four verdict words, and a later proposer of the same domain receives it while one of another domain does not", async () => {
    const { first, one, second, two, third, other } = await LESSON;
    assert.equal(one.status, 0, one.stderr);
    assert.equal(two.status, 0, two.stderr);
    assert.equal(other.status, 0, other.stderr);
    const entries = libraryEntries(first, "legal");
    assert.equal(entries.length, 2, "one lesson for each of the two runs of the domain");
    const text = readFileSync(join(first.xdg, "opencode", "apana", "harness-loop", "library", "legal", "entries", entries.find((name) => name.endsWith("-r1.md"))), "utf8");
    assert.match(text, /add the step to the always-loaded AGENTS\.md/);
    assert.match(text, /### e1[^]*verdict: helped/);
    assert.match(text, /### e2[^]*verdict: hurt/);
    assert.ok(!seenAs(first, "inv1").files["context/library.md"].includes("always-loaded"), "the first run had no lesson to read");
    assert.match(seenAs(second, "inv1").files["context/library.md"], /add the step to the always-loaded AGENTS\.md/, "the second run of the domain received it");
    assert.match(seenAs(second, "agg1").files["context/library.md"], /add the step to the always-loaded AGENTS\.md/);
    assert.ok(!seenAs(third, "inv1").files["context/library.md"].includes("always-loaded"), "another domain does not");
    assert.match(readFileSync(join(second.runDir, "frozen", "library.md"), "utf8"), /always-loaded/, "the library input is frozen with the run");
    assert.equal(libraryEntries(third, "medical").length, 1);
  });
});

describe("cleanup, the default route and usage", () => {
  it("removes every session by default and keeps all of them with --keep, without a DELETE", async () => {
    const { w, result } = await KEEP;
    assert.equal(result.status, 0, result.stderr);
    assert.equal(Object.keys(w.server.sessions()).length, 8);
    assert.equal(w.server.api().filter((call) => call.method === "DELETE").length, 0);
    const done = readJson(join(w.runDir, "ledger.json")).stages.filter((stage) => stage.state === "done");
    assert.equal(done.length, 8, "k=1: eight sessions; the skipped selector is a record, not a session");
    assert.ok(done.every((stage) => stage.removed === false));
    const selector = (await MAIN).w;
    assert.deepEqual(selector.server.sessions(), {});
  });

  it("resolves the default endpoint through `service status` and passes it on every API call", async () => {
    const { w, result } = await DEFAULT_ROUTE;
    assert.equal(result.status, 0, result.stderr);
    const calls = w.server.calls();
    assert.deepEqual(calls[0], { method: "SERVICE", path: "status" });
    const api = w.server.api();
    assert.ok(api.length > 20 && api.every((call) => call.server === SERVER));
    assert.equal(readJson(join(w.runDir, "ledger.json")).settings.server, SERVER);
  });

  it("reports an unavailable usage as unavailable, not as a zero", async () => {
    const { w, result } = await NO_USAGE;
    assert.equal(result.status, 0, result.stderr);
    const report = readFileSync(join(w.runDir, "report.md"), "utf8");
    assert.match(report, /\| base1 \| rollout \| succeeded \| unavailable \| unavailable \| unavailable \|/);
    assert.match(report, /total cost unavailable/);
    assert.ok(!/\| 0 \| 0 \| 0 \|/.test(report));
  });
});

describe("status", () => {
  it("reports a missing run folder as a clear error and creates nothing", async () => {
    const w = world("status-missing");
    const missing = join(w.root, "no-such-run");
    const { status, stderr } = await loop(w, cli("status", { "run-dir": missing }));
    assert.equal(status, 3);
    assert.match(stderr, /no ledger in/);
    assert.ok(!existsSync(missing));
    assert.deepEqual(w.server.calls(), []);
  });

  it("reports a blocked run (a stage that could not finish) and a finished one, with no change to the folder and no call", async () => {
    const { w: blocked, result } = await BLOCKED;
    assert.equal(result.status, 3);
    assert.match(result.stderr, /boom: the server went away/);
    assert.match(result.stderr, /run it again to resume/i);
    for (const [run, wanted, extra] of [[blocked, "blocked", /blocked: stage base1 \(prompting\): .*boom/], [(await MAIN).w, "finished", /selection: selected final[12]/]]) {
      const before = listing(run.runDir);
      const calls = run.server.calls().length;
      const out = await loop(run, cli("status", { "run-dir": run.runDir }));
      assert.equal(out.status, 0, out.stderr);
      assert.match(out.stdout, new RegExp(`^state: ${wanted}$`, "m"));
      assert.match(out.stdout, extra);
      assert.deepEqual(listing(run.runDir), before, "status wrote nothing");
      assert.equal(run.server.calls().length, calls, "status called no server");
    }
  });

  it("reports the settings and the stages of a run, and a resumed run as finished", async () => {
    const { w, resumed } = await RESUME;
    assert.equal(resumed.status, 0);
    const out = await loop(w, cli("status", { "run-dir": w.runDir }));
    assert.match(out.stdout, /^run: r1$/m);
    assert.match(out.stdout, /^state: finished$/m);
    assert.match(out.stdout, /^k: 2 {3}domain: general$/m);
    assert.match(out.stdout, /^server: http:\/\/127\.0\.0\.1:4096$/m);
    assert.match(out.stdout, /^stages: 16 admitted of at most 16 \(done 16, skipped 0\)$/m);
  });
});

describe("apply", () => {
  it("without --write prints the diff of the chosen harness against the workspace and the changes it would make, and changes nothing, in the workspace or the run folder", async () => {
    const run = disposable(await MAIN);
    const before = { workspace: listing(run.workspace), run: listing(run.runDir), calls: run.w.server.calls().length };
    const { status, stdout } = await applyCli(run);
    assert.equal(status, 0, stdout);
    assert.match(stdout, /^modify AGENTS\.md$/m);
    assert.match(stdout, /^-Base rule line\.$/m);
    assert.match(stdout, /^\+HARNESS_MARKER_TEXT written by agg[12]$/m);
    assert.match(stdout, /nothing is written/);
    assert.match(stdout, /^workspace: matches the baseline of the run$/m);
    assert.deepEqual(listing(run.workspace), before.workspace);
    assert.deepEqual(listing(run.runDir), before.run);
    assert.equal(run.w.server.calls().length, before.calls, "no server was asked");
  });

  it("with --write installs the chosen harness exactly, backs up the replaced file outside the harness surface, records the apply, and says what it did", async () => {
    const run = disposable(await MAIN);
    const original = readFileSync(join(run.workspace, "AGENTS.md"), "utf8");
    const { status, stdout } = await applyCli(run, true);
    assert.equal(status, 0, stdout);
    const chosen = readFileSync(join(run.runDir, "chosen", "AGENTS.md"), "utf8");
    assert.equal(readFileSync(join(run.workspace, "AGENTS.md"), "utf8"), chosen);
    assert.equal(readFileSync(join(run.runDir, "apply", "backups", "1", "AGENTS.md"), "utf8"), original);
    assert.match(stdout, /applied 1 change/);
    assert.match(stdout, /modify AGENTS\.md/);
    assert.match(stdout, /backups: .*apply\/backups\/1/);
    assert.equal(readJson(join(run.runDir, "apply", "journal.json")).state, "done");
    assert.deepEqual(readdirSync(run.workspace).filter((name) => name.startsWith(".harness-loop")), [], "the staging folder is gone");
    assert.ok(!existsSync(join(run.runDir, "ledger.lock")), "the exclusive access was given up");
    const again = await applyCli(run, true);
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /already installed/);
    assert.equal(readFileSync(join(run.runDir, "apply", "backups", "1", "AGENTS.md"), "utf8"), original, "a backup is never overwritten");
  });

  it("installs the same add, modify and delete set that the preview lists: creates folders, keeps the mode of a script, removes a deleted file, backs up what it replaced or removed", async () => {
    const run = disposable(await MAIN);
    setChosen(run, {
      "AGENTS.md": ["# Rules\nBase rule line.\nNew rule.\n"],
      ".opencode/skills/new-skill/SKILL.md": ["---\nname: new-skill\ndescription: x\n---\nnew\n"],
      ".opencode/skills/new-skill/helper.sh": ["#!/bin/sh\necho new\n", 0o755],
      ".opencode/scripts/helper.sh": ["#!/bin/sh\necho changed\n", 0o700],
    });
    const shown = await applyCli(run);
    for (const line of ["add .opencode/skills/new-skill/SKILL.md", "add .opencode/skills/new-skill/helper.sh", "modify .opencode/scripts/helper.sh", "modify AGENTS.md", "delete .opencode/skills/base-skill/SKILL.md"]) assert.ok(shown.stdout.split("\n").includes(line), `preview: ${line}\n${shown.stdout}`);
    const done = await applyCli(run, true);
    assert.equal(done.status, 0, done.stderr);
    const at = (path) => join(run.workspace, path);
    assert.equal(readFileSync(at("AGENTS.md"), "utf8"), "# Rules\nBase rule line.\nNew rule.\n");
    assert.equal(readFileSync(at(".opencode/skills/new-skill/SKILL.md"), "utf8"), "---\nname: new-skill\ndescription: x\n---\nnew\n");
    assert.equal(statSync(at(".opencode/skills/new-skill/helper.sh")).mode & 0o777, 0o755);
    assert.equal(statSync(at(".opencode/scripts/helper.sh")).mode & 0o777, 0o700);
    assert.equal(readFileSync(at(".opencode/scripts/helper.sh"), "utf8"), "#!/bin/sh\necho changed\n");
    assert.ok(!existsSync(at(".opencode/skills/base-skill/SKILL.md")), "a deleted file is absent");
    const backups = join(run.runDir, "apply", "backups", "1");
    assert.equal(readFileSync(join(backups, ".opencode/skills/base-skill/SKILL.md"), "utf8"), WORKSPACE[".opencode/skills/base-skill/SKILL.md"][0]);
    assert.equal(statSync(join(backups, ".opencode/scripts/helper.sh")).mode & 0o777, 0o755, "a backup keeps the mode");
    assert.ok(!existsSync(join(backups, ".opencode/skills/new-skill")), "nothing existed to back up for an added file");
    assert.equal(readFileSync(at("src/data.txt"), "utf8"), "row\nrow\n");
    assert.deepEqual(readdirSync(at(".opencode")).sort(), ["scripts", "skills"]);
  });

  it("refuses without writing anything when an affected file drifted from the baseline, or the workspace is not the one of the run", async () => {
    const run = disposable(await MAIN);
    writeFileSync(join(run.workspace, "AGENTS.md"), "# Rules\nThe owner edited this after the run.\n");
    const before = { workspace: listing(run.workspace), run: listing(run.runDir) };
    const drifted = await applyCli(run, true);
    assert.equal(drifted.status, 3);
    assert.match(drifted.stderr, /differs from the baseline.*AGENTS\.md/s);
    assert.match(drifted.stderr, /nothing was written/);
    assert.deepEqual(listing(run.workspace), before.workspace);
    assert.deepEqual(listing(run.runDir), before.run, "no journal, no backup, no lock left");
    const preview = await applyCli(run);
    assert.equal(preview.status, 0);
    assert.match(preview.stdout, /DRIFT: AGENTS\.md/);
    const other = scratch("other-workspace");
    const wrong = await applyCli(run, true, { workspace: other });
    assert.equal(wrong.status, 3);
    assert.match(wrong.stderr, /workspace/);
    assert.deepEqual(readdirSync(other), []);
  });

  it("refuses without writing anything when an ancestor or the file itself is a symbolic link, or the chosen harness changed since the run", async () => {
    const run = disposable(await MAIN);
    setChosen(run, { "AGENTS.md": ["changed\n"], ".opencode/skills/base-skill/SKILL.md": ["changed skill\n"] });
    const elsewhere = scratch("elsewhere");
    mkdirSync(join(elsewhere, "base-skill"));
    writeFileSync(join(elsewhere, "base-skill", "SKILL.md"), WORKSPACE[".opencode/skills/base-skill/SKILL.md"][0]);
    rmSync(join(run.workspace, ".opencode", "skills"), { recursive: true });
    symlinkSync(elsewhere, join(run.workspace, ".opencode", "skills"));
    const linked = await applyCli(run, true);
    assert.equal(linked.status, 3);
    assert.match(linked.stderr, /symbolic link/);
    assert.equal(readFileSync(join(elsewhere, "base-skill", "SKILL.md"), "utf8"), WORKSPACE[".opencode/skills/base-skill/SKILL.md"][0], "nothing was written through the link");
    assert.equal(readFileSync(join(run.workspace, "AGENTS.md"), "utf8"), "# Rules\nBase rule line.\n");
    assert.ok(!existsSync(join(run.runDir, "apply")));
    const fresh = disposable(await MAIN);
    rmSync(join(fresh.workspace, "AGENTS.md"));
    symlinkSync(join(elsewhere, "base-skill", "SKILL.md"), join(fresh.workspace, "AGENTS.md"));
    const file = await applyCli(fresh, true);
    assert.equal(file.status, 3);
    assert.match(file.stderr, /symbolic link/);
    const tampered = disposable(await MAIN);
    writeFileSync(join(tampered.runDir, "chosen", "AGENTS.md"), "tampered\n");
    const refusedChosen = await applyCli(tampered, true);
    assert.equal(refusedChosen.status, 3);
    assert.match(refusedChosen.stderr, /chosen harness changed/);
    assert.equal(readFileSync(join(tampered.workspace, "AGENTS.md"), "utf8"), "# Rules\nBase rule line.\n");
  });

  it("offers the preview only when another writer holds the run folder", async () => {
    const run = disposable(await MAIN);
    const holder = Ledger.resume(run.runDir);
    try {
      const out = await applyCli(run, true);
      assert.equal(out.status, 3);
      assert.match(out.stderr, /another writer/);
      assert.match(out.stderr, /preview/);
      assert.equal(readFileSync(join(run.workspace, "AGENTS.md"), "utf8"), "# Rules\nBase rule line.\n");
      assert.equal((await applyCli(run)).status, 0, "the preview does not need the lock");
    } finally {
      holder.release();
    }
  });

  it("stops at an interference after the preflight without restoring over the owner's new bytes, reports what it completed and where the backups are, and finishes when asked again after the owner's file is back", async () => {
    const run = disposable(await MAIN);
    setChosen(run, { "AGENTS.md": ["# Rules\nNew.\n"], ".opencode/scripts/helper.sh": ["#!/bin/sh\necho changed\n", 0o755], ".opencode/skills/base-skill/SKILL.md": ["changed skill\n"] });
    const skill = ".opencode/skills/base-skill/SKILL.md";
    const ownerBytes = "---\nname: base-skill\n---\nThe owner typed this while the loop was applying.\n";
    const order = [];
    const hooks = {
      beforeInstall(change) {
        order.push(change.path);
        if (change.path === skill) writeFileSync(join(run.workspace, skill), ownerBytes);
      },
    };
    assert.throws(
      () => install(run.runDir, run.workspace, { hooks }),
      (error) => error instanceof Refused && /base-skill\/SKILL\.md changed while the apply was running/.test(error.message) && /completed: .*modify \.opencode\/scripts\/helper\.sh/s.test(error.message) && /backups: .*apply\/backups\/1/.test(error.message),
    );
    assert.deepEqual(order, [".opencode/scripts/helper.sh", skill], "the changes go in the order of their paths, and it stopped at the second");
    assert.equal(readFileSync(join(run.workspace, skill), "utf8"), ownerBytes, "the owner's bytes were not overwritten, and nothing was restored over them");
    assert.equal(readFileSync(join(run.workspace, ".opencode/scripts/helper.sh"), "utf8"), "#!/bin/sh\necho changed\n", "what was installed before the interference stays");
    assert.equal(readFileSync(join(run.workspace, "AGENTS.md"), "utf8"), "# Rules\nBase rule line.\n", "what came after it was not touched");
    assert.equal(readJson(join(run.runDir, "apply", "journal.json")).state, "applying");
    assert.deepEqual(readdirSync(run.workspace).filter((name) => name.startsWith(".harness-loop")), []);
    assert.ok(!existsSync(join(run.runDir, "ledger.lock")));
    const stillOwners = await applyCli(run, true);
    assert.equal(stillOwners.status, 3, "an owner's file that is neither the baseline nor the chosen one is drift, not something to overwrite");
    assert.equal(readFileSync(join(run.workspace, skill), "utf8"), ownerBytes);
    writeFileSync(join(run.workspace, skill), WORKSPACE[skill][0]);
    const finished = await applyCli(run, true);
    assert.equal(finished.status, 0, finished.stderr);
    assert.equal(readFileSync(join(run.workspace, "AGENTS.md"), "utf8"), "# Rules\nNew.\n");
    assert.equal(readFileSync(join(run.workspace, skill), "utf8"), "changed skill\n");
    assert.equal(readJson(join(run.runDir, "apply", "journal.json")).state, "done");
    assert.equal(readFileSync(join(run.runDir, "apply", "backups", "1", "AGENTS.md"), "utf8"), "# Rules\nBase rule line.\n", "the recovery reused the backups of the interrupted apply");
    assert.equal(readFileSync(join(run.runDir, "apply", "backups", "1", skill), "utf8"), WORKSPACE[skill][0], "the backup is of the file as it was before the owner's change");
  });

  it("recovers from a failure partway: the next apply completes the rest, from the same backups, and never starts over what is already installed", async () => {
    const run = disposable(await MAIN);
    setChosen(run, { "AGENTS.md": ["# Rules\nNew.\n"], ".opencode/scripts/helper.sh": ["#!/bin/sh\necho changed\n", 0o755], ".opencode/skills/new/SKILL.md": ["new\n"] });
    const hooks = {
      beforeInstall(change) {
        if (change.path === "AGENTS.md") throw new Refused("the disk failed");
      },
    };
    assert.throws(() => install(run.runDir, run.workspace, { hooks }), refused(/the disk failed.*completed: modify \.opencode\/scripts\/helper\.sh; delete \.opencode\/skills\/base-skill\/SKILL\.md; add \.opencode\/skills\/new\/SKILL\.md/s));
    assert.equal(readFileSync(join(run.workspace, "AGENTS.md"), "utf8"), "# Rules\nBase rule line.\n");
    assert.equal(readFileSync(join(run.workspace, ".opencode/skills/new/SKILL.md"), "utf8"), "new\n", "the changes before the failure are in place");
    assert.ok(!existsSync(join(run.workspace, ".opencode/skills/base-skill/SKILL.md")));
    assert.equal(readJson(join(run.runDir, "apply", "journal.json")).state, "applying");
    assert.deepEqual(readJson(join(run.runDir, "apply", "journal.json")).completed.length, 3);
    assert.ok(existsSync(join(run.runDir, "apply", "backups", "1", "AGENTS.md")), "the backups were made before the first replacement");
    // an apply that was killed leaves the folder it staged in; the journal names it, and only a folder under that name is removed
    const journal = readJson(join(run.runDir, "apply", "journal.json"));
    mkdirSync(join(run.workspace, ".harness-loop-apply-deadbeef"));
    writeFileSync(join(run.workspace, ".harness-loop-apply-deadbeef", "0"), "stale\n");
    mkdirSync(join(run.workspace, ".harness-loop-apply-someone"));
    writeFileSync(join(run.runDir, "apply", "journal.json"), JSON.stringify({ ...journal, staging: ".harness-loop-apply-deadbeef" }));
    const recovered = install(run.runDir, run.workspace, {});
    assert.ok(!existsSync(join(run.workspace, ".harness-loop-apply-deadbeef")), "the staging folder that the journal names is gone");
    assert.ok(existsSync(join(run.workspace, ".harness-loop-apply-someone")), "a folder that only looks like one is the owner's");
    assert.deepEqual(recovered.completed.map((entry) => `${entry.op} ${entry.path}`), ["modify AGENTS.md"], "only what was left is done: nothing that is installed is touched again");
    assert.equal(readFileSync(join(run.workspace, "AGENTS.md"), "utf8"), "# Rules\nNew.\n");
    assert.ok(existsSync(join(run.runDir, "apply", "backups", "1", ".opencode/skills/base-skill/SKILL.md")));
    assert.ok(!existsSync(join(run.runDir, "apply", "backups", "2")), "one apply, one backup folder");
    assert.equal(readJson(join(run.runDir, "apply", "journal.json")).state, "done");
    const again = install(run.runDir, run.workspace, {});
    assert.deepEqual(again.completed, []);
    assert.match(again.note, /already installed/);
  });

  it("says that there is nothing to apply when the chosen harness is the current one, and writes nothing, not even a journal", async () => {
    const run = disposable(await MAIN);
    setChosen(run, { "AGENTS.md": WORKSPACE["AGENTS.md"], ".opencode/skills/base-skill/SKILL.md": WORKSPACE[".opencode/skills/base-skill/SKILL.md"], ".opencode/scripts/helper.sh": WORKSPACE[".opencode/scripts/helper.sh"] });
    const before = listing(run.workspace);
    const shown = await applyCli(run);
    assert.match(shown.stdout, /^changes: 0 \(add 0, modify 0, delete 0\)$/m);
    assert.match(shown.stdout, /nothing to apply/);
    const written = await applyCli(run, true);
    assert.equal(written.status, 0, written.stderr);
    assert.match(written.stdout, /nothing to apply/);
    assert.deepEqual(listing(run.workspace), before);
    assert.ok(!existsSync(join(run.runDir, "apply")));
  });

  it("refuses to go on from an interrupted apply of another chosen harness, and writes nothing", async () => {
    const run = disposable(await MAIN);
    mkdirSync(join(run.runDir, "apply"), { recursive: true });
    writeFileSync(join(run.runDir, "apply", "journal.json"), JSON.stringify({ version: 1, state: "applying", chosenDigest: "someone-elses", backup: join(run.runDir, "apply", "backups", "1"), completed: [] }));
    const before = listing(run.workspace);
    const out = await applyCli(run, true);
    assert.equal(out.status, 3);
    assert.match(out.stderr, /interrupted apply of another chosen harness/);
    assert.deepEqual(listing(run.workspace), before);
    assert.ok(!existsSync(join(run.runDir, "apply", "backups")));
  });

  it("never clobbers a backup: a second apply on a changed chosen harness writes its own backup folder", async () => {
    const run = disposable(await MAIN);
    mkdirSync(join(run.runDir, "apply", "backups", "1"), { recursive: true });
    writeFileSync(join(run.runDir, "apply", "backups", "1", "AGENTS.md"), "an earlier backup\n");
    const out = await applyCli(run, true);
    assert.equal(out.status, 0, out.stderr);
    assert.equal(readFileSync(join(run.runDir, "apply", "backups", "1", "AGENTS.md"), "utf8"), "an earlier backup\n");
    assert.equal(readFileSync(join(run.runDir, "apply", "backups", "2", "AGENTS.md"), "utf8"), "# Rules\nBase rule line.\n");
  });

  it("previews the same text that apply prints, from the library function, without writing", async () => {
    const run = disposable(await MAIN);
    const before = listing(run.workspace);
    const shown = preview(run.runDir, run.workspace);
    assert.match(shown.text, /^modify AGENTS\.md$/m);
    assert.equal(shown.changes.length, 1);
    assert.deepEqual(listing(run.workspace), before);
  });
});
