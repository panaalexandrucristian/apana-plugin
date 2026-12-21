// The blind selection of harness-loop. Its behaviour follows harness2/core/selection.py of google-research/harness2 (Apache License, Version 2.0, Copyright 2026 Google LLC; see ../../NOTICE): a seeded
// shuffle gives the anonymous ids (assign_ids), one ```choice block names the winner (_CHOICE), a final that is not an answer is dropped before it is anonymised and the drop is recorded, a selector that
// fails or answers badly falls back to the first final in sorted order, and a lone final is delivered unopposed (trivial_selection). It is written anew here, and its shuffle is not Python's.
// The selector sees the task and one file per eligible final (its answer and the files it changed, as neutral diffs) and nothing else: not the harnesses, not the map from ids to stages, not the names
// of stages. The names and folders that the caller says identify a stage are replaced by "[redacted]" in what the selector is sent; a marker that the caller says must never reach it is a refusal,
// because redacting it would not make the evidence blind. Neither step can tell who wrote a text that names nothing: authorship in general is not detected, and no one should rely on it.
// Everything here is a pure function of its arguments except writeRoot.
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { Refused } from "../../../review-diff/scripts/start-reviewer.mjs";
import { PATHS, selectorPrompt } from "./prompts.mjs";

const refuse = (message) => {
  throw new Refused(message);
};
const REDACTED = "[redacted]";
/** The name of the selector's folder and of its session: the server shows the model the path of its folder, so neither says which stage, run, role or candidate it is. */
export const SELECTOR_FOLDER = "work";
export const SELECTOR_TITLE = "Review";
const CHOICE = /```choice\s*\n?\s*([A-Za-z0-9_-]+)\s*\n?\s*```/g; // selection.py:33
const WHY = /<why>([^]*?)<\/why>/;

/** The id of the index-th candidate: A to Z, then AA, AB, ... (always accepted by the choice parser). */
export function anonId(index) {
  let id = "";
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) id = String.fromCharCode(65 + ((n - 1) % 26)) + id;
  return id;
}

/** Unsigned 32-bit numbers from a seed: SHA-256 of the seed and a counter, four bytes at a time. */
function* stream(seed) {
  for (let counter = 0; ; counter += 1) {
    const bytes = createHash("sha256").update(`${seed}|${counter}`).digest();
    for (let at = 0; at + 4 <= bytes.length; at += 4) yield bytes.readUInt32BE(at);
  }
}
/** A number below `n`, without modulo bias. */
function below(draw, n) {
  const limit = 2 ** 32 - (2 ** 32 % n);
  for (;;) {
    const value = draw.next().value;
    if (value < limit) return value % n;
  }
}

/** `{ id: label }`: the labels in sorted order, then a shuffle that is seeded by `task|k|mode`, so that it is the same on every call and does not depend on the order the labels come in. */
export function assignIds(labels, { taskId, k, mode }) {
  const ordered = [...labels].sort();
  const draw = stream(`${taskId}|${k}|${mode}`);
  for (let i = ordered.length - 1; i > 0; i -= 1) {
    const j = below(draw, i + 1);
    [ordered[i], ordered[j]] = [ordered[j], ordered[i]];
  }
  return Object.fromEntries(ordered.map((label, i) => [anonId(i), label]));
}

/** `{ id, why }` from the selector's reply: the one id that its choice block(s) name, which must be one of `ids`, and the text of its why block (at most 2000 characters). Refuses anything else. */
export function parseChoice(reply, ids) {
  const text = String(reply ?? "");
  const named = [...new Set([...text.matchAll(CHOICE)].map((match) => match[1]))];
  if (!named.length) refuse("no choice block in the reply");
  if (named.length > 1) refuse(`more than one choice block, naming different ids: ${named.join(", ")}`);
  if (!ids.includes(named[0])) refuse(`chose ${JSON.stringify(named[0])}, which is not one of ${ids.join(", ")}`);
  return { id: named[0], why: (WHY.exec(text)?.[1] ?? "").trim().slice(0, 2000) };
}

/** The finals that can compete, and the ones dropped with their reason: a session that did not end `succeeded` (failed, interrupted, or anything else) and a final with neither a deliverable nor an answer. */
export function eligible(finals) {
  const pool = [];
  const dropped = [];
  for (const entry of finals) {
    if (entry.outcome !== "succeeded") dropped.push({ label: entry.label, reason: `the session ended ${entry.outcome}` });
    else if (!entry.deliverable?.trim() && !entry.text?.trim()) dropped.push({ label: entry.label, reason: "no deliverable and no answer" });
    else pool.push(entry);
  }
  return { pool, dropped };
}

/** What stands in for a selector that failed: the first label in sorted order, marked as a fallback, with why (at most 400 characters). */
export function fallback(labels, why) {
  if (!labels.length) refuse("no eligible final to fall back on");
  return { label: [...labels].sort()[0], fallback: true, error: String(why instanceof Error ? why.message : why).slice(0, 400) };
}

