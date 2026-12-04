#!/usr/bin/env node
// Makes OpenCode load the instruction files of Claude Code, global and per project, by listing them in "instructions" in OpenCode's
// global config. OpenCode reads that list as it reads AGENTS.md, so nothing runs after this script. The config is edited as text, so
// comments, the user's own entries and the order of the other keys stay; it is read as OpenCode reads it (JSONC: comments, trailing
// commas). Node stdlib only.
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { configFile, indentOf, parseJsonc, setMember } from "../../opencode-shell-guard/scripts/shell-guard.mjs";

/**
 * What the script keeps in "instructions", and what OpenCode does not read without it (OpenCode 2.4.2, tried one by one). Relative
 * entries are searched from the workspace up to the project root, `~/` ones in the home directory, and a missing file is skipped.
 */
export const ENTRIES = Object.freeze([
  "CLAUDE.md",
  ".claude/CLAUDE.md",
  "CLAUDE.local.md",
  ".claude/rules/**/*.md",
  "~/.claude/CLAUDE.md",
  "~/.claude/rules/**/*.md",
]);

const MEANING = Object.freeze({
  "CLAUDE.md": "a project's CLAUDE.md beside an AGENTS.md (OpenCode reads it alone only when there is no AGENTS.md)",
  ".claude/CLAUDE.md": "a project's .claude/CLAUDE.md",
  "CLAUDE.local.md": "a project's personal CLAUDE.local.md",
  ".claude/rules/**/*.md": "a project's .claude/rules",
  "~/.claude/CLAUDE.md": "your ~/.claude/CLAUDE.md (OpenCode reads it alone only when there is no global AGENTS.md)",
  "~/.claude/rules/**/*.md": "your ~/.claude/rules",
});

const SCHEMA = "https://opencode.ai/config.json";

const formatEntries = (entries, indent) => `[\n${entries.map((entry) => `${indent}${indent}${JSON.stringify(entry)}`).join(",\n")}\n${indent}]`;

/**
 * The config text with every entry of ENTRIES in "instructions", and the entries that were missing. The user's own items, their
 * order and the comments stay: a missing key is added after "$schema", a missing entry after the last item, on its own line when the
 * list is written that way. Throws when "instructions" appears twice or is not an array, so nothing is guessed.
 */
export function withEntries(text) {
  const root = parseJsonc(text);
  const found = root.members.filter((m) => m.key === "instructions");
  if (found.length > 1) throw new Error('"instructions" appears more than once');
  const indent = indentOf(text, root);
  if (!found.length) return { text: setMember(text, "instructions", formatEntries(ENTRIES, indent), ["$schema"]), added: [...ENTRIES] };
  const member = found[0];
  const values = root.value.instructions;
  if (!Array.isArray(values)) throw new Error('"instructions" is not an array');
  const added = ENTRIES.filter((entry) => !values.includes(entry));
  if (!added.length) return { text, added };

  const items = root.arrayItems.get(values);
  const quoted = added.map((entry) => JSON.stringify(entry));
  const open = member.valueStart;
  if (!items.length) {
    if (member.valueEnd - open === 2) return { text: text.slice(0, open) + formatEntries(added, indent) + text.slice(member.valueEnd), added };
    return { text: text.slice(0, open + 1) + quoted.join(", ") + text.slice(open + 1), added };
  }
  const last = items.at(-1);
  const after = last.comma !== null ? last.comma + 1 : last.end;
  const lineStart = text.lastIndexOf("\n", last.start - 1) + 1;
  const ownLine = /^[ \t]*$/.test(text.slice(lineStart, last.start));
  let eol = text.indexOf("\n", after);
  // A block comment that spans lines holds the line break: continue after it.
  for (const [start, end] of root.comments) if (eol !== -1 && start < eol && eol < end) eol = text.indexOf("\n", end);
  if (ownLine && eol !== -1 && eol < member.valueEnd - 1) {
    // New entries go after the line of the last item, so a comment at the end of that line stays with that item.
    const itemIndent = text.slice(lineStart, last.start);
    const crlf = text[eol - 1] === "\r";
    const nl = crlf ? "\r\n" : "\n";
    const at = crlf ? eol - 1 : eol;
    const lines = quoted.map((entry, i) => `${nl}${itemIndent}${entry}${last.comma !== null || i < quoted.length - 1 ? "," : ""}`).join("");
    const next = text.slice(0, at) + lines + text.slice(at);
    return { text: last.comma === null ? `${next.slice(0, last.end)},${next.slice(last.end)}` : next, added };
  }
  const at = last.comma !== null ? last.comma + 1 : last.end;
  const insert = last.comma !== null ? ` ${quoted.join(", ")},` : `, ${quoted.join(", ")}`;
  return { text: text.slice(0, at) + insert + text.slice(at), added };
}

