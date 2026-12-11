---
name: opencode-setup
description: "Checks and updates, in one command, the eight apana skills that install something into OpenCode: install-opencode-plugin, opencode-shell-guard, opencode-tool-mask, opencode-claude-rules, opencode-plugin-skills-sync, install-opencode-auto, opencode-claude-mem and opencode-rust-read. It runs each skill's own script, prints ok / needs update / failed per skill, and updates only the ones that are not ok; an update first updates the apana plugin through Claude Code. Use when the user wants to check, update, refresh or bring the whole OpenCode setup from apana up to date in one go, for example after a new version of the apana plugin. Romanian: \"verifică setup-ul OpenCode\", \"actualizează tot ce am instalat în OpenCode\", \"pune la zi OpenCode\"."
---

# opencode-setup

One wrapper, `scripts/setup.mjs`, over eight scripts. It finds them next to this skill (`skills/<name>/scripts/`), so it works from a checkout, the marketplace clone and the plugin cache. It copies none of their logic, adds no backups and has no uninstall mode (use the skill of each piece for that).

**An update starts with the plugin.** With no argument, the script first runs `claude plugin marketplace update apana-private && claude plugin update apana@apana-private` in the caller's directory. Then it reads Claude Code's install record (`installed_plugins.json` under `$CLAUDE_CONFIG_DIR` or `~/.claude`). If the update installed a copy other than the one running, the script runs that copy's `setup.mjs` for the eight steps and prints its output and exit code; `APANA_SETUP_PLUGIN_UPDATED=1` keeps that copy from updating the plugin again. A failed plugin update, including `claude` missing from PATH, stops the run before any step. `--check` and `--dry-run` do not update the plugin, so they judge the setup against the plugin already installed.

**Where it runs from decides where the links point.** Scripts 2, 3 and 6 link OpenCode to the copy of the repository they run from (a plugin cache copy links to the marketplace clone instead). Run from a checkout or a worktree, `--check` reports their links as `needs update` and an update would move them into that checkout, which breaks when it is removed. An update from a checkout hands over to the installed copy, so its links point there; it runs the steps from the checkout only when Claude Code records no install of apana. Still, apply an update to the real config from the installed skill (`${CLAUDE_SKILL_DIR}` of the plugin), and from a checkout use `--check` and `--dry-run` only.

| # | Skill | Check | Update | Preview |
| --- | --- | --- | --- | --- |
| 1 | `install-opencode-plugin` | `install.mjs --check` | `install.mjs --migrate` | `install.mjs --migrate --dry-run` |
| 2 | `opencode-shell-guard` | `shell-guard.mjs --check` | `shell-guard.mjs` | `shell-guard.mjs --dry-run` |
| 3 | `opencode-tool-mask` | `tool-mask.mjs --check` | `tool-mask.mjs` | `tool-mask.mjs --dry-run` |
| 4 | `opencode-claude-rules` | `claude-rules.mjs --check` | `claude-rules.mjs` | `claude-rules.mjs --dry-run` |
| 5 | `opencode-plugin-skills-sync` | `install.py --check` | `install.py` | `install.py --dry-run` |
| 6 | `install-opencode-auto` | `install.py --dry-run` (it has no `--check`) | `install.py` | the same `--dry-run` run |
| 7 | `opencode-claude-mem` | `claude-mem.mjs --check` | `claude-mem.mjs` | `claude-mem.mjs --dry-run` |
| 8 | `opencode-rust-read` | `install.mjs --check` | `install.mjs` | `install.mjs --dry-run` |

The Rust read check reports stock compatibility and managed files on disk. For isolated proof of native dispatch and TypeScript fallback, run the Rust read skill's `install.mjs --verify` separately. Neither check confirms the active backend of the shared service.

For 1, a plain run with an existing install only prints status; `--migrate` is its write path. For 6, a change that the dry run would make (a line `ok ...: would be new`, `would be updated`, `would add the PATH block` or `would update the PATH block`) means `needs update`; any other text, including a warning that merely contains "would", does not.

## Modes

