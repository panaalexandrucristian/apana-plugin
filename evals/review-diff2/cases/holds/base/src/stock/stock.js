import { config } from "../config.js";

export class OutOfStock extends Error {
  constructor(sku) {
    super(`out of stock: ${sku}`);
    this.sku = sku;
  }
}

/** Units on the shelf and the holds that customers have on them. */
export class Stock {
  constructor(units) {
    this.available = new Map(Object.entries(units));
    this.holds = new Map();
    this.nextId = 1;
  }

  /** Holds `quantity` units of `sku` until `now + holdMs`. */
  reserve(sku, quantity, now) {
    const units = this.available.get(sku) ?? 0;
    if (units < quantity) throw new OutOfStock(sku);
    this.available.set(sku, units - quantity);
    const hold = { id: this.nextId++, sku, quantity, expires: now + config.holdMs };
    this.holds.set(hold.id, hold);
    return hold;
  }

  /** Gives the units of a hold back. */
  release(id) {
    const hold = this.holds.get(id);
    if (!hold) return false;
    this.holds.delete(id);
    this.available.set(hold.sku, this.available.get(hold.sku) + hold.quantity);
    return true;
  }

  /** Turns a hold into a sale: its units do not come back. */
  sell(id) {
    return this.holds.delete(id);
  }

  unitsOf(sku) {
    return this.available.get(sku) ?? 0;
  }
}
