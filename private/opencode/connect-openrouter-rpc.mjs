const text = { type: "string" };
const object = (properties, required = Object.keys(properties)) => ({ type: "object", properties, required, additionalProperties: false });

// No key in any input or output: the key goes from the terminal straight to the credential store.
export const connectOpenRouterRPC = {
  id: "apana-connect-openrouter",
  methods: {
    list: {
      input: object({}),
      output: object({ providers: { type: "array", items: object({ slug: text, name: text, modelID: text }) } }),
    },
    save: {
      input: object({ slug: text, name: text, modelID: text, tag: text, allowFallbacks: { type: "boolean" }, contextWindow: { type: "integer" } }, ["slug", "name", "modelID"]),
      output: object({ ok: { type: "boolean" }, message: text, existed: { type: "boolean" } }),
    },
    remove: {
      input: object({ slug: text }),
      output: object({ ok: { type: "boolean" }, message: text }),
    },
  },
  events: {},
};
