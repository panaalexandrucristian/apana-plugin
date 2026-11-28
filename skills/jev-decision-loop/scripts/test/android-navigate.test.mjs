import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "../android-navigate.mjs";
import { ask } from "../jev.mjs";

const SERIAL = "emulator-test";
const APP = "com.example.navigator";
const GOAL = "Show the order history";
const baseArgs = ["--serial", SERIAL, "--app", APP, "--goal", GOAL];
const target = '{"text":"No past orders","role":"TextView"}';
const typeSafeService = "claude-code-jev-typesafe";
const openRouterService = "claude-code-jev-openrouter";
const testKey = "local-fake-key";
const bounds = "[0,0][1080,2400]";
const text = (label, attrs = {}) => ({ class: "android.widget.TextView", text: label, bounds: "[20,200][250,260]", ...attrs });
const button = (label, attrs = {}) => ({ class: "android.widget.Button", text: label, interactions: ["CLICKABLE"], bounds: "[50,320][500,420]", ...attrs });
const page = (title, ...content) => ({ type: "APPLICATION", focused: true, active: true, "window-title": title, bounds, content });
const start = page("Wallet", button("Order history"));
const destination = page("Orders", text("No past orders"));
const effectChoices = ["navigation_supported", "mutation_indicated", "undetermined"];
const answerChoice = (keys, choice, probability = 0.96) => ({
  choice,
  probabilities: Object.fromEntries(keys.map((key) => [key, key === choice ? probability : (1 - probability) / (keys.length - 1)])),
});

function emulator(initial, { next = [], layoutMs = 0, compactFocus = true, onGesture = () => {}, onWait = () => {}, beforeLayout = () => {} } = {}) {
  let clock = 0;
  const state = { windows: [initial], app: APP, token: "af1", gestures: [], commands: [] };
  state.set = (window) => { state.windows = [window]; };
  state.now = () => clock;
  state.sleep = (duration) => {
    state.commands.push(["sleep", duration]);
    clock += duration;
    onWait(state);
  };
  state.run = (command, args, timeout) => {
    assert.ok(timeout > 0);
    state.commands.push([command, ...args]);
    clock++;
    if (command === "android") {
      assert.deepEqual(args, ["layout", "--no-idle", "--device", SERIAL]);
      clock += layoutMs;
      beforeLayout(state);
      return { status: 0, stdout: JSON.stringify(state.windows) };
    }
    assert.equal(command, "adb");
    assert.deepEqual(args.slice(0, 3), ["-s", SERIAL, "shell"]);
    if (args[3] === "dumpsys") {
      if (args[5] === "displays" && !compactFocus) return { status: 0, stdout: "Display 0:\n" };
      if (!state.token) return { status: 0, stdout: "  mCurrentFocus=null\n" };
      return { status: 0, stdout: `  mCurrentFocus=Window{${state.token} u0 ${state.app}/.Main}\n` };
    }
    assert.equal(args[3], "input");
    state.gestures.push(args.slice(4));
    const screen = next[state.gestures.length - 1];
    if (screen) state.set(screen);
    onGesture(state);
    return { status: 0 };
  };
  return state;
}

