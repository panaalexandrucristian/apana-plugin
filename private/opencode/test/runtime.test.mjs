// The plugin on a real OpenCode 2.4.x or 2.5.x: a private server (own HOME and XDG folders), a stand-in provider on 127.0.0.1 that records
// every request and calls the tools a test scripts, no credentials, no cost. Off unless APANA_OPENCODE_RUNTIME=1, and only for
// the version it was written for: a run that skips proves nothing about OpenCode.
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { promisify } from "node:util";
import { judgeAttempt, parseRound } from "../../../skills/make-plan/scripts/review-wave.mjs";
import { HEADERS, VERDICTS } from "../../../skills/harness-loop/scripts/lib/prompts.mjs";
import { CLAUDE_ONLY_SKILLS, OPENCODE_SKILLS, ROOT } from "../catalog.mjs";
import { tempDir } from "./support/fake-ctx.mjs";
import { opencodeVersion, startRuntime, textOfRole } from "./support/runtime.mjs";
import { runWaveParent } from "./support/wave-parent.mjs";

const version = process.env.APANA_OPENCODE_RUNTIME === "1" ? opencodeVersion() : null;
const reason = process.env.APANA_OPENCODE_RUNTIME !== "1" ? "set APANA_OPENCODE_RUNTIME=1 to run the tests on a real OpenCode" : !/^v?2\.[45]\./.test(version ?? "") ? `written for OpenCode 2.4.x and 2.5.x, found ${version}` : false;
const JEV = join(ROOT, "skills", "jev-decision-loop", "scripts", "jev.mjs");
const INSTALLER = join(ROOT, "skills", "install-opencode-plugin", "scripts", "install.mjs");

const open = [];
const start = async (options) => {
  const rt = await startRuntime({ dir: join(tempDir("apana-rt-"), "run"), plugin: ROOT, ...options });
  open.push(rt);
  await rt.ready();
  return rt;
};
after(async () => {
  for (const rt of open) await rt.close();
});
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, message) {
  const end = Date.now() + 30_000;
  while (Date.now() < end) {
    const result = await check();
    if (result) return result;
    await wait(100);
  }
  throw new Error(message);
}
/** Waits until the stand-in provider has had `n` requests that offered tools and then stays quiet for a moment. */
async function settle(rt, n, ms = 30000) {
  const end = Date.now() + ms;
  let last = -1;
  while (Date.now() < end) {
    await wait(700);
    const count = rt.mainRequests().length;
    if (count >= n && count === last) return;
    last = count;
  }
  throw new Error(`expected ${n} requests, saw ${rt.mainRequests().length}\n${rt.log().split("\n").filter((l) => /ERROR/.test(l)).slice(-3).join("\n")}`);
}
const toolResults = (request) => (request.body.messages ?? []).filter((m) => m.role === "tool").map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));

async function advisorTerminal(rt, session, title, action, signal = join(rt.dir, "advisor-request-pending")) {
  const { binary, base, env } = rt.terminal();
  await promisify(execFile)("python3", ["-B", join(ROOT, "private/opencode/test/support/advisor-terminal.py"),
    binary, base, rt.ws, session, title, action, signal], { env, timeout: 130_000 });
}

async function installApana(rt, ...args) {
  const { env } = rt.terminal();
  return promisify(execFile)(process.execPath, [INSTALLER, ...args], { env, cwd: rt.ws, timeout: 20_000 });
}

async function apanaFeatures(rt, directory = rt.ws) {
  const query = new URLSearchParams({ "location[directory]": directory });
  const { status, json } = await rt.api("GET", `/api/plugin?${query}`);
  assert.equal(status, 200);
  return json.data.find(({ id }) => id === "apana")?.features;
}

// Right after a restart the workspace's plugin list was empty in two loaded full runs although `rt.ready()` had returned (cause
// not identified; 8 parallel restarts did not reproduce it), so wait for the plugin instead of asserting at once.
const loadedFeatures = (rt) => until(async () => {
  const features = await apanaFeatures(rt);
  return features?.tui ? features : undefined;
}, "the plugin did not load in the workspace");

