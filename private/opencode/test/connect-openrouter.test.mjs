import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  JsoncError, buildEntry, formatPrice, listProviders, onlyProviderChanged, parseEndpoints, parseModels, recommendedContext, removeProvider, slugify, upsertProvider, validateSlug,
} from "../connect-openrouter.mjs";
import { configDir, createConnector } from "../connect-openrouter-server.mjs";
import { setupConnectOpenRouterTui } from "../connect-openrouter-tui.mjs";
import { OPENCODE_SKILLS } from "../catalog.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name) => JSON.parse(readFileSync(join(here, "support", name), "utf8"));
const ENDPOINTS = fixture("openrouter-endpoints.fixture.json");
const MODELS = fixture("openrouter-models.fixture.json");
const CANARY = "sk-or-test-DUMMY";

describe("slugs and entries", () => {
  it("validates slugs", () => {
    for (const ok of ["a", "glm-flash", "0x", "a".repeat(31)]) assert.equal(validateSlug(ok), true, ok);
    for (const bad of ["", "Glm", "-a", "a b", "a".repeat(32), "a_b", 5, undefined]) assert.equal(validateSlug(bad), false, String(bad));
  });
  it("derives a slug from a typed name", () => {
    assert.equal(slugify("  GLM Flash!! "), "glm-flash");
    assert.equal(slugify("---"), "");
    assert.equal(slugify("x".repeat(40)), "x".repeat(31));
    assert.equal(slugify(undefined), "");
  });
  it("writes limit.context only for a valid known context window", () => {
    assert.deepEqual(buildEntry({ slug: "g", name: "G", modelID: "a/b", contextWindow: 400000 }).models.g.limit, { context: 400000 });
    assert.equal("limit" in buildEntry({ slug: "g", name: "G", modelID: "a/b" }).models.g, false);
    for (const bad of [0, -1, 1.5, "400000", null, NaN]) assert.throws(() => buildEntry({ slug: "g", modelID: "a/b", contextWindow: bad }), String(bad));
  });
  it("builds one model entry, with a pin only when asked, and never a key, env or apiKey", () => {
    const plain = buildEntry({ slug: "g", name: "GLM", modelID: "z-ai/glm-4.6" });
    assert.deepEqual(plain, { name: "GLM", package: "@opencode/ai/providers/openrouter", models: { g: { modelID: "z-ai/glm-4.6" } } });
    for (const allowFallbacks of [true, false]) {
      const pinned = buildEntry({ slug: "g", name: "GLM", modelID: "z-ai/glm-4.6", pin: { tag: "deepinfra/fp4", allowFallbacks } });
      assert.deepEqual(pinned.models.g.body, { provider: { only: ["deepinfra/fp4"], allow_fallbacks: allowFallbacks } });
      assert.equal(JSON.stringify(pinned).includes("env"), false);
      assert.equal(JSON.stringify(pinned).includes("apiKey"), false);
    }
    assert.throws(() => buildEntry({ slug: "G", modelID: "a/b" }));
    assert.throws(() => buildEntry({ slug: "g", modelID: "no-slash" }));
    assert.throws(() => buildEntry({ slug: "g", modelID: "a/b", pin: { tag: "x y", allowFallbacks: true } }));
    assert.throws(() => buildEntry({ slug: "g", modelID: "a/b", pin: { tag: "x" } }));
  });
});

