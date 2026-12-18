import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, constants, existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, unlinkSync, writeFileSync, appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { INPUT_SCHEMA, excludedName, machinesEnabled, setupSearchRead } from "../search-read.mjs";
import { fakeCtx, tempDir } from "./support/fake-ctx.mjs";

const REAL_RG = process.env.PATH.split(":").map((dir) => join(dir, "rg")).find((candidate) => existsSync(candidate));

// A stand-in `rg` that logs its argv (not --version), can delay, and can answer a --json call with canned output; otherwise it runs the real one.
const WRAPPER = `#!${process.execPath}
const fs = require("fs");
const cp = require("child_process");
const args = process.argv.slice(2);
const env = process.env;
if (env.SR_VERSION && args[0] === "--version") { process.stdout.write(env.SR_VERSION + "\\n"); process.exit(0); }
if (args[0] !== "--version") {
  fs.appendFileSync(env.SR_LOG, JSON.stringify({ args, cwd: process.cwd() }) + "\\n");
  const calls = fs.readFileSync(env.SR_LOG, "utf8").split("\\n").filter((l) => l.includes('"--json"')).length;
  const from = Number(env.SR_DELAY_FROM || 0);
  if (env.SR_DELAY && (args.includes("--json") ? calls >= (from || 1) : from === 0)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(env.SR_DELAY));
  if (env.SR_FAKE_FILES && args.includes("--files")) {
    process.stdout.write(fs.readFileSync(env.SR_FAKE_FILES), () => process.exit(0));
    return;
  }
  if (env.SR_FAKE && args.includes("--json")) {
    const plan = JSON.parse(fs.readFileSync(env.SR_FAKE, "utf8"));
    const step = plan[Math.min(calls - 1, plan.length - 1)];
    process.stdout.write(step.out, () => process.exit(step.exit ?? 0));
    return;
  }
}
const result = cp.spawnSync(env.SR_REAL_RG, args, { stdio: "inherit" });
process.exit(result.status ?? 2);
`;
const binDir = tempDir("apana-sr-bin-");
writeFileSync(join(binDir, "rg"), WRAPPER);
chmodSync(join(binDir, "rg"), 0o755);

const CALL = { sessionID: "ses_1", agent: "build", messageID: "msg_1", id: "call_1" };
const text = (lines) => `${lines.join("\n")}\n`;
const MAIN = text(["package demo", "", "fun example() {", "  firstMatch()", "  secondMatch()", "}"]);

/** A temporary Git repository as the project, a fake plugin context on it, and the tool registered by setupSearchRead. */
async function build({ files = {}, links = {}, outside = {}, base = "", env = {}, budget, ctxOptions = {} } = {}) {
  const parent = realpathSync(tempDir("apana-sr-"));
  const root = join(parent, "proj");
  mkdirSync(root);
  spawnSync("git", ["init", "-q", root]);
  const put = (dir, name, content) => {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content);
  };
  for (const [name, content] of Object.entries(files)) put(root, name, content);
  for (const [name, content] of Object.entries(outside)) put(join(parent, "outside"), name, content);
  for (const [name, target] of Object.entries(links)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    symlinkSync(target.startsWith("/") ? target : join(root, target), join(root, name));
  }
  const log = join(parent, "rg.log");
  writeFileSync(log, "");
  const fakePlan = join(parent, "fake.json");
  const setupEnv = {
    PATH: `${binDir}:/usr/bin:/bin`, SR_LOG: log, SR_REAL_RG: REAL_RG, SR_FAKE_PLAN: fakePlan, ...env,
  };
  if (env.SR_FAKE === true) setupEnv.SR_FAKE = fakePlan;
  if (env.SR_FAKE_FILES === true) setupEnv.SR_FAKE_FILES = join(parent, "files.bin");
  const baseDirectory = base ? join(root, base) : root;
  const fake = fakeCtx({ directory: baseDirectory, project: root, ...ctxOptions });
  const registration = await setupSearchRead(fake.ctx, setupEnv, { scanBudgetMs: budget });
  const tool = fake.tools.get("search_read");
  const entries = () => readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const api = {
    root, parent, fake, registration, tool, log, entries, put: (name, content) => put(root, name, content),
    discovery: () => entries().filter((entry) => entry.args.includes("--files")),
    content: () => entries().filter((entry) => entry.args.includes("--json")),
    plan: (steps) => writeFileSync(fakePlan, JSON.stringify(steps)),
    run: (args, call = {}) => tool.execute(args, { ...CALL, ...call }),
  };
  return api;
}
const bodyOf = (result) => result.content.split("\n");
const SUMMARY = JSON.stringify({ type: "summary", data: {} });
const jsonl = (...records) => `${records.map((record) => (typeof record === "string" ? record : JSON.stringify(record))).join("\n")}\n`;
const begin = (path) => ({ type: "begin", data: { path: { text: path } } });
const match = (path, number, start = 0) => ({ type: "match", data: { path: { text: path }, lines: { text: "x\n" }, line_number: number, absolute_offset: 0, submatches: [{ match: { text: "x" }, start, end: start + 1 }] } });
const end = (path, binary) => ({ type: "end", data: { path: { text: path }, ...(binary === undefined ? {} : { binary_offset: binary }), stats: {} } });

