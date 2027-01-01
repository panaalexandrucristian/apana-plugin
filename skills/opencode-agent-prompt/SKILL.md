---
name: opencode-agent-prompt
description: Installs and checks Apana's concise OpenCode build-agent prompt. Use when asked to install, preview, or repair the OpenCode build prompt, including «instalează promptul agentului OpenCode».
---

# OpenCode agent prompt

Run `node scripts/agent-prompt.mjs --check` from this skill directory to check the global config. Exit 1 with `warn` means a change is needed; `fail` means the script stopped.

Run `node scripts/agent-prompt.mjs --dry-run` to preview without writing. With no flags, the script backs up an existing config and sets `agents.apana-build.system`. It clears the old `agents.build.system` only if it matches the previously installed Apana prompt. Apply only when the user asks to install or update. `opencode-setup` runs the same check, preview and install.

Select `apana-build` manually for the compact prompt. Use `/apana:raspuns-50` separately to turn on 50+50 replies. Keep `build` for council executors so they retain the native prompt. The installer does not change `AGENTS.md`, permissions, model, default agent or other agents' prompts. Project config can override these settings. To undo, restore the affected keys from the backup without losing later edits to other settings.
