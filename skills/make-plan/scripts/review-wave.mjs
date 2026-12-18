#!/usr/bin/env node
// The review wave of make-plan on OpenCode: K fresh reviewers start from one snapshot of plan.md, their reports are read back and their exact replacements are merged.
// This file holds the pure steps (`lensesOf` and `confirmLensesOf`: the plan to the scopes of its reviewers; `parseEdits`: a reviewer's report to its edits; `mergeEdits`: the edits of all lenses to one plan)
// and the subcommands that use them: `start` (one fresh reviewer per lens, from one snapshot of the plan; later, for a lens whose report was rejected, one repair prompt to the same
// reviewer or a fresh one, at most three attempts), `collect` (the stored histories of those reviewers to one report per lens) and `apply` (the merged plan and the round file of the
// wave, from a decision bound to a preview).
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { briefOf, createChild, markdownSection, parseModel, promptChild, readSession, Refused } from "../../review-diff/scripts/start-reviewer.mjs";

export const EDITS_HEADING = "Proposed plan edits";
export const LABELS = ["blocker", "refinement"];

const EDIT_FIELDS = new Set(["id", "label", "anchor", "old", "new", "depends"]);

// ---- structure: headings outside code fences ----

const OPEN_FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const HEADING = /^ {0,3}(#{1,6})[ \t]+(.+?)[ \t]*$/;

/** The lines of `text` with their offsets; a line's end excludes its line break. */
function linesOf(text) {
  const lines = [];
  let from = 0;
  while (from <= text.length) {
    let to = text.indexOf("\n", from);
    const next = to < 0 ? text.length + 1 : to + 1;
    if (to < 0) to = text.length;
    const end = to > from && text[to - 1] === "\r" ? to - 1 : to;
    lines.push({ from, end, next: Math.min(next, text.length), text: text.slice(from, end) });
    from = next;
  }
  return lines;
}

/** Whether `line` closes a fence opened with `marker`: the same character, at least as long, nothing else on the line (CommonMark 4.5). */
const closes = (line, marker) => new RegExp(`^ {0,3}\\${marker[0]}{${marker.length},}[ \\t]*$`).test(line);

/** The lines of `text` outside code fences, with their offsets: an opener records the fence character and length, and only a same-character closer at least that long ends it. */
export function proseLines(text) {
  const out = [];
  let fence = null;
  for (const line of linesOf(text)) {
    if (fence) {
      if (closes(line.text, fence)) fence = null;
      continue;
    }
    const open = OPEN_FENCE.exec(line.text);
    if (open && !(open[1][0] === "`" && open[2].includes("`"))) { fence = open[1]; continue; }
    out.push(line);
  }
  return out;
}

/** Every ATX heading of `text` that is not inside a code fence: { level, title, from, next } with `next` the offset after the heading line. */
export function headingsOutsideFences(text) {
  const headings = [];
  for (const line of proseLines(text)) {
    const heading = HEADING.exec(line.text);
    if (heading) headings.push({ level: heading[1].length, title: heading[2], from: line.from, next: line.next });
  }
  return headings;
}

/** The body of the one `## <title>` section outside fences, up to the next heading of level 1 or 2; { body } or { reason }. */
function sectionBody(text, title) {
  const headings = headingsOutsideFences(text);
  const found = headings.filter((heading) => heading.level === 2 && heading.title === title);
  if (found.length === 0) return { reason: `the report has no "## ${title}" section outside a code fence` };
  if (found.length > 1) return { reason: `the report has ${found.length} "## ${title}" sections outside a code fence` };
  const after = headings.find((heading) => heading.level <= 2 && heading.from > found[0].from);
  return { body: text.slice(found[0].next, after ? after.from : text.length) };
}

// ---- decisions that plan.md lists ----

const DECISIONS_TITLE = "Decision needed from the user";
const LIST_ITEM = /^\s*(?:[-*]|\d+[.)])\s+/;

/**
 * The entries of the one `## Decision needed from the user` section outside fences, each as one line of text: a list item with its continuation lines, or a paragraph, judged by its
 * content after the list marker. A blank line, the next list item, a subordinate heading and a fenced block end an entry; `proseLines` drops a fence but keeps the offsets of the other
 * lines, so lines join only when their offsets are consecutive, and nothing is borrowed from the entry before or from the other side of a fence.
 */
function decisionEntries(plan) {
  const section = sectionBody(plan, DECISIONS_TITLE);
  if (section.reason) return [];
  const entries = [];
  let current = null;
  let previous = null;
  for (const line of proseLines(section.body)) {
    const consecutive = previous !== null && line.from === previous.next;
    previous = line;
    if (!line.text.trim() || HEADING.test(line.text)) { current = null; continue; }
    const item = LIST_ITEM.exec(line.text);
    if (item || !current || !consecutive) {
      current = [line.text.slice(item ? item[0].length : 0).trim()];
      entries.push(current);
    } else current.push(line.text.trim());
  }
  return entries.map((parts) => parts.join(" "));
}

/**
 * Whether `plan` lists the open question of lens `lensId`: its one level-2 `## Decision needed from the user` heading outside code fences holds an entry that does not start with
 * `None`, has text before the attribution and ends with the literal, case-sensitive `Asked by lens <lensId>.`, set off from that text by whitespace. The key is the lens and not
 * the wording, because the planner rewords the reviewer's question; the entry is not read to see whether it repeats the question (the owner reads the whole question in the warning).
 */
export function decisionsListed(plan, lensId) {
  const attribution = `Asked by lens ${lensId}.`;
  return decisionEntries(plan).some((entry) => {
    if (entry.startsWith("None") || !entry.endsWith(attribution)) return false;
    const before = entry.slice(0, -attribution.length);
    return before.trim() !== "" && /\s$/.test(before);
  });
}

const oneLine = (text) => String(text ?? "").replace(/\s+/g, " ").trim();
/** What a refusal or a failure adds to say where the question of a blocked lens goes. */
export const decisionHint = (lensId) => `list the question under ## ${DECISIONS_TITLE} in plan.md with an entry that names the lens ("Asked by lens ${lensId}."), before the round is published or after it through apply --record-later with the owner's authorization, never in plan.md directly`;
/** The one line that `apply --finalize` and the final check give for a lens that is listed: it holds the whole question, flattened. */
export const listedWarning = (lensId, blocked, questions) => `warning: lens ${lensId} is blocked on ${blocked.join(", ")}, which no reviewer verified; plan.md lists the decision under ## ${DECISIONS_TITLE}; the question stays open: ${oneLine(questions)}`;
const listedQuestionWarning = (lensId, questions) => `warning: lens ${lensId} asks the owner a question that is still open; plan.md lists the decision under ## ${DECISIONS_TITLE}; the question stays open: ${oneLine(questions)}`;

// ---- lenses ----

/** Nine reviewers ran at once in the earlier wave (measured, n=1 wave). */
export const MAX_LENSES = 9;
/** Largest scope, in characters of plan text, that one confirmation reviewer is given (guessed; a confirmation scope above it is split by touched phase). */
export const CONFIRM_MAX_CHARS = 60000;
const FIXED_LENSES = 3;

/** The sections of `skills/make-plan/SKILL.md` that hold the text of each lens: the script carries no lens text of its own. */
const LENS_HEADINGS = {
  phase: "#### Lens: one phase",
  criteria: "#### Lens: acceptance criteria and verification",
  requests: "#### Lens: network requests and steps that are hard to undo",
  order: "#### Lens: order, contradictions and requirement coverage",
  confirm: "#### Lens: confirmation of applied edits",
};

/** What the lenses divide: the `## Phase N` sections, the `Criterion:` lines and the `## End-to-end` section, all outside code fences. */
function planParts(text) {
  const headings = headingsOutsideFences(text);
  const end = (heading) => headings.find((other) => other.level <= heading.level && other.from > heading.from)?.from ?? text.length;
  const phases = headings.filter((heading) => heading.level === 2 && /^Phase \d+/.test(heading.title))
    .map((heading) => ({ n: Number(/^Phase (\d+)/.exec(heading.title)[1]), title: heading.title, from: heading.from, to: end(heading) }));
  const criteria = proseLines(text).filter((line) => /^Criterion:/.test(line.text)).map((line, i) => ({ index: i + 1, from: line.from, to: line.end }));
  const endToEnd = headings.filter((heading) => heading.level === 2 && heading.title === "End-to-end").map((heading) => ({ from: heading.from, to: end(heading) }))[0] ?? null;
  return { phases, criteria, endToEnd };
}

const phaseObligations = (phase) => [`A:P${phase.n}`, `B:P${phase.n}`];
const criterionObligation = (criterion) => `C:criterion-${criterion.index}`;
const WHOLE_PLAN = ["A:rest", "B:rest", "C:order", "C:requirements"];

/**
 * The lenses of one wave, generated from the plan: one per `## Phase N` section, merged in adjacent pairs of the smallest total size (the earliest pair on a tie)
 * until the phase lenses and the three fixed ones (V: criteria and verification, N: requests and steps that are hard to undo, O: order and requirement coverage)
 * fit `maxLenses`. Each lens is { id, kind, title, text, phases, ranges, obligations }; `text` is the lens section of `skill`, `ranges` the plan spans it owns
 * (none for N and O: they read the whole plan), `obligations` the ids that its report must give a verdict for. The plan text is not changed.
 */
export function lensesOf(plan, skill, { maxLenses = MAX_LENSES } = {}) {
  const { phases, criteria, endToEnd } = planParts(plan);
  if (!phases.length) throw new Error("plan.md: no `## Phase N` section.");
  const text = Object.fromEntries(["phase", "criteria", "requests", "order"].map((kind) => [kind, markdownSection(skill, LENS_HEADINGS[kind])]));
  const size = (group) => group.reduce((sum, phase) => sum + phase.to - phase.from, 0);
  const groups = phases.map((phase) => [phase]);
  while (groups.length > Math.max(1, maxLenses - FIXED_LENSES)) {
    let best = 0;
    for (let i = 1; i < groups.length - 1; i += 1) if (size(groups[i]) + size(groups[i + 1]) < size(groups[best]) + size(groups[best + 1])) best = i;
    groups.splice(best, 2, [...groups[best], ...groups[best + 1]]);
  }
  const lenses = groups.map((group) => {
    const [first, last] = [group[0], group.at(-1)];
    const single = group.length === 1;
    return {
      id: single ? `P${first.n}` : `P${first.n}-${last.n}`,
      kind: "phase",
      title: single ? first.title : `Phases ${first.n} to ${last.n}: ${group.map((phase) => phase.title.replace(/^Phase \d+:?\s*/, "")).join(", ")}`,
      text: text.phase,
      phases: group.map((phase) => phase.n),
      ranges: group.map(({ from, to }) => ({ from, to })),
      obligations: group.flatMap(phaseObligations),
    };
  });
  const outside = (criterion) => !endToEnd || criterion.from < endToEnd.from || criterion.to > endToEnd.to;
  lenses.push(
    { id: "V", kind: "criteria", title: "Acceptance criteria and verification", text: text.criteria, ranges: [...(endToEnd ? [endToEnd] : []), ...criteria.filter(outside).map(({ from, to }) => ({ from, to }))], obligations: [...criteria.map(criterionObligation), ...(endToEnd ? ["C:end-to-end"] : [])] },
    { id: "N", kind: "requests", title: "Network requests and steps that are hard to undo", text: text.requests, ranges: [], whole: true, obligations: ["C:requests"] },
    { id: "O", kind: "order", title: "Order, contradictions and requirement coverage", text: text.order, ranges: [], whole: true, obligations: WHOLE_PLAN },
  );
  return lenses;
}

/** The obligations that the plan has and no lens of `lenses` owns, in plan order: a scope ledger with any of them is refused. */
export function unassigned(plan, lenses) {
  const { phases, criteria, endToEnd } = planParts(plan);
  const owned = new Set(lenses.flatMap((lens) => lens.obligations));
  const expected = [...phases.flatMap(phaseObligations), ...criteria.map(criterionObligation), ...(endToEnd ? ["C:end-to-end"] : []), "C:requests", ...WHOLE_PLAN];
  return expected.filter((id) => !owned.has(id));
}

const backticked = (text) => [...text.matchAll(/`([^`\n]{3,})`/g)].map((match) => match[1]);

/**
 * The confirmation scopes from the exact ledger of applied edits (`mergeEdits(...).applied`, offsets in `oldPlan`) and the two plans.
 * { full, reason, lenses }. An edit inside one phase gives one lens `K` for that phase and for every other phase or criterion of `newPlan` that names
 * something the edit names in backticks; when one reviewer could not cover that set (`maxChars`) there is one lens per touched phase (`K<n>`).
 * Full coverage (the lenses of `lensesOf(newPlan)`, each carrying the edits) when an edit lies outside the phases, when the phases were added, removed,
 * renamed or reordered, or when the split would need more than `maxLenses` reviewers: a changed requirement or shared contract that cannot be delimited is not guessed.
 */
export function confirmLensesOf(oldPlan, newPlan, applied, skill, { maxChars = CONFIRM_MAX_CHARS, maxLenses = MAX_LENSES, later = [] } = {}) {
  const text = markdownSection(skill, LENS_HEADINGS.confirm);
  const afterwards = later.flatMap(({ edits }) => edits);
  if (applied.length === 0 && afterwards.length === 0) return { full: false, lenses: [], reason: "no edit was applied" };
  const before = planParts(oldPlan);
  const after = planParts(newPlan);
  const edits = [...applied, ...afterwards].map(({ id, label, old, new: replacement }) => ({ id, label, old, new: replacement }));
  const full = (reason) => ({ full: true, reason, lenses: lensesOf(newPlan, skill, { maxLenses }).map((lens) => ({ ...lens, confirm: true, edits })) });
  // the edits that the owner approved after the round have no place in its snapshot, so what they touch cannot be delimited
  if (afterwards.length) return full("the owner edited the plan after the round: those edits have no offsets in the reviewed snapshot");
  if (before.phases.length !== after.phases.length || before.phases.some((phase, i) => phase.title !== after.phases[i].title)) return full("the phases changed (added, removed, renamed or reordered)");
  const touched = new Map();
  for (const [i, edit] of applied.entries()) {
    const at = before.phases.findIndex((phase) => edit.start >= phase.from && edit.end <= phase.to);
    if (at < 0) return full(`the edit ${edit.id} lies outside the phases: its requirement or shared contract cannot be delimited`);
    touched.set(at, [...(touched.get(at) ?? []), edits[i]]);
  }
  const scopeOf = (indexes, own) => {
    const names = new Set(own.flatMap((edit) => [...backticked(edit.old), ...backticked(edit.new)]));
    const mentions = (from, to) => [...names].some((name) => newPlan.slice(from, to).includes(`\`${name}\``));
    const phases = new Set(indexes);
    after.phases.forEach((phase, i) => { if (mentions(phase.from, phase.to)) phases.add(i); });
    const criteria = after.criteria.filter((criterion) => mentions(criterion.from, criterion.to));
    return { phases: [...phases].sort((a, b) => a - b), criteria, edits: own };
  };
  const chars = (scope) => scope.phases.reduce((sum, i) => sum + after.phases[i].to - after.phases[i].from, 0) + scope.criteria.reduce((sum, criterion) => sum + criterion.to - criterion.from, 0);
  let scopes = [scopeOf([...touched.keys()], edits)];
  if (chars(scopes[0]) > maxChars && touched.size > 1) scopes = [...touched].map(([at, own]) => scopeOf([at], own));
  if (scopes.length > maxLenses) return full(`the confirmation needs ${scopes.length} lenses, more than ${maxLenses}`);
  const lenses = scopes.map((scope) => {
    const numbers = scope.phases.map((i) => after.phases[i].n);
    return {
      id: scopes.length === 1 ? "K" : `K${numbers[0]}`,
      kind: "confirm",
      title: "Confirmation of applied edits",
      text,
      phases: numbers,
      criteria: scope.criteria.map((criterion) => criterion.index),
      ranges: [...scope.phases.map((i) => ({ from: after.phases[i].from, to: after.phases[i].to })), ...scope.criteria.map(({ from, to }) => ({ from, to }))],
      edits: scope.edits,
      obligations: [...scope.phases.flatMap((i) => phaseObligations(after.phases[i])), ...scope.criteria.map(criterionObligation), ...scope.edits.map((edit) => `E:${edit.id}`)],
      confirm: true,
    };
  });
  return { full: false, reason: scopes.length === 1 ? "one reviewer covers the touched phases and their dependents" : "one lens per touched phase", lenses };
}

