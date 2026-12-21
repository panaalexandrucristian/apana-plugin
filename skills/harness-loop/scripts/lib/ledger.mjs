// The ledger of harness-loop: what a run may spend, what it has frozen, who writes it, and how each stage goes from a reservation to a saved output without a paid prompt
// ever being sent twice. The budget is upstream's: 4k rollouts, 3k improver sessions (ledger.py:28,33), one selector (none at k=1, where a lone final is unopposed) and one reflector.
// A run folder holds ledger.json (written through a temporary file and a rename), ledger.lock (one writer; the lock of a process that is confirmed dead can be taken over by exactly one
// other), frozen/ (the task bytes, the library input and the baseline, as they were when the run started: a resume uses these, never the workspace as it is by then) and outputs/
// (per stage: the trajectory and a JSON file bound to the stage, session and prompt ids). A stage goes reserved (ids and spec saved before anything is sent) -> created (the root session
// is on the server) -> prompting (saved before the prompt POST) -> saved (the trajectory, usage and outputs are on disk) -> done (the session is removed, unless the run keeps them). After a
// crash a stage that is prompting is only read back from the server: a prompt that is there is waited for, one that is not there is NOT sent again (its admission is uncertain), as
// review-wave.mjs does. A refusal is a `Refused`; `uncertain` is true when the server may have acted on the call that failed.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { basename, join } from "node:path";
import { parseModel, readSession, Refused } from "../../../review-diff/scripts/start-reviewer.mjs";
import { checkName } from "./library.mjs";
import { createRoot, finalText, messages, prompt, remove, trajectory, usage, waitIdle, within } from "./oc.mjs";
import { digest, snapshot } from "./tree.mjs";

const refuse = (message, uncertain) => {
  throw Object.assign(new Refused(message), uncertain === undefined ? {} : { uncertain });
};
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const KEYS = { rollout: "rollouts", improver: "improver", selector: "selector", reflector: "reflector" };
const LABELS = { rollouts: "rollouts", improver: "improver sessions", selector: "selector session", reflector: "reflector session" };
const SETTING_KEYS = ["k", "domain", "executor", "improver", "selector", "keep", "server", "workspace"];
const LOCK = "ledger.lock";

/** What a run may spend at `k`: 4k rollouts, 3k improver sessions, one selector (none at k=1) and one reflector, and their sum. */
export function budgetOf(k) {
  if (!Number.isSafeInteger(k) || k < 1 || !Number.isSafeInteger(7 * k + 2)) refuse(`k must be a positive safe integer: ${String(k)}`);
  const budget = { rollouts: 4 * k, improver: 3 * k, selector: k >= 2 ? 1 : 0, reflector: 1 };
  return { ...budget, sessions: budget.rollouts + budget.improver + budget.selector + budget.reflector };
}

/** An id of the shape OpenCode accepts for a preallocated session or message: the time in hex, then 14 random letters and digits (review-wave.mjs `newId`). */
function newId(prefix) {
  const alphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  return `${prefix}_${Date.now().toString(16).padStart(12, "0")}${[...randomBytes(14)].map((byte) => alphabet[byte % alphabet.length]).join("")}`;
}
function writeAtomic(file, data) {
  const temporary = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(temporary, data);
  renameSync(temporary, file);
}
const modelOf = (ref, what) => {
  if (typeof ref !== "string") refuse(`${what} is not providerID/modelID[#variant]: ${String(ref)}`);
  try {
    return parseModel(ref);
  } catch {
    return refuse(`${what} is not providerID/modelID[#variant]: ${ref}`);
  }
};

/** The settings a run is frozen with, checked; `workspace` is added by `start`. */
function checkSettings(given) {
  const settings = given ?? {};
  budgetOf(settings.k);
  for (const key of ["executor", "improver", "selector"]) modelOf(settings[key], key);
  checkName(settings.domain, "domain");
  if (typeof settings.keep !== "boolean") refuse("keep is true or false");
  if (typeof settings.server !== "string" || !settings.server) refuse("server is the URL of the one server the run is bound to");
  return Object.fromEntries(["k", "domain", "executor", "improver", "selector", "keep", "server"].map((key) => [key, settings[key]]));
}
const realOrSame = (path) => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};
/** Refuses an invocation whose settings differ from the frozen ones; a setting that is not given is the frozen one. */
function checkGiven(frozen, given) {
  const changed = [];
  for (const [key, value] of Object.entries(given)) {
    if (!SETTING_KEYS.includes(key)) refuse(`unknown setting ${key}`);
    if (value !== undefined && value !== frozen[key] && !(key === "workspace" && realOrSame(value) === frozen.workspace)) changed.push(`${key} was ${JSON.stringify(frozen[key])}, now ${JSON.stringify(value)}`);
  }
  if (changed.length) refuse(`changed invocation settings: ${changed.join("; ")}; a run is resumed with the settings it was started with`);
}

