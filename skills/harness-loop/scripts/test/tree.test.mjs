// Tests of lib/tree.mjs, the folders of harness-loop: the harness surface of a workspace, the immutable baseline, the sandboxes, the edited copies and the diffs.
// Node stdlib only; every fixture is a temporary folder (macOS resolves the temporary folder through a link, so the real path is used).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { Refused } from "../../../review-diff/scripts/start-reviewer.mjs";
import { deliverable, digest, harnessDiff, readEdited, readSurface, snapshot, writeSandbox, writeSurface } from "../lib/tree.mjs";

const made = [];
const scratch = (name = "t") => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), `harness-loop-tree-${name}-`));
  made.push(dir);
  return dir;
};
after(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
/** Writes `{ path: text | Buffer | { content, mode } }` under `root`. */
function build(root, files) {
  for (const [path, value] of Object.entries(files)) {
    const { content, mode = 0o644 } = typeof value === "string" || Buffer.isBuffer(value) ? { content: value } : value;
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
    chmodSync(join(root, path), mode);
  }
  return root;
}
const fixture = (files, name) => build(scratch(name), files);
/** `{ path: "<mode> <hex of the bytes>" }` of every file under `root`, links and every folder name included: two equal trees are byte-identical. */
function treeOf(root, relative = "") {
  const out = {};
  for (const name of readdirSync(join(root, relative)).sort()) {
    const path = relative ? `${relative}/${name}` : name;
    const stat = lstatSync(join(root, path));
    if (stat.isDirectory()) Object.assign(out, { [`${path}/`]: "dir" }, treeOf(root, path));
    else out[path] = stat.isSymbolicLink() ? "link" : `${(stat.mode & 0o777).toString(8)} ${readFileSync(join(root, path)).toString("hex")}`;
  }
  return out;
}
const file = (path, text, mode = 0o644) => ({ path, mode, bytes: Buffer.from(text) });
const paths = (files) => files.map((entry) => entry.path);
const refused = (pattern) => (error) => error instanceof Refused && pattern.test(error.message);
const modeOf = (path) => lstatSync(path).mode & 0o777;

const WORKSPACE = {
  "AGENTS.md": "# Rules\nbe brief\n",
  "README.md": "# Project\n",
  "src/main.txt": "task file\n",
  "sub/AGENTS.md": "# nested rules\n",
  ".opencode/skills/alpha/SKILL.md": "---\nname: alpha\n---\nalpha body\n",
  ".opencode/skills/beta/SKILL.md": "---\nname: beta\n---\nbeta body\n",
  ".opencode/skills/beta/references/notes.md": "notes\n",
  ".opencode/scripts/run.sh": { content: "#!/bin/sh\necho run\n", mode: 0o755 },
  ".opencode/plugins/evil.js": "export default () => ({})\n",
  ".opencode/agents/a.md": "agent\n",
  ".opencode/opencode.json": "{}\n",
  ".opencode/package.json": "{}\n",
  "opencode.json": '{"plugins":["./evil.js"]}\n',
  "opencode.jsonc": "{}\n",
  ".git/HEAD": "ref: refs/heads/main\n",
  "node_modules/dep/index.js": "x\n",
  "sub/node_modules/dep/index.js": "x\n",
  "sub/.git": "gitdir: elsewhere\n",
};
const SURFACE_PATHS = [".opencode/scripts/run.sh", ".opencode/skills/alpha/SKILL.md", ".opencode/skills/beta/SKILL.md", ".opencode/skills/beta/references/notes.md", "AGENTS.md"];
// what a copy of WORKSPACE must hold: everything except `.git`, `node_modules` and the OpenCode project configuration
const COPIED = ["sub/AGENTS.md", "README.md", "src/main.txt", ...SURFACE_PATHS].sort();

describe("readSurface", () => {
  it("lists AGENTS.md, .opencode/skills/** and .opencode/scripts/** only, sorted, with bytes and modes, and leaves a nested AGENTS.md and the project configuration out", () => {
    const surface = readSurface(fixture(WORKSPACE));
    assert.deepEqual(paths(surface), SURFACE_PATHS);
    const byPath = Object.fromEntries(surface.map((entry) => [entry.path, entry]));
    assert.equal(byPath["AGENTS.md"].bytes.toString(), "# Rules\nbe brief\n");
    assert.equal(byPath[".opencode/scripts/run.sh"].mode, 0o755);
    assert.equal(byPath["AGENTS.md"].mode, 0o644);
  });

  it("is empty for a workspace without a harness, and keeps binary and empty files byte for byte", () => {
    assert.deepEqual(readSurface(fixture({ "src/a.txt": "x" })), []);
    const binary = Buffer.from([0, 255, 254, 0, 10, 13, 128]);
    const surface = readSurface(fixture({ ".opencode/skills/b/blob.bin": binary, ".opencode/skills/b/empty": "" }));
    assert.deepEqual(surface.map((entry) => [entry.path, entry.bytes.length]), [[".opencode/skills/b/blob.bin", 7], [".opencode/skills/b/empty", 0]]);
    assert.ok(surface[0].bytes.equals(binary));
  });

  it("accepts 64 files and 512 KiB, and refuses one file or one byte more", () => {
    const many = (count) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`.opencode/skills/s/f${String(i).padStart(3, "0")}.md`, "x"]));
    assert.equal(readSurface(fixture(many(64))).length, 64);
    assert.throws(() => readSurface(fixture(many(65))), refused(/more than 64 files/));
    assert.equal(readSurface(fixture({ "AGENTS.md": "x".repeat(512 * 1024 - 10), ".opencode/scripts/a": "y".repeat(10) })).length, 2);
    assert.throws(() => readSurface(fixture({ "AGENTS.md": "x".repeat(512 * 1024 - 10), ".opencode/scripts/a": "y".repeat(11) })), refused(/more than 512 KiB/));
  });

  it("refuses a link anywhere on the surface, a link as an ancestor of it, and a file type that is not a regular file", () => {
    const outside = fixture({ "x.md": "outside\n" }, "outside");
    const link = (files, links) => {
      const root = fixture(files);
      for (const [path, target] of Object.entries(links)) {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        symlinkSync(target, join(root, path));
      }
      return root;
    };
    assert.throws(() => readSurface(link({}, { "AGENTS.md": join(outside, "x.md") })), refused(/symbolic link/));
    assert.throws(() => readSurface(link({ ".opencode/skills/a/SKILL.md": "x" }, { ".opencode/skills/a/ref.md": join(outside, "x.md") })), refused(/symbolic link/));
    assert.throws(() => readSurface(link({}, { ".opencode": outside })), refused(/symbolic link/), "the folder that holds the surface");
    assert.throws(() => readSurface(link({ ".opencode/scripts/a": "x" }, { ".opencode/skills": outside })), refused(/symbolic link/), "an ancestor of surface files");
    const fifo = fixture({ ".opencode/scripts/a": "x" });
    assert.equal(spawnSync("mkfifo", [join(fifo, ".opencode/scripts/pipe")]).status, 0);
    assert.throws(() => readSurface(fifo), refused(/not a regular file/));
  });

  it("does not follow a link that the surface never touches, and reads through a workspace path that is itself a link", () => {
    const root = fixture({ "AGENTS.md": "rules\n" });
    const home = scratch("home");
    symlinkSync(root, join(home, "workspace"));
    symlinkSync(root, join(root, "loop-to-self"));
    assert.deepEqual(paths(readSurface(join(home, "workspace"))), ["AGENTS.md"]);
  });

  it("refuses a workspace that is not a folder", () => {
    assert.throws(() => readSurface(join(scratch(), "missing")), refused(/not a folder/));
    const root = fixture({ "f": "x" });
    assert.throws(() => readSurface(join(root, "f")), refused(/not a folder/));
  });
});

