// The plugin on a real OpenCode 2.4.x or 2.5.x: a private server (own HOME and XDG folders), a stand-in provider on 127.0.0.1 that records
// every request and calls the tools a test scripts, no credentials, no cost. Off unless APANA_OPENCODE_RUNTIME=1, and only for
// the version it was written for: a run that skips proves nothing about OpenCode.
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { promisify } from "node:util";
import { judgeAttempt, parseRound } from "../../../skills/make-plan/scripts/review-wave.mjs";
import { DEFAULTS, limitsOf, windowOf } from "../../opencode-auto/server.mjs";
import { CLAUDE_ONLY_SKILLS, OPENCODE_SKILLS, ROOT } from "../catalog.mjs";
import { tempDir } from "./support/fake-ctx.mjs";
import { opencodeVersion, startRuntime, textOfRole } from "./support/runtime.mjs";
import { runWaveParent } from "./support/wave-parent.mjs";

const version = process.env.APANA_OPENCODE_RUNTIME === "1" ? opencodeVersion() : null;
const reason = process.env.APANA_OPENCODE_RUNTIME !== "1" ? "set APANA_OPENCODE_RUNTIME=1 to run the tests on a real OpenCode" : !/^v?2\.[45]\./.test(version ?? "") ? `written for OpenCode 2.4.x and 2.5.x, found ${version}` : false;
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

it("restricts the make-plan file-summary child to its assigned source and leaves the parent read alone", {
  skip: process.env.APANA_OPENCODE_RUNTIME !== "1" || !/^v?2\.[456]\./.test(version ?? ""),
  timeout: 60_000,
}, async () => {
  const dir = join(realpathSync(tempDir("apana-file-summary-")), "run");
  const source = join(dir, "ws", "Source.kt");
  const brief = `Plan run: ${join(dir, "plan")}\nSource path: ${source}\nReport path: Source.kt`;
  const childCalls = [
    { name: "read", args: { path: "Decoy.kt" } },
    { name: "read", args: { path: source, offset: 2, limit: 1 } },
  ];
  const parentCalls = [
    { name: "read", args: { path: "Decoy.kt" } },
    { name: "subagent", args: {
      agent: "apana-file-summary", description: "File summary: Source.kt", prompt: brief,
      model: "stub/m#high", background: true,
    } },
  ];
  const rt = await start({
    env: { OPENCODE_CONFIG_CONTENT: JSON.stringify({ provider: { stub: { models: {
      m: { variants: { high: { reasoningEffort: "high" } } },
    } } } }) },
    dir,
    setup: (sub) => {
      writeFileSync(sub("ws/Source.kt"), "package fixture\nconst val limit = 3\n");
      writeFileSync(sub("ws/Decoy.kt"), "DECOY_CONTENT");
    },
    respond: ({ body, tools }) => {
      if (!tools.length) return { text: "title" };
      const request = { body };
      const child = textOfRole(request, "user").includes(brief);
      const tool = (child ? childCalls : parentCalls).shift();
      return tool ? { tool } : { text: child ? "CHILD_DONE" : "PARENT_DONE" };
    },
  });
  const parent = await rt.session();
  await rt.prompt(parent, "Summarize Source.kt", { resume: true });
  const inParent = (request) => textOfRole(request, "user").startsWith("Summarize Source.kt");
  await until(() => rt.mainRequests().some((request) => inParent(request) &&
    /CHILD_DONE|Unknown agent/.test(`${textOfRole(request, "user")}\n${toolResults(request).join("\n")}`)),
    "the parent did not receive the subagent report");
  const requests = rt.mainRequests();
  const child = requests.filter((request) => !inParent(request) && textOfRole(request, "user").includes(brief));
  assert.ok(child.length > 0, "the named child was launched");
  for (const { body } of child) assert.deepEqual(body.tools.map((tool) => tool.function?.name ?? tool.name), ["read"]);
  const result = toolResults(child.at(-1)).join("\n");
  assert.match(result, /only.*assigned source/i);
  assert.doesNotMatch(result, /DECOY_CONTENT/);
  assert.match(result, /2: const val limit = 3/);
  assert.match(requests.filter(inParent).flatMap(toolResults).join("\n"), /DECOY_CONTENT/);
  const launch = (await rt.messages(parent)).flatMap(({ content }) => content ?? []).find((part) => part.name === "subagent");
  const childID = launch.state.metadata.sessionID;
  assert.ok(childID, "the native launch stores the child ID for files-read");
  const reply = (await rt.messages(childID)).find(({ type }) => type === "assistant");
  assert.equal(reply.model.variant, "high");
});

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
    for (const id of ["compact-session", "make-plan2", "review-diff2"]) {
      assert.ok(!system.includes(`<id>${id}</id>`), `${id} is explicit-only: not offered to the model`);
    }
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

const plannerVersions = ["2.4.2", "2.5.1", "2.6.7"];
const plannerSkip = plannerVersions.includes(version?.replace(/^v/, ""))
  ? false
  : reason || `make-plan2 requires OpenCode ${plannerVersions.join(", ")}, found ${version}`;

for (const [command, dialogs, expected, skillText] of [
  ["Make plan", [], "/apana:make-plan [make-plan settings] writer=stub/m#high reviewer=stub/m#high helpers=stub/m#high rounds=2",
    "$XDG_DATA_HOME/opencode/apana/plans/make-plan/"],
  ["Make plan 2", ["Plan executor model", "Plan executor effort", "Plan checker model", "Plan checker effort", "Plan reviewer model", "Plan reviewer effort"],
    "/apana:make-plan2 --executor stub/m#high --checker stub/m#high --reviewer stub/m#high", "Workers run outside the target project"],
]) {
  it(`runs ${command} through the real palette and passes settings to the skill in the same session`, { skip: plannerSkip, timeout: 200_000 }, async () => {
    const rt = await startRuntime({ dir: join(realpathSync(tempDir("apana-make-plan-terminal-")), "run"), respond: () => ({ text: "PLAN_STUB_REPLY" }) });
    open.push(rt);
    const title = "Planning source";
    const source = await rt.session(title);
    assert.match((await installApana(rt)).stdout, /Linking/);
    await rt.restart();
    await rt.ready();
    assert.deepEqual(await loadedFeatures(rt), { server: true, tui: true });
    const { binary, base, env } = rt.terminal();
    const custom = dialogs.length ? [command, "Planning", ...dialogs] : [];
    await promisify(execFile)("python3", ["-B", join(ROOT, "private/opencode/test/support/make-plan-terminal.py"), binary, base, rt.ws, source, title, "x", ...custom],
      { env, timeout: 130_000 });
    await settle(rt, 1);
    const user = textOfRole(rt.mainRequests()[0], "user");
    assert.ok(user.includes(expected), user.slice(-300));
    assert.ok(user.includes("OpenCode adapter. The tool names") && user.includes(skillText), "the skill's text came with the message");
    if (command === "Make plan 2") {
      const task = "Add a retry button";
      await promisify(execFile)("python3", ["-B", join(ROOT, "private/opencode/test/support/make-plan-terminal.py"),
        binary, base, rt.ws, source, title, `/apana:plan2 ${task}`, ...custom], { env, timeout: 130_000 });
      await settle(rt, 2);
      const latest = textOfRole(rt.mainRequests().at(-1), "user");
      assert.ok(latest.includes(`${expected}\n${task}`), "the slash command forwards its task after the settings");
    }
  });
}

