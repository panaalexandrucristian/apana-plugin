// Tests of lib/oc.mjs, the session client of harness-loop, with a fake `opencode` that records every call and answers from a state file.
// Node stdlib only; nothing here reaches a real server (private/opencode/test/runtime.test.mjs does that).
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { parseModel, Refused } from "../../../review-diff/scripts/start-reviewer.mjs";
import { createRoot, finalText, messages, prompt, remove, trajectory, usage, waitIdle, within } from "../lib/oc.mjs";

const SESSION = "ses_0000000000aaAAAAAAAAAAAAAA";
const PROMPT = "msg_0000000000bbBBBBBBBBBBBBBB";
const OTHER = "msg_0000000000ccCCCCCCCCCCCCCC";

// `GET .../message` answers snapshots[n] for the n-th read (the last one stays), newest first unless `order=asc` is asked, in pages of
// `limit` that follow `cursor` (here the next offset; the real server's cursor is opaque). state.hang: calls that never return.
// state.fail: calls that fail with that text.
const FAKE = `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync } from "node:fs";
const args = process.argv.slice(3);
const server = args[0] === "--server" ? args.splice(0, 2)[1] : undefined;
const [method, path, flag, body] = args;
const key = method + " " + path.split("?")[0];
const log = process.env.FAKE_LOG;
const before = existsSync(log) ? readFileSync(log, "utf8").split("\\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
appendFileSync(log, JSON.stringify({ method, path, server, body: flag === "-d" ? JSON.parse(body) : undefined }) + "\\n");
const state = JSON.parse(readFileSync(process.env.FAKE_STATE, "utf8"));
const answer = (data, cursor) => console.log(JSON.stringify(cursor ? { data, cursor } : { data }));
if (state.hang?.includes(key)) setInterval(() => {}, 1000);
else if (state.fail?.[key]) { console.error(state.fail[key]); process.exit(1); }
else if (method === "GET" && key.endsWith("/message")) {
  const url = new URL(path, "http://fake");
  const reads = before.filter((call) => call.method === "GET" && call.path.split("?")[0] === key.slice(4) && !call.path.includes("cursor=")).length;
  const snapshot = state.snapshots[Math.min(reads, state.snapshots.length - 1)];
  const all = url.searchParams.get("order") === "asc" || url.searchParams.has("cursor") ? snapshot : [...snapshot].reverse();
  const limit = Number(url.searchParams.get("limit") ?? 50);
  const offset = Number(url.searchParams.get("cursor") ?? 0);
  answer(all.slice(offset, offset + limit), { previous: null, next: String(offset + limit) });
} else if (method === "GET") answer(state.session);
else if (method === "POST" && path === "/api/session") answer({ id: JSON.parse(body).id, location: JSON.parse(body).location });
else if (method === "POST") answer({ id: JSON.parse(body).id, type: "user" });
else console.log(JSON.stringify({ data: true }));
`;

const made = [];
after(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function harness(state = {}) {
  const dir = mkdtempSync(join(tmpdir(), "harness-loop-oc-"));
  made.push(dir);
  const log = join(dir, "calls.jsonl");
  const program = join(dir, "fake-opencode.mjs");
  writeFileSync(program, FAKE);
  chmodSync(program, 0o755);
  process.env.FAKE_LOG = log;
  process.env.FAKE_STATE = join(dir, "state.json");
  const set = (next) => writeFileSync(process.env.FAKE_STATE, JSON.stringify(next));
  set(state);
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);
  return { route: { program, server: "http://127.0.0.1:4096" }, set, calls };
}

const user = (id, text = "task") => ({ id, type: "user", text });
const idle = (id, outcome, error) => ({ id, type: "idle", outcome, ...(error ? { error } : {}) });
const assistant = (id, ...content) => ({ id, type: "assistant", agent: "build", model: { providerID: "stub", id: "m" }, content });
const text = (value) => ({ type: "text", text: value });
const tool = (name, status, input, content, error) => ({ type: "tool", id: `call_${name}`, name, state: { status, input, ...(content ? { content } : {}), ...(error ? { error } : {}) } });

