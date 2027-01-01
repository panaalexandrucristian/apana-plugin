// Runs the real setup.mjs, copied into a throw-away tree shaped like the plugin cache (with spaces in the path), against fake sibling
// scripts. The fakes log every call and answer from a JSON file, so no test reaches the real user config, rc file, OpenCode service
// or scheduler. HOME, XDG_* and ZDOTDIR point into the temporary folder, and a fake `claude` first on PATH stands in for the plugin update.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { PLUGIN_COMMANDS, STEPS } from "../setup.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SETUP = join(HERE, "..", "setup.mjs");
const SKILL_DIR = join(HERE, "..", "..");
const NAMES = STEPS.map((step) => step.name);
const [PLUGIN, SHELL, MASK, RULES, SYNC, AUTO, MEM, PROMPT, RUST] = NAMES;

const FAKE_NODE = `import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const name = basename(dirname(dirname(fileURLToPath(import.meta.url))));
const args = process.argv.slice(2);
const dir = process.env.FAKE_DIR;
appendFileSync(join(dir, "calls.log"), [name, args.join(" "), process.cwd()].join("\\t") + "\\n");
const cfg = JSON.parse(readFileSync(join(dir, name + ".json"), "utf8"));
const fixed = existsSync(join(dir, name + ".fixed"));
const dry = args.includes("--dry-run");
const kind = args.includes("--check") || (name === "install-opencode-auto" && dry) ? "check" : dry ? "preview" : "update";
if (kind === "update") writeFileSync(join(dir, name + ".fixed"), "1");
const r = (kind === "check" && fixed && cfg.checkAfter) || cfg[kind];
process.stdout.write(r.o ?? "");
process.stderr.write(r.e ?? "");
process.exit(r.s ?? 0);
`;

const FAKE_PY = `import json, os, sys
name = os.path.basename(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
args = sys.argv[1:]
d = os.environ["FAKE_DIR"]
with open(os.path.join(d, "calls.log"), "a") as f:
    f.write("\\t".join([name, " ".join(args), os.getcwd()]) + "\\n")
cfg = json.load(open(os.path.join(d, name + ".json")))
fixed = os.path.exists(os.path.join(d, name + ".fixed"))
dry = "--dry-run" in args
kind = "check" if ("--check" in args or (name == "install-opencode-auto" and dry)) else ("preview" if dry else "update")
if kind == "update":
    open(os.path.join(d, name + ".fixed"), "w").write("1")
r = (kind == "check" and fixed and cfg.get("checkAfter")) or cfg[kind]
sys.stdout.write(r.get("o", ""))
sys.stderr.write(r.get("e", ""))
sys.exit(r.get("s", 0))
`;

/** Logs each call as "claude"; answers from claude.json (keyed by the arguments) and, for the plugin update, may write the install record. */
const FAKE_CLAUDE = `#!/usr/bin/env node
const { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const args = process.argv.slice(2).join(" ");
const dir = process.env.FAKE_DIR;
appendFileSync(join(dir, "calls.log"), ["claude", args, process.cwd()].join("\\t") + "\\n");
const cfg = existsSync(join(dir, "claude.json")) ? JSON.parse(readFileSync(join(dir, "claude.json"), "utf8")) : {};
const r = cfg[args] ?? {};
if (r.installed) {
  const file = join(process.env.HOME, ".claude", "plugins", "installed_plugins.json");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(r.installed));
}
process.stdout.write(r.o ?? "");
process.stderr.write(r.e ?? "");
process.exit(r.s ?? 0);
`;
const MARKET = PLUGIN_COMMANDS[0].join(" ");
const UPDATE = PLUGIN_COMMANDS[1].join(" ");
const record = (path, version) => ({ version: 2, plugins: { "apana@apana-private": [{ scope: "user", installPath: path, version }] } });

/** A folder holding only the fake `claude`, to put first on PATH. */
function fakeClaude(root) {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "claude"), FAKE_CLAUDE);
  chmodSync(join(bin, "claude"), 0o755);
  return bin;
}

