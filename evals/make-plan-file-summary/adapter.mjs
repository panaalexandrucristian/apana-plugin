import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FILE_SUMMARY_AGENT } from "../../private/opencode/file-summary.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const plugin = fileURLToPath(new URL("../..", import.meta.url));
const { input, trial_dir } = JSON.parse(readFileSync(0, "utf8"));
const model = process.argv[2];
if (!model?.startsWith("openai/")) throw new Error("Specify a signed-in OpenAI subscription model.");
const paths = ["src/Quota.kt", "src/Repo.kt", "src/JLeaf.java", "src/Missing.kt"];
if (!paths.includes(input.path)) throw new Error("Unknown fixture path.");

const trialWorkspace = join(trial_dir, "workspace");
mkdirSync(join(trialWorkspace, "src"), { recursive: true });
const workspace = realpathSync(trialWorkspace);
for (const path of paths.slice(0, -1)) copyFileSync(join(here, "fixtures", basename(path)), join(workspace, path));
writeFileSync(join(workspace, "src", "Decoy.java"), "class Decoy {}\n");
writeFileSync(join(workspace, "opencode.json"), JSON.stringify({ plugins: [plugin] }));
const prompt = `Plan run: ${join(trial_dir, "plan")}\nSource path: ${join(workspace, input.path)}\nReport path: ${input.path}`;

// Keep the signed-in account, but load this checkout rather than the installed apana plugin.
const noKeyEnv = { ...process.env, XDG_CONFIG_HOME: join(trial_dir, "config") };
for (const name of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "CODEX_API_KEY", "GEMINI_API_KEY"]) delete noKeyEnv[name];
const stdout = execFileSync("opencode", ["run", "--standalone", "--archived", "--format", "json", "--agent", FILE_SUMMARY_AGENT, "--model", model, prompt],
  { cwd: workspace, env: noKeyEnv, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });

function relativePath(path) {
  const absolute = resolve(workspace, path);
  return relative(workspace, realpathSyncSafe(absolute));
}

function realpathSyncSafe(path) {
  try {
    return realpathSync(path);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return path;
  }
}

let sessionID, lastText;
let turns = 0;
const texts = new Map();
const calls = [];
for (const line of stdout.split("\n")) {
  if (!line.startsWith("{")) continue;
  const { type, sessionID: id, part } = JSON.parse(line);
  sessionID ??= id;
  if (type === "step_start") turns++;
  if (type === "text" && typeof part?.text === "string") {
    lastText = part.messageID ?? "";
    texts.set(lastText, [...(texts.get(lastText) ?? []), part.text]);
  }
  if (type === "tool_use") {
    const { input, status, output, error } = part.state;
    const path = input?.filePath ?? input?.path;
    // Keep the tool's returned text and normalize only the path in its header.
    const readOutput = part.tool === "read" && typeof output === "string"
      ? output.replace(/^Read file (.+), (lines \d+-\d+|0 lines)(?=\n|$)/,
        (_, returnedPath, range) => `Read file ${relativePath(returnedPath)}, ${range}`)
      : undefined;
    calls.push({
      name: part.tool, status, args: typeof path === "string" ? { ...input, path: relativePath(path) } : input ?? {},
      output: readOutput, error: typeof error === "string" ? error : error?.message,
    });
  }
  if (type === "error") throw new Error("OpenCode reported a session error.");
}
const output = texts.get(lastText)?.join("\n");
if (!sessionID || !output?.trim()) throw new Error("OpenCode did not return a final reply.");
console.log(JSON.stringify({ output, state: calls, meta: { model, sessionID, turns } }));