async function cli(device, { flags = [], env = {}, readKeychain = () => testKey, judgment = {}, pick = "Order history",
  actionProbability, effect = "navigation_supported", effectProbability, navigationOnly = 0.94,
  fail, onDecision = () => {} } = {}) {
  const reports = [], progress = [], payloads = [], providers = [];
  const request = async (provider, body, _, { signal }) => {
    assert.ok(signal instanceof AbortSignal);
    payloads.push(body);
    if (fail) throw fail;
    const { state, questions } = body;
    const answers = {};
    if (questions.reached) {
      const values = { reached: 0.1, loading: 0.1, authentication: 0.05, text_required: 0.05, navigation_goal: 0.95 };
      Object.assign(values, typeof judgment === "function" ? judgment(state) : judgment);
      for (const [key, noul] of Object.entries(values)) answers[key] = { noul };
    }
    if (questions.can_progress) {
      answers.can_progress = { noul: 0.95 };
      const choices = Object.keys(state.candidates);
      const choice = choices.find((key) => state.candidates[key].split(" — ")[0] === pick) ?? choices[0];
      if (questions.next) answers.next = answerChoice(choices, choice, actionProbability);
    }
    if (questions.effect_evidence) {
      answers.effect_evidence = answerChoice(effectChoices, effect, effectProbability);
      answers.navigation_only = { noul: navigationOnly };
      onDecision(device, state);
    }
    if (questions.recommendation) {
      const keys = Object.keys(questions.recommendation.criteria);
      const followup = state.blocker === "foreground_package_changed" ? "check_foreground" : "inspect_screen";
      answers.recommendation = answerChoice(keys, followup);
    }
    return ask(provider, body, async (url, { headers, body: json }) => {
      assert.equal(headers.Authorization, `Bearer ${testKey}`);
      providers.push(url);
      assert.equal(JSON.parse(json).model, provider.model);
      return Response.json({ model: "jev-from-provider", answers });
    }, { signal });
  };
  const code = await main([...baseArgs, ...flags], {
    env, readKeychain, request, run: device.run, now: device.now, sleep: device.sleep,
    stdout: (value) => {
      assert.doesNotMatch(value, /\n/);
      reports.push(JSON.parse(value));
    },
    stderr: (message) => progress.push(message),
  });
  assert.equal(reports.length, 1);
  return { code, report: reports[0], progress, payloads, providers };
}

test("uses both provider endpoints and Keychain only; arrival uses exact visible criteria", async () => {
  for (const [name, service, url] of [
    ["typesafe", typeSafeService, "https://api.typesafe.ai/v1/systemone"],
    ["openrouter", openRouterService, "https://openrouter.ai/api/alpha/decisions"],
  ]) {
    const device = emulator(start, { next: [destination] });
    const keys = [];
    const { code, report, providers, progress } = await cli(device, {
      env: { JEV_PROVIDER: name, TYPESAFE_API_KEY: "environment", OPENROUTER_API_KEY: "environment", TYPESAFE_BASE_URL: "bad" },
      readKeychain: (value) => { keys.push(value); return testKey; }, flags: ["--expect", target],
      judgment: { reached: 0.99 }, actionProbability: 0.6, effectProbability: 0.75, navigationOnly: 0.75,
    });
    assert.equal(code, 0);
    assert.deepEqual(keys, [service]);
    assert.ok(providers.length > 0 && providers.every((endpoint) => endpoint === url));
    assert.equal(report.model, "jev-from-provider");
    assert.equal(report.confirmedBy, "explicit_criterion");
    assert.equal(report.evidence[0].text, "No past orders");
    assert.deepEqual(device.gestures, [["tap", "275", "370"]]);
    assert.equal(report.trace[0].decision.probability, 0.6);
    assert.equal(report.trace[0].executed, true);
    assert.match(progress[0], /Wallet: Order history/);
    assert.ok(report.timing.observationMs > 0);
    assert.deepEqual(device.commands.filter(([cmd]) => cmd === "sleep"), [["sleep", 350], ["sleep", 600]]);
    assert.equal(device.commands.filter(([cmd]) => cmd === "android").length, 4);
  }
});

test("rechecks explicit arrival when settling agreed only on the relaxed fingerprint", async () => {
  let destinationReads = 0;
  const device = emulator(start, { next: [destination], beforeLayout(state) {
    if (state.gestures.length && ++destinationReads === 2) {
      state.set(page("Orders", text("No past orders", { state: ["FOCUSED"] })));
    } else if (destinationReads === 3) {
      state.set(page("Orders", text("Orders changed")));
    }
  } });
  const { report } = await cli(device, { flags: ["--expect", target] });
  assert.equal(destinationReads, 3);
  assert.equal(report.reason, "screen_changed_before_arrival");
});

test("handles a post-gesture focus transition without overlooking a package change", async () => {
  for (const expectedApp of [APP, "com.example.other"]) {
    const device = emulator(start, {
      next: [destination],
      onGesture: (state) => { state.token = null; },
      onWait: (state) => {
        if (state.commands.filter(([cmd]) => cmd === "sleep").length === 4) {
          state.token = "new";
          state.app = expectedApp;
        }
      },
    });
    const { report } = await cli(device, { flags: ["--expect", target] });
    assert.equal(report.status, expectedApp === APP ? "reached" : "blocked");
    if (expectedApp !== APP) assert.equal(report.reason, "foreground_package_changed");
    assert.equal(device.gestures.length, 1);
    assert.ok(device.commands.filter(([, , , , cmd]) => cmd === "dumpsys").every((command) => command.at(-1) === "displays"));
  }
});

