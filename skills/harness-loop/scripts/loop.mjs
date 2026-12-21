#!/usr/bin/env node
// The Harness² loop for OpenCode: for one task, k rollouts under the owner's harness (AGENTS.md, .opencode/skills, .opencode/scripts), an INV and a DOM proposer per index that edit their own copy of
// it from the full trajectories, one rollout of each candidate, a composer per index that merges all the evidence into a final harness, one rollout of each final, a selector that sees only the
// anonymous deliverables, and a reflector that records what each edit did and at most one transferable lesson in a per-domain library. Budget: 4k rollouts, 3k improver sessions, one reflector and,
// from k=2, one selector (calculated: lib/ledger.mjs). Adapted from google-research/harness2 (see ../NOTICE).
// Usage: node loop.mjs estimate [--k <n>] [--executor <ref> --improver <ref> --selector <ref>] [--workspace <dir>] [--task <file>]
//        node loop.mjs run --go --workspace <dir> --task <file> --executor <ref> --improver <ref> --selector <ref> [--domain <name>] [--k <n>] [--keep] [--server <url>] [--run-dir <dir>]
//        node loop.mjs status --run-dir <dir>
//        node loop.mjs apply --run-dir <dir> --workspace <dir> [--write]
// A <ref> is providerID/modelID or providerID/modelID#variant. `estimate`, `status` and `apply` without --write start no session and send no request. `run` spends model budget and needs --go, which the
// owner gives after reading the estimate; `apply --write` overwrites the owner's files and needs the owner's go-ahead too. An existing --run-dir is resumed with the settings it was started with.
// Everything a run writes is in its folder (default $XDG_DATA_HOME/opencode/apana/harness-loop/runs/<time>-<slug>/, ~/.local/share without it): ledger.json, frozen/ (task, library, baseline), stages/<name>/
// (the folder of each session), outputs/ (trajectories and results), chosen/ (the chosen harness), selection.json, report.md, and apply/ (journal and backups). The library is in
// $XDG_DATA_HOME/opencode/apana/harness-loop/library/<domain>/. The workspace is only read, apart from `apply --write`.
// The program that talks to the server is $APANA_OPENCODE or `opencode` on PATH. The server must be a loopback endpoint: --server, or the one `opencode service status` prints; any other is refused before a request.
// Exit 0: done. 2: wrong arguments. 3: refused or stopped, with the reason on standard error (a run that stopped can be started again with the same arguments).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { api, parseModel, Refused } from "../../review-diff/scripts/start-reviewer.mjs";
import { install, preview } from "./lib/apply.mjs";
import { budgetOf, Ledger } from "./lib/ledger.mjs";
import { checkName, readForProposer, record } from "./lib/library.mjs";
import { composerPrompt, PATHS, proposerPrompt, reflectorPrompt } from "./lib/prompts.mjs";
import { assignIds, decide, eligible, pack, writeRoot } from "./lib/select.mjs";
import { deliverable, digest, harnessDiff, readEdited, readSurface, writeSandbox, writeSurface } from "./lib/tree.mjs";

const USAGE = `usage: loop.mjs estimate [--k <n>] [--executor <ref> --improver <ref> --selector <ref>] [--workspace <dir>] [--task <file>]
       loop.mjs run --go --workspace <dir> --task <file> --executor <ref> --improver <ref> --selector <ref> [--domain <name>] [--k <n>] [--keep] [--server <url>] [--run-dir <dir>]
       loop.mjs status --run-dir <dir>
       loop.mjs apply --run-dir <dir> --workspace <dir> [--write]`;
const ARITY = {
  estimate: { "--k": 1, "--executor": 1, "--improver": 1, "--selector": 1, "--workspace": 1, "--task": 1 },
  run: { "--go": 0, "--workspace": 1, "--task": 1, "--executor": 1, "--improver": 1, "--selector": 1, "--domain": 1, "--k": 1, "--keep": 0, "--server": 1, "--run-dir": 1 },
  status: { "--run-dir": 1 },
  apply: { "--run-dir": 1, "--workspace": 1, "--write": 0 },
};
const STAGE_TIMEOUT_MS = 30 * 60_000; // the wait for one session; a stage that runs out of it is blocked and is waited for again when the run is started again
const LIBRARY_CHARS = 20_000; // what a proposer reads of the library
const MARKER_MIN = 24; // the shortest line of a harness, added by it, that counts as its marker in what the selector would be sent
const DEFAULT_K = 2;

const refuse = (message) => {
  throw new Refused(message);
};
const usage = (message) => {
  throw Object.assign(new Error(`${message}\n${USAGE}`), { usage: true });
};
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const range = (count) => Array.from({ length: count }, (_, i) => i + 1);
const label = ({ op, path }) => `${op} ${path}`;

