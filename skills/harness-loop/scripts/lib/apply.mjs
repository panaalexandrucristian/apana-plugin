// The apply of harness-loop: what the owner's workspace gets from a finished run. The set of changes is the same for the preview and for the write: the files of the chosen harness that are not
// what the frozen baseline holds (add, modify, delete), over the harness surface and nothing else. A write needs the run's writer lock (exclusive access: another run or apply, or a dead one that
// cannot be shown dead, refuses it and only the preview is offered), a workspace that is the one the run was made for, folders on the way that are real folders, and every affected file as the baseline
// has it (or already as the chosen harness has it, which is how an interrupted apply is finished). One refusal writes nothing. Then it records a journal (apply/journal.json), backs up what it replaces
// or removes under apply/backups/<n>/ in the run folder (outside the surface, a folder that is never reused), stages the new files in a folder beside the workspace's root so that each one goes in with
// one rename, and installs the changes one by one in the order of their paths, looking at the file again immediately before it replaces it. A file that is neither as it was nor as it should be
// is the owner's: the apply stops there, leaves it, restores nothing over it and says what it completed and where the backups are. Asking again finishes the rest from the same backups.
import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Refused } from "../../../review-diff/scripts/start-reviewer.mjs";
import { Ledger } from "./ledger.mjs";
import { digest, harnessDiff, readEdited, readSurface } from "./tree.mjs";

const refuse = (message) => {
  throw new Refused(message);
};
const label = ({ op, path }) => `${op} ${path}`;
const journalPath = (runDir) => join(runDir, "apply", "journal.json");
const STAGING = /^\.harness-loop-apply-[0-9a-f]{8}$/;