describe("registration and setup", () => {
  it("is on with no environment setting, and off only when APANA_SEARCH_READ is exactly 0", async () => {
    for (const value of [undefined, "", "1", "true", "yes", " 0", "off"]) {
      const f = await build({ files: { "a.kt": "x\n" }, env: { APANA_SEARCH_READ: value } });
      assert.ok(f.tool, `registered with ${JSON.stringify(value)}`);
      await f.registration.dispose();
    }
    const off = await build({ env: { APANA_SEARCH_READ: "0" } });
    assert.equal(off.registration, undefined);
    assert.equal(off.fake.tools.size, 0);
  });
  it("registers one tool with the plain JSON schema, no codemode and a grep permission, and dispose removes it", async () => {
    const f = await build({ files: { "a.kt": "x\n" } });
    assert.equal(f.tool.name, "search_read");
    assert.equal(f.tool.description, "Search file contents with ripgrep and return every match with numbered lines of context around it, so finding a line and reading the lines near it take one call. Give searches to run up to 8 independent searches in one call and get one answer with a section per search; give pattern for a single search.");
    assert.deepEqual(f.tool.options, { codemode: false, permission: "grep" });
    assert.equal(f.tool.input, INPUT_SCHEMA);
    assert.equal(INPUT_SCHEMA.additionalProperties, false);
    assert.equal(INPUT_SCHEMA.required, undefined, "pattern or searches: the rule is checked in code, with no anyOf");
    assert.equal(f.tool.output, undefined);
    await f.registration.dispose();
    assert.equal(f.fake.tools.size, 0);
  });
  it("refuses each unsupported profile and leaves nothing registered", async () => {
    const refusals = {
      "machines on": { env: { OPENCODE_FLAGS: "machines" } },
      "positive machines last": { env: { OPENCODE_FLAGS: "-machines,machines" } },
      "all after -machines": { env: { OPENCODE_FLAGS: "-machines,all" } },
      "all": { env: { OPENCODE_FLAGS: "all" } },
      "no ripgrep": { env: { PATH: "/nonexistent" } },
      "relative PATH entry only": { env: { PATH: "bin" } },
      "workspace": { ctxOptions: { mutate: (ctx) => (ctx.location.workspaceID = "wrk_1") } },
      "no permission.assert": { ctxOptions: { missing: ["permission.assert"] } },
      "no tool.transform": { ctxOptions: { missing: ["tool.transform"] } },
      "relative directory": { ctxOptions: { mutate: (ctx) => (ctx.location.directory = "rel") } },
      "failing registration": { ctxOptions: { failAt: "tool.transform" } },
    };
    for (const [name, { env, ctxOptions = {} }] of Object.entries(refusals)) {
      const { mutate, ...options } = ctxOptions;
      const parent = realpathSync(tempDir("apana-sr-"));
      const fake = fakeCtx({ directory: parent, project: parent, ...options });
      mutate?.(fake.ctx);
      const full = { PATH: `${binDir}:/usr/bin:/bin`, SR_LOG: join(parent, "log"), SR_REAL_RG: REAL_RG, ...env };
      for (const key of Object.keys(full)) if (full[key] === undefined) delete full[key];
      await assert.rejects(setupSearchRead(fake.ctx, full), undefined, name);
      assert.equal(fake.tools.size, 0, name);
    }
  });
  it("refuses a ripgrep older than 13, a PATH entry inside the project and a missing O_NOFOLLOW", async () => {
    const old = await build({ env: { SR_VERSION: "ripgrep 12.1.1", PATH: binDir } }).catch((error) => error);
    assert.ok(old instanceof Error);
    const parent = realpathSync(tempDir("apana-sr-"));
    mkdirSync(join(parent, "bin"));
    writeFileSync(join(parent, "bin", "rg"), WRAPPER);
    chmodSync(join(parent, "bin", "rg"), 0o755);
    const fake = fakeCtx({ directory: parent, project: parent });
    await assert.rejects(setupSearchRead(fake.ctx, { PATH: join(parent, "bin"), SR_REAL_RG: REAL_RG, SR_LOG: join(parent, "l") }));
    for (const missing of ["O_NOFOLLOW", "O_NONBLOCK"]) {
      const bare = fakeCtx({ directory: parent, project: parent });
      const env = { PATH: `${binDir}:/usr/bin:/bin`, SR_REAL_RG: REAL_RG, SR_LOG: join(parent, "l") };
      await assert.rejects(setupSearchRead(bare.ctx, env, { constants: { ...constants, [missing]: 0 } }), missing);
      assert.equal(bare.tools.size, 0);
      await (await setupSearchRead(bare.ctx, env)).dispose();
    }
  });
  it("uses the first acceptable ripgrep on PATH: an older one and one that links into the project are passed over", async () => {
    const parent = realpathSync(tempDir("apana-sr-"));
    const root = join(parent, "proj");
    mkdirSync(join(root, "tools"), { recursive: true });
    writeFileSync(join(root, "a.kt"), "hit\n");
    const inProject = join(root, "tools", "rg");
    writeFileSync(inProject, `#!/bin/sh\necho ran > "${join(parent, "ran")}"\nexec "$SR_REAL_RG" "$@"\n`);
    chmodSync(inProject, 0o755);
    const older = join(parent, "older");
    mkdirSync(older);
    writeFileSync(join(older, "rg"), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "ripgrep 12.1.1"; exit 0; fi\nexec "$SR_REAL_RG" "$@"\n`);
    chmodSync(join(older, "rg"), 0o755);
    const linked = join(parent, "linked");
    mkdirSync(linked);
    symlinkSync(inProject, join(linked, "rg"));
    const later = join(parent, "later");
    mkdirSync(later);
    symlinkSync(realpathSync(REAL_RG), join(later, "rg"));
    const log = join(parent, "rg.log");
    writeFileSync(log, "");
    const env = { SR_LOG: log, SR_REAL_RG: REAL_RG };
    const fake = fakeCtx({ directory: root, project: root });
    const registration = await setupSearchRead(fake.ctx, { ...env, PATH: `${older}:${linked}:${binDir}:${later}` });
    const result = await fake.tools.get("search_read").execute({ pattern: "hit", context: 0 }, CALL);
    assert.match(result.content, /a\.kt/);
    assert.ok(readFileSync(log, "utf8").includes('"--json"'), "the accepted ripgrep on PATH runs the search");
    assert.equal(existsSync(join(parent, "ran")), false, "an rg that links into the project never runs");
    await registration.dispose();
    await assert.rejects(setupSearchRead(fakeCtx({ directory: root, project: root }).ctx, { ...env, PATH: `${older}:${linked}` }), /unsupported ripgrep/);
  });
  it("refuses a duplicate registration", async () => {
    const f = await build({ files: { "a.kt": "x\n" } });
    const env = { PATH: `${binDir}:/usr/bin:/bin`, SR_LOG: f.log, SR_REAL_RG: REAL_RG };
    await assert.rejects(setupSearchRead(f.fake.ctx, env), /already registered/);
    assert.ok(f.fake.tools.has("search_read"), "the first registration stays");
  });
  it("reads OPENCODE_FLAGS with the last mention winning, and machines are off unless a flag may turn them on", () => {
    for (const [flags, expected] of [
      ["-machines", false], [" -machines ", false], ["todo,-machines", false], ["all,-machines", false], ["machines,-machines", false], ["-machines,todo", false],
      ["", false], [undefined, false], ["-all", false], ["todo", false],
      ["-machines,all", true], ["-machines,machines", true], ["machines", true], ["all", true], ["machines,all", true], ["all,machines", true],
    ]) assert.equal(machinesEnabled(flags), expected, String(flags));
  });
  it("registers on a project that is a filesystem root and on a directory outside the project", async () => {
    for (const mutate of [(ctx) => (ctx.location.project.directory = "/"), (ctx) => (ctx.location.directory = tempDir("apana-out-"))]) {
      const parent = realpathSync(tempDir("apana-sr-"));
      const fake = fakeCtx({ directory: parent, project: parent });
      mutate(fake.ctx);
      const registration = await setupSearchRead(fake.ctx, { PATH: `${binDir}:/usr/bin:/bin`, SR_LOG: join(parent, "log"), SR_REAL_RG: REAL_RG });
      assert.ok(fake.tools.has("search_read"));
      await registration.dispose();
    }
  });
  it("folds case when excluding .git components and .env names", () => {
    for (const name of [".git/config", "a/.GIT/config", ".Git/x", ".env", "a/.ENV", ".Env", ".env.local", ".ENV.LOCAL", ".env.production"]) assert.equal(excludedName(name), true, name);
    for (const name of [".env.example", "x/.ENV.EXAMPLE", ".gitignore", ".github/a", "env", "src/.environment", "a.env", ".envrc"]) assert.equal(excludedName(name), false, name);
  });
});

describe("input", () => {
  it("rejects extra properties, wrong types, out-of-range values, NUL and line breaks in the pattern", async () => {
    const f = await build({ files: { "a.kt": "x\n" } });
    const bad = [
      {}, { pattern: "" }, { pattern: 1 }, { pattern: "x", extra: 1 }, { pattern: "x", path: "" }, { pattern: "x", include: 5 }, { pattern: "x", literal: "yes" },
      { pattern: "x", caseSensitive: 0 }, { pattern: "x", context: -1 }, { pattern: "x", context: 1.5 }, { pattern: "x", limit: 0 },
      { pattern: "x", limit: 21 }, { pattern: "a\0b" }, { pattern: "a\nb" }, { pattern: "a\rb" }, { pattern: "x", path: "a\0" }, { pattern: "x", include: "*.k\0t" },
      { pattern: "x".repeat(1025) }, { pattern: "x", path: "p".repeat(4097) }, { pattern: "x", include: "i".repeat(513) }, null, "x", [],
    ];
    for (const args of bad) await assert.rejects(f.run(args), /invalid/, JSON.stringify(args)?.slice(0, 60));
    assert.deepEqual(f.entries(), [], "no child for invalid input");
    assert.deepEqual(f.fake.permission.calls, []);
  });
  it("accepts any context of 0 or more and reduces a large one to what the response can hold", async () => {
    assert.equal(INPUT_SCHEMA.properties.context.maximum, undefined);
    assert.equal(INPUT_SCHEMA.properties.searches.items.properties.context.maximum, undefined);
    const files = { "a.txt": text(Array.from({ length: 300 }, (_, n) => (n === 149 ? "hit" : `row ${n + 1}`))) };
    const f = await build({ files });
    const eleven = await f.run({ pattern: "hit", context: 11 });
    assert.equal(eleven.metadata.lines, 23, "11 lines on each side, above the old maximum of 10");
    const huge = await f.run({ pattern: "hit", context: 1_000_000_000 });
    assert.deepEqual(huge, await f.run({ pattern: "hit", context: 120 }));
    assert.ok(huge.metadata.lines <= 120);
    const listed = await f.run({ searches: [{ pattern: "hit", context: 15 }, { pattern: "row 1$" }], context: 1_000_000_000 });
    assert.equal(listed.metadata.results[0].lines, 31);
  });
  it("keeps false and 0 instead of replacing them with the defaults", async () => {
    const f = await build({ files: { "Main.kt": MAIN } });
    const result = await f.run({ pattern: "FIRSTMATCH", literal: false, caseSensitive: false, context: 0, limit: 1 });
    assert.equal(result.content, ['matches=1 files=1 lines=1 partial=false reasons=-', '"Main.kt"', "> 4 |   firstMatch()"].join("\n"));
    assert.ok(f.content()[0].args.includes("--ignore-case"));
    assert.ok(!f.content()[0].args.includes("--fixed-strings"));
    const defaults = await build({ files: { "Main.kt": MAIN } });
    await defaults.run({ pattern: "firstMatch" });
    assert.ok(!defaults.content()[0].args.includes("--ignore-case"));
    const literal = await build({ files: { "Main.kt": "a.c\nabc\n" } });
    assert.equal((await literal.run({ pattern: "a.c", literal: true })).metadata.matches, 1);
    assert.equal((await literal.run({ pattern: "a.c" })).metadata.matches, 2);
  });
});

describe("output", () => {
  it("formats matches, context, merges overlapping windows and reports exact counts", async () => {
    const f = await build({ files: { "src/Main.kt": MAIN } });
    const result = await f.run({ pattern: "Match", context: 1 });
    assert.equal(result.content, ["matches=2 files=1 lines=4 partial=false reasons=-", '"src/Main.kt"', "  3 | fun example() {", "> 4 |   firstMatch()", "> 5 |   secondMatch()", "  6 | }"].join("\n"));
    assert.deepEqual(result.metadata, { matches: 2, files: 1, lines: 4, bytes: Buffer.byteLength(result.content), partial: false, reasons: [] });
    assert.deepEqual(await f.run({ pattern: "Match", context: 1 }), result, "repeated runs agree");
  });
  it("separates distant windows with ... and never repeats a line", async () => {
    const lines = Array.from({ length: 30 }, (_, index) => (index === 1 || index === 20 ? `hit ${index + 1}` : `row ${index + 1}`));
    const f = await build({ files: { "a.txt": text(lines) } });
    const result = await f.run({ pattern: "hit", context: 1 });
    assert.deepEqual(bodyOf(result), [
      "matches=2 files=1 lines=6 partial=false reasons=-", '"a.txt"', "   1 | row 1", ">  2 | hit 2", "   3 | row 3",
      "...", "  20 | row 20", "> 21 | hit 21", "  22 | row 22",
    ]);
  });
  it("counts a line with several submatches once, strips CR, keeps tabs, escapes other control characters and handles Unicode", async () => {
    const f = await build({ files: { "u.txt": "a a a\r\n\tünï 𐍈 a\n\u0001a\n" } });
    const result = await f.run({ pattern: "a", context: 0, literal: true });
    assert.equal(result.metadata.matches, 3);
    assert.deepEqual(bodyOf(result).slice(2), ["> 1 | a a a", "> 2 | \tünï 𐍈 a", "> 3 | \\x01a"]);
  });
  it("clips lines over 300 code points around the first match and reports it", async () => {
    const long = `${"é".repeat(400)}NEEDLE${"𐍈".repeat(400)}`;
    const f = await build({ files: { "long.txt": `${"x".repeat(500)}\n${long}\n` } });
    const result = await f.run({ pattern: "NEEDLE", context: 1 });
    const rows = bodyOf(result);
    assert.match(result.content, /partial=true reasons=line-clipped/);
    const matchRow = rows.find((row) => row.startsWith("> 2 | "));
    const clipped = matchRow.slice("> 2 | ".length);
    assert.ok(clipped.endsWith(" [line clipped]") && clipped.includes("NEEDLE"));
    assert.equal(Array.from(clipped.slice(0, -" [line clipped]".length)).length, 300);
    assert.ok(!clipped.includes("�"));
    assert.ok(rows.find((row) => row.startsWith("  1 | ")).endsWith(" [line clipped]"), "context lines are clipped from the start");
    assert.equal(rows.at(-1), "[partial: line-clipped; counts shown only]");
  });
  it("returns the complete empty result when nothing matches", async () => {
    const f = await build({ files: { "a.kt": "nothing\n" } });
    const result = await f.run({ pattern: "absent" });
    assert.equal(result.content, "matches=0 files=0 lines=0 partial=false reasons=-");
    assert.deepEqual(result.metadata, { matches: 0, files: 0, lines: 0, bytes: result.content.length, partial: false, reasons: [] });
    assert.equal(f.fake.permission.calls.length, 1, "grep only: no read approval without a selected file");
  });
  it("orders files by UTF-8 bytes of the path and lines numerically", async () => {
    const f = await build({ files: { "b.txt": "hit\n", "a/z.txt": "hit\n", "é.txt": "hit\n", "a.txt": "hit\n", "Z/y.txt": "hit\n" } });
    const result = await f.run({ pattern: "hit", context: 0 });
    const names = bodyOf(result).filter((row) => row.startsWith('"'));
    assert.deepEqual(names, ['"Z/y.txt"', '"a.txt"', '"a/z.txt"', '"b.txt"', '"é.txt"']);
  });
  it("quotes a newline in a file name as JSON", async () => {
    const f = await build({ files: { "we\nird.kt": "hit\n" } });
    const result = await f.run({ pattern: "hit", context: 0 });
    assert.equal(bodyOf(result)[1], '"we\\nird.kt"');
    assert.deepEqual(f.fake.permission.calls[1].resources, ["we\nird.kt"]);
  });
  it("prints paths relative to the working directory, also above it", async () => {
    const f = await build({ files: { "src/a.kt": "hit\n", "top.kt": "hit\n", "src/deep/b.kt": "hit\n" }, base: "src" });
    const here = await f.run({ pattern: "hit", context: 0 });
    assert.deepEqual(bodyOf(here).filter((row) => row.startsWith('"')), ['"a.kt"', '"deep/b.kt"']);
    const above = await f.run({ pattern: "hit", context: 0, path: ".." });
    assert.deepEqual(bodyOf(above).filter((row) => row.startsWith('"')), ['"../top.kt"', '"a.kt"', '"deep/b.kt"']);
  });
});

describe("caps", () => {
  const many = (count, perFile) => Object.fromEntries(Array.from({ length: count }, (_, index) => [`f${String(index).padStart(2, "0")}.txt`, text(Array.from({ length: perFile }, () => "hit"))]));
  it("limits matching lines with a verified lookahead and reports matches", async () => {
    const f = await build({ files: { "a.txt": text(Array.from({ length: 12 }, (_, i) => `hit ${i + 1}`)) } });
    const result = await f.run({ pattern: "hit", context: 0 });
    assert.equal(result.metadata.matches, 10);
    assert.deepEqual(result.metadata.reasons, ["matches"]);
    assert.ok(result.content.endsWith("[partial: matches; counts shown only]"));
    assert.ok(!result.content.includes("hit 11"));
  });
  it("an exact cap is complete: exactly limit matches and exactly 8 files are not truncation", async () => {
    const exact = await build({ files: { "a.txt": text(Array.from({ length: 10 }, () => "hit")) } });
    assert.equal((await exact.run({ pattern: "hit", context: 0 })).metadata.partial, false);
    const eight = await build({ files: many(8, 1) });
    const eightResult = await eight.run({ pattern: "hit", context: 0 });
    assert.deepEqual([eightResult.metadata.files, eightResult.metadata.partial], [8, false]);
    const nine = await build({ files: many(9, 1) });
    const nineResult = await nine.run({ pattern: "hit", context: 0 });
    assert.deepEqual([nineResult.metadata.files, nineResult.metadata.reasons], [8, ["files"]]);
  });
  it("never lets an omitted match appear as context", async () => {
    const f = await build({ files: { "a.txt": text(["x", "hit 1", "hit 2", "hit 3", "y"]) } });
    const result = await f.run({ pattern: "hit", context: 3, limit: 2 });
    assert.ok(!result.content.includes("hit 3"));
    assert.ok(!result.content.includes(" y"));
    assert.deepEqual(bodyOf(result).slice(2, 5), ["  1 | x", "> 2 | hit 1", "> 3 | hit 2"]);
  });
  it("caps the excerpt at 120 numbered lines by trimming the outer context first", async () => {
    const f = await build({ files: Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`f${i}.txt`, text(Array.from({ length: 40 }, (_, n) => (n === 20 ? "hit" : `row ${n}`)))])) });
    const result = await f.run({ pattern: "hit", context: 10, limit: 20 });
    assert.ok(result.metadata.lines <= 120 && result.metadata.matches === 8);
    assert.ok(result.metadata.reasons.includes("lines"));
    assert.ok(result.metadata.lines >= 8 * 7, "context shrinks uniformly instead of dropping matches");
    const maximum = await build({ files: { "a.txt": text(Array.from({ length: 200 }, (_, n) => `hit ${n}`)) } });
    const result2 = await maximum.run({ pattern: "hit", context: 10, limit: 20 });
    assert.equal(result2.metadata.matches, 20);
    assert.equal(result2.metadata.lines, 20, "the context after the last match is clamped before the omitted match");
    assert.deepEqual(result2.metadata.reasons, ["matches"]);
  });
  it("keeps the whole content at 12,288 bytes or less and drops trailing groups when context 0 still does not fit", async () => {
    const files = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`${"d".repeat(200)}${i}.txt`, text(Array.from({ length: 4 }, (_, n) => `hit ${"é".repeat(290)} ${n}`))]));
    const f = await build({ files });
    const result = await f.run({ pattern: "hit", context: 3, limit: 20 });
    assert.ok(Buffer.byteLength(result.content, "utf8") <= 12_288);
    assert.equal(result.metadata.bytes, Buffer.byteLength(result.content, "utf8"));
    assert.ok(result.metadata.reasons.includes("bytes"));
    assert.ok(result.metadata.matches >= 1 && result.metadata.matches < 20);
    const headings = bodyOf(result).filter((row) => row.startsWith('"'));
    assert.equal(headings.length, result.metadata.files, "no orphaned heading");
  });
  it("trims a window of consecutive matches from its end when the cap is reached, instead of dropping the whole window", async () => {
    const f = await build({ files: { "run.txt": text(Array.from({ length: 20 }, (_, n) => `hit ${"é".repeat(299)} ${n}`)) } });
    const result = await f.run({ pattern: "hit", context: 0, limit: 20 });
    assert.ok(Buffer.byteLength(result.content, "utf8") <= 12_288);
    assert.ok(result.metadata.reasons.includes("bytes"));
    assert.ok(result.metadata.matches >= 15 && result.metadata.matches < 20, String(result.metadata.matches));
    const numbers = bodyOf(result).filter((row) => row.startsWith("> ")).map((row) => Number(row.slice(2, row.indexOf("|"))));
    assert.deepEqual(numbers, Array.from({ length: numbers.length }, (_, index) => index + 1), "the first lines stay, in order, with no gap");
  });
  it("skips later batches once the lookahead proves truncation, and merges many batches in order", async () => {
    const files = Object.fromEntries(Array.from({ length: 150 }, (_, index) => [`f${String(index).padStart(3, "0")}.txt`, index === 3 || index === 4 ? "hit\n" : "miss\n"]));
    const complete = await build({ files });
    const result = await complete.run({ pattern: "hit", context: 0 });
    assert.equal(result.metadata.matches, 2);
    assert.equal(complete.content().length, 3, "150 files make three batches of at most 64");
    assert.ok(complete.content().every((entry) => entry.args.length - entry.args.indexOf("--") - 2 <= 64));
    const early = await build({ files: Object.fromEntries(Array.from({ length: 150 }, (_, index) => [`f${String(index).padStart(3, "0")}.txt`, "hit\nhit\n"])) });
    const truncated = await early.run({ pattern: "hit", context: 0 });
    assert.deepEqual(truncated.metadata.reasons, ["matches"]);
    assert.equal(early.content().length, 1, "later batches were not searched");
  });
});

describe("what reaches ripgrep", () => {
  const FILES = {
    "src/Main.kt": MAIN, "src/Util.java": "firstMatch\n", ".hidden/x.kt": "firstMatch\n", ".gitignore": "ignored/\nignored.kt\nbuild/.env.example\n",
    "ignored/a.kt": "firstMatch\n", "ignored.kt": "firstMatch\n", ".env": "firstMatch\n", "sub/.env.local": "firstMatch\n", "sub/.env.example": "firstMatch\n",
    "build/.env.example": "firstMatch\n", "sub/.ENV": "firstMatch\n", "sub2/.Env": "firstMatch\n", "sub3/.ENV.LOCAL": "firstMatch\n", "sub4/.ENV.EXAMPLE": "firstMatch\n",
    "sub5/.GIT/config": "firstMatch\n",
  };
  const argvPaths = (f) => f.content().flatMap((entry) => entry.args.slice(entry.args.indexOf("--") + 2));
  it("uses the exact discovery and content argv, from the project root and the working directory", async () => {
    const f = await build({ files: FILES, base: "src" });
    await f.run({ pattern: "firstMatch", literal: true, caseSensitive: false, context: 0, path: ".." });
    assert.deepEqual(f.discovery().map((e) => e.args), [["--no-config", "--files", "--hidden", "--no-follow", "--null", "--glob=!**/.git/**", "--", "."]]);
    assert.equal(f.discovery()[0].cwd, f.root);
    const [content] = f.content();
    assert.equal(content.cwd, join(f.root, "src"));
    assert.deepEqual(content.args.slice(0, 10), ["--no-config", "--json", "--no-follow", "--no-mmap", "-j", "1", "--fixed-strings", "--ignore-case", "--", "firstMatch"]);
    assert.ok(content.args.slice(10).every((p) => p.startsWith(f.root)));
  });
  it("runs a second discovery with the include glob placed before the .git glob, and intersects", async () => {
    const f = await build({ files: FILES });
    const result = await f.run({ pattern: "firstMatch", include: "*.kt", context: 0 });
    assert.deepEqual(f.discovery().map((e) => e.args), [
      ["--no-config", "--files", "--hidden", "--no-follow", "--null", "--glob=!**/.git/**", "--", "."],
      ["--no-config", "--files", "--hidden", "--no-follow", "--null", "--glob=*.kt", "--glob=!**/.git/**", "--", "."],
    ]);
    assert.deepEqual(bodyOf(result).filter((row) => row.startsWith('"')), ['".hidden/x.kt"', '"src/Main.kt"']);
    assert.ok(!argvPaths(f).some((p) => p.endsWith("ignored.kt") || p.includes("/ignored/")), "an include never reveals what discovery ignored");
  });
  it("never passes .git, .env variants, ignored files or an excluded explicit path to the content search", async () => {
    const f = await build({ files: FILES });
    const attempts = [
      { pattern: "firstMatch" }, { pattern: "firstMatch", include: ".env" }, { pattern: "firstMatch", include: ".env.*" }, { pattern: "firstMatch", include: "**/.git/**" },
      { pattern: "firstMatch", include: "ignored.kt" }, { pattern: "firstMatch", include: "*.kt" }, { pattern: "firstMatch", path: ".env" }, { pattern: "firstMatch", path: "ignored" },
      { pattern: "firstMatch", path: "ignored.kt" }, { pattern: "firstMatch", path: ".git" }, { pattern: "firstMatch", path: "sub/.env.local" }, { pattern: "firstMatch", path: "sub5" },
      { pattern: "firstMatch", path: "build/.env.example", include: ".env.example" },
    ];
    const outputs = [];
    for (const args of attempts) outputs.push(await f.run({ ...args, context: 0, limit: 20 }));
    for (const entry of argvPaths(f)) {
      const lower = entry.toLowerCase();
      assert.ok(!lower.includes("/.git/") && !lower.endsWith("/.git"), entry);
      assert.ok(!/\/\.env(\.(?!example$)[^/]*)?$/.test(lower), entry);
      assert.ok(!entry.includes("/ignored/") && !entry.endsWith("/ignored.kt") && !entry.endsWith("build/.env.example"), entry);
    }
    for (const output of outputs) for (const name of [".env", ".env.local", ".ENV", ".Env", ".ENV.LOCAL", ".GIT", "ignored"]) assert.ok(!output.content.includes(`/${name}"`) && !output.content.includes(`"${name}"`), name);
    assert.deepEqual(outputs[6].metadata, { matches: 0, files: 0, lines: 0, bytes: outputs[6].content.length, partial: false, reasons: [] });
  });
  it("searches .env.example and its case variants only where discovery admits them", async () => {
    const f = await build({ files: FILES });
    const result = await f.run({ pattern: "firstMatch", context: 0, limit: 20 });
    const names = bodyOf(result).filter((row) => row.startsWith('"'));
    assert.ok(names.includes('"sub/.env.example"') && names.includes('"sub4/.ENV.EXAMPLE"'));
    assert.ok(!names.includes('"build/.env.example"'), "an ignored .env.example is not searched");
    for (const excluded of ['"sub/.env.local"', '"sub/.ENV"', '"sub2/.Env"', '"sub3/.ENV.LOCAL"', '"sub5/.GIT/config"', '".env"']) assert.ok(!names.includes(excluded), excluded);
  });
});

describe("binary and malformed streams", () => {
  const late = `${"needle\n".repeat(40_000)}\0tail\n`;
  it("never returns a late-NUL binary file even with many early matches, and the text file still wins", async () => {
    const f = await build({ files: { "a-late.bin": late, "b.txt": "needle\n" } });
    const direct = spawnSync(REAL_RG, ["--no-config", "--json", "--no-mmap", "-j", "1", "--", "needle", join(f.root, "a-late.bin")], { encoding: "utf8", maxBuffer: 1 << 28 });
    const endRecord = direct.stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((r) => r.type === "end");
    assert.ok(Number.isInteger(endRecord.data.binary_offset), "the fixture really is classified binary late");
    const result = await f.run({ pattern: "needle", limit: 1, context: 0 });
    assert.deepEqual(bodyOf(result).slice(1), ['"b.txt"', "> 1 | needle"]);
    assert.deepEqual(f.fake.permission.calls[1].resources, ["b.txt"]);
    assert.equal(result.metadata.partial, false);
    const only = await build({ files: { "a-late.bin": late } });
    assert.equal((await only.run({ pattern: "needle", limit: 1, context: 0 })).content, "matches=0 files=0 lines=0 partial=false reasons=-");
    assert.equal(only.fake.permission.calls.length, 1, "no read approval for provisional matches");
  });
  it("many binary files do not count toward the file cap or the lookahead", async () => {
    const files = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`a${String(i).padStart(2, "0")}.bin`, `needle\n\0\n`]));
    files["z.txt"] = "needle\n";
    const f = await build({ files });
    const result = await f.run({ pattern: "needle", context: 0 });
    assert.deepEqual([result.metadata.files, result.metadata.partial], [1, false]);
  });
  it("keeps only limit+1 descriptors per file and still drains the stream", async () => {
    const f = await build({ files: { "a.txt": text(Array.from({ length: 5000 }, () => "needle")) } });
    const result = await f.run({ pattern: "needle", limit: 3, context: 0 });
    assert.deepEqual(bodyOf(result).slice(2, 5), ["> 1 | needle", "> 2 | needle", "> 3 | needle"]);
    assert.deepEqual(result.metadata.reasons, ["matches"]);
  });
  it("invalid UTF-8 content is unreadable, not text evidence", async () => {
    const f = await build({ files: { "bad.txt": Buffer.from("needle \xff\xfe\n", "latin1"), "ok.txt": "needle\n" } });
    const result = await f.run({ pattern: "needle", context: 0 });
    assert.deepEqual(result.metadata.reasons, ["unreadable"]);
    assert.deepEqual(bodyOf(result).filter((row) => row.startsWith('"')), ['"ok.txt"']);
  });
  it("a binary file with a non-UTF-8 match line before the NUL is ignored, not reported as unreadable", async () => {
    const f = await build({ files: { "a.bin": Buffer.from("needle \xff\0 tail\n", "latin1"), "ok.txt": "needle\n" } });
    const result = await f.run({ pattern: "needle", context: 0 });
    assert.equal(result.metadata.partial, false);
    assert.deepEqual(bodyOf(result).filter((row) => row.startsWith('"')), ['"ok.txt"']);
  });
  const fakeFiles = { "a.txt": "x\n", "b.txt": "x\n" };
  const withPlan = async (steps, files = fakeFiles) => {
    const f = await build({ files, env: { SR_FAKE: true } });
    f.plan(typeof steps === "function" ? steps(f) : steps);
    return f;
  };
  const abs = (f, name) => join(f.root, name);
  it("commits a file only on an end with binary_offset null", async () => {
    const f = await withPlan((x) => [{ out: jsonl(begin(abs(x, "a.txt")), match(abs(x, "a.txt"), 1), end(abs(x, "a.txt"), null), begin(abs(x, "b.txt")), match(abs(x, "b.txt"), 1), end(abs(x, "b.txt"), 7), SUMMARY) }]);
    const result = await f.run({ pattern: "x", context: 0 });
    assert.deepEqual(bodyOf(result).filter((row) => row.startsWith('"')), ['"a.txt"']);
    assert.equal(result.metadata.partial, false);
  });
  it("treats a missing end, a missing binary_offset and a begin without match state as unreadable", async () => {
    for (const records of [
      (x) => [begin(abs(x, "a.txt")), match(abs(x, "a.txt"), 1), SUMMARY],
      (x) => [begin(abs(x, "a.txt")), match(abs(x, "a.txt"), 1), end(abs(x, "a.txt")), SUMMARY],
      (x) => [match(abs(x, "a.txt"), 1), end(abs(x, "a.txt"), null), SUMMARY],
      (x) => [begin(abs(x, "a.txt")), match(abs(x, "a.txt"), 0), end(abs(x, "a.txt"), null), SUMMARY],
      (x) => [begin(abs(x, "a.txt")), { ...match(abs(x, "a.txt"), 1), data: { ...match(abs(x, "a.txt"), 1).data, lines: { bytes: "AA==" } } }, end(abs(x, "a.txt"), null), SUMMARY],
    ]) {
      const f = await withPlan((x) => [{ out: jsonl(...records(x)) }]);
      const result = await f.run({ pattern: "x", context: 0 });
      assert.equal(result.metadata.matches, 0);
      assert.deepEqual(result.metadata.reasons, ["unreadable"]);
      assert.equal(f.fake.permission.calls.length, 1);
    }
  });
  it("fails on truncated JSON, an unknown path, a missing summary, an exit 2 and a path given as bytes", async () => {
    const cases = [
      (x) => ({ out: `${JSON.stringify(begin(abs(x, "a.txt")))}\n{"type":"mat` }),
      (x) => ({ out: jsonl(begin(abs(x, "zzz.txt")), end(abs(x, "zzz.txt"), null), SUMMARY) }),
      (x) => ({ out: jsonl(begin(abs(x, "a.txt")), match(abs(x, "a.txt"), 1), end(abs(x, "a.txt"), null)) }),
      (x) => ({ out: jsonl(SUMMARY), exit: 2 }),
      (x) => ({ out: jsonl({ type: "begin", data: { path: { bytes: "AA==" } } }, SUMMARY) }),
      () => ({ out: "not json\n" }),
    ];
    for (const make of cases) {
      const f = await withPlan((x) => [make(x)]);
      await assert.rejects(f.run({ pattern: "x", context: 0 }), /ripgrep failed/);
      assert.equal(f.fake.permission.calls.length, 1, "nothing partial was approved or returned");
    }
  });
  it("answers exit 2 with an invalid regex by a short sanitized message", async () => {
    const f = await build({ files: { "a.txt": "x\n" } });
    await assert.rejects(f.run({ pattern: "(" }), (error) => error.message === "search_read: invalid regular expression");
    const glob = await build({ files: { "a.txt": "x\n" } });
    await assert.rejects(glob.run({ pattern: "x", include: "[" }), (error) => error.message === "search_read: invalid include glob");
  });
  it("discards a batch whose record exceeds 1 MiB and marks scan-budget", async () => {
    const f = await withPlan((x) => [{ out: `${JSON.stringify(begin(abs(x, "a.txt")))}\n${"y".repeat(1_100_000)}\n` }]);
    const result = await f.run({ pattern: "x", context: 0 });
    assert.deepEqual(result.metadata.reasons, ["scan-budget"]);
    assert.equal(result.metadata.matches, 0);
  });
  it("gives the same files in the same order whatever order ripgrep reports them in", async () => {
    const forward = await withPlan((x) => [{ out: jsonl(begin(abs(x, "a.txt")), match(abs(x, "a.txt"), 1), end(abs(x, "a.txt"), null), begin(abs(x, "b.txt")), match(abs(x, "b.txt"), 1), end(abs(x, "b.txt"), null), SUMMARY) }]);
    const reverse = await withPlan((x) => [{ out: jsonl(begin(abs(x, "b.txt")), match(abs(x, "b.txt"), 1), end(abs(x, "b.txt"), null), begin(abs(x, "a.txt")), match(abs(x, "a.txt"), 1), end(abs(x, "a.txt"), null), SUMMARY) }]);
    const one = (await forward.run({ pattern: "x", context: 0 })).content;
    const two = (await reverse.run({ pattern: "x", context: 0 })).content;
    assert.equal(one, two);
    assert.deepEqual(forward.fake.permission.calls[1].resources, ["a.txt", "b.txt"]);
  });
  it("an interrupted final batch keeps only the earlier completed batches", async () => {
    const files = Object.fromEntries(Array.from({ length: 70 }, (_, index) => [`f${String(index).padStart(2, "0")}.txt`, "x\n"]));
    const f = await build({ files, env: { SR_FAKE: true } });
    f.plan([
      { out: jsonl(begin(abs(f, "f00.txt")), match(abs(f, "f00.txt"), 1), end(abs(f, "f00.txt"), null), SUMMARY) },
      { out: `${JSON.stringify(begin(abs(f, "f64.txt")))}\n${JSON.stringify(match(abs(f, "f64.txt"), 1))}\n${"y".repeat(1_100_000)}\n` },
    ]);
    const result = await f.run({ pattern: "x", context: 0 });
    assert.deepEqual(bodyOf(result).filter((row) => row.startsWith('"')), ['"f00.txt"']);
    assert.deepEqual(result.metadata.reasons, ["scan-budget"]);
  });
});