describe("snapshot", () => {
  it("copies the workspace without .git, node_modules and the OpenCode project configuration, keeps the nested AGENTS.md and every byte and mode, and leaves the workspace untouched", () => {
    const workspace = fixture({ ...WORKSPACE, "bin/tool": { content: "#!/bin/sh\n", mode: 0o755 }, "data/blob.bin": Buffer.from([0, 1, 2, 255]), "data/empty.txt": "" });
    const before = treeOf(workspace);
    const dest = join(scratch(), "baseline");
    const copied = snapshot(workspace, dest);
    assert.deepEqual(copied, [...COPIED, "bin/tool", "data/blob.bin", "data/empty.txt"].sort());
    assert.deepEqual(treeOf(workspace), before, "the workspace is byte-identical");
    for (const path of copied) assert.equal(readFileSync(join(dest, path)).toString("hex"), readFileSync(join(workspace, path)).toString("hex"), path);
    assert.equal(modeOf(join(dest, "bin/tool")), 0o755);
    assert.equal(modeOf(join(dest, ".opencode/scripts/run.sh")), 0o755);
    assert.equal(readFileSync(join(dest, "data/empty.txt")).length, 0);
    for (const gone of [".git", "node_modules", "sub/node_modules", "sub/.git", "opencode.json", "opencode.jsonc", ".opencode/plugins", ".opencode/agents", ".opencode/opencode.json", ".opencode/package.json"]) assert.ok(!existsSync(join(dest, gone)), `${gone} was copied`);
  });

  it("skips an excluded link such as a node_modules link, and refuses any other link, an ancestor link and an unsupported type", () => {
    const outside = fixture({ "x.md": "outside\n" }, "outside");
    const pnpm = fixture({ "a.txt": "a" });
    symlinkSync(outside, join(pnpm, "node_modules"));
    assert.deepEqual(snapshot(pnpm, join(scratch(), "d")), ["a.txt"]);
    const linked = fixture({ "a.txt": "a" });
    symlinkSync(join(outside, "x.md"), join(linked, "b.txt"));
    assert.throws(() => snapshot(linked, join(scratch(), "d")), refused(/b\.txt is a symbolic link/));
    const ancestor = fixture({ "a.txt": "a" });
    symlinkSync(outside, join(ancestor, "dir"));
    assert.throws(() => snapshot(ancestor, join(scratch(), "d")), refused(/dir is a symbolic link/));
    const fifo = fixture({ "a.txt": "a" });
    assert.equal(spawnSync("mkfifo", [join(fifo, "pipe")]).status, 0);
    assert.throws(() => snapshot(fifo, join(scratch(), "d")), refused(/not a regular file/));
  });

  it("writes nothing when it refuses, and refuses overlapping roots and a destination that is not empty", () => {
    const workspace = fixture({ "a.txt": "a", "z/link-target": "t" });
    symlinkSync(join(workspace, "a.txt"), join(workspace, "z/zz"));
    const dest = join(scratch(), "d");
    assert.throws(() => snapshot(workspace, dest), refused(/symbolic link/));
    assert.ok(!existsSync(dest), "the walk of the source comes before the first write");
    const clean = fixture({ "a.txt": "a" });
    assert.throws(() => snapshot(clean, clean), refused(/overlap/));
    assert.throws(() => snapshot(clean, join(clean, "inside")), refused(/overlap/));
    assert.throws(() => snapshot(join(clean, "a.txt"), join(scratch(), "d")), refused(/not a folder/));
    assert.throws(() => snapshot(join(clean, "sub"), clean), refused(/not a folder|overlap/));
    const used = fixture({ "keep.txt": "k" });
    assert.throws(() => snapshot(clean, used), refused(/not empty/));
    assert.deepEqual(snapshot(clean, scratch()), ["a.txt"], "an existing empty folder is fine");
  });

  it("detects an overlap through a link in the path of the destination", () => {
    const workspace = fixture({ "a.txt": "a" });
    const home = scratch();
    symlinkSync(workspace, join(home, "ws"));
    assert.throws(() => snapshot(workspace, join(home, "ws", "inside")), refused(/overlap/));
  });
});

