import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { CLAUDE_ONLY_SKILLS, OPENCODE_SKILLS, ROOT } from "../../opencode/catalog.mjs";

const read = (...parts) => readFileSync(join(ROOT, ...parts), "utf8");
const scripts = JSON.parse(read("package.json")).scripts;

describe("opencode-auto is wired into package.json and CI", () => {
  it("has a script for its offline suites: the plugin tests and the uninstaller tests", () => {
    assert.equal(
      scripts["test:opencode-auto"],
      "node --test private/opencode-auto/test/*.mjs && python3 -B -W ignore skills/uninstall-opencode-auto/scripts/test_uninstall.py",
    );
  });
  it("runs that script in CI", () => {
    assert.match(read(".github", "workflows", "ci.yml"), /run: npm run test:opencode-auto\b/);
  });
  it("has its runtime test in the runtime script, next to the one of the apana plugin", () => {
    assert.match(scripts["test:opencode-runtime"], /private\/opencode\/test\/runtime\.test\.mjs/);
    assert.match(scripts["test:opencode-runtime"], /private\/opencode-auto\/test\/runtime\.test\.mjs/);
    assert.ok(existsSync(join(ROOT, "private", "opencode-auto", "test", "runtime.test.mjs")));
  });
  it("keeps the runtime test out of `npm test`: the script that runs everything else does not set the variable that turns it on", () => {
    assert.doesNotMatch(scripts.test, /APANA_OPENCODE_RUNTIME/);
  });
});

describe("the handoff comes with the apana plugin", () => {
  it("is set up by both entries, and no separate plugin folder or installer is left", () => {
    assert.match(read("opencode-plugin.js"), /private\/opencode-auto\/server\.mjs/);
    assert.match(read("opencode-tui.js"), /private\/opencode-auto\/tui\.mjs/);
    assert.ok(!existsSync(join(ROOT, "opencode-auto")));
    assert.ok(!existsSync(join(ROOT, "skills", "install-opencode-auto")));
  });
  it("keeps the uninstaller of the former install, which runs in OpenCode and can be started by the model", () => {
    assert.ok(OPENCODE_SKILLS.includes("uninstall-opencode-auto"));
    assert.ok(!CLAUDE_ONLY_SKILLS.includes("uninstall-opencode-auto"));
    assert.doesNotMatch(read("skills", "uninstall-opencode-auto", "SKILL.md"), /^disable-model-invocation:/m);
    assert.ok(existsSync(join(ROOT, "skills", "uninstall-opencode-auto", "scripts", "uninstall.py")));
  });
});