function parse(argv) {
  const [command, ...rest] = argv;
  const flags = ARITY[command];
  if (!flags) usage(`unknown command: ${String(command)}`);
  const options = {};
  for (let i = 0; i < rest.length; ) {
    const name = rest[i];
    const arity = flags[name];
    if (arity === undefined) usage(`unknown argument: ${name}`);
    if (name.slice(2) in options) usage(`${name} given twice`);
    const values = rest.slice(i + 1, i + 1 + arity);
    if (values.length < arity) usage(`${name} needs a value`);
    options[name.slice(2)] = arity ? values[0] : true;
    i += 1 + arity;
  }
  return { command, options };
}
function need(options, ...names) {
  const missing = names.filter((name) => options[name] === undefined);
  if (missing.length) usage(`missing ${missing.map((name) => `--${name}`).join(", ")}`);
}
function parseK(value) {
  if (value === undefined) return DEFAULT_K;
  if (!/^[1-9][0-9]*$/.test(value)) refuse(`k must be a positive safe integer: ${JSON.stringify(value)}`);
  const k = Number(value);
  budgetOf(k); // refuses a k whose counts are not safe integers
  return k;
}
function checkRef(ref, role) {
  try {
    parseModel(ref);
  } catch {
    refuse(`--${role} is not providerID/modelID[#variant]: ${ref}`);
  }
  return ref;
}
function writeAtomic(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, text);
  renameSync(temporary, file);
}
function readTask(file) {
  let bytes;
  try {
    bytes = readFileSync(file);
  } catch (error) {
    return refuse(`cannot read the task ${file}: ${error.code ?? error.message}`);
  }
  if (!bytes.length) refuse(`the task ${file} is empty`);
  return bytes;
}

// ---- the server: one loopback endpoint, validated before any request, and the host's API ----

function loopback(text) {
  let url;
  try {
    url = new URL(text);
  } catch {
    return refuse(`${JSON.stringify(text)} is not a URL: the server is a loopback URL such as http://127.0.0.1:4096`);
  }
  if (!["http:", "https:"].includes(url.protocol)) refuse(`${url.protocol} is not http or https: the server is a loopback URL`);
  if (url.username || url.password) refuse("a server URL with credentials is refused: a password stays in the environment, never in an argument");
  if (url.pathname !== "/" || url.search || url.hash) refuse(`${text} has a path, query or fragment: the server URL is an origin such as http://127.0.0.1:4096`);
  if (!(url.hostname === "localhost" || url.hostname === "[::1]" || /^127(\.\d{1,3}){3}$/.test(url.hostname))) {
    refuse(`${url.origin} is not a loopback endpoint (127.0.0.0/8, localhost or ::1): the loop talks to a local OpenCode server only, so nothing was sent`);
  }
  return url.origin;
}

/** The one endpoint a run uses, validated: `server` when it is given, else the one `opencode service status` prints. An endpoint that cannot be established or is not loopback is refused. */
export function resolveServer({ program, server }) {
  let given = server;
  if (given === undefined) {
    const asked = spawnSync(program, ["service", "status"], { encoding: "utf8", timeout: 20_000 });
    const printed = asked.error || asked.status !== 0 ? "" : asked.stdout.trim();
    if (!/^https?:\/\/\S+$/.test(printed)) refuse("the server that opencode api uses by default cannot be established (`opencode service status` gave no single URL): pass --server with a loopback URL such as http://127.0.0.1:4096");
    given = printed;
  }
  return loopback(given);
}

/** Refuses a host that lacks what the loop calls (the fields and operations Phase 2 of the plan read on OpenCode 2.5.1), before a session is created; one read of the schema. */
function checkHost(route) {
  let schema;
  try {
    schema = api({ ...route, raw: true, timeout: 60_000 }, "GET", "/openapi.json");
  } catch (error) {
    if (error instanceof Refused) refuse(`the API of the server at ${route.server} cannot be read: ${error.message}`);
    throw error;
  }
  const problems = [];
  const operation = (path, method, id) => schema?.paths?.[path]?.[method]?.operationId === id || problems.push(`${method.toUpperCase()} ${path} is not ${id}`);
  const fields = (path, method, names, id) => {
    const have = Object.keys(schema?.paths?.[path]?.[method]?.requestBody?.content?.["application/json"]?.schema?.properties ?? {});
    for (const name of names) if (!have.includes(name)) problems.push(`${id} has no ${name}`);
  };
  operation("/api/session", "post", "session.create");
  fields("/api/session", "post", ["id", "title", "agent", "model", "location", "permissions"], "session.create");
  operation("/api/session/{sessionID}/prompt", "post", "session.prompt");
  fields("/api/session/{sessionID}/prompt", "post", ["id", "text"], "session.prompt");
  operation("/api/session/{sessionID}", "get", "session.get");
  operation("/api/session/{sessionID}", "delete", "session.remove");
  operation("/api/session/{sessionID}/message", "get", "session.message.list");
  const listed = (schema?.paths?.["/api/session/{sessionID}/message"]?.get?.parameters ?? []).map((parameter) => parameter.name);
  for (const name of ["limit", "order", "cursor"]) if (!listed.includes(name)) problems.push(`session.message.list has no ${name}`);
  const schemas = schema?.components?.schemas ?? {};
  for (const name of ["cost", "tokens"]) if (!Object.keys(schemas["Session.Info"]?.properties ?? {}).includes(name)) problems.push(`Session.Info has no ${name}`);
  if (JSON.stringify(schemas["Session.Message.Idle"]?.properties?.outcome?.enum) !== JSON.stringify(["succeeded", "failed", "interrupted"])) problems.push("Session.Message.Idle has not the outcomes succeeded, failed, interrupted");
  for (const name of ["action", "effect", "resource"]) if (!(schemas["Permission.Rule"]?.required ?? []).includes(name)) problems.push(`Permission.Rule does not require ${name}`);
  if (problems.length) refuse(`the server at ${route.server} lacks what harness-loop calls: ${problems.join("; ")}`);
}

