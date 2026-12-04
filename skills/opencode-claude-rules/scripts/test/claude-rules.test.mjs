// Tests of opencode-claude-rules on throw-away config folders and a throw-away home (never the real OpenCode config or ~/.claude):
// the list of entries, the text edit of "instructions" in every way a config can write it, the modes of claude-rules.mjs, and the
// skill package. Node stdlib.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { OPENCODE_SKILLS } from "../../../../private/opencode/catalog.mjs";
import { parseJsonc } from "../../../opencode-shell-guard/scripts/shell-guard.mjs";
import { ENTRIES, run, withEntries } from "../claude-rules.mjs";

const SKILL = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = join(SKILL, "scripts", "claude-rules.mjs");
const temporaries = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "claude-rules-"));
  temporaries.push(dir);
  return dir;
};
after(() => temporaries.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const write = (dir, text, name = "opencode.jsonc") => (mkdirSync(dir, { recursive: true }), writeFileSync(join(dir, name), text), join(dir, name));
/** The config as plain objects: parseJsonc builds them without a prototype, which deepStrictEqual tells apart. */
const load = (file) => JSON.parse(JSON.stringify(parseJsonc(readFileSync(file, "utf8")).value));
const backups = (dir) => readdirSync(dir).filter((name) => name.includes(".bak-claude-rules-"));
/** Runs the script on a config folder with its own empty home, so ~/.claude of the machine is never read. */
const rules = (dir, ...flags) => run(["--config-dir", dir, ...flags], { home: join(dir, "home") });
const ALL = ENTRIES.map((entry) => JSON.stringify(entry));
const OWN = "docs/guidelines/*.md";

describe("the entries", () => {
  it("are the six that OpenCode 2.4.2 does not read by itself when an AGENTS.md exists, global and project", () => {
    assert.deepEqual([...ENTRIES], ["CLAUDE.md", ".claude/CLAUDE.md", "CLAUDE.local.md", ".claude/rules/**/*.md", "~/.claude/CLAUDE.md", "~/.claude/rules/**/*.md"]);
    assert.equal(new Set(ENTRIES).size, ENTRIES.length);
    assert.ok(Object.isFrozen(ENTRIES));
  });
});

describe("withEntries", () => {
  const entriesOf = (text) => load(write(temp(), text)).instructions;

  it("adds the key after $schema when it is missing, and keeps comments and the other keys", () => {
    const original = '{\n  // my config\n  "$schema": "https://opencode.ai/config.json",\n  "shell": "/bin/bash", // bash\n  "skills": ["a"]\n}\n';
    const { text, added } = withEntries(original);
    assert.deepEqual(added, [...ENTRIES]);
    assert.deepEqual(entriesOf(text), [...ENTRIES]);
    assert.ok(text.includes("// my config") && text.includes('"shell": "/bin/bash", // bash') && text.includes('"skills": ["a"]'));
    assert.ok(text.indexOf('"$schema"') < text.indexOf('"instructions"') && text.indexOf('"instructions"') < text.indexOf('"shell"'));
  });

  it("adds the key to an object that has no member, and to one that has no $schema", () => {
    assert.deepEqual(entriesOf(withEntries("{}").text), [...ENTRIES]);
    const { text } = withEntries('{\n  "shell": "/bin/bash"\n}\n');
    assert.deepEqual(entriesOf(text), [...ENTRIES]);
    assert.equal(load(write(temp(), text)).shell, "/bin/bash");
  });

  it("appends to a list written one item per line without a trailing comma, after the user's own items", () => {
    const original = `{\n  "instructions": [\n    "CONTRIBUTING.md",\n    ${JSON.stringify(OWN)} // team rules\n  ],\n  "model": "x"\n}\n`;
    const { text, added } = withEntries(original);
    assert.deepEqual(added, [...ENTRIES]);
    assert.deepEqual(entriesOf(text), ["CONTRIBUTING.md", OWN, ...ENTRIES]);
    assert.ok(text.includes(`${JSON.stringify(OWN)}, // team rules`), "the comment stays on its own item and the comma comes before it");
    assert.ok(text.includes('    "CLAUDE.md",\n') && text.includes('"model": "x"'));
    assert.ok(!/,\s*\]/.test(text), "no trailing comma where there was none");
  });

  it("keeps the style of a list with a trailing comma", () => {
    const original = `{\n  "instructions": [\n    "CONTRIBUTING.md", // first\n  ],\n}\n`;
    const { text } = withEntries(original);
    assert.deepEqual(entriesOf(text), ["CONTRIBUTING.md", ...ENTRIES]);
    assert.ok(text.includes('"CONTRIBUTING.md", // first\n'), "the comment stays on the user's item");
    assert.ok(/"~\/\.claude\/rules\/\*\*\/\*\.md",\n  \],\n\}/.test(text), "the last new item keeps the trailing comma");
  });

  it("appends inline to a list written on one line, and fills an empty list", () => {
    assert.deepEqual(entriesOf(withEntries('{ "instructions": ["a"] }').text), ["a", ...ENTRIES]);
    assert.deepEqual(entriesOf(withEntries('{ "instructions": ["a",] }').text), ["a", ...ENTRIES]);
    assert.deepEqual(entriesOf(withEntries('{\n  "instructions": []\n}\n').text), [...ENTRIES]);
    assert.deepEqual(entriesOf(withEntries('{ "instructions": [ /* none yet */ ] }').text), [...ENTRIES]);
  });

  it("adds only what is missing and never an entry twice", () => {
    const original = `{\n  "instructions": [\n    "~/.claude/CLAUDE.md",\n    "CLAUDE.md"\n  ]\n}\n`;
    const { text, added } = withEntries(original);
    assert.deepEqual(added, ENTRIES.filter((entry) => entry !== "~/.claude/CLAUDE.md" && entry !== "CLAUDE.md"));
    const list = entriesOf(text);
    assert.deepEqual(list.slice(0, 2), ["~/.claude/CLAUDE.md", "CLAUDE.md"]);
    assert.equal(new Set(list).size, list.length);
    assert.deepEqual([...ENTRIES].sort(), list.filter((entry) => ENTRIES.includes(entry)).sort());
  });

  it("changes nothing when every entry is listed", () => {
    const original = `{\n  "instructions": [${ALL.join(", ")}]\n}\n`;
    const result = withEntries(original);
    assert.equal(result.text, original);
    assert.deepEqual(result.added, []);
  });

  it("keeps CRLF line breaks", () => {
    const original = '{\r\n  "instructions": [\r\n    "a"\r\n  ]\r\n}\r\n';
    const { text } = withEntries(original);
    assert.ok(!/(?<!\r)\n/.test(text), "every line break is still CRLF");
    assert.deepEqual(entriesOf(text), ["a", ...ENTRIES]);
  });

  it("does not take a line break inside a block comment after the last item for the end of its line", () => {
    const { text } = withEntries('{\n  "instructions": [\n    "a" /* x\n y */\n  ]\n}\n');
    assert.deepEqual(entriesOf(text), ["a", ...ENTRIES]);
    assert.ok(text.includes('"a", /* x\n y */'));
  });

  it("refuses what it cannot edit without guessing", () => {
    assert.throws(() => withEntries('{ "instructions": "CLAUDE.md" }'), /"instructions" is not an array/);
    assert.throws(() => withEntries('{ "instructions": [], "instructions": [] }'), /"instructions" appears more than once/);
    assert.throws(() => withEntries("[1]"), /not an object/);
    assert.throws(() => withEntries('{ "instructions": [ }'), /expected/);
  });
});

