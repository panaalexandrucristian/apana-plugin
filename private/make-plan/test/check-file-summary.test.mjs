import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkFileSummary } from "../../../skills/make-plan/scripts/check-file-summary.mjs";

const script = fileURLToPath(new URL("../../../skills/make-plan/scripts/check-file-summary.mjs", import.meta.url));
const path = "src/Quota.kt";
const report = {
  path,
  summary: "Stores a quota and checks usage",
  fields: [{ owner: null, name: "limit", type: null, lines: [1, 1], summary: "Usage limit" }],
  functions: [{ owner: null, name: "allows", lines: [2, 2], summary: "Checks the limit", parameters: [] }],
};

test("validates the summary and error shapes against the assigned path", () => {
  assert.equal(checkFileSummary(report, path), null);
  assert.equal(checkFileSummary({ path, error: "Missing file" }, path), null);
  assert.match(checkFileSummary(report, "src/Other.kt"), /path/);
  assert.match(checkFileSummary({ ...report, error: "Partial" }, path), /Expected/);
  assert.match(checkFileSummary({ ...report, fields: [{ ...report.fields[0], lines: [2, 1] }] }, path), /fields/);
  assert.match(checkFileSummary({
    ...report,
    functions: [{ ...report.functions[0], parameters: [{ name: "usage", type: "Int" }] }],
  }, path), /functions/);
});

test("CLI checks EOF and still runs through a symlinked directory", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "check-file-summary-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const source = join(tmp, "Quota.kt");
  const output = join(tmp, "summary.json");
  const link = join(tmp, "scripts");
  symlinkSync(dirname(script), link, "dir");
  writeFileSync(source, "val limit = 10\nfun allows() = true\n");
  writeFileSync(output, JSON.stringify(report));
  const throughLink = join(link, basename(script));
  const run = (entry, ...args) => spawnSync(process.execPath, [entry, ...args], { encoding: "utf8" });
  assert.equal(run(script, output, path, source).status, 0);
  assert.equal(run(throughLink, output, path, source).status, 0);
  assert.equal(run(script, output, path, source, "extra").status, 1);
  assert.equal(run(script, output, path, join(tmp, "missing.kt")).status, 1);

  writeFileSync(output, JSON.stringify({ ...report, functions: [{ ...report.functions[0], lines: [2, 3] }] }));
  assert.match(run(script, output, path, source).stderr, /past the end/);
  assert.match(run(throughLink, output, path, source).stderr, /past the end/);
  writeFileSync(output, JSON.stringify({ path, error: "Could not read the file" }));
  assert.match(run(script, output, path, join(tmp, "missing.kt")).stderr, /Could not read/);
  writeFileSync(output, "{}");
  assert.equal(run(throughLink, output, path, source).status, 1);
});
