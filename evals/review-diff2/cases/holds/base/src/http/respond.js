export const json = (status, body) => ({ status, body: JSON.stringify(body) });

/** Every handler runs inside this: an unexpected error is a 500, never a crash. */
export const guarded = (handler) => (request) => {
  try {
    return handler(request);
  } catch (error) {
    return json(500, { error: "internal" });
  }
};
