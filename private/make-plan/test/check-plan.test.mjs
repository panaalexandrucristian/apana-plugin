import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { checkPlan } from "../../../skills/make-plan/scripts/check-plan.mjs";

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
    assert.deepEqual(fails({ "04-review-round-3.md": REPORT }), []);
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
    for (const [sequence, last] of [["early", 1], ["configured", 2], ["extra", 3]]) {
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
      writeFileSync(roundFile(3), record(next, editedReport));
      assert.match(execFileSync(process.execPath, [SCRIPT, dir, "review", "--round", "3"], { encoding: "utf8" }), /OK: step review/);
      const refused = verify();
      assert.equal(refused.status, 1, "applied edits and no limit marker are not accepted, even if bytes still match");
      assert.match(refused.stdout, /or end at the round limit with `## Stop at the round limit: no further rounds`/);
      writeFileSync(roundFile(3), record(snapshot()));
      assert.equal(verify().status, 0);
      writeFileSync(roundFile(3), record(snapshot()) + record(snapshot(), ""));
      assert.equal(verify().status, 1, "duplicate digest is not valid coverage");
      writeFileSync(roundFile(3), record(snapshot()));
      writeFileSync(roundFile(4), record(snapshot()));
      const beyond = verify();
      assert.equal(beyond.status, 1, "a round after the confirmation round is refused");
      assert.match(beyond.stdout, /04-review-round-4\.md: round 4 is beyond the round limit \(2 configured \+ 1 confirmation = 3\)/);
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

    // after the configured round: refinements only may stay unreviewed, with a warning that names the difference
    const refined = verify({ "04-review-round-2.md": sealed(edits(REFINE)) });
    assert.deepEqual(errors(refined), []);
    assert.match(warnings(refined).join("\n"), /plan\.md differs from round 2's snapshot by the edits listed under its `## Applied edits`/);
    assert.match(errors(verify({ "04-review-round-2.md": sealed(edits(`${REFINE}\n${BLOCK}`)) })).join("\n"), /a \[blocker\] edit was applied after round 2; start the confirmation round 3/);

    // the confirmation round: any labeled edit may stay, the blockers are named in a warning
    const confirmed = verify({ "04-review-round-3.md": sealed(edits(`${REFINE}\n${BLOCK}`)) });
    assert.deepEqual(errors(confirmed), []);
    assert.match(warnings(confirmed).join("\n"), /round 3 applied \[blocker\] edits at the round limit/);

    // what the limit does not allow
    assert.ok(errors(verify({ "04-review-round-3.md": sealed(edits(REFINE), "") })).length > 0, "edits and no marker");
    assert.match(errors(verify({ "04-review-round-3.md": sealed(edits("Edited the plan."), MARKER) })).join("\n"), /label every one/);
    assert.match(errors(verify({ "04-review-round-3.md": sealed(edits(`${REFINE}\n- e3: no label.`), MARKER) })).join("\n"), /label every one/);
    assert.match(errors(verify({ "04-review-round-3.md": sealed(REPORT, MARKER) })).join("\n"), /bytes differ from round 3's snapshot and its `## Applied edits` says `None`/);
    assert.deepEqual(errors(verify({ "04-review-round-3.md": sealed(REPORT, MARKER, EDITED) })), [], "the marker after a round that changed nothing and covers the final bytes");
    assert.ok(errors(verify({ "04-review-round-1.md": sealed(edits(REFINE), MARKER), "04-review-round-2.md": null })).some((line) => line.startsWith("04-review-round-2.md:")), "the marker before the configured count does not end the rounds");
    assert.ok(errors(verify({ "04-review-round-3.md": `${sealed(edits(REFINE), MARKER)}\n## Notes\nx\n` })).length > 0, "nothing may follow the marker");
    assert.match(errors(verify({ "04-review-round-3.md": sealed(REPORT), "04-review-round-4.md": sealed(REPORT, MARKER, EDITED) })).join("\n"), /round 4 is beyond the round limit \(2 configured \+ 1 confirmation = 3\)/);
    assert.ok(errors(verify({ "04-review-round-5.md": REPORT }, 5)).some((line) => line.startsWith("04-review-round-3.md:")), "a gap is still a gap");
    assert.ok(errors(verify({ "04-review-round-3.md": sealed(edits(REFINE)) }, 5)).some((line) => line.startsWith("04-review-round-4.md:")), "with 5 configured rounds, a marker after round 3 does not end the rounds");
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
    assert.match(skill, /^allowed-tools: .*Bash\(node \*files-read\.mjs \*\) Bash\(node \*check-plan\.mjs \*\)$/m);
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