test("falls back to the full window report if the display section does not expose focus", async () => {
  const device = emulator(destination, { compactFocus: false });
  const { report } = await cli(device, { flags: ["--expect", target] });
  assert.equal(report.status, "reached");
  assert.ok(device.commands.some((command) => command.join(" ") === `adb -s ${SERIAL} shell dumpsys window`));
});

test("allows another settling sample when accessibility reads are slow", async () => {
  let destinationReads = 0;
  const device = emulator(start, {
    layoutMs: 4000, next: [page("Orders", text("Loading orders"))],
    beforeLayout(state) {
      if (state.gestures.length && ++destinationReads === 2) state.set(destination);
    },
  });
  const { report } = await cli(device, { flags: ["--expect", target] });
  assert.equal(report.status, "reached");
  assert.equal(destinationReads, 3);
  assert.equal(device.gestures.length, 1);
});

test("tries TypeSafe then OpenRouter by default and reports exact setup commands when both keys are missing", async () => {
  const device = emulator(start);
  const lookups = [];
  const result = await cli(device, {
    env: { OPENROUTER_API_KEY: testKey }, readKeychain: (service) => { lookups.push(service); return ""; },
  });
  assert.deepEqual(lookups, [typeSafeService, openRouterService]);
  assert.equal(result.code, 3);
  assert.equal(result.report.reason, "missing_jev_key");
  assert.match(result.report.registration[0], /^bash '\/.*\/register-jev-key\.sh' register typesafe$/);
  assert.match(result.report.registration[1], /^bash '\/.*\/register-jev-key\.sh' register openrouter$/);
  assert.deepEqual(device.commands, []);
  const fallback = await cli(device, {
    readKeychain: (service) => service === openRouterService ? testKey : "",
    judgment: { reached: 0.95 },
  });
  assert.equal(fallback.report.provider, "openrouter");
  assert.equal(fallback.report.confirmedBy, "jev");
});

test("rejects a Jev verdict on the same screen and goal; does not accept it as a different goal or screen", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "android-navigate-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "reached.json");
  const device = emulator(start, { next: [destination] });
  const first = await cli(device, { judgment: { reached: 0.99 } });
  assert.equal(first.report.confirmedBy, "jev");
  assert.deepEqual(device.gestures, []);
  writeFileSync(path, JSON.stringify(first.report));

  const flags = ["--reject-arrival", path, "--expect", target];
  const mismatch = await cli(device, { flags: [...flags, "--goal", "Other goal"] });
  assert.equal(mismatch.report.reason, "rejection_scope_mismatch");
  const resumed = await cli(device, { flags, judgment: { reached: 0.99 } });
  assert.equal(resumed.report.confirmedBy, "explicit_criterion");
  assert.equal(resumed.report.trace[0].arrival.rejected, true);
  assert.equal(device.gestures.length, 1);
  const changed = await cli(device, { flags });
  assert.equal(changed.report.reason, "rejection_screen_changed");
  assert.equal(device.gestures.length, 1);
});