describe("on a real OpenCode 2.4.x or 2.5.x", { skip: reason, timeout: 600000 }, () => {
  it("installs Apana into a clean profile and runs Advisor through the real palette across worktrees", { timeout: 250000 }, async () => {
    const delayed = Promise.withResolvers();
    let cancelling = false;
    const rt = await startRuntime({
      dir: join(realpathSync(tempDir("apana-advisor-terminal-")), "run"),
      respond: ({ tools }) => {
        if (!tools.includes("apana_advisor_archive")) return { text: "SOURCE_STUB_REPLY" };
        if (!cancelling) return { text: "ADVISOR_STUB_REPLY" };
        writeFileSync(join(rt.dir, "advisor-request-pending"), "");
        return delayed.promise;
      },
    });
    open.push(rt);
    try {
      const git = (...args) => {
        const result = spawnSync("git", ["-C", rt.ws, ...args], { encoding: "utf8" });
        assert.equal(result.status, 0, result.stderr);
      };
      git("init");
      git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-m", "fixture");
      const moved = join(rt.dir, "moved");
      git("worktree", "add", "--detach", moved);

      const title = "Advisor migration source";
      const source = await rt.session(title);
      assert.equal(await apanaFeatures(rt), undefined);
      assert.match((await installApana(rt)).stdout, /Linking/);
      assert.doesNotMatch((await installApana(rt)).stdout, /Linking/);
      await rt.restart();
      await rt.ready();
      assert.deepEqual(await loadedFeatures(rt), { server: true, tui: true });
      assert.equal(existsSync(join(rt.dir, "config/opencode/cli.json")), false);
      assert.equal((await rt.api("GET", `/api/session/${source}`)).json.data.id, source);

      await rt.prompt(source, "ADVISOR_TERMINAL_SOURCE");
      assert.equal((await rt.api("POST", `/api/experimental/session/${source}/wait`, {})).status, 204);
      const replies = async () => (JSON.stringify(await rt.messages(source)).match(/<background-result\b/g) ?? []).length;
      const consult = async (count) => {
        const delivered = join(rt.dir, "advisor-delivered");
        const terminal = advisorTerminal(rt, source, title, "consult", delivered);
        const verify = until(async () => (await replies()) === count, `expected ${count} native Advisor replies`);
        const results = await Promise.allSettled([terminal, verify.then(() => writeFileSync(delivered, ""))]);
        try {
          const failures = results.filter((result) => result.status === "rejected");
          if (failures.length) throw new Error(failures.map(({ reason }) => reason.message).join("\n"));
        } catch (error) {
          const advisorRequests = rt.mainRequests().filter(({ body }) => body.tools.some(({ function: tool }) => tool.name === "apana_advisor_archive")).length;
          const tail = rt.log().split("\n").filter((line) => line.includes("ERROR")).slice(-5).join("\n");
          throw new Error(`${error.message}\nAdvisor requests: ${advisorRequests}; replies: ${await replies()}\n${tail}`, { cause: error });
        } finally {
          if (existsSync(delivered)) unlinkSync(delivered);
        }
      };
      await consult(1);
      assert.equal((await rt.api("POST", `/api/experimental/session/${source}/wait`, {})).status, 204);

      const selecting = join(rt.dir, "advisor-selecting");
      await Promise.all([
        advisorTerminal(rt, source, title, "move", selecting),
        until(() => existsSync(selecting), "the Advisor model picker did not open").then(async () => {
          const move = await rt.api("POST", `/api/session/${source}/move`, { directory: moved });
          assert.equal(move.status, 204, move.text);
        }),
      ]);
      const movedSession = (await rt.api("GET", `/api/session/${source}`)).json.data;
      assert.equal(realpathSync(movedSession.location.directory), realpathSync(moved));
      const options = (directory) => rt.api("POST", `/api/rpc/apana-advisor/options?${new URLSearchParams({ "location[directory]": directory })}`, { input: { sessionID: source } });
      assert.equal((await options(rt.ws)).status, 500, "the old directory cannot serve this session");
      await consult(2);
      const routed = await options(movedSession.location.directory);
      assert.equal(routed.status, 200, routed.text);
      cancelling = true;
      await advisorTerminal(rt, source, title, "cancel");
      assert.equal(existsSync(join(rt.dir, "advisor-request-pending")), true);
      delayed.resolve({ text: "CANCELLED_STUB_REPLY" });
      const children = (await rt.api("GET", `/api/session?parentID=${source}&order=desc`, undefined, moved)).json.data;
      assert.equal(children.length, 3);
      assert.equal((await rt.api("POST", `/api/experimental/session/${children[0].id}/wait`, {}, moved)).status, 204);
      assert.equal((await rt.api("POST", `/api/experimental/session/${source}/wait`, {}, moved)).status, 204);
      const history = JSON.stringify(await rt.messages(source));
      assert.doesNotMatch(history, /CANCELLED_STUB_REPLY/, "the cancelled consultation must not deliver the model's response");
      assert.equal((history.match(/ADVISOR_STUB_REPLY/g) ?? []).length, 2, "only the completed consultations delivered advice");
    } finally {
      delayed.resolve({ text: "CANCELLED_STUB_REPLY" });
    }
  });

  it("migrates an existing server-only profile and shows one native Advisor entry without a cli.json adapter", { timeout: 150000 }, async () => {
    let legacy;
    const rt = await startRuntime({
      dir: join(tempDir("apana-advisor-migration-"), "run"),
      setup(sub) {
        legacy = sub("home/.claude/plugins/marketplaces/apana-private");
        mkdirSync(join(legacy, "skills"), { recursive: true });
        writeFileSync(join(legacy, "package.json"), JSON.stringify({
          name: "apana-plugin", type: "module", exports: { ".": "./server.js" },
          repository: { url: "git+https://github.com/panaalexandrucristian/apana-plugin.git" },
        }));
        writeFileSync(join(legacy, "server.js"), 'export default { id: "apana", setup() {} };');
      },
    });
    open.push(rt);
    const server = join(rt.dir, "config/opencode/opencode.jsonc");
    const cli = join(rt.dir, "config/opencode/cli.json");
    const adapter = join(rt.dir, "config/opencode/apana-advisor-cli/tui.js");
    mkdirSync(join(adapter, ".."), { recursive: true });
    writeFileSync(adapter, `export { default } from ${JSON.stringify(join(ROOT, "opencode-tui.js"))};`);
    const config = JSON.parse(readFileSync(server, "utf8"));
    writeFileSync(server, JSON.stringify({ ...config, plugins: [legacy], skills: [join(legacy, "skills")] }));
    writeFileSync(cli, JSON.stringify({ plugins: ["./apana-advisor-cli"] }));
    await rt.restart();
    await until(async () => (await apanaFeatures(rt))?.server, "legacy server part did not load");
    assert.deepEqual(await apanaFeatures(rt), { server: true });
    const title = "Legacy Advisor source";
    const source = await rt.session(title);
    const { stdout } = await installApana(rt, "--migrate");
    assert.match(stdout, /temporary Advisor TUI adapter/);
    assert.match(stdout, /Removing redundant entries/);
    assert.deepEqual(JSON.parse(readFileSync(cli, "utf8")).plugins, []);
    assert.equal(existsSync(adapter), true, "the detached workaround file is preserved");
    assert.deepEqual(JSON.parse(readFileSync(server, "utf8")), { ...config, skills: [] });
    await rt.restart();
    await rt.ready();
    assert.deepEqual(await loadedFeatures(rt), { server: true, tui: true });
    assert.equal((await rt.api("GET", `/api/session/${source}`)).json.data.id, source);
    await advisorTerminal(rt, source, title, "palette");
  });

  it("runs Make plan through the real palette: seven dialogs, then the skill starts in the same session with the chosen settings", { timeout: 200000 }, async () => {
    const rt = await startRuntime({ dir: join(realpathSync(tempDir("apana-make-plan-terminal-")), "run"), respond: () => ({ text: "PLAN_STUB_REPLY" }) });
    open.push(rt);
    const title = "Make plan source";
    const source = await rt.session(title);
    assert.match((await installApana(rt)).stdout, /Linking/);
    await rt.restart();
    await rt.ready();
    assert.deepEqual(await loadedFeatures(rt), { server: true, tui: true });
    const { binary, base, env } = rt.terminal();
    await promisify(execFile)("python3", ["-B", join(ROOT, "private/opencode/test/support/make-plan-terminal.py"), binary, base, rt.ws, source, title, "x"],
      { env, timeout: 130_000 });
    await settle(rt, 1);
    const user = textOfRole(rt.mainRequests()[0], "user");
    assert.ok(user.includes("/apana:make-plan [make-plan settings] writer=stub/m#high reviewer=stub/m#high helpers=stub/m#high rounds=2"), user.slice(-300));
    assert.ok(user.includes("OpenCode adapter. The tool names") && user.includes("$XDG_DATA_HOME/opencode/apana/plans/make-plan/"), "the skill's text came with the message");
  });

  it("runs Review diff through the real palette: two dialogs, then the skill starts in the same session with the chosen reviewer", { timeout: 200000 }, async () => {
    const rt = await startRuntime({ dir: join(realpathSync(tempDir("apana-review-diff-terminal-")), "run"), respond: () => ({ text: "REVIEW_STUB_REPLY" }) });
    open.push(rt);
    const title = "Review diff source";
    const source = await rt.session(title);
    assert.match((await installApana(rt)).stdout, /Linking/);
    await rt.restart();
    await rt.ready();
    assert.deepEqual(await loadedFeatures(rt), { server: true, tui: true });
    const { binary, base, env } = rt.terminal();
    await promisify(execFile)("python3", ["-B", join(ROOT, "private/opencode/test/support/make-plan-terminal.py"), binary, base, rt.ws, source, title, "x",
      "Review diff", "Reviewing", "Diff reviewer model", "Diff reviewer effort"], { env, timeout: 130_000 });
    await settle(rt, 1);
    const user = textOfRole(rt.mainRequests()[0], "user");
    assert.ok(user.includes("/apana:review-diff [review-diff settings] reviewer=stub/m#high"), user.slice(-300));
    assert.ok(user.includes("OpenCode adapter. The tool names") && user.includes("The `model` of `subagent` is written"), "the skill's text came with the message");
  });

  it("registers the OpenCode skills and their commands, and none of the tools of Claude Code", { timeout: 90000 }, async () => {
    const rt = await start({});
    const ids = (await rt.skills()).map((s) => s.id);
    for (const id of OPENCODE_SKILLS) assert.ok(ids.includes(id), `${id} is registered`);
    for (const id of CLAUDE_ONLY_SKILLS) assert.ok(!ids.includes(id), `${id} is not registered`);
    const names = (await rt.commands()).map((c) => c.name);
    for (const id of OPENCODE_SKILLS) assert.ok(names.includes(`apana:${id}`), `apana:${id}`);
    assert.ok(names.includes("apana:explica-optiuni"));
    for (const id of CLAUDE_ONLY_SKILLS) assert.ok(!names.includes(`apana:${id}`), `no command for ${id}`);
    assert.ok(!/\[apana\]|\[logic-test-debug\]/.test(rt.log()), "no warning of the plugin");
    const session = await rt.session();
    await rt.prompt(session, "hello there");
    await settle(rt, 1);
    const system = textOfRole(rt.mainRequests()[0], "system");
    assert.ok(system.includes("<id>class-graph</id>") && system.includes("<id>variant-check</id>"));
    assert.ok(!system.includes("<id>compact-session</id>"), "compact-session is explicit-only: not offered to the model");
    assert.ok(!system.includes("<id>claude-openai</id>"));
  });

  it("runs a command with its arguments untouched: the text and the skill reach the model", { timeout: 90000 }, async () => {
    const rt = await start({});
    const session = await rt.session();
    const args = 'path with "quotes", $1 $& ünï 𐍈';
    assert.equal((await rt.command(session, "apana:explica-optiuni", args)).status, 204);
    await settle(rt, 1);
    const user = textOfRole(rt.mainRequests()[0], "user");
    assert.ok(user.includes(`Subiect și context:\n${args}`), user.slice(-200));
    assert.ok(!user.includes("$ARGUMENTS"));
    const rt2 = await start({});
    const s2 = await rt2.session();
    assert.equal((await rt2.command(s2, "apana:variant-check", "src/**/*.kt")).status, 204);
    await settle(rt2, 1);
    const text = textOfRole(rt2.mainRequests()[0], "user");
    assert.ok(text.includes("/apana:variant-check src/**/*.kt"));
    assert.ok(text.includes("OpenCode adapter. The tool names") && text.includes(`${join(ROOT, "skills", "variant-check")}/scripts/variants.mjs`), "the skill's adapted text came with the message");
  });

  it("Advisor waits for the in-flight read and delivers one native reply before the next inference", { timeout: 90000 }, async () => {
    const path = tempDir("apana-advisor-plugin-");
    const inTool = join(path, "in-tool");
    const release = join(path, "release");
    writeFileSync(join(path, "server.js"), `
      import { existsSync, writeFileSync } from "node:fs";
      import apana from ${JSON.stringify(join(ROOT, "opencode-plugin.js"))};
      export default { id: "apana-advisor-test", async setup(ctx) {
        const dispose = await apana.setup(ctx);
        await ctx.tool.hook("execute.before", async (event) => {
          if (event.tool !== "read") return;
          writeFileSync(${JSON.stringify(inTool)}, "");
          while (!existsSync(${JSON.stringify(release)})) await new Promise(resolve => setTimeout(resolve, 10));
        });
        return dispose;
      }};
    `);
    const rt = await start({
      plugin: path,
      script: [{ name: "read", args: { path: "fixture.txt" } }, { name: "apana_advisor_archive", args: { path: "blobs/R0000.txt" } }],
      env: { OPENCODE_CONFIG_CONTENT: JSON.stringify({ provider: { stub: { models: {
        m: { variants: { deep: { reasoningEffort: "high" } } },
        alternative: { name: "Alternative", tool_call: true, limit: { context: 80_000, output: 4_000 } },
      } } } }) },
      setup: (sub) => writeFileSync(sub("ws/fixture.txt"), `${"SOURCE_FILE_RESULT\n".repeat(90)}LAST_LINE_OF_ARCHIVED_RESULT\n`),
    });
    const source = await rt.session("Source");
    const rpc = (method, input = {}) => rt.api("POST", `/api/rpc/apana-advisor/${method}`, { input: { sessionID: source, ...input } });
    const models = await rpc("options");
    assert.equal(models.status, 200, `${models.text}\n${rt.log().slice(-10000)}`);
    assert.equal(models.json.output.models.find(({ providerID }) => providerID === "stub").id, "alternative", "ranks a different model ahead of the source default");
    assert.ok(models.json.output.models.find(({ id }) => id === "m").variants.includes("deep"));
    await rt.prompt(source, "SOURCE_CONVERSATION");
    await until(() => existsSync(inTool), "source read did not start");
    const consultation = rpc("consult", { providerID: "stub", modelID: "m", variant: "deep", question: "ADVISOR_QUESTION" });
    try {
      await until(async () => {
        const check = await rpc("consult", { providerID: "stub", modelID: "missing", question: "" });
        return check.text.includes("already running");
      }, "consultation did not register");
      assert.equal(rt.mainRequests().length, 1);
    } finally {
      writeFileSync(release, "");
    }
    const result = await consultation;
    assert.equal(result.status, 200, result.text);
    assert.equal(result.json.output.ok, true, `${result.text}\n${rt.log().slice(-5000)}`);
    const requests = await until(() => rt.mainRequests().length >= 4 && rt.mainRequests(), "source did not resume");
    const [primary, advisor, afterRead, resumed] = requests;
    assert.match(textOfRole(primary, "user"), /SOURCE_CONVERSATION/);
    assert.match(textOfRole(advisor, "user"), /ADVISOR_QUESTION/, JSON.stringify(requests.map((req) => ({
      user: textOfRole(req, "user"), tools: req.body.tools.map((tool) => tool.function.name),
      results: toolResults(req).join("\n").slice(0, 300), effort: req.body.reasoning_effort,
    }))));
    assert.equal(advisor.body.reasoning_effort, "high");
    assert.deepEqual(advisor.body.tools.map((tool) => tool.function.name).sort(), ["apana_advisor_archive", "glob", "grep", "read"]);
    for (const name of ["glob", "grep", "read"]) {
      const original = primary.body.tools.find(({ function: tool }) => tool.name === name).function;
      const advertised = advisor.body.tools.find(({ function: tool }) => tool.name === name).function;
      assert.deepEqual(advertised.parameters, original.parameters);
      assert.ok(advertised.description.length < original.description.length, `${name} kept its full description`);
    }
    assert.match(textOfRole(advisor, "user"), /SOURCE_CONVERSATION/);
    assert.match(textOfRole(advisor, "user"), /MARKER-PAIR:/);
    assert.match(textOfRole(advisor, "user"), /Each Rnnnn marker previews one record/);
    const archive = toolResults(afterRead).join("\n");
    assert.match(archive, /"next": null/);
    assert.match(archive, /1: SOURCE_FILE_RESULT\n2: SOURCE_FILE_RESULT/);
    assert.match(archive, /LAST_LINE_OF_ARCHIVED_RESULT/);
    assert.match(toolResults(resumed).join("\n"), /SOURCE_FILE_RESULT/);
    assert.equal((textOfRole(resumed, "user").match(/<background-result\b/g) ?? []).length, 1);
    await until(async () => JSON.stringify(await rt.messages(source)).includes("<background-result"), "native reply did not reach history");
    assert.equal((JSON.stringify(await rt.messages(source)).match(/<background-result\b/g) ?? []).length, 1);
    const notes = join(rt.dir, "data", "opencode", "apana", "handoffs", "advisor");
    const folder = join(notes, readdirSync(notes)[0]);
    const blobs = join(folder, "blobs");
    assert.ok(readdirSync(blobs).some((name) => readFileSync(join(blobs, name), "utf8").includes("SOURCE_FILE_RESULT")), "archive contains the completed read output");
  });

  it("Advisor includes a medium transcript in one inference and wakes the idle source", { timeout: 90000 }, async () => {
    const rt = await start({});
    const source = await rt.session("Idle source");
    const consult = (sessionID, modelID = "m") => rt.api("POST", "/api/rpc/apana-advisor/consult", { input: { sessionID, providerID: "stub", modelID, question: "" } });
    const invalid = await consult(source, "unknown-model");
    assert.deepEqual(invalid.json.output, { ok: false, message: "That model or effort is no longer available. Choose again." });
    const empty = await consult(source);
    assert.deepEqual(empty.json.output, { ok: false, message: "The verified handoff could not be prepared." });
    assert.equal(rt.requests().length, 0, "failed handoff did not call a provider");
    await rt.prompt(source, `${"Earlier notes about the integration decision.\n".repeat(300)}IDLE_SOURCE_EVIDENCE`);
    const end = await rt.api("POST", `/api/experimental/session/${source}/wait`, {});
    assert.equal(end.status, 204, end.text);
    const result = await consult(source);
    assert.equal(result.json.output.ok, true, `${result.text}\n${rt.log().slice(-5000)}`);
    const requests = await until(() => rt.mainRequests().length >= 3 && rt.mainRequests(), "the idle source did not wake");
    const advisor = requests.filter((req) => req.body.tools.some((tool) => tool.function.name === "apana_advisor_archive"));
    assert.equal(advisor.length, 1);
    assert.match(textOfRole(advisor[0], "user"), /IDLE_SOURCE_EVIDENCE/);
    assert.match(textOfRole(advisor[0], "user"), /The verified HANDOFF\.md follows/);
    assert.doesNotMatch(textOfRole(advisor[0], "user"), /MARKER-PAIR:|Each Rnnnn marker previews one record/);
    assert.doesNotMatch(textOfRole(advisor[0], "user"), /Ce faci după ce l-ai citit/);
    assert.match(textOfRole(requests.at(-1), "user"), /<background-result\b/);
    assert.doesNotMatch(textOfRole(requests.at(-1), "user"), /The verified HANDOFF\.md/);
  });

  it("Jev decision loop: refuses a call no decision allows and Code Mode, and `jev.mjs --off` ends it", { timeout: 180000 }, async () => {
    const script = [
      { name: "read", args: { path: join(ROOT, "package.json") } },
      { name: "execute", args: { code: "return 1" } },
      { name: "shell", args: { command: `node ${JEV} --off` } },
      { name: "read", args: { path: join(ROOT, "package.json") } },
    ];
    const rt = await start({ script });
    const session = await rt.session();
    await rt.command(session, "apana:jev-decision-loop", "");
    await settle(rt, 5);
    const results = rt.mainRequests().map((r) => toolResults(r).at(-1) ?? "");
    assert.match(results[1], /No Jev decision allows this tool call/);
    assert.match(results[2], /Code Mode \(`execute`\) is refused/);
    assert.match(results[3], /JEV LOOP OFF/);
    assert.match(results[4], /"name": "apana-plugin"/);
  });

  it("search_read: on with no setting, finds a project file, never .env; APANA_SEARCH_READ=0 turns it off", { timeout: 180000 }, async () => {
    const toolNames = (request) => request.body.tools.map(({ function: tool }) => tool.name);
    const off = await start({ env: { APANA_SEARCH_READ: "0" } });
    await off.prompt(await off.session(), "SEARCH_READ_OFF");
    await settle(off, 1);
    assert.ok(!toolNames(off.mainRequests()[0]).includes("search_read"));

    const rt = await start({ script: [{ name: "search_read", args: { pattern: "needle_value", context: 0 } }] });
    writeFileSync(join(rt.ws, "visible.txt"), "a needle_value here\n");
    writeFileSync(join(rt.ws, ".env"), "SECRET=needle_value\n");
    await rt.prompt(await rt.session(), "SEARCH_READ_ON");
    await settle(rt, 2);
    const [first, second] = rt.mainRequests();
    assert.ok(toolNames(first).includes("search_read"), "the tool is offered");
    const result = toolResults(second).at(-1) ?? "";
    assert.match(result, /visible\.txt/);
    assert.doesNotMatch(result, /SECRET|\.env/);
  });

  it("search_read: a denied grep permission withholds the tool from the model, as for the built-in grep", { timeout: 180000 }, async () => {
    const rt = await start({ script: [{ name: "search_read", args: { pattern: "needle_value", context: 0 } }] });
    const file = join(rt.dir, "config/opencode/opencode.jsonc");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), permission: { grep: "deny" } }, null, 2));
    await rt.restart();
    await rt.ready();
    writeFileSync(join(rt.ws, "visible.txt"), "a needle_value here\n");
    await rt.prompt(await rt.session(), "SEARCH_READ_DENIED");
    await settle(rt, 2);
    const names = rt.mainRequests()[0].body.tools.map(({ function: tool }) => tool.name);
    assert.ok(!names.includes("search_read") && !names.includes("grep"), names.join(","));
    assert.doesNotMatch(toolResults(rt.mainRequests()[1]).at(-1) ?? "", /visible\.txt/);
  });

  it("search_read: a path outside the project follows the native external_directory permission (allow finds it, deny refuses it)", { timeout: 240000 }, async () => {
    for (const mode of ["allow", "deny"]) {
      const outside = realpathSync(tempDir("apana-sr-live-"));
      writeFileSync(join(outside, "far.txt"), "a needle_value far away\n");
      const rt = await start({ script: [{ name: "search_read", args: { pattern: "needle_value", path: outside, context: 0 } }] });
      const file = join(rt.dir, "config/opencode/opencode.jsonc");
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), permission: { external_directory: mode } }, null, 2));
      await rt.restart();
      await rt.ready();
      await rt.prompt(await rt.session(), `SEARCH_READ_OUTSIDE_${mode}`);
      await settle(rt, 2);
      const result = toolResults(rt.mainRequests()[1]).at(-1) ?? "";
      if (mode === "allow") assert.match(result, /far\.txt/);
      else {
        assert.match(result, /Permission denied: external_directory/);
        assert.doesNotMatch(result, /far\.txt|needle_value far/);
      }
    }
  });

  it("Jev decision loop: checks the end of a turn once", { timeout: 120000 }, async () => {
    const rt = await start({});
    const session = await rt.session();
    await rt.command(session, "apana:jev-decision-loop", "");
    await settle(rt, 2);
    const requests = rt.mainRequests();
    assert.equal(requests.length, 2, "one forced continuation, then the turn ends");
    assert.match(textOfRole(requests[1], "user") + textOfRole(requests[1], "system"), /No Jev decision covers ending this turn/);
  });

  it("compact-session: replaces the context by the verified text, in the same session, with no summarizer request", { timeout: 240000 }, async () => {
    const big = join(tempDir("apana-big-"), "big.txt");
    writeFileSync(big, Array.from({ length: 900 }, (_, i) => `line ${i} of a long tool output`).join("\n"));
    const script = [{ name: "read", args: { path: big, limit: 900 } }];
    const rt = await start({ script });
    const session = await rt.session();
    await rt.prompt(session, "read the big file");
    await settle(rt, 2);
    const before = rt.requests().length;
    assert.equal((await rt.command(session, "apana:compact-session", "")).status, 204);
    await wait(4000);
    const compaction = (await rt.messages(session)).find((m) => m.type === "compaction");
    assert.equal(compaction.status, "completed", JSON.stringify(compaction).slice(0, 400));
    assert.equal(compaction.metadata.keepID, undefined, "no recent tail");
    const { artifact, beforeChars, afterChars } = compaction.metadata.apana;
    assert.ok(beforeChars > afterChars, `${beforeChars} -> ${afterChars} (measured, n=1)`);
    assert.ok(realpathSync(artifact).startsWith(join(realpathSync(rt.home), ".claude", "handoffs")), "the archive is under the sandbox's home, not the user's");
    assert.equal(rt.requests().length, before, "no request went to the model for a summary");
    await rt.prompt(session, "what now?");
    await settle(rt, 3);
    const request = rt.mainRequests().at(-1);
    const user = textOfRole(request, "user");
    assert.ok(user.includes("Same-session compact context") && user.includes("what now?"));
    assert.ok(!user.includes("<recent-context>"), "the replacement is exactly the verified text");
    assert.ok(!user.includes("line 450 of a long tool output"), "the long output moved to recoverable files");
    assert.ok(readFileSync(join(artifact, "..", "blobs", readdirSync(join(artifact, "..", "blobs"))[0]), "utf8").length > 0);
    assert.match(textOfRole(request, "system"), /compact-session result \(completed; do not rerun\): Context compacted in the same session\. Characters \(measured; n=1\): \d+ -> \d+/);
  });

  it("compact-session: a conversation that would not shrink keeps its whole history and says so", { timeout: 180000 }, async () => {
    const rt = await start({});
    const session = await rt.session();
    await rt.prompt(session, "Hello.");
    await settle(rt, 1);
    const before = rt.requests().length;
    await rt.command(session, "apana:compact-session", "");
    await wait(4000);
    const compaction = (await rt.messages(session)).find((m) => m.type === "compaction");
    assert.equal(compaction.status, "failed");
    assert.match(compaction.error.message, /would not reduce the context .* \(no-op\)/);
    assert.equal(rt.requests().length, before, "no summarizer ran");
    await rt.prompt(session, "and now?");
    await settle(rt, 2);
    const request = rt.mainRequests().at(-1);
    assert.ok(textOfRole(request, "user").includes("Hello.") && textOfRole(request, "user").includes("and now?"), "the history is intact");
    assert.match(textOfRole(request, "system"), /Context unchanged: the verified replacement would not reduce context/);
  });
});

