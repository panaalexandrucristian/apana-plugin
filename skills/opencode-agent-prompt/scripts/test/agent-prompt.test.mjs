import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { makeDefaultOnce } from "../agent-prompt.mjs";
import { parseJsonc } from "../../../opencode-shell-guard/scripts/shell-guard.mjs";

const script = fileURLToPath(new URL("../agent-prompt.mjs", import.meta.url));

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "opencode prompt "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "opencode");
  const go = (...args) => spawnSync(process.execPath, [script, ...args], {
    env: { ...process.env, XDG_CONFIG_HOME: root }, encoding: "utf8",
  });
  return { dir, go };
}

test("check and preview do not write; install creates a config and is idempotent", (t) => {
  const { dir, go } = fixture(t);
  assert.equal(go("--check").status, 1);
  assert.equal(go("--dry-run").status, 0);
  assert.equal(existsSync(dir), false);
  assert.equal(go().status, 0);
  assert.equal(go("--check").status, 0);
  const data = JSON.parse(readFileSync(join(dir, "opencode.jsonc"), "utf8"));
  assert.match(data.agents["apana-build"].system, /^You are an AI agent running in OpenCode, a coding agent harness\. Complete the user's task/);
  assert.doesNotMatch(data.agents["apana-build"].system, /Default reply format|Detalii\?/);
  assert.equal(data.agents.build, undefined);
  assert.equal(go().status, 0);
  assert.deepEqual(readdirSync(dir), ["opencode.jsonc"]);
});

test("keeps a custom build prompt and backs up the config", (t) => {
  const { dir, go } = fixture(t);
  mkdirSync(dir);
  const file = join(dir, "opencode.jsonc");
  const original = '{\n  // keep this\n  "agents": {"plan": {"system": "other"}, "build": {"model": "openai/example", /* keep */ "system":"old",}},\n  "default_agent": "plan",\n}\n';
  writeFileSync(file, original);
  assert.equal(go("--check").status, 1);
  assert.equal(go("--dry-run").status, 0);
  assert.equal(readFileSync(file, "utf8"), original);
  assert.equal(go().status, 0);
  const updated = readFileSync(file, "utf8");
  assert.equal(parseJsonc(updated).value.agents.build.system, "old");
  assert.ok(updated.includes('"build": {"model": "openai/example", /* keep */ "system":"old",}'));
  const backup = readdirSync(dir).find((name) => name.startsWith("opencode.jsonc.bak-agent-prompt-"));
  assert.equal(readFileSync(join(dir, backup), "utf8"), original);
});

test("migrates only the exact old managed prompt off the council executor", (t) => {
  const { dir, go } = fixture(t);
  assert.equal(go().status, 0);
  const file = join(dir, "opencode.jsonc");
  const { system } = JSON.parse(readFileSync(file, "utf8")).agents["apana-build"];
  const legacy = system.slice(system.indexOf("Complete the user's task")) + "\n\nDefault reply format: Write the main answer in exactly 50 whitespace-separated words in the user's language. Lead with the outcome and include all blockers and decisions the user must make. Then write the heading **Detalii?** and exactly 50 more words: one short question inviting more detail, followed by 3–6 bullet subjects. The heading and bullet markers do not count. Keep the same format for follow-ups. Code, commands, file paths, tool calls and file contents stay intact and are outside the count. Count both blocks before sending. If the user requests another exact format, honor it for that reply and then resume this format. Stop using it if the user asks to turn it off.";
  writeFileSync(file, JSON.stringify({ agents: { build: { system: legacy, model: "openai/example" }, "apana-build": { system: legacy } } }));
  assert.equal(go("--check").status, 1);
  assert.equal(go().status, 0);
  const data = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(data.agents.build, { system: "", model: "openai/example" });
  assert.equal(data.agents["apana-build"].system, system);
  assert.equal(go("--check").status, 0);
});

test("rejects malformed or duplicate config without writing", (t) => {
  const { dir, go } = fixture(t);
  mkdirSync(dir);
  const file = join(dir, "opencode.json");
  for (const content of ['{"agents": []}', '{"agents":{"apana-build":{"system":"a","system":"b"}}}', '{"agents":']) {
    writeFileSync(file, content);
    const result = go();
    assert.equal(result.status, 1);
    assert.match(result.stdout, /^fail /);
    assert.equal(readFileSync(file, "utf8"), content);
    assert.deepEqual(readdirSync(dir), ["opencode.json"]);
  }
});

const defaultEnv = (dir) => ({ HOME: join(dir, ".."), XDG_CONFIG_HOME: join(dir, ".."), XDG_STATE_HOME: join(dir, "..", "state") });

test("the first start makes apana-build the default, once", (t) => {
  const { dir } = fixture(t);
  mkdirSync(dir);
  const file = join(dir, "opencode.jsonc");
  const original = '{\n  // keep this\n  "model": "m"\n}\n';
  writeFileSync(file, original);
  assert.match(makeDefaultOnce(defaultEnv(dir)), /apana-build is now the default agent/);
  const value = parseJsonc(readFileSync(file, "utf8")).value;
  assert.equal(value.default_agent, "apana-build");
  assert.match(value.agents["apana-build"].system, /^You are an AI agent/);
  assert.ok(readFileSync(file, "utf8").includes("// keep this"));
  assert.equal(readFileSync(join(dir, readdirSync(dir).find((name) => name.includes(".bak-"))), "utf8"), original);
  // The user's later choice stays.
  writeFileSync(file, '{ "default_agent": "plan" }\n');
  assert.equal(makeDefaultOnce(defaultEnv(dir)), null);
  assert.equal(readFileSync(file, "utf8"), '{ "default_agent": "plan" }\n');
});

test("a default already named in either config file stays", (t) => {
  for (const name of ["opencode.jsonc", "opencode.json"]) {
    const { dir } = fixture(t);
    mkdirSync(dir);
    writeFileSync(join(dir, "opencode.jsonc"), "{}\n");
    writeFileSync(join(dir, name), '{ "default_agent": "plan" }\n');
    const before = readdirSync(dir).map((entry) => readFileSync(join(dir, entry), "utf8"));
    assert.equal(makeDefaultOnce(defaultEnv(dir)), null);
    assert.deepEqual(readdirSync(dir).map((entry) => readFileSync(join(dir, entry), "utf8")), before);
  }
});

test("an invalid config is left alone and tried again at the next start", (t) => {
  const { dir } = fixture(t);
  mkdirSync(dir);
  const file = join(dir, "opencode.jsonc");
  writeFileSync(file, "{ nope");
  assert.throws(() => makeDefaultOnce(defaultEnv(dir)));
  assert.equal(readFileSync(file, "utf8"), "{ nope");
  writeFileSync(file, "{}\n");
  assert.match(makeDefaultOnce(defaultEnv(dir)), /default agent/);
});

test("the terminal entry calls it", () => {
  assert.match(readFileSync(new URL("../../../../opencode-tui.js", import.meta.url), "utf8"), /makeDefaultOnce\(process\.env\)/);
});
