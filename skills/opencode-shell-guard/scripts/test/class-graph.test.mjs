import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { declaresClass, registerClassGraph, symbolOf } from "../class-graph.mjs";
import { directArgs } from "../rules.mjs";
import { run } from "../shell-guard.mjs";

const strict = "rg -nw -g '*.kt' SampleClass";
const hasRg = spawnSync("rg", ["--version"]).status === 0;

function fixture(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "guard-graph-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, "project's root");
  const other = `${root}-other`;
  const child = join(root, "nested");
  const config = join(home, "opencode-shell-guard.json");
  for (const dir of [child, other]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(root, "SampleClass.kt"), "class SampleClass\nclass User(val item: SampleClass)\n");
  writeFileSync(join(child, "SampleClass.java"), "class SampleClass {}\n");
  // Keep the nested declaration out of the parent's graph, as in a separately ignored checkout.
  writeFileSync(join(root, ".ignore"), "nested/\n");
  return { home, root, other, child, config };
}

it("recognizes only complete, static whole-word Kotlin/Java shell searches", () => {
  for (const command of [
    strict, "rg --line-number --regexp='\\bSampleClass\\b' --type=java .",
    "rg -nweSampleClass -tkotlin ./", "rg -nw -g='*.kt' -- SampleClass",
    "rg -l '\\bSampleClass\\b' -g '*.{java,kt}'",
    "rg -w -g '*.'\\{kt,java\\} SampleClass",
  ]) assert.equal(symbolOf(directArgs(command))?.name, "SampleClass", command);
  for (const command of [
    "rg SampleClass -g '*.kt'", "rg -w SampleClass", "rg -w -F SampleClass -g '*.kt'",
    "rg -w SampleClass -g '*.kt' -t java", "rg -w SampleClass -g '*.kt' -g '*.xml'",
    "rg -w SampleClass -g '*.kts'", "rg -w SampleClass -g '*.kt' src",
    "rg -w SampleClass -g '*.kt' SampleClass.kt", "rg -w SampleClass -g '*.kt' -",
    "rg -w SampleClass -g '*.kt' --count", "rg '\\bSampleClass' -g '*.kt'",
    "rg -w 'SampleClass|Other' -g '*.kt'", "rg -w -e SampleClass -e Other -tjava",
    `${strict} | head`, `printf SampleClass | ${strict}`, `${strict} < input`,
    `${strict} && pwd`, `${strict}\npwd`, `(${strict})`, `command ${strict}`,
    "rg -w \"$NAME\" -g '*.kt'", "rg -w SampleClass -g *.kt",
    "rg -w -g '*.'{kt,java} SampleClass",
  ]) assert.equal(symbolOf(directArgs(command)), null, command);
});

it("enrolls canonical roots additively, with read-only check and dry run", (t) => {
  const { home, root, other, config } = fixture(t);
  const alias = join(home, "alias");
  symlinkSync(root, alias);
  const install = (...args) => run(["--config-dir", home, ...args]);
  writeFileSync(config, '{"classGraphRoots": [], "ownerField": {"value": true}}\n');
  const before = readFileSync(config, "utf8");
  assert.match(install("--dry-run", "--class-graph-root", alias).output, /enroll/);
  assert.match(install("--check", "--class-graph-root", alias).output, /not enrolled/);
  assert.equal(readFileSync(config, "utf8"), before);
  assert.equal(existsSync(join(home, "plugins")), false);
  assert.equal(install("--class-graph-root", alias, "--class-graph-root", root, "--class-graph-root", other).code, 0);
  const enrolled = readFileSync(config, "utf8");
  assert.deepEqual(JSON.parse(enrolled), { classGraphRoots: [root, other], ownerField: { value: true } });
  assert.match(install("--class-graph-root", alias).output, /nothing to change/);
  install();
  assert.equal(readFileSync(config, "utf8"), enrolled);
  assert.equal(install("--class-graph-root", ".").code, 1);
  assert.equal(readFileSync(config, "utf8"), enrolled);
  writeFileSync(config, '{"classGraphRoots": [true]}\n');
  assert.match(install("--class-graph-root", other).output, /nothing was changed/);
  assert.equal(readFileSync(config, "utf8"), '{"classGraphRoots": [true]}\n');
});

it("requires a declaration the graph CLI can resolve uniquely", { skip: !hasRg }, async (t) => {
  const { root, child } = fixture(t);
  assert.equal(await declaresClass(root, "SampleClass"), true);
  assert.equal(await declaresClass(root, "SampleClass", [".java"]), false);
  assert.equal(await declaresClass(child, "SampleClass"), true);
  assert.equal(await declaresClass(root, "UnknownClass"), false);
  writeFileSync(join(root, "Duplicate.java"), "class SampleClass {}\n");
  assert.equal(await declaresClass(root, "SampleClass"), false);
});

