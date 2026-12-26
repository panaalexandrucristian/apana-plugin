// compact-session on OpenCode 2.4.x. The user's command asks OpenCode for a compaction (the request is only admitted, not done);
// the `compaction` hook then supplies, in place of a model summary, the verified transcript that compact.py prepares. Nothing
// here ever falls back to the model's summarizer: a failure throws, which 2.4.2 records as a failed compaction and which keeps
// the whole history. Per session, in plugin storage: requested -> preparing -> installed | noop | failed -> reported.
//
// A reviewer of review-diff (start-reviewer.mjs marks it) gets the same verified transcript on every compaction, with the patch of its
// brief moved to a file. Nobody asked for that compaction, so there a failure is left to OpenCode: a background review that dies is
// worse than a summary.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ceilingOf, windowOf } from "./window.mjs";

const SCRIPT = fileURLToPath(new URL("./compact.py", import.meta.url));
export const STALE_MS = 20 * 60_000;
const TIMEOUT_MS = 600_000;
const MAX_OUTPUT = 32 * 1024 * 1024;
// A reviewer's replacement keeps the one before it, so a very long review only grows. Past a limit OpenCode's summary takes over,
// and the next replacement starts from it. The limit is the ceiling at which OpenCode compacts the reviewer's model, read as
// characters, so that no ratio of characters to tokens is assumed; with no known window it is this.
const UNKNOWN_WINDOW_CHARS = 200_000;

/** Runs compact.py on {sessionId, messages}. `children` collects the processes so that unloading the plugin can end them. */
export function prepare(snapshot, { env = process.env, children = new Set() } = {}) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(snapshot);
    const child = spawn("python3", ["-I", "-B", SCRIPT], { env, stdio: ["pipe", "pipe", "pipe"] });
    children.add(child);
    let stdout = "";
    let stderr = "";
    let size = 0;
    let overflow = false;
    const timer = setTimeout(() => child.kill("SIGKILL"), TIMEOUT_MS);
    const done = () => {
      clearTimeout(timer);
      children.delete(child);
    };
    child.on("error", (error) => {
      done();
      reject(error);
    });
    child.stdout.on("data", (data) => {
      size += data.length;
      if (size > MAX_OUTPUT) {
        overflow = true;
        child.kill("SIGKILL");
      } else stdout += data.toString("utf8");
    });
    child.stderr.on("data", (data) => {
      if (stderr.length < 4000) stderr += data.toString("utf8");
    });
    child.stdin.on("error", () => {});
    child.on("close", (code) => {
      done();
      if (code !== 0 || overflow) {
        const line = stderr.split("\n").find((l) => l.startsWith("compact-session:")) ?? "";
        const error = new Error("the compactor failed");
        error.detail = line.slice(0, 240);
        return reject(error);
      }
      try {
        resolve(JSON.parse(stdout));
      } catch {
        reject(new Error("the compactor returned invalid output"));
      }
    });
    child.stdin.end(payload);
  });
}

const valid = (r) =>
  r !== null && typeof r === "object" && typeof r.text === "string" && r.text.length > 0 && typeof r.artifact === "string" &&
  r.artifact.startsWith("/") && Number.isSafeInteger(r.beforeChars) && Number.isSafeInteger(r.afterChars) && r.beforeChars > 0 && r.afterChars > 0;

// The message of a thrown error is what OpenCode stores in the failed compaction; its stack would only add paths.
const fail = (message) => {
  const error = new Error(message);
  error.stack = message;
  return error;
};

// The first line of the brief that start-reviewer.mjs sends; review-diff puts the patch last in it, under this heading.
const SUBAGENT_LINE = "You are a subagent spawned by another session.\n";
const PATCH_HEADING = "\n## Patch\n\n";

/**
 * Writes the patch of the brief to `file` and returns the messages with a pointer in its place, plus the characters taken out. Kept in
 * the transcript, a large patch would come back with every replacement. Messages that hold no such brief (a later compaction, whose
 * input is the earlier replacement) are returned as they are. A patch line starts with a diff prefix, so the last heading is its own.
 */