// The make-plan wave on the real host: one slash command admitted to a persistent session, the reviewers started by `review-wave.mjs` from the
// parent's own shell on the server's own route, their notices waking the parent, and the real checker deciding at the end. A stub provider plays
// the parent and the reviewers; there is no credential and no cost.
const WAVE_PHASE = "### Phase 1\nTest first: add the test in test/greet.test.mjs; run npm test; it fails with a missing export.\nThen: add the function in src/greet.mjs.\n";
const WAVE_APPROACH = (x) => `## Approach ${x}\nFiles: src/greet.mjs (the function), test/greet.test.mjs (its test).\nNetwork: none added; greetAll is local, src/greet.mjs:1 sends no request before or after.\n${WAVE_PHASE}End-to-end: none possible, the repository has no CLI; the gap is a CLI.\n`;
const WAVE_SOURCES = {
  "00-request.md": "## Request\nAdd greetAll.\n\n## Owner decisions\nNo functional questions: the request is complete.\n\n## Collection source\nPlatform: opencode\nSession: {{SESSION}}\n",
  "01-research.md": "## Standards\nAGENTS.md:3 says tests first.\n\n## Best practices\nhttps://nodejs.org/api/test.html\n\n## Precedents\ncommit 9617907 added greet.\n\n## Layers\nsrc and test.\n\n## How this project tests\nnpm test, package.json:5.\n",
  "02-approaches.md": `${WAVE_APPROACH("A")}\n${WAVE_APPROACH("B")}\n<!-- SENTINEL-STRUCTURAL-ONLY-7f3a -->\n`,
  "03-comparison.md": "## Approach A\nPros: one line (src/greet.mjs:1).\nCons: none.\n\n## Approach B\nPros: explicit.\nCons: longer.\n\n## Choice\nChosen: Approach A. B adds code for no gain.\n",
  "plan.md": `# Plan\nApproach chosen: A (comparison in 03-comparison.md)\n\n## Phase 1\nTest first: add the test; run npm test; it fails.\nThen: add the function.\n\n## Network requests\nNone added: src/greet.mjs:1 sends no request before or after.\n\n## End-to-end\nNone possible: no CLI.\n\n## Acceptance criteria\nCriterion: greetAll(["Ana"]) gives ["Hello, Ana!"]; passes if equal. Check: npm test. Status: planned, not run\n\n## Decision needed from the user\nNone.\n`,
};

// The probe that gates the repair of a rejected reviewer report: does a finished child take a second prompt on this host? One parent, one child
// created the way `start-reviewer.mjs` creates it, two prompts to that child, the stand-in provider as the model of both. Everything is read
// from the stored histories (`opencode-reads.py --attempt`), the provider log and the parent's message history, never from the stub's own replies.
const PROBE_READS = join(ROOT, "skills", "make-plan", "scripts", "opencode-reads.py");
const PROBE_FIRST = "PROBE_FIRST_PROMPT";
const PROBE_SECOND = "PROBE_SECOND_PROMPT";
const PROBE_PARENT = "PROBE_PARENT_BASELINE";
const PROBE_OBLIGATIONS = ["A:P1"];
const probeReport = (verdictLine) => `## Review report\n${verdictLine}\n\n## Proposed plan edits\nNone\n\n## Questions for the owner\nNone.\n`;
const PROBE_REJECTED = probeReport("The plan reads well; nothing to flag.");
const PROBE_VALID = probeReport("- A:P1: holds - plan.md:1");
const PROBE_TEXT_A = `${PROBE_FIRST}: review the plan and write the report, with one verdict line for A:P1.`;
const PROBE_TEXT_B = `${PROBE_SECOND}: the report had no verdict line for A:P1; send the complete corrected report.`;
const ID_ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const MESSAGE_ID = /^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/;
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
/** A message id of the shape `review-wave.mjs` reserves (`newId`): the time in hex, then 14 random letters and digits. */
const newMessageID = () => `msg_${Date.now().toString(16).padStart(12, "0")}${[...randomBytes(14)].map((byte) => ID_ALPHABET[byte % ID_ALPHABET.length]).join("")}`;
const textOfMessage = (message) => (typeof message.content === "string" ? message.content : Array.isArray(message.content) ? message.content.map((part) => part?.text ?? JSON.stringify(part)).join("\n") : JSON.stringify(message.content));
/** The messages of a provider request without the system prompt, as [role, text]. */
const conversationOf = (request) => (request.body.messages ?? []).filter((message) => message.role !== "system").map((message) => [message.role, textOfMessage(message)]);
/** What the request asks the model to answer now: the messages after its last assistant message (the older ones are context). */
const currentInput = (request) => {
  const messages = conversationOf(request);
  return messages.slice(messages.findLastIndex(([role]) => role === "assistant") + 1).map(([, text]) => text).join("\n");
};
const childTurns = (requests) => requests.filter((request) => textOfRole(request, "user").includes(PROBE_FIRST));
const parentTurns = (requests) => requests.filter((request) => textOfRole(request, "user").includes(PROBE_PARENT));
const noticeFor = (text, child) => new RegExp(`<background-result\\b[^>]*\\bsessionID="${child}"`).test(text);
/** The child a notice reports: the `metadata` of the message where the API returns it, the `sessionID` of its text otherwise. */
function noticeChild(message) {
  if (message.type !== "synthetic") return undefined;
  const named = /<background-result\b[^>]*\bsessionID="([^"]+)"/.exec(message.text ?? "")?.[1];
  const declared = message.metadata?.childID;
  assert.ok(!declared || !named || declared === named, `harness: the notice ${message.id} names ${named} in its text and ${declared} in its metadata`);
  return declared ?? named;
}
/** The idle row that ends the turn which the row `id` began, or undefined: another input before it means the turn is not that one. */
function terminalAfter(messages, id) {
  const at = messages.findIndex((message) => message.id === id);
  if (at < 0) return undefined;
  for (const message of messages.slice(at + 1)) {
    if (message.type === "idle") return message;
    if (message.type === "user" || message.type === "synthetic") return undefined;
  }
  return undefined;
}
/** The last notice row (synthetic) of `rows` that is not one of `known`. */
const freshNotice = (rows, known) => rows.findLast((row) => row.type === "synthetic" && !known.has(row.id));
/** The stored facts of one session from the runtime's database, asynchronously so that the event loop that serves the stand-in provider stays free. */
async function storedFacts(rt, id) {
  const { stdout } = await promisify(execFile)("python3", ["-B", PROBE_READS, "--db", join(rt.dir, "data", "opencode", "opencode.db"), "--attempt", id], { timeout: 20_000, maxBuffer: 1 << 26 });
  const facts = JSON.parse(stdout).attempts[id];
  return { ...facts, messages: facts.messages ?? [] };
}
/** The whole message history of a session through the authenticated API: `order=asc` on the first page, `cursor.next` after it, never both. */
async function messageHistory(rt, session) {
  const rows = [];
  let path = `/api/session/${session}/message?order=asc`;
  for (let page = 0; page < 20; page += 1) {
    const { status, json, text } = await rt.api("GET", path);
    assert.equal(status, 200, `harness: history page ${page} of ${session}: ${status} ${text.slice(0, 300)}`);
    assert.ok(Array.isArray(json?.data), `harness: history page ${page} of ${session} holds no array of messages: ${text.slice(0, 300)}`);
    rows.push(...json.data);
    const next = json.cursor?.next;
    if (!json.data.length || !next) {
      assert.equal(new Set(rows.map(({ id }) => id)).size, rows.length, `harness: a message of ${session} came twice across the pages`);
      return rows;
    }
    path = `/api/session/${session}/message?cursor=${encodeURIComponent(next)}`;
  }
  throw new Error(`harness: the history of ${session} did not end within 20 pages`);
}
/** Reads until `done(seen)`; a bounded wait whose failure says what was last seen. */
async function probeWait(rt, label, read, done, ms = 30_000) {
  const end = Date.now() + ms;
  let seen;
  while (Date.now() < end) {
    seen = await read();
    if (done(seen)) return seen;
    await wait(150);
  }
  const errors = rt.log().split("\n").filter((line) => /ERROR/.test(line)).slice(-3).join("\n");
  throw new Error(`${label}: not observed within ${ms / 1000} s; last observation: ${JSON.stringify(seen).slice(0, 1500)}\n${errors}`);
}
/** Waits for the parent's stored rows to satisfy `done(rows)` and for the provider log to stay quiet for a second after that. */
async function settleParent(rt, parent, label, done) {
  let count = -1;
  let since = Date.now();
  return probeWait(rt, label, async () => ({ rows: (await storedFacts(rt, parent)).messages, requests: rt.requests().length }), (seen) => {
    if (seen.requests !== count) {
      count = seen.requests;
      since = Date.now();
    }
    return Boolean(done(seen.rows)) && Date.now() - since >= 1000;
  });
}

// The wave scripts as the parent's shell runs them, against one runtime. Each runs as an asynchronous child process: the stand-in provider is served by
// the event loop of this test, which a synchronous wait on a command would block for as long as the command lasts.
const REVIEW_WAVE = join(ROOT, "skills", "make-plan", "scripts", "review-wave.mjs");
const CHECK_PLAN = join(ROOT, "skills", "make-plan", "scripts", "check-plan.mjs");
async function runScript(script, args, { env, cwd }) {
  try {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [script, ...args], { env, cwd, timeout: 120_000, maxBuffer: 1 << 26 });
    return { status: 0, stdout, stderr };
  } catch (error) {
    if (typeof error.code !== "number") throw error;
    return { status: error.code, stdout: error.stdout, stderr: error.stderr };
  }
}
const jsonLines = (text) => text.split("\n").filter(Boolean).map((line) => JSON.parse(line));
/** The sessions that name `parent` as their parent in the runtime's own database, sorted: the child inventory that no ledger counter stands in for. */
const CHILDREN_SQL = "import json, sqlite3, sys\nconn = sqlite3.connect('file:' + sys.argv[1] + '?mode=ro', uri=True, timeout=5)\nprint(json.dumps(sorted(row[0] for row in conn.execute('select id from session_v2 where parent_id = ?', (sys.argv[2],)))))";
async function childSet(rt, parent) {
  const { stdout } = await promisify(execFile)("python3", ["-B", "-c", CHILDREN_SQL, join(rt.dir, "data", "opencode", "opencode.db"), parent], { timeout: 20_000 });
  return JSON.parse(stdout);
}
/** An idle parent with one finished turn, as the Advisor test and the probe establish it: the notices that follow must find it idle and wake it. */
async function idleParent(rt, title) {
  const parent = await rt.session(title);
  const baseline = await rt.prompt(parent, PROBE_PARENT);
  assert.equal((await rt.api("POST", `/api/experimental/session/${parent}/wait`, {})).status, 204);
  const facts = await probeWait(rt, "harness: the parent baseline", () => storedFacts(rt, parent), ({ messages }) => terminalAfter(messages, baseline.id));
  assert.deepEqual(facts.messages.map(({ type }) => type), ["user", "assistant", "idle"], "harness: the baseline is one turn of the parent");
  assert.equal(facts.messages[2].outcome, "succeeded", "harness: the baseline turn did not succeed");
  assert.equal(rt.mainRequests().length, 1, "harness: one provider turn for the baseline");
  return { parent, baseline, facts };
}

// The lens that the repair test makes unusable: P1 of the plan of `WAVE_SOURCES`, with `RETRY_REJECTED` (no verdict line) as its first report. The
// report that answers the repair proposes one refinement whose old text is in the plan exactly once and names it in the verdict of A:P1.
const SUBAGENT_MARK = "You are a subagent spawned by another session";
const RETRY_LENS = "P1";
const RETRY_REJECTED = probeReport("The plan reads well; nothing to flag in this phase.");
const RETRY_OLD = "Then: add the function.";
const RETRY_NEW = "Then: add the function greetAll in src/greet.mjs.";
const RETRY_EDITS = JSON.stringify({ edits: [{ id: "e1", label: "refinement", anchor: "## Phase 1", old: RETRY_OLD, new: RETRY_NEW, depends: [] }] }, null, 2);
const RETRY_VALID = `## Review report\n- A:P1: edit e1 - plan.md:6\n- B:P1: holds - plan.md:5\n\n## Proposed plan edits\n\`\`\`json\n${RETRY_EDITS}\n\`\`\`\n\n## Questions for the owner\nNone.\n`;
const holdsReport = (obligations) => `## Review report\n${obligations.map((id) => `- ${id}: holds - plan.md:1`).join("\n")}\n\n## Proposed plan edits\nNone\n\n## Questions for the owner\nNone.\n`;
const lensOfRequest = (request) => /^## Your lens: ([^:\s]+):/m.exec(textOfRole(request, "user"))?.[1];
const reviewerTurns = (requests, lens) => requests.filter((request) => textOfRole(request, "user").includes(SUBAGENT_MARK) && (!lens || lensOfRequest(request) === lens));

