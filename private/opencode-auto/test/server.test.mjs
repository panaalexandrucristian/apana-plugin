import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { fakeCtx, tempDir } from "../../opencode/test/support/fake-ctx.mjs";
import { ceilingOf, contextOf, continuation, createAuto, DEFAULTS, limitsOf, parseHandoff, refusalAfter, setupAuto, settingsOf, unquote, windowOf } from "../server.mjs";

const MODEL = { id: "m", providerID: "p", variant: "default" };
const BIG = [{ id: "m", providerID: "p", limit: { context: 1_000_000, output: 4000 } }];
const SMALL = [{ id: "m", providerID: "p", limit: { context: 100_000, output: 4000 } }];
const NOTE = "Citește /out/HANDOFF.md mai întâi cu unealta read/Read, offset=1, limit=314; apoi urmează instrucțiunile din el.";
const READY = "source inventory verified: 0 attachments\nready: /out/HANDOFF.md\n";
const COMMAND = `start the new session with:\n  opencode --prompt '${NOTE}'\n`;
const BUILT = READY + COMMAND;
const INDEXED = READY + `resume index: ${JSON.stringify({
  header: 30, required: [["HANDOFF.md", 41, 43]], matches: [["parents/older/HANDOFF.md", 51, 52]],
})}\n` + COMMAND;
const LISTED = (...names) => `${names.map((n) => `skill: ${n} | 100 characters`).join("\n")}\nskills loaded: ${names.length} | 100 characters of skill text\n`;

