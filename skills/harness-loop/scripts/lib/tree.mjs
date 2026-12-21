// The folders of harness-loop. The harness surface of a workspace is AGENTS.md, .opencode/skills/** and .opencode/scripts/** at its root (what OpenCode loads
// from a folder and what the owner can hand over): at most 64 files and 512 KiB. A baseline is one copy of the workspace, made once and never written again,
// without .git, node_modules and the OpenCode project configuration (opencode.json(c) and everything in .opencode/ apart from skills and scripts: agents,
// commands, plugins, a package.json, which OpenCode would run or load). A sandbox is that baseline with a harness written over its surface.
// Every file is read as bytes, written with the mode it had, and found by lstat: a link at any depth, in a file or in a folder on the way, and any file
// type but a regular file is refused, and the roots of an input and an output never overlap. A refusal is a `Refused` (the class of start-reviewer.mjs).
// A surface is a list of `{ path, mode, bytes }` sorted by path. A diff is plain text in one unified format whatever it compares, with paths relative to the
// compared root and no folder name, run name or time in it: `a/` is the left side, `b/` the right one; an unchanged comparison is "".
import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { Refused } from "../../../review-diff/scripts/start-reviewer.mjs";

const MAX_FILES = 64;
const MAX_BYTES = 512 * 1024;
const CONTEXT = 3; // unchanged lines around a change in a diff
const CELLS = 4_000_000; // a changed stretch of lines that would need more than this many comparisons is shown as replaced, not matched line by line
const SURFACE_FOLDERS = [".opencode/skills", ".opencode/scripts"];

const refuse = (message) => {
  throw new Refused(message);
};
const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
const isSurfaceFile = (path) => path === "AGENTS.md" || SURFACE_FOLDERS.some((folder) => path.startsWith(`${folder}/`));
/** The surface files and the two folders that hold them. */
const onSurface = (path) => isSurfaceFile(path) || SURFACE_FOLDERS.includes(path);
/** What a copy leaves out: .git and node_modules at any depth, and the OpenCode project configuration of the root. */
function excluded(path) {
  const name = path.slice(path.lastIndexOf("/") + 1);
  if (name === ".git" || name === "node_modules" || path === "opencode.json" || path === "opencode.jsonc") return true;
  return path.startsWith(".opencode/") && !onSurface(path);
}

function safePath(path) {
  if (typeof path !== "string" || !path || path.startsWith("/") || path.includes("\0") || path.split("/").some((part) => !part || part === "." || part === "..")) {
    refuse(`harness surface path ${JSON.stringify(path)} is not a safe relative path`);
  }
}
function checkPaths(files) {
  if (!Array.isArray(files)) refuse("a harness surface is a list of files");
  for (const { path } of files) {
    safePath(path);
    if (!isSurfaceFile(path)) refuse(`${path} is outside the harness surface (AGENTS.md, .opencode/skills, .opencode/scripts)`);
  }
}
const tooBig = () => refuse(`the harness surface holds more than ${MAX_BYTES / 1024} KiB`);
const tooMany = () => refuse(`the harness surface has more than ${MAX_FILES} files`);

/** A surface that is safe to write: surface paths only, each once, within the caps; sorted, with a mode. */
function checkSurface(files) {
  checkPaths(files);
  if (new Set(files.map(({ path }) => path)).size !== files.length) refuse(`${files.map(({ path }) => path).find((path, i, all) => all.indexOf(path) !== i)} appears twice in the harness surface`);
  if (files.length > MAX_FILES) tooMany();
  const checked = files.map(({ path, mode = 0o644, bytes }) => ({ path, mode: mode & 0o777, bytes: Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes) }));
  if (checked.reduce((total, { bytes }) => total + bytes.length, 0) > MAX_BYTES) tooBig();
  return checked.sort(byPath);
}

