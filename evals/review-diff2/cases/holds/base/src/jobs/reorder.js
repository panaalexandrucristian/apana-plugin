/** The SKUs that a supplier order must cover: fewer units left than `minimum`. */
export function toReorder(stock, skus, minimum) {
  return skus.filter((sku) => stock.unitsOf(sku) < minimum);
}