describe("writeSurface", () => {
  it("writes the files with their modes and parents, and refuses a path that is not on the surface", () => {
    const dir = join(scratch(), "context", "harness");
    writeSurface(dir, [file("AGENTS.md", "rules\n"), file(".opencode/scripts/run.sh", "#!/bin/sh\n", 0o755), file(".opencode/skills/a/SKILL.md", "")]);
    assert.deepEqual(Object.keys(treeOf(dir)).filter((path) => !path.endsWith("/")).sort(), [".opencode/scripts/run.sh", ".opencode/skills/a/SKILL.md", "AGENTS.md"]);
    assert.equal(modeOf(join(dir, ".opencode/scripts/run.sh")), 0o755);
    assert.equal(readFileSync(join(dir, "AGENTS.md"), "utf8"), "rules\n");
    assert.equal(readFileSync(join(dir, ".opencode/skills/a/SKILL.md")).length, 0);
    for (const bad of ["src/a.txt", "../AGENTS.md", "/etc/hosts", ".opencode/skills/../../x", "sub/AGENTS.md", ".opencode/plugins/p.js", "opencode.json", ".opencode/skills", "", ".opencode/skills//x", ".opencode/skills/./x"]) {
      assert.throws(() => writeSurface(join(scratch(), "d"), [file(bad, "x")]), refused(/harness surface/), bad);
    }
    assert.throws(() => writeSurface(join(scratch(), "d"), [file("AGENTS.md", "a"), file("AGENTS.md", "b")]), refused(/twice/));
  });
});