// ---- the writer lock ----

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
};
/** The `{ pid, host, token }` in the lock file; null when there is none. */
function heldBy(file) {
  let held;
  try {
    held = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    return refuse(`${file} is not readable as a lock: remove it if no run is using this folder`);
  }
  if (!Number.isInteger(held?.pid) || typeof held.host !== "string" || typeof held.token !== "string") refuse(`${file} is not a lock: remove it if no run is using this folder`);
  return held;
}
/**
 * The writer lock of a run folder: a file that is made whole and then linked into place, so it exists with its owner or not at all. A lock of a process on this host that no longer
 * exists is taken over under a guard file that one process at a time can make; the guard's holder removes the lock only if it still is the dead one, and then everyone, the holder
 * included, makes the lock the same way, so at most one wins. A lock of another host cannot be shown dead and is refused. Returns the token of the lock that was made.
 */
function acquire(dir) {
  const lock = join(dir, LOCK);
  const mine = { pid: process.pid, host: hostname(), token: randomBytes(8).toString("hex") };
  const candidate = `${lock}.${mine.token}.tmp`;
  writeFileSync(candidate, JSON.stringify(mine));
  try {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        linkSync(candidate, lock);
        return mine.token;
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
      const held = heldBy(lock);
      if (!held) continue;
      if (held.host !== mine.host) refuse(`${dir} is held by a writer on another host (${held.host}, process ${held.pid}); it cannot be shown to be dead from here`);
      if (alive(held.pid)) refuse(`another writer (process ${held.pid}) holds ${dir}; run this after it ends`);
      const guard = `${lock}.recover`;
      try {
        writeFileSync(guard, String(process.pid), { flag: "wx" });
      } catch (error) {
        if (error.code === "EEXIST") refuse(`another process is taking over the lock of ${dir}; if none is running, remove ${guard}`);
        throw error;
      }
      try {
        if (heldBy(lock)?.token === held.token) unlinkSync(lock);
      } finally {
        rmSync(guard, { force: true });
      }
    }
    return refuse(`could not take the writer lock of ${dir}: it kept changing`);
  } finally {
    rmSync(candidate, { force: true });
  }
}

/** The session as the server holds it, or null when it answered that there is none. */
function sessionOf(route, id) {
  try {
    return readSession(route, id);
  } catch (error) {
    if (error instanceof Refused && error.uncertain === false && /\bHTTP 404\b/.test(error.message)) return null;
    throw error;
  }
}
function checkReceipt(receipt, record, model) {
  const other = (what) => refuse(`session ${record.sessionId} of stage ${record.name} is on the server with ${what}: it is not the session this stage reserved`);
  if (receipt?.id !== record.sessionId) other("another id");
  if (receipt.location?.directory !== undefined && receipt.location.directory !== record.directory) other(`another directory (${receipt.location.directory})`);
  if (receipt.agent !== undefined && receipt.agent !== record.agent) other(`another agent (${receipt.agent})`);
  const served = receipt.model;
  if (served && (served.providerID !== model.providerID || served.id !== model.id || !(model.variant ? served.variant === model.variant : served.variant == null || served.variant === "default"))) other("another model");
}

export class Ledger {
  #token;

  constructor({ k, dir, runId, settings, frozen, createdAt, stages = [] }) {
    this.budget = budgetOf(k);
    this.k = k;
    this.dir = dir;
    this.runId = runId;
    this.settings = settings;
    this.frozen = frozen;
    this.createdAt = createdAt;
    this.stages = stages;
    if (dir) this.paths = { dir, task: join(dir, "frozen", "task.md"), library: join(dir, "frozen", "library.md"), baseline: join(dir, "frozen", "baseline"), outputs: join(dir, "outputs") };
  }

  /** The ledger of a run folder as it is on disk, without its lock: what `status` reports. */
  static read(dir) {
    let json;
    try {
      json = JSON.parse(readFileSync(join(dir, "ledger.json"), "utf8"));
    } catch {
      return refuse(`no ledger in ${dir}`);
    }
    if (json?.version !== 1 || !Array.isArray(json.stages)) refuse(`${dir}/ledger.json is not a ledger this program reads`);
    return json;
  }