describe("containment", () => {
  const LOCAL = /local files only/;
  const names = (result) => bodyOf(result).filter((row) => row.startsWith('"'));
  const actions = (f) => f.fake.permission.calls.map((call) => call.action);
  it("refuses a path that names another resource before any approval or child", async () => {
    const f = await build({ files: { "a.kt": "hit\n" } });
    for (const path of ["local:foo", "wrk_1:x", "local"]) await assert.rejects(f.run({ pattern: "hit", path }), LOCAL, path);
    assert.deepEqual(f.entries(), []);
    assert.deepEqual(f.fake.permission.calls, []);
  });
  it("searches a path that resolves inside the project from the project root, however it is reached, with no external approval", async () => {
    const f = await build({
      files: { "src/a.kt": "hit\n", "real/inside.kt": "hit\n" }, links: { "link.kt": "src/a.kt", "dirlink": "real", "src/up": "real" },
    });
    const cases = [
      ["src", ['"src/a.kt"']], [join(f.root, "src"), ['"src/a.kt"']], ["src/a.kt", ['"src/a.kt"']], ["link.kt", ['"src/a.kt"']],
      ["dirlink", ['"real/inside.kt"']], ["dirlink/inside.kt", ['"real/inside.kt"']], ["src/up/inside.kt", ['"real/inside.kt"']],
      ["src/../real", ['"real/inside.kt"']], [".", ['"real/inside.kt"', '"src/a.kt"']],
    ];
    for (const [path, expected] of cases) {
      assert.deepEqual(names(await f.run({ pattern: "hit", path, context: 0 })), expected, path);
    }
    assert.ok(!actions(f).includes("external_directory"));
  });
  it("reports a missing path as missing, also outside the project, and asks nothing", async () => {
    const f = await build({ files: { "a.kt": "hit\n" } });
    for (const path of ["nope/missing.kt", "a.kt/x", join(f.parent, "nowhere"), join(f.parent, "nowhere", "x.kt")]) {
      await assert.rejects(f.run({ pattern: "hit", path }), /search path does not exist/, path);
    }
    assert.deepEqual(f.fake.permission.calls, []);
    assert.deepEqual(f.entries(), []);
  });
  it("asks external_directory, then grep, before any child for a directory outside the project, and searches only that directory", async () => {
    const f = await build({ files: { "a.kt": "hit\n" }, outside: { "secret.kt": "hit\n", "sub/deep.kt": "hit\n" } });
    const outside = join(f.parent, "outside");
    symlinkSync(join(f.root, "a.kt"), join(outside, "link.kt"));
    f.fake.permission.handler = async (input) => {
      if (input.action !== "read") assert.deepEqual(f.entries(), [], `no child before the ${input.action} approval`);
    };
    const result = await f.run({ pattern: "hit", path: outside, context: 0 });
    assert.deepEqual(actions(f), ["external_directory", "grep", "read"]);
    const [external, grep, read] = f.fake.permission.calls;
    assert.deepEqual(external, {
      sessionID: "ses_1", agent: "build", source: { type: "tool", messageID: "msg_1", id: "call_1" }, action: "external_directory", resources: [`${outside}/*`],
      save: [`${outside}/*`], metadata: { filepath: outside, parentDir: outside },
    });
    assert.deepEqual(grep.metadata, { root: ".", path: outside, include: "" });
    assert.deepEqual(read.resources, [`${outside}/secret.kt`, `${outside}/sub/deep.kt`]);
    assert.deepEqual(names(result), [`"${outside}/secret.kt"`, `"${outside}/sub/deep.kt"`]);
    assert.ok(!result.content.includes("a.kt"), "neither the project nor a symlink out of the folder is searched");
    assert.ok(f.discovery().every((entry) => entry.cwd === outside), "discovery runs from the outside folder");
  });
  it("judges a symlink or a sibling-prefix folder by where it really is: outside", async () => {
    const f = await build({ files: { "a.kt": "hit\n" }, links: { out: "../outside" }, outside: { "secret.kt": "hit\n" } });
    mkdirSync(join(f.parent, "proj-evil"));
    writeFileSync(join(f.parent, "proj-evil", "x.kt"), "hit\n");
    const outside = join(f.parent, "outside");
    const evil = join(f.parent, "proj-evil");
    for (const [path, folder, expected] of [
      ["out", outside, [`"${outside}/secret.kt"`]], ["out/secret.kt", outside, [`"${outside}/secret.kt"`]], ["../outside", outside, [`"${outside}/secret.kt"`]],
      ["../proj-evil", evil, [`"${evil}/x.kt"`]], ["../proj-evil/x.kt", evil, [`"${evil}/x.kt"`]],
    ]) {
      f.fake.permission.calls.length = 0;
      assert.deepEqual(names(await f.run({ pattern: "hit", path, context: 0 })), expected, path);
      assert.deepEqual(f.fake.permission.calls[0].resources, [`${folder}/*`], path);
      assert.equal(f.fake.permission.calls[0].action, "external_directory", path);
    }
  });
  it("searches only the named file when it is outside the project, not its neighbours", async () => {
    const f = await build({ files: { "a.kt": "hit\n" }, outside: { "one.kt": "hit\n", "two.kt": "hit\n", "sub/three.kt": "hit\n" } });
    const outside = join(f.parent, "outside");
    const result = await f.run({ pattern: "hit", path: join(outside, "one.kt"), context: 0 });
    assert.deepEqual(names(result), [`"${outside}/one.kt"`]);
    assert.deepEqual(f.fake.permission.calls[0].metadata, { filepath: join(outside, "one.kt"), parentDir: outside });
    assert.ok(f.content().flatMap((entry) => entry.args).every((arg) => !/two\.kt|three\.kt/.test(arg)));
    assert.ok(f.discovery().every((entry) => entry.args.includes("--max-depth")), "a single file lists only its own folder");
  });
  it("propagates an external_directory denial unchanged, with no child and no output", async () => {
    const f = await build({ files: { "a.kt": "hit\n" }, outside: { "secret.kt": "hit\n" } });
    const denial = new Error("denied: external_directory");
    f.fake.permission.handler = async (input) => {
      if (input.action === "external_directory") throw denial;
    };
    await assert.rejects(f.run({ pattern: "hit", path: join(f.parent, "outside") }), (error) => error === denial);
    assert.deepEqual(actions(f), ["external_directory"]);
    assert.deepEqual(f.entries(), []);
  });
  it("never searches .git, and never returns a .env file, in a folder outside the project", async () => {
    const f = await build({ files: { "a.kt": "hit\n" }, outside: { ".git/config": "hit\n", ".env": "hit\n", "ok.kt": "hit\n" } });
    const outside = join(f.parent, "outside");
    const all = await f.run({ pattern: "hit", path: outside, context: 0 });
    assert.deepEqual(names(all), [`"${outside}/ok.kt"`]);
    f.fake.permission.calls.length = 0;
    const before = f.entries().length;
    for (const path of [join(outside, ".git"), join(outside, ".git", "config"), join(f.root, ".git")]) {
      assert.equal((await f.run({ pattern: "hit", path, context: 0 })).metadata.matches, 0, path);
    }
    assert.equal((await f.run({ pattern: "hit", path: join(outside, ".env"), context: 0 })).metadata.matches, 0);
    assert.deepEqual(f.entries().slice(before).filter((entry) => entry.args.includes("--json")), [], "no content search for .git or .env");
  });
  it("never searches or returns a symlinked file or the content behind it", async () => {
    const f = await build({ files: { "a.kt": "hit\n" }, outside: { "secret.kt": "hit secret\n" }, links: { "l.kt": "a.kt", "o.kt": join("..", "outside", "secret.kt") } });
    const result = await f.run({ pattern: "hit", context: 0 });
    assert.deepEqual(bodyOf(result).filter((row) => row.startsWith('"')), ['"a.kt"']);
    assert.ok(!result.content.includes("secret"));
    assert.ok(f.content().flatMap((e) => e.args).every((arg) => !arg.endsWith("l.kt") && !arg.endsWith("o.kt")));
  });
  it("rejects a file that changed between the search and the open (size) as changed", async () => {
    const f = await build({ files: { "a.kt": "hit\n", "b.kt": "hit\n" } });
    f.fake.permission.handler = async (input) => {
      if (input.action === "read") appendFileSync(join(f.root, "a.kt"), "more\n");
    };
    const result = await f.run({ pattern: "hit", context: 0 });
    assert.deepEqual(result.metadata.reasons, ["changed"]);
    assert.deepEqual(bodyOf(result).filter((row) => row.startsWith('"')), ['"b.kt"']);
  });
  it("does not follow a file replaced by a symlink after approval", async () => {
    const f = await build({ files: { "a.kt": "hit\n" }, outside: { "secret.kt": "hit secret\n" } });
    f.fake.permission.handler = async (input) => {
      if (input.action !== "read") return;
      unlinkSync(join(f.root, "a.kt"));
      symlinkSync(join(f.parent, "outside", "secret.kt"), join(f.root, "a.kt"));
    };
    const result = await f.run({ pattern: "hit", context: 0 });
    assert.ok(!result.content.includes("secret"));
    assert.deepEqual(result.metadata.reasons, ["unreadable"]);
    assert.equal(result.metadata.matches, 0);
  });
});