/** The real path of `path` whether or not it exists yet: its nearest existing ancestor's real path and the rest. */
function resolved(path) {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch {
    return join(resolved(dirname(absolute)), basename(absolute));
  }
}
function apart(a, b) {
  if (a === b || a.startsWith(b + sep) || b.startsWith(a + sep)) refuse(`${a} and ${b} overlap`);
}
/** A folder the owner names: a link in its path is followed, as they meant it. Returns its real path. */
function ownerFolder(path) {
  let real;
  try {
    real = realpathSync(path);
  } catch {
    return refuse(`${path} is not a folder`);
  }
  if (!lstatSync(real).isDirectory()) refuse(`${path} is not a folder`);
  return real;
}
/** A folder the loop made: below a link it may be, but it is not a link itself. Returns its real path. */
function ownFolder(path) {
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    return refuse(`${path} is not a folder`);
  }
  if (stat.isSymbolicLink()) refuse(`${path} is a symbolic link`);
  if (!stat.isDirectory()) refuse(`${path} is not a folder`);
  return realpathSync(path);
}
/** The place to write into: absent or an empty folder, and clear of `input`. Returns its real path. */
function destination(path, input) {
  const real = resolved(path);
  apart(input, real);
  let stat = null;
  try {
    stat = lstatSync(path);
  } catch {
    // absent: it is created
  }
  if (stat) {
    if (stat.isSymbolicLink()) refuse(`${path} is a symbolic link`);
    if (!stat.isDirectory()) refuse(`${path} is not a folder`);
    if (readdirSync(path).length) refuse(`${path} is not empty`);
  }
  return real;
}

/**
 * The regular files below `root`, sorted, as `{ path, mode, size, read }` (`read` returns the bytes). `skip(path)` leaves out a file or a whole folder before it is
 * looked at; `each(entry, count)` sees every file as it is found. Nothing is followed: a link or a file of another type is refused wherever it is.
 */
function walk(root, skip = () => false, each = () => {}) {
  const found = [];
  const visit = (parent) => {
    for (const name of readdirSync(join(root, parent))) {
      const path = parent ? `${parent}/${name}` : name;
      if (skip(path)) continue;
      const stat = lstatSync(join(root, path));
      if (stat.isDirectory()) visit(path);
      else if (stat.isFile()) {
        const entry = {
          path,
          mode: stat.mode & 0o777,
          size: stat.size,
          read: () => {
            try {
              return readFileSync(join(root, path));
            } catch (error) {
              return refuse(`cannot read ${path}: ${error.code ?? error.message}`);
            }
          },
        };
        found.push(entry);
        each(entry, found.length);
      } else refuse(`${path} is ${stat.isSymbolicLink() ? "a symbolic link" : "not a regular file"}`);
    }
  };
  visit("");
  return found.sort(byPath);
}

/** The surface files of `entries` as `{ path, mode, bytes }`, after the size cap (from the sizes on disk, before any read). */
function load(entries) {
  if (entries.reduce((total, { size }) => total + size, 0) > MAX_BYTES) tooBig();
  return entries.map(({ path, mode, read }) => ({ path, mode, bytes: read() }));
}
const countCap = (_, count) => count > MAX_FILES && tooMany();

/** The harness surface of the workspace the owner names: AGENTS.md, .opencode/skills/** and .opencode/scripts/** at its root, sorted; nothing else is looked at. */
export function readSurface(workspace) {
  const root = ownerFolder(workspace);
  return load(walk(root, (path) => !onSurface(path) && path !== ".opencode", countCap));
}

/** Writes the files of `from` (all that `skip` lets through) under `to`, after the whole walk of `from`, so that a refusal has written nothing. Returns the copied paths. */
function copy(from, to, skip) {
  const files = walk(from, skip);
  mkdirSync(to, { recursive: true });
  for (const { path, mode, read } of files) {
    const target = join(to, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, read());
    chmodSync(target, mode);
  }
  return files.map(({ path }) => path);
}

/** The baseline: a copy of the workspace at `dest` (absent or empty) without .git, node_modules and the OpenCode project configuration. Returns the copied paths, sorted. The workspace is not written. */
export function snapshot(workspace, dest) {
  const from = ownerFolder(workspace);
  return copy(from, destination(dest, from), excluded);
}