  /**
   * A new run in `dir`: freezes the task bytes, the library input, the baseline copy of the workspace and the settings, takes the writer lock and saves the ledger, all before anything
   * is sent. `settings` is { k, domain, executor, improver, selector, keep, server }; the workspace is recorded by its real path.
   */
  static start(dir, { task, workspace, library = "", settings }) {
    const frozenSettings = checkSettings(settings);
    if (existsSync(join(dir, "ledger.json"))) refuse(`${dir} already has a ledger: resume it`);
    let real;
    try {
      real = realpathSync(workspace);
    } catch {
      refuse(`${String(workspace)} is not a folder`);
    }
    const created = !existsSync(dir);
    mkdirSync(dir, { recursive: true });
    const token = acquire(dir);
    try {
      const frozen = join(dir, "frozen");
      rmSync(frozen, { recursive: true, force: true });
      mkdirSync(frozen);
      writeFileSync(join(frozen, "task.md"), task);
      writeFileSync(join(frozen, "library.md"), library);
      snapshot(real, join(frozen, "baseline"));
      const ledger = new Ledger({
        k: frozenSettings.k,
        dir,
        runId: basename(dir),
        settings: { ...frozenSettings, workspace: real },
        frozen: { task: { sha256: sha256(readFileSync(join(frozen, "task.md"))) }, library: { sha256: sha256(readFileSync(join(frozen, "library.md"))) }, baseline: { digest: digest(join(frozen, "baseline")) } },
        createdAt: new Date().toISOString(),
      });
      ledger.#token = token;
      ledger.save();
      return ledger;
    } catch (error) {
      rmSync(join(dir, LOCK), { force: true });
      if (created) rmSync(dir, { recursive: true, force: true });
      else rmSync(join(dir, "frozen"), { recursive: true, force: true });
      throw error;
    }
  }

  /**
   * An existing run with its writer lock. `given` holds the settings of this invocation, if any: one that differs from the frozen ones is refused, and so is a frozen input that is not
   * what it was when the run started. The frozen inputs are used from here on; the workspace and the library as they are now are not looked at.
   */
  static resume(dir, given = {}) {
    Ledger.read(dir);
    const token = acquire(dir);
    try {
      const json = Ledger.read(dir);
      checkGiven(json.settings, given);
      const ledger = new Ledger({ k: json.k, dir, runId: json.runId, settings: json.settings, frozen: json.frozen, createdAt: json.createdAt, stages: json.stages });
      const changed = [
        ["task", sha256(readFileSync(ledger.paths.task)) !== json.frozen.task.sha256],
        ["library", sha256(readFileSync(ledger.paths.library)) !== json.frozen.library.sha256],
        ["baseline", digest(ledger.paths.baseline) !== json.frozen.baseline.digest],
      ].find(([, differs]) => differs);
      if (changed) refuse(`the frozen ${changed[0]} changed since the run started: this run cannot be resumed`);
      ledger.#token = token;
      return ledger;
    } catch (error) {
      const held = heldBy(join(dir, LOCK));
      if (held?.token === token) rmSync(join(dir, LOCK), { force: true });
      throw error;
    }
  }