// ---- parseEdits ----

const unparseable = (reason) => ({ kind: "unparseable", edits: [], reason });

/** The JSON text of a body that is exactly one fenced block (no info string or `json`), or { reason }. */
function fencedJson(body) {
  const lines = linesOf(body.trim()).map((line) => line.text);
  const open = OPEN_FENCE.exec(lines[0] ?? "");
  if (!open || !/^(json)?[ \t]*$/i.test(open[2])) return { reason: 'the section is neither "None" nor one fenced JSON block' };
  const close = lines.findIndex((line, i) => i > 0 && closes(line, open[1]));
  if (close < 0) return { reason: "the fenced JSON block is not closed" };
  if (lines.slice(close + 1).some((line) => line.trim() !== "")) return { reason: "there is text after the fenced JSON block: the section holds exactly one block" };
  return { json: lines.slice(1, close).join("\n") };
}

const wellFormed = (value) => typeof value === "string" && value.isWellFormed();

/**
 * The edits a reviewer's report proposes. { kind: "none", edits: [] } for `None`, { kind: "edits", edits } for one fenced JSON object
 * {"edits":[{"id","label","anchor","old","new","depends"}]}, { kind: "unparseable", edits: [], reason } for everything else: a malformed
 * or partly valid block is unusable as a whole and never turns into fewer edits or into none. An edit without a label counts as a blocker (`unlabeled: true`).
 */
export function parseEdits(report) {
  const section = sectionBody(report, EDITS_HEADING);
  if (section.reason) return unparseable(section.reason);
  const body = section.body.trim();
  if (/^None\.?$/.test(body)) return { kind: "none", edits: [] };
  const block = fencedJson(body);
  if (block.reason) return unparseable(block.reason);
  let data;
  try { data = JSON.parse(block.json); } catch (error) { return unparseable(`the fenced block is not JSON: ${error.message}`); }
  if (data === null || typeof data !== "object" || Array.isArray(data) || Object.keys(data).join() !== "edits") return unparseable('the JSON must be one object with the single key "edits"');
  if (!Array.isArray(data.edits) || data.edits.length === 0) return unparseable('"edits" must be a non-empty list: write None when there is nothing to change');
  const seen = new Set();
  const edits = [];
  for (const [i, raw] of data.edits.entries()) {
    const at = `edit ${i + 1}`;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return unparseable(`${at} is not an object`);
    const unknown = Object.keys(raw).find((key) => !EDIT_FIELDS.has(key));
    if (unknown !== undefined) return unparseable(`${at} has the unknown field "${unknown}"`);
    if (typeof raw.id !== "string" || raw.id === "") return unparseable(`${at} needs a non-empty string "id"`);
    if (seen.has(raw.id)) return unparseable(`the edit id ${raw.id} is used twice`);
    seen.add(raw.id);
    if (typeof raw.old !== "string" || typeof raw.new !== "string") return unparseable(`edit ${raw.id}: "old" and "new" must be strings`);
    if (raw.label !== undefined && !LABELS.includes(raw.label)) return unparseable(`edit ${raw.id}: "label" must be blocker or refinement`);
    if (raw.anchor !== undefined && typeof raw.anchor !== "string") return unparseable(`edit ${raw.id}: "anchor" must be a string`);
    const depends = raw.depends ?? [];
    if (!Array.isArray(depends) || depends.some((id) => typeof id !== "string")) return unparseable(`edit ${raw.id}: "depends" must be a list of ids`);
    for (const [name, value] of [["id", raw.id], ["anchor", raw.anchor ?? ""], ["old", raw.old], ["new", raw.new], ...depends.map((id) => ["depends", id])]) {
      if (!wellFormed(value)) return unparseable(`edit ${raw.id}: "${name}" does not survive UTF-8 (an unpaired surrogate): it cannot be applied byte for byte`);
    }
    edits.push({ id: raw.id, label: raw.label ?? "blocker", unlabeled: raw.label === undefined, anchor: raw.anchor ?? "", old: raw.old, new: raw.new, depends: [...depends] });
  }
  return { kind: "edits", edits };
}

// ---- mergeEdits ----

const RANK = { blocker: 0, refinement: 1 };

function occurrences(bytes, needle) {
  const at = [];
  for (let i = bytes.indexOf(needle); i >= 0; i = bytes.indexOf(needle, i + 1)) at.push(i);
  return at;
}

const before = (a, b) => a.rank - b.rank || a.lensIndex - b.lensIndex || a.order - b.order;
const overlap = (a, b) => a.start < b.end && b.start < a.end;

/**
 * Merges the edits of every lens into one plan. `reports` is [{ lens, edits }] in lens order, the edits as `parseEdits` returns them.
 * Each edit is applied only where its old text occurs exactly once in the plan and exactly once in the current bytes, at the place the original match had.
 * Identical replacements are applied once (the stronger label stays); edits whose original ranges overlap are deferred until `select` names one of them;
 * an edit depends on the edits it names (a refused, skipped or deferred prerequisite refuses or defers its dependents) and a dependency group is applied whole or not at all.
 * Order: blockers first, then lens order and report order, only among groups the dependencies do not order.
 * Ids are qualified by lens (`P1/e1`). Returns { bytes, text, applied, refused, deferred, duplicates, skipped }.
 */
export function mergeEdits(plan, reports, { skip = [], select = [] } = {}) {
  const original = Buffer.isBuffer(plan) ? plan : Buffer.from(plan, "utf8");
  const lenses = new Set();
  const entries = [];
  for (const [lensIndex, { lens, edits }] of reports.entries()) {
    if (lenses.has(lens)) throw new Error(`the lens ${lens} is given twice`);
    lenses.add(lens);
    for (const [order, edit] of edits.entries()) {
      entries.push({ qid: `${lens}/${edit.id}`, lens, lensIndex, order, localId: edit.id, label: edit.label, rank: RANK[edit.label] ?? 0, old: Buffer.from(edit.old, "utf8"), new: Buffer.from(edit.new, "utf8"), localDeps: edit.depends, deps: new Set(), state: "live", reason: "", start: -1, end: -1 });
    }
  }
  const byQid = new Map(entries.map((entry) => [entry.qid, entry]));
  const skipSet = new Set(skip);
  const skipped = [];
  const fail = (entry, state, reason) => { entry.state = state; entry.reason = reason; };

  // each edit alone: the skip list, its texts, its place in the plan and its dependencies
  for (const entry of entries) {
    const lens = entry.lens;
    if (skipSet.has(entry.qid)) skipped.push(entry.qid);
    if (entry.old.length === 0) fail(entry, "refused", "the old text is empty: anchor an insertion with unchanged text");
    else if (entry.old.equals(entry.new)) fail(entry, "refused", "the old and the new text are the same (an unchanged replacement)");
    else {
      const found = occurrences(original, entry.old);
      if (found.length !== 1) fail(entry, "refused", `the old text is found ${found.length} times in the plan, not exactly once`);
      else { entry.start = found[0]; entry.end = found[0] + entry.old.length; }
    }
    for (const id of entry.localDeps) {
      if (entry.state !== "live") break;
      if (id === entry.localId) fail(entry, "refused", "it depends on itself");
      else if (!byQid.has(`${lens}/${id}`)) fail(entry, "refused", `it depends on ${id}, which is not in the report`);
    }
  }

  // identical replacements from any lens are one edit: the stronger label, then the lens order, names it
  const canonicalOf = new Map();
  const groups = new Map();
  for (const entry of entries) if (entry.state === "live") {
    const key = `${entry.start}:${entry.end}:${entry.new.toString("hex")}`;
    groups.set(key, [...(groups.get(key) ?? []), entry]);
  }
  const duplicates = [];
  for (const members of groups.values()) {
    const canonical = [...members].sort(before)[0];
    canonical.label = members.some((member) => member.label === "blocker") ? "blocker" : "refinement";
    canonical.rank = RANK[canonical.label];
    canonical.sources = members.map((member) => member.qid);
    for (const member of members) {
      canonicalOf.set(member.qid, canonical);
      if (member !== canonical) { member.state = "duplicate"; duplicates.push({ id: member.qid, of: canonical.qid }); }
    }
  }
  // every dependency names the edit it was folded into; a prerequisite folded into the very edit that needs it is no dependency on itself
  const owner = (qid) => canonicalOf.get(qid) ?? byQid.get(qid);
  for (const member of entries) if (canonicalOf.has(member.qid)) {
    const canonical = canonicalOf.get(member.qid);
    for (const id of member.localDeps) {
      const target = owner(`${member.lens}/${id}`);
      if (target !== canonical) canonical.deps.add(target.qid);
    }
  }

  // cycles in the graph of the edits as folded
  const live = () => entries.filter((entry) => entry.state === "live");
  const reaches = (from, goal, seen = new Set()) => [...from.deps].some((qid) => {
    const next = byQid.get(qid);
    if (next === goal) return true;
    if (seen.has(qid)) return false;
    seen.add(qid);
    return reaches(next, goal, seen);
  });
  for (const entry of live()) if (reaches(entry, entry)) fail(entry, "refused", "it is in a dependency cycle");

  const settle = () => {
    for (let again = true; again; ) {
      again = false;
      for (const entry of live()) {
        for (const qid of entry.deps) {
          const need = byQid.get(qid);
          if (need.state === "live") continue;
          const word = skipSet.has(need.qid) || need.state === "skipped" ? "skipped" : need.state;
          fail(entry, need.state === "deferred" ? "deferred" : "refused", `it depends on ${qid}, which is ${word}`);
          again = true;
          break;
        }
      }
    }
  };
  for (const entry of live()) if (skipSet.has(entry.qid) || entry.sources?.some((qid) => skipSet.has(qid))) fail(entry, "skipped", "skipped by the main agent");
  settle();

  // competing overlaps wait for an explicit choice
  const selected = new Set(select.map((qid) => owner(qid)?.qid ?? qid));
  const standing = live();
  for (const entry of standing) {
    const rivals = standing.filter((other) => other !== entry && overlap(entry, other));
    if (rivals.length === 0) continue;
    const chosen = rivals.find((other) => selected.has(other.qid));
    if (selected.has(entry.qid) && !chosen) continue;
    if (chosen && !selected.has(entry.qid)) fail(entry, "refused", `it overlaps the selected ${chosen.qid}`);
    else fail(entry, "deferred", `it overlaps ${rivals.map((other) => other.qid).join(", ")}: select one of the competing edits`);
  }
  settle();

  // dependency groups, in priority order; each applied whole or not at all
  const rest = live();
  const unitOf = new Map(rest.map((entry) => [entry, entry]));
  const find = (entry) => { while (unitOf.get(entry) !== entry) entry = unitOf.get(entry); return entry; };
  for (const entry of rest) for (const qid of entry.deps) unitOf.set(find(entry), find(byQid.get(qid)));
  const units = new Map();
  for (const entry of rest) units.set(find(entry), [...(units.get(find(entry)) ?? []), entry]);
  const priority = (members) => ({ rank: Math.min(...members.map((m) => m.rank)), lensIndex: Math.min(...members.map((m) => m.lensIndex)), order: Math.min(...members.map((m) => m.order)) });
  const ordered = [...units.values()].sort((a, b) => before(priority(a), priority(b)));

  let current = Buffer.from(original);
  let done = [];
  const sequence = (members) => {
    const left = new Set(members);
    const out = [];
    while (left.size) {
      const next = [...left].filter((entry) => [...entry.deps].every((qid) => !left.has(byQid.get(qid)))).sort(before)[0];
      out.push(next);
      left.delete(next);
    }
    return out;
  };
  for (const members of ordered) {
    let trial = current;
    const applied = [...done];
    let failure = null;
    for (const entry of sequence(members)) {
      const shift = applied.filter((other) => other.end <= entry.start).reduce((sum, other) => sum + other.new.length - other.old.length, 0);
      const at = entry.start + shift;
      if (!trial.subarray(at, at + entry.old.length).equals(entry.old)) { failure = [entry, "after the edits before it, its old text is no longer at its place"]; break; }
      const found = occurrences(trial, entry.old);
      if (found.length !== 1) { failure = [entry, `after the edits before it, the old text is found ${found.length} times, not exactly once`]; break; }
      trial = Buffer.concat([trial.subarray(0, at), entry.new, trial.subarray(at + entry.old.length)]);
      applied.push(entry);
    }
    if (failure) {
      for (const entry of members) fail(entry, "refused", entry === failure[0] ? failure[1] : `its dependency group is refused whole: ${failure[0].qid} failed`);
      continue;
    }
    current = trial;
    done = applied;
  }

  const report = (state) => entries.filter((entry) => entry.state === state).map(({ qid, reason }) => ({ id: qid, reason }));
  return {
    bytes: current,
    text: current.toString("utf8"),
    applied: done.map((entry) => ({ id: entry.qid, lens: entry.lens, label: entry.label, start: entry.start, end: entry.end, old: entry.old.toString("utf8"), new: entry.new.toString("utf8"), depends: [...entry.deps], sources: entry.sources ?? [entry.qid] })),
    refused: report("refused"),
    deferred: report("deferred"),
    duplicates,
    skipped,
  };
}

// ---- start: one fresh reviewer per lens, and the repair of a rejected report ----

const HERE = dirname(fileURLToPath(import.meta.url));
const SKILL_PATH = join(HERE, "..", "SKILL.md");
const LEDGER = "wave.json";
const START_USAGE = "usage: review-wave.mjs start <plan folder> --round <n> --snapshot <dir> --checkout <path> [--rounds <n>] [--model <providerID/modelID[#variant]>] [--parent <ses_...>] [--opencode <program>] [--only <lens id>] [--dry-run <dir>] [--confirm-since <old snapshot dir>]";
const START_OPTIONS = { "--round": "round", "--snapshot": "snapshot", "--checkout": "checkout", "--rounds": "rounds", "--model": "model", "--parent": "parent", "--opencode": "opencode", "--only": "only", "--dry-run": "dryRun", "--confirm-since": "confirmSince" };
/** How many times the same id may be sent to the same operation of one attempt: the first send and one retry. */
const MAX_SENDS = 2;
/** Attempts per lens: the first and two more, each a repair prompt to the child that wrote an unusable report or a fresh child (a repair is an attempt too). */
const MAX_ATTEMPTS_PER_LENS = 3;
/** The section of the skill that holds the repair text: the script carries no reviewer text of its own. */
const REPAIR_HEADING = "### The repair prompt";
/** How much of the reason of a rejected report the repair prompt quotes; the whole reason stays in the ledger. */
const REPAIR_REASON_CHARS = 500;