// ---- estimate ----

function estimate(options, write) {
  const k = parseK(options.k);
  const budget = budgetOf(k);
  const roles = ["executor", "improver", "selector"].map((role) => [role, options[role] === undefined ? undefined : checkRef(options[role], role)]);
  const lines = [
    `harness-loop estimate: k=${k}, one run (n=1), the most it is allowed to spend: calculated from 4k rollouts and 3k improver sessions, one reflector and, from k=2, one selector; nothing is measured`,
    `rollouts ${budget.rollouts} (calculated)`,
    `improver ${budget.improver} (calculated)`,
    `selector ${budget.selector} (calculated${k < 2 ? ": at k=1 the lone final is unopposed, so no selector runs" : ""})`,
    `reflector ${budget.reflector} (calculated)`,
    `sessions ${budget.sessions} (calculated)`,
    "cost: not estimated. Each session spends the tokens of the model it runs on and reports its own cost and tokens, which report.md shows after the run.",
    "",
    "models:",
    ...roles.map(([role, ref]) => `  ${role}: ${ref ?? "(not given: --" + role + " chooses it)"}  ${{ executor: "rollouts (base, candidate and final)", improver: "proposers, composers and the reflector", selector: "the selector" }[role]}`),
    "",
    "data sent to the models, by role (OpenCode sends it to the providers you configured, inside the sessions of one run; this program makes no other network request):",
    "  rollouts: the task text, and the files of a copy of your workspace that the model reads and writes in its own folder",
    "  proposers and composers: the task, the full trajectories of the base rollouts (and, for composers, of the candidates), the harness diffs, the library lessons and a copy of the harness files",
    "  selector: the task and one file per eligible final (its answer and the files it changed), anonymised; no harness, no stage name, no trajectory",
    "  reflector: the task, every trajectory, every harness diff, the finals' deliverables, the identified edits and which final was submitted",
  ];
  if (options.workspace !== undefined) {
    const surface = readSurface(options.workspace);
    lines.push(`workspace harness surface: ${surface.length} files, ${surface.reduce((total, file) => total + file.bytes.length, 0)} bytes (AGENTS.md, .opencode/skills, .opencode/scripts)`);
  }
  if (options.task !== undefined) lines.push(`task: ${readTask(options.task).length} bytes`);
  lines.push("this command made no request and started no session");
  write(`${lines.join("\n")}\n`);
  return 0;
}

// ---- the rules of each role's sessions (the lists that private/opencode/test/runtime.test.mjs showed a real server to enforce: deny everything first, then the role's own allows) ----

const DENY = { action: "*", resource: "*", effect: "deny" };
const allow = (action, resource = "*") => ({ action, resource, effect: "allow" });
const READ_ONLY = [DENY, allow("read")];
const IMPROVER_RULES = [DENY, allow("read"), allow("edit", `${PATHS.harness}/*`)];
const skillNames = (surface) => [...new Set(surface.flatMap(({ path }) => /^\.opencode\/skills\/([^/]+)\/SKILL\.md$/.exec(path)?.[1] ?? []))].sort();
const rolloutRules = (surface) => [DENY, allow("read"), allow("glob"), allow("grep"), allow("edit"), ...skillNames(surface).map((name) => allow("skill", name))];