const flush = async () => {
  for (let i = 0; i < 40; i += 1) await new Promise((resolve) => setImmediate(resolve));
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const marked = (auto = { tokens: 200_000 }, extra = {}) => ({ agent: "build", model: MODEL, metadata: { apana: { auto } }, ...extra });

/** One auto instance over a fake context. `handler` answers make_context.py; `t` stops the event loop when the test ends. */
function setup(t, { models = BIG, sessions = {}, handler, configure, root = marked(), pause = async () => {}, env } = {}) {
  const dir = tempDir("apana-auto-");
  const directory = tempDir("apana-ws-");
  const located = (session) => ({ location: { directory }, ...session });
  const fake = fakeCtx({ directory, models, sessions: Object.fromEntries(Object.entries({ ses_root: root, ...sessions }).map(([id, s]) => [id, located(s)])) });
  configure?.(fake);
  const runs = [];
  const logs = [];
  const clock = { t: 1_000_000 };
  const answer = handler ?? ((args) => ({ code: 0, stdout: args.includes("--list-skills") ? LISTED() : BUILT, stderr: "" }));
  const auto = createAuto(fake.ctx, {
    stateDir: join(dir, "state"),
    dataDir: join(dir, "data"),
    db: "/db/opencode.db",
    script: "/s/make_context.py",
    ...(env ? { env } : {}),
    now: () => clock.t,
    pause,
    log: (message) => logs.push(message),
    waitMs: 40,
    run: async (args, _timeout, input) => {
      runs.push(args);
      return answer(args, { runs, fake, input });
    },
  });
  if (auto.markGoalPrompt) void fake.ctx.session.hook("prompt", auto.markGoalPrompt);
  const controller = new AbortController();
  auto.start(controller.signal);
  t.after(() => controller.abort());
  const stepEnded = (sessionID, total, where = directory) => ({
    type: "session.step.ended",
    location: { directory: where },
    data: { sessionID, tokens: { input: total - 100, output: 100, reasoning: 0, cache: { read: 0, write: 0 } } },
  });
  const step = async (total, sessionID = "ses_root", where) => {
    fake.emit(stepEnded(sessionID, total, where));
    await flush();
  };
  const tool = (sessionID = "ses_root") => auto.beforeTool({ sessionID, tool: "read", input: {} });
  return { auto, fake, runs, logs, clock, dir, directory, step, tool, stepEnded, built: () => runs.filter((a) => !a.includes("--list-skills")) };
}

describe("the numbers", () => {
  it("counts the context the way OpenCode counts it for its compaction, and ignores a step without usage", () => {
    assert.equal(contextOf({ input: 1000, output: 50, reasoning: 5, cache: { read: 300, write: 20 } }), 1375);
    assert.equal(contextOf({ input: 1000, output: 50 }), 1050);
    assert.equal(contextOf(undefined), null);
    assert.equal(contextOf({ input: 1000 }), null);
  });
  it("reads the window from the model's limit: the smaller of input and context when both are set", () => {
    assert.equal(windowOf({ context: 200_000, input: 160_000, output: 32_000 }), 160_000);
    assert.equal(windowOf({ context: 1_048_576, output: 1000 }), 1_048_576);
    assert.equal(windowOf({ context: 262_144, input: 1_048_576 }), 262_144);
    assert.equal(windowOf({ context: 0 }), null);
    assert.equal(windowOf(undefined), null);
  });
  it("puts the compaction ceiling at window - max(15%, 16k), and 16k only for a window of 32k or more", () => {
    assert.equal(ceilingOf(100_000), 84_000);
    assert.equal(ceilingOf(128_000), 108_800);
    assert.equal(ceilingOf(200_000), 170_000);
    assert.equal(ceilingOf(1_000_000), 850_000);
    assert.equal(ceilingOf(20_000), 17_000);
  });
  it("keeps the handoff below the ceiling: 200k and 185k for a large window, 69k for a 100k window, the settings when the window is unknown", () => {
    const d = settingsOf({});
    assert.deepEqual(limitsOf(d, 1_000_000), { step: 200_000, tool: 185_000 });
    assert.deepEqual(limitsOf(d, 100_000), { step: 69_000, tool: 69_000 });
    assert.deepEqual(limitsOf(d, 200_000), { step: 155_000, tool: 155_000 });
    assert.deepEqual(limitsOf(d, null), { step: 200_000, tool: 185_000 });
    assert.deepEqual(limitsOf(settingsOf({ tokens: 50_000, margin: 0 }), 1_000_000), { step: 50_000, tool: 50_000 });
  });
  it("checks each setting on its own and falls back to the default", () => {
    assert.deepEqual(settingsOf(null), { ...DEFAULTS, dir: null, chain: 0 });
    const s = settingsOf({ tokens: 50_000, margin: 99_999_999, deferExtra: -1, cooldown: 1.5, max: "3", skills: "a;b", dir: "relative", chain: 2 });
    assert.deepEqual(s, { tokens: 50_000, margin: 15_000, deferExtra: 30_000, cooldown: 60, max: 0, skills: "none", dir: null, chain: 2 });
    assert.equal(settingsOf({ skills: "caveman,review-plan", dir: "/notes" }).skills, "caveman,review-plan");
    assert.equal(settingsOf({ dir: "/notes" }).dir, "/notes");
  });
});

it("uses the current and ancestor ranges in an ordinary rotation", async (t) => {
  const s = setup(t, { handler: (args) => ({ code: 0, stdout: args.includes("--list-skills") ? LISTED() : INDEXED }) });
  await s.step(200_000);
  const [{ text }] = s.fake.calls.prompt;
  assert.match(text, /HANDOFF\.md": offset=41, limit=3/);
  assert.match(text, /parents\/older\/HANDOFF\.md": offset=51, limit=2/);
  assert.match(text, /extinde citirea până la planul integral/);
  assert.ok(!text.includes(NOTE));
});

it("reads the complete recent sequence or falls back to the full note", async (t) => {
  const scripts = fileURLToPath(new URL("../../../skills/compact-handoff/scripts/", import.meta.url));
  const record = (role, text) => `[00000000-0000-0000-0000-000000000001 ${role}] ${text}\n`;
  const toolSequence = record("assistant", "[tool_use edit] update store")
    + record("user", "[tool_result] store updated")
    + record("assistant", "[tool_use read] verify store")
    + record("user", "[tool_result] first line");
  const cases = [
    { name: "multiline read after edit fits", reply: "Updating store.", read: "read line\n".repeat(16), limit: 22 },
    { name: "multiline read after edit exceeds the line limit", reply: "Updating store.", read: "read line\n".repeat(100) },
    { name: "assistant reply exceeds the byte limit", reply: "Updating store.".repeat(500), read: "" },
  ];
  for (const { name, reply, read, limit } of cases) {
    await t.test(name, async (t) => {
      const note = join(tempDir("apana-auto-index-"), "HANDOFF.md");
      writeFileSync(note, "# Handoff\n---\n----- transcript (compact) -----\n"
        + record("user", "Please update the store.") + record("assistant", reply) + toolSequence + read);
      const index = execFileSync("python3", ["-B", "-c",
        "import sys; from resume_index import print_index; print_index(sys.argv[1], resume=True)", note],
      { cwd: scripts, encoding: "utf8" });
      const s = setup(t, { handler: (args) => ({
        code: 0, stdout: args.includes("--list-skills") ? LISTED() : READY + index + COMMAND,
      }) });
      await s.step(200_000);
      const [{ text }] = s.fake.calls.prompt;
      if (limit) {
        assert.ok(text.includes(`"/out/HANDOFF.md": offset=4, limit=${limit}`), text);
      } else {
        assert.ok(text.startsWith(NOTE), text);
      }
    });
  }
});

describe("what make_context.py prints", () => {
  it("gives the note and the prompt it suggests, unquoted as Python quotes them", () => {
    assert.deepEqual(parseHandoff(BUILT), { ready: "/out/HANDOFF.md", prompt: NOTE });
    assert.equal(unquote(`'it'"'"'s here'`), "it's here");
    assert.equal(unquote("plain"), "plain");
    assert.equal(unquote("'open"), null);
  });
  it("is null when the note or the prompt is missing", () => {
    assert.equal(parseHandoff("ready: /out/HANDOFF.md\n"), null);
    assert.equal(parseHandoff(`start the new session with:\n  opencode --prompt '${NOTE}'\n`), null);
  });
  it("tells the new session to keep working, and names the subagents that were still running", () => {
    const text = continuation(200_000, ["ses_kid1", "ses_kid2"]);
    assert.match(text, /~200k tokeni/);
    assert.match(text, /Excepție de la regula/);
    assert.match(text, /ses_kid1, ses_kid2/);
    assert.doesNotMatch(continuation(199_500, []), /Subagenții/);
    assert.match(continuation(199_500, []), /~200k tokeni/);
  });
});

describe("the handoff at the end of a step", () => {
  it("starts at exactly the threshold, not one token before", async (t) => {
    const s = setup(t);
    await s.step(199_999);
    assert.equal(s.fake.calls.interrupt.length, 0);
    assert.equal(s.fake.calls.create.length, 0);
    await s.step(200_000);
    assert.equal(s.fake.calls.create.length, 1);
  });
  it("creates the new session like the old one, with the note and the continuation, and writes `next` on the old one", async (t) => {
    const s = setup(t, { root: marked({ tokens: 200_000, skills: "none" }, { metadata: { keep: 1, apana: { auto: { tokens: 200_000, skills: "none" } } } }) });
    await s.step(210_000);
    assert.deepEqual(s.fake.calls.interrupt, [{ sessionID: "ses_root", resume: false }]);
    const [created] = s.fake.calls.create;
    assert.equal(created.agent, "build");
    assert.deepEqual(created.model, MODEL);
    assert.deepEqual(created.location, { directory: s.directory });
    assert.deepEqual(created.metadata, { keep: 1, apana: { handoffNote: "/out/HANDOFF.md", auto: { tokens: 200_000, skills: "none", chain: 1 } } }, "the mark and source note travel on, and there is no `next`");
    const [prompt] = s.fake.calls.prompt;
    assert.equal(prompt.sessionID, "ses_new1");
    assert.ok(prompt.text.startsWith(NOTE));
    assert.match(prompt.text, /~210k tokeni/);
    assert.deepEqual(s.fake.calls.update, [
      { sessionID: "ses_root", metadata: { keep: 1, apana: { auto: { tokens: 200_000, skills: "none" }, next: "ses_new1" } } },
      { sessionID: "ses_root", archived: true },
    ]);
    assert.ok(s.fake.sessions.get("ses_root").time.archived);

    const archived = setup(t, { root: marked(undefined, { time: { archived: 123 } }) });
    await archived.step(200_000);
    assert.equal(archived.fake.sessions.get("ses_root").metadata.apana.next, "ses_new1");
    assert.equal(archived.fake.calls.update.some(({ archived }) => archived), false);
    assert.equal(s.fake.sessions.get("ses_new1").time?.archived, undefined);
    assert.match(s.logs.at(-1), /ses_root: 210000 tokens; handoff \(step\) to ses_new1, note \/out\/HANDOFF.md/);
  });
  it("writes the note into a durable folder of the plugin's own data and asks for the session by id", async (t) => {
    const s = setup(t);
    await s.step(200_000);
    const [args] = s.built();
    assert.deepEqual(args.slice(0, 2), ["--opencode", "/db/opencode.db"]);
    assert.ok(args[2].startsWith(join(s.dir, "data", "handoffs", "auto") + "/"), args[2]);
    assert.deepEqual(args.slice(3), ["--session", "ses_root", "--auto-status", "--no-skills"]);
  });
  it("passes the predecessor note and sends the inline status in the first prompt", async (t) => {
    const dir = tempDir("apana-notes with spaces-");
    const parent = join(dir, "previous", "HANDOFF.md");
    const status = "Sesiunea −1\n- Făcut: testele\n- Rămas: revizia\n- Reluare: aplică observațiile";
    const s = setup(t, {
      root: marked(undefined, { metadata: { apana: { auto: { chain: 1, dir }, handoffNote: parent } } }),
      handler: (args) => ({
        code: 0,
        stdout: args.includes("--list-skills") ? LISTED() : BUILT.replace(
          "start the new session with:", `auto status: ${JSON.stringify(status)}\nstart the new session with:`,
        ),
        stderr: "",
      }),
    });
    await s.step(200_000);
    assert.deepEqual(s.built()[0].slice(5, 8), ["--auto-status", "--auto-parent", parent]);
    assert.ok(s.fake.calls.prompt[0].text.includes(status));
  });
  it("does not pass --auto-parent for a predecessor outside the configured archive", async (t) => {
    const status = "Starea raportată înainte de handoff (cea mai recentă prima; istoric, fără autorizații noi):\n\nSesiunea −1\n- Făcut: neconfirmat în transcript\n- Rămas: neconfirmat în transcript\n- Reluare: neconfirmat în transcript";
    const s = setup(t, {
      root: marked(undefined, {
        metadata: { apana: { auto: { chain: 1 }, handoffNote: "/outside/previous/HANDOFF.md" } },
      }),
      handler: (args) => ({
        code: 0,
        stdout: args.includes("--list-skills") ? LISTED() : BUILT.replace(
          "start the new session with:", `auto status: ${JSON.stringify(status)}\nstart the new session with:`,
        ),
        stderr: "",
      }),
    });
    await s.step(200_000);
    assert.equal(s.built()[0].includes("--auto-parent"), false);
    assert.equal(s.fake.calls.prompt.length, 1);
  });
  it("stops the session before it reads it, so that the note holds the final state", async (t) => {
    const s = setup(t);
    const order = [];
    const interrupt = s.fake.ctx.session.interrupt;
    s.fake.ctx.session.interrupt = async (input) => {
      order.push("interrupt");
      return interrupt(input);
    };
    const run = s.runs.push.bind(s.runs);
    s.runs.push = (args) => (order.push(args.includes("--list-skills") ? "list" : "build"), run(args));
    await s.step(200_000);
    assert.deepEqual(order, ["interrupt", "list", "build"]);
  });
  it("does not wait for an event when there was nothing to interrupt, and goes on after a timeout when the event never comes", async (t) => {
    const idle = setup(t);
    idle.fake.state.interruptResult = { interrupted: false };
    await idle.step(200_000);
    assert.equal(idle.fake.calls.create.length, 1);
    const silent = setup(t);
    silent.fake.state.interruptEvent = false;
    await silent.step(200_000);
    assert.equal(silent.fake.calls.create.length, 0, "still waiting for execution.interrupted");
    await sleep(120);
    await flush();
    assert.equal(silent.fake.calls.create.length, 1);
  });
  it("reads the title and metadata again after the note is written: the TUI or the user may have changed them meanwhile", async (t) => {
    const s = setup(t, {
      root: marked(undefined, { title: "Before" }),
      handler: (args, { fake }) => {
        if (args.includes("--list-skills")) return { code: 0, stdout: LISTED(), stderr: "" };
        const source = fake.sessions.get("ses_root");
        source.title = "After";
        source.metadata.late = "added while the note was written";
        return { code: 0, stdout: BUILT, stderr: "" };
      },
    });
    await s.step(200_000);
    assert.equal(s.fake.calls.create[0].metadata.late, "added while the note was written");
    assert.equal(s.fake.calls.update[0].metadata.late, "added while the note was written");
    assert.equal(s.fake.calls.create[0].title, "After (2)");
    assert.equal(s.fake.calls.prompt[0].text, NOTE + continuation(200_000) + '\n\nTitlul sesiunii noi: "After (2)"');
    assert.equal(s.fake.sessions.get("ses_root").title, "After");
  });
  it("uses the original title snapshot if reading the source again fails", async (t) => {
    const s = setup(t, { root: marked(undefined, { title: "Snapshot" }) });
    const get = s.fake.ctx.session.get;
    let reads = 0;
    s.fake.ctx.session.get = async (input) => {
      if (++reads === 2) throw new Error("source unavailable");
      return get(input);
    };
    await s.step(200_000);
    assert.equal(s.fake.calls.create[0].title, "Snapshot (2)");
    assert.equal(s.fake.calls.prompt[0].text, NOTE + continuation(200_000) + '\n\nTitlul sesiunii noi: "Snapshot (2)"');
    assert.equal(s.fake.sessions.get("ses_root").metadata.apana.next, "ses_new1");
  });
  it("uses the 100k window of the model: the handoff starts at 69,000, not at 200,000", async (t) => {
    const s = setup(t, { models: SMALL });
    await s.step(68_999);
    assert.equal(s.fake.calls.create.length, 0);
    await s.step(69_000);
    assert.equal(s.fake.calls.create.length, 1);
  });
  // A session that runs the default model has no `model` of its own (measured on 2.3.2); the model of its steps is announced by `session.step.started`.
  const started = (s, sessionID) => {
    s.fake.emit({ type: "session.step.started", location: { directory: s.directory }, data: { sessionID, model: MODEL } });
    return flush();
  };
  const unmodelled = () => marked({ tokens: 200_000 }, { model: undefined });
  it("takes the window from the model of the session's last step when the session has no model of its own", async (t) => {
    const s = setup(t, { models: SMALL, root: unmodelled() });
    await started(s, "ses_root");
    await s.step(68_999);
    assert.equal(s.fake.calls.create.length, 0);
    await s.step(69_000);
    assert.equal(s.fake.calls.create.length, 1);
  });
  it("keeps the settings of the mark when the session has no model and no step has announced one", async (t) => {
    const s = setup(t, { models: SMALL, root: unmodelled() });
    await s.step(150_000);
    assert.equal(s.fake.calls.create.length, 0);
  });
  it("does not give a session the model that another session's step announced", async (t) => {
    const s = setup(t, { models: SMALL, root: unmodelled() });
    await started(s, "ses_other");
    await s.step(150_000);
    assert.equal(s.fake.calls.create.length, 0);
  });
  it("uses the configured threshold and the other settings of the mark", async (t) => {
    const s = setup(t, { root: marked({ tokens: 120_000, margin: 10_000 }) });
    await s.step(119_999);
    assert.equal(s.fake.calls.create.length, 0);
    await s.step(120_000);
    assert.equal(s.fake.calls.create.length, 1);
  });
  it("hands off only once for events that arrive together", async (t) => {
    const s = setup(t);
    s.fake.emit(s.stepEnded("ses_root", 205_000));
    s.fake.emit(s.stepEnded("ses_root", 206_000));
    s.fake.emit(s.stepEnded("ses_root", 207_000));
    await flush();
    assert.equal(s.fake.calls.create.length, 1);
    assert.equal(s.fake.calls.interrupt.length, 1);
    await s.step(220_000);
    assert.equal(s.fake.calls.create.length, 1, "the session was handed off and stays so");
  });
});

describe("the destination title and first handoff message", () => {
  const cases = [
    { name: "numbers a plain title", title: "X", chain: 0, expected: "X (2)" },
    { name: "replaces a terminal numeric suffix", title: "X (2)", chain: 1, expected: "X (3)" },
    { name: "uses the reset chain rather than the old suffix", title: "X (7)", chain: 0, expected: "X (2)" },
    { name: "preserves a fork suffix", title: "X (fork #2)", chain: 0, expected: "X (fork #2) (2)" },
    { name: "preserves other parentheses", title: "X (2) in progress (draft)", chain: 0, expected: "X (2) in progress (draft) (2)" },
    { name: "preserves the timestamp in a stored default title", title: "New session - 2026-11-27T12:34:56.000Z", chain: 0, expected: "New session - 2026-11-27T12:34:56.000Z (2)" },
    { name: "serializes quotes and newline as title data", title: 'X "quoted"\nsecond line', chain: 0, expected: 'X "quoted"\nsecond line (2)' },
    { name: "omits a missing title", chain: 0 },
    { name: "omits an empty title", title: "", chain: 0 },
  ];
  for (const { name, chain, expected, ...fields } of cases) {
    it(name, async (t) => {
      const s = setup(t, { root: marked({ tokens: 200_000, chain }, fields) });
      await s.step(200_000);
      const [created] = s.fake.calls.create;
      const [prompt] = s.fake.calls.prompt;
      const prefix = NOTE + continuation(200_000);
      assert.equal(prompt.sessionID, "ses_new1");
      assert.equal(Object.hasOwn(created, "title"), expected !== undefined);
      assert.equal(created.title, expected);
      if (expected === undefined) {
        assert.equal(prompt.text, prefix);
      } else {
        const label = prefix + "\n\nTitlul sesiunii noi: ";
        assert.ok(prompt.text.startsWith(label));
        assert.equal(JSON.parse(prompt.text.slice(label.length)), expected);
      }
      const source = s.fake.sessions.get("ses_root");
      assert.equal(source.title, fields.title);
      assert.equal(source.metadata.apana.next, "ses_new1");
    });
  }
});

describe("the handoff before a tool call", () => {
  it("lets the call through at 184,999 and refuses it from 185,000, handing off at the same time", async (t) => {
    const s = setup(t);
    await s.step(184_999);
    assert.equal(await s.tool(), undefined);
    assert.equal(s.fake.calls.create.length, 0);
    await s.step(185_000);
    assert.equal(s.fake.calls.create.length, 0, "185,000 is below the threshold of the end of a step");
    await assert.rejects(s.tool(), /nearly full.*handed off/);
    await flush();
    assert.equal(s.fake.calls.create.length, 1);
    assert.match(s.logs.at(-1), /handoff \(tool\)/);
  });
  it("refuses the parallel calls of the same step and every later one without a second handoff", async (t) => {
    const s = setup(t);
    await s.step(190_000);
    const results = await Promise.allSettled([s.tool(), s.tool(), s.tool()]);
    assert.deepEqual(results.map((r) => r.status), ["rejected", "rejected", "rejected"]);
    await flush();
    await assert.rejects(s.tool(), /handed off to a new session, ses_new1/);
    assert.equal(s.fake.calls.create.length, 1);
  });
  it("says only that a handoff is under way while the new session does not exist yet", async (t) => {
    const s = setup(t, { handler: (args) => (args.includes("--list-skills") ? { code: 0, stdout: LISTED(), stderr: "" } : new Promise(() => {})) });
    await s.step(200_000);
    const refused = await s.tool().then(() => null, (error) => error.message);
    assert.match(refused, /nearly full, so this session is being handed off/);
    assert.doesNotMatch(refused, /ses_/);
  });
  it("names the new session once it exists, in every later refusal, with the commands that open it", async (t) => {
    // A user who goes on in the old session (a window that did not follow) gets these refusals, and the old model read them as "no handoff" (2026-11-21).
    const s = setup(t);
    await s.step(200_000);
    for (let i = 0; i < 2; i += 1) await assert.rejects(s.tool(), (error) => error.message === refusalAfter("ses_new1"));
    const text = refusalAfter("ses_new1");
    assert.match(text, /handed off to a new session, ses_new1, which continues the work/);
    assert.ok(text.includes("`opencode -s ses_new1`"), text);
    assert.match(text, /Do not retry this call/);
  });
  it("does not name a new session whose prompt could not be sent: it was removed, and the retry says only that a handoff is under way", async (t) => {
    let hang = false;
    const s = setup(t, { handler: (args) => (args.includes("--list-skills") ? { code: 0, stdout: LISTED(), stderr: "" } : hang ? new Promise(() => {}) : { code: 0, stdout: BUILT, stderr: "" }) });
    s.fake.state.promptError = new Error("provider down");
    await s.step(200_000);
    assert.deepEqual(s.fake.calls.remove, [{ sessionID: "ses_new1" }]);
    s.clock.t += 60_000;
    hang = true;
    await s.step(201_000); // the retry, whose note is still being written
    const refused = await s.tool().then(() => null, (error) => error.message);
    assert.match(refused, /nearly full, so this session is being handed off/);
    assert.doesNotMatch(refused, /ses_new1/);
  });
  it("lets a call through again when the handoff failed", async (t) => {
    const s = setup(t, { handler: () => ({ code: 1, stdout: "", stderr: "boom" }) });
    await s.step(190_000);
    await assert.rejects(s.tool(), /nearly full/);
    await flush();
    assert.equal(s.fake.calls.create.length, 0);
    assert.equal(await s.tool(), undefined, "nothing is being handed off, so the tool runs");
  });
  it("does nothing for a session it has not seen a step of", async (t) => {
    const s = setup(t);
    assert.equal(await s.tool(), undefined);
  });
});

describe("which sessions it touches", () => {
  const cases = {
    "a session without the mark": { sessions: { ses_other: { agent: "build", model: MODEL } }, id: "ses_other" },
    "a subagent, which inherits its parent's mark": { sessions: { ses_other: marked({ tokens: 200_000 }, { parentID: "ses_root" }) }, id: "ses_other" },
    "a session that was already handed off": { sessions: { ses_other: marked(undefined, { metadata: { apana: { auto: { tokens: 200_000 }, next: "ses_x" } } }) }, id: "ses_other" },
    "a session with a mark that is not an object": { sessions: { ses_other: marked(undefined, { metadata: { apana: { auto: true } } }) }, id: "ses_other" },
  };
  for (const [name, { sessions, id }] of Object.entries(cases)) {
    it(`leaves ${name} alone, at 250,000 tokens`, async (t) => {
      const s = setup(t, { sessions });
      await s.step(250_000, id);
      assert.equal(await s.tool(id), undefined);
      assert.equal(s.fake.calls.interrupt.length, 0);
      assert.equal(s.fake.calls.create.length, 0);
    });
  }
  it("leaves a session of another location to the instance of that location", async (t) => {
    const s = setup(t);
    await s.step(250_000, "ses_root", "/another/project");
    assert.equal(s.fake.calls.create.length, 0);
    assert.equal(s.fake.calls.interrupt.length, 0);
  });
  it("ignores a step whose event carries no usage", async (t) => {
    const s = setup(t);
    s.fake.emit({ type: "session.step.ended", location: { directory: s.directory }, data: { sessionID: "ses_root" } });
    await flush();
    assert.equal(s.fake.calls.create.length, 0);
    assert.equal(await s.tool(), undefined);
  });
});

describe("the limit of a subagent", () => {
  const child = (extra = {}) => ({ agent: "general", model: MODEL, parentID: "ses_root", ...extra });
  const asked = (s) => s.fake.calls.compact.map((c) => `${c.sessionID}:${c.delivery}`);

  it("asks once for a compaction when it crosses the threshold, and again after it was back under it", async (t) => {
    const s = setup(t, { sessions: { ses_child: child(), ses_deep: child({ parentID: "ses_child" }) } });
    await s.step(199_000, "ses_child");
    assert.deepEqual(asked(s), []);
    await s.step(200_000, "ses_child");
    await s.step(210_000, "ses_child");
    assert.deepEqual(asked(s), ["ses_child:steer"]);
    await s.step(5_000, "ses_child");
    await s.step(200_000, "ses_child");
    await s.step(200_000, "ses_deep");
    assert.deepEqual(asked(s), ["ses_child:steer", "ses_child:steer", "ses_deep:steer"]);
    assert.equal(s.fake.calls.create.length, 0);
  });
  it("takes the lower limit of a small model", async (t) => {
    const s = setup(t, { models: SMALL, sessions: { ses_child: child() } });
    await s.step(68_999, "ses_child");
    assert.deepEqual(asked(s), []);
    await s.step(69_000, "ses_child");
    assert.deepEqual(asked(s), ["ses_child:steer"]);
  });
  it("leaves the step that ends the turn, a make-plan2 worker, an unmarked family and APANA_OPENCODE_AUTO=0 alone", async (t) => {
    const s = setup(t, { sessions: { ses_child: child(), ses_worker: child({ metadata: { apana: { makePlan2: true } } }), ses_plain: { model: MODEL }, ses_other: child({ parentID: "ses_plain" }), ses_lost: child({ parentID: "ses_gone" }) } });
    const ending = s.stepEnded("ses_child", 250_000);
    s.fake.emit({ ...ending, data: { ...ending.data, finish: "stop" } });
    await flush();
    for (const id of ["ses_worker", "ses_other", "ses_lost"]) await s.step(250_000, id);
    const off = setup(t, { sessions: { ses_child: child() }, env: { APANA_OPENCODE_AUTO: "0" } });
    await off.step(250_000, "ses_child");
    assert.deepEqual([...asked(s), ...asked(off)], []);
  });
  it("logs a refused request and tries again at the next step", async (t) => {
    const s = setup(t, { sessions: { ses_child: child() } });
    s.fake.state.compactError = new Error("no");
    await s.step(200_000, "ses_child");
    assert.match(s.logs.at(-1), /could not ask for the compaction of a subagent \(no\)/);
    s.fake.state.compactError = null;
    await s.step(200_000, "ses_child");
    assert.deepEqual(asked(s), ["ses_child:steer"]);
  });
});

describe("subagents", () => {
  const spawn = (s, id, parent = "ses_root") => s.fake.emit({ type: "session.created", data: { sessionID: id, parentID: parent } });
  const state = (s, id, type) => s.fake.emit({ type: `session.execution.${type}`, data: { sessionID: id } });

  it("holds the handoff back while a subagent runs, up to 30,000 tokens over the threshold, then goes on and names it", async (t) => {
    const s = setup(t);
    spawn(s, "ses_kid");
    state(s, "ses_kid", "started");
    await flush();
    await s.step(200_000);
    await s.step(229_999);
    assert.equal(s.fake.calls.create.length, 0);
    assert.equal(s.logs.filter((l) => /deferred/.test(l)).length, 1, "said once, not at every step");
    await s.step(230_000);
    assert.equal(s.fake.calls.create.length, 1);
    assert.match(s.fake.calls.prompt[0].text, /ses_kid/);
    assert.match(s.logs.at(-1), /subagents left running: ses_kid/);
  });
  it("does not wait for a subagent that has finished", async (t) => {
    const s = setup(t);
    spawn(s, "ses_kid");
    state(s, "ses_kid", "started");
    state(s, "ses_kid", "succeeded");
    await flush();
    await s.step(200_000);
    assert.equal(s.fake.calls.create.length, 1);
    assert.doesNotMatch(s.fake.calls.prompt[0].text, /Subagenții/);
  });
  it("counts a subagent of a subagent, and ignores the ones of another session", async (t) => {
    const s = setup(t);
    spawn(s, "ses_kid");
    spawn(s, "ses_grandkid", "ses_kid");
    spawn(s, "ses_stranger", "ses_elsewhere");
    state(s, "ses_grandkid", "started");
    state(s, "ses_stranger", "started");
    await flush();
    await s.step(210_000);
    assert.equal(s.fake.calls.create.length, 0, "the grandchild still runs");
    state(s, "ses_grandkid", "interrupted");
    await flush();
    await s.step(211_000);
    assert.equal(s.fake.calls.create.length, 1, "the stranger's subagent is not ours to wait for");
  });
  it("does not hold a tool call back for them: the tool refusal and the handoff follow the same rule", async (t) => {
    const s = setup(t);
    spawn(s, "ses_kid");
    state(s, "ses_kid", "started");
    await flush();
    await s.step(190_000);
    assert.equal(await s.tool(), undefined, "deferred, so the tool runs");
    assert.equal(s.fake.calls.create.length, 0);
  });
});

describe("how often, how many, and what a failure does", () => {
  it("waits for the cooldown between two handoffs and then allows the next", async (t) => {
    const s = setup(t, { sessions: { ses_two: marked() } });
    await s.step(200_000);
    await s.step(200_000, "ses_two");
    assert.equal(s.fake.calls.create.length, 2, "an independent root is not blocked");
    await s.step(200_001, "ses_new1");
    assert.equal(s.fake.calls.create.length, 2, "the actual successor is blocked");
    assert.match(s.logs.join("\n"), /younger than 60s; skipped/);
    s.clock.t += 60_000;
    await s.step(200_001, "ses_new1");
    assert.equal(s.fake.calls.create.length, 3, "the successor is admitted at expiry");
  });
  it("protects the successor until its prompt is accepted, then starts the cooldown", async (t) => {
    const s = setup(t);
    const prompt = s.fake.ctx.session.prompt;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    t.after(async () => { release(); await flush(); });
    s.fake.ctx.session.prompt = async (input) => {
      const accepted = await prompt(input);
      if (input.sessionID === "ses_new1") await gate;
      return accepted;
    };
    await s.step(200_000);
    assert.deepEqual(s.fake.calls.prompt.map(({ sessionID }) => sessionID), ["ses_new1"]);
    assert.equal(s.fake.calls.update.length, 0, "the source has not published next");
    s.clock.t += 60_000;
    await s.step(200_001, "ses_new1");
    assert.equal(s.fake.calls.create.length, 1, "the successor is blocked while acceptance is pending");
    s.fake.sessions.get("ses_new1").metadata.apana.auto.cooldown = 0;
    await s.step(200_001, "ses_new1");
    assert.equal(s.fake.calls.create.length, 1, "changing the mark does not cancel the pending protection");
    assert.equal(await s.tool("ses_new1"), undefined, "the tool path must not start a handoff either");
    assert.equal(s.fake.calls.create.length, 1);
    release();
    await flush();
    assert.equal(s.fake.calls.update[0].metadata.apana.next, "ses_new1");
    s.clock.t += 59_999;
    await s.step(200_001, "ses_new1");
    assert.equal(s.fake.calls.create.length, 1, "the deadline starts on acceptance, not on submission");
    s.clock.t += 1;
    await s.step(200_001, "ses_new1");
    assert.equal(s.fake.calls.create.length, 2);
  });
  it("stops at the limit of handoffs along a chain, and counts the chain", async (t) => {
    const stopped = setup(t, { root: marked({ tokens: 200_000, max: 2, chain: 2 }) });
    await stopped.step(250_000);
    assert.equal(stopped.fake.calls.create.length, 0);
    const allowed = setup(t, { root: marked({ tokens: 200_000, max: 2, chain: 1 }) });
    await allowed.step(250_000);
    assert.equal(allowed.fake.calls.create[0].metadata.apana.auto.chain, 2);
  });
  it("leaves the session as it was when make_context.py fails, and tries again only after a minute", async (t) => {
    let fail = true;
    const s = setup(t, { handler: (args) => (fail && !args.includes("--list-skills") ? { code: 1, stdout: "", stderr: "step failed: boom" } : { code: 0, stdout: args.includes("--list-skills") ? LISTED() : BUILT, stderr: "" }) });
    await s.step(200_000);
    assert.equal(s.fake.calls.create.length, 0);
    assert.equal(s.fake.calls.update.length, 0);
    assert.match(s.logs.at(-1), /handoff failed \(make_context.py exit 1: step failed: boom\); a retry waits 60s/);
    const attempts = s.built().length;
    s.clock.t += 59_000;
    await s.step(201_000);
    assert.equal(s.built().length, attempts, "too soon");
    s.clock.t += 1_000;
    fail = false;
    await s.step(202_000);
    assert.equal(s.fake.calls.create.length, 1);
  });
  it("fails, without a second session, when the output has no note or no prompt", async (t) => {
    const s = setup(t, { handler: () => ({ code: 0, stdout: "ready: /out/HANDOFF.md\n", stderr: "" }) });
    await s.step(200_000);
    assert.equal(s.fake.calls.create.length, 0);
    assert.match(s.logs.at(-1), /handoff failed/);
  });
  it("removes the new session when its prompt cannot be sent, and does not write `next`", async (t) => {
    const s = setup(t);
    s.fake.state.promptError = new Error("provider down");
    await s.step(200_000);
    assert.deepEqual(s.fake.calls.remove, [{ sessionID: "ses_new1" }]);
    assert.equal(s.fake.calls.update.length, 0);
    assert.match(s.logs.at(-1), /handoff failed \(provider down\)/);
  });
  it("keeps the new session and does not hand off again when only `next` could not be written", async (t) => {
    const s = setup(t);
    s.fake.state.updateError = new Error("read only");
    await s.step(200_000);
    assert.equal(s.fake.calls.remove.length, 0);
    assert.match(s.logs.join("\n"), /the new session ses_new1 is running but `next` was not written \(read only\)/);
    s.clock.t += 120_000;
    await s.step(210_000);
    assert.equal(s.fake.calls.create.length, 1);
  });
  it("retries a rejected archive update without starting another successor", async (t) => {
    let archiveAttempts = 0;
    const s = setup(t, { configure: ({ ctx }) => {
      const update = ctx.session.update;
      ctx.session.update = (input) => {
        if (input.archived && ++archiveAttempts === 1) throw new Error("temporary archive failure");
        return update(input);
      };
    } });
    await s.step(200_000);
    const source = s.fake.sessions.get("ses_root");
    assert.equal(source.metadata.apana.next, "ses_new1");
    assert.ok(source.time?.archived);
    assert.equal(archiveAttempts, 2);
    assert.equal(s.fake.calls.create.length, 1);
  });
  it("keeps the handoff linked when the server cannot archive the source", async (t) => {
    const s = setup(t, { configure: ({ ctx }) => {
      const update = ctx.session.update;
      ctx.session.update = (input) => {
        if (input.archived) throw new Error("archive refused");
        return update(input);
      };
    } });
    await s.step(200_000);
    const source = s.fake.sessions.get("ses_root");
    assert.equal(source.metadata.apana.next, "ses_new1");
    assert.equal(source.time?.archived, undefined);
    assert.equal(s.fake.calls.remove.length, 0);
    assert.match(s.logs.join("\n"), /could not archive the handoff source \(archive refused\)/);
  });
  it("reports when OpenCode accepts the archive update without persisting it", async (t) => {
    const s = setup(t, { configure: ({ ctx }) => {
      const update = ctx.session.update;
      ctx.session.update = (input) => input.archived ? Promise.resolve() : update(input);
    } });
    await s.step(200_000);
    assert.equal(s.fake.sessions.get("ses_root").time?.archived, undefined);
    assert.match(s.logs.join("\n"), /server did not archive the source/);
  });
  it("retries only the link, skips writing after a failed read, and merges fresh metadata", async (t) => {
    let failRead = false;
    const writesAtPause = [];
    const s = setup(t, { pause: async () => {
      writesAtPause.push(s.fake.calls.update.length);
      if (writesAtPause.length !== 1) return;
      s.fake.state.updateError = undefined;
      const info = await s.fake.ctx.session.get({ sessionID: "ses_root" });
      await s.fake.ctx.session.update({ sessionID: "ses_root", metadata: { ...info.metadata, keep: true } });
      failRead = true;
    } });
    const get = s.fake.ctx.session.get;
    s.fake.ctx.session.get = async (input) => {
      if (!failRead) return get(input);
      failRead = false;
      throw new Error("temporary read failure");
    };
    s.fake.state.updateError = new Error("temporary write failure");
    await s.step(200_000);
    const info = s.fake.sessions.get("ses_root");
    assert.deepEqual(writesAtPause, [0, 1], "only the foreign writer wrote before the final retry");
    assert.equal(s.fake.calls.update.filter(({ metadata }) => metadata).length, 2);
    assert.equal(info.metadata.apana.next, "ses_new1");
    assert.equal(info.metadata.keep, true);
    assert.equal(s.fake.calls.create.length, 1);
    assert.equal(s.fake.calls.prompt.length, 1);
    assert.equal(s.built().length, 1);
  });
  for (const next of ["ses_new1", "ses_other"]) {
    const same = next === "ses_new1";
    it(same ? "does not write again after a successful write whose reply was lost" : "does not overwrite a conflicting next found on retry", async (t) => {
      let writes = 0;
      let rereads = 0;
      const s = setup(t, { pause: async () => {
        if (same) return;
        const source = s.fake.sessions.get("ses_root");
        source.metadata = { ...source.metadata, keep: true, apana: { ...source.metadata.apana, next } };
      } });
      const get = s.fake.ctx.session.get;
      s.fake.ctx.session.get = async (input) => {
        if (writes && !s.fake.sessions.get("ses_root").time?.archived) rereads += 1;
        return get(input);
      };
      const update = s.fake.ctx.session.update;
      s.fake.ctx.session.update = async (input) => {
        if (input.archived) return update(input);
        writes += 1;
        if (same || writes > 1) await update(input);
        if (writes === 1) throw new Error(same ? "reply lost" : "temporary write failure");
      };
      await s.step(200_000);
      assert.equal(rereads, 1);
      assert.equal(writes, 1);
      const metadata = s.fake.sessions.get("ses_root").metadata;
      assert.equal(metadata.apana.next, next);
      assert.equal(Boolean(s.fake.sessions.get("ses_root").time?.archived), same);
      if (same) assert.doesNotMatch(s.logs.join("\n"), /`next` was not written/);
      else {
        assert.equal(metadata.keep, true);
        assert.match(s.logs.join("\n"), /ses_new1 is running but `next` was not written \(conflicting destination\)/);
      }
    });
  }
  it("keeps the claim across dispose during retry and keeps the accepted successor when retry is exhausted", async (t) => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    t.after(() => release());
    let pauses = 0;
    const s = setup(t, { pause: async () => { pauses += 1; await gate; } });
    let writes = 0;
    s.fake.ctx.session.update = async () => { writes += 1; throw new Error("read only"); };
    await s.step(200_000);
    assert.equal(writes, 1);
    assert.equal(pauses, 1);
    assert.deepEqual(s.fake.calls.prompt.map(({ sessionID }) => sessionID), ["ses_new1"]);
    s.auto.dispose();
    s.fake.state.interruptResult = { interrupted: false };
    const other = createAuto(s.fake.ctx, {
      stateDir: join(s.dir, "state"), dataDir: join(s.dir, "data"),
      run: async (args) => {
        s.runs.push(args);
        return { code: 0, stdout: args.includes("--list-skills") ? LISTED() : BUILT, stderr: "" };
      },
    });
    t.after(() => other.dispose());
    await other.consume([s.stepEnded("ses_root", 200_000)]);
    await flush();
    release();
    await flush();
    assert.equal(writes, 3);
    assert.equal(pauses, 2);
    assert.equal(s.built().length, 1);
    assert.equal(s.fake.calls.create.length, 1);
    assert.equal(s.fake.calls.prompt.length, 1);
    assert.deepEqual(s.fake.calls.remove, []);
    assert.ok(s.fake.sessions.has("ses_new1"));
    assert.equal(s.fake.sessions.get("ses_root").metadata.apana.next, undefined);
    assert.match(s.logs.join("\n"), /ses_new1 is running but `next` was not written \(read only\)/);
  });
  it("keeps the claim until a pending prompt fails, then allows retry after the delay", async (t) => {
    const s = setup(t);
    const prompt = s.fake.ctx.session.prompt;
    let rejectFirst;
    t.after(() => rejectFirst?.(new Error("test ended")));
    s.fake.ctx.session.prompt = (input) => input.sessionID === "ses_new1"
      ? new Promise((_, reject) => { rejectFirst = reject; })
      : prompt(input);
    await s.step(200_000);
    assert.equal(typeof rejectFirst, "function", "the first prompt is pending");
    s.auto.dispose();
    s.fake.state.interruptResult = { interrupted: false };
    const other = createAuto(s.fake.ctx, {
      stateDir: join(s.dir, "state"), dataDir: join(s.dir, "data"), now: () => s.clock.t,
      run: async (args) => ({ code: 0, stdout: args.includes("--list-skills") ? LISTED() : BUILT, stderr: "" }),
    });
    t.after(() => other.dispose());
    await other.consume([s.stepEnded("ses_root", 200_000)]);
    await flush();
    assert.equal(s.fake.calls.create.length, 1);
    rejectFirst(new Error("first prompt failed"));
    await flush();
    assert.deepEqual(s.fake.calls.remove, [{ sessionID: "ses_new1" }]);
    await other.consume([s.stepEnded("ses_root", 200_000)]);
    await flush();
    assert.equal(s.fake.calls.create.length, 1);
    s.clock.t += 60_000;
    await other.consume([s.stepEnded("ses_root", 200_000)]);
    await flush();
    assert.equal(s.fake.sessions.get("ses_root").metadata.apana.next, "ses_new2");
    assert.ok(s.fake.sessions.has("ses_new2"));
    await assert.rejects(other.beforeTool({ sessionID: "ses_root", tool: "read", input: {} }),
      (error) => error.message === refusalAfter("ses_new2"));
  });
  it("keeps the accepted continuation after disposal even if publishing next fails", async (t) => {
    const s = setup(t);
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    t.after(release);
    const prompt = s.fake.ctx.session.prompt;
    let submissions = 0;
    s.fake.ctx.session.prompt = async (input) => {
      submissions++;
      await gate;
      return prompt(input);
    };
    s.fake.state.updateError = new Error("read only");
    await s.step(200_000);
    s.auto.dispose();
    const other = createAuto(s.fake.ctx, { stateDir: join(s.dir, "state"), dataDir: join(s.dir, "data") });
    t.after(() => other.dispose());
    await other.consume([s.stepEnded("ses_root", 200_000)]);
    await flush();
    assert.equal(submissions, 1);
    assert.equal(s.fake.calls.create.length, 1);
    release();
    await flush();
    await other.consume([s.stepEnded("ses_root", 200_000)]);
    await flush();
    assert.equal(s.fake.calls.create.length, 1);
    assert.deepEqual(s.fake.calls.remove, []);
    assert.ok(s.fake.sessions.has("ses_new1"));
    assert.equal(s.fake.sessions.get("ses_root").metadata.apana.next, undefined);
  });
  it("reserves separate note folders for same-prefix sources on a clean install", async (t) => {
    const ids = ["ses_sameprefix_a", "ses_sameprefix_b"];
    for (const configured of [false, true]) {
      const s = setup(t, { sessions: Object.fromEntries(ids.map((id) => [id, marked({ tokens: 200_000 })])),
        handler: (args) => {
          if (args.includes("--list-skills")) return { code: 0, stdout: LISTED(), stderr: "" };
          const sid = args[args.indexOf("--session") + 1];
          const note = join(args[2], "HANDOFF.md");
          writeFileSync(note, sid);
          return { code: 0, stdout: BUILT.replaceAll("/out/HANDOFF.md", note), stderr: "" };
        },
      });
      const root = configured ? join(s.dir, "custom", "notes") : join(s.dir, "data", "handoffs", "auto");
      if (configured) {
        for (const sessionID of ids) {
          await s.fake.ctx.session.update({ sessionID, metadata: { apana: { auto: { tokens: 200_000, dir: root } } } });
        }
      }
      assert.equal(existsSync(root), false);
      for (const id of ids) await s.step(200_000, id);
      const paths = s.built().map((args) => args[2]);
      assert.equal(new Set(paths).size, ids.length);
      for (const [index, folder] of paths.entries()) {
        const note = join(folder, "HANDOFF.md");
        assert.equal(dirname(folder), root);
        assert.equal(readFileSync(note, "utf8"), ids[index]);
        assert.ok(s.fake.calls.prompt[index].text.includes(note));
      }
    }
  });
  it("does not start when the session cannot be interrupted", async (t) => {
    const s = setup(t);
    s.fake.ctx.session.interrupt = async () => {
      throw new Error("no such session");
    };
    await s.step(200_000);
    assert.equal(s.runs.length, 0);
    assert.equal(s.fake.calls.create.length, 0);
    assert.match(s.logs.at(-1), /handoff failed \(no such session\)/);
  });
});

describe("native goal handoff", () => {
  const sourceID = "ses_root";
  const objective = '"Verify <evidence> & keep both lines.\nThen report the result."';
  const active = { id: "goal-source", status: "active", objective, updatedAt: 10 };
  const paused = { ...active, status: "paused", reason: "Stopped by the user", updatedAt: 11 };
  const journalKey = `goal-handoff/${sourceID}`;

  function goalSetup(t, initial = active, hooks = {}) {
    const seen = { goal: initial, reads: [], commands: [], admitted: new Map(), instructions: new Map() };
    const s = setup(t, {
      pause: hooks.pause,
      handler: hooks.handler,
      configure(fake) {
        const { ctx } = fake;
        const get = ctx.session.get;
        const interrupt = ctx.session.interrupt;
        const set = ctx.storage.set;
        hooks.seedJournal?.(fake);
        ctx.storage.scan = async ({ prefix }) => {
          await hooks.scan?.();
          return {
            entries: [...fake.storage].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value: structuredClone(value) })),
          };
        };
        ctx.storage.set = async (key, entry) => {
          await hooks.save?.(entry, seen);
          await set(key, entry);
        };
        ctx.session.get = async (input) => {
          if (!fake.sessions.has(input.sessionID)) throw Object.assign(new Error("missing session"), { _tag: "Session.NotFoundError" });
          return get(input);
        };
        ctx.rpc = (definition) => ({
          get: async ({ sessionID }) => {
            assert.equal(definition.id, "opencode.goal");
            assert.equal(sessionID, sourceID, "a destination goal snapshot is never admission proof");
            seen.reads.push(structuredClone(seen.goal));
            if (hooks.readError) throw hooks.readError;
            return structuredClone(seen.goal);
          },
        });
        ctx.session.interrupt = async (input) => {
          const result = await interrupt(input);
          if (result.interrupted && seen.goal?.status === "active") seen.goal = paused;
          hooks.interrupt?.(seen);
          return result;
        };
        ctx.session.instructions = { entry: { put: async ({ sessionID, key, value }) => {
          await hooks.put?.();
          seen.instructions.set(sessionID, { key, value });
        } } };
        ctx.session.context = async ({ sessionID }) => seen.admitted.has(sessionID) ? [seen.admitted.get(sessionID)] : [];
        ctx.session.command = async (input) => {
          seen.commands.push(input);
          if (input.name === "goal" && input.text === "resume") return;
          await hooks.submit?.(seen);
          assert.ok(seen.instructions.has(input.sessionID), "the note is installed before the native kickoff");
          assert.equal(fake.storage.get(journalKey)?.phase, "submitting");
          const event = await fake.fire("session.prompt", {
            sessionID: input.sessionID, prompt: { files: input.files }, metadata: { source: "goal", goalID: "goal-destination" },
          });
          assert.deepEqual(event.prompt.files, []);
          seen.admitted.set(input.sessionID, { type: "user", metadata: event.metadata });
        };
      },
    });
    const restart = async () => {
      const restarted = await setupAuto(s.fake.ctx, {}, {
        stateDir: join(s.dir, "state"), dataDir: join(s.dir, "data"), log: (text) => s.logs.push(text), pause: async () => {},
      });
      await flush();
      await restarted.dispose();
    };
    return { ...s, seen, restart };
  }

  it("carries the exact objective when it wins interruption, and admits only one marked kickoff", async (t) => {
    const s = goalSetup(t);
    await s.step(200_000);
    assert.deepEqual(s.seen.reads, [active, paused, paused]);
    const destination = s.fake.sessions.get(sourceID).metadata.apana.next;
    const entry = s.fake.sessions.get(destination).metadata.apana.goalHandoff;
    assert.equal(entry.sourceID, sourceID);
    assert.equal(s.seen.instructions.get(destination).key, "apana-handoff");
    assert.ok(s.seen.instructions.get(destination).value.startsWith(NOTE));
    assert.match(s.seen.instructions.get(destination).value, /dacă nu ai parcurs-o deja/);
    assert.deepEqual(s.seen.commands.map(({ sessionID, name, text }) => ({ sessionID, name, text })),
      [{ sessionID: destination, name: "goal", text: `"${objective}"` }]);
    assert.equal(s.seen.admitted.get(destination).metadata.apanaGoalHandoff, entry.id);
    assert.deepEqual(s.fake.calls.prompt, []);
    assert.equal(s.fake.storage.has(journalKey), false);
  });

  it("forwards the paused objective and installs the supplied indexed goal instructions", async (t) => {
    const s = goalSetup(t, active, { handler: (args, { input }) => {
      if (args.includes("--list-skills")) return { code: 0, stdout: LISTED() };
      assert.ok(args.includes("--index-query-stdin"));
      assert.equal(input, objective);
      return { code: 0, stdout: INDEXED };
    } });
    await s.step(200_000);
    const destination = s.fake.sessions.get(sourceID).metadata.apana.next;
    const { value } = s.seen.instructions.get(destination);
    assert.match(value, /parents\/older\/HANDOFF\.md": offset=51, limit=2/);
    assert.doesNotMatch(value, /dacă nu ai parcurs-o deja integral/);
    assert.equal(s.seen.commands[0].text, `"${objective}"`);
  });

  it("creates no destination if the user wins interruption", async (t) => {
    const s = goalSetup(t);
    s.fake.state.interruptResult = { interrupted: false };
    await s.step(200_000);
    assert.equal(s.fake.calls.create.length, 0);
    assert.equal(s.seen.commands.length, 0);
    assert.match(s.logs.at(-1), /did not interrupt the active goal/);
  });

  for (const [name, initial, hooks] of [
    ["paused", { ...paused, reason: "Paused by the user" }, {}],
    ["complete", { ...active, status: "complete" }, {}],
    ["cleared", null, {}],
    ["unavailable", active, { readError: { type: "rpc.unavailable" } }],
    ["paused by the user during interruption", active, { interrupt: (seen) => { seen.goal = { ...paused, reason: "Paused by the user" }; } }],
  ]) {
    it(`uses the ordinary handoff for a ${name} goal`, async (t) => {
      const s = goalSetup(t, initial, hooks);
      await s.step(200_000);
      assert.equal(s.seen.commands.length, 0);
      assert.equal(s.fake.calls.prompt.length, 1);
      assert.match(s.fake.calls.prompt[0].text, /`\/goal` din transcript sunt istoric/);
      assert.equal(s.fake.storage.has(journalKey), false);
    });
  }

  it("leaves the source running on an unexpected initial RPC error", async (t) => {
    const s = goalSetup(t, active, { readError: new Error("temporary RPC error") });
    await s.step(200_000);
    assert.equal(s.fake.calls.interrupt.length, 0);
    assert.equal(s.fake.calls.create.length, 0);
    assert.match(s.logs.at(-1), /could not read the native goal/);
  });

  it("waits for the native interruption handler before it transfers the source pause", async (t) => {
    const s = goalSetup(t, active, {
      pause: () => new Promise((resolve) => setImmediate(resolve)),
      interrupt: (seen) => {
        seen.goal = active;
        setImmediate(() => { seen.goal = paused; });
      },
    });
    await s.step(200_000);
    assert.deepEqual(s.seen.reads, [active, active, paused, paused]);
    assert.equal(s.seen.commands.length, 1);
    assert.equal(s.fake.sessions.get(sourceID).metadata.apana.next, s.seen.commands[0].sessionID);
  });

  for (const replacement of [active, paused]) {
    it(`abandons the attempt when a replacement goal is ${replacement.status} after interruption`, async (t) => {
      const s = goalSetup(t, active, { interrupt: (seen) => { seen.goal = { ...replacement, id: "replacement" }; } });
      await s.step(200_000);
      assert.equal(s.fake.calls.create.length, 0);
      assert.equal(s.seen.commands.length, 0);
      assert.match(s.logs.at(-1), /the goal changed after interruption/);
    });
  }

  for (const [name, changed] of [
    ["clear", null],
    ["replace", { ...active, id: "other-goal" }],
    ["updated pause", { ...paused, updatedAt: 12 }],
  ]) {
    it(`cancels and discards the provisional destination when ${name} happens before authorization`, async (t) => {
      const s = goalSetup(t, active, { save: (entry, seen) => { if (entry.phase === "submitting") seen.goal = changed; } });
      await s.step(200_000);
      assert.equal(s.fake.calls.create.length, 1);
      assert.deepEqual(s.fake.calls.remove, [{ sessionID: s.fake.calls.create[0].id }]);
      assert.equal(s.seen.commands.length, 0);
      assert.equal(s.fake.storage.has(journalKey), false);
      assert.equal(s.fake.sessions.get(sourceID).metadata.apana.next, undefined);
    });
  }

  it("does not recheck or revoke an authorized command if the source changes during dispatch", async (t) => {
    const s = goalSetup(t, active, { submit: (seen) => { seen.goal = null; } });
    await s.step(200_000);
    assert.equal(s.seen.goal, null);
    assert.deepEqual(s.seen.reads, [active, paused, paused]);
    assert.equal(s.seen.commands.length, 1);
    assert.equal(s.fake.sessions.get(sourceID).metadata.apana.next, s.seen.commands[0].sessionID);
  });

  it("removes an undispatched destination before resuming the same source pause after a setup failure", async (t) => {
    const s = goalSetup(t, active, { put: () => { throw new Error("entry could not be written"); } });
    await s.step(200_000);
    assert.equal(s.fake.calls.remove.length, 1);
    assert.deepEqual(s.seen.commands, [{ sessionID: sourceID, name: "goal", text: "resume" }]);
    assert.equal(s.fake.storage.has(journalKey), false);
  });

  it("keeps the source paused and rejects another transfer if provisional cleanup fails", async (t) => {
    const s = goalSetup(t, active, { put: () => { throw new Error("entry could not be written"); } });
    s.fake.ctx.session.remove = async () => { throw new Error("removal not confirmed"); };
    await s.step(200_000);
    assert.equal(s.fake.storage.get(journalKey).phase, "prepared");
    assert.equal(s.seen.goal, paused);
    assert.equal(s.seen.commands.length, 0);
    await s.restart();
    s.clock.t += 120_000;
    await s.step(220_000);
    assert.equal(s.fake.calls.create.length, 1);
    assert.match(s.logs.join("\n"), /could not recover goal handoff/);
  });

  it("keeps an unconfirmed submission across repeated reconciliation and blocks a second handoff", async (t) => {
    const s = goalSetup(t, active, { submit: () => { throw new Error("command reply lost"); } });
    await s.step(200_000);
    await s.restart();
    await s.restart();
    s.clock.t += 120_000;
    await s.step(220_000);
    assert.equal(s.fake.calls.create.length, 1);
    assert.equal(s.seen.commands.length, 1);
    assert.equal(s.fake.calls.remove.length, 0);
    assert.equal(s.fake.storage.get(journalKey).phase, "submitting");
    assert.equal(s.fake.sessions.get(sourceID).metadata.apana.next, undefined);
    assert.match(s.logs.join("\n"), /has no durable admission proof/);
  });

  it("removes the journal of a handoff that stopped before it made its destination", async (t) => {
    const s = goalSetup(t, paused, { seedJournal({ ctx, storage }) {
      storage.set(journalKey, { sourceID, directory: ctx.location.directory, id: "j", destinationID: "ses_none", phase: "prepared" });
    } });
    await flush();
    assert.equal(s.fake.storage.has(journalKey), false);
  });

  it("starts no second transfer over a journal written since the start", async (t) => {
    const s = goalSetup(t);
    await flush();
    await s.fake.ctx.storage.set(journalKey, { sourceID, destinationID: "ses_other", phase: "submitting" });
    await s.step(200_000);
    assert.equal(s.fake.calls.create.length, 0);
    assert.match(s.logs.at(-1), /a goal handoff is already journaled/);
  });

  it("keeps the journal when the submitted destination cannot be checked", async (t) => {
    let fake;
    const s = goalSetup(t, active, { seedJournal: (f) => { fake = f; }, submit: (seen) => {
      for (const id of fake.sessions.keys()) if (id !== sourceID) fake.sessions.delete(id);
      throw new Error("lost");
    } });
    await s.step(200_000);
    assert.match(s.logs.join("\n"), /could not finish goal handoff/);
    assert.equal(s.fake.storage.get(journalKey).phase, "submitting");
  });

  it("says when the source goal cannot be resumed after a failed handoff", async (t) => {
    const s = goalSetup(t, active, { put: () => { throw new Error("entry could not be written"); } });
    s.fake.ctx.session.command = async () => { throw new Error("no command"); };
    await s.step(200_000);
    assert.match(s.logs.join("\n"), /could not resume the source goal/);
  });

  it("gives the goal back when the source got a destination while the note was written", async (t) => {
    let fake;
    const s = goalSetup(t, active, { seedJournal: (f) => { fake = f; }, handler: (args) => {
      if (!args.includes("--list-skills")) fake.sessions.get(sourceID).metadata.apana.next = "ses_elsewhere";
      return { code: 0, stdout: args.includes("--list-skills") ? LISTED() : BUILT };
    } });
    await s.step(200_000);
    assert.equal(s.fake.calls.create.length, 0);
    assert.match(s.logs.join("\n"), /already has a handoff destination/);
  });

  it("reconciles an admitted destination before handling a threshold event or tool call at startup", async (t) => {
    const destinationID = "ses_recovered";
    const { promise: scanning, resolve: finishScan } = Promise.withResolvers();
    const s = goalSetup(t, paused, {
      scan: () => scanning,
      seedJournal({ ctx, sessions, storage }) {
        const id = "existing-handoff";
        storage.set(journalKey, { id, sourceID, destinationID, directory: ctx.location.directory, phase: "accepted" });
        sessions.set(destinationID, { id: destinationID, metadata: { apana: { goalHandoff: { id, sourceID } } } });
      },
    });
    await s.step(200_000);
    const toolRefusal = assert.rejects(s.tool(), { message: refusalAfter(destinationID) });
    finishScan();
    await toolRefusal;
    await flush();
    assert.equal(s.fake.sessions.get(sourceID).metadata.apana.next, destinationID);
    assert.equal(s.fake.storage.has(journalKey), false);
    assert.equal(s.fake.calls.interrupt.length, 0);
    assert.equal(s.fake.calls.create.length, 0);
    assert.equal(s.seen.commands.length, 0);
  });

  for (const proof of ["accepted journal", "admitted kickoff", "conflicting link"]) {
    it(`reconciles ${proof} without sending a new goal command`, async (t) => {
      const s = goalSetup(t, active, { save: (entry) => {
        if (entry.phase === "accepted" && proof === "admitted kickoff") throw new Error("receipt write failed");
      } });
      s.fake.state.updateError = new Error("could not write next");
      await s.step(200_000);
      assert.equal(s.fake.sessions.get(sourceID).metadata.apana.next, undefined);
      const destination = s.fake.storage.get(journalKey).destinationID;
      if (proof === "accepted journal") s.seen.admitted.clear();
      s.fake.state.updateError = null;
      const existing = proof === "conflicting link" ? "ses_other" : undefined;
      const source = s.fake.sessions.get(sourceID);
      source.metadata.apana.next = existing;
      source.metadata.keep = "late metadata";
      s.seen.goal = null;
      await s.restart();
      await s.restart();
      assert.equal(source.metadata.apana.next, existing ?? destination);
      assert.equal(source.metadata.keep, "late metadata");
      assert.equal(s.fake.storage.has(journalKey), Boolean(existing));
      assert.equal(s.fake.calls.create.length, 1);
      assert.equal(s.seen.commands.length, 1);
      assert.equal(s.fake.calls.remove.length, 0);
      assert.equal(s.fake.calls.update.length, existing ? 0 : 2);
      assert.equal(Boolean(source.time?.archived), !existing);
    });
  }
});

