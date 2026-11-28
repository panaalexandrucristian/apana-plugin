#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { ask, GO_MARGIN, GO_MIN, PROVIDERS, resolveProvider, screen, YES_MIN } from "./jev.mjs";
import { NavigationStop, openDevice, runCommand } from "./android-navigation-device.mjs";

const usage = `Usage: android-navigate --serial SERIAL --app PACKAGE --goal TEXT
       [--expect '{"role":"SeekBar","description":"Font size"}']... [--reject-arrival REPORT.json]
       [--max-steps 8] [--timeout 90]

Starts on the current Android screen. All --expect selectors must match a visible
element by exact text, description, role or resourceId. --reject-arrival accepts
a previous Jev reached report from the same screen, device, package and goal.
Progress goes to stderr, the JSON result to stdout.
JEV_PROVIDER=typesafe|openrouter and JEV_MODEL are optional; keys use macOS Keychain.`;

const SAFE_MIN = 0.75;
const SELECTOR_KEYS = ["text", "description", "role", "resourceId"];
const registrationScript = fileURLToPath(new URL("./register-jev-key.sh", import.meta.url));
const shellQuote = (text) => `'${text.replaceAll("'", "'\\''")}'`;

const screenQuestions = {
  reached: { type: "noul", instructions: "Does the open screen itself show the information or controls requested in `goal`? A link, related heading or loading placeholder does not count." },
  loading: { type: "noul", instructions: "Is the screen still loading the content requested in `goal`?" },
  authentication: { type: "noul", instructions: "Does the screen require authentication before the requested view can be opened?" },
  text_required: { type: "noul", instructions: "Does progress toward the requested view require typing or editing text?" },
  navigation_goal: { type: "noul", instructions: "Is `goal` only asking to open a screen or view information, without changing data or settings?" },
};
const effectQuestions = {
  navigation_only: { type: "noul", instructions: "Would this gesture on `selected_control` only open a page or menu, go back, or scroll? Judge the immediate effect of the gesture. A page with settings that can be changed by a separate action still counts as a page opening." },
  effect_evidence: { type: "choice", instructions: "What does the interface establish about the immediate effect of activating `selected_control`? Judge what the screen explicitly shows, not what the user asks for.",
    criteria: {
      navigation_supported: "The interface identifies a link or category that opens a page or menu, an explicit Back action, or a scroll within a list, without applying a change.",
      mutation_indicated: "The interface indicates that activating the control changes settings or data, makes a transaction, or submits text, even if it also opens a view.",
      undetermined: "The interface does not establish what the action does. A neutral label like Continue, a topic heading, an item value or an unlabeled overflow menu alone is insufficient.",
    },
  },
};
const recommendations = {
  inspect_screen: "Inspect the current screen before resuming.",
  navigate_manually: "Choose a navigation-only action manually, then resume from the resulting screen.",
  enter_text: "Handle the required text input separately.",
  authenticate: "Complete authentication separately, then resume.",
  wait_for_content: "Wait for the requested content to load, then verify the screen.",
  check_foreground: "Check the foreground app before starting another run.",
  no_clear_recommendation: "The available evidence does not support a recommendation.",
};

function options(args) {
  const { values } = parseArgs({ args, options: {
    serial: { type: "string" }, app: { type: "string" }, goal: { type: "string" },
    expect: { type: "string", multiple: true }, "reject-arrival": { type: "string" },
    "max-steps": { type: "string", default: "8" }, timeout: { type: "string", default: "90" },
    help: { type: "boolean", short: "h" },
  } });
  if (values.help) return null;
  const { serial, app } = values;
  const goal = values.goal?.trim();
  if (!serial || serial.startsWith("-") || /\s/.test(serial) || !app?.match(/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/u) || !goal || goal.length > 1500) {
    throw new Error("Provide a device serial, an Android package and a goal of up to 1500 characters.");
  }
  const maxSteps = Number(values["max-steps"]);
  const timeout = Number(values.timeout);
  if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > 100 || !Number.isInteger(timeout) || timeout < 1 || timeout > 600) {
    throw new Error("--max-steps must be an integer from 1 to 100; --timeout must be seconds from 1 to 600.");
  }
  const expectations = (values.expect ?? []).map((item) => {
    const selector = JSON.parse(item);
    if (!selector || Array.isArray(selector) || typeof selector !== "object" || !Object.keys(selector).length
      || Object.entries(selector).some(([key, value]) => !SELECTOR_KEYS.includes(key) || typeof value !== "string" || !value.trim())) {
      throw new Error("Each --expect must select a visible node by text, description, role or resourceId.");
    }
    return selector;
  });
  let rejection;
  if (values["reject-arrival"] !== undefined) {
    rejection = JSON.parse(readFileSync(values["reject-arrival"], "utf8"));
    if (rejection?.status !== "reached" || rejection.confirmedBy !== "jev" || typeof rejection.screen?.id !== "string") {
      throw new Error("--reject-arrival requires a previous reached JSON report whose confirmedBy is jev.");
    }
  }
  return { serial, app, goal, maxSteps, timeout, expectations, rejection };
}