async function movePatch(messages, file) {
  for (const [i, message] of messages.entries()) {
    if (message.role !== "user" || !Array.isArray(message.content)) continue;
    const j = message.content.findIndex((part) => part.type === "text" && part.text.startsWith(SUBAGENT_LINE));
    if (j < 0) continue;
    const { text } = message.content[j];
    const at = text.lastIndexOf(PATCH_HEADING);
    if (at < 0) break;
    const patch = text.slice(at + PATCH_HEADING.length);
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(file, patch, { mode: 0o600 });
    const note = `Moved to a file when the context was compacted: the exact text that was here (${patch.length} characters, SHA-256 ${createHash("sha256").update(patch).digest("hex")}).\nFile: ${file}\nRead from it the hunks you need before you judge them.\n`;
    const content = message.content.with(j, { ...message.content[j], text: `${text.slice(0, at)}${PATCH_HEADING}${note}` });
    return { messages: messages.with(i, { ...message, content }), moved: patch.length };
  }
  return { messages, moved: 0 };
}

const successText = (s) =>
  `Context compacted in the same session. Characters (measured; n=1): ${s.before} -> ${s.after}. Recoverable history: ${s.artifact}`;
const unconfirmedText = (s) =>
  `The verified replacement was prepared (characters, measured; n=1: ${s.before} -> ${s.after}) but OpenCode did not record it, so the context is unchanged. The prepared files are in ${s.artifact}.`;
const noopText = (s) =>
  `Context unchanged: the verified replacement would not reduce context. Prepared transcript characters (measured; n=1): ${s.before} -> ${s.after}. The current context was kept. OpenCode 2.4.2 has no result for a verified no-op, so it records this run as a failed compaction.`;
const failedText = (s) =>
  `Context unchanged: the compact-session replacement could not be prepared${s.reason ? ` (${s.reason})` : ""}. No model summary was requested; OpenCode records this run as a failed compaction.`;

/**
 * @param ctx plugin context (session, storage). @param options.prepareSnapshot replaces prepare() in tests; options.env is where
 * apana's data folder is.
 * The returned `install(keep)` registers the compaction hook through `keep` (which remembers the registration for rollback).
 */
