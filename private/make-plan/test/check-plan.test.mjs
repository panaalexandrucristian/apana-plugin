import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { checkPlan } from "../../../skills/make-plan/scripts/check-plan.mjs";
import { checkReport, confirmLensesOf, lensesOf, parseRound, renderRound } from "../../../skills/make-plan/scripts/review-wave.mjs";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "skills", "make-plan", "scripts", "check-plan.mjs");
const REPORT = `## Review report\n${"The plan reads src/greet.mjs:1 and the test file and the steps hold. ".repeat(8)}\n\n## Proposed plan edits\nNone.\n\n## Questions for the owner\nNone.\n\n## Applied edits\nNone.\n`;
const PHASE = (n) => `### Phase ${n}\nTest first: add the test in test/greet.test.mjs; run npm test; it fails with a missing export.\nThen: add the function in src/greet.mjs.\n`;
const APPROACH = (x) => `## Approach ${x}\nFiles: src/greet.mjs (the function), test/greet.test.mjs (its test).\nNetwork: none added; greetAll is local, src/greet.mjs:1 sends no request before or after.\n${PHASE(1)}End-to-end: none possible, the repository has no CLI; the gap is a CLI.\n`;
const FILES = {
  "00-request.md": "## Request\nAdd greetAll.\n\n## Owner decisions\nNo functional questions: the request is complete.\n",
  "01-research.md": "## Standards\nAGENTS.md:3 says tests first.\n\n## Best practices\nhttps://nodejs.org/api/test.html\n\n## Precedents\ncommit 9617907 added greet.\n\n## Layers\nsrc and test.\n\n## How this project tests\nnpm test, package.json:5.\n",
  "02-approaches.md": `${APPROACH("A")}\n${APPROACH("B")}`,
  "03-comparison.md": "## Approach A\nPros: one line (src/greet.mjs:1).\nCons: none.\n\n## Approach B\nPros: explicit.\nCons: longer.\n\n## Choice\nChosen: Approach A. B adds code for no gain.\n",
  "04-review-round-1.md": REPORT,
  "04-review-round-2.md": REPORT,
  "plan.md": `# Plan\nApproach chosen: A (comparison in 03-comparison.md)\n\n## Phase 1\nTest first: add the test; run npm test; it fails.\nThen: add the function.\n\n## Network requests\nNone added: src/greet.mjs:1 sends no request before or after.\n\n## End-to-end\nNone possible: no CLI.\n\n## Acceptance criteria\nCriterion: greetAll(["Ana"]) gives ["Hello, Ana!"]; passes if equal. Check: npm test. Status: planned, not run\n\n## Decision needed from the user\nNone.\n`,
  "05-files-read.md": "# Files read\n\nProject: /tmp/greet\nSessions: S1\nFrom: 2026-12-07 11:59:00 (/apana:make-plan command) to 2026-12-07 12:30:00 (collection)\nOutside the project: 0 reads, not listed\nOther subagents: 0, not listed\nCoverage: complete\n\n## Main agent\n- `src/greet.mjs`: whole file\n- `test/greet.test.mjs`: lines 1-20, 30-41\n\n## Subagent: Reviewer round 1\nNone.\n",
};
const LIST = FILES["05-files-read.md"];
const folder = (change = {}) => {
  const dir = mkdtempSync(join(tmpdir(), "make-plan-check-"));
  for (const [name, text] of Object.entries({ ...FILES, ...change })) if (text !== null) writeFileSync(join(dir, name), text);
  return dir;
};
const fails = (change, step = "all") => {
  const dir = folder(change);
  try {
    return checkPlan(dir, step, { rounds: 2, round: 1 });
  } finally {
    rmSync(dir, { recursive: true });
  }
};

