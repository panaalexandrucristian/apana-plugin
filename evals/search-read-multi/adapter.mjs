#!/usr/bin/env node
// System adapter of the search_read evaluation, for scripts/eval_harness.py of the write-evals skill (`run --system 'node adapter.mjs ...'`).
// One call = one trial: a fresh copy of the pinned repository, one real `opencode run` on it, with the apana plugin of one arm:
//   current  the plugin as it was at the pinned commit (search_read takes one pattern per call)
//   new12    the working tree of this repository: searches[] in one call, 12 KiB for the whole response
//   new32    the same, with the shared response cap raised to 32 KiB (one constant patched in a private copy)
//   desc1, desc2  new12 with the tool description replaced by the text of that name in descriptions.json (one line patched in a private copy)
//   variants.json arms (ag1, ...)  new12 with the description of the variant; `guidance` adds a context hook in setupSearchRead that
//                 pushes that text into `system` (patched in a private copy, rebuilt when the variant changes), `agents` is written as the
//                 global AGENTS.md of the arm's sandbox
// Outside the variants with guidance or agents, the model is never told about search_read: the arms differ only in the plugin. Turns are the
// `step_start` events of the run; tokens are summed from the `step_finish` events.
//
//   adapter.mjs --arm current|new12|new32|desc1|desc2|<variant> --model provider/model#variant --work DIR [--pin COMMIT] [--timeout-s N]
//
// Reads {case_id, trial, input: {prompt}, context: {plant?: {path: text}}, trial_dir} on stdin, writes {output, tool_calls, meta} on stdout,
// and exits non-zero on anything it cannot vouch for (the harness records that as an execution error, never as a wrong answer).
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(here, "..", "..");
const PLUGIN_FILE = "private/opencode/search-read.mjs";
const CAP_12 = "multiBytes: 12_288";
const CAP_32 = "multiBytes: 32_768";
const DESCRIPTIONS = JSON.parse(readFileSync(join(here, "descriptions.json"), "utf8"));
const VARIANTS = JSON.parse(readFileSync(join(here, "variants.json"), "utf8"));
const DESCRIPTION_LINE = /^const DESCRIPTION = ".*";$/m;
const SETUP_RETURN = "    return { dispose };\n  } catch (error) {";
export const ARMS = ["current", "new12", "new32", ...Object.keys(DESCRIPTIONS), ...Object.keys(VARIANTS)];
const IDENTITY = ["-c", "user.name=eval", "-c", "user.email=eval@example.invalid"];

function parse(argv) {
  const o = { pin: "269fdd8", timeoutS: 280 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], v = () => argv[++i];
    if (a === "--arm") o.arm = v();
    else if (a === "--model") o.model = v();
    else if (a === "--work") o.work = resolve(v());
    else if (a === "--pin") o.pin = v();
    else if (a === "--timeout-s") o.timeoutS = Number(v());
    else throw new Error(`unknown argument ${a}`);
  }
  if (!ARMS.includes(o.arm) || !o.model || !o.work) throw new Error(`--arm (${ARMS.join("|")}), --model and --work are required`);
  return o;
}

function sh(command, args, options = {}) {
  const done = spawnSync(command, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...options });
  if (done.status !== 0) throw new Error(`${command} ${args.slice(0, 3).join(" ")} failed (${done.status}): ${String(done.stderr).slice(0, 300)}`);
  return done.stdout;
}

/** The pinned commit extracted once, with a Git repository of its own so that OpenCode sees a project and ripgrep reads its ignore files. */
export function ensurePin(work, pin) {
  const dir = join(work, "pin");
  if (existsSync(join(dir, ".ready"))) return dir;
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  sh("bash", ["-c", `git -C "${REPO}" archive ${pin} | tar -x -C "${dir}"`]);
  sh("git", ["init", "-q", dir]);
  sh("git", ["-C", dir, "add", "-A"]);
  sh("git", ["-C", dir, ...IDENTITY, "commit", "-q", "-m", `pin ${pin}`]);
  writeFileSync(join(dir, ".git", "pin-commit"), `${pin}\n`);
  writeFileSync(join(dir, ".ready"), "");
  return dir;
}

const sha = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

