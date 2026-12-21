// The library of harness-loop: the lessons that runs leave for later runs of the same domain, in $XDG_DATA_HOME/opencode/apana/harness-loop/library/<domain>/entries/<time>-<runId>.md (default
// XDG_DATA_HOME: ~/.local/share). A run records at most one lesson, and only when its reflection holds a non-empty <experience> block: "when evidence is insufficient, reflection adds no new
// experience entry" (https://arxiv.org/html/2610.14224); the verdict of every edit is kept in the run's own report whether or not a lesson transfers, so `record` returns the rows it parsed.
// A verdict is one of helped, hurt, no observed effect, confounded (the words the reflector is told to write); a row with any other word, a lesson with no edit rows to rest on, two lessons,
// and a set of rows that is not the identified edits (a missing id, a doubled one, a stranger) are refused, and a refusal writes nothing. A domain and a run id are one safe path component each.
// A lesson is model-written text that later proposers read: it is evidence for them, never an instruction (the role texts say so).
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Refused } from "../../../review-diff/scripts/start-reviewer.mjs";
import { VERDICTS } from "./prompts.mjs";

const refuse = (message) => {
  throw new Refused(message);
};
const ROW_FIELDS = ["edit", "component", "candidates", "change", "observed", "verdict"];
const LESSON_FIELDS = ["cue", "lesson", "evidence", "confidence"];

/** One path component that is safe to put in a file name: letters, digits, `.`, `_` and `-`, starting with a letter or a digit, and no `..`. Returns it. */
export function checkName(value, what) {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) || value.includes("..")) refuse(`${what} ${JSON.stringify(value)} is not a safe name (letters, digits, ".", "_" and "-", not starting with a punctuation mark, no "..")`);
  return value;
}