const roots = [];
after(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })));

const OK = { s: 0, o: "ok fine\n" };
const DRIFT = { s: 1, o: "warn something differs\n" };
const AUTO_CLEAN = { s: 0, o: "ok /x/link -> /y: unchanged\nok /rc: PATH block already there\n" };

function defaults() {
  return Object.fromEntries(NAMES.map((name) => [name, {
    check: name === AUTO ? AUTO_CLEAN : OK, checkAfter: name === AUTO ? AUTO_CLEAN : OK, update: { s: 0, o: "ok updated\n" }, preview: { s: 0, o: "info would write\n" },
  }]));
}

/** A plugin-cache copy of version `version` under `home`: the real setup.mjs and fake siblings. */
function cacheCopy(home, version) {
  const skills = join(home, ".claude", "plugins", "cache", "apana-private", "apana", version, "skills");
  mkdirSync(join(skills, "opencode-setup", "scripts"), { recursive: true });
  copyFileSync(SETUP, join(skills, "opencode-setup", "scripts", "setup.mjs"));
  for (const step of STEPS) {
    mkdirSync(join(skills, step.name, "scripts"), { recursive: true });
    writeFileSync(join(skills, step.name, "scripts", step.file), step.file.endsWith(".py") ? FAKE_PY : FAKE_NODE);
  }
  return skills;
}

/** A tree like the plugin cache, with a space in two folder names, the real setup.mjs and fake siblings. */
function tree(overrides = {}, claude = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "setup test ")));
  roots.push(root);
  const home = join(root, "home dir");
  const skills = cacheCopy(home, "9.9.9");
  const cwd = join(root, "caller cwd");
  const fake = join(root, "fake state");
  for (const folder of [cwd, fake, join(home, ".config"), join(home, ".local", "state")]) mkdirSync(folder, { recursive: true });
  const config = defaults();
  for (const [name, patch] of Object.entries(overrides)) Object.assign(config[name], patch);
  for (const step of STEPS) writeFileSync(join(fake, `${step.name}.json`), JSON.stringify(config[step.name]));
  writeFileSync(join(fake, "claude.json"), JSON.stringify(claude));
  const env = {
    PATH: `${fakeClaude(root)}:${process.env.PATH}`, HOME: home, XDG_CONFIG_HOME: join(home, ".config"),
    XDG_STATE_HOME: join(home, ".local", "state"), ZDOTDIR: home, FAKE_DIR: fake,
  };
  const calls = () => (existsSync(join(fake, "calls.log")) ? readFileSync(join(fake, "calls.log"), "utf8").trim().split("\n").map((line) => line.split("\t")) : []);
  const go = (...args) => {
    const result = spawnSync(process.execPath, [join(skills, "opencode-setup", "scripts", "setup.mjs"), ...args], { cwd, env, encoding: "utf8" });
    const steps = calls().filter(([name]) => name !== "claude");
    return {
      code: result.status, out: result.stdout, err: result.stderr, calls: steps.map(([name, a]) => `${name} ${a}`.trim()), cwds: steps.map((c) => c[2]),
      claude: calls().filter(([name]) => name === "claude").map(([, a, dir]) => ({ args: a, cwd: dir })), all: calls().map(([name]) => name),
    };
  };
  return { go, cwd, skills, fake, home, env, root };
}

const summary = (out) => out.split("\n").filter((line) => /^(ok|needs update|failed|not run)\s/.test(line));

