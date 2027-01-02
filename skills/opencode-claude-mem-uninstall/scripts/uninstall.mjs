#!/usr/bin/env node
// Uninstalls claude-mem: claude-mem's own uninstaller, then whatever it leaves behind, then its data folder (the whole memory, with no
// copy). It runs only with --delete-memory. Node stdlib only.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const VERSION = "17.3.0";
const PLUGIN_KEY = "claude-mem@thedotmack";
// Telemetry stays off while npx runs claude-mem's own command.
const NPX_ENV = Object.freeze({ DO_NOT_TRACK: "1", CLAUDE_MEM_TELEMETRY: "0", CLAUDE_MEM_AUTO_UPDATE: "false", NO_COLOR: "1" });
export const FETCH_ARGS = Object.freeze(["-y", `claude-mem@${VERSION}`, "version"]);
export const UNINSTALL_ARGS = Object.freeze(["-y", `claude-mem@${VERSION}`, "uninstall"]);
const STEP_TIMEOUT_MS = 5 * 60_000;
const STOP_WAIT_MS = 10_000;
const USAGE = "usage: uninstall.mjs --dry-run | --delete-memory";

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
    claude,
    data,
    cache: join(claude, "plugins", "cache", "thedotmack", "claude-mem", VERSION),
    market: join(claude, "plugins", "marketplaces", "thedotmack"),
    knownMarketplaces: join(claude, "plugins", "known_marketplaces.json"),
    installedPlugins: join(claude, "plugins", "installed_plugins.json"),
    claudeSettings: join(claude, "settings.json"),
    ocPlugin: join(opencode, "plugins", "claude-mem.js"),
    ocConfig: join(opencode, "opencode.json"),
  };
}

