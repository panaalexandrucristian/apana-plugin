// OpenCode server plugin of opencode-shell-guard (OpenCode 2.4.2): refuses grep and find in shell commands and says why, through the
// permission.evaluate hook. A rule in "permissions" cannot carry a message, and one there that denies ends the check before any plugin
// hook runs, so the rules are applied here (scripts/rules.mjs). shell-guard.mjs links this folder into OpenCode's plugins/ folder; OpenCode
// 2.4.2 loads it through the link and keeps the link's path in import.meta.url (seen live), so the rules are read from the real path.
// When this file changes, OpenCode reloads it and drops from Bun's module cache only the files it imports by a literal path. Bun keys
// that cache by path without the query (seen live: `rules.mjs?v=<mtime>` brought back the old rules), so the rules are imported as a
// data: URL of their text, which takes changed rules at every reload, in Bun as in Node.
// A failure must not take OpenCode down: a fixed diagnostic, and nothing left registered.
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export default {
  id: "opencode-shell-guard",
  async setup(ctx) {
    const entry = fileURLToPath(import.meta.url);
    let here, rules, hook;
    try {
      here = pathToFileURL(realpathSync(entry));
      const source = readFileSync(new URL("../scripts/rules.mjs", here));
      rules = await import(`data:text/javascript;base64,${source.toString("base64")}`);
      hook = await ctx.permission.hook("evaluate", rules.evaluate);
    } catch {
      console.warn("[opencode-shell-guard] the permission hook could not be registered, so grep and find are not refused in shell commands");
      return;
    }
    let disposeClassGraph;
    if (ctx.session?.hook && ctx.tool?.hook) {
      try {
        const { registerClassGraph } = await import(new URL("../scripts/class-graph.mjs", here).href);
        const configDir = process.env.OPENCODE_CONFIG_DIR ||
          (process.env.OPENCODE_CONFIG ? dirname(resolve(process.env.OPENCODE_CONFIG)) :
            join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode"));
        disposeClassGraph = await registerClassGraph(ctx, configDir, rules.directArgs);
      } catch {
        console.warn("[opencode-shell-guard] class-graph hooks could not be registered");
      }
    }
    return () => {
      try {
        disposeClassGraph?.();
      } finally {
        hook.dispose();
      }
    };
  },
};