/** The Claude Code instruction files in the user's ~/.claude that OpenCode will load once the entries are in. */
function globalFiles(home) {
  const files = [];
  const memory = join(home, ".claude", "CLAUDE.md");
  if (existsSync(memory)) files.push(memory);
  const rules = join(home, ".claude", "rules");
  try {
    for (const name of readdirSync(rules, { recursive: true })) {
      const path = join(rules, String(name));
      // existsSync is false for a dangling link, which statSync would throw on and so end the whole listing.
      if (String(name).endsWith(".md") && existsSync(path) && statSync(path).isFile()) files.push(path);
    }
  } catch {
    // No rules folder: nothing to list.
  }
  return files;
}

/**
 * Writes through a symlink, after a timestamped backup of an existing file, by a rename so no reader sees half a file. It follows
 * replaceFile of ../../opencode-shell-guard/scripts/shell-guard.mjs, which is not exported: that one fixes the `.bak-shell-guard-` backup
 * name and takes the mode of a new file as an argument, where this one names its backup `.bak-claude-rules-` and creates the file 0600.
 */
function replaceFile(file, exists, text, out) {
  const target = exists ? realpathSync(file) : file;
  const mode = exists ? statSync(target).mode & 0o777 : 0o600;
  if (exists) {
    const backup = `${file}.bak-claude-rules-${new Date().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "")}`;
    copyFileSync(target, backup);
    out("info", `backup: ${backup}`);
  }
  const temporary = `${target}.tmp-claude-rules-${process.pid}`;
  writeFileSync(temporary, text, { mode });
  renameSync(temporary, target);
  out("ok", `wrote ${file}`);
}

function report(config, file, configDir, home, out) {
  const values = config.instructions;
  if (values !== undefined && !Array.isArray(values)) out("fail", `"instructions" in ${file} is not an array`);
  else {
    for (const entry of ENTRIES) {
      if (values?.includes(entry)) out("ok", `"instructions" lists ${entry}`);
      else out("warn", `"instructions" does not list ${entry}, so OpenCode ignores ${MEANING[entry]}`);
    }
  }
  const other = join(configDir, file.endsWith("opencode.jsonc") ? "opencode.json" : "opencode.jsonc");
  if (existsSync(other)) {
    try {
      if (parseJsonc(readFileSync(other, "utf8")).value.instructions !== undefined) {
        out("info", `${other} also sets "instructions"; OpenCode combines both files, and the entries there are not counted here`);
      }
    } catch (error) {
      out("warn", `${other} is not valid JSON or JSONC: ${error.message}`);
    }
  }
  const files = globalFiles(home);
  if (files.length) out("info", `OpenCode loads from ${join(home, ".claude")} (once the entries are in): ${files.join(", ")}`);
  else out("info", `${join(home, ".claude")} has no CLAUDE.md or rules yet, so the global entries load nothing for now`);
}

export function run(argv, { env = process.env, home = homedir() } = {}) {
  const lines = [];
  const out = (level, message) => lines.push(`${level} ${message}`);
  const finish = (code) => ({ code, output: lines.join("\n") + (lines.length ? "\n" : "") });
  const stop = (code, message) => (out("fail", message), finish(code));
  const args = { check: false, dryRun: false, configDir: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--check") args.check = true;
    else if (arg === "--dry-run") args.dryRun = true;
    else if (arg === "--config-dir" && argv[i + 1]) args.configDir = argv[++i];
    else return stop(2, `usage: claude-rules.mjs [--check | --dry-run] [--config-dir DIR]; unknown or incomplete argument ${arg}`);
  }
  if (args.check && args.dryRun) return stop(2, "usage: --check and --dry-run cannot be used together");

  const configDir = args.configDir ?? join(env.XDG_CONFIG_HOME || join(home, ".config"), "opencode");
  const file = configFile(configDir);
  const exists = existsSync(file);
  const text = exists ? readFileSync(file, "utf8") : null;
  let config = {};
  try {
    if (exists) config = parseJsonc(text).value;
  } catch (error) {
    return stop(1, `${file} is not valid JSON or JSONC: ${error.message}; nothing was changed`);
  }
  if (args.check) {
    if (!exists) out("warn", `${file} does not exist`);
    report(config, file, configDir, home, out);
    return finish(lines.some((line) => line.startsWith("warn ") || line.startsWith("fail ")) ? 1 : 0);
  }

  let result;
  try {
    result = withEntries(text ?? `{\n  "$schema": ${JSON.stringify(SCHEMA)}\n}\n`);
  } catch (error) {
    return stop(1, `${file}: ${error.message}; nothing was changed`);
  }
  if (!result.added.length) {
    out("ok", `nothing to change in ${file}`);
    report(config, file, configDir, home, out);
    return finish(0);
  }
  out("info", `${file}: ${exists ? "adds to" : "a new file with"} "instructions": ${result.added.join(", ")}`);
  if (args.dryRun) {
    out("info", "--dry-run: nothing was written");
    return finish(0);
  }
  try {
    mkdirSync(configDir, { recursive: true });
    replaceFile(file, exists, result.text, out);
  } catch (error) {
    return stop(1, `writing stopped: ${error.message}`);
  }
  report(parseJsonc(result.text).value, file, configDir, home, out);
  return finish(lines.some((line) => line.startsWith("fail ")) ? 1 : 0);
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { code, output } = run(process.argv.slice(2));
  process.stdout.write(output);
  process.exitCode = code;
}
