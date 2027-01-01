import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const SKILL = join(ROOT, "skills", "raspuns-50", "SKILL.md");

const lineCount = (text) => text.replace(/\n$/, "").split("\n").length;
const words = (text) => text.split(/\s+/).filter((word) => word && word !== "-").length;

describe("raspuns-50 skill", () => {
  it("exists and has the right frontmatter", () => {
    assert.ok(existsSync(SKILL));
    const match = readFileSync(SKILL, "utf8").match(/^---\n([\s\S]*?)\n---\n/);
    assert.ok(match, "frontmatter");
    assert.match(match[1], /^name: raspuns-50$/m);
    const description = match[1].match(/^description: (.+)$/m);
    assert.ok(description && description[1].length > 20);
  });

  it("states explicit-only activation in the description", () => {
    const description = readFileSync(SKILL, "utf8").match(/^description: (.+)$/m)[1];
    assert.match(description, /ONLY when the user explicitly asks/);
    assert.match(description, /\/apana:raspuns-50/);
    assert.match(description, /răspunde în 50 de cuvinte/);
    assert.match(description, /answer in 50 words/);
    assert.match(description, /Never switch it on by yourself/);
  });

  it("states the reply shape and the off phrases", () => {
    const source = readFileSync(SKILL, "utf8");
    assert.match(source, /exactly 50 words/);
    assert.match(source, /`\*\*Detalii\?\*\*`/);
    assert.match(source, /3 to 6 items, one per `- ` line/);
    assert.match(source, /revino la normal/);
    assert.match(source, /stop 50 de cuvinte/);
  });

  it("has an example whose answer and Detalii? section are 50 words each", () => {
    const example = readFileSync(SKILL, "utf8").split(/^## Example$/m)[1];
    assert.ok(example, "example section");
    const [answer, details] = example.split("**Detalii?**");
    assert.equal(words(answer), 50);
    assert.equal(words(details), 50);
    assert.ok(details.match(/^- /gm).length >= 3);
  });

  it("stays within the line limit", () => {
    assert.ok(lineCount(readFileSync(SKILL, "utf8")) <= 60);
  });
});