- **no argument: update.** First the plugin update above (one line `apana plugin: <old> -> <new>` or `<version>, already the newest`). Then, for each skill in the order above: check; a current skill is left alone and reported unchanged; a skill that needs an update gets its update command, then a second check, and the report shows before and after. It stops at the first failure: a failed check (nothing is run for that skill), an update command that exits non-zero (the check after it is not run), or a check after the update that is still not `ok`. The skills after the stop are listed as `not run`. Exit 0 only when every skill ends `ok`.
- **`--check`**: runs every check, even after a failure, and prints one line per skill (`ok`, `needs update` or `failed`) and then each script's own output. Writes nothing. Exit 1 if any skill is not `ok`.
- **`--dry-run`**: the same checks, then the preview command of each skill that needs an update. Writes nothing. Stops at a failed check or a failed preview (exit 1); pending changes alone are exit 0. The sync script (5) exits 1 on warnings even when it only previews; with warnings and no `fail` line that preview still counts, and the warnings are shown.
- Anything else (`--update`, `--only`, two modes together) is a usage error, exit 2, and no script is run.

A script's check is `failed` when it cannot be run, ends by a signal or a status other than 0 or 1, writes to stderr, or prints a `fail` line. Exit 1 without a `fail` line is `needs update`, except for script 6: its probe is `failed` on any non-zero exit, and `needs update` only when it exits 0 and prints one of the anchored change lines. One more exception: the shell guard's `fail "shell" is ..., which is not an executable bash` is `needs update`, because its own update picks another bash.

## Steps

1. Look first, from the project the user works in (script 1 asks the running OpenCode about the current directory):

   ```bash
   node "${CLAUDE_SKILL_DIR}/scripts/setup.mjs" --check
   ```

   If the user only asked to check, report and stop here.

2. Show what an update would do. If the user asked only for a preview, report the result and stop here; do not run step 3:

   ```bash
   node "${CLAUDE_SKILL_DIR}/scripts/setup.mjs" --dry-run
   ```

3. Update. Run this only when the user explicitly asked to apply the update (a request to check or preview is not one), and only from the installed skill, never from a checkout or a worktree (see the top of this file). It updates the apana plugin first. Allow time for the upstream build in step 8 as well as the other installers:

   ```bash
   node "${CLAUDE_SKILL_DIR}/scripts/setup.mjs"
   ```

4. Report the plugin line, then before and after for each skill and, if it stopped, the step and its output. When the plugin version changed, tell the user that a running OpenCode may need a restart to load the new plugin code; do not restart OpenCode or its service yourself. Do not edit config by hand to get past a stop unless the user asks.

## What to expect and limits

- **Backups.** Each underlying script makes its own backups or safe writes where it makes any; this skill adds none. The plugin installer replaces a config file by rename and the sync installer overwrites files that differ.
- **Skill 1** needs the OpenCode service to be running and healthy for `--check` to say `ok`. Right after `--migrate` the check can still fail until OpenCode loads the plugin; the script's own advice (reload, or `opencode service restart` after finishing active sessions) is shown. The update then stops there.
- **Skill 5** warns, and exits 1, when OpenCode's config does not list its links folder in `"skills"`. The script never edits the config, and neither does this skill; the warning is shown and the run stops until the user adds the entry.
- **Skill 7** can run claude-mem's own installer (npx, minutes); its update gets 20 minutes instead of the default 2. Run the update with a shell timeout of at least 1800000 ms, or the shell tool moves it to the background after its own default. It stops before writing when Claude Code is not on PATH or not logged in (`claude auth login`).
- **Skill 6** recreates its `enabled` file if the user deleted it to stop handoffs; that shows as `needs update`.
- **Skill 8** builds a managed OpenCode launcher on supported macOS ARM64 npm installations. Setup leaves the shared service running as-is. Follow the launcher's activation instructions after active sessions finish.
- Script paths with spaces work; the scripts run in the caller's working directory and environment.

## Tests

From the root of the apana repository: `node --test skills/opencode-setup/scripts/test/*.mjs` (also part of `npm test`). They run the real `setup.mjs` against fake scripts and a fake `claude` in a throw-away folder and never touch the real plugin, OpenCode config, rc file or LaunchAgents.
