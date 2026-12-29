import test from "node:test";
import assert from "node:assert/strict";
import { Stock } from "../src/stock/stock.js";

test("a hold takes units and a release gives them back", () => {
  const stock = new Stock({ mug: 3 });
  const hold = stock.reserve("mug", 2, 0);
  assert.equal(stock.unitsOf("mug"), 1);
  assert.equal(stock.release(hold.id), true);
  assert.equal(stock.unitsOf("mug"), 3);
});

test("a sale does not give units back", () => {
  const stock = new Stock({ mug: 3 });
  stock.sell(stock.reserve("mug", 2, 0).id);
  assert.equal(stock.unitsOf("mug"), 1);
});

test("too few units", () => {
  assert.equal(new Stock({ mug: 1 }).reserve("mug", 2, 0), null);
});

test("a hold ends at its expiry time", () => {
  const stock = new Stock({ mug: 3 });
  const hold = stock.reserve("mug", 2, 0);
  stock.expire(hold.expires - 1);
  assert.equal(stock.holds.size, 1);
  stock.expire(hold.expires);
  assert.equal(stock.holds.size, 0);
});
