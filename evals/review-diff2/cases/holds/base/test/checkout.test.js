import test from "node:test";
import assert from "node:assert/strict";
import { checkout } from "../src/http/checkout.js";
import { Stock } from "../src/stock/stock.js";

test("a hold is sold once", () => {
  const stock = new Stock({ mug: 1 });
  const hold = stock.reserve("mug", 1, 0);
  const handler = checkout(stock);
  assert.equal(handler({ body: { hold: hold.id } }).status, 200);
  assert.equal(handler({ body: { hold: hold.id } }).status, 410);
});
