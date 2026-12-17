#!/usr/bin/env node
// Applies the decision rule of eval-plan.md section 4 to the three completed runs of the search_read evaluation.
//
//   analyze.mjs --current RUN_DIR --new12 RUN_DIR --new32 RUN_DIR [--json OUT.json]
//
// A RUN_DIR is the --out folder of `eval_harness.py run` (summary.json and results.jsonl). Nothing here runs a model.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const MIN_PRIMARY = 7; // graded primary trials per arm below which no verdict is given
const TURNS_RATIO = 0.8; // owner's rule: median turns of the new arm <= 0.80 of the current arm
const WALL_RATIO = 1.05; // owner's rule: wall time may rise by at most 5%

function args(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i].replace(/^--/, "");
    if (!["current", "new12", "new32", "json"].includes(key) || argv[i + 1] === undefined) throw new Error(`usage: analyze.mjs --current DIR --new12 DIR --new32 DIR [--json FILE] (bad argument ${argv[i]})`);
    o[key] = argv[i + 1];
  }
  for (const arm of ["current", "new12", "new32"]) if (!o[arm]) throw new Error(`--${arm} is required`);
  return o;
}

const median = (xs) => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const sum = (xs) => xs.reduce((a, b) => a + b, 0);

function load(dir) {
  const summary = JSON.parse(readFileSync(join(dir, "summary.json"), "utf8"));
  const rows = readFileSync(join(dir, "results.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  if (summary.cases_total !== rows.length) throw new Error(`${dir}: summary counts ${summary.cases_total} cases, results.jsonl has ${rows.length}`);
  const trials = rows.flatMap((row) => row.trials.map((t) => ({ caseId: row.case_id, primary: row.should_trigger === true, outcome: t.outcome, meta: t.response?.meta ?? null })));
  return { dir, summary, trials };
}

function describe(run, primary) {
  const t = run.trials.filter((x) => x.primary === primary);
  const graded = t.filter((x) => x.outcome === "pass" || x.outcome === "fail");
  const metas = graded.map((x) => x.meta).filter(Boolean);
  return {
    trials: t.length,
    pass: t.filter((x) => x.outcome === "pass").length,
    graded: graded.length,
    notGraded: t.length - graded.length,
    medianTurns: median(metas.map((m) => m.turns)),
    medianWallS: median(metas.map((m) => m.wallS)),
    totalWallS: Math.round(sum(metas.map((m) => m.wallS)) * 10) / 10,
    trialsUsingSearchRead: metas.filter((m) => m.searchReadCalls > 0).length,
    trialsUsingSearchList: metas.filter((m) => m.searchReadMultiCalls > 0).length,
    searchReadSha256: [...new Set(metas.map((m) => m.searchReadSha256))],
  };
}

function verdict(cur, neu) {
  const reasons = [];
  if (cur.graded < MIN_PRIMARY || neu.graded < MIN_PRIMARY) return { verdict: "CANNOT TELL", reasons: [`fewer than ${MIN_PRIMARY} graded primary trials (current ${cur.graded}, new ${neu.graded})`] };
  if (cur.notGraded > 0 || neu.notGraded > 0) return { verdict: "CANNOT TELL", reasons: [`errored or ungraded primary trials (current ${cur.notGraded}, new ${neu.notGraded}) block a claim`] };
  const turns = neu.medianTurns / cur.medianTurns, wall = neu.medianWallS / cur.medianWallS;
  const okTurns = turns <= TURNS_RATIO, okPass = neu.pass >= cur.pass, okWall = wall <= WALL_RATIO;
  reasons.push(`median turns ${neu.medianTurns} / ${cur.medianTurns} = ${turns.toFixed(2)} (need <= ${TURNS_RATIO}): ${okTurns ? "ok" : "NOT MET"}`);
  reasons.push(`fully correct ${neu.pass}/${neu.graded} vs ${cur.pass}/${cur.graded} (need new >= current): ${okPass ? "ok" : "NOT MET"}`);
  reasons.push(`median wall ${neu.medianWallS}s / ${cur.medianWallS}s = ${wall.toFixed(2)} (need <= ${WALL_RATIO}): ${okWall ? "ok" : "NOT MET"}`);
  if (neu.trialsUsingSearchList === 0) reasons.push("the model never sent a list of searches in this arm, so no difference can be credited to the new interface");
  return { verdict: okTurns && okPass && okWall && neu.trialsUsingSearchList > 0 ? "MET" : "NOT MET", reasons };
}

function main() {
  const o = args(process.argv.slice(2));
  const runs = Object.fromEntries(["current", "new12", "new32"].map((arm) => [arm, load(o[arm])]));
  const report = { rule: { MIN_PRIMARY, TURNS_RATIO, WALL_RATIO }, arms: {}, verdicts: {} };
  for (const [arm, run] of Object.entries(runs)) {
    report.arms[arm] = { primary: describe(run, true), controls: describe(run, false), outcomes: run.summary.outcomes, dataset_sha256: run.summary.dataset_sha256 };
  }
  const hashes = new Set(Object.values(report.arms).map((a) => a.dataset_sha256));
  if (hashes.size !== 1) throw new Error("the three runs used different datasets");
  for (const arm of ["new12", "new32"]) report.verdicts[arm] = verdict(report.arms.current.primary, report.arms[arm].primary);
  const lines = [];
  for (const [arm, a] of Object.entries(report.arms)) {
    for (const [set, d] of [["primary", a.primary], ["controls", a.controls]]) {
      lines.push(`${arm.padEnd(8)} ${set.padEnd(9)} pass ${d.pass}/${d.graded} (not graded ${d.notGraded})  median turns ${d.medianTurns}  median wall ${d.medianWallS}s  total wall ${d.totalWallS}s  search_read used in ${d.trialsUsingSearchRead}, with a list in ${d.trialsUsingSearchList} of ${d.graded}`);
    }
  }
  for (const [arm, v] of Object.entries(report.verdicts)) lines.push(`\n${arm}: ${v.verdict}\n  - ${v.reasons.join("\n  - ")}`);
  console.log(lines.join("\n"));
  if (o.json) writeFileSync(o.json, `${JSON.stringify(report, null, 2)}\n`);
}

main();