describe("check", () => {
  it("visits all nine skills in order with the right arguments and exits 0 when all are ok", () => {
    const { go, cwd } = tree();
    const r = go("--check");
    assert.equal(r.code, 0, r.out + r.err);
    assert.deepEqual(r.calls, [`${PLUGIN} --check`, `${SHELL} --check`, `${MASK} --check`, `${RULES} --check`, `${SYNC} --check`, `${AUTO} --dry-run`, `${MEM} --check`, `${PROMPT} --check`, `${RUST} --check`]);
    assert.deepEqual(summary(r.out).map((line) => line.split(/\s+/)), NAMES.map((name) => ["ok", name]));
    assert.ok(r.cwds.every((c) => c === cwd), "children run in the caller's cwd");
  });

  it("visits all nine when some are not ok and exits 1", () => {
    const { go } = tree({
      [PLUGIN]: { check: { s: 1, o: "Apana is not active in this directory.\n" } },
      [SHELL]: { check: { s: 1, o: "fail invalid JSONC in opencode.jsonc\n" } },
      [MASK]: { check: { s: 2, o: "" } },
      [SYNC]: { check: DRIFT },
      [AUTO]: { check: { s: 0, o: "ok /rc: would add the PATH block\n" } },
    });
    const r = go("--check");
    assert.equal(r.code, 1);
    assert.equal(r.calls.length, NAMES.length);
    assert.deepEqual(summary(r.out).map((line) => line.replace(/\s+/g, " ")), [
      `needs update ${PLUGIN}`, `failed ${SHELL}`, `failed ${MASK}`, `ok ${RULES}`, `needs update ${SYNC}`, `needs update ${AUTO}`, `ok ${MEM}`, `ok ${PROMPT}`, `ok ${RUST}`,
    ]);
    assert.match(r.out, /Apana is not active/);
    assert.match(r.out, /fail invalid JSONC/);
  });

  it("tells a fail line on exit 1 from drift, and treats only the shell guard's non-executable bash as repairable", () => {
    const shellFail = 'fail "shell" is /x/bash, which is not an executable bash\n';
    const cases = [
      [{ [SHELL]: { check: { s: 1, o: shellFail } } }, SHELL, "needs update"],
      [{ [SHELL]: { check: { s: 1, o: `${shellFail}fail ${"opencode.jsonc"} is not valid\n` } } }, SHELL, "failed"],
      [{ [MASK]: { check: { s: 1, o: shellFail } } }, MASK, "failed"],
      [{ [RULES]: { check: { s: 1, o: "fail \"instructions\" is not an array\n" } } }, RULES, "failed"],
      [{ [SYNC]: { check: { s: 1, o: "fail no systemd\n" } } }, SYNC, "failed"],
      [{ [SYNC]: { check: { s: 1, o: "warn job missing\n" } } }, SYNC, "needs update"],
      [{ [RULES]: { check: { s: 1, o: "", e: "Traceback or crash\n" } } }, RULES, "failed"],
      [{ [PLUGIN]: { check: { s: 2, e: "apana: boom\n" } } }, PLUGIN, "failed"],
    ];
    for (const [overrides, name, expected] of cases) {
      const r = tree(overrides).go("--check");
      assert.equal(summary(r.out).find((line) => line.endsWith(name)).replace(/\s+/g, " "), `${expected} ${name}`, JSON.stringify(overrides));
    }
  });

  it("reports a missing script as failed", () => {
    const t = tree();
    rmSync(join(t.skills, RULES, "scripts", "claude-rules.mjs"));
    const r = t.go("--check");
    assert.equal(r.code, 1);
    assert.match(r.out, new RegExp(`failed\\s+${RULES}`));
    assert.match(r.out, /does not exist/);
  });

  it("classifies the install-opencode-auto probe only by anchored change lines", () => {
    for (const line of [
      "ok /a b/plugins/apana-auto -> /src: would be new", "ok /a/plugins/apana-auto -> /src: would be updated", "ok /a/opencode-auto: would be updated",
      "ok /a/enabled: would be new", "ok /home/.zshrc: would add the PATH block", "ok /home/.zshrc: would update the PATH block",
    ]) {
      const r = tree({ [AUTO]: { check: { s: 0, o: `${line}\n` } } }).go("--check");
      assert.equal(summary(r.out).find((l) => l.endsWith(AUTO)).replace(/\s+/g, " "), `needs update ${AUTO}`, line);
    }
    const clean = tree({ [AUTO]: { check: { s: 0, o: "ok /would be new/link -> /src: unchanged\ninfo opencode would be new\nwarn no handoff would happen\n" } } }).go("--check");
    assert.match(summary(clean.out).find((l) => l.endsWith(AUTO)), /^ok\s/);
    const failing = tree({ [AUTO]: { check: { s: 1, o: "warn /rc is not a regular file\n" } } }).go("--check");
    assert.match(summary(failing.out).find((l) => l.endsWith(AUTO)), /^failed\s/);
    const fatal = tree({ [AUTO]: { check: { s: 2, o: "fail missing assets\n" } } }).go("--check");
    assert.match(summary(fatal.out).find((l) => l.endsWith(AUTO)), /^failed\s/);
  });
});

