const text = { type: "string" };
const strings = { type: "array", items: text };
const object = (properties, required = Object.keys(properties)) => ({ type: "object", properties, required, additionalProperties: false });
const choice = object({ providerID: text, modelID: text, variant: text }, ["providerID", "modelID"]);
const result = object({ message: text, ok: { type: "boolean" } });

// The OpenCode Promise SDK takes a structural RPC definition; no plugin runtime dependency.
export const makePlanRPC = {
  id: "apana-make-plan",
  methods: {
    options: {
      input: object({ sessionID: text, plan2: { type: "boolean" } }, ["sessionID"]),
      output: object({ models: { type: "array", items: object({ providerID: text, id: text, name: text, variants: strings }) } }),
    },
    start: {
      input: object({ sessionID: text, request: text, writer: choice, reviewer: choice, helpers: choice, rounds: { type: "integer", minimum: 0, maximum: 5 } }),
      output: result,
    },
    start2: {
      input: object({ sessionID: text, request: text, executor: choice, checker: choice, reviewer: choice }),
      output: result,
    },
  },
  events: {},
};
