// search_read for OpenCode 2.4.x: one bounded call that searches file contents with ripgrep and returns the matching lines with nearby
// context. On unless APANA_SEARCH_READ=0, local files only, registered on its own (not through setupApana). A path outside the project
// is searched too, after the native external_directory approval; inside the project the search runs from the project root.
// Safety rules that every part below keeps: a match counts only when ripgrep reports a clean end (binary_offset null) for that file;
// excluded names (.git, .env*) never reach the content search; no excerpt is opened before the native read approval.
// The caps and timeouts are unmeasured estimates (n=0). Several searches in one call share one response cap (multiBytes) and run one after the other.
import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants, lstatSync, realpathSync, statSync } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";

const TOOL = "search_read";
const DESCRIPTION = "Search file contents with ripgrep and return every match with numbered lines of context around it, so finding a line and reading the lines near it take one call. Give searches to run up to 8 independent searches in one call and get one answer with a section per search; give pattern for a single search.";
const LOCAL_ERROR = "search_read searches local files only. Use built-in grep/read for other resources.";
const UNSUPPORTED_ERROR = "search_read: the path is not a regular file or a directory";
const MISSING_ERROR = "search_read: search path does not exist";
const STOPPED_ERROR = "search_read was stopped.";
const TIMEOUT_ERROR = "search_read: search timed out";
const FAILED_ERROR = "search_read: ripgrep failed";
const CAPS = {
  files: 8, lines: 120, bytes: 12_288, reserve: 256, clip: 300,
  searches: 8, multiBytes: 12_288, label: 160,
  batchFiles: 64, batchArgv: 32 * 1024,
  names: 100_000, nameBytes: 16 * 1024 * 1024, oneName: 64 * 1024,
  record: 1024 * 1024, stderr: 8 * 1024, lineBuffer: 1024 * 1024, budgetMs: 10_000, killAfterMs: 200,
};
const REASON_ORDER = ["matches", "files", "lines", "bytes", "line-clipped", "scan-budget", "changed", "unreadable"];
const CLIP_SUFFIX = " [line clipped]";

const SEARCH_PROPERTIES = {
  pattern: { type: "string", minLength: 1, maxLength: 1024, description: "Ripgrep regular expression or literal text." },
  path: { type: "string", minLength: 1, maxLength: 4096, description: "Local file or directory; defaults to the working directory. A relative path starts from the working directory, also inside searches, not from a path given next to searches. A path outside the project asks the external_directory approval." },
  include: { type: "string", minLength: 1, maxLength: 512, description: "File glob, e.g. *.kt or *.{kt,java}." },
  literal: { type: "boolean", default: false },
  caseSensitive: { type: "boolean", default: true },
  context: { type: "integer", minimum: 0, default: 3, description: "Lines before and after each match." },
  limit: { type: "integer", minimum: 1, maximum: 20, default: 10, description: "Maximum matching source lines." },
};

export const INPUT_SCHEMA = {
  type: "object", additionalProperties: false,
  properties: {
    ...SEARCH_PROPERTIES,
    searches: {
      type: "array", minItems: 1, maxItems: CAPS.searches,
      description: "Several independent searches in one call, each with its own pattern, path and include. Use instead of pattern, not together with it; any other property given next to searches applies to every search that does not set its own. The searches share one response size limit and the answer has one section per search.",
      items: { type: "object", additionalProperties: false, required: ["pattern"], properties: SEARCH_PROPERTIES },
    },
  },
};

/** An error whose message is already safe to show. Anything else that escapes is replaced by a fixed message. */
class SafeError extends Error {}
const safe = (message) => new SafeError(message);
const stopped = () => safe(STOPPED_ERROR);
/** A problem with one file, which is skipped and reported as a partial reason (never as text evidence). */
class FileProblem extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

const isInside = (root, target) => {
  const relative = path.relative(root, target);
  return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
};
const posix = (value) => value.split(path.sep).join("/");

/** OPENCODE_FLAGS may turn `machines` on: the last mention is positive, or a positive `all` is not followed by `-machines`. Unset, machines are off. */
export function machinesEnabled(flags) {
  if (typeof flags !== "string") return false;
  let machines;
  let allAfter = false;
  for (const raw of flags.split(",")) {
    const token = raw.trim();
    if (!token) continue;
    const negative = token.startsWith("-");
    const name = negative ? token.slice(1).trim() : token;
    if (name === "machines") {
      machines = !negative;
      allAfter = false;
    } else if (name === "all" && !negative) allAfter = true;
  }
  return machines === true || allAfter;
}

/** Case-folded exclusions: any `.git` component, and any `.env` or `.env.*` basename except `.env.example`. */
export function excludedName(relative) {
  const parts = relative.split("/").map((part) => part.toLowerCase());
  if (parts.includes(".git")) return true;
  const base = parts.at(-1);
  if (base === ".env.example") return false;
  return base === ".env" || base.startsWith(".env.");
}
const reservedResource = (relative) => /^(local|wrk_[^/]*):/.test(relative) || relative === "local";