describe("the skills of the new session", () => {
  const withSkills = (list, want) => ({ root: marked({ tokens: 200_000, ...(want ? { skills: want } : {}) }), handler: (args) => ({ code: 0, stdout: args.includes("--list-skills") ? list : BUILT, stderr: "" }) });
  it("reloads none by default", async (t) => {
    const s = setup(t, withSkills(LISTED("review-plan")));
    await s.step(200_000);
    assert.deepEqual(s.runs[0].slice(-3), ["--session", "ses_root", "--list-skills"]);
    assert.equal(s.built()[0].at(-1), "--no-skills");
  });
  it("always reloads caveman when the session loaded it, which stays on until the user ends it", async (t) => {
    const s = setup(t, withSkills(LISTED("caveman", "review-plan")));
    await s.step(200_000);
    assert.deepEqual(s.built()[0].slice(-2), ["--skills", "caveman"]);
  });
  it("reloads the named ones the session loaded, leaves out those it did not, and adds caveman", async (t) => {
    const s = setup(t, withSkills(LISTED("caveman", "review-plan"), "review-plan,scope"));
    await s.step(200_000);
    assert.deepEqual(s.built()[0].slice(-2), ["--skills", "review-plan,caveman"]);
  });
  it("reloads all of them without asking which, and none when the listing fails", async (t) => {
    const all = setup(t, withSkills(LISTED("review-plan"), "all"));
    await all.step(200_000);
    assert.equal(all.runs.length, 1, "no listing");
    assert.ok(!all.runs[0].includes("--skills") && !all.runs[0].includes("--no-skills"));
    const broken = setup(t, { root: marked({ tokens: 200_000, skills: "review-plan" }), handler: (args) => (args.includes("--list-skills") ? { code: 1, stdout: "", stderr: "x" } : { code: 0, stdout: BUILT, stderr: "" }) });
    await broken.step(200_000);
    assert.equal(broken.built()[0].at(-1), "--no-skills");
    assert.equal(broken.fake.calls.create.length, 1, "a failed listing does not cost the handoff");
  });
});

