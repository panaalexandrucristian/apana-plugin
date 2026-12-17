#!/usr/bin/env node
// Applies the decision rule of eval-plan-context.md section 4 to the two completed runs of the context-excerpt evaluation.
//
//   analyze-context.mjs --current DIR --desc1 DIR [--json OUT.json]
//
// A DIR is the --out folder of `eval_harness.py run` (summary.json and results.jsonl), 3 trials per case. Nothing here runs a model.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ARMS = ["current", "desc1"];
const ADOPTION = 0.5; // share of graded primary trials in which a list of searches is sent
const TURN_RATIO = 0.8; // candidate median turns must be at most this share of current
const TURN_FLOOR = 2; // a tool call and the answer: no run can take fewer turns than this
const WALL_RATIO = 1.05;
const PRIMARY_TRIALS = 18; // 6 primary cases x 3 trials

function args(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i].replace(/^--/, "");
    if (![...ARMS, "json"].includes(key) || argv[i + 1] === undefined) throw new Error(`usage: analyze-context.mjs ${ARMS.map((a) => `--${a} DIR`).join(" ")} [--json FILE] (bad argument ${argv[i]})`);
    o[key] = argv[i + 1];
  }
  for (const arm of ARMS) if (!o[arm]) throw new Error(`--${arm} is required`);
  return o;
}

const median = (xs) => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

