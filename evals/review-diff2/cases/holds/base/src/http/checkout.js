import { guarded, json } from "./respond.js";

export const checkout = (stock) => guarded((request) => {
  const sold = stock.sell(request.body.hold);
  return sold ? json(200, { sold: true }) : json(410, { error: "hold expired" });
});