/** The folder of one domain's library: $XDG_DATA_HOME/opencode/apana/harness-loop/library/<domain>. */
export function libraryDir(domain, { env = process.env } = {}) {
  return join(env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode", "apana", "harness-loop", "library", checkName(domain, "domain"));
}

/** `{ key: value }` of the lines `key: value` of a block, a line that is not one continuing the value before it; a new row starts at each `rowStart` key (when given). */
function fieldsOf(block, names, rowStart) {
  const rows = [];
  let current = null;
  let last = null;
  for (const line of block.split("\n")) {
    const match = /^\s*([a-z]+):[ \t]*(.*?)\s*$/.exec(line);
    if (match && names.includes(match[1])) {
      if (!current || match[1] === rowStart) {
        current = {};
        rows.push(current);
      }
      current[match[1]] = match[2];
      last = match[1];
    } else if (current && last && line.trim()) current[last] = `${current[last]} ${line.trim()}`.trim();
  }
  return rows;
}
const blocks = (text, tag) => [...text.matchAll(new RegExp(`<${tag}>([^]*?)</${tag}>`, "g"))].map((match) => match[1]);

/**
 * `{ rows, experience }` of a reflection: one row per edit of its <edits> block ({ edit, component, candidates, change, observed, verdict }, the verdict one of the four words, lower case) and the one lesson of
 * its <experience> block ({ cue, lesson, evidence, confidence }), or null when there is none (an empty block, NO_ENTRY or no block). With `editIds`, the rows must be exactly those edits, each once.
 */
export function parseReflection(text, { editIds } = {}) {
  const source = String(text ?? "");
  const rows = blocks(source, "edits").flatMap((block) => fieldsOf(block, ROW_FIELDS, "edit"));
  for (const row of rows) {
    if (!row.edit) refuse("a row of the edits block has no edit id");
    if (row.verdict === undefined) refuse(`edit ${row.edit} has no verdict`);
    const word = row.verdict.replace(/^[\s`*_"']+|[\s`*_"']+$/g, "").toLowerCase();
    if (!VERDICTS.includes(word)) refuse(`verdict ${JSON.stringify(row.verdict)} of edit ${row.edit} is not one of ${VERDICTS.join(", ")}`);
    row.verdict = word;
  }
  const seen = new Set();
  for (const { edit } of rows) {
    if (seen.has(edit)) refuse(`edit ${edit} twice in the edits block: one verdict per edit`);
    seen.add(edit);
  }
  if (editIds) {
    for (const edit of seen) if (!editIds.includes(edit)) refuse(`${edit} is not an identified edit`);
    for (const edit of editIds) if (!seen.has(edit)) refuse(`no verdict for edit ${edit}`);
  }
  const lessons = blocks(source, "experience").filter((block) => block.trim());
  if (lessons.length > 1) refuse("a reflection holds at most one lesson: it has more than one <experience> block");
  const declined = /^\s*NO_ENTRY\s*$/m.test(source);
  if (!lessons.length) return { rows, experience: null };
  if (declined) refuse("the reflection both writes a lesson and says NO_ENTRY");
  const [experience] = fieldsOf(lessons[0], LESSON_FIELDS);
  if (!experience?.cue || !experience.lesson) refuse("the experience block needs a cue and a lesson");
  return { rows, experience };
}

function writeAtomic(file, text) {
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, text);
  renameSync(temporary, file);
}
const stamp = (now) => now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
const entryText = ({ domain, runId, now, rows, experience }) =>
  [
    `# Lesson from run ${runId}`,
    "",
    `- domain: ${domain}`,
    `- run: ${runId}`,
    `- recorded: ${now.toISOString()}`,
    "",
    "## Lesson",
    "",
    ...LESSON_FIELDS.filter((key) => experience[key]).map((key) => `${key}: ${experience[key]}`),
    "",
    "## What each edit did",
    "",
    ...rows.flatMap((row) => [`### ${row.edit}`, ...ROW_FIELDS.slice(1).filter((key) => row[key]).map((key) => `${key}: ${row[key]}`), ""]),
  ].join("\n");

/**
 * Records the lesson of a run's reflection. Nothing is written, and no folder made, when the reflection holds no lesson (`written: false`); a lesson without edit rows, a bad verdict and the other
 * refusals of `parseReflection` throw. A run that was recorded already is not recorded again (`duplicate: true`, the path of the entry that is there), whatever the time. Always returns the parsed
 * `rows` (and `experience`), so that a report can keep every verdict even when no lesson is written. `editIds` are the edits that were identified, when the caller knows them.
 */
export function record(domain, runId, reflection, { env = process.env, now = new Date(), editIds } = {}) {
  checkName(domain, "domain");
  checkName(runId, "run id");
  const parsed = parseReflection(reflection, { editIds });
  if (!parsed.experience) return { written: false, ...parsed };
  if (!parsed.rows.length) refuse("a lesson needs the edit rows it rests on: the reflection has no edit row");
  const entries = join(libraryDir(domain, { env }), "entries");
  let existing;
  try {
    existing = readdirSync(entries).find((name) => name.slice(name.indexOf("-") + 1) === `${runId}.md`);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (existing) return { written: false, duplicate: true, path: join(entries, existing), ...parsed };
  mkdirSync(entries, { recursive: true });
  const path = join(entries, `${stamp(now)}-${runId}.md`);
  writeAtomic(path, entryText({ domain, runId, now, ...parsed }));
  return { written: true, path, ...parsed };
}

/**
 * What a proposer of `domain` reads: the newest entries first, whole, joined by a blank line, and never more than `maxChars` characters; it stops at the first entry that does not fit,
 * so an entry is never cut. Empty when there is no entry. Reading creates nothing.
 */
export function readForProposer(domain, { maxChars, env = process.env } = {}) {
  const entries = join(libraryDir(domain, { env }), "entries");
  if (!Number.isSafeInteger(maxChars) || maxChars < 1) refuse(`maxChars is a positive safe integer: ${String(maxChars)}`);
  let names;
  try {
    names = readdirSync(entries);
  } catch (error) {
    if (error.code === "ENOENT") return "";
    throw error;
  }
  const kept = [];
  let used = 0;
  for (const name of names.filter((entry) => entry.endsWith(".md") && statSync(join(entries, entry)).isFile()).sort().reverse()) {
    const text = readFileSync(join(entries, name), "utf8").trimEnd();
    const cost = text.length + (kept.length ? 2 : 0);
    if (used + cost > maxChars) break;
    kept.push(text);
    used += cost;
  }
  return kept.join("\n\n");
}
