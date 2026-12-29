import test from "node:test";
import assert from "node:assert/strict";
import { reserveDue } from "../src/jobs/subscriptions.js";
import { Stock } from "../src/stock/stock.js";

test("holds the units of the due subscriptions", () => {
  const { served, retry } = reserveDue(new Stock({ mug: 2 }), [{ customer: "ana", sku: "mug", quantity: 1 }], 0);
  assert.deepEqual([served.length, retry.length], [1, 0]);
});
