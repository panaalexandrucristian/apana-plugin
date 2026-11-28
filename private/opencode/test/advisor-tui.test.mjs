import assert from "node:assert/strict";
import { it } from "node:test";
import { setupAdvisorTui } from "../advisor-tui.mjs";

const MODELS = [
  { providerID: "remote", id: "r", name: "Reasoning", variants: ["low", "high"] },
  { providerID: "local", id: "r", name: "Local", variants: [] },
];

function terminal(model, effort, afterSelect = () => {}) {
  const dialogs = [];
  const calls = [];
  const toasts = [];
  let commands;
  const route = { type: "session", sessionID: "source" };
  const session = { location: { directory: "/moved" } };
  const locations = [];
  let onMove, cleared;
  setupAdvisorTui({
    keymap: { layer: (create) => { commands = create().commands; } },
    data: { on: (type, handler) => {
      assert.equal(type, "session.moved");
      onMove = handler;
      return () => { onMove = undefined; };
    } },
    ui: {
      router: { current: () => route },
      dialog: {
        clear: () => { cleared = true; },
        select: async (dialog) => {
          dialogs.push(dialog);
          afterSelect(dialog, session, (sessionID) => onMove({ data: { sessionID } }));
          if (cleared) return;
          return dialogs.length === 1 ? model : effort;
        },
      },
      toast: { show: (toast) => toasts.push(toast) },
    },
    location: { directory: "/terminal" },
    client: {
      session: { get: async () => session },
      rpc: () => ({
        options: async (_input, request) => { locations.push(request?.location); return { models: MODELS }; },
        consult: async (input, request) => { locations.push(request?.location); calls.push(input); return { ok: true }; },
        cancel: async (input, request) => { locations.push(request?.location); calls.push(input); return { cancelled: true }; },
      }),
    },
  });
  return { consult: commands[0], cancel: commands[1], route, session, locations, dialogs, calls, toasts };
}

it("chooses a configured model and sends only its selected variant and question", async () => {
  const { consult, dialogs, calls } = terminal("remote/r", 2);
  assert.equal(consult.slash.name, "apana:advisor");
  await consult.run("Ce lipsește?");
  assert.equal(dialogs[0].current, "remote/r");
  assert.equal(dialogs[1].current, 2);
  assert.deepEqual(dialogs[1].options.map(({ title }) => title), ["Default", "low", "high"]);
  assert.deepEqual(calls, [{ sessionID: "source", providerID: "remote", modelID: "r", variant: "high", question: "Ce lipsește?" }]);
});

it("uses the model default when there are no variants and passes an explicit cancellation to the source", async () => {
  const { consult, cancel, dialogs, calls, locations } = terminal("local/r", 0);
  await consult.run();
  assert.equal(dialogs[1].current, 0);
  assert.deepEqual(dialogs[1].options.map(({ title }) => title), ["Default"]);
  assert.deepEqual(calls, [{ sessionID: "source", providerID: "local", modelID: "r", question: "" }]);
  await cancel.run();
  assert.deepEqual(calls[1], { sessionID: "source" });
  assert.deepEqual(locations.map((location) => location?.directory), ["/moved", "/moved", "/moved"]);
});

it("invalidates a selection if the same session moves between worktrees", async () => {
  for (const title of ["Advisor model", "Advisor effort"]) {
    const { consult, calls, toasts } = terminal("remote/r", 2, (dialog, session) => {
      if (dialog.title === title) session.location = { directory: "/moved-again" };
    });
    await consult.run();
    assert.deepEqual(calls, []);
    assert.match(toasts[0].message, /session moved/);
  }
});

it("closes the open selector when its session moves, ignoring another session's move", async () => {
  const { consult, dialogs, calls, toasts } = terminal("remote/r", 2, (dialog, _session, move) => {
    move(dialog.title === "Advisor model" ? "another" : "source");
  });
  await consult.run();
  assert.equal(dialogs.length, 2);
  assert.deepEqual(calls, []);
  assert.match(toasts[0].message, /session moved/);
});

it("does not fall back to the terminal directory when the session location is missing", async () => {
  const { consult, cancel, session, locations, toasts } = terminal("remote/r", 2);
  delete session.location;
  await consult.run();
  await cancel.run();
  assert.deepEqual(locations, []);
  assert.equal(toasts.length, 2);
  assert.ok(toasts.every(({ message }) => message.includes("session directory")));
});

it("dismissing either selector leaves the source alone", async () => {
  for (const model of [undefined, "remote/r"]) {
    const { consult, calls, toasts } = terminal(model, undefined);
    await consult.run();
    assert.deepEqual(calls, []);
    assert.deepEqual(toasts, []);
  }
});