describe("createRoot and prompt", () => {
  it("creates a root session at its folder with the preallocated id, the role's agent, model and permission rules, and no parent", () => {
    const { route, calls } = harness();
    const permissions = [{ action: "*", resource: "*", effect: "deny" }, { action: "read", resource: "/work/*", effect: "allow" }];
    const model = parseModel("stub/m#high");
    const receipt = createRoot(route, { id: SESSION, agent: "build", title: "rollout 1", model, directory: "/work/base1", permissions });
    assert.deepEqual(receipt, { id: SESSION, location: { directory: "/work/base1" } });
    assert.deepEqual(calls(), [{ method: "POST", path: "/api/session", server: "http://127.0.0.1:4096", body: { id: SESSION, agent: "build", title: "rollout 1", model: { providerID: "stub", id: "m", variant: "high" }, location: { directory: "/work/base1" }, permissions } }]);
    assert.ok(!("parentID" in calls()[0].body));
  });

  it("sends the text with the persisted prompt id to the prompt route of the session", () => {
    const { route, calls } = harness();
    prompt(route, { sessionID: SESSION, text: "do the task", id: PROMPT });
    assert.deepEqual(calls(), [{ method: "POST", path: `/api/session/${SESSION}/prompt`, server: "http://127.0.0.1:4096", body: { id: PROMPT, text: "do the task" } }]);
  });

  it("stops a POST that does not return before its deadline and calls it uncertain, because the server may have acted on it", () => {
    const { route, set } = harness();
    set({ hang: ["POST /api/session"] });
    const started = Date.now();
    assert.throws(
      () => createRoot(within(route, started + 400), { id: SESSION, agent: "build", title: "t", model: parseModel("stub/m"), directory: "/work/a", permissions: [] }),
      (error) => error instanceof Refused && error.uncertain === true,
    );
    assert.ok(Date.now() - started < 5000);
  });
});

describe("remove", () => {
  it("deletes the session", () => {
    const { route, calls } = harness();
    assert.equal(remove(route, SESSION), true);
    assert.deepEqual(calls().map(({ method, path }) => [method, path]), [["DELETE", `/api/session/${SESSION}`]]);
  });

  it("does not hide a failed delete: a server error is uncertain, an answer that the session is not there is not", () => {
    const { route, set } = harness();
    set({ fail: { [`DELETE /api/session/${SESSION}`]: "HTTP 500" } });
    assert.throws(() => remove(route, SESSION), (error) => error instanceof Refused && error.uncertain === true);
    set({ fail: { [`DELETE /api/session/${SESSION}`]: "HTTP 404 session not found" } });
    assert.throws(() => remove(route, SESSION), (error) => error instanceof Refused && error.uncertain === false);
  });
});

describe("waitIdle", () => {
  const stale = [user(OTHER, "an earlier prompt"), assistant("msg_a1", text("old")), idle("msg_i1", "succeeded")];
  const asked = [...stale, user(PROMPT)];
  const done = (outcome) => [...asked, assistant("msg_a2", text("new")), idle("msg_i2", outcome)];

  it("polls until the first idle after the user message of this prompt and returns its outcome, never the stale idle before it", () => {
    const { route, set, calls } = harness();
    set({ snapshots: [stale, asked, done("failed")] });
    assert.equal(waitIdle(route, SESSION, PROMPT, { deadline: Date.now() + 10_000, interval: 10 }), "failed");
    const reads = calls().filter((call) => call.method === "GET");
    assert.equal(reads.length, 3);
    assert.ok(reads.every((call) => call.path.startsWith(`/api/session/${SESSION}/message?`) && call.path.includes("order=asc")), "the history is read oldest first: the server's default is newest first");
  });

  it("returns an interruption as an outcome and does not read past the first idle of the turn", () => {
    const { route, set } = harness();
    set({ snapshots: [[...done("interrupted"), idle("msg_i3", "succeeded")]] });
    assert.equal(waitIdle(route, SESSION, PROMPT, { deadline: Date.now() + 10_000, interval: 10 }), "interrupted");
  });

  it("reads the history across pages", () => {
    const { route, set, calls } = harness();
    const filler = Array.from({ length: 450 }, (_, i) => assistant(`msg_f${i}`, text(`step ${i}`)));
    set({ snapshots: [[...stale, user(PROMPT), ...filler, idle("msg_i9", "succeeded")]] });
    assert.equal(waitIdle(route, SESSION, PROMPT, { deadline: Date.now() + 10_000, interval: 10 }), "succeeded");
    assert.equal(calls().length, 3, "450 messages and the idle are three pages of at most 200");
    assert.equal(messages(route, SESSION).length, 3 + 1 + 450 + 1);
  });

  it("refuses at the deadline when the prompt has no idle yet, or is not in the history at all, and says it is uncertain", () => {
    const { route, set, calls } = harness();
    for (const snapshot of [asked, stale]) {
      set({ snapshots: [snapshot] });
      const before = calls().length;
      // either the poll that finds the deadline gone refuses ("by the deadline") or the call it cut short does (ETIMEDOUT): both are uncertain
      assert.throws(() => waitIdle(route, SESSION, PROMPT, { deadline: Date.now() + 700, interval: 20 }), (error) => error instanceof Refused && error.uncertain === true && /by the deadline|ETIMEDOUT/.test(error.message));
      assert.ok(calls().length - before >= 2, "it kept polling until the deadline");
    }
  });

  it("stops a read that stalls when the deadline comes, instead of waiting for it", () => {
    const { route, set } = harness();
    set({ hang: [`GET /api/session/${SESSION}/message`] });
    const started = Date.now();
    assert.throws(() => waitIdle(route, SESSION, PROMPT, { deadline: started + 400, interval: 20 }), (error) => error instanceof Refused && error.uncertain === true);
    assert.ok(Date.now() - started < 5000);
  });

  it("makes no call when the deadline has already passed, and refuses a call without a deadline", () => {
    const { route, set, calls } = harness();
    set({ snapshots: [done("succeeded")] });
    assert.throws(() => waitIdle(route, SESSION, PROMPT, { deadline: Date.now() - 1, interval: 10 }), (error) => error instanceof Refused && error.uncertain === false);
    assert.throws(() => waitIdle(route, SESSION, PROMPT, { interval: 10 }), /deadline/);
    assert.deepEqual(calls(), []);
  });
});

