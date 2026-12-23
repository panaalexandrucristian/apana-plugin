import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";

export const FILE_SUMMARY_AGENT = "apana-file-summary";
const SUBAGENT_INTRO = "You are a subagent spawned by another session.";
const SOURCE_PREFIX = "Source path: ";

function assignedSource(messages) {
  // The trusted assignment is the first brief. If compaction cut it, fail closed.
  const first = messages.find(({ type }) => type === "user" || type === "compaction");
  if (first?.type !== "user") return;
  const lines = first.text.split(/\r?\n/);
  if (lines[0] === SUBAGENT_INTRO) lines.shift();
  const [plan, source, report] = lines;
  if (!plan?.startsWith("Plan run: ") || !source?.startsWith(SOURCE_PREFIX) || !report?.startsWith("Report path: ")) return;
  const path = source.slice(SOURCE_PREFIX.length);
  if (isAbsolute(path)) return path;
}

async function isSource(directory, source, resources) {
  if (!source || resources.length !== 1 || resolve(directory, resources[0]) !== source) return false;
  try {
    return await realpath(source) === source && (await stat(source)).isFile();
  } catch (error) {
    // Let the native read return its file-not-found error for the assigned path.
    return error.code === "ENOENT";
  }
}

export async function setupFileSummary(ctx) {
  const instructions = await readFile(new URL("../../skills/make-plan/file-summary-agent.md", import.meta.url), "utf8");
  const registrations = [];
  const dispose = async () => {
    await Promise.allSettled(registrations.splice(0).map((registration) => registration.dispose()));
  };
  try {
    registrations.push(await ctx.permission.hook("evaluate", async (event) => {
      if (event.agent !== FILE_SUMMARY_AGENT) return;
      if (event.action === "read") {
        const messages = await ctx.session.context({ sessionID: event.sessionID });
        const source = assignedSource(messages);
        if (await isSource(ctx.location.directory, source, event.resources)) return;
      }
      event.effect = "deny";
      event.message = "This agent can only read its assigned source file.";
    }));
    registrations.push(await ctx.session.hook("context", (event) => {
      if (event.agent !== FILE_SUMMARY_AGENT) return;
      for (const name of Object.keys(event.tools)) {
        if (name !== "read") delete event.tools[name];
      }
    }));
    registrations.push(await ctx.agent.transform((editor) => editor.update(FILE_SUMMARY_AGENT, (agent) => {
      agent.description = "Summarizes one assigned source file for make-plan.";
      agent.mode = "subagent";
      agent.system = instructions;
    })));
    return { dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}