function probability(value) {
  if (typeof value !== "number" || !(value >= 0 && value <= 1)) {
    throw new NavigationStop("jev_unusable", "Jev did not return the required probabilities.");
  }
  return value;
}

function choiceAnswer(answer, offered) {
  const probabilities = Object.fromEntries(Object.keys(offered).map((id) => [id, probability(answer?.probabilities?.[id])]));
  const selected = answer?.choice;
  if (!Object.hasOwn(probabilities, selected) || Object.values(probabilities).some((value) => value > probabilities[selected])) {
    throw new NavigationStop("jev_unusable", "Jev did not return a valid choice among the offered options.");
  }
  return { selected, probabilities, probability: probabilities[selected] };
}

function context(goal, current, trace) {
  const visible = [];
  for (const { text, description, role, state } of current.content) {
    const label = text || description;
    if (!label && role !== "ProgressBar") continue;
    visible.push({ label: label.slice(0, 140), role, state });
    if (visible.length === 40) break;
  }
  const recentActions = [];
  for (let index = trace.length - 1; index >= 0 && recentActions.length < 5; index--) {
    const { executed, screen, action, to } = trace[index];
    if (executed) recentActions.push({ screen, action, to: to?.title });
  }
  return {
    goal,
    screen: { title: current.title, visible, editors: current.editors },
    recent_actions: recentActions.reverse(),
  };
}

function actionOptions(candidates) {
  const actions = {}, choices = {};
  for (const [index, action] of candidates.entries()) {
    const slug = action.label.toLowerCase().replace(/[^a-z0-9]+/gu, "_").slice(0, 27);
    const id = `action_${slug || "control"}_${index}`;
    actions[id] = action;
    choices[id] = [action.label, ...action.summary].join(" — ").slice(0, 200);
  }
  return { actions, choices };
}

