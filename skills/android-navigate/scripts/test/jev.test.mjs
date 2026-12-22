// The Jev client of android-navigate: where the key comes from, what is refused before sending, and how failures end. Offline, node stdlib only.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ask, MAX_REQUEST_CHARS, Refused, resolveProvider, screen } from "../jev.mjs";

const KEY = "test-key-123";
const provider = { name: "typesafe", key: KEY, url: "http://127.0.0.1/never-called", model: "m" };
const reply = (status, body) => ({ ok: status < 300, status, text: async () => JSON.stringify(body) });

test("takes TypeSafe before OpenRouter, the environment before the Keychain, and refuses an unknown provider", () => {
  assert.equal(resolveProvider({}, () => "k").name, "typesafe");
  assert.equal(resolveProvider({}, (service) => (service.endsWith("openrouter") ? "k" : "")).name, "openrouter");
  assert.equal(resolveProvider({ OPENROUTER_API_KEY: "o", JEV_PROVIDER: "openrouter" }, () => "k").key, "o");
  assert.equal(resolveProvider({}, () => ""), null);
  assert.throws(() => resolveProvider({ JEV_PROVIDER: "other" }, () => "k"), (e) => e instanceof Refused && e.code === 2);
});

test("refuses a body with a secret, with the key itself or with too many characters", () => {
  assert.equal(screen({ state: "a plain screen" }, KEY), null);
  assert.match(screen({ state: `AKIA${"A".repeat(16)}` }, KEY).message, /secret \(AWS access key\)/);
  assert.match(screen({ state: KEY }, KEY).message, /API key itself/);
  assert.match(screen({ state: "x".repeat(MAX_REQUEST_CHARS) }, KEY).message, /characters \(limit/);
});

test("retries a busy service, and reports a rejection once with the key redacted", async () => {
  let calls = 0;
  const busy = async () => (++calls === 1 ? reply(503, {}) : reply(200, { answers: { ok: { noul: 1 } } }));
  assert.deepEqual((await ask(provider, { state: "s", questions: {} }, busy)).answers, { ok: { noul: 1 } });
  assert.equal(calls, 2);
  calls = 0;
  const rejected = async () => { calls++; return reply(400, { error: { message: `bad ${KEY}` } }); };
  await assert.rejects(ask(provider, { state: "s", questions: {} }, rejected), (e) => e.code === 4 && e.message.includes("HTTP 400: bad [redacted]") && !e.message.includes(KEY));
  assert.equal(calls, 1);
});
