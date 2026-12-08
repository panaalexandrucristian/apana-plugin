---
name: opencode-claude-mem
description: "Installs and keeps claude-mem 17.3.0 (persistent memory across sessions) for OpenCode only: runs claude-mem's own installer with --ide opencode when the pinned version is missing, turns the plugin off in Claude Code (the installer always enables it there), stops claude-mem's and Claude Code's auto-updates of it, makes the worker summarise with Codex (an OpenAI model, the logged-in ChatGPT account), turns telemetry off and neutralises the telemetry code in every installed script of claude-mem. Checks, previews and repairs. Use when the user wants to install, set up, check, update or repair claude-mem or memory in OpenCode. Romanian: \"instalează claude-mem în OpenCode\", \"memorie în OpenCode\", \"scoate telemetria din claude-mem\"."
---

# opencode-claude-mem

One script, `scripts/claude-mem.mjs`, Node stdlib only. What it does, and why:

- **Install.** When `~/.claude/plugins/marketplaces/thedotmack/package.json` is not version 17.3.0, the plugin cache of 17.3.0, `plugins/claude-mem.js` or the `mcp` entry `claude-mem` in OpenCode's `opencode.json` is missing, it runs `npx -y claude-mem@17.3.0 install --ide opencode --provider claude --no-auto-start` with `DO_NOT_TRACK=1 CLAUDE_MEM_TELEMETRY=0 CLAUDE_MEM_AUTO_UPDATE=false`. `--provider claude` only avoids the installer's cmem.ai sign-in; the provider is switched to Codex right after. The installer needs Bun and uv and downloads them when missing; it takes minutes (timeout 15 minutes).
- **Only OpenCode.** claude-mem 17.3.0 registers and enables the plugin in Claude Code on every install, whatever `--ide` says (`install.ts` `registerPlugin`, `enablePluginInClaudeSettings`). The script sets `enabledPlugins["claude-mem@thedotmack"]` to `false` in `~/.claude/settings.json`, after a backup `settings.json.bak-claude-mem-<time>` (every settings file it rewrites gets one, and a symlinked file is written through the link). The registration stays, so `claude plugin` still lists it as disabled.
- **No updates.** `CLAUDE_MEM_AUTO_UPDATE=false` in `~/.claude-mem/settings.json` stops claude-mem's own updater, and `autoUpdate: false` on `thedotmack` in `~/.claude/plugins/known_marketplaces.json` stops Claude Code's background update of the marketplace. An update would restore the telemetry code.
- **Codex.** `CLAUDE_MEM_PROVIDER=codex`: the worker summarises observations through the Codex CLI with the logged-in ChatGPT account (model: Codex's default from `~/.codex/config.toml`). `CLAUDE_MEM_CODEX_PATH` gets the absolute path of `codex` found on the caller's PATH, because a worker started by the OpenCode service may not have that PATH (an nvm install, for example). Without `codex` on PATH or without `~/.codex/auth.json` the script stops before writing anything; install the Codex CLI or run `codex login` first.
- **Telemetry.** claude-mem sends PostHog events by default (`telemetry/consent.ts`: default on). The script writes `"enabled": false` in `~/.claude-mem/telemetry.json` and, in every `.js`, `.cjs` and `.mjs` file of the plugin cache, the marketplace clone (without `node_modules`) and `plugins/claude-mem.js`, rewrites the code: the `DO_NOT_TRACK` test always answers true, so the consent gate reports telemetry off even with `CLAUDE_MEM_TELEMETRY=1`; the PostHog project key `phc_...` is removed; every `https://*.posthog.com` ingest host becomes `http://127.0.0.1:9`, a closed port. Each file stays valid JavaScript (checked with `node --check` on the 17.3.0 files, n=9 patched files).

Paths follow `CLAUDE_CONFIG_DIR`, `OPENCODE_CONFIG_DIR`, `CLAUDE_MEM_DATA_DIR` and `CODEX_HOME` when set.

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
   - `codex is not on PATH` or `run codex login first`: nothing was changed. Ask the user to install the Codex CLI or run `codex login`, then run the skill again.
   - `the claude-mem installer failed`: the steps after it were not run; show the installer output it printed.
   - `a claude-mem worker is running`: the running worker keeps the code it loaded before the patch. Tell the user; stopping it (`kill <PID>`) is their call, and the next OpenCode session starts it again.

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
