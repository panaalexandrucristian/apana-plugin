import assert from "node:assert/strict";
import { it } from "node:test";
import { setupMakePlan, settingsLine } from "../make-plan.mjs";
import { makePlanRPC } from "../make-plan-rpc.mjs";
import { setupMakePlanTui } from "../make-plan-tui.mjs";
import { fakeCtx, tempDir } from "./support/fake-ctx.mjs";

const MODEL = (id, variants = []) => ({
  id, providerID: "remote", name: id, enabled: true, variants: variants.map((v) => ({ id: v })), capabilities: { tools: true, input: ["text"] },
});
const writer = { providerID: "remote", modelID: "w", variant: "high" };
const reviewer = { providerID: "remote", modelID: "r" };
const helpers = { providerID: "remote", modelID: "r", variant: "low" };

async function server({ skills = [{ id: "make-plan", path: "/skills/make-plan/SKILL.md" }] } = {}) {
  const directory = tempDir();
  const fake = fakeCtx({ directory, models: [MODEL("w", ["low", "high"]), MODEL("r", ["low"])], skills, sessions: { source: { location: { directory }, model: { providerID: "remote", id: "w" } } } });
  let handlers;
  fake.ctx.rpc.register = async (contract, given) => {
    handlers = given;
    return { dispose: async () => {} };
  };
  const made = await setupMakePlan(fake.ctx);
  return { fake, rpc: handlers, made };
}

it("lists the models that can run the planning tools, and sends the chosen settings as the first line of the command", async () => {
  const { fake, rpc } = await server();
  assert.deepEqual((await rpc.options({ sessionID: "source" })).models.map(({ id }) => id).sort(), ["r", "w"]);
  const input = { sessionID: "source", request: "Add a retry button", writer, reviewer, helpers, rounds: 3 };
  assert.deepEqual(await rpc.start(input), { ok: true, message: "Planning started in this session." });
  assert.equal(fake.calls.prompt.length, 1);
  assert.equal(
    fake.calls.prompt[0].text,
    "/apana:make-plan [make-plan settings] writer=remote/w#high reviewer=remote/r helpers=remote/r#low rounds=3\nAdd a retry button",
  );
  assert.deepEqual(fake.calls.prompt[0].skills, [{ id: "make-plan" }]);
  assert.equal(settingsLine({ writer, reviewer, helpers, rounds: 2 }), "[make-plan settings] writer=remote/w#high reviewer=remote/r helpers=remote/r#low rounds=2");
});

it("an empty request sends only the settings line, so that the skill asks what to plan", async () => {
  const { fake, rpc } = await server();
  await rpc.start({ sessionID: "source", request: "  ", writer, reviewer, helpers, rounds: 2 });
  assert.equal(fake.calls.prompt[0].text, "/apana:make-plan [make-plan settings] writer=remote/w#high reviewer=remote/r helpers=remote/r#low rounds=2");
});

it("refuses a round count outside 0 to 5, a model or effort that is gone, and a session without the skill, and sends nothing", async () => {
  const { fake, rpc } = await server();
  const base = { sessionID: "source", request: "x", writer, reviewer, helpers };
  for (const rounds of [-1, 6, 1.5]) assert.equal((await rpc.start({ ...base, rounds })).ok, false, String(rounds));
  assert.match((await rpc.start({ ...base, rounds: 2, reviewer: { providerID: "remote", modelID: "r", variant: "max" } })).message, /no longer available/);
  assert.match((await rpc.start({ ...base, rounds: 2, writer: { providerID: "remote", modelID: "gone" } })).message, /no longer available/);
  assert.match((await rpc.start({ ...base, rounds: 2, helpers: { providerID: "remote", modelID: "r", variant: "max" } })).message, /no longer available/);
  assert.match((await rpc.start({ ...base, rounds: 2, helpers: { providerID: "remote", modelID: "gone" } })).message, /no longer available/);
  assert.deepEqual(fake.calls.prompt, []);
  const without = await server({ skills: [] });
  assert.match((await without.rpc.start({ ...base, rounds: 2 })).message, /not loaded/);
  assert.deepEqual(without.fake.calls.prompt, []);
});

