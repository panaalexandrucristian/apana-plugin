/** Holds the units of every due subscription; the ones that cannot be served today are retried tomorrow. */
export function reserveDue(stock, due, now) {
  const served = [];
  const retry = [];
  for (const { customer, sku, quantity } of due) {
    try {
      const hold = stock.reserve(sku, quantity, now);
      served.push({ customer, hold });
    } catch {
      retry.push(customer);
    }
  }
  return { served, retry };
}