describe("permissions", () => {
  it("asserts grep with the pattern before any child, then read with the sorted unique selected paths before any excerpt", async () => {
    const f = await build({ files: { "b.kt": "hit\n", "a.kt": "hit\nhit\n" } });
    const seen = [];
    f.fake.permission.handler = async (input) => seen.push([input.action, f.entries().length]);
    await f.run({ pattern: "hit", path: ".", include: "*.kt", context: 0 });
    const [grep, read] = f.fake.permission.calls;
    assert.deepEqual(grep, {
      sessionID: "ses_1", agent: "build", source: { type: "tool", messageID: "msg_1", id: "call_1" }, action: "grep", resources: ["hit"], save: ["*"],
      metadata: { root: ".", path: ".", include: "*.kt" },
    });
    assert.deepEqual(read, { sessionID: "ses_1", agent: "build", source: { type: "tool", messageID: "msg_1", id: "call_1" }, action: "read", resources: ["a.kt", "b.kt"], save: ["*"], metadata: {} });
    assert.equal(seen[0][1], 0, "no child before the grep approval");
    assert.ok(seen[1][1] >= 3, "discovery twice and one content search happened before the read approval");
    const defaults = await build({ files: { "a.kt": "hit\n" } });
    await defaults.run({ pattern: "hit" });
    assert.deepEqual(defaults.fake.permission.calls[0].metadata, { root: ".", path: ".", include: "" });
  });
  it("propagates a grep denial unchanged with no child and no output", async () => {
    const f = await build({ files: { "a.kt": "hit\n" } });
    const denial = new Error("denied: grep");
    f.fake.permission.handler = async () => {
      throw denial;
    };
    await assert.rejects(f.run({ pattern: "hit" }), (error) => error === denial);
    assert.deepEqual(f.entries(), []);
  });
  it("propagates a read denial unchanged, including with several resources, and returns nothing", async () => {
    const f = await build({ files: { "a.kt": "hit\n", "b.kt": "hit\n", ".env.example": "hit\n" } });
    const denial = new Error("denied: read");
    f.fake.permission.handler = async (input) => {
      if (input.action === "read") throw denial;
    };
    await assert.rejects(f.run({ pattern: "hit" }), (error) => error === denial);
    assert.deepEqual(f.fake.permission.calls[1].resources, [".env.example", "a.kt", "b.kt"]);
  });
  it("no read approval is asked when nothing was selected", async () => {
    const f = await build({ files: { "a.kt": "miss\n" } });
    await f.run({ pattern: "hit" });
    assert.deepEqual(f.fake.permission.calls.map((c) => c.action), ["grep"]);
  });
});

