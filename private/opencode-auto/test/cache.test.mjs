import assert from "node:assert/strict";
import { it } from "node:test";
import { cacheSource, registerCacheHooks } from "../cache.mjs";

it("routes a rotated session through its Auto chain on ChatGPT Responses", async () => {
  const source = "ses_d34e9e070ffe6EmMFVZsPcms18";
  const successor = "ses_83aa689d-aafd-42da-bb1e-e00a6af0430b";
  const callbacks = new Map();
  const session = {
    id: successor,
    metadata: { apana: { handoffNote: "/archive/HANDOFF.md", auto: { cacheSourceID: source } } },
  };
  const hooks = await registerCacheHooks({ session: {
    get: async () => session,
    hook: async (name, callback, options) => {
      assert.deepEqual(options, { providerID: "openai" });
      callbacks.set(name, callback);
      return { dispose: async () => callbacks.delete(name) };
    },
  } });
  assert.equal(cacheSource(session), source);
  assert.equal(cacheSource({ id: successor, fork: { sessionID: source } }), source);
  const scope = { kind: "primary", sessionID: successor };
  const baseURL = "https://chatgpt.com/backend-api/codex";
  const model = { ...scope, baseURL, headers: { "session-id": successor } };
  await callbacks.get("model.request")(model);
  assert.equal(model.headers["session-id"], source);

  const initial = { prompt_cache_key: successor, input: [{ role: "user", content: "resume" }] };
  const ws = { ...scope, frame: JSON.stringify({ type: "response.create", ...initial }) };
  await callbacks.get("experimental.ws.send")(ws);
  assert.deepEqual(JSON.parse(ws.frame), { type: "response.create", ...initial, prompt_cache_key: source });
  const http = { ...scope, request: new Request(`${baseURL}/responses`, {
    method: "POST", body: JSON.stringify(initial), headers: { "session-id": source },
  }) };
  await callbacks.get("http.request")(http);
  assert.deepEqual(await http.request.json(), { ...initial, prompt_cache_key: source });
  assert.equal(http.request.headers.get("session-id"), source);

  session.parentID = successor;
  const child = { ...scope, frame: JSON.stringify({ type: "response.create", ...initial }) };
  const original = child.frame;
  await callbacks.get("experimental.ws.send")(child);
  assert.equal(child.frame, original);
  await Promise.all(hooks.map((hook) => hook.dispose()));
  assert.equal(callbacks.size, 0);
});

it("takes back partial registration on an older OpenCode", async () => {
  const disposed = [];
  assert.deepEqual(await registerCacheHooks({ session: {
    hook: async (name) => {
      if (name === "experimental.ws.send") throw new Error("unsupported hook");
      return { dispose: async () => disposed.push(name) };
    },
  } }), []);
  assert.deepEqual(disposed, ["model.request"]);
});