describe("two instances of one directory", () => {
  /** Two instances over two contexts that name the same directory, the same marked session and one state folder. */
  function twoInstances(t, handler) {
    const directory = tempDir("apana-ws-");
    const dir = tempDir("apana-auto-");
    const make = () => {
      const fake = fakeCtx({ directory, models: BIG, sessions: { ses_root: { ...marked({ tokens: 200_000, cooldown: 0 }), location: { directory } } } });
      const answer = (args) => ({ code: 0, stdout: args.includes("--list-skills") ? LISTED() : BUILT, stderr: "" });
      const auto = createAuto(fake.ctx, { stateDir: join(dir, "state"), dataDir: join(dir, "data"), db: "/db/opencode.db", script: "/s/make_context.py", now: () => 1_000_000, log: () => {}, waitMs: 40, run: async (args) => (handler ? handler(args, answer) : answer(args)) });
      const controller = new AbortController();
      auto.start(controller.signal);
      t.after(() => controller.abort());
      return { fake, auto };
    };
    const [a, b] = [make(), make()];
    const step = async (...targets) => {
      for (const target of targets) target.fake.emit({ type: "session.step.ended", location: { directory }, data: { sessionID: "ses_root", tokens: { input: 200_000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } } } });
      await flush();
    };
    return { a, b, step, created: () => a.fake.calls.create.length + b.fake.calls.create.length };
  }

  it("hand a session off once, not once for each instance", async (t) => {
    const p = twoInstances(t);
    await p.step(p.a, p.b);
    assert.equal(p.created(), 1);
  });
  it("refuse the tool calls of a session that the other instance handed off, and name the new session it made", async (t) => {
    const p = twoInstances(t);
    await p.step(p.a);
    await assert.rejects(p.b.auto.beforeTool({ sessionID: "ses_root", tool: "read", input: {} }), (error) => error.message === refusalAfter("ses_new1"));
  });
  it("give back what a disposed instance was still handing off, so the other can do it", async (t) => {
    let calls = 0;
    const p = twoInstances(t, (args, answer) => (++calls === 1 ? new Promise(() => {}) : answer(args)));
    await p.step(p.a);
    assert.equal(p.created(), 0, "the first instance is stuck in its handoff");
    p.a.auto.dispose();
    await p.step(p.b);
    assert.equal(p.b.fake.calls.create.length, 1);
  });
  it("keep what a disposed instance had finished: the session is not handed off a second time", async (t) => {
    const p = twoInstances(t);
    await p.step(p.a);
    assert.equal(p.created(), 1);
    p.a.auto.dispose();
    await p.step(p.b);
    assert.equal(p.created(), 1);
  });
  it("share a failure: the instance that did not try does not try within the wait that follows it", async (t) => {
    const tried = [];
    const p = twoInstances(t, (args, answer) => {
      if (args.includes("--list-skills")) return answer(args);
      tried.push(args);
      return { code: 1, stdout: "", stderr: "boom" };
    });
    await p.step(p.a);
    assert.equal(tried.length, 1);
    await p.step(p.b);
    assert.equal(tried.length, 1, "the second instance leaves the session alone until the wait is over");
    assert.equal(p.created(), 0);
  });
});