function load(dir) {
  const summary = JSON.parse(readFileSync(join(dir, "summary.json"), "utf8"));
  const rows = readFileSync(join(dir, "results.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  if (summary.cases_total !== rows.length) throw new Error(`${dir}: summary counts ${summary.cases_total} cases, results.jsonl has ${rows.length}`);
  const trials = rows.flatMap((row) => row.trials.map((t) => ({ caseId: row.case_id, primary: row.should_trigger === true, outcome: t.outcome, meta: t.response?.meta ?? null })));
  if (trials.length !== summary.trials_total) throw new Error(`${dir}: summary counts ${summary.trials_total} trials, results.jsonl has ${trials.length}`);
  return { summary, trials };
}

function describe(run) {
  const graded = (xs) => xs.filter((x) => x.outcome === "pass" || x.outcome === "fail");
  const all = run.trials, primary = all.filter((x) => x.primary), g = graded(primary), metas = g.map((x) => x.meta).filter(Boolean);
  const controls = graded(all.filter((x) => !x.primary)).map((x) => x.meta).filter(Boolean);
  const perCase = {};
  for (const x of g) {
    const c = (perCase[x.caseId] ??= { trials: 0, withList: 0, turns: [] });
    c.trials++;
    if (x.meta?.searchReadMultiCalls > 0) c.withList++;
    if (x.meta) c.turns.push(x.meta.turns);
  }
  return {
    primaryTrials: primary.length,
    primaryGraded: g.length,
    notGradedAny: all.length - graded(all).length,
    passAll: all.filter((x) => x.outcome === "pass").length,
    gradedAll: graded(all).length,
    medianTurns: median(metas.map((m) => m.turns)),
    meanTurns: mean(metas.map((m) => m.turns)),
    medianWallS: median(metas.map((m) => m.wallS)),
    trialsUsingSearchRead: metas.filter((m) => m.searchReadCalls > 0).length,
    trialsWithList: metas.filter((m) => m.searchReadMultiCalls > 0).length,
    controlTrials: controls.length,
    controlTrialsWithList: controls.filter((m) => m.searchReadMultiCalls > 0).length,
    perCase,
    searchReadSha256: [...new Set(metas.map((m) => m.searchReadSha256))],
  };
}

function verdict(cur, cand) {
  if (cur.primaryGraded < PRIMARY_TRIALS || cand.primaryGraded < PRIMARY_TRIALS) return { verdict: "CANNOT TELL", reasons: [`fewer than ${PRIMARY_TRIALS} graded primary trials (current ${cur.primaryGraded}, candidate ${cand.primaryGraded})`] };
  if (cur.notGradedAny > 0 || cand.notGradedAny > 0) return { verdict: "CANNOT TELL", reasons: [`errored or ungraded trials block a claim (current ${cur.notGradedAny}, candidate ${cand.notGradedAny})`] };
  const adoption = cand.trialsWithList / cand.primaryGraded, wall = cand.medianWallS / cur.medianWallS;
  const turnsTestable = cur.medianTurns > TURN_FLOOR;
  const ok = {
    adoption: adoption >= ADOPTION,
    correct: cand.passAll >= cur.passAll,
    turns: turnsTestable ? cand.medianTurns <= TURN_RATIO * cur.medianTurns : null,
    wall: wall <= WALL_RATIO,
  };
  const reasons = [
    `a list of searches in ${cand.trialsWithList}/${cand.primaryGraded} primary trials = ${adoption.toFixed(2)} (need >= ${ADOPTION}): ${ok.adoption ? "ok" : "NOT MET"}`,
    `fully correct over all trials ${cand.passAll}/${cand.gradedAll} vs ${cur.passAll}/${cur.gradedAll} (need candidate >= current): ${ok.correct ? "ok" : "NOT MET"}`,
    turnsTestable
      ? `median turns, primary ${cand.medianTurns} vs ${cur.medianTurns} = ${(cand.medianTurns / cur.medianTurns).toFixed(2)} (need <= ${TURN_RATIO}): ${ok.turns ? "ok" : "NOT MET"}`
      : `median turns of current is ${cur.medianTurns}, at the floor of ${TURN_FLOOR}: the turn criterion cannot be tested (candidate ${cand.medianTurns})`,
    `median wall, primary ${cand.medianWallS}s / ${cur.medianWallS}s = ${wall.toFixed(2)} (need <= ${WALL_RATIO}): ${ok.wall ? "ok" : "NOT MET"}`,
  ];
  const failed = [ok.adoption, ok.correct, ok.wall].includes(false) || ok.turns === false;
  return { verdict: failed ? "NOT MET" : turnsTestable ? "MET" : "CANNOT TELL", reasons };
}

function main() {
  const o = args(process.argv.slice(2));
  const report = { rule: { ADOPTION, TURN_RATIO, TURN_FLOOR, WALL_RATIO, PRIMARY_TRIALS }, arms: {}, verdicts: {} };
  const hashes = new Set();
  for (const arm of ARMS) {
    const run = load(o[arm]);
    hashes.add(run.summary.dataset_sha256);
    report.arms[arm] = { ...describe(run), outcomes: run.summary.outcomes };
  }
  if (hashes.size !== 1) throw new Error("the runs used different datasets");
  report.verdicts.desc1 = verdict(report.arms.current, report.arms.desc1);
  const lines = [];
  for (const arm of ARMS) {
    const a = report.arms[arm];
    lines.push(`${arm.padEnd(8)} pass ${a.passAll}/${a.gradedAll} (not graded ${a.notGradedAny})  primary: median turns ${a.medianTurns} mean ${a.meanTurns?.toFixed(2)}  median wall ${a.medianWallS}s  search_read in ${a.trialsUsingSearchRead}, list in ${a.trialsWithList} of ${a.primaryGraded}; controls: list in ${a.controlTrialsWithList} of ${a.controlTrials}`);
    lines.push(`         per primary case (list/trials, turns): ${Object.entries(a.perCase).map(([id, c]) => `${id} ${c.withList}/${c.trials} [${c.turns.join(",")}]`).join("; ")}`);
  }
  for (const [arm, v] of Object.entries(report.verdicts)) lines.push(`\n${arm}: ${v.verdict}\n  - ${v.reasons.join("\n  - ")}`);
  console.log(lines.join("\n"));
  if (o.json) writeFileSync(o.json, `${JSON.stringify(report, null, 2)}\n`);
}

main();
