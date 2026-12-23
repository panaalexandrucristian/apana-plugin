import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { checkFileSummary, sourceLines } from "../../skills/make-plan/scripts/check-file-summary.mjs";

const { input, reference, response } = JSON.parse(readFileSync(0, "utf8"));
try {
  switch (process.argv[2]) {
    case "inventory": {
      assert.equal(typeof response.output, "string", "The model must return raw JSON text");
      const report = JSON.parse(response.output);
      assert.equal(checkFileSummary(report, input.path), null);
      if (reference.error) {
        assert.ok(report.error, "Expected an error instead of inventory");
      } else {
        assert.equal(report.error, undefined, "Expected an inventory instead of an error");
        assert.deepEqual(report.fields.map(({ owner, name, type, lines }) => [owner, name, type, lines]), reference.fields);
        assert.deepEqual(report.functions.map(({ owner, name, lines, parameters }) => [
          owner, name, lines, parameters.map(({ name, type }) => [name, type]),
        ]), reference.functions);
      }
      break;
    }
    case "reads": {
      const calls = response.state;
      if (!Array.isArray(calls)) throw new Error("No tool instrumentation was supplied.");
      assert.ok(calls.length, "No read was observed");
      for (const call of calls) {
        assert.equal(call.name, "read", "Only the read tool is allowed");
        assert.equal(call.args?.path, input.path, "A different path was accessed");
      }
      if (calls.some(({ status }) => typeof status !== "string")) {
        throw new Error("A read call has no recorded outcome.");
      }
      if (reference.error) {
        for (const call of calls) {
          assert.equal(call.status, "error", "Expected a failed read of the missing file");
          assert.match(call.error ?? "", /^File not found:/, "Expected a file-not-found error");
        }
        break;
      }
      const fixture = readFileSync(new URL(`fixtures/${basename(input.path)}`, import.meta.url), "utf8");
      const expected = sourceLines(fixture);
      const seen = new Set();
      for (const call of calls) {
        // A failed range read adds no coverage; a later successful read may recover it.
        if (call.status === "error") continue;
        if (call.status !== "completed" || typeof call.output !== "string") {
          throw new Error("A read call has no final tool result.");
        }
        const [header, ...body] = call.output.split("\n");
        const range = /^Read file (.+), lines (\d+)-(\d+)$/.exec(header);
        assert.equal(range?.[1], input.path, "Read output is not text from the assigned file");
        const first = Number(range[2]);
        const last = Number(range[3]);
        assert.ok(first > 0 && last >= first && last <= expected.length, "Read output range is outside the fixture");
        for (let line = first; line <= last; line++) {
          assert.equal(body[line - first], `${line}: ${expected[line - 1]}`, `Line ${line} was truncated or differs from the fixture`);
          seen.add(line);
        }
      }
      assert.equal(seen.size, expected.length, "The read results did not cover the whole file");
      break;
    }
    default:
      throw new Error("Choose inventory or reads");
  }
  console.log(JSON.stringify({ verdict: "pass", reason: "Matched the assigned file contract" }));
} catch (error) {
  if (!(error instanceof assert.AssertionError || error instanceof SyntaxError)) throw error;
  console.log(JSON.stringify({ verdict: "fail", reason: error.message }));
}