describe("setup", () => {
  it("registers the Auto hooks and one subscription, and removes them when disposed", async () => {
    const fake = fakeCtx({ models: BIG });
    const auto = await setupAuto(fake.ctx, {}, { stateDir: tempDir("apana-auto-"), dataDir: tempDir("apana-auto-") });
    assert.equal(fake.hooks.get("tool.execute.before").length, 1);
    assert.equal(fake.subscribers.size, 1);
    await auto.dispose();
    assert.deepEqual(fake.disposed, [
      "tool.hook:execute.before", "session.hook:compaction", "session.hook:model.request",
      "session.hook:experimental.ws.send", "session.hook:http.request",
    ]);
    assert.equal(fake.subscribers.size, 0);
    assert.equal(fake.hooks.get("tool.execute.before").length, 0);
  });
  it("refuses to start, with nothing registered, when OpenCode lacks a call it needs", async () => {
    for (const missing of ["session.interrupt", "session.create", "event.subscribe", "tool.hook", "model.list"]) {
      const fake = fakeCtx({ missing: [missing] });
      await assert.rejects(setupAuto(fake.ctx, {}, {}), new RegExp(`does not offer ${missing}`));
      assert.equal(fake.hooks.size, 0);
      assert.equal(fake.subscribers.size, 0);
    }
  });
  it("takes all hooks back when the subscription cannot be made", async () => {
    const fake = fakeCtx({ failAt: "event.subscribe" });
    await assert.rejects(setupAuto(fake.ctx, {}, {}), /injected failure at event\.subscribe/);
    assert.deepEqual(fake.disposed, [
      "tool.hook:execute.before", "session.hook:compaction", "session.hook:model.request",
      "session.hook:experimental.ws.send", "session.hook:http.request",
    ]);
    assert.equal(fake.hooks.get("tool.execute.before").length, 0);
  });
  it("registers and disposes the native prompt hook with the other registrations", async () => {
    const fake = fakeCtx();
    fake.ctx.storage.scan = async () => ({ entries: [] });
    fake.ctx.session.command = async () => {};
    fake.ctx.session.instructions = { entry: { put: async () => {} } };
    const auto = await setupAuto(fake.ctx, {}, { stateDir: tempDir("apana-auto-"), dataDir: tempDir("apana-auto-") });
    assert.equal(fake.hooks.get("session.prompt").length, 1);
    await auto.dispose();
    assert.equal(fake.hooks.get("session.prompt").length, 0);
  });
});