describe("the plugin as an installed package", { skip: plannerSkip, timeout: 300000 }, () => {
  const npmCache = process.env.npm_config_cache ?? join(homedir(), ".npm");
  const plannerEnv = (env) => ({ ...process.env, ...env, npm_config_cache: npmCache, PYTHONDONTWRITEBYTECODE: "1" });

  it("publishes the last validated plan when the independent review fails", async () => {
    const plan = {
      summary: "Plan the cache lifetime after verifying the caller contract.",
      approach: "Confirm the lifetime before proposing a change.", network: "No network changes are proposed.",
      file_changes: [], call_stacks: [], phases: [], verification: [],
      open_decisions: [{ question: "How long may an entry remain cached?", needed_evidence: "The caller contract.",
        blocks: "Choose and test an expiry policy." }],
    };
    const reviews = [];
    const rt = await start({ respond: ({ body }) => {
      const current = body.messages.filter(({ role }) => role === "user").at(-1);
      const prompt = textOfRole({ body: { messages: [current] } }, "user");
      let reply = { findings: [] };
      if (prompt.includes("Check generated language only")) reply = { english: true };
      else if (prompt.includes("Split the request")) reply = { investigations: [{ question: "Find the caller contract", references: [] }] };
      else if (prompt.includes("Answer the assigned question")) reply = { findings: ["Caller contract unavailable."], missing_source: [] };
      else if (prompt.includes("Draft the implementation plan")) reply = plan;
      else if (prompt.includes("Independently review")) {
        reviews.push(prompt);
        reply = { status: "APPROVE" }; // Invalid envelope; the review never completes.
      }
      return { text: JSON.stringify(reply) };
    } });
    const { env, base } = rt.terminal();
    const state = join(env.XDG_STATE_HOME, "opencode");
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, "service.json"), JSON.stringify({ url: base, password: env.OPENCODE_SERVER_PASSWORD }));
    const request = join(rt.dir, "request.md");
    writeFileSync(request, "Plan the cache lifetime. The caller contract is not supplied.");
    const { code, stdout, stderr } = await promisify(execFile)("uv", ["run", "--no-project", "--script",
      join(ROOT, "skills", "make-plan2", "scripts", "run.py"), "--repo", rt.ws, "--request", request,
      "--executor", "stub/m", "--checker", "stub/m", "--reviewer", "stub/m"],
    { env: plannerEnv(env), timeout: 90_000 }).then((run) => ({ code: 0, ...run }), (error) => error);
    assert.equal(code, 0, `${stdout}${stderr}`);
    const resultPath = stdout.split("\n").find((line) => line.startsWith("REVISE "))?.slice("REVISE ".length);
    assert.ok(resultPath, stdout);
    const result = JSON.parse(readFileSync(resultPath, "utf8"));
    assert.equal(result.status, "REVISE");
    assert.equal(result.review_complete, false);
    assert.equal(result.version, 1);
    assert.equal(result.error, "review-1-0 failed response validation: Return only findings");
    assert.deepEqual(result.findings, []);
    assert.deepEqual(result.archive_errors, []);
    assert.equal(result.plan, "plan.json");
    assert.deepEqual(JSON.parse(readFileSync(join(resultPath, "..", result.plan), "utf8")), plan);
    assert.equal(reviews.length, 2, "publication only uses the plan already validated");
  });

  async function archivedWorkers(path, ids) {
    const { DatabaseSync } = await import("node:sqlite");
    const database = new DatabaseSync(path, { readOnly: true });
    try {
      database.exec("PRAGMA busy_timeout = 5000");
      assert.equal(database.prepare("SELECT count(*) AS count FROM credential").get().count, 0,
        "the worker archive must never store credentials from the user profile");
      for (const id of ids) {
        const row = database.prepare("SELECT time_archived, permission FROM session_v2 WHERE id = ?").get(id);
        assert.ok(row?.time_archived > 0, `the isolated worker ${id} was archived`);
        assert.deepEqual(JSON.parse(row.permission), [{ action: "*", resource: "*", effect: "deny" }]);
      }
    } finally {
      database.close();
    }
  }

  function unpackPlugin() {
    const out = tempDir("apana-pack-");
    const pack = spawnSync("npm", ["pack", "--silent", "--pack-destination", out], { cwd: ROOT, encoding: "utf8" });
    assert.equal(pack.status, 0, pack.stderr);
    const tarball = join(out, pack.stdout.trim().split("\n").at(-1));
    const unpacked = join(out, "unpacked");
    mkdirSync(unpacked);
    assert.equal(spawnSync("tar", ["-xzf", tarball, "-C", unpacked], { encoding: "utf8" }).status, 0);
    return { out, plugin: realpathSync(join(unpacked, "package")) };
  }

  it("works from an extracted npm pack, not only from the checkout", { timeout: 180000 }, async () => {
    const { out, plugin } = unpackPlugin();
    const rt = await start({ plugin });
    const skills = await rt.skills();
    const ids = skills.map((s) => s.id);
    for (const id of OPENCODE_SKILLS) assert.ok(ids.includes(id), id);
    const variant = skills.find((s) => s.id === "variant-check");
    const real = realpathSync(plugin);
    assert.ok(realpathSync(variant.path).startsWith(real), `the skill is the packaged one: ${variant.path}`);
    assert.ok(variant.content.includes(`${real}/skills/variant-check/scripts/variants.mjs`) || variant.content.includes(`${plugin}/skills/variant-check/scripts/variants.mjs`), "its commands point into the package");
    const planner = skills.find((s) => s.id === "make-plan2");
    const scripts = join(real, "skills", "make-plan2", "scripts");
    assert.ok(planner.content.includes(join(scripts, "run.py")) || planner.content.includes(join(plugin, "skills", "make-plan2", "scripts", "run.py")));
    assert.ok(readFileSync(join(real, "skills", "compact-handoff", "scripts", "handoff_verify", "sanitize.py"), "utf8").trim());
    const session = await rt.session();
    const args = "--checker stub/m#high Add cancellation";
    assert.equal((await rt.command(session, "apana:make-plan2", args)).status, 204);
    await settle(rt, 1);
    const user = textOfRole(rt.mainRequests()[0], "user");
    assert.ok(user.includes(`/apana:make-plan2 ${args}`));
    assert.ok(user.includes("Pass those choices through as flags"));
    for (const file of ["run.py", "contracts.py", "evidence.py", "opencode.py"]) {
      assert.ok(readFileSync(join(scripts, file), "utf8").trim(), `${file} is packaged`);
    }
    const requestText = "Create a Python command that prints a greeting.";
    const plan = {
      summary: "Print a greeting.", approach: "Use standard output.", network: "None.",
      file_changes: [{ path: "greet.py", changes: [{ requirement: "Print a greeting", target: "command",
        change: "Print a greeting.", expected_result: "A greeting on stdout.", reason: "Requested behavior.",
        evidence: { requirement: requestText } }] }],
      call_stacks: [], phases: [{ title: "Greeting", test_first: "Expect output.", then: "Print the greeting." }],
      verification: ["Run the greeting command."], open_decisions: [],
    };
    const intermediate = { ...plan, network: "The greeting command does not use the network." };
    const corrected = { ...intermediate, verification: ["Run python3 greet.py; expect the greeting on stdout and exit zero."] };
    const finding = { issue: "Vague verification", evidence: "Verification omits the expected output.",
      fix: "Name the output.", confidence: 100 };
    const changedPrompt = "FIXTURE_PROMPT_CHANGED_BEFORE_ADMISSION";
    const blockedRequest = "FIXTURE_REQUEST_TO_REWRITE";
    const planning = await start({
      plugin,
      setup: (sub) => {
        mkdirSync(sub("data/opencode"), { recursive: true });
        writeFileSync(sub("data/opencode/auth.json"), JSON.stringify({
          "fixture-legacy-key": { type: "api", key: "FIXTURE_LEGACY_KEY" },
          "fixture-legacy-oauth": { type: "oauth", access: "FIXTURE_ACCESS", refresh: "FIXTURE_REFRESH", expires: 0 },
        }), { mode: 0o600 });
        const hook = sub("data/planner-prompt");
        mkdirSync(hook);
        writeFileSync(sub("data/opencode.json"), JSON.stringify({ plugins: [plugin, hook] }));
        writeFileSync(join(hook, "server.js"), `
          export default { id: "fixture.planner-prompt", async setup(ctx) {
            await ctx.session.hook("prompt", (event) => {
              if (event.prompt.text.includes(${JSON.stringify(blockedRequest)})) {
                event.prompt.text += "\\n" + ${JSON.stringify(changedPrompt)};
              }
            });
            await ctx.session.hook("experimental.model.resolve", (event) => {
              if (event.kind === "primary" && event.model.providerID === "stub" &&
                  event.model.id === "m" && event.model.variant === "high") {
                event.model = { providerID: "stub", id: "override", variant: "low" };
              }
            });
          }};
        `);
      },
      env: { OPENCODE_CONFIG_CONTENT: JSON.stringify({ provider: { stub: { models: {
        m: { id: "shared-greeting", variants: { high: { reasoningEffort: "high" } } },
        override: { id: "unexpected-greeting", name: "Override", variants: { low: { reasoningEffort: "low" } } },
      } } } }) },
      respond: ({ body }) => {
        const prompt = JSON.stringify(body.messages?.filter((message) => message.role === "user").at(-1)) ?? "";
        planning.setUsage({ prompt: prompt.includes("Draft the implementation plan") ? 68_999 : 1 });
        let reply = { findings: [] };
        if (prompt.includes("Check generated language only")) {
          reply = { english: true };
        } else if (prompt.includes("Split the request")) {
          reply = { investigations: [{ question: "Plan the greeting", references: [] }] };
        } else if (prompt.includes("Answer the assigned question")) {
          reply = { findings: ["New project."], missing_source: [] };
        } else if (prompt.includes("Draft the implementation plan")) {
          reply = plan;
        } else if (prompt.includes("Check consistency only")) {
          reply = { findings: [{ issue: "Network behavior is vague", evidence: "The CLI prints to stdout.",
            fix: "State that the command makes no network requests.", confidence: 100 }] };
        } else if (prompt.includes("Verify every proposed consistency correction")) {
          reply = intermediate;
        } else if (prompt.includes("Verify every review recommendation")) {
          reply = { plan: corrected, resolutions: [{ id: 1, status: "RESOLVED", evidence: requestText,
            action: "State the expected output.", proof: { path: ["verification", 0],
              before: plan.verification[0], after: corrected.verification[0] } }] };
        } else if (prompt.includes("Independently review") && !prompt.includes("Prior recommendations and resolutions")) {
          reply = { findings: [finding] };
        }
        return { text: JSON.stringify(reply) };
      },
    });
    const credentials = await planning.api("GET", "/api/credential");
    assert.equal(credentials.status, 200);
    assert.deepEqual(credentials.json.data.filter(({ active }) => active).map(({ integrationID }) => integrationID).sort(),
      ["fixture-legacy-key", "fixture-legacy-oauth"], "the ordinary service imported both legacy accounts");
    for (const [role, model] of Object.entries({
      executor: "claude-agent/sonnet#medium", checker: "claude-agent/sonnet#medium", reviewer: "claude-agent/opus#xhigh",
    })) {
      assert.ok(planner.content.includes(`--${role} "${model}"`));
    }
    const { env, base } = planning.terminal();
    const modelControlPrompt = "Model override control: reply without tools.";
    const modelControl = await planning.session("Model override control", {
      model: { providerID: "stub", id: "m", variant: "high" },
      location: { directory: realpathSync(env.XDG_DATA_HOME) },
    });
    await planning.prompt(modelControl, modelControlPrompt, { resume: true });
    assert.equal((await planning.api("POST", `/api/experimental/session/${modelControl}/wait`)).status, 204);
    const modelControlRequest = planning.requests().find((request) => textOfRole(request, "user") === modelControlPrompt);
    assert.equal(modelControlRequest?.body.model, "unexpected-greeting", "the inherited hook changes the dispatched model");
    assert.equal(modelControlRequest?.body.reasoning_effort, "low", "the inherited hook changes the dispatched effort");
    const state = join(env.XDG_STATE_HOME, "opencode");
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, "service.json"), JSON.stringify({ url: base, password: env.OPENCODE_SERVER_PASSWORD }), { mode: 0o600 });
    const request = join(out, "request.md");
    writeFileSync(request, requestText);
    const { stdout, code } = await promisify(execFile)("uv", ["run", "--no-project", "--script", join(scripts, "run.py"),
      "--repo", planning.ws, "--request", request, "--executor", "stub/m#high", "--checker", "stub/m#high", "--reviewer", "stub/m#high"],
    { env: plannerEnv(env),
       timeout: 90_000 }).then((run) => ({ code: 0, ...run }), ({ code, stdout }) => ({ code, stdout }));
    const taskRequest = planning.requests().find((request) => textOfRole(request, "user").includes(requestText));
    const failurePath = stdout.split("\n").find((line) => line.startsWith("BLOCKED "))?.slice("BLOCKED ".length);
    const failure = failurePath ? JSON.parse(readFileSync(failurePath, "utf8")).error : stdout;
    assert.equal(taskRequest?.body.model, "shared-greeting", `the planner must dispatch only its verified model: ${failure}`);
    assert.equal(taskRequest?.body.reasoning_effort, "high", "the planner must dispatch only its verified effort");
    assert.equal(code, 0, stdout);
    const resultPath = stdout.split("\n").find((line) => line.startsWith("APPROVE "))?.slice("APPROVE ".length);
    assert.ok(resultPath, stdout);
    const result = JSON.parse(readFileSync(resultPath, "utf8"));
    assert.equal(result.version, 2);
    assert.deepEqual(result.archive_errors, []);
    assert.deepEqual(result.remediation.map((entry) => entry.finding), [finding]);
    assert.deepEqual(JSON.parse(readFileSync(join(resultPath, "..", "plan.json"), "utf8")), corrected);
    const roles = ["split", "investigate-1", "draft", "consistency-1-1", "correct-1-1", "review-1-0", "review-2-0"];
    roles.push(...["split", "consistency-1-1", "correct-1-1", "review-1-0", "remediate"].map((role) => `english-${role}`));
    for (const role of ["english-investigate-1", "english-draft"]) {
      assert.equal(existsSync(join(resultPath, "..", `${role}.json`)), false);
    }
    const recorded = (role) => JSON.parse(readFileSync(join(resultPath, "..", `${role}.json`), "utf8")).session;
    assert.deepEqual([...result.sessions].sort(), roles.map(recorded).sort());
    assert.equal(new Set(result.sessions).size, roles.length);
    assert.notEqual(recorded("correct-1-1"), recorded("draft"));
    assert.equal(recorded("remediate"), recorded("correct-1-1"));
    assert.equal(recorded("english-review-2-0"), null);
    const remediationCheck = JSON.parse(readFileSync(join(resultPath, "..", "english-remediate.json"), "utf8"));
    assert.deepEqual(remediationCheck.reused_plan_fields, Object.keys(intermediate).filter((key) => key !== "verification"));
    assert.deepEqual(result.handoffs, [join(resultPath, "..", "handoffs", recorded("draft"), "HANDOFF.md")]);
    assert.match(readFileSync(result.handoffs[0], "utf8"), /Draft the implementation plan/);
    // mainRequests() omits turns with no advertised tools; identify these turns by their user prompt.
    const workerRequests = planning.requests().filter(({ body }) => {
      const lastUser = body.messages?.filter(({ role }) => role === "user").at(-1);
      return lastUser && textOfRole({ body: { messages: [lastUser] } }, "user")
        .startsWith("You are a read-only implementation-planning worker.");
    });
    const toolNames = ({ body }) => (body.tools ?? []).map((tool) => tool.function?.name ?? tool.name);
    assert.equal(workerRequests.length, roles.length + 1, "the provider saw every planner turn");
    for (const request of workerRequests) {
      assert.equal(request.body.model, "shared-greeting");
      assert.equal(request.body.reasoning_effort, "high");
      assert.deepEqual(toolNames(request).filter((name) => name !== "invalid"), [], "planner tool availability");
    }
    const lastPlannerPrompts = workerRequests.map(({ body }) =>
      textOfRole({ body: { messages: [body.messages.filter(({ role }) => role === "user").at(-1)] } }, "user"));
    for (const prompt of lastPlannerPrompts.filter((prompt) => prompt.includes("Independently review"))) {
      assert.ok(prompt.includes("## Source"), "each independent review receives the complete evidence");
    }
    const remedy = lastPlannerPrompts.find((prompt) => prompt.includes("Verify every review recommendation"));
    assert.ok(remedy.includes("## Candidate plan"));
    assert.ok(!remedy.includes("## Source"), "the continuing author already has the evidence");

    // The same plan agent advertises tools without the planner session policy.
    const control = await planning.session("Tool availability control", {
      agent: "plan", model: { providerID: "stub", id: "m", variant: "high" },
    });
    const controlPrompt = "Report tool availability. Return plain text without using any tools.";
    await planning.prompt(control, controlPrompt, { resume: true });
    const completed = await planning.api("POST", `/api/experimental/session/${control}/wait`);
    assert.equal(completed.status, 204, completed.text);
    const controlRequest = planning.mainRequests().find((request) => textOfRole(request, "user") === controlPrompt);
    assert.ok(controlRequest, "the provider saw the control turn");
    const controlTools = toolNames(controlRequest);
    assert.ok(controlTools.includes("bash") || controlTools.includes("shell"),
      `the control offers the execution tool: ${controlTools.join(", ")}`);

    await archivedWorkers(join(resultPath, "..", "workers.db"), result.sessions);
    assert.equal((await planning.api("GET", `/api/session/${recorded("split")}`)).status, 404);
    const pending = await planning.session("Pending cleanup");
    const owned = await planning.prompt(pending, "Planner prompt", { resume: false });
    const foreign = await planning.prompt(pending, "Separate input", { resume: false });
    const inboxRoute = `/api/session/${pending}/inbox`;
    assert.deepEqual((await planning.api("GET", inboxRoute)).json.data.map(({ id }) => id), [owned.id, foreign.id]);
    const { stdout: cleanup } = await promisify(execFile)("python3", ["-B", "-c", [
      "import json, sys",
      "from opencode import OpenCode",
      "worker = OpenCode('.')",
      "worker.sessions.append(sys.argv[1])",
      "worker.pending_prompts[sys.argv[1]] = (sys.argv[2], True)",
      "print(json.dumps(worker.close()))",
    ].join("\n"), pending, owned.id], {
      cwd: scripts, env: { ...process.env, XDG_STATE_HOME: env.XDG_STATE_HOME }, timeout: 15_000,
    });
    assert.deepEqual(JSON.parse(cleanup), []);
    assert.deepEqual((await planning.api("GET", inboxRoute)).json.data.map(({ id }) => id), [foreign.id]);
    assert.ok((await planning.api("GET", `/api/session/${pending}`)).json.data.time.archived > 0);

    const { stdout: rejected } = await promisify(execFile)("python3", ["-B", "-c", [
      "import json, os, sys",
      "from opencode import OpenCode",
      "worker = OpenCode(os.path.realpath(os.environ['XDG_DATA_HOME']))",
      "request = worker.request",
      "def delay_receipt(method, route, payload=None, **options):",
      "    receipt = request(method, route, payload, **options)",
      "    if ((method == 'POST' and route.endswith('/prompt') and payload.get('resume', True))",
      "            or (method == 'PATCH' and '/inbox/' in route and payload.get('delivery') == 'steer')):",
      "        session = route.split('/')[3]",
      "        request('POST', '/api/experimental/session/' + session + '/wait')",
      "    return receipt",
      "worker.request = delay_receipt",
      "try:",
      "    worker.ask('rewrite fixture', sys.argv[1], {'providerID':'stub', 'id':'m', 'variant':'high'})",
      "except RuntimeError as error:",
      "    print(json.dumps({'error':str(error), 'sessions':worker.sessions, 'cleanup':worker.close()}))",
    ].join("\n"), blockedRequest], {
      cwd: scripts, env: { ...process.env, XDG_STATE_HOME: env.XDG_STATE_HOME, XDG_DATA_HOME: env.XDG_DATA_HOME },
      timeout: 30_000,
    });
    // Let any requested wake finish before delivering the receipt, so cleanup cannot mask a dispatch.
    assert.match(rejected, /"error":/, `the planner accepted the rewritten prompt: ${rejected}\n${planning.log()}`);
    const blocked = JSON.parse(rejected.trim().split("\n").at(-1));
    assert.match(blocked.error, /admitted different prompt content/);
    assert.equal(blocked.sessions.length, 1);
    assert.deepEqual(planning.requests().map((entry) => textOfRole(entry, "user"))
      .filter((text) => text.includes(blockedRequest) || text.includes(changedPrompt)),
    [], "the rejected prompt must never reach the provider");
    assert.deepEqual(blocked.cleanup, []);
    assert.deepEqual((await planning.api("GET", `/api/session/${blocked.sessions[0]}/inbox`)).json.data, []);
    assert.ok(!/\[apana\]|\[logic-test-debug\]/.test(rt.log()));
  });

  async function checkPlannerHandoff(timing, unwritableHandoff = false) {
    const rt = await start({ respond: (request) => {
      const current = request.body.messages.filter(({ role }) => role === "user").at(-1);
      const reportHighUsage = timing === "during a step" &&
        textOfRole({ body: { messages: [current] } }, "user").includes("Retain the original draft step");
      rt.setUsage({ prompt: reportHighUsage ? 99_500 : 1 });
      return { text: '{"findings":[]}' };
    } });
    const { env, base } = rt.terminal();
    const state = join(env.XDG_STATE_HOME, "opencode");
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, "service.json"), JSON.stringify({ url: base, password: env.OPENCODE_SERVER_PASSWORD }));
    const { stdout } = await promisify(execFile)("python3", ["-B", "-c", [
      "import json, sys",
      "from pathlib import Path",
      "from opencode import OpenCode",
      "directory = Path(sys.argv[1]).resolve() / 'workers'",
      "directory.mkdir()",
      "worker = OpenCode(directory)",
      "model = {'providerID':'stub', 'id':'m'}",
      "blocked = sys.argv[3] == 'blocked'",
      "if blocked: (directory.parent / 'handoffs').touch()",
      "with worker.isolate():",
      "    try:",
      "        session, _ = worker.ask('draft', 'Retain the original draft step in the handoff.', model)",
      "        if sys.argv[2] == 'between steps':",
      "            worker.request('POST', f'/api/session/{session}/compact', {})",
      "            worker.request('POST', f'/api/experimental/session/{session}/wait')",
      "        replacement, result = worker.ask('correct', 'Correct only this candidate from the verified evidence.',",
      "                                         model, session, continuation='Correct the same candidate.')",
      "    except RuntimeError as error:",
      "        if not blocked: raise",
      "        replacement, result = None, json.dumps({'error':str(error)})",
      "    finally:",
      "        assert not worker.close()",
      "    def messages(id):",
      "        return worker.request('GET', f'/api/session/{id}/message?order=asc')",
      "    print(json.dumps({'old': session, 'new': replacement, 'reply': json.loads(result),",
      "                      'original': messages(session), 'replay': messages(replacement) if replacement else []}))",
    ].join("\n"), rt.ws, timing, unwritableHandoff ? "blocked" : "writable"], {
      cwd: join(ROOT, "skills", "make-plan2", "scripts"),
      env: plannerEnv(env),
      timeout: 60_000,
    });
    const result = JSON.parse(stdout.trim().split("\n").at(-1));
    await archivedWorkers(join(rt.ws, "workers.db"), [result.old, ...(result.new ? [result.new] : [])]);
    if (unwritableHandoff) {
      assert.equal(result.new, null);
      assert.match(result.reply.error, /Verified OpenCode handoff could not be written/);
      assert.equal(rt.requests().length, 1, "failed handoff must not submit the correction");
      return;
    }
    assert.notEqual(result.old, result.new);
    assert.deepEqual(result.reply, { findings: [] });
    const note = join(rt.ws, "handoffs", result.old, "HANDOFF.md");
    assert.match(readFileSync(note, "utf8"), /Retain the original draft step in the handoff/);
    const original = result.original;
    assert.equal(original.filter(({ type }) => type === "user").length, timing === "between steps" ? 1 : 2);
    const compactions = original.filter(({ type }) => type === "compaction");
    if (timing === "between steps") {
      assert.ok(compactions.some(({ status, error }) => status === "failed" &&
        error?.message?.includes("needs a verified handoff")), JSON.stringify(compactions));
    } else {
      assert.ok(compactions.some(({ reason }) => reason === "auto"), JSON.stringify(compactions));
    }
    assert.ok(compactions.every(({ status }) => status !== "completed"));
    assert.equal(rt.requests().length, 2, "only the draft and the replay reached the provider");
    const messages = result.replay;
    assert.deepEqual(messages.filter(({ type }) => type === "user").length, 1);
    assert.match(messages.find(({ type }) => type === "user").text, /Correct only this candidate from the verified evidence/);
  }

  it("hands off a compacted make-plan2 worker between steps", () => checkPlannerHandoff("between steps"));
  it("hands off a compacted make-plan2 worker during a step", () => checkPlannerHandoff("during a step"));
  it("blocks make-plan2 when the verified worker handoff cannot be written between steps",
    () => checkPlannerHandoff("between steps", true));
  it("blocks make-plan2 when the verified worker handoff cannot be written during a step",
    () => checkPlannerHandoff("during a step", true));

  it("uses the opencode-auto step limit for make-plan2 workers", async () => {
    const models = {
      large: { name: "Large", limit: { context: 1_000_000, output: 4_000 } },
      medium: { name: "Medium", limit: { context: 200_005, output: 4_000 } },
      small: { name: "Small", limit: { context: 1_000_000, input: 100_000, output: 4_000 } },
    };
    const rt = await start({
      env: { OPENCODE_CONFIG_CONTENT: JSON.stringify({ provider: { stub: { models } } }) },
      respond: ({ body }) => {
        const latest = body.messages.filter(({ role }) => role === "user").at(-1);
        const prompt = textOfRole({ body: { messages: latest ? [latest] : [] } }, "user");
        const step = limitsOf(DEFAULTS, windowOf(models[body.model].limit)).step;
        const used = prompt.endsWith("Below the limit.") ? step - 1 : prompt.endsWith("At the limit.") ? step : 2;
        rt.setUsage({ prompt: used - 1, cached: used > 2 ? 1_000 : 0 });
        return { text: '{"findings":[]}' };
      },
    });
    const { env, base } = rt.terminal();
    const state = join(env.XDG_STATE_HOME, "opencode");
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, "service.json"), JSON.stringify({ url: base, password: env.OPENCODE_SERVER_PASSWORD }));
    const { stdout } = await promisify(execFile)("python3", ["-B", "-c", [
      "import json, sys",
      "from pathlib import Path",
      "from opencode import OpenCode",
      "directory = Path(sys.argv[1]) / 'workers'",
      "directory.mkdir()",
      "worker = OpenCode(directory)",
      "models = {name: {'providerID':'stub', 'id':name} for name in sys.argv[2:]}",
      "with worker.isolate():",
      "    worker.check_models(directory.parent, models)",
      "    try:",
      "        for model in models.values():",
      "            before, _ = worker.ask('below', 'Below the limit.', model)",
      "            note = directory.parent / 'handoffs' / before / 'HANDOFF.md'",
      "            assert not note.exists(), 'one token below the limit must not hand off'",
      "            at, reply = worker.ask('at', 'At the limit.', model, before)",
      "            assert at == before and json.loads(reply) == {'findings': []}",
      "            assert note.is_file(), f'{model}: the handoff must exist when the threshold reply returns'",
      "            after, _ = worker.ask('next', 'Continue in a fresh worker.', model, at)",
      "            assert after != at",
      "            messages = worker.request('GET', f'/api/session/{at}/message?order=asc')",
      "            print(json.dumps({'note':str(note), 'messages':messages}))",
      "    finally:",
      "        assert not worker.close()",
    ].join("\n"), realpathSync(rt.ws), ...Object.keys(models)], {
      cwd: join(ROOT, "skills", "make-plan2", "scripts"),
      env: plannerEnv(env),
      timeout: 60_000,
    });
    const sources = stdout.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line));
    assert.equal(sources.length, Object.keys(models).length);
    for (const { messages: original, note } of sources) {
      assert.match(readFileSync(note, "utf8"), /At the limit\./);
      assert.equal(original.filter(({ type }) => type === "user").length, 2);
      assert.ok(original.every(({ type }) => type !== "compaction"), "hand off before native compaction");
    }
    assert.equal(rt.requests().length, 3 * sources.length, "do not replay a successful turn");
  });

  it("waits for the delayed Claude Agent catalog in a new make-plan2 worker directory", async () => {
    const root = tempDir("apana-claude-probe-");
    const probe = join(root, "claude-probe");
    writeFileSync(probe, `#!${process.execPath}
const readline = require("node:readline");
const models = ["sonnet", "haiku", "opus"].map(value => ({
  value, resolvedModel: "claude-" + value, displayName: value,
  description: "Fixture model", supportsEffort: true, supportedEffortLevels: ["low", "medium", "xhigh"],
}));
readline.createInterface({ input: process.stdin }).on("line", line => {
  const { type, request_id, request } = JSON.parse(line);
  if (type !== "control_request") process.exit(1);
  const response = request.subtype === "initialize" ? {
    models, account: { tokenSource: "claude.ai", apiProvider: "firstParty" }, claude_code_version: "2.1.302",
  } : request.subtype === "get_context_usage" ? { rawMaxTokens: 200000 } : undefined;
  const reply = () => console.log(JSON.stringify({
    type: "control_response", response: { subtype: "success", request_id, response },
  }));
  if (request.subtype === "initialize") setTimeout(reply, 3500);
  else reply();
});
`, { mode: 0o700 });
    const rt = await start({
      env: { OPENCODE_CLAUDE_PATH: probe },
    });
    const { env, base } = rt.terminal();
    const project = realpathSync(rt.ws);
    const directory = join(realpathSync(rt.dir), "cold-worker");
    mkdirSync(directory);
    const state = join(env.XDG_STATE_HOME, "opencode");
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, "service.json"), JSON.stringify({ url: base, password: env.OPENCODE_SERVER_PASSWORD }));
    let connected;
    for (let attempt = 0; attempt < 20; attempt++) {
      connected = await rt.api("POST", "/api/integration/claude-agent/connect/external", {
        methodID: "claude-login",
      }, project);
      if (connected.status !== 404) break;
      await wait(200);
    }
    assert.equal(connected.status, 204, connected.text);
    await promisify(execFile)("python3", ["-B", "-c", [
      "import sys",
      "from pathlib import Path",
      "from opencode import OpenCode",
      "models = {model: {'providerID':'claude-agent', 'id':model, 'variant':effort} for model, effort in",
      "          [('sonnet', 'medium'), ('haiku', 'low'), ('opus', 'xhigh')]}",
      "worker = OpenCode(Path(sys.argv[2]))",
      "with worker.isolate(): worker.check_models(Path(sys.argv[1]), models)",
    ].join("\n"), project, directory], {
      cwd: join(ROOT, "skills", "make-plan2", "scripts"),
      env: plannerEnv(env),
      timeout: 60_000,
    });
    assert.equal(rt.requests().length, 0);
  });

  it("writes a blocked make-plan2 result when OpenCode interrupts its shell tool", async () => {
    let command, releaseWorker;
    let workerStarted = false, toolSent = false;
    const released = new Promise((resolve) => { releaseWorker = resolve; });
    const rt = await start({
      env: { npm_config_cache: npmCache },
      respond: async ({ body, tools }) => {
        const prompt = textOfRole({ body }, "user");
        if (prompt.includes("You are a read-only implementation-planning worker.")) {
          workerStarted = true;
          await released;
          return { text: "{}" };
        }
        const tool = tools.find((name) => name === "shell" || name === "bash");
        if (tool && !toolSent && prompt === "Start the cancellation fixture.") {
          toolSent = true;
          return { tool: { name: tool, args: { command, description: "Start the cancellation fixture", timeout: 45_000 } } };
        }
        return { text: "Fixture ready." };
      },
    });
    const { env, base } = rt.terminal();
    const state = join(env.XDG_STATE_HOME, "opencode");
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, "service.json"), JSON.stringify({ url: base, password: env.OPENCODE_SERVER_PASSWORD }));
    const request = join(rt.dir, "request.md");
    writeFileSync(request, "Add a greeting.");
    const git = (...args) => {
      const result = spawnSync("git", ["-C", rt.ws, ...args], { encoding: "utf8", env });
      assert.equal(result.status, 0, result.stderr);
    };
    git("init");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--allow-empty", "-m", "Fixture");
    const run = join(ROOT, "skills", "make-plan2", "scripts", "run.py");
    const args = ["env", "PYTHONDONTWRITEBYTECODE=1", "uv", "run", "--no-project", "--script", run, "--repo", rt.ws,
      "--request", request, "--executor", "stub/m", "--checker", "stub/m", "--reviewer", "stub/m"];
    command = `exec ${args.map((value) => `'${value.replaceAll("'", "'\\''")}'`).join(" ")}`;
    try {
      const session = await rt.session("Cancellation fixture", {
        permissions: [{ action: "*", resource: "*", effect: "allow" }],
      });
      await rt.prompt(session, "Start the cancellation fixture.", { resume: true });
      await until(() => workerStarted, "worker never started");
      const stopped = await rt.api("POST", `/api/session/${session}/interrupt`);
      assert.equal(stopped.json?.interrupted ?? stopped.json?.data?.interrupted, true, stopped.text);
      const out = join(env.XDG_DATA_HOME, "opencode", "apana", "plans", "make-plan2");
      const [folder] = readdirSync(out);
      const resultPath = join(out, folder, "result.json");
      await until(() => existsSync(resultPath), "planner did not finish interrupted cleanup");
      const result = JSON.parse(readFileSync(resultPath, "utf8"));
      assert.equal(result.status, "BLOCKED");
      assert.deepEqual(result.archive_errors, []);
      assert.equal(result.sessions.length, 1);
      await archivedWorkers(join(out, folder, "workers.db"), result.sessions);
      assert.ok(!existsSync(join(out, folder, "plan.json")));
    } finally {
      releaseWorker();
    }
  });

  it("runs review-diff2 from an installed package: clarification, review-only and remediation", { timeout: 240_000 }, async () => {
    const { plugin } = unpackPlugin();
    const reviewer = "You are an independent, read-only code reviewer.";
    const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
    const runner = join(plugin, "skills", "review-diff2", "scripts", "run.py");
    const report = (brief, fixed) => {
      const ids = (kind) => [...brief.split("## Inventory")[1].split("\n## ")[0].matchAll(new RegExp(`^(${kind}\\d+) `, "gm"))].map(([, id]) => id);
      const trace = ["submit.mjs:3 submit: calls add", "queue.mjs:4 add: refuses a duplicate"];
      return {
        behaviors: [{ name: "Duplicate", result: "stored once", trace, test: null, category: fixed ? "guaranteed" : "defect", note: "", defect: fixed ? null : 1, edits: [], question: null }],
        defects: fixed ? [] : [{ id: 1, severity: "high", at: "queue.mjs:4", sequence: "Add an item twice.", expected: "false", actual: "undefined", impact: "submit throws",
          why_tests_miss: "There is no test.", evidence: ["submit.mjs:3"], regression_test: "Add an item twice.", edits: ["e1"], question: null }],
        hunks: [], passing_hunks: ids("h"), files_without_hunks: [], tests: [], useful_tests: [], classes: [], passing_classes: ids("c"), conflicts: [], uncovered: [],
        edits: fixed ? [] : [{ id: "e1", anchor: "queue.mjs:4", requirement: "add returns false", change: "Return false.", expected_result: "submit works", reason: "Requested.",
          evidence: ["queue.mjs:4", "note.txt:2"], depends: [] }],
        approach: fixed ? "" : "Change the value.", network: fixed ? "" : "None.", checks: [], questions: [],
      };
    };
    const commandName = "apana:review-diff2";
    const requirement = "add returns false for a duplicate.";
    const reviewOnly = "Review only. Do not write fixes.";
    const uv = `env PYTHONDONTWRITEBYTECODE=1 uv run --no-project --script ${quote(runner)}`;
    let startReview;
    const rt = await start({
      plugin,
      env: { npm_config_cache: npmCache },
      usage: { prompt: 1000, completion: 20, cached: 400 },
      respond: ({ body, tools }) => {
        const users = body.messages.filter(({ role }) => role === "user").map(textOfMessage);
        if (users[0]?.startsWith(reviewer)) {
          if (users[0].includes("return false;")) return { text: JSON.stringify(report(users[0], true)) };
          return { text: JSON.stringify(users.length === 1 ? { need: [{ read: "note.txt" }] } : report(users[0], false)) };
        }
        const user = users.at(-1);
        const tool = tools.find((name) => name === "shell" || name === "bash");
        if (!tool || !user?.includes(`/${commandName}`)) return { text: "Fixture ready." };
        if (!user.includes(requirement)) return { text: "What should I review?" };
        const results = body.messages.filter(({ role }) => role === "tool").map(textOfMessage);
        const shell = (command) => ({ tool: { name: tool, args: { command, description: "Run review-diff2", timeout: 120_000 } } });
        if (!results.length) return shell(startReview);
        if (results.length === 1) {
          const folder = /^ARCHIVE (.+)\/review\.json$/m.exec(results[0])?.[1];
          if (!folder || !results[0].includes("NEXT edits")) return { text: results[0] };
          if (user.includes(reviewOnly)) return shell(`${uv} report ${quote(folder)}`);
          const edits = { edits: [{ id: "e1", path: "queue.mjs", old: "return undefined;", new: "return false;" }], undrafted: {} };
          return shell(`${uv} resume ${quote(folder)} --check 'node --check queue.mjs' --edits - <<'EOF'\n${JSON.stringify(edits)}\nEOF`);
        }
        return { text: results.at(-1) };
      },
    });

    const { env, base } = rt.terminal();
    const state = join(env.XDG_STATE_HOME, "opencode");
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, "service.json"), JSON.stringify({ url: base, password: env.OPENCODE_SERVER_PASSWORD }), { mode: 0o600 });
    const git = (...args) => {
      const result = spawnSync("git", ["-C", rt.ws, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", ...args], { encoding: "utf8", env });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    const queue = "export const items = [];\n\nexport function add(item) {\n  items.push(item);\n  return true;\n}\n";
    git("init", "--quiet", "-b", "main");
    writeFileSync(join(rt.ws, "queue.mjs"), queue);
    writeFileSync(join(rt.ws, "submit.mjs"), 'import { add } from "./queue.mjs";\n\nexport const submit = (item) => { if (add(item) === undefined) throw new Error("rejected"); };\n');
    writeFileSync(join(rt.ws, "note.txt"), "first\nadd returns false for a duplicate\n");
    git("add", "-A");
    git("commit", "--quiet", "-m", "Queue");
    const head = git("rev-parse", "HEAD");
    writeFileSync(join(rt.ws, "queue.mjs"), queue.replace("  items.push", "  if (items.includes(item)) return undefined;\n  items.push"));
    const diff = git("diff", "HEAD");
    startReview = `${uv} start --repo ${quote(rt.ws)} --requirement - ref main <<'EOF'\n${requirement}\nEOF`;
    const out = join(env.XDG_DATA_HOME, "opencode", "apana", "reviews", "review-diff2");
    const finalText = async (session, line) => until(async () => {
      const text = (await rt.messages(session)).filter(({ type }) => type === "assistant")
        .flatMap(({ content }) => content).filter((part) => part?.type === "text").map(({ text }) => text).at(-1);
      return text?.includes(line) ? text : null;
    }, `the coordinator never delivered ${line}`);
    const run = async (label, args) => {
      const session = await rt.session(label, { permissions: [{ action: "*", resource: "*", effect: "allow" }], model: { providerID: "stub", id: "m" } });
      assert.equal((await rt.command(session, commandName, args)).status, 204);
      return session;
    };
    const reports = (folder, text) => {
      const review = JSON.parse(readFileSync(join(folder, "review.json"), "utf8"));
      for (const pass of review.passes) {
        assert.ok(text.includes(`# Pass ${pass.number}, ${pass.kind}\n\n${pass.markdown}`), `pass ${pass.number} reaches the user whole`);
      }
      return review;
    };
    const headAndIndex = () => {
      assert.equal(git("rev-parse", "HEAD"), head);
      assert.equal(git("diff", "--cached"), "");
    };

    const commands = (await rt.commands()).map(({ name }) => name);
    assert.ok(commands.includes(commandName));
    assert.ok(commands.includes("apana:review-diff"));
    const clarification = await run("Clarify target", "");
    await finalText(clarification, "What should I review?");
    assert.ok(!existsSync(out), "no arguments means no runner");
    const [opening] = rt.mainRequests();
    assert.ok(textOfRole(opening, "user").includes(runner), "the slash command attaches the packaged skill");
    assert.ok(!textOfRole(opening, "system").includes("<id>review-diff2</id>"), "the command is explicit-only");

    const readOnly = await run("Review only", `main\n\n${requirement}\n${reviewOnly}`);
    await settle(rt, 4, 90_000);
    const onlyText = await finalText(readOnly, "# Pass 1, full");
    const [firstRun] = readdirSync(out);
    const readOnlyReview = reports(join(out, firstRun), onlyText);
    assert.deepEqual(readOnlyReview.passes.map(({ kind }) => kind), ["full"]);
    assert.equal(readOnlyReview.pending.action, "edits");
    assert.equal(git("diff", "HEAD"), diff);
    headAndIndex();

    const args = `main\n\n${requirement}`;
    const session = await run("Review and fix", args);
    await settle(rt, 7, 150_000);
    const text = await finalText(session, "# Pass 2, full");
    const [startRequest, editRequest, relayRequest] = rt.mainRequests().slice(-3);
    assert.ok(textOfRole(startRequest, "user").includes(`/${commandName} ${args}`));
    const [packet] = toolResults(editRequest);
    assert.match(packet, /NEXT edits/);
    assert.match(packet, /if \(items\.includes\(item\)\) return undefined/);
    assert.match(toolResults(relayRequest).at(-1), /RESULT APPROVE/);
    assert.match(text, /`node --check queue\.mjs`: exit 0/);
    assert.match(readFileSync(join(rt.ws, "queue.mjs"), "utf8"), /return false;/);
    headAndIndex();

    const folder = join(out, readdirSync(out).find((name) => name !== firstRun));
    const review = reports(folder, text);
    const result = JSON.parse(readFileSync(join(folder, "result.json"), "utf8"));
    assert.deepEqual([result.status, result.version, result.findings, result.archive_errors], ["APPROVE", 2, [], []]);
    assert.deepEqual(result.models, { reviewer: { providerID: "stub", id: "m" } });
    assert.deepEqual(review.passes.map(({ kind }) => kind), ["full", "full"]);
    assert.equal(new Set(result.sessions).size, 2, "each pass is a new session");
    const requests = rt.requests().filter((request) => textOfRole(request, "user").startsWith(reviewer)).slice(-3);
    assert.ok(textOfRole(requests[1], "user").includes("2 add returns false for a duplicate"));
    for (const request of requests) assert.deepEqual((request.body.tools ?? []).filter((tool) => (tool.function?.name ?? tool.name) !== "invalid"), []);
    await archivedWorkers(join(folder, "1", "workers.db"), [result.sessions[0]]);
    await archivedWorkers(join(folder, "2", "workers.db"), [result.sessions[1]]);
    const countUsage = async (archive) => {
      const { stdout } = await promisify(execFile)("python3", ["-B", join(ROOT, "evals", "review-diff2", "usage.py"), "--run", archive,
        "--db", join(env.XDG_DATA_HOME, "opencode", "opencode.db"), "--session", session], { encoding: "utf8" });
      return JSON.parse(stdout);
    };
    const usage = await countUsage(folder);
    assert.equal(usage.by_role.reviewer.requests, 3);
    assert.equal(usage.by_role.coordinator.requests, 3);
    assert.deepEqual([usage.complete, usage.input, usage.cached, usage.output], [true, 6000, 2400, 120]);
    const incomplete = tempDir("apana-review-no-workers-");
    writeFileSync(join(incomplete, "review.json"), JSON.stringify(review));
    const partial = await countUsage(incomplete);
    assert.equal(partial.complete, false);
    assert.deepEqual(partial.gaps, [...result.sessions].sort().map((id) => `${id}: missing reviewer archive`));
  });

  it("blocks make-plan2 before dispatch if model resolution or credential storage cannot be verified", async () => {
    const models = (suffix, effort) => ({
      alias: { name: "Alias", id: `${suffix}-model`, limit: { context: 100_000, output: 4_000 } },
      effort: { name: "Effort", limit: { context: 100_000, output: 4_000 },
        variants: { selected: { reasoningEffort: effort } } },
    });
    const planning = await start({
      respond: ({ body }) => ({
        text: JSON.stringify(JSON.stringify(body.messages).includes("Check generated language only") ? { english: true } :
          { investigations: [{ question: "Inspect the project", references: [] }] }),
      }),
    });
    const global = JSON.parse(readFileSync(join(planning.dir, "config/opencode/opencode.jsonc"), "utf8")).provider.stub;
    const config = (path, selected) => writeFileSync(join(planning.dir, path), JSON.stringify({
      provider: { stub: { ...global, models: { ...global.models, ...selected } } },
    }));
    config("ws/opencode.json", { ...models("project", "high"),
      "project-only": { name: "Project only", limit: { context: 100_000, output: 4_000 } } });
    config("data/opencode.json", models("worker", "low"));
    await planning.restart();
    const { env, base } = planning.terminal();
    const state = join(env.XDG_STATE_HOME, "opencode");
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, "service.json"), JSON.stringify({ url: base, password: env.OPENCODE_SERVER_PASSWORD }), { mode: 0o600 });
    const ticket = "FIXTURE_TASK_NEVER_SUBMITTED_FOR_MISMATCH";
    const request = join(planning.dir, "request.md");
    writeFileSync(request, ticket);
    const catalog = async (directory) => {
      const { status, json } = await planning.api("GET", `/api/model?${new URLSearchParams({ "location[directory]": realpathSync(directory) })}`);
      assert.equal(status, 200);
      assert.equal(realpathSync(json.location.directory), realpathSync(directory));
      return Object.fromEntries(json.data.filter(({ providerID }) => providerID === "stub").map((model) => [model.id, model]));
    };
    const project = await until(async () => {
      const current = await catalog(planning.ws);
      return current.alias && current;
    }, "target model catalog did not load");
    const isolated = await until(async () => {
      const current = await catalog(env.XDG_DATA_HOME);
      return current.alias && current;
    }, "isolated model catalog did not load");
    assert.ok(project["project-only"] && !isolated["project-only"],
      `target aliases: ${Object.keys(project)}; isolated aliases: ${Object.keys(isolated)}`);
    assert.equal(project.alias.modelID, "project-model");
    assert.equal(isolated.alias.modelID, "worker-model");
    assert.notDeepEqual(project.effort.variants, isolated.effort.variants);
    const failures = [];
    for (const [role, model] of [["reviewer", "project-only"], ["executor", "alias"], ["checker", "effort#selected"]]) {
      const { code, stdout, stderr } = await promisify(execFile)("uv", ["run", "--no-project", "--script",
        join(ROOT, "skills/make-plan2/scripts/run.py"), "--repo", planning.ws, "--request", request,
        ...["executor", "checker", "reviewer"].flatMap((key) => [`--${key}`, `stub/${role === key ? model : "m"}`])],
       { env: plannerEnv(env),
        timeout: 90_000 }).then((run) => ({ code: 0, ...run }), ({ code, stdout, stderr }) => ({ code, stdout, stderr }));
      const resultPath = stdout.split("\n").find((line) => line.startsWith("BLOCKED "))?.slice("BLOCKED ".length);
      assert.equal(code, 1, `${stdout}\n${stderr}`);
      assert.ok(resultPath, `${stdout}\n${stderr}`);
      const result = JSON.parse(readFileSync(resultPath, "utf8"));
      const calls = planning.requests().filter(({ body }) => JSON.stringify(body.messages).includes(ticket));
      if (result.sessions.length || calls.length || !result.error.includes(`${role} model`)) {
        failures.push({ role, error: result.error, sessions: result.sessions.length, taskReachedProvider: calls.length > 0 });
      }
    }
    assert.deepEqual(failures, [], "each unavailable or differing role must be rejected before task admission");

    const affected = { executor: "alias", checker: "effort#selected", reviewer: "project-only" };
    for (const [status, choices] of [["BLOCKED", affected], ["READY", {}]]) {
      const { code, stdout, stderr } = await promisify(execFile)("uv", ["run", "--no-project", "--script",
        join(ROOT, "skills/make-plan2/scripts/run.py"), "--repo", planning.ws, "--check-models-only",
        ...Object.keys(affected).flatMap((role) => [`--${role}`, `stub/${choices[role] ?? "m"}`])],
      { env: plannerEnv(env), timeout: 90_000 }).then((run) => ({ code: 0, ...run }), ({ code, stdout, stderr }) => ({ code, stdout, stderr }));
      assert.equal(code, status === "READY" ? 0 : 1, `${stdout}\n${stderr}`);
      const resultPath = stdout.split("\n").find((line) => line.startsWith(`${status} `))?.slice(status.length + 1);
      assert.ok(resultPath, `${stdout}\n${stderr}`);
      const result = JSON.parse(readFileSync(resultPath, "utf8"));
      assert.equal(result.status, status);
      assert.deepEqual(result.sessions, []);
      assert.deepEqual(result.archive_errors, []);
      for (const [role, model] of Object.entries(choices)) assert.ok(result.error.includes(`${role} = stub/${model}`), result.error);
      if (status === "BLOCKED") {
        assert.match(result.error, /model\.modelID/);
        assert.match(result.error, /model\.variant/);
        assert.doesNotMatch(result.error, /project-model|worker-model/);
      }
      assert.ok(!existsSync(join(resultPath, "..", "plan.json")));
      assert.ok(!existsSync(join(resultPath, "..", "evidence.md")));
    }

    const { stdout, code, stderr } = await promisify(execFile)("uv", ["run", "--no-project", "--script",
      join(ROOT, "skills/make-plan2/scripts/run.py"), "--repo", planning.ws, "--request", request,
      "--executor", "stub/m", "--checker", "stub/m", "--reviewer", "stub/m"], {
      env: { ...plannerEnv(env), OPENCODE_DB: join(planning.dir, "unavailable.db") }, timeout: 30_000,
    }).then((run) => ({ code: 0, ...run }), ({ code, stdout, stderr }) => ({ code, stdout, stderr }));
    assert.equal(code, 1, stderr);
    const blocked = stdout.split("\n").find((line) => line.startsWith("BLOCKED "))?.slice("BLOCKED ".length);
    assert.ok(blocked, `${stdout}\n${stderr}`);
    const result = JSON.parse(readFileSync(blocked, "utf8"));
    assert.match(result.error, /credential database is unavailable/);
    assert.deepEqual(result.sessions, []);
    assert.equal(planning.requests().length, 0, "an unverified worker must never dispatch the task");
  });
});

it("dispatches the make-plan2 fixture suite in CI after setting up uv", () => {
  const { scripts } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const dependency = "langgraph==1.3.6";
  assert.equal(scripts["test:make-plan2"],
    `uv run --no-project --with ${dependency} python -B skills/make-plan2/scripts/test_run.py`);
  const runner = readFileSync(join(ROOT, "skills", "make-plan2", "scripts", "run.py"), "utf8");
  assert.ok(runner.split("\n").includes(`# dependencies = ["${dependency}"]`));
  const steps = readFileSync(join(ROOT, ".github", "workflows", "ci.yml"), "utf8").split("\n");
  const setup = steps.findIndex((line) => /^ {8}uses: astral-sh\/setup-uv@[a-f0-9]{40}(?: #.*)?$/.test(line));
  const invoke = steps.indexOf("        run: npm run test:make-plan2");
  assert.ok(setup >= 0 && invoke > setup, "CI must set up uv before invoking npm run test:make-plan2");
});