it("allows 0 review rounds in the RPC schema and server handler", async () => {
  assert.deepEqual(makePlanRPC.methods.start.input.properties.rounds, { type: "integer", minimum: 0, maximum: 5 });
  const { fake, rpc } = await server();
  const base = { sessionID: "source", request: "x", writer, reviewer, helpers };
  const zero = await rpc.start({ ...base, rounds: 0 });
  assert.deepEqual(zero, { ok: true, message: "Planning started in this session." });
  assert.equal(fake.calls.prompt.length, 1);
  assert.match(fake.calls.prompt[0].text, /rounds=0\nx$/);
});

it("reports a prompt that OpenCode refuses without raw error text", async () => {
  const { fake, rpc } = await server();
  fake.state.promptError = new Error("secret detail");
  assert.deepEqual(await rpc.start({ sessionID: "source", request: "x", writer, reviewer, helpers, rounds: 2 }), { ok: false, message: "Planning could not start." });
});

const MODELS = [
  { providerID: "remote", id: "r", name: "Reasoning", variants: ["low", "high"] },
  { providerID: "local", id: "r", name: "Local", variants: [] },
];

function terminal(answers) {
  const dialogs = [];
  const calls = [];
  const toasts = [];
  let commands;
  const queue = [...answers];
  setupMakePlanTui({
    keymap: { layer: (create) => { commands = create().commands; } },
    data: { on: () => () => {} },
    ui: {
      router: { current: () => ({ type: "session", sessionID: "source" }) },
      dialog: { clear: () => {}, select: async (dialog) => { dialogs.push(dialog); return queue.shift(); } },
      toast: { show: (toast) => toasts.push(toast) },
    },
    location: { directory: "/terminal" },
    client: {
      session: { get: async () => ({ location: { directory: "/here" } }) },
      rpc: () => ({
        options: async () => ({ models: MODELS }),
        start: async (input) => { calls.push(input); return { ok: true }; },
      }),
    },
  });
  return { command: commands[0], dialogs, calls, toasts };
}

it("asks the writer, reviewer and helpers model and effort, then the number of rounds, and recommends 2 rounds", async () => {
  const { command, dialogs, calls } = terminal(["remote/r", 2, "local/r", 0, "remote/r", 1, 3]);
  assert.equal(command.slash.name, "apana:plan");
  assert.equal(command.title, "Make plan");
  await command.run("Add retry");
  assert.deepEqual(dialogs.map(({ title }) => title), ["Plan writer model", "Plan writer effort", "Plan reviewer model", "Plan reviewer effort", "Plan helpers model", "Plan helpers effort", "Review rounds"]);
  assert.equal(dialogs[1].current, 2);
  assert.deepEqual(dialogs[6].options.map(({ value }) => value), [0, 1, 2, 3, 4, 5]);
  assert.equal(dialogs[6].options[0].title, "No review (0 rounds)");
  assert.equal(dialogs[6].current, 2);
  assert.deepEqual(calls, [{
    sessionID: "source", request: "Add retry", rounds: 3,
    writer: { providerID: "remote", modelID: "r", variant: "high" },
    reviewer: { providerID: "local", modelID: "r" },
    helpers: { providerID: "remote", modelID: "r", variant: "low" },
  }]);
});

it("closing any dialog stops before anything is sent", async () => {
  for (let closeAt = 0; closeAt < 7; closeAt += 1) {
    const answers = ["remote/r", 2, "local/r", 0, "remote/r", 1, 2].map((answer, i) => (i === closeAt ? undefined : answer));
    const { command, calls, toasts } = terminal(answers);
    await command.run();
    assert.deepEqual(calls, [], `dialog ${closeAt}`);
    assert.deepEqual(toasts, [], `dialog ${closeAt}`);
  }
});
