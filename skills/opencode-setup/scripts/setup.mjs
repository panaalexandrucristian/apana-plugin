#!/usr/bin/env node
// Checks and updates, in one command, the seven apana skills that install something into OpenCode, by running their own scripts
// (found next to this skill, so it works from a checkout, the marketplace clone and the plugin cache). It copies none of their logic and
// makes no backups: each script makes its own where it makes any. Node stdlib only.
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SKILLS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const TIMEOUT_MS = 120_000;

/** The seven skills in the order they run. `check`, `update` and `preview` are the arguments of each script; skill 6 has no --check.
 * `timeoutMs` replaces the default for a script whose update runs a slow installer. */
export const STEPS = Object.freeze([
  { name: "install-opencode-plugin", file: "install.mjs", check: ["--check"], update: ["--migrate"], preview: ["--migrate", "--dry-run"] },
  { name: "opencode-shell-guard", file: "shell-guard.mjs", check: ["--check"], update: [], preview: ["--dry-run"], repairsShell: true },
  { name: "opencode-tool-mask", file: "tool-mask.mjs", check: ["--check"], update: [], preview: ["--dry-run"] },
  { name: "opencode-claude-rules", file: "claude-rules.mjs", check: ["--check"], update: [], preview: ["--dry-run"] },
  { name: "opencode-plugin-skills-sync", file: "install.py", check: ["--check"], update: [], preview: ["--dry-run"], warnOnlyPreview: true },
  { name: "install-opencode-auto", file: "install.py", check: ["--dry-run"], update: [], preview: null, probe: true },
  { name: "opencode-claude-mem", file: "claude-mem.mjs", check: ["--check"], update: [], preview: ["--dry-run"], timeoutMs: 20 * 60_000 },
]);

const USAGE = "usage: setup.mjs [--check | --dry-run]; with no argument it updates";
const FAIL_LINE = /^fail\s/m;
const SHELL_REPAIRABLE = /^fail\s+"shell" is .*, which is not an executable bash$/;
const AUTO_CHANGE = /^ok\s+.*: would (?:be new|be updated|add the PATH block|update the PATH block)$/m;

const scriptPath = (skillsDir, step) => join(skillsDir, step.name, "scripts", step.file);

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
