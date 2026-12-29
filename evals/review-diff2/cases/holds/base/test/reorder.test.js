import test from "node:test";
import assert from "node:assert/strict";
import { toReorder } from "../src/jobs/reorder.js";
import { Stock } from "../src/stock/stock.js";

test("lists the SKUs under the minimum", () => {
  assert.deepEqual(toReorder(new Stock({ mug: 1, cup: 5 }), ["mug", "cup"], 2), ["mug"]);
});
