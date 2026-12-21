// Tests of lib/library.mjs, the library of lessons of harness-loop: where it is, what a reflection must hold to be recorded, what a later proposer reads. Files under a temporary
// XDG_DATA_HOME only; nothing here reaches a server or the real library of the owner.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { Refused } from "../../../review-diff/scripts/start-reviewer.mjs";
import { libraryDir, parseReflection, readForProposer, record } from "../lib/library.mjs";
import { VERDICTS } from "../lib/prompts.mjs";

const refused = (pattern) => (error) => error instanceof Refused && pattern.test(error.message);
const made = [];
after(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
/** A temporary XDG_DATA_HOME and the `env` to pass. */
function home() {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "harness-loop-library-"));
  made.push(dir);
  return { dir, env: { XDG_DATA_HOME: dir } };
}
const row = (id, verdict, extra = {}) =>
  [`edit: ${id}`, `component: ${extra.component ?? "AGENTS.md"}`, `candidates: ${extra.candidates ?? "inv1"}`, `change: ${extra.change ?? "added a rule"}`, `observed: ${extra.observed ?? "the run checked its output"}`, `verdict: ${verdict}`].join("\n");
const EXPERIENCE = "<experience>\ncue: a task that asks for several files in one folder\nlesson: in AGENTS.md, name every required file and tell the agent to list the folder before it finishes\nevidence: inv1:AGENTS.md, helped in the run of inv1\nconfidence: medium, one rollout per edit\n</experience>";
const reflection = ({ rows = [row("inv1:AGENTS.md", "helped"), row("dom1:.opencode/skills/x/SKILL.md", "confounded")], experience = EXPERIENCE, before = "Reasoning first.\n\n" } = {}) => `${before}<edits>\n${rows.join("\n\n")}\n</edits>\n\n${experience}\n`;
const entriesOf = (dir, domain = "general") => (existsSync(join(dir, "opencode", "apana", "harness-loop", "library", domain, "entries")) ? readdirSync(join(dir, "opencode", "apana", "harness-loop", "library", domain, "entries")).sort() : []);
const NOW = new Date("2026-12-21T00:15:15.000Z");

describe("where the library is", () => {
  it("is $XDG_DATA_HOME/opencode/apana/harness-loop/library/<domain>/, and ~/.local/share/... when XDG_DATA_HOME is not set", () => {
    assert.equal(libraryDir("general", { env: { XDG_DATA_HOME: "/data" } }), "/data/opencode/apana/harness-loop/library/general");
    assert.equal(libraryDir("legal", { env: {} }), join(homedir(), ".local", "share", "opencode", "apana", "harness-loop", "library", "legal"));
    assert.equal(libraryDir("legal", { env: { XDG_DATA_HOME: "" } }), join(homedir(), ".local", "share", "opencode", "apana", "harness-loop", "library", "legal"));
  });

  it("refuses a domain or a run id that is not one safe path component, before it touches the disk", () => {
    const { dir, env } = home();
    for (const bad of ["a/b", "a\\b", "..", "../x", "a..b", ".", "", ".hidden", "a b", "a\nb", "-x", 7, null, undefined]) {
      assert.throws(() => libraryDir(bad, { env }), refused(/not a safe name/), String(bad));
      assert.throws(() => readForProposer(bad, { maxChars: 100, env }), refused(/not a safe name/), String(bad));
      assert.throws(() => record(bad, "run1", reflection(), { env, now: NOW }), refused(/not a safe name/), String(bad));
      assert.throws(() => record("general", bad, reflection(), { env, now: NOW }), refused(/not a safe name/), String(bad));
    }
    for (const good of ["general", "legal-contracts", "a.b", "Domain_1", "20261221-001515-slug"]) assert.doesNotThrow(() => libraryDir(good, { env }), good);
    assert.deepEqual(readdirSync(dir), [], "nothing was created");
  });
});