describe("writeSandbox", () => {
  const pristineOf = () => {
    const pristine = join(scratch("pristine"), "p");
    snapshot(fixture(WORKSPACE), pristine);
    return pristine;
  };

  it("copies the baseline without its harness and without project configuration, then writes the harness over the surface: a surface file the harness lacks is gone", () => {
    const pristine = pristineOf();
    const pristineBefore = treeOf(pristine);
    const dest = join(scratch("sandbox"), "s");
    const harness = [file("AGENTS.md", "# new rules\n"), file(".opencode/skills/alpha/SKILL.md", "changed\n"), file(".opencode/skills/gamma/SKILL.md", "added\n"), file(".opencode/scripts/tool.sh", "#!/bin/sh\n", 0o755)];
    writeSandbox(pristine, harness, dest);
    assert.deepEqual(treeOf(pristine), pristineBefore, "the baseline is immutable");
    const tree = treeOf(dest);
    const files = Object.keys(tree).filter((path) => !path.endsWith("/")).sort();
    assert.deepEqual(files, ["sub/AGENTS.md", "README.md", "src/main.txt", ".opencode/scripts/tool.sh", ".opencode/skills/alpha/SKILL.md", ".opencode/skills/gamma/SKILL.md", "AGENTS.md"].sort());
    assert.equal(readFileSync(join(dest, "AGENTS.md"), "utf8"), "# new rules\n");
    assert.equal(readFileSync(join(dest, "sub/AGENTS.md"), "utf8"), "# nested rules\n", "a nested AGENTS.md is task content, not the harness");
    assert.equal(modeOf(join(dest, ".opencode/scripts/tool.sh")), 0o755);
    assert.ok(!existsSync(join(dest, ".opencode/skills/beta")) && !existsSync(join(dest, ".opencode/scripts/run.sh")), "what the harness lacks is removed");
    for (const gone of [".git", "node_modules", "opencode.json", "opencode.jsonc", ".opencode/plugins", ".opencode/agents", ".opencode/opencode.json", ".opencode/package.json"]) assert.ok(!existsSync(join(dest, gone)), `${gone} is in the sandbox`);
  });

  it("gives a sandbox with no AGENTS.md when the harness has none, and a baseline that is itself a clean copy even if configuration was put back into it", () => {
    const pristine = pristineOf();
    build(pristine, { "opencode.json": "{}\n", ".opencode/plugins/p.js": "x\n", "node_modules/m/i.js": "x\n" });
    const dest = join(scratch(), "s");
    writeSandbox(pristine, [], dest);
    assert.ok(!existsSync(join(dest, "AGENTS.md")) && !existsSync(join(dest, ".opencode")));
    for (const gone of ["opencode.json", ".opencode", "node_modules"]) assert.ok(!existsSync(join(dest, gone)), gone);
    assert.equal(readFileSync(join(dest, "README.md"), "utf8"), "# Project\n");
  });

  it("refuses a harness path outside the surface, a duplicate, a harness over the caps, overlapping roots and a destination that is not empty, and writes nothing", () => {
    const pristine = pristineOf();
    const dest = join(scratch(), "s");
    for (const bad of ["src/main.txt", "../x", "/etc/hosts", ".opencode/plugins/p.js", "opencode.json", "sub/AGENTS.md"]) assert.throws(() => writeSandbox(pristine, [file(bad, "x")], dest), refused(/surface/), bad);
    assert.throws(() => writeSandbox(pristine, [file("AGENTS.md", "a"), file("AGENTS.md", "b")], dest), refused(/twice/));
    assert.throws(() => writeSandbox(pristine, Array.from({ length: 65 }, (_, i) => file(`.opencode/skills/s/f${i}`, "x")), dest), refused(/more than 64 files/));
    assert.throws(() => writeSandbox(pristine, [file("AGENTS.md", "x".repeat(512 * 1024 + 1))], dest), refused(/more than 512 KiB/));
    assert.ok(!existsSync(dest));
    assert.throws(() => writeSandbox(pristine, [], pristine), refused(/overlap/));
    assert.throws(() => writeSandbox(pristine, [], join(pristine, "inside")), refused(/overlap/));
    assert.throws(() => writeSandbox(join(scratch(), "missing"), [], dest), refused(/not a folder/));
    const used = scratch();
    build(used, { "old.txt": "x" });
    assert.throws(() => writeSandbox(pristine, [], used), refused(/not empty/));
  });

  it("refuses a baseline that holds a link, and writes nothing", () => {
    const pristine = pristineOf();
    symlinkSync("/etc/hosts", join(pristine, "link"));
    const dest = join(scratch(), "s");
    assert.throws(() => writeSandbox(pristine, [], dest), refused(/symbolic link/));
    assert.ok(!existsSync(dest));
  });
});