describe("public API parsing", () => {
  it("parses models and rejects a wrong shape", () => {
    assert.equal(parseModels(MODELS).length, 5);
    assert.throws(() => parseModels({}));
    assert.throws(() => parseModels({ data: "x" }));
  });
  it("parses endpoints, cheapest input first, '-' for a missing field", () => {
    const rows = parseEndpoints(ENDPOINTS);
    const reversed = parseEndpoints({ data: { endpoints: [...ENDPOINTS.data.endpoints].reverse() } });
    assert.deepEqual(rows.map((r) => r.tag), reversed.map((r) => r.tag).sort((a, b) => rows.findIndex((r) => r.tag === a) - rows.findIndex((r) => r.tag === b)));
    assert.equal(rows.at(-1).tag, "NoPrice");
    assert.equal(rows.at(-1).input, null);
    assert.equal(formatPrice(rows.at(-1).input), "-");
    assert.equal(rows[0].quantization, "fp4");
    assert.equal(formatPrice(rows[0].input), "0.400");
    assert.throws(() => parseEndpoints({ data: {} }));
  });
  it("recommends the context window of the pinned endpoint, else the largest one, else nothing", () => {
    const rows = parseEndpoints(ENDPOINTS);
    assert.equal(rows.find((r) => r.tag === "z-ai/fp4").context, 65536);
    assert.equal(rows.find((r) => r.tag === "NoPrice")?.context ?? null, null);
    assert.equal(recommendedContext(rows, "z-ai/fp4"), 65536);
    assert.equal(recommendedContext(rows, "deepinfra/fp4"), 131072);
    assert.equal(recommendedContext(rows, null), 131072);
    assert.equal(recommendedContext(rows, "NoPrice"), undefined);
    assert.equal(recommendedContext(rows, "unknown-tag"), undefined);
    assert.equal(recommendedContext([], null), undefined);
  });
  it("matches skills/openrouter-connector/scripts/endpoints.py on the same fixture", () => {
    const script = join(here, "..", "..", "..", "skills", "openrouter-connector", "scripts");
    const code = `import json,sys\nsys.path.insert(0,sys.argv[1])\nimport endpoints\nendpoints.fetch=lambda m: json.load(open(sys.argv[2]))\nsys.exit(endpoints.main(['x','a/b']))`;
    const run = spawnSync("python3", ["-I", "-c", code, script, join(here, "support", "openrouter-endpoints.fixture.json")], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    const expected = parseEndpoints(ENDPOINTS).map((r) => [r.tag, r.quantization, formatPrice(r.input), formatPrice(r.output), formatPrice(r.cacheRead)]);
    const printed = run.stdout.trim().split("\n").slice(2).map((line) => line.trim().split(/\s+/));
    assert.deepEqual(printed, expected);
  });
});

const entry = (slug) => buildEntry({ slug, name: slug, modelID: "z-ai/glm-4.6" });

describe("jsonc editing", () => {
  const sample = `{
  // my settings
  "model": "a/b", /* keep */
  "providers": {
    // mine
    "other": { "name": "O", },
    "or-x": { "name": "old" }, // trailing
  },
  "theme": "dark",
}
`;
  it("replaces only the one member, keeping comments and other bytes", () => {
    const next = upsertProvider(sample, "or-x", entry("x"));
    assert.equal(next.includes("// my settings"), true);
    assert.equal(next.includes("/* keep */"), true);
    assert.equal(next.includes("// trailing"), true);
    assert.equal(next.includes('"other": { "name": "O", },'), true);
    assert.equal(next.match(/"or-x"/g).length, 1);
    assert.equal(onlyProviderChanged(sample, next, "or-x", entry("x")), true);
    assert.equal(next.startsWith(sample.slice(0, sample.indexOf('"or-x"'))), true);
    assert.equal(next.endsWith(sample.slice(sample.indexOf(", // trailing"))), true);
  });
  it("adds a new member after one with and one without a trailing comma", () => {
    const withComma = upsertProvider(sample, "or-y", entry("y"));
    assert.deepEqual(Object.keys(parseJson(withComma).providers), ["other", "or-x", "or-y"]);
    const noComma = upsertProvider('{\n  "providers": {\n    "a": {}\n  }\n}\n', "or-y", entry("y"));
    assert.deepEqual(Object.keys(parseJson(noComma).providers), ["a", "or-y"]);
    assert.equal(onlyProviderChanged(sample, withComma, "or-y", entry("y")), true);
  });
  it("creates providers only when missing, and a minimal file when empty", () => {
    const text = '{\n  // c\n  "model": "a/b"\n}\n';
    const next = upsertProvider(text, "or-y", entry("y"));
    assert.equal(next.includes("// c"), true);
    assert.deepEqual(Object.keys(parseJson(next)), ["model", "providers"]);
    assert.deepEqual(Object.keys(parseJson(upsertProvider("{}", "or-y", entry("y")))), ["providers"]);
    assert.deepEqual(parseJson(upsertProvider("", "or-y", entry("y"))), { providers: { "or-y": entry("y") } });
    assert.deepEqual(Object.keys(parseJson(upsertProvider("{ /* only a comment */ }", "or-y", entry("y")))), ["providers"]);
    assert.equal(upsertProvider("{ /* only a comment */ }", "or-y", entry("y")).includes("only a comment"), true);
  });
  it("refuses text it cannot parse and a providers that is not an object", () => {
    for (const bad of ["{", "[]", '{"a": }', '{"providers": 1}', '{"providers": {}, "providers": {}}', '{"a":1} x']) assert.throws(() => upsertProvider(bad, "or-y", entry("y")), JsoncError, bad);
  });
  it("removes one member and its line, and lists or-* providers", () => {
    const next = removeProvider(sample, "or-x");
    assert.equal(next.includes("or-x"), false);
    assert.equal(next.includes("// mine"), true);
    assert.equal(removeProvider(sample, "or-none"), null);
    assert.equal(removeProvider("", "or-x"), null);
    assert.equal(onlyProviderChanged(sample, next, "or-x", undefined), true);
    assert.deepEqual(listProviders(sample), [{ slug: "x", name: "old", modelID: "-" }]);
    assert.deepEqual(listProviders(""), []);
    assert.deepEqual(listProviders(upsertProvider(sample, "or-y", entry("y"))).map((p) => [p.slug, p.modelID]), [["x", "-"], ["y", "z-ai/glm-4.6"]]);
  });
});

const parseJson = (text) => JSON.parse(text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "").replace(/,(\s*[}\]])/g, "$1"));