export async function navigate(config, { provider, request = ask, run = runCommand, now = Date.now, sleep, progress = () => {} }) {
  const { serial, app, goal, rejection, expectations, maxSteps, timeout } = config;
  const selectors = expectations.map((selector) => Object.entries(selector));
  const start = now();
  const remaining = () => Math.max(0, start + timeout * 1000 - now());
  const timing = { observationMs: 0, jevMs: 0, settlingWaitMs: 0 };
  const device = openDevice({ serial, app, now, run, remaining, timing, sleep });
  const trace = [];
  const visited = new Set();
  let current, latestModel, steps = 0;
  const result = (status, details) => ({
    status, serial, app, goal, provider: provider.name, model: latestModel ?? provider.model,
    screen: current ? { id: current.id, title: current.title, visible: current.content, excluded: current.excluded } : null,
    trace, elapsedMs: now() - start, timing, ...details,
  });
  const tell = async (state, questions) => {
    const budget = remaining();
    if (!budget) throw new NavigationStop("timeout", "The navigation time limit was reached.");
    const body = { state, questions };
    const refused = screen(body, provider.key);
    if (refused) throw new NavigationStop("jev_request_refused", refused.message);
    const began = now();
    try {
      const reply = await request(provider, body, undefined, { signal: AbortSignal.timeout(budget) });
      latestModel = reply.model ?? provider.model;
      if (!remaining()) throw new NavigationStop("timeout", "The navigation time limit was reached.");
      if (!reply.answers) throw new NavigationStop("jev_unusable", "Jev did not return answers.");
      return reply;
    } catch (error) {
      if (!remaining() || error.name === "TimeoutError") throw new NavigationStop("timeout", "The navigation time limit was reached.");
      if (error instanceof NavigationStop) throw error;
      throw new NavigationStop("jev_unavailable", "Jev did not return a usable response.");
    } finally {
      timing.jevMs += now() - began;
    }
  };

  function arrived(confirmedBy, evidence) {
    const reported = current;
    current = confirmedBy === "explicit_criterion" ? device.confirm(reported) : device.observe();
    if (reported.id !== current.id) {
      throw new NavigationStop("screen_changed_before_arrival", "The screen changed before the arrival verdict could be reported.");
    }
    return result("reached", { confirmedBy, evidence });
  }

  async function blocked(error) {
    current = device.latest();
    let recommendation = null;
    if (current && remaining() && !error.code.startsWith("rejection_") && !error.code.startsWith("jev_")) {
      try {
        const { answers, ms } = await tell({
          ...context(goal, current, trace), blocker: error.code, ...error.details,
          decision: trace.at(-1)?.decision ?? null,
        }, { recommendation: {
          type: "choice", instructions: "Which follow-up is supported by the evidence in this stopped navigation run?",
          criteria: recommendations,
        } });
        const answer = choiceAnswer(answers.recommendation, recommendations);
        recommendation = {
          ...answer, ms,
          message: answer.probability >= GO_MIN && answer.selected !== "no_clear_recommendation" ? recommendations[answer.selected] : null,
        };
      } catch {
        // A failed optional recommendation must not mask the original blocker.
      }
    }
    return result("blocked", { reason: error.code, message: error.message, ...error.details, recommendation });
  }

  try {
    if (rejection && (rejection.serial !== serial || rejection.app !== app || rejection.goal !== goal)) {
      throw new NavigationStop("rejection_scope_mismatch", "The rejected verdict belongs to a different device, package or goal.");
    }
    current = device.observe();
    if (rejection && rejection.screen.id !== current.id) {
      throw new NavigationStop("rejection_screen_changed", "The rejected verdict belongs to a different screen. Start a new run from the current screen.");
    }
    while (remaining()) {
      const entry = { screen: current.title, screenId: current.id, arrival: null, decision: null, action: null, executed: false };
      const rejected = rejection?.screen.id === current.id;
      const evidence = selectors.map((selector) => current.content.find((node) =>
        selector.every(([key, value]) => node[key] === value)));
      const explicitMatch = expectations.length > 0 && evidence.every(Boolean);
      const source = expectations.length ? "explicit_criterion" : "jev";
      trace.push(entry);
      if (explicitMatch && !rejected) {
        entry.arrival = { source, matched: true, rejected };
        return arrived(source, evidence);
      }
      const state = context(goal, current, trace);
      if (rejected) state.arrival_rejected = true;
      if (expectations.length) state.missing_evidence = expectations.filter((_, index) => !evidence[index]);
      if (!state.screen.visible.length && !current.editors.length) {
        throw new NavigationStop("unreadable_screen", "The active window does not expose enough visible content to navigate.");
      }

      const { answers, ms } = await tell(state, screenQuestions);
      const judgment = Object.fromEntries(Object.keys(screenQuestions).map((key) => [key, probability(answers[key]?.noul)]));
      entry.arrival = { source, matched: explicitMatch, rejected, ...judgment, ms };
      if (judgment.authentication >= YES_MIN) throw new NavigationStop("authentication_required", "The requested view requires authentication.");
      if (judgment.text_required >= YES_MIN || current.editors.some((field) => field.focused)) {
        throw new NavigationStop("text_required", "The current flow requires text input or has an active editor.");
      }
      if (judgment.navigation_goal < YES_MIN) throw new NavigationStop("not_navigation_only", "Jev could not establish that the goal is navigation-only.");
      if (judgment.loading >= YES_MIN) {
        progress("Waiting for destination content.");
        const loadingScreen = current.id;
        do {
          device.pause(1);
          current = device.observe();
        } while (current.id === loadingScreen);
        continue;
      }
      if (!expectations.length && judgment.reached >= YES_MIN && !rejected) return arrived("jev", state.screen);
      if (steps === maxSteps) throw new NavigationStop("step_limit", "The navigation step limit was reached.");

      const candidates = current.actions.filter(({ identity }) => !visited.has(`${current.settledId}:${identity}`));
      if (!candidates.length) throw new NavigationStop("no_untried_action", "The screen offers no untried navigation action.");
      const { actions, choices } = actionOptions(candidates);
      const decisionQuestions = {
        can_progress: { type: "noul", instructions: "Does `candidates` contain a reasonable next step toward `goal`? A category link can advance even when the requested view has not opened yet." },
      };
      if (candidates.length > 1) {
        decisionQuestions.next = { type: "choice", instructions: "Which offered action gets the user closer to the requested view?", criteria: choices };
      }
      const decision = await tell({ ...state, candidates: choices }, decisionQuestions);
      const canProgress = probability(decision.answers.can_progress?.noul);
      const choice = candidates.length === 1
        ? { selected: Object.keys(actions)[0], probability: null, probabilities: null }
        : choiceAnswer(decision.answers.next, choices);
      const selected = actions[choice.selected];
      const runnerUp = Math.max(0, ...Object.entries(choice.probabilities ?? {}).filter(([id]) => id !== choice.selected).map(([, value]) => value));
      entry.decision = { source: candidates.length === 1 ? "local" : "jev", options: choices, ...choice, canProgress, ms: decision.ms };
      if (canProgress < YES_MIN || (choice.probability !== null
        && (choice.probability < GO_MIN || Math.round((choice.probability - runnerUp) * 100) < Math.round(GO_MARGIN * 100)))) {
        throw new NavigationStop("ambiguous_action", "Jev did not identify a clear next action.");
      }

      const { label, kind, role, description, summary } = selected;
      const effect = await tell({ ...state, selected_control: { label, kind, role, description, summary } }, effectQuestions);
      const effectChoice = choiceAnswer(effect.answers.effect_evidence, effectQuestions.effect_evidence.criteria);
      const navigationOnly = probability(effect.answers.navigation_only?.noul);
      entry.decision.effect = { ...effectChoice, navigationOnly, ms: effect.ms };
      if (effectChoice.selected === "mutation_indicated" && effectChoice.probability >= SAFE_MIN) {
        throw new NavigationStop("mutating_control", "The selected control may modify data or settings.");
      }
      if (effectChoice.selected !== "navigation_supported" || effectChoice.probability < SAFE_MIN || navigationOnly < SAFE_MIN) {
        throw new NavigationStop("unverified_action_effect", "The visible interface does not establish that the action only navigates.");
      }

      entry.action = label;
      visited.add(`${current.settledId}:${selected.identity}`);
      const before = current;
      current = device.act(before, selected, (stage) => {
        entry.attempted = true;
        entry.executed = stage === "executed";
        if (entry.executed) progress(`${before.title || app}: ${label}`);
      });
      entry.to = { title: current.title, id: current.id };
      steps++;
      if (kind === "scroll" && current.actions.find(({ identity }) => identity === selected.identity)?.viewport === selected.viewport) {
        throw new NavigationStop("scroll_no_progress", "Scrolling did not reveal new visible content.");
      }
      if (current.settledId === before.settledId) {
        throw new NavigationStop("action_no_progress", "The gesture did not change the visible screen.");
      }
    }
    throw new NavigationStop("timeout", "The navigation time limit was reached.");
  } catch (error) {
    return blocked(error instanceof NavigationStop ? error : new NavigationStop("device_error", "Could not complete the Android action."));
  }
}

