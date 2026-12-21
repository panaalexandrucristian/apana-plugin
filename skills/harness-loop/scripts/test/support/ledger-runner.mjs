// Runs stages of an existing run folder in its own process, so that a test can crash it (the fake opencode kills its parent at a chosen call) and resume the run from another.
// Usage: node ledger-runner.mjs <spec.json>   spec: { dir, program, server, given?, stages: [{ ...stage spec of Ledger.runStage } | { skip: true, name, role, reason }], identity?: true, hold?: ms }
// Prints one JSON line: { results: { <stage>: { outcome, text } }, error?: { message, uncertain }, identity?: true }.
import { readFileSync } from "node:fs";
import { Refused } from "../../../../review-diff/scripts/start-reviewer.mjs";
import { Ledger } from "../../lib/ledger.mjs";

const spec = JSON.parse(readFileSync(process.argv[2], "utf8"));
const route = { program: spec.program, server: spec.server };
const out = { results: {} };
let ledger;
try {
  ledger = Ledger.resume(spec.dir, spec.given ?? {});
  for (const stage of spec.stages) {
    if (stage.skip) ledger.skip(stage.name, stage.role, stage.reason);
    else {
      const { outcome, text } = ledger.runStage(route, stage);
      out.results[stage.name] = { outcome, text };
    }
  }
  if (spec.identity) {
    ledger.assertIdentity();
    out.identity = true;
  }
} catch (error) {
  if (!(error instanceof Refused)) throw error;
  out.error = { message: error.message, uncertain: error.uncertain };
} finally {
  ledger?.release();
}
console.log(JSON.stringify(out));