const fence = (text, info) => {
  const mark = "`".repeat(Math.max(2, ...[...text.matchAll(/`+/g)].map((run) => run[0].length)) + 1);
  return `${mark}${info}\n${text.replace(/\n$/, "")}\n${mark}`;
};
function redact(text, identities) {
  let count = 0;
  for (const identity of identities) {
    const parts = text.split(identity);
    count += parts.length - 1;
    text = parts.join(REDACTED);
  }
  return { text, count };
}
const candidateFile = (id, answer, files) =>
  [
    `<!-- candidate ${id}: ${answer.length + files.length} characters, complete, nothing trimmed -->`,
    `# Candidate ${id}`,
    "",
    "## Final answer",
    "",
    answer.trim() ? answer.replace(/\n$/, "") : "(the run wrote no final answer)",
    "",
    "## Files added, changed or removed",
    "",
    files.trim() ? fence(files, "diff") : "(no file was added, changed or removed)",
    "",
  ].join("\n");

/**
 * Decides what the selection needs. `finals` is `[{ label, outcome, deliverable, text }]`: the session's outcome, the diff of what the final changed (tree.mjs `deliverable`) and its final answer.
 * With no eligible final the result is `no-winner`; with one, `unopposed` (no selector runs); with two or more, `contested`, with the selector's folder as `files` ({ path: text }), its brief
 * as `prompt`, the neutral `folder` and `title` to give its session and the map `idMap` ({ id: label }), which belongs in selection.json and nowhere else. `identities` are strings that name a stage (its folder, its name, the run folder): they are redacted
 * from every answer and diff, and so are the labels. `markers` are strings that must never reach the selector: one that is still in an eligible final is a refusal, and nothing is returned.
 */
export function pack({ task, finals, taskId, k, mode = "agg", identities = [], markers = [] }) {
  const { pool, dropped } = eligible(finals);
  const result = { winner: null, noncompetitive: false, dropped, redactions: 0 };
  if (!pool.length) return { ...result, status: "no-winner", idMap: {} };
  if (pool.length === 1) return { ...result, status: "unopposed", winner: pool[0].label, noncompetitive: true, idMap: { A: pool[0].label } };
  const idMap = assignIds(pool.map((entry) => entry.label), { taskId, k, mode });
  const names = [...new Set([...identities, ...finals.map((entry) => entry.label)])].filter(Boolean).sort((a, b) => b.length - a.length);
  const files = { [PATHS.task]: task };
  let redactions = 0;
  for (const [id, label] of Object.entries(idMap)) {
    const entry = pool.find((candidate) => candidate.label === label);
    // a marker is looked for in the evidence as it was given: redacting a stage name first would take a marker line that ends in one apart, and half of it would go out
    if (markers.some((marker) => (entry.text ?? "").includes(marker) || (entry.deliverable ?? "").includes(marker))) refuse(`the evidence of ${label} holds an identifying marker: it is not sent to the selector`);
    const [answer, changed] = [entry.text ?? "", entry.deliverable ?? ""].map((part) => {
      const done = redact(part, names);
      redactions += done.count;
      return done.text;
    });
    files[`${PATHS.candidates}/${id}.md`] = candidateFile(id, answer, changed);
  }
  return { ...result, status: "contested", idMap, files, prompt: selectorPrompt({ ids: Object.keys(idMap) }), folder: SELECTOR_FOLDER, title: SELECTOR_TITLE, redactions };
}

/**
 * The record of the selection (selection.json): from `pack`, and for a contested one from the selector's `reply`, or from `failure`, the text that says why there is no reply. A reply that cannot be
 * parsed, and a failure, give the fallback; `fallback` and `error` say so. An unopposed final is `noncompetitive`; no eligible final is `noWinner`, and apply must refuse it.
 */
export function decide(packed, reply, { failure } = {}) {
  const pooled = Object.keys(packed.idMap).length;
  const record = { status: packed.status, chosenId: "", chosenLabel: null, why: "", idMap: packed.idMap, dropped: packed.dropped, nCandidates: pooled, fallback: false, error: "", noncompetitive: packed.noncompetitive, noWinner: false, redactions: packed.redactions };
  if (packed.status === "no-winner") return { ...record, noWinner: true, error: `no eligible final: ${packed.dropped.map((entry) => `${entry.label} (${entry.reason})`).join("; ") || "none was given"}` };
  if (packed.status === "unopposed") return { ...record, chosenId: "A", chosenLabel: packed.winner, why: "one eligible final: unopposed, not selected by a model" };
  const chosen = (id, extra) => ({ ...record, status: "selected", chosenId: id, chosenLabel: packed.idMap[id], ...extra });
  const labels = Object.values(packed.idMap);
  const stand = (why) => {
    const standIn = fallback(labels, why);
    return chosen(Object.keys(packed.idMap).find((id) => packed.idMap[id] === standIn.label), { fallback: true, error: standIn.error });
  };
  if (failure) return stand(failure);
  try {
    const { id, why } = parseChoice(reply, Object.keys(packed.idMap));
    return chosen(id, { why });
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    return stand(error);
  }
}

/** Writes the files of `pack` under `dir`; a path that leaves the folder is refused before anything is written. */
export function writeRoot(dir, files) {
  const root = resolve(dir);
  const targets = Object.entries(files).map(([path, text]) => {
    const target = resolve(root, path);
    if (!target.startsWith(root + sep)) refuse(`${path} is outside the folder`);
    return [target, text];
  });
  for (const [target, text] of targets) {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
}
