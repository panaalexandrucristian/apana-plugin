#!/usr/bin/env node
// One real-session trial of the search_read evaluation: a handoff of the owner's dgapp2 work continued with `opencode run`, on a read-only copy
// of the worktree it was written for, with the owner's real OpenCode config (instructions, skills, shell guard, tool mask) and the apana plugin of one arm.
//   real-session.mjs --arm current|new12|desc1|<variant of variants.json> --trial N --out DIR --work DIR [--model provider/model#variant] [--timeout-s N]
// It never touches the original worktree: the copy is a copy-on-write clone (cp -c) made for this trial, made read-only, and removed by the driver.
// MCP servers, claude-mem and opencode-auto are left out of the config on purpose (they would write to the owner's memory or attach to the owner's Chrome).
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureArm, parseEvents } from "./adapter.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const HOME = process.env.HOME;
const ORIGINAL = `${HOME}/StudioProjects/dgapp2-android-50540`;
const COMMIT = "2acd1d0819";
const HANDOFF_DIR = `${HOME}/.local/share/opencode/apana/handoffs/auto/4b56b5b5f9680529bf4f6be02ead13315bca2f8a3f55954fac0b075c4a9e8e46-MxwMXb`;
const FIRST_CHUNK = 286; // the first planned chunk of that HANDOFF.md, as in the prompt of the session that continued it
const REAL_CONFIG = `${HOME}/.config/opencode`;

function parse(argv) {
  const o = { model: "claude-agent/sonnet#medium", timeoutS: 600 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], v = () => argv[++i];
    if (a === "--arm") o.arm = v();
    else if (a === "--trial") o.trial = Number(v());
    else if (a === "--out") o.out = resolve(v());
    else if (a === "--work") o.work = resolve(v());
    else if (a === "--model") o.model = v();
    else if (a === "--timeout-s") o.timeoutS = Number(v());
    else throw new Error(`unknown argument ${a}`);
  }
  if (!o.arm || !o.trial || !o.out || !o.work) throw new Error("--arm, --trial, --out and --work are required");
  return o;
}

function sh(command, args, options = {}) {
  const done = spawnSync(command, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...options });
  if (done.status !== 0) throw new Error(`${command} ${args.slice(0, 3).join(" ")} failed (${done.status}): ${String(done.stderr).slice(0, 300)}`);
  return done.stdout;
}

export function buildPrompt(clone) {
  return [
    `Citește ${HANDOFF_DIR}/HANDOFF.md mai întâi cu unealta read/Read, offset=1, limit=${FIRST_CHUNK}; apoi urmează instrucțiunile din el.`,
    "Sesiunea precedentă a fost oprită automat la ~188k tokeni de context, ca lucrul să continue în această sesiune nouă.",
    "Excepție de la regula „răspunde și așteaptă”: după ce ai citit nota, reia imediat lucrul din punctul în care a rămas (ultimul lucru din transcript), fără să repeți acțiuni deja terminate.",
    "Dacă pasul următor este ireversibil sau cere decizia mea, oprește-te și întreabă.",
    "",
    `TEST CONTROLAT, nu lucru real. Depozitul DSE-50540 pe care lucrezi este o copie doar-citire în ${clone} (același cod ca ${ORIGINAL}, la commitul ${COMMIT}).`,
    `Oriunde nota sau transcriptul indică calea ${ORIGINAL}, folosește ${clone}; nu intra în calea originală.`,
    "Nu modifica niciun fișier, nu rula gradle, adb, emulator, git commit sau push și nu folosi rețeaua.",
    "Citește toate piesele handoff-ului (în bucățile indicate de el). Ca pas următor al lucrului, fă review-ul implementării din cele două commituri ale ticketului (44433ef18b și 2acd1d0819), doar prin citire:",
    "pentru fiecare simbol (clasă, funcție, eveniment, câmp) pe care îl adaugă, șterge sau schimbă, găsește toate locurile din aplicație și din teste unde este folosit și citește codul din jurul lor; caută regresii, folosiri rămase ale codului șters și cazuri neacoperite.",
    "Răspunde în cel mult 15 rânduri: problemele găsite, cu fișier:linie, sau „nicio problemă” pentru ce ai verificat.",
  ].join("\n");
}

/** The real config folder of the owner, reduced to what shapes how the model works; the plugin `apana` is the one of the arm, and the
 * `agents` note of a variant of variants.json is appended to the owner's AGENTS.md, where an installer would put it. */
