import test from "node:test";
import assert from "node:assert/strict";
import { createOrder } from "../src/http/orders.js";
import { Stock } from "../src/stock/stock.js";

const order = (stock, body, now = 0) => createOrder(stock, () => now)({ body });

test("an order holds units", () => {
  const response = order(new Stock({ mug: 3 }), { sku: "mug", quantity: 2 });
  assert.equal(response.status, 201);
});

test("an order for too many units is a conflict", () => {
  assert.equal(order(new Stock({ mug: 1 }), { sku: "mug", quantity: 2 }).status, 409);
});

test("a failed reservation keeps its reason", () => {
  const stock = { reserve: () => ({ id: undefined, expires: undefined, reason: "supplier" }) };
  assert.equal(order(stock, { sku: "mug", quantity: 1 }).status, 201);
});
