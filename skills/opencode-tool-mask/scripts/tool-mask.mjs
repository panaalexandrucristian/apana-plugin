#!/usr/bin/env node
// Installs or uninstalls opencode-tool-mask: one link, plugins/opencode-tool-mask in OpenCode's global config folder, to this skill's
// plugin/ folder. Nothing else in the config folder is written. The hand-made copy an earlier session put in plugins/tool-mask masks with
// other settings, so both install and uninstall move it out of plugins/ to a backup. Node stdlib only.
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, symlinkSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const LINK_NAME = "opencode-tool-mask";
const LEGACY_NAME = "tool-mask";
const OWN_PLUGIN = resolve(dirname(fileURLToPath(import.meta.url)), "..", "plugin");

/** The folder the link points to: this skill's plugin/, or the marketplace clone's when this copy is in the plugin cache, which every update replaces. */
export function pluginSource(own, home, out) {
  if (`${own}${sep}`.includes(`${sep}${join("plugins", "cache")}${sep}`)) {
    const clone = join(home, ".claude", "plugins", "marketplaces", "apana-private", "skills", LINK_NAME, "plugin");
    if (existsSync(join(clone, "server.js"))) return clone;
    out("warn", `this copy of the skill is in the plugin cache and the marketplace clone has no ${clone}, so the link will break when the plugin is updated; update the marketplace (\`claude plugin marketplace update apana-private\`) and run this again`);
  }
  return own;
}

/** What is at the link's place: nothing, something that is not a link, or a link and the target it names. */
function linkState(link) {
  let stat;
  try {
    stat = lstatSync(link);
  } catch {
    return { kind: "missing" };
  }
  return stat.isSymbolicLink() ? { kind: "link", target: readlinkSync(link) } : { kind: "other" };
}

/** True for the hand-made copy: a real folder whose index.js registers the plugin id "tool-mask". */
function isLegacyCopy(folder) {
  try {
    if (!lstatSync(folder).isDirectory()) return false;
    return /id:\s*["']tool-mask["']/.test(readFileSync(join(folder, "index.js"), "utf8"));
  } catch {
    return false;
  }
}

const stamp = () => new Date().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "");

function report(link, legacy, source, out) {
  const state = linkState(link);
  if (state.kind === "missing") out("warn", `${link} is missing, so OpenCode does not mask old tool output`);
  else if (state.kind === "other") out("fail", `${link} exists and is not a link`);
  else {
    const target = resolve(dirname(link), state.target);
    if (!existsSync(join(target, "server.js"))) out("warn", `${link} points to ${state.target}, which has no server.js, so OpenCode does not mask old tool output`);
    else if (realpathSync(target) !== realpathSync(source)) out("warn", `${link} points to ${state.target}, not to ${source}`);
    else out("ok", `${link} -> ${state.target}: the masking plugin is linked`);
  }
  if (isLegacyCopy(legacy)) out("warn", `${legacy} is the hand-made copy of the plugin and still masks with its own settings; install or uninstall moves it to a backup`);
}

export function run(argv, { env = process.env, home = homedir(), ownPlugin = OWN_PLUGIN } = {}) {
  const lines = [];
  const out = (level, message) => lines.push(`${level} ${message}`);
  const finish = (code) => ({ code, output: lines.join("\n") + (lines.length ? "\n" : "") });
  const stop = (code, message) => (out("fail", message), finish(code));
  const args = { check: false, dryRun: false, uninstall: false, configDir: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--check") args.check = true;
    else if (arg === "--dry-run") args.dryRun = true;
    else if (arg === "--uninstall") args.uninstall = true;
    else if (arg === "--config-dir" && argv[i + 1]) args.configDir = argv[++i];
    else return stop(2, `usage: tool-mask.mjs [--check | --dry-run] [--uninstall] [--config-dir DIR]; unknown or incomplete argument ${arg}`);
  }
  if (args.check && (args.dryRun || args.uninstall)) return stop(2, "usage: --check cannot be used with --dry-run or --uninstall");

  const configDir = args.configDir ?? join(env.XDG_CONFIG_HOME || join(home, ".config"), "opencode");
  const link = join(configDir, "plugins", LINK_NAME);
  const legacy = join(configDir, "plugins", LEGACY_NAME);
  const source = args.uninstall ? null : pluginSource(ownPlugin, home, out);
  if (args.check) {
    report(link, legacy, source, out);
    return finish(lines.some((line) => !line.startsWith("ok ")) ? 1 : 0);
  }

  const state = linkState(link);
  if (state.kind === "other") return stop(1, `${link} exists and is not a link; nothing was changed`);
  const linkChanged = args.uninstall ? state.kind === "link" : state.kind !== "link" || state.target !== source;
  const legacyBackup = isLegacyCopy(legacy) ? join(configDir, `${LEGACY_NAME}.bak-tool-mask-${stamp()}`) : null;
  if (!linkChanged && !legacyBackup) {
    out("ok", args.uninstall ? `nothing to remove: ${link} does not exist` : `nothing to change in ${link}`);
    if (!args.uninstall) report(link, legacy, source, out);
    return finish(0);
  }
  if (linkChanged) {
    if (args.uninstall) out("info", `${link} -> ${state.target}: the link is removed, the folder it points to stays`);
    else out("info", `${link} -> ${source}: ${state.kind === "missing" ? "a new link" : `replaces the link to ${state.target}`}`);
  }
  if (legacyBackup) out("info", `${legacy}: the hand-made copy is moved to ${legacyBackup}, out of plugins/, so OpenCode no longer loads it`);
  if (args.dryRun) {
    out("info", "--dry-run: nothing was written");
    return finish(0);
  }

  try {
    if (legacyBackup) {
      renameSync(legacy, legacyBackup);
      out("ok", `moved ${legacy} to ${legacyBackup}`);
    }
    if (linkChanged && args.uninstall) {
      unlinkSync(link);
      out("ok", `removed ${link}`);
    } else if (linkChanged) {
      // A rename replaces an older link at once, so OpenCode never sees the place empty.
      mkdirSync(dirname(link), { recursive: true });
      const temporary = `${link}.tmp-${process.pid}`;
      symlinkSync(source, temporary);
      renameSync(temporary, link);
      out("ok", `linked ${link} -> ${source}`);
    }
  } catch (error) {
    return stop(1, `writing stopped: ${error.message}`);
  }
  if (!args.uninstall) report(link, legacy, source, out);
  return finish(lines.some((line) => line.startsWith("fail ")) ? 1 : 0);
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { code, output } = run(process.argv.slice(2));
  process.stdout.write(output);
  process.exitCode = code;
}