describe("update", () => {
  it("runs no writer when every skill is current", () => {
    const r = tree().go();
    assert.equal(r.code, 0, r.out);
    assert.equal(r.calls.length, NAMES.length);
    assert.ok(r.calls.every((call) => /--check|--dry-run/.test(call) && !call.includes("--migrate")));
    assert.equal(summary(r.out).filter((l) => /unchanged/.test(l)).length, NAMES.length);
  });

  it("previews and applies the Rust read step using its own script", () => {
    const fixture = tree({ [RUST]: { check: DRIFT, checkAfter: { s: 0 } } });
    const preview = fixture.go("--dry-run");
    assert.equal(preview.code, 0, preview.out);
    assert.deepEqual(preview.calls.slice(-2), [`${RUST} --check`, `${RUST} --dry-run`]);
    const update = fixture.go();
    assert.equal(update.code, 0, update.out);
    assert.deepEqual(update.calls.slice(-3), [`${RUST} --check`, RUST, `${RUST} --check`]);
  });

  it("previews and applies the build prompt step before Rust read", () => {
    const fixture = tree({ [PROMPT]: { check: DRIFT, checkAfter: OK } });
    const preview = fixture.go("--dry-run");
    assert.equal(preview.code, 0, preview.out);
    assert.deepEqual(preview.calls.slice(-3), [`${PROMPT} --check`, `${PROMPT} --dry-run`, `${RUST} --check`]);
    const update = fixture.go();
    assert.equal(update.code, 0, update.out);
    assert.deepEqual(update.calls.slice(-4), [`${PROMPT} --check`, PROMPT, `${PROMPT} --check`, `${RUST} --check`]);
  });

  it("runs the writer only for skills that need it, in order, then checks again and reports before and after", () => {
    const { go } = tree({
      [PLUGIN]: { check: { s: 1, o: "Apana is not active in this directory.\n" } },
      [SYNC]: { check: DRIFT },
      [AUTO]: { check: { s: 0, o: "ok /rc: would update the PATH block\n" } },
      [MEM]: { check: DRIFT },
    });
    const r = go();
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(r.calls, [
      `${PLUGIN} --check`, `${PLUGIN} --migrate`, `${PLUGIN} --check`,
      `${SHELL} --check`, `${MASK} --check`, `${RULES} --check`,
      `${SYNC} --check`, `${SYNC}`, `${SYNC} --check`,
      `${AUTO} --dry-run`, `${AUTO}`, `${AUTO} --dry-run`,
      `${MEM} --check`, `${MEM}`, `${MEM} --check`,
      `${PROMPT} --check`, `${RUST} --check`,
    ]);
    assert.match(r.out, new RegExp(`${PLUGIN}: before=needs update, after=ok`));
    assert.match(r.out, new RegExp(`${AUTO}: before=needs update, after=ok`));
    assert.match(r.out, new RegExp(`${MEM}: before=needs update, after=ok`));
    assert.match(r.out, new RegExp(`${SHELL}: up to date, unchanged`));
  });

  it("stops at a failed check without running its writer or the later skills", () => {
    const r = tree({ [SHELL]: { check: { s: 1, o: "fail invalid JSONC in opencode.jsonc\n" } } }).go();
    assert.equal(r.code, 1);
    assert.deepEqual(r.calls, [`${PLUGIN} --check`, `${SHELL} --check`]);
    assert.match(r.out, new RegExp(`failed\\s+${SHELL}`));
    for (const name of [MASK, RULES, SYNC, AUTO, MEM]) assert.match(r.out, new RegExp(`not run\\s+${name}`));
  });

  it("repairs the shell guard's non-executable bash through its writer", () => {
    const r = tree({ [SHELL]: { check: { s: 1, o: 'fail "shell" is /x/bash, which is not an executable bash\n' }, checkAfter: OK } }).go();
    assert.equal(r.code, 0, r.out);
    assert.ok(r.calls.includes(`${SHELL}`));
  });

  it("stops at a failing writer, skips the check after it and keeps its diagnostics", () => {
    const r = tree({ [MASK]: { check: DRIFT, update: { s: 1, o: "fail plugins/opencode-tool-mask exists and is not a link\n" } } }).go();
    assert.equal(r.code, 1);
    assert.deepEqual(r.calls, [`${PLUGIN} --check`, `${SHELL} --check`, `${MASK} --check`, `${MASK}`]);
    assert.match(r.out, /the check after it did not run/);
    assert.match(r.out, /exists and is not a link/);
    assert.match(r.out, new RegExp(`not run\\s+${RULES}`));
  });

  it("stops when the check after a successful writer is still not ok", () => {
    const r = tree({ [SYNC]: { check: DRIFT, checkAfter: { s: 1, o: "warn OpenCode's config does not list the folder in \"skills\"\n" } } }).go();
    assert.equal(r.code, 1);
    assert.deepEqual(r.calls.slice(-3), [`${SYNC} --check`, `${SYNC}`, `${SYNC} --check`]);
    assert.ok(!r.calls.some((call) => call.startsWith(AUTO)));
    assert.match(r.out, new RegExp(`${SYNC}: before=needs update, after=needs update`));
    assert.match(r.out, /does not list the folder/);
    assert.match(r.out, new RegExp(`not run\\s+${AUTO}`));
  });
});