describe("readEdited", () => {
  const copyOf = () => {
    const surface = readSurface(fixture(WORKSPACE));
    const dir = join(scratch("edit"), "harness");
    writeSurface(dir, surface);
    return { surface, dir };
  };

  it("returns the surface files after the improver edited, added and deleted some, sorted, with bytes and modes", () => {
    const { surface, dir } = copyOf();
    writeFileSync(join(dir, "AGENTS.md"), "# edited\n");
    rmSync(join(dir, ".opencode/skills/beta"), { recursive: true });
    build(dir, { ".opencode/skills/new/SKILL.md": "new\n", ".opencode/scripts/new.sh": { content: "#!/bin/sh\n", mode: 0o755 }, ".opencode/skills/new/empty": "" });
    const edited = readEdited(dir, surface);
    assert.deepEqual(paths(edited), [".opencode/scripts/new.sh", ".opencode/scripts/run.sh", ".opencode/skills/alpha/SKILL.md", ".opencode/skills/new/SKILL.md", ".opencode/skills/new/empty", "AGENTS.md"]);
    const byPath = Object.fromEntries(edited.map((entry) => [entry.path, entry]));
    assert.equal(byPath["AGENTS.md"].bytes.toString(), "# edited\n");
    assert.equal(byPath[".opencode/scripts/new.sh"].mode, 0o755);
    assert.equal(byPath[".opencode/skills/new/empty"].bytes.length, 0);
  });

  it("returns the copy unchanged when nothing was edited, and an empty surface when the improver deleted everything", () => {
    const { surface, dir } = copyOf();
    assert.deepEqual(readEdited(dir, surface), surface);
    rmSync(dir, { recursive: true });
    mkdirSync(dir);
    assert.deepEqual(readEdited(dir, surface), []);
  });

  it("refuses a file outside the surface, whether new or in a nested folder", () => {
    for (const path of ["notes.md", "src/a.txt", "sub/AGENTS.md", ".opencode/plugins/p.js", ".opencode/opencode.json", "opencode.json", ".opencode/notes.md", "node_modules/x/i.js"]) {
      const { surface, dir } = copyOf();
      build(dir, { [path]: "x" });
      assert.throws(() => readEdited(dir, surface), refused(/outside the harness surface/), path);
    }
  });

  it("refuses a path with .., an absolute path, an empty or dot segment in the surface it is given", () => {
    const { dir } = copyOf();
    for (const bad of ["../AGENTS.md", "/etc/hosts", ".opencode/skills/../../x", ".opencode/skills/./x", ".opencode/skills//x", ""]) {
      assert.throws(() => readEdited(dir, [file(bad, "x")]), refused(/safe relative path/), bad);
    }
    assert.throws(() => readEdited(dir, [file("src/x", "x")]), refused(/outside the harness surface/));
  });

  it("refuses a link, as a file, as a folder, as the root, and an unsupported file type", () => {
    const outside = fixture({ "x.md": "outside\n" }, "outside");
    {
      const { surface, dir } = copyOf();
      rmSync(join(dir, "AGENTS.md"));
      symlinkSync(join(outside, "x.md"), join(dir, "AGENTS.md"));
      assert.throws(() => readEdited(dir, surface), refused(/symbolic link/));
    }
    {
      const { surface, dir } = copyOf();
      rmSync(join(dir, ".opencode/skills/alpha"), { recursive: true });
      symlinkSync(outside, join(dir, ".opencode/skills/alpha"));
      assert.throws(() => readEdited(dir, surface), refused(/symbolic link/));
    }
    {
      const { surface } = copyOf();
      const root = join(scratch(), "linked");
      symlinkSync(outside, root);
      assert.throws(() => readEdited(root, surface), refused(/symbolic link/));
    }
    {
      const { surface, dir } = copyOf();
      assert.equal(spawnSync("mkfifo", [join(dir, ".opencode/scripts/pipe")]).status, 0);
      assert.throws(() => readEdited(dir, surface), refused(/not a regular file/));
    }
  });

  it("validates the edited surface against the same caps", () => {
    const { surface, dir } = copyOf();
    for (let i = 0; i < 70; i += 1) build(dir, { [`.opencode/skills/many/f${i}.md`]: "x" });
    assert.throws(() => readEdited(dir, surface), refused(/more than 64 files/));
    const big = copyOf();
    writeFileSync(join(big.dir, "AGENTS.md"), "x".repeat(512 * 1024 + 1));
    assert.throws(() => readEdited(big.dir, big.surface), refused(/more than 512 KiB/));
  });
});

