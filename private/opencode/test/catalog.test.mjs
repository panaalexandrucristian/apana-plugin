import assert from "node:assert/strict";
import { cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { CLAUDE_ONLY_SKILLS, OPENCODE_SKILLS, ROOT, contentFor, loadCatalog, markdown } from "../catalog.mjs";
import { tempDir } from "./support/fake-ctx.mjs";

const skillDirs = () => readdirSync(join(ROOT, "skills"), { withFileTypes: true }).filter((e) => e.isDirectory() && readdirSync(join(ROOT, "skills", e.name)).includes("SKILL.md")).map((e) => e.name).sort();

describe("which skills run in OpenCode", () => {
  it("classifies every skill directory exactly once, so that a new skill forces a decision", () => {
    const listed = [...OPENCODE_SKILLS, ...CLAUDE_ONLY_SKILLS];
    assert.equal(new Set(listed).size, listed.length, "no skill is in both lists");
    assert.deepEqual([...listed].sort(), skillDirs());
  });
  it("registers exactly the OpenCode skills and none of the Claude Code tools", async () => {
    const { skills } = await loadCatalog();
    assert.deepEqual(skills.map((s) => s.id).sort(), [...OPENCODE_SKILLS].sort());
    for (const id of CLAUDE_ONLY_SKILLS) assert.ok(!skills.some((s) => s.id === id), id);
  });
  it("exposes emulator tuning to the model and resolves its bundled source guide and boot check", async () => {
    const { skills } = await loadCatalog();
    const skill = skills.find((s) => s.id === "android-emulator-tuning");
    assert.ok(skill?.autoinvoke);
    const dir = join(ROOT, "skills", skill.id);
    for (const path of [join(dir, "reference", "architecture.md"), join(dir, "scripts", "boot-check.py")]) {
      assert.ok(skill.content.includes(path), path);
      assert.ok(readFileSync(path, "utf8").trim(), path);
    }
  });
  it("exposes the challenge-task skill with ten questions for the task owner", async () => {
    const { skills } = await loadCatalog();
    const skill = skills.find((s) => s.id === "challenge-task");
    assert.ok(skill?.autoinvoke);
    const [, checklist] = skill.content.split("## Questions\n");
    const questions = checklist.trim().split("\n\n")[0].split("\n");
    assert.equal(questions.length, 10);
    for (const [index, question] of questions.entries()) {
      assert.ok(question.startsWith(`${index + 1}. **`) && question.includes("?**"), question);
    }
    assert.ok(skill.content.includes("Ask the person or agent responsible for the task to answer."));
  });
  it("loads the Blood manual without starting an exercise and resolves its bundled references", async () => {
    const { skills } = await loadCatalog();
    const skill = skills.find((s) => s.id === "write-blood-apps");
    assert.ok(skill?.autoinvoke);
    const dir = join(ROOT, "skills", skill.id);
    assert.ok(skill.content.includes(`Resolve the paths below from \`${dir}\`.`));
    assert.ok(skill.content.includes("Acknowledge readiness briefly; stop there."));
    assert.ok(skill.content.includes("does not create files, run commands, install anything, or start an exercise"));
    for (const file of [
      "examples/checklist/main.blood",
      "examples/checklist/package.blood",
      "references/v0.0.25/std.txt",
      "references/v0.0.25/docs/guide/language.md",
      "references/v0.0.25/docs/guide/ui.md",
      "references/v0.0.25/pkg/http/README.md",
      "references/v0.0.25/pkg/sql/README.md",
      "references/v0.0.25/pkg/tui/README.md",
    ]) {
      const path = join(dir, file);
      assert.ok(skill.content.includes(`(${file}`), file);
      assert.ok(readFileSync(path, "utf8").trim(), path);
    }
  });
  it("refuses a skill directory that is in neither list", async () => {
    const root = tempDir();
    cpSync(join(ROOT, "skills"), join(root, "skills"), { recursive: true });
    cpSync(join(ROOT, "commands"), join(root, "commands"), { recursive: true });
    mkdirSync(join(root, "skills", "brand-new"));
    writeFileSync(join(root, "skills", "brand-new", "SKILL.md"), "---\nname: brand-new\ndescription: x\n---\nbody\n");
    await assert.rejects(loadCatalog(root), /brand-new is not classified/);
  });
});

describe("the text of a skill in OpenCode", () => {
  it("has no Claude Code variable left, and the folder variable is the skill's real folder", async () => {
    const { skills } = await loadCatalog();
    for (const skill of skills) assert.ok(!skill.content.includes("${CLAUDE_"), skill.id);
    const variant = skills.find((s) => s.id === "variant-check");
    assert.ok(variant.content.includes(`node ${join(ROOT, "skills", "variant-check")}/scripts/variants.mjs`));
    const sync = skills.find((s) => s.id === "opencode-plugin-skills-sync");
    assert.ok(sync.content.includes(`python3 -I "${join(ROOT, "skills", "opencode-plugin-skills-sync", "scripts", "install.py")}" --check`));
    const guard = skills.find((s) => s.id === "opencode-shell-guard");
    assert.ok(guard.content.includes(`node "${join(ROOT, "skills", "opencode-shell-guard", "scripts", "shell-guard.mjs")}" --check`));
  });
  it("says what the Claude tool names, $ARGUMENTS and the frontmatter mean here", async () => {
    const { skills } = await loadCatalog();
    for (const skill of skills.filter((s) => s.id !== "compact-session")) {
      assert.match(skill.content, /OpenCode adapter\. The tool names/, skill.id);
      assert.match(skill.content, /`\$ARGUMENTS` is what the user typed after the command/, skill.id);
      assert.match(skill.content, /not applied in OpenCode/, skill.id);
    }
  });
  it("tells the review skills what their subagent tool is", async () => {
    const byId = Object.fromEntries((await loadCatalog()).skills.map((s) => [s.id, s]));
    for (const id of ["review-diff", "review-plan"]) assert.match(byId[id].content, /use the `subagent` tool/);
  });
  it("tells the skills that take a model setting how the `model` of `subagent` is written", async () => {
    const byId = Object.fromEntries((await loadCatalog()).skills.map((s) => [s.id, s]));
    for (const id of ["make-plan", "review-diff"]) assert.match(byId[id].content, /The `model` of `subagent` is written `providerID\/modelID` or `providerID\/modelID#variant`/, id);
  });
  it("tells the skills that start a reviewer with start-reviewer.mjs not to use `subagent` for it", async () => {
    const byId = Object.fromEntries((await loadCatalog()).skills.map((s) => [s.id, s]));
    assert.match(byId["review-diff"].content, /The reviewer is the exception: it is started with `start-reviewer\.mjs`, as the skill says, not with `subagent`/);
    assert.doesNotMatch(byId["review-diff"].content, /review-wave\.mjs/, "review-diff has no wave route");
    assert.doesNotMatch(byId["review-plan"].content, /start-reviewer\.mjs/);
  });
  it("tells make-plan that a round is a wave started with review-wave.mjs, and that the one-reviewer route keeps start-reviewer.mjs", async () => {
    const { content } = (await loadCatalog()).skills.find((s) => s.id === "make-plan");
    assert.match(content, /The reviewers are the exception: a round is started with `review-wave\.mjs`, as the skill says, not with `subagent`/);
    assert.match(content, /the one-reviewer route starts its reviewer with `start-reviewer\.mjs` in the same way/);
    assert.doesNotMatch(content, /The reviewer is the exception: it is started with `start-reviewer\.mjs`/, "the review-diff wording is not the make-plan one");
  });
  it("tells review-diff where the plans of make-plan are and what the session id is in OpenCode", async () => {
    const { content } = (await loadCatalog()).skills.find((s) => s.id === "review-diff");
    assert.match(content, /with the line `Session: \$OPENCODE_SESSION_ID`/);
    assert.match(content, /under `\$XDG_DATA_HOME\/opencode\/apana\/plans\/make-plan\/` \(default `~\/\.local\/share\/opencode\/apana\/plans\/make-plan\/`\), not under `~\/\.claude\/plans\/`/);
    assert.match(content, /`printenv OPENCODE_SESSION_ID`/);
    assert.ok(!content.includes("${CLAUDE_SESSION_ID}"));
  });
  it("replaces compact-session by the explicit-only description of what the adapter does", async () => {
    const { skills } = await loadCatalog();
    const compact = skills.find((s) => s.id === "compact-session");
    assert.match(compact.content, /explicit-only/);
    assert.match(compact.content, /records such a run as a failed compaction/);
    assert.ok(!compact.content.includes("Stop hook"));
  });
  it("marks the skills that say disable-model-invocation as explicit-only in the catalog", async () => {
    const { skills } = await loadCatalog();
    assert.deepEqual(skills.filter((s) => !s.autoinvoke).map((s) => s.id), ["compact-session", "make-plan2", "review-diff2"]);
  });
  it("reads a changed SKILL.md when the catalog is loaded again (an edit needs a new setup, not a watcher)", async () => {
    const root = tempDir();
    cpSync(join(ROOT, "skills"), join(root, "skills"), { recursive: true });
    cpSync(join(ROOT, "commands"), join(root, "commands"), { recursive: true });
    const file = join(root, "skills", "variant-check", "SKILL.md");
    const before = (await loadCatalog(root)).skills.find((s) => s.id === "variant-check");
    writeFileSync(file, readFileSync(file, "utf8").replace("# variant-check", "# variant-check EDITED"));
    const after = (await loadCatalog(root)).skills.find((s) => s.id === "variant-check");
    assert.ok(!before.content.includes("EDITED") && after.content.includes("EDITED"));
  });
});

describe("the commands", () => {
  it("reads explica-optiuni, whose text keeps $ARGUMENTS for the command to fill in", async () => {
    const { commands } = await loadCatalog();
    assert.deepEqual(commands.map((c) => c.name), ["apana:explica-optiuni"]);
    assert.ok(commands[0].content.includes("$ARGUMENTS"));
    assert.ok(commands[0].description.startsWith("Reface contextul"));
  });
});

describe("the frontmatter reader", () => {
  const read = (fm, body = "b") => markdown(`---\n${fm}\n---\n${body}`);
  it("reads plain, double-quoted and single-quoted values and ignores nested and unknown fields", () => {
    const a = read('name: x\ndescription: "say \\"hi\\": now"\nallowed-tools: Bash(node *)\nhooks:\n  Stop:\n    - hooks:\n        - type: command');
    assert.equal(a.fields.description, 'say "hi": now');
    assert.equal(read("name: x\ndescription: 'it''s'").fields.description, "it's");
    assert.equal(read("name: x\ndescription: plain text: with colon").fields.description, "plain text: with colon");
    assert.deepEqual(Object.keys(a.fields).sort(), ["description", "name"]);
  });
  it("refuses a missing frontmatter, a missing description, an unclosed quote and a repeated field", () => {
    assert.throws(() => markdown("no frontmatter"), /missing frontmatter/);
    assert.throws(() => read("name: x"), /missing description/);
    assert.throws(() => read("name: x\ndescription: 'open"), /unclosed scalar/);
    assert.throws(() => read("name: x\nname: y\ndescription: d"), /duplicate field/);
  });
  it("keeps the whole body, line breaks included", () => {
    assert.equal(read("name: x\ndescription: d", "line 1\n\nline 2\n").body, "line 1\n\nline 2\n");
  });
});

describe("contentFor", () => {
  it("replaces the plugin root and skill dir literally, with no trailing slash or $-pattern expansion", () => {
    assert.ok(!ROOT.endsWith("/"), ROOT);
    const def = contentFor({ id: "x", path: join(ROOT, "skills/x/SKILL.md"), content: "${CLAUDE_PLUGIN_ROOT}/scripts/a.mjs" });
    assert.ok(def.endsWith(`${ROOT}/scripts/a.mjs`) && !def.includes("//scripts/"));
    const dollar = contentFor({ id: "x", path: "/p/$&/skills/x/SKILL.md", content: "a ${CLAUDE_PLUGIN_ROOT} b ${CLAUDE_SKILL_DIR}" }, "/root/$&/$$");
    assert.ok(dollar.endsWith("a /root/$&/$$ b /p/$&/skills/x"));
  });
});
