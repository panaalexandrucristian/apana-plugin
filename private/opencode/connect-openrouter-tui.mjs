import { connectOpenRouterRPC } from "./connect-openrouter-rpc.mjs";
import { formatPrice, parseEndpoints, parseModels, recommendedContext, slugify } from "./connect-openrouter.mjs";

const API = "https://openrouter.ai/api/v1/models";
const MAX_RESULTS = 80;
const TITLE = "OpenRouter";

/** The key is typed in an ordinary prompt, like the key dialog of /connect (title and placeholder only; masking not verified). */
export function setupConnectOpenRouterTui(context, { fetch: fetchJson = globalThis.fetch } = {}) {
  const notify = (message, variant = "info") => context.ui.toast.show({ title: TITLE, message, variant });
  const location = () => context.location ?? context.data?.location?.default?.();
  const rpc = async (method, input) => {
    // OpenCode registers RPCs asynchronously the first time a location is opened.
    const deadline = Date.now() + 2_000;
    for (;;) {
      try {
        return await context.client.rpc(connectOpenRouterRPC)[method](input, { location: location() });
      } catch (error) {
        if (error?.type !== "rpc.unavailable" || Date.now() >= deadline) throw error;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
  };
  // GET only, no credentials of any kind: the two public OpenRouter endpoints need no key.
  const get = async (url) => {
    const response = await fetchJson(url, { headers: { "User-Agent": "apana-openrouter-connector/1" }, signal: AbortSignal.timeout(20_000) });
    if (!response.ok) throw new Error("http");
    return response.json();
  };
  const search = (query, options) => {
    const needle = query.trim().toLowerCase();
    const rank = (o) => (o.title.toLowerCase() === needle ? 0 : o.title.toLowerCase().startsWith(needle) ? 1 : 2);
    return options.filter((o) => !needle || `${o.title} ${o.description ?? ""}`.toLowerCase().includes(needle)).sort((a, b) => rank(a) - rank(b)).slice(0, MAX_RESULTS);
  };
  const cliLine = (slug) => `opencode auth login or-${slug} --method key`;
  const credentialIds = async (id) => {
    try {
      const integration = await context.client.integration.get({ integrationID: id });
      return (integration?.connections ?? integration?.data?.connections ?? []).map((c) => c.id);
    } catch {
      return [];
    }
  };
  // The call the built-in /connect makes; credential.create only if this client has no integration.connect.key.
  const storeKey = (id, key) => {
    const { integration, credential } = context.client;
    if (typeof integration?.connect?.key === "function") return integration.connect.key({ integrationID: id, location: location(), key, label: id });
    return credential.create({ integrationID: id, label: id, value: { type: "key", key } });
  };
  const reload = async () => {
    try {
      await context.client.location.reload({ location: location() });
      return true;
    } catch {
      return false;
    }
  };

  async function connect() {
    try {
      const typed = await context.ui.dialog.prompt({ title: "Connector name", placeholder: "for example glm-flash (becomes or-<slug>)" });
      if (typed === undefined) return;
      const slug = slugify(typed);
      if (!slug) return notify("That name has no usable letters or digits. Use a-z, 0-9 and -.", "warning");
      const { providers } = await rpc("list", {});
      const existed = providers.some((p) => p.slug === slug);
      const go = await context.ui.dialog.select({
        title: `Provider or-${slug}`,
        options: [
          { title: existed ? "Update it" : "Continue", value: true, description: existed ? `or-${slug} exists: its entry is replaced, never duplicated` : `Provider id or-${slug}, model key ${slug}` },
          { title: "Cancel", value: false },
        ],
      });
      if (!go) return;

      let models;
      try {
        models = parseModels(await get(API));
      } catch {
        return notify("The OpenRouter model list could not be read. Nothing was changed.", "error");
      }
      const modelID = await context.ui.dialog.select({
        title: "OpenRouter model",
        options: models.map((m) => ({ title: m.id, value: m.id, description: m.name })),
        search,
      });
      if (modelID === undefined) return;

      let rows;
      try {
        rows = parseEndpoints(await get(`${API}/${modelID.split("/").map(encodeURIComponent).join("/")}/endpoints`));
      } catch {
        return notify("The upstream providers of that model could not be read. Nothing was changed.", "error");
      }
      const tag = await context.ui.dialog.select({
        title: "Upstream provider",
        options: [
          { title: "Any provider (no pin)", value: null, description: "OpenRouter chooses the upstream provider per request" },
          ...rows.map((r) => ({
            title: r.tag, value: r.tag,
            description: `${r.quantization} · in ${formatPrice(r.input)} · out ${formatPrice(r.output)} · cache-read ${formatPrice(r.cacheRead)} $/M tokens · context ${r.context === null ? "-" : r.context}`,
          })),
        ],
      });
      if (tag === undefined) return;
      let allowFallbacks;
      if (tag !== null) {
        allowFallbacks = await context.ui.dialog.select({
          title: `Allow fallbacks if ${tag} is unavailable?`,
          options: [
            { title: "No: fail", value: false, description: "If that provider is down, the request fails" },
            { title: "Yes: use another provider", value: true, description: "OpenRouter may use another provider, at another price or quantization" },
          ],
        });
        if (allowFallbacks === undefined) return;
      }
      const contextWindow = recommendedContext(rows, tag);
      const summary = `or-${slug}/${slug} -> ${modelID}, context ${contextWindow === undefined ? "not set (unknown)" : contextWindow}, ${tag === null ? "any upstream provider" : `only ${tag}, fallbacks ${allowFallbacks ? "allowed" : "not allowed"}`}`;
      if (!(await context.ui.dialog.confirm({ title: "Write the config entry?", message: summary, label: { confirm: "Write", cancel: "Cancel" } }))) return;

      const saved = await rpc("save", { slug, name: typed.trim(), modelID, ...(tag === null ? {} : { tag, allowFallbacks }), ...(contextWindow === undefined ? {} : { contextWindow }) });
      if (!saved.ok) return notify(saved.message, "error");
      const seen = await reload();

      let replace = !existed;
      const before = existed ? await credentialIds(`or-${slug}`) : [];
      if (existed && before.length) {
        const choice = await context.ui.dialog.select({
          title: "Replace the stored key?",
          options: [{ title: "Keep the stored key", value: false }, { title: "Replace it", value: true }],
        });
        replace = choice === true;
      } else if (existed) replace = true;
      if (!replace) return notify(`${saved.message}${seen ? "" : " Restart OpenCode to see it."}`, "success");

      const key = await context.ui.dialog.prompt({
        title: `API key for or-${slug} (one key per connector)`,
        placeholder: "paste the key; it is shown as typed, like /connect",
      });
      if (!key?.trim()) {
        await context.ui.dialog.alert({
          title: "No key stored",
          message: `${saved.message} To store the key later, run in a terminal: ${cliLine(slug)}`,
        });
        return;
      }
      try {
        await storeKey(`or-${slug}`, key.trim());
        for (const id of before) await context.client.credential.remove({ credentialID: id });
      } catch {
        return notify(`${saved.message} The key could not be stored. Run: ${cliLine(slug)}`, "error");
      }
      notify(`or-${slug} is ready: choose or-${slug}/${slug} in /models.${seen ? "" : " Restart OpenCode first."}`, "success");
    } catch {
      notify("Connect OpenRouter is unavailable. Check that the Apana server plugin is loaded.", "error");
    }
  }

  async function disconnect() {
    try {
      const { providers } = await rpc("list", {});
      if (!providers.length) return notify("There are no or-* connectors in the OpenCode config.", "warning");
      const slug = await context.ui.dialog.select({
        title: "Remove which connector?",
        options: providers.map((p) => ({ title: `or-${p.slug}`, value: p.slug, description: `${p.name} · ${p.modelID}` })),
      });
      if (slug === undefined) return;
      if (!(await context.ui.dialog.confirm({ title: `Remove or-${slug}?`, message: "Its entry is removed from the config.", label: { confirm: "Remove", cancel: "Cancel" } }))) return;
      // Read before the reload: once the entry is gone the integration, and with it its connections, is no longer listed.
      const ids = await credentialIds(`or-${slug}`);
      const removed = await rpc("remove", { slug });
      if (!removed.ok) return notify(removed.message, "error");
      await reload();
      if (ids.length && await context.ui.dialog.confirm({ title: "Delete the stored key too?", message: `The key stored for or-${slug} is deleted.`, label: { confirm: "Delete", cancel: "Keep" } })) {
        for (const id of ids) await context.client.credential.remove({ credentialID: id });
      }
      notify(removed.message, "success");
    } catch {
      notify("Disconnect OpenRouter is unavailable. Check that the Apana server plugin is loaded.", "error");
    }
  }

  context.keymap.layer(() => ({
    mode: "global",
    commands: [
      { id: "apana.connect-openrouter", title: "Connect OpenRouter", group: "Apana", palette: true, slash: { name: "connect-openrouter" }, run: connect },
      { id: "apana.disconnect-openrouter", title: "Disconnect OpenRouter", group: "Apana", palette: true, slash: { name: "disconnect-openrouter" }, run: disconnect },
    ],
  }));
}