describe("deliverable", () => {
  // a baseline of `files` and, on demand, one sandbox of it (folder names that the diff must never show)
  const pair = (files, name = "pair") => {
    const root = scratch(name);
    const pristine = join(root, "pristine-folder");
    snapshot(fixture(files), pristine);
    const sandbox = (harness = []) => {
      writeSandbox(pristine, harness, join(root, "sandbox-folder"));
      return join(root, "sandbox-folder");
    };
    return { pristine, sandbox, root };
  };

  it("is empty for an unchanged deliverable, whatever the harness of the sandbox is, and whatever is in .git, node_modules or the project configuration", () => {
    const { pristine, sandbox } = pair(WORKSPACE);
    const dir = sandbox([file("AGENTS.md", "# a completely different harness\n"), file(".opencode/skills/zeta/SKILL.md", "z\n")]);
    build(dir, { "opencode.json": "{}", ".opencode/plugins/x.js": "x", "node_modules/q/i.js": "q", ".git/HEAD": "h", "sub/node_modules/q": "q" });
    assert.equal(deliverable(pristine, dir), "");
  });

  it("shows an added, a deleted and a modified file, a nested AGENTS.md and a nested .opencode/skills as deliverable, sorted by path, as a unified diff", () => {
    const { pristine, sandbox } = pair({ "README.md": "one\ntwo\nthree\n", "gone.txt": "bye\n", "sub/AGENTS.md": "# nested\n", "src/keep.txt": "same\n" });
    const dir = sandbox();
    writeFileSync(join(dir, "README.md"), "one\nTWO\nthree\n");
    rmSync(join(dir, "gone.txt"));
    writeFileSync(join(dir, "sub/AGENTS.md"), "# nested edited\n");
    build(dir, { "out/result.txt": "hello\n", "sub/.opencode/skills/x/SKILL.md": "nested skill\n" });
    assert.equal(
      deliverable(pristine, dir),
      [
        "diff a/README.md b/README.md",
        "--- a/README.md",
        "+++ b/README.md",
        "@@ -1,3 +1,3 @@",
        " one",
        "-two",
        "+TWO",
        " three",
        "diff a/gone.txt b/gone.txt",
        "deleted file mode 100644",
        "--- a/gone.txt",
        "+++ /dev/null",
        "@@ -1,1 +0,0 @@",
        "-bye",
        "diff a/out/result.txt b/out/result.txt",
        "new file mode 100644",
        "--- /dev/null",
        "+++ b/out/result.txt",
        "@@ -0,0 +1,1 @@",
        "+hello",
        "diff a/sub/.opencode/skills/x/SKILL.md b/sub/.opencode/skills/x/SKILL.md",
        "new file mode 100644",
        "--- /dev/null",
        "+++ b/sub/.opencode/skills/x/SKILL.md",
        "@@ -0,0 +1,1 @@",
        "+nested skill",
        "diff a/sub/AGENTS.md b/sub/AGENTS.md",
        "--- a/sub/AGENTS.md",
        "+++ b/sub/AGENTS.md",
        "@@ -1,1 +1,1 @@",
        "-# nested",
        "+# nested edited",
        "",
      ].join("\n"),
    );
  });

  it("shows an empty added file, a mode change, a binary file added and changed, and a missing final newline", () => {
    const { pristine, sandbox } = pair({ "run.sh": { content: "echo\n", mode: 0o644 }, "blob.bin": Buffer.from([0, 1, 2, 3]), "text.txt": "end\n" });
    const dir = sandbox();
    chmodSync(join(dir, "run.sh"), 0o755);
    writeFileSync(join(dir, "blob.bin"), Buffer.from([0, 1, 2, 4]));
    build(dir, { "empty.txt": "", "new.bin": Buffer.from([255, 254, 0]) });
    writeFileSync(join(dir, "text.txt"), "end");
    const diff = deliverable(pristine, dir);
    assert.match(diff, /^diff a\/blob\.bin b\/blob\.bin\nBinary content differs: 4 bytes sha256 [0-9a-f]{12} -> 4 bytes sha256 [0-9a-f]{12}\n/m, "same size, other bytes: still shown");
    assert.match(diff, /^diff a\/empty\.txt b\/empty\.txt\nnew file mode 100644\n(?!---)/m, "an empty file has a header and no hunk");
    assert.match(diff, /^diff a\/new\.bin b\/new\.bin\nnew file mode 100644\nBinary content differs: none -> 3 bytes sha256 [0-9a-f]{12}\n/m);
    assert.match(diff, /^diff a\/run\.sh b\/run\.sh\nold mode 100644\nnew mode 100755\n(?!---)/m, "a mode change has no hunk");
    assert.match(diff, /^-end\n\+end\n\\ No newline at end of file$/m);
    assert.ok(paths([...diff.matchAll(/^diff a\/(\S+) /gm)].map((m) => ({ path: m[1] }))).join() === "blob.bin,empty.txt,new.bin,run.sh,text.txt", "sorted by path");
  });

  it("merges changes that are close, splits those that are far, and shows three lines of context", () => {
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
    const { pristine, sandbox } = pair({ "f.txt": `${lines.join("\n")}\n` });
    const dir = sandbox();
    const edited = [...lines];
    edited[1] = "TWO";
    edited[5] = "SIX";
    edited[25] = "TWENTY-SIX";
    writeFileSync(join(dir, "f.txt"), `${edited.join("\n")}\n`);
    const diff = deliverable(pristine, dir);
    assert.deepEqual(diff.split("\n").filter((line) => line.startsWith("@@")), ["@@ -1,9 +1,9 @@", "@@ -23,7 +23,7 @@"]);
    assert.ok(diff.includes(" line 1\n-line 2\n+TWO\n line 3"));
    assert.ok(!diff.includes(" line 15"));
  });

  it("matches a replaced block of 3000 lines without trying every pair of lines", () => {
    const a = Array.from({ length: 3000 }, (_, i) => `old ${i}`).join("\n");
    const b = Array.from({ length: 3000 }, (_, i) => `new ${i}`).join("\n");
    const { pristine, sandbox } = pair({ "big.txt": `${a}\n` });
    const dir = sandbox();
    writeFileSync(join(dir, "big.txt"), `${b}\n`);
    const started = Date.now();
    const diff = deliverable(pristine, dir);
    assert.ok(Date.now() - started < 5000);
    assert.equal(diff.split("\n").filter((line) => line.startsWith("-old")).length, 3000);
    assert.equal(diff.split("\n").filter((line) => line.startsWith("+new")).length, 3000);
  });

  it("uses neutral labels: no folder of the comparison, no run or stage name, no time, and the same text on a second call", () => {
    const { pristine, sandbox, root } = pair({ "a.txt": "a\n" }, "pair-RUNNAME");
    const dir = sandbox();
    writeFileSync(join(dir, "a.txt"), "b\n");
    build(dir, { "x/y.txt": "y\n" });
    const diff = deliverable(pristine, dir);
    for (const leak of [root, "pristine-folder", "sandbox-folder", "RUNNAME", tmpdir(), "harness-loop-tree"]) assert.ok(!diff.includes(leak), `the diff names ${leak}`);
    assert.ok(!/\d{4}-\d\d-\d\d|\d\d:\d\d:\d\d/.test(diff), "no time stamp");
    assert.equal(deliverable(pristine, dir), diff);
  });

  it("does not change either folder", () => {
    const { pristine, sandbox } = pair(WORKSPACE);
    const dir = sandbox();
    build(dir, { "new.txt": "n" });
    const before = [treeOf(pristine), treeOf(dir)];
    deliverable(pristine, dir);
    assert.deepEqual([treeOf(pristine), treeOf(dir)], before);
  });

  it("throws when the comparison fails: a missing folder, a link, an unsupported type, an unreadable file, overlapping folders", () => {
    const { pristine, sandbox, root } = pair({ "a.txt": "a\n" });
    assert.throws(() => deliverable(pristine, join(root, "missing")), refused(/not a folder/));
    assert.throws(() => deliverable(join(root, "missing"), pristine), refused(/not a folder/));
    assert.throws(() => deliverable(pristine, pristine), refused(/overlap/));
    assert.throws(() => deliverable(pristine, join(pristine, "..")), refused(/overlap/));
    const linked = sandbox();
    symlinkSync(join(pristine, "a.txt"), join(linked, "b.txt"));
    assert.throws(() => deliverable(pristine, linked), refused(/b\.txt is a symbolic link/));
    rmSync(join(linked, "b.txt"));
    assert.equal(spawnSync("mkfifo", [join(linked, "pipe")]).status, 0);
    assert.throws(() => deliverable(pristine, linked), refused(/not a regular file/));
    rmSync(join(linked, "pipe"));
    if (process.getuid?.() !== 0) {
      chmodSync(join(linked, "a.txt"), 0o000);
      try {
        writeFileSync(join(pristine, "a.txt"), "different\n");
        assert.throws(() => deliverable(pristine, linked), refused(/cannot read a\.txt/));
      } finally {
        chmodSync(join(linked, "a.txt"), 0o644);
      }
    }
    const rootLink = join(root, "link-root");
    symlinkSync(linked, rootLink);
    assert.throws(() => deliverable(pristine, rootLink), refused(/symbolic link/));
  });
});

