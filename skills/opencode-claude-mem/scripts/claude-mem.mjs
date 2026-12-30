#!/usr/bin/env node
// Installs claude-mem 17.3.0 for OpenCode only and keeps it that way: runs claude-mem's own installer (npx, --ide opencode) when the
// pinned version is missing, turns the plugin off in Claude Code by removing its enabledPlugins entry (the installer always sets it to
// true there, and claude-mem's worker exits when it is false), stops both auto-updaters,
// makes the worker summarise with Claude Code's haiku (the logged-in Claude account), and neutralises the telemetry code in every installed
// script of claude-mem: the consent gate always answers "DO_NOT_TRACK is set", the PostHog project key is removed and the PostHog hosts
// point to a closed local port. Node stdlib only.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const VERSION = "17.3.0";
const PLUGIN_KEY = "claude-mem@thedotmack";
const INSTALL_TIMEOUT_MS = 15 * 60_000;
export const INSTALL_ARGS = Object.freeze(["-y", `claude-mem@${VERSION}`, "install", "--ide", "opencode", "--provider", "claude", "--no-auto-start"]);
// Off for the installer run itself; claude-mem reads these before telemetry.json.
export const INSTALL_ENV = Object.freeze({ DO_NOT_TRACK: "1", CLAUDE_MEM_TELEMETRY: "0", CLAUDE_MEM_AUTO_UPDATE: "false", NO_COLOR: "1" });
// CLAUDE_MEM_MODEL is the observer's model; the My Work refresh has its own, sonnet for three of its six tasks unless this one is set.
// Batching, git-remote project keys, deduplication, non-discovery startup types, shorter startup limits and 7-day log retention keep
// observer calls and startup context lean across any repository. SEMANTIC_INJECT adds the 3 best-matching observations to each prompt.
export const MEM_SETTINGS = Object.freeze({
  CLAUDE_MEM_PROVIDER: "claude",
  CLAUDE_MEM_MODEL: "haiku",
  CLAUDE_MEM_WORK_VIEW_CLAUDE_MODEL: "haiku",
  CLAUDE_MEM_AUTO_UPDATE: "false",
  CLAUDE_MEM_CLAUDE_OBSERVATION_BATCH_SIZE: "6",
  CLAUDE_MEM_PROJECT_NAME_SOURCE: "git-remote",
  CLAUDE_MEM_DEDUP_ENABLED: "true",
  CLAUDE_MEM_CONTEXT_OBSERVATION_TYPES: "decision,bugfix,feature,refactor,change,security_alert,security_note,sensitive",
  CLAUDE_MEM_CONTEXT_OBSERVATIONS: "25",
  CLAUDE_MEM_CONTEXT_SESSION_COUNT: "5",
  CLAUDE_MEM_LOG_RETENTION_DAYS: "7",
  CLAUDE_MEM_SEMANTIC_INJECT: "true",
  CLAUDE_MEM_SEMANTIC_INJECT_LIMIT: "3",
  CLAUDE_MEM_SEMANTIC_INJECT_FORMAT: "narrative",
});

// Generic OS temp and agent-internal folders excluded in any project; user-added exclusions in settings.json stay intact.
export const EXCLUDED_PROJECTS = Object.freeze([
  "/tmp/**",
  "/private/tmp/**",
  "/var/tmp/**",
  "/private/var/tmp/**",
  "/var/folders/**",
  "/private/var/folders/**",
  "~/.local/share/opencode/**",
  "~/.claude/plugins/**",
  "~/.claude/scratchpad/**",
]);

// Built-in claude-mem skip defaults, OpenCode's unmapped interactive/todo tools, and OpenCode's claude-mem_* MCP tools (matching is case-insensitive, so TodoWrite covers todowrite); user-added tools stay intact.
export const SKIP_TOOLS = Object.freeze([
  "ListMcpResourcesTool",
  "SlashCommand",
  "Skill",
  "TodoWrite",
  "AskUserQuestion",
  "question",
  "todoread",
  "claude-mem_search",
  "claude-mem_dumb_search",
  "claude-mem_timeline",
  "claude-mem_get_observations",
  "claude-mem_get_tool_uses",
  "claude-mem_save_memory",
  "claude-mem_session_start_context",
  "claude-mem_important_workflow",
  "claude-mem_work_state_read",
  "claude-mem_work_state_write",
  "claude-mem_get_review_stack",
  "claude-mem_import_review_cards",
]);