export function createCompaction(ctx, { prepareSnapshot = prepare, now = Date.now, newToken = randomUUID, env = process.env } = {}) {
  const children = new Set();
  const patches = join(env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode", "apana", "review-patches");
  const key = (sessionID) => `compact/${sessionID}`;
  const get = (sessionID) => ctx.storage.get(key(sessionID));
  const put = (sessionID, state) => ctx.storage.set(key(sessionID), state);
  const fresh = (state) => state && typeof state.at === "number" && now() - state.at <= STALE_MS;

  /** Asks OpenCode for a compaction and records that the next one is ours. Throws when it cannot, leaving nothing pending. */
  async function request(sessionID, delivery = "steer") {
    const current = await get(sessionID);
    if ((current?.state === "requested" || current?.state === "preparing") && fresh(current)) {
      throw new Error("A compact-session request is already pending in this session");
    }
    const token = newToken();
    // Before the call: OpenCode may run the hook before compact() returns.
    await put(sessionID, { state: "requested", token, at: now() });
    try {
      await ctx.session.compact({ sessionID, delivery });
    } catch {
      if ((await get(sessionID))?.token === token) await ctx.storage.remove(key(sessionID));
      throw new Error("compact-session could not ask OpenCode for a compaction; the context is unchanged");
    }
    return token;
  }

  /**
   * Whether OpenCode handed over the whole context (/compact, an overflow, no prepared result), so that the latest reply is among the
   * messages. Ahead of its threshold it hands over only what comes before a reply, which it keeps in its tail with all after it.
   * In doubt no: a tail in double loses nothing, a tail taken away does.
   */
  async function wholeContext(sessionID, messages) {
    try {
      const latest = (await ctx.session.context({ sessionID })).findLast((m) => m.type === "assistant")?.id;
      return latest !== undefined && messages.some((m) => m.id === latest);
    } catch {
      return false;
    }
  }

  /** How long a reviewer's replacement may be, in characters: the compaction ceiling of its model, when OpenCode lists it. */
  async function reviewLimit(sessionID, model) {
    try {
      // A session that was given no model runs on the default one, which its replies name.
      model ??= (await ctx.session.context({ sessionID })).findLast((m) => m.type === "assistant")?.model;
      const window = windowOf((await ctx.model.list()).data.find((m) => m.id === model?.id && m.providerID === model?.providerID)?.limit);
      return window ? ceilingOf(window) : UNKNOWN_WINDOW_CHARS;
    } catch {
      return UNKNOWN_WINDOW_CHARS;
    }
  }

  /** The verified transcript in place of a reviewer's model summary; any other session, and any failure, is left to OpenCode. */
  async function replaceReview(event, info) {
    const { sessionID } = event;
    try {
      if (info?.metadata?.apana?.review !== "diff") return;
      const whole = await wholeContext(sessionID, event.messages); // first: the session goes on while the transcript is prepared
      const { messages, moved } = await movePatch(event.messages, join(patches, `${sessionID}.patch`));
      const result = await prepareSnapshot({ sessionId: sessionID, messages }, { children });
      if (!valid(result) || result.afterChars >= result.beforeChars + moved) throw new Error("the verified replacement does not reduce the context");
      if (result.afterChars > (await reviewLimit(sessionID, info.model))) throw new Error("the verified replacement is too large");
      // A `keepID` key, undefined, takes OpenCode's recent tail away: only for a transcript that already holds it.
      event.result = { summary: result.text, ...(whole ? { metadata: { keepID: undefined } } : {}) };
    } catch (error) {
      console.warn(`apana review-diff: the context of ${sessionID} is left to OpenCode's summary (${error?.detail || error?.message})`);
    }
  }

  async function onCompaction(event) {
    const sessionID = event.sessionID;
    const state = await get(sessionID);
    const info = await ctx.session.get({ sessionID }).catch(() => undefined);
    // The planner will archive this settled worker with the handoff script and replay the pending step.
    // A native model summary would be discarded and may already have lost evidence.
    if (info?.metadata?.apana?.makePlan2 === true) {
      throw fail("Apana make-plan2: this worker needs a verified handoff.");
    }
    // Any other compaction (the user's /compact, an automatic one) is left to OpenCode, except in a review-diff reviewer.
    if (state?.state !== "requested" || !fresh(state)) return replaceReview(event, info);
    const { token } = state;
    await put(sessionID, { state: "preparing", token, at: now() });
    let result;
    try {
      result = await prepareSnapshot({ sessionId: sessionID, messages: event.messages }, { children });
      if (!valid(result)) throw new Error("the compactor returned an invalid replacement");
    } catch (error) {
      await put(sessionID, { state: "failed", token, at: now(), reason: typeof error?.detail === "string" ? error.detail : "" });
      throw fail("Apana compact-session: the verified replacement could not be prepared; the context is unchanged and no summary was requested.");
    }
    const sizes = { before: result.beforeChars, after: result.afterChars, artifact: result.artifact };
    if (result.afterChars >= result.beforeChars) {
      await put(sessionID, { state: "noop", token, at: now(), ...sizes });
      throw fail(`Apana compact-session: the verified replacement would not reduce the context (${sizes.before} -> ${sizes.after} characters); the context is unchanged (no-op).`);
    }
    await put(sessionID, { state: "installed", token, at: now(), ...sizes });
    // keepID undefined: OpenCode keeps no recent tail beside the text, so the replacement is exactly the verified transcript.
    event.result = { summary: result.text, metadata: { keepID: undefined, apana: { token, artifact: sizes.artifact, beforeChars: sizes.before, afterChars: sizes.after } } };
  }

  /**
   * The finished outcome to tell the model in the turn of `latestUserID`, or null. The first call that sees a finished outcome
   * ties it to that user message and keeps returning it while that message is the latest one; a newer message ends it. A prompt
   * that is never admitted never reaches here, so it consumes nothing.
   */
  async function report(sessionID, latestUserID) {
    const state = await get(sessionID);
    if (!state) return null;
    if (state.state === "requested" || state.state === "preparing") {
      if (!fresh(state)) await ctx.storage.remove(key(sessionID));
      return null;
    }
    if (state.state === "reported") {
      if (state.mid !== undefined && state.mid === latestUserID) return state.text;
      await ctx.storage.remove(key(sessionID));
      return null;
    }
    let text;
    if (state.state === "installed") {
      let messages;
      try {
        messages = await ctx.session.context({ sessionID });
      } catch {
        return null;
      }
      const recorded = messages.some((m) => m?.type === "compaction" && m.status === "completed" && m.metadata?.apana?.token === state.token);
      text = recorded ? successText(state) : unconfirmedText(state);
    } else text = state.state === "noop" ? noopText(state) : failedText(state);
    await put(sessionID, { state: "reported", token: state.token, at: now(), text, mid: latestUserID });
    return text;
  }

  return {
    request,
    report,
    async install(keep) {
      await keep(ctx.session.hook("compaction", onCompaction));
    },
    dispose() {
      for (const child of children) child.kill("SIGKILL");
      children.clear();
    },
  };
}
