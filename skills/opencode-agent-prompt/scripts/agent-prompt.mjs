#!/usr/bin/env node
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { configFile, parseJsonc, setMember } from "../../opencode-shell-guard/scripts/shell-guard.mjs";

const GUIDANCE = "Complete the user's task and follow workspace instructions. Use tools for evidence and changes. Start with the most relevant file or check; avoid broad scans. Group independent tool operations when available, and return only relevant excerpts. Preserve unrelated work. Verify changed behavior with focused checks. Report the result and any unverified requirements briefly and truthfully.";
const LEGACY_BUILD_PROMPT = `${GUIDANCE}\n\nDefault reply format: Write the main answer in exactly 50 whitespace-separated words in the user's language. Lead with the outcome and include all blockers and decisions the user must make. Then write the heading **Detalii?** and exactly 50 more words: one short question inviting more detail, followed by 3–6 bullet subjects. The heading and bullet markers do not count. Keep the same format for follow-ups. Code, commands, file paths, tool calls and file contents stay intact and are outside the count. Count both blocks before sending. If the user requests another exact format, honor it for that reply and then resume this format. Stop using it if the user asks to turn it off.`;
export const PROMPT = `You are an AI agent running in OpenCode, a coding agent harness. ${GUIDANCE}`;

function setString(source, [key, ...rest], value) {
  const root = parseJsonc(source);
  const members = root.members.filter((member) => member.key === key);
  if (members.length > 1) throw new Error(`duplicate "${key}"`);
  if (!rest.length) {
    if (members.length && typeof root.value[key] !== "string") throw new Error(`"${key}" must be a string`);
    return root.value[key] === value ? source : setMember(source, key, JSON.stringify(value), []);
  }
  const member = members[0];
  if (!member) return setMember(source, key, setString("{}", rest, value), ["$schema"]);
  const nested = source.slice(member.valueStart, member.valueEnd);
  return source.slice(0, member.valueStart) + setString(nested, rest, value) + source.slice(member.valueEnd);
}

function main(args) {
  if (args.length > 1 || (args.length && !["--check", "--dry-run"].includes(args[0]))) {
    console.log("fail usage: agent-prompt.mjs [--check | --dry-run]");
    return 2;
  }
  const dir = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode");
  const file = configFile(dir);
  const exists = existsSync(file);
  const original = exists ? readFileSync(file, "utf8") : '{\n  "$schema": "https://opencode.ai/config.json"\n}\n';
  const updated = setString(
    parseJsonc(original).value.agents?.build?.system === LEGACY_BUILD_PROMPT
      ? setString(original, ["agents", "build", "system"], "")
      : original,
    ["agents", "apana-build", "system"],
    PROMPT,
  );
  if (updated === original) {
    console.log(`ok ${file}: Apana agent prompt is current`);
    return 0;
  }
  if (args[0] === "--check") {
    console.log(`warn ${file}: Apana agent prompt needs update`);
    return 1;
  }
  if (args[0] === "--dry-run") {
    console.log(`info ${file}: would set agents.apana-build.system and clear the previous managed build override if present`);
    return 0;
  }
  mkdirSync(dir, { recursive: true });
  const target = exists ? realpathSync(file) : file;
  const suffix = `${Date.now()}-${process.pid}`;
  if (exists) {
    const backup = `${file}.bak-agent-prompt-${suffix}`;
    copyFileSync(target, backup);
    console.log(`info backup: ${backup}`);
  }
  const temporary = `${target}.tmp-agent-prompt-${suffix}`;
  try {
    writeFileSync(temporary, updated, { mode: exists ? statSync(target).mode & 0o777 : 0o600, flag: "wx" });
    renameSync(temporary, target);
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
  console.log(`ok ${file}: set agents.apana-build.system`);
  return 0;
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  console.log(`fail ${error.message}`);
  process.exitCode = 1;
}
