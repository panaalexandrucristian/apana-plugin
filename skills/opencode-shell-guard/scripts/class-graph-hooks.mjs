// OpenCode hooks for guiding class lookups to the bundled class-graph command.
import { existsSync, realpathSync, statSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { GRAPH_LIMITS } from "../../class-graph/scripts/graph.mjs";
import { blankNoise } from "../../class-graph/scripts/lex.mjs";
import { parseJavaClasses, parseKotlin } from "../../class-graph/scripts/kotlin-symbols.mjs";
import { candidateFiles, forEachPooled } from "../../class-graph/scripts/scan.mjs";

const script = fileURLToPath(new URL("../../class-graph/scripts/class-graph.mjs", import.meta.url));
const sourceGlobs = ["*.kt", "*.java"];
const selectorLanguages = new Map([
  ["*.kt", [".kt"]], ["**/*.kt", [".kt"]], ["kotlin", [".kt"]],
  ["*.java", [".java"]], ["**/*.java", [".java"]], ["java", [".java"]],
  ["*.{kt,java}", [".kt", ".java"]], ["*.{java,kt}", [".kt", ".java"]],
]);
const options = {
  "line-number": { type: "boolean", short: "n" },
  "files-with-matches": { type: "boolean", short: "l" },
  "word-regexp": { type: "boolean", short: "w" },
  glob: { type: "string", short: "g", multiple: true },
  type: { type: "string", short: "t", multiple: true },
  regexp: { type: "string", short: "e", multiple: true },
};

export function symbolOf(args) {
  if (args[0] !== "rg") return null;
  let parsed;
  try {
    // ripgrep accepts an optional '=' in an attached short value.
    const argv = [];
    let valueNext = false;
    let optionsEnded = false;
    for (const arg of args.slice(1)) {
      const attached = !valueNext && !optionsEnded && /^(-[nlw]*[gte])=(.*)$/s.exec(arg);
      if (attached && !attached[2]) return null;
      argv.push(attached ? `${attached[1]}${attached[2]}` : arg);
      if (!valueNext && arg === "--") optionsEnded = true;
      valueNext = !valueNext && !optionsEnded && /^(?:-[nlw]*[gte]|--(?:glob|type|regexp))$/.test(arg);
    }
    parsed = parseArgs({ args: argv, options, allowPositionals: true });
  } catch {
    return null;
  }
  const { values, positionals } = parsed;
  const selectors = [...(values.glob ?? []), ...(values.type ?? [])];
  if (selectors.length !== 1) return null;
  const selector = selectors[0];
  const extensions = selectorLanguages.get(selector);
  if (!extensions || Boolean(values.glob) !== selector.startsWith("*")) return null;
  const patterns = values.regexp ?? positionals.slice(0, 1);
  const paths = values.regexp ? positionals : positionals.slice(1);
  if (patterns.length !== 1 || paths.length > 1 || (paths.length && paths[0] !== "." && paths[0] !== "./")) return null;
  const bounded = /^\\b([A-Z][A-Za-z0-9_]*)\\b$/.exec(patterns[0]);
  const name = bounded?.[1] ?? (values["word-regexp"] && /^[A-Z][A-Za-z0-9_]*$/.test(patterns[0]) ? patterns[0] : null);
  return name ? { name, extensions } : null;
}

export async function declaresClass(root, name, extensions = [".kt", ".java"]) {
  // A file in the working directory takes precedence over a name in the graph CLI.
  if (existsSync(join(root, name))) return false;
  let classes = 0;
  let functions = 0;
  let selected = false;
  try {
    const files = await candidateFiles(root, [name], { globs: sourceGlobs, strict: true });
    await forEachPooled(files, GRAPH_LIMITS.pool, async (file) => {
      const path = join(root, file);
      if ((await stat(path)).size > GRAPH_LIMITS.maxFileBytes) return;
      const raw = await readFile(path, "utf8");
      let declarations;
      if (file.endsWith(".kt")) {
        const parsed = parseKotlin(raw);
        declarations = parsed.classes;
        functions += parsed.topLevel.filter((item) => item.kind === "function" && item.name === name).length;
      } else {
        declarations = parseJavaClasses(blankNoise(raw, { templates: false }));
      }
      const matching = declarations.filter((item) => item.name === name).length;
      classes += matching;
      if (matching && extensions.some((extension) => file.endsWith(extension))) selected = true;
    });
    return selected && classes === 1 && functions === 0;
  } catch {
    return false;
  }
}

const quote = (text) => `'${text.replaceAll("'", "'\\''")}'`;
const commandFor = (root, name) => `node ${quote(script)} ${name} --root ${quote(root)} --up 2 --down 0`;
const directions = "Use `--up 1` for direct users or `--down 1` for dependencies.";
const callKey = (sessionID, id) => JSON.stringify([sessionID, id]);

function canonicalDirectory(path) {
  try {
    const canonical = realpathSync(path);
    return statSync(canonical).isDirectory() ? canonical : null;
  } catch {
    return null;
  }
}

function checkoutRoot(directory) {
  // Like the graph CLI, use the nearest .git marker, including a worktree or submodule's .git file.
  for (let root = directory; ; root = dirname(root)) {
    if (existsSync(join(root, ".git"))) return root;
    if (dirname(root) === root) return null;
  }
}

export async function registerClassGraph(ctx, directArgs) {
  if (!ctx.session?.hook || !ctx.tool?.hook || !existsSync(script)) return () => {};
  const calls = new Map();
  const hooks = [];
  const dispose = () => {
    calls.clear();
    for (const hook of hooks.reverse()) hook.dispose();
    hooks.length = 0;
  };
  const location = async (sessionID) => {
    try {
      const session = await ctx.session.get({ sessionID });
      const path = session?.location?.directory;
      if (typeof path !== "string" || !isAbsolute(path)) return null;
      const directory = canonicalDirectory(path);
      if (!directory) return null;
      const root = checkoutRoot(directory);
      return root ? { root, path, directory } : null;
    } catch {
      return null;
    }
  };

  try {
    hooks.push(await ctx.session.hook("context", async (event) => {
      const shell = event.tools?.shell;
      if (!shell) return;
      const located = await location(event.sessionID);
      if (!located) return;
      const command = commandFor(located.root, "ClassName");
      const guidance = located.directory === located.root ? command : `(cd ${quote(located.root)} && ${command})`;
      shell.description += `\nFor Kotlin/Java class relationships in this project, run \`${guidance}\` directly without loading the skill. ` +
        `Replace ClassName with the class name. ${directions} ` +
        "Use text search for literal matches and known files or directories.";
    }));
    hooks.push(await ctx.tool.hook("execute.before", async (event) => {
      if (event.tool !== "shell" || typeof event.input?.command !== "string" || process.env.RIPGREP_CONFIG_PATH
          || typeof event.sessionID !== "string" || typeof event.id !== "string") return;
      const match = symbolOf(directArgs(event.input.command));
      if (!match) return;
      const located = await location(event.sessionID);
      const workdir = event.input.workdir;
      if (!located || (workdir !== undefined && typeof workdir !== "string")) return;
      if (canonicalDirectory(resolve(located.path, workdir ?? ".")) !== located.root) return;
      calls.set(callKey(event.sessionID, event.id), { ...match, root: located.root });
    }));
    hooks.push(await ctx.tool.hook("execute.after", (event) => {
      if (event.tool === "shell") calls.delete(callKey(event.sessionID, event.id));
    }));
    hooks.push(await ctx.permission.hook("evaluate", async (event) => {
      if (event.action !== "shell" || event.source?.type !== "tool") return;
      const key = callKey(event.sessionID, event.source.id);
      const match = calls.get(key);
      calls.delete(key);
      if (!match || event.effect === "deny" || !await declaresClass(match.root, match.name, match.extensions)) return;
      event.effect = "deny";
      event.message = "opencode-shell-guard refused a whole-project Kotlin/Java class lookup. Run this directly without loading the skill:\n" +
        `${commandFor(match.root, match.name)}\n${directions} ` +
        "For text matches, use fixed-string rg, a known file or directory, or the native grep tool.";
    }));
    return dispose;
  } catch (error) {
    dispose();
    throw error;
  }
}