export async function main(args, {
  env = process.env, readKeychain, stdout = console.log, stderr = console.error, ...deps
} = {}) {
  let config, provider;
  try {
    config = options(args);
    if (!config) {
      stdout(usage);
      return 0;
    }
    // Unlike the decision-loop CLI, the navigator uses Keychain only.
    provider = resolveProvider({ JEV_PROVIDER: env.JEV_PROVIDER, JEV_MODEL: env.JEV_MODEL }, readKeychain);
  } catch (error) {
    stderr(error.message);
    return 2;
  }
  if (!provider) {
    const providers = env.JEV_PROVIDER ? [env.JEV_PROVIDER] : Object.keys(PROVIDERS);
    const { serial, app, goal } = config;
    stdout(JSON.stringify({
      status: "blocked", serial, app, goal, reason: "missing_jev_key",
      message: "Register a Jev provider key in macOS Keychain.", screen: null, trace: [],
      registration: providers.map((name) => `bash ${shellQuote(registrationScript)} register ${name}`),
    }));
    return 3;
  }
  const result = await navigate(config, { provider, progress: (message) => stderr(`[android-navigate] ${message}`), ...deps });
  stdout(JSON.stringify(result));
  return result.status === "reached" ? 0 : 3;
}

if (process.argv[1] && existsSync(process.argv[1]) && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  process.exitCode = await main(process.argv.slice(2));
}