describe("server part", () => {
  const temp = () => mkdtempSync(join(tmpdir(), "connect-or-"));
  const clock = () => new Date("2026-12-13T10:20:30.456Z");
  it("resolves the config folder", () => {
    assert.equal(configDir({ XDG_CONFIG_HOME: "/x" }, "/h"), "/x/opencode");
    assert.equal(configDir({ HOME: "/u" }, "/h"), "/u/.config/opencode");
    assert.equal(configDir({}, "/h"), "/h/.config/opencode");
  });
  it("creates the file when missing, with no backup", async () => {
    const dir = temp();
    try {
      const { save } = createConnector({ dir, now: clock });
      const result = await save({ slug: "g", name: "GLM", modelID: "z-ai/glm-4.6" });
      assert.deepEqual(result, { ok: true, existed: false, message: "or-g was added in the OpenCode config." });
      assert.deepEqual(readdirSync(dir), ["opencode.jsonc"]);
    } finally { rmSync(dir, { recursive: true }); }
  });
  it("backs up, updates in place, never duplicates, and prefers the file that holds the slug", async () => {
    const dir = temp();
    try {
      const jsonc = '{\n  // c\n  "providers": {}\n}\n';
      const json = JSON.stringify({ providers: { "or-g": { name: "old" } } }, null, 2);
      writeFileSync(join(dir, "opencode.jsonc"), jsonc);
      writeFileSync(join(dir, "opencode.json"), json);
      const connector = createConnector({ dir, now: clock });
      const result = await connector.save({ slug: "g", name: "GLM", modelID: "z-ai/glm-4.6", tag: "deepinfra/fp4", allowFallbacks: false, contextWindow: 131072 });
      assert.equal(result.existed, true);
      assert.equal(readFileSync(join(dir, "opencode.jsonc"), "utf8"), jsonc);
      assert.equal(readFileSync(join(dir, "opencode.json.bak-openrouter-connector-20261213T102030"), "utf8"), json);
      const saved = JSON.parse(readFileSync(join(dir, "opencode.json"), "utf8"));
      assert.deepEqual(Object.keys(saved.providers), ["or-g"]);
      assert.deepEqual(saved.providers["or-g"].models.g.body.provider, { only: ["deepinfra/fp4"], allow_fallbacks: false });
      assert.deepEqual(saved.providers["or-g"].models.g.limit, { context: 131072 });
      assert.deepEqual((await connector.list()).providers.map((p) => p.slug), ["g"]);
      assert.equal((await connector.remove({ slug: "g" })).ok, true);
      assert.deepEqual((await connector.list()).providers, []);
      assert.equal((await connector.remove({ slug: "g" })).ok, false);
    } finally { rmSync(dir, { recursive: true }); }
  });
  it("keeps the permission bits of a 0600 config and its backup, and leaves no temp file", async () => {
    const dir = temp();
    try {
      const path = join(dir, "opencode.jsonc");
      writeFileSync(path, '{\n  "providers": {}\n}\n', { mode: 0o600 });
      chmodSync(path, 0o600);
      const connector = createConnector({ dir, now: clock });
      assert.equal((await connector.save({ slug: "g", name: "G", modelID: "a/b" })).ok, true);
      assert.equal(statSync(path).mode & 0o777, 0o600);
      const backup = join(dir, "opencode.jsonc.bak-openrouter-connector-20261213T102030");
      assert.equal(statSync(backup).mode & 0o777, 0o600);
      assert.equal((await connector.remove({ slug: "g" })).ok, true);
      assert.equal(statSync(path).mode & 0o777, 0o600);
      assert.deepEqual(readdirSync(dir).filter((name) => name.includes(".tmp-")), []);
    } finally { rmSync(dir, { recursive: true }); }
  });
  it("writes nothing when the config cannot be parsed or the input is invalid", async () => {
    const dir = temp();
    try {
      writeFileSync(join(dir, "opencode.jsonc"), "{ broken");
      const connector = createConnector({ dir, now: clock });
      assert.equal((await connector.save({ slug: "g", name: "G", modelID: "a/b" })).ok, false);
      assert.equal(readFileSync(join(dir, "opencode.jsonc"), "utf8"), "{ broken");
      assert.deepEqual(readdirSync(dir), ["opencode.jsonc"]);
      assert.equal((await connector.save({ slug: "Bad", name: "G", modelID: "a/b" })).ok, false);
      assert.equal((await connector.save({ slug: "g", name: "G", modelID: "nope" })).ok, false);
      assert.equal((await connector.list()).providers.length, 0);
    } finally { rmSync(dir, { recursive: true }); }
  });
});

