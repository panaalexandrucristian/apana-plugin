import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadCatalog } from "../../opencode/catalog.mjs";
import { checkReport, confirmLensesOf, decisionsListed, lensesOf, mergeEdits, parseEdits, renderRound, unassigned } from "../../../skills/make-plan/scripts/review-wave.mjs";
import { markdownSection } from "../../../skills/review-diff/scripts/start-reviewer.mjs";

const block = (edits, fence = "```") => `${fence}json\n${JSON.stringify({ edits }, null, 2)}\n${fence}`;
const report = (body) => `## Review report\nThe plan holds.\n\n## Proposed plan edits\n${body}\n\n## Questions for the owner\nNone.\n`;
const edit = (id, old, replacement, extra = {}) => ({ id, label: "blocker", anchor: `anchor of ${id}`, old, new: replacement, depends: [], ...extra });
const parsed = (...edits) => parseEdits(report(block(edits))).edits;
const ids = (list) => list.map((item) => item.id);

describe("review-wave edits: parseEdits", () => {
  it("reads the fixed shape byte for byte: markers, headings, backticks, dollar signs, line endings, a deletion", () => {
    const tricky = "## Applied edits\n\n## Stop early: no further rounds\r\n`code` $& $1 ```x\n\n";
    const list = [
      edit("e1", tricky, `${tricky}more\n`, { anchor: "Phase 1, Then" }),
      edit("e2", "café — naïve\ttab", "", { label: "refinement" }),
      edit("e3", "last line", "last line\n", { depends: ["e1"] }),
    ];
    const got = parseEdits(report(block(list)));
    assert.equal(got.kind, "edits");
    assert.deepEqual(got.edits.map(({ id, label, anchor, old, new: replacement, depends }) => ({ id, label, anchor, old, new: replacement, depends })), list);
    assert.ok(got.edits.every((item) => item.unlabeled === false));
  });

  it("returns no edits only for None, and unparseable for free-form, prefixed or ambiguous bodies", () => {
    for (const body of ["None", "None.", "  None.  \n"]) assert.deepEqual(parseEdits(report(body)), { kind: "none", edits: [] }, body);
    const bad = {
      "free-form numbered edits": '1. Step: Phase 1, "Test first".\n   Old: x\n   New: y',
      "edits under ### headings": '### E1 [blocker] — one\n\n**Old**\n```text\nx\n```\n\n**New**\n```text\ny\n```',
      "None followed by a sentence": "None. The plan text stays as it is.",
      "a sentence before the block": `The replacements are below.\n${block([edit("e1", "a", "b")])}`,
      "two blocks": `${block([edit("e1", "a", "b")])}\n\n${block([edit("e2", "c", "d")])}`,
      "an empty edits list": block([]),
      "JSON that is not an object with edits": "```json\n[1, 2]\n```",
      "an unclosed block": `\`\`\`json\n${JSON.stringify({ edits: [edit("e1", "a", "b")] })}`,
      "an invalid JSON block": "```json\n{ edits: [ }\n```",
      "no body at all": "",
    };
    for (const [what, body] of Object.entries(bad)) {
      const got = parseEdits(report(body));
      assert.equal(got.kind, "unparseable", what);
      assert.deepEqual(got.edits, [], what);
      assert.ok(typeof got.reason === "string" && got.reason.length > 0, what);
    }
    assert.equal(parseEdits("## Review report\nNo edits section here.\n").kind, "unparseable");
    assert.equal(parseEdits(`${report("None")}\n## Proposed plan edits\nNone\n`).kind, "unparseable");
  });

  it("counts an edit without a label as a blocker and marks it unlabeled", () => {
    const { label: _drop, ...bare } = edit("e1", "a", "b");
    const got = parseEdits(report(block([bare, edit("e2", "c", "d", { label: "refinement" })])));
    assert.deepEqual(got.edits.map(({ id, label, unlabeled }) => ({ id, label, unlabeled })), [
      { id: "e1", label: "blocker", unlabeled: true },
      { id: "e2", label: "refinement", unlabeled: false },
    ]);
    assert.equal(parseEdits(report(block([edit("e1", "a", "b", { label: "major" })]))).kind, "unparseable");
  });

  it("treats a malformed or partly parsed block as unusable, never as fewer edits", () => {
    const cases = {
      "a non-string old text": [edit("e1", "a", "b"), { ...edit("e2", "c", "d"), old: 7 }],
      "a missing new text": [edit("e1", "a", "b"), (({ new: _n, ...rest }) => rest)(edit("e2", "c", "d"))],
      "a duplicate id": [edit("e1", "a", "b"), edit("e1", "c", "d")],
      "an empty id": [edit("", "a", "b")],
      "depends that is not a list of ids": [edit("e1", "a", "b", { depends: "e0" })],
      "an unknown field type for the anchor": [edit("e1", "a", "b", { anchor: 3 })],
    };
    for (const [what, list] of Object.entries(cases)) assert.equal(parseEdits(report(block(list))).kind, "unparseable", what);
  });

  it("refuses a string that does not survive UTF-8, such as an escaped unpaired surrogate", () => {
    const raw = '{"edits":[{"id":"e1","label":"blocker","anchor":"a","old":"x \\ud800 y","new":"z","depends":[]}]}';
    const got = parseEdits(report(`\`\`\`json\n${raw}\n\`\`\``));
    assert.equal(got.kind, "unparseable");
    assert.match(got.reason, /UTF-8|surrogate/i);
    const pair = parseEdits(report(`\`\`\`json\n${raw.replace("\\ud800", "\\ud83d\\ude00")}\n\`\`\``));
    assert.equal(pair.kind, "edits");
    assert.equal(pair.edits[0].old, "x \u{1F600} y");
  });

  it("finds the section outside code fences: shorter closers do not end a fence, longer ones do, headings inside a fence are text", () => {
    const quoted = [
      "## Review report",
      "A quoted earlier report:",
      "````markdown",
      "## Proposed plan edits",
      "None",
      "```",
      "## Proposed plan edits",
      "````",
      "",
      "~~~",
      "## Proposed plan edits",
      "```",
      "~~~",
      "",
      "## Proposed plan edits",
      block([edit("e1", "a", "b")], "````"),
      "",
      "## Questions for the owner",
      "None.",
      "",
    ].join("\n");
    const got = parseEdits(quoted);
    assert.equal(got.kind, "edits");
    assert.deepEqual(ids(got.edits), ["e1"]);
    assert.equal(parseEdits("```\n## Proposed plan edits\nNone\n```\n").kind, "unparseable");
  });
});

const PLAN = ["# Plan", "alpha one", "beta two", "gamma three", "delta four", "shared text", "epsilon five", "shared text", "zeta six", ""].join("\n");
const lens = (name, ...edits) => ({ lens: name, edits });
const merged = (reports, options) => mergeEdits(PLAN, reports, options);
const qids = (list) => list.map((item) => item.id);

describe("review-wave edits: mergeEdits", () => {
  it("applies each edit where its old text sits exactly once, blockers first, and lists a text that is not in the plan with its reason", () => {
    const out = merged([
      lens("P1", ...parsed(edit("e1", "alpha one", "alpha 1"), edit("e2", "delta four", "delta 4", { label: "refinement" }))),
      lens("P2", ...parsed(edit("e1", "zeta six", "zeta 6", { label: "refinement" }), edit("e2", "no such text", "x"), edit("e3", "gamma three", "gamma 3"))),
    ]);
    assert.equal(out.text, PLAN.replace("alpha one", "alpha 1").replace("delta four", "delta 4").replace("zeta six", "zeta 6").replace("gamma three", "gamma 3"));
    assert.deepEqual(qids(out.applied), ["P1/e1", "P2/e3", "P1/e2", "P2/e1"]);
    assert.deepEqual(out.applied.map((item) => item.label), ["blocker", "blocker", "refinement", "refinement"]);
    assert.deepEqual(qids(out.deferred), []);
    assert.deepEqual(qids(out.refused), ["P2/e2"]);
    assert.match(out.refused[0].reason, /0 times/);
  });

  it("defers competing overlaps until one is selected, and refuses the other", () => {
    const reports = [
      lens("P1", ...parsed(edit("e1", "beta two\ngamma three", "B\nG", { label: "refinement" }))),
      lens("P2", ...parsed(edit("e1", "gamma three\ndelta four", "G2\nD2", { label: "refinement" }))),
    ];
    const none = merged(reports);
    assert.equal(none.text, PLAN);
    assert.deepEqual(qids(none.applied), []);
    assert.deepEqual(qids(none.deferred).sort(), ["P1/e1", "P2/e1"]);
    const pick = merged(reports, { select: ["P2/e1"] });
    assert.equal(pick.text, PLAN.replace("gamma three\ndelta four", "G2\nD2"));
    assert.deepEqual(qids(pick.applied), ["P2/e1"]);
    assert.deepEqual(qids(pick.refused), ["P1/e1"]);
    assert.match(pick.refused[0].reason, /overlaps the selected P2\/e1/);
  });

  it("refuses a text that is ambiguous in the original even when another edit would make it unique", () => {
    const out = merged([
      // e2 applies first (blocker) and leaves one "shared text" in the current bytes: e1 is unique there, but it was not unique in the plan the reviewer saw
      lens("P1", ...parsed(edit("e1", "shared text", "once", { label: "refinement" }), edit("e2", "epsilon five\nshared text", "E\nS", { label: "blocker" }))),
    ]);
    assert.deepEqual(qids(out.applied), ["P1/e2"]);
    assert.deepEqual(qids(out.refused), ["P1/e1"]);
    assert.match(out.refused[0].reason, /2 times in the plan/);
    assert.equal(out.text, PLAN.replace("epsilon five\nshared text", "E\nS"));
  });

  it("refuses an edit whose old text is manufactured a second time by an earlier edit, and applies it when the earlier one is not applied", () => {
    const manufacture = lens("P1", ...parsed(edit("e1", "zeta six", "zeta six\nalpha one", { label: "blocker" })));
    const target = lens("P2", ...parsed(edit("e1", "alpha one", "ALPHA", { label: "refinement" })));
    const both = merged([manufacture, target]);
    assert.deepEqual(qids(both.applied), ["P1/e1"]);
    assert.deepEqual(qids(both.refused), ["P2/e1"]);
    assert.match(both.refused[0].reason, /2 times/);
    assert.equal(both.text, PLAN.replace("zeta six", "zeta six\nalpha one"));
    const alone = merged([target]);
    assert.deepEqual(qids(alone.applied), ["P2/e1"]);
    assert.equal(alone.text, PLAN.replace("alpha one", "ALPHA"));
  });

  it("refuses an edit whose unique match was removed from its original place by an earlier edit", () => {
    const first = lens("P1", ...parsed(edit("e1", "alpha one\nbeta two", "alpha one beta two", { label: "blocker" })));
    const second = lens("P2", ...parsed(edit("e1", "beta two", "BETA", { label: "refinement" })));
    const reports = [first, second];
    const none = merged(reports);
    assert.deepEqual(qids(none.applied), []);
    assert.deepEqual(qids(none.deferred).sort(), ["P1/e1", "P2/e1"]);
    assert.equal(none.text, PLAN);
    // the replacement still contains "beta two": the second edit does not apply there, it is refused as an overlap of the selected one
    const out = merged(reports, { select: ["P1/e1"] });
    assert.deepEqual(qids(out.applied), ["P1/e1"]);
    assert.deepEqual(qids(out.refused), ["P2/e1"]);
    assert.match(out.refused[0].reason, /overlaps the selected P1\/e1/);
    assert.equal(out.text, PLAN.replace("alpha one\nbeta two", "alpha one beta two"));
  });

  it("applies blockers before refinements and the lens order between equals, whatever the order of the reports", () => {
    const refinement = lens("P1", ...parsed(edit("e1", "zeta six", "zeta six\nbeta two", { label: "refinement" })));
    const blocker = lens("P2", ...parsed(edit("e1", "beta two", "BETA", { label: "blocker" })));
    const out = merged([refinement, blocker]);
    assert.deepEqual(qids(out.applied), ["P2/e1", "P1/e1"]);
    assert.deepEqual(qids(out.refused), []);
    assert.equal(out.text, PLAN.replace("beta two", "BETA").replace("zeta six", "zeta six\nbeta two"));
    const swapped = merged([blocker, refinement]);
    assert.equal(swapped.text, out.text);
  });

  it("applies an identical replacement from two lenses once, keeps the stronger label and lists the other as a duplicate", () => {
    const a = lens("P1", ...parsed(edit("e1", "delta four", "DELTA", { label: "refinement" })));
    const b = lens("P2", ...parsed(edit("x9", "delta four", "DELTA", { label: "blocker" })));
    for (const reports of [[a, b], [b, a]]) {
      const out = merged(reports);
      assert.equal(out.text, PLAN.replace("delta four", "DELTA"));
      assert.equal(out.applied.length, 1);
      assert.equal(out.applied[0].label, "blocker");
      assert.equal(out.duplicates.length, 1);
      assert.match(out.duplicates[0].of, /^P[12]\/(e1|x9)$/);
      assert.equal(out.duplicates[0].of, out.applied[0].id);
    }
  });

  it("qualifies local ids by lens, so two lenses may both use e1", () => {
    const out = merged([lens("P1", ...parsed(edit("e1", "alpha one", "A"))), lens("P2", ...parsed(edit("e1", "zeta six", "Z")))]);
    assert.deepEqual(qids(out.applied), ["P1/e1", "P2/e1"]);
  });

  it("applies a dependency in order, applies a shared prerequisite once and refuses a dependent whose prerequisite is skipped or refused", () => {
    const reports = [lens("P1", ...parsed(
      edit("e1", "alpha one", "A1", { label: "refinement" }),
      edit("e2", "zeta six", "Z6", { label: "blocker", depends: ["e1"] }),
      edit("e3", "delta four", "D4", { label: "blocker", depends: ["e1"] }),
    ))];
    const ok = merged(reports);
    assert.deepEqual(qids(ok.applied), ["P1/e1", "P1/e2", "P1/e3"]);
    const skipped = merged(reports, { skip: ["P1/e1"] });
    assert.deepEqual(qids(skipped.applied), []);
    assert.deepEqual(qids(skipped.refused).sort(), ["P1/e2", "P1/e3"]);
    assert.match(skipped.refused[0].reason, /depends on P1\/e1/);
    const stale = merged([lens("P1", ...parsed(edit("e1", "no such", "x", { label: "refinement" }), edit("e2", "zeta six", "Z6", { depends: ["e1"] }), edit("e3", "alpha one", "A1")))]);
    assert.deepEqual(qids(stale.applied), ["P1/e3"]);
    assert.deepEqual(qids(stale.refused).sort(), ["P1/e1", "P1/e2"]);
  });

  it("applies a blocker that depends on a refinement together with it, and a dependency group whole or not at all", () => {
    const out = merged([lens("P1", ...parsed(
      edit("e1", "alpha one", "A1", { label: "refinement" }),
      edit("e2", "zeta six", "Z6", { label: "blocker", depends: ["e1"] }),
      edit("e3", "delta four", "D4", { label: "refinement" }),
    ))]);
    assert.deepEqual(qids(out.applied), ["P1/e1", "P1/e2", "P1/e3"]);
    const groupFails = merged([
      lens("P1", ...parsed(edit("e1", "zeta six", "zeta six\ndelta four", { label: "blocker" }))),
      lens("P2", ...parsed(edit("e1", "alpha one", "A1", { label: "refinement" }), edit("e2", "delta four", "D4", { label: "blocker", depends: ["e1"] }))),
    ]);
    assert.deepEqual(qids(groupFails.applied), ["P1/e1"]);
    assert.deepEqual(qids(groupFails.refused).sort(), ["P2/e1", "P2/e2"]);
    assert.match(groupFails.refused.find((r) => r.id === "P2/e2").reason, /2 times/);
    assert.match(groupFails.refused.find((r) => r.id === "P2/e1").reason, /group/i);
    assert.equal(groupFails.text, PLAN.replace("zeta six", "zeta six\ndelta four"));
  });

  it("rejects unknown dependencies, a self-dependency and a cycle with a reason for every affected edit", () => {
    const out = merged([lens("P1", ...parsed(
      edit("e1", "alpha one", "A", { depends: ["nope"] }),
      edit("e2", "beta two", "B", { depends: ["e2"] }),
      edit("e3", "gamma three", "G", { depends: ["e4"] }),
      edit("e4", "delta four", "D", { depends: ["e3"] }),
      edit("e5", "zeta six", "Z"),
    ))]);
    assert.deepEqual(qids(out.applied), ["P1/e5"]);
    assert.deepEqual(qids(out.refused).sort(), ["P1/e1", "P1/e2", "P1/e3", "P1/e4"]);
    for (const refusal of out.refused) assert.ok(refusal.reason.length > 0);
    assert.match(out.refused.find((r) => r.id === "P1/e1").reason, /not in the report|unknown/i);
    assert.match(out.refused.find((r) => r.id === "P1/e2").reason, /itself/i);
    assert.match(out.refused.find((r) => r.id === "P1/e3").reason, /cycle/i);
  });

  it("refuses empty old text and an unchanged replacement, and deletes a range when the new text is empty", () => {
    const out = merged([lens("P1", ...parsed(
      edit("e1", "", "inserted"),
      edit("e2", "beta two", "beta two"),
      edit("e3", "epsilon five\n", ""),
    ))]);
    assert.deepEqual(qids(out.applied), ["P1/e3"]);
    assert.equal(out.text, PLAN.replace("epsilon five\n", ""));
    assert.match(out.refused.find((r) => r.id === "P1/e1").reason, /empty/i);
    assert.match(out.refused.find((r) => r.id === "P1/e2").reason, /unchanged|same/i);
  });

  it("leaves out the skipped ids and nothing else", () => {
    const reports = [lens("P1", ...parsed(edit("e1", "alpha one", "A"), edit("e2", "zeta six", "Z")))];
    const out = merged(reports, { skip: ["P1/e1"] });
    assert.equal(out.text, PLAN.replace("zeta six", "Z"));
    assert.deepEqual(qids(out.applied), ["P1/e2"]);
    assert.deepEqual(out.skipped, ["P1/e1"]);
  });

  it("keeps every other byte: non-ASCII text, CRLF and trailing bytes", () => {
    const plan = Buffer.from("# Plan\r\ncafé — naïve\r\nline two\r\n\r\n", "utf8");
    const out = mergeEdits(plan, [lens("P1", ...parsed(edit("e1", "naïve\r\nline two", "naïve!\r\nline 2")))]);
    assert.ok(Buffer.isBuffer(out.bytes));
    assert.equal(out.bytes.toString("utf8"), "# Plan\r\ncafé — naïve!\r\nline 2\r\n\r\n");
    assert.equal(out.bytes.at(-1), 10);
    assert.equal(out.text, out.bytes.toString("utf8"));
  });

  it("is the identity on an empty list of reports", () => {
    const out = merged([]);
    assert.equal(out.text, PLAN);
    assert.deepEqual([out.applied, out.refused, out.deferred, out.duplicates], [[], [], [], []]);
  });

  it("on a three-lens fixture with two overlapping edits and one stale edit returns the expected text and lists", () => {
    const out = merged([
      lens("P1", ...parsed(edit("e1", "alpha one", "A1", { label: "blocker" }), edit("e2", "beta two\ngamma three", "B\nG", { label: "refinement" }))),
      lens("P2", ...parsed(edit("e1", "gamma three\ndelta four", "G'\nD'", { label: "refinement" }), edit("e2", "zeta six", "Z6", { label: "refinement" }))),
      lens("V", ...parsed(edit("e1", "was removed long ago", "x", { label: "refinement" }))),
    ]);
    assert.equal(out.text, PLAN.replace("alpha one", "A1").replace("zeta six", "Z6"));
    assert.deepEqual(qids(out.applied), ["P1/e1", "P2/e2"]);
    assert.deepEqual(qids(out.deferred).sort(), ["P1/e2", "P2/e1"]);
    assert.deepEqual(qids(out.refused), ["V/e1"]);
    assert.deepEqual(out.duplicates, []);
  });
});

// ---- lenses ----

const SKILL = readFileSync(new URL("../../../skills/make-plan/SKILL.md", import.meta.url), "utf8");
const LENS_HEADINGS = {
  phase: "#### Lens: one phase",
  criteria: "#### Lens: acceptance criteria and verification",
  requests: "#### Lens: network requests and steps that are hard to undo",
  order: "#### Lens: order, contradictions and requirement coverage",
  confirm: "#### Lens: confirmation of applied edits",
};
const phaseText = (n, filler = 120, extra = "") => `## Phase ${n}: step ${n}\n\nTest first: ${"t".repeat(filler)}\nThen: ${"d".repeat(filler)} ${extra}\n\n`;
const planOf = ({ phases = [1, 2, 3, 4].map((n) => phaseText(n)), criteria = 6, before = "", after = "" } = {}) => [
  "# Plan: demo", "", "Plan run: /x", "", "## Requirement", "", "Request, verbatim: do it.", "", "## Files", "", "- `new-file.mjs` (new)", "", before,
  phases.join(""),
  "## Network requests", "", "None.", "",
  "## End-to-end", "", "Run the whole thing.", "", ...(Array.isArray(criteria) ? criteria : Array.from({ length: criteria }, (_, i) => `case ${i + 1} passes`)).map((line) => `Criterion: ${line}. Check: node --test. Status: planned, not run`), "",
  "## Decision needed from the user", "", "None.", "", after,
].join("\n");

describe("review-wave lenses: lensesOf", () => {
  it("makes one lens per phase and the three fixed ones, each text read from the skill", () => {
    const plan = planOf();
    const lenses = lensesOf(plan, SKILL);
    assert.deepEqual(lenses.map((lens) => lens.id), ["P1", "P2", "P3", "P4", "V", "N", "O"]);
    for (const [i, lens] of lenses.slice(0, 4).entries()) {
      assert.equal(lens.kind, "phase");
      assert.equal(lens.title, `Phase ${i + 1}: step ${i + 1}`);
      assert.equal(lens.text, markdownSection(SKILL, LENS_HEADINGS.phase));
      assert.deepEqual(lens.phases, [i + 1]);
      assert.equal(lens.ranges.length, 1);
      assert.equal(plan.slice(lens.ranges[0].from, lens.ranges[0].to).trimEnd(), phaseText(i + 1).trimEnd());
      assert.ok(plan.slice(lens.ranges[0].to).trimStart().startsWith(i < 3 ? `## Phase ${i + 2}` : "## Network requests"), "the range ends where the next section starts");
    }
    assert.deepEqual(lenses.slice(4).map((lens) => [lens.kind, lens.text]), [["criteria", markdownSection(SKILL, LENS_HEADINGS.criteria)], ["requests", markdownSection(SKILL, LENS_HEADINGS.requests)], ["order", markdownSection(SKILL, LENS_HEADINGS.order)]]);
  });

  it("gives every lens its obligations, and every part of the plan an owner", () => {
    const plan = planOf();
    const lenses = lensesOf(plan, SKILL);
    const byId = Object.fromEntries(lenses.map((lens) => [lens.id, lens]));
    assert.deepEqual(byId.P2.obligations, ["A:P2", "B:P2"]);
    assert.deepEqual(byId.V.obligations, [...Array.from({ length: 6 }, (_, i) => `C:criterion-${i + 1}`), "C:end-to-end"]);
    assert.deepEqual(byId.N.obligations, ["C:requests"]);
    assert.deepEqual(byId.O.obligations, ["A:rest", "B:rest", "C:order", "C:requirements"]);
    assert.deepEqual(unassigned(plan, lenses), []);
    assert.deepEqual(unassigned(plan, lenses.filter((lens) => lens.id !== "P2" && lens.id !== "N")), ["A:P2", "B:P2", "C:requests"]);
    assert.deepEqual(unassigned(planOf({ criteria: 7 }), lenses), ["C:criterion-7"]);
    const all = lenses.flatMap((lens) => lens.obligations);
    assert.equal(new Set(all).size, all.length, "an obligation has one owner");
  });

  it("does not take a phase or a criterion from inside a code fence, and leaves the plan text as it is", () => {
    const fenced = "```\n## Phase 9: not a phase\nCriterion: not a criterion\n```\n\n````md\n```\n## Phase 8: still inside\n````\n";
    const plan = planOf({ before: fenced });
    const copy = String(plan);
    const lenses = lensesOf(plan, SKILL);
    assert.deepEqual(lenses.map((lens) => lens.id), ["P1", "P2", "P3", "P4", "V", "N", "O"]);
    assert.equal(lenses.find((lens) => lens.id === "V").obligations.length, 7);
    assert.equal(plan, copy);
  });

  it("refuses a plan with no phase section, with the line check-plan.mjs prints, and a skill with a missing lens heading", () => {
    assert.throws(() => lensesOf("# Plan\n\n## Requirement\nx\n", SKILL), /plan\.md: no `## Phase N` section\./);
    assert.throws(() => lensesOf("# Plan\n\n```\n## Phase 1: fenced\n```\n", SKILL), /no `## Phase N` section/);
    for (const [kind, heading] of Object.entries(LENS_HEADINGS)) {
      const broken = SKILL.replace(heading, heading.replace("Lens:", "Gone:"));
      if (kind === "confirm") assert.throws(() => confirmLensesOf(planOf(), planOf(), [], broken), /heading not found: #### Lens: confirmation/);
      else assert.throws(() => lensesOf(planOf(), broken), new RegExp(`heading not found: ${heading.replace(/[()]/g, "\\$&")}`));
    }
  });

  it("merges the adjacent pair of phases with the smallest total size until the cap is met, deterministically", () => {
    const sizes = [200, 200, 5, 5, 200, 200, 200];
    const plan = planOf({ phases: sizes.map((size, i) => phaseText(i + 1, size)) });
    const lenses = lensesOf(plan, SKILL, { maxLenses: 9 });
    assert.deepEqual(lenses.map((lens) => lens.id), ["P1", "P2", "P3-4", "P5", "P6", "P7", "V", "N", "O"]);
    assert.deepEqual(lenses[2].phases, [3, 4]);
    assert.equal(lenses[2].title, "Phases 3 to 4: step 3, step 4");
    assert.deepEqual(lenses[2].obligations, ["A:P3", "B:P3", "A:P4", "B:P4"]);
    const equal = lensesOf(planOf({ phases: [1, 2, 3, 4, 5, 6, 7].map((n) => phaseText(n)) }), SKILL, { maxLenses: 9 });
    assert.deepEqual(equal.map((lens) => lens.id).slice(0, 2), ["P1-2", "P3"], "ties go to the earliest pair");
    const twelve = lensesOf(planOf({ phases: Array.from({ length: 12 }, (_, i) => phaseText(i + 1, 50 + i)) }), SKILL);
    assert.equal(twelve.length, 9);
    assert.deepEqual(twelve.flatMap((lens) => lens.phases ?? []), Array.from({ length: 12 }, (_, i) => i + 1));
    assert.deepEqual(unassigned(planOf({ phases: Array.from({ length: 12 }, (_, i) => phaseText(i + 1, 50 + i)) }), twelve), []);
    assert.deepEqual(lensesOf(planOf({ phases: Array.from({ length: 12 }, (_, i) => phaseText(i + 1, 50 + i)) }), SKILL), twelve);
  });
});

describe("review-wave lenses: confirmLensesOf", () => {
  const phases = (shared = "") => [1, 2, 3, 4].map((n) => phaseText(n, 120, `marker-${n} ${n === 4 ? shared : ""}`));
  const OLD = planOf({ phases: phases("It reads `shared-contract` again."), criteria: ["case one", "case two uses `shared-contract`", "case three"] });
  const change = (plan, old, replacement, lens = "P1") => {
    const start = plan.indexOf(old);
    assert.ok(start >= 0 && plan.indexOf(old, start + 1) < 0, `${old} must occur once`);
    const applied = { id: `${lens}/e1`, lens, label: "blocker", start, end: start + old.length, old, new: replacement, depends: [], sources: [`${lens}/e1`] };
    return { applied, plan: plan.slice(0, start) + replacement + plan.slice(start + old.length) };
  };
  const confirmation = markdownSection(SKILL, LENS_HEADINGS.confirm);

  it("covers the phase an applied edit touched with one lens that carries the edit and its obligations", () => {
    const { applied, plan } = change(OLD, "marker-2", "marker-2 changed", "P2");
    const got = confirmLensesOf(OLD, plan, [applied], SKILL);
    assert.equal(got.full, false);
    assert.equal(got.lenses.length, 1);
    const [lens] = got.lenses;
    assert.deepEqual([lens.id, lens.kind, lens.text, lens.phases, lens.criteria], ["K", "confirm", confirmation, [2], []]);
    assert.deepEqual(lens.edits, [{ id: "P2/e1", label: "blocker", old: "marker-2", new: "marker-2 changed" }]);
    assert.deepEqual(lens.obligations, ["A:P2", "B:P2", "E:P2/e1"]);
    assert.equal(plan.slice(lens.ranges[0].from, lens.ranges[0].to).startsWith("## Phase 2"), true);
  });

  it("adds the phases and criteria that name what the edit names, in one lens while one reviewer can cover them", () => {
    const { applied, plan } = change(OLD, "marker-2", "marker-2 now calls `shared-contract`", "P2");
    const [lens, ...others] = confirmLensesOf(OLD, plan, [applied], SKILL).lenses;
    assert.deepEqual(others, []);
    assert.deepEqual([lens.phases, lens.criteria], [[2, 4], [2]]);
    assert.deepEqual(lens.obligations, ["A:P2", "B:P2", "A:P4", "B:P4", "C:criterion-2", "E:P2/e1"]);
  });

  it("starts one lens per touched phase, each with its own edits and dependents, when one reviewer could not cover the whole set", () => {
    const one = change(OLD, "marker-1", "marker-1 changed", "P1").applied;
    const three = change(OLD, "marker-3", "marker-3 changed", "P2").applied;
    const plan = OLD.replace("marker-1", "marker-1 changed").replace("marker-3", "marker-3 changed");
    const together = confirmLensesOf(OLD, plan, [one, three], SKILL);
    assert.deepEqual(together.lenses.map((lens) => [lens.id, lens.phases]), [["K", [1, 3]]]);
    const got = confirmLensesOf(OLD, plan, [one, three], SKILL, { maxChars: 400 });
    assert.equal(got.full, false);
    assert.deepEqual(got.lenses.map((lens) => [lens.id, lens.phases, lens.edits.map((e) => e.id)]), [["K1", [1], ["P1/e1"]], ["K3", [3], ["P2/e1"]]]);
  });

  it("uses full coverage when an edit lies outside the phases, and when the phases were added, removed, renamed or reordered", () => {
    const outside = change(OLD, "Request, verbatim: do it.", "Request, verbatim: do it twice.", "O");
    const full = confirmLensesOf(OLD, outside.plan, [outside.applied], SKILL);
    assert.equal(full.full, true);
    assert.match(full.reason, /outside the phases/);
    assert.deepEqual(full.lenses.map((lens) => lens.id), lensesOf(outside.plan, SKILL).map((lens) => lens.id));
    assert.ok(full.lenses.every((lens) => lens.confirm === true && lens.edits.length === 1));
    const added = change(OLD, "marker-4", "marker-4\n\n## Phase 5: added\n\ntext", "P4");
    assert.match(confirmLensesOf(OLD, added.plan, [added.applied], SKILL).reason, /phases changed/);
    const renamed = change(OLD, "## Phase 3: step 3", "## Phase 3: other name", "P3");
    assert.match(confirmLensesOf(OLD, renamed.plan, [renamed.applied], SKILL).reason, /phases changed/);
  });

  it("starts nothing when no edit was applied", () => {
    assert.deepEqual(confirmLensesOf(OLD, OLD, [], SKILL), { full: false, lenses: [], reason: "no edit was applied" });
  });
});

// ---- start: the OpenCode boundary ----

const WAVE_SCRIPT = fileURLToPath(new URL("../../../skills/make-plan/scripts/review-wave.mjs", import.meta.url));
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

// A fake `opencode api` that records every call and answers with the shapes of the installed server: the create receipt is a Session.Info with the
// requested id, parent, model and a location; the prompt receipt is a Session.Inbox.User with the id, the session and the text. Any other call fails.
const FAKE_WAVE = `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
const rest = process.argv.slice(3);
const server = rest[0] === "--server" ? rest.splice(0, 2)[1] : undefined;
const [method, path, flag, body] = rest;
const log = process.env.FAKE_LOG;
const data = flag === "-d" ? JSON.parse(body) : undefined;
appendFileSync(log, JSON.stringify({ method, path, body: data, ...(server ? { server } : {}) }) + "\\n");
const answer = (d) => console.log(JSON.stringify({ data: d }));
const fail = (text) => { console.error(text); process.exit(1); };
const list = (name) => (process.env[name] ?? "").split(",").filter(Boolean);
const store = log + ".sessions";
const sessions = existsSync(store) ? JSON.parse(readFileSync(store, "utf8")) : {};
const lensOf = (title) => title.split(" ").pop();
let match;
if (method === "GET" && (match = /^\\/api\\/session\\/([^/]+)$/.exec(path))) {
  if (process.env.FAKE_NO_PARENT) fail("HTTP 404 Not Found {\\"_tag\\":\\"SessionNotFoundError\\"}");
  answer({ id: match[1], projectID: "prj", parentID: null, location: { directory: process.env.FAKE_PARENT_DIRECTORY ?? process.env.FAKE_DIRECTORY ?? "/x" }, time: { created: 1, updated: 1 }, cost: 0, tokens: {} });
} else if (method === "POST" && path === "/api/session") {
  const lens = lensOf(data.title);
  if (list("FAKE_REFUSE_CREATE").includes(lens)) fail("HTTP 400 refused");
  const known = sessions[data.id];
  const info = known ?? { id: data.id, projectID: "prj", parentID: list("FAKE_WRONG_PARENT").includes(lens) ? "ses_other" : data.parentID, title: data.title, agent: data.agent,
    model: list("FAKE_WRONG_MODEL").includes(lens) ? { providerID: "other", id: "m" } : (process.env.FAKE_RECEIPT_VARIANT ? { ...data.model, variant: process.env.FAKE_RECEIPT_VARIANT } : data.model), location: { directory: list("FAKE_WRONG_LOCATION").includes(lens) ? "/elsewhere" : (process.env.FAKE_DIRECTORY ?? "/x") }, time: { created: 1, updated: 1 }, cost: 0, tokens: {} };
  sessions[data.id] = info;
  writeFileSync(store, JSON.stringify(sessions));
  if (list("FAKE_DIE_CREATE").includes(lens) && !known) process.exit(1);
  answer(info);
} else if (method === "POST" && (match = /^\\/api\\/session\\/([^/]+)\\/prompt$/.exec(path))) {
  const info = sessions[match[1]];
  if (!info) fail("HTTP 404 no such session");
  const lens = lensOf(info.title);
  if (list("FAKE_REFUSE_PROMPT").includes(lens)) fail("HTTP 422 refused");
  if (list("FAKE_DIE_PROMPT").includes(lens)) process.exit(1);
  answer({ id: data.id, sessionID: match[1], time: { created: 2 }, type: "user", payload: { text: list("FAKE_WRONG_TEXT").includes(lens) ? data.text.slice(0, -1) : data.text }, delivery: "steer" });
} else fail("HTTP 500 the fake answers no other call");
`;

function waveWorkspace({ plan = planOf(), files = "# Files read\n\nProject: /x\n", budget } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "review-wave-")));
  const planFolder = join(dir, "plan-run");
  const snapshot = join(dir, "snapshot");
  mkdirSync(planFolder);
  mkdirSync(snapshot);
  writeFileSync(join(planFolder, "00-request.md"), "## Request\nDo the demo.\n\n## Owner decisions\nNone.\n");
  writeFileSync(join(planFolder, "01-research.md"), "## Standards\nAGENTS.md:3 says tests first.\n");
  writeFileSync(join(planFolder, "plan.md"), plan);
  writeFileSync(join(snapshot, "plan.md"), plan);
  if (files !== null) writeFileSync(join(snapshot, "files-read.md"), files);
  const fake = join(dir, "fake-opencode.mjs");
  writeFileSync(fake, FAKE_WAVE);
  chmodSync(fake, 0o755);
  const log = join(dir, "calls.jsonl");
  const budgetFile = join(dir, "budget.json");
  if (budget !== null) writeFileSync(budgetFile, JSON.stringify(budget ?? { version: 1, approvals: [{ model: "stub/m#high", rounds: 1, maxAttempts: 32, maxCreatePosts: 32, maxPromptPosts: 32 }] }));
  const start = (args = [], { env = {}, round = 1, snapshot: from = snapshot, model = "stub/m#high", script = WAVE_SCRIPT } = {}) =>
    spawnSync(process.execPath, [script, "start", planFolder, "--round", String(round), "--snapshot", from, "--checkout", "/x", "--model", model, "--opencode", fake, ...(args.includes("--rounds") ? [] : ["--rounds", "1"]), ...args], {
      encoding: "utf8",
      env: { ...process.env, OPENCODE_SESSION_ID: "ses_parent", FAKE_LOG: log, APANA_WAVE_BUDGET_FILE: budgetFile, ...env },
    });
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);
  const lines = (result) => result.stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const ledger = () => JSON.parse(readFileSync(join(planFolder, "wave.json"), "utf8"));
  return { dir, planFolder, snapshot, plan, start, calls, lines, ledger, budgetFile };
}
const LENS_IDS = ["P1", "P2", "P3", "P4", "V", "N", "O"];