describe("plugin update", () => {
  it("updates the plugin through claude, in the caller's cwd, before any step, and only when updating", () => {
    const t = tree();
    const r = t.go();
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(r.claude, [{ args: MARKET, cwd: t.cwd }, { args: UPDATE, cwd: t.cwd }]);
    assert.deepEqual(r.all.slice(0, 2), ["claude", "claude"]);
    assert.equal(r.calls.length, NAMES.length);
    assert.match(r.out.split("\n")[0], /^ok\s+apana plugin: updated; Claude Code records no install/);
    for (const mode of ["--check", "--dry-run"]) assert.deepEqual(tree().go(mode).claude, [], mode);
  });

  it("stops before every step when the plugin update fails, and shows claude's output", () => {
    for (const failing of [MARKET, UPDATE]) {
      const r = tree({}, { [failing]: { s: 1, e: "network down\n" } }).go();
      assert.equal(r.code, 1, failing);
      assert.deepEqual(r.calls, [], failing);
      assert.equal(r.claude.length, failing === MARKET ? 1 : 2);
      assert.match(r.out, /^failed\s+apana plugin: the plugin update failed, so no step ran$/m);
      for (const name of NAMES) assert.match(r.out, new RegExp(`not run\\s+${name}`));
      assert.match(r.out, /network down/);
    }
  });

  it("stops when claude is not on PATH", () => {
    const t = tree();
    const r = spawnSync(process.execPath, [join(t.skills, "opencode-setup", "scripts", "setup.mjs")], { cwd: t.cwd, env: { ...t.env, PATH: join(t.root, "empty") }, encoding: "utf8" });
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stdout, /apana plugin update \(claude plugin marketplace update apana-private\): could not run it/);
    assert.ok(!existsSync(join(t.fake, "calls.log")));
  });

  it("runs the steps from the copy the update installed, once, and passes on its exit code", () => {
    const t = tree();
    const next = cacheCopy(t.home, "9.9.10");
    writeFileSync(join(t.fake, "claude.json"), JSON.stringify({ [UPDATE]: { installed: record(dirname(next), "9.9.10") } }));
    mkdirSync(join(t.home, ".claude", "plugins"), { recursive: true });
    writeFileSync(join(t.home, ".claude", "plugins", "installed_plugins.json"), JSON.stringify(record(dirname(t.skills), "9.9.9")));
    rmSync(join(t.skills, RULES, "scripts", "claude-rules.mjs"));
    const r = t.go();
    assert.equal(r.code, 0, r.out);
    assert.equal(r.claude.length, 2, "the new copy does not update the plugin again");
    assert.match(r.out.split("\n")[0], /^ok\s+apana plugin: 9\.9\.9 -> 9\.9\.10; the steps run from .*9\.9\.10\/skills\/opencode-setup\/scripts\/setup\.mjs$/);
    assert.equal(summary(r.out).filter((l) => /unchanged/.test(l)).length, NAMES.length, "the old copy, which lacks a script, did not run the steps");

    rmSync(join(next, SHELL, "scripts", "shell-guard.mjs"));
    rmSync(join(t.fake, "calls.log"));
    const failing = t.go();
    assert.equal(failing.code, 1, failing.out);
    assert.match(failing.out, new RegExp(`failed\\s+${SHELL}`));
  });

  it("runs the steps itself when the update left this copy installed", () => {
    const t = tree();
    writeFileSync(join(t.fake, "claude.json"), JSON.stringify({ [UPDATE]: { installed: record(dirname(t.skills), "9.9.9") } }));
    mkdirSync(join(t.home, ".claude", "plugins"), { recursive: true });
    writeFileSync(join(t.home, ".claude", "plugins", "installed_plugins.json"), JSON.stringify(record(dirname(t.skills), "9.9.8")));
    const r = t.go();
    assert.equal(r.code, 0, r.out);
    assert.match(r.out.split("\n")[0], /^ok\s+apana plugin: 9\.9\.8 -> 9\.9\.9$/);
    assert.equal(r.calls.length, NAMES.length);
    assert.match(t.go().out.split("\n")[0], /^ok\s+apana plugin: 9\.9\.9, already the newest$/);
  });
});

