// The mode of apana on OpenCode: the class-graph reminders. The logic is the one Claude Code runs (class-graph-nudge/hook.mjs);
// this file only connects it to OpenCode's hooks.
//
// Admission is not execution. The `prompt` hook may run more than once for one prompt, and for a prompt that is never admitted,
// so it only writes the intent into the message's metadata (a pure function of the text, see intents.mjs). The modes are
// switched on from the `context` hook, which sees the admitted messages: a cursor per session remembers the latest user message
// already handled, so each message is handled once, a forked session does not inherit the modes of the history it copied, and a
// failed or concurrent preparation changes nothing.
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { handleNudgeHook } from "../class-graph-nudge/hook.mjs";
import { extractPromptText } from "../logic-test-debug/opencode.mjs";
import { deriveIntent, storedIntent } from "./intents.mjs";

const MAX_NOTES = 8;
// Notes of the removed Jev decision loop may still be stored in an older session; they are not delivered any more.
const REMOVED_JEV_NOTE = "Apana: the Jev decision loop";

export const TEXT = {
  notOwned: (id) => `Apana: the skill id "${id}" is used by another source in this session, so the Apana ${id} mode was not started.`,
};

/** A name for the file-based state of the shared modules (they want a UUID v4); derived from the session id, never shared with Claude. */
export function localID(id) {
  if (typeof id !== "string" || !id || id.length > 256) throw new Error("invalid session id");
  const h = createHash("sha256").update(`opencode:${id}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** The environment the shared modules read: state under OpenCode's state folder, and no Claude Code plugin option. */
export function adapterEnv(env = process.env) {
  const home = join(env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "opencode", "apana");
  const out = {
    ...env,
    APANA_CLASS_GRAPH_STATE_DIR: env.APANA_CLASS_GRAPH_STATE_DIR || join(home, "class-graph"),
  };
  delete out.CLAUDE_PLUGIN_OPTION_CLASS_GRAPH_NUDGE;
  return out;
}

export function createModes(ctx, { env, owns }) {
  const cursorKey = (sid) => `cursor/${sid}`;
  const notesKey = (sid) => `notes/${sid}`;

  const rootFor = async (sid) => {
    const session = await ctx.session.get({ sessionID: sid });
    const directory = session?.location?.directory;
    if (typeof directory !== "string" || !directory) throw new Error("the session's directory is unavailable");
    return directory;
  };
  async function addNote(sid, note) {
    const previous = await ctx.storage.get(notesKey(sid));
    const list = Array.isArray(previous) ? previous : [];
    await ctx.storage.set(notesKey(sid), [...list, note].slice(-MAX_NOTES));
  }

  /** Starts the mode a message asked for and returns its note, if any. The kind of an intent is the id of its skill. */
  async function applyIntent(sid, intent) {
    if (!(await owns(intent.kind))) return TEXT.notOwned(intent.kind);
    const cwd = await rootFor(sid);
    handleNudgeHook("UserPromptSubmit", { session_id: localID(sid), prompt: intent.text, cwd }, env);
    return null;
  }

  /** Prompt hook: the intent goes into the message's metadata and nothing else is written (it can run again for the same prompt). */
  async function onPrompt(event) {
    const text = extractPromptText(event);
    if (text === null) return;
    const intent = deriveIntent(text);
    const { apana, ...rest } = event.metadata ?? {};
    if (intent) event.metadata = { ...rest, apana: intent };
    else if (apana !== undefined) event.metadata = rest;
  }

  /**
   * Context hook: handles the user messages not handled before and returns the notes for this request. `messages` are the
   * request's messages (user messages carry their id and the metadata the prompt hook stored).
   */
  async function onContext({ sessionID: sid, messages }) {
    const users = messages.filter((m) => m?.role === "user" && typeof m.id === "string");
    const latestUser = users.at(-1);
    const latest = latestUser?.id;
    const notes = [];
    if (latest !== undefined) {
      const cursor = await ctx.storage.get(cursorKey(sid));
      const seen = typeof cursor === "string" ? users.findIndex((m) => m.id === cursor) : -1;
      // First sight of a session, or the cursor message is gone (compacted away): only the newest message counts, so a fork
      // or a plugin installed late does not replay what the history copied.
      const fresh = seen >= 0 ? users.slice(seen + 1) : [users.at(-1)];
      for (const message of fresh) {
        const intent = storedIntent(message.metadata);
        if (!intent) continue;
        const note = await applyIntent(sid, intent);
        if (note) await addNote(sid, { text: note, mid: message.id });
      }
      if (cursor !== latest) await ctx.storage.set(cursorKey(sid), latest);
    }
    // Notes of this turn stay while its message is the latest, except for notes from the removed scope mode.
    // One-shot notes (no `mid`) are given once.
    const stored = await ctx.storage.get(notesKey(sid));
    const latestIsScope = latestUser?.metadata?.apana?.kind === "scope";
    const kept = (Array.isArray(stored) ? stored : []).filter(
      (n) => typeof n?.text === "string" && (
        n.mid === undefined || (n.mid === latest && !latestIsScope && !n.text.startsWith(REMOVED_JEV_NOTE))
      ),
    );
    for (const n of kept) notes.push(n.text);
    const next = kept.filter((n) => n.mid !== undefined);
    if (Array.isArray(stored) && (kept.length !== stored.length || next.length !== kept.length)) {
      if (next.length) await ctx.storage.set(notesKey(sid), next);
      else await ctx.storage.remove(notesKey(sid));
    }
    notes.push(...(await reminders(sid)));
    return notes;
  }

  /** What each request is told about the modes that are on, read from their state (so it survives a reload and a restart). */
  async function reminders(sid) {
    const out = [];
    try {
      const reminder = handleNudgeHook("UserPromptSubmit", { session_id: localID(sid), prompt: "continue" }, env);
      if (reminder) out.push(reminder.hookSpecificOutput.additionalContext);
    } catch {
      // A reminder is guidance; its state being unreadable is not a reason to stop the request.
    }
    return out;
  }
  function toolInput(event, cwd) {
    const input = event.input ?? {};
    const file = typeof input.path === "string" ? resolve(cwd, input.path) : undefined;
    return { ...input, file_path: file, glob: input.include, "-i": input.caseSensitive === false };
  }

  /** Tool hook, before a call: a text search for a class name gets a class-graph note at the next request. */
  async function beforeTool(event) {
    if (event.tool !== "shell" && event.tool !== "grep") return;
    const sid = event.sessionID;
    try {
      const dir = await rootFor(sid);
      const toolName = event.tool === "shell" ? "Bash" : "Grep";
      const found = handleNudgeHook("PreToolUse", { session_id: localID(sid), cwd: dir, tool_name: toolName, tool_input: toolInput(event, dir) }, env);
      if (found) await addNote(sid, { text: found.hookSpecificOutput.additionalContext });
    } catch {
      // The class-graph nudge is guidance only.
    }
  }

  return { onPrompt, onContext, beforeTool };
}