function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(temporary, file);
}
function readJournal(runDir) {
  try {
    return JSON.parse(readFileSync(journalPath(runDir), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    return refuse(`${journalPath(runDir)} is not readable: check the workspace against the backups before removing it`);
  }
}

/** The changes that turn the surface `before` into the surface `after`: `{ op, path, mode, bytes, before }` (`before` is `{ mode, bytes }` of the file that is replaced or removed), sorted by path. */
function changesOf(before, after) {
  const [left, right] = [new Map(before.map((file) => [file.path, file])), new Map(after.map((file) => [file.path, file]))];
  return [...new Set([...left.keys(), ...right.keys()])].sort().flatMap((path) => {
    const [x, y] = [left.get(path), right.get(path)];
    if (!x) return [{ op: "add", path, mode: y.mode, bytes: y.bytes }];
    if (!y) return [{ op: "delete", path, before: { mode: x.mode, bytes: x.bytes } }];
    return x.mode === y.mode && x.bytes.equals(y.bytes) ? [] : [{ op: "modify", path, mode: y.mode, bytes: y.bytes, before: { mode: x.mode, bytes: x.bytes } }];
  });
}

/** What a finished run offers: its changes against its frozen baseline, after checking that the baseline and the chosen harness are what the run recorded. Refuses a run that has no winner. */
function load(runDir) {
  const json = Ledger.read(runDir);
  new Ledger({ k: json.k, stages: json.stages }).assertIdentity();
  let selection;
  try {
    selection = JSON.parse(readFileSync(join(runDir, "selection.json"), "utf8"));
  } catch {
    return refuse(`the run in ${runDir} is not finished: it has no selection.json`);
  }
  if (selection.noWinner) refuse(`this run has no winner (${selection.error}): there is nothing to apply`);
  const baselineDir = join(runDir, "frozen", "baseline");
  if (digest(baselineDir) !== json.frozen.baseline.digest) refuse("the frozen baseline changed since the run started: nothing can be applied against it");
  const chosenDir = join(runDir, "chosen");
  if (digest(chosenDir) !== selection.chosenDigest) refuse("the chosen harness changed since the run chose it: nothing is applied");
  const baseline = readSurface(baselineDir);
  const chosen = readEdited(chosenDir, baseline);
  return { json, selection, baseline, chosen, changes: changesOf(baseline, chosen) };
}

/** The real path of the workspace the owner names, which must be the one the run was made for. */
function workspaceOf(json, given) {
  let real;
  try {
    real = realpathSync(given);
  } catch {
    return refuse(`${String(given)} is not a folder`);
  }
  if (real !== json.settings.workspace) refuse(`this run was made for the workspace ${json.settings.workspace}, not ${real}`);
  return real;
}

/** `{ kind: "absent" }` or `{ kind: "file", mode, bytes }` for `path` below `root`; refuses when the file or a folder on the way is a link or is not what it should be. Nothing is followed. */
function inspect(root, path) {
  const parts = path.split("/");
  let at = root;
  for (const [i, part] of parts.entries()) {
    at = join(at, part);
    const shown = parts.slice(0, i + 1).join("/");
    let stat;
    try {
      stat = lstatSync(at);
    } catch (error) {
      if (error.code === "ENOENT") return { kind: "absent" };
      if (error.code === "ENOTDIR") return refuse(`${shown} is below something that is not a folder`);
      return refuse(`${shown} cannot be read: ${error.code ?? error.message}`);
    }
    if (stat.isSymbolicLink()) refuse(`${shown} is a symbolic link`);
    if (i < parts.length - 1) {
      if (!stat.isDirectory()) refuse(`${shown} is not a folder`);
    } else {
      if (!stat.isFile()) refuse(`${shown} is not a regular file`);
      return { kind: "file", mode: stat.mode & 0o777, bytes: readFileSync(at) };
    }
  }
  return { kind: "absent" };
}
const matches = (state, file) => state.kind === "file" && state.mode === file.mode && state.bytes.equals(file.bytes);

/** `{ kind: "pending" }` when the file is as the baseline has it (and so can be replaced), `{ kind: "installed" }` when it already is as the chosen harness has it, else `{ kind: "drift", why }`. */
function classify(root, change) {
  let state;
  try {
    state = inspect(root, change.path);
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    return { kind: "drift", why: error.message };
  }
  const pending = { kind: "pending" };
  const installed = { kind: "installed" };
  if (change.op === "add") return state.kind === "absent" ? pending : matches(state, change) ? installed : { kind: "drift", why: "it exists, and the baseline has no such file" };
  if (change.op === "delete") return state.kind === "absent" ? installed : matches(state, change.before) ? pending : { kind: "drift", why: "differs from the baseline" };
  return matches(state, change.before) ? pending : matches(state, change) ? installed : { kind: "drift", why: "differs from the baseline" };
}
const counts = (changes) => ["add", "modify", "delete"].map((op) => `${op} ${changes.filter((change) => change.op === op).length}`).join(", ");

/**
 * The preview of an apply, which writes nothing and takes no lock: `{ text, changes, states }`. `text` lists the changes, says whether the workspace is as the baseline had it (and where it is not, that
 * a write would refuse), and shows the diff of the chosen harness against the workspace's harness, the one the baseline held.
 */
export function preview(runDir, workspace) {
  const loaded = load(runDir);
  const real = workspaceOf(loaded.json, workspace);
  const states = loaded.changes.map((change) => ({ change, state: classify(real, change) }));
  const drift = states.filter(({ state }) => state.kind === "drift");
  const interrupted = readJournal(runDir)?.state === "applying";
  const { selection } = loaded;
  const lines = [
    `apply preview for run ${loaded.json.runId} (nothing is written)`,
    `chosen: ${selection.chosenLabel}${selection.status === "unopposed" ? " (unopposed, not selected by a model)" : selection.fallback ? " (a fallback, not a judgement)" : ""}`,
    `workspace: ${real}`,
    ...(drift.length ? drift.map(({ change, state }) => `DRIFT: ${change.path} (${state.why}); apply --write would refuse`) : ["workspace: matches the baseline of the run"]),
    ...(interrupted ? ["an interrupted apply of this run is recorded: apply --write finishes it from the same backups"] : []),
    `changes: ${loaded.changes.length} (${counts(loaded.changes)})`,
    ...loaded.changes.map(label),
    "",
    loaded.changes.length ? harnessDiff(loaded.baseline, loaded.chosen).trimEnd() : "the chosen harness is the current harness: nothing to apply",
  ];
  return { text: `${lines.join("\n")}\n`, changes: loaded.changes, states };
}

/** The next backup folder of the run that does not exist yet: a backup folder is made once, by `mkdir`, and never reused by another apply. */
function newBackupDir(runDir) {
  const parent = join(runDir, "apply", "backups");
  mkdirSync(parent, { recursive: true });
  for (let n = 1; ; n += 1) {
    const dir = join(parent, String(n));
    try {
      mkdirSync(dir);
      return dir;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
}
/** Copies the file that is about to be replaced or removed, with its mode, to `backup`; a backup that is there already must hold the same bytes (an interrupted apply made it), it is never overwritten. */
function backUp(backup, change) {
  const target = join(backup, change.path);
  mkdirSync(dirname(target), { recursive: true });
  try {
    writeFileSync(target, change.before.bytes, { flag: "wx" });
    chmodSync(target, change.before.mode);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    if (!readFileSync(target).equals(change.before.bytes)) refuse(`${target} exists and holds other bytes: a backup is never overwritten`);
  }
  return target;
}

/**
 * Installs the chosen harness of a finished run into `workspace`, exclusively, as the header says. `hooks.beforeInstall(change, index)` runs just before each change is looked at again: it is the seam
 * with which a test makes the owner's interference or a failure happen at that point. Returns `{ completed, installed, backupDir, backups, note }`: `completed` are the changes this call made,
 * `installed` all that are in place. A refusal that comes after the first replacement names the completed changes and the backup folder.
 */
export function install(runDir, workspace, { hooks = {} } = {}) {
  let ledger;
  try {
    ledger = Ledger.resume(runDir, { workspace });
  } catch (error) {
    if (error instanceof Refused && /writer|lock/.test(error.message)) throw new Refused(`${error.message}. Exclusive access to the run could not be arranged: only the preview (apply without --write) is offered.`);
    throw error;
  }
  try {
    const loaded = load(runDir);
    const real = workspaceOf(loaded.json, workspace);
    const states = loaded.changes.map((change) => ({ change, state: classify(real, change) }));
    const drift = states.filter(({ state }) => state.kind === "drift");
    if (drift.length) refuse(`the workspace differs from the baseline this run was made from: ${drift.map(({ change, state }) => `${change.path} (${state.why})`).join("; ")}; nothing was written`);
    const pending = states.filter(({ state }) => state.kind === "pending").map(({ change }) => change);
    const all = loaded.changes.map(({ op, path }) => ({ op, path }));
    let journal = readJournal(runDir);
    if (journal?.state === "applying" && journal.chosenDigest !== loaded.selection.chosenDigest) refuse(`an interrupted apply of another chosen harness is recorded in ${journalPath(runDir)}: check the workspace against ${journal.backup} first`);
    // the staging folder of an apply that was killed is still beside the workspace's files: the journal names it, and it is only ever removed under that name
    if (journal?.state === "applying" && STAGING.test(journal.staging ?? "")) rmSync(join(real, journal.staging), { recursive: true, force: true });
    if (!pending.length) {
      if (journal?.state === "applying") writeJson(journalPath(runDir), { ...journal, state: "done" });
      return { completed: [], installed: all, backupDir: journal?.backup ?? null, backups: [], note: all.length ? "already installed: the workspace has the chosen harness" : "the chosen harness is the current harness: nothing to apply" };
    }
    if (journal?.state !== "applying") {
      journal = { version: 1, runId: loaded.json.runId, state: "applying", chosenDigest: loaded.selection.chosenDigest, workspace: real, backup: newBackupDir(runDir), changes: all, completed: [], startedAt: new Date().toISOString() };
    }
    journal.staging = `.harness-loop-apply-${randomBytes(4).toString("hex")}`;
    writeJson(journalPath(runDir), journal);
    const backups = pending.filter((change) => change.before).map((change) => backUp(journal.backup, change));
    const staging = join(real, journal.staging);
    const done = [];
    try {
      mkdirSync(staging);
      for (const [i, change] of pending.entries()) {
        if (change.op === "delete") continue;
        writeFileSync(join(staging, String(i)), change.bytes);
        chmodSync(join(staging, String(i)), change.mode);
      }
      for (const [i, change] of pending.entries()) {
        hooks.beforeInstall?.(change, i);
        const now = classify(real, change);
        if (now.kind === "installed") continue;
        if (now.kind !== "pending") refuse(`${change.path} changed while the apply was running (${now.why}); it was left as it is`);
        const target = join(real, change.path);
        if (change.op === "delete") unlinkSync(target);
        else {
          mkdirSync(dirname(target), { recursive: true });
          renameSync(join(staging, String(i)), target);
        }
        done.push({ op: change.op, path: change.path });
        journal.completed.push(label(change));
        writeJson(journalPath(runDir), journal);
      }
      writeJson(journalPath(runDir), { ...journal, state: "done" });
    } catch (error) {
      throw new Refused(`${error.message}\ncompleted: ${done.map(label).join("; ") || "none"}\nbackups: ${journal.backup}`);
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
    return { completed: done, installed: all, backupDir: journal.backup, backups, note: "" };
  } finally {
    ledger.release();
  }
}