class Usage extends Error {}
export class Refusal extends Error {}
const usage = (text, help = START_USAGE) => {
  throw new Usage(`${text}\n${help}`);
};
const refuse = (text) => {
  throw new Refusal(text);
};
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
/** Every attempt that the ledger of a wave run commits, as { round, lens, n, sessionID, promptID }: the set that files-read.mjs and the checker both bind a list to. */
export const committedAttempts = (ledger) => Object.entries(ledger?.waves ?? {}).flatMap(([round, wave]) => Object.entries(wave?.lenses ?? {}).flatMap(([lens, entry]) => (entry?.attempts ?? [])
  .map((attempt) => ({ round, lens, n: attempt.n, sessionID: attempt.sessionID, promptID: attempt.promptID }))));
export const attemptSetDigest = (attempts) => sha256(attempts.map(({ round, lens, n, sessionID, promptID }) => [round, lens, n, sessionID, promptID].join(":")).sort().join("\n"));
const modelRef = ({ providerID, id, variant }) => `${providerID}/${id}${variant ? `#${variant}` : ""}`;

/** The plan folder and the `--name value` pairs of `argv`, each name one of `table`, none twice. */
function parseOptions(argv, table, help) {
  const [folder, ...rest] = argv;
  if (!folder || folder.startsWith("--")) usage("the plan folder is required", help);
  const options = {};
  for (let i = 0; i < rest.length; i += 2) {
    const key = table[rest[i]];
    if (!key) usage(`unknown argument: ${rest[i]}`, help);
    if (rest[i + 1] === undefined || rest[i + 1].startsWith("--")) usage(`${rest[i]} needs a value`, help);
    if (key in options) usage(`${rest[i]} given twice`, help);
    options[key] = rest[i + 1];
  }
  return { folder, options };
}

function parseStart(argv) {
  const { folder, options } = parseOptions(argv, START_OPTIONS, START_USAGE);
  for (const key of ["round", "snapshot", "checkout"]) if (!options[key]) usage(`--${key} is required`);
  for (const key of ["round", "rounds"]) if (key in options && !/^[1-9]\d{0,2}$/.test(options[key])) usage(`--${key} is a positive number`);
  return { folder, ...options, round: Number(options.round), ...(options.rounds ? { rounds: Number(options.rounds) } : {}) };
}

function readText(path, what) {
  let bytes;
  try {
    bytes = readFileSync(path);
  } catch (error) {
    return refuse(`cannot read ${what} (${path}): ${error.code ?? error.message}`);
  }
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    refuse(`${what} (${path}) is not valid UTF-8`);
  }
  if (!bytes.toString("utf8").trim()) refuse(`${what} (${path}) is empty`);
  return bytes.toString("utf8");
}

const backtickRun = (text) => Math.max(0, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
const lineOf = (plan, offset) => plan.slice(0, offset).split("\n").length;

/** The part of a lens's brief that is generated: its id and title, its obligations and scope, the edits it confirms, then its text from the skill. */
function lensText(lens, plan) {
  const out = [`## Your lens: ${lens.id}: ${lens.title}`, "", `Your obligation ids: ${lens.obligations.join(", ")}.`];
  if (lens.whole) out.push("Your scope in the plan: the whole plan.");
  else {
    const spans = lens.ranges.map(({ from, to }) => `lines ${lineOf(plan, from)} to ${lineOf(plan, Math.max(from, to - 1))}`);
    out.push(`Your scope in the plan: ${spans.join("; ")} of \`## The plan\` in this brief${lens.phases?.length ? ` (phases ${lens.phases.join(", ")})` : ""}.`);
  }
  if (lens.edits?.length) {
    const json = JSON.stringify(lens.edits.map(({ id, label, old, new: replacement }) => ({ id, label, old, new: replacement })), null, 2);
    const fence = "`".repeat(Math.max(3, backtickRun(json) + 1));
    out.push("", "The edits applied since the snapshot that this review follows (label, exact old text, exact new text):", "", `${fence}json`, json, fence);
  }
  return `${out.join("\n")}\n\n${lens.text}`;
}

/** The brief of one lens: the same parts as `start-reviewer.mjs` takes, assembled by its own code. */
function briefFor(lens, ctx) {
  const queue = [`Independent review pass: review the current plan.\nPlan run: ${ctx.folder}\nCheckout: ${ctx.checkout}\n`, lensText(lens, ctx.plan)];
  const parts = [
    { name: "--text", values: ["-"] },
    { name: "--section", values: ["The plan", join(ctx.snapshot, "plan.md")] },
    ...(ctx.hasList ? [{ name: "--section", values: ["The list of files read", join(ctx.snapshot, "files-read.md")] }] : []),
    { name: "--section", values: ["The request and the owner's answers (00-request.md)", join(ctx.folder, "00-request.md")] },
    { name: "--section", values: ["The helper reports (01-research.md)", join(ctx.folder, "01-research.md")] },
    { name: "--md", values: [SKILL_PATH, "### The text part of a reviewer's brief"] },
    { name: "--md", values: [SKILL_PATH, "### The edit format"] },
    { name: "--text", values: ["-"] },
  ];
  try {
    return briefOf(parts, () => Buffer.from(queue.shift()));
  } catch (error) {
    if (error instanceof Refused) refuse(error.message);
    throw error;
  }
}

// ---- the operator's budget and the run ledger ----

/** The file that authorizes spending. It is the operator's: the plan folder, `wave.json` and the command line cannot raise what it allows. */
function budgetFile(env) {
  return env.APANA_WAVE_BUDGET_FILE || join(env.HOME || homedir(), ".config", "opencode", "apana-make-plan-wave-budget.json");
}

/** The approval of the operator's file that covers this model, round count and parent, or a refusal that names the field that differs. */
function approvalFor(env, { model, rounds, parent }) {
  const path = budgetFile(env);
  let file;
  try {
    file = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    return refuse(`no operator budget: ${path} cannot be read (${error.code ?? error.message}); the wave sends nothing without one`);
  }
  const approvals = Array.isArray(file?.approvals) && file.version === 1 ? file.approvals : [];
  const byModel = approvals.filter((approval) => approval?.model === model);
  if (!byModel.length) refuse(`the operator budget ${path} has no approval for the model ${model}`);
  const byRounds = byModel.filter((approval) => approval.rounds === rounds);
  if (!byRounds.length) refuse(`the operator budget ${path} has no approval for ${rounds} configured rounds with ${model}`);
  const found = byRounds.find((approval) => !approval.parent || approval.parent === parent);
  if (!found) refuse(`the operator budget ${path} approves ${model} only for another parent session than ${parent}`);
  for (const key of ["maxAttempts", "maxCreatePosts", "maxPromptPosts"]) if (!Number.isInteger(found[key]) || found[key] < 0) refuse(`the operator budget ${path} has no valid ${key}`);
  return found;
}

// ---- the route: the server a wave talks to and the database that holds the histories of that server ----

/** The only servers a wave may send a brief to: this machine. */
const LOOPBACK_SERVER = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):[1-9]\d{0,4}$/;

/**
 * The operator's evidence of the server a wave must use and of the database that server opened, written by whoever launched the server
 * (`APANA_WAVE_ROUTE_FILE`): `{ "version": 1, "server": "http://127.0.0.1:<port>", "db": "<absolute opencode.db>" }`. The plan folder, `wave.json` and the
 * command line cannot name or change it, and the server's password is never part of it (it stays in the environment of `opencode api`).
 * No variable: the host's default route, as before. A file that cannot be read, is malformed or names a missing database refuses.
 */
export function routeEvidence(env) {
  const path = env.APANA_WAVE_ROUTE_FILE;
  if (!path) return null;
  let file;
  try {
    file = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    return refuse(`the route evidence ${path} cannot be read (${error.code ?? error.message})`);
  }
  if (file?.version !== 1 || !LOOPBACK_SERVER.test(file.server ?? "") || !isAbsolute(file.db ?? "")) {
    refuse(`the route evidence ${path} must be {"version": 1, "server": "http://127.0.0.1:<port>", "db": "<absolute path of opencode.db>"}`);
  }
  let db;
  try {
    db = realpathSync(file.db);
  } catch {
    return refuse(`the database of the route evidence (${file.db}) does not exist`);
  }
  return { server: file.server, db, path };
}

const canonical = (path) => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

/** What `wave.json` records of the route, and what the evidence of this call says; a run never changes route. */
const routeRecord = (route) => (route ? { server: route.server, db: route.db } : null);
function sameRoute(ledger, route) {
  if (JSON.stringify(ledger.route ?? null) !== JSON.stringify(routeRecord(route))) {
    refuse(`this run was started on ${ledger.route ? `the server ${ledger.route.server} with the database ${ledger.route.db}` : "the host's default route"}, not on ${route ? `${route.server} with ${route.db}` : "the host's default route"}`);
  }
}

/**
 * Before the first POST: the database of the route must hold the parent session, in the directory the wave works in. A server and a database
 * that are not the same host have no such parent together, so the pair is refused here and nothing is sent.
 */
function bindRoute(route, { parent, checkout }, env) {
  const run = spawnSync("python3", ["-B", READS, "--db", route.db, "--parent", parent], { encoding: "utf8", env });
  if (run.status !== 0 || !run.stdout) refuse(`cannot read the database of the route (${route.db}): ${(run.stderr || run.error?.message || `exit ${run.status}`).trim()}`);
  let found;
  try {
    found = JSON.parse(run.stdout).parent;
  } catch {
    return refuse(`the database of the route (${route.db}) did not answer for the parent session`);
  }
  if (!found?.exists) refuse(`the database ${route.db} does not hold the parent session ${parent}: the server ${route.server} and this database are not the same host`);
  if (canonical(found.directory ?? "") !== canonical(checkout)) refuse(`the parent session ${parent} runs in ${found.directory} in the database ${route.db}, not in the checkout ${checkout}`);
}

/**
 * Still before the first POST: the server of the route must itself hold the parent, in the checkout. The database and the server of a route
 * come from one piece of evidence, and nothing but the server can show that it opened that database, so one read of the parent refuses a pair
 * that is not one host (the first create would otherwise be sent to a server that has no such parent). One request more per start.
 */
function bindServer(target, route, { parent, checkout }) {
  let found;
  try {
    found = readSession(target, parent);
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    return refuse(error.uncertain === false
      ? `the server ${route.server} does not hold the parent session ${parent}: it and the database ${route.db} are not the same host`
      : `cannot read the parent session ${parent} from the server ${route.server}: ${error.message}`);
  }
  if (found?.id !== parent) refuse(`the server ${route.server} answered with ${found?.id ?? "no session"} for the parent session ${parent}`);
  const directory = found.location?.directory ?? "";
  if (canonical(directory) !== canonical(checkout)) refuse(`the server ${route.server} runs the parent session ${parent} in ${directory || "no directory"}, not in the checkout ${checkout}`);
}

const loadLedger = (folder) => (existsSync(join(folder, LEDGER)) ? JSON.parse(readFileSync(join(folder, LEDGER), "utf8")) : null);

function saveLedger(folder, ledger) {
  const target = join(folder, LEDGER);
  const temporary = `${target}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(ledger, null, 2)}\n`);
  renameSync(temporary, target);
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
};

/** One writer at a time per run folder; a guard left by a process that no longer exists is taken over. Returns the release function. */
export function acquire(folder) {
  const dir = join(folder, "wave.lock");
  try {
    mkdirSync(dir);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const pid = Number(readFileSync(join(dir, "owner"), "utf8").trim());
    if (Number.isInteger(pid) && pid > 0 && alive(pid)) refuse(`another review-wave command (process ${pid}) holds the wave guard of ${folder}; run this one after it ends`);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir);
  }
  writeFileSync(join(dir, "owner"), String(process.pid));
  return () => rmSync(dir, { recursive: true, force: true });
}

const newId = (prefix) => {
  const alphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  const tail = [...randomBytes(14)].map((byte) => alphabet[byte % alphabet.length]).join("");
  return `${prefix}_${Date.now().toString(16).padStart(12, "0")}${tail}`;
};

/** The longest brief that one argument of `opencode api` can carry here; `APANA_WAVE_MAX_BRIEF_BYTES` can only lower it. */
function maxBriefBytes(env) {
  let limit = 120_000;
  if (process.platform === "darwin") {
    const run = spawnSync("getconf", ["ARG_MAX"], { encoding: "utf8" });
    const max = Number.parseInt(run.stdout, 10);
    limit = Math.floor((Number.isInteger(max) ? max : 262_144) * 0.8);
  }
  const lower = Number(env.APANA_WAVE_MAX_BRIEF_BYTES);
  return Number.isInteger(lower) && lower > 0 ? Math.min(limit, lower) : limit;
}

/** The variant of a receipt against the requested one; OpenCode 2.5.1 names `default` the variant of a model that was asked for without one. */
const sameVariant = (receipt, requested) => (requested ? receipt === requested : receipt == null || receipt === "default");

/** What is wrong with a create receipt, or null: the child is the reserved one, a child of this parent, at the checkout, on the requested model. */
function createMismatch(receipt, attempt, ctx) {
  if (!receipt || typeof receipt !== "object") return "the server returned no session";
  if (receipt.id !== attempt.sessionID) return `child id ${receipt.id} instead of the reserved ${attempt.sessionID}`;
  if (receipt.parentID !== ctx.parent) return `parent ${receipt.parentID} instead of ${ctx.parent}`;
  if (receipt.location?.directory !== ctx.checkout) return `location ${receipt.location?.directory} instead of the checkout ${ctx.checkout}`;
  const model = receipt.model;
  if (!model || model.providerID !== ctx.model.providerID || model.id !== ctx.model.id || !sameVariant(model.variant, ctx.model.variant)) return `model ${model ? modelRef(model) : "none"} instead of ${modelRef(ctx.model)}`;
  return null;
}

/** What is wrong with a prompt receipt, or null: the reserved message of the reserved child with exactly the brief that was sent. */
function promptMismatch(receipt, attempt, brief) {
  if (!receipt || typeof receipt !== "object") return "the server returned no message";
  if (receipt.id !== attempt.promptID) return `message id ${receipt.id} instead of the reserved ${attempt.promptID}`;
  if (receipt.sessionID !== attempt.sessionID) return `session ${receipt.sessionID} instead of ${attempt.sessionID}`;
  if (receipt.payload?.text !== brief) return "the text of the message is not the brief that was sent";
  return null;
}

/** The lenses of this round, by the plan or by the edits that the previous round applied. */
function lensesFor(ctx, ledger) {
  if (ctx.confirmSince === undefined) return lensesOf(ctx.plan, ctx.skill);
  const previous = ledger?.waves?.[String(ctx.round - 1)];
  if (!previous?.committed) refuse(`round ${ctx.round - 1} is not committed: a confirmation needs its applied-edit ledger`);
  const oldPlan = readText(join(ctx.confirmSince, "plan.md"), "the plan of the previous snapshot");
  if (sha256(oldPlan) !== previous.snapshotSha256) refuse(`${ctx.confirmSince} is not the snapshot that round ${ctx.round - 1} reviewed`);
  const applied = previous.applied ?? [];
  const confirmation = confirmLensesOf(oldPlan, ctx.plan, applied, ctx.skill, { later: previous.later ?? [] });
  if (!confirmation.lenses.length) refuse(`nothing to confirm: ${confirmation.reason}`);
  return confirmation.lenses;
}

