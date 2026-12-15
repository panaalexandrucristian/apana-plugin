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
import { join, resolve } from "node:path";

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
  plan(folder, fails) {
    const text = read(folder, "plan.md", fails);
    if (!text) return;
    if (!/^Approach chosen: [A-Z]\b.*03-comparison\.md/m.test(text)) fails.push("plan.md: missing the line `Approach chosen: X (comparison in 03-comparison.md)`.");
    const rejected = approachesOf(text).length;
    if (rejected) fails.push(`plan.md: has ${rejected} \`## Approach X\` sections; it keeps the chosen approach only. Remove the others.`);
    const phases = sections(text, 2).filter(({ title }) => /^Phase \d+/.test(title));
    if (!phases.length) fails.push("plan.md: no `## Phase N` section.");
    phases.forEach((phase, i) => {
      if (Number(phase.title.match(/^Phase (\d+)/)[1]) !== i + 1) fails.push(`plan.md: ${phase.title} is out of order; number the phases 1, 2, 3 in sequence.`);
    });
    for (const phase of phases) {
      if (!/^Test first:[ \t]*\S/m.test(phase.body)) fails.push(`plan.md: ${phase.title} has no \`Test first:\` line.`);
      if (!/^Then:[ \t]*\S/m.test(phase.body)) fails.push(`plan.md: ${phase.title} has no \`Then:\` line.`);
    }
    text.split("\n").forEach((line, i) => {
      if (/^Criterion:/.test(line) && !/^Criterion: .+Check: .+Status: planned, not run/.test(line)) fails.push(`plan.md:${i + 1}: "${line.slice(0, 60)}" is not in the form \`Criterion: ... Check: ... Status: planned, not run\`.`);
    });
    if (!has(text, "Network requests")) fails.push("plan.md: missing `## Network requests` (each request added or run more often, when and how often, and why no existing response holds its data; or `None added` with the evidence).");
    else if (!bodyOf(text, "Network requests")) fails.push("plan.md: `## Network requests` is empty (write `None added` with the evidence when the plan adds no request).");
    if (!has(text, "End-to-end")) fails.push("plan.md: missing `## End-to-end` (the scenario, or the gap and what is needed).");
    else if (!bodyOf(text, "End-to-end")) fails.push("plan.md: `## End-to-end` is empty (the scenario, or the gap and what is needed).");
    if (!/^Criterion: .+Check: .+Status: planned, not run/m.test(text)) fails.push("plan.md: no acceptance criterion in the form `Criterion: ... Check: ... Status: planned, not run`.");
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

function checkRounds(folder, fails, rounds, verifyReviewedPlan) {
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
  for (const round of nums) {
    if (round > last + 1) missing(last + 1);
    const before = fails.length;
    latest = check.review(folder, fails, { round });
    reportValid = fails.length === before;
    if (latest.fallback) skipped.push(round);
    last = round;
  }

  const limit = rounds + 1;
  if (last > limit) fails.push(`04-review-round-${last}.md: round ${last} is beyond the round limit (${rounds} configured + 1 confirmation = ${limit}). Apply what it proposes, list the edits as not independently reviewed and stop.`);

  const { text = "" } = latest;
  const { headings, applied, footer, records, digest } = reviewFooter(text);
  const appliedBody = applied >= 0 ? headings[applied].body.trim() : "";
  const noEdits = applied >= 0 && /^None\.?$/.test(appliedBody);
  const stopIndex = digest ? 1 : 0;
  const stop = footer[stopIndex];
  const stopped = reportValid && noEdits && footer.length === stopIndex + 1
    && stop?.title === STOP_EARLY;

  // The round limit: after the configured count, a round may end with edits that no round saw. Each applied edit is a labeled line;
  // after round `rounds` only refinements may be left unreviewed, after the confirmation round (`rounds` + 1) any edit may.
  const labeled = appliedBody.split("\n").filter((line) => /^\s*(?:[-*]|\d+[.)])\s/.test(line));
  const unlabeled = labeled.filter((line) => !/\[(?:blocker|refinement)\]/.test(line));
  const blockers = labeled.filter((line) => /\[blocker\]/.test(line));
  const atLimit = last >= rounds && reportValid && digest && footer.length === stopIndex + 1 && stop?.title === ROUND_LIMIT;
  let limitStop = false;
  if (atLimit && !noEdits) {
    if (!labeled.length || unlabeled.length) fails.push(`04-review-round-${last}.md: after the round limit marker, \`## Applied edits\` lists each edit as a line \`- <id> [blocker]: ...\` or \`- <id> [refinement]: ...\`; label every one.`);
    else if (last === rounds && blockers.length) fails.push(`04-review-round-${last}.md: a [blocker] edit was applied after round ${last}; start the confirmation round ${limit}, then put the limit marker after its digest.`);
    else limitStop = true;
  } else if (atLimit) limitStop = true;

  let covered = false;
  if (verifyReviewedPlan) {
    const planPath = join(folder, "plan.md");
    if (limitStop) {
      covered = existsSync(planPath) && digest === sha256(readFileSync(planPath));
      if (!covered && noEdits) fails.push(`plan.md: bytes differ from round ${last}'s snapshot and its \`## Applied edits\` says \`None\`. Record each edit there with its label, or start a fresh reviewer.`);
      else if (!covered) fails.push(`warning: plan.md differs from round ${last}'s snapshot by the edits listed under its \`## Applied edits\`: no round saw them, and the final message must list them as not independently reviewed.`);
      if (blockers.length) fails.push(`warning: round ${last} applied [blocker] edits at the round limit: no round saw them, and the final message must say so.`);
    } else if (!reportValid || !digest || !noEdits) {
      fails.push(`plan.md: the latest round must be an independent report with one valid reviewed-plan digest and no applied edits, or end at the round limit with \`## ${ROUND_LIMIT}\` after its digest. Start a fresh reviewer.`);
    } else if (existsSync(planPath)) {
      covered = digest === sha256(readFileSync(planPath));
      if (!covered) fails.push(`plan.md: bytes differ from round ${last}'s snapshot. Start a fresh reviewer.`);
    }
  }
  const canStop = verifyReviewedPlan ? limitStop || (stopped && covered)
    : limitStop || (records.length ? stopped : LEGACY_STOP.test(text));
  if (!canStop) {
    for (let n = last + 1; n <= rounds; n += 1) missing(n);
  }
  if (skipped.length) fails.push(`warning: round ${skipped.join(", ")} was not independently reviewed; the final message must say so.`);
}

