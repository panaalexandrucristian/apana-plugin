import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { sendGesture, waitForStable } from "../../android-ui-step/scripts/ui-step.mjs";

export class NavigationStop extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

export const runCommand = (command, args, timeout) => spawnSync(command, args, {
  encoding: "utf8", timeout, maxBuffer: 16 * 1024 * 1024, killSignal: "SIGKILL", windowsHide: true,
});

const waitCell = new Int32Array(new SharedArrayBuffer(4));
const wait = (milliseconds) => Atomics.wait(waitCell, 0, 0, milliseconds);

const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const roleOf = (node) => (node.class ?? "").split(".").at(-1);
const labelOf = (node) => node.text || node.description || "";
const has = (node, interaction) => node.interactions.includes(interaction);
const textOf = (value) => typeof value === "string" ? value.trim() : "";
const rectangle = (value) => {
  const numbers = /^\[(-?\d+),\s*(-?\d+)\]\[(-?\d+),\s*(-?\d+)\]$/.exec(value ?? "")?.slice(1).map(Number);
  return numbers && numbers[0] < numbers[2] && numbers[1] < numbers[3] ? numbers : null;
};
const encloses = ([left, top, right, bottom], [x, y, x2, y2]) => x >= left && y >= top && x2 <= right && y2 <= bottom;
const editor = (node) => has(node, "EDITABLE") || ["EditText", "AutoCompleteTextView", "MultiAutoCompleteTextView"].includes(node.role);
const setting = (node) => has(node, "CHECKABLE") || ["CheckBox", "Switch", "SwitchCompat", "ToggleButton", "SeekBar", "RadioButton", "Spinner"].includes(node.role);
const ownEffect = /\b(?:delete|deletes|remove|removes|erase|clear|reset|save|submit|send|buy|pay|purchase|install|uninstall|redeem|activate|confirm|accept|agree|checkout|cancel\s+order|place\s+(?:an?\s+)?order|sign\s*(?:in|out)|log\s*(?:in|out))\b/iu;
const backLabel = /^(?:back|go back|navigate up)$/iu;

function flatten(roots, windowBounds) {
  const nodes = [];
  function visit(raw, parent, depth) {
    if (raw?.["off-screen"] === true || raw?.visible === false) return;
    const id = textOf(raw?.["resource-id"] ?? raw?.resourceId);
    const role = roleOf(raw ?? {});
    const interactions = (raw?.interactions ?? []).map((name) => name.toUpperCase());
    const state = (raw?.state ?? []).map((name) => name.toUpperCase());
    const bounds = rectangle(raw?.bounds);
    const visible = bounds && encloses(windowBounds, bounds);
    const isPassword = raw?.password === true || interactions.includes("PASSWORD");
    const hidesText = isPassword || editor({ role, interactions }) || parent?.hidesText;
    const node = {
      id, role, bounds, visible, interactions, state, parent, depth, isPassword, hidesText,
      enabled: raw?.enabled !== false && parent?.enabled !== false && !state.includes("DISABLED"),
      text: hidesText ? "" : textOf(raw?.text),
      description: isPassword || parent?.hidesText ? "" : textOf(raw?.["content-desc"] ?? raw?.contentDesc),
      children: [],
    };
    if (visible) nodes.push(node);
    for (const child of raw?.children ?? []) {
      const descendant = visit(child, node, depth + 1);
      if (descendant) node.children.push(descendant);
    }
    return node;
  }
  for (const root of roots) visit(root, null, 0);
  return nodes;
}

function contextOf(node) {
  const labels = [], evidence = [];
  let gated = false;
  function add(item) {
    if (item.visible) {
      gated ||= editor(item) || setting(item) || item.isPassword;
      if (item.text) labels.push(item.text);
      if (item.description) labels.push(item.description);
      if (item.state.length) evidence.push(...item.state);
    }
    for (const child of item.children) add(child);
  }
  add(node);
  return { labels: [...new Set(labels)], state: [...new Set(evidence)], gated };
}

function toControl(node, context) {
  const [label, ...summary] = context.labels;
  return {
    kind: "tap", label, summary: summary.slice(0, 3), resourceId: node.id, role: node.role, state: context.state,
    bounds: node.bounds, description: node.description,
  };
}

function viewportOf(node) {
  return hash(node.children.filter((child) => child.visible).map((child) => {
    const { labels, state } = contextOf(child);
    return [child.id, child.role, labels, state.filter((value) => value !== "FOCUSED")];
  }));
}