  /** Gives up the writer lock, if this ledger holds it. */
  release() {
    if (!this.#token) return;
    if (heldBy(join(this.dir, LOCK))?.token === this.#token) rmSync(join(this.dir, LOCK), { force: true });
    this.#token = undefined;
  }

  #assertWriter() {
    if (!this.dir) return;
    if (!this.#token || heldBy(join(this.dir, LOCK))?.token !== this.#token) refuse(`this process does not hold the writer lock of ${this.dir}`);
  }

  /** Writes ledger.json: a temporary file, then a rename, so a reader sees the old file or the new one. Nothing happens for a ledger without a folder. */
  save() {
    if (!this.dir) return;
    this.#assertWriter();
    const { runId, k, createdAt, settings, frozen, stages } = this;
    writeAtomic(join(this.dir, "ledger.json"), `${JSON.stringify({ version: 1, runId, k, createdAt, settings, frozen, stages }, null, 2)}\n`);
  }

  stage(name) {
    return this.stages.find((stage) => stage.name === name);
  }

  /** Sessions reserved so far, by role: a skipped stage is not one. */
  counts() {
    const counts = { rollouts: 0, improver: 0, selector: 0, reflector: 0, sessions: 0 };
    for (const { role, state } of this.stages) {
      if (state === "skipped") continue;
      counts[KEYS[role]] += 1;
      counts.sessions += 1;
    }
    return counts;
  }

  remaining() {
    const used = this.counts();
    return Object.fromEntries(Object.keys(used).map((key) => [key, this.budget[key] - used[key]]));
  }

  /** Takes one session of the budget for stage `name` and saves the reservation, with the ids the stage will use, before anything is sent. `extra` is kept in the record. */
  reserve(name, role, extra = {}) {
    const key = KEYS[role];
    if (!key) refuse(`unknown role ${JSON.stringify(role)}: rollout, improver, selector or reflector`);
    if (typeof name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name)) refuse(`invalid stage name ${JSON.stringify(name)}`);
    if (this.stage(name)) refuse(`stage ${name} is already in the ledger`);
    const used = this.counts();
    if (used.sessions + 1 > this.budget.sessions) refuse(`the run is allowed at most ${this.budget.sessions} sessions (k=${this.k})`);
    if (this.budget[key] === 0) refuse(`no ${LABELS[key]} at k=${this.k}: the lone final is unopposed`);
    if (used[key] + 1 > this.budget[key]) refuse(`the run is allowed at most ${this.budget[key]} ${LABELS[key]} (k=${this.k})`);
    const record = { name, role, state: "reserved", sessionId: newId("ses"), promptId: newId("msg"), ...extra };
    this.stages.push(record);
    this.save();
    return record;
  }

  /** Records that a selector or a reflector does not run, and why, so that it is not mistaken for work that is missing. Saying the same again is the same record. */
  skip(name, role, reason) {
    if (role !== "selector" && role !== "reflector") refuse(`only a selector or a reflector can be skipped, not ${String(role)}`);
    if (typeof reason !== "string" || !reason) refuse("a skipped stage needs a reason");
    const existing = this.stage(name);
    if (existing) {
      if (existing.state === "skipped" && existing.role === role && existing.reason === reason) return existing;
      refuse(`stage ${name} is already in the ledger`);
    }
    const record = { name, role, state: "skipped", reason };
    this.stages.push(record);
    this.save();
    return record;
  }

  /** Throws unless the run is finished and its counts are the ones upstream asserts (ledger.py:89): every stage done or skipped, 4k rollouts and 3k improver sessions done, the selector and the reflector each done or skipped once. */
  assertIdentity() {
    const open = this.stages.find((stage) => !["done", "skipped"].includes(stage.state));
    if (open) refuse(`the run is not finished: stage ${open.name} is ${open.state}`);
    const count = (role) => this.stages.filter((stage) => stage.role === role).length;
    for (const role of ["rollout", "improver"]) {
      const key = KEYS[role];
      if (count(role) !== this.budget[key]) refuse(`${LABELS[key]}: ${count(role)} of ${this.budget[key]}`);
    }
    for (const role of ["selector", "reflector"]) if (count(role) !== 1) refuse(`${role}: ${count(role)} of 1 (done or skipped)`);
  }

  /** The saved output of a stage that is saved or done, after checking that it is bound to this stage, session and prompt. */
  output(name) {
    const record = this.stage(name);
    if (!record || !["saved", "done"].includes(record.state)) refuse(`stage ${name} has no saved output`);
    let saved;
    let history;
    try {
      saved = JSON.parse(readFileSync(join(this.paths.outputs, `${name}.json`), "utf8"));
      history = readFileSync(join(this.paths.outputs, `${name}.trajectory.md`));
    } catch {
      return refuse(`the saved output of stage ${name} is missing or unreadable`);
    }
    if (saved.stage !== name || saved.sessionId !== record.sessionId || saved.promptId !== record.promptId || saved.trajectory !== `${name}.trajectory.md` || saved.trajectorySha256 !== sha256(history)) {
      refuse(`the saved output does not belong to stage ${name}: it names stage ${saved.stage}, session ${saved.sessionId}, prompt ${saved.promptId}`);
    }
    return { ...saved, trajectory: join(this.paths.outputs, saved.trajectory) };
  }

  #move(record, state) {
    record.state = state;
    delete record.blocked;
    this.save();
  }

