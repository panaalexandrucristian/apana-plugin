import assert from "node:assert/strict";
import { it } from "node:test";
import { setupReviewDiff, settingsLine } from "../review-diff.mjs";
import { setupReviewDiffTui } from "../review-diff-tui.mjs";
import { fakeCtx, tempDir } from "./support/fake-ctx.mjs";

const MODEL = (id, variants = []) => ({
  id, providerID: "remote", name: id, enabled: true, variants: variants.map((v) => ({ id: v })), capabilities: { tools: true, input: ["text"] },
});
const reviewer = { providerID: "remote", modelID: "w", variant: "high" };

async function server({ skills = [{ id: "review-diff", path: "/skills/review-diff/SKILL.md" }], directories } = {}) {
  const directory = tempDir();
  const fake = fakeCtx({ directory, directories, models: [MODEL("w", ["low", "high"]), MODEL("r")], skills, sessions: { source: { location: { directory }, model: { providerID: "remote", id: "w" } } } });
  let handlers;
  fake.ctx.rpc.register = async (contract, given) => {
    handlers = given;
    return { dispose: async () => {} };
  };
  const made = await setupReviewDiff(fake.ctx);
  return { fake, rpc: handlers, made };
}

it("lists the models that can run the review tools, and sends the chosen reviewer as the first line of the command", async () => {
  const { fake, rpc } = await server();
  assert.deepEqual((await rpc.options({ sessionID: "source" })).models.map(({ id }) => id).sort(), ["r", "w"]);
  assert.deepEqual(await rpc.start({ sessionID: "source", request: "main", reviewer }), { ok: true, message: "Review started in this session." });
  assert.equal(fake.calls.prompt.length, 1);
  assert.equal(fake.calls.prompt[0].text, "/apana:review-diff [review-diff settings] reviewer=remote/w#high\nmain");
  assert.deepEqual(fake.calls.prompt[0].skills, [{ id: "review-diff" }]);
  assert.equal(settingsLine({ reviewer: { providerID: "remote", modelID: "r" } }), "[review-diff settings] reviewer=remote/r");
});

it("an empty argument sends only the settings line, so that the skill asks what to review", async () => {
  const { fake, rpc } = await server();
  await rpc.start({ sessionID: "source", request: "  ", reviewer });
  assert.equal(fake.calls.prompt[0].text, "/apana:review-diff [review-diff settings] reviewer=remote/w#high");
});

it("refuses a model or effort that is gone and a session without the skill, and sends nothing", async () => {
  const { fake, rpc } = await server();
  const base = { sessionID: "source", request: "x" };
  assert.match((await rpc.start({ ...base, reviewer: { providerID: "remote", modelID: "w", variant: "max" } })).message, /no longer available/);
  assert.match((await rpc.start({ ...base, reviewer: { providerID: "remote", modelID: "gone" } })).message, /no longer available/);
  assert.deepEqual(fake.calls.prompt, []);
  const without = await server({ skills: [] });
  assert.match((await without.rpc.start({ ...base, reviewer })).message, /not loaded/);
  assert.deepEqual(without.fake.calls.prompt, []);
});

it("refuses a session that is not in the directory of the server, and reports a prompt that OpenCode refuses without raw error text", async () => {
  const { fake, rpc } = await server({ directories: { moved: tempDir() } });
  await assert.rejects(rpc.options({ sessionID: "moved" }), /current directory/);
  assert.deepEqual(await rpc.start({ sessionID: "moved", request: "x", reviewer }), { ok: false, message: "Review could not start." });
  assert.deepEqual(fake.calls.prompt, []);
  fake.state.promptError = new Error("secret detail");
  assert.deepEqual(await rpc.start({ sessionID: "source", request: "x", reviewer }), { ok: false, message: "Review could not start." });
});

const MODELS = [
  { providerID: "remote", id: "r", name: "Reasoning", variants: ["low", "high"] },
  { providerID: "local", id: "r", name: "Local", variants: [] },
];

function terminal(answers, { models = MODELS } = {}) {
  const dialogs = [];
  const calls = [];
  const toasts = [];
  let commands;
  const queue = [...answers];
  setupReviewDiffTui({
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
        options: async () => ({ models }),
        start: async (input) => { calls.push(input); return { ok: true }; },
      }),
    },
  });
  return { command: commands[0], dialogs, calls, toasts };
}

it("asks the reviewer model and effort, recommends high, and sends the argument with the choice", async () => {
  const { command, dialogs, calls, toasts } = terminal(["remote/r", 2]);
  assert.equal(command.slash.name, "apana:review");
  assert.equal(command.title, "Review diff");
  await command.run("main");
  assert.deepEqual(dialogs.map(({ title }) => title), ["Diff reviewer model", "Diff reviewer effort"]);
  assert.equal(dialogs[0].current, "remote/r");
  assert.equal(dialogs[1].current, 2);
  assert.deepEqual(dialogs[1].options.map(({ title }) => title), ["Default", "low", "high"]);
  assert.deepEqual(calls, [{ sessionID: "source", request: "main", reviewer: { providerID: "remote", modelID: "r", variant: "high" } }]);
  assert.equal(toasts.length, 1);
});

it("the default effort sends no variant, and no argument sends an empty request", async () => {
  const { command, calls } = terminal(["local/r", 0]);
  await command.run();
  assert.deepEqual(calls, [{ sessionID: "source", request: "", reviewer: { providerID: "local", modelID: "r" } }]);
});

it("closing either dialog stops before anything is sent", async () => {
  for (let closeAt = 0; closeAt < 2; closeAt += 1) {
    const answers = ["remote/r", 2].map((answer, i) => (i === closeAt ? undefined : answer));
    const { command, calls, toasts } = terminal(answers);
    await command.run();
    assert.deepEqual(calls, [], `dialog ${closeAt}`);
    assert.deepEqual(toasts, [], `dialog ${closeAt}`);
  }
});

it("says so, and asks nothing, when no model can run the review tools", async () => {
  const { command, dialogs, calls, toasts } = terminal([], { models: [] });
  await command.run();
  assert.deepEqual(dialogs, []);
  assert.deepEqual(calls, []);
  assert.equal(toasts[0].variant, "warning");
});