function childEnvironment(env) {
  const copy = {};
  for (const [key, value] of Object.entries(env ?? {})) if (typeof value === "string" && key !== "RIPGREP_CONFIG_PATH") copy[key] = value;
  return copy;
}

/** `projectRoot` is undefined when the project is a filesystem root: nothing is then inside it. */
function findRipgrep(env, projectRoot, childEnv) {
  let refusal;
  for (const entry of String(env?.PATH ?? "").split(path.delimiter)) {
    if (!entry || !path.isAbsolute(entry)) continue;
    let directory;
    try {
      directory = realpathSync(entry);
    } catch {
      continue;
    }
    if (projectRoot !== undefined && isInside(projectRoot, directory)) continue;
    for (const name of ["rg", "rg.exe"]) {
      const candidate = path.join(entry, name);
      try {
        lstatSync(candidate);
      } catch {
        continue;
      }
      // The first acceptable rg on PATH is used. A refused one is skipped and the search goes on along PATH; the first refusal
      // is reported only when no rg on PATH is acceptable.
      try {
        return acceptRipgrep(candidate, projectRoot, childEnv);
      } catch (error) {
        refusal ??= error;
      }
    }
  }
  throw refusal ?? new Error("ripgrep is unavailable");
}

/** The real path of an rg that may run; throws when it is inside the project, not a regular file, not executable or older than 13. */
function acceptRipgrep(candidate, projectRoot, childEnv) {
  const real = realpathSync(candidate);
  if ((projectRoot !== undefined && isInside(projectRoot, real)) || !statSync(real).isFile()) throw new Error("untrusted ripgrep");
  accessSync(real, constants.X_OK);
  const probe = spawnSync(real, ["--version"], { timeout: 5000, encoding: "utf8", shell: false, env: childEnv });
  const match = /^ripgrep (\d+)\./.exec(String(probe.stdout ?? "").split("\n")[0]);
  if (probe.status !== 0 || !match || Number(match[1]) < 13) throw new Error("unsupported ripgrep");
  return real;
}

async function requireSupportedProfile(ctx, env, internals = {}) {
  const location = ctx?.location;
  const directory = location?.directory;
  const projectDirectory = location?.project?.directory;
  if (!location || location.workspaceID !== undefined) throw new Error("nonlocal location");
  if (typeof directory !== "string" || typeof projectDirectory !== "string" || !path.isAbsolute(directory) || !path.isAbsolute(projectDirectory)) throw new Error("relative location");
  realpathSync(directory);
  const resolvedProject = realpathSync(projectDirectory);
  const projectRoot = path.parse(resolvedProject).root === resolvedProject ? undefined : resolvedProject;
  if (machinesEnabled(env?.OPENCODE_FLAGS)) throw new Error("machines may be enabled");
  if (typeof ctx.permission?.assert !== "function" || typeof ctx.tool?.transform !== "function") throw new Error("missing plugin API");
  const openFlags = internals.constants ?? constants;
  if (!openFlags.O_NOFOLLOW || !openFlags.O_NONBLOCK) throw new Error("missing open flags");
  const probe = lstatSync(resolvedProject, { bigint: true });
  if (typeof probe.dev !== "bigint" || typeof probe.ino !== "bigint" || typeof probe.size !== "bigint" || typeof probe.mtimeNs !== "bigint") throw new Error("missing bigint stat");
  const childEnv = childEnvironment(env);
  return { projectRoot, rg: findRipgrep(env, projectRoot, childEnv), env: childEnv, budgetMs: internals.scanBudgetMs ?? CAPS.budgetMs };
}

