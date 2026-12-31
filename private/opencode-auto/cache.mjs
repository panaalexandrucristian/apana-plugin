const validID = (id) => typeof id === "string" && /^ses_[A-Za-z0-9-]{1,64}$/.test(id);
const cacheKey = (id) => id.replace(/^ses_([a-f0-9]{64})$/, "$1");
const openai = { providerID: "openai" };

export function cacheSource(session) {
  const saved = session.metadata?.apana?.auto?.cacheSourceID;
  return session.fork?.sessionID ?? (validID(saved) ? saved : session.id);
}

/** Reuse the Responses cache namespace of the same Auto chain. History and transport state stay session-local. */
export async function registerCacheHooks(ctx) {
  if (typeof ctx.session.hook !== "function") return [];
  const registrations = [];
  const origin = async (event) => {
    if (event.kind !== "primary") return;
    const session = await ctx.session.get({ sessionID: event.sessionID }).catch(() => undefined);
    if (!session || session.parentID || session.fork || !session.metadata?.apana?.handoffNote) return;
    const saved = session.metadata.apana.auto?.cacheSourceID;
    if (validID(saved) && saved !== session.id) return saved;
  };
  const changeKey = (body, event, source) => {
    if (body?.prompt_cache_key !== cacheKey(event.sessionID)) return false;
    body.prompt_cache_key = cacheKey(source);
    return true;
  };
  try {
    registrations.push(await ctx.session.hook("model.request", async (event) => {
      if (event.baseURL !== "https://chatgpt.com/backend-api/codex" || event.headers["session-id"] !== event.sessionID) return;
      const source = await origin(event);
      if (source) event.headers["session-id"] = source;
    }, openai));
    registrations.push(await ctx.session.hook("experimental.ws.send", async (event) => {
      const source = await origin(event);
      if (!source) return;
      let body;
      try {
        body = JSON.parse(event.frame);
      } catch {
        return;
      }
      if (body?.type === "response.create" && changeKey(body, event, source)) {
        event.frame = JSON.stringify(body);
      }
    }, openai));
    registrations.push(await ctx.session.hook("http.request", async (event) => {
      if (event.request.method !== "POST" || !new URL(event.request.url).pathname.endsWith("/responses")) return;
      const source = await origin(event);
      if (!source) return;
      const body = await event.request.clone().json().catch(() => null);
      if (changeKey(body, event, source)) event.request = new Request(event.request, { body: JSON.stringify(body) });
    }, openai));
    return registrations;
  } catch {
    await Promise.allSettled(registrations.map((hook) => hook.dispose()));
    return [];
  }
}
