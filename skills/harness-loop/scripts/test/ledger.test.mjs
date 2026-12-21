// Tests of lib/ledger.mjs, the ledger of harness-loop: the budget (4k rollouts, 3k improver sessions, one selector, one reflector), the frozen inputs, the writer lock and the stage
// protocol that never sends a paid prompt twice. The server is support/fake-opencode.mjs, which keeps its state in a folder, so that a test can kill the process that runs a stage
// at a chosen call (as a crash does) and read what the "server" holds. Node stdlib only; nothing here reaches a real server.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Refused } from "../../../review-diff/scripts/start-reviewer.mjs";
import { budgetOf, Ledger } from "../lib/ledger.mjs";
import { digest } from "../lib/tree.mjs";

const SUPPORT = join(dirname(fileURLToPath(import.meta.url)), "support");
const SERVER = "http://127.0.0.1:4096";
const refused = (pattern, uncertain) => (error) => error instanceof Refused && pattern.test(error.message) && (uncertain === undefined || error.uncertain === uncertain);
const made = [];
const scratch = (name = "t") => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), `harness-loop-ledger-${name}-`));
  made.push(dir);
  return dir;
};
after(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
function fixture(files) {
  const root = scratch("ws");
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}
const WORKSPACE = { "AGENTS.md": "rules\n", "src/a.txt": "a\n", ".opencode/skills/s/SKILL.md": "skill\n", "opencode.json": "{}\n" };

/** A fake server in its own folder: `program` is the `opencode` of a route, and every call is logged. */
function fake() {
  const dir = scratch("server");
  const program = join(dir, "opencode");
  writeFileSync(program, `#!/bin/sh\nFAKE_DIR='${dir}' exec '${process.execPath}' '${join(SUPPORT, "fake-opencode.mjs")}' "$@"\n`);
  chmodSync(program, 0o755);
  const read = (name, fallback) => (existsSync(join(dir, name)) ? JSON.parse(readFileSync(join(dir, name), "utf8")) : fallback);
  return {
    dir,
    program,
    route: { program, server: SERVER },
    control: (value) => writeFileSync(join(dir, "control.json"), JSON.stringify(value)),
    sessions: () => read("state.json", { sessions: {} }).sessions,
    calls: () => (existsSync(join(dir, "calls.jsonl")) ? readFileSync(join(dir, "calls.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []),
  };
}
const SETTINGS = { k: 2, domain: "general", executor: "stub/m", improver: "stub/m#high", selector: "stub/m", keep: false, server: SERVER };
/** A started run folder (its writer lock released, so that another process can resume it). */
function started({ settings = {}, task = "the task\n", library = "LIBRARY ENTRY\n", workspace = fixture(WORKSPACE) } = {}) {
  const dir = join(scratch("run"), "run");
  const ledger = Ledger.start(dir, { task, workspace, library, settings: { ...SETTINGS, ...settings } });
  ledger.release();
  return { dir, workspace, task, library };
}
const spec = (name, role = "rollout", extra = {}) => ({ name, role, model: "stub/m#high", agent: "build", title: `title ${name}`, directory: `/work/${name}`, permissions: [{ action: "*", resource: "*", effect: "deny" }], prompt: `do ${name}`, timeoutMs: 20_000, interval: 10, ...extra });
const ledgerJson = (dir) => JSON.parse(readFileSync(join(dir, "ledger.json"), "utf8"));
const stageOf = (dir, name) => ledgerJson(dir).stages.find((stage) => stage.name === name);
const counted = (calls, method, pattern) => calls.filter((call) => call.method === method && pattern.test(call.path)).length;
const PROMPT_POST = /^\/api\/session\/[^/]+\/prompt$/;
const SESSION_POST = /^\/api\/session$/;
/** Runs stages in another process; returns its exit signal and the line it printed. */
function runner(run, server, stages, extra = {}) {
  const file = join(scratch("spec"), "spec.json");
  writeFileSync(file, JSON.stringify({ dir: run.dir, program: server.program, server: SERVER, stages, ...extra }));
  const done = spawnSync(process.execPath, [join(SUPPORT, "ledger-runner.mjs"), file], { encoding: "utf8", timeout: 120_000 });
  return { signal: done.signal, status: done.status, stderr: done.stderr, ...(done.stdout.trim() ? JSON.parse(done.stdout.trim().split("\n").at(-1)) : {}) };
}
const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid;
const lockOf = (dir) => JSON.parse(readFileSync(join(dir, "ledger.lock"), "utf8"));
/** The 16 stages of a complete run at k=2, in the order the loop runs them. */
const SIXTEEN = [
  ...["base1", "base2"].map((name) => spec(name)),
  ...["inv1", "dom1", "inv2", "dom2"].map((name) => spec(name, "improver")),
  ...["cand1", "cand2", "cand3", "cand4"].map((name) => spec(name)),
  ...["agg1", "agg2"].map((name) => spec(name, "improver")),
  ...["final1", "final2"].map((name) => spec(name)),
  spec("selector", "selector"),
  spec("reflector", "reflector"),
];

describe("the budget", () => {
  it("allows 4k rollouts, 3k improver sessions, one selector and one reflector (16 sessions at k=2) and refuses a 9th rollout, a 7th improver session and a 17th session", () => {
    assert.deepEqual(budgetOf(2), { rollouts: 8, improver: 6, selector: 1, reflector: 1, sessions: 16 });
    const ledger = new Ledger({ k: 2 });
    assert.deepEqual(ledger.budget, budgetOf(2));
    for (let i = 1; i <= 8; i += 1) ledger.reserve(`r${i}`, "rollout");
    assert.throws(() => ledger.reserve("r9", "rollout"), refused(/at most 8 rollouts/));
    for (let i = 1; i <= 6; i += 1) ledger.reserve(`i${i}`, "improver");
    assert.throws(() => ledger.reserve("i7", "improver"), refused(/at most 6 improver sessions/));
    ledger.reserve("selector", "selector");
    assert.throws(() => ledger.reserve("selector2", "selector"), refused(/at most 16 sessions|at most 1 selector session/));
    ledger.reserve("reflector", "reflector");
    assert.deepEqual(ledger.counts(), { rollouts: 8, improver: 6, selector: 1, reflector: 1, sessions: 16 });
    assert.deepEqual(ledger.remaining(), { rollouts: 0, improver: 0, selector: 0, reflector: 0, sessions: 0 });
    for (const role of ["rollout", "improver", "selector", "reflector"]) assert.throws(() => ledger.reserve("seventeenth", role), refused(/at most 16 sessions/), role);
  });

  it("is 4 rollouts, 3 improver sessions and one reflector, 8 sessions, at k=1, where the selector is skipped, as upstream's trivial selection is", () => {
    assert.deepEqual(budgetOf(1), { rollouts: 4, improver: 3, selector: 0, reflector: 1, sessions: 8 });
    const ledger = new Ledger({ k: 1 });
    assert.throws(() => ledger.reserve("selector", "selector"), refused(/no selector session at k=1/));
    assert.deepEqual(budgetOf(3), { rollouts: 12, improver: 9, selector: 1, reflector: 1, sessions: 23 });
  });

  it("refuses a k that is not a positive safe integer, and a role or a name that does not exist, or one that was reserved already", () => {
    for (const k of [0, -1, 1.5, NaN, Infinity, "2", null, undefined, 2 ** 53, Number.MAX_SAFE_INTEGER]) assert.throws(() => new Ledger({ k }), refused(/positive safe integer/), String(k));
    assert.throws(() => budgetOf(0), refused(/positive safe integer/));
    const ledger = new Ledger({ k: 2 });
    assert.throws(() => ledger.reserve("x", "composer"), refused(/role/));
    for (const name of ["", "a/b", "../x", ".hidden", "a b", 7]) assert.throws(() => ledger.reserve(name, "rollout"), refused(/stage name/), String(name));
    ledger.reserve("base1", "rollout");
    assert.throws(() => ledger.reserve("base1", "rollout"), refused(/already/));
  });

  it("records a skipped selector or reflector with its reason, counts it as neither used nor missing, and refuses to skip any other role", () => {
    const ledger = new Ledger({ k: 2 });
    ledger.skip("selector", "selector", "one eligible final: unopposed");
    assert.deepEqual(ledger.counts(), { rollouts: 0, improver: 0, selector: 0, reflector: 0, sessions: 0 });
    assert.deepEqual(ledger.stage("selector"), { name: "selector", role: "selector", state: "skipped", reason: "one eligible final: unopposed" });
    assert.throws(() => ledger.skip("base1", "rollout", "x"), refused(/only a selector or a reflector/));
    assert.throws(() => ledger.skip("improver1", "improver", "x"), refused(/only a selector or a reflector/));
    assert.throws(() => ledger.skip("again", "selector", ""), refused(/reason/));
    ledger.skip("selector", "selector", "one eligible final: unopposed");
    assert.equal(ledger.stages.length, 1, "the same skip again is the same record: a resumed run says it again");
    assert.throws(() => ledger.skip("selector", "selector", "another reason"), refused(/already/));
    assert.throws(() => ledger.reserve("selector", "selector"), refused(/already/));
  });
});

describe("assertIdentity", () => {
  const done = (role, count, prefix = role) => Array.from({ length: count }, (_, i) => ({ name: `${prefix}${i + 1}`, role, state: "done" }));
  const full = (k) => [...done("rollout", 4 * k), ...done("improver", 3 * k), ...(k >= 2 ? done("selector", 1) : [{ name: "selector", role: "selector", state: "skipped", reason: "k=1" }]), ...done("reflector", 1)];

  it("passes when a finished run has exactly 4k rollouts and 3k improver sessions, with the selector and the reflector done or skipped", () => {
    new Ledger({ k: 2, stages: full(2) }).assertIdentity();
    new Ledger({ k: 1, stages: full(1) }).assertIdentity();
    new Ledger({ k: 2, stages: [...done("rollout", 8), ...done("improver", 6), { name: "selector", role: "selector", state: "skipped", reason: "no two eligible finals" }, { name: "reflector", role: "reflector", state: "skipped", reason: "no edit evidence" }] }).assertIdentity();
  });

  it("accounts for the selector as the plan has it: done for two eligible finals, skipped as unopposed for one, skipped with no winner for none, skipped at k=1; the reflector runs on the edit evidence in every case", () => {
    const run = (k, selector) => new Ledger({ k, stages: [...done("rollout", 4 * k), ...done("improver", 3 * k), selector, ...done("reflector", 1)] });
    const skipped = (reason) => ({ name: "selector", role: "selector", state: "skipped", reason });
    run(2, { name: "selector", role: "selector", state: "done" }).assertIdentity();
    run(2, skipped("one eligible final: unopposed")).assertIdentity();
    run(2, skipped("no eligible final: no winner")).assertIdentity();
    run(1, skipped("k=1: the lone final is unopposed")).assertIdentity();
    for (const [k, eligible, wanted] of [[2, 2, "done"], [2, 1, "skipped"], [2, 0, "skipped"], [1, 1, "skipped"]]) {
      const ledger = new Ledger({ k });
      if (wanted === "done") ledger.reserve("selector", "selector");
      else ledger.skip("selector", "selector", `${eligible} eligible final(s) at k=${k}`);
      assert.equal(ledger.stage("selector").state, wanted === "done" ? "reserved" : "skipped", `k=${k}, ${eligible} eligible`);
      assert.equal(ledger.counts().selector, wanted === "done" ? 1 : 0);
    }
  });

  it("throws when the counts of a finished run differ from 4k and 3k, or the selector or reflector is neither done nor skipped, or a stage is not finished", () => {
    const without = (stages, name) => stages.filter((stage) => stage.name !== name);
    assert.throws(() => new Ledger({ k: 2, stages: without(full(2), "rollout8") }).assertIdentity(), refused(/rollouts: 7 of 8/));
    assert.throws(() => new Ledger({ k: 2, stages: without(full(2), "improver6") }).assertIdentity(), refused(/improver sessions: 5 of 6/));
    assert.throws(() => new Ledger({ k: 2, stages: without(full(2), "selector1") }).assertIdentity(), refused(/selector/));
    assert.throws(() => new Ledger({ k: 2, stages: without(full(2), "reflector1") }).assertIdentity(), refused(/reflector/));
    assert.throws(() => new Ledger({ k: 2, stages: full(2).map((stage) => (stage.name === "rollout3" ? { ...stage, state: "prompting" } : stage)) }).assertIdentity(), refused(/not finished.*rollout3/));
    assert.throws(() => new Ledger({ k: 2, stages: [] }).assertIdentity(), refused(/rollouts: 0 of 8/));
    assert.throws(() => new Ledger({ k: 1, stages: full(1).filter((stage) => stage.role !== "selector") }).assertIdentity(), refused(/selector/));
  });
});

describe("save and the frozen inputs", () => {
  it("writes ledger.json through a temporary file and a rename: the file is replaced, never rewritten in place, and no temporary file is left", () => {
    const { dir } = started();
    const ledger = Ledger.resume(dir);
    // A second hard link keeps the first file's inode in use: on Linux a freed inode number is handed out again at once, so two writes could end on the number they began with.
    linkSync(join(dir, "ledger.json"), join(dir, "first-ledger"));
    const before = statSync(join(dir, "ledger.json")).ino;
    ledger.reserve("base1", "rollout", { model: "stub/m", directory: "/w" });
    ledger.save();
    assert.notEqual(statSync(join(dir, "ledger.json")).ino, before, "a rename replaces the file");
    assert.equal(ledgerJson(dir).stages[0].name, "base1");
    assert.deepEqual(readdirSync(dir).filter((name) => name.includes("tmp")), []);
    ledger.release();
  });

  it("freezes the task bytes, the baseline, the library input and the role settings, before any call to the server", () => {
    const server = fake();
    const workspace = fixture({ ...WORKSPACE, ".git/HEAD": "ref\n", "node_modules/x/i.js": "x\n" });
    const task = Buffer.from([0x74, 0x61, 0x73, 0x6b, 0xff, 0x0a]);
    const dir = join(scratch("run"), "run");
    const ledger = Ledger.start(dir, { task, workspace, library: "LIB\n", settings: SETTINGS });
    assert.deepEqual(server.calls(), []);
    assert.ok(readFileSync(join(dir, "frozen", "task.md")).equals(task), "the bytes of the task");
    assert.equal(readFileSync(join(dir, "frozen", "library.md"), "utf8"), "LIB\n");
    assert.equal(readFileSync(join(dir, "frozen", "baseline", "AGENTS.md"), "utf8"), "rules\n");
    assert.ok(!existsSync(join(dir, "frozen", "baseline", ".git")) && !existsSync(join(dir, "frozen", "baseline", "opencode.json")) && !existsSync(join(dir, "frozen", "baseline", "node_modules")), "the baseline is a clean copy");
    const json = ledgerJson(dir);
    assert.equal(json.version, 1);
    assert.equal(json.k, 2);
    assert.equal(json.runId, "run");
    assert.deepEqual(json.settings, { ...SETTINGS, workspace });
    assert.equal(json.frozen.task.sha256.length, 64);
    assert.equal(json.frozen.library.sha256.length, 64);
    assert.equal(json.frozen.baseline.digest, digest(join(dir, "frozen", "baseline")));
    assert.deepEqual(ledger.paths, { dir, task: join(dir, "frozen", "task.md"), library: join(dir, "frozen", "library.md"), baseline: join(dir, "frozen", "baseline"), outputs: join(dir, "outputs") });
    assert.deepEqual(ledger.settings, { ...SETTINGS, workspace });
    ledger.release();
  });

  it("resumes with the frozen inputs after the workspace, the library and the task file changed or went away", () => {
    const workspace = fixture(WORKSPACE);
    const { dir } = started({ workspace });
    const before = ledgerJson(dir).frozen;
    writeFileSync(join(workspace, "AGENTS.md"), "CHANGED\n");
    rmSync(join(workspace, "src"), { recursive: true });
    writeFileSync(join(workspace, "new.txt"), "n\n");
    const ledger = Ledger.resume(dir, { workspace });
    assert.deepEqual(ledgerJson(dir).frozen, before);
    assert.equal(readFileSync(ledger.paths.baseline + "/AGENTS.md", "utf8"), "rules\n");
    assert.equal(readFileSync(ledger.paths.task, "utf8"), "the task\n");
    assert.equal(readFileSync(ledger.paths.library, "utf8"), "LIBRARY ENTRY\n");
    ledger.release();
    rmSync(workspace, { recursive: true });
    Ledger.resume(dir).release();
  });

  it("refuses to resume when a frozen input was changed on disk, and names it", () => {
    for (const [file, pattern] of [["task.md", /task/], ["library.md", /library/], ["baseline/AGENTS.md", /baseline/]]) {
      const { dir } = started();
      writeFileSync(join(dir, "frozen", file), "tampered\n");
      assert.throws(() => Ledger.resume(dir), refused(new RegExp(`frozen.*${pattern.source}|${pattern.source}.*frozen`)), file);
      assert.ok(!existsSync(join(dir, "ledger.lock")), "a refusal leaves no lock");
    }
    const { dir } = started();
    writeFileSync(join(dir, "frozen", "baseline", "extra.txt"), "x");
    assert.throws(() => Ledger.resume(dir), refused(/frozen.*baseline/));
  });

  it("refuses changed invocation settings, accepts the same ones or none, and refuses a key it does not know", () => {
    const workspace = fixture(WORKSPACE);
    const { dir } = started({ workspace });
    const changed = { k: 3, domain: "other", executor: "stub/other", improver: "stub/m", selector: "stub/m#low", keep: true, server: "http://127.0.0.1:9", workspace: fixture(WORKSPACE) };
    for (const [key, value] of Object.entries(changed)) assert.throws(() => Ledger.resume(dir, { [key]: value }), refused(new RegExp(`changed invocation settings.*${key}`)), key);
    assert.ok(!existsSync(join(dir, "ledger.lock")));
    assert.throws(() => Ledger.resume(dir, { nonsense: 1 }), refused(/unknown setting nonsense/));
    Ledger.resume(dir).release();
    Ledger.resume(dir, { ...SETTINGS, workspace }).release();
    Ledger.resume(dir, { executor: "stub/m" }).release();
  });

  it("refuses to start on a folder that has a ledger, on a bad k or setting before it creates anything, and on a workspace that cannot be copied safely", () => {
    const { dir, workspace } = started();
    assert.throws(() => Ledger.start(dir, { task: "t", workspace, library: "", settings: SETTINGS }), refused(/already has a ledger/));
    const fresh = join(scratch("run"), "run");
    for (const settings of [{ ...SETTINGS, k: 0 }, { ...SETTINGS, executor: "no-slash" }, { ...SETTINGS, selector: undefined }, { ...SETTINGS, server: "" }, { ...SETTINGS, keep: "yes" }, { ...SETTINGS, domain: "../x" }]) {
      assert.throws(() => Ledger.start(fresh, { task: "t", workspace, library: "", settings }), Refused);
    }
    assert.ok(!existsSync(fresh), "nothing was created");
    const linked = fixture(WORKSPACE);
    symlinkSync("/etc/hosts", join(linked, "link"));
    assert.throws(() => Ledger.start(fresh, { task: "t", workspace: linked, library: "", settings: SETTINGS }), refused(/symbolic link/));
    assert.ok(!existsSync(join(fresh, "ledger.json")), "no ledger without a complete freeze");
  });

  it("reads a ledger without taking its lock, for status, and refuses a folder that has none", () => {
    const { dir } = started();
    const ledger = Ledger.resume(dir);
    assert.equal(Ledger.read(dir).runId, "run");
    assert.deepEqual(Ledger.read(dir), ledgerJson(dir));
    ledger.release();
    assert.throws(() => Ledger.read(join(scratch(), "missing")), refused(/no ledger/));
  });
});

describe("the writer lock", () => {
  it("lets one writer hold the run folder: a second resume is refused while the first holds it, and succeeds after it released", () => {
    const { dir } = started();
    const first = Ledger.resume(dir);
    assert.deepEqual(Object.keys(lockOf(dir)).sort(), ["host", "pid", "token"]);
    assert.equal(lockOf(dir).pid, process.pid);
    assert.throws(() => Ledger.resume(dir), refused(/another writer.*process/));
    first.release();
    assert.ok(!existsSync(join(dir, "ledger.lock")));
    Ledger.resume(dir).release();
  });

  it("refuses a lock of another host, which it cannot show dead, and a guard of a takeover in progress", () => {
    const { dir } = started();
    writeFileSync(join(dir, "ledger.lock"), JSON.stringify({ pid: deadPid(), host: "another-host.example", token: "t" }));
    assert.throws(() => Ledger.resume(dir), refused(/another host/));
    writeFileSync(join(dir, "ledger.lock"), JSON.stringify({ pid: deadPid(), host: hostname(), token: "t" }));
    writeFileSync(join(dir, "ledger.lock.recover"), "1");
    assert.throws(() => Ledger.resume(dir), refused(/taking over/));
    rmSync(join(dir, "ledger.lock.recover"));
    Ledger.resume(dir).release();
  });

  it("takes over the lock of a writer that is confirmed dead, keeps the ledger as it was, and does not let the dead writer's lock stand in the way again", () => {
    const { dir } = started();
    writeFileSync(join(dir, "ledger.lock"), JSON.stringify({ pid: deadPid(), host: hostname(), token: "old" }));
    const before = readFileSync(join(dir, "ledger.json"), "utf8");
    const ledger = Ledger.resume(dir);
    assert.equal(lockOf(dir).pid, process.pid);
    assert.notEqual(lockOf(dir).token, "old");
    assert.equal(readFileSync(join(dir, "ledger.json"), "utf8"), before);
    assert.ok(!existsSync(join(dir, "ledger.lock.recover")));
    ledger.release();
  });

  it("refuses a save by a writer whose lock is gone or was taken by another", () => {
    const { dir } = started();
    const ledger = Ledger.resume(dir);
    writeFileSync(join(dir, "ledger.lock"), JSON.stringify({ pid: process.pid, host: hostname(), token: "someone else" }));
    assert.throws(() => ledger.save(), refused(/lock/));
    rmSync(join(dir, "ledger.lock"));
    assert.throws(() => ledger.save(), refused(/lock/));
  });

  it("gives the lock of a dead writer to exactly one of several processes that resume at the same moment", async () => {
    const { dir } = started();
    writeFileSync(join(dir, "ledger.lock"), JSON.stringify({ pid: deadPid(), host: hostname(), token: "old" }));
    const start = Date.now() + 700;
    const outcomes = await Promise.all(
      Array.from({ length: 6 }, () => new Promise((resolve) => {
        let out = "";
        const child = spawn(process.execPath, [join(SUPPORT, "ledger-contender.mjs"), dir, String(start), "1500"], { stdio: ["ignore", "pipe", "inherit"] });
        child.stdout.on("data", (chunk) => (out += chunk));
        child.on("close", () => resolve(out.trim()));
      })),
    );
    assert.equal(outcomes.filter((line) => line === "won").length, 1, outcomes.join(" | "));
    assert.equal(outcomes.filter((line) => line.startsWith("lost: ")).length, 5, outcomes.join(" | "));
    assert.ok(!existsSync(join(dir, "ledger.lock")) && !existsSync(join(dir, "ledger.lock.recover")), "the winner released it");
  });
});

describe("a stage", () => {
  it("creates one root session, sends one prompt with the preallocated ids, saves its trajectory, usage and outputs bound to the stage and prompt, then removes the session", () => {
    const server = fake();
    const { dir } = started();
    const ledger = Ledger.resume(dir);
    const result = ledger.runStage(server.route, spec("base1"));
    const record = stageOf(dir, "base1");
    assert.equal(record.state, "done");
    assert.match(record.sessionId, /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
    assert.match(record.promptId, /^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
    assert.equal(record.server, SERVER);
    assert.equal(record.removed, true);
    assert.equal(record.outcome, "succeeded");
    const calls = server.calls();
    assert.deepEqual(calls.slice(0, 3).map((call) => `${call.method} ${call.path}`), [`GET /api/session/${record.sessionId}`, "POST /api/session", `POST /api/session/${record.sessionId}/prompt`]);
    assert.deepEqual(calls.at(-1), { method: "DELETE", path: `/api/session/${record.sessionId}`, server: SERVER });
    assert.deepEqual(calls[1].body, { id: record.sessionId, agent: "build", title: "title base1", model: { providerID: "stub", id: "m", variant: "high" }, location: { directory: "/work/base1" }, permissions: spec("base1").permissions });
    assert.deepEqual(calls[2].body, { id: record.promptId, text: "do base1" });
    assert.ok(calls.every((call) => call.server === SERVER), "every call reaches the one frozen server");
    assert.equal(counted(calls, "POST", SESSION_POST), 1);
    assert.equal(counted(calls, "POST", PROMPT_POST), 1);
    assert.deepEqual(server.sessions(), {}, "the session is removed after its outputs are saved");
    assert.deepEqual(result, ledger.output("base1"));
    assert.equal(result.outcome, "succeeded");
    assert.equal(result.text, `reply of ${record.promptId}`);
    assert.deepEqual(result.usage, { cost: 0.01, tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } } });
    assert.deepEqual([result.stage, result.sessionId, result.promptId], ["base1", record.sessionId, record.promptId]);
    assert.match(readFileSync(result.trajectory, "utf8"), new RegExp(`## user\\n\\ndo base1[^]*## assistant\\n\\nreply of ${record.promptId}[^]*## idle: succeeded`));
    assert.equal(result.trajectory, join(dir, "outputs", "base1.trajectory.md"));
    ledger.release();
  });

  it("keeps the session when the run was started to keep them, and reports an unavailable usage as null, not as a zero", () => {
    const server = fake();
    const { dir } = started({ settings: { keep: true } });
    const ledger = Ledger.resume(dir);
    server.control({ noUsage: true });
    const output = ledger.runStage(server.route, spec("base1"));
    assert.equal(output.usage, null);
    assert.equal(stageOf(dir, "base1").removed, false);
    assert.equal(Object.keys(server.sessions()).length, 1);
    assert.equal(counted(server.calls(), "DELETE", /.*/), 0);
    ledger.release();
  });

  it("skips a stage that is done on resume: no call, the saved output again", () => {
    const server = fake();
    const { dir } = started();
    const first = Ledger.resume(dir);
    const output = first.runStage(server.route, spec("base1"));
    first.release();
    const calls = server.calls().length;
    const again = Ledger.resume(dir);
    assert.deepEqual(again.runStage(server.route, spec("base1")), output);
    assert.equal(server.calls().length, calls);
    assert.deepEqual(again.counts(), { rollouts: 1, improver: 0, selector: 0, reflector: 0, sessions: 1 }, "a resumed stage is not counted twice");
    again.release();
  });

  it("refuses a stage that differs from the one that was reserved, a changed server, a name that was skipped, and a stage over the budget, with no call", () => {
    const server = fake();
    const { dir } = started({ settings: { k: 1 } });
    const ledger = Ledger.resume(dir);
    ledger.runStage(server.route, spec("base1"));
    const calls = server.calls().length;
    for (const changed of [{ prompt: "other" }, { model: "stub/other" }, { directory: "/elsewhere" }, { permissions: [] }, { role: "improver" }, { title: "t" }, { agent: "plan" }]) {
      assert.throws(() => ledger.runStage(server.route, { ...spec("base1"), ...changed }), refused(/differs from the stage that was reserved/), JSON.stringify(Object.keys(changed)));
    }
    assert.throws(() => ledger.runStage({ ...server.route, server: "http://127.0.0.1:5555" }, spec("base2")), refused(/server/));
    assert.throws(() => ledger.runStage(server.route, spec("selector", "selector")), refused(/no selector session at k=1/));
    ledger.skip("reflector", "reflector", "no edit evidence");
    assert.throws(() => ledger.runStage(server.route, spec("reflector", "reflector")), refused(/skipped/));
    assert.equal(server.calls().length, calls);
    for (const bad of [{ timeoutMs: 0 }, { timeoutMs: "1000" }, { prompt: "" }, { directory: "" }, { model: "bad" }]) assert.throws(() => ledger.runStage(server.route, { ...spec("base3"), ...bad }), Refused, JSON.stringify(bad));
    assert.equal(server.calls().length, calls);
    assert.equal(ledger.stage("base3"), undefined, "an invalid stage reserves nothing");
    ledger.release();
  });

  it("runs the prepare step before the session exists, once, and not again for a stage whose session was created", () => {
    const server = fake();
    const { dir } = started();
    const ledger = Ledger.resume(dir);
    let prepared = 0;
    server.control({ noIdle: true });
    assert.throws(() => ledger.runStage(server.route, spec("base1", "rollout", { timeoutMs: 1500, prepare: () => (prepared += 1) })), refused(/by the deadline|ETIMEDOUT/, true));
    assert.equal(prepared, 1);
    server.control({});
    ledger.runStage(server.route, spec("base1", "rollout", { prepare: () => (prepared += 1) }));
    assert.equal(prepared, 1);
    ledger.release();
  });

  it("never sends a prompt a second time when the turn does not end in time: the next call waits for the same prompt", () => {
    const server = fake();
    const { dir } = started();
    const ledger = Ledger.resume(dir);
    server.control({ noIdle: true });
    assert.throws(() => ledger.runStage(server.route, spec("base1", "rollout", { timeoutMs: 1500 })), refused(/by the deadline|ETIMEDOUT/, true));
    assert.equal(stageOf(dir, "base1").state, "prompting");
    assert.match(stageOf(dir, "base1").blocked, /deadline|ETIMEDOUT/);
    server.control({});
    const output = ledger.runStage(server.route, spec("base1"));
    assert.equal(output.outcome, "succeeded");
    assert.equal(counted(server.calls(), "POST", PROMPT_POST), 1, "one paid prompt");
    assert.equal(counted(server.calls(), "POST", SESSION_POST), 1);
    assert.equal(stageOf(dir, "base1").blocked, undefined, "the block is gone once the stage went on");
    ledger.release();
  });

  it("saves a failed or interrupted turn as an output like any other, and never runs it again", () => {
    const server = fake();
    const { dir } = started();
    const ledger = Ledger.resume(dir);
    server.control({ outcome: "failed" });
    assert.equal(ledger.runStage(server.route, spec("base1")).outcome, "failed");
    server.control({ outcome: "interrupted" });
    assert.equal(ledger.runStage(server.route, spec("base2")).outcome, "interrupted");
    const calls = server.calls().length;
    server.control({});
    assert.equal(ledger.runStage(server.route, spec("base1")).outcome, "failed");
    assert.equal(server.calls().length, calls);
    ledger.release();
  });

  it("refuses a session, a prompt or an output that does not belong to the stage, and sends nothing", () => {
    // a session with the preallocated id that sits at another folder
    const server = fake();
    const run = started();
    server.control({ kill: [{ match: "^POST /api/session$", when: "before" }] });
    assert.equal(runner(run, server, [spec("base1")]).signal, "SIGKILL");
    server.control({});
    const reserved = stageOf(run.dir, "base1");
    const session = { id: reserved.sessionId, agent: "build", model: { providerID: "stub", id: "m", variant: "high" }, location: { directory: "/somewhere/else" }, messages: [], pending: [], cost: 0, tokens: {} };
    writeFileSync(join(server.dir, "state.json"), JSON.stringify({ sessions: { [reserved.sessionId]: session } }));
    const ledger = Ledger.resume(run.dir);
    const seen = server.calls().length;
    assert.throws(() => ledger.runStage(server.route, spec("base1")), refused(/directory/));
    assert.deepEqual(server.calls().slice(seen).map((call) => call.method), ["GET"], "the session was read and nothing was sent");
    // a prompt id that is on the server with another text
    writeFileSync(join(server.dir, "state.json"), JSON.stringify({ sessions: { [reserved.sessionId]: { ...session, location: { directory: "/work/base1" }, messages: [{ id: reserved.promptId, type: "user", text: "another text" }] } } }));
    ledger.stages.find((stage) => stage.name === "base1").state = "prompting";
    assert.throws(() => ledger.runStage(server.route, spec("base1")), refused(/another text|not the prompt/, true));
    // a stage that was prompting whose session is not on the server any more: it cannot be reconciled, and nothing is sent
    writeFileSync(join(server.dir, "state.json"), JSON.stringify({ sessions: {} }));
    const posts = counted(server.calls(), "POST", /.*/);
    assert.throws(() => ledger.runStage(server.route, spec("base1")), refused(/not on the server.*not sent again/, true));
    assert.equal(counted(server.calls(), "POST", /.*/), posts);
    ledger.release();
    // an output file of another stage or prompt
    const good = started();
    const second = Ledger.resume(good.dir);
    const output = second.runStage(server.route, spec("base1"));
    for (const [field, value] of [["promptId", "msg_other"], ["stage", "base2"], ["sessionId", "ses_other"]]) {
      const file = join(good.dir, "outputs", "base1.json");
      const original = readFileSync(file, "utf8");
      writeFileSync(file, JSON.stringify({ ...JSON.parse(original), [field]: value }));
      assert.throws(() => second.output("base1"), refused(/does not belong to stage base1/), field);
      assert.throws(() => second.runStage(server.route, spec("base1")), refused(/does not belong to stage base1/), field);
      writeFileSync(file, original);
    }
    assert.deepEqual(second.output("base1"), output);
    second.release();
  });
});

describe("a crash of the process that runs a stage", () => {
  const killAt = (server, match, when, nth) => server.control({ kill: [{ match, when, ...(nth ? { nth } : {}) }] });
  const sessionsOn = (server) => Object.values(server.sessions());
  const userMessages = (session) => session.messages.filter((message) => message.type === "user");

  it("before the session POST: the resumed run creates the session with the ids reserved before the crash, and the server sees one session and one prompt", () => {
    const server = fake();
    const run = started({ settings: { keep: true } });
    killAt(server, "^POST /api/session$", "before");
    const crashed = runner(run, server, [spec("base1")]);
    assert.equal(crashed.signal, "SIGKILL");
    const reserved = stageOf(run.dir, "base1");
    assert.equal(reserved.state, "reserved");
    assert.deepEqual(sessionsOn(server), []);
    const resumed = runner(run, server, [spec("base1")]);
    assert.equal(resumed.error, undefined, JSON.stringify(resumed));
    assert.equal(resumed.results.base1.outcome, "succeeded");
    const record = stageOf(run.dir, "base1");
    assert.equal(record.sessionId, reserved.sessionId, "the preallocated session id");
    assert.equal(record.promptId, reserved.promptId, "the preallocated prompt id");
    assert.equal(sessionsOn(server).length, 1);
    assert.deepEqual(userMessages(sessionsOn(server)[0]).map((message) => message.id), [reserved.promptId]);
    assert.equal(counted(server.calls(), "POST", PROMPT_POST), 1);
  });

  it("after the server created the session but before the ledger recorded it: the resumed run finds it and does not create another", () => {
    const server = fake();
    const run = started({ settings: { keep: true } });
    killAt(server, "^POST /api/session$", "after");
    assert.equal(runner(run, server, [spec("base1")]).signal, "SIGKILL");
    assert.equal(stageOf(run.dir, "base1").state, "reserved");
    assert.equal(sessionsOn(server).length, 1);
    const resumed = runner(run, server, [spec("base1")]);
    assert.equal(resumed.error, undefined, JSON.stringify(resumed));
    assert.equal(counted(server.calls(), "POST", SESSION_POST), 1, "the session was created once");
    assert.equal(sessionsOn(server).length, 1);
    assert.equal(userMessages(sessionsOn(server)[0]).length, 1);
  });

  it("after the server admitted the prompt but before the ledger recorded the receipt: the resumed run waits for that prompt and sends no other", () => {
    const server = fake();
    const run = started({ settings: { keep: true } });
    killAt(server, "^POST /api/session/[^/]+/prompt$", "after");
    assert.equal(runner(run, server, [spec("base1")]).signal, "SIGKILL");
    const crashed = stageOf(run.dir, "base1");
    assert.equal(crashed.state, "prompting");
    assert.equal(userMessages(sessionsOn(server)[0]).length, 1, "admitted");
    const resumed = runner(run, server, [spec("base1")]);
    assert.equal(resumed.error, undefined, JSON.stringify(resumed));
    assert.equal(resumed.results.base1.text, `reply of ${crashed.promptId}`);
    assert.equal(counted(server.calls(), "POST", PROMPT_POST), 1, "one paid prompt");
    assert.equal(sessionsOn(server).length, 1);
    assert.equal(userMessages(sessionsOn(server)[0]).length, 1);
    assert.equal(stageOf(run.dir, "base1").state, "done");
  });

  it("before the prompt POST reached the server: the admission is ambiguous, so the prompt is not sent again and the refusal says it is uncertain", () => {
    const server = fake();
    const run = started({ settings: { keep: true } });
    killAt(server, "^POST /api/session/[^/]+/prompt$", "before");
    assert.equal(runner(run, server, [spec("base1")]).signal, "SIGKILL");
    assert.equal(stageOf(run.dir, "base1").state, "prompting");
    assert.equal(userMessages(sessionsOn(server)[0]).length, 0);
    const resumed = runner(run, server, [spec("base1")]);
    assert.match(resumed.error.message, /not sent again/);
    assert.equal(resumed.error.uncertain, true);
    assert.equal(counted(server.calls(), "POST", PROMPT_POST), 1, "only the attempt that was killed");
    assert.match(stageOf(run.dir, "base1").blocked, /not sent again/);
    assert.equal(stageOf(run.dir, "base1").state, "prompting");
  });

  it("after the outputs were saved but before the session was removed: the resumed run only removes the session, and does not run the stage again", () => {
    const server = fake();
    const run = started();
    killAt(server, "^DELETE ", "before");
    assert.equal(runner(run, server, [spec("base1")]).signal, "SIGKILL");
    const crashed = stageOf(run.dir, "base1");
    assert.equal(crashed.state, "saved");
    assert.ok(existsSync(join(run.dir, "outputs", "base1.json")) && existsSync(join(run.dir, "outputs", "base1.trajectory.md")));
    assert.equal(sessionsOn(server).length, 1, "the session is still there");
    const seen = server.calls().length;
    const resumed = runner(run, server, [spec("base1")]);
    assert.equal(resumed.error, undefined, JSON.stringify(resumed));
    assert.deepEqual(server.calls().slice(seen).map((call) => `${call.method} ${call.path}`), [`DELETE /api/session/${crashed.sessionId}`]);
    assert.deepEqual(sessionsOn(server), []);
    assert.equal(stageOf(run.dir, "base1").state, "done");
    assert.equal(resumed.results.base1.text, `reply of ${crashed.promptId}`);
  });

  it("when removing the session fails: the failure is thrown, the stage stays saved, and the next call retries the removal only; a session that is already gone counts as removed", () => {
    const server = fake();
    const { dir } = started();
    const ledger = Ledger.resume(dir);
    server.control({ fail: { "^DELETE ": "HTTP 500 the server could not remove it" } });
    assert.throws(() => ledger.runStage(server.route, spec("base1")), refused(/could not remove/, true));
    assert.equal(stageOf(dir, "base1").state, "saved");
    assert.match(stageOf(dir, "base1").blocked, /could not remove/);
    server.control({});
    const seen = server.calls().length;
    assert.equal(ledger.runStage(server.route, spec("base1")).outcome, "succeeded");
    assert.deepEqual(server.calls().slice(seen).map((call) => call.method), ["DELETE"]);
    assert.equal(stageOf(dir, "base1").state, "done");
    // gone already: the server answers 404 to the removal
    server.control({ fail: { "^DELETE ": "HTTP 404 session not found" } });
    assert.equal(ledger.runStage(server.route, spec("base2")).outcome, "succeeded");
    assert.equal(stageOf(dir, "base2").state, "done");
    assert.equal(stageOf(dir, "base2").removed, true);
    ledger.release();
  });

  it("when the prompt POST fails: a refusal that sent nothing leaves the stage as it was and the retry sends it once; a failure that may have reached the server leaves it prompting, never sent again", () => {
    const server = fake();
    const { dir } = started({ settings: { keep: true } });
    const ledger = Ledger.resume(dir);
    const POST = "^POST /api/session/[^/]+/prompt$";
    server.control({ fail: { [POST]: "HTTP 400 bad request" } });
    assert.throws(() => ledger.runStage(server.route, spec("base1")), refused(/bad request/, false));
    assert.equal(stageOf(dir, "base1").state, "created");
    server.control({});
    assert.equal(ledger.runStage(server.route, spec("base1")).outcome, "succeeded");
    assert.equal(Object.values(server.sessions()).flatMap((session) => session.messages).filter((message) => message.type === "user").length, 1);
    server.control({ fail: { [POST]: "HTTP 502 bad gateway" } });
    assert.throws(() => ledger.runStage(server.route, spec("base2")), refused(/bad gateway/, true));
    assert.equal(stageOf(dir, "base2").state, "prompting");
    server.control({});
    const seen = counted(server.calls(), "POST", PROMPT_POST);
    assert.throws(() => ledger.runStage(server.route, spec("base2")), refused(/not sent again/, true));
    assert.equal(counted(server.calls(), "POST", PROMPT_POST), seen, "no further POST");
    ledger.release();
  });

  it("refuses to finish a stage whose saved output was changed after the crash, and removes nothing", () => {
    const server = fake();
    const run = started();
    killAt(server, "^DELETE ", "before");
    assert.equal(runner(run, server, [spec("base1")]).signal, "SIGKILL");
    const file = join(run.dir, "outputs", "base1.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), promptId: "msg_other" }));
    const seen = server.calls().length;
    const resumed = runner(run, server, [spec("base1")]);
    assert.match(resumed.error.message, /does not belong to stage base1/);
    assert.equal(server.calls().length, seen);
    assert.equal(stageOf(run.dir, "base1").state, "saved");
    assert.equal(sessionsOn(server).length, 1);
  });

  it("with the third stage in flight: the resumed run completes it, creates only the sessions that are missing, and the identity of 4k and 3k holds at the end", () => {
    const server = fake();
    const run = started({ settings: { keep: true } });
    killAt(server, "^POST /api/session/[^/]+/prompt$", "after", 3);
    const crashed = runner(run, server, SIXTEEN, { identity: true });
    assert.equal(crashed.signal, "SIGKILL");
    assert.deepEqual(ledgerJson(run.dir).stages.map((stage) => [stage.name, stage.state]), [["base1", "done"], ["base2", "done"], ["inv1", "prompting"]]);
    const inFlight = stageOf(run.dir, "inv1");
    const observer = Ledger.resume(run.dir);
    assert.deepEqual(observer.counts(), { rollouts: 2, improver: 1, selector: 0, reflector: 0, sessions: 3 });
    assert.equal(observer.remaining().sessions, 13, "13 sessions are still to be created");
    observer.release();
    const resumed = runner(run, server, SIXTEEN, { identity: true });
    assert.equal(resumed.error, undefined, JSON.stringify(resumed));
    assert.equal(resumed.identity, true);
    const ids = ledgerJson(run.dir).stages.map((stage) => stage.sessionId);
    assert.equal(new Set(ids).size, 16, "16 distinct sessions");
    assert.deepEqual(ledgerJson(run.dir).stages.map((stage) => stage.name), SIXTEEN.map((stage) => stage.name), "in the order of the run");
    assert.ok(ledgerJson(run.dir).stages.every((stage) => stage.state === "done"));
    assert.equal(stageOf(run.dir, "inv1").sessionId, inFlight.sessionId);
    assert.equal(counted(server.calls(), "POST", SESSION_POST), 16, "3 before the crash, 13 after");
    assert.equal(counted(server.calls(), "POST", PROMPT_POST), 16);
    assert.equal(sessionsOn(server).length, 16);
    assert.ok(sessionsOn(server).every((session) => userMessages(session).length === 1), "one admitted prompt per stage");
    const final = Ledger.read(run.dir);
    assert.deepEqual(final.stages.map((stage) => stage.role).reduce((counts, role) => ({ ...counts, [role]: (counts[role] ?? 0) + 1 }), {}), { rollout: 8, improver: 6, selector: 1, reflector: 1 });
  });

  it("after three stages are done, 13 sessions are missing; with the selector and the reflector skipped, a run of two eligible finals is not a run that lost work", () => {
    const server = fake();
    const run = started({ settings: { keep: true } });
    const first = runner(run, server, SIXTEEN.slice(0, 3));
    assert.equal(first.error, undefined, JSON.stringify(first));
    const observer = Ledger.resume(run.dir);
    assert.equal(observer.remaining().sessions, 13);
    observer.release();
    const rest = runner(run, server, [...SIXTEEN.slice(0, 14), { skip: true, name: "selector", role: "selector", reason: "one eligible final: unopposed" }, { skip: true, name: "reflector", role: "reflector", reason: "no edit evidence" }], { identity: true });
    assert.equal(rest.error, undefined, JSON.stringify(rest));
    assert.equal(rest.identity, true);
    assert.equal(sessionsOn(server).length, 14);
    assert.deepEqual(Ledger.read(run.dir).stages.slice(-2).map((stage) => [stage.name, stage.state]), [["selector", "skipped"], ["reflector", "skipped"]]);
  });
});