function scrollControls(nodes) {
  const height = ({ bounds: [, top, , bottom] }) => bottom - top;
  const targets = nodes.filter((node) => node.enabled && has(node, "SCROLLABLE") && height(node) >= 120)
    .sort((a, b) => height(b) - height(a) || b.depth - a.depth);
  const target = targets.find((node) => !targets.some((child) => child.parent === node && height(child) >= height(node) * 0.7));
  if (!target) return [];
  const viewport = viewportOf(target);
  return ["up", "down"].map((direction) => ({
    kind: "scroll", label: `Scroll ${direction}`, summary: [], resourceId: target.id, role: target.role,
    state: [], bounds: target.bounds, direction, viewport,
  }));
}

export function observeLayout(windows, component) {
  const apps = windows.filter((window) => window.type === "APPLICATION");
  const focused = apps.filter((window) => window.focused === true);
  const active = apps.filter((window) => window.active === true);
  const [window, extra] = focused.length ? focused : active.length ? active : apps;
  const bounds = rectangle(window?.bounds);
  if (!bounds || extra || !Array.isArray(window.content)) {
    throw new NavigationStop("unreadable_screen", "Could not identify one active application window.");
  }
  const nodes = flatten(window.content, bounds);
  const content = [], editors = [];
  const controls = [], excluded = [];
  for (const node of nodes) {
    if (labelOf(node) || node.id || node.role === "ProgressBar") {
      content.push({
        text: node.text, description: node.description, role: node.role, resourceId: node.id, state: node.state,
      });
    }
    if (editor(node) || node.isPassword) {
      editors.push({
        label: node.description || node.id || node.role, focused: node.state.includes("FOCUSED"), password: node.isPassword,
      });
    }
    // WebView itself can advertise CLICKABLE while its accessible links are separate targets.
    if (node.role === "WebView" || !node.enabled || !has(node, "CLICKABLE") || has(node, "SCROLLABLE")) continue;
    const context = contextOf(node);
    if (!context.labels.length) continue;
    const target = toControl(node, context);
    if (context.gated || context.labels.some((text) => ownEffect.test(text))) {
      excluded.push({ label: target.label, reason: context.gated ? "edit_or_setting_control" : "mutating_control" });
      continue;
    }
    controls.push(target);
  }
  if (!content.length) throw new NavigationStop("unreadable_screen", "The active window exposes no usable interface elements.");
  const scroll = scrollControls(nodes);
  const back = controls.some((item) => backLabel.test(item.label)) ? [] : [{
    kind: "back", label: "Android Back", summary: [], role: "System navigation", state: [],
  }];
  const candidates = [...controls, ...scroll, ...back];
  const seen = new Map();
  for (const candidate of candidates) {
    // An ID alone is not unique: Android commonly repeats a resource ID in each row.
    candidate.identity = hash([candidate.kind, candidate.label, candidate.resourceId, candidate.role, candidate.summary, candidate.state]);
    seen.set(candidate.identity, (seen.get(candidate.identity) ?? 0) + 1);
  }
  const actions = candidates.filter((candidate) => {
    if (seen.get(candidate.identity) === 1) return true;
    excluded.push({ label: candidate.label, reason: "ambiguous_target" });
    return false;
  });
  const title = textOf(window["window-title"]);
  const structure = { component, title, bounds, layer: window.layer };
  const windowId = hash(structure);
  const screenId = hash({ windowId, content, editors, controls: actions.map(({ identity, bounds: area }) => [identity, area]) });
  const settledContent = content.map((node) => node.state.includes("FOCUSED")
    ? { ...node, state: node.state.filter((value) => value !== "FOCUSED") }
    : node);
  const settledId = hash({ windowId, content: settledContent, scroll: scroll.map((candidate) => candidate.viewport) });
  return { id: screenId, settledId, windowId, title, content, editors, excluded, actions };
}