export function checkPlan(folder, step, { rounds, round, verifyReviewedPlan = false } = {}) {
  const fails = [];
  if (!existsSync(folder)) return [`${folder}: the folder does not exist.`];
  if (step === "review") {
    if (!Number.isSafeInteger(round) || round < 1) return ["review: pass --round N, a positive whole number."];
    check.review(folder, fails, { round });
  } else if (step === "all") {
    for (const name of ["request", "research", "approaches", "comparison", "plan", "files"]) check[name](folder, fails);
    checkRounds(folder, fails, rounds, verifyReviewedPlan);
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
    console.error(`usage: check-plan.mjs <plan-folder> <${STEPS.join("|")}> [--round N] [--rounds N] [--verify-reviewed-plan] [--out <folder>]`);
    process.exit(2);
  }
  const unknown = rest.filter((arg) => arg.startsWith("--") && !["--round", "--rounds", "--verify-reviewed-plan", "--out"].includes(arg));
  if (unknown.length) {
    console.error(`unknown flag ${unknown.join(", ")}; use --round N or --rounds N.`);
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
    const fails = checkPlan(folder, step, { rounds, round: flag("--round"), verifyReviewedPlan });
    if (step === "all" && !verifyReviewedPlan) {
      fails.push("warning: structural validation only; final plan bytes were not verified against a review.");
    }
    const errors = fails.filter((f) => !f.startsWith("warning:"));
    for (const line of fails) console.log(line);
    console.log(errors.length ? `FAIL: ${errors.length} problem(s) in step ${step}. Redo that step and run this check again.` : `OK: step ${step}`);
    process.exit(errors.length ? 1 : 0);
  }
}
