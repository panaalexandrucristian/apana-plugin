// A fake `opencode api` for the tests of harness-loop: it answers the routes of lib/oc.mjs from a state kept in $FAKE_DIR, the way the server does, so that a
// test can crash the caller between two calls and read what the "server" holds afterwards. Usage as the program of a route: node fake-opencode.mjs api [--server <url>] <METHOD> <path> [-d <json>]
// Files in $FAKE_DIR: calls.jsonl (one line per call: method, path, server, body; written first), state.json (sessions with their messages, cost and tokens),
// control.json (what a test changes between calls):
//   kill:   [{ match, when, nth? }]  a call whose "METHOD path" matches the regular expression (the nth such call, when nth is set) kills the calling process (SIGKILL to the
//           parent, as a crash does) `before` the call has any effect or `after` its effect is stored; the rule is used once
//   noUsage: true  the session is read without cost and tokens
//   fail:   { "<regular expression>": "<text>" }  a matching call fails with that text on standard error and exit 1 (an "HTTP 4xx" text is a refusal that did nothing)
//   noIdle: true  a prompt is admitted but its turn does not end (no assistant message, no idle) until a call reads the history with noIdle false
//   reply, outcome: the text of the assistant message and the outcome of the idle message (default "reply of <prompt id>" and "succeeded")
//   outcomes: { "<session title>": "<outcome>" }  the outcome of the sessions with that title (before `outcome`)
//   roles:  true  a prompt is answered by the role it is for (support/loop-roles.mjs) instead of by `reply`
//   serviceUrl, openapi: what `service status` prints (it fails when unset) and the document `GET /openapi.json` returns (a complete one when unset)
// A session POST or a prompt POST with an id that exists returns the existing one and changes nothing (the id makes a retry harmless).
// `service status` is logged as { method: "SERVICE", path: "status" }; every other call has a path that starts with "/".
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { actOn } from "./loop-roles.mjs";

const dir = process.env.FAKE_DIR;
const read = (name, fallback) => (existsSync(join(dir, name)) ? JSON.parse(readFileSync(join(dir, name), "utf8")) : fallback);
const write = (name, value) => {
  writeFileSync(join(dir, `${name}.tmp`), JSON.stringify(value));
  renameSync(join(dir, `${name}.tmp`), join(dir, name));
};
if (process.argv[2] === "service") {
  appendFileSync(join(dir, "calls.jsonl"), `${JSON.stringify({ method: "SERVICE", path: process.argv[3] })}\n`);
  const { serviceUrl } = read("control.json", {});
  if (!serviceUrl) {
    console.error("the background server is not running");
    process.exit(1);
  }
  console.log(serviceUrl);
  process.exit(0);
}
const args = process.argv.slice(3);
const server = args[0] === "--server" ? args.splice(0, 2)[1] : undefined;
const [method, path, flag, raw] = args;
const body = flag === "-d" ? JSON.parse(raw) : undefined;
const key = `${method} ${path.split("?")[0]}`;
appendFileSync(join(dir, "calls.jsonl"), `${JSON.stringify({ method, path, server, body })}\n`);

const control = read("control.json", {});
const state = read("state.json", { sessions: {} });
const OPENAPI = {
  paths: {
    "/api/session": { post: { operationId: "session.create", requestBody: { content: { "application/json": { schema: { properties: { id: {}, title: {}, agent: {}, model: {}, location: {}, permissions: {} } } } } } } },
    "/api/session/{sessionID}": { get: { operationId: "session.get" }, delete: { operationId: "session.remove" } },
    "/api/session/{sessionID}/prompt": { post: { operationId: "session.prompt", requestBody: { content: { "application/json": { schema: { properties: { id: {}, text: {} } } } } } } },
    "/api/session/{sessionID}/message": { get: { operationId: "session.message.list", parameters: [{ name: "limit" }, { name: "order" }, { name: "cursor" }] } },
  },
  components: {
    schemas: {
      "Session.Info": { properties: { cost: {}, tokens: {} } },
      "Session.Message.Idle": { properties: { outcome: { enum: ["succeeded", "failed", "interrupted"] } } },
      "Permission.Rule": { required: ["action", "resource", "effect"] },
    },
  },
};
/** How many calls so far (this one included) match `pattern`. */
const occurrences = (pattern) =>
  readFileSync(join(dir, "calls.jsonl"), "utf8").trim().split("\n").filter((line) => {
    const call = JSON.parse(line);
    return new RegExp(pattern).test(`${call.method} ${call.path.split("?")[0]}`);
  }).length;