/** Which lens ids to work on and what the wave of this round would send. Pure: reads no server and writes nothing. */
function prepare(options, env, ledger) {
  const folder = realpathSync(resolve(options.folder));
  const snapshot = resolve(options.snapshot);
  const plan = readText(join(snapshot, "plan.md"), "the snapshot plan");
  const ctx = {
    folder, snapshot, plan, round: options.round, checkout: options.checkout, skill: readFileSync(SKILL_PATH, "utf8"),
    hasList: existsSync(join(snapshot, "files-read.md")), confirmSince: options.confirmSince ? resolve(options.confirmSince) : undefined,
  };
  readText(join(folder, "00-request.md"), "00-request.md");
  readText(join(folder, "01-research.md"), "01-research.md");
  const lenses = lensesFor(ctx, ledger);
  if (options.only && !lenses.some((lens) => lens.id === options.only)) refuse(`no lens ${options.only} in this wave (${lenses.map((lens) => lens.id).join(", ")})`);
  const briefs = new Map(lenses.map((lens) => [lens.id, briefFor(lens, ctx)]));
  return { ctx, lenses, briefs };
}

function dryRun(options, env, write) {
  const ledger = options.confirmSince ? loadLedger(realpathSync(resolve(options.folder))) : null;
  const { lenses, briefs } = prepare(options, env, ledger);
  const out = resolve(options.dryRun);
  mkdirSync(out, { recursive: true });
  for (const lens of lenses) {
    const { brief, summary } = briefs.get(lens.id);
    writeFileSync(join(out, `brief-${lens.id}.md`), brief);
    write({ ok: true, dryRun: true, lens: lens.id, path: join(out, `brief-${lens.id}.md`), chars: summary.chars, sha256: summary.sha256 });
  }
  write({ summary: true, dryRun: true, round: options.round, lenses: lenses.length });
  return 0;
}

/** The check of the round against the ledger, under the guard; returns the wave record of this round. */
function admit(ledger, options, ctx, snapshotSha256, approval) {
  if (options.rounds !== undefined && options.rounds !== ledger.rounds) refuse(`the round count of this run is ${ledger.rounds}, not ${options.rounds}: it cannot change once the wave has started`);
  const limit = ledger.rounds + 1;
  if (options.round > limit) refuse(`round ${options.round} is past the limit: ${ledger.rounds} configured rounds plus one confirmation`);
  if (options.round > 1) {
    const previous = ledger.waves[String(options.round - 1)];
    if (!previous) refuse(`round ${options.round - 1} has not been started: rounds run in order`);
    if (!previous.committed) refuse(`round ${options.round - 1} is not committed: publish its edits first`);
  }
  const confirming = options.round === ledger.rounds + 1;
  if (confirming !== (options.confirmSince !== undefined)) refuse(confirming ? "the round after the configured count is the confirmation round: pass --confirm-since <the snapshot of the previous round>" : "--confirm-since belongs only to the confirmation round");
  if (confirming) {
    const last = ledger.waves[String(ledger.rounds)];
    const edits = [...(last.applied ?? []), ...(last.later ?? []).flatMap(({ edits: approved }) => approved)];
    if (!edits.some((edit) => edit.label === "blocker")) refuse("no confirmation round: the edits applied after the last configured round include no [blocker]");
  }
  const wave = ledger.waves[String(options.round)];
  if (wave && wave.snapshotSha256 !== snapshotSha256) refuse(`round ${options.round} already started on another snapshot (${wave.snapshotSha256.slice(0, 12)}): it cannot be started on this one`);
  if (ledger.model !== options.model) refuse(`the model of this run is ${ledger.model}, not ${options.model}`);
  if (ledger.checkout !== options.checkout) refuse(`the checkout of this run is ${ledger.checkout}, not ${options.checkout}`);
  return wave ?? (ledger.waves[String(options.round)] = { snapshotSha256, snapshotDir: ctx.snapshot, parent: ledger.parent, confirm: confirming, lenses: {} });
}

// ---- the repair of a rejected report: one more prompt to the child that wrote it ----

/**
 * The text of a repair prompt: the `### The repair prompt` section of the skill, then the reason that the report was rejected, as one quoted line (line breaks flattened, cut at
 * `REPAIR_REASON_CHARS` with `[shortened]` after it when it was cut). The reason can carry names that the reviewer wrote, so it is data after the instruction and never the instruction.
 * Pure: the same skill and reason give the same bytes, which is how a refused repair is sent again with the id and the text it had.
 */
function repairText(skill, reason) {
  let section;
  try {
    section = markdownSection(skill, REPAIR_HEADING);
  } catch (error) {
    if (error instanceof Refused) refuse(error.message);
    throw error;
  }
  const flat = String(reason ?? "").replace(/\s+/g, " ").trim();
  let shown = flat.slice(0, REPAIR_REASON_CHARS);
  if (/[\ud800-\udbff]$/.test(shown)) shown = shown.slice(0, -1);
  return `${section}\n> ${shown}${shown.length < flat.length ? " [shortened]" : ""}\n`;
}

/** What the stored row of a child says against the approved run (model, variant, checkout), or null: a repair goes only to a child that is still the one that was created. */
function rowProblem(facts, ledger) {
  const wanted = parseModel(ledger.model);
  const model = facts.model;
  if (!model || model.providerID !== wanted.providerID || model.id !== wanted.id) return `the stored model of the child is ${model ? modelRef(model) : "none"}, not ${modelRef(wanted)}`;
  if (!sameVariant(model.variant, wanted.variant)) return `the stored variant of the child is ${model.variant ?? "none"}, not ${wanted.variant ?? "the default"}`;
  if (canonical(facts.directory ?? "") !== canonical(ledger.checkout)) return `the stored directory of the child is ${facts.directory ?? "none"}, not the checkout ${ledger.checkout}`;
  return null;
}

/**
 * What the stored messages of a child say against the turn of the rejected report `source`, or null: its prompt as it was sent, then one successful run whose last reply is the
 * reply that `collect` read, and nothing else (no user or synthetic input, no other run) up to `until`, the id of the repair prompt, or up to the end when there is none yet.
 */
function turnProblem(messages, source, until) {
  const from = messages.findIndex((message) => message.id === source.promptID);
  if (from < 0 || messages[from].type !== "user" || messages[from].sha256 !== source.briefSha256) return "the prompt of the rejected report is not in that child as it was sent";
  const to = until === undefined ? messages.length : messages.findIndex((message) => message.id === until);
  if (to <= from) return "the repair prompt does not follow the rejected report in that child";
  const turn = messages.slice(from + 1, to);
  const idle = turn.at(-1);
  if (turn.some((message) => !["assistant", "idle"].includes(message.type)) || idle?.type !== "idle" || turn.filter((message) => message.type === "idle").length !== 1) return "something other than the one run of the rejected report is stored after its prompt";
  if (idle.outcome !== "succeeded") return "the run of the rejected report did not end successfully";
  const reply = turn.filter((message) => message.type === "assistant").at(-1);
  if (!reply || sha256(Buffer.from(replyText(reply), "utf8")) !== source.candidateSha256) return "the reply stored in that child is not the rejected report that collect read";
  return null;
}

/** The attempt that the repair `attempt` follows in `entry`, or null when it is not the repairable one right before it in the same child (so that no repair has a missing or foreign source). */
function repairSource(entry, attempt) {
  const source = entry.attempts.find((other) => other.n === attempt.repairOf);
  return source && source.n === attempt.n - 1 && source.repairable === true && source.repairOf === undefined && source.sessionID === attempt.sessionID && source.promptID !== attempt.promptID ? source : null;
}

/** What one lens needs now: a replay, a block with its reason, or the next transmissions. */
function decide(entry, brief, skill) {
  const attempts = entry?.attempts ?? [];
  const latest = attempts.at(-1);
  if (!latest) return { action: "send", fresh: true };
  const repair = latest.repairOf !== undefined;
  // a repair whose prompt was refused on every permitted send is a failed attempt; a sent, uncertain or mismatched prompt never is
  const terminal = ["failed", "unusable"].includes(latest.outcome) || (repair && latest.prompt === "failed" && latest.promptSends >= MAX_SENDS);
  if (!terminal) {
    if (latest.prompt === "ok") return { action: "replay", attempt: latest };
    if (["sent", "uncertain"].includes(latest.prompt)) return { action: "block", attempt: latest, uncertain: true, error: "the prompt may have been transmitted: its admission is uncertain, so it is not sent again; reconcile it with collect" };
    if (latest.prompt === "mismatch") return { action: "block", attempt: latest, error: "the prompt receipt did not match what was sent; the prompt is not sent again" };
    if (latest.create === "mismatch") return { action: "block", attempt: latest, error: "the create receipt did not match the reservation; no prompt is sent to that child" };
  }
  if (terminal && attempts.length >= MAX_ATTEMPTS_PER_LENS) return { action: "block", attempt: latest, error: `the latest attempt is ${latest.outcome ?? "failed"} and the lens already had its ${MAX_ATTEMPTS_PER_LENS} attempts` };
  // whatever is sent from here on must carry the full brief that this lens was first sent: the first attempt that is not a repair, and the one that a repair follows
  const source = repair ? attempts.find((attempt) => attempt.n === latest.repairOf) : undefined;
  const identities = [attempts.find((attempt) => attempt.repairOf === undefined), ...(repair ? [source] : []), ...(!repair && latest.outcome === "unusable" && latest.repairable ? [latest] : [])];
  if (identities.some((attempt) => attempt?.briefSha256 !== brief.summary.sha256)) return { action: "block", attempt: latest, error: "the brief changed since the first attempt of this lens: nothing is sent under the original round" };
  if (terminal) {
    if (!repair && latest.outcome === "unusable" && latest.repairable) {
      const text = repairText(skill, latest.error);
      return { action: "send", repair: true, source: latest, outgoing: { text, sha256: sha256(text), chars: text.length } };
    }
    return { action: "send", fresh: true };
  }
  if (repair) {
    const text = repairText(skill, source?.error);
    if (!source || latest.briefSha256 !== sha256(text)) return { action: "block", attempt: latest, error: "the repair text changed since the reservation" };
    if (latest.promptSends >= MAX_SENDS) return { action: "block", attempt: latest, error: `the prompt of this attempt was already sent ${MAX_SENDS} times with the same ids` };
    return { action: "send", repair: true, fresh: false, attempt: latest, source, outgoing: { text, sha256: sha256(text), chars: text.length } };
  }
  if (latest.briefSha256 !== brief.summary.sha256) return { action: "block", attempt: latest, error: "the brief changed since the reservation" };
  // an operation that was already sent as often as it may be is not sent again, and nothing is read or reserved for it
  const operation = latest.create === "ok" ? "prompt" : "create";
  if (latest[`${operation}Sends`] >= MAX_SENDS) return { action: "block", attempt: latest, error: `the ${operation} of this attempt was already sent ${MAX_SENDS} times with the same ids` };
  return { action: "send", fresh: false, attempt: latest };
}

/**
 * Before anything is reserved or sent: the stored rows of the children that a repair would go to (a new repair, or the resend of a reserved one), read in one local batch like the one of
 * `collect`. The `repairable` mark is evidence of one moment, so the row (parent, model, variant, directory), the inbox and the whole turn of the rejected report are checked again here.
 * A repair that its child contradicts is not sent: a new one gives way to a fresh attempt in its place (one attempt, one create, one prompt); a reserved one, which was refused or never
 * sent, keeps its record and its counters, and a fresh attempt follows it only while the lens may still have one. An unreadable database refuses the whole start, before any request.
 */
function checkRepairs(plans, { ledger, wave, env, route }) {
  const candidates = plans.filter((item) => item.action === "send" && item.repair);
  if (!candidates.length) return;
  const sessions = [...new Set(candidates.map((item) => item.source.sessionID))];
  const run = spawnSync("python3", ["-B", READS, ...(route ? ["--db", route.db] : []), ...sessions.flatMap((id) => ["--attempt", id])], { encoding: "utf8", env, maxBuffer: 1 << 30 });
  if (run.status !== 0 || !run.stdout) refuse(`cannot read the OpenCode history: ${(run.stderr || run.error?.message || `exit ${run.status}`).trim()}; nothing is sent`);
  let found;
  try {
    found = JSON.parse(run.stdout).attempts;
  } catch {
    return refuse("the OpenCode history reader did not answer with JSON; nothing is sent");
  }
  for (const item of candidates) {
    const facts = found?.[item.source.sessionID];
    const problem = !facts?.exists ? "the child is not in the OpenCode database"
      : facts.parent !== ledger.parent ? `the child belongs to ${facts.parent}, not to ${ledger.parent}`
        : rowProblem(facts, ledger) ?? (facts.inbox.length ? "an input of that child waits in its inbox" : null) ?? turnProblem(facts.messages, item.source);
    if (!problem) continue;
    if (item.attempt && wave.lenses[item.lens.id].attempts.length >= MAX_ATTEMPTS_PER_LENS) {
      Object.assign(item, { action: "block", error: `the child no longer matches the rejected report (${problem}), so the reserved repair is not sent, and the lens already had its ${MAX_ATTEMPTS_PER_LENS} attempts` });
      continue;
    }
    for (const key of ["repair", "source", "outgoing", "attempt"]) delete item[key];
    item.fresh = true;
  }
}