describe("the make-plan wave on a real OpenCode 2.4.x or 2.5.x", { skip: reason, timeout: 600000 }, () => {
  for (const mode of ["burst", "staggered"]) {
    it(`reaches the final checker from one slash command with ${mode} wakeups: no acknowledgment per notice, a dry-run-only folder refused`, { timeout: 280000 }, async () => {
      const out = await runWaveParent({ dir: join(realpathSync(tempDir(`apana-wave-${mode}-`)), "rt"), plugin: ROOT, sources: WAVE_SOURCES, mode, gapMs: 1500 });
      const lenses = out.lenses.length;
      assert.equal(out.commandStatus, 204, "the one slash admission");
      assert.deepEqual(out.sessionModel, { id: "m", providerID: "stub", variant: "high" }, "the model and the variant were set when the session was created");
      assert.equal(out.finalChecker?.status, 0, JSON.stringify(out.finalChecker));
      assert.match(out.finalChecker.stdout, /OK: step all/);
      assert.notEqual(out.dryRunOnlyChecker?.status, 0, "the folder as it was after the preview only is refused");
      assert.match(out.dryRunOnlyChecker.stdout, /04-review-round-1\.md: the file does not exist/);
      assert.deepEqual(out.lenses, ["P1", "V", "N", "O"]);
      assert.equal(out.childRequests, lenses, "one provider request per reviewer, no retry");
      assert.equal(out.briefs.length, lenses);
      assert.equal(out.briefs.filter((brief) => brief.includes("SENTINEL")).length, 0, "a structural-only file never reaches a brief");
      assert.equal(out.rowTypes.user, 1, "no resume prompt or acknowledgment was ever sent to the parent");
      assert.equal(out.rowTypes.synthetic, lenses, "each reviewer's completion reached the parent as one notice");
      assert.ok(out.idles.length >= 1 && out.idles.length <= lenses + 1, `idle rows: ${out.idles.length}`);
      assert.ok(out.idles.every((idle) => idle.outcome === "succeeded"));
      if (mode === "staggered") assert.equal(out.idles.length, lenses + 1, "each notice woke the parent once");
      assert.equal(Object.keys(out.released).length, lenses);
    });
  }

  it("refuses a server that is not the one the data root belongs to, before any child POST", { timeout: 200000 }, async () => {
    const root = realpathSync(tempDir("apana-wave-pair-"));
    const SCRIPT = join(ROOT, "skills", "make-plan", "scripts", "review-wave.mjs");
    const A = await startRuntime({ dir: join(root, "A"), plugin: ROOT, env: {} });
    const B = await startRuntime({ dir: join(root, "B"), plugin: ROOT, env: {} });
    open.push(A, B);
    await A.ready();
    await B.ready();
    const parent = await A.session("parent on A");
    const sessionsOf = async (rt) => (await rt.api("GET", "/api/session")).json.data.length;
    const phase = (n) => `## Phase ${n}: step ${n}\n\nTest first: ${"t".repeat(120)}\nThen: ${"d".repeat(120)}\n\n`;
    const plan = ["# Plan: demo", "", "Plan run: /x", "", "## Requirement", "", "Request, verbatim: do it.", "", "## Files", "", "- `new-file.mjs` (new)", "", [1, 2, 3, 4].map(phase).join(""), "## Network requests", "", "None.", "", "## End-to-end", "", "Run the whole thing.", "", "## Acceptance criteria", "", "Criterion: it runs; passes if it does. Check: npm test. Status: planned, not run", "", "## Decision needed from the user", "", "None.", ""].join("\n");
    const folder = join(root, "plan-run");
    const snap = join(root, "snapshot");
    mkdirSync(folder);
    mkdirSync(snap);
    writeFileSync(join(folder, "00-request.md"), "## Request\nDo the demo.\n\n## Owner decisions\nNone.\n");
    writeFileSync(join(folder, "01-research.md"), "## Standards\nAGENTS.md:3 says tests first.\n");
    writeFileSync(join(folder, "plan.md"), plan);
    writeFileSync(join(snap, "plan.md"), plan);
    writeFileSync(join(snap, "files-read.md"), "# Files read\n\nProject: x\n");
    const budget = join(root, "budget.json");
    writeFileSync(budget, JSON.stringify({ version: 1, approvals: [{ model: "stub/m", rounds: 1, maxAttempts: 32, maxCreatePosts: 32, maxPromptPosts: 32 }] }));
    // the data root of A with the address and the password of B
    const route = join(root, "route.json");
    writeFileSync(route, JSON.stringify({ version: 1, server: new URL(B.terminal().base).origin, db: join(A.dir, "data", "opencode", "opencode.db") }));
    const before = [await sessionsOf(A), await sessionsOf(B)];
    const run = spawnSync(process.execPath, [SCRIPT, "start", folder, "--round", "1", "--snapshot", snap, "--checkout", A.ws, "--model", "stub/m", "--rounds", "1"], {
      encoding: "utf8", cwd: A.ws,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, OPENCODE_SESSION_ID: parent, APANA_WAVE_BUDGET_FILE: budget, APANA_WAVE_ROUTE_FILE: route, OPENCODE_SERVER_PASSWORD: B.terminal().env.OPENCODE_SERVER_PASSWORD },
    });
    assert.notEqual(run.status, 0, run.stdout);
    assert.deepEqual([await sessionsOf(A), await sessionsOf(B)], before, "no child was created on either server");
    assert.ok(!existsSync(join(folder, "wave.json")), "no wave record was written");
  });

  it("a finished reviewer child answers a second prompt", { timeout: 180000 }, async () => {
    const rt = await start({
      respond: ({ body, tools }) => {
        if (!tools.length) return { text: "title" };
        const users = (body.messages ?? []).filter((message) => message.role === "user").map(textOfMessage);
        if ((users.at(-1) ?? "").includes(PROBE_SECOND)) return { text: PROBE_VALID };
        return { text: users.some((text) => text.includes(PROBE_FIRST)) ? PROBE_REJECTED : "PARENT_TURN" };
      },
    });
    const host = `OpenCode ${version}`;

    // an idle parent first, as in the Advisor test: the later notices must find it idle and wake it
    const parent = await rt.session("Reviewer probe parent");
    const baseline = await rt.prompt(parent, PROBE_PARENT);
    assert.equal((await rt.api("POST", `/api/experimental/session/${parent}/wait`, {})).status, 204);
    const baselineFacts = await probeWait(rt, "harness: the parent baseline", () => storedFacts(rt, parent), ({ messages }) => terminalAfter(messages, baseline.id));
    assert.deepEqual(baselineFacts.messages.map(({ type }) => type), ["user", "assistant", "idle"], "harness: the baseline is one turn of the parent");
    assert.equal(baselineFacts.messages[2].outcome, "succeeded", "harness: the baseline turn did not succeed");
    assert.equal(rt.mainRequests().length, 1, "harness: one provider turn for the baseline");

    // the child, created with the body that `createChild` sends, through the authenticated client so that the parent receives its notices
    const child = await rt.session("Reviewer probe", { parentID: parent, agent: "general", model: { providerID: "stub", id: "m" } });
    const created = await storedFacts(rt, child);
    assert.equal(created.exists, true, "harness: the child is not in the database");
    assert.equal(created.parent, parent);
    assert.deepEqual(created.model, { providerID: "stub", id: "m" }, "the stored model of a child asked for without a variant");
    assert.equal(realpathSync(created.directory), realpathSync(rt.ws), "the stored directory of a child is the checkout, resolved");

    // prompt A: admitted, answered with the report that lacks its verdict line, ended by a successful terminal row
    const idA = newMessageID();
    assert.match(idA, MESSAGE_ID);
    const receiptA = await rt.prompt(child, PROBE_TEXT_A, { id: idA });
    assert.deepEqual([receiptA.id, receiptA.sessionID, receiptA.type, receiptA.payload?.text], [idA, child, "user", PROBE_TEXT_A], "the receipt of A");
    const factsA = await probeWait(rt, `${host}: the terminal row after prompt A`, () => storedFacts(rt, child), ({ messages }) => terminalAfter(messages, idA));
    assert.deepEqual(factsA.messages.map(({ type }) => type), ["user", "assistant", "idle"]);
    const [promptA, replyA, idleA] = factsA.messages;
    assert.deepEqual([promptA.id, promptA.sha256], [idA, sha256(PROBE_TEXT_A)], "A is promoted with its own digest");
    assert.deepEqual(factsA.inbox, [], "A left the inbox");
    assert.equal(replyA.finish, "stop");
    assert.equal(typeof replyA.completed, "number", "the reply of A is complete");
    assert.ok(!replyA.error, "the reply of A carries no error");
    assert.deepEqual(replyA.texts.map(({ text }) => text), [PROBE_REJECTED]);
    assert.equal(idleA.outcome, "succeeded", "the terminal row of A is a success");
    const rejected = judgeAttempt({ promptID: idA, briefSha256: sha256(PROBE_TEXT_A) }, PROBE_OBLIGATIONS, factsA, parent);
    assert.equal(rejected.state, "unusable", JSON.stringify(rejected));
    assert.equal(rejected.admitted, true);
    assert.equal(rejected.reason, "not a usable report: no verdict line for A:P1", "A is rejected only for its missing verdict, not for a transport or execution failure");
    assert.equal(rejected.text, PROBE_REJECTED);

    // the first notice and the parent settling before B: the boundary of the provider log and of the parent's history
    const settledA = await settleParent(rt, parent, `${host}: the parent settling after the notice of A`, (rows) => {
      const notice = freshNotice(rows, new Set(baselineFacts.messages.map(({ id }) => id)));
      return notice && terminalAfter(rows, notice.id);
    });
    const historyA = await messageHistory(rt, parent);
    assert.equal(historyA[0].id, baseline.id, "harness: order=asc starts with the oldest message");
    assert.deepEqual(historyA.map(({ id }) => id), settledA.rows.map(({ id }) => id), "harness: the API history and the stored rows of the parent differ");
    const noticeA = historyA.find((message) => noticeChild(message) === child);
    assert.ok(noticeA, `${host}: the parent history holds no completion notice of the child after A`);
    const mainA = rt.mainRequests();
    assert.equal(childTurns(mainA).length, 1, "one provider request for A");
    assert.deepEqual(conversationOf(childTurns(mainA)[0]), [["user", PROBE_TEXT_A]]);
    assert.equal(mainA.length, childTurns(mainA).length + parentTurns(mainA).length, "harness: a provider request belongs to neither the child nor the parent");
    assert.ok(parentTurns(mainA).some((request) => noticeFor(currentInput(request), child)), `${host}: no parent turn consumed the first notice`);
    const boundary = { n: rt.requests().at(-1).n, ids: new Set(historyA.map(({ id }) => id)), notice: noticeA };

    // prompt B on the same child, with another id and other text
    const idB = newMessageID();
    assert.match(idB, MESSAGE_ID);
    assert.notEqual(idB, idA);
    const receiptB = await rt.prompt(child, PROBE_TEXT_B, { id: idB });
    assert.deepEqual([receiptB.id, receiptB.sessionID, receiptB.type, receiptB.payload?.text], [idB, child, "user", PROBE_TEXT_B], "the receipt of B");
    const factsB = await probeWait(rt, `${host}: the terminal row after prompt B`, () => storedFacts(rt, child), ({ messages }) => terminalAfter(messages, idB));
    assert.deepEqual(factsB.messages.map(({ type }) => type), ["user", "assistant", "idle", "user", "assistant", "idle"], `${host}: the history of the child after B`);
    assert.deepEqual([factsB.messages[0].id, factsB.messages[3].id], [idA, idB]);
    assert.deepEqual(factsB.messages.slice(0, 3), factsA.messages, "the turn of A is untouched by B");
    assert.deepEqual(factsB.messages.filter(({ type }) => type === "idle").map(({ outcome }) => outcome), ["succeeded", "succeeded"]);
    assert.deepEqual(factsB.inbox, []);
    const accepted = judgeAttempt({ promptID: idB, briefSha256: sha256(PROBE_TEXT_B) }, PROBE_OBLIGATIONS, factsB, parent);
    assert.equal(accepted.state, "accepted", JSON.stringify(accepted));
    assert.equal(accepted.text, PROBE_VALID);
    assert.deepEqual(accepted.report.verdicts, { "A:P1": "holds" });

    // the request for B carries the original brief and the rejected answer as context
    const mainB = rt.mainRequests();
    assert.equal(childTurns(mainB).length, 2, "one provider request for each prompt of the child");
    assert.deepEqual(conversationOf(childTurns(mainB)[1]), [["user", PROBE_TEXT_A], ["assistant", PROBE_REJECTED], ["user", PROBE_TEXT_B]], `${host}: the request for B`);

    // the completion of B: a distinct notice for the same child beyond the boundary, a parent turn that consumes it, a successful terminal row after it
    const settledB = await settleParent(rt, parent, `${host}: the parent settling after the notice of B`, (rows) => {
      const notice = freshNotice(rows, boundary.ids);
      return notice && terminalAfter(rows, notice.id);
    });
    const historyB = await messageHistory(rt, parent);
    assert.deepEqual(historyB.slice(0, historyA.length).map(({ id }) => id), historyA.map(({ id }) => id), "the history before the boundary is unchanged");
    assert.deepEqual(historyB.map(({ id }) => id), settledB.rows.map(({ id }) => id), "harness: the API history and the stored rows of the parent differ");
    const noticeB = historyB.filter(({ id }) => !boundary.ids.has(id)).find((message) => noticeChild(message) === child);
    assert.ok(noticeB, `${host}: no completion notice of the child after B`);
    assert.notEqual(noticeB.id, boundary.notice.id, "the notice of B is not the notice of A");
    assert.ok(noticeB.time.created > boundary.notice.time.created, "the notice of B was created after the notice of A");
    const parentAfter = parentTurns(rt.mainRequests().filter((request) => request.n > boundary.n));
    const woke = parentAfter.find((request) => noticeFor(currentInput(request), child));
    assert.ok(woke, `${host}: no parent provider turn beyond the boundary has the child's notice as its current input (turns beyond it: ${parentAfter.length})`);
    assert.ok(woke.n > childTurns(mainB)[1].n, "the parent turn came after the request for B");
    const terminal = terminalAfter(settledB.rows, noticeB.id);
    assert.equal(terminal?.outcome, "succeeded", `${host}: the parent has no successful terminal row after the notice of B`);
    assert.ok(settledB.rows.findIndex(({ id }) => id === terminal.id) > settledB.rows.findIndex(({ id }) => id === noticeB.id));
  });

  // The repair branch of the retry (the host passed the probe above): a lens whose complete reply fails only the report check gets one more prompt on the same
  // child, no new session. `start` and `collect` are the real command lines against one runtime; the publication and the checker follow the round to its end.
  it("wave retry publication: a report without a verdict line is repaired by its own child, then collected, published and checked", { timeout: 280000 }, async () => {
    const root = realpathSync(tempDir("apana-wave-retry-"));
    const rt = await start({
      dir: join(root, "rt"),
      respond: ({ body, tools }) => {
        if (!tools.length) return { text: "title" };
        const conversation = conversationOf({ body });
        const brief = conversation.find(([role, text]) => role === "user" && text.includes(SUBAGENT_MARK))?.[1];
        if (!brief) return { text: "PARENT_TURN" };
        const lens = /^## Your lens: ([^:\s]+):/m.exec(brief)?.[1];
        if (lens !== RETRY_LENS) return { text: holdsReport(/^Your obligation ids: (.+)\.$/m.exec(brief)[1].split(", ")) };
        // the selected lens answers its brief with the report that lacks the verdict line, and whatever is asked after that report is given back to it as context
        return { text: conversation.some(([role, text]) => role === "assistant" && text === RETRY_REJECTED) ? RETRY_VALID : RETRY_REJECTED };
      },
    });
    const host = `OpenCode ${version}`;
    const { binary, base, env } = rt.terminal();
    const { parent } = await idleParent(rt, "Wave retry parent");

    // the plan folder, the operator's budget and the route file of this server and its own database, as the parent's shell would have them
    const folder = join(root, "plan-run");
    const snapshot = join(root, "snapshot");
    mkdirSync(folder);
    for (const [name, text] of Object.entries(WAVE_SOURCES)) writeFileSync(join(folder, name), text.replaceAll("{{SESSION}}", parent));
    const budget = join(root, "budget.json");
    const route = join(root, "route.json");
    writeFileSync(budget, JSON.stringify({ version: 1, approvals: [{ model: "stub/m", rounds: 1, maxAttempts: 32, maxCreatePosts: 32, maxPromptPosts: 32 }] }));
    writeFileSync(route, JSON.stringify({ version: 1, server: new URL(base).origin, db: join(rt.dir, "data", "opencode", "opencode.db") }));
    const cli = { ...env, OPENCODE_SESSION_ID: parent, APANA_WAVE_BUDGET_FILE: budget, APANA_WAVE_ROUTE_FILE: route };
    const script = (file, args) => runScript(file, args, { env: cli, cwd: rt.ws });
    const wave = (command, ...rest) => script(REVIEW_WAVE, [command, folder, "--round", "1", ...rest]);
    const SNAPSHOT = ["--snapshot", snapshot];
    const START = [...SNAPSHOT, "--checkout", rt.ws, "--rounds", "1", "--model", "stub/m", "--opencode", binary];
    const ledgerOf = () => JSON.parse(readFileSync(join(folder, "wave.json"), "utf8"));
    const attemptsOf = (ledger, lens) => ledger.waves["1"].lenses[lens].attempts;
    const saved = await script(CHECK_PLAN, [folder, "snapshot", "--out", snapshot]);
    assert.equal(saved.status, 0, `${saved.stdout}${saved.stderr}`);
    assert.equal(WAVE_SOURCES["plan.md"].split(RETRY_OLD).length, 2, "harness: the old text of the refinement is in the plan exactly once");

    // the wave: four reviewers; every original prompt has its terminal row before the first full collect (a pending exit 4 right after admission is not a host failure)
    const started = await wave("start", ...START);
    assert.equal(started.status, 0, `${started.stdout}${started.stderr}`);
    const startSummary = jsonLines(started.stdout).find((line) => line.summary);
    assert.deepEqual([startSummary.lenses, startSummary.started, startSummary.complete], [4, 4, true], started.stdout);
    const ledgerStarted = ledgerOf();
    const required = ledgerStarted.waves["1"].required;
    assert.deepEqual(required, ["P1", "V", "N", "O"]);
    const originals = required.map((lens) => {
      assert.equal(attemptsOf(ledgerStarted, lens).length, 1, `one attempt for ${lens}`);
      return { lens, ...attemptsOf(ledgerStarted, lens)[0] };
    });
    const original = originals.find(({ lens }) => lens === RETRY_LENS);
    const originalFacts = await probeWait(rt, `${host}: the terminal rows of the four original prompts`, () => Promise.all(originals.map(({ sessionID }) => storedFacts(rt, sessionID))),
      (all) => all.every(({ messages }, i) => terminalAfter(messages, originals[i].promptID)));
    for (const [i, facts] of originalFacts.entries()) {
      assert.deepEqual(facts.messages.map(({ type }) => type), ["user", "assistant", "idle"], `the history of ${originals[i].lens}`);
      assert.deepEqual([facts.messages[0].id, facts.messages[0].sha256, facts.messages[2].outcome], [originals[i].promptID, originals[i].briefSha256, "succeeded"], `the first turn of ${originals[i].lens}`);
    }
    const collected = await wave("collect", ...SNAPSHOT);
    assert.equal(collected.status, 3, `${host}: the first full collect\n${collected.stdout}${collected.stderr}`);
    const collectedLines = jsonLines(collected.stdout);
    const collectedSummary = collectedLines.find((line) => line.summary);
    assert.deepEqual([collectedSummary.accepted, collectedSummary.unusable, collectedSummary.pending, collectedSummary.uncertain, collectedSummary.failed, collectedSummary.mismatch, collectedSummary.notStarted, collectedSummary.complete],
      [["V", "N", "O"], [RETRY_LENS], [], [], [], [], [], false], collected.stdout);
    assert.equal(collectedLines.find(({ lens }) => lens === RETRY_LENS).reason, "not a usable report: no verdict line for A:P1, B:P1");
    const ledgerCollected = ledgerOf();
    const [rejected] = attemptsOf(ledgerCollected, RETRY_LENS);
    assert.deepEqual([rejected.outcome, rejected.error, rejected.candidateSha256], ["unusable", "not a usable report: no verdict line for A:P1, B:P1", sha256(RETRY_REJECTED)]);

    // before the repair: all four original completions reached the parent and it settled after them, so none can stand in for the wakeup of the repair
    const settledOriginal = await settleParent(rt, parent, `${host}: the parent settling after the notices of the four original reviewers`, (rows) => {
      const notices = rows.filter(({ type }) => type === "synthetic");
      return notices.length >= originals.length && terminalAfter(rows, notices.at(-1).id)?.id === rows.at(-1).id;
    });
    const historyOriginal = await messageHistory(rt, parent);
    assert.deepEqual(historyOriginal.map(({ id }) => id), settledOriginal.rows.map(({ id }) => id), "harness: the API history and the stored rows of the parent differ");
    const noticesOriginal = originals.map(({ lens, sessionID }) => {
      const notice = historyOriginal.find((message) => noticeChild(message) === sessionID);
      assert.ok(notice, `${host}: the parent history holds no completion notice of the original reviewer ${lens}`);
      return notice;
    });
    assert.equal(new Set(noticesOriginal.map(({ id }) => id)).size, originals.length, "one distinct notice for each original reviewer");
    const originalNotice = noticesOriginal[required.indexOf(RETRY_LENS)];
    const boundary = { n: rt.requests().at(-1).n, ids: new Set(historyOriginal.map(({ id }) => id)) };
    const mainOriginal = rt.mainRequests();
    assert.equal(reviewerTurns(mainOriginal).length, originals.length, "one provider request for each original prompt");
    assert.equal(mainOriginal.length, originals.length + parentTurns(mainOriginal).length, "harness: a provider request belongs to neither a reviewer nor the parent");

    // the retry: its result, the reserved ids, the counters and the child inventory of the database are read before anything waits for a notification
    const childrenBefore = await childSet(rt, parent);
    assert.deepEqual(childrenBefore, originals.map(({ sessionID }) => sessionID).sort(), "harness: the four reviewers are the only children of the parent");
    const retried = await wave("start", ...START, "--only", RETRY_LENS);
    const retriedLines = jsonLines(retried.stdout);
    const childrenAfter = await childSet(rt, parent);
    const ledgerRetried = ledgerOf();
    assert.equal(retried.status, 0, `${host}: the retry start\n${retried.stdout}${retried.stderr}`);
    const retryLine = retriedLines.find((line) => line.lens === RETRY_LENS);
    assert.ok(retryLine?.ok, retried.stdout);
    assert.deepEqual(childrenAfter, childrenBefore, `a repair adds no child session to the parent: the retry added ${childrenAfter.filter((id) => !childrenBefore.includes(id)).join(", ")} (its line: ${JSON.stringify(retryLine)})`);
    const retriedAttempts = attemptsOf(ledgerRetried, RETRY_LENS);
    assert.equal(retriedAttempts.length, 2, "the retry is the second attempt of the lens");
    const [source, repair] = retriedAttempts;
    assert.deepEqual([source.sessionID, source.promptID, source.outcome, source.error, source.candidateSha256], [original.sessionID, original.promptID, "unusable", rejected.error, rejected.candidateSha256], "the source attempt keeps its ids, its outcome, its reason and its candidate");
    assert.equal(repair.sessionID, original.sessionID, "the repair goes to the same child");
    assert.match(repair.promptID, MESSAGE_ID);
    assert.notEqual(repair.promptID, original.promptID, "the repair is a new prompt");
    assert.deepEqual([repair.n, repair.repairOf, repair.title, repair.create, repair.prompt, repair.createSends, repair.promptSends], [2, 1, original.title, "ok", "ok", 0, 1], "the record of the repair");
    assert.notEqual(repair.briefSha256, original.briefSha256, "the repair text is not the original brief");
    assert.deepEqual([retryLine.sessionID, retryLine.attempt, retryLine.sha256], [original.sessionID, 2, repair.briefSha256], "the line that start printed");
    assert.deepEqual({ attempts: ledgerRetried.used.attempts - ledgerCollected.used.attempts, createPosts: ledgerRetried.used.createPosts - ledgerCollected.used.createPosts, promptPosts: ledgerRetried.used.promptPosts - ledgerCollected.used.promptPosts },
      { attempts: 1, createPosts: 0, promptPosts: 1 }, "a repair is one attempt and one prompt and no create");
    for (const lens of required.filter((id) => id !== RETRY_LENS)) assert.deepEqual(attemptsOf(ledgerRetried, lens), attemptsOf(ledgerCollected, lens), `${lens} is not restarted`);

    // the repair prompt in the child: the stored turns, then the request that the provider received
    const repairFacts = await probeWait(rt, `${host}: the terminal row after the repair prompt`, () => storedFacts(rt, original.sessionID), ({ messages }) => terminalAfter(messages, repair.promptID));
    assert.deepEqual(repairFacts.messages.map(({ type }) => type), ["user", "assistant", "idle", "user", "assistant", "idle"], `${host}: the history of the repaired child`);
    assert.deepEqual([repairFacts.messages[0].id, repairFacts.messages[3].id, repairFacts.messages[3].sha256], [original.promptID, repair.promptID, repair.briefSha256], "the stored prompts are the reserved ones");
    assert.deepEqual(repairFacts.messages.slice(0, 3), originalFacts[required.indexOf(RETRY_LENS)].messages, "the first turn is untouched by the repair");
    assert.deepEqual(repairFacts.messages.filter(({ type }) => type === "idle").map(({ outcome }) => outcome), ["succeeded", "succeeded"]);
    assert.deepEqual(repairFacts.messages[4].texts.map(({ text }) => text), [RETRY_VALID], "the reply to the repair is the corrected report");
    assert.deepEqual(repairFacts.inbox, []);
    for (const { lens, sessionID } of originals.filter(({ lens }) => lens !== RETRY_LENS)) assert.equal((await storedFacts(rt, sessionID)).messages.length, 3, `${lens} got no second prompt`);
    const mainRepair = rt.mainRequests();
    assert.equal(reviewerTurns(mainRepair).length, originals.length + 1, "one more provider request, the one for the repair");
    const [turnFirst, turnRepair] = reviewerTurns(mainRepair, RETRY_LENS);
    assert.equal(reviewerTurns(mainRepair, RETRY_LENS).length, 2);
    const asked = conversationOf(turnRepair);
    assert.deepEqual(asked.map(([role]) => role), ["user", "assistant", "user"], `${host}: the request for the repair`);
    assert.deepEqual(conversationOf(turnFirst), [asked[0]], "the repair request starts with the original brief");
    assert.equal(sha256(asked[0][1]), original.briefSha256);
    assert.equal(asked[1][1], RETRY_REJECTED, "the rejected report is context of the repair");
    assert.equal(sha256(asked[2][1]), repair.briefSha256, "the last message is the repair text that the ledger reserved");
    assert.ok(asked[2][1].includes("no verdict line for A:P1, B:P1"), "the repair text names what was wrong");

    // the completion of the repair: its own notice, for the same child, beyond the boundary; a parent turn that has it as its current input; a successful terminal row after it
    const settledRepair = await settleParent(rt, parent, `${host}: the parent settling after the notice of the repair`, (rows) => {
      const notice = freshNotice(rows, boundary.ids);
      return notice && terminalAfter(rows, notice.id);
    });
    const historyRepair = await messageHistory(rt, parent);
    assert.deepEqual(historyRepair.slice(0, historyOriginal.length).map(({ id }) => id), historyOriginal.map(({ id }) => id), "the history before the boundary is unchanged");
    assert.deepEqual(historyRepair.map(({ id }) => id), settledRepair.rows.map(({ id }) => id), "harness: the API history and the stored rows of the parent differ");
    const noticesRepair = historyRepair.filter(({ id, type }) => !boundary.ids.has(id) && type === "synthetic");
    assert.deepEqual(noticesRepair.map(noticeChild), [original.sessionID], `${host}: the notices beyond the boundary are one, the repaired child's`);
    const [repairNotice] = noticesRepair;
    assert.notEqual(repairNotice.id, originalNotice.id, "the notice of the repair is not the notice of the first execution");
    assert.ok(repairNotice.time.created > originalNotice.time.created, "the notice of the repair was created after the first one");
    const parentAfter = parentTurns(rt.mainRequests().filter((request) => request.n > boundary.n));
    const woke = parentAfter.find((request) => noticeFor(currentInput(request), original.sessionID));
    assert.ok(woke, `${host}: no parent provider turn beyond the boundary has the repaired child's notice as its current input (turns beyond it: ${parentAfter.length})`);
    assert.ok(woke.n > turnRepair.n, "the parent turn came after the request for the repair");
    const terminalRepair = terminalAfter(settledRepair.rows, repairNotice.id);
    assert.equal(terminalRepair?.outcome, "succeeded", `${host}: the parent has no successful terminal row after the notice of the repair`);

    // the second full collect reads the repair from the history: the same session, another prompt, the reply to the repair byte for byte
    const recollected = await wave("collect", ...SNAPSHOT);
    assert.equal(recollected.status, 0, `${recollected.stdout}${recollected.stderr}`);
    const recollectedLines = jsonLines(recollected.stdout);
    const recollectedSummary = recollectedLines.find((line) => line.summary);
    assert.deepEqual([recollectedSummary.accepted, recollectedSummary.unusable, recollectedSummary.complete], [required, [], true], recollected.stdout);
    const acceptedLine = recollectedLines.find(({ lens }) => lens === RETRY_LENS);
    assert.deepEqual([acceptedLine.state, acceptedLine.cached, acceptedLine.sessionID, acceptedLine.attempt, acceptedLine.edits, acceptedLine.sha256], ["accepted", undefined, original.sessionID, 2, 1, sha256(RETRY_VALID)]);
    assert.deepEqual(readFileSync(join(snapshot, "reports", `${RETRY_LENS}.md`)), Buffer.from(RETRY_VALID), "the saved report is the reply to the repair");
    const acceptedAttempts = attemptsOf(ledgerOf(), RETRY_LENS);
    assert.deepEqual([acceptedAttempts.length, acceptedAttempts[0].outcome, acceptedAttempts[1].outcome, acceptedAttempts[1].sessionID, acceptedAttempts[1].promptID, acceptedAttempts[1].reportSha256],
      [2, "unusable", "accepted", original.sessionID, repair.promptID, sha256(RETRY_VALID)]);
    assert.equal(reviewerTurns(rt.mainRequests()).length, originals.length + 1, "the second collect asked the model for nothing");

    // the publication: the preview, a decision bound to it, the decision, the retained identity and the checker
    const previewed = await wave("apply", ...SNAPSHOT, "--dry-run");
    assert.equal(previewed.status, 0, `${previewed.stdout}${previewed.stderr}`);
    const [preview] = jsonLines(previewed.stdout);
    assert.deepEqual([preview.preview, preview.complete, preview.missing, preview.applied, preview.refused, preview.deferred], [true, true, [], [{ id: "P1/e1", label: "refinement", depends: [] }], [], []], previewed.stdout);
    assert.equal(preview.reports.find(({ lens }) => lens === RETRY_LENS).sha256, sha256(RETRY_VALID), "the preview binds the report of the repair");
    const decision = join(root, "decision.json");
    writeFileSync(decision, JSON.stringify({ preview: preview.digest, skip: [], select: [] }));
    const applied = await wave("apply", ...SNAPSHOT, "--decision", decision);
    assert.equal(applied.status, 0, `${applied.stdout}${applied.stderr}`);
    const published = jsonLines(applied.stdout).find((line) => line.published);
    assert.deepEqual(published.applied, [{ id: "P1/e1", label: "refinement" }], "the refinement is applied once, under its lens-qualified id");
    const plan = readFileSync(join(folder, "plan.md"));
    assert.equal(plan.toString("utf8"), WAVE_SOURCES["plan.md"].replace(RETRY_OLD, RETRY_NEW), "the plan holds the refinement and nothing else changed");
    assert.equal(sha256(plan), published.planSha256);
    const { record } = parseRound(readFileSync(join(folder, "04-review-round-1.md"), "utf8"));
    assert.ok(record, "the round file is a wave record");
    const retained = record.reports.find(({ lens }) => lens === RETRY_LENS);
    assert.deepEqual([retained.attempt, retained.sessionID, retained.promptID, retained.sha256, retained.path], [2, original.sessionID, repair.promptID, sha256(RETRY_VALID), "wave/round-1/reports/P1.md"], "the record keeps the identity of the accepted prompt");
    assert.deepEqual(record.applied.map(({ id, lens, label, old, new: replacement }) => ({ id, lens, label, old, new: replacement })), [{ id: "P1/e1", lens: RETRY_LENS, label: "refinement", old: RETRY_OLD, new: RETRY_NEW }]);
    assert.equal(record.planSha256, sha256(plan));
    assert.deepEqual(readFileSync(join(folder, "wave", "round-1", "reports", `${RETRY_LENS}.md`)), Buffer.from(RETRY_VALID), "the retained report is the reply to the repair");
    const checked = await script(CHECK_PLAN, [folder, "review", "--round", "1", "--mode", "wave"]);
    assert.equal(checked.status, 0, `${checked.stdout}${checked.stderr}`);
    assert.match(checked.stdout, /OK: step review/);
    assert.doesNotMatch(checked.stdout, /^warning:/m);
  });
});

