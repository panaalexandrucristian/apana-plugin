#!/usr/bin/env node
// Checks the files of one make-plan folder against the format the skill fixes, one step at a time or all of them.
// Usage: node check-plan.mjs <plan-folder> <request|research|approaches|comparison|review|plan|files|snapshot|all> [--round N] [--rounds N] [--verify-reviewed-plan] [--out <folder>]
// Exit 0: every check passed. Exit 1: the failures are printed, one per line, each naming the file and what to redo.
// `all` allows `--rounds N` review rounds and one confirmation round after them (N + 1 in all); a round file beyond that fails.
// A round at or after round N may end with `## Stop at the round limit: no further rounds` after its digest, with every applied edit a labeled line (`- <id> [blocker]: ...` or `[refinement]`); after round N only refinements may be left unreviewed.
// `snapshot` prints one JSON object { sha256, plan, filesRead }: the plan's digest and text from one read, and the text of 05-files-read.md (null when absent).
// `snapshot --out <folder>` writes those two texts, exactly as read, to <folder>/plan.md and <folder>/files-read.md (no file when there is no list)
// and prints { sha256, plan, filesRead } with the paths of the two files (filesRead null when there is none), so that no text passes through the caller.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { acquire, attemptSetDigest, checkReport, committedAttempts, confirmLensesOf, decisionHint, decisionsListed, headingsOutsideFences, laterEditsOf, laterProblem, lensesOf, listedWarning, mergeEdits, parseRound, previewDigest, proseLines, publishedPlanSha, renderRound, unassigned } from "./review-wave.mjs";

const STEPS = ["request", "research", "approaches", "comparison", "review", "plan", "files", "snapshot", "all"];
const EVIDENCE = /(\S+\.\w+:\d+)|(https?:\/\/\S+)|(\b[0-9a-f]{7,40}\b)/;
const UNSURE = /\b(probably|presumably|maybe|perhaps|TBD|TODO|I assume|we assume|should work|I believe|I guess|not sure|unsure)\b/i;
const NO_REPORT = /^Not independently reviewed: .{3,}/;
const STOP_EARLY = "Stop early: no further rounds";
const ROUND_LIMIT = "Stop at the round limit: no further rounds";
const PLAN_DIGEST = "Reviewed plan SHA-256";
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const LEGACY_STOP = /^## Applied edits\s*\n+\s*None\.?[ \t]*\n(?:(?!^## )[^\n]*\n)*\n*^## Stop early: no further rounds\s*$/m;

function reviewFooter(text) {
  const headings = sections(text, 2);
  const applied = headings.findIndex(({ title }) => title === "Applied edits");
  const footer = applied < 0 ? [] : headings.slice(applied + 1);
  const records = headings.filter(({ title }) => title.startsWith(PLAN_DIGEST));
  const digest = records.length === 1 && footer[0] === records[0] && records[0].title === PLAN_DIGEST
    ? records[0].body.trim().match(/^[0-9a-f]{64}$/)?.[0]
    : undefined;
  return { headings, applied, footer, records, digest };
}

const sections = (text, level) => {
  const marker = "#".repeat(level);
  const parts = text.split(new RegExp(`^${marker} (?!#)`, "m")).slice(1);
  return parts.map((part) => ({ title: part.split("\n")[0].trim(), body: part.slice(part.indexOf("\n") + 1) }));
};
/** The phases and the `Criterion:` lines of a plan outside code fences, as the lenses of a wave read them: `phases` as { title, body } with the body's prose, `criteria` as { line, n }, and `prose` all lines outside fences. */
function wavePlanParts(text) {
  const lines = proseLines(text);
  const headings = headingsOutsideFences(text);
  const phases = headings.filter(({ level, title }) => level === 2 && /^Phase \d+/.test(title)).map((phase) => {
    const to = headings.find(({ level, from }) => level <= 2 && from > phase.from)?.from ?? text.length;
    return { title: phase.title, body: lines.filter(({ from }) => from >= phase.next && from < to).map((line) => line.text).join("\n") };
  });
  const criteria = lines.filter(({ text: line }) => /^Criterion:/.test(line)).map((line) => ({ line: line.text, n: text.slice(0, line.from).split("\n").length }));
  return { phases, criteria, prose: lines.map((line) => line.text).join("\n") };
}
const has = (text, heading) => new RegExp(`^#{1,4} ${heading}\\b`, "mi").test(text);
const approachesOf = (text) => sections(text, 2).filter(({ title }) => /^Approach [A-Z]\b/.test(title));
const phasesOf = (body) => sections(body, 3).filter(({ title }) => /^Phase \d+/.test(title));
const bodyOf = (text, heading) => text.match(new RegExp(`^#{1,4} ${heading}\\b[^\\n]*\\n?([\\s\\S]*?)(?=^#{1,4} |(?![\\s\\S]))`, "mi"))?.[1].trim();

function read(folder, name, fails) {
  const path = join(folder, name);
  if (!existsSync(path)) {
    fails.push(`${name}: the file does not exist. Write it.`);
    return undefined;
  }
  const text = readFileSync(path, "utf8");
  if (!text.trim()) {
    fails.push(`${name}: the file is empty. Write it.`);
    return undefined;
  }
  return text;
}