describe("OpenCode's compaction of a session that is handed off", () => {
  const compaction = (reason) => [{ type: "compaction", status: "running", reason }];
  const hookOf = async (s, latest, sessionID = "ses_root") => {
    s.fake.state.context = latest;
    const event = { sessionID };
    await s.auto.beforeCompaction(event);
    return event.result;
  };

  it("is replaced by a handoff when it is the automatic one", async (t) => {
    const s = setup(t);
    await assert.rejects(hookOf(s, compaction("auto")), /instead of being compacted/);
    await flush();
    assert.equal(s.fake.calls.prompt.length, 1);
  });
  it("refuses the summary made ahead of time without starting a handoff", async (t) => {
    const s = setup(t);
    await assert.rejects(hookOf(s, [{ type: "assistant" }]), /instead of being compacted/);
    await flush();
    assert.equal(s.fake.calls.prompt.length, 0);
  });
  it("takes the handoff note as its summary, in the same session, for /compact, an unmarked session and a subagent", async (t) => {
    const s = setup(t, { sessions: { ses_plain: { model: MODEL }, ses_child: marked({}, { parentID: "ses_root" }) } });
    for (const [reason, id] of [["manual", "ses_root"], ["auto", "ses_plain"], ["auto", "ses_child"]]) {
      const result = await hookOf(s, compaction(reason), id);
      assert.match(result.summary, /HANDOFF\.md/, id);
      assert.match(result.summary, /nu într-o sesiune nouă/, id);
    }
    await flush();
    assert.equal(s.built().length, 3);
    assert.equal(s.fake.calls.prompt.length, 0);
  });
  it("also prepares the summary made ahead of time for a subagent", async (t) => {
    const s = setup(t, { sessions: { ses_child: marked({}, { parentID: "ses_root" }) } });
    assert.match((await hookOf(s, [{ type: "assistant" }], "ses_child")).summary, /HANDOFF\.md/);
  });
  it("compacts in the same session once the limit of handoffs is reached", async (t) => {
    const s = setup(t, { root: marked({ max: 1, chain: 1 }) });
    assert.match((await hookOf(s, compaction("auto"))).summary, /HANDOFF\.md/);
    assert.equal(s.fake.calls.prompt.length, 0);
  });
  it("leaves a requested compact-session, a make-plan2 worker and APANA_OPENCODE_AUTO=0 alone", async (t) => {
    const s = setup(t, { sessions: { ses_worker: { metadata: { apana: { makePlan2: true } } } } });
    await s.fake.ctx.storage.set("compact/ses_root", { state: "requested" });
    assert.equal(await hookOf(s, compaction("manual")), undefined);
    assert.equal(await hookOf(s, compaction("manual"), "ses_worker"), undefined);
    assert.equal(s.built().length, 0);
    const off = setup(t, { env: { APANA_OPENCODE_AUTO: "0" } });
    assert.equal(await hookOf(off, compaction("manual")), undefined);
  });
  it("fails the compaction, and asks no model, when no note can be written", async (t) => {
    const s = setup(t, { handler: () => ({ code: 1, stdout: "", stderr: "boom" }) });
    s.fake.state.interruptResult = { interrupted: false }; // an interrupted turn would end the wait before the handoff does
    await assert.rejects(hookOf(s, compaction("auto")), /no summary was requested/);
    await assert.rejects(hookOf(s, compaction("manual")), /no summary was requested/);
    assert.equal(s.fake.calls.prompt.length, 0);
  });
});