function terminal({ prompts = [], selects = {}, confirms = [], connections = [], existing = [], keyless = false, fetchFails = false } = {}) {
  const seen = { dialogs: [], toasts: [], rpc: [], keys: [], removed: [], reloads: 0, urls: [] };
  const promptQueue = [...prompts];
  const confirmQueue = [...confirms];
  let commands;
  const client = {
    rpc: () => ({
      list: async () => ({ providers: existing.map((slug) => ({ slug, name: slug, modelID: "a/b" })) }),
      save: async (input) => { seen.rpc.push(["save", input]); return { ok: true, existed: existing.includes(input.slug), message: `or-${input.slug} was added in the OpenCode config.` }; },
      remove: async (input) => { seen.rpc.push(["remove", input]); return { ok: true, message: `or-${input.slug} was removed from the OpenCode config.` }; },
    }),
    location: { reload: async () => { seen.reloads += 1; } },
    integration: { get: async () => ({ connections: connections.map((id) => ({ id })) }), ...(keyless ? {} : { connect: { key: async (input) => { seen.keys.push(input); } } }) },
    credential: { create: async (input) => { seen.keys.push(input); }, remove: async (input) => { seen.removed.push(input.credentialID); } },
  };
  setupConnectOpenRouterTui({
    keymap: { layer: (create) => { commands = create().commands; } },
    location: { directory: "/p" },
    client,
    ui: {
      toast: { show: (toast) => seen.toasts.push(toast) },
      dialog: {
        prompt: async (dialog) => { seen.dialogs.push(dialog); return promptQueue.shift(); },
        confirm: async (dialog) => { seen.dialogs.push(dialog); return confirmQueue.length ? confirmQueue.shift() : true; },
        alert: async (dialog) => { seen.dialogs.push(dialog); },
        select: async (dialog) => {
          seen.dialogs.push(dialog);
          const pick = Object.entries(selects).find(([title]) => dialog.title.startsWith(title));
          return typeof pick?.[1] === "function" ? pick[1](dialog) : pick?.[1];
        },
      },
    },
  }, {
    fetch: async (url, init) => {
      seen.urls.push([url, init]);
      if (fetchFails) return { ok: false, json: async () => ({}) };
      return { ok: true, json: async () => (String(url).endsWith("/endpoints") ? ENDPOINTS : MODELS) };
    },
  });
  return { connect: commands[0], disconnect: commands[1], seen };
}