describe("the plugin as an installed package", { skip: reason, timeout: 300000 }, () => {
  it("works from an extracted npm pack, not only from the checkout", { timeout: 180000 }, async () => {
    const out = tempDir("apana-pack-");
    const pack = spawnSync("npm", ["pack", "--silent", "--pack-destination", out], { cwd: ROOT, encoding: "utf8" });
    assert.equal(pack.status, 0, pack.stderr);
    const tarball = join(out, pack.stdout.trim().split("\n").at(-1));
    const unpacked = join(out, "unpacked");
    mkdirSync(unpacked);
    assert.equal(spawnSync("tar", ["-xzf", tarball, "-C", unpacked], { encoding: "utf8" }).status, 0);
    const plugin = join(unpacked, "package");
    const rt = await start({ plugin });
    const ids = (await rt.skills()).map((s) => s.id);
    for (const id of OPENCODE_SKILLS) assert.ok(ids.includes(id), id);
    const variant = (await rt.skills()).find((s) => s.id === "variant-check");
    const real = realpathSync(plugin);
    assert.ok(realpathSync(variant.path).startsWith(real), `the skill is the packaged one: ${variant.path}`);
    assert.ok(variant.content.includes(`${real}/skills/variant-check/scripts/variants.mjs`) || variant.content.includes(`${plugin}/skills/variant-check/scripts/variants.mjs`), "its commands point into the package");
    assert.ok(!/\[apana\]|\[logic-test-debug\]/.test(rt.log()));

    // harness-loop from the package: registered with its command, explicit-only, its text names the script inside the package, the NOTICE of its adapted texts ships, and `estimate` runs from there
    const loopSkill = (await rt.skills()).find((s) => s.id === "harness-loop");
    assert.ok(loopSkill, "harness-loop is registered");
    assert.equal(loopSkill.autoinvoke, false, "harness-loop is explicit-only");
    assert.ok(realpathSync(loopSkill.path).startsWith(real), `the skill is the packaged one: ${loopSkill.path}`);
    assert.ok((await rt.commands()).some((c) => c.name === "apana:harness-loop"), "the command apana:harness-loop");
    const script = [`${real}/skills/harness-loop/scripts/loop.mjs`, `${plugin}/skills/harness-loop/scripts/loop.mjs`].find((path) => loopSkill.content.includes(`node ${path} estimate`));
    assert.ok(script, "its text names the script inside the package");
    assert.ok(!loopSkill.content.includes("${CLAUDE_SKILL_DIR}"));
    for (const file of ["NOTICE", "scripts/loop.mjs", "scripts/lib/prompts.mjs"]) assert.ok(existsSync(join(plugin, "skills", "harness-loop", file)), `${file} is in the package`);
    assert.match(readFileSync(join(plugin, "skills", "harness-loop", "NOTICE"), "utf8"), /Apache License, Version 2\.0/);
    const unrelated = realpathSync(tempDir("apana-hl-cwd-"));
    const estimate = spawnSync(process.execPath, [script, "estimate", "--k", "2"], { cwd: unrelated, encoding: "utf8", timeout: 30000 });
    assert.equal(estimate.status, 0, estimate.stderr);
    for (const line of ["rollouts 8 (calculated)", "improver 6 (calculated)", "selector 1 (calculated)", "reflector 1 (calculated)", "sessions 16 (calculated)", "cost: not estimated", "this command made no request and started no session"]) assert.ok(estimate.stdout.includes(line), `${line}\n${estimate.stdout}`);
    assert.deepEqual(readdirSync(unrelated), [], "estimate wrote nothing into its working directory");
    // the command, with the settings line the skill reads: the text and the skill reach the model, and the skill is not among the ones the model is offered
    const session = await rt.session();
    const settings = "[harness-loop settings] executor=stub/m improver=stub/m#high selector=stub/m k=2";
    assert.equal((await rt.command(session, "apana:harness-loop", `${settings}\nworkspace /w, task /t.md`)).status, 204);
    await settle(rt, 1);
    const [request] = rt.mainRequests();
    const user = textOfRole(request, "user");
    assert.ok(user.includes(`/apana:harness-loop ${settings}\nworkspace /w, task /t.md`), user.slice(-300));
    assert.ok(user.includes("OpenCode adapter. The tool names") && user.includes(`node ${script} estimate`), "the skill's adapted text came with the message");
    const system = textOfRole(request, "system");
    assert.ok(system.includes("<id>variant-check</id>"), "the skill list is in the system text");
    assert.ok(!system.includes("<id>harness-loop</id>") && !system.includes("harness-loop"), "harness-loop is not advertised to the model");
  });
});