it("intersects session, workdir and full command; applies profile edits to both hooks", { skip: !hasRg }, async (t) => {
  const { home, root, other, child, config } = fixture(t);
  const shadow = join(child, "shadow");
  mkdirSync(shadow);
  writeFileSync(join(shadow, "SampleClass"), "text, not a source file\n");
  writeFileSync(join(shadow, "Local.kt"), "class Local(val sample: SampleClass)\n");
  const sessions = { root, other, child };
  const hooks = new Map();
  const hook = async (name, cb) => {
    hooks.set(name, cb);
    return { dispose: () => hooks.delete(name) };
  };
  const dispose = await registerClassGraph({
    session: { hook, get: async ({ sessionID }) => ({ location: { directory: sessions[sessionID] } }) },
    tool: { hook },
    permission: { hook },
  }, home, directArgs);
  t.after(dispose);
  const description = async (sessionID) => {
    const tools = { shell: { description: "Shell" }, grep: { description: "Native grep" } };
    await hooks.get("context")({ sessionID, tools });
    assert.equal(tools.grep.description, "Native grep");
    return tools.shell.description;
  };
  const attempt = async (sessionID, workdir, command, tool = "shell") => {
    const id = "shared-id";
    await hooks.get("execute.before")({ sessionID, id, tool, input: { workdir, command } });
    const event = { action: "shell", effect: "allow", sessionID, source: { type: "tool", id } };
    await hooks.get("evaluate")(event);
    await hooks.get("execute.after")({ sessionID, id, tool });
    return event;
  };
  assert.equal(await description("root"), "Shell");
  writeFileSync(config, JSON.stringify({ classGraphRoots: [join(home, "unavailable"), root] }));
  sessions.shadow = shadow;
  const childDescription = await description("shadow");
  assert.match(childDescription, /This guidance also applies in subdirectories/);
  const childCommand = /run `([^`]+)`/.exec(childDescription)[1].replace("ClassName", "SampleClass");
  const execute = (command, cwd) => spawnSync("/bin/bash", ["-c", command], {
    cwd, encoding: "utf8", env: { ...process.env, FIND_USAGES_CACHE_DIR: join(home, "graph-cache") },
  });
  const childGraph = execute(childCommand, shadow);
  assert.equal(childGraph.status, 0, childGraph.stderr);
  assert.match(childGraph.stdout, /User/);
  const localSearch = "rg -w -g '*.kt' SampleClass Local.kt";
  assert.equal((await attempt("shadow", undefined, localSearch)).effect, "allow");
  assert.match(execute(localSearch, shadow).stdout, /class Local/);
  assert.equal((await attempt("root", undefined, "rg -w -g '*.'{kt,java} SampleClass")).effect, "allow");
  assert.equal((await attempt("root", undefined, "rg -w -g '*.{kt,java}' SampleClass")).effect, "deny");
  assert.equal(await description("other"), "Shell");
  for (const sessionID of ["root", "other"]) {
    for (const workdir of [root, child]) {
      for (const command of [strict, `${strict} | head`]) {
        const expected = sessionID === "root" && workdir === root && command === strict ? "deny" : "allow";
        assert.equal((await attempt(sessionID, workdir, command)).effect, expected);
      }
    }
  }
  assert.equal((await attempt("child", undefined, strict)).effect, "allow");
  assert.equal((await attempt("child", "..", strict)).effect, "deny");
  assert.equal((await attempt("root", root, strict, "grep")).effect, "allow");
  const refused = await attempt("root", undefined, strict);
  assert.match(refused.message, /--up 2 --down 0/);
  const replacement = refused.message.split("\n")[1];
  const executed = execute(replacement, root);
  assert.equal(executed.status, 0, executed.stderr);
  assert.match(executed.stdout, /User/);

  await Promise.all(Object.keys(sessions).map((sessionID) =>
    hooks.get("execute.before")({ sessionID, id: "same", tool: "shell", input: { workdir: root, command: strict } })));
  for (const sessionID of ["other", "root", "child"]) {
    const event = { sessionID, action: "shell", effect: "allow", source: { id: "same", type: "tool" } };
    await hooks.get("evaluate")(event);
    assert.equal(event.effect, sessionID === "other" ? "allow" : "deny");
  }
  writeFileSync(config, JSON.stringify({ classGraphRoots: [root, child] }));
  assert.equal((await attempt("child", "..", strict)).effect, "allow");
  assert.equal((await attempt("child", undefined, "rg -w -t java SampleClass")).effect, "deny");
  writeFileSync(config, "{");
  assert.equal(await description("root"), "Shell");
  assert.equal((await attempt("root", undefined, strict)).effect, "allow");
});