const crash = (when) => {
  const rule = (control.kill ?? []).find((candidate) => candidate.when === when && new RegExp(candidate.match).test(key) && (!candidate.nth || occurrences(candidate.match) === candidate.nth));
  if (!rule) return;
  write("control.json", { ...control, kill: control.kill.filter((candidate) => candidate !== rule) });
  process.kill(process.ppid, "SIGKILL");
  process.exit(1);
};
const answer = (data, cursor) => {
  console.log(JSON.stringify(cursor ? { data, cursor } : { data }));
  process.exit(0);
};
const fail = (text) => {
  console.error(text);
  process.exit(1);
};

if (key === "GET /openapi.json") {
  console.log(JSON.stringify(control.openapi ?? OPENAPI));
  process.exit(0);
}
const [, , , id, tail] = path.split("?")[0].split("/"); // "", "api", "session", <id>, "prompt" | "message"
const session = id ? state.sessions[id] : undefined;
const receipt = (value) => ({ id: value.id, agent: value.agent, title: value.title, model: value.model, location: value.location });
/** The turns that were admitted while noIdle was set end now. */
const settle = () => {
  if (control.noIdle) return;
  for (const owner of Object.values(state.sessions)) {
    for (const promptID of owner.pending ?? []) {
      const text = control.roles ? actOn({ session: owner, text: owner.messages.find((message) => message.id === promptID).text, control, state, fakeDir: dir }).reply : (control.reply ?? `reply of ${promptID}`);
      owner.messages.push({ id: `msg_assistant_${owner.messages.length}`, type: "assistant", agent: owner.agent, model: owner.model, content: [{ type: "text", text }] });
      owner.messages.push({ id: `msg_idle_${owner.messages.length}`, type: "idle", outcome: control.outcomes?.[owner.title] ?? control.outcome ?? "succeeded" });
      owner.cost += 0.01;
      owner.tokens = { input: owner.tokens.input + 10, output: owner.tokens.output + 5, reasoning: 0, cache: { read: 0, write: 0 } };
    }
    owner.pending = [];
  }
};

crash("before");
for (const [pattern, text] of Object.entries(control.fail ?? {})) if (new RegExp(pattern).test(key)) fail(text);

if (key === "POST /api/session") {
  if (!state.sessions[body.id]) {
    state.sessions[body.id] = { id: body.id, agent: body.agent, title: body.title, model: { ...body.model, ...(body.model.variant ? {} : { variant: "default" }) }, location: body.location, permissions: body.permissions, messages: [], pending: [], cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } };
    write("state.json", state);
  }
  crash("after");
  answer(receipt(state.sessions[body.id]));
}
if (!session) fail(`HTTP 404 session ${id} not found`);
if (method === "GET" && !tail) {
  settle();
  write("state.json", state);
  answer(control.noUsage ? receipt(session) : { ...receipt(session), cost: session.cost, tokens: session.tokens });
}
if (method === "DELETE" && !tail) {
  delete state.sessions[id];
  write("state.json", state);
  crash("after");
  answer(true);
}
if (method === "POST" && tail === "prompt") {
  if (!session.messages.some((message) => message.id === body.id)) {
    session.messages.push({ id: body.id, type: "user", text: body.text });
    session.pending.push(body.id);
    write("state.json", state);
  }
  crash("after");
  answer({ id: body.id, type: "user" });
}
if (method === "GET" && tail === "message") {
  settle();
  write("state.json", state);
  const url = new URL(path, "http://fake");
  const all = url.searchParams.get("order") === "asc" || url.searchParams.has("cursor") ? session.messages : [...session.messages].reverse();
  const limit = Number(url.searchParams.get("limit") ?? 50);
  const offset = Number(url.searchParams.get("cursor") ?? 0);
  answer(all.slice(offset, offset + limit), { previous: null, next: String(offset + limit) });
}
fail(`HTTP 404 no route ${key}`);