function startWave(options, env, write) {
  const folder = realpathSync(resolve(options.folder));
  const parent = options.parent ?? env.OPENCODE_SESSION_ID;
  if (!/^ses\w+$/.test(parent ?? "")) refuse("no parent session: run it from OpenCode (OPENCODE_SESSION_ID) or pass --parent <session id>");
  const program = options.opencode ?? "opencode";
  const release = acquire(folder);
  try {
    let ledger = loadLedger(folder);
    const { ctx, lenses, briefs } = prepare({ ...options, folder }, env, ledger);
    const snapshotSha256 = sha256(ctx.plan);
    if (!options.model) refuse("cannot establish the model of the reviewers: pass --model <providerID/modelID[#variant]>");
    const model = parseModel(options.model);
    const modelName = modelRef(model);
    const rounds = ledger ? ledger.rounds : options.rounds;
    if (!ledger) {
      if (rounds === undefined) refuse("the first start of a run needs --rounds <the configured round count>");
      if (options.round !== 1) refuse("round 1 has not been started: rounds run in order");
    }
    const approval = approvalFor(env, { model: modelName, rounds, parent });
    const route = routeEvidence(env);
    if (ledger) sameRoute(ledger, route);
    const target = route ? { program, server: route.server } : program;
    if (route) bindRoute(route, { parent, checkout: options.checkout }, env);
    const fresh = !ledger;
    ledger ??= { version: 1, mode: "wave", rounds, planFolder: folder, parent, model: modelName, checkout: options.checkout, ...(route ? { route: routeRecord(route) } : {}), budget: { maxAttempts: approval.maxAttempts, maxCreatePosts: approval.maxCreatePosts, maxPromptPosts: approval.maxPromptPosts }, used: { attempts: 0, createPosts: 0, promptPosts: 0 }, waves: {} };
    if (ledger.parent !== parent) refuse(`the parent of this run is ${ledger.parent}, not ${parent}`);
    const wave = admit(ledger, { ...options, model: modelName }, ctx, snapshotSha256, approval);
    const ceiling = (key) => Math.min(ledger.budget[key], approval[key]);
    wave.required ??= lenses.map((lens) => lens.id);
    // the request and the research that the reviewers of this wave are given: the record of the round names them, and a later change of either is a change that no round saw
    wave.inputs ??= { request: sha256(readFileSync(join(folder, "00-request.md"))), research: sha256(readFileSync(join(folder, "01-research.md"))) };

    const selected = lenses.filter((lens) => !options.only || lens.id === options.only);
    const plans = selected.map((lens) => ({ lens, brief: briefs.get(lens.id), ...decide(wave.lenses[lens.id], briefs.get(lens.id), ctx.skill) }));
    const sends = () => plans.filter((entry) => entry.action === "send");
    // the request and the research that this wave started with, against the files that the briefs were built from: a lens that no earlier start reserved is checked too
    for (const item of sends()) {
      for (const [key, name] of [["request", "00-request.md"], ["research", "01-research.md"]]) {
        if (item.brief.summary.parts.find((part) => part.source === join(folder, name))?.sha256 !== wave.inputs[key]) refuse(`${name} changed since round ${options.round} started: the brief of lens ${item.lens.id} is not sent under the original round`);
      }
    }
    checkRepairs(plans, { ledger, wave, env, route });
    for (const item of sends()) item.outgoing ??= { text: item.brief.brief, sha256: item.brief.summary.sha256, chars: item.brief.summary.chars };
    const limit = maxBriefBytes(env);
    for (const item of sends()) {
      const bytes = Buffer.byteLength(item.outgoing.text);
      if (bytes > limit) refuse(`the ${item.repair ? "repair text" : "brief"} of lens ${item.lens.id} is ${bytes} bytes, longer than the ${limit} one argument of opencode api may carry here`);
    }
    // what the lenses to send need, checked before the first POST: a repair is one attempt and one prompt, and no create
    const needs = { attempts: 0, createPosts: 0, promptPosts: 0 };
    for (const item of sends()) {
      if (item.fresh || (item.repair && !item.attempt)) needs.attempts += 1;
      if (item.fresh || (!item.repair && item.attempt.create !== "ok")) needs.createPosts += 1;
      needs.promptPosts += 1;
    }
    for (const [key, name] of [["attempts", "maxAttempts"], ["createPosts", "maxCreatePosts"], ["promptPosts", "maxPromptPosts"]]) {
      if (ledger.used[key] + needs[key] > ceiling(name)) refuse(`the budget allows ${ceiling(name)} ${key === "attempts" ? "attempts" : `${key === "createPosts" ? "create" : "prompt"} transmissions`} and ${ledger.used[key]} are used: this start needs ${needs[key]} more`);
    }
    // only a start that will transmit asks the server for the parent: one that sends nothing (a replay, a block, an over-budget refusal) makes no request
    if (route && sends().length) bindServer(target, route, { parent, checkout: options.checkout });

    // reserve every id and digest before the first POST
    for (const item of sends().filter((entry) => entry.fresh || (entry.repair && !entry.attempt))) {
      const entry = (wave.lenses[item.lens.id] ??= { title: item.lens.title, obligations: item.lens.obligations, attempts: [] });
      const n = entry.attempts.length + 1;
      const attempt = item.repair
        ? { n, sessionID: item.source.sessionID, promptID: newId("msg"), repairOf: item.source.n, title: item.source.title, briefSha256: item.outgoing.sha256, chars: item.outgoing.chars, create: "ok", prompt: "reserved", createSends: 0, promptSends: 0 }
        : { n, sessionID: newId("ses"), promptID: newId("msg"), title: `Reviewer round ${options.round} ${item.lens.id}`, briefSha256: item.outgoing.sha256, chars: item.outgoing.chars, create: "reserved", prompt: "reserved", createSends: 0, promptSends: 0 };
      entry.attempts.push(attempt);
      item.attempt = attempt;
      ledger.used.attempts += 1;
    }
    saveLedger(folder, ledger);

    const results = [];
    const line = (item, extra) => {
      const out = { ok: false, lens: item.lens.id, sessionID: item.attempt.sessionID, title: item.attempt.title, planRun: folder, model: modelName, verified: item.attempt.prompt === "ok" ? true : item.attempt.prompt === "mismatch" ? false : null, attempt: item.attempt.n, chars: item.attempt.chars, sha256: item.attempt.briefSha256, ...extra };
      results.push(out);
      write(out);
    };
    const reserveSend = (attempt, operation, key, name) => {
      if (attempt[`${operation}Sends`] >= MAX_SENDS) return `the ${operation} of this attempt was already sent ${MAX_SENDS} times with the same ids`;
      if (ledger.used[key] + 1 > ceiling(name)) return `the budget allows ${ceiling(name)} ${operation} transmissions and all are used`;
      attempt[`${operation}Sends`] += 1;
      attempt[operation] = "sent";
      ledger.used[key] += 1;
      saveLedger(folder, ledger);
      return null;
    };
    const failure = (attempt, operation, error) => {
      attempt[operation] = error.uncertain === false ? "failed" : "uncertain";
      attempt.error = error.message;
      saveLedger(folder, ledger);
      return error.uncertain === false ? {} : { uncertain: true };
    };
    for (const item of plans) {
      if (item.action === "replay") {
        line(item, { ok: true, verified: true, replayed: true });
        continue;
      }
      if (item.action === "block") {
        line(item, { error: item.error, ...(item.uncertain ? { uncertain: true } : {}) });
        continue;
      }
      const { attempt } = item;
      const brief = item.outgoing.text;
      let stop = null;
      if (attempt.create !== "ok") {
        stop = reserveSend(attempt, "create", "createPosts", "maxCreatePosts");
        if (!stop) {
          let receipt;
          try {
            receipt = createChild(target, { parent, title: attempt.title, model, id: attempt.sessionID });
          } catch (error) {
            if (!(error instanceof Refused)) throw error;
            line(item, { error: error.message, ...failure(attempt, "create", error) });
            continue;
          }
          const mismatch = createMismatch(receipt, attempt, { parent, checkout: options.checkout, model });
          if (mismatch) {
            attempt.create = "mismatch";
            attempt.error = `create receipt mismatch: ${mismatch}`;
            saveLedger(folder, ledger);
            line(item, { error: attempt.error });
            continue;
          }
          attempt.create = "ok";
          saveLedger(folder, ledger);
        }
      }
      if (!stop) stop = reserveSend(attempt, "prompt", "promptPosts", "maxPromptPosts");
      if (stop) {
        line(item, { error: stop });
        continue;
      }
      let receipt;
      try {
        receipt = promptChild(target, { sessionID: attempt.sessionID, text: brief, id: attempt.promptID });
      } catch (error) {
        if (!(error instanceof Refused)) throw error;
        line(item, { error: error.message, ...failure(attempt, "prompt", error) });
        continue;
      }
      const mismatch = promptMismatch(receipt, attempt, brief);
      if (mismatch) {
        attempt.prompt = "mismatch";
        attempt.error = `prompt receipt mismatch: ${mismatch}`;
        saveLedger(folder, ledger);
        line(item, { error: attempt.error });
        continue;
      }
      attempt.prompt = "ok";
      delete attempt.error;
      saveLedger(folder, ledger);
      line(item, { ok: true });
    }
    const states = lenses.map((lens) => [lens.id, wave.lenses[lens.id]?.attempts.at(-1)?.prompt === "ok"]);
    write({ summary: true, round: options.round, lenses: lenses.length, started: states.filter(([, ok]) => ok).length, failed: states.filter(([, ok]) => !ok).map(([id]) => id), complete: states.every(([, ok]) => ok), wave: join(folder, LEDGER), ...(fresh ? {} : {}) });
    return results.every((result) => result.ok) ? 0 : 3;
  } finally {
    release();
  }
}

function runStart(argv, { env = process.env, write = (value) => process.stdout.write(`${JSON.stringify(value)}\n`) } = {}) {
  const options = parseStart(argv);
  if (options.dryRun) return dryRun(options, env, write);
  return startWave(options, env, write);
}

// ---- collect: the reports of the reviewers, from the stored histories ----

const COLLECT_USAGE = "usage: review-wave.mjs collect <plan folder> --round <n> --snapshot <dir> [--db <opencode.db>] [--only <lens id>]";
const COLLECT_OPTIONS = { "--round": "round", "--snapshot": "snapshot", "--db": "db", "--only": "only" };
const REPORT_HEADINGS = ["Review report", "Proposed plan edits", "Questions for the owner"];
const READS = join(HERE, "opencode-reads.py");
/** `- <obligation id>: <verdict> - <evidence>`: the id is the shortest text that a verdict form follows, so it may hold a colon and a space (`A:P1`, `E:P1/fix: detail`). */
const VERDICT = /^\s*[-*]\s+(.+?):\s+(holds|blocked|edit(?:\s+.+?)?)(?:\s+-\s+.*)?\s*$/;
/** The evidence separator after a verdict: ` - ` or ` — `. */
const EVIDENCE = /\s+[-—]\s+/;
/** What follows the full stop that ends an edit list: nothing, or one of the three prose introductions that the stored reports hold (`Evidence:`, `The plan`, `Most of`). */
const AFTER_STOP = /^(?:\s*$|\s+(?:Evidence:|The plan|Most of))/;

const namesOf = (list) => list.split(/[\s,]+/).filter(Boolean);
const unknownEdit = (id, name) => `the verdict of ${id} names the edit ${name}, which the report does not propose`;

/** Whether the `edit` verdict of the canonical reader names at least one edit and only proposed ones. */
const namesKnown = (verdict, known) => {
  const names = namesOf(verdict.slice(4));
  return names.length > 0 && names.every((name) => known.has(name));
};

/** An edit list against the proposed ids: every name as written, except that the last may lose one full stop. { verdict } or { reason }. */
function resolveList(list, id, known) {
  const names = namesOf(list);
  if (!names.length) return { reason: `the verdict of ${id} is edit without an edit id` };
  const last = names.length - 1;
  const lost = names[last].endsWith(".") && !known.has(names[last]) && known.has(names[last].slice(0, -1));
  const unknown = names.findIndex((name, i) => !known.has(name) && !(i === last && lost));
  if (unknown >= 0) return { reason: unknownEdit(id, unknown === last && names[last].endsWith(".") ? names[last].slice(0, -1) : names[unknown]) };
  return { verdict: `edit ${lost ? list.trim().slice(0, -1) : list.trim()}` };
}

/**
 * The lists that the text after `edit` may hold, in the order they are tried; the last one is the list that a refusal names. [] when it is no verdict form.
 * The end of the list comes from the evidence syntax before any name is looked at: a separator, a closing `**`, or a full stop that the end of the line or a prose introduction follows.
 * The complete rest of the line is tried first, so that a valid list is never cut at a full stop inside it. `opened`: the line began with `**`, which only a closing `**` of the verdict or of the line pairs.
 */
function editLists(after, opened) {
  const plain = (text) => {
    const at = text.search(EVIDENCE);
    if (at >= 0) return [text.slice(0, at)];
    const lists = [text];
    for (let stop = text.indexOf("."); stop > 0; stop = text.indexOf(".", stop + 1)) {
      if (!/[\s,]/.test(text[stop - 1]) && AFTER_STOP.test(text.slice(stop + 1))) { lists.push(text.slice(0, stop + 1)); break; }
    }
    return lists;
  };
  if (!opened) return plain(after);
  const lists = after.endsWith("**") ? plain(after.slice(0, -2)) : [];
  const close = after.indexOf("**");
  const separator = after.search(EVIDENCE);
  if (close >= 0 && (separator < 0 || close < separator) && /^\s+\S/.test(after.slice(close + 2))) lists.push(after.slice(0, close));
  return lists;
}

/** The verdict that `text` (what follows `<id>: `) holds: null when it is no verdict form, { verdict } or { reason } when it is. */
function readVerdict(text, opened, id, known) {
  const word = /^(holds|blocked|edit)(?=\s|\*\*|\.|$)/.exec(text)?.[1];
  if (!word) return null;
  const after = text.slice(word.length);
  if (word === "edit") {
    if (!/^\s/.test(after)) return null;
    let read = null;
    for (const list of editLists(after, opened)) {
      read = resolveList(list, id, known);
      if (read.verdict) return read;
    }
    return read;
  }
  const bare = (rest) => rest === "" || /^\s+[-—]\s+/.test(rest);
  const closed = /^\.?\*\*(?:\s+\S.*)?$/.test(after) || (after.endsWith("**") && bare(after.slice(0, -2)));
  return (opened ? closed : bare(after)) ? { verdict: word } : null;
}

/**
 * The verdict of a line that `VERDICT` reads wrongly or not at all: `- [**]<owned id>: holds|blocked|edit <names>` with a paired `**`, an em dash as the separator
 * or a full stop after the last edit name. The owned id is looked for first (the longest that fits), so that a shorter prefix cannot take text that belongs to the id.
 * null when the line is no such form; { id, verdict } or { id, reason } when it is.
 */
function readTolerated(line, obligations, known) {
  const bullet = /^\s*[-*]\s+(.*\S)\s*$/.exec(line);
  if (!bullet) return null;
  const opened = bullet[1].startsWith("**");
  const body = opened ? bullet[1].slice(2) : bullet[1];
  for (const id of [...obligations].sort((a, b) => b.length - a.length)) {
    if (!body.startsWith(`${id}:`) || !/^\s/.test(body.slice(id.length + 1))) continue;
    const read = readVerdict(body.slice(id.length + 1).trimStart(), opened, id, known);
    if (read) return { id, ...read };
  }
  return null;
}

/**
 * Whether `text` is a usable report of a lens that owns `obligations`: the three sections once each and in order, a verdict line for every obligation,
 * edits that parse (`None` or one wholly valid block) and that the `edit` verdicts name, and an owner question for every `blocked` verdict.
 * A verdict line is read by `VERDICT` first; outside code fences a line that it reads wrongly or not at all gets `readTolerated`.
 * { reason } when it is not usable; { edits, verdicts, blocked, questions } when it is.
 */
export function checkReport(text, obligations) {
  const bodies = REPORT_HEADINGS.map((title) => sectionBody(text, title));
  const missing = bodies.find((section) => section.reason);
  if (missing) return { reason: missing.reason };
  const headings = headingsOutsideFences(text);
  const at = REPORT_HEADINGS.map((title) => headings.find((heading) => heading.level === 2 && heading.title === title).from);
  if (at[0] > at[1] || at[1] > at[2]) return { reason: `the sections are not in the order ${REPORT_HEADINGS.map((title) => `"## ${title}"`).join(", ")}` };
  const edits = parseEdits(text);
  if (edits.kind === "unparseable") return { reason: edits.reason };
  const known = new Set(edits.edits.map((item) => item.id));
  const outside = new Set(proseLines(bodies[0].body).map((line) => line.from));
  const verdicts = new Map();
  let from = 0;
  for (const line of bodies[0].body.split("\n")) {
    const start = from;
    from += line.length + 1;
    const found = VERDICT.exec(line);
    if (found && /^flag\b/.test(found[1])) continue;
    let id = found?.[1].trim();
    let entry = found && { verdict: found[2].trim() };
    const strict = entry && obligations.includes(id) && (!entry.verdict.startsWith("edit") || namesKnown(entry.verdict, known));
    if (!strict && outside.has(start)) {
      const tolerated = readTolerated(line, obligations, known);
      if (tolerated) { id = tolerated.id; entry = tolerated; }
    }
    if (!entry) continue;
    if (verdicts.has(id)) return { reason: `the obligation ${id} has two verdict lines` };
    verdicts.set(id, entry);
  }
  const unreviewed = obligations.filter((id) => !verdicts.has(id));
  if (unreviewed.length) return { reason: `no verdict line for ${unreviewed.join(", ")}` };
  for (const id of obligations) {
    const { verdict, reason } = verdicts.get(id);
    if (reason) return { reason };
    if (!verdict.startsWith("edit")) continue;
    const named = namesOf(verdict.slice(4));
    if (!named.length) return { reason: `the verdict of ${id} is edit without an edit id` };
    const unknown = named.find((name) => !known.has(name));
    if (unknown !== undefined) return { reason: unknownEdit(id, unknown) };
  }
  const blocked = obligations.filter((id) => verdicts.get(id).verdict === "blocked");
  const body = bodies[2].body.trim();
  const questions = /^None\.?$/.test(body) ? null : body;
  if (blocked.length && !questions) return { reason: `${blocked.join(", ")} is blocked but "## Questions for the owner" holds no question` };
  return { edits: edits.edits, verdicts: Object.fromEntries(obligations.map((id) => [id, verdicts.get(id).verdict])), blocked, questions };
}