export async function setupSearchRead(ctx, env = process.env, internals = {}) {
  if (env?.APANA_SEARCH_READ === "0") return undefined;
  const config = await requireSupportedProfile(ctx, env, internals);
  const lifetime = new AbortController();
  const registrations = [];
  const dispose = async () => {
    lifetime.abort(new Error("search_read was unloaded."));
    await Promise.allSettled(registrations.splice(0).map((registration) => registration.dispose()));
  };
  try {
    registrations.push(await ctx.tool.transform((editor) => {
      if (editor.get(TOOL)) throw new Error("search_read is already registered");
      editor.add({
        name: TOOL,
        description: DESCRIPTION,
        input: INPUT_SCHEMA,
        options: { codemode: false, permission: "grep" },
        execute: (args, call) => executeSearchRead(ctx, config, args, call, lifetime.signal),
      });
    }));
    return { dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Input

const hasNul = (value) => value.includes("\0");
/** One search: `prefix` names the item in an error ("searches[1]."), empty for a call with a single pattern. */
function validateSearch(args, prefix = "") {
  const fail = (what) => safe(`search_read: invalid ${prefix}${what}`);
  if (args === null || typeof args !== "object" || Array.isArray(args)) throw safe(`search_read: invalid ${prefix ? prefix.slice(0, -1) : "input"}`);
  for (const key of Object.keys(args)) if (!Object.hasOwn(SEARCH_PROPERTIES, key)) throw fail(`property ${JSON.stringify(key).slice(0, 40)}`);
  const text = (key, max, noLineBreak) => {
    const value = args[key];
    if (value === undefined) return undefined;
    if (typeof value !== "string" || value.length < 1 || value.length > max || hasNul(value) || (noLineBreak && /[\r\n]/.test(value))) throw fail(key);
    return value;
  };
  const flag = (key) => {
    const value = args[key];
    if (value !== undefined && typeof value !== "boolean") throw fail(key);
    return value;
  };
  const integer = (key, min, max) => {
    const value = args[key];
    if (value === undefined) return undefined;
    if (!Number.isInteger(value) || value < min || value > max) throw fail(key);
    return value;
  };
  const pattern = text("pattern", 1024, true);
  if (pattern === undefined) throw fail("pattern");
  return {
    pattern,
    path: text("path", 4096, false),
    include: text("include", 512, false),
    literal: flag("literal") ?? false,
    caseSensitive: flag("caseSensitive") ?? true,
    // No maximum for the caller: a response never holds more than CAPS.lines lines, so a larger context only costs work.
    context: Math.min(integer("context", 0, Infinity) ?? 3, CAPS.lines),
    limit: integer("limit", 1, 20) ?? 10,
  };
}

/**
 * The call is either one search (pattern and friends at the top level) or `searches`, whose items take any other top-level property
 * (all but pattern) as the default for what they do not set themselves. Returns { multi, inputs }.
 */
function validateArgs(args) {
  if (args === null || typeof args !== "object" || Array.isArray(args)) throw safe("search_read: invalid input");
  if (!Object.hasOwn(args, "searches")) return { multi: false, inputs: [validateSearch(args)] };
  const fail = (what) => safe(`search_read: invalid ${what}`);
  const { searches: list, ...shared } = args;
  for (const key of Object.keys(shared)) {
    if (key === "pattern" || !Object.hasOwn(SEARCH_PROPERTIES, key)) throw fail(`property ${JSON.stringify(key).slice(0, 40)} next to searches`);
  }
  validateSearch({ ...shared, pattern: "x" });
  if (!Array.isArray(list) || list.length < 1 || list.length > CAPS.searches) throw fail("searches");
  const merged = (item) => (item !== null && typeof item === "object" && !Array.isArray(item) ? { ...shared, ...item } : item);
  return { multi: true, inputs: list.map((item, index) => validateSearch(merged(item), `searches[${index}].`)) };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Containment and identity

/** Walks every component from the project root with lstat; no symlink anywhere. kind: "file", "directory" or "any" (file or directory). Returns the BigInt lstat of the final component. */
async function walkIdentity(projectRoot, absolute, kind) {
  const relative = path.relative(projectRoot, absolute);
  if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)) throw new FileProblem("outside");
  let current = projectRoot;
  let stat = await lstat(current, { bigint: true });
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new FileProblem("unsafe");
  const parts = relative === "" ? [] : relative.split(path.sep);
  for (let index = 0; index < parts.length; index += 1) {
    current = path.join(current, parts[index]);
    try {
      stat = await lstat(current, { bigint: true });
    } catch (error) {
      throw new FileProblem(error?.code === "ENOENT" ? "missing" : "unsafe");
    }
    if (stat.isSymbolicLink()) throw new FileProblem("unsafe");
    if (index < parts.length - 1 && !stat.isDirectory()) throw new FileProblem("unsafe");
  }
  const acceptable = kind === "file" ? stat.isFile() : kind === "directory" ? stat.isDirectory() : stat.isFile() || stat.isDirectory();
  if (!acceptable) throw new FileProblem("unsafe");
  if ((await realpath(absolute).catch(() => undefined)) !== absolute) throw new FileProblem("unsafe");
  return stat;
}
const identity = (stat) => ({ dev: stat.dev, ino: stat.ino, size: stat.size, mtimeNs: stat.mtimeNs });
const sameIdentity = (a, b) => a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs;

// ---------------------------------------------------------------------------------------------------------------------------------
// Children

class Budget {
  constructor(ms) {
    this.left = ms;
  }
  remaining() {
    return this.left;
  }
  spend(ms) {
    this.left -= ms;
  }
}

/** Runs one ripgrep child: shell:false, stdin ignored. Resolves with { code, reason, stderr }; reason is "abort", "timeout" or "stop" when it was killed. */
function runChild(run, args, cwd, onData) {
  return new Promise((resolve, reject) => {
    if (run.signal.aborted) return reject(stopped());
    if (run.budget.remaining() <= 0) return resolve({ code: null, reason: "timeout", stderr: "" });
    let child;
    try {
      child = spawn(run.config.rg, args, { cwd, env: run.config.env, shell: false, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch {
      return reject(safe(FAILED_ERROR));
    }
    let reason = null;
    let spawnFailed = false;
    let stderr = "";
    let killTimer;
    let settled = false;
    const started = performance.now();
    const kill = (why) => {
      reason ??= why;
      if (settled) return;
      child.kill("SIGTERM");
      killTimer ??= setTimeout(() => child.kill("SIGKILL"), CAPS.killAfterMs);
    };
    const onAbort = () => kill("abort");
    run.signal.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => kill("timeout"), run.budget.remaining());
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      run.signal.removeEventListener("abort", onAbort);
      run.budget.spend(performance.now() - started);
      if (spawnFailed) return reject(safe(FAILED_ERROR));
      resolve({ code, reason, stderr });
    };
    child.stdout.on("data", (chunk) => {
      if (reason) return;
      try {
        onData(chunk, () => kill("stop"));
      } catch {
        kill("failure");
      }
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.length < CAPS.stderr) stderr += chunk.toString("utf8").slice(0, CAPS.stderr - stderr.length);
    });
    child.on("error", () => {
      spawnFailed = true;
      if (child.pid === undefined) finish(null);
    });
    child.on("close", (code) => finish(code));
    if (run.signal.aborted) onAbort();
  });
}

/** Names of the files rg would search from the search root (hidden included, Git ignores applied), as root-relative strings. A single file outside the project lists only its folder's own entries. */
async function discover(run, extraGlob) {
  const args = ["--no-config", "--files", "--hidden", "--no-follow", "--null", ...(run.target.shallow ? ["--max-depth", "1"] : []), ...(extraGlob === undefined ? [] : [`--glob=${extraGlob}`]), "--glob=!**/.git/**", "--", "."];
  const names = new Set();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const targetPrefix = run.target.relative === "" ? "" : `${run.target.relative}/`;
  const rawPrefix = Buffer.from(targetPrefix);
  let pending = Buffer.alloc(0);
  let bytes = 0;
  let incomplete = false;
  let unreadable = false;
  const accept = (raw) => {
    if (raw.length > CAPS.oneName) return (incomplete = true);
    const stripped = raw.length >= 2 && raw[0] === 0x2e && raw[1] === 0x2f ? raw.subarray(2) : raw;
    let text;
    try {
      text = decoder.decode(stripped);
    } catch {
      if (run.target.isDirectory && stripped.subarray(0, rawPrefix.length).equals(rawPrefix)) unreadable = true;
      return false;
    }
    const name = path.posix.normalize(text);
    if (name === "." || name === ".." || name.startsWith("../") || name.startsWith("/")) return (unreadable = true), false;
    if (excludedName(name)) return false;
    const inTarget = run.target.isDirectory ? targetPrefix === "" || name.startsWith(targetPrefix) : name === run.target.relative;
    if (!inTarget) return false;
    if (!names.has(name)) {
      names.add(name);
      bytes += Buffer.byteLength(name);
      if (names.size > CAPS.names || bytes > CAPS.nameBytes) return (incomplete = true);
    }
    return false;
  };
  const result = await runChild(run, args, run.config.projectRoot, (chunk, stop) => {
    let buffer = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    let start = 0;
    for (let index = buffer.indexOf(0, start); index !== -1; index = buffer.indexOf(0, start)) {
      if (accept(buffer.subarray(start, index))) return stop();
      start = index + 1;
    }
    buffer = buffer.subarray(start);
    if (buffer.length > CAPS.oneName) {
      incomplete = true;
      return stop();
    }
    pending = Buffer.from(buffer);
  });
  if (result.reason === "abort") throw stopped();
  if (result.reason === "timeout") return { timedOut: true, names, incomplete: true, unreadable };
  if (result.reason === "failure") throw safe(FAILED_ERROR);
  if (!incomplete) {
    if (result.code !== 0 && result.code !== 1) throw safe(extraGlob !== undefined && /glob/i.test(result.stderr) ? "search_read: invalid include glob" : FAILED_ERROR);
    if (pending.length) throw safe(FAILED_ERROR);
  }
  return { timedOut: false, names, incomplete, unreadable };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Content batches

function newFileState() {
  return { begun: false, ended: false, binary: undefined, bad: false, lines: new Map(), overflow: false };
}

/** One bounded content search. Returns { states, failure } where states maps absolute path to its provisional state. */
async function searchBatch(run, batch, input) {
  const states = new Map(batch.map((entry) => [entry.absolute, newFileState()]));
  const args = ["--no-config", "--json", "--no-follow", "--no-mmap", "-j", "1", ...(input.literal ? ["--fixed-strings"] : []), ...(input.caseSensitive === false ? ["--ignore-case"] : []), "--", input.pattern, ...batch.map((entry) => entry.absolute)];
  let pending = [];
  let size = 0;
  let summary = false;
  let overflow = false;
  let malformed = false;
  const handle = (line) => {
    let record;
    try {
      record = JSON.parse(line.toString("utf8"));
    } catch {
      return (malformed = true);
    }
    if (record === null || typeof record !== "object" || typeof record.type !== "string") return (malformed = true);
    if (record.type === "summary") return void (summary = true);
    if (record.type !== "begin" && record.type !== "match" && record.type !== "end") return false;
    const data = record.data;
    const text = data?.path?.text;
    if (typeof text !== "string") return (malformed = true);
    const state = states.get(text);
    if (!state) return (malformed = true);
    if (record.type === "begin") {
      if (state.begun) state.bad = true;
      state.begun = true;
    } else if (!state.begun || state.ended) state.bad = true;
    else if (record.type === "match") {
      const number = data.line_number;
      const first = Array.isArray(data.submatches) ? data.submatches[0] : undefined;
      if (typeof data.lines?.text !== "string" || !Number.isInteger(number) || number < 1 || !Number.isInteger(first?.start) || first.start < 0) {
        state.bad = true;
        return false;
      }
      if (!state.lines.has(number)) {
        state.lines.set(number, first.start);
        if (state.lines.size > input.limit + 1) {
          state.overflow = true;
          state.lines.delete(Math.max(...state.lines.keys()));
        }
      }
    } else {
      if (!Object.hasOwn(data, "binary_offset") || (data.binary_offset !== null && !Number.isInteger(data.binary_offset))) state.bad = true;
      else state.binary = data.binary_offset;
      state.ended = true;
    }
    return false;
  };
  const result = await runChild(run, args, run.base, (chunk, stop) => {
    let start = 0;
    for (let index = chunk.indexOf(10, start); ; index = chunk.indexOf(10, start)) {
      const piece = chunk.subarray(start, index === -1 ? chunk.length : index);
      size += piece.length;
      if (size > CAPS.record) {
        overflow = true;
        return stop();
      }
      if (index === -1) {
        if (piece.length) pending.push(piece);
        return;
      }
      const line = pending.length ? Buffer.concat([...pending, piece]) : piece;
      pending = [];
      size = 0;
      if (line.length && handle(line)) return stop();
      if (malformed) return stop();
      start = index + 1;
    }
  });
  if (result.reason === "abort") throw stopped();
  if (overflow) return { interrupted: "overflow" };
  if (result.reason === "timeout") return { interrupted: "timeout" };
  if (malformed || result.reason === "failure") throw safe(FAILED_ERROR);
  if (result.code !== 0 && result.code !== 1) throw safe(/regex|parse error|error parsing/i.test(result.stderr) ? "search_read: invalid regular expression" : FAILED_ERROR);
  if (!summary || pending.length) throw safe(FAILED_ERROR);
  return { states };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Excerpts

const escapeControl = (text) => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, (char) => `\\x${char.charCodeAt(0).toString(16).padStart(2, "0")}`);

/** Clips to 300 code points around the first match (or from the start); returns { text, clipped } with control characters escaped. */
function shape(text, matchIndex) {
  if (text.length <= CAPS.clip) return { text: escapeControl(text), clipped: false };
  const points = Array.from(text);
  if (points.length <= CAPS.clip) return { text: escapeControl(text), clipped: false };
  const begin = matchIndex === undefined ? 0 : Math.max(0, Math.min(matchIndex - 100, points.length - CAPS.clip));
  return { text: escapeControl(points.slice(begin, begin + CAPS.clip).join("")) + CLIP_SUFFIX, clipped: true };
}

/** Opens one selected file after the read approval and returns Map(line -> { text, clipped }) for the wanted lines. */
async function readLines(run, item, wanted, last) {
  const { absolute } = item.entry;
  let before;
  try {
    before = await walkIdentity(run.config.projectRoot, absolute, "file");
  } catch {
    throw new FileProblem("unreadable");
  }
  if (!sameIdentity(identity(before), item.snapshot)) throw new FileProblem("changed");
  let handle;
  try {
    handle = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    throw new FileProblem("unreadable");
  }
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile()) throw new FileProblem("unreadable");
    if (!sameIdentity(identity(opened), item.snapshot)) throw new FileProblem("changed");
    if ((await realpath(absolute).catch(() => undefined)) !== absolute || !isInside(run.config.projectRoot, absolute)) throw new FileProblem("unreadable");
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const lines = new Map();
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let lineNumber = 1;
    let parts = [];
    let size = 0;
    const finishLine = (buffer) => {
      if (wanted.has(lineNumber)) {
        const end = buffer.length && buffer[buffer.length - 1] === 0x0d ? buffer.length - 1 : buffer.length;
        const view = buffer.subarray(0, end);
        let text;
        try {
          text = decoder.decode(view);
        } catch {
          throw new FileProblem("unreadable");
        }
        const offset = item.offsets.get(lineNumber);
        const matchIndex = offset === undefined ? undefined : Array.from(view.subarray(0, Math.min(offset, view.length)).toString("utf8")).length;
        lines.set(lineNumber, shape(text, matchIndex));
      }
      lineNumber += 1;
    };
    scan: while (lineNumber <= last) {
      if (run.signal.aborted) throw stopped();
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) {
        if (size > 0) finishLine(Buffer.concat(parts));
        break;
      }
      const view = chunk.subarray(0, bytesRead);
      if (view.includes(0)) throw new FileProblem("unreadable");
      let start = 0;
      for (;;) {
        const index = view.indexOf(10, start);
        const piece = view.subarray(start, index === -1 ? view.length : index);
        size += piece.length;
        if (size > CAPS.lineBuffer) throw new FileProblem("unreadable");
        if (index === -1) {
          parts.push(Buffer.from(piece));
          break;
        }
        parts.push(piece);
        finishLine(Buffer.concat(parts));
        parts = [];
        size = 0;
        start = index + 1;
        if (lineNumber > last) break scan;
      }
    }
    const after = await handle.stat({ bigint: true });
    if (!sameIdentity(identity(after), item.snapshot)) throw new FileProblem("changed");
    for (const number of item.lines) if (!lines.has(number)) throw new FileProblem("changed");
    return lines;
  } finally {
    await handle.close().catch(() => {});
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Formatting

const windowsOf = (item, context, clamp) => {
  const windows = [];
  for (const line of item.lines) {
    const start = Math.max(1, line - context);
    const end = Math.min(line + context, clamp);
    const last = windows.at(-1);
    if (last && start <= last.end + 1) {
      last.end = Math.max(last.end, end);
      last.matches.push(line);
    } else windows.push({ start, end, matches: [line] });
  }
  return windows;
};

/** Drops the last matching line of the last window, one line at a time: a window of consecutive matches is trimmed from its end, not dropped whole. */
function dropLastMatch(item, window) {
  const line = window.matches.at(-1);
  item.lines = item.lines.filter((number) => number !== line);
  item.dropped = Math.min(item.dropped ?? Infinity, line);
}

/** One rendering of the files at a context size. */
function layout(files, context) {
  const body = [];
  let numbered = 0;
  let matches = 0;
  let clipped = false;
  const fileGroups = [];
  for (const item of files) {
    const clamp = Math.min(item.omitted ?? Infinity, item.dropped ?? Infinity) - 1;
    const windows = windowsOf(item, context, clamp);
    const rows = [];
    let widest = 1;
    windows.forEach((window, index) => {
      if (index > 0) rows.push(null);
      for (let number = window.start; number <= window.end; number += 1) {
        const line = item.text.get(number);
        if (!line) break;
        rows.push({ number, line, match: window.matches.includes(number) });
        widest = Math.max(widest, String(number).length);
      }
    });
    body.push(JSON.stringify(item.entry.relative));
    for (const row of rows) {
      if (row === null) body.push("...");
      else {
        body.push(`${row.match ? "> " : "  "}${String(row.number).padStart(widest)} | ${row.line.text}`);
        numbered += 1;
        if (row.match) matches += 1;
        if (row.line.clipped) clipped = true;
      }
    }
    fileGroups.push(windows);
  }
  return { body, numbered, matches, clipped, files: files.length, fileGroups };
}

function compose(counts, reasons) {
  const ordered = REASON_ORDER.filter((reason) => reasons.has(reason));
  const partial = ordered.length > 0;
  const header = `matches=${counts.matches} files=${counts.files} lines=${counts.numbered} partial=${partial} reasons=${partial ? ordered.join(",") : "-"}`;
  const footer = partial ? [`[partial: ${ordered.join(",")}; counts shown only]`] : [];
  const content = [header, ...counts.body, ...footer].join("\n");
  return { content, ordered, partial, bytes: Buffer.byteLength(content, "utf8") };
}

function render(selected, input, baseReasons, cap = CAPS.bytes) {
  const reasons = new Set(baseReasons);
  const files = selected.map((item) => ({ ...item, lines: [...item.lines] }));
  let context = input.context;
  let current;
  for (;;) {
    current = layout(files, context);
    const bodyBytes = Buffer.byteLength(current.body.join("\n"));
    const overLines = current.numbered > CAPS.lines;
    const overBytes = bodyBytes > cap - CAPS.reserve;
    if (!overLines && !overBytes) break;
    if (overLines) reasons.add("lines");
    if (overBytes) reasons.add("bytes");
    if (context > 0) {
      context -= 1;
      continue;
    }
    const lastFile = files.at(-1);
    if (!lastFile) break;
    dropLastMatch(lastFile, current.fileGroups.at(-1).at(-1));
    if (lastFile.lines.length === 0) files.pop();
    if (files.length === 0) {
      current = layout(files, 0);
      break;
    }
  }
  if (current.clipped) reasons.add("line-clipped");
  let result = compose(current, reasons);
  while (result.bytes > cap && files.length) {
    // The footer or header pushed the content over the cap: drop one more trailing group.
    reasons.add("bytes");
    const lastFile = files.at(-1);
    const windows = windowsOf({ ...lastFile }, 0, Infinity);
    dropLastMatch(lastFile, windows.at(-1));
    if (lastFile.lines.length === 0) files.pop();
    current = layout(files, 0);
    result = compose(current, reasons);
  }
  return {
    content: result.content,
    metadata: { matches: current.matches, files: current.files, lines: current.numbered, bytes: result.bytes, partial: result.partial, reasons: result.ordered },
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The tool

async function executeSearchRead(ctx, config, rawArgs, call, lifetimeSignal) {
  const signal = call?.signal ? AbortSignal.any([lifetimeSignal, call.signal]) : lifetimeSignal;
  const holder = {};
  try {
    return await run_(ctx, config, rawArgs, call, signal, holder);
  } catch (error) {
    if (signal.aborted) throw stopped();
    // A native approval error is passed on unchanged; anything unexpected becomes a fixed message.
    if (holder.denied) throw holder.denied.error;
    if (error instanceof SafeError) throw error;
    throw safe("search_read failed");
  }
}

async function run_(ctx, config, rawArgs, call, signal, holder) {
  const { multi, inputs } = validateArgs(rawArgs);
  if (!multi) return searchOne(ctx, config, inputs[0], call, signal, holder, CAPS.bytes);
  return searchMany(ctx, config, inputs, call, signal, holder);
}

/** One search, rendered within `cap` bytes. */
async function searchOne(ctx, config, input, call, signal, holder, cap) {
  const check = () => {
    if (signal.aborted) throw stopped();
  };
  check();
  const base = await realpath(ctx.location.directory).catch(() => undefined);
  if (base === undefined) throw safe(LOCAL_ERROR);
  if (input.path !== undefined && reservedResource(input.path)) throw safe(LOCAL_ERROR);
  // The path is judged by where it really is: a symlink to a place inside the project is searched as that place, one to a place outside as outside.
  let resolved;
  try {
    resolved = await realpath(path.resolve(base, input.path ?? "."));
  } catch (error) {
    throw safe(error?.code === "ENOENT" || error?.code === "ENOTDIR" ? MISSING_ERROR : LOCAL_ERROR);
  }
  const inProject = config.projectRoot !== undefined && isInside(config.projectRoot, resolved);
  let root = config.projectRoot;
  if (!inProject) {
    try {
      const probe = await lstat(resolved);
      root = probe.isDirectory() ? resolved : path.dirname(resolved);
    } catch {
      throw safe(MISSING_ERROR);
    }
  }
  let stat;
  try {
    stat = await walkIdentity(root, resolved, "any");
  } catch (error) {
    if (error instanceof FileProblem) throw safe(error.reason === "missing" ? MISSING_ERROR : UNSUPPORTED_ERROR);
    throw error;
  }
  config = { ...config, projectRoot: root };
  const target = { absolute: resolved, relative: posix(path.relative(root, resolved)), isDirectory: stat.isDirectory(), shallow: !inProject && !stat.isDirectory() };
  check();
  const invocation = { sessionID: call.sessionID, agent: call.agent, source: { type: "tool", messageID: call.messageID, id: call.id } };
  // Nothing under a .git folder is searched, wherever the search root is.
  if (resolved.split(path.sep).some((part) => part.toLowerCase() === ".git")) return finish(render([], input, new Set(), cap));
  try {
    if (!inProject) {
      const folder = stat.isDirectory() ? resolved : root;
      const resource = posix(path.join(folder, "*"));
      await ctx.permission.assert({ ...invocation, action: "external_directory", resources: [resource], save: [resource], metadata: { filepath: resolved, parentDir: folder } });
    }
    await ctx.permission.assert({ ...invocation, action: "grep", resources: [input.pattern], save: ["*"], metadata: { root: ".", path: input.path ?? ".", include: input.include ?? "" } });
  } catch (error) {
    holder.denied = { error };
    throw error;
  }
  check();

  const state = { config, signal, budget: new Budget(config.budgetMs), target, base };
  const reasons = new Set();
  const timedOut = () => safe(TIMEOUT_ERROR);

  // Eligibility: discovery from the search root (the project root inside the project), never from the target.
  const first = await discover(state, undefined);
  if (first.timedOut) throw timedOut();
  if (first.incomplete) return finish(render([], input, ["scan-budget"], cap));
  let names = first.names;
  if (first.unreadable) reasons.add("unreadable");
  if (input.include !== undefined) {
    const second = await discover(state, input.include);
    if (second.timedOut) throw timedOut();
    if (second.incomplete) return finish(render([], input, ["scan-budget"], cap));
    if (second.unreadable) reasons.add("unreadable");
    names = new Set([...first.names].filter((name) => second.names.has(name)));
  }
  check();
  const entries = [];
  for (const name of names) {
    const absolute = path.join(config.projectRoot, ...name.split("/"));
    const relative = inProject ? posix(path.relative(base, absolute)) : posix(absolute);
    if (reservedResource(relative)) {
      reasons.add("unreadable");
      continue;
    }
    entries.push({ name, absolute, relative, key: Buffer.from(relative, "utf8") });
  }
  entries.sort((a, b) => Buffer.compare(a.key, b.key));

  // Content search in sorted, contiguous, bounded batches.
  const admitted = [];
  let matchCount = 0;
  let truncated = false;
  let index = 0;
  while (index < entries.length && !truncated) {
    check();
    const batch = [];
    let argvBytes = 0;
    while (index < entries.length && batch.length < CAPS.batchFiles) {
      const cost = Buffer.byteLength(entries[index].absolute) + 1;
      if (cost > CAPS.batchArgv) {
        reasons.add("unreadable");
        index += 1;
        continue;
      }
      if (argvBytes + cost > CAPS.batchArgv) break;
      argvBytes += cost;
      batch.push(entries[index]);
      index += 1;
    }
    const valid = [];
    for (const entry of batch) {
      if (excludedName(entry.name)) continue;
      try {
        entry.snapshot = identity(await walkIdentity(config.projectRoot, entry.absolute, "file"));
        valid.push(entry);
      } catch {
        reasons.add("unreadable");
      }
    }
    if (valid.length === 0) continue;
    const outcome = await searchBatch(state, valid, input);
    if (outcome.interrupted) {
      if (outcome.interrupted === "timeout" && admitted.length === 0) throw timedOut();
      reasons.add("scan-budget");
      break;
    }
    for (const entry of valid) {
      const found = outcome.states.get(entry.absolute);
      if (!found.begun && !found.bad) continue;
      if (found.ended && Number.isInteger(found.binary)) continue;
      if (found.bad || !found.ended) {
        reasons.add("unreadable");
        continue;
      }
      if (found.binary !== null || found.lines.size === 0) continue;
      let current;
      try {
        current = identity(await walkIdentity(config.projectRoot, entry.absolute, "file"));
      } catch {
        reasons.add("changed");
        continue;
      }
      if (!sameIdentity(current, entry.snapshot)) {
        reasons.add("changed");
        continue;
      }
      const lines = [...found.lines.entries()].sort((a, b) => a[0] - b[0]);
      if (matchCount >= input.limit || admitted.length >= CAPS.files) {
        reasons.add(matchCount >= input.limit ? "matches" : "files");
        truncated = true;
        break;
      }
      const item = { entry, snapshot: entry.snapshot, lines: [], offsets: new Map() };
      for (const [number, offset] of lines) {
        if (matchCount >= input.limit) {
          reasons.add("matches");
          item.omitted = number;
          truncated = true;
          break;
        }
        item.lines.push(number);
        item.offsets.set(number, offset);
        matchCount += 1;
      }
      admitted.push(item);
      if (truncated) break;
    }
  }
  check();
  if (admitted.length === 0) return finish(render([], input, reasons, cap));

  // Read approval before any excerpt is opened.
  const resources = [...new Set(admitted.map((item) => item.entry.relative))];
  try {
    await ctx.permission.assert({ ...invocation, action: "read", resources, save: ["*"], metadata: {} });
  } catch (error) {
    holder.denied = { error };
    throw error;
  }
  check();
  const selected = [];
  for (const item of admitted) {
    const clamp = Math.min(item.omitted ?? Infinity) - 1;
    const wanted = new Set();
    for (const window of windowsOf(item, input.context, clamp)) for (let number = window.start; number <= window.end; number += 1) wanted.add(number);
    const last = Math.max(...wanted);
    try {
      item.text = await readLines(state, item, wanted, last);
      selected.push(item);
    } catch (error) {
      if (error instanceof FileProblem) reasons.add(error.reason);
      else throw error;
    }
  }
  check();
  return finish(render(selected, input, reasons, cap));
}

const finish = (result) => ({ content: result.content, metadata: result.metadata });

/** The identifying part of a search, as a short JSON label for its section. */
function sectionLabel(input) {
  const points = Array.from(JSON.stringify({ pattern: input.pattern, path: input.path, include: input.include }));
  return points.length > CAPS.label ? `${points.slice(0, CAPS.label).join("")}...` : points.join("");
}

/** Several searches, one after the other, under one byte cap: each gets an equal share of what is left, so a heavy search cannot starve the later ones and a light one leaves its share to them. A failed search is shown in its own section; an approval denial or an abort ends the whole call. */
async function searchMany(ctx, config, inputs, call, signal, holder) {
  let left = CAPS.multiBytes - CAPS.reserve;
  const sections = [];
  const results = [];
  for (const [index, input] of inputs.entries()) {
    const label = `## ${index + 1}/${inputs.length} ${sectionLabel(input)}`;
    const labelBytes = Buffer.byteLength(label) + 1;
    const cap = Math.max(0, Math.floor(left / (inputs.length - index)) - labelBytes - 1);
    let content;
    try {
      const done = await searchOne(ctx, config, input, call, signal, holder, cap);
      content = done.content;
      results.push(done.metadata);
    } catch (error) {
      if (signal.aborted || holder.denied || !(error instanceof SafeError)) throw error;
      content = `error: ${error.message}`;
      results.push({ error: error.message });
    }
    left -= labelBytes + Buffer.byteLength(content) + 1;
    sections.push(label, content);
  }
  const failed = results.some((entry) => entry.error !== undefined);
  const reasons = REASON_ORDER.filter((reason) => results.some((entry) => entry.reasons?.includes(reason)));
  if (failed) reasons.push("failed");
  const total = (key) => results.reduce((sum, entry) => sum + (entry[key] ?? 0), 0);
  const partial = reasons.length > 0;
  const header = `searches=${inputs.length} matches=${total("matches")} files=${total("files")} lines=${total("lines")} partial=${partial} reasons=${partial ? reasons.join(",") : "-"}`;
  const content = [header, ...sections].join("\n");
  return {
    content,
    metadata: { searches: inputs.length, matches: total("matches"), files: total("files"), lines: total("lines"), bytes: Buffer.byteLength(content, "utf8"), partial, reasons, results },
  };
}
