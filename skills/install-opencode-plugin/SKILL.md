---
name: install-opencode-plugin
description: "Installs and diagnoses the full Apana plugin for OpenCode, including Consult Advisor. Use when setting up Apana in OpenCode, when Advisor is missing from the terminal palette, or when repairing or uninstalling the local Apana plugin link."
---

# Install the Apana plugin for OpenCode

This installs Apana's server and terminal components together: its OpenCode skills, hooks, modes, compaction and Advisor. It does not install the `opencode-auto` launcher. `/apana:advisor` starts a consultation.

Run the bundled Node.js installer from the affected OpenCode project (or pass `--directory DIR`). Run it from Claude Code for initial setup if OpenCode has not loaded Apana yet. Without either skill catalog, use the direct command in the repository README.

```sh
node "${CLAUDE_SKILL_DIR}/scripts/install.mjs" --check
node "${CLAUDE_SKILL_DIR}/scripts/install.mjs" --dry-run
node "${CLAUDE_SKILL_DIR}/scripts/install.mjs"
```

- `--check` reports configured sources, legacy entries and whether the running service loaded both components in the chosen directory. A missing or incomplete component or a remaining legacy entry is a failed check. So is a `plugins/apana` link that is missing (with no Apana entry in the configuration) or does not lead to an Apana checkout: the service keeps a plugin it already loaded, so only the files tell whether OpenCode still finds Apana after a restart. The service answers an empty plugin list while it opens a directory it had not opened before (about 0.5 s), so the check asks again for up to 3 s before it reports Apana absent. The check and dry runs do not edit configuration.
- The default install preserves existing installations and links. For a new local installation it links the updated marketplace checkout or stable repository containing this script into `plugins/apana` under `$XDG_CONFIG_HOME/opencode` (default `~/.config/opencode`). Use `--source DIR` to select another stable, updated copy.
- The install and `--migrate` also write a note between `<!-- apana-search-read -->` markers into the `AGENTS.md` next to that configuration, so the model uses `search_read` instead of grep followed by reads. An older note is replaced in place and the rest of the file stays. `--check` fails while the note is missing or outdated, `--dry-run` only reports it, and `--uninstall` removes it. A lone or repeated marker stops the installer without changes.

## Migrate an existing setup

1. Run `node "${CLAUDE_SKILL_DIR}/scripts/install.mjs" --migrate --dry-run`. Show which entries it found in `opencode.json(c)` and `cli.json`. It targets the local Apana plugin entry, the direct Apana `skills/` path and the temporary `apana-advisor-cli` entry. The detached adapter file is left in place. A different plugin source or configuration with options is left for the user to resolve.
2. Only if the user approved removing the listed entries, run the same command with `--migrate` and without `--dry-run`. This keeps unrelated settings and comments.
3. Recheck the affected directory. If the service still reports Apana absent or incomplete after reload, ask the user to finish active sessions before using `opencode service restart`. Do not restart the shared service yourself. Reopen the same session; verify `server=true, tui=true` and exactly one **Consult Advisor** in `Ctrl+P`.

## Uninstall

`node "${CLAUDE_SKILL_DIR}/scripts/install.mjs" --uninstall` removes only the link created by this installer and the `search_read` note. Add `--dry-run` to preview it. Configured packages, user-created links, and source files stay in place.
