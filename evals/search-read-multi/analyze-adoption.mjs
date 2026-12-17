#!/usr/bin/env node
// Applies the decision rule of eval-plan-adoption.md section 4 to completed runs of the adoption evaluation: one `current` run and
// one or more candidate runs, all on cases-context.jsonl with 3 trials per case.
//
//   analyze-adoption.mjs --current DIRS --cand NAME=DIRS [--cand NAME=DIRS ...] [--primary N --controls N] [--json OUT.json]
//
// --primary and --controls are the graded trials each run must have (default 18 and 12: cases-context.jsonl, 3 trials; the held-out
// set cases-holdout.jsonl with 3 trials has 9 and 6).
//
// A DIR is the --out folder of `eval_harness.py run` (summary.json and results.jsonl); DIRS is one DIR or several joined by commas, in
// the same order for every arm. Nothing here runs a model.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ADOPTION = 0.5; // share of graded primary trials that send a `searches` list with at least LIST_MIN entries
const LIST_MIN = 2;
const TURN_RATIO = 0.8;
const CALL_RATIO = 0.8;
const TURN_FLOOR = 2; // a tool call and the answer: no run can take fewer turns than this
const WALL_RATIO = 1.05;
let PRIMARY_TRIALS = 18; // 6 primary cases x 3 trials
let CONTROL_TRIALS = 12; // 4 control cases x 3 trials

function args(argv) {
  const o = { cand: [] };
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i], value = argv[i + 1];
    if (value === undefined) throw new Error(`missing value after ${key}`);
    if (key === "--current") o.current = value;
    else if (key === "--json") o.json = value;
    else if (key === "--primary" && /^\d+$/.test(value)) PRIMARY_TRIALS = Number(value);
    else if (key === "--controls" && /^\d+$/.test(value)) CONTROL_TRIALS = Number(value);
    else if (key === "--cand" && /^[\w-]+=.+/.test(value)) o.cand.push(value.split(/=(.*)/s).slice(0, 2));
    else throw new Error(`usage: analyze-adoption.mjs --current DIR --cand NAME=DIR [...] [--json FILE] (bad argument ${key})`);
  }
  if (!o.current || o.cand.length === 0) throw new Error("--current and at least one --cand are required");
  return o;
}

const median = (xs) => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

// DIRS may name several runs of one arm, separated by commas (the dev pool of the amendment: cases-context.jsonl and cases-holdout.jsonl).
function load(dirs) {
  const runs = dirs.split(",").map(loadOne);
  return { datasets: runs.map((run) => run.summary.dataset_sha256).join(","), outcomes: runs.map((run) => run.summary.outcomes), trials: runs.flatMap((run) => run.trials) };
}