const check = {
  request(folder, fails) {
    const text = read(folder, "00-request.md", fails);
    if (!text) return;
    if (!has(text, "Request")) fails.push("00-request.md: missing the heading `## Request`. Add the request, verbatim.");
    if (has(text, "Request") && !bodyOf(text, "Request")) fails.push("00-request.md: `## Request` is empty. Paste the request, verbatim.");
    if (has(text, "Owner decisions") && !bodyOf(text, "Owner decisions")) fails.push("00-request.md: `## Owner decisions` is empty. List the owner's answers verbatim, or write `No functional questions: <why>`.");
    if (!has(text, "Owner decisions")) fails.push("00-request.md: missing the heading `## Owner decisions`. List the owner's answers verbatim, or write `No functional questions: <why the repository already answers them>`.");
  },
  research(folder, fails) {
    const text = read(folder, "01-research.md", fails);
    if (!text) return;
    for (const heading of ["Standards", "Best practices", "Precedents", "Layers", "How this project tests"]) {
      if (!has(text, heading)) fails.push(`01-research.md: missing the heading \`## ${heading}\`. Add it with what the helper or you found, or what was searched and not found.`);
      else if (!bodyOf(text, heading)) fails.push(`01-research.md: \`## ${heading}\` is empty. Write what was found, or what was searched and not found.`);
    }
    const precedents = bodyOf(text, "Precedents");
    if (precedents && !EVIDENCE.test(precedents)) fails.push("01-research.md: `## Precedents` has no evidence (file:line, a commit hash or a URL). Name the commit or file of the comparable implementation.");
    const proofs = text.split("\n").filter((line) => EVIDENCE.test(line)).length;
    if (proofs < 3) fails.push(`01-research.md: only ${proofs} lines carry evidence (file:line, a commit hash or a URL); at least 3 are needed. Read the cited files again and cite them.`);
  },
  approaches(folder, fails) {
    const text = read(folder, "02-approaches.md", fails);
    if (!text) return;
    const approaches = approachesOf(text);
    const single = /^## Only one approach\b/m.test(text);
    const letters = approaches.map(({ title }) => title[9]);
    if (letters.some((letter, i) => letter !== String.fromCharCode(65 + i))) fails.push(`02-approaches.md: the approaches are lettered ${letters.join(", ")}; use A, B, C in order, each once.`);
    if (approaches.length < 2 && !single) fails.push("02-approaches.md: fewer than two `## Approach A` / `## Approach B` sections. Draft a second approach, or add `## Only one approach` with what rules out every other.");
    if (single && approaches.length < 1) fails.push("02-approaches.md: `## Only one approach` needs the one approach written as `## Approach A`.");
    for (const { title, body } of approaches) {
      if (!/^Files:[ \t]*\S/m.test(body)) fails.push(`02-approaches.md: ${title} has no \`Files:\` line naming each file it changes and why it is strictly necessary.`);
      if (!/^Network:[ \t]*\S/m.test(body)) fails.push(`02-approaches.md: ${title} has no \`Network:\` line (the requests before and after, when and how often each new one runs and why no existing response holds its data, or \`none added\` with the evidence).`);
      const phases = phasesOf(body);
      if (!phases.length) fails.push(`02-approaches.md: ${title} has no \`### Phase N\` section.`);
      phases.forEach((phase, i) => {
        if (Number(phase.title.match(/^Phase (\d+)/)[1]) !== i + 1) fails.push(`02-approaches.md: ${title}, ${phase.title} is out of order; number the phases 1, 2, 3 in sequence.`);
      });
      for (const phase of phases) {
        if (!/^Test first:[ \t]*\S/m.test(phase.body)) fails.push(`02-approaches.md: ${title}, ${phase.title} has no \`Test first:\` line (the test, its command and the failure it must show).`);
        if (!/^Then:[ \t]*\S/m.test(phase.body)) fails.push(`02-approaches.md: ${title}, ${phase.title} has no \`Then:\` line (the smallest change that makes it pass).`);
      }
      if (!/^End-to-end:[ \t]*\S/m.test(body)) fails.push(`02-approaches.md: ${title} has no \`End-to-end:\` line (the scenario, the command and the pass condition, or the gap and what is needed).`);
    }
  },
  comparison(folder, fails) {
    const text = read(folder, "03-comparison.md", fails);
    if (!text) return;
    const approaches = approachesOf(text);
    if (!approaches.length) fails.push("03-comparison.md: no `## Approach X` section. Give each approach its own section.");
    for (const { title, body } of approaches) {
      if (!/^Pros:[ \t]*\S/m.test(body)) fails.push(`03-comparison.md: ${title} has no \`Pros:\` list.`);
      if (!/^Cons:[ \t]*\S/m.test(body)) fails.push(`03-comparison.md: ${title} has no \`Cons:\` list.`);
    }
    if (!/^## Choice\b/m.test(text)) fails.push("03-comparison.md: missing `## Choice`. Say which approach is kept and why each other loses.");
    else if (!/Chosen: Approach [A-Z]\b/.test(text)) fails.push("03-comparison.md: `## Choice` must contain the line `Chosen: Approach X`.");
  },
  review(folder, fails, { round }) {
    const name = `04-review-round-${round}.md`;
    const text = read(folder, name, fails);
    if (!text) return {};
    if (NO_REPORT.test(text.trim())) return { fallback: true };
    const { records, digest } = reviewFooter(text);
    const appliedAt = text.search(/^## Applied edits[ \t]*\r?$/m);
    const report = records.length && appliedAt >= 0 ? text.slice(0, appliedAt).trimEnd() : text;
    const reportOpening = records.length ? /^## Review report[ \t]*\r?$/ : /^## Review report\b/m;
    if (!reportOpening.test(records.length ? report.split("\n")[0] : report)) fails.push(`${name}: the reviewer's report must start with its own \`## Review report\` heading. Save the complete text the reviewer returned, word for word, not a summary.`);
    for (const heading of ["Proposed plan edits", "Questions for the owner"]) {
      if (!has(report, heading)) fails.push(`${name}: the reviewer's \`## ${heading}\` is missing. Save the complete report, or start the round again.`);
      else if (!bodyOf(report, heading)) fails.push(`${name}: the reviewer's \`## ${heading}\` is empty. Save the complete report, or start the round again.`);
    }
    if (report.length < 400) fails.push(`${name}: only ${report.length} characters, too short for a reviewer's report. Save the full text, or start the round again.`);
    if (records.length && !digest) fails.push(`${name}: invalid reviewed-plan digest footer. Use the saved snapshot digest.`);
    if (!/^## Applied edits\b/m.test(text)) fails.push(`${name}: missing \`## Applied edits\`. Say which proposed edits you applied to plan.md, or \`None\`.`);
    else if (!bodyOf(text, "Applied edits")) fails.push(`${name}: \`## Applied edits\` is empty. Say which proposed edits you applied to plan.md, or \`None\`.`);
    return { text };
  },
  plan(folder, fails, { wave = false } = {}) {
    const text = read(folder, "plan.md", fails);
    if (!text) return;
    if (!/^Approach chosen: [A-Z]\b.*03-comparison\.md/m.test(text)) fails.push("plan.md: missing the line `Approach chosen: X (comparison in 03-comparison.md)`.");
    const rejected = approachesOf(text).length;
    if (rejected) fails.push(`plan.md: has ${rejected} \`## Approach X\` sections; it keeps the chosen approach only. Remove the others.`);
    // a wave reads the phases and the criteria as its lenses do, outside code fences; the serial route reads every line
    const { phases, criteria, prose } = wave ? wavePlanParts(text) : { phases: sections(text, 2).filter(({ title }) => /^Phase \d+/.test(title)), criteria: undefined, prose: text };
    if (!phases.length) fails.push("plan.md: no `## Phase N` section.");
    phases.forEach((phase, i) => {
      if (Number(phase.title.match(/^Phase (\d+)/)[1]) !== i + 1) fails.push(`plan.md: ${phase.title} is out of order; number the phases 1, 2, 3 in sequence.`);
    });
    for (const phase of phases) {
      if (!/^Test first:[ \t]*\S/m.test(phase.body)) fails.push(`plan.md: ${phase.title} has no \`Test first:\` line.`);
      if (!/^Then:[ \t]*\S/m.test(phase.body)) fails.push(`plan.md: ${phase.title} has no \`Then:\` line.`);
    }
    const criterionLines = criteria ?? text.split("\n").map((line, i) => ({ line, n: i + 1 })).filter(({ line }) => /^Criterion:/.test(line));
    for (const { line, n } of criterionLines) {
      if (!/^Criterion: .+Check: .+Status: planned, not run/.test(line)) fails.push(`plan.md:${n}: "${line.slice(0, 60)}" is not in the form \`Criterion: ... Check: ... Status: planned, not run\`.`);
    }
    if (!has(text, "Network requests")) fails.push("plan.md: missing `## Network requests` (each request added or run more often, when and how often, and why no existing response holds its data; or `None added` with the evidence).");
    else if (!bodyOf(text, "Network requests")) fails.push("plan.md: `## Network requests` is empty (write `None added` with the evidence when the plan adds no request).");
    if (!has(text, "End-to-end")) fails.push("plan.md: missing `## End-to-end` (the scenario, or the gap and what is needed).");
    else if (!bodyOf(text, "End-to-end")) fails.push("plan.md: `## End-to-end` is empty (the scenario, or the gap and what is needed).");
    if (!/^Criterion: .+Check: .+Status: planned, not run/m.test(prose)) fails.push("plan.md: no acceptance criterion in the form `Criterion: ... Check: ... Status: planned, not run`.");
    if (!/^## Decision needed from the user\b/m.test(text)) fails.push("plan.md: missing `## Decision needed from the user` (write `None` when everything is answered).");
    if (has(text, "Decision needed from the user") && !bodyOf(text, "Decision needed from the user")) fails.push("plan.md: `## Decision needed from the user` is empty (write `None` when everything is answered).");
    const open = text.split(/^## Decision needed from the user\b/m);
    const before = open[0];
    const unsure = before.split("\n").map((line, i) => [line, i + 1]).filter(([line]) => UNSURE.test(line));
    for (const [line, n] of unsure) fails.push(`plan.md:${n}: "${line.trim().slice(0, 80)}" is an assumption. Find the answer, or turn it into a verification step.`);
    const questions = before.split("\n").map((line, i) => [line, i + 1]).filter(([line]) => /\?[)"'`*]*\s*$/.test(line.trim()));
    for (const [line, n] of questions) fails.push(`plan.md:${n}: "${line.trim().slice(0, 80)}" is a question. A plan contains none; answer it, or move it to \`Decision needed from the user\`.`);
    if (/\bgit (add|commit|push)\b/.test(before) && !/commit is part of the request/i.test(before)) fails.push("plan.md: a step runs `git add`, `git commit` or `git push`. Committing is never a step unless the request asks for it.");
  },
  files(folder, fails) {
    const name = "05-files-read.md";
    const text = read(folder, name, fails);
    if (!text) return;
    const regenerate = "Run files-read.mjs again; do not edit the list by hand.";
    const [head, ...rest] = text.split(/^## /m);
    for (const [label, pattern] of [
      ["Project:", /^Project: \/\S/m],
      ["Sessions:", /^Sessions: \S/m],
      ["From:", /^From: \S.* to \S/m],
      ["Outside the project:", /^Outside the project: \d+ reads, not listed$/m],
      ["Other subagents:", /^Other subagents: \d+, not listed$/m],
      ["Coverage:", /^Coverage: (complete|incomplete: \S.*)$/m],
    ]) if (!pattern.test(head)) fails.push(`${name}: missing or malformed \`${label}\` line. ${regenerate}`);
    const sectionsRead = rest.map((part) => ({ title: part.split("\n")[0].trim(), lines: part.split("\n").slice(1).map((l) => l.trimEnd()).filter((l) => l && !/^<!--.*-->$/.test(l)) }));
    if (!sectionsRead.some(({ title }) => title === "Main agent")) fails.push(`${name}: missing \`## Main agent\`. ${regenerate}`);
    const range = (r) => {
      const [a, b] = r.split("-").map(Number);
      return a >= 1 && a <= b;
    };
    const partOk = (part) => {
      if (["whole file", "no lines returned", "extent unavailable"].includes(part)) return true;
      const m = part.match(/^(lines|pages) (\d+-\d+(?:, \d+-\d+)*)$/);
      return Boolean(m) && m[2].split(", ").every(range);
    };
    const ENTRY = /^- (`[^`]+`|`` .+? ``): (.+)$/;
    for (const { title, lines } of sectionsRead) {
      if (title !== "Main agent" && !/^Subagent: \S/.test(title)) fails.push(`${name}: \`## ${title}\` is neither \`## Main agent\` nor \`## Subagent: <description>\`. ${regenerate}`);
      if (!lines.length) fails.push(`${name}: \`## ${title}\` is empty; it needs \`None.\` or one entry per file. ${regenerate}`);
      else if (lines.includes("None.") && lines.length > 1) fails.push(`${name}: \`## ${title}\` has \`None.\` and entries; it has one or the other. ${regenerate}`);
      for (const line of lines) {
        if (line === "None.") continue;
        const m = line.match(ENTRY);
        if (!m || !m[2].split("; ").every(partOk)) fails.push(`${name}: in \`## ${title}\`, "${line.slice(0, 80)}" is not \`- \\\`<path>\\\`: <parts>\` with parts \`whole file\`, \`lines a-b, ...\`, \`pages a-b, ...\`, \`no lines returned\` or \`extent unavailable\`. ${regenerate}`);
      }
    }
  },
};

// ---- the wave path (`--mode wave`): the round files that `review-wave.mjs apply` generated, checked against the ledger and the bytes that it retained ----

const SKILL_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "SKILL.md");
const STOPS = new Map([["", undefined], [`\n## ${STOP_EARLY}\n`, STOP_EARLY], [`\n## ${ROUND_LIMIT}\n`, ROUND_LIMIT]]);
const roundName = (round) => `04-review-round-${round}.md`;
const keptName = (round, file) => `wave/round-${round}/${file}`;
const readKept = (folder, round, file) => {
  const path = join(folder, keptName(round, file));
  return existsSync(path) ? readFileSync(path) : null;
};
const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** The ledger of the run, or undefined with the reason: the wave contract is asked for by the caller, so a missing or another-mode record is a failure and never selects the serial parser. */
function loadWave(folder, fails, rounds) {
  const path = join(folder, "wave.json");
  if (!existsSync(path)) {
    fails.push("wave.json: no wave run is recorded in this folder, but the wave contract was asked for (--mode wave). Run the rounds with review-wave.mjs; a serial record does not stand in for it.");
    return undefined;
  }
  let ledger;
  try {
    ledger = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    fails.push(`wave.json: cannot be read: ${error.message}`);
    return undefined;
  }
  if (ledger?.mode !== "wave" || !ledger.waves || typeof ledger.waves !== "object" || !Number.isInteger(ledger.rounds)) {
    fails.push(`wave.json: the run is not a wave run (mode ${JSON.stringify(ledger?.mode)}). The wave contract was asked for (--mode wave).`);
    return undefined;
  }
  if (rounds !== undefined && rounds !== ledger.rounds) fails.push(`wave.json: the run was started with ${plural(ledger.rounds, "configured round")}, not ${rounds}.`);
  return ledger;
}

/**
 * The list of files read against the wave run (`--mode wave`). Its `Review waves:` line names, by a digest, the attempts that wave.json committed when the list was
 * collected, so a retry or a confirmation attempt that came later outdates it; its `Coverage:` line names a required reviewer that it could not attribute. Both
 * fail the final check (`--verify-reviewed-plan`), because an independent review cannot be claimed from a list that omits a reviewer, and warn before it.
 * Nothing is read from OpenCode here: the list is the evidence that was collected.
 */
function waveList(folder, ledger, fails, final) {
  const path = join(folder, "05-files-read.md");
  if (!existsSync(path)) return;
  const head = readFileSync(path, "utf8").split(/^## /m)[0];
  const problem = (text) => fails.push(final ? text : `warning: ${text}`);
  const regenerate = "Run files-read.mjs again; do not edit the list by hand.";
  const committed = committedAttempts(ledger);
  if (committed.length) {
    const named = head.match(/^Review waves: (\d+) reviewer attempts committed \(sha256 ([0-9a-f]{64})\)$/m);
    if (!named) problem(`05-files-read.md: no \`Review waves:\` line, but wave.json commits ${plural(committed.length, "reviewer attempt")}; the list was collected before them. ${regenerate}`);
    else if (named[2] !== attemptSetDigest(committed)) problem(`05-files-read.md: it does not name the reviewer attempts that wave.json commits now (${committed.length}; it names ${named[1]}): a retry or a confirmation attempt came after the list, or the record changed. ${regenerate}`);
  }
  const prefix = "missing reviewer attribution: ";
  const coverage = head.match(/^Coverage: incomplete: (.*)$/m)?.[1] ?? "";
  for (const gap of coverage.split("; ").filter((part) => part.startsWith(prefix))) {
    problem(`05-files-read.md: Coverage names a required reviewer that is not attributed (${gap.slice(prefix.length)}); an independent review cannot be claimed from this list. ${regenerate}`);
  }
}

/** `body` while no review-wave command writes the run: a read under the guard is one generation of the files, or it is refused. */
function guarded(folder, fails, body) {
  let release;
  try {
    release = acquire(folder);
  } catch (error) {
    fails.push(`wave.lock: ${error.message}`);
    return;
  }
  try {
    body();
  } finally {
    release();
  }
}

/** The lenses that the retained snapshot of a round requires: its own, or for the confirmation round those of the edits that the previous round applied. */
function lensesFromSnapshot(folder, round, ledger, snapshot) {
  const skill = readFileSync(SKILL_PATH, "utf8");
  if (round <= ledger.rounds) return lensesOf(snapshot, skill);
  const file = join(folder, roundName(round - 1));
  const previous = existsSync(file) ? parseRound(readFileSync(file, "utf8")).record : undefined;
  const old = readKept(folder, round - 1, "snapshot-plan.md");
  return previous && old ? confirmLensesOf(old.toString("utf8"), snapshot, previous.applied, skill, { later: previous.later ?? [] }).lenses : undefined;
}

/**
 * One round file of a wave: it must be exactly what its record generates (followed by nothing or by a stop marker), and the record must be what the ledger and the retained
 * bytes give: the lenses that the retained snapshot requires, each report with its digest and its accepted attempt, the edits that the reports and the decision merge to, the
 * plan that came out, the predecessor round and the committed journal. { record, stop, warnings } for a file that is one; the failures are in `fails`. A blocked lens that
 * `plan.md` lists under `## Decision needed from the user` (an entry that names the lens) is a warning that the caller pushes, not a failure: a `warning:` line pushed here would
 * make the round count as invalid.
 */
function waveRound(folder, round, ledger, fails) {
  const name = roundName(round);
  const path = join(folder, name);
  if (!existsSync(path)) {
    fails.push(`${name}: the file does not exist. Write it.`);
    return {};
  }
  const text = readFileSync(path, "utf8");
  if (!text.trim()) {
    fails.push(`${name}: the file is empty. Write it.`);
    return {};
  }
  if (NO_REPORT.test(text.trim())) return { fallback: true };
  const bad = (what) => fails.push(`${name}: ${what}`);
  const parsed = parseRound(text);
  if (!parsed.record) {
    bad(`not a wave record: ${parsed.reason}. A wave round is written by review-wave.mjs apply; do not write or edit it by hand.`);
    return {};
  }
  const { record, tail } = parsed;
  if (!STOPS.has(tail)) bad(`only a stop marker (\`## ${STOP_EARLY}\` or \`## ${ROUND_LIMIT}\`) may follow the generated record, written by review-wave.mjs apply --finalize.`);
  if (record.round !== round) bad(`the record is for round ${record.round}, not round ${round}.`);
  const rendered = renderRound(record);
  const entry = ledger.waves[String(round)];
  if (!entry) bad(`wave.json has no record that round ${round} was started.`);
  else {
    if (entry.snapshotSha256 !== record.snapshotSha256) bad("wave.json records another snapshot for this round than the record does.");
    if (Boolean(entry.confirm) !== (round > ledger.rounds)) bad(`wave.json: the confirmation flag of this round does not fit ${plural(ledger.rounds, "configured round")}.`);
    if (!entry.committed || entry.published?.roundSha256 !== sha256(rendered)) bad("wave.json does not record this round as published with the bytes that the record generates.");
  }

  const journalName = keptName(round, "journal.json");
  let journal = null;
  try {
    journal = JSON.parse(readKept(folder, round, "journal.json")?.toString("utf8") ?? "null");
  } catch {}
  if (!journal) fails.push(`${journalName}: missing or unreadable: the publication of round ${round} left no journal.`);
  else if (journal.state !== "committed") fails.push(`${journalName}: the publication of round ${round} is not committed (state ${JSON.stringify(journal.state)}). Run review-wave.mjs apply --round ${round} --recover.`);
  else if (journal.roundSha256 !== sha256(rendered) || journal.originalPlanSha256 !== record.snapshotSha256 || journal.stagedPlanSha256 !== record.planSha256 || journal.preview !== record.preview) fails.push(`${journalName}: does not match the record of round ${round}.`);
  else {
    const steps = journal.later ?? [];
    const listed = record.later ?? [];
    if (steps.some(({ state }) => state !== "committed")) fails.push(`${journalName}: a later edit of round ${round} is not committed. Run review-wave.mjs apply --round ${round} --recover.`);
    else if (steps.length !== listed.length || steps.some((step, i) => step.planBeforeSha256 !== listed[i]?.planBefore || step.planAfterSha256 !== listed[i]?.planAfter)) fails.push(`${journalName}: the later edits that it lists are not the ones of the record of round ${round}.`);
  }

  const snapshot = readKept(folder, round, "snapshot-plan.md");
  const retained = snapshot !== null && sha256(snapshot) === record.snapshotSha256;
  if (!retained) bad(`the retained snapshot ${keptName(round, "snapshot-plan.md")} is missing or is not the plan that round ${round} reviewed.`);
  let lenses;
  if (retained) {
    try {
      lenses = lensesFromSnapshot(folder, round, ledger, snapshot.toString("utf8"));
    } catch (error) {
      bad(`cannot derive the lenses of the retained snapshot: ${error.message}`);
    }
  }
  if (lenses) {
    const ids = lenses.map((lens) => lens.id);
    if (![record.required, ...(entry ? [entry.required] : [])].every((recorded) => sameJson(recorded, ids))) bad(`the required lenses of the record or of wave.json (${(record.required ?? []).join(", ")}) are not the lenses of its retained snapshot (${ids.join(", ")}).`);
    if (round <= ledger.rounds) {
      const free = unassigned(snapshot.toString("utf8"), lenses);
      if (free.length) bad(`no lens owns ${free.join(", ")} of the retained snapshot.`);
    }
    for (const lens of lenses) if (entry && !sameJson(entry.lenses?.[lens.id]?.obligations, lens.obligations)) bad(`lens ${lens.id}: wave.json records other obligations than the retained snapshot gives it.`);
  }

  const wanted = lenses ?? (record.required ?? []).map((id) => ({ id, obligations: entry?.lenses?.[id]?.obligations ?? [] }));
  const reports = [];
  const warnings = [];
  // plan.md of the folder, read once for all the lenses of the round; a file that is missing or unreadable lists nothing
  let planText;
  const planOfFolder = () => {
    if (planText === undefined) {
      try {
        planText = readFileSync(join(folder, "plan.md"), "utf8");
      } catch {
        planText = "";
      }
    }
    return planText;
  };
  let waveBytes;
  let replayable = retained && Boolean(lenses);
  for (const lens of wanted) {
    const item = record.reports.find((report) => report.lens === lens.id);
    const fail = (what) => {
      bad(`report ${lens.id}: ${what}`);
      replayable = false;
    };
    if (!item) {
      bad(`required lens ${lens.id} has no report in the record: the round is not complete.`);
      replayable = false;
      continue;
    }
    const at = keptName(round, `reports/${lens.id}.md`);
    const bytes = readKept(folder, round, `reports/${lens.id}.md`);
    if (item.path !== at || !bytes || sha256(bytes) !== item.sha256) { fail(`${at} is missing or is not the report that the record names.`); continue; }
    const attempt = entry?.lenses?.[lens.id]?.attempts?.find((candidate) => candidate.n === item.attempt);
    if (!attempt || attempt.outcome !== "accepted" || attempt.sessionID !== item.sessionID || attempt.promptID !== item.promptID || attempt.reportSha256 !== item.sha256) { fail(`wave.json does not bind attempt ${item.attempt} (its session, prompt and accepted report) to the report that the record names.`); continue; }
    const checked = checkReport(bytes.toString("utf8"), lens.obligations);
    if (checked.reason) { fail(`not a usable report: ${checked.reason}.`); continue; }
    if (!sameJson(checked.blocked, item.blocked) || (checked.questions ?? null) !== (item.questions ?? null)) bad(`report ${lens.id}: the blocked obligations or the owner questions of the record are not the ones that its report holds.`);
    if (checked.blocked.length) {
      if (decisionsListed(planOfFolder(), lens.id)) warnings.push(listedWarning(lens.id, checked.blocked, checked.questions));
      else bad(`lens ${lens.id} is blocked on ${checked.blocked.join(", ")}: the owner's question is open: ${checked.questions}; ${decisionHint(lens.id)}`);
    }
    reports.push({ lens: lens.id, edits: checked.edits, sha256: item.sha256 });
  }
  for (const item of record.reports) if (!wanted.some((lens) => lens.id === item.lens)) bad(`the record holds a report of ${item.lens}, which is not a required lens.`);

  if (replayable && reports.length === wanted.length) {
    const { skip = [], select = [] } = record.decision ?? {};
    const known = new Set(reports.flatMap(({ lens, edits }) => edits.map((edit) => `${lens}/${edit.id}`)));
    const unknown = [...skip, ...select].filter((id) => !known.has(id));
    if (unknown.length) bad(`the decision names ${unknown.join(", ")}, which no report of the round proposes.`);
    try {
      const merged = mergeEdits(snapshot, reports.map(({ lens, edits }) => ({ lens, edits })), { skip, select });
      const planSha256 = sha256(merged.bytes);
      const results = [
        ["applied edits", sameJson(merged.applied.map(({ id, lens, label, start, end, old, new: replacement, depends, sources }) => ({ id, lens, label, start, end, old, new: replacement, depends, sources })), record.applied)],
        ["edits not applied", sameJson({ refused: merged.refused, deferred: merged.deferred, duplicates: merged.duplicates, skipped: merged.skipped }, record.notApplied)],
        ["plan", planSha256 === record.planSha256],
        ["preview digest", previewDigest({ round, snapshotSha256: record.snapshotSha256, reports, skip, select, merged, planSha256 }) === record.preview],
      ];
      for (const [what, same] of results) if (!same) bad(`replaying the record on the retained snapshot gives other ${what} than the record states. Each applied edit must be the one that its accepted report and the decision give.`);
      if (planSha256 === record.planSha256) waveBytes = merged.bytes;
    } catch (error) {
      bad(`replaying the record on the retained snapshot failed: ${error.message}`);
    }
  }

  // the edits that the owner approved after the round: a chain from the plan that the wave published, replayed on its bytes when they could be replayed
  const afterwards = laterProblem(record, waveBytes);
  if (afterwards) bad(`the later edits are not valid: ${afterwards}.`);

  if (round === 1) {
    if (record.predecessor !== null) bad("round 1 has no predecessor, but the record names one.");
  } else {
    const previousName = roundName(round - 1);
    const previousPath = join(folder, previousName);
    if (!existsSync(previousPath)) bad(`its predecessor ${previousName} does not exist: round ${round} continues a published round.`);
    else {
      const previousBytes = readFileSync(previousPath);
      const previous = parseRound(previousBytes.toString("utf8")).record;
      if (!sameJson(record.predecessor, { round: round - 1, sha256: sha256(previousBytes) })) bad(`its predecessor ${previousName} is no longer the file that this round continued.`);
      if ((previous ? publishedPlanSha(previous) : undefined) !== record.snapshotSha256) bad(`it reviewed a plan that its predecessor ${previousName} did not publish.`);
    }
  }
  return { record, stop: STOPS.get(tail), warnings };
}

/** What the limit rules of `checkRounds` read from the latest round of a serial run: its footer and its `## Applied edits`. */
function legacyView(text) {
  const { headings, applied, footer, records, digest } = reviewFooter(text);
  const appliedBody = applied >= 0 ? headings[applied].body.trim() : "";
  const stopIndex = digest ? 1 : 0;
  return {
    digest,
    noEdits: applied >= 0 && /^None\.?$/.test(appliedBody),
    labeled: appliedBody.split("\n").filter((line) => /^\s*(?:[-*]|\d+[.)])\s/.test(line)),
    stop: footer[stopIndex]?.title,
    closed: footer.length === stopIndex + 1,
    sealed: records.length > 0,
    legacyStop: LEGACY_STOP.test(text),
  };
}

/** The same facts from the record of a wave round: the applied edits, and those that the owner approved after the round, with their labels, are the record's own lists and not text. */
function waveView({ record, stop } = {}) {
  if (!record) return { noEdits: false, labeled: [], closed: true, sealed: true };
  const edits = [...record.applied, ...laterEditsOf(record)];
  return {
    digest: record.snapshotSha256,
    noEdits: edits.length === 0,
    labeled: edits.map(({ id, label }) => `- ${JSON.stringify(id)} [${label}]`),
    stop,
    closed: true,
    sealed: true,
    published: publishedPlanSha(record),
    record,
  };
}

function checkRounds(folder, fails, rounds, verifyReviewedPlan, wave) {
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > 5) {
    fails.push("all: pass --rounds N, the configured review count from 1 to 5.");
    return;
  }
  const nums = [];
  for (const file of readdirSync(folder)) {
    if (!file.startsWith("04-review-round-") || !file.endsWith(".md")) continue;
    const digits = file.slice("04-review-round-".length, -3);
    const n = Number(digits);
    if (!/^[1-9]\d*$/.test(digits) || !Number.isSafeInteger(n)) {
      fails.push(`${file}: use a canonical positive round number.`);
      continue;
    }
    nums.push(n);
  }
  nums.sort((a, b) => a - b);

  const missing = (n) => fails.push(`04-review-round-${n}.md: the file does not exist. Write it.`);
  const skipped = [];
  let last = 0;
  let latest = {};
  let reportValid = false;
  const listed = [];
  for (const round of nums) {
    if (round > last + 1) missing(last + 1);
    const before = fails.length;
    latest = wave ? waveRound(folder, round, wave, fails) : check.review(folder, fails, { round });
    reportValid = fails.length === before;
    listed.push(...(latest.warnings ?? []));
    if (latest.fallback) skipped.push(round);
    last = round;
  }

  const limit = rounds + 1;
  if (last > limit) fails.push(`04-review-round-${last}.md: round ${last} is beyond the round limit (${rounds} configured + 1 confirmation = ${limit}). Apply what it proposes, list the edits as not independently reviewed and stop.`);

  const { digest, noEdits, labeled, stop, closed, sealed, legacyStop, published, record } = wave ? waveView(latest) : legacyView(latest.text ?? "");
  const stopped = reportValid && noEdits && closed && stop === STOP_EARLY;

  // The round limit: after the configured count, a round may end with edits that no round saw. Each applied edit is a labeled line;
  // after round `rounds` only refinements may be left unreviewed, after the confirmation round (`rounds` + 1) any edit may.
  const unlabeled = labeled.filter((line) => !/\[(?:blocker|refinement)\]/.test(line));
  const blockers = labeled.filter((line) => /\[blocker\]/.test(line));
  const atLimit = last >= rounds && reportValid && digest && closed && stop === ROUND_LIMIT;
  let limitStop = false;
  if (atLimit && !noEdits) {
    if (!labeled.length || unlabeled.length) fails.push(`04-review-round-${last}.md: after the round limit marker, \`## Applied edits\` lists each edit as a line \`- <id> [blocker]: ...\` or \`- <id> [refinement]: ...\`; label every one.`);
    else if (last === rounds && blockers.length) fails.push(`04-review-round-${last}.md: a [blocker] edit was applied after round ${last}; start the confirmation round ${limit}, then put the limit marker after its digest.`);
    else limitStop = true;
  } else if (atLimit) limitStop = true;

  let covered = false;
  if (verifyReviewedPlan) {
    const planPath = join(folder, "plan.md");
    const current = existsSync(planPath) ? sha256(readFileSync(planPath)) : undefined;
    if (limitStop) {
      covered = digest === current;
      if (wave && current !== published) fails.push(`plan.md: bytes differ from the plan that round ${last} published. Record the change with review-wave.mjs apply --record-later, or start a fresh reviewer.`);
      else if (!covered && noEdits) fails.push(`plan.md: bytes differ from round ${last}'s snapshot and its \`## Applied edits\` says \`None\`. Record each edit there with its label, or start a fresh reviewer.`);
      else if (!covered) fails.push(`warning: plan.md differs from round ${last}'s snapshot by the edits listed under its \`## Applied edits\`: no round saw them, and the final message must list them as not independently reviewed.`);
      if (blockers.length) fails.push(`warning: round ${last} applied [blocker] edits at the round limit: no round saw them, and the final message must say so.`);
    } else if (!reportValid || !digest || !noEdits) {
      fails.push(`plan.md: the latest round must be an independent report with one valid reviewed-plan digest and no applied edits, or end at the round limit with \`## ${ROUND_LIMIT}\` after its digest. Start a fresh reviewer.`);
    } else if (existsSync(planPath)) {
      covered = digest === current;
      if (!covered) fails.push(`plan.md: bytes differ from round ${last}'s snapshot. Start a fresh reviewer.`);
    }
    // the request and the research that the reviewers of the latest round were given: a change of either with the same plan bytes is a change that no round saw
    if (wave && record && reportValid) {
      for (const [file, key] of [["00-request.md", "request"], ["01-research.md", "research"]]) {
        const path = join(folder, file);
        if (!existsSync(path)) continue;
        if (!record.inputs?.[key]) fails.push(`${file}: the record of round ${last} does not name the ${key} that its reviewers were given.`);
        else if (sha256(readFileSync(path)) !== record.inputs[key]) fails.push(`${file}: changed after round ${last} was reviewed with it. No round saw the change: run a wave on it, or leave it open and do not claim an independent final review.`);
      }
    }
  }
  const canStop = verifyReviewedPlan ? limitStop || (stopped && covered)
    : limitStop || (sealed ? stopped : legacyStop);
  if (!canStop) {
    for (let n = last + 1; n <= rounds; n += 1) missing(n);
  }
  if (skipped.length) fails.push(`warning: round ${skipped.join(", ")} was not independently reviewed; the final message must say so.`);
  // pushed only now: a `warning:` line pushed while a round was read would make `reportValid` false
  fails.push(...listed);
}

/** `body(ledger)` for the wave run of the folder, read under the guard; a folder with no wave.json is a failure and never takes the guard. */
function underWave(folder, fails, rounds, body) {
  if (!existsSync(join(folder, "wave.json"))) {
    loadWave(folder, fails, rounds);
    return;
  }
  guarded(folder, fails, () => {
    const ledger = loadWave(folder, fails, rounds);
    if (ledger) body(ledger);
  });
}

export function checkPlan(folder, step, { rounds, round, verifyReviewedPlan = false, mode } = {}) {
  const fails = [];
  if (!existsSync(folder)) return [`${folder}: the folder does not exist.`];
  if (step === "review") {
    if (!Number.isSafeInteger(round) || round < 1) return ["review: pass --round N, a positive whole number."];
    if (mode === "wave") underWave(folder, fails, undefined, (ledger) => { fails.push(...(waveRound(folder, round, ledger, fails).warnings ?? [])); });
    else check.review(folder, fails, { round });
  } else if (step === "all") {
    for (const name of ["request", "research", "approaches", "comparison", "plan", "files"]) check[name](folder, fails, { wave: mode === "wave" });
    if (mode === "wave") {
      underWave(folder, fails, rounds, (ledger) => {
        checkRounds(folder, fails, rounds, verifyReviewedPlan, ledger);
        waveList(folder, ledger, fails, verifyReviewedPlan);
      });
    } else checkRounds(folder, fails, rounds, verifyReviewedPlan);
    const chosen = existsSync(join(folder, "plan.md")) ? readFileSync(join(folder, "plan.md"), "utf8").match(/^Approach chosen: ([A-Z])\b/m)?.[1] : undefined;
    const comparison = existsSync(join(folder, "03-comparison.md")) ? readFileSync(join(folder, "03-comparison.md"), "utf8").match(/Chosen: Approach ([A-Z])\b/)?.[1] : undefined;
    const lettersIn = (name) => (existsSync(join(folder, name)) ? approachesOf(readFileSync(join(folder, name), "utf8")).map(({ title }) => title[9]) : []);
    const drafted = lettersIn("02-approaches.md");
    const compared = lettersIn("03-comparison.md");
    for (const letter of drafted) if (compared.length && !compared.includes(letter)) fails.push(`03-comparison.md: no \`## Approach ${letter}\` section, but 02-approaches.md drafts it. Compare every approach.`);
    if (comparison && compared.length && !compared.includes(comparison)) fails.push(`03-comparison.md: chose Approach ${comparison}, which is not one of its approaches (${compared.join(", ")}).`);
    if (chosen && comparison && chosen !== comparison) fails.push(`plan.md keeps approach ${chosen} but 03-comparison.md chose ${comparison}. Make them agree.`);
  } else {
    check[step](folder, fails, {});
  }
  return fails;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [folder, step, ...rest] = process.argv.slice(2);
  const flag = (name) => {
    const at = rest.indexOf(name);
    return at >= 0 ? Number(rest[at + 1]) : undefined;
  };
  if (!folder || !STEPS.includes(step)) {
    console.error(`usage: check-plan.mjs <plan-folder> <${STEPS.join("|")}> [--round N] [--rounds N] [--verify-reviewed-plan] [--mode wave] [--out <folder>]`);
    process.exit(2);
  }
  const unknown = rest.filter((arg) => arg.startsWith("--") && !["--round", "--rounds", "--verify-reviewed-plan", "--mode", "--out"].includes(arg));
  if (unknown.length) {
    console.error(`unknown flag ${unknown.join(", ")}; use --round N or --rounds N.`);
    process.exit(2);
  }
  const mode = rest.includes("--mode") ? rest[rest.indexOf("--mode") + 1] : undefined;
  if (rest.includes("--mode") && (mode !== "wave" || !["review", "all"].includes(step))) {
    console.error("usage: --mode wave applies only to review and all, and wave is the only mode that it takes; without it the serial record is checked.");
    process.exit(2);
  }
  const outFolder = rest.includes("--out") ? rest[rest.indexOf("--out") + 1] : undefined;
  if (rest.includes("--out") && (!outFolder || outFolder.startsWith("--") || step !== "snapshot")) {
    console.error("usage: --out <folder> applies only to snapshot.");
    process.exit(2);
  }
  for (const name of ["--round", "--rounds"]) {
    if (rest.includes(name) && !Number.isInteger(flag(name))) {
      console.error(`usage: ${name} takes a whole number.`);
      process.exit(2);
    }
  }
  const rounds = flag("--rounds");
  if (rounds < 1 || rounds > 5) {
    console.error("usage: --rounds takes a whole number from 1 to 5.");
    process.exit(2);
  }
  const verifyReviewedPlan = rest.includes("--verify-reviewed-plan");
  if (verifyReviewedPlan && step !== "all") {
    console.error("usage: --verify-reviewed-plan applies only to all.");
    process.exit(2);
  }
  if (step === "snapshot") {
    try {
      const bytes = readFileSync(join(folder, "plan.md"));
      const plan = bytes.toString("utf8");
      if (!Buffer.from(plan).equals(bytes) || !plan.trim()) throw new Error();
      // the list of files read goes to the reviewer with the plan, as written, so that nobody has to read it back with line numbers
      const list = join(folder, "05-files-read.md");
      const filesRead = existsSync(list) ? readFileSync(list, "utf8") : null;
      if (outFolder === undefined) console.log(JSON.stringify({ sha256: sha256(bytes), plan, filesRead }));
      else {
        // the texts go to files, from the same read, so that start-reviewer.mjs puts them in the brief and the main agent never holds them
        try {
          mkdirSync(outFolder, { recursive: true });
          const planFile = resolve(outFolder, "plan.md");
          const listFile = resolve(outFolder, "files-read.md");
          writeFileSync(planFile, bytes);
          if (filesRead === null) rmSync(listFile, { force: true });
          else writeFileSync(listFile, filesRead);
          console.log(JSON.stringify({ sha256: sha256(bytes), plan: planFile, filesRead: filesRead === null ? null : listFile }));
        } catch (error) {
          console.error(`snapshot --out: cannot write ${outFolder}: ${error.code ?? error.message}`);
          process.exitCode = 1;
        }
      }
    } catch {
      console.error("plan.md: snapshot requires a readable, nonempty UTF-8 plan.");
      process.exitCode = 1;
    }
  } else {
    const fails = checkPlan(folder, step, { rounds, round: flag("--round"), verifyReviewedPlan, mode });
    if (step === "all" && !verifyReviewedPlan) {
      fails.push("warning: structural validation only; final plan bytes were not verified against a review.");
    }
    const errors = fails.filter((f) => !f.startsWith("warning:"));
    for (const line of fails) console.log(line);
    console.log(errors.length ? `FAIL: ${errors.length} problem(s) in step ${step}. Redo that step and run this check again.` : `OK: step ${step}`);
    // not process.exit: a warning can hold a whole question, and on a pipe an exit right after the write cuts the output off
    process.exitCode = errors.length ? 1 : 0;
  }
}