describe("finalText", () => {
  it("joins the text items of the last assistant message of this prompt's turn, leaving out its tool items and every earlier message", () => {
    const { route, set } = harness();
    set({
      snapshots: [[
        user(OTHER),
        assistant("msg_a1", text("the earlier answer")),
        idle("msg_i1", "succeeded"),
        user(PROMPT),
        assistant("msg_a2", text("working"), tool("write", "completed", { path: "a" }, [text("ok")])),
        assistant("msg_a3", tool("read", "completed", { path: "a" }, [text("body")]), text("final "), { type: "reasoning", text: "thinking" }, text("answer")),
        idle("msg_i2", "succeeded"),
      ]],
    });
    assert.equal(finalText(route, SESSION, PROMPT), "final answer");
  });

  it("is empty when the last assistant message has no text, and refuses a prompt that is not in the history", () => {
    const { route, set } = harness();
    set({ snapshots: [[user(PROMPT), assistant("msg_a1", tool("write", "completed", {}, [text("ok")])), idle("msg_i1", "succeeded")]] });
    assert.equal(finalText(route, SESSION, PROMPT), "");
    assert.throws(() => finalText(route, SESSION, OTHER), (error) => error instanceof Refused && /not in the history/.test(error.message));
  });
});

describe("usage", () => {
  it("reads the cost and the tokens of the session", () => {
    const { route, set, calls } = harness();
    const tokens = { input: 11, output: 7, reasoning: 0, cache: { read: 2, write: 1 } };
    set({ session: { id: SESSION, cost: 0.0042, tokens } });
    assert.deepEqual(usage(route, SESSION), { cost: 0.0042, tokens });
    assert.deepEqual(calls().map(({ method, path }) => [method, path]), [["GET", `/api/session/${SESSION}`]]);
  });

  it("reports a zero as a zero and a missing cost or missing tokens as unavailable (null), not as a zero", () => {
    const { route, set } = harness();
    const zero = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
    set({ session: { id: SESSION, cost: 0, tokens: zero } });
    assert.deepEqual(usage(route, SESSION), { cost: 0, tokens: zero });
    set({ session: { id: SESSION, tokens: zero } });
    assert.equal(usage(route, SESSION), null);
    set({ session: { id: SESSION, cost: 0 } });
    assert.equal(usage(route, SESSION), null);
    set({ session: { id: SESSION, cost: null, tokens: null } });
    assert.equal(usage(route, SESSION), null);
  });
});

describe("trajectory", () => {
  const LONG = "line of a long tool result\n".repeat(400);

  it("renders the user text, the assistant text, each tool with its name, state, full input and full result, and the outcome, as Markdown", () => {
    const { route, set } = harness();
    set({
      snapshots: [[
        user(PROMPT, "Write the greeting."),
        assistant("msg_a1", text("I will write it."), tool("write", "completed", { path: "hello.txt", content: "hi" }, [text("wrote hello.txt")])),
        assistant("msg_a2", tool("read", "completed", { path: "big.txt" }, [text(LONG)]), tool("write", "error", { path: "/etc/x" }, undefined, { type: "permission.denied", message: "denied by rule" })),
        assistant("msg_a3", text("Done.")),
        idle("msg_i1", "succeeded"),
      ]],
    });
    const markdown = trajectory(route, SESSION);
    for (const piece of ["## user\n\nWrite the greeting.", "## assistant", "I will write it.", "### tool write (completed)", '"path": "hello.txt"', "wrote hello.txt", "### tool read (completed)", LONG, "### tool write (error)", '"path": "/etc/x"', "denied by rule", "Done.", "## idle: succeeded"]) {
      assert.ok(markdown.includes(piece), `missing: ${piece}`);
    }
    assert.ok(markdown.indexOf("Write the greeting.") < markdown.indexOf("I will write it.") && markdown.indexOf("Done.") < markdown.indexOf("## idle"), "in the order of the history");
  });

  it("fences a result that holds a fence with a longer one, and shows why a turn failed", () => {
    const { route, set } = harness();
    set({ snapshots: [[user(PROMPT), assistant("msg_a1", tool("read", "completed", {}, [text("before\n```js\ncode\n```\nafter")])), idle("msg_i1", "failed", { type: "provider.no-route", message: "no route for the model" })]] });
    const markdown = trajectory(route, SESSION);
    assert.match(markdown, /^````\nbefore\n```js\ncode\n```\nafter\n````$/m);
    assert.match(markdown, /## idle: failed[^]*no route for the model/);
  });
});