describe("cancellation, timeout and lifecycle", () => {
  it("stops before the grep approval and between steps when the signal is already aborted", async () => {
    const f = await build({ files: { "a.kt": "hit\n" } });
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(f.run({ pattern: "hit" }, { signal: controller.signal }), (error) => error.message === "search_read was stopped.");
    assert.deepEqual(f.fake.permission.calls, []);
    assert.deepEqual(f.entries(), []);
  });
  it("stops after the grep approval if the call was aborted while waiting", async () => {
    const f = await build({ files: { "a.kt": "hit\n" } });
    const controller = new AbortController();
    f.fake.permission.handler = async () => controller.abort();
    await assert.rejects(f.run({ pattern: "hit" }, { signal: controller.signal }), /was stopped/);
    assert.deepEqual(f.entries(), []);
  });
  it("kills the running child on abort and discards evidence", async () => {
    const f = await build({ files: { "a.kt": "hit\n" }, env: { SR_DELAY: "4000" } });
    const controller = new AbortController();
    const started = Date.now();
    const running = f.run({ pattern: "hit" }, { signal: controller.signal });
    setTimeout(() => controller.abort(), 300);
    await assert.rejects(running, /was stopped/);
    assert.ok(Date.now() - started < 3000);
    assert.equal(f.fake.permission.calls.length, 1);
  });
  it("dispose aborts a running call", async () => {
    const f = await build({ files: { "a.kt": "hit\n" }, env: { SR_DELAY: "4000" } });
    const started = Date.now();
    const running = f.run({ pattern: "hit" });
    setTimeout(() => f.registration.dispose(), 300);
    await assert.rejects(running, /was stopped/);
    assert.ok(Date.now() - started < 3000);
    await assert.rejects(f.run({ pattern: "hit" }), /was stopped/);
  });
  it("throws a timeout when the scan budget ends with no selected match", async () => {
    const f = await build({ files: { "a.kt": "hit\n" }, env: { SR_DELAY: "4000" }, budget: 300 });
    const started = Date.now();
    await assert.rejects(f.run({ pattern: "hit" }), (error) => error.message === "search_read: search timed out");
    assert.ok(Date.now() - started < 3000);
  });
  it("returns the evidence of earlier completed batches with scan-budget when a later batch times out", async () => {
    const files = Object.fromEntries(Array.from({ length: 70 }, (_, index) => [`f${String(index).padStart(2, "0")}.txt`, index === 0 ? "hit\n" : "miss\n"]));
    const f = await build({ files, env: { SR_DELAY: "4000", SR_DELAY_FROM: "2" }, budget: 1500 });
    const result = await f.run({ pattern: "hit", context: 0 });
    assert.deepEqual(bodyOf(result).filter((row) => row.startsWith('"')), ['"f00.txt"']);
    assert.deepEqual(result.metadata.reasons, ["scan-budget"]);
  });
  it("returns scan-budget, never an empty complete result, when discovery exceeds its bounds, and runs no content search", async () => {
    for (const names of [`./${"n".repeat(70_000)}\0`, Array.from({ length: 100_001 }, (_, index) => `./d/${index}\0`).join("")]) {
      const f = await build({ files: { "a.kt": "hit\n" }, env: { SR_FAKE_FILES: true } });
      writeFileSync(join(f.parent, "files.bin"), names);
      const result = await f.run({ pattern: "hit" });
      assert.equal(result.content, "matches=0 files=0 lines=0 partial=true reasons=scan-budget\n[partial: scan-budget; counts shown only]");
      assert.deepEqual(f.content(), []);
    }
  });
  it("marks invalid UTF-8 file names in the searched subtree as unreadable", async () => {
    const f = await build({ files: { "a.kt": "hit\n" }, env: { SR_FAKE_FILES: true } });
    writeFileSync(join(f.parent, "files.bin"), Buffer.concat([Buffer.from("./a.kt\0./bad"), Buffer.from([0xff]), Buffer.from(".kt\0")]));
    const result = await f.run({ pattern: "hit", context: 0 });
    assert.deepEqual(result.metadata.reasons, ["unreadable"]);
    assert.deepEqual(bodyOf(result).filter((row) => row.startsWith('"')), ['"a.kt"']);
  });
  it("the plugin entry registers search_read when enabled and its teardown removes it", async () => {
    const f = await build({ files: { "a.kt": "hit\n" } });
    const saved = { ...process.env };
    Object.assign(process.env, { PATH: `${binDir}:${process.env.PATH}`, SR_LOG: f.log, SR_REAL_RG: REAL_RG });
    const [info, warn] = [console.info, console.warn];
    console.info = () => {};
    const warnings = [];
    console.warn = (...args) => warnings.push(args.join(" "));
    try {
      const plugin = (await import("../../../opencode-plugin.js")).default;
      const entry = fakeCtx({ directory: f.root, project: f.root });
      const teardown = await plugin.setup(entry.ctx);
      assert.ok(!warnings.some((warning) => warning.includes("search_read")), warnings.join("|"));
      assert.ok(entry.tools.has("search_read"));
      await teardown();
      assert.ok(!entry.tools.has("search_read"));
    } finally {
      console.info = info;
      console.warn = warn;
      for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
      Object.assign(process.env, saved);
    }
  });
  it("the plugin entry removes search_read at teardown even when another integration throws", async () => {
    const f = await build({ files: { "a.kt": "hit\n" } });
    const saved = { ...process.env };
    Object.assign(process.env, { PATH: `${binDir}:${process.env.PATH}`, SR_LOG: f.log, SR_REAL_RG: REAL_RG });
    const [info, warn] = [console.info, console.warn];
    console.info = () => {};
    const warnings = [];
    console.warn = (...args) => warnings.push(args.join(" "));
    try {
      const plugin = (await import("../../../opencode-plugin.js")).default;
      const entry = fakeCtx({ directory: f.root, project: f.root });
      for (const name of ["agent", "rpc", "command"]) {
        const original = entry.ctx[name]?.transform ?? entry.ctx[name]?.register;
        if (!original) continue;
        const key = entry.ctx[name].transform ? "transform" : "register";
        entry.ctx[name][key] = async (...args) => {
          const registration = await original(...args);
          return { ...registration, dispose: async () => { await registration.dispose(); throw new Error("injected dispose failure"); } };
        };
      }
      const teardown = await plugin.setup(entry.ctx);
      assert.ok(!warnings.some((warning) => warning.includes("search_read")), warnings.join("|"));
      assert.ok(entry.tools.has("search_read"));
      await assert.rejects(teardown(), /injected dispose failure/);
      assert.ok(!entry.tools.has("search_read"));
    } finally {
      console.info = info;
      console.warn = warn;
      for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
      Object.assign(process.env, saved);
    }
  });
});

