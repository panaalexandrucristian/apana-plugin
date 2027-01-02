---
name: opencode-claude-mem-uninstall
description: "Uninstalls claude-mem from this computer and DELETES its whole memory (observations, work lists, My Rules, settings) with no copy. Use only when the user asks to uninstall or remove claude-mem. Romanian: \"dezinstalează claude-mem\", \"scoate claude-mem\", \"șterge claude-mem cu memoria\"."
---

# opencode-claude-mem-uninstall

`scripts/uninstall.mjs`, Node stdlib only, in this order:

1. Checks that the settings files parse, that the data folder is claude-mem's own and that claude-mem 17.3.0 can be fetched. A failure here changes nothing.
2. Stops claude-mem's worker, MCP servers and chroma server.
3. Runs claude-mem's own uninstaller (`npx -y claude-mem@17.3.0 uninstall`), which removes it from every tool it is set up in, then removes what that left.
4. Deletes the data folder (`~/.claude-mem`, or `CLAUDE_MEM_DATA_DIR`): the memory, work lists, `MY-RULES.md`, settings and logs. No copy is made. The uninstaller prints that the folder was preserved; this step deletes it afterwards.

Nothing is installed again, and no apana update runs it by itself.

## Steps

1. Preview; it writes nothing:

   ```bash
   node "${CLAUDE_SKILL_DIR}/scripts/uninstall.mjs" --dry-run
   ```

2. The deletion cannot be undone. Unless the user already asked for the memory to be deleted, show them the data folder and observation count from the preview and wait for their answer.

3. Uninstall, with a shell timeout of at least 600000 ms:

   ```bash
   node "${CLAUDE_SKILL_DIR}/scripts/uninstall.mjs" --delete-memory
   ```

4. Report the `ok`, `warn` and `fail` lines. Done means the run exits 0.
   - `nothing was changed` or `nothing was removed`: fix what the line names, then run again.
   - `run this again to finish`: claude-mem is partly removed; run the same command again.
   - The uninstaller's own `completed with errors` for a tool that never had claude-mem does not stop the run.

5. Tell the user to restart OpenCode; do not restart OpenCode or its service yourself.

## Tests

From the root of the apana repository: `node --test skills/opencode-claude-mem-uninstall/scripts/test/*.mjs` (also part of `npm test`). They use a throw-away HOME and fakes, and never reach npm or the real config.