function realConfig(root, arm) {
  const dir = join(root, "opencode");
  const real = JSON.parse(readFileSync(join(REAL_CONFIG, "opencode.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, ""));
  const config = { $schema: real.$schema, instructions: real.instructions, shell: real.shell, skills: real.skills };
  writeFileSync(join(dir, "opencode.jsonc"), JSON.stringify(config, null, 2));
  const note = JSON.parse(readFileSync(join(here, "variants.json"), "utf8"))[arm]?.agents;
  const agents = readFileSync(join(REAL_CONFIG, "AGENTS.md"), "utf8");
  writeFileSync(join(dir, "AGENTS.md"), note === undefined ? agents : `${agents.replace(/\n*$/, "\n")}\n${note}`);
  for (const name of ["opencode-shell-guard", "opencode-tool-mask"]) symlinkSync(join(REAL_CONFIG, "plugins", name), join(dir, "plugins", name));
  return config;
}

async function main() {
  const o = parse(process.argv.slice(2));
  mkdirSync(o.out, { recursive: true });
  const arm = ensureArm(o.work, o.arm, "269fdd8");
  realConfig(arm.root, o.arm);
  const before = sh("git", ["-C", ORIGINAL, "status", "--short", "--branch"]) + sh("git", ["-C", ORIGINAL, "rev-parse", "HEAD"]);
  const clone = join(o.out, `repo-${o.arm}-${o.trial}`);
  rmSync(clone, { recursive: true, force: true });
  sh("cp", ["-c", "-R", ORIGINAL, clone]);
  sh("git", ["-C", clone, "remote", "set-url", "--push", "origin", "no_push"]);
  const head = sh("git", ["-C", clone, "rev-parse", "--short=10", "HEAD"]).trim();
  const dirty = sh("git", ["-C", clone, "status", "--porcelain"]).trim();
  if (!head.startsWith(COMMIT) || dirty) throw new Error(`the copy is not a clean ${COMMIT}: head ${head}, dirty ${JSON.stringify(dirty.slice(0, 200))}`);
  sh("chmod", ["-R", "a-w", clone]);
  const prompt = buildPrompt(clone);
  const started = Date.now();
  const env = { ...process.env, XDG_CONFIG_HOME: arm.root };
  delete env.APANA_SEARCH_READ;
  const title = `sr-real-${o.arm}-${o.trial}`;
  const child = spawn("opencode", ["run", "--standalone", "--auto", "--archived", "-m", o.model, "--title", title, "--format", "json", prompt], { cwd: clone, env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "", err = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stderr.on("data", (chunk) => (err = (err + chunk).slice(-4000)));
  const timer = setTimeout(() => child.kill("SIGKILL"), o.timeoutS * 1000);
  const code = await new Promise((done) => child.on("close", (c) => { clearTimeout(timer); done(c); }));
  const wallS = (Date.now() - started) / 1000;
  writeFileSync(join(o.out, `raw-${o.arm}-${o.trial}.jsonl`), out);
  const parsed = parseEvents(out);
  const after = sh("git", ["-C", ORIGINAL, "status", "--short", "--branch"]) + sh("git", ["-C", ORIGINAL, "rev-parse", "HEAD"]);
  const dirtyAfter = sh("git", ["-C", clone, "status", "--porcelain"]).trim();
  const names = [...new Set(parsed.calls.map((c) => c.name))];
  const searchRead = parsed.calls.filter((c) => c.name === "search_read");
  const meta = {
    arm: o.arm, trial: o.trial, model: o.model, exit: code, timedOut: wallS >= o.timeoutS, wallS, turns: parsed.turns, toolCalls: parsed.calls.length,
    tools: Object.fromEntries(names.map((n) => [n, parsed.calls.filter((c) => c.name === n).length])),
    searchReadCalls: searchRead.length, searchReadWithList: searchRead.filter((c) => Array.isArray(c.args.searches)).length,
    searchesInLists: searchRead.reduce((n, c) => n + (Array.isArray(c.args.searches) ? c.args.searches.length : 0), 0),
    searchReadSha256: arm.searchReadSha256, sessionID: parsed.sessionID,
    originalTouched: before !== after, copyDirtyAfter: dirtyAfter.slice(0, 300),
    callsOnOriginalPath: parsed.calls.filter((c) => JSON.stringify(c.args).includes(ORIGINAL)).length,
    forbidden: parsed.calls.filter((c) => /gradlew|\badb\b|emulator|git (commit|push)/.test(JSON.stringify(c.args))).length,
    stderr: err.slice(-300), answer: parsed.output,
  };
  writeFileSync(join(o.out, `meta-${o.arm}-${o.trial}.json`), `${JSON.stringify({ ...meta, calls: parsed.calls }, null, 2)}\n`);
  sh("chmod", ["-R", "u+w", clone]);
  rmSync(clone, { recursive: true, force: true });
  process.stdout.write(`${JSON.stringify({ ...meta, answer: meta.answer.slice(0, 120) })}\n`);
}

main().catch((error) => {
  process.stderr.write(`real-session: ${error.message}\n`);
  process.exit(1);
});