/** The plugin of one arm as a private snapshot, and the OpenCode config folder that loads it. Returns { root, searchReadSha256 }. */
export function ensureArm(work, arm, pin) {
  const plugin = join(work, "arms", arm);
  const sandbox = join(work, `sbx-${arm}`);
  // Every arm but current is a copy of the working tree, so its stamp holds the hash of the tool there: a code change rebuilds it too.
  const stamp = arm === "current" ? "" : JSON.stringify({ variant: VARIANTS[arm] ?? null, source: sha(join(REPO, PLUGIN_FILE)) });
  if (!existsSync(join(plugin, ".ready")) || readFileSync(join(plugin, ".ready"), "utf8") !== stamp) {
    rmSync(plugin, { recursive: true, force: true });
    mkdirSync(plugin, { recursive: true });
    if (arm === "current") sh("bash", ["-c", `git -C "${REPO}" archive ${pin} | tar -x -C "${plugin}"`]);
    else {
      for (const name of sh("git", ["-C", REPO, "ls-files", "-z"]).split("\0").filter(Boolean)) {
        if (name.startsWith("evals/")) continue;
        mkdirSync(dirname(join(plugin, name)), { recursive: true });
        cpSync(join(REPO, name), join(plugin, name), { verbatimSymlinks: true });
      }
      if (arm === "new32") {
        const file = join(plugin, PLUGIN_FILE);
        const source = readFileSync(file, "utf8");
        if (source.split(CAP_12).length !== 2) throw new Error(`expected exactly one "${CAP_12}" in ${PLUGIN_FILE}`);
        writeFileSync(file, source.replace(CAP_12, CAP_32));
      }
      if (arm in DESCRIPTIONS) {
        const file = join(plugin, PLUGIN_FILE);
        const source = readFileSync(file, "utf8");
        if (source.match(new RegExp(DESCRIPTION_LINE.source, "gm"))?.length !== 1) throw new Error(`expected exactly one DESCRIPTION line in ${PLUGIN_FILE}`);
        writeFileSync(file, source.replace(DESCRIPTION_LINE, () => `const DESCRIPTION = ${JSON.stringify(DESCRIPTIONS[arm])};`));
      }
      if (arm in VARIANTS) {
        const file = join(plugin, PLUGIN_FILE);
        let source = readFileSync(file, "utf8");
        const { description, guidance } = VARIANTS[arm];
        if (description !== undefined) {
          if (source.match(new RegExp(DESCRIPTION_LINE.source, "gm"))?.length !== 1) throw new Error(`expected exactly one DESCRIPTION line in ${PLUGIN_FILE}`);
          source = source.replace(DESCRIPTION_LINE, () => `const DESCRIPTION = ${JSON.stringify(description)};`);
        }
        if (guidance !== undefined) {
          if (source.split(SETUP_RETURN).length !== 2) throw new Error(`expected exactly one setup return in ${PLUGIN_FILE}`);
          const hook = `    registrations.push(await ctx.session.hook("context", (input) => {\n      if (Array.isArray(input?.system)) input.system.push({ type: "text", text: ${JSON.stringify(guidance)} });\n    }));\n`;
          source = source.replace(SETUP_RETURN, () => hook + SETUP_RETURN);
        }
        writeFileSync(file, source);
      }
    }
    writeFileSync(join(plugin, ".ready"), stamp);
  }
  rmSync(sandbox, { recursive: true, force: true });
  mkdirSync(join(sandbox, "opencode", "plugins"), { recursive: true });
  const config = { $schema: "https://opencode.ai/config.json" };
  if (existsSync("/opt/homebrew/bin/bash")) config.shell = "/opt/homebrew/bin/bash";
  writeFileSync(join(sandbox, "opencode", "opencode.jsonc"), JSON.stringify(config, null, 2));
  // The global AGENTS.md of the sandbox: the claude-agent provider drops text that a plugin adds to `system` (probe of 2026-12-17), so a
  // variant that must reach the model writes its note here, as opencode-shell-guard does in the real ~/.config/opencode/AGENTS.md.
  if (VARIANTS[arm]?.agents !== undefined) writeFileSync(join(sandbox, "opencode", "AGENTS.md"), VARIANTS[arm].agents);
  symlinkSync(plugin, join(sandbox, "opencode", "plugins", "apana"));
  return { root: sandbox, searchReadSha256: sha(join(plugin, PLUGIN_FILE)) };
}

