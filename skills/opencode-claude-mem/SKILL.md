---
name: opencode-claude-mem
description: "Installs and keeps claude-mem 17.3.0 (persistent memory across sessions) for OpenCode only: runs claude-mem's own installer with --ide opencode when the pinned version is missing, turns the plugin off in Claude Code (the installer always enables it there), stops claude-mem's and Claude Code's auto-updates of it, makes the worker summarise in batches with Claude Code's haiku (the logged-in Claude account), unifies git worktrees by remote, enables deduplication, filters temp workspaces and OpenCode interactive/todo tools, keeps startup context lean and high-signal, adds the 3 best-matching memories to each prompt, turns telemetry off and neutralises the telemetry code in every installed script of claude-mem. Checks, previews and repairs. Use when the user wants to install, set up, check, update or repair claude-mem or memory in OpenCode. Romanian: \"instalează claude-mem în OpenCode\", \"memorie în OpenCode\", \"scoate telemetria din claude-mem\"."
---

# opencode-claude-mem

One script, `scripts/claude-mem.mjs`, Node stdlib only. What it does, and why:

- **Install.** When `~/.claude/plugins/marketplaces/thedotmack/package.json` is not version 17.3.0, the plugin cache of 17.3.0, `plugins/claude-mem.js` or the `mcp` entry `claude-mem` in OpenCode's `opencode.json` is missing, it runs `npx -y claude-mem@17.3.0 install --ide opencode --provider claude --no-auto-start` with `DO_NOT_TRACK=1 CLAUDE_MEM_TELEMETRY=0 CLAUDE_MEM_AUTO_UPDATE=false`. `--provider claude` is the provider the worker keeps (it also avoids the installer's cmem.ai sign-in). The installer needs Bun and uv and downloads them when missing; it takes minutes (timeout 15 minutes).
- **Only OpenCode.** claude-mem 17.3.0 registers and enables the plugin in Claude Code on every install, whatever `--ide` says (`install.ts` `registerPlugin`, `enablePluginInClaudeSettings`). The script removes `enabledPlugins["claude-mem@thedotmack"]` from `~/.claude/settings.json`, after a backup `settings.json.bak-claude-mem-<time>` (every settings file it rewrites gets one, and a symlinked file is written through the link). The registration stays, and without the entry Claude Code still lists it as disabled. The entry must not be `false`: claude-mem's worker, hook runner and launcher exit when it is (`enabledPlugins["claude-mem@thedotmack"] === false`), for OpenCode too, so a `false` left by 0.34.0 is removed.
- **No updates.** `CLAUDE_MEM_AUTO_UPDATE=false` in `~/.claude-mem/settings.json` stops claude-mem's own updater, and `autoUpdate: false` on `thedotmack` in `~/.claude/plugins/known_marketplaces.json` stops Claude Code's background update of the marketplace. An update would restore the telemetry code.
- **Claude Code haiku, batched.** `CLAUDE_MEM_PROVIDER=claude` and `CLAUDE_MEM_MODEL=haiku`: the worker summarises observations through Claude Code (claude-mem's Agent SDK observer) with the logged-in Claude account, and `CLAUDE_MEM_CLAUDE_OBSERVATION_BATCH_SIZE=6` batches up to 6 queued tool calls per observer turn instead of 1. `CLAUDE_MEM_WORK_VIEW_CLAUDE_MODEL=haiku`: the scheduled My Work refresh, which follows the provider and would otherwise run Claude Code with sonnet for its goals, review and story tasks, uses haiku too. `CLAUDE_CODE_PATH` gets the absolute path of `claude` found on the caller's PATH, because a worker started by the OpenCode service may not have that PATH (Homebrew's `/opt/homebrew/bin`, for example). Without `claude` on PATH, or when `claude auth status` does not print `"loggedIn": true`, the script stops before writing anything; install Claude Code or run `claude auth login` first. claude-mem 17.3.0 has no provider that runs through OpenCode itself (its providers are `claude`, `gemini`, `openrouter`, `codex` and `openai-compatible`). A `CLAUDE_MEM_CODEX_PATH` left by 0.34.0 stays in the file; only the `codex` provider reads it.
- **Cross-project memory hygiene.** Applies settings that work across any repository without hardcoding project paths: `CLAUDE_MEM_PROJECT_NAME_SOURCE=git-remote` unifies git worktrees under `<owner>/<repo>` from `origin` (keeping old path-based names in `allProjects` and falling back to path when a folder has no remote); `CLAUDE_MEM_DEDUP_ENABLED=true` turns on inline exact-title deduplication on insert and records TF-IDF candidate pairs in `observation_dedup_candidates` (without automatic backfill or auto-merging); `CLAUDE_MEM_CONTEXT_OBSERVATION_TYPES=decision,bugfix,feature,refactor,change,security_alert,security_note,sensitive`, `CLAUDE_MEM_CONTEXT_OBSERVATIONS=25` and `CLAUDE_MEM_CONTEXT_SESSION_COUNT=5` keep `discovery` noise out of the startup timeline (while `search` and per-prompt semantic injection still reach all types); `CLAUDE_MEM_LOG_RETENTION_DAYS=7` bounds log growth. It also ensures generic exclusions in `CLAUDE_MEM_EXCLUDED_PROJECTS` (`/tmp/**`, `/private/tmp/**`, `/var/tmp/**`, `/private/var/tmp/**`, `/var/folders/**`, `/private/var/folders/**`, `~/.local/share/opencode/**`, `~/.claude/plugins/**`, `~/.claude/scratchpad/**`) and adds OpenCode's unmapped interactive/todo tools (`question`, `todoread`) plus OpenCode's `claude-mem_*` memory, work-state and review MCP tools alongside the built-ins in `CLAUDE_MEM_SKIP_TOOLS` (whose matching is case-insensitive, so `TodoWrite` already covers `todowrite`), preserving any extra entries the user added to either list.
- **Memory in each prompt.** `CLAUDE_MEM_SEMANTIC_INJECT=true`, `CLAUDE_MEM_SEMANTIC_INJECT_LIMIT=3`, `CLAUDE_MEM_SEMANTIC_INJECT_FORMAT=narrative`: claude-mem's OpenCode plugin searches the memory with the text of every prompt of at least 20 characters and adds the 3 best matches to that prompt's system context, each with its title and full narrative, so the model has them without a tool call. The other format, `index`, adds one line per match (id, title, subtitle) and leaves the details to `get_observations`; the owner chose `narrative` with 3 (2026-12-09). The plugin reads these settings from `settings.json` at every prompt, so no restart is needed.
- **Telemetry.** claude-mem sends PostHog events by default (`telemetry/consent.ts`: default on). The script writes `"enabled": false` in `~/.claude-mem/telemetry.json` and, in every `.js`, `.cjs` and `.mjs` file of the plugin cache, the marketplace clone (without `node_modules`) and `plugins/claude-mem.js`, rewrites the code: the `DO_NOT_TRACK` test always answers true, so the consent gate reports telemetry off even with `CLAUDE_MEM_TELEMETRY=1`; the PostHog project key `phc_...` is removed; every `https://*.posthog.com` ingest host becomes `http://127.0.0.1:9`, a closed port. Each file stays valid JavaScript (checked with `node --check` on the 17.3.0 files, n=9 patched files).

Paths follow `CLAUDE_CONFIG_DIR`, `OPENCODE_CONFIG_DIR` and `CLAUDE_MEM_DATA_DIR` when set.

## Steps

1. Look first, change nothing:

   ```bash
   node "${CLAUDE_SKILL_DIR}/scripts/claude-mem.mjs" --check
   ```

   Lines start with `ok`, `warn` or `fail`; anything other than `ok` makes the exit code 1. If the user only asked to check, report and stop here.

2. Show what would change, write nothing:

   ```bash
   node "${CLAUDE_SKILL_DIR}/scripts/claude-mem.mjs" --dry-run
   ```

3. Only when the user asked to install or repair, run it without `--dry-run`, with a shell timeout of at least 1200000 ms: the installer can take minutes, and a default 2-minute shell timeout moves the command to the background. It is idempotent: a second run prints `nothing to change` and does not run the installer again.

4. Handle what it reports:
   - `claude is not on PATH` or `Claude Code is not logged in`: nothing was changed. Ask the user to install Claude Code or run `claude auth login`, then run the skill again.
   - `the claude-mem installer failed`: the steps after it were not run; show the installer output it printed.
   - `a claude-mem worker is running`: the running worker keeps the code and settings it loaded before the run (after a provider change it can go on summarising with the old provider). Tell the user; stopping it (`kill <PID>`) is their call, and the next OpenCode session starts it again.

5. Report what changed. OpenCode loads `plugins/claude-mem.js` at its next start; do not restart OpenCode or its service yourself.

## Limits

- No uninstall mode: use claude-mem's own uninstaller at the pinned version, `DO_NOT_TRACK=1 npx -y claude-mem@17.3.0 uninstall`.
- `npx claude-mem ...` run by hand (claude-mem's messages suggest `npx claude-mem start`) downloads claude-mem from npm, whose telemetry code is not patched; there only `"enabled": false` in `telemetry.json` keeps telemetry off. The copies in npm's cache are not patched either.
- The installer writes its own `opencode.json` in OpenCode's config folder, beside an `opencode.jsonc` if there is one; OpenCode reads both.
- The patch matches the minified forms of claude-mem 17.3.0. Another version can carry other forms; `--check` then reports the files that still have telemetry code, and the version pin makes the script reinstall 17.3.0.
- The `.map` files keep the original source text; they are not run.
- `--dry-run` with claude-mem not installed shows the files as they are now; the changes after the install are named in one line.
- The install writes `export PATH="$HOME/.local/bin:$PATH"` to `~/.zshrc` and puts claude-mem's own launcher there.

## Tests

From the root of the apana repository: `node --test skills/opencode-claude-mem/scripts/test/*.mjs` (also part of `npm test`). They use a throw-away HOME and a fake installer, and never reach npm or the real config.
