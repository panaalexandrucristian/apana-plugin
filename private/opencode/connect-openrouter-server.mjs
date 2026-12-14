import { chmod, copyFile, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { buildEntry, listProviders, onlyProviderChanged, providerId, removeProvider, upsertProvider, validateSlug } from "./connect-openrouter.mjs";
import { connectOpenRouterRPC } from "./connect-openrouter-rpc.mjs";

const FILES = ["opencode.jsonc", "opencode.json"];
const utc = (date) => date.toISOString().replace(/\.\d+Z$/, "").replace(/[-:]/g, "");
const missing = (error) => error?.code === "ENOENT";

/** The folder the server reads the global config from: `$XDG_CONFIG_HOME/opencode`, else `~/.config/opencode`. */
export const configDir = (env, home = homedir()) => join(env.XDG_CONFIG_HOME || join(env.HOME || home, ".config"), "opencode");

/** Reads and edits the global config file; the key never passes here. Fixed messages, no raw error text. */
export function createConnector({ dir, now = () => new Date() }) {
  async function read() {
    const files = [];
    for (const name of FILES) {
      const path = join(dir, name);
      try {
        files.push({ path, text: await readFile(path, "utf8") });
      } catch (error) {
        if (!missing(error)) throw error;
      }
    }
    return files;
  }

  /** The file that already holds the slug, else the existing opencode.jsonc, else opencode.json, else a new opencode.jsonc. */
  async function choose(id) {
    const files = await read();
    const holding = files.find(({ text }) => listProviders(text).some((p) => providerId(p.slug) === id));
    return holding ?? files[0] ?? { path: join(dir, FILES[0]), text: "" };
  }

  /** Back up, write a temp file beside it, rename, re-parse and check that only that member changed; restore the old text otherwise. */
  async function write(file, next, id, entry) {
    const mode = file.text === "" ? undefined : (await stat(file.path)).mode & 0o777;
    if (file.text !== "") await copyFile(file.path, `${file.path}.bak-openrouter-connector-${utc(now())}`);
    const temp = `${file.path}.tmp-${process.pid}`;
    try {
      // The original's permission bits are kept (the config may be 0600); chmod because the umask can mask the mode given to writeFile.
      await writeFile(temp, next, { encoding: "utf8", ...(mode === undefined ? {} : { mode }) });
      if (mode !== undefined) await chmod(temp, mode);
      await rename(temp, file.path);
    } catch (error) {
      await rm(temp, { force: true });
      throw error;
    }
    if (!onlyProviderChanged(file.text, await readFile(file.path, "utf8"), id, entry)) {
      // Rewriting in place keeps the mode of the file.
      await writeFile(file.path, file.text, "utf8");
      throw new Error("verify");
    }
  }

  async function list() {
    try {
      const seen = new Map();
      for (const { text } of await read()) for (const p of listProviders(text)) if (!seen.has(p.slug)) seen.set(p.slug, p);
      return { providers: [...seen.values()] };
    } catch {
      return { providers: [] };
    }
  }

  async function save({ slug, name, modelID, tag, allowFallbacks, contextWindow }) {
    try {
      const pin = tag === undefined ? undefined : { tag, allowFallbacks: allowFallbacks === true };
      if (!validateSlug(slug)) return { ok: false, existed: false, message: "That name is not a valid slug." };
      const id = providerId(slug);
      const entry = buildEntry({ slug, name, modelID, pin, contextWindow });
      const file = await choose(id);
      const existed = file.text !== "" && listProviders(file.text).some((p) => p.slug === slug);
      await write(file, upsertProvider(file.text, id, entry), id, entry);
      return { ok: true, existed, message: `${id} was ${existed ? "updated" : "added"} in the OpenCode config.` };
    } catch {
      return { ok: false, existed: false, message: "The OpenCode config could not be changed; nothing was written." };
    }
  }

  async function remove({ slug }) {
    try {
      if (!validateSlug(slug)) return { ok: false, message: "That name is not a valid slug." };
      const id = providerId(slug);
      let removed = false;
      for (const file of await read()) {
        const next = removeProvider(file.text, id);
        if (next === null) continue;
        await write(file, next, id, undefined);
        removed = true;
      }
      return removed ? { ok: true, message: `${id} was removed from the OpenCode config.` } : { ok: false, message: `${id} is not in the OpenCode config.` };
    } catch {
      return { ok: false, message: "The OpenCode config could not be changed; nothing was written." };
    }
  }

  return { list, save, remove };
}

export async function setupConnectOpenRouter(ctx, env = process.env) {
  const connector = createConnector({ dir: configDir(env) });
  const registration = await ctx.rpc.register(connectOpenRouterRPC, connector);
  return { dispose: () => registration.dispose() };
}
