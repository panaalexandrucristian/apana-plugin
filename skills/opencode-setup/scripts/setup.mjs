#!/usr/bin/env node
// Checks and updates the Apana skills that install something into OpenCode, by running their own scripts
// (found next to this skill, so it works from a checkout, the marketplace clone and the plugin cache). It copies none of their logic and
// makes no backups: each script makes its own where it makes any. An update first updates the apana plugin through Claude Code and then
// runs the steps from the copy it installed. Node stdlib only.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SKILLS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const TIMEOUT_MS = 120_000;

/** The skills in the order they run. `check`, `update` and `preview` are the arguments of each script; skill 6 has no --check.
 * `timeoutMs` replaces the default for a script whose update runs a slow installer. */
export const STEPS = Object.freeze([
  { name: "install-opencode-plugin", file: "install.mjs", check: ["--check"], update: ["--migrate"], preview: ["--migrate", "--dry-run"] },
  { name: "opencode-shell-guard", file: "shell-guard.mjs", check: ["--check"], update: [], preview: ["--dry-run"], repairsShell: true },
  { name: "opencode-tool-mask", file: "tool-mask.mjs", check: ["--check"], update: [], preview: ["--dry-run"] },
  { name: "opencode-claude-rules", file: "claude-rules.mjs", check: ["--check"], update: [], preview: ["--dry-run"] },
  { name: "opencode-plugin-skills-sync", file: "install.py", check: ["--check"], update: [], preview: ["--dry-run"], warnOnlyPreview: true },
  { name: "install-opencode-auto", file: "install.py", check: ["--dry-run"], update: [], preview: null, probe: true },
  { name: "opencode-claude-mem", file: "claude-mem.mjs", check: ["--check"], update: [], preview: ["--dry-run"], timeoutMs: 20 * 60_000 },
  { name: "opencode-agent-prompt", file: "agent-prompt.mjs", check: ["--check"], update: [], preview: ["--dry-run"] },
  { name: "opencode-rust-read", file: "install.mjs", check: ["--check"], update: [], preview: ["--dry-run"], timeoutMs: 30 * 60_000 },
]);

const USAGE = "usage: setup.mjs [--check | --dry-run]; with no argument it updates";
const FAIL_LINE = /^fail\s/m;
const SHELL_REPAIRABLE = /^fail\s+"shell" is .*, which is not an executable bash$/;
const AUTO_CHANGE = /^ok\s+.*: would (?:be new|be updated|add the PATH block|update the PATH block)$/m;

/** The plugin update that runs before the steps, and the variable that tells the copy it hands over to not to run it again. */
export const PLUGIN_COMMANDS = Object.freeze([["plugin", "marketplace", "update", "apana-private"], ["plugin", "update", "apana@apana-private"]]);
export const UPDATED_ENV = "APANA_SETUP_PLUGIN_UPDATED";
const PLUGIN_KEY = "apana@apana-private";
const PLUGIN_TIMEOUT_MS = 5 * 60_000;
const HANDOVER_TIMEOUT_MS = 60 * 60_000;

const scriptPath = (skillsDir, step) => join(skillsDir, step.name, "scripts", step.file);

/** The user-scope install of apana that Claude Code records, or null when there is none to read. */
function installedPlugin(env) {
  const config = env.CLAUDE_CONFIG_DIR || join(env.HOME ?? "", ".claude");
  try {
    const entries = JSON.parse(readFileSync(join(config, "plugins", "installed_plugins.json"), "utf8")).plugins?.[PLUGIN_KEY] ?? [];
    const entry = entries.find((e) => e.scope === "user") ?? entries[0];
    return entry?.installPath ? { version: entry.version ?? "unknown", path: entry.installPath } : null;
  } catch {
    return null;
  }
}

const samePath = (a, b) => existsSync(a) && existsSync(b) && realpathSync(a) === realpathSync(b);