describe("dry run", () => {
  it("previews only what the checks say needs an update, with the preview arguments, and writes nothing", () => {
    const { go, fake } = tree({
      [PLUGIN]: { check: { s: 1, o: "Apana is not active in this directory.\n" }, preview: { s: 0, o: "Would link /x\n" } },
      [SYNC]: { check: DRIFT },
      [AUTO]: { check: { s: 0, o: "ok /enabled: would be new\n" } },
      [MEM]: { check: DRIFT },
    });
    const r = go("--dry-run");
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(r.calls, [
      `${PLUGIN} --check`, `${PLUGIN} --migrate --dry-run`, `${SHELL} --check`, `${MASK} --check`, `${RULES} --check`,
      `${SYNC} --check`, `${SYNC} --dry-run`, `${AUTO} --dry-run`, `${MEM} --check`, `${MEM} --dry-run`,
      `${PROMPT} --check`, `${RUST} --check`,
    ]);
    assert.ok(!existsSync(join(fake, `${PLUGIN}.fixed`)) && !existsSync(join(fake, `${SYNC}.fixed`)) && !existsSync(join(fake, `${AUTO}.fixed`)));
    assert.match(r.out, /Would link \/x/);
    assert.match(r.out, /would be new/);
    assert.match(r.out, /nothing was written/);
  });

  it("reports a neutral preview line, since a preview can end with nothing to change while the check is not ok", () => {
    const r = tree({ [SHELL]: { check: DRIFT, preview: { s: 0, o: "ok nothing to change in opencode.jsonc, AGENTS.md and the link\n" } } }).go("--dry-run");
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, new RegExp(`needs update\\s+${SHELL}: preview completed \\(nothing written\\)`));
    assert.ok(!/would change/.test(r.out));
    assert.match(r.out, /nothing to change in opencode\.jsonc/);
  });

  it("stops at a failed check", () => {
    const r = tree({ [MASK]: { check: { s: 2 } } }).go("--dry-run");
    assert.equal(r.code, 1);
    assert.deepEqual(r.calls, [`${PLUGIN} --check`, `${SHELL} --check`, `${MASK} --check`]);
  });

  it("stops and exits 1 when a preview fails", () => {
    const r = tree({ [SHELL]: { check: DRIFT, preview: { s: 1, o: "fail opencode.jsonc is not valid\n" } } }).go("--dry-run");
    assert.equal(r.code, 1);
    assert.deepEqual(r.calls, [`${PLUGIN} --check`, `${SHELL} --check`, `${SHELL} --dry-run`]);
    assert.match(r.out, /the preview failed/);
    assert.match(r.out, new RegExp(`not run\\s+${MASK}`));
  });

  it("accepts the sync preview that exits 1 on warnings alone and shows the warnings", () => {
    const r = tree({ [SYNC]: { check: DRIFT, preview: { s: 1, o: "ok would write the job\nwarn OpenCode's config does not list the folder in \"skills\"\n" } } }).go("--dry-run");
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /does not list the folder/);
    const bad = tree({ [SYNC]: { check: DRIFT, preview: { s: 1, o: "fail no systemd\n" } } }).go("--dry-run");
    assert.equal(bad.code, 1);
  });
});