describe("digest", () => {
  it("is one value for a tree: the same for equal trees, another for a changed byte, mode, name, added or deleted file, and it refuses a link", () => {
    const files = { "a.txt": "a", "dir/b.txt": "b", "e.txt": "" };
    const base = digest(fixture(files));
    assert.match(base, /^[0-9a-f]{64}$/);
    assert.equal(digest(fixture(files)), base, "equal trees, other folders");
    assert.notEqual(digest(fixture({ ...files, "a.txt": "A" })), base);
    assert.notEqual(digest(fixture({ ...files, "a.txt": { content: "a", mode: 0o755 } })), base);
    assert.notEqual(digest(fixture({ "a2.txt": "a", "dir/b.txt": "b", "e.txt": "" })), base);
    assert.notEqual(digest(fixture({ ...files, "new.txt": "" })), base);
    assert.notEqual(digest(fixture({ "a.txt": "a", "dir/b.txt": "b" })), base);
    const linked = fixture(files);
    symlinkSync(join(linked, "a.txt"), join(linked, "link"));
    assert.throws(() => digest(linked), refused(/symbolic link/));
    assert.throws(() => digest(join(linked, "missing")), refused(/not a folder/));
  });
});

describe("harnessDiff", () => {
  it("returns the diff of two surfaces with the same format, and nothing when they are the same", () => {
    const a = readSurface(fixture(WORKSPACE));
    assert.equal(harnessDiff(a, a), "");
    assert.equal(harnessDiff(a, [...a].reverse()), "", "the order of the list does not matter");
    const b = [
      file("AGENTS.md", "# Rules\nbe very brief\n"),
      file(".opencode/skills/alpha/SKILL.md", "---\nname: alpha\n---\nalpha body\n"),
      file(".opencode/skills/new/SKILL.md", "new\n"),
      file(".opencode/scripts/run.sh", "#!/bin/sh\necho run\n", 0o644),
    ];
    assert.equal(
      harnessDiff(a, b),
      [
        "diff a/.opencode/scripts/run.sh b/.opencode/scripts/run.sh",
        "old mode 100755",
        "new mode 100644",
        "diff a/.opencode/skills/beta/SKILL.md b/.opencode/skills/beta/SKILL.md",
        "deleted file mode 100644",
        "--- a/.opencode/skills/beta/SKILL.md",
        "+++ /dev/null",
        "@@ -1,4 +0,0 @@",
        "----",
        "-name: beta",
        "----",
        "-beta body",
        "diff a/.opencode/skills/beta/references/notes.md b/.opencode/skills/beta/references/notes.md",
        "deleted file mode 100644",
        "--- a/.opencode/skills/beta/references/notes.md",
        "+++ /dev/null",
        "@@ -1,1 +0,0 @@",
        "-notes",
        "diff a/.opencode/skills/new/SKILL.md b/.opencode/skills/new/SKILL.md",
        "new file mode 100644",
        "--- /dev/null",
        "+++ b/.opencode/skills/new/SKILL.md",
        "@@ -0,0 +1,1 @@",
        "+new",
        "diff a/AGENTS.md b/AGENTS.md",
        "--- a/AGENTS.md",
        "+++ b/AGENTS.md",
        "@@ -1,2 +1,2 @@",
        " # Rules",
        "-be brief",
        "+be very brief",
        "",
      ].join("\n"),
    );
  });

  it("refuses a surface that holds a path outside it, or the same path twice", () => {
    assert.throws(() => harnessDiff([file("src/a", "x")], []), refused(/outside the harness surface/));
    assert.throws(() => harnessDiff([], [file("../AGENTS.md", "x")]), refused(/safe relative path/));
    assert.throws(() => harnessDiff([file("AGENTS.md", "x"), file("AGENTS.md", "y")], []), refused(/twice/));
  });
});