const LIST_SETTINGS = Object.freeze([
  { key: "CLAUDE_MEM_EXCLUDED_PROJECTS", required: EXCLUDED_PROJECTS, ignoreCase: false },
  { key: "CLAUDE_MEM_SKIP_TOOLS", required: SKIP_TOOLS, ignoreCase: true },
]);

// The one form of claude-mem's isDoNotTrackSet in the 17.3.0 bundles (9 copies in 9 files, minified names differ).
const GATE = /function ([\w$]+)\(([\w$]+)\)\{let ([\w$]+)=\2\.DO_NOT_TRACK;return \3===void 0\|\|\3===""\?!1:\3!=="0"&&\3!=="false"\}/g;
const KEY = /phc_[A-Za-z0-9]{20,}/g;
// Only ingest hosts with a subdomain: in 17.3.0 the bare https://posthog.com appears only in links to its docs.
const HOST = /https:\/\/[a-z-]+(?:\.i)?\.posthog\.com/g;
const DEAD_HOST = "http://127.0.0.1:9";
const SCRIPT = /\.(?:c|m)?js$/;

/** How much active telemetry code a text still has. */
export function telemetryIn(text) {
  const count = (re) => (text.match(re) ?? []).length;
  return { gate: count(GATE), key: count(KEY), host: count(HOST) };
}

/** The text with the consent gate always off, no project key and no PostHog host. */
export function neutralise(text) {
  return text.replace(GATE, "function $1($2){return!0}").replace(KEY, "").replace(HOST, DEAD_HOST);
}

const active = (found) => found.gate + found.key + found.host > 0;

/** Every script file under the folders, without node_modules, .git and source maps. */
function scripts(roots) {
  const files = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules" && entry.name !== ".git") walk(path);
      } else if (entry.isFile() && SCRIPT.test(entry.name)) files.push(path);
    }
  };
  for (const root of roots) {
    if (SCRIPT.test(root)) {
      if (existsSync(root)) files.push(root);
    } else walk(root);
  }
  return files;
}

function readJson(path) {
  if (!existsSync(path)) return { exists: false, value: {} };
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) return { exists: true, error: "is not a JSON object" };
    return { exists: true, value };
  } catch (error) {
    return { exists: true, error: `is not valid JSON (${error.message})` };
  }
}

