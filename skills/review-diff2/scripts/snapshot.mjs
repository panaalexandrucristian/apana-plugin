#!/usr/bin/env node
// The reviewed state of `diff-target.mjs snapshot` as JSON, for review-diff2: the same capture, digest, labels and refusals, without parsing printed paths.
//   node snapshot.mjs <checkout> <target>...        exit codes are those of diff-target.mjs (2 bad arguments, 3 refused)
import { capture, run } from "../../review-diff/scripts/diff-target.mjs";

const [checkout, ...target] = process.argv.slice(2);
try {
  // The printed inventory owns the hunk labels. It also validates the arguments and refuses what cannot be captured.
  const printed = run(["-C", checkout, "snapshot", ...target]).out;
  const field = (name) => printed.split("\n").find((line) => line.startsWith(`${name}: `))?.slice(name.length + 2) ?? null;
  const between = (from, to) => {
    const lines = printed.split("\n");
    const start = lines.lastIndexOf(from);
    return start < 0 ? [] : lines.slice(start + 1, to ? lines.lastIndexOf(to) : undefined).filter(Boolean).map((line) => line.slice(2));
  };
  const root = JSON.parse(between("manifest:").find((line) => line.startsWith("checkout ")).slice("checkout ".length));
  const [mode, arg] = target;
  const { fixed, local, lines, digest, files } = capture(root, mode, arg);
  if (field("snapshot") !== `sha256:${digest}`) throw new Error("the checkout changed while it was being read; run the command again when nothing else writes to it");
  const labels = between("hunks:", "manifest:");
  let next = 0;
  const inventory = files.map(({ path, oldPath, status, binary, untracked, note, hunks }) => ({
    path, oldPath, status, binary: Boolean(binary), untracked: Boolean(untracked), note: note ?? null,
    hunks: hunks.map((hunk) => ({ ...hunk, label: labels[next++] })),
  }));
  if (next !== labels.length) throw new Error("the printed hunks do not match the captured ones");
  process.stdout.write(JSON.stringify({
    digest: `sha256:${digest}`, manifest: lines, root, head: fixed.head, base: fixed.base, new: fixed.newRev, diff: fixed.view.diff,
    onBranch: fixed.view.onBranch, worktree: fixed.view.worktree ?? null, repo: fixed.view.repo ?? null, localChanges: local.own,
    requirement: { label: fixed.view.requirement.label, text: fixed.view.requirement.rows.map((row) => row.replace(/^ {2}/, "")).join("\n") },
    states: Object.fromEntries([...local.states].map(([path, { state }]) => [path, state])), files: inventory,
  }));
} catch (error) {
  console.error(`snapshot: ${error.message}`);
  process.exitCode = error.constructor.name === "Usage" ? 2 : 3;
}
