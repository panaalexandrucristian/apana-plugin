import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MAX_INTENT_TEXT, deriveIntent, storedIntent } from "../intents.mjs";

describe("deriveIntent", () => {
  it("ignores the removed scope command and old scope metadata", () => {
    for (const text of ["/apana:scope", "/apana:scope fix login", "/apana:scope approve 1234-abcd"]) {
      assert.equal(deriveIntent(text), null, text);
      assert.equal(storedIntent({ apana: { v: 1, kind: "scope", text } }), null, text);
    }
  });
  it("starts nothing for the removed Jev loop, compact-session or others", () => {
    for (const text of ["/apana:jev-decision-loop", "compact please", "/apana:compact-session"]) assert.equal(deriveIntent(text), null, text);
    assert.equal(storedIntent({ apana: { v: 1, kind: "jev", text: "/apana:jev-decision-loop" } }), null);
  });
  it("starts the class-graph mode only by the bare command", () => {
    assert.equal(deriveIntent("/apana:class-graph").kind, "class-graph");
    assert.equal(deriveIntent("/class-graph").kind, "class-graph");
    assert.equal(deriveIntent("/apana:class-graph who uses Foo"), null);
  });
  it("gives nothing for an ordinary prompt, a non-string and a text over the limit", () => {
    assert.equal(deriveIntent("fix the bug in a.js"), null);
    assert.equal(deriveIntent(null), null);
    const command = "/apana:class-graph";
    assert.equal(deriveIntent(`${command}${" ".repeat(MAX_INTENT_TEXT - command.length + 1)}`), null);
    assert.equal(deriveIntent(`${command}${" ".repeat(MAX_INTENT_TEXT - command.length)}`).kind, "class-graph");
  });
});

describe("storedIntent", () => {
  const good = { apana: { v: 1, kind: "class-graph", text: "/apana:class-graph" } };
  it("accepts what deriveIntent produced and returns only its fields", () => {
    assert.deepEqual(storedIntent({ apana: { ...good.apana, extra: 1 } }), good.apana);
  });
  it("rejects metadata that is missing, of another version or kind, or of the wrong type", () => {
    for (const metadata of [undefined, null, {}, { apana: null }, { apana: "scope" }, { apana: { ...good.apana, v: 2 } }, { apana: { ...good.apana, kind: "compact" } }, { apana: { ...good.apana, text: 5 } }, { apana: { ...good.apana, text: "x".repeat(MAX_INTENT_TEXT + 1) } }]) {
      assert.equal(storedIntent(metadata), null, JSON.stringify(metadata)?.slice(0, 60));
    }
  });
});
