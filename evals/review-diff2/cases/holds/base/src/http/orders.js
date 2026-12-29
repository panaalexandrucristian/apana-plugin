import { config } from "../config.js";
import { OutOfStock } from "../stock/stock.js";
import { guarded, json } from "./respond.js";

export const createOrder = (stock, clock) => guarded((request) => {
  const { sku, quantity } = request.body;
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > config.maxPerOrder) return json(400, { error: "quantity" });
  try {
    const hold = stock.reserve(sku, quantity, clock());
    return json(201, { hold: hold.id, expires: hold.expires });
  } catch (error) {
    if (error instanceof OutOfStock) return json(409, { error: "out of stock", sku });
    throw error;
  }
});
