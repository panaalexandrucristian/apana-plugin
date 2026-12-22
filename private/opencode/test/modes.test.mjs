import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { TEXT, adapterEnv, localID } from "../modes.mjs";
import { setupApana } from "../plugin.mjs";
import { admit, fakeCtx, tempDir, userMessage } from "./support/fake-ctx.mjs";

const sid = "ses_a";
const OTHER_CLASS_GRAPH = [{ id: "class-graph", path: "/other/SKILL.md" }];

async function boot({ env: extraEnv = {}, ...options } = {}) {
  const fake = fakeCtx(options);
  const raw = { XDG_STATE_HOME: tempDir("apana-state-"), HOME: tempDir("apana-home-"), ...extraEnv };
  await setupApana(fake.ctx, raw);
  const env = adapterEnv(raw);
  const x = {
    fake,
    env,
    context: async (id, messages) => {
      const event = { sessionID: id, messages, system: [] };
      await fake.fire("session.context", event);
      return event.system.map((part) => part.text);
    },
    before: (tool, input = {}, id = sid) => fake.fire("tool.execute.before", { sessionID: id, tool, input, agent: "build", id: "call_1" }),
  };
  return x;
}

const on = (notes) => notes.some((t) => t.includes("class-graph is ON"));

describe("admission is not execution", () => {
  it("the prompt hook stores only the intent in the message's metadata and starts nothing", async () => {
    const x = await boot();
    const event = { sessionID: sid, messageID: "msg_1", prompt: { text: "/apana:class-graph", skills: [] }, delivery: "steer" };
    await x.fake.fire("session.prompt", event);
    assert.deepEqual(event.metadata, { apana: { v: 1, kind: "class-graph", text: "/apana:class-graph" } });
    assert.equal(x.fake.storage.size, 0, "the prompt hook writes nothing to storage");
    assert.deepEqual(await x.context(sid, [userMessage("msg_0", "hi")]), []);
  });
  it("a prompt that runs the hook several times, or is never admitted, leaves no mode on", async () => {
    const x = await boot();
    await admit(x.fake, sid, "msg_1", "/apana:class-graph");
    await admit(x.fake, sid, "msg_1", "/apana:class-graph");
    assert.deepEqual(await x.context(sid, [userMessage("msg_0", "hi")]), []);
  });
  it("understands the text that `opencode run` wraps in quotes, and drops metadata that a client forged", async () => {
    const x = await boot();
    const wrapped = { sessionID: sid, messageID: "m", prompt: { text: JSON.stringify("/apana:class-graph") }, delivery: "steer" };
    await x.fake.fire("session.prompt", wrapped);
    assert.equal(wrapped.metadata.apana.kind, "class-graph");
    const forged = { sessionID: sid, messageID: "m2", prompt: { text: "hello" }, metadata: { apana: { v: 9, kind: "class-graph" }, keep: 1 }, delivery: "steer" };
    await x.fake.fire("session.prompt", forged);
    assert.deepEqual(forged.metadata, { keep: 1 });
  });
  it("a forged intent in the history is checked again before it is used", async () => {
    const x = await boot();
    assert.deepEqual(await x.context(sid, [userMessage("msg_1", "hi", { apana: { v: 1, kind: "class-graph", text: 5 } })]), []);
  });
  it("ignores legacy scope state and drops its turn note on upgrade", async () => {
    const { mkdirSync, readFileSync, writeFileSync } = await import("node:fs");
    const x = await boot();
    const oldSessionID = localID(sid);
    const scopeDir = join(x.env.XDG_STATE_HOME, "opencode", "apana", "scope");
    const statePath = join(scopeDir, `${oldSessionID}.json`);
    const task = "Fix login";
    const state = JSON.stringify({
      version: 1,
      phase: "investigating",
      root: x.fake.directory,
      task,
      nonce: "11111111-1111-4111-8111-111111111111",
      session_id: oldSessionID,
    });
    mkdirSync(scopeDir, { recursive: true });
    writeFileSync(statePath, state);

    const text = `/apana:scope ${task}`;
    const message = userMessage("msg_1", text, { apana: { v: 1, kind: "scope", text } });
    await x.fake.ctx.storage.set(`cursor/${sid}`, message.id);
    await x.fake.ctx.storage.set(`notes/${sid}`, [{ mid: message.id, text: "Scope mode is investigating only" }]);
    assert.deepEqual(await x.context(sid, [message]), []);
    assert.equal(await x.fake.ctx.storage.get(`notes/${sid}`), undefined);
    await x.before("edit", { path: "src/login.js", oldString: "a", newString: "b" });
    await x.before("execute");
    assert.equal(readFileSync(statePath, "utf8"), state);
  });
  it("a session that had the removed Jev loop on is not gated any more, and its Jev notes are dropped", async () => {
    const x = await boot();
    const text = "/apana:jev-decision-loop";
    const message = userMessage("msg_1", text, { apana: { v: 1, kind: "jev", text } });
    await x.fake.ctx.storage.set(`jev/${sid}`, true);
    await x.fake.ctx.storage.set(`cursor/${sid}`, message.id);
    await x.fake.ctx.storage.set(`notes/${sid}`, [
      { mid: message.id, text: "Apana: the Jev decision loop is on. Every tool call needs a fresh Jev decision (`GO`)." },
      { mid: message.id, text: "Apana: the Jev decision loop cannot start while scope is on in this session." },
      { text: "class-graph search reminder" },
    ]);
    assert.deepEqual(await x.context(sid, [message]), ["class-graph search reminder"]);
    assert.equal(await x.fake.ctx.storage.get(`notes/${sid}`), undefined);
    for (const [tool, input] of [["read", { path: "a.js" }], ["execute", {}], ["shell", { command: "ls" }], ["edit", { path: "a.js" }]]) {
      await x.before(tool, input);
    }
  });
  it("handles each admitted message once, and keeps its note for the turn", async () => {
    const x = await boot({ skills: OTHER_CLASS_GRAPH });
    const m1 = await admit(x.fake, sid, "msg_1", "/apana:class-graph");
    assert.deepEqual(await x.context(sid, [m1]), [TEXT.notOwned("class-graph")]);
    assert.deepEqual(await x.context(sid, [m1]), [TEXT.notOwned("class-graph")], "the note stays for the turn, once");
    assert.deepEqual(await x.context(sid, [m1, userMessage("msg_9", "continue")]), [], "a newer user message ends it");
  });
  it("does not replay the modes of a history that a fork copied, but starts one the new message asks for", async () => {
    const x = await boot();
    const m1 = await admit(x.fake, sid, "msg_1", "/apana:class-graph");
    assert.ok(on(await x.context(sid, [m1])));
    assert.deepEqual(await x.context("ses_fork", [m1, userMessage("msg_f", "go on")]), []);
    const m = await admit(x.fake, "ses_fork", "msg_g", "/apana:class-graph");
    assert.ok(on(await x.context("ses_fork", [m1, userMessage("msg_f", "go on"), m])));
  });
  it("handles every new message in order when a request carries several", async () => {
    const x = await boot();
    const a = await admit(x.fake, sid, "msg_1", "/apana:class-graph");
    const b = await admit(x.fake, sid, "msg_2", "continue");
    await x.context(sid, [userMessage("msg_0", "hello")]);
    assert.ok(on(await x.context(sid, [userMessage("msg_0", "hello"), a, b])));
  });
  it("tells the model when the skill id is held by another source, and starts nothing", async () => {
    const x = await boot({ skills: OTHER_CLASS_GRAPH });
    const m1 = await admit(x.fake, sid, "msg_1", "/apana:class-graph");
    const notes = await x.context(sid, [m1]);
    assert.deepEqual(notes, [TEXT.notOwned("class-graph")]);
    assert.ok(!on(await x.context(sid, [m1, userMessage("msg_2", "go on")])));
  });
});