test("does not repeat a rejected arrival even without an explicit criterion", async (t) => {
  const device = emulator(start, { next: [destination] });
  const directory = mkdtempSync(join(tmpdir(), "android-navigate-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "reached.json");
  const first = await cli(device, { judgment: { reached: 0.94 } });
  writeFileSync(path, JSON.stringify(first.report));
  const { report } = await cli(device, {
    judgment: { reached: 0.94 }, flags: ["--max-steps", "1", "--reject-arrival", path],
  });
  assert.equal(report.trace[0].arrival.rejected, true);
  assert.equal(report.confirmedBy, "jev");
  assert.equal(report.screen.title, "Orders");
  assert.equal(device.gestures.length, 1);
});

test("allows only the supported navigation effect for the same neutral control label", async () => {
  for (const [effect, effectProbability, navigationOnly, reason] of [
    ["navigation_supported", 0.74, 0.94, "unverified_action_effect"],
    ["navigation_supported", 0.94, 0.74, "unverified_action_effect"],
    ["undetermined", 0.94, 0.94, "unverified_action_effect"],
    ["mutation_indicated", 0.94, 0.94, "mutating_control"],
    ["mutation_indicated", 0.7, 0.94, "unverified_action_effect"],
    ["navigation_supported", 0.75, 0.75, undefined],
  ]) {
    const device = emulator(page("Order history", button("Continue")), { next: [destination] });
    const { report } = await cli(device, {
      pick: "Continue", effect, effectProbability, navigationOnly, flags: ["--expect", target],
    });
    assert.equal(report.reason, reason);
    assert.equal(report.trace[0].decision.effect.selected, effect);
    assert.equal(device.gestures.length, reason ? 0 : 1);
    if (reason) assert.equal(report.recommendation.selected, "inspect_screen");
  }
});

test("keeps known mutations, disabled controls, hidden controls and secrets out of Jev candidates", async () => {
  const device = emulator(page("Orders",
    button("Delete history"), button("Reset preferences"),
    button("Editing", { class: "android.widget.Switch", interactions: ["CLICKABLE", "CHECKABLE"] }),
    button("Disabled", { state: ["DISABLED"] }),
    button("Hidden", { "off-screen": true }),
    text("editor-value", { class: "android.widget.EditText", "resource-id": "search", state: ["FOCUSED"],
      children: [text("editor-descendant")] }),
    text("secret-value", { interactions: ["PASSWORD"], "content-desc": "secret-desc", "resource-id": "password" }),
  ));
  const { report, payloads } = await cli(device);
  assert.equal(report.reason, "text_required");
  assert.deepEqual(device.gestures, []);
  assert.ok(report.screen.excluded.some(({ label, reason }) => label === "Delete history" && reason === "mutating_control"));
  assert.doesNotMatch(JSON.stringify({ report, payloads }), /editor-value|editor-descendant|secret-value|secret-desc|"Hidden"/);
});

test("stops at text input or authentication before considering a gesture", async () => {
  for (const [judgment, reason] of [
    [{ text_required: 0.9 }, "text_required"],
    [{ authentication: 0.9, reached: 0.98 }, "authentication_required"],
    [{ navigation_goal: 0.4 }, "not_navigation_only"],
  ]) {
    const device = emulator(start);
    const { report } = await cli(device, { judgment });
    assert.equal(report.reason, reason);
    assert.deepEqual(device.gestures, []);
  }
});

test("stops for ambiguous Jev probabilities and includes all compared scores", async () => {
  const device = emulator(start);
  const { report } = await cli(device, { actionProbability: 0.59 });
  assert.equal(report.reason, "ambiguous_action");
  assert.deepEqual(Object.values(report.trace[0].decision.probabilities).map((value) => value.toFixed(2)), ["0.59", "0.41"]);
  assert.deepEqual(device.gestures, []);
});

test("stops on an uninformative accessibility tree instead of guessing how to leave it", async () => {
  const app = page("App",
    { class: "android.webkit.WebView", resourceId: "body", bounds },
    button("Off-screen content", { "off-screen": true }),
  );
  const device = emulator(app);
  const { report, payloads } = await cli(device);
  assert.equal(report.reason, "unreadable_screen");
  assert.deepEqual(device.gestures, []);
  assert.ok(payloads.every(({ questions }) => questions.recommendation));
});

test("uses a WebView's accessible link and never offers the clickable WebView root as a tap", async () => {
  const web = page("Library", {
    class: "android.webkit.WebView", bounds, interactions: ["CLICKABLE"],
    children: [
      text("Library guide"),
      button(undefined, { class: "android.view.View", contentDesc: "View opening hours", resourceId: "hours" }),
    ],
  });
  const device = emulator(web, { next: [page("Hours", text("Monday: 09:00 to 17:00"))] });
  const { report } = await cli(device, {
    pick: "View opening hours", flags: ["--goal", "Show opening hours", "--expect", '{"text":"Monday: 09:00 to 17:00"}'],
  });
  assert.equal(report.status, "reached");
  assert.deepEqual(Object.values(report.trace[0].decision.options), ["View opening hours", "Android Back"]);
  assert.deepEqual(device.gestures, [["tap", "275", "370"]]);
});

test("stops before a tap when the target moves, becomes ambiguous, or the window changes", async () => {
  for (const [change, reason] of [
    [(device) => device.set(page("Wallet", button("Order history", { bounds: "[20,100][520,160]" }))), "stale_or_ambiguous_target"],
    [(device) => device.set(page("Wallet", button("Order history"), button("Order history", { bounds: "[20,100][520,160]" }))), "stale_or_ambiguous_target"],
    [(device) => { device.token = "b02"; }, "screen_changed_before_action"],
  ]) {
    const device = emulator(start);
    const { report } = await cli(device, { onDecision: change });
    assert.equal(report.reason, reason);
    assert.deepEqual(device.gestures, []);
  }
});

test("package change wins before a tap and after a tap, even if the other app exposes the requested text", async () => {
  const crossed = (device) => { device.app = "com.example.other"; };
  for (const afterTap of [false, true]) {
    const device = emulator(start, { next: [destination], onGesture: afterTap ? crossed : undefined });
    const { report } = await cli(device, {
      flags: ["--expect", target], onDecision: afterTap ? undefined : crossed,
    });
    assert.equal(report.reason, "foreground_package_changed");
    assert.equal(report.foregroundPackage, "com.example.other");
    assert.equal(report.trace[0].executed, afterTap);
    assert.equal(report.recommendation.selected, "check_foreground");
    assert.equal(report.screen.title, "Wallet");
    assert.equal(device.gestures.length, afterTap ? 1 : 0);
  }
});

test("scroll uses the visible viewport and stops when only pixel positions change", async () => {
  const list = (label, top) => page("Orders", {
    class: "androidx.recyclerview.widget.RecyclerView", "resource-id": "list",
    bounds: "[40,400][1000,2000]", interactions: ["SCROLLABLE"],
    children: [text(label, { bounds: `[80,${top}][400,${top + 50}]` })],
  });
  for (const [label, status, reason] of [
    ["Earlier orders", "blocked", "scroll_no_progress"],
    ["No past orders", "reached", undefined],
  ]) {
    const device = emulator(list("Earlier orders", 900), { next: [list(label, 895)] });
    const { report } = await cli(device, { pick: "Scroll down", flags: ["--expect", target] });
    assert.equal(report.status, status);
    assert.equal(report.reason, reason);
    assert.deepEqual(device.gestures, [["swipe", "520", "1600", "520", "800", "350"]]);
  }
});

test("uses Android Back as a scored option to leave an overlay when supported", async () => {
  const overlay = page("Details panel", text("Press Back to close the panel"));
  const device = emulator(overlay, { next: [start, destination] });
  const first = await cli(device, { flags: ["--max-steps", "1", "--expect", target], pick: "Android Back" });
  assert.equal(first.report.reason, "step_limit");
  assert.equal(first.report.trace[0].decision.source, "local");
  assert.deepEqual(device.gestures, [["keyevent", "4"]]);
  const second = await cli(device, { flags: ["--expect", target] });
  assert.equal(second.report.confirmedBy, "explicit_criterion");
  assert.equal(device.gestures.length, 2);
});

test("waits for a real destination list to replace a loading placeholder without repeating a gesture", async () => {
  const loading = page("Orders", text("Loading orders", { class: "android.widget.ProgressBar" }));
  let waits = 0;
  const device = emulator(start, { next: [loading], onWait(state) {
    if (++waits === 4) state.set(destination);
  } });
  const { report, payloads, progress } = await cli(device, {
    flags: ["--expect", target],
    judgment: ({ screen }) => ({ reached: 0.95, loading: screen.visible.some(({ role }) => role === "ProgressBar") ? 0.95 : 0.1 }),
  });
  assert.equal(report.confirmedBy, "explicit_criterion");
  assert.deepEqual(report.trace.map(({ arrival }) => arrival.matched), [false, false, true]);
  assert.equal(progress.filter((message) => message.includes("Waiting")).length, 1);
  assert.equal(payloads.filter(({ questions }) => questions.reached).length, 2);
  assert.equal(device.gestures.length, 1);
});

test("does not send gestures after the time budget or report a provider error as a navigation judgment", async () => {
  const device = emulator(start);
  const timed = await cli(device, { flags: ["--timeout", "1"], judgment: { loading: 0.95 } });
  assert.equal(timed.report.reason, "timeout");
  const failed = await cli(device, { fail: new Error("unavailable") });
  assert.equal(failed.report.reason, "jev_unavailable");
  assert.deepEqual(device.gestures, []);
});