describe("what goes wrong around a handoff", () => {
  const running = [{ type: "compaction", status: "running", reason: "auto" }];
  const compact = async (s, sessionID = "ses_root") => {
    const event = { sessionID };
    await s.auto.beforeCompaction(event);
    return event.result;
  };

  it("keeps the session and asks no model when OpenCode gives neither its context nor its info", async (t) => {
    const unread = setup(t);
    unread.fake.state.contextError = new Error("no context");
    assert.match((await compact(unread)).summary, /HANDOFF\.md/);
    const unknown = setup(t);
    unknown.fake.state.context = running;
    unknown.fake.ctx.session.get = async () => { throw new Error("no info"); };
    assert.match((await compact(unknown)).summary, /HANDOFF\.md/);
    assert.equal(unread.fake.calls.prompt.length + unknown.fake.calls.prompt.length, 0);
  });
  it("hands off with the settings' threshold when the model list cannot be read", async (t) => {
    const s = setup(t);
    s.fake.ctx.model.list = async () => { throw new Error("no models"); };
    await s.step(200_000);
    assert.equal(s.fake.calls.prompt.length, 1);
  });
  it("hands off when the status line is broken, and passes a short excerpt on", async (t) => {
    const stdout = READY + "auto status: {broken\n" + `resume index: ${JSON.stringify({ header: 30, required: [["HANDOFF.md", 41, 43]], matches: [], excerpt: "the last request" })}\n` + COMMAND;
    const s = setup(t, { handler: (args) => ({ code: 0, stdout: args.includes("--list-skills") ? LISTED() : stdout }) });
    await s.step(200_000);
    assert.match(s.fake.calls.prompt[0].text, /Extras istoric \(JSON\): "the last request"/);
  });
  it("makes no session when the plugin unloads while the note is written", async (t) => {
    let s;
    s = setup(t, { handler: (args) => { if (!args.includes("--list-skills")) s.auto.dispose(); return { code: 0, stdout: BUILT }; } });
    await s.step(200_000);
    assert.equal(s.fake.calls.create.length, 0);
  });
  it("removes the session it was making when the plugin unloads meanwhile", async (t) => {
    const s = setup(t);
    const create = s.fake.ctx.session.create;
    s.fake.ctx.session.create = async (input) => { const made = await create(input); s.auto.dispose(); return made; };
    await s.step(200_000);
    assert.equal(s.fake.calls.remove.length, 1);
    assert.equal(s.fake.calls.prompt.length, 0);
  });
  it("goes on after an event it cannot read, and forgets the oldest of very many subagents", async (t) => {
    const s = setup(t);
    s.fake.emit({ type: "session.step.ended", get data() { throw new Error("unreadable"); } });
    for (let i = 0; i < 2001; i += 1) s.fake.emit({ type: "session.created", data: { sessionID: `ses_kid${i}`, parentID: "ses_root" } });
    for (let i = 0; i < 80; i += 1) await flush();
    await s.step(200_000);
    assert.match(s.logs.join("\n"), /event session\.step\.ended: unreadable/);
    assert.equal(s.fake.calls.prompt.length, 1);
  });
  it("is not stopped by a log it cannot write", async (t) => {
    const s = setup(t, { root: marked({ max: 1, chain: 1 }) });
    const file = join(tempDir("apana-auto-nolog-"), "file");
    writeFileSync(file, "");
    const auto = createAuto(s.fake.ctx, { stateDir: join(file, "under"), dataDir: join(s.dir, "data"), run: async () => ({ code: 1, stdout: "", stderr: "" }) });
    await assert.rejects(auto.beforeCompaction({ sessionID: "ses_root" }), /no summary was requested/);
    auto.dispose();
  });
});
