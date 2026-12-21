// One harness-loop stage, or the reconciliation of one, through skills/harness-loop/scripts/lib/oc.mjs against one server; the result is one JSON line.
// The runtime tests start it as an asynchronous child process: the stand-in provider is served by the event loop of the test, which the synchronous
// calls of the client would block for as long as they last. Usage: node stage-client.mjs <spec.json>
//   spec: { program, server, deadlineMs, interval?, mode?: "run" | "reconcile", stage: { id, agent, title, model: "<provider>/<model>[#variant]", directory, permissions },
//           prompts: [{ id, text }], remove?: boolean }
// "run" creates the root session, sends each prompt in turn and waits for it, then reads the usage and the trajectory (and deletes the session when `remove` is set).
// "reconcile" starts nothing: it reads the recorded session and prompt ids back and, when the server holds the prompt, waits for its outcome.
// A refused call is printed as { error: { message, uncertain } }, with what was done before it.
import { readFileSync } from "node:fs";
import { parseModel, readSession, Refused } from "../../../../skills/review-diff/scripts/start-reviewer.mjs";
import { createRoot, finalText, messages, prompt, remove, trajectory, usage, waitIdle, within } from "../../../../skills/harness-loop/scripts/lib/oc.mjs";

const spec = JSON.parse(readFileSync(process.argv[2], "utf8"));
const route = { program: spec.program, server: spec.server };
const deadline = Date.now() + spec.deadlineMs;
const interval = spec.interval ?? 100;
const at = () => within(route, deadline);
const { id } = spec.stage;
const out = { results: [] };
try {
  if (spec.mode === "reconcile") {
    const [{ id: promptID }] = spec.prompts;
    out.session = readSession(at(), id);
    const history = messages(route, id, deadline);
    out.userMessages = history.filter((message) => message.type === "user").map((message) => message.id);
    out.admitted = out.userMessages.includes(promptID);
    if (out.admitted) out.results.push({ outcome: waitIdle(route, id, promptID, { deadline, interval }), text: finalText(at(), id, promptID) });
  } else {
    out.receipt = createRoot(at(), { ...spec.stage, model: parseModel(spec.stage.model) });
    for (const { id: promptID, text } of spec.prompts) {
      prompt(at(), { sessionID: id, text, id: promptID });
      out.results.push({ outcome: waitIdle(route, id, promptID, { deadline, interval }), text: finalText(at(), id, promptID) });
    }
    out.usage = usage(at(), id);
    out.trajectory = trajectory(at(), id);
    if (spec.remove) out.removed = remove(at(), id);
  }
} catch (error) {
  if (!(error instanceof Refused)) throw error;
  out.error = { message: error.message, uncertain: error.uncertain };
}
console.log(JSON.stringify(out));