describe("arguments", () => {
  it("rejects unknown and conflicting arguments with exit 2 before running anything", () => {
    for (const args of [["--check", "--dry-run"], ["--bogus"], ["--update"], ["--check", "--check"], ["--only", "x"]]) {
      const { go, fake } = tree();
      const r = go(...args);
      assert.equal(r.code, 2, args.join(" "));
      assert.match(r.out, /usage: setup\.mjs/);
      assert.ok(!existsSync(join(fake, "calls.log")), `${args.join(" ")} ran a child`);
    }
  });
});

/** A checkout-shaped tree (not under plugins/cache) with fakes for skills 1-5 and the real install-opencode-auto, in a throw-away home. */
function realAutoTree() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "setup auto ")));
  roots.push(root);
  const repo = join(root, "repo");
  const skills = join(repo, "skills");
  const home = join(root, "home");
  const fake = join(root, "fake");
  for (const folder of [fake, join(home, ".config"), join(home, ".local", "state")]) mkdirSync(folder, { recursive: true });
  mkdirSync(join(skills, "opencode-setup", "scripts"), { recursive: true });
  copyFileSync(SETUP, join(skills, "opencode-setup", "scripts", "setup.mjs"));
  const config = defaults();
  for (const step of STEPS.slice(0, 5)) {
    mkdirSync(join(skills, step.name, "scripts"), { recursive: true });
    writeFileSync(join(skills, step.name, "scripts", step.file), step.file.endsWith(".py") ? FAKE_PY : FAKE_NODE);
    writeFileSync(join(fake, `${step.name}.json`), JSON.stringify(config[step.name]));
  }
  const realAuto = join(SKILL_DIR, "..", AUTO);
  for (const part of ["scripts/install.py", "assets/opencode-auto"]) {
    mkdirSync(dirname(join(skills, AUTO, part)), { recursive: true });
    copyFileSync(join(realAuto, part), join(skills, AUTO, part));
  }
  for (const part of ["opencode-auto/server.js", "opencode-auto/tui.js", "private/opencode-auto/server.mjs",
    "private/opencode-auto/cache.mjs", "private/opencode-auto/tui.mjs",
    "private/opencode/handoff.mjs", "private/opencode/window.mjs",
    "skills/compact-handoff/scripts/make_context.py", "skills/compact-handoff/scripts/resume_index.py"]) {
    mkdirSync(dirname(join(repo, part)), { recursive: true });
    writeFileSync(join(repo, part), "");
  }
  const env = {
    PATH: `${fakeClaude(root)}:${process.env.PATH}`, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), XDG_STATE_HOME: join(home, ".local", "state"),
    ZDOTDIR: home, FAKE_DIR: fake,
  };
  const install = () => spawnSync("python3", ["-I", join(skills, AUTO, "scripts", "install.py")], { cwd: root, env, encoding: "utf8" });
  const go = (...args) => spawnSync(process.execPath, [join(skills, "opencode-setup", "scripts", "setup.mjs"), ...args], { cwd: root, env, encoding: "utf8" });
  const link = join(home, ".config", "opencode", "plugins", "apana-auto");
  const conflict = () => { rmSync(link, { force: true }); mkdirSync(link, { recursive: true }); };
  return { go, install, conflict, home, launcher: join(home, ".config", "opencode", "opencode-auto", "opencode-auto") };
}