/** The events of `opencode run --format json`. Turns are the step_start events; the answer is the text of the last message that has text. */
export function parseEvents(out) {
  const events = out.split("\n").filter((line) => line.startsWith("{")).map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
  let turns = 0, sessionID = null, lastText = null;
  const texts = new Map();
  const calls = [];
  const tokens = { input: 0, output: 0 };
  for (const event of events) {
    sessionID ||= event.sessionID ?? null;
    if (event.type === "step_start") turns++;
    else if (event.type === "step_finish") {
      const t = event.part?.tokens ?? {};
      tokens.input += (t.input ?? 0) + (t.cache?.read ?? 0) + (t.cache?.write ?? 0);
      tokens.output += (t.output ?? 0) + (t.reasoning ?? 0);
    }
    else if (event.type === "text" && typeof event.part?.text === "string") {
      const id = event.part.messageID ?? "";
      texts.set(id, [...(texts.get(id) ?? []), event.part.text]);
      lastText = id;
    } else if (event.type === "tool_use") {
      const input = event.part?.state?.input;
      calls.push({ name: String(event.part?.tool ?? ""), args: input && typeof input === "object" && !Array.isArray(input) ? input : {} });
    }
  }
  return { turns, sessionID, output: lastText === null ? "" : texts.get(lastText).join("\n"), calls, tokens, events: events.length };
}

function runOpencode({ root, cwd, model, title, prompt, timeoutS }) {
  return new Promise((done) => {
    const started = Date.now();
    const env = { ...process.env, XDG_CONFIG_HOME: root };
    delete env.APANA_SEARCH_READ;
    const child = spawn("opencode", ["run", "--standalone", "--auto", "--archived", "-m", model, "--title", title, "--format", "json", prompt], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err = (err + chunk).slice(-4000)));
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutS * 1000);
    child.on("close", (code) => { clearTimeout(timer); done({ code, out, err, wallS: (Date.now() - started) / 1000 }); });
  });
}

async function main() {
  const options = parse(process.argv.slice(2));
  const request = JSON.parse(readFileSync(0, "utf8"));
  const prompt = request?.input?.prompt;
  if (typeof prompt !== "string" || !prompt.trim()) throw new Error("no prompt");
  mkdirSync(options.work, { recursive: true });
  const pinDir = ensurePin(options.work, options.pin);
  const arm = ensureArm(options.work, options.arm, options.pin);
  const repo = join(request.trial_dir, "repo");
  sh("cp", ["-a", `${pinDir}/.`, repo]);
  rmSync(join(repo, ".ready"), { force: true });
  for (const [name, content] of Object.entries(request.context?.plant ?? {})) {
    if (name.startsWith("/") || name.split("/").includes("..")) throw new Error(`unsafe plant path ${name}`);
    mkdirSync(dirname(join(repo, name)), { recursive: true });
    writeFileSync(join(repo, name), content);
  }
  const title = `sr-eval-${options.arm}-${request.case_id}-${request.trial}`;
  const result = await runOpencode({ root: arm.root, cwd: repo, model: options.model, title, prompt, timeoutS: options.timeoutS });
  const parsed = parseEvents(result.out);
  if (result.code !== 0 || parsed.output.trim() === "") throw new Error(`opencode exit ${result.code}, ${parsed.events} events, no answer text; stderr: ${result.err.slice(-300)}`);
  const searchRead = parsed.calls.filter((call) => call.name === "search_read");
  const meta = {
    arm: options.arm, model: options.model, turns: parsed.turns, wallS: result.wallS, toolCalls: parsed.calls.length, sessionID: parsed.sessionID,
    tools: Object.fromEntries([...new Set(parsed.calls.map((call) => call.name))].map((name) => [name, parsed.calls.filter((call) => call.name === name).length])),
    searchReadCalls: searchRead.length, searchReadMultiCalls: searchRead.filter((call) => Array.isArray(call.args.searches)).length,
    searchReadListSizes: searchRead.filter((call) => Array.isArray(call.args.searches)).map((call) => call.args.searches.length),
    tokensIn: parsed.tokens.input, tokensOut: parsed.tokens.output,
    searchReadSha256: arm.searchReadSha256, pin: options.pin,
  };
  process.stdout.write(`${JSON.stringify({ output: parsed.output, tool_calls: parsed.calls, meta })}\n`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    process.stderr.write(`adapter: ${error.message}\n`);
    process.exit(1);
  });
}