  /**
   * Runs one stage to its saved output, or returns the output it already has. `stage` is { name, role, model, agent?, title?, directory, permissions, prompt, timeoutMs, interval?, prepare? }:
   * the reservation and the prompt are bound to a hash of everything but the deadline, so that a resume cannot change them. `prepare` runs before the session is created, and again only if the
   * stage is still reserved. A failure is thrown after it is written in the stage's `blocked`; a stage that failed on the server (a `failed` or `interrupted` outcome) is saved like any other.
   */
  runStage(route, stage) {
    const { name, role, model, agent = "build", title = name, directory, permissions, prompt: text, timeoutMs, interval, prepare } = stage;
    if (!this.dir) refuse("a ledger without a run folder cannot run a stage");
    this.#assertWriter();
    if (typeof text !== "string" || !text) refuse(`stage ${String(name)} has no prompt`);
    if (typeof directory !== "string" || !directory) refuse(`stage ${String(name)} has no folder`);
    if (!Array.isArray(permissions)) refuse(`stage ${String(name)} has no permission rules`);
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) refuse(`stage ${String(name)} needs a deadline in milliseconds`);
    const parsed = modelOf(model, `the model of stage ${String(name)}`);
    if (route.server !== this.settings.server) refuse(`the run is bound to the server ${this.settings.server}; this call uses ${String(route.server)}`);
    const bound = sha256(JSON.stringify([role, model, agent, title, directory, permissions, text]));
    let record = this.stage(name);
    if (record?.state === "skipped") refuse(`stage ${name} was skipped: ${record.reason}`);
    if (record && record.specSha256 !== bound) refuse(`stage ${name} differs from the stage that was reserved (its role, model, agent, title, folder, permissions or prompt changed)`);
    record ??= this.reserve(name, role, { model, agent, title, directory, server: route.server, specSha256: bound });
    if (record.state === "done") return this.output(name);
    const deadline = Date.now() + timeoutMs;
    try {
      this.#advance(route, record, { parsed, agent, title, directory, permissions, text, deadline, interval, prepare });
    } catch (error) {
      if (error instanceof Refused) {
        record.blocked = error.message;
        try {
          this.save();
        } catch {
          // the lock may be what failed; the error that is thrown is the first one
        }
      }
      throw error;
    }
    return this.output(name);
  }

  #advance(route, record, { parsed, agent, title, directory, permissions, text, deadline, interval, prepare }) {
    const at = () => within(route, deadline);
    if (record.state === "reserved") {
      prepare?.();
      const receipt = sessionOf(at(), record.sessionId) ?? createRoot(at(), { id: record.sessionId, agent, title, model: parsed, directory, permissions });
      checkReceipt(receipt, record, parsed);
      this.#move(record, "created");
    }
    if (record.state === "created") {
      this.#move(record, "prompting");
      try {
        prompt(at(), { sessionID: record.sessionId, text, id: record.promptId });
      } catch (error) {
        // a refusal that sent nothing (a 4xx, or no time left to send) makes the stage as it was; any other failure leaves the admission uncertain
        if (error instanceof Refused && error.uncertain === false) this.#move(record, "created");
        throw error;
      }
    } else if (record.state === "prompting") {
      this.#confirmAdmitted(route, record, text, deadline);
    }
    if (record.state === "prompting") {
      const outcome = waitIdle(route, record.sessionId, record.promptId, { deadline, ...(interval ? { interval } : {}) });
      mkdirSync(this.paths.outputs, { recursive: true });
      const history = trajectory(at(), record.sessionId);
      const file = `${record.name}.trajectory.md`;
      writeAtomic(join(this.paths.outputs, file), history);
      writeAtomic(
        join(this.paths.outputs, `${record.name}.json`),
        `${JSON.stringify({ stage: record.name, role: record.role, sessionId: record.sessionId, promptId: record.promptId, outcome, text: finalText(at(), record.sessionId, record.promptId), usage: usage(at(), record.sessionId), trajectory: file, trajectorySha256: sha256(history) }, null, 2)}\n`,
      );
      record.outcome = outcome;
      this.#move(record, "saved");
    }
    if (record.state === "saved") {
      this.output(record.name);
      if (this.settings.keep) record.removed = false;
      else {
        try {
          remove(at(), record.sessionId);
        } catch (error) {
          if (!(error instanceof Refused && error.uncertain === false && /\bHTTP 404\b/.test(error.message))) throw error;
        }
        record.removed = true;
      }
      this.#move(record, "done");
    }
  }

  /** After a crash or a wait that ran out: is the prompt on the server? Only reading can say; a prompt that is not there may still be on its way, so it is never sent again. */
  #confirmAdmitted(route, record, text, deadline) {
    let history;
    try {
      history = messages(route, record.sessionId, deadline);
    } catch (error) {
      if (error instanceof Refused && error.uncertain === false && /\bHTTP 404\b/.test(error.message)) refuse(`session ${record.sessionId} of stage ${record.name} is not on the server, so prompt ${record.promptId} cannot be reconciled and is not sent again`, true);
      throw error;
    }
    const sent = history.find((message) => message.type === "user" && message.id === record.promptId);
    if (!sent) refuse(`the server shows no prompt ${record.promptId} in session ${record.sessionId}; the POST may or may not have reached it, so it is not sent again`, true);
    if (typeof sent.text === "string" && sent.text !== text) refuse(`prompt ${record.promptId} on the server is not the prompt of stage ${record.name} (another text)`, true);
  }
}