/** What a `provider.no-route` failure adds to the server's words: the usual cause is a --model that is not the server's own providerID and id. */
const NO_ROUTE_HINT = " (the server cannot route this model: --model is <providerID>/<id>[#variant] with the providerID and id fields of GET /api/model, and the id may itself hold a slash, as in nvidia/nemotron-...; the model of a run cannot change)";

/** The text of an assistant reply: its text parts in order, without the ones the model marked `commentary`; nothing between them (unverified on the host for more than one). */
const replyText = (reply) => reply.texts.filter((part) => part.phase !== "commentary").map((part) => part.text).join("");

/**
 * What the stored history of one child says about the attempt: { state, reason, admitted?, text?, report? }.
 * `pending`: the prompt waits in the inbox or has no terminal event yet. `uncertain`: neither the child nor the prompt is there, which proves nothing.
 * `mismatch`: the stored prompt is not the reserved brief. `failed`: the terminal event is not a success. `unusable`: a successful terminal event whose reply
 * is not one complete, valid report, or that is not the answer to this prompt alone (for a repair prompt a synthetic input counts like a user one). `accepted`: the report, with its checked facts.
 * `repairable`, on an `unusable` result: the reply is complete and successful and fails only the report check, so the same child may be sent one repair prompt (`collect` adds the check of its row).
 */
export function judgeAttempt(attempt, obligations, evidence, parent) {
  if (!evidence?.exists) return { state: "uncertain", reason: "the child is not in the OpenCode database" };
  if (evidence.parent !== parent) return { state: "mismatch", reason: `the child belongs to ${evidence.parent}, not to ${parent}` };
  const at = evidence.messages.findIndex((message) => message.id === attempt.promptID);
  if (at < 0) {
    const waiting = evidence.inbox.find((row) => row.id === attempt.promptID);
    if (!waiting) return { state: "uncertain", reason: "the prompt is neither waiting in the inbox nor promoted: absence does not show that it was not admitted" };
    if (waiting.sha256 !== attempt.briefSha256) return { state: "mismatch", reason: "the admitted prompt is not the brief that was reserved" };
    return { state: "pending", admitted: true, reason: "the prompt is admitted and waits in the inbox" };
  }
  const prompt = evidence.messages[at];
  if (prompt.type !== "user" || prompt.sha256 !== attempt.briefSha256) return { state: "mismatch", reason: "the stored prompt is not the brief that was reserved" };
  const after = evidence.messages.slice(at + 1);
  const unusable = (reason, text) => ({ state: "unusable", admitted: true, reason, ...(text ? { text } : {}) });
  if (after.some((message) => message.type === "user")) return unusable("another user message follows the prompt, so the result does not answer it alone");
  // OpenCode treats a synthetic message as a prompt too, so one that follows a repair prompt does not leave the reply an answer to it alone
  const synthetic = after.some((message) => message.type === "synthetic");
  if (synthetic && attempt.repairOf !== undefined) return unusable("another input follows the repair prompt, so the result does not answer it alone");
  const idles = after.flatMap((message, i) => (message.type === "idle" ? [i] : []));
  if (!idles.length) return { state: "pending", admitted: true, reason: "the child has no terminal event after the prompt yet" };
  if (idles.length > 1 || idles[0] !== after.length - 1) return unusable(`the history after the prompt holds ${idles.length} terminal event(s) and does not end with its only one: a later or repeated run is not read as the answer to this prompt`);
  const idle = after.at(-1);
  const replies = after.filter((message) => message.type === "assistant");
  const reply = replies.at(-1);
  const text = reply ? replyText(reply) : "";
  if (idle.outcome !== "succeeded") return { state: "failed", admitted: true, reason: `the child ended ${idle.outcome}${idle.error?.message ? `: ${idle.error.message}` : ""}${idle.error?.type === "provider.no-route" ? NO_ROUTE_HINT : ""}`, ...(text ? { text } : {}) };
  if (!reply) return unusable("the child ended with no assistant reply");
  if (replies.some((message) => message.finish === "error" || message.error)) return unusable("an assistant message of the child ended with an error", text);
  if (reply.finish !== "stop") return unusable(`the final reply is incomplete (finish: ${reply.finish})`, text);
  if (typeof reply.completed !== "number") return unusable("the final reply has no completion time", text);
  if (!text.trim()) return unusable("the final reply has no text part");
  if (!text.isWellFormed()) return unusable("the final reply is not valid UTF-8 text", text);
  const checked = checkReport(text, obligations);
  // a complete, successful reply that fails only the report check can be repaired by the child that wrote it, unless an input of any kind came between the prompt and the reply
  if (checked.reason) return { ...unusable(`not a usable report: ${checked.reason}`, text), repairable: !synthetic };
  return { state: "accepted", admitted: true, text, report: checked };
}

/** `bytes` at `path` through a temporary sibling and a rename. */
function publish(path, bytes) {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, bytes);
  renameSync(temporary, path);
}

const fileSha256 = (path) => {
  try {
    return sha256(readFileSync(path));
  } catch {
    return null;
  }
};

function parseCollect(argv) {
  const { folder, options } = parseOptions(argv, COLLECT_OPTIONS, COLLECT_USAGE);
  for (const key of ["round", "snapshot"]) if (!options[key]) usage(`--${key} is required`, COLLECT_USAGE);
  if (!/^[1-9]\d{0,2}$/.test(options.round)) usage("--round is a positive number", COLLECT_USAGE);
  return { folder, ...options, round: Number(options.round) };
}

function collectWave(options, env, write) {
  const folder = realpathSync(resolve(options.folder));
  const snapshot = resolve(options.snapshot);
  const release = acquire(folder);
  try {
    const ledger = loadLedger(folder);
    if (ledger?.mode !== "wave") refuse(`${folder} has no wave run: ${LEDGER} is missing or is not a wave ledger`);
    const route = routeEvidence(env);
    sameRoute(ledger, route);
    if (route && options.db && canonical(options.db) !== route.db) refuse(`--db ${options.db} is not the database of the route (${route.db})`);
    const db = route ? route.db : options.db;
    const wave = ledger.waves[String(options.round)];
    if (!wave) refuse(`round ${options.round} has not been started`);
    if (sha256(readText(join(snapshot, "plan.md"), "the snapshot plan")) !== wave.snapshotSha256) refuse(`${snapshot} is not the snapshot that round ${options.round} reviewed`);
    const required = wave.required ?? Object.keys(wave.lenses);
    if (options.only && !required.includes(options.only)) refuse(`no lens ${options.only} in this wave (${required.join(", ")})`);
    const items = required.filter((id) => !options.only || id === options.only).map((id) => ({ id, entry: wave.lenses[id], attempt: wave.lenses[id]?.attempts.at(-1) }));

    // one read-only batch of the histories that are not settled yet; a verified report is read from its file, never again from the database
    const settled = ({ attempt }) => ["failed", "unusable"].includes(attempt.outcome) || (attempt.outcome === "accepted" && attempt.reportSha256 === fileSha256(attempt.reportPath));
    const sent = ({ attempt }) => attempt && ["ok", "sent", "uncertain"].includes(attempt.prompt);
    const toRead = items.filter((item) => sent(item) && !settled(item));
    let evidence = {};
    if (toRead.length) {
      const args = ["-B", READS, ...(db ? ["--db", resolve(db)] : []), ...toRead.flatMap(({ attempt }) => ["--attempt", attempt.sessionID])];
      const run = spawnSync("python3", args, { encoding: "utf8", env, maxBuffer: 1 << 30 });
      if (run.status !== 0 || !run.stdout) refuse(`cannot read the OpenCode history: ${(run.stderr || run.error?.message || `exit ${run.status}`).trim()}; every attempt stays as it was`);
      evidence = JSON.parse(run.stdout).attempts;
    }

    const lines = [];
    const emit = (item, line) => {
      const out = { ok: line.state === "accepted", lens: item.id, ...(item.attempt ? { attempt: item.attempt.n, sessionID: item.attempt.sessionID } : {}), ...line };
      lines.push(out);
      write(out);
    };
    for (const item of items) {
      const { id, entry, attempt } = item;
      if (!attempt) { emit(item, { state: "not-started", reason: "no attempt was sent for this lens: run start" }); continue; }
      if (!sent(item)) { emit(item, { state: "not-started", reason: attempt.error ?? "the prompt of this attempt was not sent" }); continue; }
      if (settled(item)) {
        emit(item, attempt.outcome === "accepted"
          ? { state: "accepted", cached: true, report: attempt.reportPath, sha256: attempt.reportSha256, blocked: attempt.blocked ?? [], questions: attempt.questions ?? null }
          : { state: attempt.outcome, cached: true, reason: attempt.error });
        continue;
      }
      let verdict = judgeAttempt(attempt, entry.obligations, evidence[attempt.sessionID], ledger.parent);
      if (verdict.state === "accepted" && attempt.repairOf !== undefined) {
        // a repair is accepted only when its source turn holds in that child and the child is still the one that was created: otherwise it is an unusable reply, never indexed
        const source = repairSource(entry, attempt);
        const problem = source ? rowProblem(evidence[attempt.sessionID], ledger) ?? turnProblem(evidence[attempt.sessionID].messages, source, attempt.promptID) : "the attempt that this repair follows is not the repairable one right before it in the same child";
        if (problem) verdict = { state: "unusable", admitted: true, reason: `the reply to the repair prompt is not accepted: ${problem}`, text: verdict.text };
      }
      const candidate = join(snapshot, "reports", "attempts", `${id}-${attempt.n}.md`);
      if (verdict.text !== undefined && ["accepted", "failed", "unusable"].includes(verdict.state)) {
        publish(candidate, Buffer.from(verdict.text, "utf8"));
        attempt.candidatePath = candidate;
        attempt.candidateSha256 = sha256(Buffer.from(verdict.text, "utf8"));
      }
      if (verdict.admitted && attempt.prompt !== "ok") { attempt.prompt = "ok"; attempt.create = "ok"; attempt.reconciled = true; }
      if (verdict.state === "mismatch") { attempt.prompt = "mismatch"; attempt.error = verdict.reason; }
      if (verdict.state === "failed" || verdict.state === "unusable") { attempt.outcome = verdict.state; attempt.error = verdict.reason; }
      // the mark that lets `start` send a repair: only for a first reply of a child (a repair is never repaired), and only while the stored row names the approved model, variant and checkout
      if (verdict.repairable && attempt.repairOf === undefined && !rowProblem(evidence[attempt.sessionID], ledger)) attempt.repairable = true;
      if (verdict.state === "accepted") {
        const path = join(snapshot, "reports", `${id}.md`);
        publish(path, Buffer.from(verdict.text, "utf8"));
        Object.assign(attempt, { outcome: "accepted", reportPath: path, reportSha256: sha256(Buffer.from(verdict.text, "utf8")), blocked: verdict.report.blocked, questions: verdict.report.questions });
        delete attempt.error;
        emit(item, { state: "accepted", report: path, sha256: attempt.reportSha256, edits: verdict.report.edits.length, blocked: verdict.report.blocked, questions: verdict.report.questions });
      } else emit(item, { state: verdict.state, reason: verdict.reason, ...(attempt.candidatePath ? { candidate: attempt.candidatePath } : {}) });
    }
    saveLedger(folder, ledger);

    const named = (state) => lines.filter((line) => line.state === state).map((line) => line.lens);
    const accepted = (id) => lines.find((line) => line.lens === id)?.state === "accepted" || (!lines.some((line) => line.lens === id) && wave.lenses[id]?.attempts.at(-1)?.outcome === "accepted");
    write({
      summary: true, collect: true, round: options.round, lenses: lines.length, accepted: named("accepted"), pending: named("pending"), uncertain: named("uncertain"), failed: named("failed"),
      unusable: named("unusable"), mismatch: named("mismatch"), notStarted: named("not-started"),
      blocked: lines.filter((line) => line.blocked?.length).map((line) => ({ lens: line.lens, obligations: line.blocked })), complete: required.every(accepted), wave: join(folder, LEDGER),
    });
    if (lines.some((line) => ["pending", "uncertain"].includes(line.state))) return 4;
    return lines.every((line) => line.state === "accepted") ? 0 : 3;
  } finally {
    release();
  }
}

function runCollect(argv, { env = process.env, write = (value) => process.stdout.write(`${JSON.stringify(value)}\n`) } = {}) {
  return collectWave(parseCollect(argv), env, write);
}

// ---- apply: the merged plan and the round record of one wave ----

const APPLY_USAGE = "usage: review-wave.mjs apply <plan folder> --round <n> (--snapshot <dir> (--dry-run [--skip <id>]... [--select <id>]... | --decision <file>) | --recover | --finalize | --record-later <file>)";
const RECORD_HEADING = "Wave record v1";
const roundFile = (round) => `04-review-round-${round}.md`;
const roundDir = (folder, round) => join(folder, "wave", `round-${round}`);

/** The plan that a published round leaves: the wave's own, or the one that the last change approved by the owner after the round produced. */
export const publishedPlanSha = (record) => record.later?.at(-1)?.planAfter ?? record.planSha256;
/** The edits that the owner approved after the round, in the order they were made. */
export const laterEditsOf = (record) => (record.later ?? []).flatMap(({ edits }) => edits);

/** `plan` with the `edits` applied one after the other, each where its old text occurs exactly once at that step: { bytes }, or { reason } for the first edit that cannot be. */
export function replayLater(plan, edits) {
  let bytes = Buffer.isBuffer(plan) ? plan : Buffer.from(plan, "utf8");
  for (const edit of edits) {
    const old = Buffer.from(edit.old, "utf8");
    const replacement = Buffer.from(edit.new, "utf8");
    const name = `edit ${JSON.stringify(edit.id)}`;
    if (old.length === 0) return { reason: `${name}: the old text is empty: anchor an insertion with unchanged text` };
    if (old.equals(replacement)) return { reason: `${name}: the old and the new text are the same (an unchanged replacement)` };
    const found = occurrences(bytes, old);
    if (found.length !== 1) return { reason: `${name}: the old text ${JSON.stringify(edit.old)} is found ${found.length} times in the plan, not exactly once` };
    bytes = Buffer.concat([bytes.subarray(0, found[0]), replacement, bytes.subarray(found[0] + old.length)]);
  }
  return { bytes };
}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const sameKeys = (value, keys) => isObject(value) && Object.keys(value).sort().join() === keys;
/** The one reason why `edits` is not a list of {id, label, old, new} that a change after the round may carry, or null. */
const laterEditsProblem = (edits) => {
  if (!Array.isArray(edits) || edits.length === 0) return "edits is not a list of at least one edit";
  const ids = new Set();
  for (const edit of edits) {
    if (!sameKeys(edit, "id,label,new,old") || ![edit.id, edit.old, edit.new].every(wellFormed) || !edit.id) return 'every edit must be {"id", "label", "old", "new"}: the id, the old text and the new text are strings';
    if (!LABELS.includes(edit.label)) return `edit ${JSON.stringify(edit.id)}: the label is ${JSON.stringify(edit.label)}, not blocker or refinement`;
    if (ids.has(edit.id)) return `the id ${JSON.stringify(edit.id)} is given twice`;
    ids.add(edit.id);
  }
  return null;
};