const fenced = (text, info = "") => {
  const mark = "`".repeat(Math.max(2, ...[...text.matchAll(/`+/g)].map((run) => run[0].length)) + 1);
  return `${mark}${info}\n${text.replace(/\n$/, "")}\n${mark}\n`;
};
/** A neutral place outside the run folder for the selector: the server shows the model the path of its folder. One per run folder, so that a resume names the same folder. */
const selectorRoot = (runDir) => join(realpathSync(tmpdir()), `hl-${sha256(runDir).slice(0, 12)}`, "work");

/** One edit for each file that a candidate changed against the harness it started from: `{ id, candidate, component, diff }`. A proposal that was thrown away has none. */
function identifyEdits(names, base, proposals) {
  const edits = [];
  for (const name of names) {
    if (proposals[name].thrown) continue;
    const [before, after] = [new Map(base.map((file) => [file.path, file])), new Map(proposals[name].surface.map((file) => [file.path, file]))];
    for (const path of [...new Set([...before.keys(), ...after.keys()])].sort()) {
      const [x, y] = [before.get(path), after.get(path)];
      if (x && y && x.mode === y.mode && x.bytes.equals(y.bytes)) continue;
      edits.push({ id: `e${edits.length + 1}`, candidate: name, component: path, diff: harnessDiff([x].filter(Boolean), [y].filter(Boolean)) });
    }
  }
  return edits;
}
/** The lines that a surface holds and neither the baseline nor the task has, long enough to be told from their words: what would identify a harness if an answer repeated it. */
function addedLines(surface, baseline, task) {
  const known = new Set([...baseline.flatMap(({ bytes }) => bytes.toString("utf8").split("\n")), ...task.split("\n")].map((line) => line.trim()));
  return surface.flatMap(({ bytes }) => bytes.toString("utf8").split("\n").map((line) => line.trim()).filter((line) => line.length >= MARKER_MIN && !known.has(line)));
}

function selectionNote(decision) {
  const dropped = decision.dropped.length ? `\nNot eligible: ${decision.dropped.map((entry) => `${entry.label} (${entry.reason})`).join("; ")}.` : "";
  if (decision.noWinner) return `There was no selection: no final was eligible (${decision.error}). Nothing was adopted.${dropped}\n`;
  if (decision.status === "unopposed") return `Only ${decision.chosenLabel} was eligible, so no selector ran: it was submitted unopposed, not selected by a model.${dropped}\n`;
  if (decision.fallback) return `The selection gave no usable choice (${decision.error}); ${decision.chosenLabel}, the first eligible final in sorted order, was kept as a fallback. This is not a judgement of quality.${dropped}\n`;
  return `${decision.chosenLabel} was submitted. A selector that saw only the anonymous deliverables chose it.\nIts reason: ${decision.why}${dropped}\n`;
}

// ---- the run ----

function execute(ledger, route, { env, write }) {
  const { k, domain, executor, improver, selector } = ledger.settings;
  const task = readFileSync(ledger.paths.task, "utf8");
  const library = readFileSync(ledger.paths.library, "utf8");
  const libraryText = library.trim() ? library : `(no lesson has been recorded for the "${domain}" domain yet)\n`;
  const base = readSurface(ledger.paths.baseline);
  const at = (name) => join(ledger.dir, "stages", name);
  const go = (spec) => ledger.runStage(route, { agent: "build", timeoutMs: STAGE_TIMEOUT_MS, ...spec });
  const history = (name) => readFileSync(ledger.output(name).trajectory, "utf8");

  const deliverableOf = (name) => {
    const file = join(ledger.paths.outputs, `${name}.deliverable.diff`);
    if (existsSync(file)) return readFileSync(file, "utf8");
    const diff = deliverable(ledger.paths.baseline, at(name));
    writeAtomic(file, diff);
    return diff;
  };
  const rollout = (name, surface) => {
    const out = go({
      name,
      role: "rollout",
      model: executor,
      title: name,
      directory: at(name),
      permissions: rolloutRules(surface),
      prompt: task,
      prepare: () => {
        rmSync(at(name), { recursive: true, force: true });
        writeSandbox(ledger.paths.baseline, surface, at(name));
      },
    });
    return { ...out, deliverable: deliverableOf(name) };
  };
  const improverStage = (name, prompt, files) =>
    go({
      name,
      role: "improver",
      model: improver,
      title: name,
      directory: at(name),
      permissions: IMPROVER_RULES,
      prompt,
      prepare: () => {
        rmSync(at(name), { recursive: true, force: true });
        writeRoot(at(name), files());
        writeSurface(join(at(name), PATHS.harness), base);
      },
    });
  /** The harness that an improver left in its copy; a session that did not succeed, or a copy that is refused (a file outside the surface, a link, over the caps), is thrown away and the current harness stands. */
  const proposalOf = (name) => {
    const out = ledger.output(name);
    if (out.outcome !== "succeeded") return { surface: base, thrown: `the session ended ${out.outcome}` };
    try {
      return { surface: readEdited(join(at(name), PATHS.harness), base) };
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      return { surface: base, thrown: error.message };
    }
  };

  // reference rollouts, then the proposers, then a rollout of each candidate
  for (const i of range(k)) rollout(`base${i}`, base);
  const baseEvidence = () => Object.fromEntries(range(k).map((i) => [PATHS.base(i), history(`base${i}`)]));
  const names = range(k).flatMap((i) => [`inv${i}`, `dom${i}`]);
  for (const name of names) improverStage(name, proposerPrompt(name.slice(0, 3), { domain, k, index: Number(name.slice(3)) }), () => ({ [PATHS.task]: task, [PATHS.library]: libraryText, ...baseEvidence() }));
  const proposals = Object.fromEntries(names.map((name) => [name, proposalOf(name)]));
  const diffOf = ({ surface, thrown }) => (thrown ? `# proposal thrown away: ${thrown}\n# this candidate ran under the current harness\n` : harnessDiff(base, surface));
  for (const name of names) rollout(`cand-${name}`, proposals[name].surface);

  // the composers all see the same evidence; a rollout of each final
  const candidateEvidence = () => Object.fromEntries(names.flatMap((name) => [[`${PATHS.candidate(name)}/harness.diff`, diffOf(proposals[name])], [`${PATHS.candidate(name)}/trajectory.md`, history(`cand-${name}`)]]));
  for (const i of range(k)) improverStage(`agg${i}`, composerPrompt({ domain, k, index: i }), () => ({ [PATHS.task]: task, [PATHS.library]: libraryText, ...baseEvidence(), ...candidateEvidence() }));
  const finals = range(k).map((i) => {
    const composed = proposalOf(`agg${i}`);
    return { label: `final${i}`, composer: `agg${i}`, composed, out: rollout(`final${i}`, composed.surface) };
  });

  // the selection: the selector sees the anonymous deliverables only, and is skipped (with its reason) when there are not two to choose between
  const entries = finals.map(({ label: name, out }) => ({ label: name, outcome: out.outcome, deliverable: out.deliverable, text: out.text }));
  const taskId = sha256(task).slice(0, 16);
  const stageNames = [...range(k).flatMap((i) => [`base${i}`, `agg${i}`, `final${i}`]), ...names, ...names.map((name) => `cand-${name}`)];
  const identities = [ledger.dir, ...stageNames, ...stageNames.map(at)];
  const markers = [...new Set([...names.map((name) => proposals[name].surface), ...finals.map(({ composed }) => composed.surface)].flatMap((surface) => addedLines(surface, base, task)))];
  // pack looks for a marker in the raw evidence too (it once did so after redacting the stage names, which can take a marker apart: "... written by agg1"); the loop keeps its own look before it packs
  const { pool, dropped } = eligible(entries);
  const leaking = pool.length > 1 ? pool.find((entry) => markers.some((marker) => `${entry.text}\n${entry.deliverable}`.includes(marker))) : undefined;
  let packed;
  let failure = leaking && `the evidence of ${leaking.label} holds an identifying marker: it is not sent to the selector`;
  if (!failure) {
    try {
      packed = pack({ task, finals: entries, taskId, k, identities, markers });
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      failure = error.message;
    }
  }
  if (failure) packed = { status: "contested", winner: null, noncompetitive: false, dropped, redactions: 0, idMap: assignIds(pool.map((entry) => entry.label), { taskId, k, mode: "agg" }) };
  let reply;
  if (packed.status !== "contested") ledger.skip("selector", "selector", packed.status === "unopposed" ? "one eligible final: unopposed, not selected by a model" : "no eligible final: no winner");
  else if (failure) ledger.skip("selector", "selector", `${failure}; the sorted fallback applies`);
  else {
    // removed once the selector is done, not when it is blocked: its session may still be reading, and a run that is started again waits for it in the same folder
    const root = selectorRoot(ledger.dir);
    const out = go({
      name: "selector",
      role: "selector",
      model: selector,
      title: packed.title,
      directory: root,
      permissions: READ_ONLY,
      prompt: packed.prompt,
      prepare: () => {
        rmSync(dirname(root), { recursive: true, force: true });
        writeRoot(root, packed.files);
      },
    });
    rmSync(dirname(root), { recursive: true, force: true });
    if (out.outcome === "succeeded") reply = out.text;
    else failure = `the selector's session ended ${out.outcome}`;
  }
  const decision = decide(packed, reply, { failure });
  const chosen = decision.chosenLabel ? finals.find((entry) => entry.label === decision.chosenLabel) : null;
  const chosenDir = join(ledger.dir, "chosen");
  rmSync(chosenDir, { recursive: true, force: true });
  let chosenDigest = null;
  if (chosen) {
    writeSurface(chosenDir, chosen.composed.surface);
    chosenDigest = digest(chosenDir);
  }
  const selection = { runId: ledger.runId, taskId, k, mode: "agg", ...decision, finals: entries.map((entry) => ({ label: entry.label, outcome: entry.outcome, eligible: !decision.dropped.some((drop) => drop.label === entry.label) })), chosenStage: chosen?.composer ?? null, chosenDigest };
  writeAtomic(join(ledger.dir, "selection.json"), `${JSON.stringify(selection, null, 2)}\n`);

  // the reflector reads every identified edit with the evidence that goes with it, and the selection outcome or its absence
  const edits = identifyEdits(names, base, proposals);
  let reflection = { skipped: "nothing for the reflector to judge" };
  if (!edits.length) ledger.skip("reflector", "reflector", "no edit was proposed: there is nothing to record");
  else {
    const out = go({
      name: "reflector",
      role: "reflector",
      model: improver,
      title: "reflector",
      directory: at("reflector"),
      permissions: READ_ONLY,
      prompt: reflectorPrompt({ domain, k }),
      prepare: () => {
        rmSync(at("reflector"), { recursive: true, force: true });
        writeRoot(at("reflector"), {
          [PATHS.task]: task,
          [PATHS.library]: libraryText,
          ...baseEvidence(),
          ...candidateEvidence(),
          ...Object.fromEntries(finals.flatMap(({ label: name, composed, out: final }) => [[`${PATHS.final(name)}/harness.diff`, diffOf(composed)], [`${PATHS.final(name)}/trajectory.md`, history(name)], [`${PATHS.final(name)}/deliverable.diff`, final.deliverable]])),
          [PATHS.edits]: `# Identified edits\n\n${edits.map((edit) => `## ${edit.id}\n\ncandidate: ${edit.candidate}\ncomponent: ${edit.component}\n\n${fenced(edit.diff, "diff")}`).join("\n")}`,
          [PATHS.selection]: selectionNote(decision),
        });
      },
    });
    if (out.outcome !== "succeeded") reflection = { invalid: `the reflector's session ended ${out.outcome}` };
    else {
      try {
        reflection = { result: record(domain, ledger.runId, out.text, { env, editIds: edits.map((edit) => edit.id) }) };
      } catch (error) {
        if (!(error instanceof Refused)) throw error;
        reflection = { invalid: error.message };
      }
    }
  }

  writeAtomic(join(ledger.dir, "report.md"), reportOf({ ledger, base, finals, decision, chosen, proposals, names, edits, reflection }));
  ledger.assertIdentity();
  const counts = ledger.counts();
  write(`run ${ledger.runId}: finished\n`);
  write(`sessions admitted ${counts.sessions} of at most ${ledger.budget.sessions} (calculated maximum at k=${k})\n`);
  write(`selection: ${decision.noWinner ? "no winner" : `${decision.fallback ? "fallback" : decision.status} ${decision.chosenLabel}`}\n`);
  write(`reflection: ${reflection.invalid ? `invalid: ${reflection.invalid}` : reflection.skipped ? `skipped: ${reflection.skipped}` : reflection.result.written || reflection.result.duplicate ? `lesson recorded: ${reflection.result.path}` : "no lesson"}\n`);
  write(`report: ${join(ledger.dir, "report.md")}\n`);
  if (reflection.invalid) {
    console.error(`the reflection is invalid (${reflection.invalid}): no verdict and no lesson was recorded`);
    return 3;
  }
  return 0;
}

// ---- the report ----

const cell = (value) => String(value).replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();

function reportOf({ ledger, base, decision, chosen, proposals, finals, names, edits, reflection }) {
  const { k, domain, executor, improver, selector, workspace } = ledger.settings;
  const budget = ledger.budget;
  const used = ledger.counts();
  const task = readFileSync(ledger.paths.task);
  const thrown = [...names.filter((name) => proposals[name].thrown).map((name) => [name, proposals[name].thrown]), ...finals.filter(({ composed }) => composed.thrown).map(({ composer, composed }) => [composer, composed.thrown])];
  const result = decision.noWinner
    ? `No winner: ${decision.error}. apply refuses this run.`
    : decision.status === "unopposed"
      ? `Unopposed: ${decision.chosenLabel} was the only eligible final, so no selector ran and no model selected it.`
      : decision.fallback
        ? `Fallback: ${decision.chosenLabel} is the first eligible final in sorted order, kept because the selection gave no usable choice (${decision.error}). This is not a judgement of quality.`
        : `Selected: ${decision.chosenLabel}. A selector that saw only the anonymous deliverables chose ${decision.chosenId} of ${decision.nCandidates}.\n\nReason given by the selector: ${decision.why || "(none)"}`;
  const rows = ledger.stages.map((stage) => {
    if (stage.state === "skipped") return `| ${stage.name} | ${stage.role} | skipped: ${cell(stage.reason)} | – | – | – |`;
    const { usage } = ledger.output(stage.name);
    return `| ${stage.name} | ${stage.role} | ${stage.outcome} | ${usage ? usage.cost : "unavailable"} | ${usage ? usage.tokens.input : "unavailable"} | ${usage ? usage.tokens.output : "unavailable"} |`;
  });
  const reported = ledger.stages.filter((stage) => stage.state !== "skipped").map((stage) => ledger.output(stage.name).usage).filter(Boolean);
  const total = reported.length ? `total cost ${+reported.reduce((sum, usage) => sum + usage.cost, 0).toFixed(6)}${reported.length < used.sessions ? ` (${used.sessions - reported.length} of ${used.sessions} stages report none)` : ""}` : "total cost unavailable";
  const verdicts = reflection.result?.rows ?? [];
  const lesson = reflection.invalid
    ? `Reflection: invalid (${reflection.invalid}). No verdict and no lesson was recorded.`
    : reflection.skipped
      ? `No edit was identified: ${reflection.skipped}.`
      : reflection.result.written || reflection.result.duplicate
        ? `Lesson recorded: ${reflection.result.path}`
        : "No lesson was recorded: the reflection found no transferable lesson, and the verdicts above are all it leaves.";
  return `${[
    `# Harness loop report: ${ledger.runId}`,
    "",
    `- domain: ${domain}`,
    `- k: ${k}`,
    `- executor: ${executor}`,
    `- improver: ${improver}`,
    `- selector: ${selector}`,
    `- workspace: ${workspace} (read, never written by the run)`,
    `- task: ${task.length} bytes, frozen with the run`,
    "",
    "## Result",
    "",
    result,
    ...(decision.dropped.length ? ["", `Not eligible: ${decision.dropped.map((entry) => `${entry.label} (${entry.reason})`).join("; ")}.`] : []),
    ...(thrown.length ? ["", "Proposals thrown away (the current harness stood in for them):", ...thrown.map(([name, why]) => `- ${name}: proposal thrown away: ${why}`)] : []),
    "",
    "## The chosen harness against the workspace",
    "",
    chosen ? (harnessDiff(base, chosen.composed.surface) ? fenced(harnessDiff(base, chosen.composed.surface), "diff") : "No change: the chosen harness is the current harness.") : "None: there is no winner.",
    "",
    "## What each edit did",
    "",
    ...(edits.length
      ? [
          "| edit | candidate | component | verdict | observed |",
          "|---|---|---|---|---|",
          ...edits.map((edit) => {
            const row = verdicts.find((entry) => entry.edit === edit.id);
            return `| ${edit.id} | ${edit.candidate} | ${cell(edit.component)} | ${row ? row.verdict : "none recorded"} | ${row ? cell(row.observed ?? "") : ""} |`;
          }),
        ]
      : ["No edit was identified."]),
    "",
    lesson,
    "",
    "## Sessions",
    "",
    `Calculated maximum at k=${k}: rollouts ${budget.rollouts}, improver ${budget.improver}, selector ${budget.selector}, reflector ${budget.reflector}, sessions ${budget.sessions} (calculated).`,
    `Admitted: rollouts ${used.rollouts}, improver ${used.improver}, selector ${used.selector}, reflector ${used.reflector}, sessions ${used.sessions}.`,
    "Counted here: sessions, and what each session reported (cost and tokens). Not counted: the polls of the server while a session ran (their number varies with how long it took) and the requests OpenCode made to the providers inside each session.",
    "",
    "| stage | role | outcome | cost | input tokens | output tokens |",
    "|---|---|---|---|---|---|",
    ...rows,
    "",
    `${total}. Cost and tokens are what each session reported; unavailable is not a zero.`,
  ].join("\n")}\n`;
}

// ---- status ----

function status(options, write) {
  const dir = canonical(options["run-dir"]);
  const json = Ledger.read(dir);
  const view = new Ledger({ k: json.k, stages: json.stages });
  const blocked = json.stages.find((stage) => stage.blocked);
  let finished = existsSync(join(dir, "report.md"));
  try {
    view.assertIdentity();
  } catch {
    finished = false;
  }
  let lock = "";
  try {
    const held = JSON.parse(readFileSync(join(dir, "ledger.lock"), "utf8"));
    let running;
    try {
      process.kill(held.pid, 0);
      running = true;
    } catch (error) {
      running = error.code === "EPERM";
    }
    lock = `lock: process ${held.pid} on ${held.host}, ${held.host !== hostname() ? "which cannot be checked from here" : running ? "running" : "no longer running (the next run takes the lock over)"}`;
  } catch {
    // no lock, or one that cannot be read: status says nothing about it
  }
  let selection = "";
  try {
    const chosen = JSON.parse(readFileSync(join(dir, "selection.json"), "utf8"));
    selection = `selection: ${chosen.noWinner ? "no winner" : `${chosen.fallback ? "fallback" : chosen.status} ${chosen.chosenLabel}`}`;
  } catch {
    // the run has not selected yet
  }
  const count = (state) => json.stages.filter((stage) => stage.state === state).length;
  const lines = [
    `run: ${json.runId}`,
    `state: ${blocked ? "blocked" : finished ? "finished" : "incomplete"}`,
    `k: ${json.k}   domain: ${json.settings.domain}`,
    `server: ${json.settings.server}`,
    `stages: ${view.counts().sessions} admitted of at most ${view.budget.sessions} (done ${count("done")}, skipped ${count("skipped")})`,
    ...json.stages.map((stage) => `  ${stage.name} ${stage.role} ${stage.state === "skipped" ? `skipped (${stage.reason})` : `${stage.state}${stage.outcome ? ` ${stage.outcome}` : ""}`}`),
    ...(blocked ? [`blocked: stage ${blocked.name} (${blocked.state}): ${blocked.blocked}`] : []),
    ...(selection ? [selection] : []),
    ...(lock ? [lock] : []),
  ];
  write(`${lines.join("\n")}\n`);
  return 0;
}

// ---- run and apply ----

/** The real path of `path` whether or not it exists yet (its nearest existing ancestor's real path and the rest), so that every spelling of a run folder names the same stage folders. */
function canonical(path) {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch {
    return join(canonical(dirname(absolute)), basename(absolute));
  }
}
const dataRoot = (env) => join(env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode", "apana", "harness-loop");
function defaultRunDir(env, taskFile) {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "").replace("T", "-");
  const slug = basename(taskFile).replace(/\.[^.]*$/, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "task";
  return join(dataRoot(env), "runs", `${stamp}-${slug}`);
}

function run(options, { env, write }) {
  if (!options.go) refuse("run spends model budget: read the estimate (estimate --k <n>), then run it with --go once the owner has said go. Nothing was started.");
  const program = env.APANA_OPENCODE || "opencode";
  const explicit = options["run-dir"] === undefined ? undefined : canonical(options["run-dir"]);
  const resuming = explicit !== undefined && existsSync(join(explicit, "ledger.json"));
  if (!resuming) need(options, "workspace", "task", "executor", "improver", "selector");
  for (const role of ["executor", "improver", "selector"]) if (options[role] !== undefined) checkRef(options[role], role);
  const k = options.k === undefined ? undefined : parseK(options.k);
  const server = resolveServer({ program, server: options.server });
  const route = { program, server };
  let ledger;
  try {
    if (resuming) ledger = Ledger.resume(explicit, { k, domain: options.domain, executor: options.executor, improver: options.improver, selector: options.selector, keep: options.keep ? true : undefined, server, workspace: options.workspace });
    else {
      const runDir = explicit ?? defaultRunDir(env, options.task);
      checkName(basename(runDir), "run folder name");
      const task = readTask(options.task);
      readSurface(options.workspace);
      const domain = options.domain ?? "general";
      const library = readForProposer(domain, { maxChars: LIBRARY_CHARS, env });
      checkHost(route);
      ledger = Ledger.start(runDir, { task, workspace: options.workspace, library, settings: { k: k ?? DEFAULT_K, domain, executor: options.executor, improver: options.improver, selector: options.selector, keep: Boolean(options.keep), server } });
    }
    if (resuming) checkHost(route);
    try {
      return execute(ledger, route, { env, write });
    } catch (error) {
      if (error instanceof Refused) throw new Refused(`${error.message}\nthe run stopped here: run it again to resume (loop.mjs status --run-dir ${ledger.dir} shows where it is)`);
      throw error;
    }
  } finally {
    ledger?.release();
  }
}

function applyCommand(options, write) {
  need(options, "run-dir", "workspace");
  const dir = canonical(options["run-dir"]);
  if (!options.write) {
    write(preview(dir, options.workspace).text);
    return 0;
  }
  const result = install(dir, options.workspace);
  const lines = result.note
    ? [result.note]
    : [
        `applied ${result.completed.length} change(s) to ${resolve(options.workspace)}:`,
        ...result.completed.map(label),
        `backups: ${result.backupDir}`,
        ...result.backups.map((file) => `  ${file}`),
        "the files that were replaced or removed are in the backup folder, outside the harness surface; nothing was restored over anything",
      ];
  write(`${lines.join("\n")}\n`);
  return 0;
}

export function main(argv, { env = process.env, write = (text) => process.stdout.write(text) } = {}) {
  const { command, options } = parse(argv);
  if (command === "estimate") return estimate(options, write);
  if (command === "run") return run(options, { env, write });
  if (command === "status") {
    need(options, "run-dir");
    return status(options, write);
  }
  return applyCommand(options, write);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    if (!(error instanceof Refused) && !error.usage) throw error;
    console.error(error.message);
    process.exitCode = error.usage ? 2 : 3;
  }
}
