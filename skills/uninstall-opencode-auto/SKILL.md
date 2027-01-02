---
name: uninstall-opencode-auto
description: "Removes what the former separate install of opencode-auto left on the machine: its PATH block in ~/.zshrc, the plugin link ~/.config/opencode/plugins/apana-auto, the launcher folder and the enabled file, leaving the rest of the rc untouched. Use this when the user wants to uninstall or clean up the old opencode-auto command, take it out of zshrc or PATH, or says things like \"dezinstalează opencode-auto\", \"scoate opencode-auto din zshrc\". It does not switch off the automatic handoff, which now comes with the apana plugin (APANA_OPENCODE_AUTO=0 keeps a window out)."
---

# uninstall-opencode-auto

This removes the former separate install of `opencode-auto` (the link, the launcher, the PATH block and the `enabled` file). The automatic handoff now comes with the apana plugin, which runs this script by itself at the first terminal start after an update; run it by hand only when something was left. It does not switch the handoff off: `APANA_OPENCODE_AUTO=0 opencode` does that for one window. The bundled `scripts/uninstall.py` does the work, so run it instead of editing `~/.zshrc` or deleting folders by hand: it removes exactly the marked block the installer added (plus the one blank line before it), so everything else in the rc comes back byte for byte.

## Steps

1. Run it:

   ```bash
   python3 -I ${CLAUDE_SKILL_DIR}/scripts/uninstall.py
   ```

   It does four things:
   - removes the `# >>> opencode-auto >>>` ... `# <<< opencode-auto <<<` block from the zsh rc (`$ZDOTDIR/.zshrc`, else `~/.zshrc`). If the rc is then exactly what the installer saved in `~/.zshrc.opencode-auto.bak`, that backup is deleted too; if the user changed the rc since, the backup is kept;
   - removes the link `~/.config/opencode/plugins/apana-auto` (the repository behind it is not touched) and the launcher folder `~/.config/opencode/opencode-auto/`, then the folders only if nothing else is in them. Unknown files stay, and the output says so;
   - removes the `enabled` file under `~/.local/state/opencode/apana/auto/`, which only the former install reads;
   - keeps the handoff notes in `~/.local/share/opencode/apana/handoffs/auto/` and `auto.log`.

   Flags: `--dry-run` shows what would go and removes nothing (use it when the user wants to look first); `--no-rc` leaves the rc alone; `--rc FILE` and `--home DIR` point it elsewhere; `--purge-notes` also deletes the notes and `auto.log`.

2. Pass `--purge-notes` only when the user clearly asked to delete the handoff notes. They are the only copy of those summaries and deleting them cannot be undone; by default say where they are and how to delete them.

3. Read the output. `warn` lines make the exit code 1 although the removal went through:
   - `is not a link, so it is not ours`: something else sits where the plugin link was. It was left alone; show the path.
   - `markers ... unbalanced`: the rc has half a block (a hand edit). The rc was left alone on purpose; show the two marker lines and ask the user what to do.
   - `still mentions opencode-auto`: lines the user wrote themselves (an alias, an export). They are not part of the block, so they stay; point them out so the user can remove them.
   - `kept, it also holds files that are not opencode-auto's`: the folder had other files; list them.

4. Report in a few lines what was removed and what was kept. Remind the user that the terminal they are in still has the old PATH until they open a new one or run `exec zsh`. Do not restart OpenCode or its service yourself.

## Things worth knowing

- **Do not print the rc file.** It often holds API keys and tokens, and the script never prints its contents.
- Running it twice is fine: the second run says there is nothing to remove.
- The marks on sessions (`apana` metadata) stay: the apana plugin uses them.