describe("review-wave start: the briefs", () => {
  it("--dry-run writes one brief per lens and starts nothing: opening lines, plan, list, request, research, text part, edit format and its own lens only", () => {
    const w = waveWorkspace();
    const out = join(w.dir, "briefs");
    mkdirSync(out);
    const result = w.start(["--dry-run", out]);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(w.calls(), []);
    assert.equal(existsSync(join(w.planFolder, "wave.json")), false);
    const printed = w.lines(result);
    assert.deepEqual(printed.slice(0, 7).map((line) => line.lens), LENS_IDS);
    const skill = SKILL.replaceAll("${CLAUDE_SKILL_DIR}", join(fileURLToPath(new URL("../../../skills/make-plan", import.meta.url))));
    const own = { P: LENS_HEADINGS.phase, V: LENS_HEADINGS.criteria, N: LENS_HEADINGS.requests, O: LENS_HEADINGS.order };
    for (const id of LENS_IDS) {
      const brief = readFileSync(join(out, `brief-${id}.md`), "utf8");
      assert.ok(brief.startsWith(`You are a subagent spawned by another session.\nIndependent review pass: review the current plan.\nPlan run: ${w.planFolder}\n`), id);
      assert.ok(brief.includes(w.plan), `${id}: the snapshot plan`);
      assert.ok(brief.includes("# Files read\n\nProject: /x\n"), `${id}: the list of files read`);
      assert.ok(brief.includes("Do the demo."), `${id}: 00-request.md`);
      assert.ok(brief.includes("AGENTS.md:3 says tests first."), `${id}: 01-research.md`);
      assert.ok(brief.includes("Checkout: /x"), id);
      assert.ok(brief.includes(markdownSection(skill, "### The text part of a reviewer's brief")), `${id}: the text part, with its path resolved`);
      assert.ok(brief.includes(markdownSection(SKILL, "### The edit format")), `${id}: the edit format`);
      assert.equal(brief.includes("${CLAUDE_"), false, id);
      const kind = own[id[0]];
      assert.ok(brief.includes(markdownSection(SKILL, kind)), `${id}: its own lens text`);
      for (const other of Object.values(own).filter((heading) => heading !== kind)) assert.equal(brief.includes(markdownSection(SKILL, other)), false, `${id}: no other lens's text`);
      assert.equal(brief.includes(markdownSection(SKILL, LENS_HEADINGS.confirm)), false, id);
      assert.match(brief, new RegExp(`Your lens: ${id}\\b`));
      const printedLine = printed.find((line) => line.lens === id);
      assert.equal(printedLine.sha256, sha256(brief));
      assert.equal(printedLine.chars, brief.length);
    }
    assert.match(readFileSync(join(out, "brief-P2.md"), "utf8"), /A:P2/);
    assert.equal(readFileSync(join(out, "brief-P2.md"), "utf8").includes("A:P3"), false, "a phase lens lists only its own obligations");
  });

  it("builds every brief from the snapshot: a live plan.md that changed afterwards is not read", () => {
    const w = waveWorkspace();
    writeFileSync(join(w.planFolder, "plan.md"), "# a different plan\n");
    const out = join(w.dir, "briefs");
    mkdirSync(out);
    assert.equal(w.start(["--dry-run", out]).status, 0);
    assert.ok(readFileSync(join(out, "brief-P1.md"), "utf8").includes(w.plan));
    assert.equal(readFileSync(join(out, "brief-P1.md"), "utf8").includes("a different plan"), false);
  });

  it("leaves the list out when the snapshot has none, and refuses a missing snapshot plan", () => {
    const w = waveWorkspace({ files: null });
    const out = join(w.dir, "briefs");
    mkdirSync(out);
    assert.equal(w.start(["--dry-run", out]).status, 0);
    assert.equal(readFileSync(join(out, "brief-P1.md"), "utf8").includes("## The list of files read"), false);
    const missing = waveWorkspace();
    rmSync(join(missing.snapshot, "plan.md"));
    const refused = missing.start(["--dry-run", join(missing.dir)]);
    assert.equal(refused.status, 3);
    assert.match(refused.stderr, /plan\.md/);
  });

  it("--dry-run creates the directory it is given, parents included, instead of failing with ENOENT", () => {
    const w = waveWorkspace();
    const out = join(w.dir, "not", "yet", "briefs");
    assert.equal(existsSync(out), false);
    const result = w.start(["--dry-run", out]);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(readdirSync(out).sort(), LENS_IDS.map((id) => `brief-${id}.md`).sort());
    assert.deepEqual(w.calls(), []);
  });
});

