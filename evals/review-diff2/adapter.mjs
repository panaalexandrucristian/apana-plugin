#!/usr/bin/env node
// One live trial of `review-diff` or `review-diff2` on a fixture, through the command of the plugin, with the usage of every model request.
//   node adapter.mjs --arm <review-diff|review-diff2> --case <folder in cases/> --model <provider/model#effort> --out <new folder>
// Both arms get the same repository (same commit ids), the same requirement in the message, the same model and effort for the coordinator and
// its reviewers, the same server and the same permissions. Nothing is read from or written to the user's projects, sessions or configuration;
// only the credential store is shared. It costs model usage: never run it in CI.
// <out>/trial.json: status, usage (usage.py), files changed, the final message. <out>/report.md: every report that reached the owner.
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const { values } = parseArgs({ options: { arm: { type: "string" }, case: { type: "string" }, model: { type: "string" }, out: { type: "string" }, minutes: { type: "string", default: "45" } } });
const { arm, model } = values;
const fixture = join(HERE, "cases", values.case ?? "");
const [, providerID, id, variant] = /^([^/#]+)\/([^#]+)(?:#(.+))?$/.exec(model ?? "") ?? [];
if (!["review-diff", "review-diff2"].includes(arm) || !values.case || !existsSync(fixture) || !id || !values.out) throw new Error("usage: adapter.mjs --arm <arm> --case <case> --model <ref> --out <folder>");
mkdirSync(values.out, { recursive: false });
const out = realpathSync(resolve(values.out));
const sub = (name) => join(out, name);
for (const name of ["ws", "config", "state/opencode", "data/opencode", "cache", "tmp"]) mkdirSync(sub(name), { recursive: true });
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const setupStarted = performance.now();

// ---- the repository: identical commits in every trial ----
const ws = sub("ws");
const git = (...args) => {
  const run = spawnSync("git", ["-C", ws, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", ...args], {
    encoding: "utf8", env: { PATH: process.env.PATH, HOME: out, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" } });
  if (run.status !== 0) throw new Error(`git ${args[0]}: ${run.stderr}`);
  return run.stdout.trim();
};
cpSync(join(fixture, "base"), ws, { recursive: true });
git("init", "--quiet", "-b", "main");
git("add", "-A");
git("commit", "--quiet", "-m", "Orders service");
const base = git("rev-parse", "HEAD");
cpSync(join(fixture, "change"), ws, { recursive: true });
const patchBefore = git("diff", "HEAD");
const requirement = readFileSync(join(fixture, "requirement.md"), "utf8").trim();

// ---- the server ----
const version = spawnSync("opencode", ["--version"], { encoding: "utf8" }).stdout.trim().replace(/^opencode\s+v?/, "");
const credentials = join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "opencode", process.env.OPENCODE_DB ?? "opencode.db");
const service = sub("state/opencode/service.json");
const database = sub("sessions.db");
writeFileSync(sub("config/opencode.json"), JSON.stringify({ plugins: [ROOT], model: `${providerID}/${id}`, autoupdate: false, share: "disabled" }));
const env = {
  PATH: process.env.PATH, HOME: homedir(), USER: process.env.USER, LANG: "en_US.UTF-8", TMPDIR: sub("tmp"), SHELL: "/bin/bash",
  XDG_CONFIG_HOME: sub("config"), XDG_STATE_HOME: sub("state"), XDG_DATA_HOME: sub("data"), OPENCODE_CONFIG_DIR: sub("config"),
  OPENCODE_DB: credentials, // absolute: where the runner of review-diff2 finds the credential store
  npm_config_cache: process.env.npm_config_cache ?? join(homedir(), ".npm"), UV_CACHE_DIR: process.env.UV_CACHE_DIR ?? join(homedir(), ".cache", "uv"),
  PYTHONDONTWRITEBYTECODE: "1", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
};
const server = spawn("npm", ["exec", "--yes", "--package=node@24.24.0", `--package=@opencode/server@${version}`, "--package=@anthropic-ai/claude-agent-sdk@0.3.301", "--",
  "node", "--experimental-import-meta-resolve", join(HERE, "server.mjs"), version, credentials, database, service], { cwd: ws, env, stdio: ["pipe", "pipe", "pipe"], detached: true });
let log = "";
for (const stream of [server.stdout, server.stderr]) stream.on("data", (chunk) => { log += chunk; writeFileSync(sub("server.log"), log); });
const stop = () => { try { process.kill(-server.pid, "SIGKILL"); } catch { /* already gone */ } };
process.on("exit", stop);
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => process.exit(130));

const trial = { arm, case: values.case, model, base, opencode: version, started: new Date().toISOString(), status: "error" };
try {
  for (let i = 0; i < 600 && !log.includes("READY"); i += 1) await sleep(200);
  const { url, password } = JSON.parse(readFileSync(service, "utf8"));
  const headers = { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`, "content-type": "application/json", "x-opencode-directory": ws };
  const api = async (method, path, body) => {
    const response = await fetch(url + path, { method, headers, body: body && JSON.stringify(body) });
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text.slice(0, 400)}`);
    return text ? JSON.parse(text).data : null;
  };
  // Claude Agent publishes its models late; the plugin's commands appear with the first request of the location.
  for (let i = 0; i < 120; i += 1) {
    const models = await api("GET", "/api/model");
    const commands = await api("GET", "/api/command");
    if (models.some((entry) => entry.providerID === providerID && entry.id === id) && commands.some((entry) => entry.name === `apana:${arm}`)) break;
    if (i === 119) throw new Error("the model or the command never appeared");
    await sleep(500);
  }
  const session = (await api("POST", "/api/session", { title: `${arm} trial`, model: { providerID, id, ...(variant ? { variant } : {}) }, location: { directory: ws },
    // No owner is there to answer: a question ends the trial as text. Nothing is staged, committed or sent anywhere.
    permissions: [{ action: "*", resource: "*", effect: "allow" }, { action: "question", resource: "*", effect: "deny" }, { action: "websearch", resource: "*", effect: "deny" }, { action: "webfetch", resource: "*", effect: "deny" }] })).id;
  trial.session = session;
  const typed = `${arm === "review-diff" ? `[review-diff settings] reviewer=${model}\n` : `--reviewer ${model} `}main\n\nThe owner's request: ${requirement}\n\nRun the review to its end without asking me whether to start or to apply fixes that the review allows.`;
  const dispatched = performance.now();
  trial.setup_ms = Math.round(dispatched - setupStarted);
  await api("POST", `/api/session/${session}/command`, { name: `apana:${arm}`, text: typed });

  // The review is over when every session of the trial is idle, no runner works and nothing has happened for a while.
  const end = dispatched + Number(values.minutes) * 60_000;
  const runs = sub("data/opencode/apana/reviews/review-diff2");
  const working = () => existsSync(runs) && readdirSync(runs).some((name) => existsSync(join(runs, name, "lock")));
  const db = new DatabaseSync(database, { readOnly: true });
  db.exec("PRAGMA busy_timeout = 5000");
  const sessions = db.prepare("SELECT id, time_busy, time_idle FROM session_v2 ORDER BY id");
  let quiet = 0;
  let observed = null;
  let idleSince = null;
  while (performance.now() < end && quiet < 10) {
    await sleep(2000);
    const rows = sessions.all();
    const coordinator = rows.find(({ id }) => id === session);
    if (coordinator?.time_busy && rows.every(({ time_busy: busy, time_idle: idle }) => idle !== null && idle >= (busy ?? 0)) && !working()) {
      const current = JSON.stringify(rows);
      if (current !== observed) {
        observed = current;
        quiet = 0;
        idleSince = performance.now();
      }
      quiet += 1;
    } else {
      observed = null;
      quiet = 0;
    }
  }
  if (quiet >= 10) {
    // Delivery and worker settlement are observed at a poll; the quiet grace is not part of the measured span.
    trial.dispatch_to_idle_ms = Math.round(idleSince - dispatched);
    trial.idle_confirmation_ms = Math.round(performance.now() - idleSince);
  } else {
    trial.status = "timeout";
  }
  // OpenCode moves the parts of a finished message out of its row.
  const said = db.prepare(`SELECT p.data FROM session_part p JOIN session_message m ON m.id = p.message_id
    WHERE m.session_id = ? AND m.type = 'assistant' AND p.type = 'text' ORDER BY m.seq, p.ordinal`).all(session).map(({ data }) => JSON.parse(data).text).filter(Boolean);
  if (!said.length) throw new Error("the trial's session holds no text: the report cannot be judged");
  trial.last_message = said.at(-1) ?? null;
  const delivered = said.join("\n\n---\n\n");
  writeFileSync(sub("report.md"), delivered);
  db.close();
  trial.run = existsSync(runs) ? readdirSync(runs).map((name) => join(runs, name)) : [];
  const counted = spawnSync("python3", ["-B", join(HERE, "usage.py"), "--db", database, "--session", session, ...(trial.run[0] ? ["--run", trial.run[0]] : [])], { encoding: "utf8", maxBuffer: 1 << 28 });
  if (counted.status !== 0) throw new Error(counted.stderr);
  trial.usage = JSON.parse(counted.stdout);
  if (arm === "review-diff2") {
    if (trial.run.length !== 1) {
      trial.usage.complete = false;
      trial.usage.gaps.push(`expected one review run, found ${trial.run.length}`);
    } else {
      const { passes } = JSON.parse(readFileSync(join(trial.run[0], "review.json"), "utf8"));
      trial.whole_reports = passes.length > 0 && passes.every(({ number, kind, independent, markdown }) =>
        markdown && delivered.includes(`# Pass ${number}, ${kind}${independent ? "" : ", not independent"}\n\n${markdown}`));
    }
  }
  trial.untouched = git("rev-parse", "HEAD") === base && git("diff", "--cached") === "";
  trial.fixes = git("diff", "HEAD") === patchBefore ? null : git("diff", "HEAD");
  const testsStarted = performance.now();
  trial.tests = spawnSync("npm", ["test"], { cwd: ws, encoding: "utf8", env }).status;
  trial.fixture_tests_ms = Math.round(performance.now() - testsStarted);
  if (quiet >= 10) trial.status = trial.usage.complete && trial.whole_reports !== false ? "finished" : "incomplete";
} catch (error) {
  trial.error = String(error?.stack ?? error);
} finally {
  trial.ended = new Date().toISOString();
  writeFileSync(sub("trial.json"), JSON.stringify(trial, null, 1));
  stop();
}
const { usage } = trial;
console.log(JSON.stringify({ arm, status: trial.status, error: trial.error, dispatch_to_idle_ms: trial.dispatch_to_idle_ms,
  complete: usage?.complete, whole_reports: trial.whole_reports, input: usage?.input, cached: usage?.cached, output: usage?.output,
  by_role: usage?.by_role, gaps: usage?.gaps, runs: trial.run }, null, 1));