/** One SHA-256 over the path, mode and content of every file below `folder` (a link or another file type is refused): equal digests, equal trees. */
export function digest(folder) {
  const hash = createHash("sha256");
  for (const { path, mode, read } of walk(ownFolder(folder))) hash.update(`${JSON.stringify([path, mode, createHash("sha256").update(read()).digest("hex")])}\n`);
  return hash.digest("hex");
}

/** Writes a surface under `dir` with the modes it holds, creating the folders it needs; nothing is removed. */
export function writeSurface(dir, files) {
  const checked = checkSurface(files);
  mkdirSync(dir, { recursive: true });
  for (const { path, mode, bytes } of checked) {
    const target = join(dir, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes);
    chmodSync(target, mode);
  }
}

/** A sandbox at `dest` (absent or empty): the baseline `pristine` without its own harness surface, then `harness` written over it, so that a surface file the harness lacks is not there. */
export function writeSandbox(pristine, harness, dest) {
  const files = checkSurface(harness);
  const from = ownFolder(pristine);
  const to = destination(dest, from);
  copy(from, to, (path) => excluded(path) || onSurface(path));
  writeSurface(to, files);
}

/**
 * The surface that an improver left in its copy `dir`, sorted. A file outside the surface (a new file, a nested AGENTS.md, a plugin, a configuration), a link, a file of another
 * type and a surface over the caps are refused. `surface` is the baseline the copy was made from: it comes back from the ledger as data, so its paths are checked again.
 */
export function readEdited(dir, surface) {
  checkPaths(surface);
  const root = ownFolder(dir);
  const found = walk(root, () => false, ({ path }, count) => {
    safePath(path);
    if (!isSurfaceFile(path)) refuse(`${path} is outside the harness surface (AGENTS.md, .opencode/skills, .opencode/scripts)`);
    countCap(null, count);
  });
  return load(found);
}

// ---- diffs ----

const EMPTY = Buffer.alloc(0);
const UTF8 = new TextDecoder("utf-8", { fatal: true });
/** The text of `bytes`, or null when it is binary (a NUL byte or not UTF-8). */
function textOf(bytes) {
  if (bytes.includes(0)) return null;
  try {
    return UTF8.decode(bytes);
  } catch {
    return null;
  }
}
/** The lines of a text; a last line without its newline carries git's marker, so that it differs from the same line with one. */
function linesOf(text) {
  if (!text) return [];
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  else lines[lines.length - 1] += "\n\\ No newline at end of file";
  return lines;
}
/** The edit script `[" " | "-" | "+", line]` that turns `a` into `b`: the common head and tail, then a longest common subsequence of the rest. */
function edits(a, b) {
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1;
  const [x, y] = [a.slice(head, a.length - tail), b.slice(head, b.length - tail)];
  const ops = a.slice(0, head).map((line) => [" ", line]);
  if (!x.length || !y.length || x.length * y.length > CELLS) ops.push(...x.map((line) => ["-", line]), ...y.map((line) => ["+", line]));
  else {
    const width = y.length + 1;
    const table = new Uint32Array((x.length + 1) * width);
    for (let i = x.length - 1; i >= 0; i -= 1) {
      for (let j = y.length - 1; j >= 0; j -= 1) table[i * width + j] = x[i] === y[j] ? table[(i + 1) * width + j + 1] + 1 : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
    }
    let i = 0;
    let j = 0;
    while (i < x.length && j < y.length) {
      if (x[i] === y[j]) {
        ops.push([" ", x[i]]);
        i += 1;
        j += 1;
      } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) {
        ops.push(["-", x[i]]);
        i += 1;
      } else {
        ops.push(["+", y[j]]);
        j += 1;
      }
    }
    for (; i < x.length; i += 1) ops.push(["-", x[i]]);
    for (; j < y.length; j += 1) ops.push(["+", y[j]]);
  }
  ops.push(...a.slice(a.length - tail).map((line) => [" ", line]));
  return ops;
}
/** The hunks (`@@ -start,count +start,count @@` and their lines) of an edit script, with CONTEXT unchanged lines around each change; changes that are close share a hunk. */
function hunks(ops) {
  const changes = ops.flatMap(([kind], i) => (kind === " " ? [] : [i]));
  if (!changes.length) return [];
  const [oldAt, newAt] = [[], []];
  let [o, n] = [0, 0];
  for (const [kind] of ops) {
    oldAt.push(o);
    newAt.push(n);
    if (kind !== "+") o += 1;
    if (kind !== "-") n += 1;
  }
  const groups = [];
  let [first, last] = [changes[0], changes[0]];
  for (const i of changes.slice(1)) {
    if (i - last - 1 <= 2 * CONTEXT) last = i;
    else {
      groups.push([first, last]);
      [first, last] = [i, i];
    }
  }
  groups.push([first, last]);
  return groups.flatMap(([from, to]) => {
    const slice = ops.slice(Math.max(0, from - CONTEXT), Math.min(ops.length, to + CONTEXT + 1));
    const start = Math.max(0, from - CONTEXT);
    const [oldCount, newCount] = [slice.filter(([kind]) => kind !== "+").length, slice.filter(([kind]) => kind !== "-").length];
    return [`@@ -${oldCount ? oldAt[start] + 1 : oldAt[start]},${oldCount} +${newCount ? newAt[start] + 1 : newAt[start]},${newCount} @@`, ...slice.map(([kind, line]) => `${kind}${line}`)];
  });
}

