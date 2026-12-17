#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import {
  lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync,
  renameSync, rmdirSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { parseJsonc } from "../../opencode-shell-guard/scripts/shell-guard.mjs";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const REPOSITORY = "panaalexandrucristian/apana-plugin";
const NOTE_START = "<!-- apana-search-read -->";
const NOTE_END = "<!-- /apana-search-read -->";

/**
 * The block written to the AGENTS.md beside the config. The tool description alone did not make the model send several searches in
 * one search_read call; with this note it did (evals/search-read-multi/eval-plan-adoption.md, variant ag2).
 */
export const SEARCH_NOTE = [
  NOTE_START,
  "- search_read finds lines and returns the numbered lines around them in the same call. Whenever you would grep or rg to find where something is and then read, sed or search again to see the lines near it (the comment above a definition, the first lines of a body, the enclosing function, a multi-line declaration), call search_read instead. You do not need to know the files first. For two or more names, send ONE call with `searches` (up to 8, each with its own pattern, optional path or include, and context), for example one search per name; add a search for any other line you need, such as the function declarations of a file. Use grep or glob only when file names, line numbers or counts are the whole answer.",
  NOTE_END,
].join("\n");

function optional(read, path) {
  try {
    return read(path);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

const canonical = (path) => optional(realpathSync, path) ?? path;
const readText = (path) => optional((file) => readFileSync(file, "utf8"), path);
const isCache = (path) => path.includes(`${sep}plugins${sep}cache${sep}`);

function localPath(value, dir, home) {
  if (typeof value !== "string") return;
  if (value.startsWith("file://")) return canonical(fileURLToPath(value));
  if (value.startsWith("~/")) return canonical(resolve(home, value.slice(2)));
  if (value.startsWith("/") || value.startsWith("./") || value.startsWith("../")) return canonical(resolve(dir, value));
}

function packageName(value) {
  return typeof value === "string" && [
    `github:${REPOSITORY}`, `https://github.com/${REPOSITORY}.git`,
    `git+https://github.com/${REPOSITORY}.git`, `git+ssh://git@github.com/${REPOSITORY}.git`,
  ].includes(value.split("#")[0]);
}

function isApanaDirectory(path) {
  if (!path || !optional(statSync, path)?.isDirectory()) return false;
  const manifest = readText(join(path, "package.json"));
  if (!manifest) return false;
  try {
    return packageName(JSON.parse(manifest).repository?.url);
  } catch {
    return false;
  }
}

function validateSource(source) {
  const manifest = JSON.parse(readText(join(source, "package.json")) ?? "null");
  if (!isApanaDirectory(source) || isCache(source) || !manifest.exports?.["./tui"] ||
      !optional(statSync, join(source, manifest.exports["./tui"]))?.isFile() ||
      !optional(statSync, join(source, "skills", "install-opencode-plugin", "SKILL.md"))?.isFile()) {
    throw new Error(`Expected an updated, stable Apana checkout or package at ${source}. Update that source or pass --source.`);
  }
}

function dropItems(root, values, remove, edits) {
  const items = root.arrayItems.get(values);
  const kept = items.filter((_, index) => !remove.has(index));
  const last = kept.at(-1);
  const hadTrailingComma = items.at(-1)?.comma != null;
  for (const [index, item] of items.entries()) {
    const discard = remove.has(index);
    if (discard) edits.push([item.start, item.end]);
    if (item.comma !== null && (discard || (item === last && !hadTrailingComma))) {
      edits.push([item.comma, item.comma + 1]);
    }
  }
}

function inspectConfig(file, { home, source, marketplace, adapter, global }) {
  const text = readText(file);
  if (text === undefined) return;
  const root = parseJsonc(text);
  const cli = file.endsWith(`${sep}cli.json`);
  for (const key of cli ? ["plugins"] : ["plugins", "skills"]) {
    if (root.members.filter((member) => member.key === key).length > 1) {
      throw new Error(`${file} repeats "${key}"; resolve the duplicate before using the installer.`);
    }
  }
  const dir = dirname(file);
  const edits = [];
  const pluginEntries = [];
  const artifacts = [];
  const plugins = root.value.plugins;
  if (Array.isArray(plugins)) {
    const remove = new Set();
    for (const [index, entry] of plugins.entries()) {
      const target = typeof entry === "string" ? entry : entry?.package;
      const path = localPath(target, dir, home);
      if (cli) {
        if (path !== adapter) continue;
        artifacts.push("temporary Advisor TUI adapter");
        if (typeof entry === "string") remove.add(index);
        else pluginEntries.push({ target: "temporary Advisor TUI adapter with options", removable: false });
      } else if (path === source || path === marketplace || isApanaDirectory(path) || packageName(target) || target === "-apana") {
        const removable = global && typeof entry === "string" && (path === source || path === marketplace);
        pluginEntries.push({ target: path ?? target, removable });
        if (removable) remove.add(index);
      }
    }
    dropItems(root, plugins, remove, edits);
  }
  if (!cli) {
    const skills = Array.isArray(root.value.skills) ? root.value.skills : root.value.skills?.paths;
    if (Array.isArray(skills)) {
      const remove = new Set();
      for (const [index, entry] of skills.entries()) {
        const path = localPath(entry, dir, home);
        if (path === join(source, "skills") || path === join(marketplace, "skills")) {
          artifacts.push("direct Apana skills path");
          if (global) remove.add(index);
          else pluginEntries.push({ target: "project-local Apana skills path", removable: false });
        }
      }
      dropItems(root, skills, remove, edits);
    }
  }
  let updated = text;
  for (const [start, end] of edits.sort((a, b) => b[0] - a[0])) {
    updated = updated.slice(0, start) + updated.slice(end);
  }
  parseJsonc(updated);
  return { file, text, updated, pluginEntries, artifacts };
}

function configPaths(config, directory) {
  const files = new Map(["opencode.json", "opencode.jsonc", "cli.json"].map((name) => [join(config, name), true]));
  for (let dir = directory; ; dir = dirname(dir)) {
    for (const sub of [dir, join(dir, ".opencode")]) {
      for (const name of ["opencode.json", "opencode.jsonc"]) {
        const file = join(sub, name);
        if (!files.has(file)) files.set(file, false);
      }
    }
    if (dirname(dir) === dir) return files;
  }
}

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// The first query for a directory the service has not opened yet answers an empty list while the
// directory loads (about 0.5 s, timed once on 2026-12-09; seen on 4 of 4 new directories), so an empty list is asked again for up to this long.
const LOADING_WAIT_MS = Number(process.env.APANA_PLUGIN_STATUS_WAIT_MS ?? 3000);

function pluginStatus(directory) {
  const run = (args) => spawnSync("opencode", args, { encoding: "utf8", timeout: 8000 });
  if (run(["service", "status"]).status !== 0) return;
  const query = new URLSearchParams({ "location[directory]": directory });
  const deadline = Date.now() + LOADING_WAIT_MS;
  for (;;) {
    const result = run(["api", "get", `/api/plugin?${query}`]);
    if (result.status !== 0) return;
    let data;
    try {
      ({ data } = JSON.parse(result.stdout));
    } catch {
      // A service that couldn't be queried is not evidence of installation health.
    }
    if (!Array.isArray(data)) return;
    if (data.length || Date.now() >= deadline) return { rows: data.filter(({ id }) => id === "apana") };
    sleep(250);
  }
}

function replaceConfig({ file, text, updated }) {
  if (lstatSync(file).isSymbolicLink()) throw new Error(`Edit the symlinked configuration at ${file} manually.`);
  const temp = mkdtempSync(join(dirname(file), ".apana-config-"));
  const next = join(temp, "next");
  try {
    writeFileSync(next, updated, { mode: statSync(file).mode & 0o777 });
    if (readText(file) !== text) throw new Error(`${file} changed during migration. Run --dry-run again.`);
    renameSync(next, file);
  } finally {
    if (optional(lstatSync, next)) unlinkSync(next);
    rmdirSync(temp);
  }
}

/** Where the note is in an AGENTS.md text, or null; a lone or doubled marker throws, so nothing is guessed. */
function noteSpan(file, text) {
  const start = text.indexOf(NOTE_START);
  const end = text.indexOf(NOTE_END);
  if (start < 0 && end < 0) return null;
  if (start < 0 || end < start || text.includes(NOTE_START, start + 1) || text.includes(NOTE_END, end + 1)) {
    throw new Error(`${file}: the markers ${NOTE_START} and ${NOTE_END} are not one pair in this order; fix them by hand.`);
  }
  return { start, end: end + NOTE_END.length };
}

/** The AGENTS.md text with the current note (an older one replaced in place, else added at the end after a blank line), or without it. */
function withSearchNote(file, text, keep) {
  const at = noteSpan(file, text);
  if (!keep) {
    if (!at) return text;
    const before = text.slice(0, at.start);
    const after = text.slice(at.end).replace(/^\n/, "");
    return after ? before + after : before.replace(/\n+$/, before.trim() ? "\n" : "");
  }
  if (at) return text.slice(0, at.start) + SEARCH_NOTE + text.slice(at.end);
  if (!text) return `${SEARCH_NOTE}\n`;
  return `${text}${text.endsWith("\n") ? "" : "\n"}${text.endsWith("\n\n") ? "" : "\n"}${SEARCH_NOTE}\n`;
}

/** Writes AGENTS.md through a symlink by a rename, unless it changed since it was read; a regular file left empty is removed. */
function replaceAgents(file, text, updated) {
  const target = canonical(file);
  if ((readText(target) ?? "") !== text) throw new Error(`${file} changed while the installer ran; run it again.`);
  if (!updated && !lstatSync(file).isSymbolicLink()) return unlinkSync(file);
  mkdirSync(dirname(target), { recursive: true });
  const next = `${target}.apana-${process.pid}`;
  writeFileSync(next, updated, { mode: optional(statSync, target) ? statSync(target).mode & 0o777 : 0o644 });
  renameSync(next, target);
}

function withLinkLock(config, link, previous, action) {
  mkdirSync(config, { recursive: true });
  const lock = join(config, ".apana-plugin-install.lock");
  try {
    mkdirSync(lock);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    throw new Error(`Another installation is using ${lock}. If it was interrupted, verify it has stopped before removing that empty lock directory.`);
  }
  try {
    const current = optional(lstatSync, link);
    if (current?.ino !== previous?.ino || current?.dev !== previous?.dev || current?.birthtimeMs !== previous?.birthtimeMs) {
      throw new Error(`${link} changed during inspection; run the installer again.`);
    }
    action();
  } finally {
    rmdirSync(lock);
  }
}

function run(argv) {
  const { values: args } = parseArgs({ args: argv, options: {
    check: { type: "boolean" }, "dry-run": { type: "boolean" }, migrate: { type: "boolean" },
    uninstall: { type: "boolean" }, source: { type: "string" }, directory: { type: "string" },
  } });
  if ((args.uninstall && (args.check || args.migrate)) || (args.check && args.migrate)) {
    throw new Error("Use --check, --migrate or --uninstall separately; use --dry-run to preview changes.");
  }
  const home = homedir();
  const config = resolve(process.env.XDG_CONFIG_HOME || join(home, ".config"), "opencode");
  const link = join(config, "plugins", "apana");
  const receipt = join(config, ".apana-plugin-link.json");
  const directory = realpathSync(resolve(args.directory ?? process.cwd()));
  const marketplace = canonical(join(home, ".claude", "plugins", "marketplaces", "apana-private"));
  const source = canonical(args.source ? resolve(args.source) : isCache(ROOT) ? marketplace : resolve(ROOT));
  const linkInfo = optional(lstatSync, link);
  const target = linkInfo?.isSymbolicLink() ? readlinkSync(link) : undefined;
  const identity = linkInfo && target ? { target, inode: linkInfo.ino, device: linkInfo.dev, created: linkInfo.birthtimeMs } : null;
  const managed = identity && readText(receipt) === JSON.stringify(identity);
  const agents = join(config, "AGENTS.md");
  const agentsText = readText(agents) ?? "";
  const agentsNext = withSearchNote(agents, agentsText, !args.uninstall);
  const writeNote = () => {
    if (agentsNext === agentsText) return;
    console.log(args.uninstall
      ? `${args["dry-run"] ? "Would remove" : "Removing"} the search_read note from ${agents}`
      : `${args["dry-run"] ? "Would write" : "Writing"} the search_read note in ${agents}`);
    if (!args["dry-run"]) replaceAgents(agents, agentsText, agentsNext);
  };

  if (args.uninstall) {
    if (!managed) {
      console.log(linkInfo ? `Unmanaged entry preserved: ${link}` : `No managed link at ${link}.`);
      writeNote();
      return;
    }
    console.log(`${args["dry-run"] ? "Would remove" : "Removing"} managed link: ${link}`);
    if (!args["dry-run"]) {
      withLinkLock(config, link, linkInfo, () => {
        unlinkSync(link);
        unlinkSync(receipt);
      });
    }
    writeNote();
    return;
  }

  const adapter = canonical(join(config, "apana-advisor-cli"));
  const configs = [...configPaths(config, directory)].flatMap(([file, global]) =>
    inspectConfig(file, { home, source, marketplace, adapter, global }) ?? []);
  const entries = configs.flatMap(({ file, pluginEntries }) => pluginEntries.map((entry) => ({ file, ...entry })));
  for (const { file, target: configured } of entries) console.log(`Configured Apana: ${file}: ${configured}`);
  for (const { file, artifacts } of configs) {
    for (const artifact of artifacts) console.log(`Found ${artifact}: ${file}`);
  }
  if (linkInfo) console.log(`${managed ? "Managed" : "Existing"} entry: ${link}${target ? ` -> ${target}` : ""}`);
  // The service keeps a plugin it loaded, so only the files tell whether OpenCode still finds Apana after a restart.
  const linked = linkInfo && isApanaDirectory(canonical(target ? resolve(dirname(link), target) : link));
  const onDisk = linked || entries.length > 0;
  if (args.check && linkInfo && !linked) console.log(`Broken entry: ${link} does not lead to an Apana checkout, so OpenCode loses Apana at its next restart.`);
  else if (args.check && !onDisk) console.log(`Not installed on disk: no link at ${link} and no Apana entry in the configuration, so OpenCode loses Apana at its next restart.`);

  const status = pluginStatus(directory);
  const active = status?.rows.find((plugin) => plugin.state?.status === "active");
  const healthy = active?.features?.server === true && active.features.tui === true;
  console.log(healthy ? "Apana active: server=true, tui=true."
    : active ? `Apana incomplete: server=${active.features?.server === true}, tui=${active.features?.tui === true}.`
    : status ? "Apana is not active in this directory." : "OpenCode service status for this directory could not be verified.");
  const noteStale = agentsNext !== agentsText;
  if (args.check && noteStale) {
    console.log(`${agentsText.includes(NOTE_START) ? "Outdated" : "Missing"} search_read note in ${agents}; the installer writes the current one.`);
  }

  const legacy = configs.some(({ artifacts }) => artifacts.length);
  if (args.check || (!args.migrate && (linkInfo || entries.length || status?.rows.length || legacy))) {
    if (!args.check) writeNote();
    if (legacy) console.log("Preview cleanup with --migrate --dry-run before removing legacy entries.");
    if (!healthy && (linkInfo || entries.length || status?.rows.length)) printRecovery();
    if (args.check && (!healthy || !onDisk || legacy || noteStale || status.rows.length !== 1)) process.exitCode = 1;
    return;
  }
  if (args.migrate && entries.some(({ removable }) => !removable)) {
    throw new Error("A configured Apana source, option, or disable rule would be overridden. Preserve it and resolve the conflict before migrating.");
  }
  if (args.migrate && active && (active.source?.type !== "local" ||
      typeof active.source.path !== "string" || ![source, marketplace, canonical(link)].includes(canonical(active.source.path)))) {
    throw new Error("Apana is already loaded from another source; its installation was preserved.");
  }
  if (linkInfo && (!target || canonical(resolve(dirname(link), target)) !== source)) {
    throw new Error(`Existing entry at ${link} was preserved; it does not point to ${source}.`);
  }
  const changes = args.migrate ? configs.filter(({ text, updated }) => text !== updated) : [];
  if (changes.some(({ file }) => lstatSync(file).isSymbolicLink())) {
    throw new Error("Migration would edit symlinked configuration. Resolve that configuration manually first.");
  }
  validateSource(source);
  console.log("This installs the full Apana plugin, including its skills, hooks and Advisor.");
  if (!linkInfo) console.log(`${args["dry-run"] ? "Would link" : "Linking"} ${link} -> ${source}`);
  for (const { file } of changes) console.log(`${args["dry-run"] ? "Would remove redundant entries from" : "Removing redundant entries from"} ${file}`);
  if (!args["dry-run"] && (!linkInfo || changes.length)) {
    withLinkLock(config, link, linkInfo, () => {
      if (!linkInfo) {
        mkdirSync(dirname(link), { recursive: true });
        const prior = optional(lstatSync, receipt);
        if (prior) {
          if (!prior.isFile()) throw new Error(`Unrecognized installer receipt preserved: ${receipt}`);
          const saved = JSON.parse(readText(receipt));
          if (typeof saved?.target !== "string" || !Number.isFinite(saved.inode) ||
              !Number.isFinite(saved.device) || !Number.isFinite(saved.created)) {
            throw new Error(`Unrecognized installer receipt preserved: ${receipt}`);
          }
          unlinkSync(receipt);
        }
        symlinkSync(source, link, "dir");
        const info = lstatSync(link);
        try {
          writeFileSync(receipt, JSON.stringify({ target: source, inode: info.ino, device: info.dev, created: info.birthtimeMs }), { flag: "wx", mode: 0o600 });
        } catch (error) {
          unlinkSync(link);
          throw error;
        }
      }
      for (const change of changes) replaceConfig(change);
    });
  }
  writeNote();
  if (healthy && linkInfo && !changes.length) return;
  printRecovery();
}

function printRecovery() {
  console.log("Run --check after reloading. If discovery is still absent or incomplete, finish active sessions, run `opencode service restart`, and reopen the same session.");
  console.log("Verify server=true, tui=true and one Consult Advisor entry in the Ctrl+P palette.");
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  try {
    run(process.argv.slice(2));
  } catch (error) {
    console.error(`apana: ${error.message}`);
    process.exitCode = 2;
  }
}