const everywhere = (seen) => JSON.stringify([seen.dialogs.map((d) => ({ ...d, search: undefined })), seen.toasts, seen.rpc, seen.urls]);
const HAPPY = { "Provider or-": true, "OpenRouter model": "z-ai/glm-4.6", "Upstream provider": "deepinfra/fp4", "Allow fallbacks": false };

describe("tui part", () => {
  it("registers the two slash commands", () => {
    const { connect, disconnect } = terminal();
    assert.equal(connect.slash.name, "connect-openrouter");
    assert.equal(disconnect.slash.name, "disconnect-openrouter");
    assert.equal(connect.palette, true);
  });
  it("runs the pinned flow, stores the key only through connect.key and leaks it nowhere", async () => {
    const { connect, seen } = terminal({ prompts: ["GLM Flash", CANARY], selects: HAPPY });
    await connect.run();
    assert.deepEqual(seen.rpc, [["save", { slug: "glm-flash", name: "GLM Flash", modelID: "z-ai/glm-4.6", tag: "deepinfra/fp4", allowFallbacks: false, contextWindow: 131072 }]]);
    assert.deepEqual(seen.keys, [{ integrationID: "or-glm-flash", location: { directory: "/p" }, key: CANARY, label: "or-glm-flash" }]);
    assert.equal(seen.reloads, 1);
    assert.equal(everywhere(seen).includes(CANARY), false);
    assert.equal(seen.urls.every(([, init]) => !init.headers.Authorization && Object.keys(init.headers).join() === "User-Agent"), true);
    assert.deepEqual(seen.urls.map(([url]) => url), ["https://openrouter.ai/api/v1/models", "https://openrouter.ai/api/v1/models/z-ai/glm-4.6/endpoints"]);
    const fallbacks = seen.dialogs.find((d) => d.title.startsWith("Allow fallbacks"));
    assert.match(fallbacks.options[0].description, /fails/);
    assert.match(fallbacks.options[1].description, /another provider/);
    const upstream = seen.dialogs.find((d) => d.title === "Upstream provider");
    assert.equal(upstream.options[0].title, "Any provider (no pin)");
    assert.match(upstream.options[1].description, /fp4 · in 0\.400 · out 1\.600 · cache-read 0\.080 \$\/M tokens · context 131072/);
  });
  it("runs the unpinned flow without a fallbacks question, and falls back to credential.create", async () => {
    const { connect, seen } = terminal({ prompts: ["g", CANARY], selects: { ...HAPPY, "Upstream provider": null }, keyless: true });
    await connect.run();
    assert.equal(seen.dialogs.some((d) => d.title.startsWith("Allow fallbacks")), false);
    assert.deepEqual(seen.rpc, [["save", { slug: "g", name: "g", modelID: "z-ai/glm-4.6", contextWindow: 131072 }]]);
    assert.deepEqual(seen.keys, [{ integrationID: "or-g", label: "or-g", value: { type: "key", key: CANARY } }]);
  });
  it("searches models by id and name, capped", async () => {
    const { connect, seen } = terminal({ prompts: ["g"], selects: { "Provider or-": true } });
    await connect.run();
    const { search, options } = seen.dialogs.find((d) => d.title === "OpenRouter model");
    assert.equal(search("", options).length, 5);
    assert.deepEqual(search("  GLM", options).map((o) => o.value).every((id) => /glm/i.test(id) || /glm/i.test(options.find((o2) => o2.value === id).description)), true);
    assert.equal(search("zzzz-nothing", options).length, 0);
    const ranked = [{ title: "a/glm-4.6v", value: 1 }, { title: "a/glm-4.6", value: 2 }, { title: "b/x", description: "a/glm-4.6", value: 3 }];
    assert.deepEqual(search("a/glm-4.6", ranked).map((o) => o.value), [2, 1, 3]);
  });
  it("tells that an existing slug is updated and asks before replacing the stored key", async () => {
    const keep = terminal({ prompts: ["g"], selects: { ...HAPPY, "Replace the stored key": false }, existing: ["g"], connections: ["cred_1"] });
    await keep.connect.run();
    assert.match(keep.seen.dialogs.find((d) => d.title.startsWith("Provider or-")).options[0].description, /exists/);
    assert.deepEqual(keep.seen.keys, []);
    const replace = terminal({ prompts: ["g", CANARY], selects: { ...HAPPY, "Replace the stored key": true }, existing: ["g"], connections: ["cred_1"] });
    await replace.connect.run();
    assert.equal(replace.seen.keys.length, 1);
    assert.deepEqual(replace.seen.removed, ["cred_1"]);
    assert.equal(everywhere(replace.seen).includes(CANARY), false);
  });
  it("writes nothing when a dialog is closed at any step", async () => {
    const steps = [
      { prompts: [undefined] },
      { prompts: ["g"], selects: { "Provider or-": undefined } },
      { prompts: ["g"], selects: { "Provider or-": true, "OpenRouter model": undefined } },
      { prompts: ["g"], selects: { "Provider or-": true, "OpenRouter model": "z-ai/glm-4.6", "Upstream provider": undefined } },
      { prompts: ["g"], selects: { ...HAPPY, "Allow fallbacks": undefined } },
      { prompts: ["g"], selects: HAPPY, confirms: [false] },
    ];
    for (const options of steps) {
      const { connect, seen } = terminal(options);
      await connect.run();
      assert.deepEqual(seen.rpc, [], JSON.stringify(options));
      assert.deepEqual(seen.keys, []);
    }
  });
  it("keeps the entry and shows the CLI line when the key prompt is closed", async () => {
    const { connect, seen } = terminal({ prompts: ["g", undefined], selects: HAPPY });
    await connect.run();
    assert.equal(seen.rpc.length, 1);
    assert.deepEqual(seen.keys, []);
    assert.match(seen.dialogs.at(-1).message, /opencode auth login or-g --method key/);
  });
  it("never accepts an unvalidated model id when the public API fails", async () => {
    const { connect, seen } = terminal({ prompts: ["g"], selects: { "Provider or-": true }, fetchFails: true });
    await connect.run();
    assert.deepEqual(seen.rpc, []);
    assert.equal(seen.toasts.at(-1).variant, "error");
    const bad = terminal({ prompts: ["!!!"] });
    await bad.connect.run();
    assert.equal(bad.seen.toasts.at(-1).variant, "warning");
  });
  it("removes a connector and, when confirmed, its stored key", async () => {
    const { disconnect, seen } = terminal({ existing: ["g"], selects: { "Remove which": "g" }, connections: ["cred_9"], confirms: [true, true] });
    await disconnect.run();
    assert.deepEqual(seen.rpc, [["remove", { slug: "g" }]]);
    assert.deepEqual(seen.removed, ["cred_9"]);
    const none = terminal({});
    await none.disconnect.run();
    assert.equal(none.seen.toasts.at(-1).variant, "warning");
  });
});

describe("shipping", () => {
  it("adds no skill and no file under the repo at run time", () => {
    assert.equal(OPENCODE_SKILLS.includes("openrouter-connector"), true);
    assert.equal(OPENCODE_SKILLS.some((name) => name.startsWith("connect-openrouter")), false);
  });
});