describe("parseReflection", () => {
  it("reads one row per edit with its verdict and the one lesson, ignores the reasoning around the blocks, and joins a field that continues on the next line", () => {
    const text = reflection({ rows: [`edit: inv1:AGENTS.md\ncomponent: AGENTS.md\ncandidates: inv1, inv2\nchange: added a rule\n  that names the files\nobserved: the run listed the folder\nverdict: Helped`, row("dom1:x", "no observed effect")] });
    const { rows, experience } = parseReflection(text);
    assert.deepEqual(rows.map((entry) => [entry.edit, entry.verdict]), [["inv1:AGENTS.md", "helped"], ["dom1:x", "no observed effect"]]);
    assert.equal(rows[0].change, "added a rule that names the files");
    assert.equal(rows[0].candidates, "inv1, inv2");
    assert.deepEqual(Object.keys(experience).sort(), ["confidence", "cue", "evidence", "lesson"]);
    assert.match(experience.lesson, /^in AGENTS\.md, name every required file/);
  });

  it("accepts the four verdicts the reflector is told to write, tolerating case and markdown marks, and no other word", () => {
    for (const verdict of VERDICTS) assert.equal(parseReflection(reflection({ rows: [row("e1", verdict)] })).rows[0].verdict, verdict);
    assert.equal(parseReflection(reflection({ rows: [row("e1", "`Hurt`"), row("e2", "**confounded**")] })).rows.map((entry) => entry.verdict).join(), "hurt,confounded");
    for (const bad of ["worked", "mostly helped", "helped, hurt", "helped/hurt", "none", "no effect", "unclear", "", "<helped|hurt|no observed effect|confounded>"]) {
      assert.throws(() => parseReflection(reflection({ rows: [row("e1", bad)] })), refused(/verdict .* of edit e1 is not one of helped, hurt, no observed effect, confounded/), bad);
    }
  });

  it("refuses a row with no edit id or no verdict, and a lesson that has no cue or no lesson, or that is given twice, or is both given and declined", () => {
    assert.throws(() => parseReflection(reflection({ rows: ["component: AGENTS.md\nverdict: helped"] })), refused(/no edit id/));
    assert.throws(() => parseReflection(reflection({ rows: ["edit: e1\ncomponent: AGENTS.md"] })), refused(/edit e1 has no verdict/));
    assert.throws(() => parseReflection(reflection({ experience: "<experience>\ncue: only a cue\n</experience>" })), refused(/cue and a lesson/));
    assert.throws(() => parseReflection(reflection({ experience: `${EXPERIENCE}\n\n${EXPERIENCE}` })), refused(/at most one lesson/));
    assert.throws(() => parseReflection(reflection({ experience: `${EXPERIENCE}\nNO_ENTRY` })), refused(/NO_ENTRY/));
  });

  it("checks the rows against the identified edits when it is given them: every one exactly once, and no other", () => {
    const rows = [row("e1", "helped"), row("e2", "hurt")];
    assert.equal(parseReflection(reflection({ rows }), { editIds: ["e1", "e2"] }).rows.length, 2);
    assert.throws(() => parseReflection(reflection({ rows }), { editIds: ["e1", "e2", "e3"] }), refused(/no verdict for edit e3/));
    assert.throws(() => parseReflection(reflection({ rows: [...rows, row("e1", "hurt")] }), { editIds: ["e1", "e2"] }), refused(/edit e1 twice/));
    assert.throws(() => parseReflection(reflection({ rows: [...rows, row("e9", "hurt")] }), { editIds: ["e1", "e2"] }), refused(/e9 is not an identified edit/));
    assert.throws(() => parseReflection("no blocks at all", { editIds: ["e1"] }), refused(/no verdict for edit e1/));
    assert.deepEqual(parseReflection("no blocks at all"), { rows: [], experience: null });
  });

  it("has no lesson when the block is empty or the reflector wrote NO_ENTRY, and keeps the rows", () => {
    for (const experience of ["<experience>\n  \n</experience>", "<experience></experience>", "NO_ENTRY", ""]) {
      const parsed = parseReflection(reflection({ experience }));
      assert.equal(parsed.experience, null, JSON.stringify(experience));
      assert.equal(parsed.rows.length, 2);
    }
  });
});

