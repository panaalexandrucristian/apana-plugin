import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { loadCatalog, markdown } from "../../opencode/catalog.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const SKILL = join(ROOT, "skills", "certain-decisions", "SKILL.md");

const lineCount = (text) => text.replace(/\n$/, "").split("\n").length;

describe("certain-decisions skill", () => {
  it("exists and has valid frontmatter", () => {
    assert.ok(existsSync(SKILL));
    const source = readFileSync(SKILL, "utf8");
    const { fields } = markdown(source);
    assert.equal(fields.name, "certain-decisions");
    assert.ok(fields.description.length > 20);
  });

  it("states explicit-only activation in the description", () => {
    const { fields } = markdown(readFileSync(SKILL, "utf8"));
    assert.match(fields.description, /ONLY when the user explicitly asks/);
    assert.match(fields.description, /\/apana:certain-decisions/);
    assert.match(fields.description, /certain decisions/);
    assert.match(fields.description, /decizii sigure/);
    assert.match(fields.description, /Never switch it on by yourself/);
  });

  it("requires 100% certainty, searching for details first, and asking if still unsure", () => {
    const source = readFileSync(SKILL, "utf8");
    assert.match(source, /100% sure/);
    assert.match(source, /Search for more details first/);
    assert.match(source, /Ask if uncertainty remains/);
    assert.match(source, /stop certain-decisions/);
    assert.match(source, /oprește decizii sigure/);
    assert.match(source, /revino la normal/);
  });

  it("stays small and within the 60-line limit", () => {
    assert.ok(lineCount(readFileSync(SKILL, "utf8")) <= 60);
  });

  it("is exposed in the OpenCode catalog", async () => {
    const { skills } = await loadCatalog(ROOT);
    const skill = skills.find((entry) => entry.id === "certain-decisions");
    assert.ok(skill, "registered in OPENCODE_SKILLS");
    assert.equal(skill.autoinvoke, true);
  });
});
