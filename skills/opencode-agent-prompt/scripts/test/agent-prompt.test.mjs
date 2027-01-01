import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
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
  assert.match(data.agents["apana-build"].system, /exactly 50 .*?\*\*Detalii\?\*\* and exactly 50/s);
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
  writeFileSync(file, JSON.stringify({ agents: { build: { system, model: "openai/example" } } }));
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
