// OpenCode server plugin of opencode-tool-mask (OpenCode 2.4.2): observation masking. Through the session `context` hook, it replaces old
// tool output with a one-line note in the request about to be sent. The stored history is not changed, and no model is called.
//
// Rules (deterministic):
//   - an assistant message counts as one turn;
//   - the newest `window` turns stay verbatim;
//   - results produced after the person's latest prompt are never masked (no prompt found: nothing is masked);
//   - the boundary is quantised to `step` turns, so the prefix stays the same between two masks and the provider's prompt cache keeps
//     working (each mask costs one re-send of the changed prefix, so a larger step is cheaper);
//   - a tool result shorter than `minChars` is left alone;
//   - non-text results (images, files) are left alone;
//   - only the providers in `providers` are touched;
//   - only the tools in `tools` are touched (shell output stays whole: running a command again may give a different answer).
//
// The defaults below are the settings; OpenCode's plugin options, when given, override them. tool-mask.mjs links this folder into
// OpenCode's plugins/ folder. A failure must not take OpenCode down or break a request: a fixed diagnostic, and the request goes out as is.
// TOOL_MASK_LOG=<file> in the service's environment logs the setup and each request.
import { appendFileSync } from "node:fs";

export const DEFAULTS = Object.freeze({
  window: 20,
  step: 20,
  minChars: 400,
  providers: Object.freeze(["openai", "claude-agent", "github-copilot"]),
  tools: Object.freeze(["read", "websearch", "webfetch", "grep", "glob", "list"]),
});

function textOf(message) {
  const c = message?.content;
  if (typeof c === "string") return c;
  if (!Array.isArray(c)) return "";
  let out = "";
  for (const part of c) {
    if (typeof part?.result?.value === "string") out += part.result.value;
    else if (typeof part?.text === "string") out += part.text;
  }
  return out;
}

function toolNameOf(message) {
  const c = message?.content;
  if (!Array.isArray(c)) return "";
  for (const part of c) {
    if (typeof part?.name === "string") return part.name;
    if (typeof part?.toolName === "string") return part.toolName;
  }
  return "";
}

// Returns true when the message holds a text tool result this function can rewrite.
function setText(message, text) {
  const c = message?.content;
  if (typeof c === "string") {
    message.content = text;
    return true;
  }
  if (!Array.isArray(c)) return false;
  for (const part of c) {
    if (typeof part?.result?.value === "string") {
      part.result = { ...part.result, value: text };
      return true;
    }
    if (typeof part?.text === "string") {
      part.text = text;
      return true;
    }
  }
  return false;
}

/**
 * Masks, in place, the long results of the listed tools before the quantised boundary and before the message `promptID` (the person's
 * latest prompt); returns how many it masked. Without that message in `messages` it masks nothing.
 */
export function maskMessages(messages, options = {}, promptID) {
  const { window, step, minChars, tools } = { ...DEFAULTS, ...options };
  const promptIndex = typeof promptID === "string" ? messages.findIndex((m) => m?.id === promptID) : -1;
  if (promptIndex < 0) return 0;
  const turns = [];
  for (let i = 0; i < messages.length; i++) {
    if (messages[i]?.role === "assistant") turns.push(i);
  }
  const total = turns.length;
  if (total <= window) return 0;
  const keepFromTurn = Math.floor((total - window) / step) * step;
  if (keepFromTurn <= 0) return 0;
  const cut = Math.min(turns[keepFromTurn], promptIndex);
  const keepTools = new Set(tools);
  let masked = 0;
  for (let i = 0; i < cut; i++) {
    const message = messages[i];
    if (message?.role !== "tool") continue;
    if (!keepTools.has(toolNameOf(message))) continue;
    const text = textOf(message);
    if (text.length < minChars) continue;
    const lines = text.split("\n").length;
    const kb = (text.length / 1024).toFixed(1);
    const note = `[tool output masked: ${lines} lines, ${kb} KB. Re-read the file or run the search again if you need it.]`;
    if (setText(message, note)) masked++;
  }
  return masked;
}

export default {
  id: "opencode-tool-mask",
  async setup(ctx) {
    const options = { ...DEFAULTS, ...(ctx.options || {}) };
    const log = (line) => {
      if (!process.env.TOOL_MASK_LOG) return;
      try { appendFileSync(process.env.TOOL_MASK_LOG, line + "\n"); } catch { /* ignore */ }
    };
    log(`setup: ${JSON.stringify(options)}`);
    try {
      const hook = await ctx.session.hook("context", async (event) => {
        const provider = event?.model?.providerID || "";
        try {
          if (!options.providers.includes(provider)) return log(`context: provider=${provider} skipped`);
          // The request also carries synthetic, skill and shell messages as role "user"; only the stored type tells the person's prompt.
          const stored = await ctx.session.context({ sessionID: event.sessionID });
          const promptID = stored.findLast((m) => m?.type === "user")?.id;
          log(`context: provider=${provider} messages=${event.messages.length} masked=${maskMessages(event.messages, options, promptID)}`);
        } catch (error) {
          log(`context: provider=${provider} failed: ${error?.message}`);
        }
      });
      return () => hook?.dispose?.();
    } catch {
      console.warn("[opencode-tool-mask] the context hook could not be registered, so old tool output is not masked");
    }
  },
};