/** Updates the plugin; returns the lines to print and, when the update installed a copy other than this one, its setup.mjs. */
function updatePlugin({ env, cwd }, skillsDir) {
  const before = installedPlugin(env);
  for (const args of PLUGIN_COMMANDS) {
    const result = spawnSync("claude", args, { encoding: "utf8", env, cwd, timeout: PLUGIN_TIMEOUT_MS });
    const launch = result.error ? `could not run it: ${result.error.message}` : result.signal ? `ended by signal ${result.signal}` : null;
    if (launch || result.status !== 0) {
      const run = { launch, status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "", command: `claude ${args.join(" ")}` };
      return { failed: true, summary: `${"failed".padEnd(12)} apana plugin: the plugin update failed, so no step ran`, detail: details("apana plugin update", run) };
    }
  }
  const after = installedPlugin(env);
  if (!after) return { summary: `${"ok".padEnd(12)} apana plugin: updated; Claude Code records no install of ${PLUGIN_KEY}, so the steps run from this copy` };
  const change = before?.version === after.version ? `${after.version}, already the newest` : `${before?.version ?? "not installed"} -> ${after.version}`;
  const next = join(after.path, "skills", "opencode-setup", "scripts", "setup.mjs");
  if (samePath(join(after.path, "skills"), skillsDir)) return { summary: `${"ok".padEnd(12)} apana plugin: ${change}` };
  return { summary: `${"ok".padEnd(12)} apana plugin: ${change}; the steps run from ${next}`, next };
}

/** Runs one script with the caller's cwd and environment; never throws. */
function exec(skillsDir, step, args, { env, cwd }) {
  const script = scriptPath(skillsDir, step);
  if (!existsSync(script)) return { launch: `${script} does not exist`, stdout: "", stderr: "" };
  const python = step.file.endsWith(".py");
  const result = spawnSync(python ? "python3" : process.execPath, python ? ["-I", script, ...args] : [script, ...args], {
    encoding: "utf8", env, cwd, timeout: step.timeoutMs ?? TIMEOUT_MS,
  });
  const launch = result.error ? `could not run it: ${result.error.message}` : result.signal ? `ended by signal ${result.signal}` : null;
  return { launch, status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "", command: `${python ? "python3 -I" : "node"} ${script} ${args.join(" ")}`.trim() };
}

/** ok, needs update or failed, from the exit status and the lines of one check run. */
function classify(step, run) {
  if (run.launch) return "failed";
  if (step.probe) {
    if (run.status !== 0 || FAIL_LINE.test(run.stdout)) return "failed";
    return AUTO_CHANGE.test(run.stdout) ? "needs update" : "ok";
  }
  if (run.status === 0) return "ok";
  if (run.status !== 1 || run.stderr.trim()) return "failed";
  const fails = run.stdout.split("\n").filter((line) => /^fail\s/.test(line));
  if (!fails.length) return "needs update";
  return step.repairsShell && fails.every((line) => SHELL_REPAIRABLE.test(line)) ? "needs update" : "failed";
}

/** True when a preview run is usable: exit 0, or (sync only) exit 1 with warnings and no fail line or error text. */
function previewOk(step, run) {
  if (run.launch || FAIL_LINE.test(run.stdout) || run.stderr.trim()) return false;
  return run.status === 0 || (run.status === 1 && step.warnOnlyPreview === true && /^warn\s/m.test(run.stdout));
}

const indent = (text) => text.replace(/\s+$/, "").split("\n").filter((line, i, all) => line !== "" || all.length > 1).map((line) => `    ${line}`).join("\n");

function details(label, run) {
  const lines = [`  ${label}${run.command ? ` (${run.command})` : ""}: ${run.launch ?? `exit ${run.status}`}`];
  if (run.stdout.trim()) lines.push(indent(run.stdout));
  if (run.stderr.trim()) lines.push("    [stderr]", indent(run.stderr));
  return lines.join("\n");
}