function loadOne(dir) {
  const summary = JSON.parse(readFileSync(join(dir, "summary.json"), "utf8"));
  const rows = readFileSync(join(dir, "results.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  if (summary.cases_total !== rows.length) throw new Error(`${dir}: summary counts ${summary.cases_total} cases, results.jsonl has ${rows.length}`);
  // The list sizes are taken from the recorded tool calls, so that runs made before the adapter recorded them are read the same way.
  const sizes = (calls) => (Array.isArray(calls) ? calls : []).filter((c) => c?.name === "search_read" && Array.isArray(c.args?.searches)).map((c) => c.args.searches.length);
  const trials = rows.flatMap((row) => row.trials.map((t) => ({
    caseId: row.case_id, primary: row.should_trigger === true, outcome: t.outcome, bare: bareObject(t.response?.output),
    meta: t.response?.meta ? { ...t.response.meta, searchReadListSizes: sizes(t.response.tool_calls) } : null,
  })));
  if (trials.length !== summary.trials_total) throw new Error(`${dir}: summary counts ${summary.trials_total} trials, results.jsonl has ${trials.length}`);
  return { summary, trials };
}

// Added after the first dev run (post hoc, not part of the verdict): the regex checks are not anchored, so a reply that gives a wrong
// object and then a corrected one passes. A pass counts as strict only if the whole reply is one JSON object, as the prompts ask.
function bareObject(output) {
  try {
    const value = JSON.parse(String(output ?? "").trim());
    return value !== null && typeof value === "object" && !Array.isArray(value);
  } catch {
    return false;
  }
}

const listed = (meta) => (meta?.searchReadListSizes ?? []).some((size) => size >= LIST_MIN);

function describe(run) {
  const graded = (xs) => xs.filter((x) => x.outcome === "pass" || x.outcome === "fail");
  const all = run.trials;
  const primary = graded(all.filter((x) => x.primary)), controls = graded(all.filter((x) => !x.primary));
  const pm = primary.map((x) => x.meta).filter(Boolean), cm = controls.map((x) => x.meta).filter(Boolean);
  const perCase = {};
  for (const x of graded(all)) {
    const c = (perCase[x.caseId] ??= { primary: x.primary, pass: 0, trials: 0, withList: 0, turns: [], calls: [], lists: [] });
    c.trials++;
    if (x.outcome === "pass") c.pass++;
    if (listed(x.meta)) c.withList++;
    if (x.meta) {
      c.turns.push(x.meta.turns);
      c.calls.push(x.meta.toolCalls);
      c.lists.push(...(x.meta.searchReadListSizes ?? []));
    }
  }
  const tools = {};
  for (const m of [...pm, ...cm]) for (const [name, n] of Object.entries(m.tools ?? {})) tools[name] = (tools[name] ?? 0) + n;
  return {
    primaryGraded: primary.length, controlGraded: controls.length,
    notGradedAny: all.length - graded(all).length,
    passAll: graded(all).filter((x) => x.outcome === "pass").length, gradedAll: graded(all).length,
    passStrict: graded(all).filter((x) => x.outcome === "pass" && x.bare).length,
    primary: {
      medianTurns: median(pm.map((m) => m.turns)), medianCalls: median(pm.map((m) => m.toolCalls)), medianWallS: median(pm.map((m) => m.wallS)),
      medianTokensIn: median(pm.map((m) => m.tokensIn ?? NaN).filter(Number.isFinite)), medianTokensOut: median(pm.map((m) => m.tokensOut ?? NaN).filter(Number.isFinite)),
      trialsUsingSearchRead: pm.filter((m) => m.searchReadCalls > 0).length, trialsWithList: pm.filter(listed).length,
    },
    controls: {
      medianTurns: median(cm.map((m) => m.turns)), medianCalls: median(cm.map((m) => m.toolCalls)),
      trialsUsingSearchRead: cm.filter((m) => m.searchReadCalls > 0).length, trialsWithList: cm.filter(listed).length,
    },
    tools, perCase,
    searchReadSha256: [...new Set([...pm, ...cm].map((m) => m.searchReadSha256))],
  };
}

function verdict(cur, cand) {
  const short = [];
  for (const [name, a] of [["current", cur], ["candidate", cand]]) {
    if (a.primaryGraded < PRIMARY_TRIALS || a.controlGraded < CONTROL_TRIALS) short.push(`${name}: ${a.primaryGraded}/${PRIMARY_TRIALS} primary and ${a.controlGraded}/${CONTROL_TRIALS} control trials graded`);
    if (a.notGradedAny > 0) short.push(`${name}: ${a.notGradedAny} errored or ungraded trials`);
  }
  if (short.length) return { verdict: "CANNOT TELL", reasons: short };
  const p = cand.primary, q = cur.primary;
  const adoption = p.trialsWithList / cand.primaryGraded;
  const turnsTestable = q.medianTurns > TURN_FLOOR;
  const ok = {
    adoption: adoption >= ADOPTION,
    correct: cand.passAll >= cur.passAll,
    turns: turnsTestable ? p.medianTurns <= TURN_RATIO * q.medianTurns : null,
    calls: p.medianCalls <= CALL_RATIO * q.medianCalls,
    wall: p.medianWallS <= WALL_RATIO * q.medianWallS,
    controls: cand.controls.medianTurns <= cur.controls.medianTurns && cand.controls.medianCalls <= cur.controls.medianCalls,
  };
  const mark = (v) => (v ? "ok" : "NOT MET");
  const reasons = [
    `1 adoption: a list of >= ${LIST_MIN} searches in ${p.trialsWithList}/${cand.primaryGraded} primary trials = ${adoption.toFixed(2)} (need >= ${ADOPTION}): ${mark(ok.adoption)}`,
    `2 fully correct over all trials ${cand.passAll}/${cand.gradedAll} vs current ${cur.passAll}/${cur.gradedAll} (need >=): ${mark(ok.correct)}`,
    turnsTestable
      ? `3 median turns, primary ${p.medianTurns} vs ${q.medianTurns} = ${(p.medianTurns / q.medianTurns).toFixed(2)} (need <= ${TURN_RATIO}): ${mark(ok.turns)}`
      : `3 median turns of current is ${q.medianTurns}, at the floor of ${TURN_FLOOR}: cannot be tested (candidate ${p.medianTurns})`,
    `4 median tool calls, primary ${p.medianCalls} vs ${q.medianCalls} = ${(p.medianCalls / q.medianCalls).toFixed(2)} (need <= ${CALL_RATIO}): ${mark(ok.calls)}`,
    `5 median wall, primary ${p.medianWallS}s vs ${q.medianWallS}s = ${(p.medianWallS / q.medianWallS).toFixed(2)} (need <= ${WALL_RATIO}): ${mark(ok.wall)}`,
    `6 controls: median turns ${cand.controls.medianTurns} vs ${cur.controls.medianTurns}, median tool calls ${cand.controls.medianCalls} vs ${cur.controls.medianCalls} (need both <=): ${mark(ok.controls)}`,
  ];
  const failed = Object.values(ok).includes(false);
  return { verdict: failed ? "NOT MET" : turnsTestable ? "MET" : "CANNOT TELL", reasons, ok };
}

function main() {
  const o = args(process.argv.slice(2));
  const report = { rule: { ADOPTION, LIST_MIN, TURN_RATIO, CALL_RATIO, TURN_FLOOR, WALL_RATIO, PRIMARY_TRIALS, CONTROL_TRIALS }, arms: {}, verdicts: {} };
  const hashes = new Set();
  const runs = [["current", o.current], ...o.cand];
  for (const [name, dir] of runs) {
    const run = load(dir);
    hashes.add(run.datasets);
    report.arms[name] = { dir, ...describe(run), outcomes: run.outcomes };
  }
  if (hashes.size !== 1) throw new Error("the runs used different datasets");
  for (const [name] of o.cand) report.verdicts[name] = verdict(report.arms.current, report.arms[name]);
  const lines = [];
  for (const [name] of runs) {
    const a = report.arms[name], p = a.primary, c = a.controls;
    lines.push(`${name.padEnd(10)} pass ${a.passAll}/${a.gradedAll} (strict, reply is one JSON object: ${a.passStrict}; not graded ${a.notGradedAny})  primary: turns ${p.medianTurns} calls ${p.medianCalls} wall ${p.medianWallS}s tokens in ${p.medianTokensIn} out ${p.medianTokensOut}; search_read in ${p.trialsUsingSearchRead}, list in ${p.trialsWithList} of ${a.primaryGraded}  controls: turns ${c.medianTurns} calls ${c.medianCalls}, search_read in ${c.trialsUsingSearchRead}, list in ${c.trialsWithList} of ${a.controlGraded}`);
    lines.push(`           tools ${JSON.stringify(a.tools)}`);
    lines.push(`           per case (pass/trials, list/trials, turns, calls, list sizes): ${Object.entries(a.perCase).map(([id, x]) => `${id} ${x.pass}/${x.trials} ${x.withList}/${x.trials} [${x.turns}] [${x.calls}] [${x.lists}]`).join("; ")}`);
  }
  for (const [name, v] of Object.entries(report.verdicts)) lines.push(`\n${name}: ${v.verdict}\n  - ${v.reasons.join("\n  - ")}`);
  console.log(lines.join("\n"));
  if (o.json) writeFileSync(o.json, `${JSON.stringify(report, null, 2)}\n`);
}

main();