describe("claude-rules.mjs", () => {
  it("creates the config with $schema and the entries when there is none, with mode 0600 and no backup", () => {
    const dir = join(temp(), "opencode");
    const result = rules(dir);
    assert.equal(result.code, 0, result.output);
    const file = join(dir, "opencode.jsonc");
    assert.deepEqual(load(file), { $schema: "https://opencode.ai/config.json", instructions: [...ENTRIES] });
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(backups(dir), []);
  });

  it("writes into an existing config after one backup of it, keeping comments, mode and the user's entries", () => {
    const dir = temp();
    const original = `{\n  // mine\n  "$schema": "https://opencode.ai/config.json",\n  "instructions": ["CONTRIBUTING.md"],\n  "shell": "/bin/bash"\n}\n`;
    const file = write(dir, original);
    const result = rules(dir);
    assert.equal(result.code, 0, result.output);
    assert.deepEqual(load(file).instructions, ["CONTRIBUTING.md", ...ENTRIES]);
    assert.ok(readFileSync(file, "utf8").includes("// mine"));
    assert.equal(backups(dir).length, 1);
    assert.equal(readFileSync(join(dir, backups(dir)[0]), "utf8"), original);
    assert.match(result.output, /^ok wrote /m);
  });

  it("is idempotent: a second run says nothing to change and writes nothing", () => {
    const dir = temp();
    const file = write(dir, '{\n  "$schema": "https://opencode.ai/config.json"\n}\n');
    assert.equal(rules(dir).code, 0);
    const written = readFileSync(file, "utf8");
    const again = rules(dir);
    assert.equal(again.code, 0, again.output);
    assert.match(again.output, /^ok nothing to change in /m);
    assert.equal(readFileSync(file, "utf8"), written);
    assert.equal(backups(dir).length, 1);
  });

  it("--dry-run lists what would be added and writes nothing, and --check writes nothing either", () => {
    const dir = temp();
    const original = '{\n  "shell": "/bin/bash"\n}\n';
    const file = write(dir, original);
    const dry = rules(dir, "--dry-run");
    assert.equal(dry.code, 0);
    assert.match(dry.output, /adds to "instructions": CLAUDE\.md, \.claude\/CLAUDE\.md, CLAUDE\.local\.md, \.claude\/rules\/\*\*\/\*\.md, ~\/\.claude\/CLAUDE\.md, ~\/\.claude\/rules\/\*\*\/\*\.md/);
    assert.match(dry.output, /--dry-run: nothing was written/);
    rules(dir, "--check");
    assert.equal(readFileSync(file, "utf8"), original);
    assert.deepEqual(backups(dir), []);
  });

  it("--dry-run on a missing config does not create it", () => {
    const dir = join(temp(), "opencode");
    assert.match(rules(dir, "--dry-run").output, /a new file with "instructions"/);
    assert.ok(!existsSync(dir));
  });

  it("--check fails with one warn per missing entry, then passes after the write", () => {
    const dir = temp();
    write(dir, `{\n  "instructions": ["CLAUDE.md"]\n}\n`);
    const before = rules(dir, "--check");
    assert.equal(before.code, 1);
    assert.match(before.output, /^ok "instructions" lists CLAUDE\.md$/m);
    assert.equal(before.output.split("\n").filter((line) => line.startsWith("warn ")).length, ENTRIES.length - 1);
    assert.match(before.output, /^warn "instructions" does not list ~\/\.claude\/CLAUDE\.md, so OpenCode ignores your ~\/\.claude\/CLAUDE\.md/m);
    assert.equal(rules(dir).code, 0);
    const after = rules(dir, "--check");
    assert.equal(after.code, 0, after.output);
    assert.equal(after.output.split("\n").filter((line) => line.startsWith("ok ")).length, ENTRIES.length);
  });

  it("--check on a missing config warns that it does not exist", () => {
    const result = rules(join(temp(), "opencode"), "--check");
    assert.equal(result.code, 1);
    assert.match(result.output, /^warn .*opencode\.jsonc does not exist$/m);
  });

  it("names the Claude Code files of the home it will load, and says when there are none", () => {
    const dir = temp();
    const config = join(dir, "config");
    const home = join(dir, "home");
    write(config, "{}\n");
    assert.match(run(["--config-dir", config, "--check"], { home }).output, /^info .*has no CLAUDE\.md or rules yet/m);
    mkdirSync(join(home, ".claude", "rules", "sub"), { recursive: true });
    writeFileSync(join(home, ".claude", "CLAUDE.md"), "- verify\n");
    writeFileSync(join(home, ".claude", "rules", "a.md"), "- a\n");
    writeFileSync(join(home, ".claude", "rules", "sub", "b.md"), "- b\n");
    writeFileSync(join(home, ".claude", "rules", "notes.txt"), "not a rule\n");
    mkdirSync(join(home, ".claude", "rules", "dir.md"));
    symlinkSync(join(home, "gone.md"), join(home, ".claude", "rules", "0-dangling.md"));
    const info = run(["--config-dir", config, "--check"], { home }).output.split("\n").find((line) => line.startsWith("info OpenCode loads from"));
    assert.ok(info.includes(join(home, ".claude", "CLAUDE.md")) && info.includes(join(home, ".claude", "rules", "a.md")) && info.includes(join(home, ".claude", "rules", "sub", "b.md")));
    assert.ok(!info.includes("notes.txt") && !info.includes("dir.md") && !info.includes("dangling"));
  });

  it("uses opencode.json when it is the only config, and notes the other file when both set instructions", () => {
    const dir = temp();
    const only = write(dir, "{}\n", "opencode.json");
    assert.equal(rules(dir).code, 0);
    assert.deepEqual(load(only).instructions, [...ENTRIES]);
    assert.ok(!existsSync(join(dir, "opencode.jsonc")));
    const both = temp();
    write(both, "{}\n");
    write(both, '{ "instructions": ["x"] }\n', "opencode.json");
    assert.match(rules(both, "--check").output, /^info .*opencode\.json also sets "instructions"; OpenCode combines both files/m);
  });

  it("writes through a symlinked config and keeps the link", () => {
    const dir = temp();
    const real = write(join(dir, "dotfiles"), '{ "model": "a/b" }\n');
    const config = join(dir, "opencode");
    mkdirSync(config);
    symlinkSync(real, join(config, "opencode.jsonc"));
    assert.equal(rules(config).code, 0);
    assert.ok(lstatSync(join(config, "opencode.jsonc")).isSymbolicLink());
    assert.deepEqual(load(real).instructions, [...ENTRIES]);
  });

  it("changes nothing and exits 1 when the config cannot be edited without guessing", () => {
    for (const [original, message] of [
      ['{ "instructions": "CLAUDE.md" }\n', /"instructions" is not an array; nothing was changed/],
      ['{ "instructions": [], "instructions": [] }\n', /"instructions" appears more than once; nothing was changed/],
      ['{ "instructions": [ \n', /is not valid JSON or JSONC: .* at line \d+, column \d+; nothing was changed/],
    ]) {
      const dir = temp();
      const file = write(dir, original);
      const result = rules(dir);
      assert.equal(result.code, 1, original);
      assert.match(result.output, message);
      assert.equal(readFileSync(file, "utf8"), original);
      assert.deepEqual(backups(dir), []);
    }
  });

  it("reports an invalid config in --check as a failure too", () => {
    const dir = temp();
    write(dir, "{ nope }");
    const result = rules(dir, "--check");
    assert.equal(result.code, 1);
    assert.match(result.output, /^fail .*is not valid JSON or JSONC/m);
  });

  it("--check fails on an instructions list that is not an array, and warns about a second config it cannot read", () => {
    const dir = temp();
    write(dir, '{ "instructions": "CLAUDE.md" }\n');
    const bad = rules(dir, "--check");
    assert.equal(bad.code, 1);
    assert.match(bad.output, /^fail "instructions" in .*opencode\.jsonc is not an array$/m);
    const both = temp();
    write(both, "{}\n");
    write(both, "{ nope }", "opencode.json");
    assert.match(rules(both, "--check").output, /^warn .*opencode\.json is not valid JSON or JSONC: /m);
  });

  it("refuses unknown flags and --check with --dry-run, with exit 2", () => {
    assert.equal(rules(temp(), "--apply").code, 2);
    assert.equal(run(["--config-dir"]).code, 2);
    const both = rules(temp(), "--check", "--dry-run");
    assert.equal(both.code, 2);
    assert.match(both.output, /cannot be used together/);
  });

  it("defaults to $XDG_CONFIG_HOME/opencode, else ~/.config/opencode", () => {
    const base = temp();
    const xdg = join(base, "xdg");
    assert.equal(run([], { env: { XDG_CONFIG_HOME: xdg }, home: join(base, "home") }).code, 0);
    assert.deepEqual(load(join(xdg, "opencode", "opencode.jsonc")).instructions, [...ENTRIES]);
    assert.equal(run([], { env: {}, home: join(base, "home") }).code, 0);
    assert.deepEqual(load(join(base, "home", ".config", "opencode", "opencode.jsonc")).instructions, [...ENTRIES]);
  });

  it("works as a command: prints the report and sets the exit code", () => {
    const dir = temp();
    write(dir, "{}\n");
    const home = join(dir, "home");
    const first = spawnSync(process.execPath, [SCRIPT, "--config-dir", dir], { encoding: "utf8", env: { ...process.env, HOME: home } });
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /^ok wrote /m);
    const check = spawnSync(process.execPath, [SCRIPT, "--config-dir", dir, "--check"], { encoding: "utf8", env: { ...process.env, HOME: home } });
    assert.equal(check.status, 0, check.stdout);
    const bad = spawnSync(process.execPath, [SCRIPT, "--nope"], { encoding: "utf8" });
    assert.equal(bad.status, 2);
  });
});

describe("the skill package", () => {
  const skill = readFileSync(join(SKILL, "SKILL.md"), "utf8");

  it("is named like its folder, is listed for OpenCode, and describes itself", () => {
    assert.match(skill, /^---\nname: opencode-claude-rules\ndescription: ".+"\n---\n/s);
    assert.ok(OPENCODE_SKILLS.includes("opencode-claude-rules"));
  });

  it("names every entry the script writes, and the commands that run it", () => {
    for (const entry of ENTRIES) assert.ok(skill.includes(`\`${entry}\``), entry);
    for (const flag of ["--check", "--dry-run", "--config-dir"]) assert.ok(skill.includes(flag), flag);
    assert.ok(skill.includes('node "${CLAUDE_SKILL_DIR}/scripts/claude-rules.mjs"'));
  });
});
