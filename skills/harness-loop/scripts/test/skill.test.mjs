// Tests of skills/harness-loop/SKILL.md: what the text tells the model to do (it is instructions, so the tests check that the instructions are there, that they name commands and
// flags that loop.mjs has, and that the catalog of the OpenCode side resolves the bundled script path). They do not show that a model follows them.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { loadCatalog, markdown } from "../../../../private/opencode/catalog.mjs";

const SKILL_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const source = readFileSync(join(SKILL_DIR, "SKILL.md"), "utf8");
const loop = readFileSync(join(SKILL_DIR, "scripts", "loop.mjs"), "utf8");
const { fields, body } = markdown(source);
const flat = body.replace(/\s+/g, " ");

describe("harness-loop skill", () => {
  it("has the name, a description and disable-model-invocation: the loop spends model budget, so only the owner starts it", () => {
    assert.equal(fields.name, "harness-loop");
    assert.match(fields.description, /\/apana:harness-loop/);
    assert.match(fields.description, /only when the user explicitly/i);
    assert.equal(fields["disable-model-invocation"], "true");
  });

  it("reads the settings line, and without it lists the models with `opencode models` and asks one question for everything it needs", () => {
    assert.ok(body.includes("[harness-loop settings] executor=<ref> improver=<ref> selector=<ref> k=<n>"));
    assert.match(flat, /`opencode models`/);
    assert.match(flat, /one `question`/);
    for (const word of ["executor", "improver", "selector", "`k`", "workspace", "task file", "domain"]) assert.ok(flat.includes(word), word);
    assert.match(flat, /recommended answer/);
    assert.match(flat, /Even with the line, ask for what is missing/);
    assert.match(flat, /the line is not a go-ahead/i);
  });

  it("runs only in OpenCode: it stops when `printenv OPENCODE_SESSION_ID` is empty", () => {
    assert.match(flat, /`printenv OPENCODE_SESSION_ID`/);
    assert.match(flat, /empty[^.]*stop/i);
    assert.match(flat, /runs only in OpenCode/);
  });

  it("shows the estimate before the run and runs only with --go after the owner's go-ahead", () => {
    const at = (text) => body.indexOf(text);
    assert.ok(at("loop.mjs estimate") > 0 && at("loop.mjs estimate") < at("loop.mjs run --go"), "estimate comes first");
    assert.match(flat, /calculated/);
    assert.match(flat, /not estimated/);
    assert.match(flat, /go-ahead/);
    assert.match(flat, /never runs? `run` without/i);
    assert.match(flat, /--go/);
  });

  it("previews with apply before anything is written, and `apply --write` needs the owner's go-ahead and an unedited workspace", () => {
    const [preview, write] = ["loop.mjs apply --run-dir <run folder> --workspace <workspace>`", "loop.mjs apply --run-dir <run folder> --workspace <workspace> --write`"].map((command) => body.indexOf(command));
    assert.ok(preview > 0 && write > preview, "the preview command comes first, and the write command is a different one");
    assert.match(flat, /`apply --write` overwrites/);
    assert.match(flat, /needs the owner's go-ahead/);
    assert.match(flat, /must not be edited while/i);
    assert.match(flat, /never run `apply --write` on your own/i);
  });

  it("watches with `status` and resumes by running the same command again with the same run folder", () => {
    assert.match(flat, /loop\.mjs status --run-dir/);
    assert.match(flat, /--run-dir <run folder>/);
    assert.match(flat, /same command[^.]*same `--run-dir`|same `--run-dir`[^.]*same command/i);
    assert.match(flat, /date \+%Y%m%d-%H%M%S/);
  });

  it("names only commands and flags that loop.mjs has, and starts the bundled script through ${CLAUDE_SKILL_DIR}", () => {
    const flags = new Set([...body.matchAll(/--[a-z][a-z-]*/g)].map((match) => match[0]));
    assert.ok(flags.size >= 10);
    for (const flag of flags) assert.ok(loop.includes(`"${flag}"`), `${flag} is not a flag of loop.mjs`);
    const commands = [...body.matchAll(/loop\.mjs ([a-z]+)/g)].map((match) => match[1]);
    assert.deepEqual([...new Set(commands)].sort(), ["apply", "estimate", "run", "status"]);
    const starts = [...body.matchAll(/node (\S+)\/scripts\/loop\.mjs/g)].map((match) => match[1]);
    assert.ok(starts.length >= 4, "estimate, run, status and apply each start the script");
    assert.ok(starts.every((dir) => dir === "${CLAUDE_SKILL_DIR}"), `every start goes through \${CLAUDE_SKILL_DIR}: ${starts.join(", ")}`);
    assert.ok(existsSync(join(SKILL_DIR, "scripts", "loop.mjs")));
  });

  it("tells the owner what the loop cannot show, without a claim of measured quality", () => {
    assert.match(flat, /never the current harness/);
    assert.match(flat, /`AGENTS\.md`, `\.opencode\/skills` and `\.opencode\/scripts`/);
    assert.match(flat, /plugins are not part/);
    assert.match(flat, /not a measure of quality/);
    assert.match(flat, /no shell/);
    assert.doesNotMatch(flat, /\d ?%/, "no percentage claim");
  });

  it("is listed for OpenCode with the script path resolved to the skill's own folder, and is not offered to the model", async () => {
    const skill = (await loadCatalog()).skills.find((entry) => entry.id === "harness-loop");
    assert.ok(skill, "harness-loop is in the catalog");
    assert.equal(skill.autoinvoke, false);
    assert.ok(!skill.content.includes("${CLAUDE_"));
    assert.ok(skill.content.includes(`node ${join(SKILL_DIR, "scripts", "loop.mjs")} estimate`), "the resolved script path");
    assert.ok(existsSync(join(SKILL_DIR, "NOTICE")), "the NOTICE of the adapted texts travels with the skill");
  });
});
