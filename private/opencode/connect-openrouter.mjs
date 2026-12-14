// Pure logic of /connect-openrouter (no I/O): slugs, the provider entry, the OpenRouter public API shapes and a comment-keeping edit of opencode.jsonc.
// The entry shape (one model, optional body.provider pin) is the one of skills/openrouter-connector/SKILL.md; unlike the manual path it has no `env`
// and no `settings.apiKey`: the key comes from the credential store (integration id == provider id, verified on 2.4.4 against a loopback stub).

export const PACKAGE = "@opencode/ai/providers/openrouter";
export const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,30}$/;
export const MODEL_ID_PATTERN = /^[A-Za-z0-9._~-]+\/[A-Za-z0-9._~+:-]+$/;
export const TAG_PATTERN = /^[A-Za-z0-9._:~/+-]{1,80}$/;

export const validateSlug = (slug) => typeof slug === "string" && SLUG_PATTERN.test(slug);
export const providerId = (slug) => `or-${slug}`;

/** The typed name as a slug: lower case, every other run of characters becomes one `-`; empty when nothing usable is left. */
export function slugify(name) {
  const slug = String(name ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").slice(0, 31).replace(/-+$/, "");
  return validateSlug(slug) ? slug : "";
}

/** The provider entry: one model, the pin only when a tag is given, `limit.context` only when the context window is known. No key, no env, no settings.apiKey. */
export function buildEntry({ slug, name, modelID, pin, contextWindow }) {
  if (!validateSlug(slug)) throw new Error("invalid slug");
  if (typeof modelID !== "string" || !MODEL_ID_PATTERN.test(modelID)) throw new Error("invalid model id");
  const model = { modelID };
  if (contextWindow !== undefined) {
    if (!Number.isSafeInteger(contextWindow) || contextWindow < 1) throw new Error("invalid context window");
    model.limit = { context: contextWindow };
  }
  if (pin !== undefined) {
    if (typeof pin?.tag !== "string" || !TAG_PATTERN.test(pin.tag) || typeof pin.allowFallbacks !== "boolean") throw new Error("invalid pin");
    model.body = { provider: { only: [pin.tag], allow_fallbacks: pin.allowFallbacks } };
  }
  return { name: typeof name === "string" && name.trim() ? name.trim().slice(0, 80) : `OpenRouter ${modelID}`, package: PACKAGE, models: { [slug]: model } };
}

/** `data[].id` and `name` of https://openrouter.ai/api/v1/models. */
export function parseModels(json) {
  if (!Array.isArray(json?.data)) throw new Error("unexpected models response");
  return json.data.filter((m) => m && typeof m.id === "string" && m.id).map((m) => ({ id: m.id, name: typeof m.name === "string" ? m.name : m.id }));
}

const perMillion = (value) => {
  const number = typeof value === "string" || typeof value === "number" ? Number(value) : NaN;
  return value === "" || value === null || !Number.isFinite(number) ? null : number * 1e6;
};
/** The context window to write: that of the pinned endpoint, or, without a pin, the largest of the model's endpoints (OpenRouter routes a long prompt only to an endpoint that fits it). undefined when unknown. */
export function recommendedContext(rows, tag) {
  const known = (tag === null || tag === undefined ? rows : rows.filter((r) => r.tag === tag)).map((r) => r.context).filter((c) => c !== null);
  return known.length ? Math.max(...known) : undefined;
}
export const formatPrice = (value) => (value === null ? "-" : value.toFixed(3));

/** Endpoints of one model as skills/openrouter-connector/scripts/endpoints.py prints them: cheapest input first, `-` for a missing field. */
export function parseEndpoints(json) {
  const endpoints = json?.data?.endpoints;
  if (!Array.isArray(endpoints)) throw new Error("unexpected endpoints response");
  const rows = endpoints.filter((e) => e && typeof e === "object").map((e) => {
    const pricing = e.pricing && typeof e.pricing === "object" ? e.pricing : {};
    return {
      tag: String(e.tag || e.provider_name || "-"),
      quantization: String(e.quantization || "-"),
      input: perMillion(pricing.prompt),
      output: perMillion(pricing.completion),
      cacheRead: perMillion(pricing.input_cache_read),
      context: Number.isSafeInteger(e.context_length) && e.context_length > 0 ? e.context_length : null,
    };
  });
  return rows.sort((a, b) => (a.input === null) - (b.input === null) || (a.input ?? 0) - (b.input ?? 0));
}

// --- JSONC: positions of members, so one member can be replaced, added or removed with the rest left byte for byte ---

export class JsoncError extends Error {}

function parse(text) {
  let i = 0;
  const fail = (message) => { throw new JsoncError(message); };
  const skip = () => {
    for (;;) {
      const c = text[i];
      if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === "﻿") i++;
      else if (c === "/" && text[i + 1] === "/") { const end = text.indexOf("\n", i); i = end < 0 ? text.length : end; }
      else if (c === "/" && text[i + 1] === "*") { const end = text.indexOf("*/", i + 2); if (end < 0) fail("unclosed comment"); i = end + 2; }
      else return;
    }
  };
  const string = () => {
    const start = i++;
    while (i < text.length && text[i] !== "\n") {
      if (text[i] === "\\") i += 2;
      else if (text[i++] === '"') return JSON.parse(text.slice(start, i));
    }
    return fail("unclosed string");
  };
  const value = () => {
    skip();
    if (text[i] === "{") return object();
    if (text[i] === "[") return array();
    if (text[i] === '"') return { value: string() };
    const literal = /^(?:true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(text.slice(i, i + 64));
    if (!literal) fail("unexpected character");
    i += literal[0].length;
    return { value: JSON.parse(literal[0]) };
  };
  const array = () => {
    i++;
    const out = [];
    for (;;) {
      skip();
      if (text[i] === "]") { i++; return { value: out }; }
      out.push(value().value);
      skip();
      if (text[i] === ",") i++;
      else if (text[i] !== "]") fail("expected , or ]");
    }
  };
  const object = () => {
    const open = i++;
    const out = {};
    const members = [];
    for (;;) {
      skip();
      if (text[i] === "}") return { value: out, open, close: i++, members };
      if (text[i] !== '"') fail("expected a key");
      const keyStart = i;
      const key = string();
      skip();
      if (text[i] !== ":") fail("expected :");
      i++;
      skip();
      const node = value();
      if (members.some((m) => m.key === key)) fail(`duplicate key ${key}`);
      Object.defineProperty(out, key, { value: node.value, enumerable: true, writable: true, configurable: true });
      const member = { key, keyStart, valueEnd: i, commaEnd: null, node };
      members.push(member);
      skip();
      if (text[i] === ",") member.commaEnd = ++i;
      else if (text[i] !== "}") fail("expected , or }");
    }
  };
  skip();
  if (text[i] !== "{") fail("the config is not an object");
  const root = object();
  skip();
  if (i < text.length) fail("unexpected text after the object");
  return root;
}

const lineIndent = (text, at) => /[ \t]*$/.exec(text.slice(text.lastIndexOf("\n", at - 1) + 1, at))[0];
const withIndent = (json, indent) => json.split("\n").map((line, n) => (n === 0 ? line : indent + line)).join("\n");

/** Adds `"key": value` as the last member of an object node. */
function addMember(text, object, key, valueJson) {
  const baseIndent = lineIndent(text, object.open) || "";
  const first = object.members[0];
  const indent = first ? lineIndent(text, first.keyStart) : `${baseIndent}  `;
  const member = `${JSON.stringify(key)}: ${withIndent(valueJson, indent)}`;
  const last = object.members.at(-1);
  if (!last) {
    const inner = text.slice(object.open + 1, object.close);
    if (inner.trim() === "") return `${text.slice(0, object.open + 1)}\n${indent}${member}\n${baseIndent}${text.slice(object.close)}`;
    const end = object.open + 1 + inner.trimEnd().length;
    return `${text.slice(0, end)}\n${indent}${member}${text.slice(end)}`;
  }
  if (last.commaEnd !== null) return `${text.slice(0, last.commaEnd)}\n${indent}${member},${text.slice(last.commaEnd)}`;
  return `${text.slice(0, last.valueEnd)},\n${indent}${member}${text.slice(last.valueEnd)}`;
}

const providersOf = (root) => {
  const member = root.members.find((m) => m.key === "providers");
  if (member && !member.node.members) throw new JsoncError("providers is not an object");
  return member;
};

/** Replaces only `providers.<id>` in place, or adds it (and `providers` when missing). Throws JsoncError on text it cannot parse. */
export function upsertProvider(text, id, entry) {
  const json = JSON.stringify(entry, null, 2);
  if (text.trim() === "") return `${JSON.stringify({ providers: { [id]: entry } }, null, 2)}\n`;
  const root = parse(text);
  const providers = providersOf(root);
  if (!providers) return addMember(text, root, "providers", JSON.stringify({ [id]: entry }, null, 2));
  const existing = providers.node.members.find((m) => m.key === id);
  if (!existing) return addMember(text, providers.node, id, json);
  const indent = lineIndent(text, existing.keyStart);
  return `${text.slice(0, existing.keyStart)}${JSON.stringify(id)}: ${withIndent(json, indent)}${text.slice(existing.valueEnd)}`;
}

/** Removes `providers.<id>` and its line; null when it is absent. */
export function removeProvider(text, id) {
  const providers = text.trim() === "" ? undefined : providersOf(parse(text));
  const member = providers?.node.members.find((m) => m.key === id);
  if (!member) return null;
  let start = member.keyStart;
  let end = member.commaEnd ?? member.valueEnd;
  const lineStart = text.lastIndexOf("\n", start - 1) + 1;
  const lineEnd = text.indexOf("\n", end) < 0 ? text.length : text.indexOf("\n", end);
  if (text.slice(lineStart, start).trim() === "" && text.slice(end, lineEnd).trim() === "") {
    start = lineStart;
    end = Math.min(lineEnd + 1, text.length);
  }
  return text.slice(0, start) + text.slice(end);
}

/** The `or-*` providers of a config text: slug, display name, model id. */
export function listProviders(text) {
  if (text.trim() === "") return [];
  const providers = providersOf(parse(text));
  return (providers?.node.members ?? []).filter((m) => /^or-[a-z0-9][a-z0-9-]{0,30}$/.test(m.key)).map((m) => {
    const slug = m.key.slice(3);
    const model = m.node.value?.models?.[slug];
    return { slug, name: typeof m.node.value?.name === "string" ? m.node.value.name : m.key, modelID: typeof model?.modelID === "string" ? model.modelID : "-" };
  });
}

/** True when `after` is `before` with only providers.<id> changed to `entry` (or removed when entry is undefined). */
export function onlyProviderChanged(before, after, id, entry) {
  const a = before.trim() === "" ? {} : parse(before).value;
  const b = parse(after).value;
  const next = { ...a, providers: { ...(a.providers ?? {}) } };
  if (entry === undefined) delete next.providers[id];
  else next.providers[id] = entry;
  if (entry === undefined && a.providers === undefined) delete next.providers;
  return JSON.stringify(b) === JSON.stringify(next);
}