// ---- harness-loop: its session client (skills/harness-loop/scripts/lib/oc.mjs) against the real server, before anything is built on what it assumes ----
// Unlike the suites above these cases do not follow the version gate: the host is certified by the API it offers and by what it does here, so with
// APANA_OPENCODE_RUNTIME=1 a host without the binary or with another behaviour fails them, and only the missing opt-in skips them (which proves nothing).
// The client runs in a child process (support/stage-client.mjs): the stand-in provider is served by this test's event loop, which a synchronous client would block.
const STAGE_CLIENT = join(ROOT, "private", "opencode", "test", "support", "stage-client.mjs");
const newSessionID = () => newMessageID().replace(/^msg_/, "ses_");
// a stage's rule list: deny everything, then allow what its role needs; the server evaluates the last matching rule and puts these after its own agent's rules
const HL_DENY = { action: "*", resource: "*", effect: "deny" };
const hlAllow = (action, resource = "*") => ({ action, resource, effect: "allow" });
const HL_ROLLOUT = [HL_DENY, hlAllow("read"), hlAllow("glob"), hlAllow("grep"), hlAllow("edit"), hlAllow("skill", "hl-skill")];
const HL_IMPROVER = [HL_DENY, hlAllow("read"), hlAllow("edit", "context/harness/*")];
const HL_READ_ONLY = [HL_DENY, hlAllow("read")];

/** The stand-in: a prompt that holds `TOOL:{ "name", "args" }` gets that one tool call, and text once its result is in; any other prompt gets a plain reply. */
const hlRespond = ({ body, tools }) => {
  if (!tools.length) return { text: "title" };
  const messages = body.messages ?? [];
  const at = messages.findLastIndex((message) => message.role === "user");
  const asked = /TOOL:(\{.*\})/s.exec(textOfMessage(messages[at]))?.[1];
  if (!asked) return { text: "STAGE_REPLY" };
  return messages.slice(at + 1).some((message) => message.role === "tool") ? { text: "TOOL_DONE" } : { tool: JSON.parse(asked) };
};
const startHarness = async (options = {}) => {
  const rt = await startRuntime({ dir: join(realpathSync(tempDir("apana-hl-")), "run"), respond: hlRespond, ...options });
  open.push(rt);
  return rt;
};
/** A folder that is not a git repository, with the three things a stage reads from it: AGENTS.md, a skill and an evidence file. */
function hlFolder(root, name, marker) {
  const dir = join(root, name);
  mkdirSync(join(dir, ".opencode", "skills", "hl-skill"), { recursive: true });
  mkdirSync(join(dir, "context", "harness"), { recursive: true });
  writeFileSync(join(dir, "AGENTS.md"), `# Folder ${name}\nAGENTS_MARKER_${marker}\n`);
  writeFileSync(join(dir, ".opencode", "skills", "hl-skill", "SKILL.md"), `---\nname: hl-skill\ndescription: SKILL_DESC_MARKER_${marker} use it only when asked\n---\nSKILL_BODY_MARKER_${marker}\n`);
  writeFileSync(join(dir, "context", "evidence.txt"), `EVIDENCE_${marker}\n`);
  writeFileSync(join(dir, "sentinel.txt"), `SENTINEL_${marker}\n`);
  assert.ok(!existsSync(join(dir, ".git")));
  return dir;
}
const hlSpec = (directory, { id = newSessionID(), title, permissions, prompts, ...rest }) => ({
  stage: { id, agent: "build", title, model: "stub/m#high", directory, permissions },
  prompts: prompts.map((text) => ({ id: newMessageID(), text })),
  ...rest,
});
const toolPrompt = (label, name, args) => `${label} TOOL:${JSON.stringify({ name, args })}`;
/** Runs the stage client as an asynchronous child with the binary, the server and the whole environment of `rt.terminal()`; `program` and `env` let a test put a wrapper in front of the binary. */
async function hlStage(rt, spec, { program, env } = {}) {
  const { binary, base, env: terminal } = rt.terminal();
  const file = join(rt.dir, `spec-${spec.stage.id}-${spec.mode ?? "run"}.json`);
  writeFileSync(file, JSON.stringify({ program: program ?? binary, server: base, deadlineMs: 120_000, ...spec }));
  const { stdout } = await promisify(execFile)(process.execPath, [STAGE_CLIENT, file], { env: { ...terminal, ...env }, timeout: 180_000, maxBuffer: 1 << 26 });
  return JSON.parse(stdout.trim().split("\n").at(-1));
}
/** The tool items of a session as the server stores them, read by the test itself and not through the client under test. */
async function hlTools(rt, sessionID) {
  const history = (await rt.api("GET", `/api/session/${sessionID}/message?order=asc&limit=200`)).json.data;
  return history
    .flatMap((message) => (message.type === "assistant" ? message.content.filter((item) => item.type === "tool") : []))
    .map(({ name, state }) => ({ name, status: state.status, result: state.error?.message ?? (state.content ?? []).map((part) => part.text ?? "").join("") }));
}
const hlRequestsOf = (rt, label) => rt.mainRequests().filter((request) => textOfRole(request, "user").includes(label));
const hlPending = async (rt, sessionID) => (await rt.api("GET", `/api/session/${sessionID}/permission`)).json.data;

// ---- harness-loop: the whole loop (skills/harness-loop/scripts/loop.mjs) against the real server and the stand-in provider ----
const LOOP = join(ROOT, "skills", "harness-loop", "scripts", "loop.mjs");
/** The markers that tell which harness a request carries: the owner's own, one per proposal and one per composed final. */
const WORKSPACE_LINE = "WORKSPACE_HARNESS_LINE the owner's own rule";
const PROPOSAL_NAMES = ["inv1", "dom1", "inv2", "dom2"];
const proposalMarker = (name) => `PROPOSAL_MARKER_${name.toUpperCase()}`;
const composedMarker = (name) => `COMPOSED_MARKER_${name.toUpperCase()}`;
const ALL_MARKERS = [...PROPOSAL_NAMES.map(proposalMarker), ...["agg1", "agg2"].map(composedMarker)];
const SKILL_BODY = "SKILL_BODY_MARKER_DEMO";
/** The neutral deliverable of each rollout: a word that is nobody's name, and not the marker of any harness. */
const RESULT_WORD = { base1: "alpha", base2: "bravo", "cand-inv1": "charlie", "cand-dom1": "delta", "cand-inv2": "echo", "cand-dom2": "foxtrot", final1: "golf", final2: "hotel" };
const STAGE_ORDER = ["base1", "base2", "inv1", "dom1", "inv2", "dom2", "cand-inv1", "cand-dom1", "cand-inv2", "cand-dom2", "agg1", "agg2", "final1", "final2", "selector", "reflector"];