const modeText = (mode) => `100${(mode & 0o777).toString(8).padStart(3, "0")}`;
const describe = (bytes) => (bytes ? `${bytes.length} bytes sha256 ${createHash("sha256").update(bytes).digest("hex").slice(0, 12)}` : "none");

/** The diff of two lists of `{ path, mode, size, read }`: one block per path that is added, deleted, changed in content or changed in mode, sorted by path. */
function render(before, after) {
  const [left, right] = [new Map(before.map((entry) => [entry.path, entry])), new Map(after.map((entry) => [entry.path, entry]))];
  const out = [];
  for (const path of [...new Set([...left.keys(), ...right.keys()])].sort()) {
    const [a, b] = [left.get(path), right.get(path)];
    const [x, y] = a && b && a.size !== b.size ? [a.read(), b.read()] : [a?.read(), b?.read()];
    const same = a && b && x.equals(y);
    const modeChanged = a && b && a.mode !== b.mode;
    if (same && !modeChanged) continue;
    out.push(`diff a/${path} b/${path}`);
    if (!a) out.push(`new file mode ${modeText(b.mode)}`);
    else if (!b) out.push(`deleted file mode ${modeText(a.mode)}`);
    else if (modeChanged) out.push(`old mode ${modeText(a.mode)}`, `new mode ${modeText(b.mode)}`);
    if (same || (!x?.length && !y?.length)) continue;
    const [oldText, newText] = [textOf(x ?? EMPTY), textOf(y ?? EMPTY)];
    if (oldText === null || newText === null) out.push(`Binary content differs: ${describe(x)} -> ${describe(y)}`);
    else out.push(`--- ${a ? `a/${path}` : "/dev/null"}`, `+++ ${b ? `b/${path}` : "/dev/null"}`, ...hunks(edits(linesOf(oldText), linesOf(newText))));
  }
  return out.length ? `${out.join("\n")}\n` : "";
}

/**
 * What a rollout changed: the diff of its sandbox against the baseline, over the paths outside the declared root surface and the exclusions of a copy. A nested AGENTS.md or
 * a nested .opencode folder is task content and is compared. Throws when the comparison cannot be made, so that "nothing changed" is never the answer to a failure.
 */
export function deliverable(pristine, sandbox) {
  const [a, b] = [ownFolder(pristine), ownFolder(sandbox)];
  apart(a, b);
  const skip = (path) => excluded(path) || onSurface(path);
  return render(walk(a, skip), walk(b, skip));
}

/** The diff of two surfaces. */
export function harnessDiff(before, after) {
  const entries = (files) => checkSurface(files).map(({ path, mode, bytes }) => ({ path, mode, size: bytes.length, read: () => bytes }));
  return render(entries(before), entries(after));
}
