---
name: opencode-tool-mask
description: "Installs, checks or uninstalls an OpenCode plugin that hides old tool output in each request to the model: it keeps the newest 20 turns whole and replaces older long results of read, grep, glob, list, websearch and webfetch with a one-line note, for openai, claude-agent and github-copilot, never touching the results of the person's latest prompt, so long sessions send fewer input tokens. The stored history is not changed. Use when the user wants to install, set up, check, update, remove or uninstall tool-mask (observation masking) in OpenCode, or to replace the hand-made copy in plugins/tool-mask. Romanian: \"instalează tool-mask\", \"dezinstalează pluginul de mascare\", \"maschează ieșirile vechi în OpenCode\"."
---

# opencode-tool-mask

One link, and why:

- **What the plugin does.** Through OpenCode's session `context` hook, which receives the list of messages of a request just before it is sent, the plugin replaces the text of old tool results with `[tool output masked: <lines> lines, <KB> KB. Re-read the file or run the search again if you need it.]`. Nothing is summarised and no model is called; the history stored in OpenCode's database stays whole, so a later request, a fork or a handoff still sees every result.
- **The rules**, constants at the top of `plugin/server.js`:

  | Setting | Value | Meaning |
  | --- | --- | --- |
  | `window` | 20 | the newest 20 assistant turns stay whole |
  | `step` | 20 | the boundary moves in steps of 20 turns, so masking can start at 40 turns and the masked prefix stays the same for 20 requests in a row, unless a new prompt arrives sooner (the boundary also stops at the latest prompt, below) |
  | `minChars` | 400 | a shorter result stays whole |
  | `providers` | `openai`, `claude-agent`, `github-copilot` | requests to other providers are not touched; every model of a listed provider is |
  | `tools` | `read`, `grep`, `glob`, `list`, `websearch`, `webfetch` | `shell` output stays whole: running a command again can give another answer |
| latest prompt | fixed | results produced after the person's latest prompt stay whole, so a task is never hidden from the model while it works on it; the prompt is the newest message of type `user` in the stored history (`ctx.session.context`), because synthetic, skill and shell messages also reach the request with the role `user` |

  Results that are not text (images, files) stay whole.
- **Why the step.** Each change of the masked prefix makes the provider's prompt cache miss once, and that part is paid again in full. On synthetic tasks of 40 file reads (n=3 pairs at a step of 10, n=2 at 20, measured on 2026-12-04 and priced at each provider's rates), masking every 10 turns gave −3.3% on openai and +1.7% on claude-agent; every 20 turns gave −9.4% and −6.0%. On a copy of a real 59-step session, with `shell` left whole, openai cost −24.9% (n=1). On a real 101-step handoff, claude-agent gave −7.9% and +11.3% (n=2): there, the saving and the cost of rewriting the cache cancel out. These runs kept the newest 10 turns; this skill keeps 20, which masks the same results 10 turns later. All of these figures were measured before the latest-prompt rule, mostly on single-prompt tasks that the plugin now leaves whole, and none on github-copilot, where the saving and the prompt-cache effect are not measured.
- **Getting a hidden result back.** The model reads the note and runs the tool again. With a unique code in each file, after masking, both providers re-read the file once and gave the exact code (n=1 per provider); it costs one step.

## Steps

1. Look first, change nothing:

   ```bash
   node "${CLAUDE_SKILL_DIR}/scripts/tool-mask.mjs" --check
   ```

   Lines start with `ok`, `warn` or `fail`; anything other than `ok` makes the exit code 1. If the user only asked to check, report and stop here.

2. Show what would change, write nothing. For an install:

   ```bash
   node "${CLAUDE_SKILL_DIR}/scripts/tool-mask.mjs" --dry-run
   ```

   For an uninstall:

   ```bash
   node "${CLAUDE_SKILL_DIR}/scripts/tool-mask.mjs" --uninstall --dry-run
   ```

3. Run the same command without `--dry-run`. The install links this skill's `plugin/` folder as `plugins/opencode-tool-mask` in OpenCode's config folder, replacing a link that points elsewhere by a rename; the uninstall removes the link only, not the folder it points to. Both move a hand-made copy found in `plugins/tool-mask` (a folder whose `index.js` registers the id `tool-mask`) to `tool-mask.bak-tool-mask-<time>` beside `plugins/`, so it stops masking with its own settings. Nothing else in the config folder is written. Both are idempotent: a second run prints `nothing to change` or `nothing to remove`. `--config-dir <dir>` works on another folder (default: `$XDG_CONFIG_HOME/opencode`, else `~/.config/opencode`). When this copy of the skill is in Claude Code's plugin cache, which every update of the plugin replaces, the link points to the same folder in the marketplace clone (`~/.claude/plugins/marketplaces/apana-private/skills/opencode-tool-mask/plugin`) instead.

4. Handle what it reports:
   - `plugins/opencode-tool-mask exists and is not a link`: nothing was written. Show the user what is there and ask; do not delete it.
   - `the marketplace clone has no ...`: the link points into the plugin cache and will break at the next update of the plugin. Ask the user before running `claude plugin marketplace update apana-private`, then run the skill again.

5. Report in a few lines what changed. On OpenCode 2.4.2 the running service loaded a newly linked plugin without a restart (seen with `opencode-shell-guard`, n=1); the masking applies from the next request of each session. Do not restart OpenCode or its service yourself.

## Limits

- The settings are constants in `plugin/server.js`; plugin options in OpenCode's config, when OpenCode passes them, override them. An edit in the marketplace clone is lost at the next update of the plugin.
- A masked result is gone from the model's view until it runs the tool again; if the file changed in between, it sees the new text.
- Only the tool names listed are touched; a tool of an MCP server with large output is not.
- Masking needs at least 40 turns and starts only at a prompt after the first: a session from one prompt is never masked, however long it gets. If the latest prompt is not found in the stored history or in the request, nothing is masked.
- The stored history is read once per request to a listed provider; its cost on a long session is not measured.
- If registration fails, nothing is masked. The warning on OpenCode's console starts with `[opencode-tool-mask]` and is not visible to `--check`. `TOOL_MASK_LOG=<file>` in the OpenCode service's environment logs the setup and one line per request (`masked=<n>` or `skipped`).
- Windows: a link needs the right to create symlinks; not tried.

## Tests

From the root of the apana repository: `node --test skills/opencode-tool-mask/scripts/test/*.mjs` (also part of `npm test`). They work only on throw-away folders and never touch the real OpenCode config.
