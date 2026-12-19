// Checks of the skill package itself: the permission line, the command form SKILL.md teaches, and that the bundled program needs nothing outside node. Node stdlib only.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPTS = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const skillText = readFileSync(join(SCRIPTS, "..", "SKILL.md"), "utf8");
const [, frontmatter, body] = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(skillText) ?? [];

describe("SKILL.md", () => {
  it("lets diff-target run without a permission prompt, by its own directory", () => {
    assert.match(frontmatter, /^allowed-tools: Bash\(node \$\{CLAUDE_SKILL_DIR\}\/scripts\/diff-target\.mjs \*\)$/m);
  });

  it("teaches the four targets as plain commands whose only variable is CLAUDE_SKILL_DIR", () => {
    const commandLines = body.split("\n").filter((line) => /^ {4}\S/.test(line));
    for (const mode of ["uncommitted", "commit <sha>", "pr <number>", "ref <ref>"]) {
      assert.ok(commandLines.includes(`    node \${CLAUDE_SKILL_DIR}/scripts/diff-target.mjs ${mode}`), mode);
    }
    for (const line of commandLines) assert.equal(line.replace(/\$\{CLAUDE_SKILL_DIR\}/g, "").includes("$"), false, `no other variable in: ${line}`);
  });

  it("teaches snapshot, patch, verify and expect in the review checkout, in the form the program parses", () => {
    const commandLines = body.split("\n").filter((line) => /^ {4}\S/.test(line));
    for (const action of ["snapshot <target>", "patch <target>", "verify sha256:<digest> <target>", "expect sha256:<digest> <edits file> <target>"]) {
      assert.ok(commandLines.includes(`    node \${CLAUDE_SKILL_DIR}/scripts/diff-target.mjs -C <review checkout> ${action}`), action);
    }
    const usage = readFileSync(join(SCRIPTS, "diff-target.mjs"), "utf8");
    for (const form of ["[-C <dir>] [snapshot | patch] <target>", "[-C <dir>] verify sha256:<hex>|expected:<hex> <target>", "[-C <dir>] expect sha256:<hex> <edits.json> <target>"]) {
      assert.ok(usage.includes(form), form);
    }
  });

  it("teaches a start-reviewer command that the program accepts: the reviewer's sections only, the plan's files, the patch last", () => {
    const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
    const dir = mkdtempSync(join(tmpdir(), "skill-start-reviewer-"));
    try {
      const repo = join(dir, "repo");
      const plan = join(dir, "plan");
      mkdirSync(repo);
      mkdirSync(plan);
      git(repo, "init", "-q");
      writeFileSync(join(repo, "f.txt"), "old\n");
      git(repo, "add", ".");
      git(repo, "commit", "-q", "-m", "first");
      writeFileSync(join(repo, "f.txt"), "new\n");
      writeFileSync(join(plan, "00-request.md"), "REQUEST TEXT\n");
      writeFileSync(join(plan, "01-research.md"), "RESEARCH TEXT\n");
      const lines = body.split("\n");
      const at = lines.findIndex((line) => /^ {4}node \$\{CLAUDE_SKILL_DIR\}\/scripts\/start-reviewer\.mjs /.test(line));
      assert.ok(at >= 0, "the command is in SKILL.md");
      assert.equal(lines[at + 2], "    EOF", "the text part is a heredoc");
      const command = lines[at]
        .trim()
        .replace(/ <<'EOF'$/, "")
        .replaceAll("${CLAUDE_SKILL_DIR}", dirname(SCRIPTS))
        .replace("<n>", "1")
        .replace("<reviewer>", "stub/m#high")
        .replaceAll("<plan folder>", plan)
        .replace("<review checkout>", repo)
        .replace("<target>", "uncommitted");
      const out = join(dir, "brief.md");
      const run = spawnSync("sh", ["-c", `${command} --dry-run ${out} <<'EOF'\nIndependent review pass: review the current diff.\nEOF`], { encoding: "utf8" });
      assert.equal(run.status, 0, run.stderr);
      const brief = readFileSync(out, "utf8");
      const order = [
        "Independent review pass: review the current diff.",
        "## Each pass",
        "### Part C: changed behavior",
        "### Part A: every changed hunk",
        "### Part B: every new class",
        "### What the reviewer returns",
        "### The reviewer's tables",
        "## Web lookup",
        "## The plan's request (00-request.md)\n\nREQUEST TEXT",
        "## The plan's research (01-research.md)\n\nRESEARCH TEXT",
        "## Patch\n\ndiff --git a/f.txt b/f.txt",
      ].map((part) => brief.indexOf(part));
      assert.ok(order.every((index) => index >= 0), `every part is in the brief: ${order}`);
      assert.deepEqual(order, [...order].sort((a, b) => a - b), "in the order of the command, the patch last");
      assert.ok(brief.endsWith("-old\n+new\n"), "the patch ends the brief");
      for (const reviewerText of ["| test (file:line) | hunk labels | reachability | contract evidence | realistic change that fails it (file:line) | verdict | action |", "Useful tests:", "No test rows.", "No added or changed tests.", "Passing hunks:", "Passing classes/files:", "`guaranteed by construction`"]) {
        assert.ok(brief.includes(reviewerText), `the brief holds the test rule: ${reviewerText}`);
      }
      for (const mainAgentOnly of ["relay the reviewer's report", "Do not stage or commit", "Wait for the reviewer's final result", "expect sha256", "Reject grouped, missing, duplicate, out-of-inventory or misplaced entries", "The script prints no declaration labels", "Validate a nested or companion row separately", "require every eligible test (see Part A) to have a row", "| test (file:line) | hunk labels | reachability | contract evidence | action |", "| test (file:line) | hunk labels | realistic change that fails it (file:line) | verdict | action |"]) {
        assert.ok(!brief.includes(mainAgentOnly), `the brief holds no instruction meant for the main agent: ${mainAgentOnly}`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("says what the exit codes and the printed fields mean", () => {
    assert.match(body, /Exit 3 means/);
    assert.match(body, /exit 4 a mismatch/);
    assert.match(body, /5 when some are refused/);
    for (const field of ["on current branch", "worktree", "special", "requirement", "local changes", "expected:"]) assert.ok(body.includes(`\`${field}`), field);
  });
});

describe("the bundled program", () => {
  it("imports only node built-ins", () => {
    const source = readFileSync(join(SCRIPTS, "diff-target.mjs"), "utf8");
    const imports = [...source.matchAll(/(?:^|\n)\s*(?:import\s[^"']*from\s*|await import\()\s*["']([^"']+)["']/g)].map((m) => m[1]);
    assert.ok(imports.length > 0, "it has imports");
    for (const spec of imports) assert.ok(spec.startsWith("node:"), `imports ${spec}`);
  });
});