describe("install-opencode-auto through its real installer", () => {
  const status = (out) => summary(out).find((line) => line.includes(AUTO)).match(/^(ok|needs update|failed|not run)\s/)[1];

  it("is ok when installed and needs an update on a fresh home", () => {
    const current = realAutoTree();
    current.install();
    assert.equal(status(current.go("--check").stdout), "ok");
    assert.equal(status(realAutoTree().go("--check").stdout), "needs update");
  });

  it("fails, and runs no installer, when plugins/apana-auto is not a link, with or without another change to make", () => {
    const changeToo = realAutoTree();
    changeToo.conflict();
    const checked = changeToo.go("--check");
    assert.equal(status(checked.stdout), "failed", checked.stdout);
    assert.match(checked.stdout, /exists and is not a link/);
    const updated = changeToo.go();
    assert.equal(updated.status, 1, updated.stdout);
    assert.match(updated.stdout, new RegExp(`failed\\s+${AUTO}: the check failed; nothing was run for it`));
    assert.ok(!existsSync(changeToo.launcher), "the installer did not run");

    const conflictOnly = realAutoTree();
    conflictOnly.install();
    conflictOnly.conflict();
    assert.equal(status(conflictOnly.go("--check").stdout), "failed");
  });
});

describe("the skill itself", () => {
  it("finds the nine real scripts next to it, in setup order", () => {
    assert.deepEqual(NAMES, ["install-opencode-plugin", "opencode-shell-guard", "opencode-tool-mask", "opencode-claude-rules", "opencode-plugin-skills-sync", "install-opencode-auto", "opencode-claude-mem", "opencode-agent-prompt", "opencode-rust-read"]);
    for (const step of STEPS) assert.ok(existsSync(join(SKILL_DIR, "..", step.name, "scripts", step.file)), step.name);
  });

  it("gives the build and claude-mem extra time", () => {
    const source = readFileSync(join(SKILL_DIR, "..", MEM, "scripts", "claude-mem.mjs"), "utf8");
    const installer = Number(source.match(/const INSTALL_TIMEOUT_MS = (\d+) \* 60_000;/)[1]) * 60_000;
    assert.ok(STEPS.find((step) => step.name === MEM).timeoutMs > installer);
    assert.ok(STEPS.find((step) => step.name === RUST).timeoutMs > installer);
    assert.ok(STEPS.filter((step) => ![MEM, RUST].includes(step.name)).every((step) => step.timeoutMs === undefined));
  });

  it("has a SKILL.md with the name, the plugin update the script runs and the restart note", () => {
    const text = readFileSync(join(SKILL_DIR, "SKILL.md"), "utf8");
    assert.match(text, /^---\nname: opencode-setup\ndescription: "/);
    assert.ok(text.includes(PLUGIN_COMMANDS.map((args) => `claude ${args.join(" ")}`).join(" && ")));
    assert.ok(text.includes("APANA_SETUP_PLUGIN_UPDATED=1"));
    assert.match(text, /restart/i);
    assert.match(text, /Where it runs from decides where the links point/);
    assert.match(text, /never from a checkout or a worktree/);
    assert.ok(!text.includes("/Users/"));
  });
});