export function openDevice({ serial, app, run, remaining, now, timing, sleep = wait }) {
  let lastScreen = null;
  let strictlySettled = false;
  let lastObservationMs = 0;
  const command = (name, args, max = 12_000) => {
    const timeout = Math.min(max, remaining());
    if (timeout <= 0) throw new NavigationStop("timeout", "The navigation time limit was reached.");
    const result = run(name, args, timeout);
    if (result.error && remaining() <= 0) throw new NavigationStop("timeout", "The navigation time limit was reached.");
    return result;
  };
  const adb = (...args) => command("adb", ["-s", serial, ...args]);
  const focus = () => {
    const displays = adb("shell", "dumpsys", "window", "displays");
    const result = displays.status === 0 && displays.stdout?.includes("mCurrentFocus=")
      ? displays : adb("shell", "dumpsys", "window");
    const match = result.status === 0 && /^\s*mCurrentFocus=[^\r\n]*?\bu\d+\s+([^\s}/]+\/[^\s}]+)/m.exec(result.stdout ?? "");
    if (!match) throw new NavigationStop("unreadable_focus", "Could not read the foreground Android window.");
    const [window, component] = match;
    const foregroundPackage = component.split("/")[0];
    if (foregroundPackage !== app) {
      throw new NavigationStop("foreground_package_changed", "The foreground package is outside this run.", { foregroundPackage });
    }
    return window.trim();
  };

  function observe() {
    strictlySettled = false;
    const started = now();
    try {
      const window = focus();
      const layout = command("android", ["layout", "--no-idle", "--device", serial]);
      if (layout.status !== 0) throw new NavigationStop("unreadable_screen", "Android could not read the accessibility layout.");
      let windows;
      try { windows = JSON.parse(layout.stdout); } catch {
        throw new NavigationStop("unreadable_screen", "Android did not return a JSON accessibility layout.");
      }
      if (focus() !== window) throw new NavigationStop("screen_changed_before_action", "The Android window changed while it was being read.");
      if (!Array.isArray(windows)) throw new NavigationStop("unreadable_screen", "Android did not return a list of windows.");
      lastScreen = observeLayout(windows, window);
      return lastScreen;
    } finally {
      lastObservationMs = now() - started;
      timing.observationMs += lastObservationMs;
    }
  }

  const pause = (seconds) => {
    const duration = Math.min(seconds * 1000, remaining());
    if (duration <= 0) throw new NavigationStop("timeout", "The navigation time limit was reached.");
    const started = now();
    try {
      sleep(duration);
    } finally {
      timing.settlingWaitMs += now() - started;
    }
  };

  function act(before, action, record) {
    const fresh = observe();
    if (fresh.windowId !== before.windowId) {
      throw new NavigationStop("screen_changed_before_action", "The active window changed before the gesture.");
    }
    const target = fresh.actions.find((candidate) => candidate.identity === action.identity);
    if (!target || JSON.stringify(target.bounds) !== JSON.stringify(action.bounds)) {
      throw new NavigationStop("stale_or_ambiguous_target", "The selected control moved, disappeared or is no longer unique.");
    }
    if (fresh.id !== before.id) {
      throw new NavigationStop("screen_changed_before_action", "The visible evidence changed before the gesture.");
    }
    let coordinates = [];
    if (target.bounds) {
      const [left, top, right, bottom] = target.bounds;
      const x = Math.floor((left + right) / 2);
      coordinates = [x, Math.floor((top + bottom) / 2)];
      if (action.kind === "scroll") {
        const high = Math.round(top + (bottom - top) * 0.25);
        const low = Math.round(top + (bottom - top) * 0.75);
        const [start, end] = action.direction === "down" ? [low, high] : [high, low];
        coordinates = [x, start, x, end, 350];
      }
    }
    sendGesture((...args) => {
      record("attempted");
      if (adb(...args).status !== 0) throw new NavigationStop("gesture_failed", "ADB could not confirm the Android gesture.");
      record("executed");
    }, action.kind, coordinates);
    const readSettlingScreen = () => {
      // During an activity transition Android may briefly expose no focus or change it mid-read.
      const retryUntil = now() + 2500;
      for (;;) {
        try {
          return observe();
        } catch (error) {
          const transitioning = error instanceof NavigationStop
            && (error.code === "unreadable_focus" || error.code === "screen_changed_before_action");
          const retryMs = retryUntil - now();
          if (!transitioning || retryMs <= 0) throw error;
          pause(Math.min(250, retryMs) / 1000);
        }
      }
    };
    // Slow accessibility reads may need an extra sample to settle across a transition.
    const settleSeconds = Math.max(6, Math.min(18, 3 * lastObservationMs / 1000));
    const result = waitForStable(readSettlingScreen, ({ settledId }) => settledId, {
      now, sleep: pause, timeout: settleSeconds, initialWait: 0.35, interval: 0.6,
    });
    if (!result.settled) throw new NavigationStop("unsettled_screen", "The screen did not stabilize after the gesture.");
    strictlySettled = result.current.id === result.previous.id;
    return result.current;
  }
  // Two consecutive identical, foreground-checked snapshots can confirm local evidence.
  const confirm = (screen) => strictlySettled && screen === lastScreen ? lastScreen : observe();
  return { observe, act, pause, confirm, latest: () => lastScreen };
}