/**
 * Why the changes that `record.later` lists are not a chain from the plan that the wave published, or null: each has an authorization and edits of the right shape, starts from the plan
 * that the one before left, and, when the published bytes are given as `plan`, replays on them to exactly the plan that it states.
 */
export function laterProblem(record, plan) {
  if (record.later === undefined) return null;
  if (!Array.isArray(record.later) || record.later.length === 0) return "the later edits are not a list of at least one change";
  let sha = record.planSha256;
  let bytes = plan;
  for (const [i, item] of record.later.entries()) {
    const at = `change ${i + 1} after the round`;
    if (!sameKeys(item, "authorization,edits,planAfter,planBefore")) return `${at} is not {authorization, edits, planBefore, planAfter}`;
    if (!wellFormed(item.authorization) || !item.authorization.trim()) return `${at} has no authorization`;
    const problem = laterEditsProblem(item.edits);
    if (problem) return `${at}: ${problem}`;
    if (item.planBefore !== sha) return `${at} does not start from the plan that the change before it left`;
    if (bytes) {
      const replayed = replayLater(bytes, item.edits);
      if (replayed.reason) return `${at}: ${replayed.reason}`;
      bytes = replayed.bytes;
      if (sha256(bytes) !== item.planAfter) return `${at}: replaying its edits gives another plan than the one it states`;
    }
    sha = item.planAfter;
  }
  return null;
}

/**
 * The round file of a wave, generated from its record alone: the index, the edits that were and were not applied, the digest of the reviewed plan and the record itself as one line of JSON
 * under its own heading. A text of a reviewer reaches the file only inside that JSON line or JSON-quoted, so it cannot start a heading or fake a footer.
 */
export function renderRound(record) {
  const quoted = (id) => JSON.stringify(id);
  const notApplied = [
    ...record.notApplied.refused.map(({ id }) => [id, "refused"]),
    ...record.notApplied.deferred.map(({ id }) => [id, "deferred"]),
    ...record.notApplied.duplicates.map(({ id }) => [id, "duplicate"]),
    ...record.notApplied.skipped.map((id) => [id, "skipped"]),
  ];
  return [
    "## Review report", "",
    `Wave record v1: round ${record.round}, ${record.reports.length} of ${record.required.length} required lenses accepted.`, "",
    ...record.reports.map(({ lens, path, sha256: digest }) => `- ${lens}: accepted - ${path} - sha256 ${digest}`),
    "", "## Edits not applied", "",
    ...(notApplied.length ? notApplied.map(([id, state]) => `- ${quoted(id)}: ${state}`) : ["None."]),
    "", "## Applied edits", "",
    ...(record.applied.length ? record.applied.map(({ id, label }) => `- ${quoted(id)} [${label}]`) : ["None."]),
    // the edits that the owner approved after the round: a section only when there are some, so that a record without them renders as it always did
    ...(record.later?.length ? ["", "## Later edits", "", ...laterEditsOf(record).map(({ id, label }) => `- ${quoted(id)} [${label}]`)] : []),
    "", "## Reviewed plan SHA-256", "", record.snapshotSha256,
    "", `## ${RECORD_HEADING}`, "", "```json", JSON.stringify(record), "```", "",
  ].join("\n");
}

/** { record, tail } for a round file that is exactly what its own record generates (`tail` is whatever follows, such as a stop marker), { reason } for any other text. */
export function parseRound(text) {
  const lines = text.split("\n");
  const at = lines.flatMap((line, i) => (line === `## ${RECORD_HEADING}` ? [i] : []));
  if (at.length !== 1) return { reason: `the round file has ${at.length} "## ${RECORD_HEADING}" headings, not one` };
  const [head] = at;
  if (lines[head + 1] !== "" || lines[head + 2] !== "```json" || lines[head + 4] !== "```") return { reason: "the record is not one line of JSON in a fenced block under its heading" };
  let record;
  try {
    record = JSON.parse(lines[head + 3]);
    if (record?.version !== 1) return { reason: "the record is not version 1" };
    const rendered = renderRound(record);
    if (!text.startsWith(rendered)) return { reason: "the round file is not what its record generates" };
    return { record, tail: text.slice(rendered.length) };
  } catch (error) {
    return { reason: `the record cannot be read: ${error.message}` };
  }
}

function parseApply(argv) {
  const [folder, ...rest] = argv;
  if (!folder || folder.startsWith("--")) usage("the plan folder is required", APPLY_USAGE);
  const valued = { "--round": "round", "--snapshot": "snapshot", "--decision": "decision", "--skip": "skip", "--select": "select", "--record-later": "recordLater" };
  const options = { folder, skip: [], select: [] };
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i] === "--dry-run" || rest[i] === "--recover" || rest[i] === "--finalize") {
      const key = { "--dry-run": "dryRun", "--recover": "recover", "--finalize": "finalize" }[rest[i]];
      if (options[key]) usage(`${rest[i]} given twice`, APPLY_USAGE);
      options[key] = true;
      continue;
    }
    const key = valued[rest[i]];
    if (!key) usage(`unknown argument: ${rest[i]}`, APPLY_USAGE);
    const value = rest[i + 1];
    if (value === undefined || value.startsWith("--")) usage(`${rest[i]} needs a value`, APPLY_USAGE);
    i += 1;
    if (Array.isArray(options[key])) options[key].push(value);
    else if (key in options) usage(`${rest[i - 1]} given twice`, APPLY_USAGE);
    else options[key] = value;
  }
  if (!options.round) usage("--round is required", APPLY_USAGE);
  if (!/^[1-9]\d{0,2}$/.test(options.round)) usage("--round is a positive number", APPLY_USAGE);
  const modes = [options.dryRun, options.decision, options.recover, options.finalize, options.recordLater].filter(Boolean).length;
  if (modes !== 1) usage("give exactly one of --dry-run, --decision, --recover, --finalize and --record-later", APPLY_USAGE);
  if (options.recover || options.finalize || options.recordLater) {
    const mode = options.recover ? "--recover" : options.finalize ? "--finalize" : "--record-later";
    if (options.snapshot || options.skip.length || options.select.length) usage(`${mode} takes only --round${options.recordLater ? " and the file" : ""}`, APPLY_USAGE);
    return { ...options, round: Number(options.round) };
  }
  if (!options.snapshot) usage("--snapshot is required", APPLY_USAGE);
  if (options.decision && (options.skip.length || options.select.length)) usage("--skip and --select belong to --dry-run: a decision carries its own", APPLY_USAGE);
  return { ...options, round: Number(options.round) };
}

/** What `apply` reads: the ledger of the wave, the reviewed plan and, for each required lens, its accepted report with the edits it proposes. */
function readWave(folder, snapshot, round) {
  const ledger = loadLedger(folder);
  if (ledger?.mode !== "wave") refuse(`${folder} has no wave run: ${LEDGER} is missing or is not a wave ledger`);
  const wave = ledger.waves[String(round)];
  if (!wave) refuse(`round ${round} has not been started`);
  const planPath = join(snapshot, "plan.md");
  if (!existsSync(planPath)) refuse(`${planPath}: the snapshot plan does not exist`);
  const plan = readFileSync(planPath);
  if (sha256(plan) !== wave.snapshotSha256) refuse(`${snapshot} is not the snapshot that round ${round} reviewed`);
  const required = wave.required ?? Object.keys(wave.lenses);
  const reports = [];
  const missing = [];
  for (const lens of required) {
    const attempt = wave.lenses[lens]?.attempts.at(-1);
    const path = join(snapshot, "reports", `${lens}.md`);
    const bytes = existsSync(path) ? readFileSync(path) : null;
    const parsed = bytes && attempt?.outcome === "accepted" && sha256(bytes) === attempt.reportSha256 ? parseEdits(bytes.toString("utf8")) : null;
    if (!parsed || parsed.kind === "unparseable") missing.push(lens);
    else reports.push({ lens, attempt, bytes, sha256: attempt.reportSha256, edits: parsed.edits });
  }
  return { ledger, wave, round, plan, required, reports, missing };
}

/** The digest that a decision must carry: of the round, the reviewed plan, the reports, the skips and the selection, and of the merge that they give. Pure, so that a checker can redo it from the retained bytes. */
export function previewDigest({ round, snapshotSha256, reports, skip, select, merged, planSha256 }) {
  const sorted = (list) => [...new Set(list)].sort();
  return sha256(JSON.stringify({
    version: 1,
    round,
    snapshotSha256,
    reports: reports.map(({ lens, sha256: report }) => ({ lens, sha256: report })),
    skip: sorted(skip),
    select: sorted(select),
    applied: merged.applied.map(({ id, label, start, end, old, new: replacement }) => ({ id, label, start, end, old, new: replacement })),
    refused: merged.refused.map(({ id }) => id),
    deferred: merged.deferred.map(({ id }) => id),
    planSha256,
  }));
}

/** The merge of the accepted reports under `skip` and `select`, and the digest that a decision must carry to be applied. */
function previewOf(state, { skip, select }) {
  const known = new Set(state.reports.flatMap(({ lens, edits }) => edits.map((edit) => `${lens}/${edit.id}`)));
  for (const id of [...skip, ...select]) if (!known.has(id)) refuse(`no report of this wave proposes ${JSON.stringify(id)}`);
  const merged = mergeEdits(state.plan, state.reports.map(({ lens, edits }) => ({ lens, edits })), { skip, select });
  const planSha256 = sha256(merged.bytes);
  const digest = previewDigest({ round: state.round, snapshotSha256: state.wave.snapshotSha256, reports: state.reports, skip, select, merged, planSha256 });
  return { merged, planSha256, digest };
}

function readDecision(path) {
  let data;
  try {
    data = JSON.parse(readFileSync(resolve(path), "utf8"));
  } catch (error) {
    refuse(`cannot read the decision ${path}: ${error.message}`);
  }
  const strings = (list) => Array.isArray(list) && list.every((item) => typeof item === "string");
  const valid = data !== null && typeof data === "object" && !Array.isArray(data) && Object.keys(data).sort().join() === "preview,select,skip"
    && /^[0-9a-f]{64}$/.test(data.preview) && strings(data.skip) && strings(data.select);
  if (!valid) refuse('the decision must be {"preview": <digest of the preview>, "skip": [<ids>], "select": [<ids>]}');
  return data;
}

/** What the owner approved after a round: { authorization, edits }, read from a file that holds exactly those two keys. */
function readLater(path) {
  const shape = 'the file must be {"authorization": <what the owner approved, and when>, "edits": [{"id", "label", "old", "new"}]}';
  let data;
  try {
    data = JSON.parse(readFileSync(resolve(path), "utf8"));
  } catch (error) {
    refuse(`cannot read the approved edits ${path}: ${error.message}`);
  }
  if (!sameKeys(data, "authorization,edits")) refuse(shape);
  if (!wellFormed(data.authorization) || !data.authorization.trim()) refuse(`the authorization is empty: say what the owner approved. ${shape}`);
  const problem = laterEditsProblem(data.edits);
  if (problem) refuse(`${problem}. ${shape}`);
  return { authorization: data.authorization, edits: data.edits.map(({ id, label, old, new: replacement }) => ({ id, label, old, new: replacement })) };
}