describe("several searches in one call", () => {
  const OTHER = text(["val x = 1", "thirdThing()"]);
  const labelled = (index, count, label, body) => [`## ${index}/${count} ${label}`, body];
  const two = { searches: [{ pattern: "firstMatch", context: 0 }, { pattern: "thirdThing", context: 0 }] };

  it("describes searches in the schema: 1 to 8 items with the same properties as one search, and no top-level required", () => {
    const { searches, ...single } = INPUT_SCHEMA.properties;
    assert.equal(searches.type, "array");
    assert.equal(searches.minItems, 1);
    assert.equal(searches.maxItems, 8);
    assert.equal(searches.items.additionalProperties, false);
    assert.deepEqual(searches.items.required, ["pattern"]);
    assert.deepEqual(Object.keys(searches.items.properties), Object.keys(single));
    assert.equal(INPUT_SCHEMA.required, undefined);
  });

  it("returns one section per search, in order, each equal to what the same search returns alone", async () => {
    const f = await build({ files: { "Main.kt": MAIN, "Other.kt": OTHER } });
    const result = await f.run(two);
    const first = await f.run(two.searches[0]);
    const second = await f.run(two.searches[1]);
    assert.equal(result.content, [
      "searches=2 matches=2 files=2 lines=2 partial=false reasons=-",
      '## 1/2 {"pattern":"firstMatch"}', first.content,
      '## 2/2 {"pattern":"thirdThing"}', second.content,
    ].join("\n"));
    assert.deepEqual(result.metadata, {
      searches: 2, matches: 2, files: 2, lines: 2, bytes: Buffer.byteLength(result.content), partial: false, reasons: [],
      results: [first.metadata, second.metadata],
    });
  });

  it("names the path and the include glob in a section label, and a one-item list still uses the sections", async () => {
    const f = await build({ files: { "src/Main.kt": MAIN, "src/notes.txt": "firstMatch\n" } });
    const result = await f.run({ searches: [{ pattern: "firstMatch", path: "src", include: "*.kt", context: 0 }] });
    assert.deepEqual(bodyOf(result).slice(0, 3), [
      "searches=1 matches=1 files=1 lines=1 partial=false reasons=-",
      '## 1/1 {"pattern":"firstMatch","path":"src","include":"*.kt"}',
      "matches=1 files=1 lines=1 partial=false reasons=-",
    ]);
  });

  it("keeps a single pattern call exactly as before, with no sections", async () => {
    const f = await build({ files: { "Main.kt": MAIN } });
    const result = await f.run({ pattern: "firstMatch", context: 0 });
    assert.equal(result.content, ["matches=1 files=1 lines=1 partial=false reasons=-", '"Main.kt"', "> 4 |   firstMatch()"].join("\n"));
    assert.equal(result.metadata.searches, undefined);
  });

  it("rejects an invalid list or item before any approval or child, and accepts exactly 8 searches", async () => {
    const f = await build({ files: { "a.kt": "x\n" } });
    const item = { pattern: "x" };
    const bad = [
      { searches: [] }, { searches: "x" }, { searches: {} }, { searches: [{}] }, { searches: [null] }, { searches: [[]] }, { searches: [{ pattern: "" }] },
      { searches: [{ pattern: "x", extra: 1 }] }, { searches: [{ pattern: "a\nb" }] }, { searches: [{ pattern: "x", limit: 21 }] },
      { searches: Array(9).fill(item) }, { searches: [item], pattern: "y" }, { searches: [item], context: -1 }, { searches: [item], path: "" },
      { searches: [item], searches2: 1 },
    ];
    for (const args of bad) await assert.rejects(f.run(args), /invalid/, JSON.stringify(args).slice(0, 70));
    assert.deepEqual(f.entries(), []);
    assert.deepEqual(f.fake.permission.calls, []);
    const eight = await f.run({ searches: Array(8).fill(item) });
    assert.equal(eight.metadata.searches, 8);
  });

  it("applies the properties given next to searches to every search that does not set its own", async () => {
    const f = await build({ files: { "src/Main.kt": MAIN, "src/notes.txt": "firstMatch\n", "Other.kt": OTHER } });
    const shared = await f.run({ searches: [{ pattern: "firstMatch" }, { pattern: "thirdThing", path: ".", include: "*.kt", context: 1 }], path: "src", include: "*.kt", context: 0 });
    const spelled = await f.run({ searches: [{ pattern: "firstMatch", path: "src", include: "*.kt", context: 0 }, { pattern: "thirdThing", path: ".", include: "*.kt", context: 1 }] });
    assert.equal(shared.content, spelled.content);
    assert.deepEqual(shared.metadata, spelled.metadata);
  });

  it("starts a relative path inside searches from the working directory, not from the path next to searches, and says so", async () => {
    const f = await build({ files: { "src/Main.kt": MAIN } });
    const joined = await f.run({ searches: [{ pattern: "firstMatch", path: "Main.kt" }, { pattern: "firstMatch", path: "src/Main.kt", context: 0 }], path: "src" });
    const rows = bodyOf(joined);
    assert.equal(rows[0], "searches=2 matches=1 files=1 lines=1 partial=true reasons=failed");
    assert.match(joined.content, /\nerror: search_read: search path does not exist\n/);
    const own = INPUT_SCHEMA.properties.searches.items.properties.path.description;
    assert.equal(own, INPUT_SCHEMA.properties.path.description);
    assert.match(own, /relative path starts from the working directory, also inside searches/);
    assert.match(own, /not from a path given next to searches/);
  });

  it("shows an error in the section of the search that failed and still returns the others", async () => {
    const f = await build({ files: { "Main.kt": MAIN } });
    const result = await f.run({ searches: [{ pattern: "(" }, { pattern: "firstMatch", path: "nope" }, { pattern: "firstMatch", context: 0 }] });
    const rows = bodyOf(result);
    assert.equal(rows[0], "searches=3 matches=1 files=1 lines=1 partial=true reasons=failed");
    assert.deepEqual(rows.slice(1), [
      '## 1/3 {"pattern":"("}', "error: search_read: invalid regular expression",
      '## 2/3 {"pattern":"firstMatch","path":"nope"}', "error: search_read: search path does not exist",
      '## 3/3 {"pattern":"firstMatch"}', "matches=1 files=1 lines=1 partial=false reasons=-", '"Main.kt"', "> 4 |   firstMatch()",
    ]);
    assert.deepEqual(result.metadata.results.map((entry) => entry.error ?? null), ["search_read: invalid regular expression", "search_read: search path does not exist", null]);
  });

  it("asks grep then read for each search in order, and a denial in a later search is passed on unchanged with nothing returned", async () => {
    const f = await build({ files: { "Main.kt": MAIN, "Other.kt": OTHER } });
    await f.run(two);
    assert.deepEqual(f.fake.permission.calls.map((call) => [call.action, call.resources[0]]), [["grep", "firstMatch"], ["read", "Main.kt"], ["grep", "thirdThing"], ["read", "Other.kt"]]);
    const denied = await build({ files: { "Main.kt": MAIN, "Other.kt": OTHER } });
    const denial = new Error("denied: grep thirdThing");
    denied.fake.permission.handler = async (input) => {
      if (input.action === "grep" && input.resources[0] === "thirdThing") throw denial;
    };
    await assert.rejects(denied.run(two), (error) => error === denial);
  });

  it("stops at once when the call is already aborted", async () => {
    const f = await build({ files: { "Main.kt": MAIN } });
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(f.run(two, { signal: controller.signal }), /stopped/);
    assert.deepEqual(f.entries(), []);
  });

  describe("response size", () => {
    const heavy = (name) => ({ [name]: text(Array.from({ length: 20 }, (_, n) => `hit ${"é".repeat(250)} ${n}`)) });
    const heavyFiles = { ...heavy("a.txt"), ...heavy("b.txt"), ...heavy("c.txt"), ...heavy("d.txt") };
    const spec = (pattern, path) => ({ pattern, path, limit: 20, context: 3 });

    it("shares one 12,288-byte cap between all searches and says which one was cut", async () => {
      const f = await build({ files: heavyFiles });
      const result = await f.run({ searches: ["a.txt", "b.txt", "c.txt", "d.txt"].map((name) => spec("hit", name)) });
      assert.ok(Buffer.byteLength(result.content, "utf8") <= 12_288, String(Buffer.byteLength(result.content, "utf8")));
      assert.equal(result.metadata.bytes, Buffer.byteLength(result.content, "utf8"));
      assert.equal(result.metadata.partial, true);
      assert.ok(result.metadata.reasons.includes("bytes"));
      assert.equal(result.metadata.results.length, 4);
      for (const entry of result.metadata.results) assert.ok(entry.matches >= 1 && entry.reasons.includes("bytes"), JSON.stringify(entry));
      assert.equal(bodyOf(result).filter((row) => row.startsWith("## ")).length, 4);
    });

    it("lets a later search use what an earlier one left, and keeps a heavy search from starving the later ones", async () => {
      const f = await build({ files: { ...heavyFiles, "small.txt": "hit\n" } });
      const small = await f.run({ searches: [spec("nomatch", "a.txt"), spec("hit", "b.txt")] });
      assert.ok(small.metadata.results[1].bytes > 6_144, `the second search can use more than half: ${small.metadata.results[1].bytes}`);
      const starve = await f.run({ searches: [spec("hit", "a.txt"), spec("hit", "small.txt")] });
      assert.ok(starve.metadata.results[0].bytes <= 6_144);
      assert.equal(starve.metadata.results[1].matches, 1);
      assert.equal(starve.metadata.results[1].partial, false);
    });
  });
});