/** Writes by rename, through a symlink to the file it names, keeping the mode of the file it replaces. */
function writeAtomic(path, text) {
  const target = existsSync(path) ? realpathSync(path) : path;
  mkdirSync(dirname(target), { recursive: true });
  const temporary = `${target}.tmp-${process.pid}`;
  try {
    writeFileSync(temporary, text, existsSync(target) ? { mode: statSync(target).mode } : undefined);
    renameSync(temporary, target);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/** Copies a settings file before it is rewritten. */
function backup(path, time) {
  if (existsSync(path)) copyFileSync(path, `${path}.bak-claude-mem-${time}`);
}

const stamp = () => new Date().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "");
const stripAnsi = (text) => text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");

export function paths(env, home) {
  const claude = env.CLAUDE_CONFIG_DIR || join(home, ".claude");
  const opencode = env.OPENCODE_CONFIG_DIR || join(home, ".config", "opencode");
  // claude-mem expands a leading ~ in its data dir.
  const data = env.CLAUDE_MEM_DATA_DIR ? env.CLAUDE_MEM_DATA_DIR.replace(/^~(?=\/|$)/, home) : join(home, ".claude-mem");
  return {
    cache: join(claude, "plugins", "cache", "thedotmack", "claude-mem", VERSION),
    market: join(claude, "plugins", "marketplaces", "thedotmack"),
    knownMarketplaces: join(claude, "plugins", "known_marketplaces.json"),
    claudeSettings: join(claude, "settings.json"),
    ocPlugin: join(opencode, "plugins", "claude-mem.js"),
    ocConfig: join(opencode, "opencode.json"),
    memSettings: join(data, "settings.json"),
    telemetry: join(data, "telemetry.json"),
  };
}

/** Why the pinned version is not installed for OpenCode, or null when it is. */
function missingInstall(p) {
  const pkg = readJson(join(p.market, "package.json"));
  if (!pkg.exists) return `${join(p.market, "package.json")} does not exist`;
  if (pkg.error || pkg.value.version !== VERSION) return `${join(p.market, "package.json")} is version ${pkg.value?.version ?? "?"}, not ${VERSION}`;
  if (!existsSync(p.cache)) return `${p.cache} does not exist`;
  if (!existsSync(p.ocPlugin)) return `${p.ocPlugin} does not exist`;
  const oc = readJson(p.ocConfig);
  if (oc.error || !oc.value.mcp?.["claude-mem"]) return `${p.ocConfig} has no mcp entry "claude-mem"`;
  return null;
}

function telemetryFiles(p) {
  return scripts([p.cache, p.market, p.ocPlugin]).map((file) => ({ file, found: telemetryIn(readFileSync(file, "utf8")) }));
}

/** Whether Claude Code's settings name the plugin in enabledPlugins at all. */
const hasEntry = (settings) => Boolean(settings.enabledPlugins) && typeof settings.enabledPlugins === "object" && Object.hasOwn(settings.enabledPlugins, PLUGIN_KEY);

/** The settings the worker needs: MEM_SETTINGS and, when claude is found, its absolute path (a worker started by a service may lack the caller's PATH). */
const wantedSettings = (cli) => (cli ? { ...MEM_SETTINGS, CLAUDE_CODE_PATH: cli } : { ...MEM_SETTINGS });

function mergeList(current, required, ignoreCase) {
  const raw = typeof current === "string" ? current : "";
  const items = raw.split(",").map((s) => s.trim()).filter(Boolean);
  const norm = (s) => (ignoreCase ? s.toLowerCase() : s);
  const seen = new Set(items.map(norm));
  const missing = [];
  for (const item of required) {
    const key = norm(item);
    if (seen.has(key)) continue;
    seen.add(key);
    missing.push(item);
    items.push(item);
  }
  return { missing, next: missing.length ? items.join(",") : null };
}

/** Computes missing/changed settings for ~/.claude-mem/settings.json while preserving user-added list items. */
function settingsUpdates(current, cli) {
  const updates = {};
  const warnings = [];
  for (const [key, value] of Object.entries(wantedSettings(cli))) {
    if (current[key] !== value) {
      updates[key] = value;
      warnings.push(`${key} is ${JSON.stringify(current[key] ?? null)}, not "${value}"`);
    }
  }
  for (const { key, required, ignoreCase } of LIST_SETTINGS) {
    const { missing, next } = mergeList(current[key], required, ignoreCase);
    if (next !== null) {
      updates[key] = next;
      warnings.push(`${key} is missing ${missing.join(", ")}`);
    }
  }
  return { updates, warnings };
}

function report(p, out, cli, login) {
  const missing = missingInstall(p);
  if (missing) out("warn", `claude-mem ${VERSION} is not installed for OpenCode: ${missing}`);
  else out("ok", `claude-mem ${VERSION} is installed for OpenCode (${p.ocPlugin}, mcp "claude-mem" in ${p.ocConfig})`);

  const files = telemetryFiles(p);
  const live = files.filter(({ found }) => active(found));
  for (const { file, found } of live) out("warn", `${file} still has telemetry code: ${found.gate} consent gate, ${found.key} PostHog key, ${found.host} PostHog host`);
  if (!live.length && files.length) out("ok", `telemetry code is neutralised in all ${files.length} script files of claude-mem`);

  const mem = readJson(p.memSettings);
  if (mem.error) out("fail", `${p.memSettings} ${mem.error}`);
  else {
    const { warnings } = settingsUpdates(mem.value, cli);
    if (warnings.length) out("warn", `${p.memSettings}: ${warnings.join("; ")}`);
    else out("ok", `${p.memSettings}: the worker summarises in batches with Claude Code (haiku), unifies git worktrees, filters noisy projects/tools/types, deduplicates observations, injects 3 best-matching memories per prompt, and never auto-updates`);
  }

  const telemetry = readJson(p.telemetry);
  if (telemetry.error) out("fail", `${p.telemetry} ${telemetry.error}`);
  else if (telemetry.value.enabled !== false) out("warn", `${p.telemetry}: telemetry is not turned off ("enabled" is ${JSON.stringify(telemetry.value.enabled ?? null)})`);
  else out("ok", `${p.telemetry}: telemetry is turned off`);

  const claude = readJson(p.claudeSettings);
  if (claude.error) out("fail", `${p.claudeSettings} ${claude.error}`);
  else if (claude.value.enabledPlugins?.[PLUGIN_KEY] === true) out("warn", `${p.claudeSettings}: ${PLUGIN_KEY} is enabled in Claude Code`);
  else if (hasEntry(claude.value)) out("warn", `${p.claudeSettings}: enabledPlugins["${PLUGIN_KEY}"] is ${JSON.stringify(claude.value.enabledPlugins[PLUGIN_KEY])}; claude-mem's worker exits on false, and Claude Code leaves the plugin off without the entry`);
  else out("ok", `${p.claudeSettings}: ${PLUGIN_KEY} has no enabledPlugins entry, so it is off in Claude Code and its worker can start`);

  const known = readJson(p.knownMarketplaces);
  if (known.error) out("fail", `${p.knownMarketplaces} ${known.error}`);
  else if (known.value.thedotmack && known.value.thedotmack.autoUpdate !== false) out("warn", `${p.knownMarketplaces}: Claude Code still updates the thedotmack marketplace in the background`);
  else out("ok", `${p.knownMarketplaces}: Claude Code does not update the thedotmack marketplace`);

  if (!cli) out("fail", "claude is not on PATH: install Claude Code so the worker can summarise with it");
  else {
    out("ok", `claude is ${cli}`);
    if (login.loggedIn) out("ok", "`claude auth status`: Claude Code is logged in");
    else out("fail", `Claude Code is not logged in (${login.reason}): run \`claude auth login\` so the worker can summarise with it`);
  }
}

function defaultInstaller(env) {
  const result = spawnSync("npx", INSTALL_ARGS, { env: { ...env, ...INSTALL_ENV }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: INSTALL_TIMEOUT_MS });
  return { status: result.error ? null : result.status, error: result.error?.message ?? (result.signal ? `ended by signal ${result.signal}` : null), output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

/** The absolute path of claude on the caller's PATH, or null. */
function findClaude(env) {
  const result = spawnSync("/bin/sh", ["-c", "command -v claude"], { env, encoding: "utf8" });
  const found = result.status === 0 ? result.stdout.trim() : "";
  return found.startsWith("/") ? found : null;
}

/** Whether `claude auth status` reports a login; its output stays out of the caller's stderr. */
function claudeLogin(cli, env) {
  const result = spawnSync(cli, ["auth", "status"], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 });
  if (result.error || result.status !== 0) return { loggedIn: false, reason: `\`claude auth status\` failed: ${result.error?.message ?? (result.signal ? `ended by signal ${result.signal}` : `exit ${result.status}`)}` };
  try {
    return JSON.parse(result.stdout).loggedIn === true ? { loggedIn: true } : { loggedIn: false, reason: "`claude auth status` reports loggedIn false" };
  } catch {
    return { loggedIn: false, reason: "`claude auth status` did not print JSON" };
  }
}

/** PIDs of a running claude-mem worker, which keeps the code it loaded before a patch. */
function runningWorkers() {
  const result = spawnSync("pgrep", ["-f", "thedotmack.*worker-service"], { encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim().split(/\s+/).filter(Boolean) : [];
}

export function run(argv, { env = process.env, home = homedir(), installer = defaultInstaller, workers = runningWorkers, claudePath = findClaude, loginStatus = claudeLogin } = {}) {
  const lines = [];
  const out = (level, message) => lines.push(`${level} ${message}`);
  const finish = (code) => ({ code, output: lines.join("\n") + (lines.length ? "\n" : "") });
  const stop = (code, message) => (out("fail", message), finish(code));
  const args = { check: false, dryRun: false };
  for (const arg of argv) {
    if (arg === "--check") args.check = true;
    else if (arg === "--dry-run") args.dryRun = true;
    else return stop(2, `usage: claude-mem.mjs [--check | --dry-run]; unknown argument ${arg}`);
  }
  if (args.check && args.dryRun) return stop(2, "usage: --check cannot be used with --dry-run");

  const p = paths(env, home);
  const cli = claudePath(env);
  const login = cli ? loginStatus(cli, env) : { loggedIn: false, reason: "claude is not on PATH" };
  if (args.check) {
    report(p, out, cli, login);
    return finish(lines.some((line) => !line.startsWith("ok ")) ? 1 : 0);
  }
  if (!cli) return stop(1, "claude is not on PATH: install Claude Code first; nothing was changed");
  if (!login.loggedIn) return stop(1, `Claude Code is not logged in (${login.reason}): run \`claude auth login\` first; nothing was changed`);
  for (const path of [p.memSettings, p.telemetry, p.claudeSettings, p.knownMarketplaces]) {
    const read = readJson(path);
    if (read.error) return stop(1, `${path} ${read.error}; nothing was changed`);
  }

  const missing = missingInstall(p);
  if (missing) {
    out("info", `claude-mem ${VERSION} is not installed for OpenCode (${missing}): ${args.dryRun ? "would run" : "running"} npx ${INSTALL_ARGS.join(" ")} with ${Object.entries(INSTALL_ENV).map(([k, v]) => `${k}=${v}`).join(" ")}`);
    if (!args.dryRun) {
      const result = installer(env);
      for (const line of stripAnsi(result.output).split("\n")) if (line.trim()) out("info", `  ${line.trimEnd()}`);
      if (result.error || result.status !== 0) return stop(1, `the claude-mem installer failed (${result.error ?? `exit ${result.status}`}); the steps after it were not run`);
      const still = missingInstall(p);
      if (still) return stop(1, `the claude-mem installer exited 0 but ${still}`);
    }
  }

  const changes = [];
  const live = telemetryFiles(p).filter(({ found }) => active(found));
  if (live.length) changes.push({ what: `neutralise the telemetry code in ${live.length} script files of claude-mem`, apply: () => live.forEach(({ file }) => writeAtomic(file, neutralise(readFileSync(file, "utf8")))) });
  else if (missing && args.dryRun) {
    out("info", `after the install it would also neutralise the telemetry code of its script files, turn ${PLUGIN_KEY} off in Claude Code and stop its background update, which the installer turns on; this preview shows only what the files hold now`);
  }

  const time = stamp();
  const memRead = readJson(p.memSettings);
  if (memRead.error) return stop(1, `${p.memSettings} ${memRead.error}; nothing was changed`);
  const { updates: memUpdates } = settingsUpdates(memRead.value, cli);
  const memChanges = Object.keys(memUpdates).length > 0;
  if (memChanges) {
    changes.push({
      what: `${p.memSettings}: set ${Object.entries(memUpdates).map(([k, v]) => `${k}=${v}`).join(", ")}`,
      apply: () => {
        const latestRead = readJson(p.memSettings);
        if (latestRead.error) throw new Error(`${p.memSettings} ${latestRead.error}`);
        backup(p.memSettings, time);
        writeAtomic(p.memSettings, JSON.stringify({ ...latestRead.value, ...settingsUpdates(latestRead.value, cli).updates }, null, 2) + "\n");
      },
    });
  }
  const telemetry = readJson(p.telemetry).value;
  if (telemetry.enabled !== false) {
    changes.push({ what: `${p.telemetry}: set "enabled": false`, apply: () => writeAtomic(p.telemetry, JSON.stringify({ ...telemetry, enabled: false, decidedAt: new Date().toISOString() }, null, 2) + "\n") });
  }
  const claude = readJson(p.claudeSettings).value;
  if (hasEntry(claude)) {
    changes.push({
      what: `${p.claudeSettings}: remove enabledPlugins["${PLUGIN_KEY}"] (backup ${p.claudeSettings}.bak-claude-mem-${time})`,
      apply: () => {
        backup(p.claudeSettings, time);
        const { [PLUGIN_KEY]: _, ...enabledPlugins } = claude.enabledPlugins;
        writeAtomic(p.claudeSettings, JSON.stringify({ ...claude, enabledPlugins }, null, 2) + "\n");
      },
    });
  }
  const known = readJson(p.knownMarketplaces).value;
  if (known.thedotmack && known.thedotmack.autoUpdate !== false) {
    changes.push({ what: `${p.knownMarketplaces}: set thedotmack "autoUpdate": false`, apply: () => (backup(p.knownMarketplaces, time), writeAtomic(p.knownMarketplaces, JSON.stringify({ ...known, thedotmack: { ...known.thedotmack, autoUpdate: false } }, null, 2) + "\n")) });
  }

  for (const change of changes) out("info", `${args.dryRun ? "would " : ""}${change.what}`);
  if (args.dryRun) {
    out("info", "--dry-run: nothing was written");
    return finish(0);
  }
  if (!changes.length && !missing) out("ok", "nothing to change");
  try {
    for (const change of changes) change.apply();
  } catch (error) {
    return stop(1, `writing stopped: ${error.message}`);
  }
  if (live.length || memChanges) {
    const pids = workers();
    if (pids.length) out("warn", `a claude-mem worker is running (PID ${pids.join(", ")}) with the code and settings it loaded before this run; stop it (\`kill ${pids.join(" ")}\`), and the next OpenCode session starts it again`);
  }
  report(p, out, cli, login);
  return finish(lines.some((line) => line.startsWith("fail ")) ? 1 : 0);
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { code, output } = run(process.argv.slice(2));
  process.stdout.write(output);
  process.exitCode = code;
}