/** `bytes` at `path` only if nothing is there: a temporary sibling and a hard link, so the round file is never seen half written. */
function createExclusive(path, bytes) {
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, bytes);
  try {
    linkSync(temporary, path);
  } catch (error) {
    if (error.code === "EEXIST") refuse(`${path} already exists: it is not overwritten`);
    throw error;
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** The record of the round: everything the checker needs to replay the merge from the retained bytes. */
function recordOf(state, preview, previous, decision) {
  const { merged } = preview;
  return {
    version: 1,
    round: state.round,
    snapshotSha256: state.wave.snapshotSha256,
    planSha256: preview.planSha256,
    inputs: state.wave.inputs ?? null,
    decision: { skip: [...new Set(decision.skip)].sort(), select: [...new Set(decision.select)].sort() },
    required: state.required,
    reports: state.reports.map(({ lens, attempt, sha256: digest }) => ({ lens, path: `wave/round-${state.round}/reports/${lens}.md`, sha256: digest, attempt: attempt.n, sessionID: attempt.sessionID, promptID: attempt.promptID, blocked: attempt.blocked ?? [], questions: attempt.questions ?? null })),
    applied: merged.applied.map(({ id, lens, label, start, end, old, new: replacement, depends, sources }) => ({ id, lens, label, start, end, old, new: replacement, depends, sources })),
    notApplied: { refused: merged.refused, deferred: merged.deferred, duplicates: merged.duplicates, skipped: merged.skipped },
    preview: preview.digest,
    predecessor: previous,
  };
}

/** The round that this one continues: its file, which must be a wave record whose published plan is the plan this round reviewed. */
function predecessorOf(folder, state) {
  if (state.round === 1) return null;
  const path = join(folder, roundFile(state.round - 1));
  if (!existsSync(path)) refuse(`${roundFile(state.round - 1)} does not exist: round ${state.round} continues a published round`);
  const bytes = readFileSync(path);
  const parsed = parseRound(bytes.toString("utf8"));
  if (!parsed.record) refuse(`${roundFile(state.round - 1)} is not a wave record: ${parsed.reason}`);
  if (publishedPlanSha(parsed.record) !== state.wave.snapshotSha256) refuse(`round ${state.round} reviewed a plan that is not the one ${roundFile(state.round - 1)} published`);
  return { round: state.round - 1, sha256: sha256(bytes) };
}

/**
 * Finish the publication that the journal of `round` describes, under the guard: the targets are written only if each is still what the journal expects (the plan is the one
 * that the step started from or the staged one; the round file is absent or the one that the step started from or the staged one), so that bytes of anyone else are never
 * overwritten. First the publication of the wave, then each change that the owner approved after the round (`apply --record-later`) in the order of the journal. Then the
 * journal is committed and the ledger records what the next round starts from. Returns { recovered, ... }: `recovered` is false when nothing was left to do.
 */
function completePublication(folder, ledger, round) {
  const kept = roundDir(folder, round);
  const journalPath = join(kept, "journal.json");
  if (!existsSync(journalPath)) refuse(`nothing to recover: round ${round} has no journal (${journalPath})`);
  let journal;
  try {
    journal = JSON.parse(readFileSync(journalPath, "utf8"));
  } catch (error) {
    refuse(`${journalPath} cannot be read: ${error.message}`);
  }
  const wave = ledger.waves[String(round)];
  if (!wave) refuse(`round ${round} has not been started`);
  const roundPath = join(folder, roundFile(round));
  const planPath = join(folder, "plan.md");
  if (journal.state === "committed" && wave.committed && wave.published?.roundSha256 === journal.roundSha256 && (journal.later ?? []).every(({ state }) => state === "committed")) return { recovered: false, round, state: "committed" };

  const staged = (name, digest) => {
    const path = join(kept, name);
    if (!existsSync(path) || fileSha256(path) !== digest) refuse(`${path} is not what the journal staged: nothing is written`);
    return readFileSync(path);
  };
  const save = (next) => {
    journal = next;
    publish(journalPath, `${JSON.stringify(journal, null, 2)}\n`);
  };

  if (journal.state !== "committed" || !wave.committed) {
    // the round file that the wave itself published: the first change after it started from it
    const waveRoundSha256 = journal.later?.[0]?.roundBeforeSha256 ?? journal.roundSha256;
    const stagedPlan = staged("staged-plan.md", journal.stagedPlanSha256);
    const stagedRound = staged("staged-round.md", waveRoundSha256);
    const current = fileSha256(planPath);
    if (current !== journal.originalPlanSha256 && current !== journal.stagedPlanSha256) refuse(`${planPath} is neither the plan that round ${round} reviewed nor the staged plan: it changed outside the publication and is not overwritten`);
    if (existsSync(roundPath) && fileSha256(roundPath) !== waveRoundSha256) refuse(`${roundPath} exists and is not the staged round: it is not overwritten`);
    if (current !== journal.stagedPlanSha256) publish(planPath, stagedPlan);
    if (!existsSync(roundPath)) createExclusive(roundPath, stagedRound);
    save({ ...journal, state: "committed" });
  }

  for (const step of (journal.later ?? []).filter(({ state }) => state !== "committed")) {
    const stagedPlan = staged(`later-${step.n}-plan.md`, step.planAfterSha256);
    const stagedRound = staged(`later-${step.n}-round.md`, step.roundAfterSha256);
    const plan = fileSha256(planPath);
    const file = fileSha256(roundPath);
    if (plan !== step.planBeforeSha256 && plan !== step.planAfterSha256) refuse(`${planPath} is neither the plan that change ${step.n} after round ${round} started from nor the one it staged: it changed outside the recording and is not overwritten`);
    if (file !== step.roundBeforeSha256 && file !== step.roundAfterSha256) refuse(`${roundPath} is neither the round file that change ${step.n} started from nor the one it staged: it is not overwritten`);
    if (plan !== step.planAfterSha256) publish(planPath, stagedPlan);
    if (file !== step.roundAfterSha256) publish(roundPath, stagedRound);
    save({ ...journal, roundSha256: step.roundAfterSha256, later: journal.later.map((item) => (item.n === step.n ? { ...item, state: "committed" } : item)) });
  }

  const { record } = parseRound(readFileSync(roundPath, "utf8"));
  if (!record || sha256(renderRound(record)) !== journal.roundSha256) refuse(`${roundPath} is not the round file that the journal ends with: the ledger is not changed`);
  wave.published = { previewDigest: journal.preview, planSha256: journal.later?.at(-1)?.planAfterSha256 ?? journal.stagedPlanSha256, roundSha256: journal.roundSha256, roundFile: roundPath };
  // what the next round starts from: `start` reads `committed` to admit it and `applied` (offsets in this round's snapshot) with `later` (no offsets) to scope a confirmation
  wave.committed = true;
  wave.applied = record.applied;
  if (record.later) wave.later = record.later;
  else delete wave.later;
  saveLedger(folder, ledger);
  return { recovered: true, round, state: "committed" };
}

/**
 * Record the edits that the owner approved after `round` was published, under the guard: the plan changes by exactly those edits, each where its old text occurs exactly once at its
 * step, and the round file gains the `## Later edits` section and the chain entry that authorizes them. Written through the journal like the publication itself, so that
 * `--recover` finishes an interrupted recording. Nothing is written unless the round is published and committed, is not finalized, is not continued by another round, and the plan is
 * still the one that it published.
 */
function recordLater(folder, ledger, round, file) {
  const wave = ledger.waves[String(round)];
  if (!wave) refuse(`round ${round} has not been started`);
  const input = readLater(file);
  const kept = roundDir(folder, round);
  const journalPath = join(kept, "journal.json");
  const roundPath = join(folder, roundFile(round));
  const planPath = join(folder, "plan.md");
  if (!existsSync(journalPath)) refuse(`round ${round} is not published: it has no journal (${journalPath}); publish it with a decision first`);
  let journal;
  try {
    journal = JSON.parse(readFileSync(journalPath, "utf8"));
  } catch (error) {
    refuse(`${journalPath} cannot be read: ${error.message}`);
  }
  const steps = journal.later ?? [];
  if (journal.state !== "committed" || !wave.committed || wave.published?.roundSha256 !== journal.roundSha256 || steps.some(({ state }) => state !== "committed")) refuse(`the publication of round ${round} is not committed: run apply --round ${round} --recover first`);
  if (ledger.waves[String(round + 1)]) refuse(`round ${round + 1} continues from round ${round}: the plan is not edited after it, record the change against the latest round`);
  const parsed = existsSync(roundPath) ? parseRound(readFileSync(roundPath, "utf8")) : { reason: `${roundPath} does not exist` };
  if (!parsed.record) refuse(`${roundFile(round)} is not a wave record: ${parsed.reason}`);
  if (parsed.tail !== "") refuse(`${roundFile(round)} is final: a stop marker follows its record, so nothing is recorded after it`);
  const { record } = parsed;
  if (sha256(renderRound(record)) !== journal.roundSha256) refuse(`${roundFile(round)} is not the round file that the journal ends with`);
  if (fileSha256(planPath) !== publishedPlanSha(record)) refuse(`${planPath} is not the plan that round ${round} published: it changed after the publication, so the approved edits are not recorded against it`);

  const plan = readFileSync(planPath);
  const replayed = replayLater(plan, input.edits);
  if (replayed.reason) refuse(replayed.reason);
  const step = { authorization: input.authorization, planBefore: sha256(plan), planAfter: sha256(replayed.bytes), edits: input.edits };
  const round2 = Buffer.from(renderRound({ ...record, later: [...(record.later ?? []), step] }), "utf8");
  const n = steps.length + 1;
  // everything that will exist is written first, the journal entry last of them: a crash after it leaves what is needed to finish
  publish(join(kept, `later-${n}-plan.md`), replayed.bytes);
  publish(join(kept, `later-${n}-round.md`), round2);
  publish(journalPath, `${JSON.stringify({ ...journal, later: [...steps, { n, state: "pending", planBeforeSha256: step.planBefore, planAfterSha256: step.planAfter, roundBeforeSha256: journal.roundSha256, roundAfterSha256: sha256(round2) }] }, null, 2)}\n`);
  completePublication(folder, ledger, round);
  return { recorded: true, round, plan: planPath, roundFile: roundPath, planSha256: step.planAfter, roundSha256: sha256(round2), edits: input.edits.map(({ id, label }) => ({ id, label })) };
}

const STOP_MARKERS = { early: "Stop early: no further rounds", limit: "Stop at the round limit: no further rounds" };

/**
 * Append the stop marker that the rules of a serial round allow to the published round file, under the guard, as one rename: `early` for a round that applied nothing and left no
 * finding deferred, `limit` once the configured rounds are used (a [blocker] applied at the last configured round needs its confirmation round first). Nothing is written while the
 * publication is pending, the plan or an input changed after the round, a lens is blocked, or something other than a stop marker follows the record. A repeat is a replay.
 * A blocked lens, and a lens that asks an open question in a round that applied nothing, is let through when `plan.md` lists it (`decisionsListed`) and then gives one entry of
 * `warnings`; an open question of a round that applied edits is not examined.
 */
function finalizeRound(folder, ledger, round) {
  const wave = ledger.waves[String(round)];
  if (!wave) refuse(`round ${round} has not been started`);
  const kept = roundDir(folder, round);
  const journalPath = join(kept, "journal.json");
  const roundPath = join(folder, roundFile(round));
  if (!existsSync(journalPath)) refuse(`round ${round} is not published: it has no journal (${journalPath}); publish it with a decision first`);
  const journal = JSON.parse(readFileSync(journalPath, "utf8"));
  if (journal.state !== "committed" || !wave.committed) refuse(`the publication of round ${round} is not committed: run apply --round ${round} --recover first`);
  const parsed = existsSync(roundPath) ? parseRound(readFileSync(roundPath, "utf8")) : { reason: `${roundPath} does not exist` };
  if (!parsed.record) refuse(`${roundFile(round)} is not a wave record: ${parsed.reason}`);
  const { record, tail } = parsed;
  const markers = Object.entries(STOP_MARKERS).map(([kind, title]) => [kind, `\n## ${title}\n`]);
  if (tail !== "" && !markers.some(([, text]) => text === tail)) refuse(`${roundFile(round)}: something other than a stop marker follows the generated record, so it is not finalized`);

  // plan.md is read once: the digest of these bytes is what the pin compares, and their text is what decides which lenses are listed
  const planPath = join(folder, "plan.md");
  let planBytes = null;
  try {
    planBytes = readFileSync(planPath);
  } catch {}
  if (planBytes === null || sha256(planBytes) !== publishedPlanSha(record)) refuse(`${planPath} is not the plan that round ${round} published: it changed after the publication. Record the change with apply --record-later, or start a fresh round`);
  const planText = planBytes.toString("utf8");
  const warnings = [];
  for (const report of record.reports.filter((item) => item.blocked?.length)) {
    if (!decisionsListed(planText, report.lens)) refuse(`lens ${report.lens} is blocked on ${report.blocked.join(", ")}: the owner's question is open: ${report.questions}; ${decisionHint(report.lens)}`);
    warnings.push(listedWarning(report.lens, report.blocked, report.questions));
  }
  for (const [file, key] of [["00-request.md", "request"], ["01-research.md", "research"]]) {
    const path = join(folder, file);
    if (existsSync(path) && fileSha256(path) !== record.inputs?.[key]) refuse(`${file} changed after round ${round} was reviewed with it: no round saw the change. Run a wave on it, or leave the plan open`);
  }

  const edited = record.applied.length > 0 || record.notApplied.deferred.length > 0 || laterEditsOf(record).length > 0;
  let kind;
  if (!edited) {
    // a blocked lens always has a question and is listed above, so it already gave its one entry
    for (const report of record.reports.filter((item) => item.questions && !item.blocked?.length)) {
      if (!decisionsListed(planText, report.lens)) refuse(`lens ${report.lens} asks the owner a question that is still open: ${report.questions}; ${decisionHint(report.lens)}`);
      warnings.push(listedQuestionWarning(report.lens, report.questions));
    }
    kind = "early";
  } else if (round < ledger.rounds) refuse(`round ${round} applied edits or left a finding deferred while round ${round + 1} is still owed: run it, then finalize`);
  else if (round === ledger.rounds && [...record.applied, ...laterEditsOf(record)].some(({ label }) => label === "blocker")) refuse(`a [blocker] edit was applied after round ${round}: start the confirmation round ${round + 1}, then finalize that one`);
  else kind = "limit";

  const marker = markers.find(([name]) => name === kind)[1];
  if (tail !== "" && tail !== marker) refuse(`${roundFile(round)} already ends with another stop marker than the one that its record allows`);
  if (tail === "") publish(roundPath, renderRound(record) + marker);
  return { finalized: true, replayed: tail !== "", round, marker: STOP_MARKERS[kind], warnings };
}

function applyWave(options, write) {
  const folder = realpathSync(resolve(options.folder));
  // the modes that work on a round that is already published: each reads the ledger under the guard
  const published = options.finalize ? finalizeRound : options.recover ? completePublication : options.recordLater ? (dir, ledger, round) => recordLater(dir, ledger, round, options.recordLater) : null;
  if (published) {
    const release = acquire(folder);
    try {
      const ledger = loadLedger(folder);
      if (ledger?.mode !== "wave") refuse(`${folder} has no wave run: ${LEDGER} is missing or is not a wave ledger`);
      write(published(folder, ledger, options.round));
      return 0;
    } finally {
      release();
    }
  }
  const snapshot = resolve(options.snapshot);
  const release = acquire(folder);
  try {
    const state = readWave(folder, snapshot, options.round);
    if (options.dryRun) {
      const preview = previewOf(state, options);
      const { merged } = preview;
      write({
        preview: true, round: options.round, complete: state.missing.length === 0, required: state.required, missing: state.missing, digest: preview.digest,
        snapshotSha256: state.wave.snapshotSha256, stagedPlanSha256: preview.planSha256,
        reports: state.reports.map(({ lens, edits, attempt, sha256: digest }) => ({ lens, sha256: digest, edits: edits.length, blocked: attempt.blocked ?? [], questions: attempt.questions ?? null })),
        applied: merged.applied.map(({ id, label, depends }) => ({ id, label, depends })), refused: merged.refused, deferred: merged.deferred, duplicates: merged.duplicates, skipped: merged.skipped,
      });
      return 0;
    }

    const decision = readDecision(options.decision);
    if (state.missing.length) refuse(`the wave is not complete: no accepted report for ${state.missing.join(", ")}`);
    const preview = previewOf(state, decision);
    if (preview.digest !== decision.preview) refuse("the decision is not for this preview: the reports, the skips or the selection are not the ones it was made for; run --dry-run again");
    const planPath = join(folder, "plan.md");
    const roundPath = join(folder, roundFile(options.round));
    const kept = roundDir(folder, options.round);
    if (existsSync(roundPath) || existsSync(join(kept, "journal.json"))) refuse(`round ${options.round} is already published or being published: ${roundPath}. To finish an interrupted publication run apply --round ${options.round} --recover.`);
    if (fileSha256(planPath) !== state.wave.snapshotSha256) refuse(`${planPath} is not the plan that round ${options.round} reviewed: it changed after the snapshot`);
    const previous = predecessorOf(folder, state);

    const record = recordOf(state, preview, previous, decision);
    const round = Buffer.from(renderRound(record), "utf8");
    // everything that will exist is written first, the journal last of them: a crash after it leaves what is needed to finish
    publish(join(kept, "snapshot-plan.md"), state.plan);
    for (const { lens, bytes } of state.reports) publish(join(kept, "reports", `${lens}.md`), bytes);
    publish(join(kept, "staged-plan.md"), preview.merged.bytes);
    publish(join(kept, "staged-round.md"), round);
    const journal = { version: 1, round: options.round, state: "pending", preview: preview.digest, originalPlanSha256: state.wave.snapshotSha256, stagedPlanSha256: preview.planSha256, roundSha256: sha256(round) };
    publish(join(kept, "journal.json"), `${JSON.stringify(journal, null, 2)}\n`);
    completePublication(folder, state.ledger, options.round);
    write({ published: true, round: options.round, plan: planPath, roundFile: roundPath, planSha256: preview.planSha256, roundSha256: journal.roundSha256, applied: preview.merged.applied.map(({ id, label }) => ({ id, label })) });
    return 0;
  } finally {
    release();
  }
}

function runApply(argv, { write = (value) => process.stdout.write(`${JSON.stringify(value)}\n`) } = {}) {
  return applyWave(parseApply(argv), write);
}

const SUBCOMMANDS = { start: runStart, collect: runCollect, apply: runApply };

function main(argv) {
  const [name, ...rest] = argv;
  const run = SUBCOMMANDS[name];
  if (!run) {
    console.error(`review-wave: unknown subcommand: ${name ?? "(none)"} (known: ${Object.keys(SUBCOMMANDS).join(", ")})`);
    return 2;
  }
  try {
    return run(rest);
  } catch (error) {
    if (error instanceof Usage) {
      console.error(error.message);
      return 2;
    }
    if (error instanceof Refusal) {
      console.error(error.message);
      return 3;
    }
    throw error;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