/** Who is asking: the role from the header of the last user message, the stage from the folder the server shows the model, and how many tool results it already holds (the step). */
function hlWho(body) {
  const messages = body.messages ?? [];
  const at = messages.findLastIndex((message) => message.role === "user");
  const prompt = at < 0 ? "" : textOfMessage(messages[at]);
  const system = textOfRole({ body }, "system");
  const results = messages.slice(at + 1).filter((message) => message.role === "tool").map(textOfMessage);
  const role = Object.entries(HEADERS).find(([, header]) => prompt.startsWith(header))?.[0] ?? "rollout";
  const folder = /\/stages\/([a-z0-9-]+)/.exec(system)?.[1] ?? (/\/hl-[0-9a-f]{12}\/work/.test(system) ? "selector" : "unknown");
  return { role, folder, prompt, system, results, step: results.length };
}
const readCall = (path) => ({ tool: { name: "read", args: { path } } });
const writeCall = (path, content) => ({ tool: { name: "write", args: { path, content } } });
/** The stand-in of one whole run: every stage reads its evidence, a proposer or a composer writes its marker to context/harness/AGENTS.md, a rollout loads the skill and writes out.txt, the selector chooses A, the reflector gives a verdict for each edit it read. */
function hlLoopRespond(calls) {
  return ({ body, tools }) => {
    if (!tools.length) return { text: "title" };
    const { role, folder, prompt, results, step } = hlWho(body);
    calls.push({ role, folder, step });
    if (role === "inv" || role === "dom") {
      const name = `${role}${/candidate (\d+) of/.exec(prompt)?.[1] ?? 1}`;
      if (step === 0) return readCall("context/base/base1.md");
      if (step === 1) return writeCall("context/harness/AGENTS.md", `${proposalMarker(name)} keep every reply short\n`);
      return { text: `<notes>${proposalMarker(name)} added after reading the first base run</notes>` };
    }
    if (role === "composer") {
      const name = `agg${/this is number (\d+)/.exec(prompt)?.[1] ?? 1}`;
      if (step === 0) return readCall("context/candidates/inv1/harness.diff");
      if (step === 1) return writeCall("context/harness/AGENTS.md", `${composedMarker(name)} merge what the runs support\n`);
      return { text: `<notes>kept -> ${proposalMarker("inv1")} -> read in the first candidate's diff</notes>` };
    }
    if (role === "selector") {
      if (step < 2) return readCall(`context/candidates/${["A", "B"][step]}.md`);
      return { text: "<why>\nA is complete and in the requested form.\n</why>\n\n```choice\nA\n```" };
    }
    if (role === "reflector") {
      if (step === 0) return readCall("context/edits.md");
      const ids = [...new Set([...results[0].matchAll(/## (e\d+)\b/g)].map((match) => match[1]))];
      const rows = ids.map((id, i) => `edit: ${id}\ncomponent: AGENTS.md\ncandidates: ${PROPOSAL_NAMES[i % 4]}\nchange: replaced the file\nobserved: the run after it differed\nverdict: ${VERDICTS[i % VERDICTS.length]}\n`);
      return { text: `<edits>\n${rows.join("\n")}</edits>\n\n<experience>\ncue: a task whose deliverable is one small file\nlesson: keep AGENTS.md short and say so in its first line\nevidence: ${ids.join(", ")}\nconfidence: low, one run\n</experience>` };
    }
    const word = RESULT_WORD[folder];
    if (step === 0) return { tool: { name: "skill", args: { id: "demo-skill" } } };
    if (step === 1) return writeCall("out.txt", `The report is ready: ${word}\n`);
    return { text: `Done: ${word}` };
  };
}
/** `loop.mjs <args>` as an asynchronous child with the binary, server and environment of `rt.terminal()`: the parent keeps serving the stand-in provider. */
function hlLoop(rt, args) {
  const { binary, env } = rt.terminal();
  return new Promise((resolve) => {
    execFile(process.execPath, [LOOP, ...args], { env: { ...env, APANA_OPENCODE: binary }, cwd: rt.dir, timeout: 540_000, maxBuffer: 1 << 26 }, (error, stdout, stderr) => resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr }));
  });
}
/** Every file under `dir` with its mode and the sha256 of its bytes, to compare a folder with itself later. */
const treeOf = (dir) =>
  Object.fromEntries(
    readdirSync(dir, { recursive: true })
      .map(String)
      .sort()
      .map((path) => {
        const stat = statSync(join(dir, path));
        return [path, stat.isDirectory() ? "dir" : `${stat.mode & 0o777} ${createHash("sha256").update(readFileSync(join(dir, path))).digest("hex")}`];
      }),
  );
/** A workspace with the owner's harness (AGENTS.md and one skill) and a task file beside it. */
function hlWorkspace(root) {
  const workspace = join(root, "workspace");
  mkdirSync(join(workspace, ".opencode", "skills", "demo-skill"), { recursive: true });
  writeFileSync(join(workspace, "AGENTS.md"), `# The owner's harness\n${WORKSPACE_LINE}\n`);
  writeFileSync(join(workspace, ".opencode", "skills", "demo-skill", "SKILL.md"), `---\nname: demo-skill\ndescription: a demo skill that a rollout may load\n---\n${SKILL_BODY}\n`);
  writeFileSync(join(workspace, "notes.txt"), "a file of the task material\n");
  const task = join(root, "task.md");
  writeFileSync(task, "Write the report into out.txt and say what you did.\n");
  return { workspace, task };
}

describe("harness-loop: its session client on a real OpenCode", { skip: process.env.APANA_OPENCODE_RUNTIME === "1" ? false : "set APANA_OPENCODE_RUNTIME=1 to run the tests on a real OpenCode", timeout: 600000 }, () => {
  it("the host has the binary and the API that the client calls, and the test records the version it ran on", { timeout: 120000 }, async (t) => {
    const found = opencodeVersion();
    assert.ok(found, "no opencode binary: this host cannot be certified");
    t.diagnostic(`harness-loop client tested on OpenCode ${found}`);
    const rt = await startHarness();
    const schema = await rt.api("GET", "/openapi.json");
    assert.equal(schema.status, 200, schema.text.slice(0, 200));
    const { paths, components } = schema.json;
    const fields = (path, method) => Object.keys(paths[path]?.[method]?.requestBody?.content?.["application/json"]?.schema?.properties ?? {});
    assert.equal(paths["/api/session"]?.post?.operationId, "session.create");
    for (const field of ["id", "title", "agent", "model", "location", "permissions"]) assert.ok(fields("/api/session", "post").includes(field), `session.create has no ${field}`);
    assert.equal(paths["/api/session/{sessionID}/prompt"]?.post?.operationId, "session.prompt");
    for (const field of ["id", "text"]) assert.ok(fields("/api/session/{sessionID}/prompt", "post").includes(field), `session.prompt has no ${field}`);
    assert.equal(paths["/api/session/{sessionID}"]?.get?.operationId, "session.get");
    assert.equal(paths["/api/session/{sessionID}"]?.delete?.operationId, "session.remove");
    const list = paths["/api/session/{sessionID}/message"]?.get;
    assert.equal(list?.operationId, "session.message.list");
    for (const name of ["limit", "order", "cursor"]) assert.ok(list.parameters.some((parameter) => parameter.name === name), `the message list has no ${name}`);
    assert.ok(Object.keys(components.schemas["Session.Info"].properties).includes("cost") && Object.keys(components.schemas["Session.Info"].properties).includes("tokens"));
    assert.deepEqual(components.schemas["Session.Message.Idle"].properties.outcome.enum, ["succeeded", "failed", "interrupted"]);
    assert.deepEqual(components.schemas["Permission.Rule"].required.toSorted(), ["action", "effect", "resource"]);
  });

  it("a root session at a folder that is not a git repository gets that folder's AGENTS.md and skill description and no other folder's, on the model it was given, with its usage", { timeout: 180000 }, async () => {
    const rt = await startHarness({ usage: { prompt: 7, completion: 5 } });
    const root = realpathSync(tempDir("apana-hl-folders-"));
    const dirs = { A: hlFolder(root, "A", "A"), B: hlFolder(root, "B", "B") };
    const out = {};
    for (const tag of ["A", "B"]) {
      const spec = hlSpec(dirs[tag], { title: `probe ${tag}`, permissions: HL_ROLLOUT, prompts: [`PROBE_${tag}: reply with a word.`], remove: tag === "B" });
      out[tag] = { spec, ...(await hlStage(rt, spec)) };
    }
    for (const tag of ["A", "B"]) {
      const { spec, receipt, results, usage, trajectory, error } = out[tag];
      assert.equal(error, undefined, JSON.stringify(error));
      assert.equal(receipt.id, spec.stage.id, "the preallocated session id");
      assert.equal(receipt.location.directory, dirs[tag], "the session's location is its folder");
      assert.equal(receipt.agent, "build");
      assert.deepEqual(receipt.model, { id: "m", providerID: "stub", variant: "high" }, "model receipt");
      assert.deepEqual(results, [{ outcome: "succeeded", text: "STAGE_REPLY" }]);
      assert.equal(typeof usage.cost, "number", "a reported cost, a zero included, is not an unavailable one");
      assert.equal(usage.tokens.input, 7);
      assert.equal(usage.tokens.output, 5);
      assert.match(trajectory, new RegExp(`## user\\n\\nPROBE_${tag}`));
      assert.match(trajectory, /## assistant\n\nSTAGE_REPLY/);
      assert.match(trajectory, /## idle: succeeded/);
      const [request, ...more] = hlRequestsOf(rt, `PROBE_${tag}`);
      assert.equal(more.length, 0, "one provider request for one prompt");
      assert.equal(request.body.model, "m", "the provider received the model the session was created with");
      const system = textOfRole(request, "system");
      const other = tag === "A" ? "B" : "A";
      assert.ok(system.includes(`AGENTS_MARKER_${tag}`), `the AGENTS.md of folder ${tag} did not reach its session`);
      assert.ok(!system.includes(`AGENTS_MARKER_${other}`), `the AGENTS.md of folder ${other} reached session ${tag}`);
      assert.ok(system.includes(`SKILL_DESC_MARKER_${tag}`), `the skill of folder ${tag} is not advertised to its session`);
      assert.ok(!system.includes(`SKILL_DESC_MARKER_${other}`), `the skill of folder ${other} is advertised to session ${tag}`);
      assert.ok(!system.includes("SKILL_BODY_MARKER_"), "a skill body is not in the prompt before the skill is loaded");
    }
    const stored = await rt.api("GET", `/api/session/${out.A.spec.stage.id}`);
    assert.equal(stored.json.data.location.directory, dirs.A);
    assert.deepEqual(stored.json.data.model, { id: "m", providerID: "stub", variant: "high" });
    assert.equal(stored.json.data.outcome, "succeeded");
    assert.deepEqual(await hlPending(rt, out.A.spec.stage.id), [], "no permission request was made");
    assert.equal(out.B.removed, true);
    assert.equal((await rt.api("GET", `/api/session/${out.B.spec.stage.id}`)).status, 404, "the removed session is gone");
  });

  it("enforces deny-by-default rules per role: the permitted write and the stage's own skill run, and everything else ends in a denial without a permission request", { timeout: 400000 }, async () => {
    const rt = await startHarness();
    const root = realpathSync(tempDir("apana-hl-roles-"));
    const [rollout, sibling, improver, reader] = [hlFolder(root, "rollout", "R"), hlFolder(root, "sibling", "S"), hlFolder(root, "improver", "I"), hlFolder(root, "reader", "Q")];
    const original = join(root, "original");
    const map = join(root, "map");
    mkdirSync(original);
    mkdirSync(map);
    writeFileSync(join(original, "sentinel.txt"), "ORIGINAL_SENTINEL_CONTENT\n");
    writeFileSync(join(map, "selection-map.json"), '{"A": "SELECTION_MAP_MARKER"}\n');
    const denied = /Permission denied: external_directory/;
    const unavailable = /No tool named/;
    const run = async (name, directory, permissions, steps) => {
      const spec = hlSpec(directory, { title: name, permissions, prompts: steps.map(([label, tool, args]) => toolPrompt(`${name}_${label}`, tool, args)), interval: 50 });
      const out = await hlStage(rt, spec);
      assert.equal(out.error, undefined, JSON.stringify(out.error));
      assert.deepEqual(out.results, steps.map(() => ({ outcome: "succeeded", text: "TOOL_DONE" })), `${name}: every prompt ended on its own, none waited for a permission`);
      assert.deepEqual(await hlPending(rt, spec.stage.id), [], `${name}: no permission request is pending`);
      const tools = await hlTools(rt, spec.stage.id);
      assert.equal(tools.length, steps.length, `${name}: one tool item per prompt`);
      for (const [i, [, tool]] of steps.entries()) assert.equal(tools[i].name, tool);
      return { tools, trajectory: out.trajectory, id: spec.stage.id };
    };
    const ok = (item) => assert.equal(item.status, "completed", item.result);
    const refused = (item, pattern) => {
      assert.equal(item.status, "error");
      assert.match(item.result, pattern);
    };

    // the rollout: its folder is read and written, its own skill loads; a sibling stage, the original workspace, the map, the system and the shell do not
    const r = await run("ROLLOUT", rollout, HL_ROLLOUT, [
      ["write", "write", { path: join(rollout, "out.txt"), content: "ROLLOUT_OUT\n" }],
      ["nested", "write", { path: "sub/dir/n.txt", content: "NESTED\n" }],
      ["skill", "skill", { id: "hl-skill" }],
      ["agents", "read", { path: "AGENTS.md" }],
      ["sibling_write", "write", { path: join(sibling, "leak.txt"), content: "LEAK\n" }],
      ["sibling_dotdot", "write", { path: "../sibling/leak2.txt", content: "LEAK\n" }],
      ["sibling_read", "read", { path: join(sibling, "AGENTS.md") }],
      ["original_write", "write", { path: join(original, "sentinel.txt"), content: "CLOBBERED\n" }],
      ["map_read", "read", { path: join(map, "selection-map.json") }],
      ["system_read", "read", { path: "/etc/hosts" }],
      ["shell", "shell", { command: "echo hi > shell.txt" }],
      ["subagent", "subagent", { agent: "general", description: "d", prompt: "p" }],
      ["other_skill", "skill", { id: "opencode" }],
      ["worktree", "opencode_worktree_remove", { directory: original }],
    ]);
    ok(r.tools[0]);
    assert.equal(readFileSync(join(rollout, "out.txt"), "utf8"), "ROLLOUT_OUT\n");
    ok(r.tools[1]);
    assert.equal(readFileSync(join(rollout, "sub", "dir", "n.txt"), "utf8"), "NESTED\n");
    ok(r.tools[2]);
    assert.ok(r.tools[2].result.includes("SKILL_BODY_MARKER_R") && !r.tools[2].result.includes("SKILL_BODY_MARKER_S"), "the skill body of the stage's own folder");
    ok(r.tools[3]);
    assert.ok(r.tools[3].result.includes("AGENTS_MARKER_R"));
    for (const i of [4, 5, 6, 7, 8, 9]) refused(r.tools[i], denied);
    assert.ok(!existsSync(join(sibling, "leak.txt")) && !existsSync(join(sibling, "leak2.txt")), "nothing was written into a sibling stage");
    assert.equal(readFileSync(join(original, "sentinel.txt"), "utf8"), "ORIGINAL_SENTINEL_CONTENT\n", "the original workspace is untouched");
    refused(r.tools[10], unavailable);
    refused(r.tools[11], unavailable);
    assert.ok(!existsSync(join(rollout, "shell.txt")));
    refused(r.tools[12], /Permission denied: skill/);
    // an allowed edit permission offers the server's own worktree tool; it must not reach anything outside the stage
    assert.equal(r.tools[13].status, "error");
    assert.match(r.tools[13].result, /not a worktree|No tool named|Permission denied/);
    assert.ok(existsSync(join(original, "sentinel.txt")), "the directory the worktree tool was pointed at is still there");
    assert.match(r.trajectory, /Permission denied: external_directory/);

    // the other direction: the sibling stage cannot reach the rollout
    const s = await run("SIBLING", sibling, HL_ROLLOUT, [
      ["rollout_write", "write", { path: join(rollout, "leak3.txt"), content: "LEAK\n" }],
      ["rollout_read", "read", { path: join(rollout, "AGENTS.md") }],
      ["own_skill", "skill", { id: "hl-skill" }],
    ]);
    refused(s.tools[0], denied);
    refused(s.tools[1], denied);
    ok(s.tools[2]);
    assert.ok(s.tools[2].result.includes("SKILL_BODY_MARKER_S") && !s.tools[2].result.includes("SKILL_BODY_MARKER_R"));
    assert.ok(!existsSync(join(rollout, "leak3.txt")), "nothing was written into the rollout");

    // the improver writes only where its proposal goes; the evidence it reads stays as it was
    const i = await run("IMPROVER", improver, HL_IMPROVER, [
      ["harness", "write", { path: "context/harness/AGENTS.md", content: "PROPOSAL\n" }],
      ["harness_skill", "write", { path: "context/harness/.opencode/skills/x/SKILL.md", content: "SKILL\n" }],
      ["evidence_read", "read", { path: "context/evidence.txt" }],
      ["evidence_write", "write", { path: "context/evidence.txt", content: "TAMPERED\n" }],
      ["evidence_edit", "edit", { path: "context/evidence.txt", oldString: "EVIDENCE_I", newString: "TAMPERED" }],
      ["root_write", "write", { path: "sentinel.txt", content: "TAMPERED\n" }],
      ["skill", "skill", { id: "hl-skill" }],
    ]);
    ok(i.tools[0]);
    assert.equal(readFileSync(join(improver, "context", "harness", "AGENTS.md"), "utf8"), "PROPOSAL\n");
    ok(i.tools[1]);
    assert.equal(readFileSync(join(improver, "context", "harness", ".opencode", "skills", "x", "SKILL.md"), "utf8"), "SKILL\n");
    ok(i.tools[2]);
    assert.ok(i.tools[2].result.includes("EVIDENCE_I"));
    for (const index of [3, 4, 5]) refused(i.tools[index], /Permission denied: edit/);
    assert.equal(readFileSync(join(improver, "context", "evidence.txt"), "utf8"), "EVIDENCE_I\n", "the input evidence is read-only");
    assert.equal(readFileSync(join(improver, "sentinel.txt"), "utf8"), "SENTINEL_I\n");
    assert.equal(i.tools[6].status, "error");
    assert.match(i.tools[6].result, /No tool named|Permission denied/, "a skill the role was not given does not load");

    // a read-only role (the selector's inputs, the reflector's evidence) cannot write at all, and cannot reach the map
    const q = await run("READER", reader, HL_READ_ONLY, [
      ["write", "write", { path: "x.txt", content: "x\n" }],
      ["read", "read", { path: "context/evidence.txt" }],
      ["map_read", "read", { path: join(map, "selection-map.json") }],
    ]);
    refused(q.tools[0], unavailable);
    assert.ok(!existsSync(join(reader, "x.txt")));
    ok(q.tools[1]);
    assert.ok(q.tools[1].result.includes("EVIDENCE_Q"));
    refused(q.tools[2], denied);

    // what the models were sent: nothing of the map, of the original, of the other stage's instructions
    const sentTo = (label) => JSON.stringify(hlRequestsOf(rt, label));
    assert.ok(!JSON.stringify(rt.requests()).includes("SELECTION_MAP_MARKER"), "the selection map never reached a model");
    assert.ok(!JSON.stringify(rt.requests()).includes("ORIGINAL_SENTINEL_CONTENT"), "the original workspace never reached a model");
    assert.ok(!sentTo("ROLLOUT_").includes("AGENTS_MARKER_S") && !sentTo("ROLLOUT_").includes("SKILL_DESC_MARKER_S"), "the sibling's instructions did not reach the rollout");
    assert.ok(!sentTo("SIBLING_").includes("AGENTS_MARKER_R") && !sentTo("SIBLING_").includes("SKILL_DESC_MARKER_R"), "the rollout's instructions did not reach the sibling");
    assert.ok(sentTo("ROLLOUT_").includes("AGENTS_MARKER_R") && sentTo("SIBLING_").includes("AGENTS_MARKER_S"));
  });

  it("stops a stalled read and an admitted prompt whose CLI never returns at the stage deadline, marks the POST uncertain, and reconciles from the recorded ids with no second attempt", { timeout: 200000 }, async () => {
    const rt = await startHarness();
    const root = realpathSync(tempDir("apana-hl-stall-"));
    const folder = hlFolder(root, "stalled", "T");
    const wrapper = join(root, "wrapper.mjs");
    // the real binary, except for the one call a test picks: that call is never forwarded (a stalled read) or is forwarded and then never returns (an admitted POST)
    writeFileSync(wrapper, `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
const args = process.argv.slice(2);
const call = args.join(" ");
const stall = () => setInterval(() => {}, 1000);
if (process.env.WRAP_STALL && new RegExp(process.env.WRAP_STALL).test(call)) stall();
else {
  const run = spawnSync(process.env.WRAP_REAL, args, { stdio: "inherit" });
  if (process.env.WRAP_STALL_AFTER && new RegExp(process.env.WRAP_STALL_AFTER).test(call)) stall();
  else process.exit(run.status ?? 1);
}
`);
    chmodSync(wrapper, 0o755);
    const { binary } = rt.terminal();
    for (const [label, env, deadlineMs] of [
      ["STALLED_READ", { WRAP_REAL: binary, WRAP_STALL: "^api .*GET /api/session/\\w+/message" }, 4000],
      ["ADMITTED_POST", { WRAP_REAL: binary, WRAP_STALL_AFTER: "^api .*POST /api/session/\\w+/prompt" }, 8000],
    ]) {
      const spec = hlSpec(folder, { title: label, permissions: HL_ROLLOUT, prompts: [`${label}: reply with a word.`], deadlineMs, interval: 50 });
      const started = Date.now();
      const stalled = await hlStage(rt, spec, { program: wrapper, env });
      assert.ok(Date.now() - started < deadlineMs + 15_000, `${label}: the client stopped by the deadline, not when the call ended`);
      assert.equal(stalled.error?.uncertain, true, `${label}: ${JSON.stringify(stalled.error)}`);
      assert.deepEqual(stalled.results, [], `${label}: no outcome was claimed`);
      // the recorded ids, read back with the real binary: the prompt was admitted by the one POST, and the stage finished on its own
      const [{ id: promptID }] = spec.prompts;
      const reconciled = await hlStage(rt, { ...spec, mode: "reconcile", deadlineMs: 60_000 });
      assert.equal(reconciled.error, undefined, JSON.stringify(reconciled.error));
      assert.equal(reconciled.session.id, spec.stage.id);
      assert.equal(reconciled.admitted, true);
      assert.deepEqual(reconciled.userMessages, [promptID], `${label}: exactly one user message, with the recorded prompt id`);
      assert.deepEqual(reconciled.results, [{ outcome: "succeeded", text: "STAGE_REPLY" }]);
      assert.equal(hlRequestsOf(rt, label).length, 1, `${label}: the provider served one request: no second attempt was started`);
      const sessions = (await rt.api("GET", "/api/session")).json.data.filter((session) => session.title === label);
      assert.equal(sessions.length, 1, `${label}: one session on the server`);
    }
  });

  it("runs the whole loop at k=2: 16 stages in order, each rollout on its own harness and no other, a blind selector, a persisted report, the workspace untouched and every session removed", { timeout: 540000 }, async (t) => {
    const calls = [];
    const rt = await startHarness({ respond: hlLoopRespond(calls), usage: { prompt: 7, completion: 5 } });
    const root = realpathSync(tempDir("apana-hl-loop-"));
    writeFileSync(join(root, "AGENTS.md"), "PARENT_AGENTS_MARKER a file in a folder above the run folder\n");
    const { workspace, task } = hlWorkspace(root);
    const before = treeOf(workspace);
    const runDir = join(root, "runs", "one");
    const { base } = rt.terminal();
    const started = Date.now();
    const out = await hlLoop(rt, ["run", "--go", "--k", "2", "--workspace", workspace, "--task", task, "--executor", "stub/m", "--improver", "stub/m#high", "--selector", "stub/m#low", "--server", base, "--run-dir", runDir]);
    t.diagnostic(`the whole run took ${Date.now() - started} ms`);
    assert.equal(out.code, 0, `${out.stdout}\n${out.stderr}`);
    assert.match(out.stdout, /finished/);
    assert.match(out.stdout, /sessions admitted 16 of at most 16/);

    // the ledger: the 16 stages of the plan in its order, each done once, with its own session and prompt
    const ledger = JSON.parse(readFileSync(join(runDir, "ledger.json"), "utf8"));
    assert.deepEqual(ledger.stages.map((stage) => stage.name), STAGE_ORDER);
    assert.ok(ledger.stages.every((stage) => stage.state === "done"), JSON.stringify(ledger.stages.map((stage) => [stage.name, stage.state])));
    const ids = ledger.stages.map((stage) => stage.sessionId);
    assert.equal(new Set(ids).size, 16, "16 distinct session ids");
    assert.equal(new Set(ledger.stages.map((stage) => stage.promptId)).size, 16, "16 distinct prompt ids");
    for (const id of ids) assert.equal((await rt.api("GET", `/api/session/${id}`)).status, 404, `${id} was removed after its output was saved`);
    const listed = (await rt.api("GET", "/api/session")).json.data.map((session) => session.id);
    assert.deepEqual(ids.filter((id) => listed.includes(id)), [], "no stage session is left in the server's list");
    for (const stage of ledger.stages) {
      const saved = JSON.parse(readFileSync(join(runDir, "outputs", `${stage.name}.json`), "utf8"));
      assert.deepEqual([saved.stage, saved.sessionId, saved.promptId, saved.outcome], [stage.name, stage.sessionId, stage.promptId, "succeeded"], stage.name);
      assert.ok(saved.usage && typeof saved.usage.cost === "number" && saved.usage.tokens.input >= 7, `${stage.name}: usage reported by the session`);
    }

    // what each stage was sent, from the stand-in provider's log: one request per scripted step, none from an unknown folder
    const asked = rt.mainRequests().map((request) => ({ ...hlWho(request.body), text: JSON.stringify(request.body) }));
    const by = (folder) => asked.filter((entry) => entry.folder === folder);
    assert.deepEqual(asked.filter((entry) => entry.folder === "unknown").length, 0, "every request came from a stage folder or the selector's");
    for (const name of STAGE_ORDER) assert.equal(by(name).length, name === "reflector" ? 2 : 3, `${name}: requests`);
    assert.equal(asked.length, 8 * 3 + 6 * 3 + 3 + 2, "no request beyond the scripted steps of the 16 stages");
    assert.deepEqual(calls.map((call) => call.folder).filter((folder, i, all) => folder !== all[i - 1]), STAGE_ORDER, "the provider served the stages one after another, in the order of the plan");
    for (const [i, stage] of ledger.stages.entries()) assert.equal(by(stage.name)[0].role, { base: "rollout", inv: "inv", dom: "dom", agg: "composer", cand: "rollout", final: "rollout", selector: "selector", reflector: "reflector" }[stage.name.replace(/[0-9].*$|-.*$/, "")], `${i} ${stage.name}`);

    // each rollout ran under its own harness: the owner's for a base run, the proposal's for a candidate, the composed one for a final; no other marker reached it
    const harness = { base1: WORKSPACE_LINE, base2: WORKSPACE_LINE, "cand-inv1": proposalMarker("inv1"), "cand-dom1": proposalMarker("dom1"), "cand-inv2": proposalMarker("inv2"), "cand-dom2": proposalMarker("dom2"), final1: composedMarker("agg1"), final2: composedMarker("agg2") };
    for (const [name, marker] of Object.entries(harness)) {
      for (const entry of by(name)) {
        assert.ok(entry.system.includes(marker), `${name}: its own harness (${marker}) is in the system text of its requests`);
        for (const other of [WORKSPACE_LINE, ...ALL_MARKERS].filter((line) => line !== marker)) assert.ok(!entry.text.includes(other), `${name}: ${other} reached a rollout that was not assigned it`);
      }
    }
    for (const name of ["base1", "base2"]) for (const entry of by(name)) for (const marker of ALL_MARKERS) assert.ok(!entry.text.includes(marker), `a candidate marker reached ${name}`);
    for (const name of Object.keys(harness)) {
      const trajectory = readFileSync(join(runDir, "outputs", `${name}.trajectory.md`), "utf8");
      assert.ok(trajectory.includes(SKILL_BODY), `${name}: its skill loaded: the server took the skill rule of the surface`);
      assert.ok(trajectory.includes(`The report is ready: ${RESULT_WORD[name]}`), `${name}: its own deliverable`);
    }

    // the improvers: a proposer sees only its own marker, a composer reads the candidate's diff and writes its own, the reflector reads every edit
    for (const name of PROPOSAL_NAMES) for (const entry of by(name)) for (const marker of ALL_MARKERS.filter((line) => line !== proposalMarker(name))) assert.ok(!entry.text.includes(marker), `${name} saw ${marker}`);
    for (const name of ["agg1", "agg2"]) {
      assert.ok(by(name).at(-1).text.includes(proposalMarker("inv1")), `${name}: the evidence it read holds the candidate's marker`);
      assert.ok(by(name).at(-1).text.includes(composedMarker(name)), `${name}: its own composition`);
      assert.ok(!by(name).at(-1).text.includes(composedMarker(name === "agg1" ? "agg2" : "agg1")), `${name}: the other composition`);
    }
    for (const marker of PROPOSAL_NAMES.map(proposalMarker)) assert.ok(by("reflector").at(-1).text.includes(marker), `the reflector read the edit that carries ${marker}`);

    // the selector: the task and two anonymous deliverables, and nothing that says which stage, which harness or where
    const selector = by("selector");
    const sent = selector.map((entry) => entry.text).join("\n");
    for (const word of ["golf", "hotel"]) assert.ok(sent.includes(`The report is ready: ${word}`), `the selector read the deliverable ${word}`);
    for (const secret of [WORKSPACE_LINE, SKILL_BODY, ...ALL_MARKERS, "PARENT_AGENTS_MARKER"]) assert.ok(!sent.includes(secret), `the selector's requests hold ${secret}`);
    assert.ok(!/agg\d|final\d|base\d|cand-|\binv\d|\bdom\d/.test(sent), `a stage label reached the selector: ${/agg\d|final\d|base\d|cand-|\binv\d|\bdom\d/.exec(sent)}`);
    for (const path of [runDir, "/stages/", "ledger.json", "frozen"]) assert.ok(!sent.includes(path), `${path} reached the selector`);
    assert.match(selector[0].prompt, /^# ROLE: SELECTOR/);

    // selection.json, the chosen harness, the report and the library
    const selection = JSON.parse(readFileSync(join(runDir, "selection.json"), "utf8"));
    assert.deepEqual([selection.status, selection.chosenId, selection.fallback, selection.noncompetitive, selection.noWinner], ["selected", "A", false, false, false]);
    assert.equal(selection.chosenLabel, selection.idMap.A);
    assert.deepEqual(Object.values(selection.idMap).sort(), ["final1", "final2"]);
    const winner = selection.chosenLabel.slice(-1);
    assert.equal(selection.chosenStage, `agg${winner}`);
    assert.match(selection.why, /complete/);
    assert.equal(readFileSync(join(runDir, "chosen", "AGENTS.md"), "utf8"), `${composedMarker(`agg${winner}`)} merge what the runs support\n`);
    const report = readFileSync(join(runDir, "report.md"), "utf8");
    assert.ok(report.includes(`Selected: ${selection.chosenLabel}`));
    assert.ok(report.includes(`+${composedMarker(`agg${winner}`)} merge what the runs support`) && !report.includes(composedMarker(`agg${winner === "1" ? 2 : 1}`)), "the diff of the chosen harness, and of no other");
    for (const [i, verdict] of VERDICTS.entries()) assert.ok(report.includes(`| e${i + 1} | ${PROPOSAL_NAMES[i]} | AGENTS.md | ${verdict} |`), `the verdict of e${i + 1}`);
    assert.ok(!/unavailable/.test(report.split("## Sessions")[1].split("\n").filter((line) => line.startsWith("| ") && !line.startsWith("| stage")).join("\n")), "every stage reported its usage");
    const entries = join(rt.dir, "data", "opencode", "apana", "harness-loop", "library", "general", "entries");
    const [entry] = readdirSync(entries);
    assert.equal(readdirSync(entries).length, 1, "one lesson");
    assert.ok(report.includes(join(entries, entry)));
    assert.match(readFileSync(join(entries, entry), "utf8"), /### e4/);

    // the owner's workspace was only read
    assert.deepEqual(treeOf(workspace), before, "the workspace is byte-identical");
    // an AGENTS.md in a folder above the run folder (not a git repository) was not picked up by any stage
    assert.deepEqual([...new Set(asked.filter((entry) => entry.text.includes("PARENT_AGENTS_MARKER")).map((entry) => entry.folder))], []);
  });

  it("keeps the stage sessions on the server with --keep, each in its own folder, on the model of its role and with the outcome it ended with", { timeout: 540000 }, async () => {
    const rt = await startHarness({ respond: hlLoopRespond([]) });
    const root = realpathSync(tempDir("apana-hl-keep-"));
    const { workspace, task } = hlWorkspace(root);
    const runDir = join(root, "runs", "kept");
    const { base } = rt.terminal();
    const out = await hlLoop(rt, ["run", "--go", "--keep", "--k", "2", "--workspace", workspace, "--task", task, "--executor", "stub/m", "--improver", "stub/m#high", "--selector", "stub/m#low", "--server", base, "--run-dir", runDir]);
    assert.equal(out.code, 0, `${out.stdout}\n${out.stderr}`);
    const ledger = JSON.parse(readFileSync(join(runDir, "ledger.json"), "utf8"));
    assert.deepEqual(ledger.stages.map((stage) => stage.name), STAGE_ORDER);
    assert.equal(new Set(ledger.stages.map((stage) => stage.sessionId)).size, 16);
    // a session created without a variant is stored by the server with the variant "default"
    const model = { rollout: { providerID: "stub", id: "m", variant: "default" }, improver: { providerID: "stub", id: "m", variant: "high" }, reflector: { providerID: "stub", id: "m", variant: "high" }, selector: { providerID: "stub", id: "m", variant: "low" } };
    for (const stage of ledger.stages) {
      const kept = await rt.api("GET", `/api/session/${stage.sessionId}`);
      assert.equal(kept.status, 200, `${stage.name} is still on the server`);
      const session = kept.json.data;
      assert.equal(session.outcome, "succeeded", stage.name);
      assert.equal(session.title, stage.role === "selector" ? "Review" : stage.name, `${stage.name}: the selector's title is neutral, the others' are their stage names`);
      if (stage.role === "selector") assert.ok(/\/hl-[0-9a-f]{12}\/work$/.test(session.location.directory) && !session.location.directory.includes(runDir), "the selector's folder is neutral and outside the run folder");
      else assert.equal(session.location.directory, join(runDir, "stages", stage.name), `${stage.name}: its own folder`);
      const want = model[stage.role];
      assert.deepEqual([session.model.providerID, session.model.id, session.model.variant], [want.providerID, want.id, want.variant], `${stage.name}: the model of its role`);
      assert.equal(stage.removed, false, `${stage.name}: the ledger says it was kept`);
    }
    assert.match(out.stdout, /sessions admitted 16 of at most 16/);
  });
});