describe("review-wave start: the launch", () => {
  it("creates one child and sends one prompt per lens, in order, with the reserved ids, the model and the title, and nothing else", () => {
    const w = waveWorkspace();
    const result = w.start();
    assert.equal(result.status, 0, result.stderr);
    const calls = w.calls();
    assert.equal(calls.length, 14);
    assert.deepEqual(calls.map((call) => `${call.method} ${call.path.replace(/ses_\w+/, "ses_X")}`), LENS_IDS.flatMap(() => ["POST /api/session", "POST /api/session/ses_X/prompt"]));
    const ledger = w.ledger();
    const briefs = [];
    for (const [i, id] of LENS_IDS.entries()) {
      const [create, prompt] = [calls[2 * i], calls[2 * i + 1]];
      assert.deepEqual({ ...create.body, id: "<reserved>" }, { id: "<reserved>", parentID: "ses_parent", agent: "general", title: `Reviewer round 1 ${id}`, model: { providerID: "stub", id: "m", variant: "high" } });
      assert.match(create.body.id, /^ses_[A-Za-z0-9]{20,}$/);
      assert.match(prompt.body.id, /^msg_[A-Za-z0-9]{20,}$/);
      assert.equal(prompt.path, `/api/session/${create.body.id}/prompt`);
      assert.ok(prompt.body.text.startsWith(`You are a subagent spawned by another session.\nIndependent review pass: review the current plan.\nPlan run: ${w.planFolder}\nReview round: 1 of ${ledger.rounds} (max).\n`));
      briefs.push(prompt.body.text);
      const attempt = ledger.waves["1"].lenses[id].attempts[0];
      assert.deepEqual([attempt.sessionID, attempt.promptID, attempt.briefSha256, attempt.create, attempt.prompt], [create.body.id, prompt.body.id, sha256(prompt.body.text), "ok", "ok"]);
    }
    assert.equal(new Set(briefs).size, 7, "a different brief for every lens");
    assert.equal(new Set(calls.filter((call) => call.path === "/api/session").map((call) => call.body.id)).size, 7, "a distinct child for every lens");
    const printed = w.lines(result);
    assert.equal(printed.length, 8);
    for (const [i, id] of LENS_IDS.entries()) {
      assert.deepEqual(printed[i], { ok: true, lens: id, sessionID: calls[2 * i].body.id, title: `Reviewer round 1 ${id}`, planRun: w.planFolder, model: "stub/m#high", verified: true, attempt: 1, chars: briefs[i].length, sha256: sha256(briefs[i]) });
    }
    const summary = printed[7];
    assert.equal(summary.summary, true);
    assert.equal("sessionID" in summary, false, "the summary line is not shaped like a launch");
    assert.deepEqual([summary.round, summary.started, summary.failed, summary.complete], [1, 7, [], true]);
    assert.equal(ledger.waves["1"].snapshotSha256, sha256(w.plan));
    assert.equal(ledger.planFolder, w.planFolder);
    assert.deepEqual([ledger.mode, ledger.rounds, ledger.used], ["wave", 1, { attempts: 7, createPosts: 7, promptPosts: 7 }]);
  });

  it("starts the others when one lens is refused, prints it ok:false, exits 3, and --only starts just that one with the same ids", () => {
    const w = waveWorkspace();
    const first = w.start([], { env: { FAKE_REFUSE_CREATE: "P2" } });
    assert.equal(first.status, 3);
    const printed = w.lines(first);
    assert.deepEqual(printed.filter((line) => line.ok === false).map((line) => line.lens), ["P2"]);
    assert.match(printed.find((line) => line.lens === "P2").error, /HTTP 400/);
    assert.equal(printed.filter((line) => line.ok === true).length, 6);
    assert.deepEqual([printed.at(-1).started, printed.at(-1).failed, printed.at(-1).complete], [6, ["P2"], false]);
    const reserved = w.ledger().waves["1"].lenses.P2.attempts[0];
    const before = w.calls().length;
    const second = w.start(["--only", "P2"]);
    assert.equal(second.status, 0, second.stderr);
    const added = w.calls().slice(before);
    assert.equal(added.length, 2, "only that lens: one create and one prompt");
    assert.equal(added[0].body.id, reserved.sessionID, "a definitively refused create is retried with the same ids");
    assert.equal(added[1].body.id, reserved.promptID);
    const ledger = w.ledger();
    assert.equal(ledger.waves["1"].lenses.P2.attempts.length, 1);
    assert.equal(Object.keys(ledger.waves["1"].lenses).length, 7, "the other lenses stay in wave.json");
    assert.deepEqual(ledger.used, { attempts: 7, createPosts: 8, promptPosts: 7 }, "a same-id retransmission is counted apart from fresh attempts");
  });

  it("refuses a create receipt with another parent, location or model before the prompt is sent, and a prompt receipt with other text", () => {
    for (const [name, field] of [["FAKE_WRONG_PARENT", /parent/], ["FAKE_WRONG_LOCATION", /location/], ["FAKE_WRONG_MODEL", /model/]]) {
      const w = waveWorkspace();
      const result = w.start([], { env: { [name]: "P3" } });
      assert.equal(result.status, 3, name);
      const bad = w.lines(result).find((line) => line.lens === "P3");
      assert.equal(bad.ok, false, name);
      assert.match(bad.error, field, name);
      assert.equal(w.calls().filter((call) => call.path.endsWith("/prompt")).length, 6, `${name}: no prompt for the mismatched child`);
      assert.equal(w.ledger().waves["1"].lenses.P3.attempts[0].create, "mismatch", name);
    }
    const w = waveWorkspace();
    const result = w.start([], { env: { FAKE_WRONG_TEXT: "P4" } });
    assert.equal(result.status, 3);
    const bad = w.lines(result).find((line) => line.lens === "P4");
    assert.deepEqual([bad.ok, bad.verified], [false, false]);
    assert.match(bad.error, /prompt receipt/);
    assert.equal(w.ledger().waves["1"].lenses.P4.attempts[0].prompt, "mismatch");
    w.start(["--only", "P4"]);
    assert.equal(w.calls().filter((call) => call.path.endsWith("/prompt")).length, 7, "a mismatched prompt receipt is never sent again");
  });

  it("accepts the variant `default` that OpenCode 2.5.1 gives a model requested without one, but no other variant", () => {
    const budget = { version: 1, approvals: [{ model: "stub/m", rounds: 1, maxAttempts: 32, maxCreatePosts: 32, maxPromptPosts: 32 }] };
    for (const receipt of ["default"]) {
      const w = waveWorkspace({ budget });
      const result = w.start([], { model: "stub/m", env: { FAKE_RECEIPT_VARIANT: receipt } });
      assert.equal(result.status, 0, `${receipt}: ${result.stderr}${result.stdout}`);
      assert.equal(w.lines(result).filter((line) => line.ok === true).length, 7, receipt);
      assert.equal(w.ledger().waves["1"].lenses.P1.attempts[0].create, "ok", receipt);
    }
    const other = waveWorkspace({ budget });
    const refused = other.start([], { model: "stub/m", env: { FAKE_RECEIPT_VARIANT: "high" } });
    assert.equal(refused.status, 3, "a variant that nobody asked for is still a mismatch");
    assert.match(other.lines(refused).find((line) => line.lens === "P1").error, /model stub\/m#high instead of stub\/m/);
    const asked = waveWorkspace();
    const named = asked.start([], { env: { FAKE_RECEIPT_VARIANT: "default" } });
    assert.equal(named.status, 3, "a requested variant is never satisfied by `default`");
  });

  it("never reads anything from the server: no GET, no read-back, no interrupt, no delete", () => {
    const w = waveWorkspace();
    w.start();
    w.start();
    assert.equal(w.calls().every((call) => call.method === "POST" && !/interrupt/.test(call.path)), true);
  });

  it("does nothing on a second run once every lens was accepted: it prints each lens again as replayed", () => {
    const w = waveWorkspace();
    w.start();
    const before = w.calls().length;
    const again = w.start();
    assert.equal(again.status, 0, again.stderr);
    assert.equal(w.calls().length, before);
    assert.deepEqual(w.lines(again).slice(0, 7).map((line) => [line.ok, line.replayed]), LENS_IDS.map(() => [true, true]));
  });

  it("keeps an interrupted create as uncertain and continues it with the same ids, and never sends an interrupted prompt again", () => {
    const w = waveWorkspace();
    const first = w.start([], { env: { FAKE_DIE_CREATE: "P1", FAKE_DIE_PROMPT: "P2" } });
    assert.equal(first.status, 3);
    const printed = w.lines(first);
    assert.deepEqual(printed.filter((line) => line.ok === false).map((line) => [line.lens, line.uncertain]), [["P1", true], ["P2", true]]);
    assert.equal(w.ledger().waves["1"].lenses.P1.attempts[0].create, "uncertain");
    assert.equal(w.ledger().waves["1"].lenses.P2.attempts[0].prompt, "uncertain");
    const reserved = w.ledger().waves["1"].lenses.P1.attempts[0];
    const before = w.calls().length;
    const second = w.start();
    const added = w.calls().slice(before);
    assert.deepEqual(added.map((call) => `${call.method} ${call.path.replace(/ses_\w+/, "ses_X")}`), ["POST /api/session", "POST /api/session/ses_X/prompt"], "only P1 is continued");
    assert.equal(added[0].body.id, reserved.sessionID);
    assert.equal(added[1].body.id, reserved.promptID);
    assert.equal(second.status, 3, "P2 is still uncertain");
    assert.match(w.lines(second).find((line) => line.lens === "P2").error, /uncertain/);
  });

  it("gives a lens whose latest attempt is unusable and not repairable a fresh second and a fresh third attempt, each with new ids and a child of its own, and refuses a fourth", () => {
    const w = waveWorkspace();
    w.start();
    const mark = (ledger, n, outcome) => {
      ledger.waves["1"].lenses.V.attempts[n - 1].outcome = outcome;
      writeFileSync(join(w.planFolder, "wave.json"), JSON.stringify(ledger));
    };
    const ledger = w.ledger();
    mark(ledger, 1, "unusable");
    const refusedWithoutOnly = w.start(["--only", "P1"]);
    assert.equal(refusedWithoutOnly.status, 0, "an accepted lens is replayed");
    const before = w.calls().length;
    const fresh = w.start(["--only", "V"]);
    assert.equal(fresh.status, 0, fresh.stderr);
    const added = w.calls().slice(before);
    assert.equal(added.length, 2);
    assert.notEqual(added[0].body.id, ledger.waves["1"].lenses.V.attempts[0].sessionID);
    const after = w.ledger();
    assert.equal(after.waves["1"].lenses.V.attempts.length, 2, "the first attempt's evidence stays");
    assert.equal(after.waves["1"].lenses.V.attempts[0].sessionID, ledger.waves["1"].lenses.V.attempts[0].sessionID);
    mark(after, 2, "unusable");
    const third = w.start(["--only", "V"]);
    assert.equal(third.status, 0, `a third attempt is allowed now: ${third.stdout}${third.stderr}`);
    const addedThird = w.calls().slice(before + 2);
    assert.deepEqual(addedThird.map((call) => `${call.method} ${call.path.replace(/ses_\w+/, "ses_X")}`), ["POST /api/session", "POST /api/session/ses_X/prompt"]);
    const attempts = w.ledger().waves["1"].lenses.V.attempts;
    assert.deepEqual(attempts.map((attempt) => attempt.n), [1, 2, 3]);
    assert.equal(new Set(attempts.map((attempt) => attempt.sessionID)).size, 3, "a child of its own for every fresh attempt");
    assert.equal(new Set(attempts.map((attempt) => attempt.promptID)).size, 3);
    assert.deepEqual(attempts.map((attempt) => attempt.repairOf), [undefined, undefined, undefined], "an attempt that is not repairable is never repaired");
    assert.deepEqual(w.ledger().used, { attempts: 9, createPosts: 9, promptPosts: 9 });
    mark(w.ledger(), 3, "unusable");
    const calls = w.calls().length;
    const fourth = w.start(["--only", "V"]);
    assert.equal(fourth.status, 3);
    assert.match(w.lines(fourth).find((line) => line.lens === "V").error, /attempt/);
    assert.equal(w.calls().length, calls, "no POST for a fourth attempt");
    assert.equal(w.ledger().waves["1"].lenses.V.attempts.length, 3);
  });

  it("gives a failed attempt and an incomplete reply a fresh child each time, up to a third attempt (failed, failed, fresh), and never a repair", () => {
    for (const [what, state, after] of [
      ["a terminal failure", "failed", () => [{ type: "assistant", data: { time: { created: 2, completed: 3 }, content: [], finish: "error", error: { type: "provider.invalid-request", message: "stub failure" } } }, idleRow("failed", { type: "provider.invalid-request", message: "stub failure" })]],
      ["an incomplete reply", "unusable", (entry) => finished(reportFor(entry.obligations), { finish: "length" })],
    ]) {
      const w = waveWorkspace();
      assert.equal(w.start(["--only", "V"]).status, 0);
      const host = hostOf(w, "default");
      for (const n of [1, 2]) {
        host.store(histories(w, { V: { after } }));
        const collected = host.collect(["--only", "V"]);
        assert.equal(collected.status, 3, `${what}, attempt ${n}: ${collected.stdout}${collected.stderr}`);
        assert.equal(byLens(w.lines(collected)).V.state, state, `${what}, attempt ${n}`);
        assert.ok(!w.ledger().waves["1"].lenses.V.attempts[n - 1].repairable, `${what}, attempt ${n}: a reply that is not a complete, successful one is not repairable`);
        const sent = w.calls().length;
        const next = host.start(["--only", "V"]);
        assert.equal(next.status, 0, `${what}, attempt ${n + 1}: ${next.stdout}${next.stderr}`);
        assert.deepEqual(w.calls().slice(sent).map((call) => call.path.replace(/ses_\w+/, "ses_X")), ["/api/session", "/api/session/ses_X/prompt"], `${what}: a create and a prompt for a fresh child`);
      }
      const attempts = w.ledger().waves["1"].lenses.V.attempts;
      assert.deepEqual(attempts.map((attempt) => attempt.n), [1, 2, 3], what);
      assert.equal(new Set(attempts.map((attempt) => attempt.sessionID)).size, 3, what);
    }
  });
});

describe("review-wave start: authorization and order", () => {
  const refusedWith = (w, result, pattern) => {
    assert.equal(result.status, 3, result.stdout + result.stderr);
    assert.match(result.stderr, pattern);
    assert.deepEqual(w.calls(), [], "no POST");
  };

  it("refuses without an operator budget, and ignores a budget written in the run folder or in wave.json", () => {
    const none = waveWorkspace({ budget: null });
    refusedWith(none, none.start(), /budget/);
    writeFileSync(join(none.planFolder, "budget.json"), JSON.stringify({ version: 1, approvals: [{ model: "stub/m#high", rounds: 1, maxAttempts: 99, maxCreatePosts: 99, maxPromptPosts: 99 }] }));
    writeFileSync(join(none.planFolder, "wave.json"), JSON.stringify({ version: 1, mode: "wave", rounds: 1, budget: { maxAttempts: 99, maxCreatePosts: 99, maxPromptPosts: 99 }, used: { attempts: 0, createPosts: 0, promptPosts: 0 }, waves: {} }));
    refusedWith(none, none.start(), /budget/);
  });

  it("refuses a budget approved for another model, another round count or another parent, and one with a ceiling below what the wave needs", () => {
    const approval = { model: "stub/m#high", rounds: 1, maxAttempts: 32, maxCreatePosts: 32, maxPromptPosts: 32 };
    for (const [what, change, pattern] of [
      ["model", { model: "stub/other#high" }, /model/],
      ["rounds", { rounds: 2 }, /rounds/],
      ["parent", { parent: "ses_someone_else" }, /parent/],
      ["attempts", { maxAttempts: 6 }, /attempts/],
      ["create posts", { maxCreatePosts: 6 }, /create/],
      ["prompt posts", { maxPromptPosts: 0 }, /prompt/],
    ]) {
      const w = waveWorkspace({ budget: { version: 1, approvals: [{ ...approval, ...change }] } });
      const result = w.start(["--rounds", "1"]);
      assert.equal(result.status, 3, what);
      assert.match(result.stderr, pattern, what);
      assert.deepEqual(w.calls(), [], what);
      assert.equal(existsSync(join(w.planFolder, "wave.json")), false, `${what}: nothing is recorded for a refused wave`);
    }
  });

  it("takes the round count only from --rounds on the first start, and refuses a later start that changes it", () => {
    const w = waveWorkspace();
    assert.equal(w.start(["--rounds", "1"]).status, 0);
    assert.equal(w.ledger().rounds, 1);
    const changed = w.start(["--rounds", "2"]);
    assert.equal(changed.status, 3);
    assert.match(changed.stderr, /round count/);
  });

  it("refuses a lens that the remaining ceilings cannot pay for before it sends anything, including a same-id retransmission", () => {
    const w = waveWorkspace({ budget: { version: 1, approvals: [{ model: "stub/m#high", rounds: 1, maxAttempts: 32, maxCreatePosts: 7, maxPromptPosts: 32 }] } });
    assert.equal(w.start([], { env: { FAKE_REFUSE_CREATE: "P2" } }).status, 3);
    assert.equal(w.calls().length, 13, "six lenses started, P2 refused: 7 creates and 6 prompts");
    const result = w.start(["--only", "P2"]);
    assert.equal(result.status, 3);
    assert.match(result.stderr, /create/);
    assert.equal(w.calls().length, 13, "the retransmission was refused: the create ceiling is spent");
  });

  it("refuses when another start holds the wave guard, with no POST", () => {
    const w = waveWorkspace();
    mkdirSync(join(w.planFolder, "wave.lock"));
    writeFileSync(join(w.planFolder, "wave.lock", "owner"), String(process.pid));
    refusedWith(w, w.start(), /guard|lock/);
  });

  it("refuses a missing parent, a missing model and a missing checkout before any POST", () => {
    const w = waveWorkspace();
    refusedWith(w, w.start([], { env: { OPENCODE_SESSION_ID: "" } }), /parent/);
    const noModel = waveWorkspace();
    const result = spawnSync(process.execPath, [WAVE_SCRIPT, "start", noModel.planFolder, "--round", "1", "--snapshot", noModel.snapshot, "--checkout", "/x", "--rounds", "1", "--opencode", join(noModel.dir, "fake-opencode.mjs")], { encoding: "utf8", env: { ...process.env, OPENCODE_SESSION_ID: "ses_parent", FAKE_LOG: join(noModel.dir, "calls.jsonl"), APANA_WAVE_BUDGET_FILE: noModel.budgetFile } });
    assert.equal(result.status, 3);
    assert.match(result.stderr, /model/);
    assert.deepEqual(noModel.calls(), []);
    const noCheckout = waveWorkspace();
    const usage = spawnSync(process.execPath, [WAVE_SCRIPT, "start", noCheckout.planFolder, "--round", "1", "--snapshot", noCheckout.snapshot, "--model", "stub/m#high", "--rounds", "1"], { encoding: "utf8", env: process.env });
    assert.equal(usage.status, 2);
    assert.match(usage.stderr, /usage: review-wave\.mjs start/);
  });

  it("refuses a brief longer than the transport allows before the first POST", () => {
    const w = waveWorkspace();
    refusedWith(w, w.start([], { env: { APANA_WAVE_MAX_BRIEF_BYTES: "2000" } }), /longer than/);
  });

  it("starts round 1 first: round 2 needs a committed round 1, and no round passes the configured maximum count", () => {
    const w = waveWorkspace({ budget: { version: 1, approvals: [{ model: "stub/m#high", rounds: 2, maxAttempts: 32, maxCreatePosts: 32, maxPromptPosts: 32 }] } });
    refusedWith(w, w.start([], { round: 2 }), /round 1/);
    assert.equal(w.start(["--rounds", "0"]).status, 2);
    assert.equal(w.start(["--rounds", "2"]).status, 0);
    const before = w.calls().length;
    assert.match(w.calls()[1].body.text, /Review round: 1 of 2 \(max\)\.\n/);
    const second = w.start(["--rounds", "2"], { round: 2 });
    assert.equal(second.status, 3);
    assert.match(second.stderr, /not committed/);
    const third = w.start(["--rounds", "2"], { round: 3 });
    assert.equal(third.status, 3);
    assert.equal(w.calls().length, before, "no POST for a refused round");
  });

  it("refuses a second start of the same round on another snapshot", () => {
    const w = waveWorkspace();
    assert.equal(w.start(["--rounds", "1"]).status, 0);
    const before = w.calls().length;
    writeFileSync(join(w.snapshot, "plan.md"), `${w.plan}\nextra\n`);
    const result = w.start();
    assert.equal(result.status, 3);
    assert.match(result.stderr, /snapshot/);
    assert.equal(w.calls().length, before);
  });
});

// ---- collect: the reports, read back from the stored histories ----

// The tables and columns that the installed OpenCode (v2.5.1) was observed to write: a promoted prompt is a `user` row, an admitted one a `session_inbox` row,
// an assistant row keeps its text in `session_part` (and may keep a tail inline), a finished run ends with an `idle` row that carries the outcome.
const BUILD_WAVE = `
import json, sqlite3, sys
spec = json.load(open(sys.argv[2]))
c = sqlite3.connect(sys.argv[1])
c.executescript("""
create table session_v2 (id text primary key, parent_id text, directory text not null, model text);
create table session_message (id text primary key, session_id text not null, type text not null, seq integer not null, time_created integer not null, data text not null);
create table session_part (message_id text not null, session_id text not null, ordinal integer not null, type text not null, time_created integer not null, data text not null, primary key (message_id, ordinal));
create table session_inbox (id text primary key, session_id text not null, type text not null, payload text not null, delivery text not null, wake_on_restart integer default 0 not null, enqueued_seq integer not null, time_created integer not null);
""")
for s in spec:
    c.execute("insert into session_v2 values (?,?,?,?)", (s["id"], s["parent"], s["directory"], json.dumps(s["model"]) if s.get("model") else None))
    for seq, m in enumerate(s["messages"], 1):
        mid = m.get("id") or "%s-m%d" % (s["id"], seq)
        c.execute("insert into session_message values (?,?,?,?,?,?)", (mid, s["id"], m["type"], seq, seq, json.dumps(m["data"])))
        for i, part in enumerate(m.get("parts") or []):
            c.execute("insert into session_part values (?,?,?,?,?,?)", (mid, s["id"], i, part["type"], seq, json.dumps(part)))
    for n, row in enumerate(s.get("inbox") or [], 1):
        c.execute("insert into session_inbox values (?,?,?,?,?,?,?,?)", (row["id"], s["id"], "user", json.dumps({"text": row["text"]}), "steer", 0, n, n))
c.commit()
`;
const promptRow = (id, text) => ({ id, type: "user", data: { time: { created: 1 }, text } });
const textPart = (text, phase) => ({ type: "text", text, ...(phase ? { native: { itemId: "i", phase } } : {}) });
const replyRow = (parts, { finish = "stop", error, completed = 3, inline = [] } = {}) => ({ type: "assistant", data: { time: { created: 2, ...(completed === null ? {} : { completed }) }, agent: "general", content: inline, finish, ...(error ? { error } : {}) }, parts });
const idleRow = (outcome = "succeeded", error) => ({ type: "idle", data: { time: { created: 4 }, outcome, ...(error ? { error } : {}) } });
const finished = (text, options) => [replyRow([textPart(text)], options), idleRow()];
/** `raw[id]` replaces the whole verdict line of an obligation, with its default ` - plan.md:1` suffix, and may hold several lines. */
const reportFor = (obligations, { verdicts = {}, edits = "None", questions = "None.", raw = {} } = {}) => [
  "## Review report",
  ...obligations.map((id) => raw[id] ?? `- ${id}: ${verdicts[id] ?? "holds"} - plan.md:1`),
  "- flag O: a request that this lens does not own",
  "",
  "## Proposed plan edits",
  edits,
  "",
  "## Questions for the owner",
  questions,
  "",
].join("\n");

/**
 * The sessions of the children that `start` made in `round`, as the database would hold them: `scripts[lens]` = { before, after, prompt, promptType, unpromoted, neither, absent, parent, directory, model, inbox }.
 * The prompt row is the latest attempt's: the last text that was sent to its child (a repair prompt, when the latest attempt is one); `before` holds what the child stored before it.
 * `directory` and `model` replace what the child row says (`model: null` leaves it out); `inbox` adds rows that wait, whatever their id.
 */
function histories(w, scripts = {}, round = 1) {
  const prompts = new Map(w.calls().filter((call) => /\/prompt$/.test(call.path)).map((call) => [/ses_\w+/.exec(call.path)[0], call.body]));
  const sessions = [];
  for (const [lens, entry] of Object.entries(w.ledger().waves[String(round)].lenses)) {
    const attempt = entry.attempts.at(-1);
    const script = scripts[lens] ?? {};
    if (script.absent) continue;
    const text = script.prompt ?? prompts.get(attempt.sessionID).text;
    const after = typeof script.after === "function" ? script.after(entry) : script.after ?? finished(reportFor(entry.obligations));
    sessions.push({ id: attempt.sessionID, parent: script.parent ?? "ses_parent", directory: script.directory ?? "/x", model: "model" in script ? script.model : { providerID: "stub", id: "m", variant: "high" }, messages: [...(script.before ?? []), ...(script.unpromoted || script.neither ? [] : [{ ...promptRow(attempt.promptID, text), ...(script.promptType ? { type: script.promptType } : {}) }]), ...after], inbox: [...(script.unpromoted ? [{ id: attempt.promptID, text }] : []), ...(script.inbox ?? [])] });
  }
  return sessions;
}

function database(w, sessions) {
  const db = join(w.dir, "opencode.db");
  rmSync(db, { force: true });
  writeFileSync(join(w.dir, "histories.json"), JSON.stringify(sessions));
  writeFileSync(join(w.dir, "build-wave.py"), BUILD_WAVE);
  const built = spawnSync("python3", ["-I", join(w.dir, "build-wave.py"), db, join(w.dir, "histories.json")], { encoding: "utf8" });
  assert.equal(built.status, 0, built.stderr);
  return db;
}

const collectOf = (w, db, args = [], { round = 1, snapshot = w.snapshot, env } = {}) => spawnSync(process.execPath, [WAVE_SCRIPT, "collect", w.planFolder, "--round", String(round), "--snapshot", snapshot, ...(db ? ["--db", db] : []), ...args], { encoding: "utf8", ...(env ? { env: { ...process.env, ...env } } : {}) });
const byLens = (lines) => Object.fromEntries(lines.filter((line) => line.lens).map((line) => [line.lens, line]));
const summaryOf = (lines) => lines.find((line) => line.summary);

// The route: the operator's evidence (`APANA_WAVE_ROUTE_FILE`) names the server and the database that server opened.
const SERVER = "http://127.0.0.1:41234";
function routeOf(w, { server = SERVER, parent = "ses_parent", directory = "/x", file } = {}) {
  const db = database(w, [{ id: parent, parent: null, directory, model: { providerID: "openai", id: "gpt", variant: "xhigh" }, messages: [] }]);
  const evidence = join(w.dir, "route.json");
  writeFileSync(evidence, JSON.stringify(file ?? { version: 1, server, db }));
  return { evidence, db, env: { APANA_WAVE_ROUTE_FILE: evidence } };
}

describe("review-wave start: the route of the wave", () => {
  it("sends every POST to the server of the route evidence only when the database of that route holds the parent, and records the route", () => {
    const w = waveWorkspace();
    const route = routeOf(w);
    const result = w.start([], { env: route.env });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(w.calls().length, 15);
    assert.deepEqual(w.calls()[0], { method: "GET", path: "/api/session/ses_parent", server: SERVER }, "the server is asked for the parent once, before the first POST");
    assert.equal(w.calls().filter((call) => call.method === "POST").length, 14);
    assert.equal(w.calls().every((call) => call.server === SERVER), true);
    assert.deepEqual(w.ledger().route, { server: SERVER, db: route.db });
  });

  it("refuses a server that does not hold the parent of the database it is paired with, or holds it in another directory, before any POST, and records nothing", () => {
    for (const [what, env, pattern] of [
      ["a server that does not know the parent", { FAKE_NO_PARENT: "1" }, /the server http:\/\/127\.0\.0\.1:41234 does not hold the parent session ses_parent/],
      ["a server that holds the parent in another directory", { FAKE_PARENT_DIRECTORY: "/elsewhere" }, /the server http:\/\/127\.0\.0\.1:41234 runs the parent session ses_parent in \/elsewhere, not in the checkout/],
    ]) {
      const w = waveWorkspace();
      const result = w.start([], { env: { ...routeOf(w).env, ...env } });
      assert.equal(result.status, 3, what);
      assert.match(result.stderr, pattern, what);
      assert.deepEqual(w.calls().map((call) => call.method), ["GET"], `${what}: the one read is all that was sent`);
      assert.equal(existsSync(join(w.planFolder, "wave.json")), false, `${what}: nothing is recorded`);
    }
  });

  it("refuses a server and database that are not the same host, a parent in another directory and bad evidence before any POST, and records nothing", () => {
    const cases = [
      ["a database without the parent", (w) => routeOf(w, { parent: "ses_someone_else" }).env, /does not hold the parent session ses_parent/],
      ["a parent in another directory", (w) => routeOf(w, { directory: "/elsewhere" }).env, /not in the checkout/],
      ["a server that is not on this machine", (w) => routeOf(w, { server: "http://203.0.113.5:4096" }).env, /must be/],
      ["a server given with credentials in it", (w) => routeOf(w, { server: "http://user:pass@127.0.0.1:4096" }).env, /must be/],
      ["no database", (w) => ({ APANA_WAVE_ROUTE_FILE: routeOf(w, { file: { version: 1, server: SERVER, db: join(w.dir, "absent.db") } }).evidence }), /does not exist/],
      ["a relative database path", (w) => ({ APANA_WAVE_ROUTE_FILE: routeOf(w, { file: { version: 1, server: SERVER, db: "opencode.db" } }).evidence }), /must be/],
      ["another version", (w) => ({ APANA_WAVE_ROUTE_FILE: routeOf(w, { file: { version: 2, server: SERVER, db: "/x" } }).evidence }), /must be/],
      ["an unreadable file", (w) => ({ APANA_WAVE_ROUTE_FILE: join(w.dir, "no-such-route.json") }), /cannot be read/],
    ];
    for (const [what, make, pattern] of cases) {
      const w = waveWorkspace();
      const result = w.start([], { env: make(w) });
      assert.equal(result.status, 3, what);
      assert.match(result.stderr, pattern, what);
      assert.deepEqual(w.calls(), [], what);
      assert.equal(existsSync(join(w.planFolder, "wave.json")), false, `${what}: nothing is recorded`);
    }
  });

  it("refuses a later start on another route than the run began on, and a start on the default route of a run that began on a server", () => {
    const w = waveWorkspace();
    const route = routeOf(w);
    assert.equal(w.start(["--only", "P1"], { env: route.env }).status, 0);
    const sent = w.calls().length;
    const other = join(w.dir, "other-route.json");
    writeFileSync(other, JSON.stringify({ version: 1, server: "http://127.0.0.1:41235", db: route.db }));
    const changed = w.start([], { env: { APANA_WAVE_ROUTE_FILE: other } });
    assert.equal(changed.status, 3);
    assert.match(changed.stderr, /was started on the server http:\/\/127\.0\.0\.1:41234/);
    const none = w.start([]);
    assert.equal(none.status, 3);
    assert.match(none.stderr, /not on the host's default route/);
    assert.equal(w.calls().length, sent);
  });

  it("collects from the database of the route, and refuses another --db, another route and an evidence file that is gone", () => {
    const w = waveWorkspace();
    const route = routeOf(w);
    assert.equal(w.start([], { env: route.env }).status, 0);
    const parentRow = { id: "ses_parent", parent: null, directory: "/x", model: null, messages: [] };
    database(w, [parentRow, ...histories(w)]);
    const run = (args, env = route.env) => spawnSync(process.execPath, [WAVE_SCRIPT, "collect", w.planFolder, "--round", "1", "--snapshot", w.snapshot, ...args], { encoding: "utf8", env: { ...process.env, ...env } });
    const other = join(w.dir, "copy.db");
    copyFileSync(route.db, other);
    const wrong = run(["--db", other]);
    assert.equal(wrong.status, 3);
    assert.match(wrong.stderr, /is not the database of the route/);
    const fine = run([]);
    assert.equal(fine.status, 0, fine.stderr);
    assert.equal(summaryOf(fine.stdout.trim().split("\n").map((line) => JSON.parse(line))).complete, true);
    const moved = run([], { APANA_WAVE_ROUTE_FILE: "" });
    assert.equal(moved.status, 3);
    assert.match(moved.stderr, /was started on the server/);
  });

  it("makes no HTTP request for a start that sends nothing: an accepted replay, and a start that the operator's budget cannot pay for, and records nothing for the second", () => {
    const w = waveWorkspace();
    const route = routeOf(w);
    assert.equal(w.start([], { env: route.env }).status, 0);
    const sent = w.calls().length;
    const again = w.start([], { env: route.env });
    assert.equal(again.status, 0, again.stdout + again.stderr);
    assert.equal(w.calls().length, sent, "an accepted replay does not read the parent from the server");

    const poor = waveWorkspace({ budget: { version: 1, approvals: [{ model: "stub/m#high", rounds: 1, maxAttempts: 32, maxCreatePosts: 6, maxPromptPosts: 32 }] } });
    const refused = poor.start([], { env: routeOf(poor).env });
    assert.equal(refused.status, 3);
    assert.match(refused.stderr, /create/);
    assert.deepEqual(poor.calls(), [], "an over-budget start sends no request at all, not even the read of the parent");
    assert.equal(existsSync(join(poor.planFolder, "wave.json")), false);
  });

  it("makes no GET and no POST for a lens whose ordinary create or prompt was definitively refused twice while the ceilings have room, and changes no counter", () => {
    for (const [operation, env] of [["create", { FAKE_REFUSE_CREATE: "P2" }], ["prompt", { FAKE_REFUSE_PROMPT: "P2" }]]) {
      const w = waveWorkspace();
      const route = routeOf(w);
      assert.equal(w.start([], { env: { ...route.env, ...env } }).status, 3, operation);
      assert.equal(w.start(["--only", "P2"], { env: { ...route.env, ...env } }).status, 3, operation);
      const attempt = w.ledger().waves["1"].lenses.P2.attempts[0];
      assert.deepEqual([attempt[operation], attempt[`${operation}Sends`]], ["failed", 2], `${operation}: refused on both permitted sends`);
      const ledger = w.ledger();
      const sent = w.calls().length;
      const third = w.start(["--only", "P2"], { env: route.env });
      assert.equal(third.status, 3, operation);
      assert.match(third.stdout + third.stderr, new RegExp(`the ${operation} of this attempt was already sent 2 times`), operation);
      assert.equal(w.calls().length, sent, `${operation}: no GET and no POST`);
      assert.deepEqual(w.ledger(), ledger, `${operation}: no counter changes`);
    }
  });

  it("reads once and counts only the lenses that can still send: with one lens exhausted and one not, one GET, one create and one prompt, and a budget that has room for just that one", () => {
    const w = waveWorkspace();
    const route = routeOf(w);
    assert.equal(w.start([], { env: { ...route.env, FAKE_REFUSE_CREATE: "P2,P3" } }).status, 3);
    assert.equal(w.start(["--only", "P2"], { env: { ...route.env, FAKE_REFUSE_CREATE: "P2" } }).status, 3);
    assert.deepEqual([w.ledger().waves["1"].lenses.P2.attempts[0].createSends, w.ledger().waves["1"].lenses.P3.attempts[0].createSends], [2, 1]);
    const spent = w.ledger().used.createPosts;
    writeFileSync(w.budgetFile, JSON.stringify({ version: 1, approvals: [{ model: "stub/m#high", rounds: 1, maxAttempts: 32, maxCreatePosts: spent + 1, maxPromptPosts: 32 }] }));
    const sent = w.calls().length;
    const result = w.start([], { env: route.env });
    assert.equal(result.status, 3, "P2 stays blocked");
    const added = w.calls().slice(sent);
    assert.deepEqual(added.map((call) => `${call.method} ${call.path.replace(/ses_\w+/, "ses_X")}`), ["GET /api/session/ses_X", "POST /api/session", "POST /api/session/ses_X/prompt"], "one read of the parent, then the one lens that can send");
    assert.equal(added[0].path, "/api/session/ses_parent");
    assert.equal(added[1].body.id, w.ledger().waves["1"].lenses.P3.attempts[0].sessionID);
    const lines = w.lines(result);
    assert.equal(lines.find((line) => line.lens === "P3").ok, true);
    assert.match(lines.find((line) => line.lens === "P2").error, /already sent 2 times/);
    assert.equal(w.ledger().used.createPosts, spent + 1);
  });
});

describe("review-wave collect: reading the reports", () => {
  it("stores each usable report byte for byte under reports/<lens>.md, keeps every candidate under its attempt, and prints one line per lens and a summary", () => {
    const w = waveWorkspace();
    assert.equal(w.start().status, 0);
    const calls = w.calls().length;
    const db = database(w, histories(w));
    const result = collectOf(w, db);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const lines = w.lines(result);
    assert.equal(lines.length, LENS_IDS.length + 1);
    assert.deepEqual(lines.slice(0, -1).map((line) => [line.lens, line.state, line.ok]), LENS_IDS.map((id) => [id, "accepted", true]));
    assert.deepEqual(summaryOf(lines).accepted, LENS_IDS);
    assert.equal(summaryOf(lines).complete, true);
    for (const id of LENS_IDS) {
      const expected = reportFor(w.ledger().waves["1"].lenses[id].obligations);
      assert.equal(readFileSync(join(w.snapshot, "reports", `${id}.md`), "utf8"), expected);
      assert.equal(readFileSync(join(w.snapshot, "reports", "attempts", `${id}-1.md`), "utf8"), expected);
      const attempt = w.ledger().waves["1"].lenses[id].attempts[0];
      assert.equal(attempt.outcome, "accepted");
      assert.equal(attempt.reportSha256, sha256(expected));
    }
    assert.equal(w.calls().length, calls, "collect sends nothing to the server");
  });

  it("reads a verified report from its file and the database again only for a report that no longer matches its digest", () => {
    const w = waveWorkspace();
    w.start();
    const db = database(w, histories(w));
    assert.equal(collectOf(w, db).status, 0);
    rmSync(db);
    const cached = collectOf(w, db);
    assert.equal(cached.status, 0, cached.stdout + cached.stderr);
    assert.ok(w.lines(cached).filter((line) => line.lens).every((line) => line.cached === true));
    writeFileSync(join(w.snapshot, "reports", "V.md"), "changed");
    const broken = collectOf(w, db);
    assert.equal(broken.status, 3, "a changed report needs the database again");
    assert.match(broken.stderr, /cannot read the OpenCode history/);
    const again = collectOf(w, database(w, histories(w)));
    assert.equal(again.status, 0, again.stderr);
    assert.equal(readFileSync(join(w.snapshot, "reports", "V.md"), "utf8"), reportFor(w.ledger().waves["1"].lenses.V.obligations));
  });

  it("joins every final text part, stored ones and the inline tail, and leaves out the parts marked commentary", () => {
    const w = waveWorkspace();
    w.start();
    const whole = reportFor(w.ledger().waves["1"].lenses.P1.obligations);
    const cut = whole.indexOf("## Proposed plan edits");
    const after = [replyRow([textPart("thinking aloud: not part of the report", "commentary"), textPart(whole.slice(0, cut), "final_answer")], { inline: [textPart(whole.slice(cut))] }), idleRow()];
    const result = collectOf(w, database(w, histories(w, { P1: { after } })));
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(readFileSync(join(w.snapshot, "reports", "P1.md"), "utf8"), whole);
  });

  it("exits 4 and names the lenses with no terminal event, a prompt still waiting in the inbox, or no trace of the child, and changes none of them", () => {
    const w = waveWorkspace();
    w.start();
    const running = [replyRow([textPart("half a repor")], { finish: "tool-calls" })];
    const result = collectOf(w, database(w, histories(w, { P1: { after: running }, P2: { unpromoted: true, after: [] }, P3: { absent: true } })));
    assert.equal(result.status, 4, result.stdout + result.stderr);
    const lines = w.lines(result);
    assert.deepEqual([summaryOf(lines).pending, summaryOf(lines).uncertain, summaryOf(lines).complete], [["P1", "P2"], ["P3"], false]);
    assert.deepEqual(summaryOf(lines).accepted, ["P4", "V", "N", "O"], "the others are still stored");
    const ledger = w.ledger().waves["1"].lenses;
    for (const id of ["P1", "P3"]) assert.equal(ledger[id].attempts[0].outcome, undefined);
    const before = w.calls().length;
    const second = w.start();
    assert.equal(second.status, 0, "the admitted prompts are replayed, none is sent again");
    assert.equal(w.calls().length, before);
  });

  it("keeps a child whose prompt is neither in the inbox nor promoted as uncertain, not as failed, and exits 4", () => {
    const w = waveWorkspace();
    w.start();
    const result = collectOf(w, database(w, histories(w, { P2: { neither: true, after: [] } })));
    assert.equal(result.status, 4, result.stdout + result.stderr);
    const lines = w.lines(result);
    assert.equal(byLens(lines).P2.state, "uncertain");
    assert.match(byLens(lines).P2.reason, /neither waiting in the inbox nor promoted/);
    assert.deepEqual([summaryOf(lines).uncertain, summaryOf(lines).failed, summaryOf(lines).complete], [["P2"], [], false]);
    assert.equal(w.ledger().waves["1"].lenses.P2.attempts[0].outcome, undefined);
  });

  it("binds the result to the recorded prompt: an earlier idle, a later steering message and a second run are never taken for its answer", () => {
    const w = waveWorkspace();
    w.start();
    const good = (entry) => finished(reportFor(entry.obligations));
    const other = promptRow("msg_other", "something else");
    const scripts = {
      P1: { before: [other, ...finished("an earlier answer")], after: [] },
      P2: { after: (entry) => [...good(entry), promptRow("msg_steer", "also do this"), ...good(entry)] },
      P3: { after: (entry) => [...good(entry), ...good(entry)] },
    };
    const result = collectOf(w, database(w, histories(w, scripts)));
    assert.equal(result.status, 4, "P1 has no terminal event after its own prompt");
    const lines = byLens(w.lines(result));
    assert.equal(lines.P1.state, "pending");
    assert.equal(lines.P2.state, "unusable");
    assert.match(lines.P2.reason, /another user message/);
    assert.equal(lines.P3.state, "unusable");
    assert.match(lines.P3.reason, /terminal event/);
    assert.equal(w.ledger().waves["1"].lenses.P2.attempts[0].outcome, "unusable");
  });

  it("tells a failed terminal event, an incomplete reply and an invalid report apart, keeps the text of each, and allows one fresh attempt for it", () => {
    const w = waveWorkspace();
    w.start();
    const obligations = (id) => w.ledger().waves["1"].lenses[id].obligations;
    const complete = (id, options) => reportFor(obligations(id), options);
    const withoutSection = complete("P4").replace("## Questions for the owner\nNone.\n", "");
    const scripts = {
      P1: { after: [{ type: "assistant", data: { time: { created: 2, completed: 3 }, content: [], finish: "error", error: { type: "provider.invalid-request", message: "stub failure" } } }, idleRow("failed", { type: "provider.invalid-request", message: "stub failure" })] },
      P2: { after: [replyRow([textPart("REPLY cut off mid sentence and the three headings are all there")], { finish: "length" }), idleRow("failed", { type: "output-limit", message: "still truncated" })] },
      P3: { after: finished(complete("P3"), { finish: "length" }) },
      P4: { after: finished(withoutSection) },
      V: { after: (entry) => finished(reportFor(entry.obligations).replace(/^- C:end-to-end: .*\n/m, "")) },
      N: { after: finished(complete("N", { verdicts: { "C:requests": "edit e9" } })) },
      O: { after: finished(complete("O", { verdicts: { "C:order": "blocked" } })) },
    };
    const result = collectOf(w, database(w, histories(w, scripts)));
    assert.equal(result.status, 3, result.stdout + result.stderr);
    const lines = byLens(w.lines(result));
    assert.deepEqual(LENS_IDS.map((id) => lines[id].state), ["failed", "failed", "unusable", "unusable", "unusable", "unusable", "unusable"]);
    assert.match(lines.P1.reason, /stub failure/);
    assert.match(lines.P3.reason, /incomplete \(finish: length\)/);
    assert.match(lines.P4.reason, /Questions for the owner/);
    assert.match(lines.V.reason, /no verdict line for C:end-to-end/);
    assert.match(lines.N.reason, /names the edit e9/);
    assert.match(lines.O.reason, /holds no question/);
    assert.equal(existsSync(join(w.snapshot, "reports", "P1-1.md")), false);
    assert.equal(readFileSync(join(w.snapshot, "reports", "attempts", "P3-1.md"), "utf8"), complete("P3"), "the exact text of an unusable reply is kept");
    assert.equal(readFileSync(join(w.snapshot, "reports", "attempts", "P2-1.md"), "utf8"), "REPLY cut off mid sentence and the three headings are all there");
    assert.equal(existsSync(join(w.snapshot, "reports", "P3.md")), false, "an unusable report is not indexed as a report");
    const before = w.calls().length;
    const fresh = w.start(["--only", "P3"]);
    assert.equal(fresh.status, 0, fresh.stderr);
    assert.equal(w.calls().length, before + 2);
    assert.equal(w.ledger().waves["1"].lenses.P3.attempts.length, 2);
    assert.equal(readFileSync(join(w.snapshot, "reports", "attempts", "P3-1.md"), "utf8"), complete("P3"), "the first attempt's evidence stays");
  });

  it("says how to write --model when the server cannot route the model, and keeps the server's own words and the failed state", () => {
    const w = waveWorkspace();
    w.start();
    const unroutable = { type: "provider.no-route", message: "Model unavailable: claude-agent/claude-agent/haiku" };
    const result = collectOf(w, database(w, histories(w, { P1: { after: [idleRow("failed", unroutable)] }, P2: { after: [idleRow("failed", { type: "provider.invalid-request", message: "stub failure" })] } })));
    assert.equal(result.status, 3, result.stdout + result.stderr);
    const lines = byLens(w.lines(result));
    assert.equal(lines.P1.state, "failed");
    assert.match(lines.P1.reason, /^the child ended failed: Model unavailable: claude-agent\/claude-agent\/haiku /);
    assert.match(lines.P1.reason, /--model is <providerID>\/<id>\[#variant\] with the providerID and id fields of GET \/api\/model/);
    assert.match(lines.P1.reason, /nvidia\/nemotron/);
    assert.match(lines.P1.reason, /model of a run cannot change/);
    assert.equal(lines.P2.reason, "the child ended failed: stub failure", "another error type gets no hint");
  });

  it("keeps a valid prerequisite blocker as a blocked obligation with its owner question, together with the edits of the same report", () => {
    const w = waveWorkspace();
    w.start();
    const edits = block([edit("e1", "alpha one", "alpha 1")]);
    const text = reportFor(w.ledger().waves["1"].lenses.P1.obligations, { verdicts: { "A:P1": "blocked", "B:P1": "edit e1" }, edits, questions: "Which API does Phase 1 call?" });
    const result = collectOf(w, database(w, histories(w, { P1: { after: finished(text) } })));
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const lines = w.lines(result);
    const p1 = byLens(lines).P1;
    assert.deepEqual([p1.state, p1.blocked, p1.questions, p1.edits], ["accepted", ["A:P1"], "Which API does Phase 1 call?", 1]);
    assert.deepEqual(summaryOf(lines).blocked, [{ lens: "P1", obligations: ["A:P1"] }]);
    assert.equal(w.ledger().waves["1"].lenses.P1.attempts[0].outcome, "accepted");
  });

  it("refuses a stored prompt that is not the reserved brief, an admitted prompt with another text, a prompt stored as a synthetic message and a child of another parent, and never retries any", () => {
    const w = waveWorkspace();
    w.start();
    const result = collectOf(w, database(w, histories(w, { P1: { prompt: "another text" }, P2: { parent: "ses_other" }, P3: { unpromoted: true, prompt: "another text", after: [] }, P4: { promptType: "synthetic" } })));
    assert.equal(result.status, 3, result.stdout + result.stderr);
    const lines = byLens(w.lines(result));
    assert.deepEqual([lines.P1.state, lines.P2.state, lines.P3.state, lines.P4.state], ["mismatch", "mismatch", "mismatch", "mismatch"]);
    assert.equal(w.ledger().waves["1"].lenses.P1.attempts[0].prompt, "mismatch");
    const before = w.calls().length;
    const second = w.start(["--only", "P1"]);
    assert.equal(second.status, 3);
    assert.equal(w.calls().length, before);
  });

  it("reconciles a prompt whose receipt was lost from the promoted message, and start never sends it again", () => {
    const w = waveWorkspace();
    const first = w.start([], { env: { FAKE_DIE_PROMPT: "P2" } });
    assert.equal(first.status, 3);
    assert.equal(w.ledger().waves["1"].lenses.P2.attempts[0].prompt, "uncertain");
    const result = collectOf(w, database(w, histories(w)));
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const attempt = w.ledger().waves["1"].lenses.P2.attempts[0];
    assert.deepEqual([attempt.prompt, attempt.outcome, attempt.reconciled], ["ok", "accepted", true]);
    const before = w.calls().length;
    assert.equal(w.start().status, 0);
    assert.equal(w.calls().length, before, "nothing is sent again");
  });

  it("refuses an unreadable database, another snapshot and a folder without a wave run, and changes nothing", () => {
    const w = waveWorkspace();
    w.start();
    const ledger = readFileSync(join(w.planFolder, "wave.json"), "utf8");
    const missing = collectOf(w, join(w.dir, "absent.db"));
    assert.equal(missing.status, 3);
    assert.match(missing.stderr, /cannot read the OpenCode history: no OpenCode database/);
    const other = join(w.dir, "other-snapshot");
    mkdirSync(other);
    writeFileSync(join(other, "plan.md"), "# another plan\n");
    const wrong = spawnSync(process.execPath, [WAVE_SCRIPT, "collect", w.planFolder, "--round", "1", "--snapshot", other, "--db", database(w, histories(w))], { encoding: "utf8" });
    assert.equal(wrong.status, 3);
    assert.match(wrong.stderr, /not the snapshot that round 1 reviewed/);
    assert.equal(readFileSync(join(w.planFolder, "wave.json"), "utf8"), ledger);
    const empty = waveWorkspace();
    const none = collectOf(empty, null);
    assert.equal(none.status, 3);
    assert.match(none.stderr, /has no wave run/);
    const usage = spawnSync(process.execPath, [WAVE_SCRIPT, "collect", w.planFolder, "--snapshot", w.snapshot], { encoding: "utf8" });
    assert.equal(usage.status, 2);
    assert.match(usage.stderr, /--round is required/);
  });

  it("collects one lens with --only and reports a lens that was never sent as not started", () => {
    const w = waveWorkspace();
    w.start(["--only", "P1"]);
    const db = database(w, histories(w));
    const one = collectOf(w, db, ["--only", "P1"]);
    assert.equal(one.status, 0, one.stdout + one.stderr);
    assert.deepEqual(summaryOf(w.lines(one)).accepted, ["P1"]);
    assert.equal(summaryOf(w.lines(one)).complete, false, "the other lenses of the round were never started");
    const all = collectOf(w, db);
    assert.equal(all.status, 3);
    assert.deepEqual(summaryOf(w.lines(all)).notStarted, LENS_IDS.filter((id) => id !== "P1"));
  });

  it("accepts a report whose verdict line carries an em dash, paired bold or a full stop after the last edit id, and stores the reply byte for byte", () => {
    const variants = {
      "an em dash after holds": { raw: { "B:P1": "- B:P1: holds — plan.md:1" } },
      "an em dash after an edit list": { raw: { "A:P1": "- A:P1: edit e1 — plan.md:1" }, edits: true },
      "bold around the whole line": { raw: { "A:P1": "- **A:P1: edit e1**" }, edits: true },
      "bold that closes after the full stop of holds": { raw: { "B:P1": "- **B:P1: holds.** prose" } },
      "a full stop after the last edit id, then Evidence:": { raw: { "A:P1": "- A:P1: edit e1. Evidence: plan.md:1" }, edits: true },
      "a full stop after the last edit id, then The plan": { raw: { "A:P1": "- A:P1: edit e1. The plan needs it." }, edits: true },
      "a full stop after the last edit id, then Most of": { raw: { "A:P1": "- A:P1: edit e1. Most of Phase 1 holds, but one claim does not:" }, edits: true },
    };
    for (const [what, { raw, edits }] of Object.entries(variants)) {
      const w = waveWorkspace({ plan: markedPlan() });
      assert.equal(w.start().status, 0);
      const reply = reportFor(w.ledger().waves["1"].lenses.P1.obligations, { raw, edits: edits ? block([edit("e1", "marker-1", "marker-1 changed")]) : "None" });
      assert.ok(Object.values(raw).every((line) => reply.includes(`\n${line}\n`)), `${what}: the reply holds the raw line`);
      const result = collectOf(w, database(w, histories(w, { P1: { after: finished(reply) } })));
      assert.equal(result.status, 0, `${what}: ${result.stdout}${result.stderr}`);
      const line = byLens(w.lines(result)).P1;
      assert.deepEqual([line.state, line.ok], ["accepted", true], what);
      assert.equal(readFileSync(join(w.snapshot, "reports", "P1.md"), "utf8"), reply, what);
      const attempt = w.ledger().waves["1"].lenses.P1.attempts[0];
      assert.deepEqual([attempt.outcome, attempt.reportSha256, attempt.blocked], ["accepted", sha256(reply), []], what);
    }
  });
});

describe("review-wave collect: checkReport", () => {
  const ids = ["A:P1", "B:P1"];
  const ok = (text) => checkReport(text, ids);
  it("reads a verdict whose id holds colons, ignores a flag line, and returns the verdicts, blocked ids and questions", () => {
    const checked = ok(reportFor(ids, { verdicts: { "B:P1": "blocked" }, questions: "Why?" }));
    assert.deepEqual([checked.verdicts, checked.blocked, checked.questions], [{ "A:P1": "holds", "B:P1": "blocked" }, ["B:P1"], "Why?"]);
  });
  it("refuses sections out of order, a duplicated section, a heading that only sits inside a code fence, and two verdicts for one id", () => {
    const good = reportFor(ids);
    const [review, edits, questions] = good.split(/(?=^## )/m);
    assert.match(ok(review + questions + edits).reason, /not in the order/);
    assert.match(ok(good + "\n## Review report\nagain\n").reason, /2 "## Review report" sections/);
    assert.match(ok(good.replace("## Questions for the owner", "```\n## Questions for the owner\n```")).reason, /no "## Questions for the owner" section/);
    assert.match(ok(good.replace("- B:P1: holds", "- A:P1: holds")).reason, /two verdict lines/);
  });

  /** A report whose obligation `id` has `line` (the whole raw line) and whose other obligations keep their canonical line; the exact line is asserted before it is parsed. */
  const withLine = (line, { id = "B:P1", obligations = ids, proposed = ["e1", "e2"], questions } = {}) => {
    const text = reportFor(obligations, { raw: { [id]: line }, edits: block(proposed.map((name) => edit(name, `old ${name}`, `new ${name}`))), ...(questions ? { questions } : {}) });
    assert.ok(text.includes(`\n${line}\n`), `the input holds the raw line ${line}`);
    return checkReport(text, obligations);
  };
  const reads = (line, id, verdict, options) => {
    const checked = withLine(line, { id, ...options });
    assert.equal(checked.reason, undefined, line);
    assert.deepEqual(checked.verdicts, { "A:P1": "holds", "B:P1": "holds", ...options?.expect, [id]: verdict }, line);
    assert.deepEqual(checked.blocked, [], line);
    return checked;
  };

  it("reads the verdict-line slips of run 3 with the exact verdict of each obligation: an em dash, bold around the line or the verdict, a full stop after the last edit id", () => {
    const cases = [
      ["an em dash after holds", "B:P1", "- B:P1: holds — plan.md:1", "holds"],
      ["an em dash after an edit list", "A:P1", "- A:P1: edit e1, e2 — plan.md:1", "edit e1, e2"],
      ["bold around the whole line, holds with evidence", "A:P1", "- **A:P1: holds - source**", "holds"],
      ["bold around the whole line, an edit list", "A:P1", "- **A:P1: edit e1, e2**", "edit e1, e2"],
      ["bold around the whole line, an em dash", "B:P1", "- **B:P1: holds — source**", "holds"],
      ["bold that closes after the full stop, then prose", "B:P1", "- **B:P1: holds.** prose", "holds"],
      ["bold that closes after the verdict word, then an evidence separator", "B:P1", "- **B:P1: holds** - source", "holds"],
      ["bold that closes after the last edit id and its full stop, then prose", "A:P1", "- **A:P1: edit e1, e2.** Evidence: plan.md:1", "edit e1, e2"],
      ["a full stop after the last edit id, then Evidence:", "A:P1", "- A:P1: edit e1, e2. Evidence: plan.md:1", "edit e1, e2"],
      ["a full stop after the last edit id, then The plan", "B:P1", "- B:P1: edit e1. The plan needs it.", "edit e1"],
      ["a full stop after the last edit id, then Most of", "A:P1", "- A:P1: edit e1, e2. Most of Phase 1 holds, but three claims do not:", "edit e1, e2"],
      ["a full stop that ends the line", "A:P1", "- A:P1: edit e1, e2.", "edit e1, e2"],
    ];
    for (const [what, id, line, verdict] of cases) {
      reads(line, id, verdict);
      const without = reportFor(ids.filter((other) => other !== id), { edits: block(["e1", "e2"].map((name) => edit(name, `old ${name}`, `new ${name}`))) });
      assert.match(checkReport(without, ids).reason, new RegExp(`^no verdict line for ${id}$`), `${what}: the line removed`);
    }
    const dotted = reads("- A:P1: edit e5. Evidence: source", "A:P1", "edit e5.", { proposed: ["e5."] });
    assert.deepEqual(dotted.edits.map((item) => item.id), ["e5."], "a proposed id that holds the full stop is named as written");
  });

  it("refuses a full stop that names an edit the report does not propose, with the name that the reviewer meant, and keeps an en dash, a colon and a capital refused", () => {
    const unknown = withLine("- A:P1: edit e5. Evidence: source", { id: "A:P1", proposed: ["e4"] });
    assert.match(unknown.reason, /names the edit e5, which the report does not propose/);
    assert.doesNotMatch(unknown.reason, /e5\./);
    for (const line of ["- B:P1: holds – plan.md:1", "- B:P1: holds: plan.md:1", "- B:P1: Holds - plan.md:1", "- B:P1: holds—plan.md:1"]) assert.equal(withLine(line).reason, "no verdict line for B:P1", line);
  });

  it("does not read a closing marker or a full stop that has no opening pair, an opening marker without its closer, or prose after the verdict word", () => {
    for (const line of ["- A:P1: holds** prose", "- A:P1: holds. arbitrary prose", "- A:P1: holds.", "- **A:P1: holds - source", "- **A:P1: holds. prose**", "- **A:P1: holds prose**", "- A:P1: blocked** prose"]) {
      assert.equal(withLine(line, { id: "A:P1" }).reason, "no verdict line for A:P1", line);
    }
    reads("- **A:P1: holds.** prose", "A:P1", "holds");
    assert.match(withLine("- A:P1: edit e1 e9** - source", { id: "A:P1", proposed: ["e1"] }).reason, /names the edit e9\*\*, which/, "an unmatched closing marker is part of the unknown name");
    assert.match(withLine("- **A:P1: edit e1 e9** x", { id: "A:P1", proposed: ["e1"] }).reason, /names the edit e9, which/, "a paired one is syntax, and the name before it is unknown");
    assert.equal(withLine("- A:P1: edit", { id: "A:P1" }).reason, "the verdict of A:P1 is edit without an edit id", "the existing refusal of the canonical line");
    assert.equal(withLine("- **A:P1: edit**", { id: "A:P1" }).reason, "no verdict line for A:P1", "a decorated edit with no names is no verdict form");
  });

  it("counts a canonical line and a decorated line of one obligation as two verdict lines, and a paired decoration as one verdict", () => {
    for (const lines of ["- A:P1: holds - plan.md:1\n- **A:P1: holds - source**", "- **A:P1: holds - source**\n- A:P1: holds - plan.md:1", "- **A:P1: holds - source**\n- A:P1: holds — source", "- **A:P1: holds.** one\n- **A:P1: edit e1** two"]) {
      assert.equal(withLine(lines, { id: "A:P1" }).reason, "the obligation A:P1 has two verdict lines", lines);
    }
    reads("- **A:P1: holds.** one", "A:P1", "holds");
  });

  it("looks for an owned obligation id first, so that an id that holds a colon and a space stays whole under bold", () => {
    const long = "E:P1/fix: holds. detail";
    const blocked = checkReport(reportFor([long], { raw: { [long]: `- **${long}: blocked - why**` }, questions: "Which detail?" }), [long]);
    assert.equal(blocked.reason, undefined);
    assert.deepEqual([blocked.verdicts, blocked.blocked, blocked.questions], [{ [long]: "blocked" }, [long], "Which detail?"]);
    const detail = "E:P1/fix: detail";
    for (const line of [`- ${detail}: holds - source`, `- **${detail}: holds - source**`, `- **${detail}: holds.** prose`, `- ${detail}: holds — source`]) {
      const checked = checkReport(reportFor([detail], { raw: { [detail]: line } }), [detail]);
      assert.deepEqual([checked.reason, checked.verdicts], [undefined, { [detail]: "holds" }], line);
    }
    const both = ["E:P1/fix", "E:P1/fix: detail"];
    const checked = checkReport(reportFor(both, { raw: { "E:P1/fix: detail": `- **E:P1/fix: detail: holds - source**` } }), both);
    assert.deepEqual([checked.reason, checked.verdicts], [undefined, { "E:P1/fix": "holds", "E:P1/fix: detail": "holds" }], "the longest owned id that fits");
    const nested = ["E:X", "E:X: holds - y"];
    const longest = checkReport(reportFor(nested, { raw: { "E:X: holds - y": "- **E:X: holds - y: blocked - z**" }, questions: "Which y?" }), nested);
    assert.deepEqual([longest.reason, longest.verdicts, longest.blocked], [undefined, { "E:X": "holds", "E:X: holds - y": "blocked" }, ["E:X: holds - y"]], "a shorter owned id that a verdict form also follows does not take the text of the longer one");
  });

  it("ends an edit list from the evidence syntax before it checks a name, and lets only the last name lose a full stop", () => {
    const refused = (line, proposed, name, options) => assert.match(withLine(line, { id: "A:P1", proposed, ...options }).reason, new RegExp(`names the edit ${name.replace(/\./g, "\\.")}, which the report does not propose`), line);
    reads("- A:P1: edit  e1 ,e2 - plan.md:1", "A:P1", "edit  e1 ,e2");
    refused("- A:P1: edit e1. e9. Evidence: source", ["e1."], "e9");
    reads("- A:P1: edit e1. e9. Evidence: source", "A:P1", "edit e1. e9", { proposed: ["e1.", "e9"] });
    reads("- A:P1: edit e1. The plan adds a case.", "A:P1", "edit e1.", { proposed: ["e1."] });
    reads("- A:P1: edit e1. The plan adds a case.", "A:P1", "edit e1", { proposed: ["e1"] });
    refused("- A:P1: edit e1. e2 - source", ["e1", "e2"], "e1.");
    refused("- **A:P1: edit e1. e2 - source**", ["e1", "e2"], "e1.");
    refused("- **A:P1: edit e1. e9** Evidence", ["e1."], "e9");
    refused("- A:P1: edit e1. e9 - source", ["e1."], "e9");
    reads("- A:P1: edit e1. e2 - source", "A:P1", "edit e1. e2", { proposed: ["e1.", "e2"] });
    reads("- **A:P1: edit e1. e2 - source**", "A:P1", "edit e1. e2", { proposed: ["e1.", "e2"] });
    reads("- A:P1: edit e1. e2. Evidence: source", "A:P1", "edit e1. e2", { proposed: ["e1.", "e2"] });
    reads("- **A:P1: edit e1. e2. Evidence: source**", "A:P1", "edit e1. e2", { proposed: ["e1.", "e2"] });
    reads("- **A:P1: edit e1. e2.** Evidence: source", "A:P1", "edit e1. e2", { proposed: ["e1.", "e2"] });
    reads("- A:P1: edit e1. e2.", "A:P1", "edit e1. e2.", { proposed: ["e1.", "e2."] });
    reads("- A:P1: edit e1, e2. Evidence: source", "A:P1", "edit e1, e2.", { proposed: ["e1", "e2", "e2."] });
    refused("- A:P1: edit e1, e2. Mostly fine, but not all", ["e1", "e2"], "e2.");
    assert.equal(withLine("- A:P1: edit e1. e2 - source", { id: "A:P1", proposed: ["e1.", "e2"] }).edits.length, 2);
  });

  it("ends an edit list at a full stop that `Most of` follows, as it does at `Evidence:` and `The plan`, and reads the real line of run 3 whole", () => {
    const real = "- A:P1: edit P1r-e3, P1r-e4, P1r-e5, P1r-e2, P1r-e6. Most of Phase 1 holds, but three claims do not:";
    const proposed = ["P1r-e3", "P1r-e4", "P1r-e5", "P1r-e2", "P1r-e6"];
    const checked = reads(real, "A:P1", "edit P1r-e3, P1r-e4, P1r-e5, P1r-e2, P1r-e6", { proposed });
    assert.deepEqual(checked.edits.map((item) => item.id), proposed);
    assert.equal(checked.questions, null);
    const refused = (line, names, name) => assert.match(withLine(line, { id: "A:P1", proposed: names }).reason, new RegExp(`names the edit ${name.replace(/\./g, "\\.")}, which the report does not propose`), line);
    reads("- A:P1: edit e1, e2. Most of it holds, but not all", "A:P1", "edit e1, e2", { proposed: ["e1", "e2"] });
    reads("- **A:P1: edit e1. Most of it holds**", "A:P1", "edit e1", { proposed: ["e1"] });
    reads("- A:P1: edit e1. e2. Most of it holds", "A:P1", "edit e1. e2", { proposed: ["e1.", "e2"] });
    reads("- A:P1: edit e1 - Most of it holds", "A:P1", "edit e1", { proposed: ["e1"] });
    reads("- A:P1: edit e1. Most of it holds - source", "A:P1", "edit e1. Most of it holds", { proposed: ["e1.", "Most", "of", "it", "holds"] });
    refused("- A:P1: edit e1. e9. Most of it holds", ["e1."], "e9");
    refused("- A:P1: edit e1. Mostly fine", ["e1"], "e1.");
    refused("- A:P1: edit e1. most of it holds", ["e1"], "e1.");
    refused("- A:P1: edit e1. MOST OF it holds", ["e1"], "e1.");
    refused("- A:P1: edit e1.Most of it holds", ["e1"], "e1.Most");
    assert.equal(withLine("- A:P1: holds. Most of it holds", { id: "A:P1" }).reason, "no verdict line for A:P1", "the introduction only ends an edit list; `holds` keeps its own rule");
  });

  it("tries the whole list before it cuts at a full stop, and cuts at none when the line has an evidence separator", () => {
    reads("- A:P1: edit e1. The plan", "A:P1", "edit e1. The plan", { proposed: ["e1.", "The", "plan"] });
    reads("- **A:P1: edit e1. The plan**", "A:P1", "edit e1. The plan", { proposed: ["e1.", "The", "plan"] });
    reads("- A:P1: edit e1. The plan", "A:P1", "edit e1.", { proposed: ["e1.", "The"] });
    const refused = withLine("- A:P1: edit e1. Evidence: a - b", { id: "A:P1", proposed: ["e1"] });
    assert.match(refused.reason, /names the edit e1\., which the report does not propose/, "the separator ends the list, so the prose before it is read as names");
    assert.match(withLine("- A:P1: edit e1. Evidence: a - b", { id: "A:P1", proposed: ["e1."] }).reason, /names the edit Evidence:, which/);
  });

  it("reads a star bullet and a report with CRLF line ends, and compares the id exactly: bold around the id alone is no verdict line", () => {
    reads("* **A:P1: edit e1, e2**", "A:P1", "edit e1, e2");
    reads("* A:P1: holds — source", "A:P1", "holds");
    const crlf = reportFor(ids, { raw: { "A:P1": "- **A:P1: holds.** prose", "B:P1": "- B:P1: edit e1, e2. Evidence: plan.md:1" }, edits: block(["e1", "e2"].map((name) => edit(name, `old ${name}`, `new ${name}`))) }).replaceAll("\n", "\r\n");
    const checked = checkReport(crlf, ids);
    assert.deepEqual([checked.reason, checked.verdicts], [undefined, { "A:P1": "holds", "B:P1": "edit e1, e2" }]);
    for (const line of ["- **A:P1**: holds - source", "- A:P1x: holds - source", "- a:p1: holds - source"]) assert.equal(withLine(line, { id: "A:P1" }).reason, "no verdict line for A:P1", line);
  });

  it("reads the tolerated forms only outside code fences, where the canonical reader keeps its reach and its validation", () => {
    const fence = (inside) => `\`\`\`\n${inside}\n\`\`\``;
    assert.equal(withLine(fence("- **B:P1: holds — source**")).reason, "no verdict line for B:P1");
    assert.equal(withLine(fence("- **B:P1: holds - source**")).reason, "no verdict line for B:P1");
    reads(`${fence("- **B:P1: holds — source**")}\n- B:P1: holds - plan.md:1`, "B:P1", "holds");
    reads(`${fence("- **B:P1: holds - source**")}\n- B:P1: holds - plan.md:1`, "B:P1", "holds");
    reads(`${fence("- **B:P1: holds — source**")}\n- **B:P1: holds - source**`, "B:P1", "holds");
    assert.match(withLine(fence("- A:P1: edit e1."), { id: "A:P1", proposed: ["e1"] }).reason, /names the edit e1\., which the report does not propose/, "the canonical reader captures the fenced line and the fallback does not repair it");
    assert.equal(withLine(`${fence("- A:P1: edit e1. Evidence: source")}\n- A:P1: edit e1 - plan.md:1`, { id: "A:P1" }).reason, "the obligation A:P1 has two verdict lines", "a fenced canonical line still counts, as today");
  });
});

// ---- apply: preview, decision and publication of one wave ----

const markedPlan = () => planOf({ phases: [1, 2, 3, 4].map((n) => phaseText(n, 120, `marker-${n}`)) });
const withEdits = (...list) => ({ after: (entry) => finished(reportFor(entry.obligations, { edits: block(list) })) });
/** A wave that was started and collected: every lens has an accepted report, as `scripts` says. */
function collectedWave(scripts = {}, options = {}) {
  const w = waveWorkspace({ plan: markedPlan(), ...options });
  assert.equal(w.start(options.rounds ? ["--rounds", String(options.rounds)] : []).status, 0);
  const collected = collectOf(w, database(w, histories(w, scripts)));
  assert.equal(collected.status, options.collectStatus ?? 0, collected.stdout + collected.stderr);
  return w;
}
/** `round` and its `snapshot` default to round 1 and the first snapshot; a confirmation round passes its own. */
const applyOf = (w, args, round = 1, snapshot = w.snapshot) => spawnSync(process.execPath, [WAVE_SCRIPT, "apply", w.planFolder, "--round", String(round), "--snapshot", snapshot, ...args], { encoding: "utf8" });
const previewOf = (w, args = [], round = 1, snapshot = w.snapshot) => {
  const result = applyOf(w, ["--dry-run", ...args], round, snapshot);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return w.lines(result).find((line) => line.preview);
};
const decide = (w, body, round = 1, snapshot = w.snapshot) => {
  const path = join(w.dir, "decision.json");
  writeFileSync(path, JSON.stringify(body));
  return applyOf(w, ["--decision", path], round, snapshot);
};
/** Every file of a folder with its digest: what "writes nothing" is compared against. */
const treeOf = (dir) => Object.fromEntries(readdirSync(dir, { recursive: true }).filter((name) => statSync(join(dir, name)).isFile()).sort().map((name) => [name, sha256(readFileSync(join(dir, name)))]));
const recordOf = (text) => {
  const lines = text.split("\n");
  const at = lines.indexOf("## Wave record v1");
  assert.ok(at >= 0, "the round file has its record heading");
  assert.equal(lines[at + 2], "```json");
  assert.equal(lines[at + 4], "```");
  return JSON.parse(lines[at + 3]);
};
const ROUND = "04-review-round-1.md";
const ONE_AND_TWO = { P1: withEdits(edit("e1", "marker-1", "marker-1 changed")), P2: withEdits(edit("e1", "marker-2", "marker-2 changed", { label: "refinement" })) };

describe("review-wave apply: the preview", () => {
  it("shows the merge, the coverage and the digest of the result, and writes nothing", () => {
    const w = collectedWave(ONE_AND_TWO);
    const folder = treeOf(w.planFolder);
    const scratch = treeOf(w.snapshot);
    const got = previewOf(w);
    assert.deepEqual(treeOf(w.planFolder), folder, "the run folder is as it was");
    assert.deepEqual(treeOf(w.snapshot), scratch, "the snapshot folder is as it was");
    assert.equal(got.complete, true);
    assert.deepEqual(got.required, LENS_IDS);
    assert.deepEqual(got.applied.map((item) => [item.id, item.label]), [["P1/e1", "blocker"], ["P2/e1", "refinement"]]);
    assert.deepEqual([got.refused, got.deferred], [[], []]);
    assert.equal(got.stagedPlanSha256, sha256(w.plan.replace("marker-1", "marker-1 changed").replace("marker-2", "marker-2 changed")));
    assert.equal(got.snapshotSha256, sha256(w.plan));
    assert.match(got.digest, /^[0-9a-f]{64}$/);
    assert.equal(previewOf(w).digest, got.digest, "the same inputs give the same digest");
    assert.notEqual(previewOf(w, ["--skip", "P2/e1"]).digest, got.digest);
    assert.deepEqual(previewOf(w, ["--skip", "P2/e1"]).applied.map((item) => item.id), ["P1/e1"]);
  });

  it("binds the digest to every input of the merge, even to a skip or a selection that changes no byte of the result", () => {
    const edits = [edit("e1", "marker-1", "marker-1 changed"), edit("e2", "no such text", "x")];
    const w = collectedWave({ P1: withEdits(...edits) });
    const plain = previewOf(w);
    const skipped = previewOf(w, ["--skip", "P1/e2"]);
    const selected = previewOf(w, ["--select", "P1/e1"]);
    assert.deepEqual([skipped.stagedPlanSha256, selected.stagedPlanSha256], [plain.stagedPlanSha256, plain.stagedPlanSha256], "neither changes the plan");
    assert.equal(new Set([plain.digest, skipped.digest, selected.digest]).size, 3);
    const other = collectedWave({ P1: { after: (entry) => finished(reportFor(entry.obligations, { verdicts: { "A:P1": "edit e1" }, edits: block(edits) })) } });
    const same = collectedWave({ P1: withEdits(...edits) });
    assert.equal(previewOf(other).stagedPlanSha256, plain.stagedPlanSha256);
    assert.notEqual(previewOf(other).digest, plain.digest, "another report with the same edits is another preview");
    assert.equal(previewOf(same).digest, plain.digest, "the same reports give the same digest in another run");
  });

  it("says that the wave is incomplete when a required lens has no accepted report, and names the lens", () => {
    const w = collectedWave({ ...ONE_AND_TWO, P3: { absent: true } }, { collectStatus: 4 });
    const got = previewOf(w);
    assert.equal(got.complete, false);
    assert.deepEqual(got.missing, ["P3"]);
  });

  it("refuses an id that no report proposes, a snapshot that is not the reviewed one and a bare apply", () => {
    const w = collectedWave(ONE_AND_TWO);
    const typo = applyOf(w, ["--dry-run", "--skip", "P1/e9"]);
    assert.equal(typo.status, 3);
    assert.match(typo.stderr, /P1\/e9/);
    const bare = applyOf(w, []);
    assert.equal(bare.status, 2, "no mode is a usage error");
    const both = applyOf(w, ["--dry-run", "--decision", join(w.dir, "x.json")]);
    assert.equal(both.status, 2, "the modes are disjoint");
    writeFileSync(join(w.snapshot, "plan.md"), `${w.plan}\nextra\n`);
    const other = applyOf(w, ["--dry-run"]);
    assert.equal(other.status, 3);
    assert.match(other.stderr, /snapshot/);
  });
});

describe("review-wave apply: publication", () => {
  it("publishes the plan and the round file from a decision bound to the preview, and keeps the snapshot, the raw reports and the journal", () => {
    const w = collectedWave(ONE_AND_TWO);
    const preview = previewOf(w);
    const result = decide(w, { preview: preview.digest, skip: [], select: [] });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const newPlan = w.plan.replace("marker-1", "marker-1 changed").replace("marker-2", "marker-2 changed");
    assert.equal(readFileSync(join(w.planFolder, "plan.md"), "utf8"), newPlan);
    const round = readFileSync(join(w.planFolder, ROUND), "utf8");
    assert.ok(round.startsWith("## Review report\n"));
    assert.ok(round.includes(`\n## Reviewed plan SHA-256\n\n${sha256(w.plan)}\n`), "the digest is the one of the plan that was reviewed, not of the edited plan");
    const record = recordOf(round);
    assert.deepEqual([record.version, record.round, record.snapshotSha256, record.planSha256, record.preview], [1, 1, sha256(w.plan), sha256(newPlan), preview.digest]);
    assert.deepEqual(record.required, LENS_IDS);
    assert.deepEqual(record.applied.map((item) => [item.id, item.label, item.old, item.new]), [["P1/e1", "blocker", "marker-1", "marker-1 changed"], ["P2/e1", "refinement", "marker-2", "marker-2 changed"]]);
    assert.equal(record.predecessor, null);
    assert.deepEqual(record.decision, { skip: [], select: [] }, "the decision the preview was bound to, so that a checker can redo the merge");
    const inputs = { request: sha256(readFileSync(join(w.planFolder, "00-request.md"))), research: sha256(readFileSync(join(w.planFolder, "01-research.md"))) };
    assert.deepEqual(record.inputs, inputs, "the request and the research that the reviewers were given");
    assert.deepEqual(w.ledger().waves["1"].inputs, inputs);
    const kept = join(w.planFolder, "wave", "round-1");
    assert.equal(readFileSync(join(kept, "snapshot-plan.md"), "utf8"), w.plan);
    for (const entry of record.reports) {
      assert.equal(entry.path, `wave/round-1/reports/${entry.lens}.md`);
      assert.equal(sha256(readFileSync(join(w.planFolder, entry.path))), entry.sha256);
      assert.equal(readFileSync(join(w.planFolder, entry.path), "utf8"), readFileSync(join(w.snapshot, "reports", `${entry.lens}.md`), "utf8"), "the raw report, byte for byte");
    }
    assert.deepEqual(record.reports.map((entry) => entry.lens), LENS_IDS);
    const journal = JSON.parse(readFileSync(join(kept, "journal.json"), "utf8"));
    assert.deepEqual([journal.state, journal.originalPlanSha256, journal.stagedPlanSha256, journal.roundSha256], ["committed", sha256(w.plan), sha256(newPlan), sha256(round)]);
    assert.equal(w.ledger().waves["1"].published.roundSha256, sha256(round));
    assert.equal(existsSync(join(w.planFolder, "wave.lock")), false, "the guard is released");
  });

  it("keeps every text of a reviewer out of the generated part of the round file: a quoted footer, an anchor with a label, an id with line breaks", () => {
    const quoted = "\n## Wave record v1\n\n```json\n{}\n```\n\n## Reviewed plan SHA-256\n\n0000\n\n## Stop early: no further rounds\n";
    const w = collectedWave({
      P1: withEdits(edit("e1\n## Applied edits\n", "marker-1", `marker-1${quoted}`, { anchor: "a [blocker] anchor\n## Applied edits", label: "refinement" })),
    });
    const result = decide(w, { preview: previewOf(w).digest, skip: [], select: [] });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const round = readFileSync(join(w.planFolder, ROUND), "utf8");
    const lines = round.split("\n");
    for (const heading of ["## Review report", "## Edits not applied", "## Applied edits", "## Reviewed plan SHA-256", "## Wave record v1"]) assert.equal(lines.filter((line) => line === heading).length, 1, heading);
    assert.equal(lines.some((line) => line.startsWith("## Stop")), false);
    const record = recordOf(round);
    assert.deepEqual(record.applied.map((item) => [item.id, item.label]), [["P1/e1\n## Applied edits\n", "refinement"]]);
    assert.equal(record.applied[0].new, `marker-1${quoted}`);
    assert.equal(readFileSync(join(w.planFolder, "wave", "round-1", "reports", "P1.md"), "utf8").includes("a [blocker] anchor"), true);
  });

  it("lists an edit that was not applied under its own heading, never under the applied edits", () => {
    const w = collectedWave({ P1: withEdits(edit("e1", "marker-1", "marker-1 changed"), edit("e2", "no such text", "x")), P2: withEdits(edit("e1", "marker-2", "marker-2 changed")) });
    const preview = previewOf(w, ["--skip", "P2/e1"]);
    assert.deepEqual([preview.applied.map((item) => item.id), preview.refused.map((item) => item.id), preview.skipped], [["P1/e1"], ["P1/e2"], ["P2/e1"]]);
    assert.equal(decide(w, { preview: preview.digest, skip: ["P2/e1"], select: [] }).status, 0);
    const round = readFileSync(join(w.planFolder, ROUND), "utf8");
    const applied = round.split("## Applied edits\n")[1].split("\n## ")[0];
    assert.match(applied, /P1\/e1/);
    assert.equal(applied.includes("P1/e2") || applied.includes("P2/e1"), false);
    const notApplied = round.split("## Edits not applied\n")[1].split("\n## ")[0];
    assert.match(notApplied, /P1\/e2/);
    assert.match(notApplied, /P2\/e1/);
    assert.deepEqual(recordOf(round).notApplied.skipped, ["P2/e1"]);
  });

  it("refuses a decision for another preview, or for other skips than the ones the preview had, and writes nothing", () => {
    const w = collectedWave(ONE_AND_TWO);
    const folder = treeOf(w.planFolder);
    const plain = previewOf(w);
    const stale = decide(w, { preview: "0".repeat(64), skip: [], select: [] });
    assert.equal(stale.status, 3);
    assert.match(stale.stderr, /preview/);
    const other = decide(w, { preview: plain.digest, skip: ["P2/e1"], select: [] });
    assert.equal(other.status, 3, "a skip added at publication is not the previewed one");
    for (const body of [{ skip: [], select: [] }, { preview: plain.digest, skip: "P2/e1", select: [] }, { preview: plain.digest, skip: [], select: [], extra: 1 }]) assert.equal(decide(w, body).status, 3, JSON.stringify(body));
    assert.deepEqual(treeOf(w.planFolder), folder);
    assert.equal(readFileSync(join(w.planFolder, "plan.md"), "utf8"), w.plan);
  });

  it("refuses an incomplete wave, a plan that changed after the snapshot and an existing round file, each without writing", () => {
    const incomplete = collectedWave({ ...ONE_AND_TWO, P3: { absent: true } }, { collectStatus: 4 });
    const preview = previewOf(incomplete);
    const before = treeOf(incomplete.planFolder);
    const refused = decide(incomplete, { preview: preview.digest, skip: [], select: [] });
    assert.equal(refused.status, 3);
    assert.match(refused.stderr, /P3/);
    assert.deepEqual(treeOf(incomplete.planFolder), before);

    const moved = collectedWave(ONE_AND_TWO);
    const digest = previewOf(moved).digest;
    writeFileSync(join(moved.planFolder, "plan.md"), `${moved.plan}\nedited elsewhere\n`);
    const changed = treeOf(moved.planFolder);
    const stale = decide(moved, { preview: digest, skip: [], select: [] });
    assert.equal(stale.status, 3);
    assert.match(stale.stderr, /plan\.md/);
    assert.deepEqual(treeOf(moved.planFolder), changed);

    const taken = collectedWave(ONE_AND_TWO);
    writeFileSync(join(taken.planFolder, ROUND), "an earlier file\n");
    const exists = decide(taken, { preview: previewOf(taken).digest, skip: [], select: [] });
    assert.equal(exists.status, 3);
    assert.equal(readFileSync(join(taken.planFolder, ROUND), "utf8"), "an earlier file\n");
    assert.equal(readFileSync(join(taken.planFolder, "plan.md"), "utf8"), taken.plan);
  });

  it("keeps the request and the research that the reviewers were given, even when the owner answers while the wave runs", () => {
    const w = collectedWave(ONE_AND_TWO);
    const given = w.ledger().waves["1"].inputs;
    assert.match(given?.request ?? "", /^[0-9a-f]{64}$/);
    writeFileSync(join(w.planFolder, "00-request.md"), "## Request\nDo the demo.\n\n## Owner decisions\nAnswered after the wave started.\n");
    assert.equal(decide(w, { preview: previewOf(w).digest, skip: [], select: [] }).status, 0, "a changed input does not stop the publication");
    assert.deepEqual(recordOf(readFileSync(join(w.planFolder, ROUND), "utf8")).inputs, given, "the record names what was reviewed, not what is there now");
  });

  it("marks the round committed in the ledger with its applied edits, so that the next round starts from them", () => {
    const w = collectedWave(ONE_AND_TWO, { rounds: 2, budget: { version: 1, approvals: [{ model: "stub/m#high", rounds: 2, maxAttempts: 32, maxCreatePosts: 32, maxPromptPosts: 32 }] } });
    assert.equal(w.ledger().waves["1"].committed, undefined, "nothing is committed before publication");
    assert.equal(decide(w, { preview: previewOf(w).digest, skip: [], select: [] }).status, 0);
    const wave = w.ledger().waves["1"];
    assert.equal(wave.committed, true);
    assert.deepEqual(wave.applied.map((item) => [item.id, item.label, item.old, item.new]), [["P1/e1", "blocker", "marker-1", "marker-1 changed"], ["P2/e1", "refinement", "marker-2", "marker-2 changed"]]);
    // the confirmation round of a run of one round passes the admission now: it was refused as "not committed" before
    const next = join(w.dir, "snapshot-2");
    mkdirSync(next);
    writeFileSync(join(next, "plan.md"), readFileSync(join(w.planFolder, "plan.md")));
    const second = w.start(["--rounds", "2", "--confirm-since", w.snapshot], { round: 2, snapshot: next });
    assert.doesNotMatch(second.stderr, /not committed/);
    assert.equal(second.status, 0, second.stdout + second.stderr);
    const beforeFlip = w.calls().length;
    const flipToFull = w.start(["--rounds", "2"], { round: 2, snapshot: next });
    assert.equal(flipToFull.status, 3);
    assert.match(flipToFull.stderr, /confirmation round: pass --confirm-since/);
    assert.equal(w.calls().length, beforeFlip, "no POST when retrying a confirmation round without --confirm-since");

    const fullWave = collectedWave(ONE_AND_TWO, { rounds: 2, budget: { version: 1, approvals: [{ model: "stub/m#high", rounds: 2, maxAttempts: 32, maxCreatePosts: 32, maxPromptPosts: 32 }] } });
    assert.equal(decide(fullWave, { preview: previewOf(fullWave).digest, skip: [], select: [] }).status, 0);
    const nextFull = join(fullWave.dir, "snapshot-2");
    mkdirSync(nextFull);
    writeFileSync(join(nextFull, "plan.md"), readFileSync(join(fullWave.planFolder, "plan.md")));
    assert.equal(fullWave.start(["--rounds", "2"], { round: 2, snapshot: nextFull }).status, 0);
    const beforeConfirmFlip = fullWave.calls().length;
    const flipToConfirm = fullWave.start(["--rounds", "2", "--confirm-since", fullWave.snapshot], { round: 2, snapshot: nextFull });
    assert.equal(flipToConfirm.status, 3);
    assert.match(flipToConfirm.stderr, /full round: omit --confirm-since/);
    assert.equal(fullWave.calls().length, beforeConfirmFlip, "no POST when retrying a full round with --confirm-since");
  });

  it("does not publish twice, and refuses while another command holds the guard", () => {
    const w = collectedWave(ONE_AND_TWO);
    const digest = previewOf(w).digest;
    assert.equal(decide(w, { preview: digest, skip: [], select: [] }).status, 0);
    const again = decide(w, { preview: digest, skip: [], select: [] });
    assert.equal(again.status, 3);
    const guarded = collectedWave(ONE_AND_TWO);
    const guardedDigest = previewOf(guarded).digest;
    mkdirSync(join(guarded.planFolder, "wave.lock"));
    writeFileSync(join(guarded.planFolder, "wave.lock", "owner"), String(process.pid));
    const busy = decide(guarded, { preview: guardedDigest, skip: [], select: [] });
    assert.equal(busy.status, 3);
    assert.match(busy.stderr, /guard/);
    assert.equal(existsSync(join(guarded.planFolder, ROUND)), false);
  });
});

// ---- apply --recover: finish a publication that was interrupted ----

const recoverOf = (w, extra = [], round = 1) => spawnSync(process.execPath, [WAVE_SCRIPT, "apply", w.planFolder, "--round", String(round), "--recover", ...extra], { encoding: "utf8" });
const CHECK_SCRIPT = fileURLToPath(new URL("../../../skills/make-plan/scripts/check-plan.mjs", import.meta.url));
const journalPath = (w) => join(w.planFolder, "wave", "round-1", "journal.json");
const ledgerPath = (w) => join(w.planFolder, "wave.json");

/** A publication that stopped after `at`: the files of a finished publication put back to what a crash at that point leaves. `done` is the finished state. */
function interrupted(at) {
  const w = collectedWave(ONE_AND_TWO);
  assert.equal(decide(w, { preview: previewOf(w).digest, skip: [], select: [] }).status, 0);
  const planPath = join(w.planFolder, "plan.md");
  const done = { plan: readFileSync(planPath), round: readFileSync(join(w.planFolder, ROUND)), ledger: w.ledger().waves["1"] };
  const journal = JSON.parse(readFileSync(journalPath(w), "utf8"));
  if (at !== "journal") writeFileSync(journalPath(w), JSON.stringify({ ...journal, state: "pending" }, null, 2));
  if (at === "before-plan") writeFileSync(planPath, w.plan);
  if (at === "before-plan" || at === "after-plan") rmSync(join(w.planFolder, ROUND));
  const ledger = w.ledger();
  for (const key of ["committed", "applied", "published"]) delete ledger.waves["1"][key];
  writeFileSync(ledgerPath(w), `${JSON.stringify(ledger, null, 2)}\n`);
  return { w, done };
}

describe("review-wave apply --recover", () => {
  it("completes a publication after each write that it was interrupted at, to exactly what an uninterrupted one leaves", () => {
    for (const at of ["before-plan", "after-plan", "after-round", "journal"]) {
      const { w, done } = interrupted(at);
      const result = recoverOf(w);
      assert.equal(result.status, 0, `${at}: ${result.stdout}${result.stderr}`);
      assert.equal(w.lines(result).find((line) => "recovered" in line)?.recovered, true, at);
      assert.deepEqual(readFileSync(join(w.planFolder, "plan.md")), done.plan, `${at}: plan.md`);
      assert.deepEqual(readFileSync(join(w.planFolder, ROUND)), done.round, `${at}: the round file`);
      assert.equal(JSON.parse(readFileSync(journalPath(w), "utf8")).state, "committed", at);
      assert.deepEqual(w.ledger().waves["1"], done.ledger, `${at}: the ledger`);
      assert.equal(recoverOf(w).status, 0, `${at}: a second recovery changes nothing`);
      assert.deepEqual(w.ledger().waves["1"], done.ledger, at);
      const checked = spawnSync(process.execPath, [CHECK_SCRIPT, w.planFolder, "review", "--round", "1", "--mode", "wave"], { encoding: "utf8" });
      assert.equal(checked.status, 0, `${at}: the checker accepts the recovered round: ${checked.stdout}`);
    }
  });

  it("refuses to finish what it did not journal: another plan.md, another round file, a staged file that changed, no journal, a held guard", () => {
    const cases = [
      ["a plan.md that is neither the original nor the staged plan", "before-plan", (w) => writeFileSync(join(w.planFolder, "plan.md"), `${w.plan}\nedited elsewhere\n`), /plan\.md/],
      ["a round file that is not the staged round", "after-plan", (w) => writeFileSync(join(w.planFolder, ROUND), "an earlier file\n"), new RegExp(ROUND.replace(".", "\\."))],
      ["a staged plan that changed", "before-plan", (w) => writeFileSync(join(w.planFolder, "wave", "round-1", "staged-plan.md"), "other\n"), /staged-plan\.md/],
      ["a staged round that changed", "after-plan", (w) => writeFileSync(join(w.planFolder, "wave", "round-1", "staged-round.md"), "other\n"), /staged-round\.md/],
      ["no journal", "before-plan", (w) => rmSync(journalPath(w)), /nothing to recover/],
      ["a guard held by another command", "before-plan", (w) => { mkdirSync(join(w.planFolder, "wave.lock")); writeFileSync(join(w.planFolder, "wave.lock", "owner"), String(process.pid)); }, /guard/],
    ];
    for (const [what, at, damage, expected] of cases) {
      const { w } = interrupted(at);
      damage(w);
      const before = treeOf(w.planFolder);
      const result = recoverOf(w);
      assert.equal(result.status, 3, `${what}: ${result.stdout}${result.stderr}`);
      assert.match(result.stderr, expected, what);
      assert.deepEqual(treeOf(w.planFolder), before, `${what}: nothing is written or overwritten`);
    }
  });

  it("does nothing for a publication that is complete, and a second apply tells the owner to recover an interrupted one", () => {
    const { w } = interrupted("before-plan");
    const digest = previewOf(w).digest;
    const again = decide(w, { preview: digest, skip: [], select: [] });
    assert.equal(again.status, 3);
    assert.match(again.stderr, /--recover/);
    assert.equal(recoverOf(w).status, 0);
    const before = treeOf(w.planFolder);
    const done = recoverOf(w);
    assert.equal(done.status, 0);
    assert.equal(w.lines(done).find((line) => "recovered" in line)?.recovered, false);
    assert.deepEqual(treeOf(w.planFolder), before);
  });

  it("is a mode of its own: no snapshot, no other mode, and a round", () => {
    const { w } = interrupted("before-plan");
    assert.equal(recoverOf(w, ["--dry-run"]).status, 2);
    assert.equal(recoverOf(w, ["--snapshot", w.snapshot]).status, 2);
    assert.equal(recoverOf(w, ["--decision", join(w.dir, "x.json")]).status, 2);
    assert.equal(spawnSync(process.execPath, [WAVE_SCRIPT, "apply", w.planFolder, "--recover"], { encoding: "utf8" }).status, 2, "--round is required");
  });
});

// ---- apply --finalize: the stop marker of a published round ----

const finalizeOf = (w, round = 1, extra = []) => spawnSync(process.execPath, [WAVE_SCRIPT, "apply", w.planFolder, "--round", String(round), "--finalize", ...extra], { encoding: "utf8" });
const EARLY_MARKER = "\n## Stop early: no further rounds\n";
const LIMIT_MARKER = "\n## Stop at the round limit: no further rounds\n";
const REFINEMENT_ONLY = { P2: withEdits(edit("e1", "marker-2", "marker-2 changed", { label: "refinement" })) };
const OPEN_QUESTION = { P1: { after: (entry) => finished(reportFor(entry.obligations, { questions: "Should the demo use the staging server?" })) } };
const BLOCKED = { P1: { after: (entry) => finished(reportFor(entry.obligations, { verdicts: { "A:P1": "blocked" }, questions: "Which API does Phase 1 call?" })) } };
/** A published round of a run with `rounds` configured rounds, of `plan` when one is given. */
function publishedWave(scripts, rounds = 1, plan) {
  const budget = rounds === 1 ? undefined : { version: 1, approvals: [{ model: "stub/m#high", rounds, maxAttempts: 32, maxCreatePosts: 32, maxPromptPosts: 32 }] };
  const w = collectedWave(scripts, { ...(plan === undefined ? {} : { plan }), ...(budget ? { rounds, budget } : {}) });
  assert.equal(decide(w, { preview: previewOf(w).digest, skip: [], select: [] }).status, 0);
  return w;
}
const roundBytes = (w) => readFileSync(join(w.planFolder, ROUND), "utf8");
const checkedWave = (w, round = 1) => spawnSync(process.execPath, [CHECK_SCRIPT, w.planFolder, "review", "--round", String(round), "--mode", "wave"], { encoding: "utf8" });

describe("review-wave apply --finalize", () => {
  it("appends the early marker to a round with no edits and the limit marker to a round of refinements at the limit, and the checker accepts each", () => {
    for (const [what, scripts, rounds, marker, name] of [
      ["no edits, one round", {}, 1, EARLY_MARKER, "Stop early: no further rounds"],
      ["no edits, a second round still owed", {}, 2, EARLY_MARKER, "Stop early: no further rounds"],
      ["a refinement at the last configured round", REFINEMENT_ONLY, 1, LIMIT_MARKER, "Stop at the round limit: no further rounds"],
      ["a blocker at the last configured round", ONE_AND_TWO, 1, LIMIT_MARKER, "Stop at the round limit: no further rounds"],
    ]) {
      const w = publishedWave(scripts, rounds);
      const generated = roundBytes(w);
      const result = finalizeOf(w);
      assert.equal(result.status, 0, `${what}: ${result.stdout}${result.stderr}`);
      assert.equal(w.lines(result).find((line) => line.finalized)?.marker, name, what);
      assert.equal(roundBytes(w), generated + marker, what);
      assert.equal(checkedWave(w).status, 0, `${what}: ${checkedWave(w).stdout}`);
      const again = finalizeOf(w);
      assert.equal(again.status, 0, what);
      assert.equal(w.lines(again).find((line) => line.finalized)?.replayed, true, `${what}: a second finalization only repeats the first`);
      assert.equal(roundBytes(w), generated + marker, what);
    }
  });

  it("refuses a stop that the rules of a serial round do not allow, and writes nothing", () => {
    const cases = [
      ["edits applied while another round is owed", () => publishedWave(ONE_AND_TWO, 2), /round 2/],
      ["an open question of the owner, for the early stop", () => publishedWave(OPEN_QUESTION, 2), /question/],
      ["a blocked obligation", () => publishedWave(BLOCKED, 1), /blocked/],
      ["a round that was not published", () => collectedWave(ONE_AND_TWO), /not published|committed/],
      ["an interrupted publication", () => interrupted("after-plan").w, /--recover/],
      ["a plan that changed after the publication", () => { const w = publishedWave({}, 1); writeFileSync(join(w.planFolder, "plan.md"), `${readFileSync(join(w.planFolder, "plan.md"), "utf8")}\nedited elsewhere\n`); return w; }, /plan\.md/],
      ["a request that changed after the wave", () => { const w = publishedWave({}, 1); writeFileSync(join(w.planFolder, "00-request.md"), "## Request\nDo the demo.\n\n## Owner decisions\nAnswered after the wave.\n"); return w; }, /00-request\.md/],
      ["a research file that changed after the wave", () => { const w = publishedWave({}, 1); writeFileSync(join(w.planFolder, "01-research.md"), "## Standards\nAnother standard.\n"); return w; }, /01-research\.md/],
      ["a round file that something else follows", () => { const w = publishedWave({}, 1); writeFileSync(join(w.planFolder, ROUND), `${roundBytes(w)}\nextra\n`); return w; }, /follows|marker|tail/],
      ["a guard held by another command", () => { const w = publishedWave({}, 1); mkdirSync(join(w.planFolder, "wave.lock")); writeFileSync(join(w.planFolder, "wave.lock", "owner"), String(process.pid)); return w; }, /guard/],
    ];
    for (const [what, build, expected] of cases) {
      const w = build();
      const before = treeOf(w.planFolder);
      const result = finalizeOf(w);
      assert.equal(result.status, 3, `${what}: ${result.stdout}${result.stderr}`);
      assert.match(result.stderr, expected, what);
      assert.deepEqual(treeOf(w.planFolder), before, `${what}: nothing is written`);
    }
  });

  it("is a mode of its own: only --round", () => {
    const w = publishedWave({}, 1);
    for (const extra of [["--dry-run"], ["--recover"], ["--snapshot", w.snapshot], ["--decision", join(w.dir, "x.json")]]) assert.equal(finalizeOf(w, 1, extra).status, 2, extra.join(" "));
  });
});

// ---- apply --record-later: an edit that the owner approved after the round ----

const laterOf = (w, body, round = 1) => {
  const path = join(w.dir, "later.json");
  writeFileSync(path, typeof body === "string" ? body : JSON.stringify(body));
  return spawnSync(process.execPath, [WAVE_SCRIPT, "apply", w.planFolder, "--round", String(round), "--record-later", path], { encoding: "utf8" });
};
const LATER = { authorization: "The owner approved this in the session on 2026-12-16.", edits: [{ id: "owner-1", label: "refinement", old: "marker-3", new: "marker-3 as the owner asked" }] };
const planNow = (w) => readFileSync(join(w.planFolder, "plan.md"), "utf8");

describe("review-wave apply --record-later", () => {
  it("changes the plan by exactly the approved edits and records them in the round file, the journal and the ledger, in a chain, and the checker accepts it", () => {
    const w = publishedWave({}, 1);
    const before = planNow(w);
    const result = laterOf(w, LATER);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(w.lines(result).find((line) => line.recorded)?.round, 1);
    const after = before.replace("marker-3", "marker-3 as the owner asked");
    assert.equal(planNow(w), after);
    const text = roundBytes(w);
    assert.ok(text.includes('\n## Later edits\n'), "the round file has its own section");
    assert.ok(text.includes('- "owner-1" [refinement]'));
    const record = recordOf(text);
    assert.equal(record.planSha256, sha256(before), "the plan that the wave published stays the one of the wave");
    assert.deepEqual(record.later, [{ authorization: LATER.authorization, planBefore: sha256(before), planAfter: sha256(after), edits: LATER.edits }]);
    const journal = JSON.parse(readFileSync(journalPath(w), "utf8"));
    assert.equal(journal.roundSha256, sha256(text), "the journal follows the round file");
    assert.equal(journal.later.every(({ state }) => state === "committed"), true);
    assert.equal(w.ledger().waves["1"].published.roundSha256, sha256(text), "so does the ledger");
    assert.equal(checkedWave(w).status, 0, checkedWave(w).stdout);

    const second = laterOf(w, { authorization: "Again.", edits: [{ id: "owner-2", label: "refinement", old: "marker-4", new: "marker-4 too" }] });
    assert.equal(second.status, 0, second.stdout + second.stderr);
    const chained = recordOf(roundBytes(w)).later;
    assert.equal(chained[1].planBefore, chained[0].planAfter);
    assert.equal(chained[1].planAfter, sha256(planNow(w)));
    assert.equal(checkedWave(w).status, 0, checkedWave(w).stdout);
    assert.equal(w.lines(finalizeOf(w)).find((line) => line.finalized)?.marker, "Stop at the round limit: no further rounds", "a round whose plan was edited afterwards does not stop early");
    assert.equal(checkedWave(w).status, 0, checkedWave(w).stdout);
  });

  it("refuses what it was not authorized to do, and writes nothing", () => {
    const cases = [
      ["an old text that is not in the plan", () => publishedWave({}, 1), { ...LATER, edits: [{ ...LATER.edits[0], old: "no such text" }] }, /no such text/],
      ["an old text that is there twice", () => publishedWave({}, 1), { ...LATER, edits: [{ ...LATER.edits[0], old: "Test first:" }] }, /more than once|twice|exactly once/],
      ["an unchanged replacement", () => publishedWave({}, 1), { ...LATER, edits: [{ ...LATER.edits[0], new: "marker-3" }] }, /unchanged|differ/],
      ["an empty authorization", () => publishedWave({}, 1), { ...LATER, authorization: " " }, /authorization/],
      ["a label that is neither blocker nor refinement", () => publishedWave({}, 1), { ...LATER, edits: [{ ...LATER.edits[0], label: "nit" }] }, /label/],
      ["a key that the file does not define", () => publishedWave({}, 1), { ...LATER, extra: true }, /authorization.*edits|keys/],
      ["no edit", () => publishedWave({}, 1), { ...LATER, edits: [] }, /edits/],
      ["a file that is not JSON", () => publishedWave({}, 1), "not json", /cannot read|JSON/],
      ["a plan that was edited outside the run", () => { const w = publishedWave({}, 1); writeFileSync(join(w.planFolder, "plan.md"), `${planNow(w)}\nedited elsewhere\n`); return w; }, LATER, /plan\.md/],
      ["a round that was finalized", () => { const w = publishedWave({}, 1); assert.equal(finalizeOf(w).status, 0); return w; }, LATER, /final|stop marker/],
      ["a round that a next round continues", () => { const w = publishedWave({}, 1); const ledger = w.ledger(); ledger.waves["2"] = { snapshotSha256: "0".repeat(64), lenses: {} }; writeFileSync(ledgerPath(w), `${JSON.stringify(ledger, null, 2)}\n`); return w; }, LATER, /round 2/],
      ["a publication that is not finished", () => interrupted("after-plan").w, LATER, /--recover/],
      ["a guard held by another command", () => { const w = publishedWave({}, 1); mkdirSync(join(w.planFolder, "wave.lock")); writeFileSync(join(w.planFolder, "wave.lock", "owner"), String(process.pid)); return w; }, LATER, /guard/],
    ];
    for (const [what, build, body, expected] of cases) {
      const w = build();
      const before = treeOf(w.planFolder);
      const result = laterOf(w, body);
      assert.equal(result.status, 3, `${what}: ${result.stdout}${result.stderr}`);
      assert.match(result.stderr, expected, what);
      assert.deepEqual(treeOf(w.planFolder), before, `${what}: nothing is written`);
    }
  });

  it("is finished by --recover after each write that it was interrupted at, to what an uninterrupted record leaves", () => {
    for (const at of ["before-plan", "after-plan", "after-round", "journal"]) {
      const w = publishedWave({}, 1);
      const planBefore = readFileSync(join(w.planFolder, "plan.md"));
      const roundBefore = readFileSync(join(w.planFolder, ROUND));
      const journalBefore = readFileSync(journalPath(w), "utf8");
      const ledgerBefore = readFileSync(ledgerPath(w), "utf8");
      assert.equal(laterOf(w, LATER).status, 0, at);
      const done = { plan: readFileSync(join(w.planFolder, "plan.md")), round: readFileSync(join(w.planFolder, ROUND)), journal: JSON.parse(readFileSync(journalPath(w), "utf8")), ledger: w.ledger().waves["1"] };
      const journal = { ...done.journal };
      if (at !== "journal") {
        journal.later = journal.later.map((entry) => ({ ...entry, state: "pending" }));
        if (at !== "after-round") journal.roundSha256 = JSON.parse(journalBefore).roundSha256;
        writeFileSync(journalPath(w), JSON.stringify(journal, null, 2));
        if (at === "before-plan") writeFileSync(join(w.planFolder, "plan.md"), planBefore);
        if (at === "before-plan" || at === "after-plan") writeFileSync(join(w.planFolder, ROUND), roundBefore);
      }
      writeFileSync(ledgerPath(w), ledgerBefore);
      const result = recoverOf(w);
      assert.equal(result.status, 0, `${at}: ${result.stdout}${result.stderr}`);
      assert.deepEqual(readFileSync(join(w.planFolder, "plan.md")), done.plan, `${at}: plan.md`);
      assert.deepEqual(readFileSync(join(w.planFolder, ROUND)), done.round, `${at}: the round file`);
      assert.deepEqual(JSON.parse(readFileSync(journalPath(w), "utf8")), done.journal, `${at}: the journal`);
      assert.deepEqual(w.ledger().waves["1"].published.roundSha256, done.ledger.published.roundSha256, `${at}: the ledger`);
      assert.equal(checkedWave(w).status, 0, `${at}: ${checkedWave(w).stdout}`);
    }
  });

  it("is a mode of its own: only --round and the file", () => {
    const w = publishedWave({}, 1);
    const path = join(w.dir, "later.json");
    writeFileSync(path, JSON.stringify(LATER));
    const run = (...extra) => spawnSync(process.execPath, [WAVE_SCRIPT, "apply", w.planFolder, "--round", "1", ...extra], { encoding: "utf8" });
    for (const extra of [["--record-later"], ["--record-later", path, "--dry-run"], ["--record-later", path, "--recover"], ["--record-later", path, "--finalize"], ["--record-later", path, "--snapshot", w.snapshot], ["--record-later", path, "--decision", path]]) {
      assert.equal(run(...extra).status, 2, extra.join(" "));
    }
  });
});

// ---- apply --finalize: a decision that plan.md lists under `## Decision needed from the user` ----

const DECISIONS = "## Decision needed from the user";
const BLOCKED_ENTRY = "1. Which API does Phase 1 call? Asked by lens P1.";
const OPEN_ENTRY = "1. Should the demo use the staging server? Asked by lens P1.";
const BLOCKED_WARNING = "warning: lens P1 is blocked on A:P1, which no reviewer verified; plan.md lists the decision under ## Decision needed from the user; the question stays open: Which API does Phase 1 call?";
const BLOCKED_P2 = { P2: { after: (entry) => finished(reportFor(entry.obligations, { verdicts: { "A:P2": "blocked" }, questions: "Which file holds the router?" })) } };
/** `markedPlan()` whose decision section holds `body` instead of `None.`; `null` leaves the section out. */
const decisionPlan = (body) => markedPlan().replace(`${DECISIONS}\n\nNone.\n`, body === null ? "" : `${DECISIONS}\n\n${body}\n`);
const warningsOf = (w, result) => w.lines(result).find((line) => line.finalized)?.warnings;
const linesWith = (result, prefix) => result.stdout.split("\n").filter((line) => line.startsWith(prefix));

describe("review-wave apply --finalize: a decision that plan.md lists", () => {
  it("finalizes a blocked lens that an entry of the decision section names, with one warning, and the checker prints the same line", () => {
    for (const [what, scripts, marker] of [
      ["no edits", BLOCKED, EARLY_MARKER],
      ["a refinement at the last configured round", { ...BLOCKED, ...REFINEMENT_ONLY }, LIMIT_MARKER],
    ]) {
      const w = publishedWave(scripts, 1, decisionPlan(BLOCKED_ENTRY));
      const generated = roundBytes(w);
      const result = finalizeOf(w);
      assert.equal(result.status, 0, `${what}: ${result.stdout}${result.stderr}`);
      assert.equal(roundBytes(w), generated + marker, what);
      assert.deepEqual(warningsOf(w, result), [BLOCKED_WARNING], what);
      const checked = checkedWave(w);
      assert.equal(checked.status, 0, `${what}: ${checked.stdout}`);
      assert.deepEqual(linesWith(checked, "warning: lens P1 is blocked on A:P1"), [BLOCKED_WARNING], `${what}: the checker's line is the finalizer's`);

      const again = finalizeOf(w);
      assert.equal(again.status, 0, what);
      assert.equal(w.lines(again).find((line) => line.finalized)?.replayed, true, what);
      assert.deepEqual(warningsOf(w, again), [BLOCKED_WARNING], `${what}: a replay returns the same list`);
      assert.equal(roundBytes(w), generated + marker, `${what}: and leaves the same bytes`);
    }
  });

  it("finalizes an open question of an unedited round that an entry names, with one warning that carries the question, and the checker adds none", () => {
    const w = publishedWave(OPEN_QUESTION, 2, decisionPlan(OPEN_ENTRY));
    const generated = roundBytes(w);
    const result = finalizeOf(w);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(roundBytes(w), generated + EARLY_MARKER);
    const warnings = warningsOf(w, result);
    assert.equal(warnings.length, 1, warnings.join("\n"));
    assert.match(warnings[0], /^warning: lens P1 /);
    assert.match(warnings[0], /Should the demo use the staging server\?/);
    assert.doesNotMatch(warnings[0], /is blocked/);
    assert.deepEqual(warningsOf(w, finalizeOf(w)), warnings, "a replay returns the same list");
    const checked = checkedWave(w);
    assert.equal(checked.status, 0, checked.stdout);
    assert.deepEqual(linesWith(checked, "warning:"), [], "the checker replay has no question gate");
  });

  it("does not examine the open question of a round that applied edits, listed or not, and still owes the next round", () => {
    for (const [what, plan] of [["listed", decisionPlan(OPEN_ENTRY)], ["not listed", decisionPlan("None.")]]) {
      const w = publishedWave({ ...OPEN_QUESTION, ...REFINEMENT_ONLY }, 1, plan);
      const generated = roundBytes(w);
      const result = finalizeOf(w);
      assert.equal(result.status, 0, `${what}: ${result.stdout}${result.stderr}`);
      assert.equal(roundBytes(w), generated + LIMIT_MARKER, what);
      assert.deepEqual(warningsOf(w, result), [], `${what}: no question warning`);
      assert.deepEqual(linesWith(checkedWave(w), "warning:"), [], what);

      const owed = publishedWave({ ...OPEN_QUESTION, ...REFINEMENT_ONLY }, 2, plan);
      const before = treeOf(owed.planFolder);
      const refused = finalizeOf(owed);
      assert.equal(refused.status, 3, `${what}: ${refused.stdout}${refused.stderr}`);
      assert.match(refused.stderr, /round 2 is still owed/, what);
      assert.deepEqual(treeOf(owed.planFolder), before, `${what}: nothing is written`);
    }
  });

  it("refuses, and writes nothing, when no entry of the section names the lens, and says which entry to add", () => {
    const cases = [
      ["no decision heading", decisionPlan(null)],
      ["a section that says None.", decisionPlan("None.")],
      ["None. followed by the attribution", decisionPlan("None. Asked by lens P1.")],
      ["a heading that only a code fence holds", `${decisionPlan(null)}\n\`\`\`\n${DECISIONS}\n\n${BLOCKED_ENTRY}\n\`\`\`\n`],
      ["an entry that names no lens", decisionPlan("1. Which API does Phase 1 call?")],
      ["an entry of lens P2", decisionPlan(BLOCKED_ENTRY.replace("P1", "P2"))],
      ["an entry of lens P10", decisionPlan(BLOCKED_ENTRY.replace("P1", "P10"))],
      ["an entry of lens P1-2", decisionPlan(BLOCKED_ENTRY.replace("P1", "P1-2"))],
      ["an incidental mention of the lens", decisionPlan("1. Phase 1 waits for this answer, and lens P1 was discussed.")],
      ["a bare attribution", decisionPlan("Asked by lens P1.")],
      ["a bare attribution in a list item", decisionPlan("1. Asked by lens P1.")],
      ["text after the attribution", decisionPlan(`${BLOCKED_ENTRY} See Phase 2.`)],
    ];
    for (const [what, plan] of cases) {
      const w = publishedWave(BLOCKED, 1, plan);
      const before = treeOf(w.planFolder);
      const result = finalizeOf(w);
      assert.equal(result.status, 3, `${what}: ${result.stdout}${result.stderr}`);
      assert.match(result.stderr, /lens P1 is blocked on A:P1: the owner's question is open: Which API does Phase 1 call\?/, what);
      assert.ok(result.stderr.includes('with an entry that names the lens ("Asked by lens P1.")'), `${what}: ${result.stderr}`);
      assert.ok(result.stderr.includes("under ## Decision needed from the user in plan.md"), what);
      assert.ok(result.stderr.includes("apply --record-later") && result.stderr.includes("never in plan.md directly"), what);
      assert.deepEqual(treeOf(w.planFolder), before, `${what}: nothing is written`);
    }
    const open = publishedWave(OPEN_QUESTION, 2, decisionPlan("1. Should the demo use the staging server?"));
    const result = finalizeOf(open);
    assert.equal(result.status, 3, result.stderr);
    assert.match(result.stderr, /lens P1 asks the owner a question that is still open: Should the demo use the staging server\?/);
    assert.ok(result.stderr.includes('("Asked by lens P1.")'), result.stderr);
  });

  it("refuses for the lens that no entry names when two lenses are open and one is listed, and lists both when both are named", () => {
    const w = publishedWave({ ...BLOCKED, ...BLOCKED_P2 }, 1, decisionPlan(BLOCKED_ENTRY));
    const before = treeOf(w.planFolder);
    const result = finalizeOf(w);
    assert.equal(result.status, 3, result.stdout + result.stderr);
    assert.match(result.stderr, /lens P2 is blocked on A:P2: the owner's question is open: Which file holds the router\?/);
    assert.ok(result.stderr.includes('("Asked by lens P2.")'), result.stderr);
    assert.deepEqual(treeOf(w.planFolder), before);

    const both = publishedWave({ ...BLOCKED, ...BLOCKED_P2 }, 1, decisionPlan(`${BLOCKED_ENTRY}\n2. Which file holds the router? Asked by lens P2.`));
    const done = finalizeOf(both);
    assert.equal(done.status, 0, done.stdout + done.stderr);
    assert.deepEqual(warningsOf(both, done).map((line) => /^warning: lens (P\d) is blocked on A:P\d, which no reviewer verified/.exec(line)?.[1]), ["P1", "P2"]);
  });

  it("reads plan.md once, and refuses a plan that changed or is gone after the publication before it looks at a blocked lens", () => {
    for (const [what, damage] of [
      ["changed", (path) => writeFileSync(path, `${readFileSync(path, "utf8")}\nedited elsewhere\n`)],
      ["removed", (path) => rmSync(path)],
    ]) {
      for (const [name, scripts] of [["a blocked lens", BLOCKED], ["no open lens", {}]]) {
        const w = publishedWave(scripts, 1, decisionPlan(BLOCKED_ENTRY));
        damage(join(w.planFolder, "plan.md"));
        const before = treeOf(w.planFolder);
        const result = finalizeOf(w);
        assert.equal(result.status, 3, `${what}, ${name}: ${result.stdout}${result.stderr}`);
        assert.match(result.stderr, /is not the plan that round 1 published: it changed after the publication/, `${what}, ${name}`);
        assert.doesNotMatch(result.stderr, /blocked|question|ENOENT|\n\s+at /, `${what}, ${name}: the plan pin refuses first, with no stack`);
        assert.deepEqual(treeOf(w.planFolder), before, `${what}, ${name}: nothing is written`);
      }
    }
  });

  it("takes the entry in through apply --record-later with the owner's authorization, changes only that entry, and then finalizes", () => {
    const w = publishedWave(BLOCKED, 1);
    const refused = finalizeOf(w);
    assert.equal(refused.status, 3, refused.stdout + refused.stderr);
    assert.match(refused.stderr, /lens P1 is blocked on A:P1/);
    const before = planNow(w);
    const entry = { authorization: "The owner approved listing the question on 2026-12-17.", edits: [{ id: "owner-1", label: "refinement", old: `${DECISIONS}\n\nNone.`, new: `${DECISIONS}\n\n${BLOCKED_ENTRY}` }] };
    const recorded = laterOf(w, entry);
    assert.equal(recorded.status, 0, recorded.stdout + recorded.stderr);
    assert.equal(planNow(w), before.replace(`${DECISIONS}\n\nNone.`, `${DECISIONS}\n\n${BLOCKED_ENTRY}`), "only the decision entry changed, not the None. of the network section");
    const generated = roundBytes(w);
    const result = finalizeOf(w);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(roundBytes(w), generated + LIMIT_MARKER);
    assert.deepEqual(warningsOf(w, result), [BLOCKED_WARNING]);
    assert.deepEqual(linesWith(checkedWave(w), "warning: lens P1 is blocked on A:P1"), [BLOCKED_WARNING]);
  });

  it("publishes the entry that a blocked reviewer proposed as a uniquely anchored replacement, and the gates then accept the lens as listed", () => {
    const attribution = edit("e1", `${DECISIONS}\n\nNone.`, `${DECISIONS}\n\n${BLOCKED_ENTRY}`, { label: "refinement" });
    const proposal = { P1: { after: (entry) => finished(reportFor(entry.obligations, { verdicts: { "A:P1": "blocked", "B:P1": "edit e1" }, edits: block([attribution]), questions: "Which API does Phase 1 call?" })) } };
    const w = publishedWave(proposal, 1);
    assert.ok(planNow(w).includes(`${DECISIONS}\n\n${BLOCKED_ENTRY}\n`), "the decision published the entry");
    assert.equal(decisionsListed(planNow(w), "P1"), true);
    assert.deepEqual(recordOf(roundBytes(w)).applied.map(({ id }) => id), ["P1/e1"]);
    const result = finalizeOf(w);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(warningsOf(w, result), [BLOCKED_WARNING]);
    assert.deepEqual(linesWith(checkedWave(w), "warning: lens P1 is blocked on A:P1"), [BLOCKED_WARNING]);
  });
});

describe("review-wave decisionsListed", () => {
  const plan = (body, { heading = DECISIONS, after = "" } = {}) => `# Plan\n\n## Phase 1: one\n\nText.\n\n${heading}\n\n${body}\n\n## End\n\n${after}\n`;
  const listed = (body, id = "P1", options) => decisionsListed(plan(body, options), id);

  it("lists a lens by an entry that ends with its attribution, in each form that the stored decision sections use", () => {
    for (const body of [
      "1. Which API does Phase 1 call? Asked by lens P1.",
      "2) Which API does Phase 1 call? Asked by lens P1.",
      "- Which API does Phase 1 call? Asked by lens P1.",
      "* Which API does Phase 1 call? Asked by lens P1.",
      "Which API does Phase 1 call? Asked by lens P1.",
      "Question: \"Which API does Phase 1 call?\" (asked 2026-12-17, unanswered) Asked by lens P1.",
      "1. Which API does Phase 1 call?\n   The plan waits for the answer. Asked by lens P1.",
      "1. Which API does Phase 1 call?\nAsked by lens P1.",
      "Which API\ndoes Phase 1 call?\nAsked by lens P1.",
      "1. Which API does Phase 1 call? Asked by lens P1.   ",
      "1. First question? Asked by lens P2.\n2. Which API does Phase 1 call? Asked by lens P1.\n3. Third? Asked by lens P3.",
    ]) assert.equal(listed(body), true, body);
    assert.equal(decisionsListed(plan("1. Which API does Phase 1 call?\nAsked by lens P1.").replaceAll("\n", "\r\n"), "P1"), true, "CRLF line ends");
    assert.equal(listed("1. Which API? Asked by lens O.", "O"), true, "a fixed lens");
  });

  it("does not list a lens by an entry that is empty, starts with None, holds only the attribution or has text after it", () => {
    for (const body of [
      "1. Asked by lens P1.",
      "2) Asked by lens P1.",
      "Asked by lens P1.",
      "- None. Asked by lens P1.",
      "None. Asked by lens P1.",
      "None of the functional points are open. Asked by lens P1.",
      "1. Which API does Phase 1 call? Asked by lens P1. See Phase 2.",
      "1. Which API does Phase 1 call? Asked by lens P1. See Phase two ok.",
      "1. Which API does Phase 1 call? Asked by lens P1.\nSee Phase 2.",
      "1. Which API does Phase 1 call? asked by lens P1.",
      "1. Which API does Phase 1 call? Asked by lens p1.",
      "1. Which API does Phase 1 call? Asked by lens P1",
      "1. Which API does Phase 1 call?Asked by lens P1.",
      "1. Which API does Phase 1 call? Phase 1 was Asked by lens P1 yesterday.",
      "1. Which API does Phase 1 call? lens P1 was discussed.",
      "1. Which API does Phase 1 call?\n2. Asked by lens P1.",
      "Which API does Phase 1 call?\n\nAsked by lens P1.",
      "1. Which API does Phase 1 call?\n\n   Asked by lens P1.",
      "Which API does Phase 1 call?\n```text\nan example\n```\nAsked by lens P1.",
      "1. Which API does Phase 1 call?\n### Notes\nAsked by lens P1.",
      "```text\n1. Which API does Phase 1 call? Asked by lens P1.\n```",
      "~~~\nWhich API does Phase 1 call? Asked by lens P1.\n~~~",
    ]) assert.equal(listed(body), false, body);
  });

  it("compares the lens id whole: P1 matches neither P10 nor P1-2, and a different lens is not listed", () => {
    assert.equal(listed("1. Which API? Asked by lens P10."), false);
    assert.equal(listed("1. Which API? Asked by lens P1-2."), false);
    assert.equal(listed("1. Which API? Asked by lens P1.", "P10"), false);
    assert.equal(listed("1. Which API? Asked by lens P1.", "P"), false);
    assert.equal(listed("1. Which API? Asked by lens XP1."), false);
    assert.equal(listed("1. Which API? Asked by lens P2."), false);
    assert.equal(listed("1. Which API? Asked by lens P1.\n2. Another? Asked by lens P10.", "P10"), true);
  });

  it("reads only the one level-2 decision heading outside code fences, up to the next level-2 heading", () => {
    const entry = "1. Which API does Phase 1 call? Asked by lens P1.";
    assert.equal(decisionsListed(`# Plan\n\n## Phase 1: one\n\n${entry}\n`, "P1"), false, "no heading");
    assert.equal(listed(entry, "P1", { heading: "### Decision needed from the user" }), false, "a level-3 heading");
    assert.equal(listed(entry, "P1", { heading: "## Decision needed" }), false, "another title");
    assert.equal(listed("None.", "P1", { after: entry }), false, "an entry of the next section");
    assert.equal(decisionsListed(`${plan(entry)}\n${DECISIONS}\n\nNone.\n`, "P1"), false, "two such headings");
    assert.equal(decisionsListed(`# Plan\n\n\`\`\`\n${DECISIONS}\n\n${entry}\n\`\`\`\n`, "P1"), false, "only in a fence");
    assert.equal(decisionsListed(`# Plan\n\n\`\`\`\n${DECISIONS}\n\`\`\`\n\n${DECISIONS}\n\n${entry}\n`, "P1"), true, "a fenced copy next to the real heading");
    assert.equal(decisionsListed(`# Plan\n\n${DECISIONS}\n\n${entry}\n\n### Notes\n\nmore\n`, "P1"), true, "a subordinate heading after the entry");
  });
});

// ---- the checker on a round with later edits ----

/** A recorded round whose record `mutate` changed, with the round file, the journal and the ledger made to agree with it: only the record is wrong. */
function retampered(mutate) {
  const w = publishedWave({}, 1);
  assert.equal(laterOf(w, LATER).status, 0);
  const record = recordOf(roundBytes(w));
  mutate(record);
  const bytes = renderRound(record);
  writeFileSync(join(w.planFolder, ROUND), bytes);
  const journal = JSON.parse(readFileSync(journalPath(w), "utf8"));
  writeFileSync(journalPath(w), JSON.stringify({ ...journal, roundSha256: sha256(bytes) }, null, 2));
  const ledger = w.ledger();
  ledger.waves["1"].published.roundSha256 = sha256(bytes);
  writeFileSync(ledgerPath(w), JSON.stringify(ledger, null, 2));
  return w;
}
const failedCheck = (w) => {
  const result = checkedWave(w);
  assert.notEqual(result.status, 0, "the checker must reject it");
  return result.stdout + result.stderr;
};

describe("check-plan on a round with later edits", () => {
  it("rejects a record whose later edits are not a chain from the published plan that replays to the plan it states", () => {
    const cases = [
      ["no authorization", (record) => { record.later[0].authorization = " "; }, /authorization/],
      ["a chain that does not start from the published plan", (record) => { record.later[0].planBefore = "0".repeat(64); }, /does not start from/],
      ["a plan that its edits do not give", (record) => { record.later[0].planAfter = "1".repeat(64); }, /another plan/],
      ["an edit whose old text is not in the plan", (record) => { record.later[0].edits[0].old = "no such text"; }, /exactly once/],
      ["a label that is neither blocker nor refinement", (record) => { record.later[0].edits[0].label = "nit"; }, /label/],
    ];
    for (const [what, mutate, expected] of cases) assert.match(failedCheck(retampered(mutate)), expected, what);
  });

  it("rejects a journal that does not list the later edits of the record, or lists one that is not committed", () => {
    for (const [what, change, expected] of [
      ["a change that the journal does not list", (journal) => { journal.later = []; }, /later/],
      ["a change that is not committed", (journal) => { journal.later = journal.later.map((item) => ({ ...item, state: "pending" })); }, /--recover|committed/],
    ]) {
      const w = publishedWave({}, 1);
      assert.equal(laterOf(w, LATER).status, 0);
      const journal = JSON.parse(readFileSync(journalPath(w), "utf8"));
      change(journal);
      writeFileSync(journalPath(w), JSON.stringify(journal, null, 2));
      assert.match(failedCheck(w), expected, what);
    }
  });

  it("takes the plan that the last change left as the published one: the whole run check does not ask to record it again", () => {
    const w = publishedWave({}, 1);
    assert.equal(laterOf(w, LATER).status, 0);
    assert.equal(finalizeOf(w).status, 0);
    const all = spawnSync(process.execPath, [CHECK_SCRIPT, w.planFolder, "all", "--rounds", "1", "--mode", "wave", "--verify-reviewed-plan"], { encoding: "utf8" });
    const output = all.stdout + all.stderr;
    assert.doesNotMatch(output, /bytes differ from the plan that round/, output);
    assert.doesNotMatch(output, /04-review-round-1\.md/, output);
    assert.match(output, /no round saw them|not independently reviewed/, "the edits that no round saw are named, as a warning");
    writeFileSync(join(w.planFolder, "plan.md"), `${planNow(w)}\nedited elsewhere\n`);
    assert.match(spawnSync(process.execPath, [CHECK_SCRIPT, w.planFolder, "all", "--rounds", "1", "--mode", "wave", "--verify-reviewed-plan"], { encoding: "utf8" }).stdout, /bytes differ from the plan that round 1 published/);
  });

  it("scopes the confirmation round to the whole plan after a later edit, and calls for one after a later [blocker] only", () => {
    const blocker = publishedWave({}, 2);
    assert.equal(laterOf(blocker, { ...LATER, edits: [{ ...LATER.edits[0], label: "blocker" }] }).status, 0);
    assert.match(finalizeOf(blocker).stderr, /round 2/, "a round with edits still owed cannot stop early");
    const next = join(blocker.dir, "snapshot-2");
    mkdirSync(next);
    writeFileSync(join(next, "plan.md"), readFileSync(join(blocker.planFolder, "plan.md")));
    const second = blocker.start(["--rounds", "2", "--confirm-since", blocker.snapshot], { round: 2, snapshot: next });
    assert.equal(second.status, 0, second.stdout + second.stderr);
    const ids = Object.keys(blocker.ledger().waves["2"].lenses);
    assert.ok(ids.includes("P1") && ids.every((id) => !id.startsWith("K")), `the whole plan is confirmed: ${ids}`);

    const refinement = publishedWave({}, 2);
    assert.equal(laterOf(refinement, LATER).status, 0);
    const other = join(refinement.dir, "snapshot-2");
    mkdirSync(other);
    writeFileSync(join(other, "plan.md"), readFileSync(join(refinement.planFolder, "plan.md")));
    const refused = refinement.start(["--rounds", "2", "--confirm-since", refinement.snapshot], { round: 2, snapshot: other });
    assert.equal(refused.status, 3);
    assert.match(refused.stderr, /no confirmation round/);
  });
});

// ---- the commands of the OpenCode-rendered skill, run as the skill writes them ----

const renderedSkill = async () => (await loadCatalog()).skills.find((s) => s.id === "make-plan").content;
const KINDS = {
  start: /review-wave\.mjs start (?!.*--confirm-since).*--model <reviewer>$/,
  collect: /review-wave\.mjs collect /,
  preview: /review-wave\.mjs apply .*--dry-run$/,
  publication: /review-wave\.mjs apply .*--decision <decision file>$/,
  finalization: /review-wave\.mjs apply .*--finalize$/,
  roundCheck: /check-plan\.mjs <plan folder> review --round <n> --mode wave$/,
};

/** The wave of a plan, driven only by the commands that the rendered skill documents: they carry no `--opencode`, `--db` or `--model` of a test, so the fake `opencode` is on PATH and the history is where OpenCode keeps it. */
function documentedRun(text, w) {
  const bin = join(w.dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "opencode"), FAKE_WAVE);
  chmodSync(join(bin, "opencode"), 0o755);
  const data = join(w.dir, "xdg");
  const env = { ...process.env, OPENCODE_SESSION_ID: "ses_parent", FAKE_LOG: join(w.dir, "calls.jsonl"), APANA_WAVE_BUDGET_FILE: w.budgetFile, XDG_DATA_HOME: data, PATH: `${bin}${delimiter}${process.env.PATH}` };
  const values = { "plan folder": w.planFolder, n: "1", "snapshot folder": w.snapshot, "checkout path": "/x", "configured count": "1", reviewer: "stub/m#high", "decision file": join(w.dir, "decision.json") };
  const line = (kind) => {
    const found = text.split("\n").map((raw) => raw.trim()).filter((raw) => /^node \S+\/(review-wave|check-plan)\.mjs /.test(raw) && KINDS[kind].test(raw));
    assert.equal(found.length, 1, `exactly one documented command for ${kind}`);
    return found[0];
  };
  const run = (kind, { without = [], extra = {} } = {}) => {
    let command = line(kind);
    for (const flag of without) command = command.replace(` ${flag}`, "");
    for (const [name, value] of Object.entries({ ...values, ...extra })) command = command.replaceAll(`<${name}>`, value);
    assert.equal(/<[^>]+>/.test(command), false, `every placeholder is filled in: ${command}`);
    return spawnSync(process.execPath, command.split(" ").slice(1), { encoding: "utf8", env });
  };
  /** Puts the histories where `collect` reads them without `--db`: $XDG_DATA_HOME/opencode/opencode.db. */
  const store = (sessions) => {
    mkdirSync(join(data, "opencode"), { recursive: true });
    copyFileSync(database(w, sessions), join(data, "opencode", "opencode.db"));
  };
  return { run, store, env };
}

describe("the commands documented in the OpenCode-rendered skill", () => {
  it("run as written, on the fake server and history: start, collect, preview, publication, the round check and finalization", async () => {
    const w = waveWorkspace({ plan: markedPlan() });
    const doc = documentedRun(await renderedSkill(), w);

    const started = doc.run("start");
    assert.equal(started.status, 0, started.stdout + started.stderr);
    const printed = w.lines(started);
    assert.deepEqual(printed.filter((line) => line.lens).map((line) => [line.lens, line.ok, line.verified]), ["P1", "P2", "P3", "P4", "V", "N", "O"].map((id) => [id, true, true]));
    assert.equal(printed.at(-1).complete, true);
    assert.equal(w.calls().length, 14);

    const early = doc.run("collect");
    assert.equal(early.status, 3, "the skill says a refused collect exits 3; with no history to read every attempt stays as it was");
    assert.match(early.stderr, /cannot read the OpenCode history/);

    doc.store(histories(w, REFINEMENT_ONLY));
    const collected = doc.run("collect");
    assert.equal(collected.status, 0, collected.stdout + collected.stderr);
    assert.equal(summaryOf(w.lines(collected)).complete, true);

    const preview = doc.run("preview");
    assert.equal(preview.status, 0, preview.stdout + preview.stderr);
    const { digest } = w.lines(preview).find((line) => line.preview);
    assert.ok(readFileSync(join(w.planFolder, "plan.md"), "utf8") === w.plan, "the preview writes nothing");
    writeFileSync(join(w.dir, "decision.json"), JSON.stringify({ preview: digest, skip: [], select: [] }));
    const published = doc.run("publication");
    assert.equal(published.status, 0, published.stdout + published.stderr);
    assert.match(readFileSync(join(w.planFolder, "plan.md"), "utf8"), /marker-2 changed/);

    const checked = doc.run("roundCheck");
    assert.equal(checked.status, 0, checked.stdout + checked.stderr);
    const generated = readFileSync(join(w.planFolder, ROUND), "utf8");
    const finalized = doc.run("finalization");
    assert.equal(finalized.status, 0, finalized.stdout + finalized.stderr);
    assert.equal(readFileSync(join(w.planFolder, ROUND), "utf8"), generated + LIMIT_MARKER);
    assert.equal(doc.run("roundCheck").status, 0, "the checker accepts the finalized round");
  });

  it("with no reviewer setting the documented start has no --model and refuses, and sends nothing", async () => {
    const w = waveWorkspace();
    const doc = documentedRun(await renderedSkill(), w);
    const refused = doc.run("start", { without: ["--model <reviewer>"] });
    assert.equal(refused.status, 3, refused.stdout + refused.stderr);
    assert.match(refused.stderr, /cannot establish the model of the reviewers/);
    assert.deepEqual(w.calls(), []);
    assert.equal(existsSync(join(w.planFolder, "wave.json")), false);
  });

  it("with no list of files read in the snapshot the documented start still starts every lens, and no brief has the list", async () => {
    const w = waveWorkspace({ files: null });
    const doc = documentedRun(await renderedSkill(), w);
    const started = doc.run("start");
    assert.equal(started.status, 0, started.stdout + started.stderr);
    const prompts = w.calls().filter((call) => call.path.endsWith("/prompt"));
    assert.equal(prompts.length, 7);
    for (const call of prompts) assert.equal(call.body.text.includes("## The list of files read"), false);
  });

  it("an uncertain launch is not sent again by the documented start, `collect` waits (exit 4) and then reconciles it from the history", async () => {
    const w = waveWorkspace({ plan: markedPlan() });
    const doc = documentedRun(await renderedSkill(), w);
    doc.env.FAKE_DIE_PROMPT = "P2";
    const interrupted = doc.run("start");
    assert.equal(interrupted.status, 3, interrupted.stdout + interrupted.stderr);
    assert.deepEqual(w.lines(interrupted).filter((line) => line.ok === false).map((line) => [line.lens, line.uncertain]), [["P2", true]]);
    const sent = w.calls().length;

    delete doc.env.FAKE_DIE_PROMPT;
    const again = doc.run("start");
    assert.equal(again.status, 3, "P2 is still uncertain");
    assert.equal(w.calls().length, sent, "the prompt of an uncertain lens is not sent again");

    doc.store(histories(w, { P2: { absent: true } }));
    const waiting = doc.run("collect");
    assert.equal(waiting.status, 4, waiting.stdout + waiting.stderr);
    assert.equal(byLens(w.lines(waiting)).P2.state, "uncertain");

    doc.store(histories(w));
    const reconciled = doc.run("collect");
    assert.equal(reconciled.status, 0, reconciled.stdout + reconciled.stderr);
    assert.equal(byLens(w.lines(reconciled)).P2.state, "accepted");
    assert.equal(w.calls().length, sent, "reconciling reads the history and sends nothing");
  });
});

// ---- the repair of a rejected report: one more prompt to the child that wrote it, then a fresh child, at most three attempts ----

const REPAIR_HEADING = "### The repair prompt";
const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const attemptOf = (w, lens, n, round = 1) => w.ledger().waves[String(round)].lenses[lens].attempts[n - 1];
const attemptsOf = (w, lens, round = 1) => w.ledger().waves[String(round)].lenses[lens].attempts;
const isPrompt = (call) => call.method === "POST" && /\/prompt$/.test(call.path);
const isCreate = (call) => call.method === "POST" && call.path === "/api/session";
const promptsTo = (calls, sessionID) => calls.filter((call) => isPrompt(call) && call.path === `/api/session/${sessionID}/prompt`);
/** The text that `start` sent under the message id `id`, the first time it did. */
const sentText = (w, id) => w.calls().find((call) => isPrompt(call) && call.body.id === id)?.body.text;
const syntheticRow = (id, text = "a message that no user wrote") => ({ id, type: "synthetic", data: { time: { created: 1 }, text } });
/** What the child of attempt `n` holds once `collect` rejected it: its prompt, the reply that `collect` kept as the candidate, and the end of that run. */
const turnOf = (w, lens, n, round = 1) => {
  const attempt = attemptOf(w, lens, n, round);
  return [promptRow(attempt.promptID, sentText(w, attempt.promptID)), ...finished(readFileSync(attempt.candidatePath, "utf8"))];
};
const said = (result) => `${result.stdout}${result.stderr}`;
const MODEL = { providerID: "stub", id: "m", variant: "high" };

/** The report of lens V without the verdict line of its last obligation: complete, successful, and unusable for that one reason. */
const REJECTED_TEXT = (entry) => reportFor(entry.obligations).replace(/^- C:end-to-end: .*\n/m, "");
const REJECTED_V = { V: { after: (entry) => finished(REJECTED_TEXT(entry)) } };
const RETRY_EDIT = edit("e1", "marker-3", "marker-3 repaired", { label: "refinement" });
/** The corrected report: every verdict, and one real refinement that the first verdict names. */
const REPAIRED_TEXT = (entry) => reportFor(entry.obligations, { verdicts: { [entry.obligations[0]]: "edit e1" }, edits: block([RETRY_EDIT]) });
const REPAIRED = (entry) => finished(REPAIRED_TEXT(entry));
const FAILED_AFTER = () => [{ type: "assistant", data: { time: { created: 2, completed: 3 }, content: [], finish: "error", error: { type: "provider.invalid-request", message: "stub failure" } } }, idleRow("failed", { type: "provider.invalid-request", message: "stub failure" })];

/**
 * The host of one case: every `start` and `collect` of it run on the same route and read the same database.
 * `default`: its own XDG_DATA_HOME (and an empty HOME) and no route evidence, so that no database of the machine is read; the database is rebuilt at `$XDG_DATA_HOME/opencode/opencode.db`.
 * `route`: the operator's route evidence, whose database is rebuilt in place and keeps the parent row.
 */
function hostOf(w, mode = "default") {
  if (mode === "route") {
    const route = routeOf(w);
    const parent = { id: "ses_parent", parent: null, directory: "/x", model: null, messages: [] };
    return {
      mode, env: route.env, db: route.db,
      store: (sessions) => database(w, [parent, ...sessions]),
      start: (args = [], options = {}) => w.start(args, { ...options, env: { ...route.env, ...options.env } }),
      collect: (args = [], options = {}) => collectOf(w, null, args, { ...options, env: { ...route.env, ...options.env } }),
    };
  }
  const data = join(w.dir, "xdg");
  const home = join(w.dir, "home");
  mkdirSync(home, { recursive: true });
  const env = { XDG_DATA_HOME: data, HOME: home, APANA_WAVE_ROUTE_FILE: "" };
  const db = join(data, "opencode", "opencode.db");
  return {
    mode, env, db,
    store(sessions) {
      mkdirSync(dirname(db), { recursive: true });
      rmSync(db, { force: true });
      copyFileSync(database(w, sessions), db);
    },
    start: (args = [], options = {}) => w.start(args, { ...options, env: { ...env, ...options.env } }),
    collect: (args = [], options = {}) => collectOf(w, null, args, { ...options, env: { ...env, ...options.env } }),
  };
}

const LAYOUT_FILES = ["skills/make-plan/scripts/review-wave.mjs", "skills/review-diff/scripts/start-reviewer.mjs", "skills/make-plan/SKILL.md", "skills/make-plan/scripts/opencode-reads.py", "skills/compact-handoff/scripts/opencode_source.py", "skills/compact-handoff/scripts/compact_context.py"];
/**
 * A copy of the scripts and the skill that `review-wave.mjs` reads, each in its own relative place (it imports `../../review-diff/scripts/start-reviewer.mjs`, reads `../SKILL.md` and runs
 * `opencode-reads.py`, which loads `opencode_source.py` and `compact_context.py`): a case can change the skill there and leave the checkout alone. Every `start` of such a case runs from here,
 * because `${CLAUDE_SKILL_DIR}` in a section embeds the folder of the script, and a second folder would be a second cause of a changed brief.
 */
function isolatedLayout(w) {
  const root = join(w.dir, "layout");
  for (const file of LAYOUT_FILES) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    copyFileSync(join(REPO, file), join(root, file));
  }
  const skill = join(root, "skills/make-plan/SKILL.md");
  return { root, script: join(root, LAYOUT_FILES[0]), skill, text: () => readFileSync(skill, "utf8"), write: (text) => writeFileSync(skill, text) };
}
/** Changes the text of the section under `heading` in the skill of `layout` only; returns the original skill text, to restore it. */
function changeSection(layout, heading, change) {
  const original = layout.text();
  const section = markdownSection(original, heading).replace(/\n$/, "");
  assert.equal(original.split(section).length, 2, `${heading} occurs once in the skill`);
  layout.write(original.replace(section, () => change(section)));
  return original;
}

/** The section of the skill under the repair heading, without that heading line. */
const repairBody = (skill = SKILL) => markdownSection(skill, REPAIR_HEADING).split("\n").slice(1).join("\n").trim();
/**
 * The outgoing text of a repair prompt: the `### The repair prompt` section of the skill, then the reason of the rejected attempt as one line, flattened and cut at 500 characters
 * with `[shortened]` after it when it was cut. The script carries no reviewer text of its own, so the section is read from `skill`.
 */
function assertRepairText(text, reason, skill = SKILL) {
  const body = repairBody(skill);
  assert.ok(body.length > 0, "the skill has a repair section");
  const at = text.indexOf(body);
  assert.ok(at >= 0, `the repair text holds the repair section: ${text.slice(0, 200)}`);
  assert.ok(["", REPAIR_HEADING].includes(text.slice(0, at).trim()), `nothing but the heading comes before the section: ${text.slice(0, at)}`);
  const tail = text.slice(at + body.length).trim();
  const flat = reason.replace(/\s+/g, " ").trim();
  const shown = flat.slice(0, 500);
  assert.ok(tail.includes(shown), `the reason is in the text that follows the section: ${tail.slice(0, 300)}`);
  assert.equal(tail.split("\n").filter((line) => line.includes(shown.slice(0, 40))).length, 1, "the reason is one line");
  assert.ok(tail.length < 800, `the reason is bounded: ${tail.length} characters`);
  if (flat.length > 500) {
    assert.ok(tail.includes("[shortened]"), "a reason that was cut says so");
    assert.equal(tail.includes(flat.slice(0, 501)), false, "the reason is cut at 500 characters");
  } else assert.equal(tail.includes("[shortened]"), false);
}

/** A wave whose lens V (alone, started with --only, or every lens when `all`) had its first report rejected on the host: the state in which a repair is eligible. */
function rejectedWave({ mode = "default", all = false, layout = false, scripts = REJECTED_V, workspace = {} } = {}) {
  const w = waveWorkspace({ plan: markedPlan(), ...workspace });
  const host = hostOf(w, mode);
  const iso = layout ? isolatedLayout(w) : null;
  const run = (args = [], options = {}) => host.start(args, { ...(iso ? { script: iso.script } : {}), ...options });
  const only = all ? [] : ["--only", "V"];
  assert.equal(run(only).status, 0);
  host.store(histories(w, scripts));
  const collected = host.collect(only);
  assert.equal(collected.status, 3, said(collected));
  return { w, host, run, only, layout: iso, source: attemptOf(w, "V", 1) };
}
/** `start --only V` on the repair of the rejected wave, then the database as the child holds it after the repair: `after` is the reply to the repair, `before` what precedes its prompt. */
function repairStarted(state, { env = {}, before, after = REPAIRED } = {}) {
  const sent = state.w.calls().length;
  const started = state.run(["--only", "V"], { env });
  return { started, added: state.w.calls().slice(sent), history: () => state.host.store(histories(state.w, { V: { before: before ?? turnOf(state.w, "V", state.source.n), after } })) };
}

describe("review-wave start: the repair of a rejected report", () => {
  for (const mode of ["default", "route"]) {
    it(`(a) sends one prompt to the child that wrote the rejected report, with a new id, the repair section and its reason, and no create (${mode} route)`, () => {
      const w = waveWorkspace({ plan: markedPlan() });
      const host = hostOf(w, mode);
      assert.equal(host.start().status, 0);
      host.store(histories(w, REJECTED_V));
      const first = host.collect();
      assert.equal(first.status, 3, said(first));
      const rejected = byLens(w.lines(first)).V;
      assert.equal(rejected.state, "unusable", "the first rejection is collected from the database of this host");
      assert.match(rejected.reason, /no verdict line for C:end-to-end/);
      assert.deepEqual(summaryOf(w.lines(first)).accepted, ["P1", "P2", "P3", "P4", "N", "O"]);
      const source = attemptOf(w, "V", 1);
      const before = w.ledger();
      const sent = w.calls().length;

      const repair = host.start(["--only", "V"]);
      assert.equal(repair.status, 0, said(repair));
      const added = w.calls().slice(sent);
      assert.deepEqual(added.map((call) => `${call.method} ${call.path}`), [...(mode === "route" ? ["GET /api/session/ses_parent"] : []), `POST /api/session/${source.sessionID}/prompt`], "one prompt to the first child and no create, after the one read that a route needs");
      if (mode === "route") assert.equal(added.every((call) => call.server === SERVER), true);
      const posted = added.at(-1);
      const after = w.ledger();
      const attempts = after.waves["1"].lenses.V.attempts;
      assert.equal(attempts.length, 2);
      const [one, two] = attempts;
      for (const key of ["sessionID", "promptID", "outcome", "error", "candidatePath", "candidateSha256"]) assert.equal(one[key], source[key], `the source attempt keeps its ${key}`);
      assert.deepEqual({ n: two.n, sessionID: two.sessionID, repairOf: two.repairOf, title: two.title, create: two.create, prompt: two.prompt, createSends: two.createSends, promptSends: two.promptSends }, { n: 2, sessionID: one.sessionID, repairOf: 1, title: one.title, create: "ok", prompt: "ok", createSends: 0, promptSends: 1 });
      assert.match(two.promptID, /^msg_[A-Za-z0-9]{20,}$/);
      assert.notEqual(two.promptID, one.promptID);
      assert.equal(posted.body.id, two.promptID);
      assert.deepEqual(after.used, { attempts: before.used.attempts + 1, createPosts: before.used.createPosts, promptPosts: before.used.promptPosts + 1 });
      assert.deepEqual(Object.keys(after.waves["1"].lenses), Object.keys(before.waves["1"].lenses));
      for (const id of ["P1", "P2", "P3", "P4", "N", "O"]) assert.deepEqual(after.waves["1"].lenses[id], before.waves["1"].lenses[id], `${id} was not started again`);
      const line = byLens(w.lines(repair)).V;
      assert.deepEqual([line.ok, line.attempt, line.sessionID, line.verified], [true, 2, one.sessionID, true]);
      assert.equal(two.briefSha256, sha256(posted.body.text), "the record carries the digest of the repair text");
      assert.equal(two.chars, posted.body.text.length);
      assertRepairText(posted.body.text, one.error);
      assert.equal(one.repairable, true, "collect marked the rejected reply as one that a repair may follow");
    });
  }

  it("(a) does not read a database of the machine: the child that the repair is checked against is the one in the database of the host, and an unreadable one refuses before any POST", () => {
    const { w, host, source } = rejectedWave();
    const home = join(w.dir, "home");
    assert.deepEqual(readdirSync(home), [], "the machine's own HOME holds no OpenCode data");
    for (const [what, damage] of [["a database that is gone", () => rmSync(host.db)], ["a file that is not a database", () => writeFileSync(host.db, "not a database")]]) {
      damage();
      const ledger = readFileSync(join(w.planFolder, "wave.json"), "utf8");
      const sent = w.calls().length;
      const refused = host.start(["--only", "V"]);
      assert.equal(refused.status, 3, `${what}: ${said(refused)}`);
      assert.equal(w.calls().length, sent, `${what}: nothing is transmitted`);
      assert.equal(readFileSync(join(w.planFolder, "wave.json"), "utf8"), ledger, `${what}: no counter and no record changes`);
      assert.equal(attemptOf(w, "V", 1).sessionID, source.sessionID);
      host.store(histories(w, REJECTED_V));
    }
  });

  it("(b) accepts the reply to the repair byte for byte, indexes it as the lens's report, and apply publishes the round and the checker exits 0", () => {
    const state = rejectedWave({ all: true });
    const { w, host, source } = state;
    const repair = repairStarted(state);
    assert.equal(repair.started.status, 0, said(repair.started));
    repair.history();
    const second = host.collect();
    assert.equal(second.status, 0, said(second));
    const entry = w.ledger().waves["1"].lenses.V;
    const reply = REPAIRED_TEXT(entry);
    const line = byLens(w.lines(second)).V;
    assert.deepEqual([line.state, line.ok, line.attempt, line.sessionID], ["accepted", true, 2, source.sessionID]);
    assert.equal(readFileSync(join(w.snapshot, "reports", "V.md"), "utf8"), reply, "the report of the lens is the reply to the repair, byte for byte");
    assert.equal(readFileSync(join(w.snapshot, "reports", "attempts", "V-2.md"), "utf8"), reply);
    assert.equal(readFileSync(join(w.snapshot, "reports", "attempts", "V-1.md"), "utf8"), readFileSync(source.candidatePath, "utf8"), "the rejected reply stays as evidence of the first attempt");
    const [one, two] = entry.attempts;
    assert.deepEqual([one.outcome, two.outcome, two.reportSha256, two.promptID === source.promptID], ["unusable", "accepted", sha256(reply), false]);
    assert.equal(summaryOf(w.lines(second)).complete, true);

    const preview = previewOf(w);
    assert.deepEqual([preview.complete, preview.applied.map((item) => item.id)], [true, ["V/e1"]]);
    const published = decide(w, { preview: preview.digest, skip: [], select: [] });
    assert.equal(published.status, 0, said(published));
    assert.ok(readFileSync(join(w.planFolder, "plan.md"), "utf8").includes("marker-3 repaired"), "the refinement of the repaired report is in the plan");
    const record = recordOf(readFileSync(join(w.planFolder, ROUND), "utf8"));
    assert.deepEqual(record.reports.find((report) => report.lens === "V"), { lens: "V", path: "wave/round-1/reports/V.md", sha256: sha256(reply), attempt: 2, sessionID: source.sessionID, promptID: two.promptID, blocked: [], questions: null });
    const checked = checkedWave(w);
    assert.equal(checked.status, 0, checked.stdout + checked.stderr);
  });
});

describe("review-wave start: after a rejected repair, a fresh child", () => {
  /** A wave whose first report and whose repair were both rejected: `start --only V` can only start a fresh child now. */
  function repairRejected(options = {}) {
    const state = rejectedWave({ all: true, ...options });
    const repair = repairStarted(state);
    assert.equal(repair.started.status, 0, said(repair.started));
    state.host.store(histories(state.w, { V: { before: turnOf(state.w, "V", 1), after: (entry) => finished(REJECTED_TEXT(entry)) } }));
    const collected = state.host.collect(["--only", "V"]);
    assert.equal(collected.status, 3, said(collected));
    assert.equal(byLens(state.w.lines(collected)).V.state, "unusable");
    return state;
  }

  it("(c) starts a fresh child with the original full brief and new ids, accepts its valid third report with an applicable edit, publishes the round and the checker exits 0", () => {
    const state = repairRejected();
    const { w, host, source } = state;
    const used = w.ledger().used;
    const sent = w.calls().length;
    const fresh = host.start(["--only", "V"]);
    assert.equal(fresh.status, 0, said(fresh));
    const added = w.calls().slice(sent);
    assert.deepEqual(added.map((call) => `${call.method} ${call.path.replace(/ses_\w+/, "ses_X")}`), ["POST /api/session", "POST /api/session/ses_X/prompt"], "a create and a prompt for a child of its own");
    const [one, two, three] = attemptsOf(w, "V");
    assert.deepEqual([two.repairOf, three.n, three.repairOf], [1, 3, undefined]);
    assert.equal(new Set([one.sessionID, three.sessionID]).size, 2, "a new child");
    assert.equal(new Set([one.promptID, two.promptID, three.promptID]).size, 3, "three distinct prompt ids");
    assert.equal(added[0].body.id, three.sessionID);
    assert.deepEqual(added[0].body.model, MODEL, "the child carries the approved model");
    assert.equal(added[1].body.text, sentText(w, source.promptID), "the original full brief, byte for byte, not the repair text");
    assert.equal(three.briefSha256, source.briefSha256);
    assert.deepEqual(w.ledger().used, { attempts: used.attempts + 1, createPosts: used.createPosts + 1, promptPosts: used.promptPosts + 1 });

    host.store(histories(w, { V: { after: REPAIRED } }));
    const collected = host.collect();
    assert.equal(collected.status, 0, said(collected));
    assert.equal(byLens(w.lines(collected)).V.attempt, 3);
    const reply = REPAIRED_TEXT(w.ledger().waves["1"].lenses.V);
    assert.equal(readFileSync(join(w.snapshot, "reports", "V.md"), "utf8"), reply);
    const preview = previewOf(w);
    assert.deepEqual([preview.complete, preview.applied.map((item) => item.id)], [true, ["V/e1"]]);
    assert.equal(decide(w, { preview: preview.digest, skip: [], select: [] }).status, 0);
    assert.ok(readFileSync(join(w.planFolder, "plan.md"), "utf8").includes("marker-3 repaired"), "the edit of the third report is in the plan");
    assert.equal(recordOf(readFileSync(join(w.planFolder, ROUND), "utf8")).reports.find((report) => report.lens === "V").attempt, 3);
    const checked = checkedWave(w);
    assert.equal(checked.status, 0, checked.stdout + checked.stderr);
    const again = host.start(["--only", "V"]);
    assert.equal(again.status, 0, said(again));
    assert.equal(w.calls().length, sent + 2, "the accepted third attempt is replayed: no fourth attempt, no POST");
  });

  it("(c) refuses a fourth POST and publication when the third report is rejected too", () => {
    const state = repairRejected();
    const { w, host } = state;
    assert.equal(host.start(["--only", "V"]).status, 0);
    host.store(histories(w, REJECTED_V));
    const collected = host.collect(["--only", "V"]);
    assert.equal(collected.status, 3, said(collected));
    assert.equal(byLens(w.lines(collected)).V.state, "unusable");
    assert.equal(attemptsOf(w, "V").length, 3);
    const sent = w.calls().length;
    const ledger = readFileSync(join(w.planFolder, "wave.json"), "utf8");
    const fourth = host.start(["--only", "V"]);
    assert.equal(fourth.status, 3, said(fourth));
    assert.match(said(fourth), /attempt/);
    assert.equal(w.calls().length, sent, "no POST for a fourth attempt");
    assert.equal(readFileSync(join(w.planFolder, "wave.json"), "utf8"), ledger, "nothing is reserved");

    const preview = previewOf(w);
    assert.deepEqual([preview.complete, preview.missing], [false, ["V"]]);
    const folder = treeOf(w.planFolder);
    const refused = decide(w, { preview: preview.digest, skip: [], select: [] });
    assert.equal(refused.status, 3, said(refused));
    assert.match(refused.stderr, /V/);
    assert.deepEqual(treeOf(w.planFolder), folder, "publication wrote nothing");
  });

  it("(c) runs the same sequence in a confirmation round: its own accepted prompt binding, retained report and published edit, and no lens that was accepted is started again", () => {
    const w = waveWorkspace({ plan: markedPlan(), budget: { version: 1, approvals: [{ model: "stub/m#high", rounds: 2, maxAttempts: 32, maxCreatePosts: 32, maxPromptPosts: 32 }] } });
    const host = hostOf(w);
    assert.equal(host.start(["--rounds", "2"]).status, 0);
    // a blocker outside the phases: the confirmation round covers the whole plan, with the lenses of the plan again
    const outside = edit("e1", "Request, verbatim: do it.", "Request, verbatim: do it twice.");
    host.store(histories(w, { O: withEdits(outside) }));
    assert.equal(host.collect().status, 0);
    const published = decide(w, { preview: previewOf(w).digest, skip: [], select: [] });
    assert.equal(published.status, 0, said(published));
    const roundOne = readFileSync(join(w.planFolder, ROUND), "utf8");

    const next = join(w.dir, "snapshot-2");
    mkdirSync(next);
    writeFileSync(join(next, "plan.md"), readFileSync(join(w.planFolder, "plan.md")));
    const second = host.start(["--rounds", "2", "--confirm-since", w.snapshot], { round: 2, snapshot: next });
    assert.equal(second.status, 0, said(second));
    assert.deepEqual(Object.keys(w.ledger().waves["2"].lenses), LENS_IDS, "the confirmation round has the lenses of the whole plan");
    host.store(histories(w, REJECTED_V, 2));
    const collected = host.collect([], { round: 2, snapshot: next });
    assert.equal(collected.status, 3, said(collected));
    assert.equal(byLens(w.lines(collected)).V.state, "unusable");
    assert.deepEqual(summaryOf(w.lines(collected)).accepted, ["P1", "P2", "P3", "P4", "N", "O"]);

    const lenses = w.ledger().waves["2"].lenses;
    const sent = w.calls().length;
    const repair = host.start(["--rounds", "2", "--only", "V", "--confirm-since", w.snapshot], { round: 2, snapshot: next });
    assert.equal(repair.status, 0, said(repair));
    const added = w.calls().slice(sent);
    assert.deepEqual(added.map((call) => `${call.method} ${call.path}`), [`POST /api/session/${lenses.V.attempts[0].sessionID}/prompt`], "one prompt to the child of round 2, nothing else: the accepted lenses are not started again");
    for (const id of ["P1", "P2", "P3", "P4", "N", "O"]) assert.deepEqual(w.ledger().waves["2"].lenses[id], lenses[id], `${id} is as it was`);
    host.store(histories(w, { V: { before: turnOf(w, "V", 1, 2), after: REPAIRED } }, 2));
    const repaired = host.collect([], { round: 2, snapshot: next });
    assert.equal(repaired.status, 0, said(repaired));
    const [one, two] = attemptsOf(w, "V", 2);
    assert.deepEqual([two.repairOf, two.sessionID, two.outcome], [1, one.sessionID, "accepted"]);
    assert.notEqual(one.sessionID, attemptOf(w, "V", 1, 1).sessionID, "the child of round 2 is not the one of round 1");
    const reply = REPAIRED_TEXT(w.ledger().waves["2"].lenses.V);
    assert.equal(readFileSync(join(next, "reports", "V.md"), "utf8"), reply);

    const preview = previewOf(w, [], 2, next);
    assert.deepEqual([preview.complete, preview.applied.map((item) => item.id)], [true, ["V/e1"]]);
    assert.equal(decide(w, { preview: preview.digest, skip: [], select: [] }, 2, next).status, 0);
    const plan = readFileSync(join(w.planFolder, "plan.md"), "utf8");
    assert.ok(plan.includes("marker-3 repaired") && plan.includes("do it twice"), "the edit of round 2 is published on top of round 1's");
    const record = recordOf(readFileSync(join(w.planFolder, "04-review-round-2.md"), "utf8"));
    assert.equal(record.round, 2);
    assert.deepEqual(record.reports.find((report) => report.lens === "V"), { lens: "V", path: "wave/round-2/reports/V.md", sha256: sha256(reply), attempt: 2, sessionID: one.sessionID, promptID: two.promptID, blocked: [], questions: null });
    assert.equal(readFileSync(join(w.planFolder, "wave", "round-2", "reports", "V.md"), "utf8"), reply, "the retained report is the one of round 2");
    assert.deepEqual(record.applied.map((item) => item.id), ["V/e1"]);
    assert.equal(readFileSync(join(w.planFolder, ROUND), "utf8"), roundOne, "the record of round 1 is untouched");
    const checked = checkedWave(w, 2);
    assert.equal(checked.status, 0, checked.stdout + checked.stderr);
  });

  it("(c) repairs the second child, never the first, in the sequence failed, fresh, repair, and counts the attempts and the POSTs", () => {
    const w = waveWorkspace({ plan: markedPlan() });
    const host = hostOf(w);
    assert.equal(host.start(["--only", "V"]).status, 0);
    host.store(histories(w, { V: { after: FAILED_AFTER } }));
    assert.equal(byLens(w.lines(host.collect(["--only", "V"]))).V.state, "failed");
    assert.ok(!attemptOf(w, "V", 1).repairable, "a terminal failure is never repaired");
    const afterFailure = w.calls().length;
    assert.equal(host.start(["--only", "V"]).status, 0);
    assert.equal(w.calls().length, afterFailure + 2, "a fresh second child");
    host.store(histories(w, REJECTED_V));
    assert.equal(byLens(w.lines(host.collect(["--only", "V"]))).V.state, "unusable");
    const [first, second] = attemptsOf(w, "V");
    assert.notEqual(first.sessionID, second.sessionID);

    const sent = w.calls().length;
    const repair = host.start(["--only", "V"]);
    assert.equal(repair.status, 0, said(repair));
    const added = w.calls().slice(sent);
    assert.deepEqual(added.map((call) => `${call.method} ${call.path}`), [`POST /api/session/${second.sessionID}/prompt`], "the one prompt goes to the second child");
    const third = attemptsOf(w, "V")[2];
    assert.deepEqual([third.n, third.repairOf, third.sessionID, third.create, third.prompt], [3, 2, second.sessionID, "ok", "ok"]);
    assert.equal(second.repairable, true, "the second attempt was marked repairable by the collect after it");
    assert.equal(promptsTo(w.calls(), first.sessionID).length, 1, "the first child was prompted once, by its own first attempt");
    assert.equal(promptsTo(w.calls(), second.sessionID).length, 2);
    assert.deepEqual(w.ledger().used, { attempts: 3, createPosts: 2, promptPosts: 3 });
    assertRepairText(added[0].body.text, second.error);
    host.store(histories(w, { V: { before: turnOf(w, "V", 2), after: REPAIRED } }));
    const collected = host.collect(["--only", "V"]);
    assert.equal(collected.status, 0, said(collected));
    assert.deepEqual([byLens(w.lines(collected)).V.state, byLens(w.lines(collected)).V.attempt], ["accepted", 3]);
  });

  it("allows the third attempt after a rejected repair only once, and a repair whose own reply was rejected is not repaired again", () => {
    const state = repairRejected();
    const { w, host } = state;
    const repairs = attemptsOf(w, "V").filter((attempt) => attempt.repairOf !== undefined);
    assert.equal(repairs.length, 1);
    assert.equal(promptsTo(w.calls(), state.source.sessionID).length, 2, "the first child got its first prompt and one repair prompt, and no more");
    const sent = w.calls().length;
    assert.equal(host.start(["--only", "V"]).status, 0);
    assert.equal(promptsTo(w.calls().slice(sent), state.source.sessionID).length, 0, "the next attempt is a fresh child, never a second repair of the same one");
    assert.equal(attemptsOf(w, "V")[2].repairOf, undefined);
  });
});

describe("review-wave start: a repair prompt whose transmission is not certain, or was refused", () => {
  it("(d) keeps a repair whose POST died as uncertain: another start sends no prompt, collect reconciles it from the history, and a reconciled unusable repair still permits the fresh fallback", () => {
    for (const [what, reply, expected] of [["a valid reply", REPAIRED, "accepted"], ["an unusable reply", (entry) => finished(REJECTED_TEXT(entry)), "unusable"]]) {
      const { w, host, source } = rejectedWave();
      const died = host.start(["--only", "V"], { env: { FAKE_DIE_PROMPT: "V" } });
      assert.equal(died.status, 3, `${what}: ${said(died)}`);
      assert.deepEqual([byLens(w.lines(died)).V.ok, byLens(w.lines(died)).V.uncertain], [false, true], what);
      const attempt = attemptOf(w, "V", 2);
      assert.deepEqual([attempt.repairOf, attempt.sessionID, attempt.create, attempt.prompt, attempt.promptSends], [1, source.sessionID, "ok", "uncertain", 1], what);
      const sent = w.calls().length;
      const again = host.start(["--only", "V"]);
      assert.equal(again.status, 3, `${what}: ${said(again)}`);
      assert.match(said(again), /uncertain/);
      assert.equal(w.calls().length, sent, `${what}: no prompt is sent again and no fresh child is started`);
      assert.equal(attemptsOf(w, "V").length, 2, what);

      host.store(histories(w, { V: { before: turnOf(w, "V", 1), after: reply } }));
      const collected = host.collect(["--only", "V"]);
      assert.equal(byLens(w.lines(collected)).V.state, expected, what);
      const reconciled = attemptOf(w, "V", 2);
      assert.deepEqual([reconciled.prompt, reconciled.reconciled, reconciled.outcome], ["ok", true, expected], what);
      assert.equal(w.calls().length, sent, `${what}: reconciling reads the history and sends nothing`);
      if (expected === "unusable") {
        const fresh = host.start(["--only", "V"]);
        assert.equal(fresh.status, 0, `${what}: ${said(fresh)}`);
        assert.deepEqual(w.calls().slice(sent).map((call) => call.path.replace(/ses_\w+/, "ses_X")), ["/api/session", "/api/session/ses_X/prompt"], `${what}: the fresh fallback`);
        assert.deepEqual([attemptsOf(w, "V").length, attemptOf(w, "V", 3).repairOf], [3, undefined], what);
      }
    }
  });

  it("(d) retries a definitively refused repair with the same id and the same bytes, and a changed repair section in the skill blocks that resend while the full brief stays the same", () => {
    const state = rejectedWave({ layout: true });
    const { w, run, layout, source } = state;
    const used = w.ledger().used;
    const refused = run(["--only", "V"], { env: { FAKE_REFUSE_PROMPT: "V" } });
    assert.equal(refused.status, 3, said(refused));
    assert.deepEqual([byLens(w.lines(refused)).V.ok, byLens(w.lines(refused)).V.uncertain], [false, undefined], "a definitive refusal, not an uncertain one");
    const attempt = attemptOf(w, "V", 2);
    assert.deepEqual([attempt.repairOf, attempt.prompt, attempt.promptSends, attempt.outcome], [1, "failed", 1, undefined]);
    const first = w.calls().at(-1);
    assert.deepEqual([first.path, first.body.id], [`/api/session/${source.sessionID}/prompt`, attempt.promptID]);
    assert.deepEqual(w.ledger().used, { attempts: used.attempts + 1, createPosts: used.createPosts, promptPosts: used.promptPosts + 1 });

    const dry = (name) => {
      const result = run(["--dry-run", join(w.dir, name)]);
      assert.equal(result.status, 0, said(result));
      return byLens(w.lines(result)).V.sha256;
    };
    assert.equal(dry("briefs-before"), source.briefSha256, "the layout rebuilds the brief of the first attempt");
    const original = changeSection(layout, REPAIR_HEADING, (section) => `${section}\nAnd keep every finding that the report already holds.`);
    assert.equal(dry("briefs-after"), source.briefSha256, "the full brief does not hold the repair section, so its digest stays the same");
    const changed = repairBody(layout.text());
    assert.notEqual(changed, repairBody(original));
    assert.notEqual(sha256(first.body.text.replace(repairBody(original), () => changed)), attempt.briefSha256, "while the digest of the repair changes");
    const ledger = w.ledger();
    const sent = w.calls().length;
    const blocked = run(["--only", "V"]);
    assert.equal(blocked.status, 3, said(blocked));
    assert.match(said(blocked), /changed/);
    assert.equal(w.calls().length, sent, "the changed text is not sent, and no fresh child is started in its place");
    assert.deepEqual(w.ledger(), ledger, "no counter and no record changes");

    layout.write(original);
    const resent = run(["--only", "V"]);
    assert.equal(resent.status, 0, said(resent));
    const second = w.calls().slice(sent);
    assert.equal(second.length, 1);
    assert.deepEqual([second[0].path, second[0].body.id, second[0].body.text], [first.path, first.body.id, first.body.text], "the same id and the same bytes");
    assert.deepEqual([attemptOf(w, "V", 2).prompt, attemptOf(w, "V", 2).promptSends, attemptsOf(w, "V").length], ["ok", 2, 2]);
    assert.deepEqual(w.ledger().used, { attempts: used.attempts + 1, createPosts: used.createPosts, promptPosts: used.promptPosts + 2 }, "a resend consumes no new attempt");
    assertRepairText(second[0].body.text, source.error, original);
  });

  it("(d) gives a reason of 2,000 characters and a reason with a newline one bounded line each, and the resend after a definitive refusal carries the same bytes", () => {
    const name = Array.from({ length: 2000 }, (_, i) => String.fromCharCode(97 + (i % 26))).join("");
    const long = { V: { after: (entry) => finished(reportFor(entry.obligations, { raw: { "C:end-to-end": `- C:end-to-end: edit ${name} - plan.md:1` } })) } };
    for (const [what, scripts, newline] of [["2,000 characters", long, false], ["a newline", REJECTED_V, true]]) {
      const { w, host } = rejectedWave({ scripts });
      if (newline) {
        // the reason that collect stored, with a line break in it: the repair text must still hold one line
        const ledger = w.ledger();
        ledger.waves["1"].lenses.V.attempts[0].error = "not a usable report: the first line\nthe second line";
        writeFileSync(join(w.planFolder, "wave.json"), JSON.stringify(ledger));
      }
      const reason = attemptOf(w, "V", 1).error;
      assert.ok(newline ? reason.includes("\n") : reason.length > 2000, `the stored reason is ${what}`);
      const refused = host.start(["--only", "V"], { env: { FAKE_REFUSE_PROMPT: "V" } });
      assert.equal(refused.status, 3, `${what}: ${said(refused)}`);
      const sent = w.calls().length;
      const resent = host.start(["--only", "V"]);
      assert.equal(resent.status, 0, `${what}: ${said(resent)}`);
      const [first, second] = [w.calls()[sent - 1], w.calls()[sent]];
      assert.deepEqual([first.path, second.path, attemptOf(w, "V", 2).repairOf], [`/api/session/${attemptOf(w, "V", 1).sessionID}/prompt`, first.path, 1], `${what}: the repair goes to the child that wrote the rejected report, both times`);
      assert.deepEqual([second.body.id, second.body.text], [first.body.id, first.body.text], `${what}: the same bytes`);
      assertRepairText(second.body.text, reason);
    }
  });

  it("(d) never counts a repair whose receipt did not match, or whose admission is uncertain, as a failed attempt: no resend and no fresh fallback", () => {
    for (const [what, env, prompt] of [["a receipt with other text", { FAKE_WRONG_TEXT: "V" }, "mismatch"], ["a POST that died", { FAKE_DIE_PROMPT: "V" }, "uncertain"]]) {
      const { w, host } = rejectedWave();
      const first = host.start(["--only", "V"], { env });
      assert.equal(first.status, 3, `${what}: ${said(first)}`);
      assert.deepEqual([attemptOf(w, "V", 2).repairOf, attemptOf(w, "V", 2).prompt], [1, prompt], what);
      const ledger = w.ledger();
      const sent = w.calls().length;
      for (let i = 0; i < 3; i += 1) assert.equal(host.start(["--only", "V"]).status, 3, `${what}: start ${i + 1}`);
      assert.equal(w.calls().length, sent, `${what}: nothing is sent again`);
      assert.deepEqual(w.ledger(), ledger, what);
    }
  });

  it("(d) refuses the repair POST on both permitted sends: no third transmission of that id, collect says not-started, the fresh third attempt starts and is published when valid", () => {
    const state = rejectedWave({ all: true });
    const { w, host, source } = state;
    const used = w.ledger().used;
    for (const n of [1, 2]) assert.equal(host.start(["--only", "V"], { env: { FAKE_REFUSE_PROMPT: "V" } }).status, 3, `send ${n}`);
    const repair = attemptOf(w, "V", 2);
    assert.deepEqual([repair.repairOf, repair.prompt, repair.promptSends, repair.outcome], [1, "failed", 2, undefined]);
    assert.equal(promptsTo(w.calls(), source.sessionID).filter((call) => call.body.id === repair.promptID).length, 2);
    const collected = host.collect(["--only", "V"]);
    assert.equal(byLens(w.lines(collected)).V.state, "not-started");
    const sent = w.calls().length;
    const fresh = host.start(["--only", "V"]);
    assert.equal(fresh.status, 0, said(fresh));
    const added = w.calls().slice(sent);
    assert.deepEqual(added.map((call) => `${call.method} ${call.path.replace(/ses_\w+/, "ses_X")}`), ["POST /api/session", "POST /api/session/ses_X/prompt"], "a fresh child, not a third send of the refused id");
    assert.equal(added.some((call) => call.body.id === repair.promptID), false);
    const attempts = attemptsOf(w, "V");
    assert.deepEqual(attempts.map((attempt) => attempt.n), [1, 2, 3]);
    assert.deepEqual([attempts[1].prompt, attempts[1].promptSends], ["failed", 2], "the reservation of the repair is kept as it was");
    assert.equal(attempts[2].briefSha256, source.briefSha256);
    assert.deepEqual(w.ledger().used, { attempts: used.attempts + 2, createPosts: used.createPosts + 1, promptPosts: used.promptPosts + 3 });

    host.store(histories(w, { V: { after: REPAIRED } }));
    assert.equal(host.collect().status, 0);
    const preview = previewOf(w);
    assert.equal(preview.complete, true);
    assert.equal(decide(w, { preview: preview.digest, skip: [], select: [] }).status, 0);
    assert.ok(readFileSync(join(w.planFolder, "plan.md"), "utf8").includes("marker-3 repaired"));
    assert.equal(checkedWave(w).status, 0);
  });

  it("(d) leaves no fourth attempt after an exhausted repair on attempt 3: its reply rejected, or its prompt refused on both sends", () => {
    for (const [what, finish] of [
      ["a rejected reply", (w, host) => {
        assert.equal(host.start(["--only", "V"]).status, 0);
        host.store(histories(w, { V: { before: turnOf(w, "V", 2), after: (entry) => finished(REJECTED_TEXT(entry)) } }));
        assert.equal(byLens(w.lines(host.collect(["--only", "V"]))).V.state, "unusable");
      }],
      ["two definite refusals", (w, host) => {
        for (const n of [1, 2]) assert.equal(host.start(["--only", "V"], { env: { FAKE_REFUSE_PROMPT: "V" } }).status, 3, `send ${n}`);
      }],
    ]) {
      const w = waveWorkspace({ plan: markedPlan() });
      const host = hostOf(w);
      assert.equal(host.start(["--only", "V"]).status, 0);
      host.store(histories(w, { V: { after: FAILED_AFTER } }));
      assert.equal(host.collect(["--only", "V"]).status, 3);
      assert.equal(host.start(["--only", "V"]).status, 0, `${what}: a fresh second child`);
      host.store(histories(w, REJECTED_V));
      assert.equal(host.collect(["--only", "V"]).status, 3);
      finish(w, host);
      assert.deepEqual(attemptsOf(w, "V").map((attempt) => [attempt.n, attempt.repairOf]), [[1, undefined], [2, undefined], [3, 2]], what);
      const ledger = w.ledger();
      const sent = w.calls().length;
      const fourth = host.start(["--only", "V"]);
      assert.equal(fourth.status, 3, `${what}: ${said(fourth)}`);
      assert.match(said(fourth), /attempt/, what);
      assert.equal(w.calls().length, sent, `${what}: no fourth POST`);
      assert.deepEqual(w.ledger(), ledger, `${what}: no fourth attempt is reserved`);
    }
  });
});

describe("review-wave start: a child that no longer matches what collect saw", () => {
  const OTHER_MODEL = { providerID: "other", id: "m", variant: "high" };
  const LOW_VARIANT = { providerID: "stub", id: "m", variant: "low" };
  const REJECTED_AFTER = (entry) => finished(REJECTED_TEXT(entry));
  const CONTRADICTIONS = {
    "a changed source reply": { after: (entry) => finished(`${REJECTED_TEXT(entry)}\nAn edited tail.\n`) },
    "a changed source prompt that still leaves a successful idle last": { prompt: "another brief" },
    "a distinct pending inbox prompt, the history untouched": { inbox: [{ id: "msg_someone_else", text: "a prompt that waits" }] },
    "a later user turn": { after: (entry) => [...REJECTED_AFTER(entry), promptRow("msg_later", "a later user turn")] },
    "a synthetic input after the terminal event": { after: (entry) => [...REJECTED_AFTER(entry), syntheticRow("msg_synthetic")] },
    "a synthetic input between the source prompt and its reply": { after: (entry) => [syntheticRow("msg_synthetic"), ...REJECTED_AFTER(entry)] },
    "a source run that no longer ends successfully": { after: (entry) => [replyRow([textPart(REJECTED_TEXT(entry))]), idleRow("failed", { type: "provider.invalid-request", message: "a later failure" })] },
    "another run after the source run": { after: (entry) => [...REJECTED_AFTER(entry), ...finished("another reply")] },
    "a changed model": { model: OTHER_MODEL },
    "a changed variant": { model: LOW_VARIANT },
    "a changed directory": { directory: "/elsewhere" },
    "another parent": { parent: "ses_other" },
  };
  const verbs = (calls) => calls.map((call) => `${call.method} ${call.path.replace(/ses_\w+/, "ses_X")}`);

  it("does not send the repair to a child whose stored history or row contradicts the rejection, and starts a fresh child in its place: one attempt, one create, one prompt", () => {
    for (const [what, change] of Object.entries(CONTRADICTIONS)) {
      const { w, host, source } = rejectedWave();
      host.store(histories(w, { V: { after: REJECTED_AFTER, ...change } }));
      const used = w.ledger().used;
      const sent = w.calls().length;
      const next = host.start(["--only", "V"]);
      assert.equal(next.status, 0, `${what}: ${said(next)}`);
      const added = w.calls().slice(sent);
      assert.equal(promptsTo(added, source.sessionID).length, 0, `${what}: no prompt reaches that child`);
      assert.deepEqual(verbs(added), ["POST /api/session", "POST /api/session/ses_X/prompt"], what);
      assert.deepEqual(added[0].body.model, MODEL, `${what}: the fallback carries the approved model`);
      assert.equal(added[1].body.text, sentText(w, source.promptID), `${what}: the original full brief`);
      const attempts = attemptsOf(w, "V");
      assert.deepEqual([attempts.length, attempts[1].repairOf], [2, undefined], what);
      assert.notEqual(attempts[1].sessionID, source.sessionID, what);
      assert.deepEqual(w.ledger().used, { attempts: used.attempts + 1, createPosts: used.createPosts + 1, promptPosts: used.promptPosts + 1 }, `${what}: one attempt, one create, one prompt`);
      for (const key of ["sessionID", "promptID", "outcome", "error", "candidatePath", "candidateSha256"]) assert.equal(attempts[0][key], source[key], `${what}: the earlier record keeps its ${key}`);
    }
  });

  it("does not mark a rejection repairable when the child's stored model, variant or directory differs from the approved run, or an input came between its prompt and its reply, and gives the lens a fresh child", () => {
    for (const [what, script] of [
      ["a different model", { model: OTHER_MODEL }],
      ["a different variant", { model: LOW_VARIANT }],
      ["a different directory", { directory: "/elsewhere" }],
      ["a synthetic input between the prompt and the reply", { after: (entry) => [syntheticRow("msg_synthetic"), ...REJECTED_AFTER(entry)] }],
    ]) {
      const w = waveWorkspace({ plan: markedPlan() });
      const host = hostOf(w);
      assert.equal(host.start(["--only", "V"]).status, 0);
      host.store(histories(w, { V: { after: REJECTED_AFTER, ...script } }));
      const collected = host.collect(["--only", "V"]);
      assert.equal(collected.status, 3, `${what}: ${said(collected)}`);
      assert.equal(byLens(w.lines(collected)).V.state, "unusable", what);
      assert.ok(!attemptOf(w, "V", 1).repairable, `${what}: not repairable`);
      const first = attemptOf(w, "V", 1);
      const sent = w.calls().length;
      const next = host.start(["--only", "V"]);
      assert.equal(next.status, 0, `${what}: ${said(next)}`);
      assert.deepEqual(verbs(w.calls().slice(sent)), ["POST /api/session", "POST /api/session/ses_X/prompt"], `${what}: a fresh send`);
      assert.equal(promptsTo(w.calls().slice(sent), first.sessionID).length, 0, what);
      assert.deepEqual([attemptsOf(w, "V").length, attemptOf(w, "V", 2).repairOf], [2, undefined], what);
    }
  });

  it("does not accept a repair whose child row changed between the two collections: no report is indexed, and the fresh fallback carries the approved model", () => {
    for (const [what, change, reason] of [
      ["model", { model: OTHER_MODEL }, /model/],
      ["variant", { model: LOW_VARIANT }, /variant|model/],
      ["directory", { directory: "/elsewhere" }, /directory/],
    ]) {
      const state = rejectedWave();
      const { w, host } = state;
      const repair = repairStarted(state);
      assert.equal(repair.started.status, 0, `${what}: ${said(repair.started)}`);
      host.store(histories(w, { V: { before: turnOf(w, "V", 1), after: REPAIRED, ...change } }));
      const collected = host.collect(["--only", "V"]);
      assert.equal(collected.status, 3, `${what}: ${said(collected)}`);
      const line = byLens(w.lines(collected)).V;
      assert.equal(line.state, "unusable", what);
      assert.match(line.reason, reason, what);
      assert.equal(existsSync(join(w.snapshot, "reports", "V.md")), false, `${what}: nothing is indexed as the report of the lens`);
      assert.equal(attemptOf(w, "V", 2).outcome, "unusable", what);
      const sent = w.calls().length;
      const fresh = host.start(["--only", "V"]);
      assert.equal(fresh.status, 0, `${what}: ${said(fresh)}`);
      const added = w.calls().slice(sent);
      assert.deepEqual(verbs(added), ["POST /api/session", "POST /api/session/ses_X/prompt"], what);
      assert.deepEqual(added[0].body.model, MODEL, `${what}: the approved model`);
      assert.deepEqual([attemptsOf(w, "V").length, attemptOf(w, "V", 3).repairOf, attemptOf(w, "V", 3).create], [3, undefined, "ok"], what);
    }
  });

  it("accepts no repair whose reply follows an intervening input or whose source turn does not hold in that child: a synthetic or a user input before or after its prompt, an extra execution, a missing, changed or mis-digested source", () => {
    const cases = {
      "a synthetic input between the source's terminal event and the repair prompt": (turn) => ({ before: [...turn, syntheticRow("msg_between")], after: REPAIRED }),
      "a synthetic input between the source prompt and its rejected reply": (turn) => ({ before: [turn[0], syntheticRow("msg_inside"), ...turn.slice(1)], after: REPAIRED }),
      "a synthetic input after the repair prompt, before its reply": (turn) => ({ before: turn, after: (entry) => [syntheticRow("msg_after"), ...REPAIRED(entry)] }),
      "a user turn between the source's terminal event and the repair prompt": (turn) => ({ before: [...turn, promptRow("msg_steer", "also do this")], after: REPAIRED }),
      "an extra execution between the source's terminal event and the repair prompt": (turn) => ({ before: [...turn, replyRow([textPart("another run")]), idleRow()], after: REPAIRED }),
      "a missing source prompt and reply": () => ({ before: [], after: REPAIRED }),
      "a changed source reply": (turn, w) => ({ before: [turn[0], ...finished(`${readFileSync(attemptOf(w, "V", 1).candidatePath, "utf8")}\nedited\n`)], after: REPAIRED }),
      "a source prompt with another digest": (turn, w) => ({ before: [promptRow(attemptOf(w, "V", 1).promptID, "another brief"), ...turn.slice(1)], after: REPAIRED }),
    };
    for (const [what, make] of Object.entries(cases)) {
      const state = rejectedWave();
      const { w, host } = state;
      const repair = repairStarted(state);
      assert.equal(repair.started.status, 0, `${what}: ${said(repair.started)}`);
      host.store(histories(w, { V: make(turnOf(w, "V", 1), w) }));
      const collected = host.collect(["--only", "V"]);
      assert.equal(collected.status, 3, `${what}: ${said(collected)}`);
      assert.ok(["unusable", "mismatch"].includes(byLens(w.lines(collected)).V.state), `${what}: ${said(collected)}`);
      assert.equal(existsSync(join(w.snapshot, "reports", "V.md")), false, `${what}: not indexed`);
      assert.notEqual(attemptOf(w, "V", 2).outcome, "accepted", what);
    }
  });

  it("accepts no repair whose attempt record does not name the repairable, non-repair attempt right before it in the same child, even when the history is valid", () => {
    const cases = {
      "the source is no longer marked repairable": (attempts) => { delete attempts[0].repairable; },
      "the source is itself a repair": (attempts) => { attempts[0].repairOf = 7; },
      "the source is not the attempt right before the repair": (attempts) => { attempts[1].n = 3; },
      "the repair names no attempt": (attempts) => { attempts[1].repairOf = 99; },
      "the source belongs to another child": (attempts) => { attempts[0].sessionID = "ses_another"; },
    };
    for (const [what, tamper] of Object.entries(cases)) {
      const state = rejectedWave();
      const { w, host } = state;
      const repair = repairStarted(state);
      assert.equal(repair.started.status, 0, `${what}: ${said(repair.started)}`);
      repair.history();
      const ledger = w.ledger();
      tamper(ledger.waves["1"].lenses.V.attempts);
      writeFileSync(join(w.planFolder, "wave.json"), `${JSON.stringify(ledger, null, 2)}\n`);
      const collected = host.collect(["--only", "V"]);
      assert.equal(collected.status, 3, `${what}: ${said(collected)}`);
      assert.equal(byLens(w.lines(collected)).V.state, "unusable", what);
      assert.equal(existsSync(join(w.snapshot, "reports", "V.md")), false, `${what}: not indexed`);
      assert.notEqual(attemptOf(w, "V", 2).outcome, "accepted", what);
    }
    // the untouched ledger accepts the same history
    const intact = rejectedWave();
    const started = repairStarted(intact);
    assert.equal(started.started.status, 0);
    started.history();
    assert.equal(intact.host.collect(["--only", "V"]).status, 0);
  });

  it("keeps the pending, uncertain and mismatch results of a repair until its own admission is shown, and a missing source does not turn them into permission to send another prompt", () => {
    for (const [what, make, state, status] of [
      ["the repair prompt waits in the inbox", (turn) => ({ before: turn, unpromoted: true, after: [] }), "pending", 4],
      ["no trace of the repair prompt, the source present", (turn) => ({ before: turn, neither: true, after: [] }), "uncertain", 4],
      ["no trace of the repair prompt and none of the source", () => ({ before: [], neither: true, after: [] }), "uncertain", 4],
      ["no trace of the child", () => ({ absent: true }), "uncertain", 4],
      ["the stored repair prompt is another text than the reserved one", (turn) => ({ before: turn, prompt: "another text", after: REPAIRED }), "mismatch", 3],
    ]) {
      const wave = rejectedWave();
      const { w, host } = wave;
      assert.equal(repairStarted(wave).started.status, 0, what);
      host.store(histories(w, { V: make(turnOf(w, "V", 1)) }));
      const collected = host.collect(["--only", "V"]);
      assert.equal(collected.status, status, `${what}: ${said(collected)}`);
      assert.equal(byLens(w.lines(collected)).V.state, state, what);
      const sent = w.calls().length;
      host.start(["--only", "V"]);
      assert.equal(w.calls().length, sent, `${what}: no prompt and no fresh child`);
      assert.equal(attemptsOf(w, "V").length, 2, what);
    }
  });
});

describe("review-wave start: a repair that was reserved and cannot be sent", () => {
  const turnWith = (w, extra) => ({ before: turnOf(w, "V", 1), neither: true, after: extra });
  const CHANGES = {
    "a later user turn": (w) => turnWith(w, [promptRow("msg_later", "a later user turn")]),
    "a changed model": (w) => ({ ...turnWith(w, []), model: { providerID: "other", id: "m", variant: "high" } }),
    "a changed variant": (w) => ({ ...turnWith(w, []), model: { providerID: "stub", id: "m", variant: "low" } }),
    "a changed directory": (w) => ({ ...turnWith(w, []), directory: "/elsewhere" }),
  };

  it("keeps the reservation of a repair that was refused and sends the next fresh attempt, with the approved model, when the child no longer matches before the permitted resend", () => {
    for (const [what, make] of Object.entries(CHANGES)) {
      const { w, host, source } = rejectedWave();
      assert.equal(host.start(["--only", "V"], { env: { FAKE_REFUSE_PROMPT: "V" } }).status, 3, what);
      const reserved = attemptOf(w, "V", 2);
      assert.deepEqual([reserved.repairOf, reserved.prompt, reserved.promptSends], [1, "failed", 1], what);
      host.store(histories(w, { V: make(w) }));
      const used = w.ledger().used;
      const sent = w.calls().length;
      const next = host.start(["--only", "V"]);
      assert.equal(next.status, 0, `${what}: ${said(next)}`);
      const added = w.calls().slice(sent);
      assert.equal(promptsTo(added, source.sessionID).length, 0, `${what}: no prompt reaches that child`);
      assert.deepEqual(added.map((call) => call.path.replace(/ses_\w+/, "ses_X")), ["/api/session", "/api/session/ses_X/prompt"], what);
      assert.deepEqual(added[0].body.model, MODEL, what);
      const attempts = attemptsOf(w, "V");
      assert.deepEqual(attempts.map((attempt) => attempt.n), [1, 2, 3], what);
      assert.deepEqual([attempts[1].prompt, attempts[1].promptSends, attempts[1].promptID], ["failed", 1, reserved.promptID], `${what}: the reservation is neither replaced nor renumbered`);
      assert.deepEqual([attempts[2].repairOf, attempts[2].briefSha256], [undefined, source.briefSha256], what);
      for (const key of ["sessionID", "promptID", "outcome", "error", "candidatePath", "candidateSha256"]) assert.equal(attempts[0][key], source[key], `${what}: attempt 1 keeps its ${key}`);
      assert.deepEqual(w.ledger().used, { attempts: used.attempts + 1, createPosts: used.createPosts + 1, promptPosts: used.promptPosts + 1 }, what);
    }
  });

  it("starts nothing when the contradicted reservation is attempt 3, and nothing while the admission of a repair is uncertain", () => {
    const w = waveWorkspace({ plan: markedPlan() });
    const host = hostOf(w);
    assert.equal(host.start(["--only", "V"]).status, 0);
    host.store(histories(w, { V: { after: FAILED_AFTER } }));
    assert.equal(host.collect(["--only", "V"]).status, 3);
    assert.equal(host.start(["--only", "V"]).status, 0);
    host.store(histories(w, REJECTED_V));
    assert.equal(host.collect(["--only", "V"]).status, 3);
    const second = attemptOf(w, "V", 2);
    assert.equal(host.start(["--only", "V"], { env: { FAKE_REFUSE_PROMPT: "V" } }).status, 3);
    assert.equal(attemptsOf(w, "V").length, 3, "the refused repair is attempt 3");
    assert.deepEqual([attemptOf(w, "V", 3).repairOf, attemptOf(w, "V", 3).prompt], [2, "failed"]);
    // the child of attempt 2 changed after the refusal: the reservation stays, and no fourth attempt is created
    host.store(histories(w, { V: { before: turnOf(w, "V", 2), neither: true, after: [promptRow("msg_later", "a later user turn")] } }));
    const ledger = w.ledger();
    const sent = w.calls().length;
    const refused = host.start(["--only", "V"]);
    assert.equal(refused.status, 3, said(refused));
    assert.equal(w.calls().length, sent, "no transmission");
    assert.deepEqual(w.ledger(), ledger, "no fourth attempt and no counter");
    assert.equal(attemptsOf(w, "V").length, 3);
    assert.equal(promptsTo(w.calls(), second.sessionID).length, 2, "the child of attempt 2 got its first prompt and the one refused repair, and no more");

    // an uncertain admission is not replaced by a fresh attempt either, whatever the source looks like afterwards
    const uncertain = rejectedWave();
    assert.equal(uncertain.host.start(["--only", "V"], { env: { FAKE_DIE_PROMPT: "V" } }).status, 3);
    assert.equal(attemptOf(uncertain.w, "V", 2).prompt, "uncertain");
    uncertain.host.store(histories(uncertain.w, { V: turnWith(uncertain.w, [promptRow("msg_later", "a later user turn")]) }));
    const before = uncertain.w.calls().length;
    assert.equal(uncertain.host.start(["--only", "V"]).status, 3);
    assert.equal(uncertain.w.calls().length, before);
    assert.equal(attemptsOf(uncertain.w, "V").length, 2);
  });
});

describe("review-wave start: a changed input is refused, never sent under the original round", () => {
  const edited = (path, extra = "\nA line that came later.\n") => {
    const original = readFileSync(path, "utf8");
    writeFileSync(path, original + extra);
    return () => writeFileSync(path, original);
  };
  const INPUTS = {
    "the request": (state) => edited(join(state.w.planFolder, "00-request.md")),
    "the research": (state) => edited(join(state.w.planFolder, "01-research.md")),
    "the list of files read of the snapshot": (state) => edited(join(state.w.snapshot, "files-read.md")),
    "a section of the skill that the brief holds": (state) => {
      const original = changeSection(state.layout, "### The text part of a reviewer's brief", (section) => `${section}\nAnd one more instruction.`);
      return () => state.layout.write(original);
    },
  };
  /** The state in which the operation named is the one that `start --only V` would do next. */
  const CONTEXTS = {
    "after a repairable rejection": () => rejectedWave({ layout: true }),
    "after a failed attempt": () => {
      const w = waveWorkspace({ plan: markedPlan() });
      const host = hostOf(w);
      const layout = isolatedLayout(w);
      const run = (args = [], options = {}) => host.start(args, { script: layout.script, ...options });
      assert.equal(run(["--only", "V"]).status, 0);
      host.store(histories(w, { V: { after: FAILED_AFTER } }));
      assert.equal(host.collect(["--only", "V"]).status, 3);
      return { w, host, run, layout };
    },
    "before the fresh fallback from a repair": () => {
      const state = rejectedWave({ layout: true });
      assert.equal(repairStarted(state).started.status, 0);
      state.host.store(histories(state.w, { V: { before: turnOf(state.w, "V", 1), after: (entry) => finished(REJECTED_TEXT(entry)) } }));
      assert.equal(state.host.collect(["--only", "V"]).status, 3);
      return state;
    },
    "before the resend of a refused repair, its text unchanged": () => {
      const state = rejectedWave({ layout: true });
      assert.equal(state.run(["--only", "V"], { env: { FAKE_REFUSE_PROMPT: "V" } }).status, 3);
      return state;
    },
  };

  for (const [context, build] of Object.entries(CONTEXTS)) {
    it(`refuses a changed request, research, list of files read or brief section ${context} before any HTTP request or reservation, and sends once the original bytes are back`, () => {
      for (const [input, change] of Object.entries(INPUTS)) {
        const state = build();
        const { w, run } = state;
        const restore = change(state);
        const ledger = w.ledger();
        const sent = w.calls().length;
        const refused = run(["--only", "V"]);
        assert.equal(refused.status, 3, `${input}: ${said(refused)}`);
        assert.equal(w.calls().length, sent, `${input}: no HTTP request`);
        assert.deepEqual(w.ledger(), ledger, `${input}: every earlier record and counter is as it was`);
        restore();
        const permitted = run(["--only", "V"]);
        assert.equal(permitted.status, 0, `${input}: the original bytes permit the operation: ${said(permitted)}`);
        assert.ok(w.calls().length > sent, `${input}: and it sends`);
      }
    });
  }

  // attempt 1 failed and attempt 2, a fresh child, was rejected and is repairable: the next operation is a repair of attempt 2, and attempt 2 is its source
  const failedThenRejected = () => {
    const w = waveWorkspace({ plan: markedPlan() });
    const host = hostOf(w);
    const layout = isolatedLayout(w);
    const run = (args = [], options = {}) => host.start(args, { script: layout.script, ...options });
    assert.equal(run(["--only", "V"]).status, 0);
    host.store(histories(w, { V: { after: FAILED_AFTER } }));
    assert.equal(host.collect(["--only", "V"]).status, 3);
    assert.equal(run(["--only", "V"]).status, 0);
    host.store(histories(w, REJECTED_V));
    assert.equal(host.collect(["--only", "V"]).status, 3);
    assert.equal(attemptOf(w, "V", 2).repairable, true);
    return { w, host, run, layout };
  };
  /** Gives attempt `n` of lens V another full-brief digest in `wave.json`, as a ledger would hold it if that attempt had been sent another brief; returns the undo. */
  const retag = (w, n) => {
    const write = (digest) => {
      const ledger = w.ledger();
      ledger.waves["1"].lenses.V.attempts[n - 1].briefSha256 = digest;
      writeFileSync(join(w.planFolder, "wave.json"), `${JSON.stringify(ledger, null, 2)}\n`);
    };
    const original = attemptOf(w, "V", n).briefSha256;
    write(sha256(`another full brief of attempt ${n}`));
    return () => write(original);
  };

  it("refuses the repair of attempt 2 when the full brief changed after attempt 1, whichever non-repair attempt carries the digest that differs, and sends it once the digests agree", () => {
    for (const [what, change] of [
      ["the brief section of the skill changed after attempt 1", ({ layout }) => {
        const original = changeSection(layout, "### The text part of a reviewer's brief", (section) => `${section}\nAnd one more instruction.`);
        return () => layout.write(original);
      }],
      ["the digest of attempt 1 differs from the rebuilt brief, the digest of the source agrees", ({ w }) => retag(w, 1)],
      ["the digest of the source, attempt 2, differs from the rebuilt brief, the digest of attempt 1 agrees", ({ w }) => retag(w, 2)],
    ]) {
      const state = failedThenRejected();
      const { w, run } = state;
      const restore = change(state);
      const ledger = w.ledger();
      const sent = w.calls().length;
      const refused = run(["--only", "V"]);
      assert.equal(refused.status, 3, `${what}: ${said(refused)}`);
      assert.match(said(refused), /brief changed/, what);
      assert.equal(w.calls().length, sent, `${what}: no HTTP request, and no fresh child in place of the repair`);
      assert.deepEqual(w.ledger(), ledger, `${what}: every record and counter is as it was`);
      restore();
      const second = attemptOf(w, "V", 2);
      const repaired = run(["--only", "V"]);
      assert.equal(repaired.status, 0, `${what}: the digests agree again: ${said(repaired)}`);
      assert.deepEqual(w.calls().slice(sent).map((call) => `${call.method} ${call.path}`), [`POST /api/session/${second.sessionID}/prompt`], `${what}: the repair of attempt 2 goes to its child`);
      assert.deepEqual([attemptOf(w, "V", 3).repairOf, attemptsOf(w, "V").length], [2, 3], what);
    }
  });

  it("refuses the resend of a refused repair of attempt 2 when the identity of its source is changed or missing, and resends the same id and bytes once it agrees", () => {
    // attempt 3 is the repair of attempt 2 and was refused once: the resend is the next operation, and attempt 2 is its source
    const refusedRepair = () => {
      const state = failedThenRejected();
      assert.equal(state.run(["--only", "V"], { env: { FAKE_REFUSE_PROMPT: "V" } }).status, 3);
      const three = attemptOf(state.w, "V", 3);
      assert.deepEqual([three.repairOf, three.prompt, three.promptSends], [2, "failed", 1]);
      return state;
    };
    /** Points the repair at an attempt that does not exist, so that its source cannot be found; returns the undo. */
    const loseSource = (w) => {
      const write = (repairOf) => {
        const ledger = w.ledger();
        ledger.waves["1"].lenses.V.attempts[2].repairOf = repairOf;
        writeFileSync(join(w.planFolder, "wave.json"), `${JSON.stringify(ledger, null, 2)}\n`);
      };
      write(99);
      return () => write(2);
    };
    for (const [what, change] of [
      ["the digest of the source, attempt 2, differs from the rebuilt brief", ({ w }) => retag(w, 2)],
      ["the source of the repair cannot be found", ({ w }) => loseSource(w)],
    ]) {
      const { w, run } = refusedRepair();
      const three = attemptOf(w, "V", 3);
      const restore = change({ w });
      const ledger = w.ledger();
      const sent = w.calls().length;
      const refused = run(["--only", "V"]);
      assert.equal(refused.status, 3, `${what}: ${said(refused)}`);
      assert.match(said(refused), /brief changed/, what);
      assert.equal(w.calls().length, sent, `${what}: no HTTP request, and no fresh child in place of the resend`);
      assert.deepEqual(w.ledger(), ledger, `${what}: every record and counter is as it was`);
      restore();
      const resent = run(["--only", "V"]);
      assert.equal(resent.status, 0, `${what}: the identities agree again: ${said(resent)}`);
      const added = w.calls().slice(sent);
      assert.deepEqual(added.map((call) => `${call.method} ${call.path}`), [`POST /api/session/${three.sessionID}/prompt`], `${what}: the resend goes to the child of the source`);
      const first = w.calls().slice(0, sent).find((call) => isPrompt(call) && call.body.id === three.promptID);
      assert.equal(typeof first?.body.text, "string", `${what}: the refused send of the repair was recorded`);
      assert.deepEqual([added[0].body.id, added[0].body.text], [three.promptID, first.body.text], `${what}: with the id and the bytes of the refused repair`);
      assert.equal(attemptsOf(w, "V").length, 3, `${what}: no fourth attempt`);
    }
  });

  it("checks the request and the research that the round started with also for a lens that no earlier start reserved", () => {
    for (const file of ["00-request.md", "01-research.md"]) {
      const w = waveWorkspace();
      assert.equal(w.start(["--only", "P1"]).status, 0);
      const restore = edited(join(w.planFolder, file));
      const ledger = w.ledger();
      const sent = w.calls().length;
      const refused = w.start(["--only", "P2"]);
      assert.equal(refused.status, 3, `${file}: ${said(refused)}`);
      assert.equal(w.calls().length, sent, `${file}: nothing is sent for the lens that was not reserved`);
      assert.deepEqual(w.ledger(), ledger, file);
      restore();
      assert.equal(w.start(["--only", "P2"]).status, 0, file);
      assert.equal(w.calls().length, sent + 2, file);
    }
  });
});

describe("review-wave start: the budget of a repair", () => {
  for (const [what, ceilings, outcome] of [
    ["sends a repair when only the create ceiling is spent: it needs an attempt and a prompt, and no create", { maxAttempts: 32, maxCreatePosts: 7, maxPromptPosts: 32 }, "sent"],
    ["refuses a repair before any POST when the attempt ceiling is spent", { maxAttempts: 7, maxCreatePosts: 32, maxPromptPosts: 32 }, /attempts/],
    ["refuses a repair before any POST when the prompt ceiling is spent", { maxAttempts: 32, maxCreatePosts: 32, maxPromptPosts: 7 }, /prompt/],
  ]) {
    it(what, () => {
      const { w, host, source } = rejectedWave({ all: true, workspace: { budget: { version: 1, approvals: [{ model: "stub/m#high", rounds: 1, ...ceilings }] } } });
      assert.deepEqual(w.ledger().used, { attempts: 7, createPosts: 7, promptPosts: 7 });
      const ledger = w.ledger();
      const sent = w.calls().length;
      const result = host.start(["--only", "V"]);
      if (outcome === "sent") {
        assert.equal(result.status, 0, said(result));
        assert.deepEqual(w.calls().slice(sent).map((call) => `${call.method} ${call.path}`), [`POST /api/session/${source.sessionID}/prompt`]);
        assert.deepEqual(w.ledger().used, { attempts: 8, createPosts: 7, promptPosts: 8 });
      } else {
        assert.equal(result.status, 3, said(result));
        assert.match(said(result), outcome);
        assert.equal(w.calls().length, sent, "no POST");
        assert.deepEqual(w.ledger(), ledger, "no counter changes");
      }
    });
  }
});
