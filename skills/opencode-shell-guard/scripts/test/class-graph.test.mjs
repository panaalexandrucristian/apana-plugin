import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { declaresClass, registerClassGraph, symbolOf } from "../class-graph-hooks.mjs";
import { directArgs } from "../rules.mjs";

const strict = "rg -nw -g '*.kt' SampleClass";
const hasRg = spawnSync("rg", ["--version"]).status === 0;

function fixture(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "guard-graph-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, "project's root");
  const other = `${root}-other`;
  const child = join(root, "nested");
  for (const dir of [child, other]) mkdirSync(dir, { recursive: true });
  mkdirSync(join(root, ".git"));
  writeFileSync(join(root, "SampleClass.kt"), "class SampleClass\nclass User(val item: SampleClass)\n");
  writeFileSync(join(child, "SampleClass.java"), "class SampleClass {}\n");
  writeFileSync(join(other, "SampleClass.kt"), "class SampleClass\n");
  // Keep the nested declaration out of the parent's graph, as in a separately ignored checkout.
  writeFileSync(join(root, ".ignore"), "nested/\n");
  return { home, root, other, child };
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

it("requires a declaration the graph CLI can resolve uniquely", { skip: !hasRg }, async (t) => {
  const { root, child } = fixture(t);
  assert.equal(await declaresClass(root, "SampleClass"), true);
  assert.equal(await declaresClass(root, "SampleClass", [".java"]), false);
  assert.equal(await declaresClass(child, "SampleClass"), true);
  assert.equal(await declaresClass(root, "UnknownClass"), false);
  writeFileSync(join(root, "Duplicate.java"), "class SampleClass {}\n");
  assert.equal(await declaresClass(root, "SampleClass"), false);
});

it("discovers the session's checkout without a profile and guards only eligible commands at its root", { skip: !hasRg }, async (t) => {
  const { home, root, other, child } = fixture(t);
  const shadow = join(child, "shadow");
  const alias = join(home, "alias");
  symlinkSync(root, alias);
  mkdirSync(shadow);
  writeFileSync(join(shadow, "SampleClass"), "text, not a source file\n");
  writeFileSync(join(shadow, "Local.kt"), "class Local(val sample: SampleClass)\n");
  const sessions = { root, other, child, shadow, alias };
  const hooks = new Map();
  const hook = async (name, cb) => {
    hooks.set(name, cb);
    return { dispose: () => hooks.delete(name) };
  };
  const dispose = await registerClassGraph({
    session: { hook, get: async ({ sessionID }) => ({ location: { directory: sessions[sessionID] } }) },
    tool: { hook },
    permission: { hook },
  }, directArgs);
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
  assert.match(await description("root"), /For Kotlin\/Java class relationships/);
  assert.equal(await description("alias"), await description("root"));
  assert.equal(await description("missing"), "Shell");
  const childDescription = await description("shadow");
  const childCommand = /run `([^`]+)`/.exec(childDescription)[1].replace("ClassName", "SampleClass");
  assert.match(childCommand, /^\(cd /);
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
  assert.equal((await attempt("alias", undefined, strict)).effect, "deny");
  assert.equal((await attempt("other", undefined, strict)).effect, "allow");
  assert.equal((await attempt("root", root, strict, "grep")).effect, "allow");
  const refused = await attempt("root", undefined, strict);
  assert.match(refused.message, /--up 2 --down 0/);
  const replacement = refused.message.split("\n")[1];
  const executed = execute(replacement, root);
  assert.equal(executed.status, 0, executed.stderr);
  assert.match(executed.stdout, /User/);

  await Promise.all(["other", "root", "child"].map((sessionID) =>
    hooks.get("execute.before")({ sessionID, id: "same", tool: "shell", input: { workdir: root, command: strict } })));
  for (const sessionID of ["other", "root", "child"]) {
    const event = { sessionID, action: "shell", effect: "allow", source: { id: "same", type: "tool" } };
    await hooks.get("evaluate")(event);
    assert.equal(event.effect, sessionID === "other" ? "allow" : "deny");
  }
  // A nested checkout has its own root, even when .git is a file pointing elsewhere.
  writeFileSync(join(child, ".git"), `gitdir: ${join(root, ".git", "worktrees", "nested")}\n`);
  assert.doesNotMatch(await description("child"), /\(cd /);
  assert.equal((await attempt("child", "..", strict)).effect, "allow");
  assert.equal((await attempt("child", undefined, "rg -w -t java SampleClass")).effect, "deny");
  assert.equal((await attempt("root", child, "rg -w -t java SampleClass")).effect, "allow");
});