export function run(argv, { env = process.env, cwd = process.cwd(), skillsDir = SKILLS_DIR } = {}) {
  const lines = [];
  const finish = (code) => ({ code, output: lines.join("\n") + (lines.length ? "\n" : "") });
  const modes = argv.filter((arg) => arg === "--check" || arg === "--dry-run");
  const unknown = argv.filter((arg) => arg !== "--check" && arg !== "--dry-run");
  if (unknown.length || modes.length > 1 || new Set(modes).size !== modes.length) {
    lines.push(`fail ${unknown.length ? `unknown argument ${unknown[0]}` : "--check and --dry-run cannot be used together"}`, USAGE);
    return finish(2);
  }
  const mode = modes[0] === "--check" ? "check" : modes[0] === "--dry-run" ? "dry-run" : "update";
  const opts = { env, cwd };
  const check = (step) => {
    const result = exec(skillsDir, step, step.check, opts);
    return { result, status: classify(step, result) };
  };

  if (mode === "check") {
    const found = STEPS.map((step) => ({ step, ...check(step) }));
    for (const { step, status } of found) lines.push(`${status.padEnd(12)} ${step.name}`);
    for (const { step, result } of found) lines.push(details(step.name, result));
    return finish(found.every(({ status }) => status === "ok") ? 0 : 1);
  }

  const summary = [];
  const detail = [];
  let failed = false;
  if (mode === "update" && env[UPDATED_ENV] !== "1") {
    const plugin = updatePlugin(opts, skillsDir);
    lines.push(plugin.summary);
    if (plugin.failed) {
      for (const step of STEPS) lines.push(`${"not run".padEnd(12)} ${step.name}`);
      lines.push(plugin.detail);
      return finish(1);
    }
    if (plugin.next) {
      const child = spawnSync(process.execPath, [plugin.next], { encoding: "utf8", env: { ...env, [UPDATED_ENV]: "1" }, cwd, timeout: HANDOVER_TIMEOUT_MS });
      const launch = child.error ? `could not run it: ${child.error.message}` : child.signal ? `ended by signal ${child.signal}` : null;
      if (child.stdout) lines.push(child.stdout.replace(/\n$/, ""));
      if (launch || child.stderr?.trim()) lines.push(details("the installed copy", { launch, status: child.status, stdout: "", stderr: child.stderr ?? "", command: `node ${plugin.next}` }));
      return finish(launch ? 1 : child.status ?? 1);
    }
  }
  for (const [index, step] of STEPS.entries()) {
    const before = check(step);
    if (before.status === "ok") {
      summary.push(`${"ok".padEnd(12)} ${step.name}: up to date, unchanged`);
      continue;
    }
    if (before.status === "failed") {
      summary.push(`${"failed".padEnd(12)} ${step.name}: the check failed; nothing was run for it`);
      detail.push(details(`${step.name} check`, before.result));
      failed = true;
    } else if (mode === "dry-run") {
      const preview = step.probe ? before.result : exec(skillsDir, step, step.preview, opts);
      if (!previewOk(step, preview)) {
        summary.push(`${"failed".padEnd(12)} ${step.name}: the preview failed`);
        detail.push(details(`${step.name} preview`, preview));
        failed = true;
      } else {
        summary.push(`${"needs update".padEnd(12)} ${step.name}: preview completed (nothing written)`);
        detail.push(details(`${step.name} preview`, preview));
        continue;
      }
    } else {
      const writer = exec(skillsDir, step, step.update, opts);
      if (writer.launch || writer.status !== 0) {
        summary.push(`${"failed".padEnd(12)} ${step.name}: before=needs update; the update command failed, so the check after it did not run`);
        detail.push(details(`${step.name} update`, writer));
        failed = true;
      } else {
        const after = check(step);
        detail.push(details(`${step.name} update`, writer));
        if (after.status !== "ok") {
          summary.push(`${after.status.padEnd(12)} ${step.name}: before=needs update, after=${after.status}`);
          detail.push(details(`${step.name} check after the update`, after.result));
          failed = true;
        } else {
          summary.push(`${"ok".padEnd(12)} ${step.name}: before=needs update, after=ok`);
          continue;
        }
      }
    }
    for (const rest of STEPS.slice(index + 1)) summary.push(`${"not run".padEnd(12)} ${rest.name}`);
    break;
  }
  lines.push(...summary, ...detail);
  if (mode === "dry-run" && !failed) lines.push("--dry-run: nothing was written");
  return finish(failed ? 1 : 0);
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { code, output } = run(process.argv.slice(2));
  process.stdout.write(output);
  process.exitCode = code;
}