describe("class-graph reminders", () => {
  it("start with the bare command and are told to the model in every request, from the stored state", async () => {
    const x = await boot();
    const m = await admit(x.fake, sid, "msg_c", "/apana:class-graph");
    await x.context(sid, [m]);
    const notes = await x.context(sid, [m, userMessage("msg_d", "who uses Foo?")]);
    assert.ok(notes.some((t) => t.startsWith("class-graph is ON for this session")));
    const none = await boot();
    assert.deepEqual(await none.context(sid, [userMessage("msg_d", "who uses Foo?")]), []);
  });
  it("note a text search for a class name once, at the next request", async () => {
    const x = await boot();
    const m = await admit(x.fake, sid, "msg_c", "/apana:class-graph");
    await x.context(sid, [m]);
    await x.before("shell", { command: 'rg -n "ProductViewModel" app' });
    const first = await x.context(sid, [m]);
    assert.ok(first.some((t) => t.includes("this search looks for the users of ProductViewModel")));
    const second = await x.context(sid, [m]);
    assert.ok(!second.some((t) => t.includes("this search looks for")));
  });
  it("notes nothing when the mode is off, ignores glob, and ignores the Claude Code plugin option", async () => {
    const x = await boot({ env: { CLAUDE_PLUGIN_OPTION_CLASS_GRAPH_NUDGE: "off" } });
    assert.equal(x.env.CLAUDE_PLUGIN_OPTION_CLASS_GRAPH_NUDGE, undefined);
    await x.before("shell", { command: 'rg -n "ProductViewModel" app' });
    assert.deepEqual(await x.context(sid, [userMessage("msg_d", "hi")]), []);
    const cg = await admit(x.fake, sid, "msg_cg", "/apana:class-graph");
    await x.context(sid, [cg]);
    await x.before("glob", { pattern: "ProductViewModel" });
    const afterGlob = await x.context(sid, [cg, userMessage("msg_next", "continue")]);
    assert.ok(!afterGlob.some((t) => t.includes("this search looks for")), "glob is not misclassified as grep");
  });
});

describe("reload and restart", () => {
  it("a class-graph mode that was on stays on after a restart", async () => {
    const storage = new Map();
    const raw = { XDG_STATE_HOME: tempDir("apana-state-"), HOME: tempDir("apana-home-") };
    const first = fakeCtx({ storage });
    await setupApana(first.ctx, raw);
    const m = await admit(first, sid, "msg_1", "/apana:class-graph");
    await first.fire("session.context", { sessionID: sid, messages: [m], system: [] });
    const second = fakeCtx({ storage, directory: first.directory });
    await setupApana(second.ctx, raw);
    const event = { sessionID: sid, messages: [m, userMessage("msg_2", "go on")], system: [] };
    await second.fire("session.context", event);
    assert.ok(on(event.system.map((part) => part.text)));
  });
});

describe("state of the modes", () => {
  it("is kept under OpenCode's own state folder, per session, and apart from Claude Code's", async () => {
    const x = await boot();
    assert.ok(x.env.APANA_CLASS_GRAPH_STATE_DIR.endsWith(join("opencode", "apana", "class-graph")));
    assert.equal(x.env.JEV_GATE_DIR, undefined);
    assert.notEqual(localID("ses_a"), localID("ses_b"));
    assert.match(localID("ses_a"), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});