/** Runs one npx call with no terminal, so that claude-mem asks nothing. */
function npx(args, env) {
  const result = spawnSync("npx", args, { env: { ...env, ...NPX_ENV }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: STEP_TIMEOUT_MS });
  const error = result.error?.message ?? (result.signal ? `ended by signal ${result.signal}` : result.status === 0 ? null : `exit ${result.status}`);
  return { error, output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

function listProcesses() {
  const result = spawnSync("ps", ["-axww", "-o", "pid=,command="], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  // An empty list would let the memory be deleted under a running worker.
  if (result.status !== 0) throw new Error(`ps failed: ${result.error?.message ?? result.stderr?.trim()}`);
  return result.stdout.split("\n").map((line) => /^\s*(\d+)\s+(.*)$/.exec(line)).filter(Boolean).map(([, pid, command]) => ({ pid: Number(pid), command }));
}

function kill(pid, signal) {
  try {
    process.kill(pid, signal);
  } catch {
    // It ended by itself.
  }
}

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const real = (path) => (existsSync(path) ? realpathSync(path) : path);

/** The claude-mem processes of this install: its worker and MCP servers, and the chroma server of its data folder. */
export function memProcesses(all, p, data) {
  const roots = [dirname(p.cache), p.market].flatMap((root) => [root, real(root)]);
  const folders = [data, real(data)];
  return all.filter(({ pid, command }) => {
    if (pid === process.pid) return false;
    if (/(worker-service|mcp-server|server-service)\.cjs/.test(command)) return roots.some((root) => command.includes(root + sep));
    return command.includes("chroma-mcp") && folders.some((folder) => command.includes(`--data-dir ${folder}${sep}`));
  });
}

/** Ends them, by force after `STOP_WAIT_MS`. Returns those that are still there. */
function stopProcesses({ processes, signal, pause }, p, data) {
  const running = () => memProcesses(processes(), p, data);
  const first = running();
  for (const { pid } of first) signal(pid, "SIGTERM");
  let left = first.length ? running() : [];
  for (let waited = 0; left.length && waited < STOP_WAIT_MS; waited += 500) {
    pause(500);
    left = running();
  }
  for (const { pid } of left) signal(pid, "SIGKILL");
  if (left.length) {
    pause(500);
    left = running();
  }
  return { stopped: first.length - left.length, left };
}

/** The number of stored observations, or null when there is no database or no sqlite3 to read it with. */
export function observations(folder, env) {
  const db = join(folder, "claude-mem.db");
  if (!existsSync(db)) return null;
  const result = spawnSync("sqlite3", [db, "select count(*) from observations"], { env, encoding: "utf8" });
  return result.status === 0 ? Number(result.stdout.trim()) : null;
}

/** Why this folder may not be deleted as claude-mem's data, or null. `usual` is the folder claude-mem uses when nothing names another. */
function notData(folder, usual, kept) {
  const inside = folder.endsWith(sep) ? folder : folder + sep;
  const held = kept.map(real).find((path) => path === folder || path.startsWith(inside));
  if (held) return `contains ${held}`;
  if (!existsSync(folder) || folder === real(usual)) return null;
  if (!lstatSync(folder).isDirectory()) return "is not a folder";
  if (!readdirSync(folder).length || existsSync(join(folder, "claude-mem.db"))) return null;
  const settings = readJson(join(folder, "settings.json")).value;
  return Object.keys(settings ?? {}).some((key) => key.startsWith("CLAUDE_MEM_")) ? null : "does not look like a claude-mem data folder";
}

/** Removes what the uninstaller left: it does nothing at all for an install too broken to be recognised. Returns what it removed. */
function removeLeftovers(p, time) {
  const removed = [];
  for (const path of [dirname(p.cache), p.market, p.ocPlugin]) {
    if (!lstatSync(path, { throwIfNoEntry: false })) continue;
    rmSync(path, { recursive: true, force: true });
    removed.push(path);
  }
  const entries = [
    [p.ocConfig, ["mcp", "claude-mem"]],
    [p.claudeSettings, ["enabledPlugins", PLUGIN_KEY]],
    [p.knownMarketplaces, ["thedotmack"]],
    [p.installedPlugins, ["plugins", PLUGIN_KEY]],
  ];
  for (const [file, keys] of entries) {
    const { value } = readJson(file);
    const holder = keys.slice(0, -1).reduce((node, key) => node?.[key], value);
    const last = keys.at(-1);
    if (!holder || !Object.hasOwn(holder, last)) continue;
    delete holder[last];
    backup(file, time);
    writeAtomic(file, JSON.stringify(value, null, 2) + "\n");
    removed.push(`${keys.join(".")} in ${file}`);
  }
  return removed;
}

export function uninstall(argv, deps = {}) {
  const {
    env = process.env, home = homedir(), uninstaller = (e) => npx(UNINSTALL_ARGS, e), fetcher = (e) => npx(FETCH_ARGS, e),
    processes = listProcesses, signal = kill, pause = sleep, time = stamp(),
  } = deps;
  const lines = [];
  const out = (level, message) => lines.push(`${level} ${message}`);
  const finish = (code) => ({ code, output: lines.join("\n") + "\n" });
  const stop = (code, message) => (out("fail", message), finish(code));
  const echo = (text) => {
    for (const line of stripAnsi(text).split("\n")) if (line.trim()) out("info", `  ${line.trimEnd()}`);
  };

  if (argv.length !== 1 || !["--dry-run", "--delete-memory"].includes(argv[0])) return stop(2, `${USAGE}; the uninstall deletes the memory of claude-mem, so it runs only when asked by name`);
  const dryRun = argv[0] === "--dry-run";

  const p = paths(env, home);
  const { claude, data } = p;
  const folder = real(data);
  const wrong = notData(folder, join(home, ".claude-mem"), [home, claude, dirname(p.ocConfig)]);
  if (wrong) return stop(1, `the data folder ${folder} ${wrong}; nothing was changed`);
  const files = [p.ocConfig, p.claudeSettings, p.knownMarketplaces, p.installedPlugins];
  for (const file of files) {
    const read = readJson(file);
    if (read.error) return stop(1, `${file} ${read.error}; nothing was changed`);
  }

  const count = existsSync(folder) ? observations(folder, env) : null;
  const memory = existsSync(folder)
    ? `delete the data folder ${folder}${count === null ? "" : ` (${count} observations)`}: the whole memory, its work lists and its settings, with no copy`
    : `find no data folder at ${data}, so there is no memory to delete`;
  if (dryRun) {
    out("info", `would check that claude-mem ${VERSION} can be fetched (npx ${FETCH_ARGS.join(" ")})`);
    try {
      out("info", `would stop ${memProcesses(processes(), p, data).length} running claude-mem process(es)`);
    } catch (error) {
      return stop(1, `cannot see the running processes (${error.message}); nothing was written`);
    }
    out("info", `would run npx ${UNINSTALL_ARGS.join(" ")}, which removes claude-mem from every tool it is set up in, and remove what it leaves`);
    out("info", `would ${memory}`);
    out("info", "--dry-run: nothing was written");
    return finish(0);
  }

  const fetched = fetcher(env);
  if (fetched.error) {
    echo(fetched.output);
    return stop(1, `claude-mem ${VERSION} cannot be fetched (${fetched.error}); nothing was changed`);
  }
  const ports = { processes, signal, pause };
  let first;
  try {
    first = stopProcesses(ports, p, data);
  } catch (error) {
    return stop(1, `cannot see the running processes (${error.message}); nothing was removed`);
  }
  if (first.left.length) return stop(1, `claude-mem processes do not stop (PID ${first.left.map((x) => x.pid).join(", ")}); nothing was removed`);
  if (first.stopped) out("info", `stopped ${first.stopped} claude-mem process(es)`);

  const again = "run this again to finish";

  const uninstalled = uninstaller(env);
  echo(uninstalled.output);
  if (uninstalled.error) return stop(1, `the claude-mem uninstaller failed (${uninstalled.error}); ${again}`);
  try {
    const last = stopProcesses(ports, p, data);
    if (last.left.length) return stop(1, `claude-mem processes do not stop (PID ${last.left.map((x) => x.pid).join(", ")}); ${again}`);
    for (const path of removeLeftovers(p, time)) out("info", `removed what was left: ${path}`);
    out("ok", "claude-mem is uninstalled");
    if (existsSync(folder)) {
      const linked = lstatSync(data).isSymbolicLink();
      rmSync(folder, { recursive: true, force: true });
      if (linked) rmSync(data);
      out("ok", `the memory is deleted: ${folder}${count === null ? "" : ` held ${count} observations`}`);
    }
  } catch (error) {
    return stop(1, `could not remove what was left (${error.message}); ${again}`);
  }
  out("ok", "restart OpenCode so that it no longer loads claude-mem");
  return finish(0);
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { code, output } = uninstall(process.argv.slice(2));
  process.stdout.write(output);
  process.exitCode = code;
}