describe("record", () => {
  it("writes entries/<time>-<runId>.md when the reflection holds a lesson, with the lesson and one row per edit with its verdict word", () => {
    const { dir, env } = home();
    const done = record("general", "20261221-001515-demo", reflection(), { env, now: NOW });
    assert.equal(done.written, true);
    assert.equal(done.path, join(libraryDir("general", { env }), "entries", "20261221T001515Z-20261221-001515-demo.md"));
    assert.deepEqual(entriesOf(dir), ["20261221T001515Z-20261221-001515-demo.md"]);
    assert.deepEqual(done.rows.map((entry) => entry.verdict), ["helped", "confounded"]);
    const text = readFileSync(done.path, "utf8");
    assert.match(text, /^# Lesson from run 20261221-001515-demo\n/);
    assert.match(text, /- domain: general/);
    assert.match(text, /cue: a task that asks for several files in one folder/);
    assert.match(text, /lesson: in AGENTS\.md, name every required file/);
    assert.match(text, /### inv1:AGENTS\.md\ncomponent: AGENTS\.md\ncandidates: inv1\nchange: added a rule\nobserved: the run checked its output\nverdict: helped/);
    assert.match(text, /### dom1:\.opencode\/skills\/x\/SKILL\.md[^]*verdict: confounded/);
    assert.deepEqual(readdirSync(join(libraryDir("general", { env }), "entries")).filter((name) => name.includes("tmp")), []);
  });

  it("writes nothing when the reflection has no lesson (a NO_ENTRY, an empty block, no block), and still returns the verdicts so that the report keeps them", () => {
    const { dir, env } = home();
    for (const experience of ["NO_ENTRY", "<experience>\n</experience>", ""]) {
      const done = record("general", "run1", reflection({ experience }), { env, now: NOW });
      assert.equal(done.written, false);
      assert.equal(done.path, undefined);
      assert.deepEqual(done.rows.map((entry) => entry.verdict), ["helped", "confounded"]);
    }
    assert.deepEqual(readdirSync(dir), [], "no library folder was made");
    assert.equal(readForProposer("general", { maxChars: 1000, env }), "");
  });

  it("refuses a lesson that no edit row supports, a verdict that is not one of the four, and an incomplete or doubled set of verdicts, and writes nothing", () => {
    const { dir, env } = home();
    assert.throws(() => record("general", "run1", reflection({ rows: [] }), { env, now: NOW }), refused(/no edit row/));
    assert.throws(() => record("general", "run1", reflection({ rows: [row("e1", "great")] }), { env, now: NOW }), refused(/not one of helped, hurt/));
    assert.throws(() => record("general", "run1", reflection({ rows: [row("e1", "great")], experience: "NO_ENTRY" }), { env, now: NOW }), refused(/not one of helped, hurt/), "a bad verdict is refused even when no lesson would be written");
    assert.throws(() => record("general", "run1", reflection({ rows: [row("e1", "helped")] }), { env, now: NOW, editIds: ["e1", "e2"] }), refused(/no verdict for edit e2/));
    assert.throws(() => record("general", "run1", reflection({ rows: [row("e1", "helped"), row("e1", "hurt")] }), { env, now: NOW, editIds: ["e1"] }), refused(/edit e1 twice/));
    assert.throws(() => record("general", "run1", reflection({ experience: `${EXPERIENCE}\n${EXPERIENCE}` }), { env, now: NOW }), refused(/at most one lesson/));
    assert.deepEqual(readdirSync(dir), []);
  });

  it("is idempotent by run and domain: a retry writes no second entry, whatever the time, and another domain or another run gets its own", () => {
    const { dir, env } = home();
    const first = record("general", "run1", reflection(), { env, now: NOW });
    const retry = record("general", "run1", reflection(), { env, now: new Date(NOW.getTime() + 60_000) });
    assert.equal(retry.written, false);
    assert.equal(retry.duplicate, true);
    assert.equal(retry.path, first.path);
    assert.deepEqual(entriesOf(dir), ["20261221T001515Z-run1.md"]);
    assert.equal(record("legal", "run1", reflection(), { env, now: NOW }).written, true);
    assert.equal(record("general", "run2", reflection(), { env, now: new Date(NOW.getTime() + 1000) }).written, true);
    assert.equal(record("general", "x-run1", reflection(), { env, now: NOW }).written, true, "a run id that ends like another one is not the same run");
    assert.deepEqual(entriesOf(dir), ["20261221T001515Z-run1.md", "20261221T001515Z-x-run1.md", "20261221T001516Z-run2.md"]);
    assert.deepEqual(entriesOf(dir, "legal"), ["20261221T001515Z-run1.md"]);
  });
});

describe("readForProposer", () => {
  const write = (env, domain, name, text) => {
    const entries = join(libraryDir(domain, { env }), "entries");
    mkdirSync(entries, { recursive: true });
    writeFileSync(join(entries, name), text);
  };

  it("returns the newest entries first and never more than maxChars characters, taking whole entries only and stopping at the first one that does not fit", () => {
    const { env } = home();
    const entry = (tag) => `# Lesson ${tag}\n${"x".repeat(80)}`;
    const size = entry("new").length;
    const fits = (count) => count * size + (count - 1) * 2; // the entries are joined by a blank line
    write(env, "general", "20261201T000000Z-old.md", entry("old"));
    write(env, "general", "20261221T000000Z-new.md", entry("new"));
    write(env, "general", "20261210T000000Z-mid.md", entry("mid"));
    const tags = (maxChars) => [...readForProposer("general", { maxChars, env }).matchAll(/# Lesson (\w+)/g)].map((match) => match[1]);
    assert.deepEqual(tags(10_000), ["new", "mid", "old"]);
    for (const maxChars of [1, 50, size - 1, size, size + 1, fits(2) - 1, fits(2), fits(2) + 1, fits(3) - 1, fits(3), 10_000]) {
      const text = readForProposer("general", { maxChars, env });
      assert.ok(text.length <= maxChars, `${text.length} > ${maxChars}`);
    }
    assert.deepEqual(tags(fits(3)), ["new", "mid", "old"]);
    assert.deepEqual(tags(fits(3) - 1), ["new", "mid"]);
    assert.deepEqual(tags(fits(2)), ["new", "mid"]);
    assert.deepEqual(tags(fits(2) - 1), ["new"]);
    assert.deepEqual(tags(size), ["new"]);
    assert.equal(readForProposer("general", { maxChars: size - 1, env }), "", "an entry is never cut: the newest does not fit, so nothing is returned");
  });

  it("returns nothing for a domain with no entries, ignores what is not an entry, and refuses a maxChars that is not a positive safe integer", () => {
    const { dir, env } = home();
    assert.equal(readForProposer("general", { maxChars: 100, env }), "");
    assert.deepEqual(readdirSync(dir), [], "reading creates nothing");
    write(env, "general", "notes.txt", "not an entry");
    write(env, "general", "20261201T000000Z-a.md", "# Lesson a");
    mkdirSync(join(libraryDir("general", { env }), "entries", "20261230T000000Z-dir.md"));
    assert.equal(readForProposer("general", { maxChars: 100, env }), "# Lesson a");
    for (const bad of [0, -1, 1.5, "100", NaN, Infinity, undefined, null]) assert.throws(() => readForProposer("general", { maxChars: bad, env }), refused(/maxChars/), String(bad));
  });

  it("gives a later proposer of the same domain the lesson that was recorded, and one of another domain nothing", () => {
    const { env } = home();
    record("general", "run1", reflection(), { env, now: NOW });
    const same = readForProposer("general", { maxChars: 10_000, env });
    assert.match(same, /lesson: in AGENTS\.md, name every required file/);
    assert.match(same, /verdict: helped/);
    assert.equal(readForProposer("legal", { maxChars: 10_000, env }), "");
    record("general", "run2", reflection({ experience: EXPERIENCE.replace("name every required file", "NEWER LESSON") }), { env, now: new Date(NOW.getTime() + 86_400_000) });
    const later = readForProposer("general", { maxChars: 10_000, env });
    assert.ok(later.indexOf("NEWER LESSON") < later.indexOf("name every required file"), "the newer lesson comes first");
  });
});
