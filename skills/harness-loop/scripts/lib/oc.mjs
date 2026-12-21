// The session client of harness-loop: one root OpenCode session per stage, over `opencode api` (the `api` of start-reviewer.mjs, so that
// a stage reaches one explicit server and a call can be bound by a deadline). Every function is synchronous and takes the route
// `{ program, server }` first. A failed or unfinished call throws a `Refused` whose `uncertain` says whether the server may have acted on it.
import { api, promptChild, readSession, Refused } from "../../../review-diff/scripts/start-reviewer.mjs";

const PAGE = 200; // the largest `limit` the message list accepts

const refuse = (message, uncertain) => {
  throw Object.assign(new Refused(message), { uncertain });
};

/** `route` with the time that is left until `deadline` (epoch milliseconds) as the timeout of the one call it makes; refuses, with nothing sent, once it has passed. */
export function within(route, deadline) {
  const left = deadline - Date.now();
  if (!(left > 0)) refuse("the stage deadline has passed", false);
  return { ...route, timeout: Math.ceil(left) };
}

/** The POST that creates a root session (no parent) at `directory` with the role's agent, model (`{ providerID, id, variant }`) and permission rules; `id` makes a retry return the same session. */
export const createRoot = (route, { id, agent, title, model, directory, permissions }) =>
  api(route, "POST", "/api/session", { id, agent, title, model, location: { directory }, permissions });

/** The POST that sends `text` to the session; `id` makes a retry return the same prompt instead of a second one. */
export const prompt = promptChild;

/** Deletes the session. A failure is thrown, so that the caller does not say the session is gone. */
export function remove(route, sessionID) {
  api(route, "DELETE", `/api/session/${sessionID}`);
  return true;
}

/** The whole history of the session, oldest first, over every page (the server's default is newest first, 200 messages at most per page); with a `deadline`, each page call is bound by the time left. */
export function messages(route, sessionID, deadline) {
  const all = [];
  let query = `order=asc&limit=${PAGE}`;
  for (;;) {
    const page = api({ ...(deadline === undefined ? route : within(route, deadline)), raw: true }, "GET", `/api/session/${sessionID}/message?${query}`);
    const data = Array.isArray(page?.data) ? page.data : [];
    if (data.length && all.some((message) => message.id === data[0].id)) refuse(`the history of ${sessionID} repeats a page`, true);
    all.push(...data);
    if (data.length < PAGE || !page.cursor?.next) return all;
    query = `limit=${PAGE}&cursor=${encodeURIComponent(page.cursor.next)}`;
  }
}

/** The messages after the user message `promptID`, up to and including the first idle after it; null when that prompt is not in the history. */
function turnOf(history, promptID) {
  const at = history.findIndex((message) => message.type === "user" && message.id === promptID);
  if (at < 0) return null;
  const turn = history.slice(at + 1);
  const end = turn.findIndex((message) => message.type === "idle");
  return end < 0 ? turn : turn.slice(0, end + 1);
}

/** Polls until the first idle after the user message of this prompt and returns its outcome (`succeeded`, `failed` or `interrupted`); an idle from an earlier prompt does not count. Refuses as uncertain at `deadline`. */
export function waitIdle(route, sessionID, promptID, { deadline, interval = 1000 } = {}) {
  if (!Number.isFinite(deadline)) throw new TypeError("waitIdle needs a deadline (epoch milliseconds)");
  for (let polled = false; ; polled = true) {
    if (polled && Date.now() >= deadline) refuse(`session ${sessionID} had no idle after prompt ${promptID} by the deadline`, true);
    const idle = turnOf(messages(route, sessionID, deadline), promptID)?.find((message) => message.type === "idle");
    if (idle) return idle.outcome;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(interval, Math.max(1, deadline - Date.now())));
  }
}

/** The text items of the last assistant message of the turn that prompt `promptID` started, joined; empty when it has none. */
export function finalText(route, sessionID, promptID) {
  const turn = turnOf(messages(route, sessionID), promptID);
  if (!turn) refuse(`prompt ${promptID} is not in the history of session ${sessionID}`, false);
  const last = turn.findLast((message) => message.type === "assistant");
  return (last?.content ?? []).filter((item) => item.type === "text").map((item) => item.text).join("");
}

/** `{ cost, tokens }` as the session reports them, a reported zero included; null when it reports no cost or no tokens. */
export function usage(route, sessionID) {
  const { cost, tokens } = readSession(route, sessionID) ?? {};
  return typeof cost === "number" && tokens && typeof tokens === "object" ? { cost, tokens } : null;
}

/** `text` in a code fence longer than any run of backticks inside it. */
function fence(value, info = "") {
  const mark = "`".repeat(Math.max(2, ...[...value.matchAll(/`+/g)].map((run) => run[0].length)) + 1);
  return `${mark}${info}\n${value}\n${mark}\n`;
}

function renderItem(item) {
  if (item.type === "text") return `${item.text}\n`;
  if (item.type !== "tool") return "";
  const { status, input, content, error } = item.state ?? {};
  const result = (content ?? []).map((part) => (part.type === "text" ? part.text : `[file ${part.name ?? ""} ${part.mime} ${part.uri}]`)).join("\n");
  return `### tool ${item.name} (${status})\n\ninput:\n${fence(JSON.stringify(input ?? {}, null, 2), "json")}${result ? `\nresult:\n${fence(result)}` : ""}${error ? `\nerror: ${error.message}\n` : ""}`;
}

/** The history as Markdown: the user text, the assistant text and every tool item with its state, full input and full result, and the outcome of each turn. */
export function trajectory(route, sessionID) {
  return messages(route, sessionID)
    .map((message) => {
      if (message.type === "assistant") return `## assistant\n\n${message.content.map(renderItem).filter(Boolean).join("\n")}`;
      if (message.type === "idle") return `## idle: ${message.outcome}\n${message.error ? `\n${message.error.message}\n` : ""}`;
      return `## ${message.type}\n${typeof message.text === "string" ? `\n${message.text}\n` : ""}`;
    })
    .join("\n");
}