describe("make-plan check-plan.mjs", () => {
  it("passes a complete folder, step by step and all at once", () => {
    assert.deepEqual(fails({}), []);
    for (const step of ["request", "research", "approaches", "comparison", "review", "plan", "files"]) assert.deepEqual(fails({}, step), [], step);
  });

  it("checks the list of files read: headers, sections, entries and their parts", () => {
    const bad = (text) => fails({ "05-files-read.md": text }, "files");
    for (const [what, text] of [
      ["an entry without parts", LIST.replace("- `src/greet.mjs`: whole file", "- `src/greet.mjs`")],
      ["no Main agent section", LIST.replace("## Main agent", "## Main")],
      ["no Coverage line", LIST.replace("Coverage: complete\n", "")],
      ["no Project line", LIST.replace("Project: /tmp/greet\n", "")],
      ["an empty section", LIST.replace("## Subagent: Reviewer round 1\nNone.\n", "## Subagent: Reviewer round 1\n\n")],
      ["None. mixed with entries", LIST.replace("None.\n", "None.\n- `a.mjs`: whole file\n")],
      ["a reversed range", LIST.replace("lines 1-20, 30-41", "lines 20-1")],
      ["a zero line number", LIST.replace("lines 1-20, 30-41", "lines 0-4")],
      ["an unknown part", LIST.replace("whole file", "most of it")],
      ["a section that is neither the main agent nor a subagent", `${LIST}\n## Notes\nNone.\n`],
      ["a Coverage line that is neither complete nor incomplete with a reason", LIST.replace("Coverage: complete", "Coverage: partial")],
    ]) assert.ok(bad(text).some((line) => line.startsWith("05-files-read.md:")), what);
    for (const [what, text] of [
      ["blank separator lines", LIST.replace("## Main agent\n", "## Main agent\n\n")],
      ["page ranges and the other parts", LIST.replace("whole file", "pages 1-3, 5-5; extent unavailable").replace("lines 1-20, 30-41", "no lines returned")],
      ["a file name with a backtick", LIST.replace("- `src/greet.mjs`", "- `` src/a`b.mjs ``")],
      ["repeated descriptions told apart by child id", `${LIST}\n## Subagent: Reviewer round 1 (ses_b)\n- \`a.mjs\`: whole file\n`],
      ["an incomplete coverage with its reason", LIST.replace("Coverage: complete", "Coverage: incomplete: the history of ses_x is unavailable")],
      ["the generator's trailer comment", `${LIST}\n<!-- files-read.mjs sha256:abc -->\n`],
    ]) assert.deepEqual(bad(text), [], what);
  });

  it("fails each missing file and names the file", () => {
    for (const name of Object.keys(FILES)) assert.ok(fails({ [name]: null }).some((line) => line.startsWith(`${name}:`)), name);
  });

  it("catches a reviewer report saved as a summary", () => {
    const out = fails({ "04-review-round-1.md": "Round 1 reviewer report: no finding. Full report was returned in the session.\n" });
    assert.ok(out.some((line) => line.includes("04-review-round-1.md") && line.includes("must start with its own")));
    assert.ok(out.some((line) => line.includes("too short")));
  });

  it("catches a skipped round and accepts one that is declared as not reviewed, with a warning", () => {
    assert.ok(fails({ "04-review-round-2.md": null }).some((line) => line.startsWith("04-review-round-2.md:")));
    const out = fails({ "04-review-round-2.md": "Not independently reviewed: delegation is unavailable here.\n" });
    assert.deepEqual(out.filter((line) => !line.startsWith("warning:")), []);
    assert.ok(out.some((line) => line.startsWith("warning:")));
  });

  it("checks extra review files and rejects gaps and noncanonical names", () => {
    assert.ok(fails({ "04-review-round-3.md": REPORT }).some((line) => line.startsWith("04-review-round-3.md:") && line.includes("beyond the round limit")));
    assert.ok(fails({ "04-review-round-3.md": "short\n" }).some((line) => line.startsWith("04-review-round-3.md:")));
    assert.ok(fails({ "04-review-round-4.md": REPORT }).some((line) => line.startsWith("04-review-round-3.md:")));
    assert.ok(fails({ "04-review-round-02.md": REPORT }).some((line) => line.includes("canonical")));
  });

  it("keeps explanatory legacy stops structural only", () => {
    const dir = folder({
      "04-review-round-1.md": `${REPORT}No changes were needed.\n\n## Stop early: no further rounds\n`,
      "04-review-round-2.md": null,
    });
    try {
      const args = [SCRIPT, dir, "all", "--rounds", "2"];
      const structural = spawnSync(process.execPath, args, { encoding: "utf8" });
      assert.equal(structural.status, 0);
      assert.match(structural.stdout, /warning: structural validation only; final plan bytes were not verified/);
      const strict = spawnSync(process.execPath, [...args, "--verify-reviewed-plan"], { encoding: "utf8" });
      assert.equal(strict.status, 1);
      assert.match(strict.stdout, /valid reviewed-plan digest/);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("validates bound reviewer text without counting the coordinator footer", () => {
    const digest = createHash("sha256").update(FILES["plan.md"]).digest("hex");
    const suffix = `\n## Applied edits\nNone.\n\n## Reviewed plan SHA-256\n${digest}\n`;
    const template = "## Review report\nBODY\n\n## Proposed plan edits\nNone.\n\n## Questions for the owner\nNone.";
    const reportOfLength = (length) => template.replace("BODY", "x".repeat(length - template.length + "BODY".length));
    const dir = folder();
    try {
      const review = join(dir, "04-review-round-2.md");
      const verify = () => checkPlan(dir, "all", { rounds: 2, verifyReviewedPlan: true });
      writeFileSync(review, reportOfLength(399) + suffix);
      assert.match(checkPlan(dir, "review", { round: 2 }).join("\n"), /only 399 characters/);
      assert.match(verify().join("\n"), /only 399 characters/);
      writeFileSync(review, reportOfLength(400) + suffix);
      assert.deepEqual(checkPlan(dir, "review", { round: 2 }), []);
      assert.deepEqual(verify(), []);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("checks final coverage across review kind, digest and round sequence", () => {
    const snapshotDigest = createHash("sha256").update(FILES["plan.md"]).digest("hex");
    const fallback = "Not independently reviewed: delegation unavailable.\n";
    const digests = {
      same: `\n## Reviewed plan SHA-256\n${snapshotDigest}\n`,
      stale: `\n## Reviewed plan SHA-256\n${"0".repeat(64)}\n`,
      invalid: "\n## Reviewed plan SHA-256\ninvalid\n",
      missing: "",
    };
    for (const [sequence, last] of [["early", 1], ["configured", 2]]) {
      for (const [kind, report] of [["independent", REPORT], ["fallback", fallback], ["absent", null]]) {
        for (const [state, record] of Object.entries(digests)) {
          if (kind === "absent" && state !== "missing") continue;
          const stop = sequence === "early" ? "\n## Stop early: no further rounds\n" : "";
          const dir = folder({
            "04-review-round-2.md": sequence === "early" ? null : REPORT,
            [`04-review-round-${last}.md`]: report === null ? null : report + record + stop,
          });
          try {
            const result = checkPlan(dir, "all", { rounds: 2, verifyReviewedPlan: true });
            const passed = result.every((line) => line.startsWith("warning:"));
            assert.equal(passed, kind === "independent" && state === "same", `${sequence}/${kind}/${state}`);
          } finally {
            rmSync(dir, { recursive: true });
          }
        }
      }
    }
  });

  it("snapshots exact bytes and requires a fresh review after edits, within the round limit", () => {
    const dir = folder();
    const plan = join(dir, "plan.md");
    const roundFile = (n) => join(dir, `04-review-round-${n}.md`);
    const verify = () => spawnSync(process.execPath, [SCRIPT, dir, "all", "--rounds", "2", "--verify-reviewed-plan"], { encoding: "utf8" });
    const snapshot = () => JSON.parse(execFileSync(process.execPath, [SCRIPT, dir, "snapshot"], { encoding: "utf8" }));
    const record = ({ sha256 }, report = REPORT) => `${report}\n## Reviewed plan SHA-256\n${sha256}\n`;
    try {
      writeFileSync(plan, FILES["plan.md"].replace("# Plan\n", "# Plan — café\r\n"));
      const first = snapshot();
      assert.deepEqual(Buffer.from(first.plan), readFileSync(plan));
      assert.equal(first.sha256, createHash("sha256").update(readFileSync(plan)).digest("hex"));
      writeFileSync(roundFile(2), record(first));
      assert.equal(verify().status, 0);
      utimesSync(plan, new Date(0), new Date(0));
      assert.equal(verify().status, 0);

      writeFileSync(plan, first.plan.replace("café", "edited"));
      assert.match(verify().stdout, /bytes differ from round 2/);
      const next = snapshot();
      const editedReport = REPORT.replace("## Applied edits\nNone.", "## Applied edits\n- e1 [blocker]: edited the plan.");
      writeFileSync(roundFile(2), record(next, editedReport));
      assert.match(execFileSync(process.execPath, [SCRIPT, dir, "review", "--round", "2"], { encoding: "utf8" }), /OK: step review/);
      const refused = verify();
      assert.equal(refused.status, 1, "applied edits and no limit marker are not accepted, even if bytes still match");
      assert.match(refused.stdout, /or end at the round limit with `## Stop at the round limit: no further rounds`/);
      writeFileSync(roundFile(2), record(snapshot()));
      assert.equal(verify().status, 0);
      writeFileSync(roundFile(2), record(snapshot()) + record(snapshot(), ""));
      assert.equal(verify().status, 1, "duplicate digest is not valid coverage");
      writeFileSync(roundFile(2), record(snapshot()));
      writeFileSync(roundFile(3), record(snapshot()));
      const beyond = verify();
      assert.equal(beyond.status, 1, "a round past the configured maximum is refused");
      assert.match(beyond.stdout, /04-review-round-3\.md: round 3 is beyond the round limit \(2 configured\)/);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("ends at the round limit with edits that no round saw, and refuses what the limit does not allow", () => {
    const MARKER = "\n## Stop at the round limit: no further rounds\n";
    const edits = (lines) => REPORT.replace("## Applied edits\nNone.\n", `## Applied edits\n${lines}\n`);
    const sealed = (report, marker = MARKER, plan = FILES["plan.md"]) => `${report}\n## Reviewed plan SHA-256\n${createHash("sha256").update(plan).digest("hex")}\n${marker}`;
    const EDITED = FILES["plan.md"].replace("Then: add the function.", "Then: add the function in src/greet.mjs.");
    const verify = (change, rounds = 2) => {
      const dir = folder({ "plan.md": EDITED, ...change });
      try {
        return checkPlan(dir, "all", { rounds, verifyReviewedPlan: true });
      } finally {
        rmSync(dir, { recursive: true });
      }
    };
    const errors = (out) => out.filter((line) => !line.startsWith("warning:"));
    const warnings = (out) => out.filter((line) => line.startsWith("warning:"));
    const REFINE = "- e1 [refinement]: reworded step 1.";
    const BLOCK = "- e2 [blocker]: added the missing criterion.";

    // at the configured maximum round: labeled edits may stay unreviewed, with warnings naming the difference and any blockers
    const refined = verify({ "04-review-round-2.md": sealed(edits(REFINE)) });
    assert.deepEqual(errors(refined), []);
    assert.match(warnings(refined).join("\n"), /plan\.md differs from round 2's snapshot by the edits listed under its `## Applied edits`/);
    const blocked = verify({ "04-review-round-2.md": sealed(edits(`${REFINE}\n${BLOCK}`)) });
    assert.deepEqual(errors(blocked), []);
    assert.match(warnings(blocked).join("\n"), /round 2 applied \[blocker\] edits at the round limit/);

    // what the limit does not allow
    assert.ok(errors(verify({ "04-review-round-2.md": sealed(edits(REFINE), "") })).length > 0, "edits and no marker");
    assert.match(errors(verify({ "04-review-round-2.md": sealed(edits("Edited the plan."), MARKER) })).join("\n"), /label every one/);
    assert.match(errors(verify({ "04-review-round-2.md": sealed(edits(`${REFINE}\n- e3: no label.`), MARKER) })).join("\n"), /label every one/);
    assert.match(errors(verify({ "04-review-round-2.md": sealed(REPORT, MARKER) })).join("\n"), /bytes differ from round 2's snapshot and its `## Applied edits` says `None`/);
    assert.deepEqual(errors(verify({ "04-review-round-2.md": sealed(REPORT, MARKER, EDITED) })), [], "the marker after a round that changed nothing and covers the final bytes");
    assert.ok(errors(verify({ "04-review-round-1.md": sealed(edits(REFINE), MARKER), "04-review-round-2.md": null })).some((line) => line.startsWith("04-review-round-2.md:")), "the marker before the configured count does not end the rounds");
    assert.ok(errors(verify({ "04-review-round-2.md": `${sealed(edits(REFINE), MARKER)}\n## Notes\nx\n` })).length > 0, "nothing may follow the marker");
    assert.match(errors(verify({ "04-review-round-2.md": sealed(REPORT), "04-review-round-3.md": sealed(REPORT, MARKER, EDITED) })).join("\n"), /round 3 is beyond the round limit \(2 configured\)/);
    assert.ok(errors(verify({ "04-review-round-5.md": REPORT }, 5)).some((line) => line.startsWith("04-review-round-3.md:")), "a gap is still a gap");
    assert.ok(errors(verify({ "04-review-round-3.md": sealed(edits(REFINE)) }, 5)).some((line) => line.startsWith("04-review-round-4.md:")), "with 5 configured rounds, a marker after round 3 does not end the rounds");
  });

  it("applies the limit of a run with 0 or 1 configured round: no extra round is allowed", () => {
    const sealed = (plan = FILES["plan.md"]) => `${REPORT}\n## Reviewed plan SHA-256\n${createHash("sha256").update(plan).digest("hex")}\n`;
    const verify = (change, rounds = 1) => {
      const dir = folder({ "04-review-round-2.md": null, ...change });
      try {
        return checkPlan(dir, "all", { rounds, verifyReviewedPlan: true });
      } finally {
        rmSync(dir, { recursive: true });
      }
    };
    const errors = (out) => out.filter((line) => !line.startsWith("warning:"));
    assert.deepEqual(errors(verify({ "04-review-round-1.md": null }, 0)), [], "0 rounds passes with no review files");
    assert.match(errors(verify({ "04-review-round-1.md": sealed() }, 0)).join("\n"), /04-review-round-1\.md: round 1 is beyond the round limit \(0 configured\)/);
    const zeroDir = folder({ "04-review-round-1.md": null, "04-review-round-2.md": null });
    try {
      const plainZero = spawnSync(process.execPath, [SCRIPT, zeroDir, "all", "--rounds", "0"], { encoding: "utf8" });
      assert.equal(plainZero.status, 0, plainZero.stdout + plainZero.stderr);
      assert.doesNotMatch(plainZero.stdout, /warning: structural validation only/);
      const verifiedZero = spawnSync(process.execPath, [SCRIPT, zeroDir, "all", "--rounds", "0", "--verify-reviewed-plan"], { encoding: "utf8" });
      assert.equal(verifiedZero.status, 0, verifiedZero.stdout + verifiedZero.stderr);
      const waveZero = spawnSync(process.execPath, [SCRIPT, zeroDir, "all", "--rounds", "0", "--mode", "wave", "--verify-reviewed-plan"], { encoding: "utf8" });
      assert.equal(waveZero.status, 1, waveZero.stdout + waveZero.stderr);
    } finally {
      rmSync(zeroDir, { recursive: true });
    }
    assert.deepEqual(errors(verify({ "04-review-round-1.md": sealed() })), [], "one independent round with no edits");
    const beyond = verify({ "04-review-round-1.md": sealed(), "04-review-round-2.md": sealed() });
    assert.match(errors(beyond).join("\n"), /04-review-round-2\.md: round 2 is beyond the round limit \(1 configured\)/);
    const dir = folder({ "04-review-round-2.md": sealed(), "04-review-round-1.md": sealed() });
    try {
      const run = spawnSync(process.execPath, [SCRIPT, dir, "all", "--rounds", "1", "--verify-reviewed-plan"], { encoding: "utf8" });
      assert.equal(run.status, 1);
      assert.match(run.stdout, /04-review-round-2\.md: round 2 is beyond the round limit/);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("snapshots the list of files read with the plan, exactly as written, or null when there is none", () => {
    const dir = folder();
    const snapshot = () => JSON.parse(execFileSync(process.execPath, [SCRIPT, dir, "snapshot"], { encoding: "utf8" }));
    try {
      const first = snapshot();
      assert.equal(first.filesRead, LIST);
      assert.equal(first.plan, FILES["plan.md"]);
      writeFileSync(join(dir, "05-files-read.md"), `${LIST}\n<!-- files-read.mjs sha256:${"a".repeat(64)} -->\n`);
      assert.equal(snapshot().filesRead, `${LIST}\n<!-- files-read.mjs sha256:${"a".repeat(64)} -->\n`, "the text is not changed, trailer included");
      rmSync(join(dir, "05-files-read.md"));
      assert.equal(snapshot().filesRead, null);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("snapshot --out writes the plan and the list to files from one read and prints only their digest and paths", () => {
    const dir = folder();
    const out = join(mkdtempSync(join(tmpdir(), "make-plan-out-")), "round-1");
    const run = (...args) => spawnSync(process.execPath, [SCRIPT, dir, ...args], { encoding: "utf8" });
    try {
      const first = run("snapshot", "--out", out);
      assert.equal(first.status, 0, first.stderr);
      const printed = JSON.parse(first.stdout);
      assert.deepEqual(printed, { sha256: createHash("sha256").update(FILES["plan.md"]).digest("hex"), plan: join(out, "plan.md"), filesRead: join(out, "files-read.md") });
      assert.ok(first.stdout.length < 400, "no text of the plan or of the list is printed");
      assert.equal(readFileSync(printed.plan, "utf8"), FILES["plan.md"]);
      assert.equal(readFileSync(printed.filesRead, "utf8"), LIST);
      rmSync(join(dir, "05-files-read.md"));
      const second = JSON.parse(run("snapshot", "--out", out).stdout);
      assert.equal(second.filesRead, null);
      assert.throws(() => readFileSync(join(out, "files-read.md")), /ENOENT/, "a list of an earlier round is not left behind");
      assert.equal(run("snapshot", "--out").status, 2, "--out needs a folder");
      assert.equal(run("plan", "--out", out).status, 2, "--out belongs to snapshot");
      const blocker = join(dirname(out), "blocker");
      writeFileSync(blocker, "x");
      const unwritable = run("snapshot", "--out", join(blocker, "inner"));
      assert.equal(unwritable.status, 1, "a folder that cannot be made is refused");
      assert.match(unwritable.stderr, /snapshot --out: cannot write/);
      assert.equal(unwritable.stdout, "");
      writeFileSync(join(dir, "plan.md"), "");
      assert.equal(run("snapshot", "--out", out).status, 1, "an empty plan is refused");
    } finally {
      rmSync(dir, { recursive: true });
      rmSync(dirname(out), { recursive: true });
    }
  });

  it("requires two approaches unless one is justified, and test-first phases", () => {
    assert.ok(fails({ "02-approaches.md": APPROACH("A") }).some((line) => line.includes("fewer than two")));
    assert.deepEqual(fails({ "02-approaches.md": `## Only one approach\nThe API allows only this.\n\n${APPROACH("A")}` }), []);
    assert.ok(fails({ "02-approaches.md": APPROACH("A").replace("Test first:", "First:") + APPROACH("B") }).some((line) => line.includes("Test first")));
    assert.ok(fails({ "02-approaches.md": APPROACH("A").replace("End-to-end:", "E2E:") + APPROACH("B") }).some((line) => line.includes("End-to-end")));
  });

  it("requires pros, cons and a choice, and the plan to keep the chosen approach only", () => {
    assert.ok(fails({ "03-comparison.md": FILES["03-comparison.md"].replace("Cons: longer.", "") }).some((line) => line.includes("Cons")));
    assert.ok(fails({ "03-comparison.md": FILES["03-comparison.md"].replace("Chosen: Approach A", "Picked A") }).some((line) => line.includes("Chosen: Approach X")));
    assert.ok(fails({ "plan.md": `${FILES["plan.md"]}\n## Approach B\nrejected\n` }).some((line) => line.includes("chosen approach only")));
    assert.ok(fails({ "plan.md": FILES["plan.md"].replace("chosen: A", "chosen: B") }).some((line) => line.includes("keeps approach B")));
  });

  it("requires evidence in the research and rejects an assumption or a question in the plan", () => {
    assert.ok(fails({ "01-research.md": FILES["01-research.md"].replace(/AGENTS\.md:3|https:\S+|9617907|package\.json:5/g, "somewhere") }).some((line) => line.includes("carry evidence")));
    assert.ok(fails({ "plan.md": FILES["plan.md"].replace("Then: add the function.", "Then: add the function, which should work.") }).some((line) => line.includes("assumption")));
    assert.ok(fails({ "plan.md": FILES["plan.md"].replace("Then: add the function.", "Then: add the function.\nWhich name does the owner want?") }).some((line) => line.includes("is a question")));
    assert.deepEqual(fails({ "plan.md": FILES["plan.md"].replace("None.\n", "Which name does the owner want?\n") }), []);
  });

  it("refuses a plan step that stages or commits", () => {
    assert.ok(fails({ "plan.md": FILES["plan.md"].replace("Then: add the function.", "Then: add the function and run git commit.") }).some((line) => line.includes("git commit")));
  });

  it("accepts a marked early stop and rejects a gap before the last round", () => {
    const stop = fails({ "04-review-round-2.md": null });
    assert.ok(stop.some((line) => line.startsWith("04-review-round-2.md:")), "missing round 2 fails");
    const marked = folder({ "04-review-round-2.md": null });
    writeFileSync(join(marked, "04-review-round-1.md"), readFileSync(join(marked, "04-review-round-1.md"), "utf8") + "\n## Stop early: no further rounds\n");
    try {
      assert.deepEqual(checkPlan(marked, "all", { rounds: 2 }), []);
    } finally {
      rmSync(marked, { recursive: true });
    }
    const edited = folder({ "04-review-round-2.md": null });
    writeFileSync(join(edited, "04-review-round-1.md"), readFileSync(join(edited, "04-review-round-1.md"), "utf8").replace("## Applied edits\nNone.", "## Applied edits\nAdded a test step.") + "\n## Stop early: no further rounds\n");
    try {
      assert.ok(checkPlan(edited, "all", { rounds: 2 }).some((line) => line.startsWith("04-review-round-2.md:")), "stop after applied edits fails");
    } finally {
      rmSync(edited, { recursive: true });
    }
    const gap = folder({});
    rmSync(join(gap, "04-review-round-1.md"), { force: true });
    try {
      assert.ok(checkPlan(gap, "all", { rounds: 2 }).some((line) => line.startsWith("04-review-round-1.md:")), "gap fails");
    } finally {
      rmSync(gap, { recursive: true });
    }
  });

  it("exits 1 with the failing lines and 0 when everything passes, from the command line", () => {
    const good = folder();
    const bad = folder({ "04-review-round-1.md": "short\n" });
    try {
      assert.match(execFileSync("node", [SCRIPT, good, "all", "--rounds", "2"], { encoding: "utf8" }), /^OK: step all$/m);
      const run = spawnSync("node", [SCRIPT, bad, "review", "--round", "1"], { encoding: "utf8" });
      assert.equal(run.status, 1);
      assert.match(run.stdout, /04-review-round-1\.md: .*must start with its own/);
      assert.match(run.stdout, /^FAIL: \d+ problem\(s\) in step review/m);
      assert.equal(spawnSync("node", [SCRIPT, good, "nonsense"], { encoding: "utf8" }).status, 2);
    } finally {
      rmSync(good, { recursive: true });
      rmSync(bad, { recursive: true });
    }
    for (const change of [{ "05-files-read.md": null }, { "05-files-read.md": LIST.replace(": whole file", "") }]) {
      const dir = folder(change);
      try {
        const run = spawnSync("node", [SCRIPT, dir, "all", "--rounds", "2"], { encoding: "utf8" });
        assert.equal(run.status, 1, run.stdout);
        assert.match(run.stdout, /^05-files-read\.md: /m);
      } finally {
        rmSync(dir, { recursive: true });
      }
    }
  });

  it("is referenced by the skill, with the permission to run it", () => {
    const skill = readFileSync(join(dirname(SCRIPT), "..", "SKILL.md"), "utf8");
    assert.match(skill, /^allowed-tools: .*Bash\(node \*files-read\.mjs \*\) Bash\(node \*check-plan\.mjs \*\)(?: |$)/m);
    assert.ok(skill.includes("${CLAUDE_SKILL_DIR}/scripts/check-plan.mjs"));
    assert.match(skill, /after the third failed attempt of a step, stop retrying/);
  });
});

describe("gap g01", () => {
  it("an empty Request section is caught", () => {
    const out = fails({"00-request.md": "## Request\n\n## Owner decisions\nNo functional questions: x.\n"}, "request");
    assert.ok(out.some((line) => line.includes("`## Request` is empty")), out.join("\n"));
  });
});

describe("gap g02", () => {
  it("an empty Owner decisions section is caught", () => {
    const out = fails({"00-request.md": "## Request\nAdd greetAll.\n\n## Owner decisions\n"}, "request");
    assert.ok(out.some((line) => line.includes("`## Owner decisions` is empty")), out.join("\n"));
  });
});

describe("gap g03", () => {
  it("an empty research heading is caught", () => {
    const out = fails({"01-research.md": "## Standards\n\n## Best practices\nhttps://nodejs.org/api/test.html\n\n## Precedents\ncommit 9617907 added greet.\n\n## Layers\nsrc.\n\n## How this project tests\nnpm test, package.json:5.\nAGENTS.md:3.\n"}, "research");
    assert.ok(out.some((line) => line.includes("`## Standards` is empty")), out.join("\n"));
  });
});

describe("gap g04", () => {
  it("a Precedents section without evidence is caught", () => {
    const out = fails({"01-research.md": "## Standards\nAGENTS.md:3 says tests first.\n\n## Best practices\nhttps://nodejs.org/api/test.html\n\n## Precedents\nThe project has older code for this.\n\n## Layers\nsrc and test.\n\n## How this project tests\nnpm test, package.json:5.\n"}, "research");
    assert.ok(out.some((line) => line.includes("`## Precedents` has no evidence")), out.join("\n"));
  });
});

describe("gap g05", () => {
  it("an empty Files line in an approach is caught", () => {
    const out = fails({ "02-approaches.md": APPROACH("A").replace("Files: src/greet.mjs (the function), test/greet.test.mjs (its test).", "Files:") + APPROACH("B") }, "approaches");
    assert.ok(out.some((line) => line.includes("has no `Files:` line")), out.join("\n"));
  });
});

describe("gap g06", () => {
  it("an empty Test first line in an approach is caught", () => {
    const out = fails({ "02-approaches.md": APPROACH("A").replace("Test first: add the test in test/greet.test.mjs; run npm test; it fails with a missing export.", "Test first:") + APPROACH("B") }, "approaches");
    assert.ok(out.some((line) => line.includes("has no `Test first:` line")), out.join("\n"));
  });
});

describe("gap g07", () => {
  it("an empty Then line in an approach is caught", () => {
    const out = fails({ "02-approaches.md": APPROACH("A").replace("Then: add the function in src/greet.mjs.", "Then:") + APPROACH("B") }, "approaches");
    assert.ok(out.some((line) => line.includes("has no `Then:` line")), out.join("\n"));
  });
});

describe("gap g08", () => {
  it("an empty End-to-end line in an approach is caught", () => {
    const out = fails({ "02-approaches.md": APPROACH("A").replace("End-to-end: none possible, the repository has no CLI; the gap is a CLI.", "End-to-end:") + APPROACH("B") }, "approaches");
    assert.ok(out.some((line) => line.includes("has no `End-to-end:` line")), out.join("\n"));
  });
});

describe("gap g09", () => {
  it("an empty Pros line is caught", () => {
    const out = fails({"03-comparison.md": "## Approach A\nPros:\nCons: none.\n\n## Approach B\nPros: explicit.\nCons: longer.\n\n## Choice\nChosen: Approach A. B adds code for no gain.\n"}, "comparison");
    assert.ok(out.some((line) => line.includes("has no `Pros:` list")), out.join("\n"));
  });
});

describe("gap g10", () => {
  it("an empty Cons line is caught", () => {
    const out = fails({"03-comparison.md": "## Approach A\nPros: one line.\nCons:\n\n## Approach B\nPros: explicit.\nCons: longer.\n\n## Choice\nChosen: Approach A. B adds code for no gain.\n"}, "comparison");
    assert.ok(out.some((line) => line.includes("has no `Cons:` list")), out.join("\n"));
  });
});

describe("gap g11", () => {
  it("a plan line that does not point to the comparison file is caught", () => {
    const out = fails({ "plan.md": FILES["plan.md"].replace("Approach chosen: A (comparison in 03-comparison.md)", "Approach chosen: A") }, "plan");
    assert.ok(out.some((line) => line.includes("03-comparison.md")), out.join("\n"));
  });
});

describe("gap g12", () => {
  it("a plan Test first line with no value is caught", () => {
    const out = fails({ "plan.md": FILES["plan.md"].replace("Test first: add the test; run npm test; it fails.", "Test first:") }, "plan");
    assert.ok(out.some((line) => line.includes("has no `Test first:` line")), out.join("\n"));
  });
});

describe("gap g13", () => {
  it("a plan Then line with no value is caught", () => {
    const out = fails({ "plan.md": FILES["plan.md"].replace("Then: add the function.", "Then:") }, "plan");
    assert.ok(out.some((line) => line.includes("has no `Then:` line")), out.join("\n"));
  });
});

describe("gap g14", () => {
  it("phases numbered out of order in the plan are caught", () => {
    const out = fails({ "plan.md": FILES["plan.md"].replace("## Phase 1", "## Phase 2") }, "plan");
    assert.ok(out.some((line) => line.includes("is out of order")), out.join("\n"));
  });
});

describe("gap g15", () => {
  it("approach phases numbered out of order are caught", () => {
    const out = fails({ "02-approaches.md": APPROACH("A").replace("### Phase 1", "### Phase 2") + APPROACH("B") }, "approaches");
    assert.ok(out.some((line) => line.includes("is out of order")), out.join("\n"));
  });
});

describe("gap g16", () => {
  it("approaches not lettered A, B in order are caught", () => {
    const out = fails({ "02-approaches.md": APPROACH("A") + APPROACH("C") }, "approaches");
    assert.ok(out.some((line) => line.includes("lettered")), out.join("\n"));
  });
});

describe("gap g17", () => {
  it("a drafted approach missing from the comparison is caught", () => {
    const out = fails({ "03-comparison.md": "## Approach A\nPros: one line.\nCons: none.\n\n## Choice\nChosen: Approach A. B was dropped.\n" });
    assert.ok(out.some((line) => line.includes("no `## Approach B` section")), out.join("\n"));
  });
});

describe("gap g18", () => {
  it("a chosen approach that the comparison does not contain is caught", () => {
    const out = fails({ "03-comparison.md": FILES["03-comparison.md"].replace("Chosen: Approach A", "Chosen: Approach Z"), "plan.md": FILES["plan.md"].replace("Approach chosen: A", "Approach chosen: Z") });
    assert.ok(out.some((line) => line.includes("Approach Z") && line.includes("not one of")), out.join("\n"));
  });
});

describe("gap g19", () => {
  it("an empty plan End-to-end section is caught", () => {
    const out = fails({ "plan.md": FILES["plan.md"].replace("## End-to-end\nNone possible: no CLI.\n", "## End-to-end\n") }, "plan");
    assert.ok(out.some((line) => line.includes("`## End-to-end` is empty")), out.join("\n"));
  });
});

describe("gap g20", () => {
  it("an empty Decision needed section is caught", () => {
    const out = fails({ "plan.md": FILES["plan.md"].replace("## Decision needed from the user\nNone.\n", "## Decision needed from the user\n") }, "plan");
    assert.ok(out.some((line) => line.includes("`## Decision needed from the user` is empty")), out.join("\n"));
  });
});

describe("gap g21", () => {
  it("a Status without `not run` is caught", () => {
    const out = fails({ "plan.md": FILES["plan.md"].replace("Status: planned, not run", "Status: planned") }, "plan");
    assert.ok(out.some((line) => line.includes("Criterion")), out.join("\n"));
  });
});

describe("gap g22", () => {
  it("a malformed criterion line next to a good one is caught", () => {
    const out = fails({ "plan.md": FILES["plan.md"].replace("\n\n## Decision needed", "\nCriterion: it works.\n\n## Decision needed") }, "plan");
    assert.ok(out.some((line) => line.includes("is not in the form")), out.join("\n"));
  });
});

describe("gap g23", () => {
  it("an empty reviewer Proposed plan edits section is caught", () => {
    const out = fails({"04-review-round-1.md": "## Review report\nThe plan reads src/greet.mjs:1 and the test file and the steps hold. The plan reads src/greet.mjs:1 and the test file and the steps hold. The plan reads src/greet.mjs:1 and the test file and the steps hold. The plan reads src/greet.mjs:1 and the test file and the steps hold. The plan reads src/greet.mjs:1 and the test file and the steps hold. The plan reads src/greet.mjs:1 and the test file and the steps hold. The plan reads src/greet.mjs:1 and the test file and the steps hold. The plan reads src/greet.mjs:1 and the test file and the steps hold. \n\n## Proposed plan edits\n\n## Questions for the owner\nNone.\n\n## Applied edits\nNone.\n"}, "review");
    assert.ok(out.some((line) => line.includes("`## Proposed plan edits` is empty")), out.join("\n"));
  });
});

describe("gap g24", () => {
  it("an empty Applied edits section is caught", () => {
    const out = fails({"04-review-round-1.md": "## Review report\nThe plan reads src/greet.mjs:1 and the test file and the steps hold. The plan reads src/greet.mjs:1 and the test file and the steps hold. The plan reads src/greet.mjs:1 and the test file and the steps hold. The plan reads src/greet.mjs:1 and the test file and the steps hold. The plan reads src/greet.mjs:1 and the test file and the steps hold. The plan reads src/greet.mjs:1 and the test file and the steps hold. The plan reads src/greet.mjs:1 and the test file and the steps hold. The plan reads src/greet.mjs:1 and the test file and the steps hold. \n\n## Proposed plan edits\nNone.\n\n## Questions for the owner\nNone.\n\n## Applied edits\n"}, "review");
    assert.ok(out.some((line) => line.includes("`## Applied edits` is empty")), out.join("\n"));
  });
});

describe("gap g26", () => {
  it("more words that show an assumption are caught", () => {
    const out = fails({ "plan.md": FILES["plan.md"].replace("Then: add the function.", "Then: add the function. I believe the file is in src.") }, "plan");
    assert.ok(out.some((line) => line.includes("is an assumption")), out.join("\n"));
  });
});

describe("gap g27", () => {
  it("a question that ends in a closing bracket is caught", () => {
    const out = fails({ "plan.md": FILES["plan.md"].replace("Then: add the function.", "Then: add the function (does the file exist?)") }, "plan");
    assert.ok(out.some((line) => line.includes("is a question")), out.join("\n"));
  });
});

describe("gap g28", () => {
  it("--rounds outside 1 to 5 exits with 2", () => {
    const dir = folder({});
    try {
      const run = spawnSync(process.execPath, [SCRIPT, dir, "all", "--rounds", "7"], { encoding: "utf8" });
      assert.equal(run.status, 2, run.stdout + run.stderr);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

describe("gap g29", () => {
  it("a flag without a number exits with 2", () => {
    const dir = folder({});
    try {
      const run = spawnSync(process.execPath, [SCRIPT, dir, "all", "--rounds", "two"], { encoding: "utf8" });
      assert.equal(run.status, 2, run.stdout + run.stderr);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

describe("gap g30", () => {
  it("an unknown flag exits with 2", () => {
    const dir = folder({});
    try {
      const run = spawnSync(process.execPath, [SCRIPT, dir, "all", "--rounds", "2", "--verbose"], { encoding: "utf8" });
      assert.equal(run.status, 2, run.stdout + run.stderr);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

describe("gap h01", () => {
  it("the skill tells the writer to write None in an answered Decision section, as the checker requires", () => {
    const skill = readFileSync(join(dirname(SCRIPT), "..", "SKILL.md"), "utf8");
    assert.match(skill, /`Decision needed from the user` \(`None` when everything is answered\)/);
    assert.doesNotMatch(skill, /empty when everything is answered/);
  });
});

describe("gap h02", () => {
  it("an early stop is refused when Applied edits says more than None on its first line", () => {
    const dir = folder({ "04-review-round-2.md": null });
    writeFileSync(join(dir, "04-review-round-1.md"), readFileSync(join(dir, "04-review-round-1.md"), "utf8").replace("## Applied edits\nNone.", "## Applied edits\nNone, except I added a test step.") + "\n## Stop early: no further rounds\n");
    try {
      assert.ok(checkPlan(dir, "all", { rounds: 2 }).some((line) => line.startsWith("04-review-round-2.md:")));
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

describe("network requests", () => {
  it("an approach without a Network line, or with an empty one, is caught", () => {
    const line = "Network: none added; greetAll is local, src/greet.mjs:1 sends no request before or after.";
    for (const replacement of ["", "Network:"]) {
      const out = fails({ "02-approaches.md": APPROACH("A").replace(line, replacement) + APPROACH("B") }, "approaches");
      assert.ok(out.some((l) => l.includes("Approach A has no `Network:` line")), out.join("\n"));
    }
  });

  it("a plan without a Network requests section, or with an empty one, is caught", () => {
    const section = "## Network requests\nNone added: src/greet.mjs:1 sends no request before or after.\n\n";
    for (const replacement of ["", "## Network requests\n\n"]) {
      const out = fails({ "plan.md": FILES["plan.md"].replace(section, replacement) }, "plan");
      assert.ok(out.some((l) => l.startsWith("plan.md:") && l.includes("`## Network requests`")), out.join("\n"));
    }
  });
});

// ---- the wave path: a run folder that `review-wave.mjs apply` published, checked with `--mode wave` ----

const WAVE_SCRIPT = join(dirname(SCRIPT), "review-wave.mjs");
const SKILL_TEXT = readFileSync(join(dirname(SCRIPT), "..", "SKILL.md"), "utf8");
const sha = (value) => createHash("sha256").update(value).digest("hex");
const EARLY = "\n## Stop early: no further rounds\n";
const LIMIT = "\n## Stop at the round limit: no further rounds\n";
const THEN = "Then: add the function.";
const proposed = (id, old, replacement, label = "blocker") => ({ id, label, anchor: `anchor of ${id}`, old, new: replacement, depends: [] });
const REFINE = { P1: { edits: [proposed("e1", THEN, "Then: add the function and export it.", "refinement")] } };
const BLOCK = { P1: { edits: [proposed("e1", THEN, "Then: add the function and export it.")] } };
/** `raw[id]` replaces the whole verdict line of an obligation, with its default ` - plan.md:1` suffix. */
const waveReport = (obligations, { edits = [], verdicts = {}, questions = "None.", raw = {} } = {}) => [
  "## Review report",
  ...obligations.map((id, i) => raw[id] ?? `- ${id}: ${verdicts[id] ?? (i === 0 && edits.length ? `edit ${edits.map((edit) => edit.id).join(" ")}` : "holds")} - plan.md:1`),
  "", "## Proposed plan edits",
  edits.length ? `\`\`\`json\n${JSON.stringify({ edits }, null, 2)}\n\`\`\`` : "None",
  "", "## Questions for the owner", questions, "",
].join("\n");

/** The list that files-read.mjs writes for the attempts that the ledger commits now: its `Review waves:` line names them by a digest of `round:lens:n:session:prompt`, sorted. */
function syncList(run, { coverage = "complete", line = true } = {}) {
  const attempts = Object.entries(run.ledger.waves).flatMap(([round, wave]) => Object.entries(wave.lenses).flatMap(([lens, entry]) => entry.attempts.map((a) => `${round}:${lens}:${a.n}:${a.sessionID}:${a.promptID}`)));
  const named = line && attempts.length ? `Review waves: ${attempts.length} reviewer attempts committed (sha256 ${sha(attempts.sort().join("\n"))})\n` : "";
  writeFileSync(join(run.dir, "05-files-read.md"), LIST.replace("Coverage: complete", `${named}Coverage: ${coverage}`));
}

/** A plan folder with a wave ledger and no round yet; `publish` adds the rounds. */
function waveRun({ rounds = 1 } = {}) {
  const dir = folder({ "04-review-round-1.md": null, "04-review-round-2.md": null });
  const scratch = mkdtempSync(join(tmpdir(), "make-plan-wave-"));
  const run = {
    dir, scratch, rounds,
    ledger: { version: 1, mode: "wave", rounds, planFolder: dir, parent: "ses_parent", model: "provider/model", checkout: dir, budget: { maxAttempts: 40, maxCreatePosts: 80, maxPromptPosts: 80 }, used: { attempts: 0, createPosts: 0, promptPosts: 0 }, waves: {} },
  };
  run.save = () => writeFileSync(join(dir, "wave.json"), `${JSON.stringify(run.ledger, null, 2)}\n`);
  run.load = () => { run.ledger = JSON.parse(readFileSync(join(dir, "wave.json"), "utf8")); };
  run.remove = () => { rmSync(dir, { recursive: true, force: true }); rmSync(scratch, { recursive: true, force: true }); };
  return run;
}
const roundPath = (run, round = 1) => join(run.dir, `04-review-round-${round}.md`);
const kept = (run, round = 1) => join(run.dir, "wave", `round-${round}`);

/** The state that `start` and `collect` leave: the snapshot of the plan as it is now, and one accepted report per lens, as `reports[lens]` says. */
function collected(run, round, reports = {}, { confirm = false } = {}) {
  const planBytes = readFileSync(join(run.dir, "plan.md"));
  const snapshot = join(run.scratch, `snapshot-${round}`);
  mkdirSync(join(snapshot, "reports"), { recursive: true });
  writeFileSync(join(snapshot, "plan.md"), planBytes);
  const lenses = confirm
    ? confirmLensesOf(readFileSync(join(run.scratch, `snapshot-${round - 1}`, "plan.md"), "utf8"), planBytes.toString("utf8"), run.ledger.waves[String(round - 1)].applied, SKILL_TEXT).lenses
    : lensesOf(planBytes.toString("utf8"), SKILL_TEXT);
  const wave = { snapshotSha256: sha(planBytes), snapshotDir: snapshot, parent: run.ledger.parent, confirm, lenses: {}, required: lenses.map((lens) => lens.id), inputs: { request: sha(readFileSync(join(run.dir, "00-request.md"))), research: sha(readFileSync(join(run.dir, "01-research.md"))) } };
  for (const lens of lenses) {
    const text = waveReport(lens.obligations, reports[lens.id]);
    const checked = checkReport(text, lens.obligations);
    assert.equal(checked.reason, undefined, `the report of ${lens.id} is usable`);
    const path = join(snapshot, "reports", `${lens.id}.md`);
    writeFileSync(path, text);
    wave.lenses[lens.id] = {
      title: lens.title, obligations: lens.obligations,
      attempts: [{ n: 1, sessionID: `ses_${round}_${lens.id}`, promptID: `msg_${round}_${lens.id}`, title: `Reviewer round ${round} ${lens.id}`, briefSha256: sha(`brief ${lens.id}`), chars: 10, create: "ok", prompt: "ok", createSends: 1, promptSends: 1, outcome: "accepted", reportPath: path, reportSha256: sha(text), blocked: checked.blocked, questions: checked.questions }],
    };
  }
  run.ledger.waves[String(round)] = wave;
  run.save();
  syncList(run);
  return snapshot;
}

/** One round, as the documented command sequence makes it: the preview, then a decision bound to it, through the real `apply`. */
function publish(run, round, reports = {}, { skip = [], select = [], confirm = false } = {}) {
  const snapshot = collected(run, round, reports, { confirm });
  const apply = (...args) => spawnSync(process.execPath, [WAVE_SCRIPT, "apply", run.dir, "--round", String(round), "--snapshot", snapshot, ...args], { encoding: "utf8" });
  const dry = apply("--dry-run", ...skip.flatMap((id) => ["--skip", id]), ...select.flatMap((id) => ["--select", id]));
  assert.equal(dry.status, 0, dry.stdout + dry.stderr);
  const preview = dry.stdout.trim().split("\n").map((line) => JSON.parse(line)).find((line) => line.preview);
  const decision = join(run.scratch, `decision-${round}.json`);
  writeFileSync(decision, JSON.stringify({ preview: preview.digest, skip, select }));
  const done = apply("--decision", decision);
  assert.equal(done.status, 0, done.stdout + done.stderr);
  run.load();
}

/** The round file with its record changed and rendered again, so that one fact is wrong and the file still is what its record generates; the journal follows unless told not to. */
function rewrite(run, round, change, { journal = true } = {}) {
  const { record, tail } = parseRound(readFileSync(roundPath(run, round), "utf8"));
  change(record);
  const rendered = renderRound(record);
  writeFileSync(roundPath(run, round), rendered + tail);
  if (journal) {
    const path = join(kept(run, round), "journal.json");
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), roundSha256: sha(rendered) }, null, 2));
  }
}
/** What a finalization leaves after the generated part: the stop marker, or nothing. */
const finish = (run, round, tail = "") => {
  const { record } = parseRound(readFileSync(roundPath(run, round), "utf8"));
  writeFileSync(roundPath(run, round), renderRound(record) + tail);
};

const withWave = (options, body) => {
  const run = waveRun(options);
  try {
    body(run);
  } finally {
    run.remove();
  }
};
const hard = (lines) => lines.filter((line) => !line.startsWith("warning:"));
const checkWave = (run, extra = {}) => checkPlan(run.dir, "all", { mode: "wave", rounds: run.rounds, verifyReviewedPlan: true, ...extra });
const checkRound = (run, round = 1) => checkPlan(run.dir, "review", { mode: "wave", round });

describe("make-plan check-plan.mjs --mode wave", () => {
  it("accepts a round that review-wave.mjs published, for review and for all, with the stop rules of a serial round", () => {
    withWave({ rounds: 1 }, (run) => {
      publish(run, 1);
      assert.deepEqual(checkRound(run), []);
      assert.deepEqual(checkWave(run), [], "one independent round with no edits");
      finish(run, 1, EARLY);
      assert.deepEqual(checkWave(run), [], "with its stop marker");
    });
    withWave({ rounds: 2 }, (run) => {
      publish(run, 1);
      assert.match(hard(checkWave(run)).join("\n"), /04-review-round-2\.md: the file does not exist/, "a second round is still owed");
      finish(run, 1, EARLY);
      assert.deepEqual(checkWave(run), [], "the stop marker ends the rounds");
    });
  });

  it("binds the list of files read to the attempts that wave.json commits: a list that predates a retained retry or a confirmation attempt fails the final check until it is regenerated", () => {
    withWave({ rounds: 1 }, (run) => {
      publish(run, 1);
      assert.deepEqual(checkWave(run), []);
      run.ledger.waves["1"].lenses.P1.attempts.push({ n: 2, sessionID: "ses_1_P1_retry", promptID: "msg_1_P1_retry", title: "Reviewer round 1 P1", briefSha256: sha("brief retry"), prompt: "ok", outcome: "accepted" });
      run.save();
      assert.match(hard(checkWave(run)).join("\n"), /05-files-read\.md: .*reviewer attempts that wave\.json commits.*Run files-read\.mjs again/, "the signed list names one attempt fewer");
      syncList(run);
      assert.deepEqual(hard(checkWave(run)).filter((line) => line.startsWith("05-files-read.md")), [], "regenerated, it names the retry");
    });
    withWave({ rounds: 2 }, (run) => {
      publish(run, 1, BLOCK);
      const before = readFileSync(join(run.dir, "05-files-read.md"), "utf8");
      publish(run, 2);
      finish(run, 2, LIMIT);
      assert.deepEqual(checkWave(run), []);
      writeFileSync(join(run.dir, "05-files-read.md"), before);
      assert.match(hard(checkWave(run)).join("\n"), /05-files-read\.md: .*reviewer attempts that wave\.json commits/, "a list from before round 2");
      syncList(run);
      assert.deepEqual(checkWave(run), []);
    });
    withWave({ rounds: 1 }, (run) => {
      publish(run, 1);
      syncList(run, { line: false });
      assert.match(hard(checkWave(run)).join("\n"), /05-files-read\.md: no `Review waves:` line, but wave\.json commits \d+ reviewer attempts/, "a list collected before the wave started");
      const notFinal = checkPlan(run.dir, "all", { mode: "wave", rounds: 1 });
      assert.deepEqual(hard(notFinal), [], "before the final check it is a warning");
      assert.ok(notFinal.some((line) => line.startsWith("warning: 05-files-read.md: no `Review waves:` line")), notFinal.join("\n"));
    });
  });

  it("binds the list of files read to a repair too: a record on the same child (same sessionID, a new promptID) outdates the list until it is regenerated", () => {
    withWave({ rounds: 1 }, (run) => {
      publish(run, 1);
      assert.deepEqual(checkWave(run), []);
      const first = run.ledger.waves["1"].lenses.P1.attempts[0];
      run.ledger.waves["1"].lenses.P1.attempts.push({ n: 2, sessionID: first.sessionID, promptID: "msg_1_P1_repair", repairOf: 1, title: first.title, briefSha256: sha("the repair text"), chars: 15, create: "ok", prompt: "ok", createSends: 0, promptSends: 1, outcome: "accepted" });
      run.save();
      assert.match(hard(checkWave(run)).join("\n"), /05-files-read\.md: .*reviewer attempts that wave\.json commits now \(\d+; it names \d+\).*Run files-read\.mjs again/, "the signed list names one attempt fewer: the repair prompt is not in it");
      syncList(run);
      assert.deepEqual(hard(checkWave(run)).filter((line) => line.startsWith("05-files-read.md")), [], "regenerated, it names the repair");
      const named = /^Review waves: (\d+) reviewer attempts committed \(sha256 ([0-9a-f]{64})\)$/m.exec(readFileSync(join(run.dir, "05-files-read.md"), "utf8"));
      const attempts = Object.entries(run.ledger.waves).flatMap(([round, wave]) => Object.entries(wave.lenses).flatMap(([lens, entry]) => entry.attempts.map((a) => `${round}:${lens}:${a.n}:${a.sessionID}:${a.promptID}`)));
      assert.equal(attempts.includes(`1:P1:2:${first.sessionID}:msg_1_P1_repair`) && attempts.includes(`1:P1:1:${first.sessionID}:${first.promptID}`), true, "one child, two prompts");
      assert.deepEqual([Number(named[1]), named[2]], [attempts.length, sha(attempts.sort().join("\n"))], "the digest names both prompts of that child");
    });
  });

  it("does not let a list that names a required reviewer as not attributed support an independent completion, and leaves the other coverage warnings as they are", () => {
    withWave({ rounds: 1 }, (run) => {
      publish(run, 1);
      syncList(run, { coverage: "incomplete: missing reviewer attribution: wave round 1 lens P2 has no admitted reviewer attempt in the OpenCode history" });
      assert.match(hard(checkWave(run)).join("\n"), /05-files-read\.md: Coverage names a required reviewer that is not attributed \(wave round 1 lens P2 has no admitted reviewer attempt in the OpenCode history\)/);
      const notFinal = checkPlan(run.dir, "all", { mode: "wave", rounds: 1 });
      assert.deepEqual(hard(notFinal), []);
      assert.ok(notFinal.some((line) => line.startsWith("warning: 05-files-read.md: Coverage names a required reviewer")), notFinal.join("\n"));
      syncList(run, { coverage: "incomplete: the read of src/a.mjs (r1) has no recorded result" });
      assert.deepEqual(checkWave(run), [], "an existing coverage warning of another kind is not a failure of the wave path");
    });
  });

  it("applies the limit rules to the applied edits of the record: labeled edits at the limit warn without starting another round", () => {
    withWave({ rounds: 1 }, (run) => {
      publish(run, 1, REFINE);
      assert.match(hard(checkWave(run)).join("\n"), /plan\.md: the latest round must be an independent report/, "edits that no round saw end nothing without the marker");
      finish(run, 1, EARLY);
      assert.match(hard(checkWave(run)).join("\n"), /plan\.md: the latest round must be an independent report/, "the early marker needs a round with no edits");
      finish(run, 1, LIMIT);
      const out = checkWave(run);
      assert.deepEqual(hard(out), []);
      assert.ok(out.some((line) => line.startsWith("warning: plan.md differs from round 1's snapshot by the edits listed under its `## Applied edits`")), out.join("\n"));
    });
    withWave({ rounds: 1 }, (run) => {
      publish(run, 1, BLOCK);
      finish(run, 1, LIMIT);
      const out = checkWave(run);
      assert.deepEqual(hard(out), []);
      assert.ok(out.some((line) => line.startsWith("warning: round 1 applied [blocker] edits at the round limit")), out.join("\n"));
    });
  });

  it("reads a verdict line with an em dash, paired bold or a full stop after the last edit id, and applies the refinement that the line names", () => {
    const variants = {
      "an em dash after the edit list": "- A:P1: edit e1 — plan.md:1",
      "bold around the whole line": "- **A:P1: edit e1**",
      "a full stop after the last edit id, then Evidence:": "- A:P1: edit e1. Evidence: plan.md:1",
      "a full stop after the last edit id, then The plan": "- A:P1: edit e1. The plan needs it.",
      "a full stop after the last edit id, then Most of": "- A:P1: edit e1. Most of Phase 1 holds, but one claim does not:",
    };
    for (const [what, line] of Object.entries(variants)) {
      withWave({ rounds: 1 }, (run) => {
        const reports = { P1: { ...REFINE.P1, raw: { "A:P1": line } } };
        publish(run, 1, reports);
        const reply = waveReport(run.ledger.waves["1"].lenses.P1.obligations, reports.P1);
        assert.ok(reply.includes(`\n${line}\n`), `${what}: the reply holds the raw line`);
        assert.deepEqual(hard(checkRound(run)), [], `${what}: review`);
        assert.equal(readFileSync(join(kept(run), "reports", "P1.md"), "utf8"), reply, `${what}: the retained report is the reply`);
        const plan = readFileSync(join(run.dir, "plan.md"), "utf8");
        assert.ok(plan.includes("Then: add the function and export it."), `${what}: the refinement that the line names is applied`);
        assert.equal(plan.includes(`${THEN}\n`), false, `${what}: the old text is gone`);
        finish(run, 1, LIMIT);
        assert.deepEqual(hard(checkWave(run)), [], `${what}: all`);
      });
    }
  });

  it("follows a chain: a round continues the plan that the previous one published, and stops at the configured round limit", () => {
    withWave({ rounds: 2 }, (run) => {
      publish(run, 1, BLOCK);
      publish(run, 2);
      finish(run, 2, LIMIT);
      assert.deepEqual(checkRound(run, 2), []);
      assert.deepEqual(checkWave(run), [], "round 1, its blocker and round 2");
      appendFileSync(roundPath(run, 1), EARLY);
      assert.match(hard(checkRound(run, 2)).join("\n"), /04-review-round-2\.md: .*predecessor/, "round 1 is no longer the file that round 2 continued");
    });
    withWave({ rounds: 2 }, (run) => {
      publish(run, 1, BLOCK);
      publish(run, 2, {}, { confirm: true });
      finish(run, 2, LIMIT);
      assert.deepEqual(run.ledger.waves["2"].required, ["K"]);
      assert.deepEqual(checkRound(run, 2), [], "narrowed confirmation round within the round limit");
      assert.deepEqual(checkWave(run), [], "round 1 blocker confirmed by narrowed round 2 within rounds=2");
      run.ledger.waves["1"].confirm = true;
      run.save();
      assert.match(hard(checkRound(run, 1)).join("\n"), /confirmation flag of this round does not fit/, "round 1 cannot carry confirm:true");
    });
    withWave({ rounds: 1 }, (run) => {
      publish(run, 1, BLOCK);
      publish(run, 2, {}, { confirm: true });
      assert.match(hard(checkRound(run, 2)).join("\n"), /confirmation flag of this round does not fit 1 configured round/, "a wave round past ledger.rounds fails review check");
    });
  });

  it("asks for the wave contract by its own argument, not by what the files say", () => {
    const serial = folder({});
    try {
      assert.match(hard(checkPlan(serial, "all", { mode: "wave", rounds: 2, verifyReviewedPlan: true })).join("\n"), /wave\.json: .*no wave run/);
      assert.match(hard(checkPlan(serial, "review", { mode: "wave", round: 1 })).join("\n"), /wave\.json: .*no wave run/);
    } finally {
      rmSync(serial, { recursive: true });
    }
    withWave({ rounds: 1 }, (run) => {
      publish(run, 1);
      writeFileSync(roundPath(run), `${REPORT}\n## Reviewed plan SHA-256\n${sha(readFileSync(join(run.dir, "plan.md")))}\n`);
      assert.match(hard(checkWave(run)).join("\n"), /04-review-round-1\.md: not a wave record/, "a valid serial record in place of the required wave record");
      writeFileSync(join(run.dir, "wave.json"), `${JSON.stringify({ ...run.ledger, mode: "serial" })}\n`);
      assert.match(hard(checkWave(run)).join("\n"), /wave\.json: the run is not a wave run/, "the mode removed together with the round");
      rmSync(join(run.dir, "wave.json"));
      assert.match(hard(checkWave(run)).join("\n"), /wave\.json: .*no wave run/);
    });
  });

  it("fails each difference that the ledger and the retained bytes do not explain", () => {
    const cases = [
      ["a raw report that changed", (run) => appendFileSync(join(kept(run), "reports", "P1.md"), "x"), /report P1/],
      ["a report that the ledger no longer binds", (run) => { run.load(); run.ledger.waves["1"].lenses.P1.attempts[0].reportSha256 = "0".repeat(64); run.save(); }, /report P1/],
      ["a retained snapshot that changed", (run) => appendFileSync(join(kept(run), "snapshot-plan.md"), "x"), /snapshot/],
      ["a plan edited after the publication", (run) => appendFileSync(join(run.dir, "plan.md"), "\nedited\n"), /plan\.md: bytes differ from the plan that round 1 published/],
      ["a generated part that was edited", (run) => writeFileSync(roundPath(run), readFileSync(roundPath(run), "utf8").replace("## Edits not applied", "## Edits not applied ")), /04-review-round-1\.md: not a wave record/],
      ["a record that names fewer required lenses than the snapshot has", (run) => rewrite(run, 1, (record) => { record.required = record.required.slice(0, 2); record.reports = record.reports.slice(0, 2); }), /required lenses/],
      ["a record that is missing the report of one lens and otherwise looks valid", (run) => rewrite(run, 1, (record) => { record.reports = record.reports.filter((entry) => entry.lens !== "V"); }), /required lens V has no report/],
      ["an applied edit that the replay does not give", (run) => rewrite(run, 1, (record) => { record.applied[0].new = "Then: other."; }), /replaying the record/],
      ["a decision that hides an applied edit", (run) => rewrite(run, 1, (record) => { record.decision.skip = ["P1/e1"]; }), /replaying the record/],
      ["a journal that is not committed", (run) => writeFileSync(join(kept(run), "journal.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(kept(run), "journal.json"), "utf8")), state: "pending" })), /journal\.json: .*not committed/],
      ["a writer that holds the guard", (run) => { mkdirSync(join(run.dir, "wave.lock")); writeFileSync(join(run.dir, "wave.lock", "owner"), String(process.pid)); }, /wave\.lock: .*guard/],
      ["a request that changed after the round", (run) => writeFileSync(join(run.dir, "00-request.md"), `${FILES["00-request.md"]}\nThe owner answered after the wave.\n`), /00-request\.md: .*round 1/],
      ["a research file that changed after the round", (run) => writeFileSync(join(run.dir, "01-research.md"), `${FILES["01-research.md"]}\nMore.\n`), /01-research\.md: .*round 1/],
    ];
    for (const [what, damage, expected] of cases) {
      withWave({ rounds: 1 }, (run) => {
        publish(run, 1, REFINE);
        finish(run, 1, LIMIT);
        assert.deepEqual(hard(checkWave(run)), [], `${what}: the unchanged run is accepted`);
        damage(run);
        const out = hard(checkWave(run));
        assert.ok(out.some((line) => expected.test(line)), `${what}: ${out.join(" | ") || "no failure"}`);
      });
    }
  });

  it("fails a blocked obligation in review and in all, with the owner's question", () => {
    withWave({ rounds: 1 }, (run) => {
      publish(run, 1, { P1: { verdicts: { "A:P1": "blocked" }, questions: "Which file holds greet?" } });
      for (const out of [checkRound(run), checkWave(run)]) {
        assert.match(hard(out).join("\n"), /04-review-round-1\.md: lens P1 is blocked on A:P1: the owner's question is open: Which file holds greet\?/);
      }
    });
  });

  describe("a decision that plan.md lists under `## Decision needed from the user`", () => {
    const ASKED = "1. Which file holds greet? Asked by lens P1.";
    const BLOCKED_P1 = { P1: { verdicts: { "A:P1": "blocked" }, questions: "Which file holds greet?" } };
    /** The plan of the fixture whose decision section holds `entry` instead of `None.`. */
    const marked = (entry = ASKED) => FILES["plan.md"].replace("None.\n", `${entry}\n`);
    const warningsOf = (lines) => lines.filter((line) => line.startsWith("warning: lens P1 is blocked on A:P1"));
    const ALL = (run, rounds = 1) => spawnSync(process.execPath, [SCRIPT, run.dir, "all", "--rounds", String(rounds), "--verify-reviewed-plan", "--mode", "wave"], { encoding: "utf8", maxBuffer: 1 << 24 });
    const FINALIZE = (run) => spawnSync(process.execPath, [WAVE_SCRIPT, "apply", run.dir, "--round", "1", "--finalize"], { encoding: "utf8" });
    const treeOf = (dir) => Object.fromEntries(readdirSync(dir, { recursive: true }).filter((name) => statSync(join(dir, name)).isFile()).sort().map((name) => [name, sha(readFileSync(join(dir, name)))]));
    const WHY = "which no reviewer verified; plan.md lists the decision under ## Decision needed from the user; the question stays open: ";
    const HINT = 'list the question under ## Decision needed from the user in plan.md with an entry that names the lens ("Asked by lens P1."), before the round is published or after it through apply --record-later with the owner\'s authorization, never in plan.md directly';

    it("passes a blocked lens that an entry of the decision section names, with one warning, in review and in all", () => {
      withWave({ rounds: 1 }, (run) => {
        writeFileSync(join(run.dir, "plan.md"), marked());
        publish(run, 1, BLOCKED_P1);
        finish(run, 1, EARLY);
        const round = checkRound(run);
        const all = checkWave(run);
        for (const [what, out] of [["review", round], ["all", all]]) {
          assert.deepEqual(hard(out), [], `${what}: ${out.join("\n")}`);
          assert.deepEqual(warningsOf(out), [`warning: lens P1 is blocked on A:P1, ${WHY}Which file holds greet?`], what);
        }
      });
    });

    it("still fails a blocked lens that no entry names (a plain entry, None., or no plan.md at all), with the entry to add", () => {
      for (const [what, plan] of [["an entry that names no lens", marked("1. Which file holds greet?")], ["a section that says None.", FILES["plan.md"]], ["an entry of another lens", marked(ASKED.replace("P1", "P2"))], ["a bare attribution", marked("Asked by lens P1.")], ["no plan.md", null]]) {
        withWave({ rounds: 1 }, (run) => {
          if (plan !== null) writeFileSync(join(run.dir, "plan.md"), plan);
          publish(run, 1, BLOCKED_P1);
          finish(run, 1, EARLY);
          if (plan === null) rmSync(join(run.dir, "plan.md"));
          for (const [name, out] of [["review", checkRound(run)], ["all", checkWave(run)]]) {
            assert.ok(hard(out).includes(`04-review-round-1.md: lens P1 is blocked on A:P1: the owner's question is open: Which file holds greet?; ${HINT}`), `${what}, ${name}: ${out.join(" | ")}`);
            assert.deepEqual(warningsOf(out), [], `${what}, ${name}: no warning for a decision that is not listed`);
          }
        });
      }
    });

    it("adds neither a warning nor a failure for an open question of a round, listed or not: the checker replay has no question gate", () => {
      for (const [what, plan] of [["not listed", FILES["plan.md"]], ["listed", marked("1. Should greet say hello? Asked by lens P1.")]]) {
        withWave({ rounds: 1 }, (run) => {
          writeFileSync(join(run.dir, "plan.md"), plan);
          publish(run, 1, { P1: { questions: "Should greet say hello?" } });
          finish(run, 1, EARLY);
          assert.deepEqual(checkRound(run), [], what);
          assert.deepEqual(checkWave(run), [], what);
        });
      }
    });

    it("runs the real finalize and the spawned checker on a listed lens with a reworded, multiline question: one entry suffices and the warning holds the whole question on one line", () => {
      const question = "Which file holds greet?\n- (a) src/greet.mjs\n- (b) lib/greet.mjs\n\nRecommended: (a).";
      const flat = "Which file holds greet? - (a) src/greet.mjs - (b) lib/greet.mjs Recommended: (a).";
      withWave({ rounds: 1 }, (run) => {
        writeFileSync(join(run.dir, "plan.md"), marked("1. Where does greet live, in src/ or in lib/? Asked by lens P1."));
        publish(run, 1, { P1: { verdicts: { "A:P1": "blocked" }, questions: question } });
        const generated = readFileSync(roundPath(run), "utf8");
        const done = FINALIZE(run);
        assert.equal(done.status, 0, done.stdout + done.stderr);
        const printed = JSON.parse(done.stdout.trim().split("\n").at(-1));
        assert.deepEqual(printed.warnings, [`warning: lens P1 is blocked on A:P1, ${WHY}${flat}`]);
        assert.equal(readFileSync(roundPath(run), "utf8"), generated + EARLY, "the stop marker");
        const before = treeOf(run.dir);
        const checked = ALL(run);
        assert.equal(checked.status, 0, checked.stdout);
        assert.deepEqual(checked.stdout.trimEnd().split("\n").filter((line) => line.startsWith("warning:")), [`warning: lens P1 is blocked on A:P1, ${WHY}${flat}`]);
        assert.equal(checked.stdout.trimEnd().split("\n").at(-1), "OK: step all");
        assert.deepEqual(treeOf(run.dir), before, "the checker leaves every retained byte as it was");
      });
      withWave({ rounds: 1 }, (run) => {
        publish(run, 1, { P1: { verdicts: { "A:P1": "blocked" }, questions: question } });
        const before = treeOf(run.dir);
        const refused = FINALIZE(run);
        assert.equal(refused.status, 3, refused.stdout + refused.stderr);
        assert.ok(refused.stderr.includes(HINT), refused.stderr);
        assert.deepEqual(treeOf(run.dir), before, "the round is unchanged");
        finish(run, 1, EARLY);
        const checked = ALL(run);
        assert.equal(checked.status, 1, checked.stdout);
        assert.ok(checked.stdout.includes(`${HINT}\n`), "the checker's line names the entry to add");
        assert.match(checked.stdout.trimEnd().split("\n").at(-1), /^FAIL: 2 problem\(s\) in step all\./);
      });
    });

    it("reports the listed blocked lens of an earlier round once, when two rounds are configured and the latest one is clean", () => {
      withWave({ rounds: 2 }, (run) => {
        writeFileSync(join(run.dir, "plan.md"), marked());
        publish(run, 1, BLOCKED_P1);
        publish(run, 2);
        finish(run, 2, EARLY);
        const checked = ALL(run, 2);
        assert.equal(checked.status, 0, checked.stdout);
        const lines = checked.stdout.trimEnd().split("\n");
        assert.deepEqual(warningsOf(lines), [`warning: lens P1 is blocked on A:P1, ${WHY}Which file holds greet?`]);
        assert.equal(lines.at(-1), "OK: step all");
      });
    });

    it("prints a question of 200,000 characters whole and the final line after it, through a pipe, with the status of the check", () => {
      const question = `Which file holds greet? ${"x".repeat(200000)}`;
      for (const [what, plan, status, last] of [["listed", marked(), 0, /^OK: step all$/], ["not listed", FILES["plan.md"], 1, /^FAIL: 2 problem\(s\) in step all\./]]) {
        withWave({ rounds: 1 }, (run) => {
          writeFileSync(join(run.dir, "plan.md"), plan);
          publish(run, 1, { P1: { verdicts: { "A:P1": "blocked" }, questions: question } });
          finish(run, 1, EARLY);
          const checked = ALL(run);
          assert.equal(checked.status, status, `${what}: ${checked.stdout.slice(-300)}${checked.stderr}`);
          const lines = checked.stdout.trimEnd().split("\n");
          assert.match(lines.at(-1), last, `${what}: the final line`);
          const line = lines.find((text) => /lens P1 is blocked on A:P1/.test(text));
          assert.ok(line && line.includes(question), `${what}: the whole question is in one line (${line?.length} characters)`);
        });
      }
    });
  });

  it("is selected by --mode wave on the command line, for review and all, and refuses any other mode and a round count that is not the run's", () => {
    withWave({ rounds: 1 }, (run) => {
      publish(run, 1);
      const cli = (...args) => spawnSync(process.execPath, [SCRIPT, run.dir, ...args], { encoding: "utf8" });
      const review = cli("review", "--round", "1", "--mode", "wave");
      assert.equal(review.status, 0, review.stdout);
      assert.match(review.stdout, /OK: step review/);
      const all = cli("all", "--rounds", "1", "--verify-reviewed-plan", "--mode", "wave");
      assert.equal(all.status, 0, all.stdout);
      assert.equal(cli("all", "--rounds", "1", "--mode", "serial").status, 2);
      assert.equal(cli("all", "--rounds", "1", "--mode").status, 2);
      assert.equal(cli("request", "--mode", "wave").status, 2, "the mode belongs to review and all");
      const other = cli("all", "--rounds", "2", "--verify-reviewed-plan", "--mode", "wave");
      assert.equal(other.status, 1);
      assert.match(other.stdout, /wave\.json: the run was started with 1 configured round, not 2/);
      appendFileSync(roundPath(run), "x");
      assert.equal(cli("review", "--round", "1", "--mode", "wave").status, 1);
    });
  });
});

describe("make-plan check-plan.mjs --mode wave: the plan outside code fences, and an input that changed with the plan bytes", () => {
  const FENCED = "## Example of a record\n\n```text\n## Phase 7\nTest first: nothing\nCriterion: not in the form\n```\n\n";
  const PLAN = FILES["plan.md"];

  it("takes the phases and the criteria of the plan from outside code fences, where the serial route reads every line", () => {
    withWave({ rounds: 1 }, (run) => {
      writeFileSync(join(run.dir, "plan.md"), PLAN.replace("## Network requests", `${FENCED}## Network requests`));
      publish(run, 1);
      finish(run, 1, EARLY);
      assert.deepEqual(hard(checkWave(run)), [], "a false phase and a false criterion inside a fence are text");
      const serial = hard(checkPlan(run.dir, "plan")).join("\n");
      assert.match(serial, /Phase 7 is out of order/, "the serial route is unchanged");
      assert.match(serial, /"Criterion: not in the form" is not in the form/, "the serial route is unchanged");
    });
  });

  it("does not take a criterion or a Test first line from a code fence for the real one", () => {
    withWave({ rounds: 1 }, (run) => {
      publish(run, 1);
      finish(run, 1, EARLY);
      const criterion = PLAN.match(/^Criterion: .*$/m)[0];
      writeFileSync(join(run.dir, "plan.md"), PLAN.replace(criterion, `\`\`\`text\n${criterion}\n\`\`\``));
      assert.match(hard(checkWave(run)).join("\n"), /plan\.md: no acceptance criterion/, "the only criterion sits in a fence");
      assert.doesNotMatch(hard(checkPlan(run.dir, "plan")).join("\n"), /no acceptance criterion/, "the serial route counts it");
      const test = PLAN.match(/^Test first: .*$/m)[0];
      writeFileSync(join(run.dir, "plan.md"), PLAN.replace(test, `\`\`\`text\n${test}\n\`\`\``));
      assert.match(hard(checkWave(run)).join("\n"), /plan\.md: Phase 1 has no `Test first:` line/);
      assert.doesNotMatch(hard(checkPlan(run.dir, "plan")).join("\n"), /no `Test first:` line/);
    });
  });

  it("refuses a request or a research file that changed after a round with no edits, as it does at the limit", () => {
    for (const [file, key] of [["00-request.md", "request"], ["01-research.md", "research"]]) {
      withWave({ rounds: 1 }, (run) => {
        publish(run, 1);
        finish(run, 1, EARLY);
        assert.deepEqual(hard(checkWave(run)), [], `${file}: unchanged`);
        writeFileSync(join(run.dir, file), `${FILES[file]}\nChanged after the wave (${key}).\n`);
        assert.match(hard(checkWave(run)).join("\n"), new RegExp(`${file.replace(".", "\\.")}: changed after round 1`));
      });
    }
  });
});
